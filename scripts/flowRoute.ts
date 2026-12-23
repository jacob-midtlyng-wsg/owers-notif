// Follows a Studio flow definition from the REST API trigger for given flow.data, the way
// Studio would, to find which Send Message widget a combination reaches. Only what the
// starter flow uses is evaluated: Split Based On with equal_to / not_equal_to conditions
// on {{flow.data.…}} inputs. Anything else is reported as "can't follow", not guessed.
import type { FlowState } from '../src/providers/twilio'

export type Route =
	| { kind: 'send', widget: FlowState, path: string[] }
	| { kind: 'none', path: string[] }
	| { kind: 'unknown', path: string[], reason: string }

function resolve(expr: string, data: Record<string, unknown>): string | undefined {
	const m = /^\s*{{\s*flow\.data\.([\w.]+)\s*}}\s*$/.exec(expr)
	if (!m) return undefined
	const v = m[1]!.split('.').reduce<unknown>((o, k) => (o != null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), data)
	return v == null ? '' : String(v)
}

export function routeFor(states: FlowState[], data: Record<string, unknown>): Route {
	const byName = new Map(states.map(s => [s.name, s]))
	const trigger = states.find(s => s.type === 'trigger')
	let next = trigger?.transitions?.find(t => t.event === 'incomingRequest')?.next
	const path: string[] = []
	while (next) {
		if (path.includes(next)) return { kind: 'unknown', path, reason: `loop at "${next}"` }
		path.push(next)
		const s = byName.get(next)
		if (!s) return { kind: 'unknown', path, reason: `no widget named "${next}"` }
		if (s.type === 'send-message') return { kind: 'send', widget: s, path }
		if (s.type !== 'split-based-on') return { kind: 'unknown', path, reason: `"${s.name}" is a ${s.type} widget` }
		const input = String(s.properties?.input ?? '')
		let chosen: string | undefined
		let matched = false
		for (const t of s.transitions ?? []) {
			if (t.event !== 'match') continue
			for (const c of t.conditions ?? []) {
				const value = resolve(c.arguments?.[0] ?? input, data)
				if (value === undefined) return { kind: 'unknown', path, reason: `"${s.name}" tests something other than {{flow.data.…}}` }
				let hit: boolean
				if (c.type === 'equal_to') hit = value === (c.value ?? '')
				else if (c.type === 'not_equal_to') hit = value !== (c.value ?? '')
				else return { kind: 'unknown', path, reason: `"${s.name}" uses a "${c.type}" condition` }
				if (hit) { chosen = t.next; matched = true; break }
			}
			if (matched) break
		}
		if (!matched) chosen = s.transitions?.find(t => t.event === 'noMatch')?.next
		next = chosen
	}
	return { kind: 'none', path }
}

export const COMBINATIONS = [
	['new_incident', 'real'], ['new_incident', 'test'], ['new_incident', 'automated_test'],
	['incident_update', 'real'], ['incident_update', 'test'], ['incident_update', 'automated_test'],
] as const
