/*
 Template data and sending (SendGrid + Twilio Studio), against the fake
 feature service and fake providers (test/fakeProviders.ts) with a real local D1.
*/
import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import example from '../tenants/example.json'
import { clearArcGISCaches } from '../src/arcgis/client'
import { eventTimeline } from '../src/db/eventLog'
import { claimEvent, getEvent } from '../src/db/ledger'
import { processEvent } from '../src/pipeline/process'
import { redact } from '../src/providers/errors'
import { COMBINATIONS, routeFor } from '../scripts/flowRoute'
import { buildEventData, forRecipient, incidentUrl, isSystemField, pickTemplate, smsSafe } from '../src/templates/data'
import { tenantSchema, type Tenant } from '../src/tenants/schema'
import { normKey } from '../src/util/keys'
import { fakeService, type FakeService } from './fakeArcgis'
import { fakeAll, fakeProviders, sgError, twError, type FakeProviders } from './fakeProviders'
import { contactId, INC_REAL, INC_TEST, serviceLayers, UPD_REAL } from './fixtures/service'

const base = tenantSchema.parse(example)
const live: Tenant = { ...base, dry_run: false }
const layers = serviceLayers()
const incidentRecord = { layer: layers[0]!.info, attributes: layers[0]!.rows[0]! }

describe('template data', () => {
	const data = buildEventData({
		tenant: base, eventType: 'new_incident', incidentClass: 'real', incident: incidentRecord,
		watershedName: 'McKenzie', createdAt: 1797600000000, now: 1797600000000 + 5 * 60000,
	})

	it('gives display values: coded names, Pacific dates, watershed name, "" for null', () => {
		expect(data.incident.Severity).toBe('Unknown')
		expect(data.incident.Incident_Date).toMatch(/^Dec \d+, 2026, \d+:\d\d (AM|PM) PST$/)
		expect(data.incident.Watershed).toBe('McKenzie')
		expect(data.incident.River_Mile).toBe('44.8')
		expect(data.incident.Notes).toBe('')
		expect(data.incident_raw.Severity).toBe('U')
		expect(data.watershed.name).toBe('McKenzie')
		expect(data.minutes_since_created).toBe(5)
	})
	it('leaves out system fields and keeps layer order with aliases', () => {
		const names = data.incident_fields.map(f => f.name)
		expect(names).toEqual(['Incident_Name', 'Status', 'Watershed', 'Severity', 'Incident_Date', 'River_Mile', 'Notes'])
		expect(data.incident_fields[0]).toEqual({ name: 'Incident_Name', label: 'Incident Name', value: 'real' })
		expect(data.incident_fields_filled.map(f => f.name)).not.toContain('Notes')
		const layer = layers[0]!.info
		expect(isSystemField(layer, { name: 'created_date', type: 'esriFieldTypeDate' })).toBe(true)
		expect(isSystemField(layer, { name: 'Shape__Length', type: 'esriFieldTypeDouble' })).toBe(true)
	})
	it('sets the branching flags', () => {
		expect(data).toMatchObject({ event_type: 'new_incident', incident_class: 'real', is_update: false, is_real: true, is_test: false, is_automated_test: false })
		const t = buildEventData({ tenant: base, eventType: 'incident_update', incidentClass: 'automated_test', incident: incidentRecord, update: { layer: layers[6]!.info, attributes: layers[6]!.rows[0]! }, watershedName: '' })
		expect(t).toMatchObject({ is_update: true, is_real: false, is_test: true, is_automated_test: true })
		expect(t.update?.Notes).toBe('update')
		expect(t.update_fields?.map(f => f.name)).toEqual(['Notes', 'Incident_GUID'])   // CreationDate is editor tracking
	})
	it('fills the incident link', () => {
		expect(data.incident_url).toBe('https://owers.example.com/dashboard?incident=1')
		expect(incidentUrl({ ...base, site_url: 'https://x.org/', incident_url_template: '{site}/i/{Incident_Name}?w={Missing}' }, { Incident_Name: 'a b&c' }))
			.toBe('https://x.org/i/a%20b%26c?w=')
	})
	it('picks a template per event and class, else the default', () => {
		const ref = { default: 'd-default', 'new_incident:test': 'd-test' }
		expect(pickTemplate(ref, 'new_incident', 'test')).toBe('d-test')
		expect(pickTemplate(ref, 'incident_update', 'test')).toBe('d-default')
		expect(pickTemplate('d-one', 'incident_update', 'real')).toBe('d-one')
	})
})

