// Statement cases of `settlement.sql.ts`, described against the reference schema.
import type { MessageCommit } from './commit.sql.ts';
import { sent } from './commit.verify.sql.ts';
import { declinePendingCommit, unfinishedCommit, unreportedCommit } from './settlement.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const TURN = '0192e5b0-0000-7000-8000-000000000003';
const committed = ({ chain, source }: MessageCommit) => sent(chain, source);

export const cases = () => [
	{ name: 'unfinished', statement: committed(unfinishedCommit(CONVERSATION)) },
	{ name: 'unfinished of a turn', statement: committed(unfinishedCommit(CONVERSATION, TURN)) },
	{ name: 'decline', statement: committed(declinePendingCommit(CONVERSATION)) },
	{ name: 'decline of a turn', statement: committed(declinePendingCommit(CONVERSATION, TURN)) },
	{ name: 'unreported', statement: committed(unreportedCommit(CONVERSATION)) }
];
