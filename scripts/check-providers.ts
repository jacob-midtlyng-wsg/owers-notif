/*
 npm run check:providers -- <slug>
 Checks the tenant's SendGrid and Twilio setup with real API calls, and sends
 nothing to anyone:
   SendGrid  the key works and can send; its templates exist and have an
             active version; a sandbox-mode request is accepted (SendGrid
             validates it and delivers nothing)
   Twilio    the API key works; each Studio flow exists, is published and
             valid, and each of the six combinations (new/update × real/test/
             automated test) reaches a Send Message widget
   Alerts    the admin-alert key works
 Secrets from the environment or .dev.vars:
   SENDGRID_API_KEY__<SLUG>, TWILIO_API_KEY_SECRET__<SLUG>, ALERT_SENDGRID_API_KEY
 Prints settings and template text, never contact data.
*/
import { ProviderError } from '../src/providers/errors'
import { getScopes, getTemplate, sendTemplateMail } from '../src/providers/sendgrid'
import { type FlowState, getFlow } from '../src/providers/twilio'
import { buildEventData, forRecipient, type TemplateData } from '../src/templates/data'
import type { TemplateRef, Tenant } from '../src/tenants/schema'
import { COMBINATIONS, routeFor } from './flowRoute'
import { loadTenantFile, readSecret, readVar, Report } from './lib'
import { sampleIncident } from './sample'

const tenant = loadTenantFile(process.argv[2], 'npm run check:providers -- <slug>')
const r = new Report()

const ids = (ref: TemplateRef) => [...new Set(typeof ref === 'string' ? [ref] : Object.values(ref))]
const why = (e: unknown) => (e instanceof ProviderError ? `${e.message}${e.moreInfo ? ` (${e.moreInfo})` : ''}` : String(e))

function sampleData(t: Tenant): TemplateData {
	const d = buildEventData({ tenant: t, eventType: 'new_incident', incidentClass: 'test', incident: sampleIncident(), watershedName: 'McKenzie' })
	return forRecipient(d, { contactId: '', objectId: null, firstName: 'Provider', lastName: 'Check', subscription: 'check', attributes: {} })
}

async function checkSendGridKey(label: string, apiKey: string): Promise<boolean> {
	try {
		const scopes = await getScopes(apiKey)
		r.line('ok', `${label}: key accepted (${scopes.length} permission(s))`)
		if (!scopes.includes('mail.send')) r.line('error', `${label}: key lacks Mail Send permission`)
		if (scopes.includes('api_keys.create') || scopes.some(s => s.startsWith('user.'))) {
			r.line('warn', `${label}: key looks like Full Access; a Restricted Access key with only Mail Send is enough`)
		}
		return true
	} catch (e) {
		r.line('error', `${label}: ${why(e)}`)
		return false
	}
}

async function sendgrid(t: Tenant): Promise<void> {
	r.heading('SendGrid (customer email)')
	if (!t.email) { r.line('warn', `tenants/${t.slug}.json has no "email" block: email is not set up`); return }
	const { key, value: apiKey } = readSecret('SENDGRID_API_KEY', t.slug)
	if (!apiKey) { r.line('error', `${key} is not set (environment or .dev.vars)`); return }
	if (!await checkSendGridKey('SendGrid', apiKey)) return
	r.line('info', `from: ${t.email.from_name} <${t.email.from}>${t.email.reply_to ? `, reply-to ${t.email.reply_to}` : ''}`)

	for (const id of ids(t.email.template_id)) {
		try {
			const tpl = await getTemplate(apiKey, id)
			const active = tpl.versions.find(v => v.active === 1 || v.active === true)
			if (tpl.generation && tpl.generation !== 'dynamic') r.line('error', `template ${id} "${tpl.name}" is a ${tpl.generation} template; it must be a Dynamic template`)
			if (!active) r.line('error', `template ${id} "${tpl.name}" has no active version`)
			else r.line('ok', `template ${id} "${tpl.name}": active version "${active.name}", subject: ${active.subject ?? '(none)'}`)
		} catch (e) {
			if (e instanceof ProviderError && e.status === 403) {
				r.line('warn', `template ${id}: this key can't read templates (fine for sending; the sandbox request below still checks the template id)`)
			} else {
				r.line('error', `template ${id}: ${why(e)}`)
			}
		}
		try {
			await sendTemplateMail(apiKey, {
				from: { email: t.email.from, name: t.email.from_name },
				templateId: id,
				// sandbox mode: validated, never delivered
				personalizations: [{ to: { email: t.email.from }, data: sampleData(t) }],
				categories: ['owers', 'owers-check'],
				sandbox: true,
			})
			r.line('ok', `template ${id}: SendGrid accepted a sandbox request (validated, nothing delivered)`)
		} catch (e) {
			r.line('error', `template ${id}: sandbox request refused: ${why(e)}`)
		}
	}
	r.line('info', 'Not checkable here: whether the from address is verified or on an authenticated domain. send:test proves it.')
}

