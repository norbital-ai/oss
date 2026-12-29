import { watch } from '@norbital-ai/ui/behaviors';
import { observe } from '@norbital-ai/ui/effect';
import { Stream } from 'effect';
import type { LogLine } from '../../decl/workspace-client.ts';
import type { Chat } from './chat.svelte.ts';
import { decision_of, messageFrame, type Decided } from './decisions.ts';

/**
 * The open envoy thread's decisions, each under every message it decided (the newest wins). The log is an administrator's:
 * its tail is read when a message arrives or is consumed; steps and streaming tokens do not reread it.
 */
export function decision_log(chat: Chat) {
	let events = $state.raw<readonly LogLine[]>([]);
	const frame = $derived(messageFrame(chat.open.window.rows));
	const log = observe(() => {
		const { open, props } = chat;
		void frame;
		return props.admin === true && open.thread && open.id !== null
			? Stream.fromEffect(
					props.api.logs.list({ conversation: open.id, text: 'decision.made', limit: 200 })
				)
			: null;
	});
	// the last answer stays while the next is read
	watch(
		() => log.current,
		(read) => {
			if (read !== undefined) events = read.rows;
		}
	);
	watch(
		() => chat.open.id,
		() => {
			events = [];
		}
	);
	const decided = $derived.by(() => {
		const by_message = new Map<string, Decided>();
		for (const event of events) {
			const d = decision_of(event.attributes);
			for (const { id } of d.state?.pending ?? [])
				if (id !== undefined && !by_message.has(id)) by_message.set(id, { event, d });
		}
		return by_message;
	});
	return {
		get decided(): ReadonlyMap<string, Decided> {
			return decided;
		}
	};
}
