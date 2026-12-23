import { SvelteSet } from 'svelte/reactivity';
import type { AgentRow } from '../../protocol/wire.ts';

/** `after`: the newest stored seq when it was sent, so its stored row is the first matching person message past it. */
export type OutboxRow = AgentRow & { readonly stored?: string; readonly after?: number };
/** Still being sent: it has no stored row of its own yet. */
export const is_local = (row: Pick<AgentRow, 'id'>): boolean => row.id.startsWith('local:');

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
	const drop = (id: string) => {
		rows = rows.filter((row) => row.id !== id);
	};
	return {
		get rows() {
			return rows;
		},
		get direct(): ReadonlySet<string> {
			return direct;
		},
		add(row: OutboxRow): void {
			rows.push(row);
		},
		withdraw(id: string): boolean {
			drop(id);
			return !cancelled.delete(id);
		},
		clear(): void {
			rows = [];
			direct.clear();
		},
		arrived(stored: readonly AgentRow[]): void {
			const taken = new Set<string>();
			const answers = (item: OutboxRow, row: AgentRow) =>
				item.stored !== undefined
					? row.id === item.stored
					: !taken.has(row.id) &&
						row.role === 'user' &&
						row.seq > (item.after ?? Infinity) &&
						(row.text ?? '') === (item.text ?? '');
			const left = rows.filter((item) => {
				const row = stored.find((one) => answers(item, one));
				if (row === undefined) return true;
				taken.add(row.id);
				settled(item, row.id);
				return false;
			});
			if (left.length !== rows.length) rows = left;
		},
		/** The post answered with the stored row's id, if it has one; true when that row was cancelled meanwhile. */
		acknowledge(local: string, stored: string | null, live: readonly AgentRow[]): boolean {
			const item = rows.find((row) => row.id === local);
			if (stored === null || stored === '') {
				drop(local);
				cancelled.delete(local);
				return false;
			}
			if (item !== undefined) settled(item, stored);
			if (live.some((row) => row.id === stored)) drop(local);
			else rows = rows.map((row) => (row.id === local ? { ...row, stored } : row));
			return cancelled.delete(local);
		},
		cancel(row: OutboxRow): void {
			if (row.stored === undefined) cancelled.add(row.id);
			drop(row.id);
		}
	};
}
