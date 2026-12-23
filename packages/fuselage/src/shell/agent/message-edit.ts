import { create_inline_edit } from '@norbital-ai/ui/behaviors';
import type { AgentRow } from '../../protocol/wire.ts';
import type { Chat } from './chat.svelte.ts';

/** Rewriting a sent message where it stands. Losing the focus neither saves nor cancels. */
export function message_edit(chat: Chat) {
	const edit = create_inline_edit({
		value: (id) => chat.rows.find((row) => row.id === id)?.text ?? '',
		disabled: () => chat.revising || !chat.open.writable,
		commit: (id, next) => {
			const text = next.trim(),
				row = chat.rows.find((one) => one.id === id);
			if (row === undefined || text === '') return false;
			if (text !== (row.text ?? '').trim()) chat.revise(row, text);
			return true;
		}
	});
	return {
		/** The message being rewritten. */
		get id(): string | null {
			return edit.editing;
		},
		get savable(): boolean {
			return !chat.revising && edit.draft.trim() !== '';
		},
		begin: (row: AgentRow) => edit.begin(row.id, 'imperative', row.text ?? ''),
		save: () => edit.commit('imperative'),
		cancel: () => edit.cancel('imperative'),
		field: edit.input,
		field_attrs() {
			const { onblur: _onblur, ...attrs } = edit.input_attrs();
			return attrs;
		}
	};
}
export type MessageEdit = ReturnType<typeof message_edit>;
