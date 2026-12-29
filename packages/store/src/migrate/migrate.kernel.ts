// Pure zero-dependency migration sequence, lock-digest chain, destructive-acceptance, and physical-status kernel
// (`./migrate.ts` and `migrate.verify.tla.ts`).

export const STEP_CLASSES = [
	'additive',
	'rename',
	'backfill',
	'validating',
	'destructive',
	'data'
] as const;

export type MigrationBlock = Readonly<{
	readonly id: string;
	readonly klass: string;
	readonly accepted: boolean;
}>;

export type ChecksummedMigration = Readonly<{
	readonly name: string;
	readonly checksum: string;
}>;

export type SquashBaselineEntry = Readonly<{
	readonly file: string;
	readonly checksum: string;
	readonly replacesCount: number;
}>;

const MIGRATION_NAME_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const STEP_MARKER_RE = /^-- step (\S+) \((\w+)\)\s*$/;
const ACCEPT_MARKER_RE = /^-- accept: (\S+)\s*$/;

/** Parses the 1-based migration sequence number from `NNNN_<name>.sql`, or `undefined` if malformed or `< 1`. */
export function parseMigrationNumber(name: string): number | undefined {
	const match = MIGRATION_NAME_RE.exec(name);
	if (match === null) return undefined;
	const n = Number(match[1]);
	return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/** Validates that migration filenames form a strict contiguous sequence `0001..N` with no gaps, duplicates, or bad names. */
export function validateMigrationSequence(names: readonly string[]):
	| { readonly ok: true; readonly ordered: readonly string[] }
	| { readonly ok: false; readonly reason: 'invalid_name'; readonly name: string }
	| {
			readonly ok: false;
			readonly reason: 'gap_or_duplicate';
			readonly name: string;
			readonly expected: number;
	  } {
	const keyed: { readonly name: string; readonly num: number }[] = [];
	for (const name of names) {
		const num = parseMigrationNumber(name);
		if (num === undefined) return { ok: false, reason: 'invalid_name', name };
		keyed.push({ name, num });
	}
	const sorted = keyed.toSorted((a, b) =>
		a.num !== b.num ? a.num - b.num : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
	);
	for (let i = 0; i < sorted.length; i++) {
		const entry = sorted[i];
		if (entry === undefined) continue;
		if (entry.num !== i + 1) {
			return { ok: false, reason: 'gap_or_duplicate', name: entry.name, expected: i + 1 };
		}
	}
	return { ok: true, ordered: sorted.map((entry) => entry.name) };
}

/** Extracts `-- step <id> (<class>)` blocks and matching `-- accept: <id>` acknowledgements from migration SQL. */
export function parseMigrationBlocks(sql: string): readonly MigrationBlock[] {
	const out: MigrationBlock[] = [];
	let current: { id: string; klass: string; accepted: boolean } | undefined;
	for (const line of sql.split('\n')) {
		const step = STEP_MARKER_RE.exec(line);
		if (step !== null) {
			if (current !== undefined) out.push(current);
			current = { id: step[1] ?? '', klass: step[2] ?? '', accepted: false };
			continue;
		}
		const accept = ACCEPT_MARKER_RE.exec(line);
		if (accept !== null && current !== undefined && accept[1] === current.id) {
			current.accepted = true;
		}
	}
	if (current !== undefined) out.push(current);
	return out;
}

const STEP_CLASS_SET: ReadonlySet<string> = new Set(STEP_CLASSES);

/** Verifies every step block uses a declared step class and every `destructive` block carries its matching `-- accept:`. */
export function validateStepBlocks(blocks: readonly MigrationBlock[]):
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: 'unknown_class'; readonly klass: string }
	| {
			readonly ok: false;
			readonly reason: 'unaccepted_destructive';
			readonly ids: readonly string[];
	  } {
	for (const block of blocks) {
		if (!STEP_CLASS_SET.has(block.klass)) {
			return { ok: false, reason: 'unknown_class', klass: block.klass };
		}
	}
	const refused = blocks.filter((b) => b.klass === 'destructive' && !b.accepted).map((b) => b.id);
	if (refused.length > 0) {
		return { ok: false, reason: 'unaccepted_destructive', ids: refused };
	}
	return { ok: true };
}

