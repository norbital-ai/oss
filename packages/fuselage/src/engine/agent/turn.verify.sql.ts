// Statement cases of `turn.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { messageChange } from './messages.sql.ts';
import { approvalResultSql, heldSql } from './turn.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';

export const cases = () => {
	const { chain, source } = messageChange(approvalResultSql(MESSAGE, '{}'));
	return [
		{ name: 'held', statement: heldSql(CONVERSATION) },
		{ name: 'an approval result', statement: sent(chain, source) }
	];
};
