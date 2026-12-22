/*
 ArcGIS client, record loading, recipient resolution and the queue consumer,
 against the fake feature service (test/fakeArcgis.ts) and a real local D1.
*/
import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import example from '../tenants/example.json'
import { ArcGISAuthError, ArcGISClient, clearArcGISCaches } from '../src/arcgis/client'
import { claimEvent, getEvent } from '../src/db/ledger'
import { eventTimeline } from '../src/db/eventLog'
import { failEvent, processEvent } from '../src/pipeline/process'
import { loadRecord } from '../src/records/load'
import { resolveRecipients } from '../src/recipients/resolve'
import { tenantSchema } from '../src/tenants/schema'
import { normKey } from '../src/util/keys'
import { fakeFetcher, fakeService, type FakeService } from './fakeArcgis'
import { fakeAll, fakeProviders } from './fakeProviders'
import {
	contactId, INC_HIST, INC_NOWS, INC_ODD, INC_REAL, INC_TEST, serviceLayers, UPD_ORPHAN, UPD_REAL,
} from './fixtures/service'

const tenant = tenantSchema.parse(example)
let svc: FakeService
let client: ArcGISClient

beforeEach(() => {
	clearArcGISCaches()
	svc = fakeService(serviceLayers())
	client = new ArcGISClient(tenant, 'test-secret', fakeFetcher(svc))
})

describe('ArcGIS client', () => {
	it('signs in once and reuses the token', async () => {
		await client.layerInfo(0)
		await client.layerInfo(6)
		expect(svc.issued).toBe(1)
		const tokenCall = svc.calls.find(c => c.url.endsWith('/oauth2/token'))!
		expect(tokenCall.params).toMatchObject({ grant_type: 'client_credentials', client_id: 'EXAMPLECLIENTID', client_secret: 'test-secret' })
	})
	it('refreshes the token once on 498', async () => {
		await client.layerInfo(0)
		svc.expired.add('tok1')
		await client.query(0, { where: '1=1' })
		expect(svc.issued).toBe(2)
	})
	it('throws ArcGISAuthError when sign-in is rejected', async () => {
		svc.rejectSignIn = true
		await expect(client.layerInfo(0)).rejects.toBeInstanceOf(ArcGISAuthError)
	})
	it('follows pagination', async () => {
		const rows = await client.query(7, { where: '1=1' })     // contacts page size is 2
		expect(rows).toHaveLength(9)
	})
})

describe('loadRecord', () => {
	it('loads an incident', async () => {
		const r = await loadRecord(client, tenant, 'incident', INC_REAL.toLowerCase())
		expect(r.status === 'ok' && r.incident.attributes.Incident_Name).toBe('real')
		expect(r.status === 'ok' && r.createdAt).toBe(1797600000000)
	})
	it('loads an update with its parent incident through the relationship', async () => {
		const r = await loadRecord(client, tenant, 'update', UPD_REAL)
		expect(r.status).toBe('ok')
		if (r.status !== 'ok') return
		expect(r.update?.attributes.Notes).toBe('update')
		expect(r.incident.attributes.Incident_Name).toBe('real')
	})
	it('reports orphans and missing records', async () => {
		expect((await loadRecord(client, tenant, 'update', UPD_ORPHAN)).status).toBe('orphan')
		expect((await loadRecord(client, tenant, 'incident', '{AAAAAAAA-0000-0000-0000-0000000000FF}')).status).toBe('not_found')
		expect((await loadRecord(client, tenant, 'incident', "x' OR 1=1 --")).status).toBe('not_found')
	})
})

