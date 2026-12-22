/*
 In-memory SendGrid + Twilio Studio for tests, combined with the fake ArcGIS
 service into one fetcher. Records every call; failures are scripted per test.
 Real accounts are exercised by scripts/check-providers.ts and send-test.ts.
*/
import { fakeFetcher, type FakeService } from './fakeArcgis'

export interface MailCall { auth: string, body: any }
export interface ExecutionCall { auth: string, flowSid: string, to: string, from: string, parameters: any }

export interface FakeProviders {
	mails: MailCall[]
	executions: ExecutionCall[]
	// return a Response to fail this call, or undefined to accept it
	failMail?: (body: any) => Response | undefined
	failExecution?: (call: ExecutionCall, attempt: number) => Response | undefined
	attemptsByTo: Map<string, number>
}

export function fakeProviders(): FakeProviders {
	return { mails: [], executions: [], attemptsByTo: new Map() }
}

export const sgError = (status: number, errors: { message: string, field?: string }[]) =>
	Response.json({ errors }, { status })
export const twError = (status: number, code: number, message: string) =>
	Response.json({ code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status }, { status })

export function fakeAll(svc: FakeService, p: FakeProviders): typeof fetch {
	const arcgis = fakeFetcher(svc)
	let msgN = 0, exN = 0
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input))
		const auth = new Headers(init?.headers).get('authorization') ?? ''
		if (url.hostname === 'api.sendgrid.com' && url.pathname === '/v3/mail/send') {
			const body = JSON.parse(String(init?.body))
			const fail = p.failMail?.(body)
			if (fail) return fail
			p.mails.push({ auth, body })
			return new Response(null, { status: 202, headers: { 'x-message-id': `msg${++msgN}` } })
		}
		const ex = /^\/v2\/Flows\/([^/]+)\/Executions$/.exec(url.pathname)
		if (url.hostname === 'studio.twilio.com' && ex) {
			const form = new URLSearchParams(String(init?.body))
			const call: ExecutionCall = {
				auth, flowSid: decodeURIComponent(ex[1]!), to: form.get('To')!, from: form.get('From')!,
				parameters: JSON.parse(form.get('Parameters') ?? 'null'),
			}
			const attempt = (p.attemptsByTo.get(call.to) ?? 0) + 1
			p.attemptsByTo.set(call.to, attempt)
			const fail = p.failExecution?.(call, attempt)
			if (fail) return fail
			p.executions.push(call)
			return Response.json({ sid: `FN${String(++exN).padStart(32, '0')}`, status: 'active' }, { status: 201 })
		}
		if (url.hostname.endsWith('sendgrid.com') || url.hostname.endsWith('twilio.com')) {
			throw new Error(`fake providers: unexpected call ${url}`)
		}
		return arcgis(input, init)
	}) as typeof fetch
}
