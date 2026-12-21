/*
 GUID and SQL helpers. ArcGIS returns GUIDs in varying formats ("{ABC-...}",
 "abc-..."), same as the OWERS widgets' normKey. Compare normalized; query with
 the braced upper-case form, which GUID/GlobalID fields accept.
*/
const GUID = /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/i

/** "{abc-…}" | "ABC-…" -> "ABC-…". Returns null for anything that isn't a GUID */
export function normKey(v: unknown): string | null {
	if (typeof v !== 'string') return null
	const m = GUID.exec(v.trim())
	return m ? m[1]!.toUpperCase() : null
}

/** SQL literal for a normalized key, as GUID fields expect it */
export function guidLiteral(norm: string): string {
	return `'{${norm}}'`
}

/** SQL string literal: single quotes doubled */
export function sqlString(v: string): string {
	return `'${v.replace(/'/g, "''")}'`
}

/** SQL literal for a field value of either type */
export function sqlValue(v: string | number): string {
	return typeof v === 'number' ? String(v) : sqlString(v)
}

/** split into arrays of at most n */
export function chunk<T>(xs: T[], n: number): T[][] {
	const out: T[][] = []
	for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
	return out
}
