import { Effect } from 'effect';
import { SvelteMap } from 'svelte/reactivity';
import type { AgentRow } from '../../protocol/wire.ts';
import type { CardApproval } from '../api-types.ts';
import { problem_of } from './acts.svelte.ts';
import type { Chat } from './chat.svelte.ts';

/** What became of the person's answer to a held call; a call they have not answered has none. */
type Answer =
	{ readonly status: 'answering' } | { readonly status: 'failed'; readonly problem: string };

/** The answers given on the transcript's cards. One can take minutes to carry out: a publish waits for the workspace to rebuild. */
export class Confirmations {
	readonly #chat: Chat;
	readonly #answers = new SvelteMap<string, Answer>();
	constructor(chat: Chat) {
		this.#chat = chat;
	}
	busy(row: AgentRow): boolean {
		return row.state === 'approved' || this.#answers.get(row.id)?.status === 'answering';
	}
	problem(row: AgentRow): string | null {
		const answer = this.#answers.get(row.id);
		return answer?.status === 'failed' ? answer.problem : null;
	}
	answer(row: AgentRow, approve: boolean, approval?: CardApproval): void {
		const { acts, open, props } = this.#chat;
		if (!open.writable || this.busy(row)) return;
		this.#answers.set(row.id, { status: 'answering' });
		acts.run(
			Effect.map(problem_of(props.api.agent.confirm(row.id, approve, approval)), (problem) => {
				// once it is taken the card stays busy until the server's `approved` state replaces its buttons
				if (problem !== null) this.#answers.set(row.id, { status: 'failed', problem });
			})
		);
	}
}
