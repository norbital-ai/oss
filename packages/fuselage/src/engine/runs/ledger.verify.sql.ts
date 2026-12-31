// Statement cases of `ledger.sql.ts`, described against the reference schema.
import { commitSql } from '../db/captured.ts';
import { slotCommit } from './ledger.sql.ts';
import type { Row } from './rows.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const RUN: Row = {
	id: '0192e5b0-0000-7000-8000-000000000001',
	automation: 'nightly',
	input: {},
	due_at: NOW,
	run_key: null,
	cause: 'cron',
	depth: 0,
	attempts: 1,
	leases: 0,
	actor: null,
	starter: null,
	trigger: { kind: 'system', cause: 'cron', zone: 'UTC', at: NOW }
};

export const cases = () => {
	const { chain, select } = slotCommit(RUN, NOW);
	return [{ name: 'a cron slot', statement: commitSql(chain, select) }];
};
