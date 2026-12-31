// The statements that rewrite a turn's own rows (`turn-io.ts`), described by `turn-io.verify.sql.ts`.
import type { Json } from '../../decl/values.ts';
import { settle as settleMessage, stream as streamMessage } from '../conversations/store.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import type { InsertMessageRow } from './messages.ts';
import { storable } from './schema.ts';

/** A reply being written, with everything so far. */
export const streamCommit = (message: string, text: string, content: Json): MessageCommit => {
	const chain = new Chain(),
		source = streamMessage(chain, message, text, content);
	return { chain, source };
};

/** A row the step already wrote, finished. */
export const settleCommit = (
	message: string,
	to: Pick<InsertMessageRow, 'content' | 'text' | 'meta' | 'as'> & { readonly state?: 'confirm' }
): MessageCommit => {
	const chain = new Chain();
	const source = settleMessage(chain, message, {
		as: to.as,
		content: storable(to.content),
		text: to.text == null ? null : storable(to.text),
		meta: to.meta == null ? null : storable(to.meta),
		state: to.state ?? null
	});
	return { chain, source };
};
