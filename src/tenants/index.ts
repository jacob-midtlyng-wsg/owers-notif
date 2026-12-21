/*
 Tenant registry. Add a tenant: create tenants/{slug}.json, import it below,
 add it to RAW, set its secrets (secrets.ts), deploy.

 Configs are validated when the module loads: a bad config fails `npm test`
 and the deploy's first request loudly, instead of an incident at 2 a.m.
*/
import { tenantSchema, type Tenant } from './schema'

import dev from '../../tenants/dev.json'

const RAW: unknown[] = [
	dev,
]

function load(raw: unknown[]): Map<string, Tenant> {
	const out = new Map<string, Tenant>()
	for (const r of raw) {
		const t = tenantSchema.parse(r)
		if (out.has(t.slug)) throw new Error(`duplicate tenant slug ${t.slug}`)
		out.set(t.slug, t)
	}
	return out
}

const TENANTS = load(RAW)

export function getTenant(slug: string): Tenant | undefined {
	return TENANTS.get(slug)
}

export function allTenants(): Tenant[] {
	return [...TENANTS.values()]
}

export { load as loadTenants }
export type { Tenant }
