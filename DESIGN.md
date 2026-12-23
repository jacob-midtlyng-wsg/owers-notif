# OWERS Notifications Worker: Design

Status: **draft for review** (updated 2026-12-20)

A Cloudflare Worker that turns a new OWERS Incident or Incident Update into email (SendGrid)
and SMS (Twilio) notifications. OWERS data in ArcGIS Online decides **who** is notified;
the customer's SendGrid and Twilio templates decide **what** they read.

## 1. Responsibilities

| Concern | Owner | Edited by |
|---|---|---|
| Contacts, their watersheds, Notify via Email/Text flags, subscriptions | ArcGIS feature service (OWERS) | Customer, in OWERS Manage Data |
| Incident types, subscription codes (domains) | ArcGIS feature service | Customer / us |
| Which subscription receives which kind of notification | Worker tenant config (§6) | Us for now; an OWERS Config section later |
| Message wording, layout, conditional content | SendGrid dynamic template, Twilio Studio flow | Customer, in the SendGrid and Twilio consoles |
| Message history and delivery status | SendGrid Activity, Twilio message logs | (read only) |
| Dedupe and processing ledger | Worker (D1) | Nobody (internal) |

**Why the Worker filters recipients instead of the templates:** a SendGrid template cannot
cancel a send, so the decision has to be made before anything is sent. The templates
receive everything they need to *word* a message differently: new vs update, test vs real,
the subscription, and every incident field.

## 2. Triggers: three ways in, one pipeline

```
 ExB widget (after applyEdits) ──POST /v1/{tenant}/notify──┐
 AGOL feature-service webhook ──POST /v1/{tenant}/webhooks/arcgis──┤──> claim (D1) ──> Queue ──> process
 Cron, every minute ──poll recent creates per tenant──┘
```

All three only *identify* a record: `{kind: "incident" | "update", globalId}`. The Worker
always re-reads the record from ArcGIS, so a caller can never change what is sent.

- **Direct call: primary for the OWERS app.** The ExB widget calls it right after a
  successful `applyEdits`, using `addFeatureResults[0].globalId`. Latency is seconds. This
  is the legacy pattern, which has not failed in 7 years.
- **Poller (cron, every minute): the path for anything not created in the OWERS app.**
  That means a customer-built Field Maps tool, ArcGIS Pro, Survey123 or scripts, plus a
  backstop for the direct call.
  - For each tenant it queries Incidents and Incident Updates with
    `OBJECTID > last_seen_objectid` and stores the new maximum. It uses OBJECTID rather than
    `CreationDate` because Field Maps *offline* edits can reach the server long after they
    were made. An ID high-water mark catches them whenever they sync.
  - Records already claimed are skipped.
  - It needs no change tracking, which may conflict with the Sync capability Field Maps
    offline requires (unverified).
  - Latency is about 1–2 minutes.
  - Cost: one request per tenant per minute (about 43k a month). The service-level
    `FeatureServer/query` with `layerDefs` covers both layers, Incidents and Incident
    Updates, in one call. Querying a hosted feature
    layer **does not consume ArcGIS credits**: hosted feature credits are charged for
    storage, not requests. On the Cloudflare side it is a rounding error within the $5 plan.
- **Webhook: optional, under evaluation (§8).** Same pipeline, plus latency logging. Esri
  staff quote 1–5 minutes, so it is not faster than the poller. It is worth having only if
  the experiment shows it reliable, or if the customer's GIS team prefers it. The poller
  already covers Field Maps without it.

Every arrival from every trigger is logged (`trigger_log`), so we can measure each trigger
against the others with real data.

**Claiming:** `INSERT INTO events (tenant, layer, global_id, …) ON CONFLICT DO NOTHING`.
Whichever trigger inserts first owns the event, and the others become log entries only. An
event left `processing` for more than 5 minutes is re-queued by the cron.

**Cutover guard:** when a tenant is first enabled, the poller's `last_seen_objectid` is
initialized to the layer's current maximum. Direct and webhook calls are also checked
against `notify_created_after` (epoch ms). Turning a tenant on therefore never resends old
incidents.

## 3. Processing pipeline (Queue consumer)

