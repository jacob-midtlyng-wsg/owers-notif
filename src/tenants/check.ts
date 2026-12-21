/*
 Read-only check of a tenant config against its live feature service: sign-in,
 layers, field names, the incident -> update relationship, and that every
 coded value of the type and subscription domains is mapped. Reports schema
 facts and counts only, never record contents (no PII).

 Run: npm run check:tenant -- dev   (scripts/check-tenant.ts)
*/
import { ArcGISClient, type LayerInfo } from '../arcgis/client'
import { incidentUpdateKeys } from '../records/load'
import { describeError } from '../util/log'
import type { Tenant } from './schema'

export interface Finding { level: 'ok' | 'warn' | 'error', message: string }

export async function checkTenant(tenant: Tenant, client: ArcGISClient): Promise<Finding[]> {
	const out: Finding[] = []
	const ok = (m: string) => out.push({ level: 'ok', message: m })
	const warnF = (m: string) => out.push({ level: 'warn', message: m })
	const err = (m: string) => out.push({ level: 'error', message: m })

	try {
		await client.token()
		ok(`signed in to ${tenant.portal_url} with client_id ${tenant.arcgis_client_id}`)
	} catch (e) {
		err(`sign-in failed: ${describeError(e).message}`)
		return out
	}

	const layers = new Map<string, LayerInfo>()
	const load = async (label: string, id: number) => {
		try {
			const info = await client.layerInfo(id)
			layers.set(label, info)
			ok(`${label}: layer ${id} is "${info.name}"`)
		} catch (e) {
			err(`${label}: layer ${id} could not be read: ${describeError(e).message}`)
		}
	}
	await load('incidents', tenant.incident.layer_id)
	await load('updates', tenant.update.layer_id)
	await load('watersheds', tenant.watershed.layer_id)
	await load('contact_watersheds', tenant.contact_watersheds.table_id)
	await load('contacts', tenant.contacts.table_id)

	const field = (label: string, name: string | undefined) => {
		const info = layers.get(label)
		if (!info || !name) return undefined
		const f = info.fields.find(x => x.name === name)
		if (f) ok(`${label}.${name} exists (${f.type.replace('esriFieldType', '')})`)
		else err(`${label}.${name} does not exist. Fields: ${info.fields.map(x => x.name).join(', ')}`)
		return f
	}

	const typeField = field('incidents', tenant.incident.type_field)
	field('incidents', tenant.incident.watershed_field)
	field('watersheds', tenant.watershed.uid_field)
	field('watersheds', tenant.watershed.name_field)
	field('contact_watersheds', tenant.contact_watersheds.contact_field)
	field('contact_watersheds', tenant.contact_watersheds.watershed_field)
	const c = tenant.contacts
	field('contacts', c.uid_field)
	field('contacts', c.email_field)
	field('contacts', c.mobile_phone_field)
	const notifyEmail = field('contacts', c.notify_email_field)
	const notifyText = field('contacts', c.notify_text_field)
	const subs = field('contacts', c.subscriptions_field)
	field('contacts', c.first_name_field)
	field('contacts', c.last_name_field)

	const inc = layers.get('incidents'), upd = layers.get('updates')
	if (inc && upd) {
		try {
			const k = incidentUpdateKeys(inc, upd)
			ok(`relationship: incidents.${k.originKey} -> updates.${k.foreignKey}`)
		} catch (e) {
			err(describeError(e).message)
		}
	}

	// every domain code must be mapped, or incidents/contacts silently get nothing
	const domainCoverage = (what: string, codes: (string | number)[] | undefined, mapped: Record<string, unknown>) => {
		if (!codes) { warnF(`${what}: field has no coded-value domain; values can't be checked ahead of time`); return }
		const keys = new Set(Object.keys(mapped))
		const missing = codes.map(String).filter(x => !keys.has(x))
		const extra = [...keys].filter(k => !codes.map(String).includes(k))
		if (missing.length) err(`${what}: domain values not mapped (records with these are NOT notified): ${missing.map(m => JSON.stringify(m)).join(', ')}`)
		else ok(`${what}: all ${codes.length} domain values are mapped`)
		if (extra.length) warnF(`${what}: mapped values not in the domain (harmless, maybe stale): ${extra.map(m => JSON.stringify(m)).join(', ')}`)
	}
	domainCoverage(`incident_classes vs ${tenant.incident.type_field}`, typeField?.domain?.codedValues?.map(v => v.code), tenant.incident_classes)
	domainCoverage(`subscriptions vs ${c.subscriptions_field}`, subs?.domain?.codedValues?.map(v => v.code), tenant.subscriptions)

	for (const f of [notifyEmail, notifyText]) {
		const codes = f?.domain?.codedValues?.map(v => String(v.code))
		if (f && codes && !codes.includes(String(c.yes_value))) err(`contacts.${f.name}: yes_value ${JSON.stringify(c.yes_value)} is not one of its codes (${codes.join(', ')})`)
	}

	// counts only: proves the app credentials can read rows, without reading content
	for (const [label, id] of [['incidents', tenant.incident.layer_id], ['contacts', c.table_id], ['contact_watersheds', tenant.contact_watersheds.table_id]] as const) {
		try {
			const info = layers.get(label)
			if (!info) continue
			const n = (await client.query(id, { where: '1=1', outFields: [info.objectIdField] })).length
			ok(`${label}: ${n} row(s) readable`)
		} catch (e) {
			err(`${label}: rows could not be read: ${describeError(e).message}`)
		}
	}
	return out
}