describe('smsSafe', () => {
	it('puts text values on one line, keeps empty values and non-strings', () => {
		expect(smsSafe({ a: 'x\r\ny', b: 'x \n\n  y', c: 'x\ty', d: 'x    y', e: 'x   y', f: '', g: 3, h: [' a\nb'], i: null }))
			.toEqual({ a: 'x y', b: 'x y', c: 'x y', d: 'x y', e: 'x   y', f: '', g: 3, h: [' a b'], i: null })
	})
})

describe('redact', () => {
	it('removes emails and phone numbers from provider messages', () => {
		expect(redact("The 'To' number +15415551234 is not a valid phone number.")).toBe("The 'To' number [number] is not a valid phone number.")
		expect(redact('Does not contain a valid address: ann.x@example.com')).toBe('Does not contain a valid address: [email]')
		expect(redact('code 21211 at index 3')).toBe('code 21211 at index 3')
	})
})

describe('sending', () => {
	let svc: FakeService
	let p: FakeProviders

	beforeEach(async () => {
		clearArcGISCaches()
		svc = fakeService(serviceLayers())
		p = fakeProviders()
		await env.DB.batch(['event_log', 'deliveries', 'events', 'trigger_log', 'poll_state'].map(t => env.DB.prepare(`DELETE FROM ${t}`)))
		const keys = await env.SETTINGS.list()
		await Promise.all(keys.keys.map(k => env.SETTINGS.delete(k.name)))
	})

	const run = async (gid: string, tenant: Tenant = live, kind: 'incident' | 'update' = 'incident', eventId?: number) => {
		eventId ??= (await claimEvent(env.DB, { tenant: 'example', kind, globalId: normKey(gid)!, source: 'direct' }))!
		const out = await processEvent(env, { eventId, tenant: 'example', kind, globalId: normKey(gid)! },
			{ fetcher: fakeAll(svc, p), tenantLookup: () => tenant, sleep: async () => {} })
		return { eventId, out }
	}
	const deliveries = async (eventId: number) => (await env.DB.prepare(
		'SELECT contact_id, channel, status, provider_id, error FROM deliveries WHERE event_id = ?1 ORDER BY channel, contact_id').bind(eventId).all()).results
	const customerMails = () => p.mails.filter(m => m.auth === 'Bearer SG.test-key')
	const alertMails = () => p.mails.filter(m => m.auth === 'Bearer SG.alert-key')

	it('sends email in one SendGrid request and one Studio execution per text', async () => {
		svc.layers[0]!.rows.find(r => r.GlobalID === INC_REAL)!.Notes = 'Sheen at bridge.\r\n\tBoom    placed'
		const { eventId, out } = await run(INC_REAL)
		expect(out).toEqual({ outcome: 'ack' })

		// Ann (email+text), Bob (email), Ivy (text; her email is invalid)
		const [mail] = customerMails()
		expect(customerMails()).toHaveLength(1)
		expect(mail!.body).toMatchObject({
			from: { email: 'owers@example.com', name: 'OWERS' },
			template_id: 'd-00000000000000000000000000000000',
			categories: ['owers', 'example', 'new_incident', 'real'],
			custom_args: { tenant: 'example', event_id: String(eventId), kind: 'incident', record_globalid: normKey(INC_REAL) },
		})
		expect(mail!.body.personalizations.map((x: any) => x.to[0])).toEqual([
			{ email: 'ann@example.com', name: 'Ann Tester' }, { email: 'bob@example.com', name: 'Bob Tester' }])
		const annData = mail!.body.personalizations[0].dynamic_template_data
		expect(annData).toMatchObject({ recipient: { first_name: 'Ann', subscription: 'New Incidents' }, incident_url: 'https://owers.example.com/dashboard?incident=1', watershed: { name: 'McKenzie' } })
		expect(mail!.body.personalizations[0].custom_args).toEqual({ contact_id: contactId(1) })

		expect(p.executions.map(e => e.to).sort()).toEqual(['+15415550142', '+15415551234'])
		expect(p.executions[0]).toMatchObject({ flowSid: 'FW00000000000000000000000000000000', from: 'MG00000000000000000000000000000000' })
		expect(p.executions[0]!.auth).toBe(`Basic ${btoa('SK00000000000000000000000000000000:twilio-test-secret')}`)
		expect(p.executions[0]!.parameters).toMatchObject({ event_type: 'new_incident', incident: { Severity: 'Unknown' } })
		// texts get one-line values (Content Templates refuse line breaks, tabs, 4+ spaces); email keeps them
		expect(p.executions[0]!.parameters).toMatchObject({ incident: { Notes: 'Sheen at bridge. Boom placed' } })
		expect(annData.incident.Notes).toBe('Sheen at bridge.\r\n\tBoom    placed')

		expect(await deliveries(eventId)).toEqual([
			{ contact_id: contactId(1), channel: 'email', status: 'sent', provider_id: expect.stringMatching(/^msg\d+$/), error: null },
			{ contact_id: contactId(2), channel: 'email', status: 'sent', provider_id: expect.stringMatching(/^msg\d+$/), error: null },
			{ contact_id: contactId(1), channel: 'sms', status: 'sent', provider_id: expect.stringMatching(/^FN/), error: null },
			{ contact_id: contactId(9), channel: 'sms', status: 'sent', provider_id: expect.stringMatching(/^FN/), error: null },
		])
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'done', status_detail: 'email: 2 sent; text: 2 sent' })
	})

	it('an update carries the update and its incident', async () => {
		await run(UPD_REAL, live, 'update')
		const data = customerMails()[0]!.body.personalizations[0].dynamic_template_data
		expect(data).toMatchObject({ event_type: 'incident_update', is_update: true, update: { Notes: 'update' }, incident: { Incident_Name: 'real' } })
	})

	it('dry run sends only to dry_run_contact_ids and records the rest as held back', async () => {
		const { eventId } = await run(INC_REAL, base)
		expect(customerMails()[0]!.body.personalizations).toHaveLength(1)
		expect(p.executions.map(e => e.to)).toEqual(['+15415551234'])
		const rows = await deliveries(eventId)
		expect(rows.filter(r => r.status === 'suppressed')).toHaveLength(2)
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'done', status_detail: 'email: 1 sent, 1 held back (dry run); text: 1 sent, 1 held back (dry run)' })
	})

	it('a Twilio key problem retries, alerts, and the retry sends only what is missing', async () => {
		p.failExecution = () => twError(401, 20003, 'Authenticate')
		const first = await run(INC_REAL)
		expect(first.out).toEqual({ outcome: 'retry', delaySeconds: 30 })
		expect(customerMails()).toHaveLength(1)
		expect(await env.SETTINGS.get('alert-sent:example:provider_config:twilio')).not.toBeNull()
		const alert = alertMails().find(m => m.body.subject.includes('Twilio refused'))!
		expect(alert.body.subject).toMatch(/^\[OWERS example\] CRITICAL: Twilio refused to send/)
		expect(alert.body.content[0].value).toContain('API key SK00000000000000000000000000000000')
		expect(await getEvent(env.DB, first.eventId)).toMatchObject({ status: 'queued', status_detail: expect.stringMatching(/2 delivery\(ies\) not sent.*Twilio rejected the API key/) })

		p.failExecution = undefined
		const second = await run(INC_REAL, live, 'incident', first.eventId)
		expect(second.out).toEqual({ outcome: 'ack' })
		expect(customerMails()).toHaveLength(1)           // email not sent again
		expect(p.executions).toHaveLength(2)
		expect(await getEvent(env.DB, first.eventId)).toMatchObject({ status: 'done', attempts: 2 })
	})

	it('one refused address does not stop the others', async () => {
		p.failMail = body => body.personalizations.some((x: any) => x.to[0].email === 'bob@example.com')
			? sgError(400, [{ message: 'Does not contain a valid address.', field: `personalizations.${body.personalizations.length - 1}.to.0.email` }])
			: undefined
		const { eventId, out } = await run(INC_REAL)
		expect(out).toEqual({ outcome: 'ack' })
		const email = (await deliveries(eventId)).filter(r => r.channel === 'email')
		expect(email.map(r => r.status)).toEqual(['sent', 'failed'])
		expect(String(email[1]!.error)).not.toContain('bob@')
		expect(await env.SETTINGS.get(`alert-sent:example:contact_failures:${eventId}`)).not.toBeNull()
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'done', status_detail: 'email: 1 sent, 1 refused; text: 2 sent' })
	})

	it('a contact busy in the flow (409) is retried in place', async () => {
		p.failExecution = (_c, attempt) => (attempt === 1 ? twError(409, 20409, 'Execution already active') : undefined)
		const { out } = await run(INC_REAL)
		expect(out).toEqual({ outcome: 'ack' })
		expect(p.executions).toHaveLength(2)
	})

	it('a refused phone number fails that contact only, and is not echoed', async () => {
		p.failExecution = c => (c.to === '+15415550142' ? twError(400, 21211, "The 'To' number +15415550142 is not a valid phone number.") : undefined)
		const { eventId, out } = await run(INC_REAL)
		expect(out).toEqual({ outcome: 'ack' })
		const sms = (await deliveries(eventId)).filter(r => r.channel === 'sms')
		expect(sms.map(r => r.status)).toEqual(['sent', 'failed'])
		const dump = JSON.stringify([sms, await eventTimeline(env.DB, eventId)])
		expect(dump).not.toContain('5415550142')
	})

	it('SendGrid outage retries without sending texts twice', async () => {
		p.failMail = () => sgError(503, [{ message: 'Service Unavailable' }])
		const first = await run(INC_REAL)
		expect(first.out).toEqual({ outcome: 'retry', delaySeconds: 30 })
		expect(p.executions).toHaveLength(2)
		p.failMail = undefined
		await run(INC_REAL, live, 'incident', first.eventId)
		expect(customerMails()).toHaveLength(1)
		expect(p.executions).toHaveLength(2)
	})

	it('a tenant without sms settings alerts and keeps the texts waiting', async () => {
		const { sms: _, ...noSms } = live
		const { eventId, out } = await run(INC_TEST, noSms as Tenant)
		expect(out.outcome).toBe('retry')
		expect(await env.SETTINGS.get('alert-sent:example:missing_channel:sms')).not.toBeNull()
		expect((await deliveries(eventId)).filter(r => r.channel === 'sms').map(r => r.status)).toEqual(['pending'])
	})

	it('alert emails go out with the alert key, one personalization per admin, no tracking', async () => {
		await env.SETTINGS.put('alerts:global', JSON.stringify(['dev1@example.org', 'dev2@example.org']))
		await run(INC_REAL)                     // has an unmapped subscription -> critical alert
		const a = alertMails().find(m => m.body.subject.includes('Some New Code'))!
		expect(a.body.personalizations).toEqual([{ to: [{ email: 'dev1@example.org' }] }, { to: [{ email: 'dev2@example.org' }] }])
		expect(a.body.from.email).toBe('owers-alerts@example.com')
		expect(a.body.tracking_settings.click_tracking.enable).toBe(false)
		// the timeline records that it was emailed, and to how many, not to whom
		const rows = await eventTimeline(env.DB, (await env.DB.prepare('SELECT id FROM events').first<{ id: number }>())!.id)
		expect(JSON.stringify(rows)).not.toContain('dev1@')
	})
})