1. **Load the record:**
   - An incident is read directly.
   - An update is read along with its parent incident. The relationship and key field are
     read from the service, as in OWERS.
   - An orphaned update (incident deleted) is marked `skipped: orphan`.
2. **Classify:**
   - `event_type`: `new_incident` or `incident_update`.
   - `incident_class`: taken from the incident's type field (configurable,
     `incident.type_field`) through tenant config, e.g. `Active → real`, `Test → test`,
     `Automated Test → automated_test`, `Historical → (none)`.
   - A class of none means nothing is sent, marked `skipped: class`.
3. **Resolve recipients:**
   - Contact_Watersheds where watershed = the incident's watershed gives the contact
     GlobalIDs, which are then queried in Contacts.
   - Keep a contact only if its subscription value allows `(event_type, incident_class)`
     (§6).
   - Email goes to contacts with Notify via Email = Yes and an email value.
   - SMS goes to contacts with Notify via Text = Yes and a mobile phone. The number is
     normalized to E.164 (US default); an unparseable number is logged and skipped.
4. **Build the template data (§5)** once per event, plus a `recipient` block per contact.
5. **Send** (`src/pipeline/send.ts`):
   - **Email:** one SendGrid Mail Send call with one personalization per recipient (up to
     1000 per call). If SendGrid refuses an address, the whole request fails, so the Worker
     resends to each contact separately and only the bad address fails.
   - **SMS:** one Twilio Studio execution per recipient: at most 5 in flight and about 16
     started per second (the account limit is 20/s). A 409 (that contact already has an
     active execution) or a 429 is retried in place twice, then left for the queue retry.
   - **Failures are sorted** (`src/providers/errors.ts`):
     - *contact:* the address was refused. That delivery is marked failed, everyone else is
       sent, and a warning alert lists the contacts by OBJECTID.
     - *config:* bad key, unverified sender, missing template or flow. Nothing more is tried
       on that channel, a critical alert goes out, and the event retries, so a fix within the
       retry window still sends.
     - *transient:* outage or rate limit. The event retries.
   - **Dry run:** every delivery except those to `dry_run_contact_ids` is recorded as
     `suppressed`.
6. **Record:** one `deliveries` row per (event, contact, channel), with the provider id or
   the error. A retry sends only to rows that are not yet `sent`.
   - `sent` means **accepted by the provider**, not delivered. Delivery results are in
     SendGrid's Activity Feed and Twilio's logs.
   - Studio reports a refused number or a STOP inside the flow, after the execution
     started, so the Worker never sees those.
   - The event ends `done` with a summary such as `email: 40 sent; text: 31 sent, 1 refused`.

**Delivery semantics: at least once.** A crash between a provider accepting a send and the
Worker recording it can cause one duplicate on retry. That is the right failure mode for
emergency alerts.

**Retries** (`src/pipeline/retry.ts`):

| Attempt | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
|---|---|---|---|---|---|---|---|---|---|
| Wait after a failure | 30 s | 1 m | 2 m | 4 m | 8 m | 10 m | 10 m | 10 m | goes to the dead-letter queue |
| Time since first attempt | 0 | 30 s | 1.5 m | 3.5 m | 7.5 m | 15.5 m | 25.5 m | 35.5 m | about 45 m |

- **Early alert** when attempt 2 fails (about 1.5 minutes in): "failing, still retrying". One
  failure alone is usually a blip, so there's no alert for it.
- **Final alert** when retries run out (about 45 minutes in): "FAILED, nobody notified".
- **Record not found:** a record the trigger named but ArcGIS can't find is retried 3 times,
  then skipped with an alert.

## 4. Authentication

- **Worker → ArcGIS:**
  - Uses OAuth 2.0 app credentials (client_credentials), with one app per tenant.
  - Through the app's *item access* setting, the app can read only items owned by the
    account that created the credentials. **So the credentials must be created by the account
    that owns the feature service.**
  - Tokens are cached until shortly before they expire.
- **Widget → Worker (direct call):**
  - The widget sends the user's ArcGIS token as `Authorization: Bearer`.
  - The Worker calls `/sharing/rest/community/self` and requires `orgId == tenant.org_id`,
    plus membership in one of `allowed_group_ids` if that is configured.
  - The result is cached for 5 minutes by token hash.
  - CORS allows only the tenant's app origins.
  - This replaces the client-visible API key in the current `lambda_api` config.
