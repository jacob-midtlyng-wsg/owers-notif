/*
 Who receives an event (DESIGN.md §3 step 3):
   Contact_Watersheds rows for the incident's watershed -> Contacts
   -> subscription allows (event_type, class)
   -> email: Notify via Email = yes + valid email
   -> sms:   Notify via Text = yes + mobile phone that converts to E.164
 Everyone left out, and why, is returned too: the admin view and logs explain
 every "why didn't X get it".

 NO PII LEAVES THIS MODULE except in `recipients`, which is used in memory to
 send and never stored. Skipped/warnings identify contacts by OBJECTID and
 GlobalID only (look them up in ArcGIS), and never repeat the bad value.
*/
import type { ArcGISClient, Attributes } from '../arcgis/client'
import type { EventType, IncidentClass, Tenant } from '../tenants/schema'
import { guidLiteral, normKey, sqlValue } from '../util/keys'
import { isEmail, toE164 } from './phone'
import { grants, matchSubscription } from './subscriptions'

export interface Recipient {
	contactId: string             // normalized contact uid
	objectId: number | null       // contact OBJECTID, for logs
	firstName: string
	lastName: string
	subscription: string
	email?: string
	phone?: string                // E.164
	attributes: Attributes        // the whole contact row, for template data
}

export type SkipReason =
	| 'no_subscription'           // empty subscription field
	| 'unmapped_subscription'     // value not in tenant.subscriptions (alert)
	| 'not_subscribed'            // subscription doesn't cover this event
	| 'email_off_text_off'        // both notify flags off
	| 'no_valid_address'          // flags on, but no usable email/phone

// detail: the subscription code where relevant (a domain value, not PII)
export interface Skipped { contactId: string, objectId: number | null, reason: SkipReason, detail?: string }

export interface Resolution {
	recipients: Recipient[]
	skipped: Skipped[]
	// channel-level problems on contacts that still got the other channel
	warnings: { contactId: string, objectId: number | null, detail: string }[]
	// distinct subscription values with no mapping (admin alert)
	unmappedSubscriptions: string[]
	// incident has no watershed value: nobody can be resolved (admin alert)
	noWatershed: boolean
	// for the event timeline
	watershedKey: string | null
	linkedContacts: number        // Contact_Watersheds rows for the watershed
	contactsFound: number         // of those, rows found in Contacts
}

/** a key value as a SQL literal: GUIDs braced, anything else by its type */
function keyLiteral(v: unknown): string | null {
	const norm = normKey(v)
	if (norm) return guidLiteral(norm)
	if (typeof v === 'string' && v !== '') return sqlValue(v)
	if (typeof v === 'number') return sqlValue(v)
	return null
}

function keyId(v: unknown): string {
	return normKey(v) ?? String(v)
}

function isYes(v: unknown, yes: string | number): boolean {
	return v != null && String(v).trim().toLowerCase() === String(yes).toLowerCase()
}

function str(v: unknown): string {
	return v == null ? '' : String(v).trim()
}

export async function resolveRecipients(
	client: ArcGISClient, tenant: Tenant, incident: Attributes,
	eventType: EventType, incidentClass: IncidentClass,
): Promise<Resolution> {
	const out: Resolution = {
		recipients: [], skipped: [], warnings: [], unmappedSubscriptions: [], noWatershed: false,
		watershedKey: null, linkedContacts: 0, contactsFound: 0,
	}

	const watershedRaw = incident[tenant.incident.watershed_field]
	out.watershedKey = watershedRaw == null ? null : String(watershedRaw)
	const watershedLit = keyLiteral(watershedRaw)
	if (!watershedLit) {
		out.noWatershed = true
		return out
	}

	const cw = tenant.contact_watersheds
	const links = await client.query(cw.table_id, {
		where: `${cw.watershed_field} = ${watershedLit}`,
		outFields: [cw.contact_field],
	})
	const contactLits = links.map(l => keyLiteral(l[cw.contact_field])).filter((l): l is string => l !== null)
	out.linkedContacts = new Set(contactLits).size
	if (contactLits.length === 0) return out

	const c = tenant.contacts
	const contacts = await client.queryIn(c.table_id, c.uid_field, contactLits)
	out.contactsFound = contacts.length
	const oidField = (await client.layerInfo(c.table_id)).objectIdField

	const unmapped = new Set<string>()
	const seen = new Set<string>()
	for (const row of contacts) {
		const contactId = keyId(row[c.uid_field])
		if (seen.has(contactId)) continue
		seen.add(contactId)
		const oid = row[oidField]
		const objectId = typeof oid === 'number' ? oid : null

		const sub = matchSubscription(tenant, row[c.subscriptions_field])
		if (sub.status === 'none') { out.skipped.push({ contactId, objectId, reason: 'no_subscription' }); continue }
		if (sub.status === 'unmapped') {
			unmapped.add(sub.code)
			out.skipped.push({ contactId, objectId, reason: 'unmapped_subscription', detail: sub.code })
			continue
		}
		if (!grants(sub.grants, eventType, incidentClass)) {
			out.skipped.push({ contactId, objectId, reason: 'not_subscribed', detail: sub.code })
			continue
		}

		const wantsEmail = isYes(row[c.notify_email_field], c.yes_value)
		const wantsText = isYes(row[c.notify_text_field], c.yes_value)
		if (!wantsEmail && !wantsText) { out.skipped.push({ contactId, objectId, reason: 'email_off_text_off' }); continue }

		const rawEmail = str(row[c.email_field])
		const email = wantsEmail && isEmail(rawEmail) ? rawEmail : undefined
		const phone = wantsText ? toE164(row[c.mobile_phone_field]) ?? undefined : undefined
		// the value itself is never repeated: it's PII even when invalid
		if (wantsEmail && !email) {
			out.warnings.push({ contactId, objectId, detail: `${c.notify_email_field} is on, but ${c.email_field} is ${rawEmail ? 'not a valid email address' : 'empty'}` })
		}
		if (wantsText && !phone) {
			const rawPhone = str(row[c.mobile_phone_field])
			out.warnings.push({ contactId, objectId, detail: `${c.notify_text_field} is on, but ${c.mobile_phone_field} is ${rawPhone ? 'not a usable phone number' : 'empty'}` })
		}
		if (!email && !phone) { out.skipped.push({ contactId, objectId, reason: 'no_valid_address' }); continue }

		out.recipients.push({
			contactId, objectId,
			firstName: c.first_name_field ? str(row[c.first_name_field]) : '',
			lastName: c.last_name_field ? str(row[c.last_name_field]) : '',
			subscription: sub.code,
			email, phone,
			attributes: row,
		})
	}
	out.unmappedSubscriptions = [...unmapped]
	return out
}
