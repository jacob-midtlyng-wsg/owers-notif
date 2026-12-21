import { describe, expect, it } from 'vitest'
import wranglerConfig from '../wrangler.jsonc?raw'
import { renderAlert } from '../src/alerts'
import { MAX_RETRIES, retryDelaySeconds, totalRetryWindowSeconds } from '../src/pipeline/retry'

describe('retry schedule', () => {
	it('backs off 30s, 1m, 2m, 4m, 8m, then 10m', () => {
		expect([1, 2, 3, 4, 5, 6, 7, 8].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 480, 600, 600, 600])
	})
	it('gives up about 45 minutes after the first attempt', () => {
		expect(totalRetryWindowSeconds()).toBe(2730)
	})
	it('matches max_retries in wrangler.jsonc', () => {
		const m = /"queue": "owers-notification-events",[\s\S]*?"max_retries": (\d+)/.exec(wranglerConfig)
		expect(Number(m?.[1])).toBe(MAX_RETRIES)
	})
})

describe('alert email', () => {
	it('has every section and the timeline query', () => {
		const body = renderAlert({
			tenant: 'example', eventId: 42, key: 'k', severity: 'critical', title: 'Something broke',
			whatHappened: 'It broke.', whatItMeans: 'Nobody notified.', whatToCheck: ['Look here', 'Then there'],
			facts: { globalId: 'ABC', error: { code: 400 } },
		}, Date.UTC(2026, 11, 21, 18, 0))
		expect(body).toContain('[OWERS example] CRITICAL: Something broke')
		for (const h of ['WHAT HAPPENED', 'WHAT IT MEANS', 'WHAT TO CHECK', 'FACTS', 'WHERE TO LOOK']) expect(body).toContain(h)
		expect(body).toContain('1. Look here')
		expect(body).toContain('Event id: 42')
		expect(body).toContain('WHERE event_id = 42')
		expect(body).toMatch(/Dec 21, 2026.*10:00:00 AM PST.*2026-12-21T18:00:00.000Z/)
	})
})