- **AGOL → Worker (webhook):**
  - Uses an HMAC signature with a per-tenant `signatureKey`.
  - Esri's docs disagree on the header name and encoding, so the first real delivery is
    captured before verification is coded. Until then the endpoint accepts and logs
    deliveries but does not trust them. It only claims; the pipeline re-reads from ArcGIS
    anyway.
- **Secrets:** Worker secrets, one set per tenant: ArcGIS client secret, SendGrid API key,
  Twilio API key secret, webhook signature key.
  - Twilio uses an **API key** (`SK…`, restricted if possible), never the account auth
    token.
  - Admin alerts use their own SendGrid key (`ALERT_SENDGRID_API_KEY`). That way an alert
    such as "the customer's SendGrid key was revoked" can still be emailed.
  - Whoever holds a key sets it with `wrangler secret put` (or in `.dev.vars` locally). Keys
    are never sent through chat or email.

## 5. Template data: the same for email and SMS

SendGrid receives this as `dynamic_template_data` (Handlebars). Studio receives it as
`flow.data` (Liquid). The data is designed so that **one email template and one Studio flow
can cover every case**, branching on these fields.

```jsonc
{
  "event_type": "new_incident",          // or "incident_update"
  "incident_class": "test",              // "real" | "test" | "automated_test"
  "is_test": true,                       // class is test or automated_test
  "is_automated_test": false,
  "is_update": false,
  "incident_url": "https://…",           // incident_url_template, filled from the incident
  "minutes_since_created": 0,            // late sends are visible to templates
  "incident": {                          // every non-system field, by field name, display values
    "Incident_Name": "jm test",
    "River": "McKenzie River",
    "River_Mile": "44.8",
    "Severity": "Unknown",               // coded value → its name
    "Material": "Unknown",               // numeric code 3 → "Unknown"
    "Incident_Date": "Dec 18, 2026 4:12 PM PST"   // dates in US Pacific
  },
  "incident_fields": [                   // same values, in layer field order, with aliases:
    {"name": "Incident_Name", "label": "Incident Name", "value": "jm test"}  // lets a template print
  ],                                     // "all fields" like the legacy text, and pick up new fields itself
  "incident_fields_filled": [ … ],       // same, without empty values
  "watershed": {"name": "McKenzie"},      // incident.<watershed_field> is also the name
  "update": { … }, "update_fields": [ … ], "update_fields_filled": [ … ],  // only for incident_update
  "recipient": {"first_name": "…", "last_name": "…", "subscription": "…"}
}
```

Rules:
- Null values become `""`.
- Raw values are also passed (`incident_raw`) for templates that need codes.
- System fields are left out: OBJECTID, GlobalID, editor tracking and Shape.

- `is_real` is also passed. Field reference for template authors:
  `provider-templates/README.md`.
- **In Studio, branch on the text fields** (`flow.data.event_type`,
  `flow.data.incident_class`), not on the booleans. It's unverified whether Studio keeps
  JSON true/false as booleans, and the string `"false"` is truthy in Liquid.
- **Texts get one-line values:** in `flow.data` only, a line break or tab (with the spaces
  around it) or a run of 4+ spaces becomes one space (`smsSafe`). Empty stays `""`, shown
  as `''` like legacy. Email data is unchanged.

**Starter templates** (`provider-templates/`): the SendGrid HTML and subject, and a Studio
flow to import. The flow branches with *Split Based On* widgets (event type, then incident
class) into six Send Message widgets named `{event_type}_{incident_class}`, each with a
plain legacy-style body: variables only, no Liquid tags. Tests check that each combination
reaches its own message and that the messages use only fields the Worker sends;
`check:providers` follows the live flow the same way and flags a combination that reaches
no message (it would be silently dropped).

**Tagging for history:**
- SendGrid categories are `owers`, `{tenant}`, `{event_type}` and `{incident_class}`;
  `custom_args` carry the incident and event ids.
- Studio executions keep `flow.data` per recipient, which is searchable in the console.