describe('resolveRecipients', () => {
	const inc = (gid: string) => serviceLayers()[0]!.rows.find(r => r.GlobalID === gid)!

	it('new real incident: subscription, flags and addresses decide', async () => {
		const res = await resolveRecipients(client, tenant, inc(INC_REAL), 'new_incident', 'real')
		const byId = Object.fromEntries(res.recipients.map(r => [r.contactId, r]))
		expect(Object.keys(byId).sort()).toEqual([contactId(1), contactId(2), contactId(9)].sort())
		expect(byId[contactId(1)]).toMatchObject({ email: 'ann@example.com', phone: '+15415551234', firstName: 'Ann' })
		expect(byId[contactId(2)]).toMatchObject({ email: 'bob@example.com', phone: undefined })
		// Ivy: bad email but good phone -> SMS only, with a warning
		expect(byId[contactId(9)]).toMatchObject({ email: undefined, phone: '+15415550142' })
		expect(res.warnings).toContainEqual({ contactId: contactId(9), objectId: 9, detail: 'Notify_Via_Email is on, but Email is not a valid email address' })

		const reasons = Object.fromEntries(res.skipped.map(s => [s.contactId, s.reason]))
		expect(reasons).toEqual({
			[contactId(3)]: 'no_valid_address',        // text on, phone "555-12"
			[contactId(4)]: 'not_subscribed',          // Never
			[contactId(5)]: 'unmapped_subscription',
			[contactId(6)]: 'no_subscription',
			[contactId(8)]: 'email_off_text_off',
		})
		expect(res.unmappedSubscriptions).toEqual(['Some New Code'])
		// Gus is linked to another watershed only
		expect(res.recipients.find(r => r.contactId === contactId(7))).toBeUndefined()
	})
	it('test incident reaches only test subscribers', async () => {
		const res = await resolveRecipients(client, tenant, inc(INC_TEST), 'new_incident', 'test')
		expect(res.recipients.map(r => r.contactId)).toEqual([contactId(9)])
	})
	it('update reaches update subscribers', async () => {
		const res = await resolveRecipients(client, tenant, inc(INC_REAL), 'incident_update', 'real')
		expect(res.recipients.map(r => r.contactId).sort()).toEqual([contactId(2), contactId(9)].sort())
	})
	it('no watershed: nobody, flagged', async () => {
		const res = await resolveRecipients(client, tenant, inc(INC_NOWS), 'new_incident', 'real')
		expect(res).toMatchObject({ noWatershed: true, recipients: [] })
	})
})

