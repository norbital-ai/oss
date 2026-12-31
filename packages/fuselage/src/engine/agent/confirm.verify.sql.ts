// Statement cases of `confirm.sql.ts`, described against the reference schema.
import type { Sql } from '@norbital-ai/host-api';
import { sent } from './commit.verify.sql.ts';
import { cardSql, claimCardSql, receiptSql } from './confirm.sql.ts';
import { messageChange } from './messages.sql.ts';

const MESSAGE = '0192e5b0-0000-7000-8000-000000000002';
const changed = (statement: Sql) => {
	const { chain, source } = messageChange(statement);
	return sent(chain, source);
};

export const cases = () => [
	{ name: 'card', statement: cardSql(MESSAGE) },
	{ name: 'claim', statement: changed(claimCardSql(MESSAGE, null)) },
	{
		name: 'receipt',
		statement: changed(
			receiptSql(MESSAGE, {
				receipt: '{}',
				full: null,
				approved: true,
				sessionAuthority: null,
				held: 'approved'
			})
		)
	}
];