**Template selection:**
- Tenant config has `email.template_id` and `sms.studio_flow_sid`. Each is either a single
  id or a map keyed `"{event_type}:{incident_class}"` with a `default`.
- Wording changes never require a Worker change. The customer publishes a new SendGrid
  version or Studio flow revision.

**Why Studio custom messages rather than Content Templates for SMS** (decided 2026-12-23
after trying both, §10): logic in the flow's split widgets, wording in each Send Message
body. Content Templates need every variable mapped by hand in the widget, which would be a
support burden. Liquid tags in a body work (verified) but intimidate non-developers. Cost:
about $0.0025 per execution after 1,000 free per month.

## 6. Tenant config

The config is stored as JSON per tenant in the repo (`tenants/{slug}.json`), validated at
deploy, and bundled into the Worker. Changes are reviewed in git. Its shape mirrors OWERS
Config, so a future OWERS Config "Notifications" section can generate it.

```jsonc
{
  "slug": "or-deq",
  "org_id": "…", "portal_url": "https://www.arcgis.com",
  "allowed_origins": ["https://…"], "allowed_group_ids": [],
  "notify_created_after": 1797581755127,
  "service_url": "https://services.arcgis.com/…/FeatureServer",
  "incident":  {"layer_id": 0, "type_field": "Status", "watershed_field": "…"},
  "update":    {"layer_id": 1},
  "watershed": {"layer_id": 3, "uid_field": "GlobalID", "name_field": "…"},
  "contact_watersheds": {"table_id": 8, "contact_field": "…", "watershed_field": "…"},
  "contacts":  {"table_id": 7, "email_field": "Email", "mobile_phone_field": "Mobile_Phone",
                "notify_email_field": "Notify_Via_Email", "notify_text_field": "Notify_Via_Text",
                "yes_value": "Yes", "subscriptions_field": "Notification_Subscriptions",
                "first_name_field": "First_Name", "last_name_field": "Last_Name"},
  "incident_classes": {"Active": "real", "Test": "test", "Automated Test": "automated_test"},
  "subscriptions": {
    "New Incidents":                                   ["new_incident:real"],
    "New Incidents and Incident Updates":              ["new_incident:real", "incident_update:real"],
    "New Incidents, Incident Updates and Test Incidents":
      ["new_incident:real", "incident_update:real", "new_incident:test", "incident_update:test"],
    "New Incidents, Incident Updates, Test Incidents, and Automated Test Incidents":
      ["*:real", "*:test", "*:automated_test"]
  },
  "site_url": "https://…", "incident_url_template": "{site}/dashboard?incident={OBJECTID}",
  "email": {"from": "…", "from_name": "OWERS", "template_id": "d-…"},
  "sms":   {"from": "MG…", "studio_flow_sid": "FW…"}
}
```

**Matching subscription values:** values are matched against the configured codes, never
split on commas. The codes themselves contain commas, so `"New Incidents, Incident Updates
and Test Incidents"` would split into nonsense. A value that matches no configured code (a
domain value added later) is treated as "receives nothing" and **raises an admin alert**, so
a forgotten mapping is loud, not silent. Codes not listed (`Never`, `N/A`) receive nothing.

## 7. Storage and platform

- **D1 tables:**
  - `events`: the claim, status, class, timestamps.
  - `deliveries`: per recipient and channel, with provider id or error.
  - `trigger_log`: every arrival, with its source and its delay since `CreationDate`.
  - `poll_state`.
- **Queues:** `notify-events` and a dead-letter queue.
- **Cron:** `* * * * *`. It polls each tenant, re-queues stuck events, and checks webhook
  health.
- **Requires the Workers Paid plan** (Queues, plus enough subrequests to fan out to every
  recipient).
- **Stack:** TypeScript, Wrangler, `fetch`-only clients (no Node SDKs), Vitest with the
  Workers pool, and mocked ArcGIS, SendGrid and Twilio in tests.

## 8. Webhook reliability experiment

What the research found, from Esri docs and community:
- **Prerequisites:**
  - Change tracking must be enabled on the layer, and it can't be turned off while a webhook
    exists.
  - It may conflict with Sync (offline); this is unverified for ArcGIS Online.
