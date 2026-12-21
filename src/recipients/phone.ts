/*
 Contact phone -> E.164 for Twilio. Contacts.Mobile_Phone is free text
 (length 25): "(541) 555-1234", "541.555.1234 x12", "+1 541 555 1234".
 US numbers are assumed when there's no leading +. Returns null when the
 number can't be trusted: better a logged skip than a text to a wrong number.
*/
export function toE164(raw: unknown): string | null {
	if (typeof raw !== 'string' && typeof raw !== 'number') return null
	// drop an extension: "x12", "ext. 12", "#12"
	const s = String(raw).trim().replace(/\s*(?:x|ext\.?|extension|#)\s*\d+\s*$/i, '')
	if (s === '') return null
	const plus = s.startsWith('+')
	if (/[^\d\s().+-]/.test(s)) return null   // letters etc.
	const digits = s.replace(/\D/g, '')

	if (plus) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null
	if (digits.length === 10) return /^[2-9]\d{2}[2-9]/.test(digits) ? `+1${digits}` : null
	if (digits.length === 11 && digits.startsWith('1')) {
		return /^1[2-9]\d{2}[2-9]/.test(digits) ? `+${digits}` : null
	}
	return null
}

/** loose check: something@something.tld, no spaces */
export function isEmail(v: unknown): v is string {
	return typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())
}
