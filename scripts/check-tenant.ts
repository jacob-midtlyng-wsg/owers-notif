/*
 npm run check:tenant -- <slug>
 Read-only check of tenants/<slug>.json against the live feature service.
 Reads ARCGIS_CLIENT_SECRET__<SLUG> from the environment or .dev.vars.
 Prints schema facts and counts only, never record contents.
*/
import { readFileSync, existsSync } from 'node:fs'
import { ArcGISClient } from '../src/arcgis/client'
import { checkTenant } from '../src/tenants/check'
import { tenantSchema } from '../src/tenants/schema'
import { secretKey } from '../src/tenants/secrets'

const slug = process.argv[2]
if (!slug) { console.error('usage: npm run check:tenant -- <slug>'); process.exit(2) }

const tenant = tenantSchema.parse(JSON.parse(readFileSync(`tenants/${slug}.json`, 'utf8')))
const key = secretKey('ARCGIS_CLIENT_SECRET', slug)
let secret = process.env[key]
if (!secret && existsSync('.dev.vars')) {
	const line = readFileSync('.dev.vars', 'utf8').split(/\r?\n/).find(l => l.startsWith(`${key}=`))
	secret = line?.slice(key.length + 1).trim().replace(/^"(.*)"$/, '$1')
}
if (!secret) { console.error(`${key} is not set (environment or .dev.vars)`); process.exit(2) }

const findings = await checkTenant(tenant, new ArcGISClient(tenant, secret))
const icon = { ok: 'OK   ', warn: 'WARN ', error: 'ERROR' } as const
for (const f of findings) console.log(`${icon[f.level]} ${f.message}`)
const errors = findings.filter(f => f.level === 'error').length
console.log(`\n${errors ? `${errors} error(s)` : 'no errors'}, ${findings.filter(f => f.level === 'warn').length} warning(s)`)
process.exit(errors ? 1 : 0)
