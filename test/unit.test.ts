import { describe, expect, it } from 'vitest'
import example from '../tenants/example.json'
import { classify } from '../src/records/classify'
import { incidentUpdateKeys } from '../src/records/load'
import { isEmail, toE164 } from '../src/recipients/phone'
import { grants, matchSubscription } from '../src/recipients/subscriptions'
import { loadTenants } from '../src/tenants'
import { tenantSchema } from '../src/tenants/schema'
import { secretKey } from '../src/tenants/secrets'
import { normKey } from '../src/util/keys'
import { serviceLayers } from './fixtures/service'

const tenant = tenantSchema.parse(example)

describe('tenant config', () => {
	it('example tenant validates', () => {
		expect(tenant.slug).toBe('example')
	})
	it('rejects a malformed grant', () => {
		const bad = { ...example, subscriptions: { X: ['new_incident:real', 'updates:test'] } }
		expect(() => tenantSchema.parse(bad)).toThrow(/expected/)
	})
	it('rejects a service url that is not a FeatureServer', () => {
		expect(() => tenantSchema.parse({ ...example, service_url: 'https://x.com/MapServer' })).toThrow()
	})
	it('rejects duplicate slugs', () => {
		expect(() => loadTenants([example, example])).toThrow(/duplicate/)
	})
	it('secret names', () => {
		expect(secretKey('ARCGIS_CLIENT_SECRET', 'or-deq')).toBe('ARCGIS_CLIENT_SECRET__OR_DEQ')
	})
})

describe('subscriptions', () => {
	const full = 'New Incidents, Incident Updates, Test Incidents, and Automated Test Incidents'

	it('matches whole codes containing commas', () => {
		const m = matchSubscription(tenant, `  ${full} `)
		expect(m.status).toBe('mapped')
	})
	it('does not split on commas', () => {
		expect(matchSubscription(tenant, 'New Incidents, Incident Updates').status).toBe('unmapped')
	})
	it('empty and null receive nothing without an alert', () => {
		expect(matchSubscription(tenant, null).status).toBe('none')
		expect(matchSubscription(tenant, '').status).toBe('none')
	})
	it('Never and N/A map to no grants', () => {
		const m = matchSubscription(tenant, 'Never')
		expect(m.status === 'mapped' && m.grants).toEqual([])
	})
	it('grants with wildcards', () => {
		expect(grants(['new_incident:real'], 'new_incident', 'real')).toBe(true)
		expect(grants(['new_incident:real'], 'incident_update', 'real')).toBe(false)
		expect(grants(['*:test'], 'incident_update', 'test')).toBe(true)
		expect(grants(['*:test'], 'incident_update', 'automated_test')).toBe(false)
		expect(grants([], 'new_incident', 'real')).toBe(false)
	})
	it('the four legacy tiers', () => {
		const can = (code: string, e: 'new_incident' | 'incident_update', c: 'real' | 'test' | 'automated_test') => {
			const m = matchSubscription(tenant, code)
			return m.status === 'mapped' && grants(m.grants, e, c)
		}
		expect(can('New Incidents', 'new_incident', 'real')).toBe(true)
		expect(can('New Incidents', 'incident_update', 'real')).toBe(false)
		expect(can('New Incidents and Incident Updates', 'incident_update', 'real')).toBe(true)
		expect(can('New Incidents and Incident Updates', 'new_incident', 'test')).toBe(false)
		// decided 2026-12-20: Test Incidents includes updates to test incidents
		expect(can('New Incidents, Incident Updates and Test Incidents', 'incident_update', 'test')).toBe(true)
		expect(can('New Incidents, Incident Updates and Test Incidents', 'new_incident', 'automated_test')).toBe(false)
		expect(can(full, 'new_incident', 'automated_test')).toBe(true)
	})
})

describe('classify', () => {
	it('maps type codes to classes; updates take the incident class', () => {
		expect(classify(tenant, 'incident', { Status: 'Active' })).toEqual({ status: 'ok', eventType: 'new_incident', incidentClass: 'real' })
		expect(classify(tenant, 'update', { Status: 'Test' })).toEqual({ status: 'ok', eventType: 'incident_update', incidentClass: 'test' })
	})
	it('null class = known, never notified', () => {
		expect(classify(tenant, 'incident', { Status: 'Historical' }).status).toBe('not_notified')
	})
	it('unknown or empty type is unmapped (alert)', () => {
		expect(classify(tenant, 'incident', { Status: 'Drill' })).toMatchObject({ status: 'unmapped', typeValue: 'Drill' })
		expect(classify(tenant, 'incident', { Status: null })).toMatchObject({ status: 'unmapped', typeValue: null })
	})
	it('numeric codes match string keys', () => {
		const t = { ...tenant, incident_classes: { '1': 'real' as const } }
		expect(classify(t, 'incident', { Status: 1 }).status).toBe('ok')
	})
	it('does not match inherited object keys', () => {
		expect(classify(tenant, 'incident', { Status: 'constructor' }).status).toBe('unmapped')
	})
})

describe('phone and email', () => {
	it.each([
		['(541) 555-1234', '+15415551234'],
		['541.555.1234 x12', '+15415551234'],
		['1-541-555-1234', '+15415551234'],
		['+1 541 555 1234', '+15415551234'],
		['+44 20 7946 0958', '+442079460958'],
		['5415551234', '+15415551234'],
	])('%s -> %s', (raw, e164) => expect(toE164(raw)).toBe(e164))

	it.each(['555-12', '', 'call me', '0415551234', '15415551234567', null])('rejects %s', raw => {
		expect(toE164(raw)).toBeNull()
	})
	it('email check', () => {
		expect(isEmail('a@b.co')).toBe(true)
		expect(isEmail('not-an-email')).toBe(false)
		expect(isEmail('a b@c.com')).toBe(false)
	})
})

describe('keys and relationships', () => {
	it('normKey', () => {
		expect(normKey('{abcdef01-2345-6789-abcd-ef0123456789}')).toBe('ABCDEF01-2345-6789-ABCD-EF0123456789')
		expect(normKey('nope')).toBeNull()
	})
	it('reads incident -> update keys from the layer JSON', () => {
		const l = serviceLayers()
		expect(incidentUpdateKeys(l[0]!.info, l[6]!.info)).toEqual({ originKey: 'GlobalID', foreignKey: 'Incident_GUID' })
	})
})

describe('registered tenants', () => {
	it('every tenant in src/tenants validates and the dev sandbox is registered', async () => {
		const { allTenants } = await import('../src/tenants')
		expect(allTenants().map(t => t.slug)).toContain('dev')
	})
})
