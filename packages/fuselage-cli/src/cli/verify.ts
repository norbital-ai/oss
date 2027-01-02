/// <reference types="node" />
// `fuselage verify [dir]`: formal verification of a workspace's compiled EngineManifest + colocated `verify`-role
// specs (`src/service/**/+verify.tla.ts`, `src/service/**/+*.verify.tla.ts`, `src/service/+*.verify.tla.ts`).
// Replaces traditional PGlite/Vitest workspace tests with fast (<5 s), bounded (<512 MiB) exhaustive verification.
import { Effect, FileSystem, Path } from 'effect';
import { dirname, relative, resolve } from 'node:path';
import type {
	CheckDiagnostic,
	ManifestVerifyReport,
	SpecOutcome,
	VerifyReport
} from '@norbital-ai/host-api';
import { compileManifest } from '../compiler/check/index.ts';
import { keptAnswers } from '../compiler/check/kept.ts';
import { discover } from '../compiler/discover.ts';
import {
	DEFAULT_BOUNDS,
	formatCounterexampleTrace,
	makeTlaTsBackend,
	type VerificationBackend,
	type VerificationBounds
} from '../verify/backend.ts';
import { verifyManifest } from '../verify/manifest-spec.ts';
import { lintServiceVerifyCoverage, lintVerifySpec } from '../verify/spec-lint.ts';

export type VerifyOptions = Readonly<{
	readonly specFilter?: string | undefined;
	readonly bounds?: Partial<VerificationBounds> | undefined;
	readonly backend?: VerificationBackend | undefined;
}>;

/** Reads automation `+*.automation.ts` sources so `verifyManifest` can statically detect unguarded write-trigger cycles. */
const readAutomationSources = Effect.fn('fuselage.readAutomationSources')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const autoDir = path.join(root, 'src', 'automation');
	const out = new Map<string, string>();
	if (!(yield* fs.exists(autoDir))) return out;
	for (const entry of yield* fs.readDirectory(autoDir)) {
		const m = /^\+(.+)\.automation\.ts$/.exec(entry);
		const name = m?.[1];
		if (name !== undefined) {
			out.set(name, yield* fs.readFileString(path.join(autoDir, entry)));
		}
	}
	return out;
});

