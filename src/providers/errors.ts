/*
 Provider failures, sorted by what the Worker should do about them:
   contact    this recipient's address was refused: mark that delivery failed,
              tell the admins which contact (by OBJECTID) to fix, send the rest
   config     key, sender, template or flow is wrong: nothing on this channel
              can go out; critical alert, and retry so a quick fix still sends
   transient  network, rate limit, provider outage, contact busy: retry
 Provider error text can echo the address it refused, so it is redacted before
 it is logged or stored (no PII outside ArcGIS, DESIGN.md §9).
*/
export type Provider = 'sendgrid' | 'twilio'
export type FailureKind = 'contact' | 'config' | 'transient'

export class ProviderError extends Error {
	constructor(
		readonly provider: Provider,
		readonly kind: FailureKind,
		message: string,
		// HTTP status, when there was a response
		readonly status?: number,
		// provider error code (Twilio 20409, ...) or the SendGrid error field
		readonly code?: number | string,
		// the provider's documentation link for the code, when given
		readonly moreInfo?: string,
	) {
		super(message)
	}
}

const EMAIL = /[^\s@'"<>(),;:]+@[^\s@'"<>(),;:]+\.[a-z]{2,}/gi
// 7+ digits with optional separators, optional leading +
const PHONE = /\+?\d[\d\s().-]{5,}\d/g

/** strip email addresses and phone numbers from provider text */
export function redact(text: string): string {
	return text.replace(EMAIL, '[email]').replace(PHONE, '[number]')
}

export function isTransientStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500
}
