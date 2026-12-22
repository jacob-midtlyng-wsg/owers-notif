/*
 Event timeline (migrations/0002_event_log.sql). Each entry is written to D1
 AND emitted as a structured Workers Log line, so it can be read either way:
   - Workers Logs (dashboard): live, searchable, kept for days
   - D1 event_log: permanent per-event history, e.g.
       wrangler d1 execute owers-notification-worker --remote --command \
         "SELECT datetime(at/1000,'unixepoch'), level, step, message, detail
          FROM event_log WHERE event_id = 42 ORDER BY at"

 Messages are one plain-English sentence (readable by a GIS analyst); detail
 carries the exact ids, field values and error data (for a developer).
 Never throws: losing a log line must not break notification delivery.
*/
import { error as logError, errMessage, log, warn } from '../util/log'

export type LogLevel = 'info' | 'warn' | 'error'
export type LogStep = 'claim' | 'attempt' | 'load' | 'classify' | 'recipients' | 'data' | 'send' | 'alert' | 'retry' | 'final'

export interface EventLogger {
	info(step: LogStep, message: string, detail?: Record<string, unknown>): Promise<void>
	warn(step: LogStep, message: string, detail?: Record<string, unknown>): Promise<void>
	error(step: LogStep, message: string, detail?: Record<string, unknown>): Promise<void>
}

export function eventLogger(db: D1Database, tenant: string, eventId: number | null, context: Record<string, unknown> = {}): EventLogger {
	const write = async (level: LogLevel, step: LogStep, message: string, detail?: Record<string, unknown>) => {
		const fields = { tenant, eventId, step, ...context, ...(detail ? { detail } : {}) }
		if (level === 'error') logError(message, fields)
		else if (level === 'warn') warn(message, fields)
		else log(message, fields)
		try {
			await db.prepare(
				'INSERT INTO event_log (event_id, tenant, at, level, step, message, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
			).bind(eventId, tenant, Date.now(), level, step, message,
				detail ? JSON.stringify(detail) : null).run()
		} catch (e) {
			logError('event_log write failed', { tenant, eventId, error: errMessage(e) })
		}
	}
	return {
		info: (s, m, d) => write('info', s, m, d),
		warn: (s, m, d) => write('warn', s, m, d),
		error: (s, m, d) => write('error', s, m, d),
	}
}

export interface LogRow {
	at: number
	level: LogLevel
	step: LogStep
	message: string
	detail: string | null
}

export async function eventTimeline(db: D1Database, eventId: number): Promise<LogRow[]> {
	const r = await db.prepare('SELECT at, level, step, message, detail FROM event_log WHERE event_id = ?1 ORDER BY at, id')
		.bind(eventId).all<LogRow>()
	return r.results
}
