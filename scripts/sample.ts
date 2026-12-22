/*
 A made-up incident and update for send:test, shaped like the real OWERS
 layers (field names and aliases from the sandbox service) with the values
 of the legacy example message. No real person's data.
*/
import type { FieldInfo, LayerInfo } from '../src/arcgis/client'
import type { LoadedRecord } from '../src/records/load'

const f = (name: string, alias: string, type = 'esriFieldTypeString'): FieldInfo => ({ name, alias, type })

const incidentLayer: LayerInfo = {
	id: 0, name: 'Incidents', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	editFieldsInfo: { creationDateField: 'created_date', creatorField: 'created_user', editDateField: 'last_edited_date', editorField: 'last_edited_user' },
	fields: [
		f('OBJECTID', 'OBJECTID', 'esriFieldTypeOID'),
		f('Incident_Name', 'Incident Name'),
		f('Status', 'Type'),
		f('Reporter', 'Reporter'),
		f('Reporter_Phone', 'Reporter Phone'),
		f('Location_Description', 'Location Description'),
		f('Road', 'Road'),
		f('Road_Mile', 'Road Mile', 'esriFieldTypeDouble'),
		f('River', 'River'),
		f('River_Mile', 'River Mile', 'esriFieldTypeSingle'),
		f('Material', 'Material'),
		f('Material_Other', 'Material Other'),
		f('Amount', 'Amount'),
		f('Notes', 'Notes'),
		f('Severity', 'Severity'),
		f('created_date', 'created_date', 'esriFieldTypeDate'),
		f('Incident_Date', 'Incident Date', 'esriFieldTypeDate'),
		f('GlobalID', 'GlobalID', 'esriFieldTypeGlobalID'),
		f('Watershed', 'Watershed', 'esriFieldTypeGUID'),
		f('entered_by_phone', 'Entered By Phone'),
		f('entered_by', 'Entered By'),
	],
}

const updateLayer: LayerInfo = {
	id: 6, name: 'Incident Updates', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	editFieldsInfo: { creationDateField: 'CreationDate' },
	fields: [
		f('OBJECTID', 'OBJECTID', 'esriFieldTypeOID'),
		f('Notes', 'Notes'),
		f('Entered_By', 'Entered By'),
		f('Phone', 'Phone'),
		f('CreationDate', 'CreationDate', 'esriFieldTypeDate'),
		f('GlobalID', 'GlobalID', 'esriFieldTypeGlobalID'),
		f('Incident_GUID', 'Incident GUID', 'esriFieldTypeGUID'),
	],
}

export function sampleIncident(now = Date.now()): LoadedRecord {
	return {
		layer: incidentLayer,
		attributes: {
			OBJECTID: 215041, Incident_Name: 'jm test', Status: 'Test', Reporter: '', Reporter_Phone: '',
			Location_Description: '', Road: 'MCKENZIE', Road_Mile: 33.87, River: 'McKenzie River', River_Mile: 44.8,
			Material: 'Unknown', Material_Other: 'test', Amount: '', Notes: 'test', Severity: 'Unknown',
			created_date: now, Incident_Date: now, GlobalID: '{00000000-0000-0000-0000-000000000001}',
			Watershed: '{00000000-0000-0000-0000-000000000002}', entered_by_phone: '5555555555', entered_by: 'jm',
		},
	}
}

export function sampleUpdate(now = Date.now()): LoadedRecord {
	return {
		layer: updateLayer,
		attributes: {
			OBJECTID: 1, Notes: 'Containment boom in place; sheen moving downstream.', Entered_By: 'jm', Phone: '5555555555',
			CreationDate: now, GlobalID: '{00000000-0000-0000-0000-000000000003}', Incident_GUID: '{00000000-0000-0000-0000-000000000001}',
		},
	}
}