describe('starter templates', async () => {
	const flow = (await import('../provider-templates/twilio/studio-flow.json')).default
	const html = (await import('../provider-templates/sendgrid/incident.html?raw')).default
	const subject = (await import('../provider-templates/sendgrid/subject.txt?raw')).default
	const { sampleIncident, sampleUpdate } = await import('../scripts/sample')
	const data = forRecipient(buildEventData({
		tenant: base, eventType: 'incident_update', incidentClass: 'test', incident: sampleIncident(), update: sampleUpdate(), watershedName: 'McKenzie',
	}), { contactId: '', objectId: null, firstName: 'A', lastName: 'B', subscription: 'S', attributes: {} })
	const has = (path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), data) !== undefined

	const sends = flow.states.filter(s => s.type === 'send-message')
	it('the starter flow routes each of the six combinations to its own message', () => {
		expect(sends).toHaveLength(6)
		for (const [eventType, cls] of COMBINATIONS) {
			const route = routeFor(flow.states, { event_type: eventType, incident_class: cls })
			expect(route.kind === 'send' && route.widget.name, `${eventType}:${cls}`).toBe(`${eventType}_${cls}`)
		}
		expect(routeFor(flow.states, { event_type: 'new_incident', incident_class: 'other' }).kind).toBe('none')
	})
	it('the starter messages have no Liquid logic and use only fields the Worker sends', () => {
		for (const send of sends) {
			const body = (send.properties as { body: string }).body
			expect(body, send.name).not.toMatch(/{%/)
			const paths = [...body.matchAll(/flow\.data\.([\w.]+)/g)].map(m => m[1]!)
			expect(paths.length).toBeGreaterThan(10)
			for (const p of paths) expect(has(p), `${send.name}: ${p}`).toBe(true)
			expect(/^THIS IS A(N AUTOMATED)? TEST INCIDENT/.test(body), send.name).toBe(!send.name.endsWith('_real'))
			expect(body.includes('flow.data.update.'), send.name).toBe(send.name.startsWith('incident_update'))
		}
	})
	it('the email template and subject use only fields the Worker sends', () => {
		const text = `${html}\n${subject}`.replace(/{{#each [\s\S]*?{{\/each}}/g, '')
		const paths = [...text.matchAll(/{{[#/]?(?:if |unless |equals |each )?([a-z_][\w.]*)/g)].map(m => m[1]!)
			.filter(p => !['if', 'unless', 'equals', 'each', 'else'].includes(p))
		expect(paths.length).toBeGreaterThan(5)
		for (const p of paths) expect(has(p), p).toBe(true)
	})
})
