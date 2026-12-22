/*
 Read the record a trigger identified, always from ArcGIS (callers only send a
 GlobalID; DESIGN.md §2). An update comes with its parent incident, found
 through the service's relationship between the two layers: the keys are read
 from the layer JSON, never configured (as in OWERS components/records/
 relationship.ts).
*/
import type { ArcGISClient, Attributes, LayerInfo } from '../arcgis/client'
import type { Tenant } from '../tenants/schema'
import { guidLiteral, normKey, sqlValue } from '../util/keys'

export type Kind = 'incident' | 'update'

export interface LoadedRecord {
	attributes: Attributes
	layer: LayerInfo
}

export type LoadResult =
	| { status: 'ok', kind: Kind, incident: LoadedRecord, update?: LoadedRecord, createdAt?: number }
	| { status: 'not_found' }
	// update whose incident was deleted (key cleared) or never set
	| { status: 'orphan', update: LoadedRecord }

export class SchemaError extends Error {}

export function globalIdField(layer: LayerInfo): string {
	return layer.globalIdField || 'GlobalID'
}

export function creationDate(layer: LayerInfo, attrs: Attributes): number | undefined {
	const f = layer.editFieldsInfo?.creationDateField
	const v = f ? attrs[f] : undefined
	return typeof v === 'number' ? v : undefined
}

async function byGlobalId(client: ArcGISClient, layerId: number, norm: string): Promise<LoadedRecord | null> {
	const layer = await client.layerInfo(layerId)
	const rows = await client.query(layerId, { where: `${globalIdField(layer)} = ${guidLiteral(norm)}` })
	return rows[0] ? { attributes: rows[0], layer } : null
}

/**
 Keys of the Incidents -> Incident Updates relationship:
 originKey on the incident (usually GlobalID), foreignKey on the update
*/
export function incidentUpdateKeys(incident: LayerInfo, update: LayerInfo): { originKey: string, foreignKey: string } {
	const onUpdate = update.relationships?.find(r =>
		r.relatedTableId === incident.id && r.role === 'esriRelRoleDestination')
	const onIncident = incident.relationships?.find(r =>
		r.relatedTableId === update.id && r.role === 'esriRelRoleOrigin')
	if (!onUpdate || !onIncident) {
		throw new SchemaError(`no relationship between incident layer ${incident.id} and update layer ${update.id}`)
	}
	return { originKey: onIncident.keyField, foreignKey: onUpdate.keyField }
}

export async function loadRecord(client: ArcGISClient, tenant: Tenant, kind: Kind, globalId: string): Promise<LoadResult> {
	const norm = normKey(globalId)
	if (!norm) return { status: 'not_found' }

	if (kind === 'incident') {
		const incident = await byGlobalId(client, tenant.incident.layer_id, norm)
		if (!incident) return { status: 'not_found' }
		return { status: 'ok', kind, incident, createdAt: creationDate(incident.layer, incident.attributes) }
	}

	const update = await byGlobalId(client, tenant.update.layer_id, norm)
	if (!update) return { status: 'not_found' }

	const incidentLayer = await client.layerInfo(tenant.incident.layer_id)
	const { originKey, foreignKey } = incidentUpdateKeys(incidentLayer, update.layer)
	const fk = update.attributes[foreignKey]
	if (fk == null || fk === '') return { status: 'orphan', update }

	// GUID keys need the braced literal; anything else is queried as its own type
	const fkNorm = normKey(fk)
	const literal = fkNorm ? guidLiteral(fkNorm) : sqlValue(fk as string | number)
	const rows = await client.query(tenant.incident.layer_id, { where: `${originKey} = ${literal}` })
	if (!rows[0]) return { status: 'orphan', update }

	return {
		status: 'ok', kind,
		incident: { attributes: rows[0], layer: incidentLayer },
		update,
		createdAt: creationDate(update.layer, update.attributes),
	}
}

/** the watershed's display name, or null if the key matches no watershed */
export async function watershedName(client: ArcGISClient, tenant: Tenant, key: unknown): Promise<string | null> {
	const norm = normKey(key)
	const literal = norm ? guidLiteral(norm) : typeof key === 'string' || typeof key === 'number' ? sqlValue(key) : null
	if (!literal) return null
	const w = tenant.watershed
	const rows = await client.query(w.layer_id, { where: `${w.uid_field} = ${literal}`, outFields: [w.name_field] })
	const name = rows[0]?.[w.name_field]
	return name == null ? null : String(name)
}
