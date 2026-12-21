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

## Layout

- `src/tenants/`: tenant config schema (zod), registry, per-tenant secret names
- `src/arcgis/client.ts`: app-credential sign-in, layer JSON, paginated queries
- `src/records/`: load incident/update (+ parent via the service relationship), classify
- `src/recipients/`: subscription matching, phone/email checks, recipient resolution
- `src/db/ledger.ts`: D1 claim/dedupe and event status (`migrations/`)
- `src/pipeline/process.ts`: queue consumer body; `src/alerts.ts`: admin alerts
- `tenants/*.json`: one per customer; `tenants/example.json` is used by tests
- `test/fakeArcgis.ts` + `test/fixtures/service.ts`: in-memory feature service

## Conventions

- Fetch is injected (`Fetcher`) into anything that calls out, so tests need no network.
- **No PII outside ArcGIS**: contacts appear in D1, logs, alerts and config only as
  OBJECTID/GlobalID. Names, emails and phones exist only in memory at send time (and at
  SendGrid/Twilio). Don't echo invalid values either. `test/pipeline.test.ts` checks D1.
- Never trust trigger payloads: they identify a record; the Worker re-reads it from ArcGIS.
- Compare GUIDs with `normKey`; query them with `guidLiteral`.
- Subscription codes contain commas: match whole codes, never split.
- Structured JSON logs via `src/util/log.ts`.
- Tabs for indentation.

## Build status

1. Done: project, ledger, queue/cron config, tenant config, ArcGIS client, record loading,
   classification, recipient resolution, admin alert plumbing (logs only).
2. Next: template data + SendGrid + Twilio Studio sending (and alert emails).
3. Then: direct call route with ArcGIS user-token check.
4. Then: OBJECTID poller, stuck-event requeue, heartbeat.
5. Then: webhook receiver + reliability logging.
6. Last: automated test incidents.
