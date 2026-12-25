// The reads of a script's `ctx`: `query`, `history` and the approval requests, as the caller reads them.
import { readableBy } from '../../query/engine.ts';
import { approvalsTool, approvalTool, queryTool, recordHistoryTool } from './definitions.ts';
import { ok, readPaths } from './helpers.ts';
import { clientRead } from './read.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindReads(x: ToolContext, add: AddTool): void {
	if (readPaths(x.engine.manifest, x.authority).length === 0) return;
	add(queryTool, function* ({ model, read }) {
		return ok(yield* clientRead(x, 'query', [model, read]));
	});
	add(recordHistoryTool, function* ({ model, id, ...options }) {
		return ok(yield* clientRead(x, 'history', [model, id, options]));
	});
}

export function bindApprovals(x: ToolContext, add: AddTool): void {
	const { engine: e, authority, bindings } = x,
		listed = (filter: Parameters<typeof e.approvals.list>[0]) =>
			e.approvals.list(filter, authority, readableBy(e.read, e.manifest, authority, bindings));
	add(approvalsTool, function* (filter) {
		return ok(yield* listed(filter));
	});
	add(approvalTool, function* ({ id }) {
		const [one = null] = yield* listed({ ids: [id], all: true });
		return ok(one);
	});
}
