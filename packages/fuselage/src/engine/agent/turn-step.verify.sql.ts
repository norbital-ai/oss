// Statement case of `turn-step.sql.ts`: the statement of a turn's step, described against the reference schema.
import { commitSql } from '../db/captured.ts';
import { agentCommit, type MessageCommit } from './commit.sql.ts';
import { claimCommit } from './turn-step.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const TURN = '0192e5b0-0000-7000-8000-000000000002';
const committed = (built: MessageCommit) => {
	const { chain, select } = agentCommit(built.chain, built.source);
	return commitSql(chain, select);
};

export const cases = () => [
	{ name: 'the input a step takes', statement: committed(claimCommit(CONVERSATION, TURN)) }
];