describe('ledger and queue consumer', () => {
	const deps = () => ({ fetcher: fakeAll(svc, fakeProviders()), tenantLookup: (s: string) => (s === 'example' ? tenant : undefined), sleep: async () => {} })

	// D1 and KV persist across tests in a file: start each from empty
	beforeEach(async () => {
		await env.DB.batch(['event_log', 'deliveries', 'events', 'trigger_log', 'poll_state']
			.map(t => env.DB.prepare(`DELETE FROM ${t}`)))
		const keys = await env.SETTINGS.list()
		await Promise.all(keys.keys.map(k => env.SETTINGS.delete(k.name)))
	})

	async function claim(kind: 'incident' | 'update', gid: string, source: 'direct' | 'poller' = 'direct') {
		return claimEvent(env.DB, { tenant: 'example', kind, globalId: normKey(gid)!, source })
	}

	it('first trigger claims; the rest are logged only', async () => {
		const id = await claim('incident', INC_REAL)
		expect(id).toBeTypeOf('number')
		expect(await claim('incident', INC_REAL.toLowerCase(), 'poller')).toBeNull()
		const log = await env.DB.prepare('SELECT source, claimed FROM trigger_log WHERE global_id = ?1 ORDER BY id')
			.bind(normKey(INC_REAL)).all()
		expect(log.results).toEqual([{ source: 'direct', claimed: 1 }, { source: 'poller', claimed: 0 }])
	})

	it('resolves a new incident end to end', async () => {
		const eventId = (await claim('incident', INC_REAL))!
		const out = await processEvent(env, { eventId, tenant: 'example', kind: 'incident', globalId: normKey(INC_REAL)! }, deps())
		expect(out).toEqual({ outcome: 'ack' })
		expect(await getEvent(env.DB, eventId)).toMatchObject({
			status: 'done', event_type: 'new_incident', incident_class: 'real', recipient_count: 3,
			attempts: 1, record_created: 1797600000000,
		})
		// the unmapped subscription alert is throttled in KV
		expect(await env.SETTINGS.get('alert-sent:example:unmapped_subscription:Some New Code')).not.toBeNull()
	})

	it.each([
		[INC_HIST, 'incident', 'skipped', 'type Historical is not notified'],
		[INC_ODD, 'incident', 'skipped', 'unmapped type Drill'],
		[UPD_ORPHAN, 'update', 'skipped', 'update has no incident'],
	] as const)('%s -> %s', async (gid, kind, status, detail) => {
		const eventId = (await claim(kind, gid))!
		const out = await processEvent(env, { eventId, tenant: 'example', kind, globalId: normKey(gid)! }, deps())
		expect(out).toEqual({ outcome: 'ack' })
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status, status_detail: detail })
	})

	it('missing record retries, then gives up', async () => {
		const gid = 'AAAAAAAA-0000-0000-0000-0000000000FF'
		const eventId = (await claim('incident', gid))!
		const msg = { eventId, tenant: 'example', kind: 'incident' as const, globalId: gid }
		expect(await processEvent(env, msg, deps())).toEqual({ outcome: 'retry', delaySeconds: 30 })
		expect(await processEvent(env, msg, deps())).toEqual({ outcome: 'retry', delaySeconds: 60 })
		expect(await processEvent(env, msg, deps())).toEqual({ outcome: 'ack' })
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'skipped', attempts: 3 })
	})

	it('ArcGIS sign-in failure retries and alerts', async () => {
		svc.rejectSignIn = true
		const eventId = (await claim('incident', INC_TEST))!
		const out = await processEvent(env, { eventId, tenant: 'example', kind: 'incident', globalId: normKey(INC_TEST)! }, deps())
		expect(out).toEqual({ outcome: 'retry', delaySeconds: 30 })
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'queued', status_detail: expect.stringMatching(/sign-in failed/) })
		expect(await env.SETTINGS.get('alert-sent:example:arcgis_auth')).not.toBeNull()
	})

	it('writes a readable timeline for a resolved event', async () => {
		const eventId = (await claim('incident', INC_REAL))!
		await processEvent(env, { eventId, tenant: 'example', kind: 'incident', globalId: normKey(INC_REAL)! }, deps())
		const rows = await eventTimeline(env.DB, eventId)
		const steps = rows.map(r => `${r.level}:${r.step}`)
		expect(steps).toContain('info:attempt')
		expect(steps).toContain('info:load')
		expect(steps).toContain('info:classify')
		expect(steps).toContain('info:recipients')
		expect(steps).toContain('error:recipients')        // unmapped subscription
		expect(steps).toContain('warn:alert')              // alert recorded
		const summary = rows.find(r => r.step === 'recipients' && r.level === 'info')!
		expect(summary.message).toMatch(/^3 contact\(s\) will be notified \(2 by email, 2 by text\)/)
		// bad data is called out per contact, by OBJECTID, without repeating the value
		expect(rows.some(r => r.level === 'warn' && r.message.startsWith('Contact OBJECTID 9 '))).toBe(true)
	})

	it('stores and logs no PII: no names, emails or phones anywhere in D1', async () => {
		const eventId = (await claim('incident', INC_REAL))!
		await processEvent(env, { eventId, tenant: 'example', kind: 'incident', globalId: normKey(INC_REAL)! }, deps())
		const dump = JSON.stringify([
			(await env.DB.prepare('SELECT * FROM event_log').all()).results,
			(await env.DB.prepare('SELECT * FROM events').all()).results,
			(await env.DB.prepare('SELECT * FROM deliveries').all()).results,
			(await env.DB.prepare('SELECT * FROM trigger_log').all()).results,
		])
		const pii = serviceLayers()[7]!.rows.flatMap(r => [r.First_Name, r.Email, r.Mobile_Phone])
			.filter((v): v is string => typeof v === 'string' && v.length > 2)
		for (const v of pii) expect(dump, `found "${v}" in D1`).not.toContain(v)
		expect(dump).not.toContain('Tester')
	})

	it('alerts early when attempt 2 fails, not on attempt 1', async () => {
		const eventId = (await claim('incident', INC_REAL))!
		const msg = { eventId, tenant: 'example', kind: 'incident' as const, globalId: normKey(INC_REAL)! }
		// ArcGIS is down; SendGrid (for the alert email) is up
		const providers = fakeAll(svc, fakeProviders())
		const broken = (async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('sendgrid.com')
			? providers(input, init)
			: new Response('upstream exploded', { status: 502, statusText: 'Bad Gateway' })) as typeof fetch
		const failing = { ...deps(), fetcher: broken }

		expect(await processEvent(env, msg, failing)).toEqual({ outcome: 'retry', delaySeconds: 30 })
		expect(await env.SETTINGS.get(`alert-sent:example:failing:${eventId}`)).toBeNull()
		expect(await processEvent(env, msg, failing)).toEqual({ outcome: 'retry', delaySeconds: 60 })
		expect(await env.SETTINGS.get(`alert-sent:example:failing:${eventId}`)).not.toBeNull()

		const errors = (await eventTimeline(env.DB, eventId)).filter(r => r.level === 'error')
		const detail = JSON.parse(errors[0]!.detail!)
		expect(detail.error).toMatchObject({ code: 502, responseSnippet: 'upstream exploded' })
		expect(detail.error.url).toMatch(/oauth2\/token|FeatureServer/)
	})

	it('dead-letter: marks failed and alerts with the attempt errors', async () => {
		const eventId = (await claim('update', UPD_REAL))!
		await failEvent(env, { eventId, tenant: 'example', kind: 'update', globalId: normKey(UPD_REAL)! }, deps())
		expect(await getEvent(env.DB, eventId)).toMatchObject({ status: 'failed' })
		expect(await env.SETTINGS.get(`alert-sent:example:dlq:${eventId}`)).not.toBeNull()
	})
})


