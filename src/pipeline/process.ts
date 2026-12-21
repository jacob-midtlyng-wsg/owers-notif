/*
 Queue consumer body: one claimed event -> load -> classify -> recipients.
 DESIGN.md §3. Sending (steps 4–6) is the next build step; for now the event
 ends 'resolved' with the recipient count, and the full resolution is logged.

 Every step is written to the event timeline (src/db/eventLog.ts) in plain
 English with exact detail, for a developer and a GIS analyst to read later.
 No PII is logged, stored or put in alerts: contacts appear by OBJECTID and
 GlobalID only. Names, emails and phones stay in ArcGIS and go only to
 SendGrid/Twilio for delivery. DESIGN.md §9.

 Failures retry on the schedule in retry.ts. Admins are alerted early (attempt
 2 failed, ~1.5 min) and again when retries run out (~45 min, DLQ).
*/
import { raiseAlert } from '../alerts'
import { ArcGISAuthError, ArcGISClient, type Attributes, type Fetcher, type LayerInfo } from '../arcgis/client'
import { eventLogger, eventTimeline, type EventLogger } from '../db/eventLog'
import { finishEvent, getEvent, startAttempt, type EventRow } from '../db/ledger'
import { classify } from '../records/classify'
import { globalIdField, loadRecord, type Kind } from '../records/load'
import { resolveRecipients, type Resolution } from '../recipients/resolve'
import { getTenant, type Tenant } from '../tenants'
import { MissingSecretError, secretKey, tenantSecret } from '../tenants/secrets'
import { describeError, warn } from '../util/log'
import {
	describeDuration, EARLY_ALERT_AFTER_ATTEMPT, MAX_RETRIES, retryDelaySeconds, totalRetryWindowSeconds,
} from './retry'

export interface EventMessage {
	eventId: number
	tenant: string
	kind: Kind
	globalId: string
}

export type Outcome = { outcome: 'ack' } | { outcome: 'retry', delaySeconds: number }

// a record the trigger named but ArcGIS can't find yet: retried this many
// attempts before giving up (deleted, or a bad id from a caller)
const NOT_FOUND_ATTEMPTS = 3

export interface ProcessDeps {
	fetcher?: Fetcher
	tenantLookup?: (slug: string) => Tenant | undefined
}

const ACK: Outcome = { outcome: 'ack' }

function recordLabel(kind: Kind): string {
	return kind === 'incident' ? 'incident' : 'incident update'
}

function describeRecord(layer: LayerInfo, attrs: Attributes): Record<string, unknown> {
	return {
		layer: `${layer.name} (layer ${layer.id})`,
		OBJECTID: attrs[layer.objectIdField],
		GlobalID: attrs[globalIdField(layer)],
	}
}

async function logResolution(t: EventLogger, tenant: Tenant, res: Resolution): Promise<void> {
	const emails = res.recipients.filter(r => r.email).length
	const texts = res.recipients.filter(r => r.phone).length
	await t.info('recipients',
		`${res.recipients.length} contact(s) will be notified (${emails} by email, ${texts} by text). `
		+ `Watershed ${res.watershedKey ?? '(none)'} has ${res.linkedContacts} linked contact(s) in `
		+ `Contact_Watersheds (table ${tenant.contact_watersheds.table_id}); ${res.contactsFound} found in Contacts `
		+ `(table ${tenant.contacts.table_id}); ${res.skipped.length} left out.`,
		{
			// no PII: contacts by OBJECTID/GlobalID, channels as booleans
			recipients: res.recipients.map(r => ({
				contactId: r.contactId, objectId: r.objectId, subscription: r.subscription,
				email: !!r.email, sms: !!r.phone,
			})),
			leftOut: res.skipped,
		})
	if (res.linkedContacts > res.contactsFound) {
		await t.warn('recipients',
			`${res.linkedContacts - res.contactsFound} Contact_Watersheds row(s) point at contacts that no longer exist `
			+ `(stale links). Harmless for delivery, but worth cleaning up in the data.`,
			{ watershed: res.watershedKey })
	}
	for (const w of res.warnings) {
		await t.warn('recipients', `Contact OBJECTID ${w.objectId ?? '?'} (GlobalID ${w.contactId}): ${w.detail}. Fix the contact record so they receive this channel.`, { ...w })
	}
}

