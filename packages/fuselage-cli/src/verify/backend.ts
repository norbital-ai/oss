// Pluggable formal verification backend boundary (`VerificationBackend`).
// Default implementation drives `tla-ts` (`tla`) with hard time/state bounds and structured counterexample
// extraction, while keeping the CLI decoupled behind standard `.tla` + `.cfg` artifacts so any backend (Apalache,
// Quint, TLC, Stateright) can drop in cleanly without changing workspace specs or CLI outputs.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { SpecOutcome, TraceStep, VerificationViolation } from '@norbital-ai/host-api';
import { Effect, Schema } from 'effect';
import { parseSync } from 'rolldown/utils';
import { exportedFunctionNames } from './spec-lint.ts';

export type { SpecOutcome, TraceStep, VerificationViolation };

/** Resource and state-space bounds enforced on every formal verification run. */
export const VerificationBounds = Schema.Struct({
	maxStates: Schema.Int,
	maxDepth: Schema.Int,
	timeoutMs: Schema.Int
});
/** Runtime type of `VerificationBounds`. */
export type VerificationBounds = typeof VerificationBounds.Type;

/** Default bounded model-checking limits (50,000 states, depth 30, 5,000 ms). */
export const DEFAULT_BOUNDS: VerificationBounds = {
	maxStates: 50_000,
	maxDepth: 30,
	timeoutMs: 5_000
};

/** Pluggable formal verification engine boundary (`tla-ts`, Apalache, Quint, TLC, etc.). */
export interface VerificationBackend {
	readonly name: string;
	readonly available: () => Effect.Effect<boolean>;
	readonly checkSpec: (specFile: string, bounds: VerificationBounds) => Effect.Effect<SpecOutcome>;
}