- **Batching and latency:**
  - Deliveries are batched on a schedule with a 30-second minimum.
  - Real latency is reported as 1–5 minutes, with community reports of hours-long delays and
    bursts.
  - The "slow compared to Survey123" bug is marked *Will Not Be Addressed*.
- **Payload:**
  - It contains no attributes, only a `changesUrl` to an async `extractChanges`.
  - A `NoContent` test ping must be ignored.
- **Retries and deactivation:**
  - By default there are **no retries** (configurable up to 5).
  - The webhook **auto-deactivates after 5 consecutive failures** (org setting).
  - A slow 200 response causes redelivery.
- **Edits through a view** may not fire a webhook on the source layer.
- **Power Automate** adds its own layer of failures, which may explain your boss's results.

Plan:
1. Enable change tracking on Incidents and Incident Updates, after checking for Sync use.
2. Create `FeaturesCreated` webhooks on both layers, pointing at the Worker. Capture the
   first deliveries to pin down the signature format.
3. Run for 2–4 weeks alongside the poller. The poller and direct call give the ground truth,
   because every record they see is in `trigger_log`.
4. Report per record: whether the webhook saw it and with what delay, duplicates, and
   deactivations (the Worker checks `active` and `notificationStatus` every hour and alerts
   on deactivation).
5. Decide: keep it as a cross-check, make it primary, or drop it.

## 9. Operations

- **Admin alerts** are operator emails about the Worker itself, sent through SendGrid with
  a plain built-in message (no customer template), using `ALERT_SENDGRID_API_KEY` from
  `ALERT_FROM_EMAIL`. Every alert is also logged at error level. If the email fails, the
  alert is not throttled, so the next occurrence tries again. Recipients are stored in **Workers KV**
  and can be edited at any time in the Cloudflare dashboard, with no deploy:
  - `alerts:global` is a JSON array of emails (the dev team) that receives alerts for every
    tenant.
  - `alerts:tenant:{slug}` is a JSON array of emails (e.g. key customer staff) that receives
    only that tenant's alerts.
  - KV changes reach every location within about 60 seconds.
  - If KV can't be read, alerts fall back to the `ALERT_FALLBACK_EMAIL` var.
- Admin alerts are sent for:
  - an event in the dead-letter queue (FAILED, or PARTLY FAILED with the sent counts)
  - a SendGrid or Twilio config problem (key, sender, template or flow), or a channel the
    tenant hasn't set up
  - contact addresses refused by a provider (warning, by OBJECTID)
  - an unmapped subscription or incident type value
  - an ArcGIS auth failure
  - a deactivated webhook
  - a poller that hasn't completed in 5 minutes (from a cron heartbeat)
