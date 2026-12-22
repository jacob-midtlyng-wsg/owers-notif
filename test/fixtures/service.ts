/*
 A small OWERS feature service for tests. Layer ids and contact fields follow
 the real layer JSON (dm_*.json: Incidents 0, Incident Updates 6,
 Watersheds 5, Contacts 7, Contact_Watersheds 8); GUIDs are
 deliberately mixed in case and braces, as ArcGIS returns them.
*/
import type { FieldInfo, LayerInfo } from '../../src/arcgis/client'
import type { FakeLayer } from '../fakeArcgis'

export const W1 = '{11111111-1111-1111-1111-111111111111}'
export const W2 = '{22222222-2222-2222-2222-222222222222}'
export const INC_REAL = '{AAAAAAAA-0000-0000-0000-000000000001}'
export const INC_TEST = '{AAAAAAAA-0000-0000-0000-000000000002}'
export const INC_HIST = '{AAAAAAAA-0000-0000-0000-000000000003}'
export const INC_ODD = '{AAAAAAAA-0000-0000-0000-000000000004}'
export const INC_NOWS = '{AAAAAAAA-0000-0000-0000-000000000005}'
export const UPD_REAL = '{BBBBBBBB-0000-0000-0000-000000000001}'
export const UPD_ORPHAN = '{BBBBBBBB-0000-0000-0000-000000000002}'

const contact = (n: number) => `{CCCCCCCC-0000-0000-0000-00000000000${n}}`

const f = (name: string, type = 'esriFieldTypeString'): FieldInfo => ({ name, alias: name.replace(/_/g, ' '), type })

const incidents: LayerInfo = {
	id: 0, name: 'Incidents', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	fields: [f('OBJECTID', 'esriFieldTypeOID'), f('GlobalID', 'esriFieldTypeGlobalID'), f('Incident_Name'),
		f('Status'), f('Watershed', 'esriFieldTypeGUID'), f('created_date', 'esriFieldTypeDate'),
		{ ...f('Severity'), domain: { type: 'codedValue', codedValues: [{ code: 'U', name: 'Unknown' }, { code: 'H', name: 'High' }] } },
		f('Incident_Date', 'esriFieldTypeDate'), f('River_Mile', 'esriFieldTypeDouble'), f('Notes'),
		f('Shape__Area', 'esriFieldTypeDouble')],
	relationships: [{ id: 3, relatedTableId: 6, role: 'esriRelRoleOrigin', keyField: 'GlobalID', cardinality: 'esriRelCardinalityOneToMany' }],
	editFieldsInfo: { creationDateField: 'created_date' },
	maxRecordCount: 1000,
}

const updates: LayerInfo = {
	id: 6, name: 'Incident Updates', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	fields: [f('OBJECTID', 'esriFieldTypeOID'), f('GlobalID', 'esriFieldTypeGlobalID'), f('Notes'),
		f('Incident_GUID', 'esriFieldTypeGUID'), f('CreationDate', 'esriFieldTypeDate')],
	relationships: [{ id: 3, relatedTableId: 0, role: 'esriRelRoleDestination', keyField: 'Incident_GUID', cardinality: 'esriRelCardinalityOneToMany' }],
	editFieldsInfo: { creationDateField: 'CreationDate' },
	maxRecordCount: 1000,
}

const contacts: LayerInfo = {
	id: 7, name: 'Contacts', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	fields: [f('OBJECTID', 'esriFieldTypeOID'), f('GlobalID', 'esriFieldTypeGlobalID'),
		...['First_Name', 'Last_Name', 'Email', 'Mobile_Phone', 'Notify_Via_Email', 'Notify_Via_Text',
			'Notification_Subscriptions'].map(n => f(n))],
	// small page size: exercises pagination
	maxRecordCount: 2,
}

const watersheds: LayerInfo = {
	id: 5, name: 'Watersheds', objectIdField: 'OBJECTID', globalIdField: 'GlobalID',
	fields: [f('OBJECTID', 'esriFieldTypeOID'), f('GlobalID', 'esriFieldTypeGlobalID'), f('Name')],
	maxRecordCount: 1000,
}

