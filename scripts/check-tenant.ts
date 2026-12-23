/*
 npm run check:tenant -- <slug>
 Read-only check of tenants/<slug>.json against the live feature service.
 Reads ARCGIS_CLIENT_SECRET__<SLUG> from the environment or .dev.vars.
 Prints schema facts and counts only, never record contents.
*/
import { ArcGISClient } from '../src/arcgis/client'
import { checkTenant } from '../src/tenants/check'
import { loadTenantFile, requireSecret } from './lib'

const tenant = loadTenantFile(process.argv[2], 'npm run check:tenant -- <slug>')
const secret = requireSecret('ARCGIS_CLIENT_SECRET', tenant.slug)

const findings = await checkTenant(tenant, new ArcGISClient(tenant, secret))
const icon = { ok: 'OK   ', warn: 'WARN ', error: 'ERROR' } as const
for (const f of findings) console.log(`${icon[f.level]} ${f.message}`)
const errors = findings.filter(f => f.level === 'error').length
console.log(`\n${errors ? `${errors} error(s)` : 'no errors'}, ${findings.filter(f => f.level === 'warn').length} warning(s)`)
process.exitCode = errors ? 1 : 0
