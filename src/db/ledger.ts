/*
 D1 ledger (migrations/0001_init.sql). The claim is the UNIQUE
 (tenant, kind, global_id) insert: whichever trigger inserts first owns the
 event; every arrival is logged either way.
*/
import type { Kind } from '../records/load'

export type TriggerSource = 'direct' | 'poller' | 'webhook'
export type EventStatus = 'queued' | 'processing' | 'resolved' | 'done' | 'skipped' | 'failed'

export interface EventRow {
	id: number
	tenant: string
	kind: Kind
	global_id: string
	object_id: number | null
	claimed_by: TriggerSource
	status: EventStatus
	status_detail: string | null
	event_type: string | null
	incident_class: string | null
	recipient_count: number | null
	attempts: number
	record_created: number | null
	claimed_at: number
	updated_at: number
}

export interface Arrival {
	tenant: string
	kind: Kind
	globalId: string             // normalized
	source: TriggerSource
	objectId?: number
	recordCreated?: number
}

/** log the arrival and try to claim. Returns the new event id, or null if already claimed */
export async function claimEvent(db: D1Database, a: Arrival, now = Date.now()): Promise<number | null> {
	const claimed = await db.prepare(
		`INSERT INTO events (tenant, kind, global_id, object_id, claimed_by, record_created, claimed_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
		 ON CONFLICT (tenant, kind, global_id) DO NOTHING
		 RETURNING id`,
	).bind(a.tenant, a.kind, a.globalId, a.objectId ?? null, a.source, a.recordCreated ?? null, now)
		.first<{ id: number }>()

	await db.prepare(
		`INSERT INTO trigger_log (tenant, kind, global_id, source, received_at, record_created, claimed)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
	).bind(a.tenant, a.kind, a.globalId, a.source, now, a.recordCreated ?? null, claimed ? 1 : 0).run()

	return claimed?.id ?? null
}

export async function getEvent(db: D1Database, id: number): Promise<EventRow | null> {
	return db.prepare('SELECT * FROM events WHERE id = ?1').bind(id).first<EventRow>()
}

/** mark processing and count the attempt */
export async function startAttempt(db: D1Database, id: number, now = Date.now()): Promise<EventRow | null> {
	return db.prepare(
		`UPDATE events SET status = 'processing', attempts = attempts + 1, updated_at = ?2
		 WHERE id = ?1 RETURNING *`,
	).bind(id, now).first<EventRow>()
}

export interface EventUpdate {
	status: EventStatus
	detail?: string | null
	eventType?: string
	incidentClass?: string
	recipientCount?: number
	recordCreated?: number
}

export async function finishEvent(db: D1Database, id: number, u: EventUpdate, now = Date.now()): Promise<void> {
	await db.prepare(
		`UPDATE events SET status = ?2, status_detail = ?3,
		   event_type = COALESCE(?4, event_type), incident_class = COALESCE(?5, incident_class),
		   recipient_count = COALESCE(?6, recipient_count), record_created = COALESCE(?7, record_created),
		   updated_at = ?8
		 WHERE id = ?1`,
	).bind(id, u.status, u.detail ?? null, u.eventType ?? null, u.incidentClass ?? null,
		u.recipientCount ?? null, u.recordCreated ?? null, now).run()
}
