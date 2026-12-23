/*
 Template data: the one object both providers receive (DESIGN.md §5).
   SendGrid: dynamic_template_data  -> {{incident.River}}, {{#if is_test}}
   Studio:   execution Parameters   -> {{flow.data.incident.River}}, {% if flow.data.is_test %}
 Built once per event from the ArcGIS record, plus a small `recipient` block
 per contact. Display values are what a person reads: coded values as their
 names, dates in the tenant's time zone, null as "". Raw values ride along for
 templates that need codes.

 The customer's templates decide what to show. New fields added to the layer
 appear automatically (incident_fields), so a schema change never needs a
 Worker change.
*/
import type { Attributes, FieldInfo, LayerInfo } from '../arcgis/client'
import type { LoadedRecord } from '../records/load'
import type { Recipient } from '../recipients/resolve'
import type { EventType, IncidentClass, Tenant } from '../tenants/schema'

export interface TemplateField { name: string, label: string, value: string }

export interface EventTemplateData {
	tenant: string
	event_type: EventType
	incident_class: IncidentClass
	is_update: boolean
	is_real: boolean
	is_test: boolean                 // test or automated test
	is_automated_test: boolean
	incident_url: string
	minutes_since_created: number | null
	incident: Record<string, string>
	incident_fields: TemplateField[]          // every non-system field, layer order
	incident_fields_filled: TemplateField[]   // same, without empty values
	incident_raw: Attributes
	watershed: { name: string }
	update?: Record<string, string>
	update_fields?: TemplateField[]
	update_fields_filled?: TemplateField[]
	update_raw?: Attributes
}

export interface TemplateData extends EventTemplateData {
	recipient: { first_name: string, last_name: string, subscription: string }
}

const SYSTEM_TYPES = new Set([
	'esriFieldTypeOID', 'esriFieldTypeGlobalID', 'esriFieldTypeGeometry', 'esriFieldTypeBlob', 'esriFieldTypeRaster',
])

/** OBJECTID, GlobalID, editor tracking and shape fields: not for messages */
export function isSystemField(layer: LayerInfo, field: FieldInfo): boolean {
	if (SYSTEM_TYPES.has(field.type)) return true
	const e = layer.editFieldsInfo
	if (e && [e.creationDateField, e.creatorField, e.editDateField, e.editorField].includes(field.name)) return true
	return /^shape(__|_|\.|$)/i.test(field.name) || /^st_(area|length)/i.test(field.name)
}

export function formatDate(ms: number, timeZone: string): string {
	return new Intl.DateTimeFormat('en-US', {
		timeZone, month: 'short', day: 'numeric', year: 'numeric',
		hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
	}).format(ms)
}

/** what a person should read for this value */
export function displayValue(field: FieldInfo, value: unknown, timeZone: string): string {
	if (value == null || value === '') return ''
	const coded = field.domain?.codedValues?.find(c => String(c.code) === String(value))
	if (coded) return coded.name
	if (field.type === 'esriFieldTypeDate' && typeof value === 'number') return formatDate(value, timeZone)
	return String(value)
}

function fieldsOf(layer: LayerInfo, attrs: Attributes, tz: string, overrides: Record<string, string> = {}) {
	const values: Record<string, string> = {}
	const list: TemplateField[] = []
	for (const f of layer.fields) {
		if (isSystemField(layer, f)) continue
		const value = overrides[f.name] ?? displayValue(f, attrs[f.name], tz)
		values[f.name] = value
		list.push({ name: f.name, label: f.alias || f.name, value })
	}
	return { values, list, filled: list.filter(f => f.value !== '') }
}

/** "{site}/dashboard?incident={OBJECTID}": {site} = site_url, {Field} = the incident's value */
export function incidentUrl(tenant: Tenant, incident: Attributes): string {
	const site = tenant.site_url.replace(/\/+$/, '')
	return tenant.incident_url_template.replace(/\{(\w+)\}/g, (_, name: string) =>
		name === 'site' ? site : encodeURIComponent(incident[name] == null ? '' : String(incident[name])))
}

export interface EventDataInput {
	tenant: Tenant
	eventType: EventType
	incidentClass: IncidentClass
	incident: LoadedRecord
	update?: LoadedRecord
	watershedName: string
	createdAt?: number
	now?: number
}

export function buildEventData(i: EventDataInput): EventTemplateData {
	const tz = i.tenant.time_zone
	// the watershed field holds a GUID; people want its name
	const inc = fieldsOf(i.incident.layer, i.incident.attributes, tz,
		{ [i.tenant.incident.watershed_field]: i.watershedName })
	const data: EventTemplateData = {
		tenant: i.tenant.slug,
		event_type: i.eventType,
		incident_class: i.incidentClass,
		is_update: i.eventType === 'incident_update',
		is_real: i.incidentClass === 'real',
		is_test: i.incidentClass !== 'real',
		is_automated_test: i.incidentClass === 'automated_test',
		incident_url: incidentUrl(i.tenant, i.incident.attributes),
		minutes_since_created: i.createdAt ? Math.max(0, Math.round(((i.now ?? Date.now()) - i.createdAt) / 60000)) : null,
		incident: inc.values,
		incident_fields: inc.list,
		incident_fields_filled: inc.filled,
		incident_raw: i.incident.attributes,
		watershed: { name: i.watershedName },
	}
	if (i.update) {
		const upd = fieldsOf(i.update.layer, i.update.attributes, tz)
		data.update = upd.values
		data.update_fields = upd.list
		data.update_fields_filled = upd.filled
		data.update_raw = i.update.attributes
	}
	return data
}

export function forRecipient(data: EventTemplateData, r: Recipient): TemplateData {
	return { ...data, recipient: { first_name: r.firstName, last_name: r.lastName, subscription: r.subscription } }
}

/**
 * Text messages get every string on one line: a line break or tab (with the spaces around
 * it), or a run of 4+ spaces, becomes a single space. Twilio Content Templates refuse such
 * values, and the customer chose one-line texts over that risk (DESIGN.md §10). Empty
 * values stay empty. Email data is not changed.
 */
export function smsSafe<T>(v: T): T {
	if (typeof v === 'string') return v.replace(/[ ]*[\r\n\t][\s]*| {4,}/g, ' ') as T
	if (Array.isArray(v)) return v.map(smsSafe) as T
	if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, smsSafe(x)])) as T
	return v
}

/** "{event_type}:{incident_class}" key, else default */
export function pickTemplate(ref: string | ({ default: string } & Record<string, string>), eventType: EventType, cls: IncidentClass): string {
	if (typeof ref === 'string') return ref
	return ref[`${eventType}:${cls}`] ?? ref.default
}
