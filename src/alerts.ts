/*
 Admin alerts: operator emails about the Worker itself (DESIGN.md §9).
 Recipients live in KV (SETTINGS), editable in the dashboard without a deploy:
   alerts:global          ["dev@…"]          every tenant's alerts
   alerts:tenant:{slug}   ["staff@customer…"] that tenant's alerts only
 Fallback: the ALERT_FALLBACK_EMAIL var, when KV can't be read or both are empty.

 Written for two readers: a developer and a GIS manager. Every alert says
 what happened, what it means for notifications, what to check (in ArcGIS
 terms where it's an ArcGIS problem), and the exact facts (ids, values, error
 codes) plus where to find the full event timeline.

 Throttled per (tenant, key) for an hour, so e.g. an unmapped subscription
 alerts once instead of on every incident. Each alert is also written to the
 event timeline.

 Email delivery goes through SendGrid and lands with the sending step; until
 then `sendAlertEmail` only logs (at error severity, so it shows in Workers Logs).
*/
import { eventLogger } from './db/eventLog'
import { error, errMessage, warn } from './util/log'

export type AlertSeverity = 'warning' | 'critical'

export interface Alert {
	tenant: string | null           // null = not tenant-specific
	eventId?: number | null
	key: string                     // throttle key, e.g. "unmapped_subscription:Foo"
	severity: AlertSeverity
	title: string                   // subject line, without the [OWERS …] prefix
	whatHappened: string
	whatItMeans: string
	whatToCheck: string[]
	facts?: Record<string, unknown>
}

const THROTTLE_SECONDS = 3600

async function readList(kv: KVNamespace, key: string): Promise<string[]> {
	const v = await kv.get<unknown>(key, 'json')
	if (v == null) return []
	if (!Array.isArray(v) || v.some(e => typeof e !== 'string')) {
		warn('alert list is not a JSON array of strings', { key })
		return []
	}
	return v as string[]
}

export async function alertRecipients(env: Env, tenant: string | null): Promise<string[]> {
	try {
		const lists = await Promise.all([
			readList(env.SETTINGS, 'alerts:global'),
			tenant ? readList(env.SETTINGS, `alerts:tenant:${tenant}`) : Promise.resolve([]),
		])
		const all = [...new Set(lists.flat().map(e => e.trim()).filter(Boolean))]
		if (all.length > 0) return all
	} catch (e) {
		warn('alert lists unreadable, using fallback', { error: errMessage(e) })
	}
	return env.ALERT_FALLBACK_EMAIL ? [env.ALERT_FALLBACK_EMAIL] : []
}

function fmtTime(ms: number): string {
	const pacific = new Intl.DateTimeFormat('en-US', {
		timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'long',
	}).format(ms)
	return `${pacific} (${new Date(ms).toISOString()})`
}

export function alertSubject(a: Alert): string {
	return `[OWERS${a.tenant ? ` ${a.tenant}` : ''}] ${a.severity === 'critical' ? 'CRITICAL: ' : ''}${a.title}`
}

/** plain-text email body */
export function renderAlert(a: Alert, now = Date.now()): string {
	const lines: string[] = [
		alertSubject(a), '',
		'WHAT HAPPENED', a.whatHappened, '',
		'WHAT IT MEANS', a.whatItMeans, '',
		'WHAT TO CHECK', ...a.whatToCheck.map((c, i) => `${i + 1}. ${c}`), '',
		'FACTS',
		`Time: ${fmtTime(now)}`,
		...(a.tenant ? [`Tenant: ${a.tenant}`] : []),
		...(a.eventId != null ? [`Event id: ${a.eventId}`] : []),
		...Object.entries(a.facts ?? {}).map(([k, v]) =>
			`${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`),
		'',
		'WHERE TO LOOK',
		'- Workers Logs (Cloudflare dashboard > Workers > owers-notification-worker > Logs): filter on '
			+ (a.eventId != null ? `"eventId": ${a.eventId}` : `"tenant": "${a.tenant ?? ''}"`),
		...(a.eventId != null ? [
			'- Full event timeline, kept permanently:',
			`  npx wrangler d1 execute owers-notification-worker --remote --command "SELECT datetime(at/1000,'unixepoch') AS utc, level, step, message, detail FROM event_log WHERE event_id = ${a.eventId} ORDER BY at, id"`,
		] : []),
		'',
		`This alert is sent at most once an hour for the same issue (key: ${a.key}).`,
	]
	return lines.join('\n')
}

// replaced by the SendGrid implementation in the sending step
async function sendAlertEmail(_env: Env, to: string[], subject: string, body: string): Promise<void> {
	// recipient addresses are not logged: only how many
	error('ADMIN ALERT (email not wired yet)', { recipientCount: to.length, subject, body })
}

/** never throws: an alert failure must not break the pipeline */
export async function raiseAlert(env: Env, alert: Alert): Promise<void> {
	const timeline = alert.tenant ? eventLogger(env.DB, alert.tenant, alert.eventId ?? null) : null
	try {
		const throttleKey = `alert-sent:${alert.tenant ?? '-'}:${alert.key}`
		if (await env.SETTINGS.get(throttleKey)) {
			await timeline?.info('alert', `Alert "${alert.title}" not re-sent: the same alert went out within the last hour.`, { key: alert.key })
			return
		}
		await env.SETTINGS.put(throttleKey, String(Date.now()), { expirationTtl: THROTTLE_SECONDS })
		const to = await alertRecipients(env, alert.tenant)
		await sendAlertEmail(env, to, alertSubject(alert), renderAlert(alert))
		await timeline?.warn('alert', `Admin alert sent to ${to.length} recipient(s): ${alert.title}`, { key: alert.key, severity: alert.severity, recipientCount: to.length })
	} catch (e) {
		error('raiseAlert failed', { error: errMessage(e), alert })
	}
}
