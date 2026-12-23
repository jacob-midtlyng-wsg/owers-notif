/*
 Shared by the scripts: tenant files and secrets from the environment or
 .dev.vars (gitignored). Secret values are never printed.
*/
import { existsSync, readFileSync } from 'node:fs'
import { type Tenant, tenantSchema } from '../src/tenants/schema'
import { type SecretName, secretKey } from '../src/tenants/secrets'

export function loadTenantFile(slug: string | undefined, usage: string): Tenant {
	if (!slug) { console.error(`usage: ${usage}`); process.exit(2) }
	return tenantSchema.parse(JSON.parse(readFileSync(`tenants/${slug}.json`, 'utf8')))
}

function devVars(): Record<string, string> {
	if (!existsSync('.dev.vars')) return {}
	const out: Record<string, string> = {}
	for (const line of readFileSync('.dev.vars', 'utf8').split(/\r?\n/)) {
		const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
		if (m) out[m[1]!] = m[2]!.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
	}
	return out
}

/** by exact name; undefined if not set anywhere */
export function readVar(name: string): string | undefined {
	return process.env[name] || devVars()[name] || undefined
}

export function readSecret(name: SecretName, slug: string): { key: string, value: string | undefined } {
	const key = secretKey(name, slug)
	return { key, value: readVar(key) }
}

export function requireSecret(name: SecretName, slug: string): string {
	const { key, value } = readSecret(name, slug)
	if (!value) { console.error(`${key} is not set (environment or .dev.vars)`); process.exit(2) }
	return value
}

export type Level = 'ok' | 'warn' | 'error' | 'info'
const icon: Record<Level, string> = { ok: 'OK   ', warn: 'WARN ', error: 'ERROR', info: '     ' }

export class Report {
	errors = 0
	warnings = 0
	line(level: Level, message: string): void {
		if (level === 'error') this.errors++
		if (level === 'warn') this.warnings++
		console.log(`${icon[level]} ${message}`)
	}
	heading(text: string): void { console.log(`\n${text}`) }
	finish(): void {
		console.log(`\n${this.errors ? `${this.errors} error(s)` : 'no errors'}, ${this.warnings} warning(s)`)
		process.exitCode = this.errors ? 1 : 0
	}
}
