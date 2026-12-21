/*
 In-memory stand-in for an ArcGIS Online feature service + token endpoint,
 injected as the ArcGISClient fetcher. Supports what the Worker sends:
   POST .../oauth2/token
   POST .../FeatureServer/{id}            (layer JSON)
   POST .../FeatureServer/{id}/query      where: "F = lit" | "F IN (lit, …)"
 GUID literals match case- and brace-insensitively, like GUID fields do.
*/
import type { Attributes, LayerInfo } from '../src/arcgis/client'

export interface FakeLayer { info: LayerInfo, rows: Attributes[] }

export interface FakeService {
	layers: Record<number, FakeLayer>
	calls: { url: string, params: Record<string, string> }[]
	// set to make the token endpoint reject sign-in
	rejectSignIn?: boolean
	// tokens issued; a token in `expired` gets a 498 once
	expired: Set<string>
	issued: number
}

function parseLiteral(s: string): string | number {
	s = s.trim()
	if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
	return Number(s)
}

function norm(v: unknown): string {
	return String(v).replace(/[{}]/g, '').toUpperCase()
}

function matches(row: Attributes, where: string): boolean {
	const eq = /^(\w+) = (.+)$/.exec(where)
	if (eq) return norm(row[eq[1]!]) === norm(parseLiteral(eq[2]!))
	const inn = /^(\w+) IN \((.+)\)$/.exec(where)
	if (inn) {
		const vals = inn[2]!.split(',').map(v => norm(parseLiteral(v)))
		return vals.includes(norm(row[inn[1]!]))
	}
	if (where === '1=1') return true
	throw new Error(`fake ArcGIS can't parse where: ${where}`)
}

export function fakeService(layers: Record<number, FakeLayer>): FakeService {
	return { layers, calls: [], expired: new Set(), issued: 0 }
}

export function fakeFetcher(svc: FakeService): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
		svc.calls.push({ url, params })

		if (url.endsWith('/oauth2/token')) {
			if (svc.rejectSignIn) return Response.json({ error: { code: 400, message: 'Invalid client_id' } })
			svc.issued++
			return Response.json({ access_token: `tok${svc.issued}`, expires_in: 7200 })
		}

		if (svc.expired.has(params.token!)) {
			svc.expired.delete(params.token!)
			return Response.json({ error: { code: 498, message: 'Invalid token.' } })
		}

		const m = /\/FeatureServer\/(\d+)(\/query)?$/.exec(url)
		const layer = m ? svc.layers[Number(m[1])] : undefined
		if (!m || !layer) return Response.json({ error: { code: 400, message: `no layer for ${url}` } })
		if (!m[2]) return Response.json(layer.info)

		const all = layer.rows.filter(r => matches(r, params.where!))
		const offset = Number(params.resultOffset ?? 0)
		const count = Number(params.resultRecordCount ?? 1000)
		const page = all.slice(offset, offset + count)
		return Response.json({
			features: page.map(attributes => ({ attributes })),
			exceededTransferLimit: offset + count < all.length,
		})
	}) as typeof fetch
}