const STATES_RE = /([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found/;
const DEPTH_RE = /depth of the complete state graph search is (\d+)/;
const INVARIANT_RE = /Error:\s+Invariant\s+(\S+)\s+is violated\./;
const DEADLOCK_RE = /Error:\s+Deadlock reached\./;
const STATE_HEADER_RE = /^State\s+(\d+):\s+<([^>]+)>/;
const ASSIGN_RE = /^\/\\\s+(\S+)\s*=\s*(.+)$/;
/** The model the checker made of a spec (`-frame`): its steps, then what it states of the other functions. */
const MODEL_RE = /^Next ==([^]*?)^Spec ==([^]*?)^====$/m;
/** How the model writes a function that is called for no more than to see it return. */
const UNREAD_RE = /^(?:\\A .* : )?LET result == TRUE IN result = result$/;
/** A function the checker does not call, and why: said before the run, or in quotes from within it. */
const UNCALLED_RE = /^"?tla-ts calls no (\S+?):? (.+?)"?$/gm;

/**
 * What a run that found no error leaves unproved of the functions a spec declares, one line each. The checker passes a
 * spec beside a function it cannot call, and beside one whose answer it does not read, so each function is looked for in
 * the model it checked: as a step of it, or as a statement it holds true.
 */
function unproved(declared: readonly string[], output: string): readonly string[] {
	// it prints a model again where it began again with another: the last is the one it checked
	const model = MODEL_RE.exec(output.slice(output.lastIndexOf('---- MODULE Frame ----')));
	if (model === null) return ['the checker printed no model of this spec'];
	const [, steps = '', statements = ''] = model;
	const uncalled = new Map(
		[...output.matchAll(UNCALLED_RE)].map(([, name = '', reason = '']) => [name, reason])
	);
	return [...new Set([...declared, ...uncalled.keys()])].flatMap((name) => {
		// the model writes a name TLA+ keeps for itself with a number after it, and a `$` as `_`
		const written = `${name.replaceAll('$', '_')}(?:_\\d+)?`;
		const statement = new RegExp(`^${written} == (.*)$`, 'm').exec(statements)?.[1];
		const isStep = new RegExp(`(?:^|\\s)${written}(?:\\(|$)`, 'm').test(steps);
		const reason = uncalled.get(name);
		if (reason !== undefined || (statement === undefined && !isStep))
			return [`'${name}' is never called: ${reason ?? 'the checker left it out of its model'}`];
		return statement !== undefined && UNREAD_RE.test(statement)
			? [
					`'${name}' is called, but nothing reads its answer: an invariant takes no parameter and returns only a boolean`
				]
			: [];
	});
}

/** Parses TLC / `tla-ts` stdout+stderr into a discriminated `SpecOutcome` with counterexample trace steps. */
export function parseTlcOutput(
	spec: string,
	output: string,
	exitCode: number,
	durationMs: number
): SpecOutcome {
	const statesMatch = STATES_RE.exec(output);
	const statesGenerated =
		statesMatch?.[1] !== undefined ? Number(statesMatch[1].replaceAll(',', '')) : 0;
	const distinctStates =
		statesMatch?.[2] !== undefined ? Number(statesMatch[2].replaceAll(',', '')) : 0;
	const depthMatch = DEPTH_RE.exec(output);
	const depth = depthMatch?.[1] !== undefined ? Number(depthMatch[1]) : 0;

	const invMatch = INVARIANT_RE.exec(output);
	const deadlock = DEADLOCK_RE.test(output);

	if (invMatch !== null || deadlock) {
		const invariant = invMatch?.[1] ?? 'Deadlock';
		const trace: TraceStep[] = [];
		let current:
			{ stateNumber: number; action: string; assignments: Record<string, string> } | undefined;
		for (const rawLine of output.split('\n')) {
			const line = rawLine.trim();
			const hdr = STATE_HEADER_RE.exec(line);
			if (hdr !== null) {
				if (current !== undefined) trace.push(current);
				current = {
					stateNumber: Number(hdr[1] ?? 0),
					action: (hdr[2] ?? '').trim(),
					assignments: {}
				};
				continue;
			}
			if (current !== undefined) {
				const asg = ASSIGN_RE.exec(line);
				const key = asg?.[1];
				const val = asg?.[2];
				if (key !== undefined && val !== undefined) current.assignments[key] = val.trim();
			}
		}
		if (current !== undefined) trace.push(current);
		return {
			kind: 'violated',
			spec,
			ok: false,
			statesGenerated,
			distinctStates,
			depth: depth || trace.length,
			durationMs,
			violation: {
				invariant,
				summary: deadlock
					? `Deadlock reached after ${trace.length} steps`
					: `Invariant '${invariant}' violated in ${trace.length} steps`,
				trace
			}
		};
	}

	if (exitCode !== 0) {
		const rawLines = output.split('\n').map((l) => l.trim());
		const errorLines: string[] = [];
		for (let i = 0; i < rawLines.length; i += 1) {
			const line = rawLines[i] ?? '';
			if (line.length === 0) continue;
			if (/error|exception|failed/i.test(line)) {
				errorLines.push(line);
				if (/second argument was:/i.test(line)) {
					const detail = rawLines[i + 1];
					if (detail !== undefined && detail.length > 0) {
						errorLines.push(detail);
						i += 1;
					}
				}
			}
		}
		return {
			kind: 'error',
			spec,
			ok: false,
			statesGenerated,
			distinctStates,
			depth,
			durationMs,
			error: errorLines.slice(0, 6).join('\n') || `verifier exited with code ${exitCode}`
		};
	}

	return {
		kind: 'passed',
		spec,
		ok: true,
		statesGenerated,
		distinctStates,
		depth,
		durationMs
	};
}

/**
 * Formats a shortest counterexample trace as a compact step-by-step state diff:
 * Step 1 prints the full initial state; each subsequent step highlights only the variables that changed (`prev -> next`).
 */
export function formatCounterexampleTrace(violation: VerificationViolation): string {
	const lines: string[] = [];
	let previous: Readonly<Record<string, string>> | undefined;
	for (const step of violation.trace) {
		const entries = Object.entries(step.assignments);
		if (previous === undefined) {
			const state = entries.map(([k, v]) => `${k}=${v}`).join(', ');
			lines.push(`  ${step.stateNumber}. ${step.action}: ${state}`);
		} else {
			const prev = previous;
			const changed = entries.flatMap(([k, v]) =>
				prev[k] === v ? [] : [`${k}: ${prev[k] ?? '∅'} -> ${v}`]
			);
			lines.push(
				`  ${step.stateNumber}. ${step.action}: ${changed.length > 0 ? changed.join(', ') : '(state unchanged)'}`
			);
		}
		previous = step.assignments;
	}
	return lines.join('\n');
}

/**
 * Resolves the trusted `tla` executable path from `FUSELAGE_TLA_BIN`, `@norbital-ai/fuselage-cli`'s own
 * installation tree, or `PATH`. Never searches inside untrusted workspace directories so a workspace cannot
 * hijack verification execution.
 */
export function resolveTlaBin(): string | undefined {
	const explicit = process.env['FUSELAGE_TLA_BIN'];
	if (explicit !== undefined && explicit !== '' && existsSync(explicit)) return explicit;
	let dir = resolve(import.meta.dirname);
	for (let i = 0; i < 16; i++) {
		const candidates = [
			join(dir, 'node_modules', '.bin', 'tla'),
			join(dir, '.tools', 'tla', 'node_modules', '.bin', 'tla')
		];
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
		const parent = resolve(dir, '..');
		if (parent === dir) break;
		dir = parent;
	}
	for (const seg of (process.env['PATH'] ?? '').split(':')) {
		if (!seg) continue;
		const candidate = join(seg, 'tla');
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

type StopState =
	{ readonly kind: 'running' } | { readonly kind: 'timeout' } | { readonly kind: 'max_states' };

const PURE_SUBPATHS = new Set(['@norbital-ai/fuselage/pure', '@norbital-ai/store/values-pure']);

const resolvePureSourcePath = (workspaceRoot: string): string | undefined => {
	const roots = [resolve(import.meta.dirname), resolve(workspaceRoot)];
	for (const start of roots) {
		let dir = start;
		for (let i = 0; i < 8; i++) {
			for (const candidate of [
				join(dir, 'node_modules', '@norbital-ai', 'store', 'build', 'values-pure.source.ts'),
				join(dir, 'packages', 'store', 'build', 'values-pure.source.ts'),
				join(dir, 'packages', 'store', 'src', 'values-pure.ts'),
				join(dir, 'store', 'build', 'values-pure.source.ts'),
				join(dir, 'store', 'src', 'values-pure.ts')
			]) {
				if (existsSync(candidate)) return candidate;
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	return undefined;
};

const resolveLocalTsFile = (fromFile: string, specifier: string): string | undefined => {
	if (!specifier.startsWith('.')) return undefined;
	const raw = resolve(dirname(fromFile), specifier);
	const stripped = raw.replace(/\.(?:[cm]?js)$/, '');
	for (const candidate of [
		raw,
		`${stripped}.ts`,
		`${stripped}.mts`,
		`${stripped}.js`,
		`${stripped}.mjs`
	]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
};

const toPosixRelative = (fromDir: string, toFile: string): string => {
	const rel = relative(fromDir, toFile).replaceAll('\\', '/');
	return rel.startsWith('.') ? rel : `./${rel}`;
};

type StagedSpec = {
	readonly entry: string;
	readonly cwd: string;
	/** Whether the checker reads the types of packages as `any` here, and could read them where the spec lies. */
	readonly leavesTypesOut: boolean;
	readonly cleanup: () => void;
};

/** Whether the checker loads the declarations of the packages a spec's modules take types from. */
type PackageTypes = 'left out' | 'loaded';

/**
 * When a spec or any of its transitive local modules imports `@norbital-ai/fuselage/pure` (or
 * `@norbital-ai/store/values-pure`), stages the transitive local graph into an isolated scratch
 * directory with those bare specifiers rewritten to a colocated copy of `values-pure.ts`.
 * Required because `tla-ts@0.0.33` disables Node package resolution when executed under Bun.
 * Modules imported for their types alone go along: the checker reads a type it cannot find as `any`, and holds no
 * function that answers `any` true.
 * A spec is staged as well where its modules take types from a package, unless `packageTypes` are `loaded`: reading
 * those was up to half of a spec's work, and few specs list their values by them.
 */
function stageSpecForTlaTs(
	specFile: string,
	workspaceRoot: string,
	packageTypes: PackageTypes
): StagedSpec {
	const entryAbs = isAbsolute(specFile) ? specFile : resolve(workspaceRoot, specFile);
	const rootAbs = resolve(workspaceRoot);
	const visited = new Map<
		string,
		{
			readonly source: string;
			readonly rewrites: Array<{
				readonly start: number;
				readonly end: number;
				readonly target: string;
			}>;
		}
	>();
	/** Modules imported for their types alone. */
	const typesOnly: string[] = [];
	let usesPure = false;
	let usesPackageTypes = false;

	const visit = (current: string, queue: string[]): void => {
		if (visited.has(current)) return;
		const source = readFileSync(current, 'utf8');
		const rewrites: Array<{
			readonly start: number;
			readonly end: number;
			readonly target: string;
		}> = [];
		const parsed = parseSync(current, source);
		for (const stmt of parsed.program.body) {
			if (
				(stmt.type !== 'ImportDeclaration' &&
					stmt.type !== 'ExportNamedDeclaration' &&
					stmt.type !== 'ExportAllDeclaration') ||
				stmt.source === null
			)
				continue;
			const isTypeOnly =
				stmt.type === 'ImportDeclaration'
					? stmt.importKind === 'type' ||
						(stmt.specifiers.length > 0 &&
							stmt.specifiers.every((s) => s.type === 'ImportSpecifier' && s.importKind === 'type'))
					: stmt.exportKind === 'type';
			const spec = stmt.source.value;
			if (PURE_SUBPATHS.has(spec)) {
				usesPure ||= !isTypeOnly;
				rewrites.push({ start: stmt.source.start, end: stmt.source.end, target: '__PURE__' });
			} else if (spec.startsWith('.')) {
				const target = resolveLocalTsFile(current, spec);
				if (target !== undefined) {
					(isTypeOnly ? typesOnly : queue).push(target);
					rewrites.push({ start: stmt.source.start, end: stmt.source.end, target });
				}
			} else usesPackageTypes = true;
		}
		visited.set(current, { source, rewrites });
	};
	const runtime = [entryAbs];
	// an array's iterator reaches what is pushed while it runs
	for (const file of runtime) visit(file, runtime);
	// what a module of types alone imports to run is never run
	const runsPure = usesPure;

	const whereItLies: StagedSpec = {
		entry: specFile,
		cwd: workspaceRoot,
		leavesTypesOut: false,
		cleanup: () => {}
	};
	if (!runsPure && packageTypes === 'loaded') return whereItLies;
	for (const file of typesOnly) visit(file, typesOnly);
	if (!runsPure && !usesPackageTypes) return whereItLies;

	const pureSource = resolvePureSourcePath(workspaceRoot);
	if (pureSource === undefined) return whereItLies;

	const stageDir = mkdtempSync(join(tmpdir(), 'fuselage-tla-'));
	const stagedPure = join(stageDir, '__fuselage_pure.ts');
	writeFileSync(stagedPure, readFileSync(pureSource, 'utf8'));

	const stagedPathFor = (absFile: string): string => {
		const rel = relative(rootAbs, absFile);
		const safeRel = rel.startsWith('..') ? join('_ext', rel.replaceAll('..', '_up_')) : rel;
		return join(stageDir, safeRel);
	};

	for (const [absFile, info] of visited) {
		const dest = stagedPathFor(absFile);
		mkdirSync(dirname(dest), { recursive: true });
		let rewritten = info.source;
		const sorted = [...info.rewrites].sort((a, b) => b.start - a.start);
		for (const edit of sorted) {
			const destTarget = edit.target === '__PURE__' ? stagedPure : stagedPathFor(edit.target);
			const relSpec = toPosixRelative(dirname(dest), destTarget);
			rewritten = `${rewritten.slice(0, edit.start)}${JSON.stringify(relSpec)}${rewritten.slice(edit.end)}`;
		}
		writeFileSync(dest, rewritten);
	}

	return {
		entry: stagedPathFor(entryAbs),
		cwd: stageDir,
		leavesTypesOut: !runsPure,
		cleanup: () => {
			rmSync(stageDir, { recursive: true, force: true });
		}
	};
}

/**
 * Default `VerificationBackend` backed by `tla-ts`, running natively on Bun 1.5 (`--smol` caps heap growth).
 * A spec passes only where the checker checked each function it declares, and no action threw: one that throws is a
 * fault, where the checker by itself takes it for an action that refused.
 */
export function makeTlaTsBackend(workspaceRoot: string): VerificationBackend {
	const check = (
		specFile: string,
		bounds: VerificationBounds,
		packageTypes: PackageTypes
	): Effect.Effect<SpecOutcome> =>
		Effect.callback<SpecOutcome>((resume) => {
			const bin = resolveTlaBin();
			const started = performance.now();
			if (bin === undefined) {
				resume(
					Effect.succeed({
						kind: 'error',
						spec: specFile,
						ok: false,
						statesGenerated: 0,
						distinctStates: 0,
						depth: 0,
						durationMs: 0,
						error:
							'No TLA verification backend found. Set FUSELAGE_TLA_BIN or install `tla-ts` (`tla`) on PATH.'
					})
				);
				return;
			}
			let declared: readonly string[];
			let staged: StagedSpec;
			try {
				declared = exportedFunctionNames(
					specFile,
					readFileSync(resolve(workspaceRoot, specFile), 'utf8')
				).map((fn) => fn.name);
				staged = stageSpecForTlaTs(specFile, workspaceRoot, packageTypes);
			} catch (err) {
				resume(
					Effect.succeed({
						kind: 'error',
						spec: specFile,
						ok: false,
						statesGenerated: 0,
						distinctStates: 0,
						depth: 0,
						durationMs: Math.round(performance.now() - started),
						error: err instanceof Error ? err.message : String(err)
					})
				);
				return;
			}
			let child: ChildProcess;
			const args = [
				...(typeof process.versions['bun'] === 'string' ? ['--smol'] : []),
				bin,
				'-strictThrows',
				'-frame',
				// Left to itself it takes up to four, and each loads and warms the whole program again: over the 36 heaviest
				// platform specs that took 640 s of CPU against 328 s with one, and 172 s of wall time against 151 s.
				'-workers',
				'1',
				'-depth',
				String(bounds.maxDepth),
				staged.entry
			];
			try {
				child = spawn(process.execPath, args, {
					cwd: staged.cwd,
					// The last compiler tier costs more than it earns at these sizes: on a quiet machine it was up to half of a
					// spec's CPU (`semantics`: 6.8 s with it, 3.6 s without), for a tenth to a fifth of its wall time.
					env: { ...process.env, BUN_JSC_useFTLJIT: '0' },
					stdio: ['ignore', 'pipe', 'pipe']
				});
			} catch (err) {
				staged.cleanup();
				resume(
					Effect.succeed({
						kind: 'error',
						spec: specFile,
						ok: false,
						statesGenerated: 0,
						distinctStates: 0,
						depth: 0,
						durationMs: Math.round(performance.now() - started),
						error: err instanceof Error ? err.message : String(err)
					})
				);
				return;
			}
			let out = '';
			let stop: StopState = { kind: 'running' };
			let settled = false;
			const kill = () => {
				if (child.exitCode === null) child.kill('SIGKILL');
			};
			const finish = (code: number | null, errMessage?: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				staged.cleanup();
				const durationMs = Math.round(performance.now() - started);
				if (errMessage !== undefined) {
					resume(
						Effect.succeed({
							kind: 'error',
							spec: specFile,
							ok: false,
							statesGenerated: 0,
							distinctStates: 0,
							depth: 0,
							durationMs,
							error: errMessage
						})
					);
					return;
				}
				if (stop.kind === 'timeout') {
					resume(
						Effect.succeed({
							kind: 'error',
							spec: specFile,
							ok: false,
							statesGenerated: 0,
							distinctStates: 0,
							depth: 0,
							durationMs,
							error: `verification exceeded timeout (${bounds.timeoutMs} ms): tighten finite domains in ${specFile}`
						})
					);
					return;
				}
				if (stop.kind === 'max_states') {
					resume(
						Effect.succeed({
							kind: 'error',
							spec: specFile,
							ok: false,
							statesGenerated: bounds.maxStates,
							distinctStates: bounds.maxStates,
							depth: 0,
							durationMs,
							error: `verification exceeded maxStates (${bounds.maxStates}): tighten finite domains in ${specFile}`
						})
					);
					return;
				}
				const outcome = parseTlcOutput(specFile, out, code ?? 1, durationMs);
				const missed = outcome.kind === 'passed' ? unproved(declared, out) : [];
				if (missed.length > 0 && staged.leavesTypesOut) {
					// it may have missed them for want of a package's types: within the same time, it reads them too
					const timeoutMs = Math.max(0, bounds.timeoutMs - durationMs);
					resume(check(specFile, { ...bounds, timeoutMs }, 'loaded'));
					return;
				}
				resume(
					Effect.succeed(
						missed.length === 0
							? outcome
							: { ...outcome, kind: 'error', ok: false, error: missed.join('\n') }
					)
				);
			};
			const timer = setTimeout(() => {
				if (stop.kind === 'running') {
					stop = { kind: 'timeout' };
					kill();
				}
			}, bounds.timeoutMs);

			const onChunk = (chunk: Buffer | string) => {
				out += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
				const m = /([\d,]+)\s+distinct states found/.exec(out.slice(-400));
				if (
					stop.kind === 'running' &&
					m?.[1] !== undefined &&
					Number(m[1].replaceAll(',', '')) > bounds.maxStates
				) {
					stop = { kind: 'max_states' };
					kill();
				}
			};
			child.stdout?.on('data', onChunk);
			child.stderr?.on('data', onChunk);
			child.once('error', (cause) => finish(1, cause.message));
			child.once('close', (code) => finish(code));
			return Effect.sync(() => {
				settled = true;
				clearTimeout(timer);
				kill();
				staged.cleanup();
			});
		});
	return {
		name: 'tla-ts',
		available: () => Effect.sync(() => resolveTlaBin() !== undefined),
		checkSpec: (specFile, bounds) => check(specFile, bounds, 'left out')
	};
}
