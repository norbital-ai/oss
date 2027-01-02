// Who hears that a run or a turn ended where nobody watches it, once (`lifecycle.ts`, `lifecycle.verify.tla.ts`): an
// automation's run an agent started, the run that carries a turn, a sub-agent's turn and a system agent's task.

/** The ended runs among `ids` no job here watches; the end of one that was is its job's to tell, so it is let go of. */
export const unwatched = (watched: Set<string>, ids: readonly string[]): readonly string[] =>
	ids.filter((id) => !watched.delete(id));

/**
 * What an unwatched run that ended comes to. `note`: the conversation that started it is told. A turn's run that failed
 * for good `gives up` its conversation, unless a turn of it runs here (`turning`), which ends it itself.
 */
export const runComesTo = (
	run: 'a turn' | 'other',
	turning: boolean
): 'note' | 'gives up' | 'nothing' => {
	if (run === 'other') return 'note';
	return turning ? 'nothing' : 'gives up';
};

/**
 * How a turn left its conversation: it `settled` it, it was `cut` with the conversation still to be settled by another, or
 * somebody `stopped` the conversation while it ran. Only one of a turn's settling and a stop finds a conversation running,
 * so a stop that came after the turn had settled leaves that turn's end its own to tell.
 */
export type Left = 'settled' | 'cut' | 'stopped';

/**
 * Who hears that a conversation's turn ended: the parent of a sub-agent, or who started a system agent's `task`. Nobody,
 * while it still reads `running`, for another turn goes on from it. A stop is told by whoever stopped it and not by the
 * turn it cut, so each of the two is heard only of a conversation in the state it left.
 */
export type Hears =
	| { readonly _tag: 'Parent'; readonly parent: string }
	| { readonly _tag: 'Starter' }
	| { readonly _tag: 'Nobody' };
export const hearsOf = (
	conversation: {
		readonly parent: string | null;
		readonly task: boolean;
		readonly status: 'idle' | 'running' | 'stopped';
	},
	left: Left
): Hears => {
	const { parent, task, status } = conversation;
	if (parent === null && !task) return { _tag: 'Nobody' };
	if (status === 'running') return { _tag: 'Nobody' };
	if (left !== 'settled' && (status === 'stopped') !== (left === 'stopped'))
		return { _tag: 'Nobody' };
	return parent === null ? { _tag: 'Starter' } : { _tag: 'Parent', parent };
};

/** A turn's last word as far as its report reads it. */
type Reply = { readonly meta: { readonly tag: string; readonly asked?: true } | null };
/** Whether the turn ended on a question. */
export const asks = (reply: Reply | null): boolean =>
	reply?.meta?.tag === 'reply' && reply.meta.asked === true;
/**
 * OpenCode's background `task` states; a question, a confirmation pause (`held`: its card waits for the person) and a
 * stop are ours. A turn that left no reply failed, or in a conversation that reads `stopped`, that is how it ended: a stop
 * told, or a card the stop declined.
 */
export const stateOf = (
	reply: Reply | null,
	held: boolean,
	stopped: boolean
): 'cancelled' | 'confirm' | 'question' | 'error' | 'completed' => {
	if (stopped && reply === null) return 'cancelled';
	if (held) return 'confirm';
	if (asks(reply)) return 'question';
	return reply === null || reply.meta?.tag === 'failed' ? 'error' : 'completed';
};
