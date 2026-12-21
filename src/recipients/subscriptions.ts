/*
 Subscription matching. A contact holds ONE subscription code, and each code
 bundles what it receives ("New Incidents, Incident Updates and Test
 Incidents"). Codes are matched whole (trimmed), never split on commas: the
 codes themselves contain commas. DESIGN.md §6.
*/
import type { EventType, IncidentClass, Tenant } from '../tenants/schema'

export type SubscriptionMatch =
	| { status: 'none' }                       // empty field: receives nothing
	| { status: 'mapped', code: string, grants: string[] }
	| { status: 'unmapped', code: string }     // admin alert

export function matchSubscription(tenant: Tenant, value: unknown): SubscriptionMatch {
	if (value == null) return { status: 'none' }
	const code = String(value).trim()
	if (code === '') return { status: 'none' }
	if (!Object.hasOwn(tenant.subscriptions, code)) return { status: 'unmapped', code }
	return { status: 'mapped', code, grants: tenant.subscriptions[code]! }
}

/** does any grant ("event_type:class", either side may be *) cover this event */
export function grants(list: string[], eventType: EventType, incidentClass: IncidentClass): boolean {
	return list.some(g => {
		const [e, c] = g.split(':')
		return (e === '*' || e === eventType) && (c === '*' || c === incidentClass)
	})
}