export async function processEvent(env: Env, msg: EventMessage, deps: ProcessDeps = {}): Promise<Outcome> {
	const tenant = (deps.tenantLookup ?? getTenant)(msg.tenant)
	const ev = await startAttempt(env.DB, msg.eventId)
	if (!ev) { warn('event row missing; message dropped', { ...msg }); return ACK }

	const t = eventLogger(env.DB, msg.tenant, ev.id, { kind: msg.kind, globalId: msg.globalId, attempt: ev.attempts })
	const maxAttempts = MAX_RETRIES + 1
	await t.info('attempt',
		`Attempt ${ev.attempts} of ${maxAttempts} for ${recordLabel(msg.kind)} ${msg.globalId}, first reported by the ${ev.claimed_by} trigger.`,
		{ claimedBy: ev.claimed_by, claimedAt: new Date(ev.claimed_at).toISOString(), secondsSinceClaim: Math.round((Date.now() - ev.claimed_at) / 1000) })

	if (!tenant) {
		await t.error('final', `Tenant "${msg.tenant}" is not configured in this deployment; event dropped.`)
		await finishEvent(env.DB, ev.id, { status: 'skipped', detail: 'unknown tenant' })
		return ACK
	}

	try {
		const client = new ArcGISClient(tenant, tenantSecret(env, tenant.slug, 'ARCGIS_CLIENT_SECRET'), deps.fetcher)

		// --- load ---------------------------------------------------------------
		const loaded = await loadRecord(client, tenant, msg.kind, msg.globalId)
		if (loaded.status === 'not_found') {
			const layerId = msg.kind === 'incident' ? tenant.incident.layer_id : tenant.update.layer_id
			if (ev.attempts < NOT_FOUND_ATTEMPTS) {
				await t.warn('load', `The ${recordLabel(msg.kind)} was not found in layer ${layerId}. It may not be visible yet; retrying.`,
					{ layerId, serviceUrl: tenant.service_url })
				return retryLater(env, t, ev, tenant, msg, 'record not found yet', null)
			}
			await t.error('final', `The ${recordLabel(msg.kind)} was still not found after ${ev.attempts} attempts; nobody was notified.`,
				{ layerId, serviceUrl: tenant.service_url })
			await finishEvent(env.DB, ev.id, { status: 'skipped', detail: 'record not found' })
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: `not_found:${ev.id}`, severity: 'warning',
				title: `A reported ${recordLabel(msg.kind)} could not be found; nobody notified`,
				whatHappened: `The ${ev.claimed_by} trigger reported ${recordLabel(msg.kind)} ${msg.globalId}, but after ${ev.attempts} attempts it does not exist in layer ${layerId} of the feature service.`,
				whatItMeans: 'If this record was real, nobody was notified about it. Usually it was deleted right after being created, or the caller sent a wrong id.',
				whatToCheck: [
					`Search layer ${layerId} for GlobalID ${msg.globalId} in ArcGIS Online (Data tab, or the REST query page).`,
					'If the record exists, check that the Worker\'s app credentials can still read the layer (sharing, ownership).',
					`If it was deleted on purpose, no action is needed.`,
				],
				facts: { kind: msg.kind, globalId: msg.globalId, layerId, serviceUrl: tenant.service_url, reportedBy: ev.claimed_by },
			})
			return ACK
		}
		if (loaded.status === 'orphan') {
			const u = loaded.update.attributes
			await t.warn('final', 'The incident update has no parent incident (its incident key is empty or the incident was deleted), so it has no watershed and nobody can be notified.',
				describeRecord(loaded.update.layer, u))
			await finishEvent(env.DB, ev.id, { status: 'skipped', detail: 'update has no incident' })
			return ACK
		}

		const inc = loaded.incident
		await t.info('load',
			msg.kind === 'incident'
				? `Loaded incident OBJECTID ${inc.attributes[inc.layer.objectIdField]}.`
				: `Loaded update OBJECTID ${loaded.update!.attributes[loaded.update!.layer.objectIdField]} and its incident OBJECTID ${inc.attributes[inc.layer.objectIdField]} (through the service relationship).`,
			{
				incident: describeRecord(inc.layer, inc.attributes),
				...(loaded.update ? { update: describeRecord(loaded.update.layer, loaded.update.attributes) } : {}),
				recordCreated: loaded.createdAt ? new Date(loaded.createdAt).toISOString() : null,
				minutesSinceCreated: loaded.createdAt ? Math.round((Date.now() - loaded.createdAt) / 60000) : null,
			})

		// --- classify -------------------------------------------------------------
		const cls = classify(tenant, msg.kind, inc.attributes)
		const typeField = tenant.incident.type_field
		if (cls.status === 'unmapped') {
			await t.error('classify',
				`The incident's ${typeField} value ${JSON.stringify(cls.typeValue)} is not in incident_classes of the tenant config, so nobody was notified.`,
				{ typeField, typeValue: cls.typeValue, configured: tenant.incident_classes })
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: `unmapped_type:${cls.typeValue}`, severity: 'critical',
				title: `Incident type "${cls.typeValue ?? '(empty)'}" has no notification mapping; nobody notified`,
				whatHappened: `An incident was created with ${typeField} = ${JSON.stringify(cls.typeValue)}. The notification Worker does not know whether that value is a real incident, a test, or should not be notified.`,
				whatItMeans: `Nobody was notified about this ${recordLabel(msg.kind)}, and nobody will be notified for any incident with this value until the mapping is added.`,
				whatToCheck: [
					cls.typeValue == null
						? `The incident has no ${typeField} value. If incidents can be created without one (for example from Field Maps or a script), make the field required or give it a default.`
						: `Was "${cls.typeValue}" newly added to the ${typeField} domain? Tell the developers which class it should be: real, test, automated test, or never notified.`,
					`Developers: add it to incident_classes in tenants/${tenant.slug}.json and deploy.`,
				],
				facts: { incident: describeRecord(inc.layer, inc.attributes), typeField, typeValue: cls.typeValue, currentMapping: tenant.incident_classes },
			})
			await finishEvent(env.DB, ev.id, { status: 'skipped', detail: `unmapped type ${cls.typeValue}`, eventType: cls.eventType, recordCreated: loaded.createdAt })
			return ACK
		}
		if (cls.status === 'not_notified') {
			await t.info('final', `The incident's ${typeField} is "${cls.typeValue}", which is configured as never notified.`, { typeField, typeValue: cls.typeValue })
			await finishEvent(env.DB, ev.id, { status: 'skipped', detail: `type ${cls.typeValue} is not notified`, eventType: cls.eventType, recordCreated: loaded.createdAt })
			return ACK
		}
		await t.info('classify',
			`${typeField} = "${String(inc.attributes[typeField])}", so this is a ${cls.incidentClass.replace('_', ' ')} ${cls.eventType === 'new_incident' ? 'new incident' : 'incident update'}.`,
			{ typeField, typeValue: inc.attributes[typeField], eventType: cls.eventType, incidentClass: cls.incidentClass })

		// --- recipients -----------------------------------------------------------
		const res = await resolveRecipients(client, tenant, inc.attributes, cls.eventType, cls.incidentClass)
		if (res.noWatershed) {
			await t.error('recipients', `The incident's ${tenant.incident.watershed_field} is empty, so no contacts could be found. Nobody was notified.`)
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: `no_watershed:${msg.globalId}`, severity: 'critical',
				title: 'Incident has no watershed; nobody notified',
				whatHappened: `${recordLabel(msg.kind)} ${msg.globalId} belongs to an incident whose ${tenant.incident.watershed_field} field is empty.`,
				whatItMeans: 'Recipients are the contacts linked to the incident\'s watershed, so nobody was notified.',
				whatToCheck: [
					`Open the incident (OBJECTID ${inc.attributes[inc.layer.objectIdField]}) and set its watershed.`,
					'If it was created outside the OWERS app (Field Maps, ArcGIS Pro, a script), that tool must set the watershed field.',
					'After fixing the data, a new update to the incident will notify normally; the original notification is not re-sent automatically.',
				],
				facts: { incident: describeRecord(inc.layer, inc.attributes) },
			})
		}
		for (const code of res.unmappedSubscriptions) {
			const who = res.skipped.filter(s => s.detail === code).map(s => `OBJECTID ${s.objectId ?? '?'} (GlobalID ${s.contactId})`)
			await t.error('recipients', `Subscription value ${JSON.stringify(code)} is not in the tenant config; ${who.length} contact(s) with it were NOT notified.`, { code, contacts: who })
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: `unmapped_subscription:${code}`, severity: 'critical',
				title: `Subscription "${code}" has no notification mapping; contacts with it get nothing`,
				whatHappened: `Contacts have ${tenant.contacts.subscriptions_field} = ${JSON.stringify(code)}, a value the notification Worker does not know.`,
				whatItMeans: 'Contacts with this subscription receive NO notifications at all until the value is mapped.',
				whatToCheck: [
					`Was "${code}" newly added to the ${tenant.contacts.subscriptions_field} domain? Tell the developers which notifications it should receive (new incidents / updates, real / test / automated test).`,
					`Developers: add it to subscriptions in tenants/${tenant.slug}.json and deploy.`,
					`If the value is a typo, correct it on the contacts listed below (Contacts table ${tenant.contacts.table_id}).`,
				],
				facts: { subscription: code, contactsAffectedByThisIncident: who, currentMapping: Object.keys(tenant.subscriptions) },
			})
		}
		await logResolution(t, tenant, res)

		// sending lands in the next build step
		await t.info('final', `Recipients resolved (${res.recipients.length}). Sending is not built yet, so nothing was sent.`)
		await finishEvent(env.DB, ev.id, {
			status: 'resolved', eventType: cls.eventType, incidentClass: cls.incidentClass,
			recipientCount: res.recipients.length, recordCreated: loaded.createdAt,
			detail: res.noWatershed ? 'incident has no watershed' : null,
		})
		return ACK
	} catch (e) {
		const err = describeError(e)
		await t.error('attempt', `Attempt ${ev.attempts} failed: ${err.message}`, { error: err })

		if (e instanceof ArcGISAuthError) {
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: 'arcgis_auth', severity: 'critical',
				title: 'Worker cannot sign in to ArcGIS; notifications are failing',
				whatHappened: `The Worker's OAuth app credentials (client_id ${tenant.arcgis_client_id}) were rejected by ${tenant.portal_url}: ${err.message}`,
				whatItMeans: 'No notifications can be sent for this customer until sign-in works. Events are retried and will be sent once it is fixed, if that happens within the retry window.',
				whatToCheck: [
					`In ArcGIS Online, find the OAuth credentials item with client_id ${tenant.arcgis_client_id}. Does it still exist?`,
					'Was its client secret regenerated? If so, set the new secret on the Worker.',
					'Does the account that created the credentials still own the feature service? App credentials can only read items owned by that account; transferring ownership breaks them.',
					'Is that account still active and licensed (Creator or higher)?',
				],
				facts: { portal: tenant.portal_url, clientId: tenant.arcgis_client_id, error: err },
			})
		}
		if (e instanceof MissingSecretError) {
			await raiseAlert(env, {
				tenant: tenant.slug, eventId: ev.id, key: 'missing_secret', severity: 'critical',
				title: 'Worker secret missing; notifications are failing',
				whatHappened: err.message,
				whatItMeans: 'Nothing can be sent for this tenant until the secret is set.',
				whatToCheck: [`Developers: npx wrangler secret put ${secretKey('ARCGIS_CLIENT_SECRET', tenant.slug)}`],
				facts: { error: err },
			})
		}
		return retryLater(env, t, ev, tenant, msg, err.message, err)
	}
}

