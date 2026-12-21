/*
 Retry schedule for a failing event. MAX_RETRIES must equal max_retries of the
 owers-notification-events consumer in wrangler.jsonc (tested).

 attempt:   1    2    3    4     5     6      7      8      9
 then wait: 30s  1m   2m   4m    8m    10m    10m    10m    -> dead-letter
 elapsed:   0    30s  1.5m 3.5m  7.5m  15.5m  25.5m  35.5m  45.5m

 Admins get an early "still failing, retrying" alert when attempt 2 fails
 (about 1.5 min after the first attempt) and a final alert when retries run
 out (about 45 min). One failure alone is usually a blip: no alert.
*/
export const MAX_RETRIES = 8
export const EARLY_ALERT_AFTER_ATTEMPT = 2

/** seconds to wait after failed attempt n (1-based) */
export function retryDelaySeconds(attempt: number): number {
	return Math.min(600, 30 * 2 ** (Math.max(1, attempt) - 1))
}

/** total seconds from the first attempt until the event is given up */
export function totalRetryWindowSeconds(): number {
	let s = 0
	for (let a = 1; a <= MAX_RETRIES; a++) s += retryDelaySeconds(a)
	return s
}

export function describeDuration(seconds: number): string {
	if (seconds < 90) return `${Math.round(seconds)} seconds`
	return `${Math.round(seconds / 60)} minutes`
}
