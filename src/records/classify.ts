/*
 Which kind of notification an event is: new incident vs update, and the
 incident's class from its type field (tenant.incident_classes). An update is
 classed by its parent incident: an update to a test incident is a test.
*/
import type { Attributes } from '../arcgis/client'
import type { EventType, IncidentClass, Tenant } from '../tenants/schema'
import type { Kind } from './load'

export type Classification =
	| { status: 'ok', eventType: EventType, incidentClass: IncidentClass }
	// a known type that is never notified (e.g. Historical -> null)
	| { status: 'not_notified', eventType: EventType, typeValue: string }
	// a type value missing from incident_classes: admin alert
	| { status: 'unmapped', eventType: EventType, typeValue: string | null }

export function classify(tenant: Tenant, kind: Kind, incident: Attributes): Classification {
	const eventType: EventType = kind === 'incident' ? 'new_incident' : 'incident_update'
	const raw = incident[tenant.incident.type_field]
	if (raw == null || raw === '') return { status: 'unmapped', eventType, typeValue: null }

	// codes may be numbers or strings; config keys are strings
	const typeValue = String(raw)
	if (!Object.hasOwn(tenant.incident_classes, typeValue)) {
		return { status: 'unmapped', eventType, typeValue }
	}
	const incidentClass = tenant.incident_classes[typeValue]
	return incidentClass
		? { status: 'ok', eventType, incidentClass }
		: { status: 'not_notified', eventType, typeValue }
}
