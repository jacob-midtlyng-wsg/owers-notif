/*
 SendGrid v3 over fetch (no SDK). DESIGN.md §3, §5.
   POST /v3/mail/send   202 Accepted; X-Message-Id identifies the request in
                        the Activity Feed (each recipient's sg_message_id
                        starts with it)
   GET  /v3/scopes      the API key's own permissions (provider check)
   GET  /v3/templates/{id}  template and its versions (provider check)
 Errors: {"errors":[{"message","field","help"}]}.
*/
import type { Fetcher } from '../arcgis/client'
import { isTransientStatus, ProviderError, redact } from './errors'

const API = 'https://api.sendgrid.com'
const TIMEOUT_MS = 20_000
export const MAX_PERSONALIZATIONS = 1000

export interface Address { email: string, name?: string }

export interface TemplatePersonalization {
	to: Address
	data: unknown
	// strings only (SendGrid rejects other types)
	customArgs?: Record<string, string>
}

export interface TemplateMail {
	from: Address
	replyTo?: Address
	templateId: string
	personalizations: TemplatePersonalization[]
	categories?: string[]
	customArgs?: Record<string, string>
	// validate only, deliver nothing (provider check)
	sandbox?: boolean
}

export interface SendResult { status: number, messageId: string | null }

interface SendGridErrorBody { errors?: { message?: string, field?: string | null }[] }

function classify(status: number, body: SendGridErrorBody): ProviderError {
	const errors = body.errors ?? []
	const text = redact(errors.map(e => (e.field ? `${e.field}: ` : '') + (e.message ?? '')).join('; ') || `HTTP ${status}`)
	const field = errors[0]?.field ?? undefined
	if (isTransientStatus(status)) return new ProviderError('sendgrid', 'transient', `SendGrid is unavailable or rate limiting (HTTP ${status}): ${text}`, status, field)
	if (status === 401) return new ProviderError('sendgrid', 'config', `SendGrid rejected the API key (HTTP 401): ${text}`, status, field)
	if (status === 403) return new ProviderError('sendgrid', 'config', `SendGrid refused the send (HTTP 403; usually an unverified sender or a key without Mail Send permission): ${text}`, status, field)
	// every error is about a recipient address: the address is the problem
	if (status === 400 && errors.length > 0 && errors.every(e => /^personalizations\.\d+\.to/.test(e.field ?? ''))) {
		return new ProviderError('sendgrid', 'contact', `SendGrid refused a recipient address: ${text}`, status, field)
	}
	return new ProviderError('sendgrid', 'config', `SendGrid rejected the request (HTTP ${status}): ${text}`, status, field)
}

async function call(apiKey: string, method: 'GET' | 'POST', path: string, body: unknown, fetcher: Fetcher): Promise<Response> {
	let res: Response
	try {
		res = await fetcher(`${API}${path}`, {
			method,
			headers: { authorization: `Bearer ${apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
	} catch (e) {
		throw new ProviderError('sendgrid', 'transient', `Could not reach SendGrid: ${e instanceof Error ? e.message : String(e)}`)
	}
	if (!res.ok) {
		const text = await res.text()
		let parsed: SendGridErrorBody = {}
		try { parsed = JSON.parse(text) as SendGridErrorBody } catch { parsed = { errors: [{ message: text.slice(0, 300) }] } }
		throw classify(res.status, parsed)
	}
	return res
}

async function mailSend(apiKey: string, payload: unknown, fetcher: Fetcher): Promise<SendResult> {
	const res = await call(apiKey, 'POST', '/v3/mail/send', payload, fetcher)
	await res.body?.cancel()
	return { status: res.status, messageId: res.headers.get('x-message-id') }
}

/** one request, up to MAX_PERSONALIZATIONS recipients, each with its own data */
export async function sendTemplateMail(apiKey: string, m: TemplateMail, fetcher: Fetcher = fetch): Promise<SendResult> {
	if (m.personalizations.length === 0 || m.personalizations.length > MAX_PERSONALIZATIONS) {
		throw new Error(`personalizations must be 1..${MAX_PERSONALIZATIONS}, got ${m.personalizations.length}`)
	}
	return mailSend(apiKey, {
		from: m.from,
		...(m.replyTo ? { reply_to: m.replyTo } : {}),
		template_id: m.templateId,
		personalizations: m.personalizations.map(p => ({
			to: [p.to],
			dynamic_template_data: p.data,
			...(p.customArgs ? { custom_args: p.customArgs } : {}),
		})),
		...(m.categories?.length ? { categories: m.categories } : {}),
		...(m.customArgs ? { custom_args: m.customArgs } : {}),
		...(m.sandbox ? { mail_settings: { sandbox_mode: { enable: true } } } : {}),
	}, fetcher)
}

/** plain-text mail (admin alerts) */
export async function sendTextMail(apiKey: string, from: Address, to: Address[], subject: string, text: string,
	categories: string[], fetcher: Fetcher = fetch): Promise<SendResult> {
	return mailSend(apiKey, {
		from,
		// one personalization per recipient: alert recipients don't see each other
		personalizations: to.map(a => ({ to: [a] })),
		subject,
		content: [{ type: 'text/plain', value: text }],
		categories,
		// keep links in alerts readable and unwrapped
		tracking_settings: { click_tracking: { enable: false }, open_tracking: { enable: false } },
	}, fetcher)
}

export async function getScopes(apiKey: string, fetcher: Fetcher = fetch): Promise<string[]> {
	const res = await call(apiKey, 'GET', '/v3/scopes', null, fetcher)
	const body = await res.json<{ scopes?: string[] }>()
	return body.scopes ?? []
}

export interface TemplateInfo {
	id: string
	name: string
	generation?: string
	versions: { id: string, name: string, active: number | boolean, subject?: string, updated_at?: string }[]
}

export async function getTemplate(apiKey: string, id: string, fetcher: Fetcher = fetch): Promise<TemplateInfo> {
	const res = await call(apiKey, 'GET', `/v3/templates/${encodeURIComponent(id)}`, null, fetcher)
	return res.json<TemplateInfo>()
}
