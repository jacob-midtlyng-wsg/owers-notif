/*
 ArcGIS REST client for one tenant's feature service, signed in with OAuth app
 credentials (client_credentials). DESIGN.md §4.

 - fetch is injected so tests run without the network
 - ArcGIS reports most errors as HTTP 200 with {error:{code,message}}; those
   are thrown as ArcGISError
 - an invalid/expired token (498/499) clears the cached token and retries once
*/
import type { Tenant } from '../tenants/schema'
import { chunk } from '../util/keys'

export type Fetcher = typeof fetch

export class ArcGISError extends Error {
	constructor(
		message: string,
		readonly code?: number,
		// the failing endpoint. Never holds a token (tokens go in the POST body)
		readonly url?: string,
		// start of the response body when it wasn't usable JSON
		readonly responseSnippet?: string,
		// the request parameters, token and secrets removed: e.g. the where clause
		readonly request?: Record<string, string>,
	) {
		super(message)
	}
}
/** sign-in itself failed: bad client id/secret, app removed. Worth an admin alert */
export class ArcGISAuthError extends ArcGISError {}

// --- layer metadata (subset of the layer JSON we use) ------------------------

export interface CodedValue { name: string, code: string | number }
export interface FieldInfo {
	name: string
	alias?: string
	type: string                       // esriFieldTypeString, esriFieldTypeDate, ...
	domain?: { type: string, codedValues?: CodedValue[] } | null
}
export interface RelationshipInfo {
	id: number
	relatedTableId: number
	role: 'esriRelRoleOrigin' | 'esriRelRoleDestination'
	keyField: string
	cardinality: string
}
export interface LayerInfo {
	id: number
	name: string
	objectIdField: string
	globalIdField?: string
	fields: FieldInfo[]
	relationships?: RelationshipInfo[]
	editFieldsInfo?: { creationDateField?: string, creatorField?: string, editDateField?: string, editorField?: string } | null
	maxRecordCount?: number
}

export type Attributes = Record<string, unknown>

export interface QueryOptions {
	where: string
	outFields?: string[]           // default *
	orderByFields?: string
}

// --- caches (per isolate) -----------------------------------------------------
// Not request state: a cache of server-issued tokens and schema keyed by tenant.
// Losing it only costs a re-fetch.
const tokenCache = new Map<string, { token: string, expires: number }>()
const layerCache = new Map<string, { info: LayerInfo, expires: number }>()
const LAYER_TTL_MS = 10 * 60_000
// app tokens: ask for 2 h, refresh 5 min before expiry
const TOKEN_MINUTES = 120
const TOKEN_SKEW_MS = 5 * 60_000
const TIMEOUT_MS = 20_000

export function clearArcGISCaches(): void {
	tokenCache.clear()
	layerCache.clear()
}

export class ArcGISClient {
	private readonly serviceUrl: string

	constructor(
		private readonly tenant: Tenant,
		private readonly clientSecret: string,
		private readonly fetcher: Fetcher = fetch,
	) {
		this.serviceUrl = tenant.service_url.replace(/\/+$/, '')
	}

	// --- auth -------------------------------------------------------------------

	private get tokenKey(): string {
		return `${this.tenant.portal_url}|${this.tenant.arcgis_client_id}`
	}