async function retryLater(env: Env, t: EventLogger, ev: EventRow, tenant: Tenant, msg: EventMessage,
	reason: string, err: ReturnType<typeof describeError> | null): Promise<Outcome> {
	const delaySeconds = retryDelaySeconds(ev.attempts)
	const maxAttempts = MAX_RETRIES + 1
	const giveUpAt = ev.claimed_at + totalRetryWindowSeconds() * 1000
	await finishEvent(env.DB, ev.id, { status: 'queued', detail: reason })

	if (ev.attempts >= maxAttempts) {
		await t.error('retry', `No retries left after attempt ${ev.attempts}; the event goes to the dead-letter queue.`)
		return { outcome: 'retry', delaySeconds }
	}
	await t.warn('retry', `Retrying in ${describeDuration(delaySeconds)} (attempt ${ev.attempts + 1} of ${maxAttempts}). The Worker gives up around ${new Date(giveUpAt).toISOString()}.`,
		{ delaySeconds, giveUpAt: new Date(giveUpAt).toISOString(), reason })

	if (ev.attempts === EARLY_ALERT_AFTER_ATTEMPT) {
		await raiseAlert(env, {
			tenant: tenant.slug, eventId: ev.id, key: `failing:${ev.id}`, severity: 'warning',
			title: `Notifications for a ${recordLabel(msg.kind)} are failing; still retrying`,
			whatHappened: `The last ${ev.attempts} attempts to process ${recordLabel(msg.kind)} ${msg.globalId} failed. Latest reason: ${reason}`,
			whatItMeans: `Contacts have NOT been notified yet. The Worker keeps retrying until about ${describeDuration(totalRetryWindowSeconds())} after the first attempt, and sends a final alert if it gives up. If the cause is fixed before then, notifications go out on the next retry with no action needed.`,
			whatToCheck: [
				'Is ArcGIS Online up? https://status.arcgis.com',
				'Did the feature service, its layers or its field names change recently (schema change, republish, renamed fields)?',
				'Developers: read the error detail below and the event timeline.',
			],
			facts: { kind: msg.kind, globalId: msg.globalId, attemptsSoFar: ev.attempts, nextRetryInSeconds: delaySeconds, givesUpAround: new Date(giveUpAt).toISOString(), ...(err ? { error: err } : {}) },
		})
	}
	return { outcome: 'retry', delaySeconds }
}

