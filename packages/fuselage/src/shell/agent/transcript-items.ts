// The transcript's rows as its reader meets them, turn by turn: a message, the work that followed it, the reply.
import type { AgentRow } from '../../protocol/wire.ts';
import type { Decided } from './decisions.ts';

/** `key` is the item's identity while its rows grow: its first row's. */
export type Item = { readonly key: string } & (
	| { readonly kind: 'message'; readonly row: AgentRow }
	/** Tool calls, received sub-agent messages and reasoning between two messages (a reply's own reasoning ahead of its text). */
	| { readonly kind: 'work'; readonly steps: [AgentRow, ...AgentRow[]] }
	/** Messages not for the agent (triage's `ignore`, or chatter) in one quiet block, which carries its decision. */
	| { readonly kind: 'aside'; readonly rows: [AgentRow, ...AgentRow[]]; decision?: Decided }
	/** The decision that closes a triaged batch; `awaiting` is a decided reply not written yet. */
	| { readonly kind: 'decision'; readonly decision: Decided; readonly awaiting: boolean }
);

/** A row shown on its own: a person's message, a held call's card, a question, a reply's text, a checkpoint or a verdict. */
function stands_alone(row: AgentRow): boolean {
	if (row.tool !== undefined) return false;
	if ((row.state === 'confirm' || row.state === 'approved') && row.call !== undefined) return true;
	if (row.role === 'assistant') return !!row.text || row.question !== undefined;
	if (row.role === 'system') return (row.tag === 'compact' || row.tag === 'verdict') && !!row.text;
	// a bare `/compact` is the checkpoint's own line, not a message; scheduled messages live in the floating dock
	return (
		row.role === 'user' &&
		row.report === undefined &&
		row.text !== '/compact' &&
		row.state !== 'scheduled' &&
		(!!row.text || (row.files?.length ?? 0) > 0)
	);
}
const works = (row: AgentRow): boolean =>
	row.tool !== undefined ||
	row.report !== undefined ||
	(row.role === 'assistant' && !!row.reasoning);

/** `decided` names each triaged message's decision; it closes its batch after the last message it named. */
export function transcript_items(
	rows: readonly AgentRow[],
	decided: ReadonlyMap<string, Decided>
): readonly Item[] {
	const closes = new Map<string, string>();
	for (const { id } of rows) {
		const decision = decided.get(id);
		if (decision !== undefined) closes.set(decision.event.id, id);
	}
	const replied = rows.findLastIndex((row) => row.role === 'assistant' && !!row.text);
	const items: Item[] = [];
	for (const [index, row] of rows.entries()) {
		const last = items.at(-1);
		if (works(row)) {
			if (last?.kind === 'work') last.steps.push(row);
			else items.push({ key: `steps:${row.id}`, kind: 'work', steps: [row] });
		}
		if (stands_alone(row)) {
			if (row.role !== 'user' || row.tag !== 'ambient')
				items.push({ key: row.id, kind: 'message', row });
			else if (last?.kind === 'aside') last.rows.push(row);
			else items.push({ key: `ignored:${row.id}`, kind: 'aside', rows: [row] });
		}
		const decision = decided.get(row.id);
		if (decision === undefined || closes.get(decision.event.id) !== row.id) continue;
		const { action } = decision.d;
		// the row is the record: an ambient row was not answered, so a `respond` decision naming it is stale (a
		// re-run after a restart) and must not leave a phantom "reply pending" for ever
		if (row.tag === 'ambient' && action !== 'ignore') continue;
		const block = items.at(-1);
		if (block?.kind === 'aside' && action !== 'respond') block.decision = decision;
		else
			items.push({
				key: `decision:${decision.event.id}`,
				kind: 'decision',
				decision,
				awaiting: action === 'respond' && index > replied
			});
	}
	return items;
}

const parts = (item: Item): readonly unknown[] => {
	switch (item.kind) {
		case 'message':
			return [item.row];
		case 'work':
			return item.steps;
		case 'aside':
			return [item.decision, ...item.rows];
		case 'decision':
			return [item.decision, item.awaiting];
	}
};
/** An item made of what it was made of before stays the same object, so a patch draws again only what it changed. */
export function keep_items(held: readonly Item[], next: readonly Item[]): readonly Item[] {
	const by_key = new Map(held.map((item) => [item.key, item]));
	return next.map((item) => {
		const was = by_key.get(item.key);
		if (was === undefined || was.kind !== item.kind) return item;
		const before = parts(was),
			after = parts(item);
		return before.length === after.length && before.every((part, i) => part === after[i])
			? was
			: item;
	});
}

/** A channel message as its sender said it. */
export const said = (row: AgentRow): string =>
	`${row.author ? `${row.author}: ` : ''}${row.text ?? ''}`;
/** On a channel thread, what each reply answers: the messages its turn took since its previous reply. */
export function replying_to(rows: readonly AgentRow[]): ReadonlyMap<string, string> {
	const answers = new Map<string, string>(),
		waiting = new Map<string, string[]>();
	for (const row of rows) {
		if (row.turn === undefined) continue;
		const taken = waiting.get(row.turn) ?? [];
		if (row.role === 'user' && row.tag !== 'ambient') waiting.set(row.turn, [...taken, said(row)]);
		else if (row.role === 'assistant' && !!row.text && taken.length > 0) {
			answers.set(row.id, taken.join(' · '));
			waiting.delete(row.turn);
		}
	}
	return answers;
}
