// Statement cases of `restart.sql.ts`, described against the reference schema.
import { sent } from './commit.verify.sql.ts';
import { restartCommit } from './restart.sql.ts';

const CONVERSATION = '0192e5b0-0000-7000-8000-000000000001';
const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const MEMBER = '0192e5b0-0000-7000-8000-00000000000a';

export const cases = () => {
	const { chain, source } = restartCommit(CONVERSATION, MESSAGE, MEMBER);
	return [{ name: 'restart', statement: sent(chain, source) }];
};
