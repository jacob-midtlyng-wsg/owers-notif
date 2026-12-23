# Message templates: what the Worker sends and how to edit it

The Worker decides **who** gets a notification (from ArcGIS) and sends each recipient the
data below. **What the message says** is entirely in these templates, which the customer
can edit in SendGrid and Twilio without a code change:

| Channel | Where it lives | Template language | Starter file |
|---|---|---|---|
| Email | SendGrid > Email API > Dynamic Templates | Handlebars | `sendgrid/incident.html`, `sendgrid/subject.txt` |
| Text | Twilio Console > Studio > Flows: one Send Message widget per kind of message | Plain text with `{{ }}` variables | `twilio/studio-flow.json` (import as a new flow) |

The same data reaches both. In SendGrid write `{{incident.River}}`. In Studio write
`{{flow.data.incident.River}}`.

**How the text flow is laid out.** The flow chooses the message; the messages just hold
wording:

- *split_event_type* sends new incidents one way and updates the other.
- *split_new_incident_class* / *split_incident_update_class* then split on real, test and
  automated test.
- Six Send Message widgets hold the wording: `new_incident_real`, `new_incident_test`,
  `new_incident_automated_test`, `incident_update_real`, `incident_update_test`,
  `incident_update_automated_test`. To change a message, open its widget, edit the
  **Message Body**, then **Publish** the flow (nothing changes until you publish).
- Message text is plain text plus variables. No `{% %}` logic is needed.
- In texts, every value is on one line: line breaks and tabs in what people typed become
  spaces. An empty field is empty, so `Road: '{{flow.data.incident.Road}}'` shows
  `Road: ''`.

## The data

| Field | Example | Notes |
|---|---|---|
| `event_type` | `new_incident` / `incident_update` | |
| `incident_class` | `real` / `test` / `automated_test` | from the incident's Type, via the tenant config |
| `is_update`, `is_real`, `is_test`, `is_automated_test` | `true` / `false` | `is_test` is true for test and automated test. **In Studio, split on `event_type` and `incident_class` instead**: whether Studio keeps true/false as booleans is not verified. |
| `incident_url` | `https://…/dashboard?incident=215041` | |
| `minutes_since_created` | `0` | larger when a notification was delayed |
| `incident.<Field>` | `incident.River_Mile` → `44.8` | every incident field by field name, as a person reads it: coded values as their names, dates as `Dec 18, 2026, 4:12 PM PST`, empty as `""`. `incident.Watershed` is the watershed's name. |
| `incident_fields` | `[{name, label, value}, …]` | the same, in layer order, with the field alias as `label`. Loop over it to print "all fields"; new fields added to the layer appear automatically. |
| `incident_fields_filled` | | the same without empty values |
| `incident_raw.<Field>` | `incident_raw.Material` → `3` | stored values (codes, epoch milliseconds) |
| `watershed.name` | `McKenzie` | |
| `update.<Field>`, `update_fields`, `update_fields_filled`, `update_raw` | `update.Notes` | only for `incident_update` |
| `recipient.first_name`, `recipient.last_name`, `recipient.subscription` | | the contact receiving this message |

Left out: OBJECTID, GlobalID, editor tracking fields (created/edited user and date) and
shape fields.

## Rules for editing

- **Test before publishing.** `npm run send:test -- <tenant> --email you@… --sms +1…`
  sends one message through the live template to you only. Add `--as incident_update:test`,
  `--as new_incident:automated_test` and so on to try each branch. Add `--incident <OBJECTID>`
  to use a real incident.
- **Twilio Studio has no documented "revert".** Keep `twilio/studio-flow.json` as the
  reference copy: after editing the live flow, export it (flow > Export JSON) and commit it here.
- **SendGrid keeps versions.** Make a new version, test it, then "Make Active". Activating
  the previous version is the rollback.
- **SMS text must stay within the registered A2P use case.** Wording changes are fine, but
  changing what the messages are for is not.
- **Long texts cost more.** A text over 160 plain characters (70 if it contains any emoji or
  special character) is billed as several segments. The legacy-style text is about 4–6
  segments.