const contactWatersheds: LayerInfo = {
	id: 8, name: 'Contact_Watersheds', objectIdField: 'OBJECTID',
	fields: [f('Contact_ID', 'esriFieldTypeGUID'), f('Watershed_ID', 'esriFieldTypeGUID')],
	maxRecordCount: 1000,
}

const C = (n: number, first: string, sub: string | null, email: string | null, emailOn: string | null,
	phone: string | null, textOn: string | null) => ({
	OBJECTID: n, GlobalID: contact(n), First_Name: first, Last_Name: 'Tester', Email: email,
	Mobile_Phone: phone, Notify_Via_Email: emailOn, Notify_Via_Text: textOn, Notification_Subscriptions: sub,
})

export function serviceLayers(): Record<number, FakeLayer> {
	return {
		0: { info: incidents, rows: [
			{ OBJECTID: 1, GlobalID: INC_REAL, Incident_Name: 'real', Status: 'Active', Watershed: W1, created_date: 1797600000000,
				Severity: 'U', Incident_Date: 1797600000000, River_Mile: 44.8, Notes: null, Shape__Area: 12.5 },
			{ OBJECTID: 2, GlobalID: INC_TEST, Incident_Name: 'test', Status: 'Test', Watershed: W1.toLowerCase(), created_date: 1797600000000 },
			{ OBJECTID: 3, GlobalID: INC_HIST, Incident_Name: 'old', Status: 'Historical', Watershed: W1, created_date: 1797600000000 },
			{ OBJECTID: 4, GlobalID: INC_ODD, Incident_Name: 'odd', Status: 'Drill', Watershed: W1, created_date: 1797600000000 },
			{ OBJECTID: 5, GlobalID: INC_NOWS, Incident_Name: 'nows', Status: 'Active', Watershed: null, created_date: 1797600000000 },
		] },
		6: { info: updates, rows: [
			{ OBJECTID: 1, GlobalID: UPD_REAL, Notes: 'update', Incident_GUID: INC_REAL.toLowerCase(), CreationDate: 1797600100000 },
			{ OBJECTID: 2, GlobalID: UPD_ORPHAN, Notes: 'orphan', Incident_GUID: null, CreationDate: 1797600100000 },
		] },
		5: { info: watersheds, rows: [
			{ OBJECTID: 1, GlobalID: W1, Name: 'McKenzie' },
			{ OBJECTID: 2, GlobalID: W2, Name: 'Santiam' },
		] },
		7: { info: contacts, rows: [
			C(1, 'Ann', 'New Incidents', 'ann@example.com', 'Yes', '(541) 555-1234', 'Yes'),
			C(2, 'Bob', 'New Incidents and Incident Updates', 'bob@example.com', 'Yes', null, 'No'),
			C(3, 'Cy', 'New Incidents, Incident Updates and Test Incidents', null, 'No', '555-12', 'Yes'),
			C(4, 'Di', 'Never', 'di@example.com', 'Yes', null, null),
			C(5, 'Ed', 'Some New Code', 'ed@example.com', 'Yes', null, null),
			C(6, 'Fay', null, 'fay@example.com', 'Yes', null, null),
			C(7, 'Gus', 'New Incidents', 'gus@example.com', 'Yes', null, null),   // other watershed
			C(8, 'Hal', 'New Incidents, Incident Updates, Test Incidents, and Automated Test Incidents', 'hal@example.com', 'No', '5415550199', 'No'),
			C(9, 'Ivy', 'New Incidents, Incident Updates, Test Incidents, and Automated Test Incidents', 'not-an-email', 'Yes', '+1 541 555 0142', 'Yes'),
		] },
		8: { info: contactWatersheds, rows: [
			...[1, 2, 3, 4, 5, 6, 8, 9].map(n => ({ Contact_ID: contact(n), Watershed_ID: W1 })),
			{ Contact_ID: contact(1).toLowerCase(), Watershed_ID: W1 },     // duplicate link, other format
			{ Contact_ID: contact(7), Watershed_ID: W2 },
		] },
	}
}

export const contactId = (n: number) => contact(n).replace(/[{}]/g, '')
