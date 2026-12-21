/*
 OWERS Notifications Worker entry. DESIGN.md.

 Built so far: tenant config, ledger, queue consumer (load -> classify ->
 recipients). Next: sending, then the direct-call route, the poller, and the
 webhook receiver.
*/
import { allTenants } from './tenants'
import { failEvent, processEvent, type EventMessage } from './pipeline/process'
import { describeError, error, log } from './util/log'

const MAIN_QUEUE = 'owers-notification-events'

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url)
		if (request.method === 'GET' && url.pathname === '/health') {
			return Response.json({ ok: true, tenants: allTenants().map(t => t.slug) })
		}
		// /v1/{tenant}/notify and /v1/{tenant}/webhooks/arcgis land in later steps
		return Response.json({ error: 'not found' }, { status: 404 })
	},

	async queue(batch: MessageBatch<EventMessage>, env: Env): Promise<void> {
		for (const msg of batch.messages) {
			try {
				if (batch.queue === MAIN_QUEUE) {
					const result = await processEvent(env, msg.body)
					// retry schedule and alerts: src/pipeline/retry.ts
					if (result.outcome === 'ack') msg.ack()
					else msg.retry({ delaySeconds: result.delaySeconds })
				} else {
					// dead-letter queue: retries exhausted
					await failEvent(env, msg.body)
					msg.ack()
				}
			} catch (e) {
				// processEvent handles its own errors; this is the ledger itself failing
				error('queue message crashed (ledger or logging failure, not a delivery failure)', { queue: batch.queue, body: msg.body, attempts: msg.attempts, error: describeError(e) })
				msg.retry({ delaySeconds: 60 })
			}
		}
	},

	async scheduled(controller: ScheduledController): Promise<void> {
		// poller, stuck-event requeue and heartbeat land in the poller step
		log('cron tick', { cron: controller.cron, tenants: allTenants().length })
	},
} satisfies ExportedHandler<Env, EventMessage>
