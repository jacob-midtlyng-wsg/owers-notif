/*
 Twilio Studio REST API v2 over fetch (no SDK). DESIGN.md §3, §5.
   POST /v2/Flows/{FlowSid}/Executions   To, From, Parameters (JSON)
        201 Created -> execution sid (FN...)
        409 / 20409: this To already has an active execution of the flow
        429 / 20429: over 20 new executions per second for the account
   GET  /v2/Flows/{FlowSid}               status draft|published, valid,
                                           definition (provider check)
 Auth: HTTP Basic with an API key (SK... : secret), never the auth token.
 Errors: {"code","message","more_info","status"}.
*/
import type { Fetcher } from '../arcgis/client'
import { isTransientStatus, ProviderError, redact } from './errors'

const API = 'https://studio.twilio.com'
const TIMEOUT_MS = 20_000

export interface TwilioAuth { keySid: string, keySecret: string }

interface TwilioErrorBody { code?: number, message?: string, more_info?: string, status?: number }

// errors about the recipient's number (send to everyone else, fix the contact)
const CONTACT_CODES = new Set([
	21211,   // invalid 'To' phone number
	21614,   // 'To' is not a valid mobile number
	21610,   // recipient replied STOP (unsubscribed)
	21408,   // permission to send to this region not enabled
	21612,   // cannot route to this number
])

function classify(status: number, b: TwilioErrorBody): ProviderError {
	const text = redact(b.message ?? `HTTP ${status}`)
	const code = b.code
	const make = (kind: 'contact' | 'config' | 'transient', msg: string) =>
		new ProviderError('twilio', kind, msg, status, code, b.more_info)
	if (status === 409 || code === 20409) return make('transient', `The contact already has an active execution of this Studio flow (409/20409): ${text}`)
	if (isTransientStatus(status)) return make('transient', `Twilio is unavailable or rate limiting (HTTP ${status}${code ? `, code ${code}` : ''}): ${text}`)
	if (code !== undefined && CONTACT_CODES.has(code)) return make('contact', `Twilio refused the recipient's number (code ${code}): ${text}`)
	if (status === 401) return make('config', `Twilio rejected the API key (HTTP 401${code ? `, code ${code}` : ''}): ${text}`)
	if (status === 403) return make('config', `Twilio refused: the API key lacks permission (HTTP 403${code ? `, code ${code}` : ''}): ${text}`)
	if (status === 404) return make('config', `Studio flow not found (HTTP 404${code ? `, code ${code}` : ''}): ${text}`)
	return make('config', `Twilio rejected the request (HTTP ${status}${code ? `, code ${code}` : ''}): ${text}`)
}

async function call(auth: TwilioAuth, method: 'GET' | 'POST', path: string, form: Record<string, string> | null, fetcher: Fetcher): Promise<Response> {
	let res: Response
	try {
		res = await fetcher(`${API}${path}`, {
			method,
			headers: {
				authorization: `Basic ${btoa(`${auth.keySid}:${auth.keySecret}`)}`,
				...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
			},
			body: form ? new URLSearchParams(form).toString() : undefined,
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
	} catch (e) {
		throw new ProviderError('twilio', 'transient', `Could not reach Twilio: ${e instanceof Error ? e.message : String(e)}`)
	}
	if (!res.ok) {
		const text = await res.text()
		let parsed: TwilioErrorBody = {}
		try { parsed = JSON.parse(text) as TwilioErrorBody } catch { parsed = { message: text.slice(0, 300) } }
		throw classify(res.status, parsed)
	}
	return res
}

export interface ExecutionInput { flowSid: string, to: string, from: string, parameters: unknown }

/** start the flow for one recipient; returns the execution sid */
export async function createExecution(auth: TwilioAuth, x: ExecutionInput, fetcher: Fetcher = fetch): Promise<string> {
	const res = await call(auth, 'POST', `/v2/Flows/${encodeURIComponent(x.flowSid)}/Executions`, {
		To: x.to, From: x.from, Parameters: JSON.stringify(x.parameters),
	}, fetcher)
	const body = await res.json<{ sid?: string }>()
	return body.sid ?? ''
}

export interface FlowInfo {
	sid: string
	friendly_name: string
	status: 'draft' | 'published'
	revision: number
	valid?: boolean
	errors?: unknown[]
	warnings?: unknown[]
	date_updated?: string
	definition?: { states?: FlowState[], initial_state?: string }
}

export interface FlowState {
	name: string
	type: string
	transitions?: { event: string, next?: string, conditions?: { type?: string, arguments?: string[], value?: string }[] }[]
	properties?: Record<string, unknown>
}

export async function getFlow(auth: TwilioAuth, flowSid: string, fetcher: Fetcher = fetch): Promise<FlowInfo> {
	const res = await call(auth, 'GET', `/v2/Flows/${encodeURIComponent(flowSid)}`, null, fetcher)
	return res.json<FlowInfo>()
}
