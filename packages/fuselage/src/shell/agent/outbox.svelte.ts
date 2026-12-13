import { SvelteSet } from 'svelte/reactivity';
import type { AgentRow } from '../../protocol/wire.ts';

/** `after`: the newest stored seq when it was sent, so its stored row is the first matching person message past it. */
export type OutboxRow = AgentRow & { readonly stored?: string; readonly after?: number };

/**
 * Optimistic messages stay until their actual stored rows arrive; cancellation can precede the post answer, and so can the
 * stored row. One sent while no turn ran (`state` null) starts the next turn: its stored row reads in the transcript
 * (`direct`), never in the steering queue, though the engine stores every message queued.
 */
export function message_outbox() {
	let rows = $state<OutboxRow[]>([]);
	const cancelled = new Set<string>();
	const direct = new SvelteSet<string>();
	const settled = (item: OutboxRow, stored: string) => {
		if (item.state === null) direct.add(stored);
	};
	return {
		get rows() { return rows; },
		get direct(): ReadonlySet<string> { return direct; },
		add(row: OutboxRow): void { rows.push(row); },
		withdraw(id: string): boolean {
			rows = rows.filter((row) => row.id !== id);
			return !cancelled.delete(id);
		},
		clear(): void { rows = []; direct.clear(); },
		arrived(stored: readonly AgentRow[]): void {
			const taken = new Set<string>();
			const match = (item: OutboxRow) =>
				item.stored !== undefined
					? stored.find((row) => row.id === item.stored)
					: stored.find((row) => !taken.has(row.id) && row.role === 'user' && row.seq > (item.after ?? Infinity) && (row.text ?? '') === (item.text ?? ''));
			const left = rows.filter((item) => {
				const row = match(item);
				if (row === undefined) return true;
				taken.add(row.id);
				settled(item, row.id);
				return false;
			});
			if (left.length !== rows.length) rows = left;
		},
		acknowledge(local: string, stored: string | null, live: readonly AgentRow[]): boolean {
			const item = rows.find((row) => row.id === local);
			if (item !== undefined && stored !== null && stored !== '') settled(item, stored);
			rows = stored === null || stored === '' || live.some((row) => row.id === stored)
				? rows.filter((item) => item.id !== local)
				: rows.map((item) => item.id === local ? { ...item, stored } : item);
			return cancelled.delete(local) && stored !== null && stored !== '';
		},
		cancel(row: OutboxRow): void {
			if (row.stored === undefined) cancelled.add(row.id);
			rows = rows.filter((item) => item.id !== row.id);
		}
	};
}