- **Every alert is written for two readers,** a developer and a GIS manager. It has five
  sections: WHAT HAPPENED, WHAT IT MEANS (for notifications), WHAT TO CHECK (in ArcGIS terms
  where it's an ArcGIS problem), FACTS (ids, field values, error code, URL and response),
  and WHERE TO LOOK (a Workers Logs filter and a timeline query).
- **The event timeline** (D1 `event_log`) records every step of every event as one
  plain-English sentence, plus JSON detail:
  - the attempt and which trigger reported it
  - which record was loaded (OBJECTID, GlobalID, creation time)
  - the type value and the class it maps to
  - recipient counts, and each contact left out with the reason (by OBJECTID and GlobalID)
  - bad emails or phones per contact, and stale watershed links
  - every error, with its ArcGIS code, URL, request parameters (never tokens), response
    snippet and stack
  - alerts sent or suppressed
- Each timeline line is also a structured Workers Log entry. Workers Logs keeps only a few
  days; the D1 timeline is permanent.
- **No PII outside ArcGIS** (decided 2026-12-21):
  - **Allowed outside ArcGIS:** contacts are identified only by OBJECTID and GlobalID, in D1,
    Workers Logs, alert emails and tenant config. Names, emails and phones are read from
    ArcGIS at send time, held in memory and never stored, logged or put in alerts.
  - **Not repeated:** an invalid email or phone is reported as "not a valid email address",
    without the value.
  - **Dry run** names its allowed contacts by GlobalID.
  - **SendGrid and Twilio necessarily receive the addresses** to deliver, so their message
    history holds them.
  - **The admin-alert recipient list in KV** (staff emails, by your decision) is the other
    exception.
  - Tested: a test fails if any contact name, email or phone appears anywhere in D1.
- `GET /v1/{tenant}/events/{globalId}` (admin) shows what happened to one incident: the
  triggers seen, the timeline and the result of each send. Until then: query `event_log` with
  `wrangler d1 execute`.
- **Dry-run mode per tenant** resolves recipients and renders data but sends only to a test
  allowlist. Use it in the test environment and during cutover.

## 10. Decisions and open questions

Decided (2026-12-20):
- **One subscription value per contact.** Each code bundles several kinds of notification,
  as in legacy.
- **Automated tests are deferred to the end.** They're for Puppeteer tests, possibly marked
  by a hidden incident field or a name tag. Until then, `automated_test` is a class with no
  source.
- **Incident link:** `{site}/dashboard?incident={OBJECTID}`, built from the tenant's
  `site_url`. The ExB widget will read the parameter.
- **Secondary_Email is not notified.**
- **Workers Paid plan ($5/month):** the company account already has it.
- **Field Maps is planned only.** The OBJECTID poller covers it, online or offline.
- **The direct call is the primary trigger.** The poller is the path for non-OWERS editors
  and the backstop; webhooks are optional.
- **"Test Incidents" includes updates to test incidents.**
- **Admin alert recipients are stored in Workers KV** (§9).

Decided (2026-12-21):
- **No PII outside ArcGIS** (§9).
- **QA site:** `https://owers-upgrade-qa.arcgiscms.com`. The repo is `OWERS-notification-worker`;
  Cloudflare and npm names are lowercase (`owers-notification-worker`).
- **Twilio account:** each customer has its own Twilio account, set up when they join.
  Today's account is used only by this customer.
  - The existing A2P-registered setup stays untouched.
  - Customer staff get the built-in **Studio Admin** role (Studio pages only) to edit the
    flow.
  - The SMS wording rules are agreed with the customer directly.
- **Email sender:** `OWERS@woodlandsg.com`, with domain authentication on `woodlandsg.com`
  (the developer has DNS access).
- **Send history** lives in SendGrid and Twilio. Studio keeps executions for 30 days; the
  customer will say how far back they need. If 30 days isn't enough, a monthly export is
  added.
  - The Worker keeps only provider ids per contact OBJECTID, enough to find any send while
    the provider still has it.
  - No delivery webhooks for now.
- **Provider setup and test plan:** `docs/provider-setup.md`.

Decided (2026-12-23):
- **SMS: logic in the flow, wording in plain custom messages.** The customer understands
  data and variables but works through software; the goal is that they edit confidently on
  their own.
  - The branching (new vs update, real / test / automated test) is drawn in the Studio flow
    with *Split Based On* widgets, visible and editable in the flow editor.
  - Six Send Message widgets, one per combination, each with a custom body of plain text
    and `{{flow.data.…}}` variables. No `{% %}` logic in message text.
  - We agree a variable list with the customer (`provider-templates/README.md`).
  - Tried and set aside: Content Templates. Each variable must be mapped by hand in the
    widget, a new place needing support. Liquid tags in one body: they work, but logical
    operators in the text would make customers hesitant.
  - Texts get one-line values (line breaks, tabs, 4+ spaces become one space); empty values
    show as `''` like legacy. Keeps Content Templates possible later.
  - Customer staff need only **Studio Admin**. Edits go live when they click Publish.
- Verified 2026-12-22/23 on the company A2P account:
  - the six-message starter flow: imported, published, and every combination sent and read
    correctly
  - From as `+1…` and as the Messaging Service `MG…`
  - a Restricted API key; a Studio Admin user's edit and publish being what the API runs
  - Liquid `if/elsif` in a custom body (works, though no longer used)
  - the test new-incident text arriving as one message

Open:
- SendGrid plan (the manager mentioned ~$20/month, likely Essentials). Limited teammate
  permissions for customer staff need Pro.
- To verify on the real accounts (`docs/provider-setup.md` §4):
  - the Studio Admin role's reach (can't see numbers, Messaging Services, Trust Hub)
