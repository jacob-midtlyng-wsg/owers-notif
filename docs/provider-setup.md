# OWERS notifications: SendGrid and Twilio setup

What the OWERS notification Worker needs from SendGrid and Twilio, for one customer. The
Worker decides who is notified (from the customer's ArcGIS data) and hands each message to
SendGrid (email) or Twilio Studio (text). The wording lives in a SendGrid template and a
Studio flow, which the customer can edit.

**Status of each item:** ✅ tested on a real account · 📄 from the Twilio/SendGrid docs, not
yet tested by us. Testing began 2026-12-22 on the company A2P account.

## 1. SendGrid (email)

| # | What | Settings | Status |
|---|---|---|---|
| S1 | **Plan** | Pro or higher, if customer staff need logins limited to templates and activity (teammate permissions). Free and Essentials allow one teammate and no fine-grained permissions. | 📄 |
| S2 | **Sender** | Production: *Domain Authentication* for `woodlandsg.com` (Settings > Sender Authentication). It adds CNAMEs for `em####`, `s1._domainkey` and `s2._domainkey`, and suggests a `_dmarc` TXT record. **If `woodlandsg.com` already has a `_dmarc` record, keep ours and don't add theirs.** If another service already uses DKIM selector `s1`/`s2`, choose a custom selector. For testing only: *Single Sender Verification* of `OWERS@woodlandsg.com` (a confirmation email to that mailbox). | 📄 |
| S3 | **Mailbox** | `OWERS@woodlandsg.com` must be a real mailbox: people reply to alerts. | |
| S4 | **API key for the Worker** | Settings > API Keys > Create > *Restricted Access*: **Mail Send: Full**. Optional: **Template Engine: Read**, which lets our setup check confirm the template. Nothing else. Name: `owers-worker-<customer>`. | 📄 |
| S5 | **API key for admin alerts** | A separate restricted key, **Mail Send: Full** only, named `owers-alerts`. It is used for every customer, so it can come from our own account. Its from address must be verified there too. | 📄 |
| S6 | **Dynamic template** | Email API > Dynamic Templates > Create, then Add Version > Code Editor. Paste `provider-templates/sendgrid/incident.html` and use `provider-templates/sendgrid/subject.txt` as the subject. Then Make Active. | 📄 |
| S7 | **Customer logins** (optional) | Teammate with *Template Engine* (`templates.*`: Full) and *Email Activity* (`messages.read`: Read). No access to API keys, sender authentication or billing. Needs Pro (S1). | 📄 |
| S8 | **History** (optional) | The Email Activity Feed keeps events for a limited time. The *Email Activity History* add-on extends it to 30 days. | 📄 |

**Give the developer:** the template ID (`d-…`), the from address, and the **API key, set
directly as a Worker secret** (section 3). Don't send it by email or chat.

## 2. Twilio (text)

Use the **existing A2P-registered account**. Don't change its numbers, Messaging Services
or A2P registration.

| # | What | Settings | Status |
|---|---|---|---|
| T1 | **Studio flow** | Studio > Flows > Create new flow > *Import from JSON*. Paste `provider-templates/twilio/studio-flow.json`, then **Publish**. Name: `OWERS incident notification`. The flow splits on event type and incident class into six messages, one per combination. | ✅ 2026-12-23: imported, published, all six messages sent and read correctly |
| T2 | **Sender** | The A2P-registered number (E.164, `+1…`), or the Messaging Service (`MG…`) it belongs to. The Worker passes it as the execution's *From*. Twilio's API docs say a Messaging Service SID is allowed there for SMS; we'll test which one the Send Message widget uses. | ✅ both deliver: `+1…` (2026-12-22) and `MG…` (2026-12-23) |
| T3 | **API key for the Worker** | Account > API keys & tokens > Create API key. Prefer a *Restricted* key with Studio permissions to create Executions and read Flows. If restricted keys aren't offered, use a *Standard* key. **Never the account auth token.** Name: `owers-worker`. The secret is shown only once. | 📄 |
| T4 | **Customer logins** | Invite customer staff with the built-in **Studio Admin** role. Twilio's docs describe it as "full access to create, read, update and delete Flows and view Execution logs … access to only Studio pages on the Console". Phone numbers, Messaging Services and A2P (Trust Hub) need separate roles, so they can't change those. | 📄 test |
| T5 | **History** | Studio keeps each execution (who, when, the data, the message) for **30 days**. The docs don't give a retention period for the underlying message logs. If 30 days is not enough, we add a monthly export. | 📄 |

**Give the developer:** the account SID (`AC…`), the flow SID (`FW…`), the API key SID
(`SK…`), the sender (`+1…` or `MG…`), and **the API key secret, set directly as a Worker
secret** (section 3).

**Before giving customer staff Studio Admin:** agree with them that edits keep to the
registered A2P use case, and that they test with `send:test` before publishing.

## 3. Secrets: who sets them, where

Secrets never go into the repository, email or chat. Whoever holds a key sets it themselves.

| Secret | For local testing (`.dev.vars` in the project folder, never committed) | On the deployed Worker |
|---|---|---|
| SendGrid key (S4) | `SENDGRID_API_KEY__<TENANT>=…` | `npx wrangler secret put SENDGRID_API_KEY__<TENANT>` |
| Twilio key secret (T3) | `TWILIO_API_KEY_SECRET__<TENANT>=…` | `npx wrangler secret put TWILIO_API_KEY_SECRET__<TENANT>` |
| Alert key (S5) | `ALERT_SENDGRID_API_KEY=…` | `npx wrangler secret put ALERT_SENDGRID_API_KEY` |

`<TENANT>` is the tenant name in capitals, e.g. `DEV`.

## 4. Test plan (2026-12-22, on the A2P account)

1. Set the secrets in `.dev.vars`. Put the IDs in `tenants/dev.json` (the developer does this).
2. `npm run check:providers -- dev`: keys, permissions, template, published flow. It sends nothing.
3. `npm run send:test -- dev --email <yours> --sms <yours>`: one real email and text to you.
4. Repeat with `--as` for each branch: `new_incident:real`, `new_incident:test`,
   `new_incident:automated_test`, `incident_update:real`, `incident_update:test`. Check the
   test banner, the update section and the link.
5. Repeat with `--incident <OBJECTID>` for a real sandbox incident.

| To confirm | Why it matters | Result |
|---|---|---|
| Liquid `{% if %}` / `{% elsif %}` works in the Send Message body | Test vs real wording in one flow | ✅ works (2026-12-22), but the starter flow now uses split widgets instead (DESIGN.md §10) |
| From = `MG…` vs `+1…` both deliver through the A2P campaign | Which sender to configure (T2) | ✅ both work through the Send Message widget, 2026-12-23 |
| A restricted Twilio key can create executions (and read flows) | Least privilege (T3) | ✅ a Restricted key read the flow and started an execution, 2026-12-22 |
| A restricted SendGrid key with only Mail Send can send a dynamic template | Least privilege (S4) | |
| Handlebars `{{#equals}}` works in the subject line | Test/update subject prefixes | |
| A Studio Admin user can edit and publish the flow but can't see numbers or Messaging Services | Customer access without risk to A2P (T4) | in progress |
| How long the legacy-style text is in segments | Cost per text | ✅ the test new-incident text (sample data) arrived as one message |
