// Structured JSON logs: searchable in Workers Logs
type Fields = Record<string, unknown>

export function log(message: string, fields: Fields = {}): void {
	console.log(JSON.stringify({ level: 'info', message, ...fields }))
}

export function warn(message: string, fields: Fields = {}): void {
	console.warn(JSON.stringify({ level: 'warn', message, ...fields }))
}

export function error(message: string, fields: Fields = {}): void {
	console.error(JSON.stringify({ level: 'error', message, ...fields }))
}

export function errMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e)
}

export interface ErrorDetail {
	name: string
	message: string
	// ArcGIS error code (498 invalid token, 400 bad request, …) or HTTP status
	code?: number
	// the URL that failed. Never contains a token: tokens go in the POST body
	url?: string
	// first part of a non-JSON / non-OK response body, when there was one
	responseSnippet?: string
	// request parameters (where clause, outFields…), never tokens or secrets
	request?: Record<string, string>
	stack?: string
}

/** everything useful about an error, for logs and the event timeline */
export function describeError(e: unknown): ErrorDetail {
	if (!(e instanceof Error)) return { name: 'NonError', message: String(e) }
	const x = e as Error & { code?: unknown, url?: unknown, responseSnippet?: unknown, request?: unknown }
	return {
		name: e.constructor?.name || e.name,
		message: e.message,
		...(typeof x.code === 'number' ? { code: x.code } : {}),
		...(typeof x.url === 'string' ? { url: x.url } : {}),
		...(typeof x.responseSnippet === 'string' ? { responseSnippet: x.responseSnippet } : {}),
		...(x.request && typeof x.request === 'object' ? { request: x.request as Record<string, string> } : {}),
		...(e.stack ? { stack: e.stack.split('\n').slice(0, 8).join('\n') } : {}),
	}
}
