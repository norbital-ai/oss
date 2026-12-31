// Statement cases of `workspace.sql.ts`: each of the workspace notices' statements, described against the reference
// schema.
import { DEFAULT_WORKSPACE_ALERTS } from '../../protocol/shell-schemas.ts';
import { commitSql } from '../db/captured.ts';
import { alertsSql, saveAlertsSql, toldCommit } from './workspace.sql.ts';

const NOTE = {
	id: 'note',
	at: '2026-09-25T10:00:00.000Z',
	title: 'Automation failed: nightly',
	to: 'admins'
} as const;

export const cases = () => {
	const { chain, select } = toldCommit([NOTE]);
	return [
		{ name: 'alerts', statement: alertsSql() },
		{ name: 'save alerts', statement: saveAlertsSql(DEFAULT_WORKSPACE_ALERTS) },
		{ name: 'told', statement: commitSql(chain, select) }
	];
};