/** an event that exhausted its retries (DLQ consumer) */
export async function failEvent(env: Env, msg: EventMessage): Promise<void> {
	const t = eventLogger(env.DB, msg.tenant, msg.eventId, { kind: msg.kind, globalId: msg.globalId })
	const ev = await getEvent(env.DB, msg.eventId)
	await finishEvent(env.DB, msg.eventId, { status: 'failed', detail: `retries exhausted; last error: ${ev?.status_detail ?? 'unknown'}` })
	await t.error('final', `All ${ev?.attempts ?? '?'} attempts failed. Nobody has been notified about this ${recordLabel(msg.kind)}.`, { lastError: ev?.status_detail })

	const errors = (await eventTimeline(env.DB, msg.eventId)).filter(r => r.level === 'error' && r.step === 'attempt')
	await raiseAlert(env, {
		tenant: msg.tenant, eventId: msg.eventId, key: `dlq:${msg.eventId}`, severity: 'critical',
		title: `Notification FAILED: nobody notified about a ${recordLabel(msg.kind)}`,
		whatHappened: `Every attempt (${ev?.attempts ?? '?'}) to process ${recordLabel(msg.kind)} ${msg.globalId} failed over about ${describeDuration(totalRetryWindowSeconds())}. The Worker has stopped retrying.`,
		whatItMeans: 'Contacts were NOT notified about this record. Someone must notify them manually or re-trigger it once the cause is fixed.',
		whatToCheck: [
			'Notify the responsible contacts directly if this is a real incident.',
			'Read the attempt errors below; the first and last usually tell the story.',
			'Developers: fix the cause, then re-trigger the event.',
		],
		facts: {
			kind: msg.kind, globalId: msg.globalId, firstReportedBy: ev?.claimed_by,
			firstReportedAt: ev ? new Date(ev.claimed_at).toISOString() : null,
			attemptErrors: errors.map(e => `${new Date(e.at).toISOString()}  ${e.message}`),
		},
	})
}