describe('checkTenant', () => {
	it('reports a matching config as clean, and unmapped domain values as errors', async () => {
		const { checkTenant } = await import('../src/tenants/check')
		const layers = serviceLayers()
		// give the fixture the real domains
		layers[0]!.info.fields.find(f => f.name === 'Status')!.domain = { type: 'codedValue', codedValues: ['Active', 'Test', 'Historical', 'Drill'].map(c => ({ name: c, code: c })) }
		layers[7]!.info.fields.find(f => f.name === 'Notify_Via_Email')!.domain = { type: 'codedValue', codedValues: ['Yes', 'No'].map(c => ({ name: c, code: c })) }
		layers[5] = { info: { id: 5, name: 'Watersheds', objectIdField: 'OBJECTID', fields: [{ name: 'GlobalID', type: 'esriFieldTypeGlobalID' }, { name: 'Name', type: 'esriFieldTypeString' }] }, rows: [] }
		const s = fakeService(layers)
		const findings = await checkTenant(tenant, new ArcGISClient(tenant, 'x', fakeFetcher(s)))
		const errors = findings.filter(f => f.level === 'error').map(f => f.message)
		expect(errors).toEqual([expect.stringMatching(/domain values not mapped.*"Drill"/)])
		expect(findings.some(f => f.message.startsWith('relationship: incidents.GlobalID -> updates.Incident_GUID'))).toBe(true)
		expect(findings.some(f => f.message === 'contacts: 9 row(s) readable')).toBe(true)
		// no record contents in the report
		expect(JSON.stringify(findings)).not.toContain('example.com')
	})
})