/** Verifies snapshot hash and exact 1-to-1 file checksum equality against `migrations.lock.json`. */
export function validateLockDigests(input: {
	readonly snapshotHash?: string | undefined;
	readonly lockSnapshot: string;
	readonly files: readonly ChecksummedMigration[];
	readonly lockFiles: Readonly<Record<string, string>>;
}):
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: 'snapshot_changed' }
	| { readonly ok: false; readonly reason: 'file_changed'; readonly name: string }
	| { readonly ok: false; readonly reason: 'file_missing'; readonly name: string } {
	if (input.snapshotHash !== undefined && input.snapshotHash !== input.lockSnapshot) {
		return { ok: false, reason: 'snapshot_changed' };
	}
	const known = new Set<string>();
	for (const file of input.files) {
		known.add(file.name);
		if (input.lockFiles[file.name] !== file.checksum) {
			return { ok: false, reason: 'file_changed', name: file.name };
		}
	}
	for (const name of Object.keys(input.lockFiles)) {
		if (!known.has(name)) {
			return { ok: false, reason: 'file_missing', name };
		}
	}
	return { ok: true };
}

/**
 * Validates applied ledger history against committed originals and verified squash baselines,
 * computing the exact covered prefix, execution strategy, and pending file names.
 * Only an empty ledger selects a squash baseline; partially applied databases always finish originals.
 */
export function resolveAppliedPrefix(input: {
	readonly ordered: readonly ChecksummedMigration[];
	readonly baselines: readonly SquashBaselineEntry[];
	readonly applied: readonly ChecksummedMigration[];
}):
	| {
			readonly ok: true;
			readonly covered: number;
			readonly strategy: 'original' | 'squash';
			readonly pendingNames: readonly string[];
	  }
	| { readonly ok: false; readonly reason: 'multiple_baselines' }
	| { readonly ok: false; readonly reason: 'applied_missing'; readonly name: string }
	| { readonly ok: false; readonly reason: 'applied_checksum_mismatch'; readonly name: string }
	| { readonly ok: false; readonly reason: 'prefix_mismatch'; readonly name: string } {
	const known = new Map(input.ordered.map((f) => [f.name, f.checksum]));
	const baselineByName = new Map(input.baselines.map((b) => [b.file, b]));
	const history = input.applied.toSorted((a, b) => {
		const na = parseMigrationNumber(a.name) ?? Number.MAX_SAFE_INTEGER;
		const nb = parseMigrationNumber(b.name) ?? Number.MAX_SAFE_INTEGER;
		return na !== nb ? na - nb : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
	});
	const usedBaselines = history.filter((entry) => baselineByName.has(entry.name));
	if (usedBaselines.length > 1) {
		return { ok: false, reason: 'multiple_baselines' };
	}
	const baseline =
		usedBaselines[0] === undefined ? undefined : baselineByName.get(usedBaselines[0].name);
	const cutoff = baseline?.replacesCount ?? 0;
	const originals = history.filter((entry) => !baselineByName.has(entry.name));
	for (const entry of history) {
		const expectedChecksum = known.get(entry.name) ?? baselineByName.get(entry.name)?.checksum;
		if (expectedChecksum === undefined) {
			return { ok: false, reason: 'applied_missing', name: entry.name };
		}
		if (expectedChecksum !== entry.checksum) {
			return { ok: false, reason: 'applied_checksum_mismatch', name: entry.name };
		}
	}
	for (let i = 0; i < originals.length; i++) {
		const entry = originals[i];
		if (entry === undefined) continue;
		if (input.ordered[cutoff + i]?.name !== entry.name) {
			return { ok: false, reason: 'prefix_mismatch', name: entry.name };
		}
	}
	const covered = cutoff + originals.length;
	if (history.length === 0 && input.baselines.length > 0) {
		const longest = input.baselines.toSorted((a, b) =>
			b.replacesCount !== a.replacesCount
				? b.replacesCount - a.replacesCount
				: a.file < b.file
					? -1
					: a.file > b.file
						? 1
						: 0
		)[0];
		if (longest !== undefined) {
			return {
				ok: true,
				covered,
				strategy: 'squash',
				pendingNames: [
					longest.file,
					...input.ordered.slice(longest.replacesCount).map((f) => f.name)
				]
			};
		}
	}
	return {
		ok: true,
		covered,
		strategy: baseline === undefined ? 'original' : 'squash',
		pendingNames: input.ordered.slice(covered).map((f) => f.name)
	};
}

/** Classifies observed physical database schema digest against the expected proof for the applied prefix. */
export function classifyPhysicalState(input: {
	readonly actualPhysical?: string | undefined;
	readonly expectedPhysical?: string | undefined;
	readonly covered: number;
	readonly total: number;
}): 'unchecked' | 'unverified' | 'drift' | 'current' | 'prefix' {
	if (input.actualPhysical === undefined) return 'unchecked';
	if (input.expectedPhysical === undefined) return 'unverified';
	if (input.actualPhysical !== input.expectedPhysical) return 'drift';
	return input.covered === input.total ? 'current' : 'prefix';
}
