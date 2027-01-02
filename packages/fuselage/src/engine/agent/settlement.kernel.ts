// Settling a transcript before a model reads it (`settlement.ts`, `settlement.verify.tla.ts`): what each pass over its
// rows does next, until nothing in it is open. A row a step left open, a card and a call without a result each end in the
// one form their state allows, and no saved call runs here.

/** A `sys_message` row as far as settling reads it. */
type Row = {
	readonly id: string;
	readonly state: string | null;
	readonly meta: { readonly tag: string } | null;
	readonly turn: string | null;
} & (
	| {
			readonly role: 'tool';
			/** The call it answers, and the reply that made the call. */
			readonly content: { readonly id: string; readonly assistant: string };
	  }
	| {
			readonly role: 'user' | 'assistant' | 'system' | null;
			readonly content:
				| null
				| string
				| { readonly toolCalls?: readonly { readonly id: string; readonly name: string }[] };
	  }
);

/**
 * What a pass over a transcript does, the first of them that something open calls for. `close`: a dead or stopped step
 * left rows open. `decline`: nobody answered a card. `wait`: an approved card's call runs in this process, and its
 * receipt comes. `warn`: one nothing here runs says that its outcome is unknown. `answer`: the calls without a result
 * say so (`unanswered`), and with none the transcript is settled. `stuck`, `corrupt`: no pass would help.
 */
export type Pass = 'close' | 'stuck' | 'corrupt' | 'decline' | 'wait' | 'warn' | 'answer';
export const nextPass = (
	rows: readonly Row[],
	/** An earlier pass closed the open rows; an approved card's call runs in this process. */
	at: { readonly closed: boolean; readonly running: boolean }
): Pass => {
	if (rows.some((row) => row.state === (row.role === 'tool' ? 'running' : 'streaming')))
		return at.closed ? 'stuck' : 'close';
	const cards = rows.filter(
		(row) => row.role === 'tool' && (row.state === 'confirm' || row.state === 'approved')
	);
	if (cards.some((row) => row.meta?.tag !== 'confirm')) return 'corrupt';
	if (cards.some((row) => row.state === 'confirm')) return 'decline';
	if (cards.length > 0) return at.running ? 'wait' : 'warn';
	return 'answer';
};

const keyOf = (assistant: string, call: string): string => `${assistant}\u0000${call}`;
/** The calls of the replies a model is `shown` that no row of the transcript answers, in their order. */
export const unanswered = (
	rows: readonly Row[],
	shown: readonly Row[]
): readonly {
	readonly id: string;
	readonly name: string;
	readonly assistant: string;
	readonly turn: string | null;
}[] => {
	const answered = new Set(
		rows.flatMap((row) =>
			row.role === 'tool' ? [keyOf(row.content.assistant, row.content.id)] : []
		)
	);
	return shown.flatMap((row) => {
		if (row.role !== 'assistant' || row.content === null || typeof row.content !== 'object')
			return [];
		return (row.content.toolCalls ?? [])
			.filter(({ id }) => !answered.has(keyOf(row.id, id)))
			.map(({ id, name }) => ({ id, name, assistant: row.id, turn: row.turn }));
	});
};
