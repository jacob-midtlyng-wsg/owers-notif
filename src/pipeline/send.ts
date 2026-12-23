/*
 Send one event to its resolved recipients (DESIGN.md §3 steps 4–6).

   email: SendGrid, one request per 1000 recipients, each with its own
          template data (personalizations)
   sms:   one Twilio Studio execution per recipient, at most 5 in flight and
          ~16 started per second (account limit: 20/s); a contact busy with
          another execution (409) or a rate limit (429) is retried in place
          a couple of times before leaving it for the queue retry

 Every (contact, channel) gets a deliveries row first, so a retry sends only
 what has not been accepted yet. A dry-run tenant holds back everyone not in
 dry_run_contact_ids. Contacts are logged by OBJECTID/GlobalID, never address.
*/
import type { Fetcher } from '../arcgis/client'
import type { EventLogger } from '../db/eventLog'
import {
	type Channel, type DeliveryCounts, type DeliveryRow, deliveryCounts, ensureDeliveries, setDeliveries,
} from '../db/deliveries'
import { ProviderError } from '../providers/errors'
import { MAX_PERSONALIZATIONS, sendTemplateMail, type TemplatePersonalization } from '../providers/sendgrid'
import { createExecution, type TwilioAuth } from '../providers/twilio'
import type { Kind } from '../records/load'
import type { Recipient } from '../recipients/resolve'
import { type EventTemplateData, forRecipient, pickTemplate, smsSafe } from '../templates/data'
import type { EventType, IncidentClass, Tenant } from '../tenants/schema'
import { MissingSecretError, type SecretName, tenantSecret } from '../tenants/secrets'
import { normKey } from '../util/keys'

const SMS_IN_FLIGHT = 5
const SMS_START_SPACING_MS = 60
const SMS_INPLACE_RETRIES = 2

export interface SendInput {
	env: Env
	tenant: Tenant
	eventId: number
	kind: Kind
	recordGlobalId: string
	eventType: EventType
	incidentClass: IncidentClass
	data: EventTemplateData
	recipients: Recipient[]
	t: EventLogger
	fetcher?: Fetcher
	sleep?: (ms: number) => Promise<void>
}

export interface ContactFailure { contactId: string, objectId: number | null, channel: Channel, error: string }

export interface SendOutcome {
	counts: DeliveryCounts
	// at most one per channel: nothing more was tried on that channel
	configErrors: { channel: Channel, error: ProviderError }[]
	// the tenant has no email / sms block but contacts want that channel
	missingConfig: Channel[]
	transientErrors: number
	contactFailures: ContactFailure[]
}

const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const rowKey = (contactId: string, channel: Channel) => `${channel}|${contactId}`

function secretOrConfigError(env: Env, slug: string, name: SecretName, provider: 'sendgrid' | 'twilio'): string {
	try {
		return tenantSecret(env, slug, name)
	} catch (e) {
		if (e instanceof MissingSecretError) throw new ProviderError(provider, 'config', `${e.message} (set it with: npx wrangler secret put ${e.key})`)
		throw e
	}
}

