// `ctx.runs`, `ctx.logs` and `ctx.audit` in a script: the page's own members (`WorkspaceClient`), by the same readers.
import { Option } from 'effect';
import { auditLine } from '../../../protocol/workspace-client.ts';
import { logPage } from '../../log-read.ts';
import { lowerRuns } from '../../runs/rows.ts';
import { consentOf } from './consent.ts';
import { auditEventTool, auditTool, logsTool, runsTool, stopRunTool } from './definitions.ts';
import { err, ok } from './helpers.ts';
import { readAs } from './read.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindLedgers(x: ToolContext, add: AddTool): void {
	const { actor, admin } = x.authority,
		{ audit, db, stopRun } = x.engine;
	if (actor.kind !== 'member') return;
	add(runsTool, function* (read) {
		return ok(yield* readAs(x)(yield* lowerRuns(x.authority, read)));
	});
	if (stopRun !== undefined)
		add(stopRunTool, function* ({ id }) {
			const card = consentOf(x).ask(stopRunTool.name, { id }, 'stop a run');
			if (card !== undefined) return card;
			const run = yield* stopRun(x.authority, id);
			return Option.isNone(run)
				? err(`You see no run ${id} in full, so you cannot stop it.`)
				: ok(run.value);
		});
	add(logsTool, function* (read) {
		return ok(yield* logPage({ logs: x.logs, db }, x.authority, read));
	});
	if (!admin || audit === undefined || actor.external) return;
	add(auditTool, function* (query) {
		const { rows, next } = yield* audit.query(query);
		return ok({ rows: rows.map(auditLine), next });
	});
	add(auditEventTool, function* ({ id }) {
		const event = yield* audit.detail(id);
		return ok(event === null ? null : auditLine(event));
	});
}
