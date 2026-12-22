/*
 Tenant config: one per customer (one ArcGIS feature service each). Stored as
 tenants/{slug}.json, validated here at startup and in tests. Shape mirrors
 OWERS Config (../owers/widgets/owers-config/src/config.ts) so a future OWERS
 Config "Notifications" section can generate it. DESIGN.md §6.

 Secrets are NOT here: see secrets.ts.
*/
import { z } from 'zod'

// "new_incident:real", "*:test", "incident_update:*"
const EVENT_TYPES = ['new_incident', 'incident_update'] as const
const CLASSES = ['real', 'test', 'automated_test'] as const
export type EventType = typeof EVENT_TYPES[number]
export type IncidentClass = typeof CLASSES[number]

const grant = z.string().regex(
	/^(new_incident|incident_update|\*):(real|test|automated_test|\*)$/,
	'expected "<new_incident|incident_update|*>:<real|test|automated_test|*>"')

const field = z.string().min(1)
const layerId = z.number().int().nonnegative()

// a template id, or a map keyed "event_type:incident_class" with a default.
// Lets the customer use one branching template or several plain ones
const templateRef = z.union([
	z.string().min(1),
	z.object({ default: z.string().min(1) }).catchall(z.string().min(1)),
])
export type TemplateRef = z.infer<typeof templateRef>

export const tenantSchema = z.object({
	slug: z.string().regex(/^[a-z0-9-]+$/, 'lower case letters, digits and -'),
	// false = triggers are accepted and logged, but nothing is processed
	enabled: z.boolean(),
	// true = recipients are resolved and logged, but only contacts listed in
	// dry_run_contact_ids are actually sent to. Contacts are named by GlobalID,
	// never by address: no PII outside ArcGIS (DESIGN.md §9)
	dry_run: z.boolean().default(false),
	dry_run_contact_ids: z.array(z.string()).default([]),

	portal_url: z.url().default('https://www.arcgis.com'),
	org_id: z.string().min(1),
	// OAuth app credentials (client_credentials). Created by the account that
	// OWNS the feature service: app item access only reaches the owner's items
	arcgis_client_id: z.string().min(1),

	// direct calls: browser origins allowed by CORS, and optionally groups the
	// signed-in user must belong to (any one). Empty = any member of org_id
	allowed_origins: z.array(z.url()).default([]),
	allowed_group_ids: z.array(z.string()).default([]),

	// direct and webhook triggers ignore records created before this (epoch ms),
	// so enabling a tenant never resends history. The poller uses its OBJECTID
	// high-water mark instead (initialized to the current max on first run)
	notify_created_after: z.number().int().nonnegative(),

	service_url: z.url().refine(u => /\/FeatureServer\/?$/i.test(u), 'must end in /FeatureServer'),

	incident: z.object({
		layer_id: layerId,
		// decides the incident class through incident_classes. Any field
		// (OWERS Config: incident_layer.notification_type_field)
		type_field: field,
		// holds the watershed's watershed.uid_field value
		watershed_field: field,
	}),
	// the parent incident is found through the service's relationship between
	// the two layers (read at runtime, like OWERS does)
	update: z.object({ layer_id: layerId }),
	watershed: z.object({
		layer_id: layerId,
		uid_field: field,
		name_field: field,
	}),
	contact_watersheds: z.object({
		table_id: layerId,
		contact_field: field,     // holds contacts.uid_field
		watershed_field: field,   // holds watershed.uid_field
	}),
	contacts: z.object({
		table_id: layerId,
		uid_field: field.default('GlobalID'),
		email_field: field,
		mobile_phone_field: field,
		notify_email_field: field,
		notify_text_field: field,
		// value of the notify fields meaning "yes"
		yes_value: z.union([z.string(), z.number()]).default('Yes'),
		subscriptions_field: field,
		first_name_field: field.optional(),
		last_name_field: field.optional(),
	}),

	// incident type_field code -> class. null = known value that is never
	// notified (Historical). A code not listed raises an admin alert
	incident_classes: z.record(z.string(), z.enum(CLASSES).nullable()),

	// subscription code -> what it receives. Codes are matched whole, never
	// split on commas (the codes contain commas). [] = receives nothing
	// (Never, N/A). A contact value not listed raises an admin alert
	subscriptions: z.record(z.string(), z.array(grant)),

	// "{site}/dashboard?incident={OBJECTID}": {site} = site_url, any other
	// {Field} = that incident attribute
	site_url: z.url(),
	incident_url_template: z.string().min(1),

	// display time zone for date fields in template data
	time_zone: z.string().default('America/Los_Angeles'),

	// A tenant without email or sms resolves recipients but cannot send that
	// channel: the event fails loudly (admin alert) rather than silently. Kept
	// optional so a new tenant can be checked against ArcGIS before the
	// providers are set up. DESIGN.md §5, provider-templates/README.md
	email: z.object({
		// a verified sender (single sender) or an address on an authenticated domain
		from: z.email(),
		from_name: z.string().default('OWERS'),
		reply_to: z.email().optional(),
		template_id: templateRef,
	}).optional(),
	sms: z.object({
		// passed as the execution's From: the Twilio number (E.164) or a
		// Messaging Service SID (MG...). Studio exposes it as {{flow.channel.address}}
		from: z.string().regex(/^(\+[1-9]\d{7,14}|MG[0-9a-f]{32})$/i, 'E.164 number or Messaging Service SID'),
		studio_flow_sid: templateRef,
		// a Twilio API key (SK...) of the account; its secret is the
		// TWILIO_API_KEY_SECRET__<SLUG> Worker secret. Never the auth token
		api_key_sid: z.string().regex(/^SK[0-9a-f]{32}$/i),
		// for console links in alerts and the provider check
		account_sid: z.string().regex(/^AC[0-9a-f]{32}$/i),
	}).optional(),
})

export type TenantInput = z.input<typeof tenantSchema>
export type Tenant = z.output<typeof tenantSchema>
export { EVENT_TYPES, CLASSES }