export async function sendAll(i: SendInput): Promise<SendOutcome> {
	const { env, tenant, t } = i
	const db = env.DB
	const out: SendOutcome = { counts: await deliveryCounts(db, i.eventId), configErrors: [], missingConfig: [], transientErrors: 0, contactFailures: [] }
	const byId = new Map(i.recipients.map(r => [r.contactId, r]))
	const who = (contactId: string) => ({ objectId: byId.get(contactId)?.objectId ?? null, contactId })

	const wanted = i.recipients.flatMap(r => [
		...(r.email ? [{ contactId: r.contactId, channel: 'email' as const }] : []),
		...(r.phone ? [{ contactId: r.contactId, channel: 'sms' as const }] : []),
	])
	const wantedKeys = new Set(wanted.map(w => rowKey(w.contactId, w.channel)))
	const rows = await ensureDeliveries(db, i.eventId, wanted)

	// a retry re-resolves recipients: someone may have unsubscribed or lost an
	// address in between. Their old pending rows are closed, not sent
	const gone = rows.filter(r => r.status === 'pending' && !wantedKeys.has(rowKey(r.contact_id, r.channel)))
	if (gone.length) {
		await setDeliveries(db, gone.map(r => r.id), 'suppressed', { error: 'no longer a recipient when retried' })
		await t.info('send', `${gone.length} delivery(ies) from an earlier attempt are no longer wanted (the contact's subscription, flags or address changed) and were not sent.`,
			{ contacts: gone.map(r => ({ ...who(r.contact_id), channel: r.channel })) })
	}

	let todo = rows.filter(r => r.status === 'pending' && wantedKeys.has(rowKey(r.contact_id, r.channel)))
	const already = rows.filter(r => r.status === 'sent').length
	if (already) await t.info('send', `${already} delivery(ies) were already accepted on an earlier attempt and are not sent again.`)

	if (tenant.dry_run) {
		const allowed = new Set(tenant.dry_run_contact_ids.map(id => normKey(id) ?? id))
		const held = todo.filter(r => !allowed.has(r.contact_id))
		todo = todo.filter(r => allowed.has(r.contact_id))
		await setDeliveries(db, held.map(r => r.id), 'suppressed', { error: 'dry run' })
		await t.info('send', `DRY RUN: ${held.length} delivery(ies) held back; sending only to the ${todo.length} delivery(ies) of contacts listed in dry_run_contact_ids.`,
			{ heldBack: held.map(r => ({ ...who(r.contact_id), channel: r.channel })), sending: todo.map(r => ({ ...who(r.contact_id), channel: r.channel })) })
	}

	const failContact = async (row: DeliveryRow, e: ProviderError) => {
		await setDeliveries(db, [row.id], 'failed', { error: e.message })
		out.contactFailures.push({ ...who(row.contact_id), channel: row.channel, error: e.message })
		await t.warn('send', `Contact OBJECTID ${who(row.contact_id).objectId ?? '?'} (GlobalID ${row.contact_id}): ${row.channel === 'email' ? 'SendGrid' : 'Twilio'} refused the ${row.channel === 'email' ? 'email address' : 'phone number'}; this contact did not get the ${row.channel === 'email' ? 'email' : 'text'}. ${e.message}`,
			{ ...who(row.contact_id), channel: row.channel, status: e.status, code: e.code, moreInfo: e.moreInfo })
	}
	const keepPending = async (rows: DeliveryRow[], e: ProviderError) => {
		await setDeliveries(db, rows.map(r => r.id), 'pending', { error: e.message })
	}

	// --- email ------------------------------------------------------------------
	const emailRows = todo.filter(r => r.channel === 'email')
	if (emailRows.length && !tenant.email) {
		out.missingConfig.push('email')
	} else if (emailRows.length && tenant.email) {
		const cfg = tenant.email
		const templateId = pickTemplate(cfg.template_id, i.eventType, i.incidentClass)
		const personalization = (row: DeliveryRow): TemplatePersonalization => {
			const r = byId.get(row.contact_id)!
			const name = [r.firstName, r.lastName].filter(Boolean).join(' ')
			return { to: { email: r.email!, ...(name ? { name } : {}) }, data: forRecipient(i.data, r), customArgs: { contact_id: row.contact_id } }
		}
		const mail = (chunk: DeliveryRow[], apiKey: string) => sendTemplateMail(apiKey, {
			from: { email: cfg.from, name: cfg.from_name },
			...(cfg.reply_to ? { replyTo: { email: cfg.reply_to } } : {}),
			templateId,
			personalizations: chunk.map(personalization),
			categories: ['owers', tenant.slug, i.eventType, i.incidentClass],
			customArgs: { tenant: tenant.slug, event_id: String(i.eventId), kind: i.kind, record_globalid: i.recordGlobalId },
		}, i.fetcher)

		const sentIds: string[] = []
		try {
			const apiKey = secretOrConfigError(env, tenant.slug, 'SENDGRID_API_KEY', 'sendgrid')
			for (let c = 0; c < emailRows.length; c += MAX_PERSONALIZATIONS) {
				const chunk = emailRows.slice(c, c + MAX_PERSONALIZATIONS)
				try {
					const res = await mail(chunk, apiKey)
					await setDeliveries(db, chunk.map(r => r.id), 'sent', { providerId: res.messageId })
					if (res.messageId) sentIds.push(res.messageId)
				} catch (e) {
					if (!(e instanceof ProviderError) || e.kind !== 'contact' || chunk.length === 1) throw e
					// one bad address fails the whole request: send one by one so
					// everyone else still gets it
					await t.warn('send', `SendGrid refused one or more addresses in a request of ${chunk.length}; sending to each contact separately.`, { error: e.message })
					for (const row of chunk) {
						try {
							const res = await mail([row], apiKey)
							await setDeliveries(db, [row.id], 'sent', { providerId: res.messageId })
							if (res.messageId) sentIds.push(res.messageId)
						} catch (e1) {
							if (e1 instanceof ProviderError && e1.kind === 'contact') { await failContact(row, e1); continue }
							throw e1
						}
					}
				}
			}
		} catch (e) {
			if (!(e instanceof ProviderError)) throw e
			const unsent = (await ensureDeliveries(db, i.eventId, [])).filter(r => r.channel === 'email' && r.status === 'pending')
			await keepPending(unsent, e)
			if (e.kind === 'config') out.configErrors.push({ channel: 'email', error: e })
			else out.transientErrors++
			await t.error('send', `Email: ${e.message}. ${unsent.length} email(s) not sent yet${e.kind === 'config' ? '; nothing more is tried on email until this is fixed' : ''}.`,
				{ provider: 'sendgrid', kind: e.kind, status: e.status, field: e.code, templateId, from: cfg.from })
		}
		const sentRows = (await ensureDeliveries(db, i.eventId, [])).filter(r => r.channel === 'email' && r.status === 'sent' && emailRows.some(x => x.id === r.id))
		if (sentRows.length) {
			await t.info('send', `Email: SendGrid accepted ${sentRows.length} email(s) (template ${templateId}). Search the SendGrid Activity Feed by message id or by the custom argument event_id = ${i.eventId}.`,
				{ templateId, messageIds: sentIds, contacts: sentRows.map(r => who(r.contact_id)) })
		}
	}

	// --- sms --------------------------------------------------------------------
	const smsRows = todo.filter(r => r.channel === 'sms')
	if (smsRows.length && !tenant.sms) {
		out.missingConfig.push('sms')
	} else if (smsRows.length && tenant.sms) {
		const cfg = tenant.sms
		const flowSid = pickTemplate(cfg.studio_flow_sid, i.eventType, i.incidentClass)
		const sleep = i.sleep ?? realSleep
		// written from the concurrent workers below
		const state: { auth: TwilioAuth | null, stop: ProviderError | null, transient: ProviderError | null, nextStart: number } =
			{ auth: null, stop: null, transient: null, nextStart: 0 }
		try {
			state.auth = { keySid: cfg.api_key_sid, keySecret: secretOrConfigError(env, tenant.slug, 'TWILIO_API_KEY_SECRET', 'twilio') }
		} catch (e) {
			if (!(e instanceof ProviderError)) throw e
			state.stop = e
		}
		const started: { objectId: number | null, contactId: string, executionSid: string }[] = []

		const one = async (row: DeliveryRow) => {
			const auth = state.auth
			if (state.stop || !auth) return
			const wait = Math.max(0, state.nextStart - Date.now())
			state.nextStart = Math.max(Date.now(), state.nextStart) + SMS_START_SPACING_MS
			if (wait) await sleep(wait)
			const r = byId.get(row.contact_id)!
			for (let attempt = 0; ; attempt++) {
				if (state.stop) return
				try {
					const sid = await createExecution(auth, { flowSid, to: r.phone!, from: cfg.from, parameters: smsSafe(forRecipient(i.data, r)) }, i.fetcher)
					await setDeliveries(db, [row.id], 'sent', { providerId: sid })
					started.push({ ...who(row.contact_id), executionSid: sid })
					return
				} catch (e) {
					if (!(e instanceof ProviderError)) throw e
					if (e.kind === 'transient' && (e.status === 409 || e.status === 429) && attempt < SMS_INPLACE_RETRIES) {
						await sleep(1500 * (attempt + 1))
						continue
					}
					if (e.kind === 'contact') { await failContact(row, e); return }
					await keepPending([row], e)
					if (e.kind === 'config') state.stop ??= e
					else { state.transient ??= e; out.transientErrors++ }
					return
				}
			}
		}
		const queue = [...smsRows]
		await Promise.all(Array.from({ length: Math.min(SMS_IN_FLIGHT, queue.length) }, async () => {
			for (let row = queue.shift(); row; row = queue.shift()) await one(row)
		}))

		if (started.length) {
			await t.info('send', `Text: started ${started.length} Studio execution(s) of flow ${flowSid}. Each execution sid is searchable in Twilio Console > Studio > the flow > Executions (kept 30 days).`,
				{ flowSid, from: cfg.from, executions: started })
		}
		const unsent = (await ensureDeliveries(db, i.eventId, [])).filter(r => r.channel === 'sms' && r.status === 'pending')
		const { stop, transient } = state
		if (stop) {
			await keepPending(unsent, stop)
			out.configErrors.push({ channel: 'sms', error: stop })
			await t.error('send', `Text: ${stop.message}. ${unsent.length} text(s) not sent; nothing more is tried on text until this is fixed.`,
				{ provider: 'twilio', status: stop.status, code: stop.code, moreInfo: stop.moreInfo, flowSid, from: cfg.from })
		} else if (transient) {
			await t.error('send', `Text: ${unsent.length} text(s) not sent yet: ${transient.message}`,
				{ provider: 'twilio', status: transient.status, code: transient.code, flowSid })
		}
	}

	out.counts = await deliveryCounts(db, i.eventId)
	return out
}