async function twilio(t: Tenant): Promise<void> {
	r.heading('Twilio Studio (customer text)')
	if (!t.sms) { r.line('warn', `tenants/${t.slug}.json has no "sms" block: text is not set up`); return }
	const { key, value: secret } = readSecret('TWILIO_API_KEY_SECRET', t.slug)
	if (!secret) { r.line('error', `${key} is not set (environment or .dev.vars)`); return }
	const auth = { keySid: t.sms.api_key_sid, keySecret: secret }
	r.line('info', `account ${t.sms.account_sid}, API key ${t.sms.api_key_sid}, from ${t.sms.from}`)

	for (const sid of ids(t.sms.studio_flow_sid)) {
		try {
			const flow = await getFlow(auth, sid)
			r.line('ok', `flow ${sid} "${flow.friendly_name}": revision ${flow.revision}, last changed ${flow.date_updated ?? '?'}`)
			if (flow.status !== 'published') r.line('error', `flow ${sid} is ${flow.status}: publish it; API executions run the published revision`)
			else r.line('ok', `flow ${sid} is published`)
			if (flow.valid === false) r.line('error', `flow ${sid} is not valid: ${JSON.stringify(flow.errors ?? [])}`)
			const states = flow.definition?.states ?? []
			const restNext = states.find(s => s.type === 'trigger')?.transitions?.find(tr => tr.event === 'incomingRequest')?.next
			if (!restNext) r.line('error', `flow ${sid}: the trigger's "REST API" transition is not connected to anything, so executions do nothing`)
			else r.line('ok', `flow ${sid}: REST API trigger goes to "${restNext}"`)
			// which message each combination reaches, as Studio would choose it
			const reached = new Map<string, { widget: FlowState, combos: string[] }>()
			for (const [eventType, cls] of COMBINATIONS) {
				const combo = `${eventType}:${cls}`
				const route = routeFor(states, { event_type: eventType, incident_class: cls })
				if (route.kind === 'send') {
					const entry = reached.get(route.widget.name) ?? { widget: route.widget, combos: [] }
					entry.combos.push(combo)
					reached.set(route.widget.name, entry)
					r.line('ok', `${combo} → "${route.widget.name}"`)
				} else if (route.kind === 'none') {
					r.line('error', `${combo} reaches no Send Message widget (path: ${route.path.join(' → ') || 'none'}): these texts would be silently dropped`)
				} else {
					r.line('warn', `${combo}: can't follow the flow (${route.reason}); check this branch by hand or with send:test --as ${combo}`)
				}
			}
			for (const { widget: s, combos } of reached.values()) {
				const p = s.properties ?? {}
				r.line('info', `Send Message "${s.name}" (${combos.join(', ')}): to ${String(p.to ?? '?')}, from ${String(p.from ?? '?')}${p.service ? `, service ${String(p.service)}` : ''}`)
				if (p.body !== undefined) r.line('info', `  body: ${String(p.body).replace(/\n/g, '\n        ')}`)
				else r.line('warn', `Send Message "${s.name}" has no custom body (Content Template?); this check can't show its text`)
				if (p.to !== '{{contact.channel.address}}') r.line('warn', `Send Message "${s.name}" does not send to {{contact.channel.address}} (the execution's To)`)
				if (String(p.body ?? '').includes('{%')) r.line('info', `  "${s.name}" contains Liquid logic ({% … %}); it works, but the starter flow keeps logic in the splits`)
			}
		} catch (e) {
			if (e instanceof ProviderError && e.status === 403) {
				r.line('warn', `flow ${sid}: this API key can't read flows (fine for sending if it may create executions; send:test proves it)`)
			} else {
				r.line('error', `flow ${sid}: ${why(e)}`)
			}
		}
	}
}

async function alerts(): Promise<void> {
	r.heading('Admin alert email (Worker-wide)')
	const key = readVar('ALERT_SENDGRID_API_KEY')
	if (!key) { r.line('warn', 'ALERT_SENDGRID_API_KEY is not set: admin alerts are logged but not emailed'); return }
	await checkSendGridKey('Alert key', key)
	r.line('info', 'Alert sender is ALERT_FROM_EMAIL in wrangler.jsonc; it must be a verified sender of that key\'s account.')
}

await sendgrid(tenant)
await twilio(tenant)
await alerts()
r.finish()
