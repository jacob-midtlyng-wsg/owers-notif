/*
 npm run send:test -- <slug> [--email <address>] [--sms <phone>]
                             [--incident <OBJECTID> | --update <OBJECTID>]
                             [--as <event_type>:<class>] [--from <+1… | MG…>] [--show-data]

 Sends ONE real message per channel to the address/number you give, through
 the tenant's real SendGrid template and Studio flow, with exactly the data the
 Worker would send. Contacts are never read or messaged.
   default         a made-up sample incident (the legacy example values)
   --incident N    incident OBJECTID N, read live from ArcGIS
   --update N      incident update OBJECTID N with its incident, read live
   --as K          pretend it is K, e.g. incident_update:real,
                   new_incident:automated_test (to try every template branch)
   --from S        text from S instead of the tenant's sms.from (to try a
                   Messaging Service SID vs the number)
   --show-data     print the template data that was sent
 Tagged with the SendGrid category "owers-send-test".
*/
import { ArcGISClient } from '../src/arcgis/client'
import { ProviderError } from '../src/providers/errors'
import { sendTemplateMail } from '../src/providers/sendgrid'
import { createExecution } from '../src/providers/twilio'
import { classify } from '../src/records/classify'
import { loadRecord, watershedName, type LoadedRecord } from '../src/records/load'
import { isEmail, toE164 } from '../src/recipients/phone'
import { buildEventData, forRecipient, pickTemplate, smsSafe } from '../src/templates/data'
import { CLASSES, EVENT_TYPES, type EventType, type IncidentClass } from '../src/tenants/schema'
import { loadTenantFile, requireSecret } from './lib'
import { sampleIncident, sampleUpdate } from './sample'

const USAGE = 'npm run send:test -- <slug> [--email <address>] [--sms <phone>] [--incident <OBJECTID> | --update <OBJECTID>] [--as <event_type>:<class>] [--from <+1… | MG…>] [--show-data]'
const args = process.argv.slice(2)
const tenant = loadTenantFile(args[0], USAGE)
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined }
const die = (msg: string): never => { console.error(msg); process.exit(2) }

const email = opt('email')
const phoneArg = opt('sms')
if (!email && !phoneArg) die(`give --email and/or --sms\nusage: ${USAGE}`)
if (email && !isEmail(email)) die('--email is not a valid email address')
const phone = phoneArg ? toE164(phoneArg) ?? die('--sms is not a usable phone number') : undefined

// --- the record -----------------------------------------------------------------
let eventType: EventType = 'new_incident'
let cls: IncidentClass = 'test'
let incident: LoadedRecord = sampleIncident()
let update: LoadedRecord | undefined
let wsName = 'McKenzie'
let createdAt: number | undefined = Date.now()

const liveId = opt('incident') ?? opt('update')
if (liveId) {
	const kind = opt('incident') ? 'incident' : 'update'
	const client = new ArcGISClient(tenant, requireSecret('ARCGIS_CLIENT_SECRET', tenant.slug))
	const layerId = kind === 'incident' ? tenant.incident.layer_id : tenant.update.layer_id
	const layer = await client.layerInfo(layerId)
	const [row] = await client.query(layerId, { where: `${layer.objectIdField} = ${Number(liveId)}` })
	if (!row) die(`no ${kind} with OBJECTID ${liveId} in layer ${layerId}`)
	const loaded = await loadRecord(client, tenant, kind, String(row![layer.globalIdField ?? 'GlobalID']))
	if (loaded.status !== 'ok') die(`could not load the ${kind}: ${loaded.status}`)
	if (loaded.status === 'ok') {
		incident = loaded.incident
		update = loaded.update
		createdAt = loaded.createdAt
		const c = classify(tenant, kind, incident.attributes)
		eventType = c.eventType
		if (c.status === 'ok') cls = c.incidentClass
		else console.log(`note: this incident's ${tenant.incident.type_field} is not notified (${c.status}); sending as "${cls}" anyway`)
		wsName = await watershedName(client, tenant, incident.attributes[tenant.incident.watershed_field]) ?? ''
	}
} else if (opt('as')?.startsWith('incident_update')) {
	update = sampleUpdate()
}

const as = opt('as')
if (as) {
	const [e, c] = as.split(':') as [EventType, IncidentClass]
	if (!EVENT_TYPES.includes(e) || !CLASSES.includes(c)) die(`--as must be <${EVENT_TYPES.join('|')}>:<${CLASSES.join('|')}>`)
	eventType = e
	cls = c
	if (e === 'incident_update' && !update) update = sampleUpdate()
}

const data = forRecipient(
	buildEventData({ tenant, eventType, incidentClass: cls, incident, update, watershedName: wsName, createdAt }),
	{ contactId: '', objectId: null, firstName: 'Test', lastName: 'Recipient', subscription: 'send:test', attributes: {} })

console.log(`Sending a ${cls.replace('_', ' ')} ${eventType.replace('_', ' ')} (${liveId ? `${opt('incident') ? 'incident' : 'update'} OBJECTID ${liveId}` : 'sample data'}) for tenant ${tenant.slug}`)
if (args.includes('--show-data')) console.log(JSON.stringify(data, null, 2))

let failed = false
const report = (e: unknown) => { failed = true; console.log(`  FAILED: ${e instanceof ProviderError ? `${e.message}${e.moreInfo ? ` (${e.moreInfo})` : ''}` : String(e)}`) }

if (email) {
	if (!tenant.email) die(`tenants/${tenant.slug}.json has no "email" block`)
	const cfg = tenant.email!
	const templateId = pickTemplate(cfg.template_id, eventType, cls)
	console.log(`\nEmail: template ${templateId}, from ${cfg.from_name} <${cfg.from}>`)
	try {
		const res = await sendTemplateMail(requireSecret('SENDGRID_API_KEY', tenant.slug), {
			from: { email: cfg.from, name: cfg.from_name },
			...(cfg.reply_to ? { replyTo: { email: cfg.reply_to } } : {}),
			templateId,
			personalizations: [{ to: { email: email! }, data }],
			categories: ['owers', 'owers-send-test', tenant.slug, eventType, cls],
		})
		console.log(`  accepted by SendGrid (HTTP ${res.status}), message id ${res.messageId ?? '?'}`)
		console.log('  check your inbox (and spam folder); SendGrid > Activity shows the delivery result')
	} catch (e) { report(e) }
}

if (phone) {
	if (!tenant.sms) die(`tenants/${tenant.slug}.json has no "sms" block`)
	const cfg = tenant.sms!
	const flowSid = pickTemplate(cfg.studio_flow_sid, eventType, cls)
	const from = opt('from') ?? cfg.from
	if (!/^(\+[1-9]\d{7,14}|MG[0-9a-f]{32})$/.test(from)) die('--from must be +<digits> or MG<32 hex>')
	console.log(`\nText: Studio flow ${flowSid}, from ${from}`)
	try {
		const sid = await createExecution({ keySid: cfg.api_key_sid, keySecret: requireSecret('TWILIO_API_KEY_SECRET', tenant.slug) },
			{ flowSid, to: phone, from, parameters: smsSafe(data) })
		console.log(`  execution ${sid} started`)
		console.log(`  Twilio Console > Studio > Flows > the flow > Executions > ${sid} shows each step and the message sent`)
	} catch (e) { report(e) }
}

process.exitCode = failed ? 1 : 0
