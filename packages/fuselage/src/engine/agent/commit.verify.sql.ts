// Statement cases of `commit.sql.ts`: what every statement of the agent's answers with, over one written row.
import { capturePiece, commitSql } from '../db/captured.ts';
import { Chain } from '../write/sql.ts';
import { agentCommit } from './commit.sql.ts';
import { discardSql, messageChange } from './messages.sql.ts';
import { enqueueTurn } from './turns.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';

/** The statement `makeCommit` sends for a chain, whose message piece is `source` if it has one. */
export const sent = (chain: Chain, source?: string) => {
	const committed = agentCommit(chain, source);
	return commitSql(committed.chain, committed.select);
};

const touched = () => {
	const chain = new Chain();
	capturePiece(
		chain,
		'touched',
		'sys_conversation',
		`UPDATE sys_conversation SET updated_at = now() WHERE id = ${chain.p(CONVERSATION)}`
	);
	return chain;
};
const queued = () => {
	const chain = touched();
	enqueueTurn(chain, CONVERSATION, NOW);
	return chain;
};

export const cases = () => {
	const discarded = messageChange(discardSql(MESSAGE));
	return [
		{ name: 'no message', statement: sent(touched()) },
		{ name: 'a message', statement: sent(discarded.chain, discarded.source) },
		{ name: 'a queued run', statement: sent(queued()) }
	];
};