	async token(): Promise<string> {
		const cached = tokenCache.get(this.tokenKey)
		if (cached && cached.expires - TOKEN_SKEW_MS > Date.now()) return cached.token

		const url = `${this.tenant.portal_url.replace(/\/+$/, '')}/sharing/rest/oauth2/token`
		const body = new URLSearchParams({
			client_id: this.tenant.arcgis_client_id,
			client_secret: this.clientSecret,
			grant_type: 'client_credentials',
			expiration: String(TOKEN_MINUTES),
			f: 'json',
		})
		// network failures, 5xx and non-JSON answers are transient (ArcGISError,
		// retried). Only a JSON answer without a token is an auth problem
		let res: Response
		try {
			res = await this.fetcher(url, { method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS) })
		} catch (e) {
			throw new ArcGISError(
				`could not reach the ArcGIS token endpoint (${e instanceof Error ? `${e.name}: ${e.message}` : e}); `
				+ `timeout is ${TIMEOUT_MS / 1000}s`, undefined, url)
		}
		const text = await res.text().catch(() => '')
		let json: { access_token?: string, expires_in?: number, error?: { code?: number, message?: string, details?: string[] } }
		try {
			json = JSON.parse(text)
		} catch {
			throw new ArcGISError(
				`the ArcGIS token endpoint answered HTTP ${res.status} ${res.statusText} with a response that is not JSON`.replace(/\s+/g, ' '),
				res.status, url, text.slice(0, 500))
		}
		if (!json.access_token) {
			throw new ArcGISAuthError(
				`ArcGIS app sign-in failed for client_id ${this.tenant.arcgis_client_id}: `
				+ `${json.error?.message ?? 'no access_token in the response'}`
				+ `${json.error?.details?.length ? ` (${json.error.details.join(' | ')})` : ''}`,
				json.error?.code, url)
		}
		tokenCache.set(this.tokenKey, {
			token: json.access_token,
			expires: Date.now() + (json.expires_in ?? TOKEN_MINUTES * 60) * 1000,
		})
		return json.access_token
	}

	// --- requests ---------------------------------------------------------------

	/** POST form-encoded to a service URL with the app token. Retries once on 498/499 */
	async request<T>(url: string, params: Record<string, string>, retried = false): Promise<T> {
		const body = new URLSearchParams({ ...params, f: 'json', token: await this.token() })
		let res: Response
		try {
			res = await this.fetcher(url, { method: 'POST', body, signal: AbortSignal.timeout(TIMEOUT_MS) })
		} catch (e) {
			throw new ArcGISError(
				`could not reach ArcGIS (${e instanceof Error ? `${e.name}: ${e.message}` : e}); `
				+ `timeout is ${TIMEOUT_MS / 1000}s`, undefined, url, undefined, params)
		}
		if (!res.ok) {
			const text = await res.text().catch(() => '')
			throw new ArcGISError(`ArcGIS answered HTTP ${res.status} ${res.statusText}`.trim(),
				res.status, url, text.slice(0, 500), params)
		}
		const text = await res.text()
		let json: T & { error?: { code?: number, message?: string, details?: string[] } }
		try {
			json = JSON.parse(text)
		} catch {
			throw new ArcGISError('ArcGIS returned a response that is not JSON', res.status, url, text.slice(0, 500), params)
		}
		if (json && typeof json === 'object' && 'error' in json && json.error) {
			const { code, message, details } = json.error
			if ((code === 498 || code === 499) && !retried) {
				tokenCache.delete(this.tokenKey)
				return this.request<T>(url, params, true)
			}
			throw new ArcGISError(
				`ArcGIS error ${code ?? ''}: ${[message ?? 'unknown error', ...(details ?? [])].filter(Boolean).join(' | ')}`.trim(),
				code, url, undefined, params)
		}
		return json
	}

	layerUrl(layerId: number): string {
		return `${this.serviceUrl}/${layerId}`
	}

	/** layer/table JSON: fields, domains, relationships. Cached 10 min per isolate */
	async layerInfo(layerId: number): Promise<LayerInfo> {
		const key = `${this.serviceUrl}|${layerId}`
		const hit = layerCache.get(key)
		if (hit && hit.expires > Date.now()) return hit.info
		const info = await this.request<LayerInfo>(this.layerUrl(layerId), {})
		layerCache.set(key, { info, expires: Date.now() + LAYER_TTL_MS })
		return info
	}

	/** attributes of every matching row, following pagination */
	async query(layerId: number, opts: QueryOptions): Promise<Attributes[]> {
		const info = await this.layerInfo(layerId)
		const pageSize = Math.max(1, info.maxRecordCount ?? 1000)
		const out: Attributes[] = []
		for (let offset = 0; ; offset += pageSize) {
			const json = await this.request<{
				features?: { attributes: Attributes }[]
				exceededTransferLimit?: boolean
			}>(`${this.layerUrl(layerId)}/query`, {
				where: opts.where,
				outFields: (opts.outFields ?? ['*']).join(','),
				returnGeometry: 'false',
				// pagination needs a stable order
				orderByFields: opts.orderByFields ?? info.objectIdField,
				resultOffset: String(offset),
				resultRecordCount: String(pageSize),
			})
			for (const f of json.features ?? []) out.push(f.attributes)
			if (!json.exceededTransferLimit) return out
		}
	}

	/** rows whose `field` is one of `literals` (already SQL literals). Chunked IN lists */
	async queryIn(layerId: number, field: string, literals: string[], outFields?: string[]): Promise<Attributes[]> {
		const out: Attributes[] = []
		for (const part of chunk([...new Set(literals)], 200)) {
			out.push(...await this.query(layerId, {
				where: `${field} IN (${part.join(',')})`, outFields,
			}))
		}
		return out
	}
}
