// Statement cases of `turn-io.sql.ts`, described against the reference schema.
import type { MessageCommit } from './commit.sql.ts';
import { sent } from './commit.verify.sql.ts';
import { settleCommit, streamCommit } from './turn-io.sql.ts';

const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const CONTENT = { text: 'hello', toolCalls: [] };
const committed = ({ chain, source }: MessageCommit) => sent(chain, source);

export const cases = () => [
	{ name: 'stream', statement: committed(streamCommit(MESSAGE, 'hello', CONTENT)) },
	{ name: 'settle', statement: committed(settleCommit(MESSAGE, { content: CONTENT })) },
	{
		name: 'settle with whom it acts for',
		statement: committed(settleCommit(MESSAGE, { content: CONTENT, as: null }))
	}
];
