# OWERS Notifications Worker

Cloudflare Worker that sends OWERS incident and incident-update notifications through
SendGrid (email) and Twilio Studio (SMS). **`DESIGN.md` is the source of truth**: read it
before changing behavior, and update it when a design decision changes.

The OWERS app itself (ExB widgets, data model notes) is in `../owers`; its `CLAUDE.md`
describes the ArcGIS data model. Its code-review rules do NOT apply here.

## How we work

- Claude writes all code in this repo. The user declares and reviews **design** and tests
  behavior; they do not review code line by line.
- So: settle design questions with the user before building, record decisions in
  `DESIGN.md` §10, and report what was verified (tests, dry runs) vs not.
- Never deploy, create Cloudflare resources, set secrets, or call real ArcGIS / SendGrid /
  Twilio without the user asking.

## Commands

- `npm test`: Vitest inside the Workers runtime (local D1/KV, fake ArcGIS via injected fetch)
- `npm run typecheck`: app and test configs
- `npm run types`: regenerate `worker-configuration.d.ts` after changing `wrangler.jsonc`
- `npx wrangler deploy --dry-run --outdir .wrangler/dry`: bundle and config check
- `npm run check:tenant -- <slug>`: read-only check of a tenant config against its live
  service (needs `ARCGIS_CLIENT_SECRET__<SLUG>` in `.dev.vars`; prints no record contents)
- `npm run check:providers -- <slug>`: checks SendGrid and Twilio keys, template and flow
  (SendGrid sandbox mode; sends nothing)
- `npm run send:test -- <slug> --email … --sms … [--as event:class] [--incident N]`: sends
  ONE real message per channel to the given address only. Run it only when the user asks
  (it is a real send)

## Layout

- `src/tenants/`: tenant config schema (zod), registry, per-tenant secret names
- `src/arcgis/client.ts`: app-credential sign-in, layer JSON, paginated queries
- `src/records/`: load incident/update (+ parent via the service relationship), classify
- `src/recipients/`: subscription matching, phone/email checks, recipient resolution
- `src/db/ledger.ts`: D1 claim/dedupe and event status (`migrations/`);
  `src/db/deliveries.ts`: per-contact delivery rows
- `src/templates/data.ts`: the template data both providers receive
- `src/providers/`: SendGrid and Twilio Studio over fetch; failure kinds and redaction
- `src/pipeline/process.ts`: queue consumer body; `src/pipeline/send.ts`: sending;
  `src/alerts.ts`: admin alerts (emailed through SendGrid with the alert key)
- `provider-templates/`: starter SendGrid template and Studio flow, plus the field reference
- `docs/provider-setup.md`: SendGrid and Twilio account settings and the test plan
- `scripts/`: check-tenant, check-providers, send-test (run with tsx, read `.dev.vars`);
  `scripts/flowRoute.ts` follows a Studio flow's splits for each event/class combination
- `tenants/*.json`: one per customer; `tenants/example.json` is used by tests
- `test/fakeArcgis.ts` + `test/fixtures/service.ts`: in-memory feature service;
  `test/fakeProviders.ts`: in-memory SendGrid and Twilio

## Conventions

- Fetch is injected (`Fetcher`) into anything that calls out, so tests need no network.
- **No PII outside ArcGIS**: contacts appear in D1, logs, alerts and config only as
  OBJECTID/GlobalID. Names, emails and phones exist only in memory at send time (and at
  SendGrid/Twilio). Don't echo invalid values either; provider error text goes through
  `redact()`. Incident values (reporter names and phones) are not logged either: field
  names only. `test/pipeline.test.ts` checks D1.
- Never trust trigger payloads: they identify a record; the Worker re-reads it from ArcGIS.
- Compare GUIDs with `normKey`; query them with `guidLiteral`.
- Subscription codes contain commas: match whole codes, never split.
- Structured JSON logs via `src/util/log.ts`.
- Tabs for indentation.

## Build status

1. Done: project, ledger, queue/cron config, tenant config, ArcGIS client, record loading,
   classification, recipient resolution, admin alerts.
2. Done in code, tested with fakes: template data, SendGrid and Studio sending, alert
   emails, provider check and test-send scripts, starter templates. Next: verify on the real
   accounts (`docs/provider-setup.md` §4).
3. Next: direct call route with ArcGIS user-token check.
4. Then: OBJECTID poller, stuck-event requeue, heartbeat.
5. Then: webhook receiver + reliability logging.
6. Last: automated test incidents.
