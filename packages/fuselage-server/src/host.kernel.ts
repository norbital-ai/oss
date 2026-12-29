// Pure zero-dependency runtime log ring-buffer sequencing and query filtering kernel.
// Directly imported by `host.ts` and `host.verify.tla.ts`.

export type RuntimeLogSeverity = 'info' | 'warn' | 'error';

export type RuntimeLogFilterRow = Readonly<{
	readonly id: string;
	readonly severity: RuntimeLogSeverity;
	readonly run: string | null | undefined;
	readonly conversation: string | null | undefined;
	readonly at: string;
}>;

export type RuntimeLogFilterQuery = Readonly<{
	readonly before?: string | undefined;
	readonly after?: string | undefined;
	readonly level?: RuntimeLogSeverity | undefined;
	readonly min?: RuntimeLogSeverity | undefined;
	readonly run?: string | undefined;
	readonly conversation?: string | undefined;
	readonly since?: string | undefined;
	readonly until?: string | undefined;
}>;

const SEVERITY_RANK: Readonly<Record<RuntimeLogSeverity, number>> = {
	info: 0,
	warn: 1,
	error: 2
};

/** Plans the next monotonic sequence id and bounded ring-buffer slot for runtime log writes. */
export const stepLogRingWrite = (
	nextSeq: number,
	capacity: number
): Readonly<{ readonly slot: number; readonly nextSeq: number; readonly id: string }> => {
	const safeCap = capacity > 0 ? capacity : 1;
	const safeSeq = nextSeq >= 0 ? nextSeq : 0;
	const incremented = safeSeq + 1;
	return {
		slot: safeSeq % safeCap,
		nextSeq: incremented,
		id: String(incremented).padStart(12, '0')
	};
};

/** Evaluates sequence cursor bounds, severity threshold, correlation ids, and time window on a runtime log row. */
export const matchesRuntimeLogFilter = (
	row: RuntimeLogFilterRow,
	query: RuntimeLogFilterQuery
): boolean =>
	(query.before === undefined || row.id < query.before) &&
	(query.after === undefined || row.id > query.after) &&
	(query.level === undefined || row.severity === query.level) &&
	(query.min === undefined || SEVERITY_RANK[row.severity] >= SEVERITY_RANK[query.min]) &&
	(query.run === undefined || row.run === query.run) &&
	(query.conversation === undefined || row.conversation === query.conversation) &&
	(query.since === undefined || row.at >= query.since) &&
	(query.until === undefined || row.at < query.until);