/** Runs full formal verification over a workspace: manifest laws + bounded colocated `verify`-role specs. */
export const verifyWorkspace = Effect.fn('fuselage.verifyWorkspace')(function* (
	dir: string,
	options: VerifyOptions = {}
) {
	const started = performance.now();
	const root = resolve(dir);
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const bounds: VerificationBounds = {
		maxStates: options.bounds?.maxStates ?? DEFAULT_BOUNDS.maxStates,
		maxDepth: options.bounds?.maxDepth ?? DEFAULT_BOUNDS.maxDepth,
		timeoutMs: options.bounds?.timeoutMs ?? DEFAULT_BOUNDS.timeoutMs
	};
	const backend = options.backend ?? makeTlaTsBackend(root);

	// 1. Compile manifest only (cached via `keptAnswers`; skips redundant PGlite schema replay owned by `fuselage check`)
	const { kept, save } = yield* keptAnswers(root);
	const checked = yield* compileManifest(root, { kept, timing: false });
	yield* save;

	const errors: CheckDiagnostic[] = [...checked.errors];
	const warnings: CheckDiagnostic[] = [...checked.advice];
	let manifestReport: ManifestVerifyReport | undefined;

	if (checked.manifest !== undefined) {
		const autoSources = yield* readAutomationSources(root);
		manifestReport = verifyManifest(checked.manifest, autoSources);
		errors.push(...manifestReport.errors);
		warnings.push(...manifestReport.warnings);
	}

	// 2. Discover colocated `service` and `verify` role files via the canonical compiler layout
	const discovered = yield* discover(root);
	const allServices = discovered.files.filter((f) => f.role === 'service');
	const allVerify = discovered.files.filter((f) => f.role === 'verify');

	// Read every verify spec once so both spec linting and sibling coverage share the text
	const specTexts = new Map<string, string>();
	for (const v of allVerify) {
		specTexts.set(v.path, yield* fs.readFileString(path.join(root, v.path)));
	}

	const specFilter = options.specFilter;
	const selected =
		specFilter === undefined
			? allVerify
			: allVerify.filter((file) => file.path.includes(specFilter));
	// A run that selected nothing has verified nothing: it never passes
	if (specFilter !== undefined && selected.length === 0)
		errors.push({
			code: 'verify/no-such-spec',
			path: 'src/service',
			message: `no spec's path contains '${specFilter}'; the workspace has ${allVerify.length}`
		});

	// Enforce export-coverage across the full union of sibling specs for each `+service.ts` a selected spec is beside
	const selectedDirs = new Set(selected.map((file) => dirname(file.path)));
	for (const svc of allServices) {
		const svcDir = dirname(svc.path);
		if (specFilter !== undefined && !selectedDirs.has(svcDir)) continue;
		const siblings = allVerify
			.filter((v) => dirname(v.path) === svcDir)
			.map((v) => ({ relPath: v.path, source: specTexts.get(v.path) ?? '' }));
		if (siblings.length === 0) continue; // discover/service-without-verify already reported it
		const svcSource = yield* fs.readFileString(path.join(root, svc.path));
		errors.push(...lintServiceVerifyCoverage(svc.path, svcSource, siblings));
	}

	// AST-lint selected verify specs (including sibling-service import, bounded params, constant invariants & transitive purity)
	const runnableSpecs: string[] = [];
	for (const spec of selected) {
		const absFile = path.join(root, spec.path);
		const text = specTexts.get(spec.path) ?? '';
		const lintErrors = lintVerifySpec(spec.path, text, { absPath: absFile });
		if (lintErrors.length > 0) errors.push(...lintErrors);
		else runnableSpecs.push(absFile);
	}

	// 3. Model-check all valid specs through the pluggable VerificationBackend
	const outcomes: SpecOutcome[] = [];
	if (runnableSpecs.length > 0) {
		const results = yield* Effect.forEach(
			runnableSpecs,
			(specFile) => backend.checkSpec(specFile, bounds),
			{ concurrency: 2 }
		);
		for (const outcome of results) {
			const rel = relative(root, outcome.spec);
			const normalized: SpecOutcome = { ...outcome, spec: rel };
			if (normalized.kind === 'passed') {
				if (normalized.distinctStates <= 1) {
					outcomes.push({
						kind: 'error',
						ok: false,
						spec: rel,
						statesGenerated: normalized.statesGenerated,
						distinctStates: normalized.distinctStates,
						depth: normalized.depth,
						durationMs: normalized.durationMs,
						error: 'vacuous spec: explored <= 1 distinct state'
					});
					errors.push({
						code: 'verify/vacuous-spec',
						path: rel,
						message: `${rel}: explored ${normalized.distinctStates} distinct state(s); add bounded state transitions so TLC checks reachable behavior`
					});
				} else {
					outcomes.push(normalized);
				}
			} else if (normalized.kind === 'violated') {
				outcomes.push(normalized);
				errors.push({
					code: 'verify/invariant-violated',
					path: rel,
					message: `${rel}: ${normalized.violation.summary}`,
					help: formatCounterexampleTrace(normalized.violation)
				});
			} else {
				outcomes.push(normalized);
				errors.push({
					code: 'verify/spec-failed',
					path: rel,
					message: `${rel}: ${normalized.error}`
				});
			}
		}
	}

	return {
		ok: errors.length === 0,
		backend: backend.name,
		...(manifestReport === undefined ? {} : { manifest: manifestReport }),
		specs: outcomes,
		errors,
		warnings,
		durationMs: Math.round(performance.now() - started)
	} satisfies VerifyReport;
});
