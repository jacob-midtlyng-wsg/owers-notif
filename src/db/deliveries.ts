/*
 One row per (event, contact, channel): what the Worker handed to SendGrid or
 Twilio for that contact. No PII: the contact is its GlobalID; the address is
 read from ArcGIS at send time and never stored (DESIGN.md §9).

   pending     not handed over yet (or the last try failed and will retry)
   sent        accepted by the provider; provider_id = SendGrid X-Message-Id
               or Studio execution sid (search for it in their consoles)
   failed      the provider refused this contact's address; not retried
   suppressed  dry run: resolved but deliberately not sent

 "sent" means accepted by the provider, not delivered to the phone or inbox.
 Delivery results are in the SendGrid Activity Feed and Twilio's logs.
*/
export type Channel = 'email' | 'sms'
export type DeliveryStatus = 'pending' | 'sent' | 'failed' | 'suppressed'

export interface DeliveryRow {
	id: number
	event_id: number
	contact_id: string
	channel: Channel
	status: DeliveryStatus
	provider_id: string | null
	error: string | null
	updated_at: number
}

/** create rows that don't exist yet, return every row of the event */
export async function ensureDeliveries(db: D1Database, eventId: number, wanted: { contactId: string, channel: Channel }[],
	now = Date.now()): Promise<DeliveryRow[]> {
	if (wanted.length > 0) {
		const insert = db.prepare(
			`INSERT INTO deliveries (event_id, contact_id, channel, status, updated_at) VALUES (?1, ?2, ?3, 'pending', ?4)
			 ON CONFLICT (event_id, contact_id, channel) DO NOTHING`)
		// D1 batches run as one transaction; keep each batch modest
		for (let i = 0; i < wanted.length; i += 100) {
			await db.batch(wanted.slice(i, i + 100).map(w => insert.bind(eventId, w.contactId, w.channel, now)))
		}
	}
	const rows = await db.prepare('SELECT * FROM deliveries WHERE event_id = ?1 ORDER BY id').bind(eventId).all<DeliveryRow>()
	return rows.results
}

export async function setDeliveries(db: D1Database, ids: number[], status: DeliveryStatus,
	fields: { providerId?: string | null, error?: string | null } = {}, now = Date.now()): Promise<void> {
	if (ids.length === 0) return
	const stmt = db.prepare(
		`UPDATE deliveries SET status = ?2, provider_id = COALESCE(?3, provider_id), error = ?4, updated_at = ?5 WHERE id = ?1`)
	for (let i = 0; i < ids.length; i += 100) {
		await db.batch(ids.slice(i, i + 100).map(id => stmt.bind(id, status, fields.providerId ?? null, fields.error ?? null, now)))
	}
}

export type DeliveryCounts = Record<Channel, Record<DeliveryStatus, number>>

export async function deliveryCounts(db: D1Database, eventId: number): Promise<DeliveryCounts> {
	const empty = () => ({ pending: 0, sent: 0, failed: 0, suppressed: 0 })
	const out: DeliveryCounts = { email: empty(), sms: empty() }
	const rows = await db.prepare('SELECT channel, status, COUNT(*) AS n FROM deliveries WHERE event_id = ?1 GROUP BY channel, status')
		.bind(eventId).all<{ channel: Channel, status: DeliveryStatus, n: number }>()
	for (const r of rows.results) out[r.channel][r.status] = r.n
	return out
}

export function describeCounts(c: DeliveryCounts): string {
	const part = (label: string, x: Record<DeliveryStatus, number>) => {
		const bits = [`${x.sent} sent`]
		if (x.pending) bits.push(`${x.pending} NOT sent`)
		if (x.failed) bits.push(`${x.failed} refused`)
		if (x.suppressed) bits.push(`${x.suppressed} held back (dry run)`)
		return `${label}: ${bits.join(', ')}`
	}
	return `${part('email', c.email)}; ${part('text', c.sms)}`
}
