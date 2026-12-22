/*
 Per-tenant secrets, set with `wrangler secret put <NAME>__<SLUG>`.
 SLUG is the tenant slug in upper case with '-' -> '_':
   tenant "or-deq" -> ARCGIS_CLIENT_SECRET__OR_DEQ

 Read by name at runtime, so they are not in the generated Env type.
*/
export type SecretName =
	| 'ARCGIS_CLIENT_SECRET'
	| 'SENDGRID_API_KEY'
	| 'TWILIO_API_KEY_SECRET'
	| 'WEBHOOK_SIGNATURE_KEY'

export function secretKey(name: SecretName, slug: string): string {
	return `${name}__${slug.toUpperCase().replace(/-/g, '_')}`
}

export class MissingSecretError extends Error {
	constructor(readonly key: string) {
		super(`secret ${key} is not set`)
	}
}

export function tenantSecret(env: Env, slug: string, name: SecretName): string {
	const key = secretKey(name, slug)
	// Env is generated from wrangler.jsonc; per-tenant secrets are dynamic names
	const value = (env as unknown as Record<string, unknown>)[key]
	if (typeof value !== 'string' || value === '') {
		throw new MissingSecretError(key)
	}
	return value
}
