/// <reference types="node" />
// The one persistent TypeScript 7 language, script-lint and diagnosis service shared by Colony,
// `fuselage-server`, `fuselage-cli` and test harnesses.
// Each tenant keeps one native `tsc --api` process: workspace LSP queries (`hover`, `definition`,
// `references`, `completions`, `signature`, `outline`, `diagnose`, `diagnoseAll`, `type`, `describeTypes`)
// and Code Mode script / private-module checks (`checkScript`) all share the same parsed `@norbital-ai/fuselage`
// graph and `.norbital/names.ts` snapshot inside that single process.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
	API,
	CompletionItemKind,
	isUnionType,
	NodeBuilderFlags,
	SignatureKind,
	SymbolFlags,
	TypeFlags,
	type NodeHandle,
	type Project,
	type Snapshot,
	type Symbol as TsSymbol,
	type Type
} from '@typescript/native/unstable/async';
import type { Node } from '@typescript/native/unstable/ast';
import {
	isExportAssignment,
	isIdentifier,
	isIndexedAccessTypeNode,
	isImportTypeNode,
	isTypeAliasDeclaration,
	isTypeQueryNode,
	isTypeReferenceNode,
	isVariableStatement
} from '@typescript/native/unstable/ast/is';
import { formatSyntaxKind } from '@typescript/native/unstable/ast/utils';
import {
	Clock,
	Context,
	Duration,
	Effect,
	Exit,
	Layer,
	Queue,
	Schedule,
	Schema,
	Scope,
	Semaphore
} from 'effect';
import type {
	DescribedType,
	ScriptCheckInput,
	ScriptCheckResult,
	ScriptDiagnostic,
	TypeDescribeInput,
	TypingPort
} from '../../typing.ts';
import {
	arithmeticOperandOffsets,
	type AstLintOutcome,
	isDynamicJsonTypeString,
	isUntypedValueDiagnostic,
	isWidenedLiteralMessage,
	lintScriptAst,
	namesAtOffset,
	scriptLineCol,
	spreadTargetOffset,
	stripScriptToJs
} from './script.ts';
import {
	type DiagnosisState,
	type Held,
	type LangDiagnostic,
	type LangPosition,
	type_service
} from './workspace.ts';

/** A tenant's workspace at one point, as data: live, a preview, one author's working tree, or a synthetic test graph. */
export type LangWorkspace = {
	/** Whose CPU a request is, and whose turn it waits for. */
	readonly tenant: string;
	/**
	 * Every text file the checker reads, by workspace-relative path, unsaved editor buffers already applied: `src/`,
	 * `seed/`, `tests/`, `tsconfig.json`, `package.json` and the generated `.norbital/` type setup.
	 */
	readonly files: ReadonlyMap<string, string>;
	/** The workspace's locked `node_modules` in the host's package store. */
	readonly modules?: string | undefined;
};

/** Hover result at a workspace position: symbol name, compiler-resolved type, docs and declaration site. */
export type LangHover = {
	readonly name?: string;
	readonly type?: string;
	readonly docs: string;
	/** Where the symbol (an import's target) is declared. */
	readonly at?: LangPosition;
};

/** Result of evaluating a type expression over a workspace program: resolved type/docs/members, or compiler diagnostics. */
export type LangType =
	| {
			readonly diagnostics: readonly LangDiagnostic[];
			readonly type?: never;
			readonly docs?: never;
			readonly members?: never;
	  }
	| {
			readonly type: string;
			readonly docs: string;
			readonly members?: readonly string[];
			readonly diagnostics?: never;
	  };

/** One top-level declaration in a workspace file outline. */
export type LangOutline = {
	readonly kind: string;
	readonly name: string | null;
	readonly line: number;
};

/** One completion candidate returned at a workspace position. */
export type LangCompletion = {
	readonly name: string;
	readonly kind?: string;
	readonly detail?: string;
};

/** An answer and the CPU its process spent on it, for the host to bill to the request's tenant. */
export type Metered<A> = { readonly answer: A; readonly cpuMs: number };

/** Typed failure reported by the persistent TS 7 `TypeService`. */
export class TypeServiceError extends Schema.TaggedError<TypeServiceError>()('TypeServiceError', {
	reason: Schema.Literals(['unknownFile', 'noProject', 'timeout', 'failed']),
	message: Schema.String,
	cpuMs: Schema.optionalKey(Schema.Number)
}) {}

/** Resource and lifecycle options for constructing a persistent TS 7 `TypeService`. */
export type TypeServiceOptions = {
	/** Concurrent requests and retained tenant processes. Idle processes recycle first. Default 3. */
	readonly lanes?: number;
	/** A tenant's process past this RSS ends (`GOMEMLIMIT` at 0.8 of it). Default 2560 MiB. */
	readonly budgetMiB?: number;
	/** Every process's RSS plus a new one's budget stays under this. Default 5120 MiB. */
	readonly shareMiB?: number;
	/** A request past this ends and its process is replaced. Default 60 s. */
	readonly requestMs?: number;
	/** A project unused this long is dropped; a process left with none stops. Default 10 min. */
	readonly projectIdleMs?: number;
	/** The `tsc --api` executable; default `@typescript/native`'s own (a sandbox launcher may wrap it). */
	readonly tsserverPath?: string;
	/** Optional host memory-pressure callback registration: invoking `evict` stops idle processes immediately. */
	readonly onPressure?: (evict: () => void) => Effect.Effect<void, never, Scope.Scope>;
};

/** Operations exposed by the unified persistent TS 7 `TypeService`. */
export type TypeServiceShape = {
	/** Evicts this tenant's project and source, and refuses requests prepared before the eviction. */
	readonly forget: (tenant: string) => Effect.Effect<void, TypeServiceError>;
	/** Opens the workspace's project in the background, so its first answer is warm; failures are logged. */
	readonly warm: (ws: LangWorkspace) => Effect.Effect<void>;
	readonly hover: (
		ws: LangWorkspace,
		at: LangPosition
	) => Effect.Effect<Metered<LangHover | null>, TypeServiceError>;
	readonly definition: (
		ws: LangWorkspace,
		at: LangPosition
	) => Effect.Effect<Metered<LangPosition | null>, TypeServiceError>;
	readonly references: (
		ws: LangWorkspace,
		at: LangPosition
	) => Effect.Effect<Metered<readonly LangPosition[]>, TypeServiceError>;
	readonly outline: (
		ws: LangWorkspace,
		path: string
	) => Effect.Effect<Metered<readonly LangOutline[]>, TypeServiceError>;
	readonly completions: (
		ws: LangWorkspace,
		at: LangPosition
	) => Effect.Effect<Metered<readonly LangCompletion[]>, TypeServiceError>;
	/** The compiler's complete callable type, retaining constraints, optional/rest parameters and overloads. */
	readonly signature: (
		ws: LangWorkspace,
		at: LangPosition
	) => Effect.Effect<Metered<readonly string[]>, TypeServiceError>;
	/** One file's errors in this workspace's process. */
	readonly diagnose: (
		ws: LangWorkspace,
		path: string
	) => Effect.Effect<Metered<readonly LangDiagnostic[]>, TypeServiceError>;
	/**
	 * Whole-program TypeScript and Svelte type diagnostics on the warm tenant process: after the tenant's first, only the
	 * files changed since its last and the files importing them are checked again; the answer is a cold check's.
	 */
	readonly diagnoseAll: (
		ws: LangWorkspace
	) => Effect.Effect<Metered<readonly LangDiagnostic[]>, TypeServiceError>;
	/** A type expression over the workspace's program, top level expanded: `imports` then `type __t = <type>`. */
	readonly type: (
		ws: LangWorkspace,
		probe: { readonly imports: string; readonly type: string; readonly fallbackNames?: string }
	) => Effect.Effect<Metered<LangType | null>, TypeServiceError>;
	/** Batch-resolves one or more TypeScript type expressions under a shared preamble in one snapshot. */
	readonly describeTypes: (
		ws: LangWorkspace,
		input: TypeDescribeInput
	) => Effect.Effect<Metered<readonly DescribedType[]>, TypeServiceError>;
	/** Checks an inline Code Mode script (TS 7 + AST safety rules + JS strip) or a private `.ts` module graph. */
	readonly checkScript: (
		ws: LangWorkspace,
		input: ScriptCheckInput
	) => Effect.Effect<Metered<ScriptCheckResult>, TypeServiceError>;
};

/** Effect service tag for the unified persistent TS 7 `TypeService`. */
export class TypeService extends Context.Service<TypeService, TypeServiceShape>()(
	'host-api/TypeService'
) {}

const LIMIT = { references: 500, members: 200, memberDocs: 300 } as const;
/** Tenants whose last whole-program diagnosis is kept (HRMS's: 0.3 MiB). */
const DIAGNOSES = 64;

const fail = (reason: TypeServiceError['reason'], message: string) =>
	new TypeServiceError({ reason, message });

// ── the process: its pid, its CPU and RSS ──

const clockMs = (text: string) => {
	const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
	const seconds = (clock ?? '')
		.split(':')
		.reverse()
		.reduce((sum, part, i) => sum + Number(part) * 60 ** i, 0);
	return Math.round((Number(days) * 86_400 + seconds) * 1000);
};

const isVanished = (error: unknown): boolean =>
	error !== null &&
	typeof error === 'object' &&
	(('code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')) ||
		('status' in error && error.status === 1));

const statsOf = (pid: number): Effect.Effect<{ cpuMs: number; rssMiB: number } | undefined> =>
	Effect.try({
		try: () => {
			if (existsSync(`/proc/${pid}/stat`)) {
				const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
				const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
				const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
				return {
					cpuMs: (Number(fields[11]) + Number(fields[12])) * 10,
					rssMiB: Number(rss ?? 0) / 1024
				};
			}
			const [rss = '0', time = '0:0'] = execFileSync(
				'ps',
				['-o', 'rss=,time=', '-p', String(pid)],
				{ encoding: 'utf8' }
			)
				.trim()
				.split(/\s+/);
			return { cpuMs: clockMs(time), rssMiB: Number(rss) / 1024 };
		},
		catch: (cause) => cause
	}).pipe(
		Effect.catch((error) =>
			isVanished(error)
				? Effect.succeed(undefined)
				: Effect.logWarning('type-service: failed to read process stats', {
						pid,
						error: error instanceof Error ? error.message : String(error)
					}).pipe(Effect.as(undefined))
		)
	);

const apiChildren: Effect.Effect<readonly number[]> = Effect.gen(function* () {
	if (existsSync('/proc/self/stat')) {
		const entries = yield* Effect.try({
			try: () => readdirSync('/proc').filter((name) => /^\d+$/.test(name)),
			catch: (cause) => cause
		}).pipe(
			Effect.tapError((cause) =>
				Effect.logWarning('type-service: failed to list /proc', {
					error: cause instanceof Error ? cause.message : String(cause)
				})
			),
			Effect.catch(() => Effect.succeed<readonly string[]>([]))
		);
		const found: number[] = [];
		for (const name of entries) {
			const pid = yield* Effect.try({
				try: () => {
					const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
					const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
					return ppid === process.pid &&
						readFileSync(`/proc/${name}/cmdline`, 'utf8').includes('--api')
						? Number(name)
						: undefined;
				},
				catch: (cause) => cause
			}).pipe(
				Effect.catch((error) => {
					const expected =
						isVanished(error) ||
						(error !== null &&
							typeof error === 'object' &&
							'code' in error &&
							error.code === 'EACCES');
					return expected
						? Effect.succeed(undefined)
						: Effect.logWarning('type-service: failed to inspect /proc entry', {
								entry: name,
								error: error instanceof Error ? error.message : String(error)
							}).pipe(Effect.as(undefined));
				})
			);
			if (pid !== undefined) found.push(pid);
		}
		return found;
	}
	return yield* Effect.try({
		try: () =>
			execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
				.split('\n')
				.flatMap((line) => {
					const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
					return m !== null && Number(m[2]) === process.pid && (m[3] ?? '').includes('--api')
						? [Number(m[1])]
						: [];
				}),
		catch: (cause) => cause
	}).pipe(
		Effect.tapError((cause) =>
			Effect.logWarning('type-service: failed to list compiler children via ps', {
				error: cause instanceof Error ? cause.message : String(cause)
			})
		),
		Effect.catch(() => Effect.succeed<readonly number[]>([]))
	);
});

/** `@typescript/native`'s platform binary, resolved as its own `getExePath` does. */
const tsgo = () => {
	const native = createRequire(import.meta.url).resolve('@typescript/native/package.json');
	const platform = createRequire(native).resolve(
		`@typescript/typescript-${process.platform}-${process.arch}/package.json`
	);
	return join(dirname(platform), 'lib', 'tsc');
};

// ── one `tsc --api` process ──

type ProcState =
	| { readonly _tag: 'Idle'; readonly snapshot: Snapshot }
	| { readonly _tag: 'Busy'; readonly snapshot: Snapshot; readonly pending: Promise<void> }
	| { readonly _tag: 'Stopped' };

type Proc = {
	readonly api: API;
	readonly pid: number | undefined;
	readonly roots: Map<string, Held>;
	readonly line: Semaphore.Semaphore;
	state: ProcState;
	rssMiB: number;
	usedAt: number;
	waiting: number;
};

type ProjectKind = 'workspace' | 'script' | 'modules';

const nameOf = (node: Node): Node =>
	node.forEachChild((c) => (isIdentifier(c) ? c : undefined)) ?? node;

const outlineName = (s: Node): string | null => {
	if (isVariableStatement(s))
		return (
			s.declarationList.declarations
				.flatMap((d) => (isIdentifier(d.name) ? [d.name.text] : []))
				.join(', ') || null
		);
	if (isExportAssignment(s)) return 'default';
	const name = nameOf(s);
	return isIdentifier(name) ? name.text : null;
};

function view(project: Project, held: Held) {
	const base = type_service.view(project, held),
		{ position } = base;
	const declared = async (handle: NodeHandle) => {
		const node = await handle.resolve(project);
		return node === undefined ? undefined : position(handle.path, nameOf(node).getStart());
	};
	const target = async (symbol: TsSymbol) =>
		symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol;
	const hover = async (file: string, offset: number, flags?: number): Promise<LangHover | null> => {
		const c = project.checker;
		const [symbol, type] = await Promise.all([
			c.getSymbolAtPosition(file, offset),
			c.getTypeAtPosition(file, offset)
		]);
		if (symbol === undefined && type === undefined) return null;
		const of = symbol === undefined ? undefined : await target(symbol);
		const decl = of?.declarations[0];
		const at = decl === undefined ? undefined : await declared(decl);
		const [comment, tags] =
			of === undefined
				? (['', []] as const)
				: await Promise.all([c.getDocumentationCommentOfSymbol(of), c.getJsDocTagsOfSymbol(of)]);
		return {
			...(symbol === undefined ? {} : { name: symbol.name }),
			...(type === undefined ? {} : { type: await c.typeToString(type, undefined, flags) }),
			docs: [
				comment,
				...tags.map((tag) => `@${tag.name}${tag.text === undefined ? '' : ` ${tag.text}`}`)
			]
				.filter(Boolean)
				.join('\n\n'),
			...(at === undefined ? {} : { at })
		};
	};
	const membersOf = async (file: string, offset: number): Promise<readonly string[]> => {
		const c = project.checker,
			root = await c.getTypeAtPosition(file, offset);
		if (root === undefined) return [];
		const out: string[] = [];
		const text = (type: Type) => c.typeToString(type, undefined, NodeBuilderFlags.NoTruncation);
		const walk = async (type: Type, parameter?: string) => {
			if (out.length >= LIMIT.members) return;
			if (type.isUnionType() || type.isIntersectionType()) {
				for (const part of (await type.getTypes()) ?? []) await walk(part, parameter);
				return;
			}
			const expands =
				parameter === undefined ||
				(type.isObjectType() && !(await c.isArrayType(type)) && !(await c.isTupleType(type)));
			const properties = expands ? await c.getPropertiesOfType(type) : [];
			if (properties.length > 0) {
				for (const property of properties) {
					const [of, comment] = await Promise.all([
						c.getTypeOfSymbol(property),
						c.getDocumentationCommentOfSymbol(property)
					]);
					const docs = comment?.replace(/\s+/g, ' ').trim().slice(0, LIMIT.memberDocs);
					out.push(
						`${parameter === undefined ? '' : `${parameter}.`}${property.name}${of === undefined ? '' : `: ${await text(of)}`}${docs ? ` // ${docs}` : ''}`
					);
					if (out.length >= LIMIT.members) return;
				}
				return;
			}
			const calls = parameter === undefined ? await c.getSignaturesOfType(type, SignatureKind.Call) : [];
			for (const call of calls) {
				const parameters = await call.getParameters();
				for (const [index, named] of parameters.entries()) {
					const of = await c.getTypeOfSymbol(named);
					if (of === undefined) continue;
					if (call.hasRestParameter && index === parameters.length - 1)
						out.push(`...${named.name}: ${await text(of)}`);
					else await walk(of, named.name);
				}
			}
			if (calls.length > 0) return;
			const said = await text(type);
			if (parameter === undefined) out.push(said);
			else if (said !== 'undefined') out.push(`${parameter}: ${said}`);
		};
		await walk(root);
		return [...new Set(out)].slice(0, LIMIT.members);
	};
	return { ...base, declared, target, hover, membersOf };
}
type View = ReturnType<typeof view>;

const ops = {
	hover: (s: View, file: string, offset: number) => s.hover(file, offset),
	definition: async (s: View, file: string, offset: number) =>
		(await s.hover(file, offset))?.at ?? null,
	references: async (s: View, file: string, offset: number): Promise<readonly LangPosition[]> => {
		const symbol = await s.project.checker.getSymbolAtPosition(file, offset);
		const decl = symbol === undefined ? undefined : (await s.target(symbol)).declarations[0];
		const node = decl === undefined ? undefined : await decl.resolve(s.project);
		if (node === undefined) return [];
		const name = nameOf(node);
		const entries = await s.project.checker.getReferencedSymbolsForNode(name, name.getStart());
		const out = new Map<string, LangPosition>();
		for (const ref of entries.flatMap((e) => e.references).slice(0, LIMIT.references)) {
			const resolved = await ref.resolve(s.project);
			const at =
				resolved === undefined ? undefined : await s.position(ref.path, resolved.getStart());
			if (at !== undefined) out.set(`${at.path}:${at.line}:${at.column}`, at);
		}
		return [...out.values()];
	},
	completions: async (
		s: View,
		file: string,
		offset: number
	): Promise<readonly LangCompletion[]> => {
		const info = await s.project.checker
			.getCompletionsAtPosition(file, offset)
			.catch((error: unknown) => {
				if (!String(error).includes('needs auto imports')) throw error;
				throw fail(
					'failed',
					"No completions at a bare position: they answer after a dot, inside an import's braces, or in a typed object or string. Use op type for a package's contracts."
				);
			});
		return (info?.entries ?? []).map((e) => ({
			name: e.name,
			...(e.kind === undefined ? {} : { kind: CompletionItemKind[e.kind] }),
			...(e.detail === undefined ? {} : { detail: e.detail })
		}));
	},
	signature: async (s: View, file: string, offset: number): Promise<readonly string[]> => {
		const c = s.project.checker,
			type = await c.getTypeAtPosition(file, offset);
		if (type === undefined || (await c.getSignaturesOfType(type, SignatureKind.Call)).length === 0)
			return [];
		return [
			await c.typeToString(
				type,
				undefined,
				NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias
			)
		];
	}
} as const;

const aliasTargetNode = (query: Node | undefined): Node | undefined =>
	query === undefined
		? undefined
		: isTypeQueryNode(query)
			? query.exprName
			: isImportTypeNode(query)
				? query.qualifier
				: isTypeReferenceNode(query)
					? query.typeName
					: isIndexedAccessTypeNode(query)
						? query.indexType
						: undefined;

const configOf = (held: Held, kind: ProjectKind): string =>
	kind === 'script' ? held.scriptConfig : kind === 'modules' ? held.modulesConfig : held.config;

const isOpenOf = (held: Held, kind: ProjectKind): boolean =>
	kind === 'script' ? held.scriptOpen : kind === 'modules' ? held.modulesOpen : held.open;

const markOpen = (held: Held, kind: ProjectKind): void => {
	if (kind === 'script') held.scriptOpen = true;
	else if (kind === 'modules') held.modulesOpen = true;
	else held.open = true;
};

/** Constructs the unified TS 7 `TypeService` scoped to the current Effect Scope. */
export const makeTypeService = Effect.fn('hostApi.typeService')(function* (
	options: TypeServiceOptions = {}
) {
	const lanes = Math.max(1, options.lanes ?? 3),
		budget = options.budgetMiB ?? 2560,
		share = options.shareMiB ?? 5120,
		requestMs = options.requestMs ?? 60_000,
		idleMs = options.projectIdleMs ?? 600_000;
	const workspaces = new Map<string, Proc>();
	/**
	 * Each tenant's last whole-program diagnosis, most recent last: it outlives the tenant's process (recycled when idle or
	 * past its budget), so the next diagnosis rechecks only what changed. A few hundred bytes per file.
	 */
	const diagnoses = new Map<string, DiagnosisState>();
	const epochs = new Map<string, number>();
	const forgetting = new Map<string, number>();
	const epoch = (tenant: string) => epochs.get(tenant) ?? 0;
	const current = (tenant: string, expected: number) =>
		Effect.suspend(() =>
			forgetting.has(tenant) || epoch(tenant) !== expected
				? Effect.fail(fail('failed', 'This workspace was reset; request its current source again.'))
				: Effect.void
		);
	const nativeRequest = <A>(proc: Proc, work: () => Promise<A>) =>
		Effect.tryPromise({
			try: () => {
				if (proc.state._tag === 'Stopped')
					return Promise.reject(fail('failed', 'type service process stopped'));
				const answering = work();
				const settled = answering.then(
					() => undefined,
					() => undefined
				);
				proc.state = { _tag: 'Busy', snapshot: proc.state.snapshot, pending: settled };
				return answering.finally(() => {
					if (proc.state._tag === 'Busy' && proc.state.pending === settled) {
						proc.state = { _tag: 'Idle', snapshot: proc.state.snapshot };
					}
				});
			},
			catch: (cause) => (cause instanceof TypeServiceError ? cause : fail('failed', String(cause)))
		});
	const pool = yield* Semaphore.make(1);
	const requests = yield* Semaphore.make(lanes);
	const goMemLimit = `${Math.floor(budget * 0.8)}MiB`;

	const spawn = Effect.fn('hostApi.typeService.spawn')(function* () {
		const roots = new Map<string, Held>();
		const known = new Set(yield* apiChildren);
		const api = new API({
			cwd: '/',
			fs: type_service.filesystem(roots),
			tsserverPath: options.tsserverPath ?? tsgo()
		});
		const snapshot = yield* Effect.acquireUseRelease(
			Effect.sync(() => {
				const before = process.env['GOMEMLIMIT'];
				process.env['GOMEMLIMIT'] = goMemLimit;
				return before;
			}),
			() =>
				Effect.tryPromise({
					try: () => api.updateSnapshot(),
					catch: (cause) => fail('failed', `tsc --api did not start: ${String(cause)}`)
				}),
			(before) =>
				Effect.sync(() => {
					if (before === undefined) delete process.env['GOMEMLIMIT'];
					else process.env['GOMEMLIMIT'] = before;
				})
		);
		const pid = (yield* apiChildren).find((p) => !known.has(p));
		const line = yield* Semaphore.make(1);
		const initialStats = pid === undefined ? undefined : yield* statsOf(pid);
		const proc: Proc = {
			api,
			pid,
			roots,
			line,
			state: { _tag: 'Idle', snapshot },
			rssMiB: initialStats?.rssMiB ?? 0,
			usedAt: yield* Clock.currentTimeMillis,
			waiting: 0
		};
		return proc;
	});

	const stop = (proc: Proc) =>
		Effect.gen(function* () {
			proc.state = { _tag: 'Stopped' };
			for (const [key, p] of workspaces) if (p === proc) workspaces.delete(key);
			proc.roots.clear();
			yield* Effect.tryPromise(() => proc.api.close()).pipe(
				Effect.timeoutOption(Duration.seconds(5)),
				Effect.tapCause((cause) => Effect.logDebug('type-service worker close failed', cause)),
				Effect.ignore
			);
			if (proc.pid !== undefined) {
				const pid = proc.pid;
				yield* Effect.try({
					try: () => process.kill(pid, 'SIGKILL'),
					catch: (cause) => cause
				}).pipe(
					Effect.tapError((error) =>
						isVanished(error)
							? Effect.void
							: Effect.logWarning('type-service: failed to SIGKILL worker', {
									pid,
									error: error instanceof Error ? error.message : String(error)
								})
					),
					Effect.ignore
				);
			}
		});

	const room = Effect.gen(function* () {
		const all = () => [...workspaces.values()];
		while (
			workspaces.size >= lanes ||
			all().reduce((sum, p) => sum + p.rssMiB, 0) + budget > share
		) {
			const idle = all()
				.filter((p) => p.waiting === 0)
				.sort((a, b) => a.usedAt - b.usedAt)[0];
			if (idle === undefined) return false;
			yield* stop(idle);
		}
		return true;
	});

	const procFor = (ws: LangWorkspace) =>
		Effect.gen(function* () {
			const deadline = (yield* Clock.currentTimeMillis) + requestMs;
			const acquire = Effect.gen(function* () {
				const proc = yield* pool.withPermit(
					Effect.gen(function* () {
						const held = workspaces.get(ws.tenant);
						if (held !== undefined) {
							held.waiting++;
							return held;
						}
						if (!(yield* room)) return undefined;
						const proc = yield* spawn();
						proc.waiting++;
						workspaces.set(ws.tenant, proc);
						return proc;
					})
				);
				if (proc !== undefined) return proc;
				if ((yield* Clock.currentTimeMillis) >= deadline)
					return yield* fail(
						'timeout',
						'The type service is at its memory share and no workspace is idle; retry shortly.'
					);
				return undefined;
			});
			const proc = yield* acquire.pipe(
				Effect.repeat({
					until: (found) => found !== undefined,
					schedule: Schedule.spaced(Duration.millis(250))
				})
			);
			return proc === undefined
				? yield* fail(
						'timeout',
						'The type service is at its memory share and no workspace is idle; retry shortly.'
					)
				: proc;
		});

	const lane = <A, E>(work: Effect.Effect<A, E>) =>
		Effect.scoped(
			Effect.gen(function* () {
				yield* Effect.acquireRelease(requests.take(1), () => requests.release(1), {
					interruptible: true
				}).pipe(
					Effect.timeoutOrElse({
						duration: Duration.millis(requestMs),
						orElse: () => Effect.fail(fail('timeout', 'The type service is busy; retry shortly.'))
					})
				);
				return yield* work;
			})
		);

	const watchdog = (proc: Proc): Effect.Effect<never, TypeServiceError> =>
		Effect.gen(function* () {
			const rss = proc.pid === undefined ? undefined : (yield* statsOf(proc.pid))?.rssMiB;
			if (rss !== undefined && rss > budget) {
				proc.rssMiB = rss;
				return yield* Effect.fail(fail('failed', `the type service passed its ${budget} MiB`));
			}
		}).pipe(
			Effect.repeat(Schedule.spaced(Duration.millis(500))),
			Effect.andThen(Effect.never)
		);

	/** A request's work: the view of its project, and how to open that project afresh (none when it just opened). */
	type Work<A> = (s: View, reopen: (() => Promise<View>) | undefined) => Promise<A>;
	const answer = async <A>(
		proc: Proc,
		ws: LangWorkspace,
		work: Work<A>,
		options: {
			readonly kind: ProjectKind;
			readonly probe?: string | undefined;
			readonly extraVirtual?: ReadonlyMap<string, string> | undefined;
		},
		now: number
	) => {
		const root = type_service.root_of(ws.tenant);
		let held = proc.roots.get(root);
		if (held === undefined) {
			held = type_service.holder(ws.tenant, ws.tenant);
			proc.roots.set(root, held);
		}
		held.usedAt = now;
		const changes = type_service.refresh(held, ws.files, ws.modules, options.probe, options.extraVirtual);
		const config = configOf(held, options.kind);
		const cold = !isOpenOf(held, options.kind);
		const moved =
			'invalidateAll' in changes ||
			changes.changed.length + changes.created.length + changes.deleted.length > 0;
		if (proc.state._tag === 'Stopped')
			throw fail('failed', 'type service process stopped');
		let currentSnapshot = proc.state.snapshot;
		const anyOpen = held.open || held.scriptOpen || held.modulesOpen;
		if (cold || moved) {
			const previous = currentSnapshot;
			const nextSnapshot = await proc.api.updateSnapshot({
				...(cold ? { openProjects: [config] } : {}),
				...(moved && anyOpen ? { fileChanges: changes } : {})
			});
			currentSnapshot = nextSnapshot;
			if (proc.state._tag === 'Busy')
				proc.state = { _tag: 'Busy', snapshot: nextSnapshot, pending: proc.state.pending };
			else if (proc.state._tag === 'Idle')
				proc.state = { _tag: 'Idle', snapshot: nextSnapshot };
			markOpen(held, options.kind);
			await previous.dispose();
		}
		const viewOf = (snapshot: Snapshot) => {
			const project = snapshot.getProject(config);
			if (project === undefined)
				throw fail('noProject', `the workspace's ${options.kind} tsconfig did not open`);
			return view(project, held);
		};
		// the project closed and opened again: a program built afresh, its predecessor's types released
		const reopen = async () => {
			const closed = await proc.api.updateSnapshot({ closeProjects: [config] });
			await currentSnapshot.dispose();
			currentSnapshot = await proc.api.updateSnapshot({ openProjects: [config] });
			if (proc.state._tag === 'Busy')
				proc.state = { _tag: 'Busy', snapshot: currentSnapshot, pending: proc.state.pending };
			else if (proc.state._tag === 'Idle') proc.state = { _tag: 'Idle', snapshot: currentSnapshot };
			await closed.dispose();
			return viewOf(currentSnapshot);
		};
		return { cold, value: await work(viewOf(currentSnapshot), cold ? undefined : reopen) };
	};

	const run = <A>(
		ws: LangWorkspace,
		work: Work<A>,
		opts: {
			readonly kind?: ProjectKind;
			readonly probe?: string;
			readonly extraVirtual?: ReadonlyMap<string, string>;
			/** Whether the answer leaves its process holding more than later requests need: it then stops. */
			readonly recycle?: (answer: A) => boolean;
		} = {}
	): Effect.Effect<Metered<A>, TypeServiceError> => {
		const expected = epoch(ws.tenant);
		const kind = opts.kind ?? 'workspace';
		return Effect.gen(function* () {
			yield* current(ws.tenant, expected);
			const proc = yield* procFor(ws);
			const result = yield* proc.line
				.withPermit(
					lane(
						Effect.gen(function* () {
							yield* current(ws.tenant, expected);
							const state = proc.state;
							if (state._tag === 'Stopped') return undefined;
							if (state._tag === 'Busy') {
								yield* Effect.promise(() => state.pending);
							}
							if (proc.state._tag === 'Stopped') return undefined;
							yield* current(ws.tenant, expected);
							const before = proc.pid === undefined ? undefined : yield* statsOf(proc.pid);
							const measureSpent = Effect.gen(function* () {
								const after = proc.pid === undefined ? undefined : yield* statsOf(proc.pid);
								return before === undefined || after === undefined
									? 0
									: Math.max(0, after.cpuMs - before.cpuMs);
							});
							const now = yield* Clock.currentTimeMillis;
							const done = yield* Effect.raceFirst(
								nativeRequest(proc, () =>
									answer(
										proc,
										ws,
										work,
										{ kind, probe: opts.probe, extraVirtual: opts.extraVirtual },
										now
									)
								),
								watchdog(proc)
							).pipe(
								Effect.timeoutOrElse({
									duration: Duration.millis(requestMs),
									orElse: () =>
										Effect.gen(function* () {
											const spent = yield* measureSpent;
											yield* stop(proc);
											return yield* Effect.fail(
												new TypeServiceError({
													reason: 'timeout',
													message: `the type service took over ${requestMs / 1000} s`,
													...(spent > 0 ? { cpuMs: spent } : {})
												})
											);
										})
								}),
								Effect.catchTag('TypeServiceError', (e) =>
									Effect.gen(function* () {
										const spent = e.cpuMs ?? (yield* measureSpent);
										const withCpu =
											spent > 0 && e.cpuMs === undefined
												? new TypeServiceError({
														reason: e.reason,
														message: e.message,
														cpuMs: spent
													})
												: e;
										if (e.reason === 'failed') yield* stop(proc);
										return yield* Effect.fail(withCpu);
									})
								)
							);
							const after = proc.pid === undefined ? undefined : yield* statsOf(proc.pid);
							proc.usedAt = yield* Clock.currentTimeMillis;
							proc.rssMiB = after?.rssMiB ?? proc.rssMiB;
							if (proc.rssMiB > budget || opts.recycle?.(done.value) === true) yield* stop(proc);
							return {
								answer: done.value,
								cpuMs: before === undefined || after === undefined ? 0 : after.cpuMs - before.cpuMs
							};
						})
					)
				)
				.pipe(Effect.ensuring(Effect.sync(() => proc.waiting--)));
			yield* current(ws.tenant, expected);
			return result;
		}).pipe(
			Effect.flatMap((result) =>
				result === undefined ? run(ws, work, opts) : Effect.succeed(result)
			)
		);
	};

	const processes = pool.withPermit(Effect.sync(() => [...workspaces.values()]));
	const drop = (proc: Proc, tenant: string, pick: (held: Held) => boolean) =>
		Effect.acquireUseRelease(
			Effect.sync(() => {
				proc.waiting++;
			}),
			() =>
				proc.line.withPermit(
					Effect.gen(function* () {
						if (proc.state._tag === 'Busy') {
							const settling = proc.state.pending;
							yield* Effect.promise(() => settling);
						}
						if (proc.state._tag === 'Stopped') return;
						const removed = [...proc.roots.values()].filter(
							(held) => held.tenant === tenant && pick(held)
						);
						if (removed.length === 0) return;
						for (const held of removed) proc.roots.delete(held.root);
						const closeProjects = removed.flatMap((held) => [
							...(held.open ? [held.config] : []),
							...(held.scriptOpen ? [held.scriptConfig] : []),
							...(held.modulesOpen ? [held.modulesConfig] : [])
						]);
						const previous = proc.state.snapshot;
						const nextSnapshot = yield* nativeRequest(proc, () =>
							proc.api.updateSnapshot({
								closeProjects,
								fileChanges: {
									deleted: removed.flatMap((held) => [
										...[...held.files.keys()].map((path) => `${held.root}/${path}`),
										...held.virtual.keys()
									])
								}
							})
						).pipe(
							Effect.onExit((exit) =>
								Effect.sync(() => {
									if (Exit.isFailure(exit))
										for (const held of removed) proc.roots.set(held.root, held);
								})
							)
						);
						if (proc.state._tag === 'Idle') proc.state = { _tag: 'Idle', snapshot: nextSnapshot };
						else if (proc.state._tag === 'Busy')
							proc.state = { _tag: 'Busy', snapshot: nextSnapshot, pending: proc.state.pending };
						yield* Effect.promise(() => previous.dispose());
						if (proc.roots.size === 0) yield* stop(proc);
					})
				),
			() =>
				Effect.sync(() => {
					proc.waiting--;
				})
		);

	const within = <A>(what: string, work: Effect.Effect<A, TypeServiceError>) =>
		work.pipe(
			Effect.timeoutOrElse({
				duration: Duration.millis(requestMs),
				orElse: () => Effect.fail(fail('timeout', `${what} took over ${requestMs / 1000} s`))
			})
		);

	const forget = Effect.fn('hostApi.typeService.forget')(function* (tenant: string) {
		forgetting.set(tenant, (forgetting.get(tenant) ?? 0) + 1);
		epochs.set(tenant, epoch(tenant) + 1);
		diagnoses.delete(tenant);
		yield* within(
			'forgetting the workspace',
			Effect.gen(function* () {
				for (const proc of yield* processes) yield* drop(proc, tenant, () => true);
			})
		).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					const left = (forgetting.get(tenant) ?? 1) - 1;
					if (left === 0) forgetting.delete(tenant);
					else forgetting.set(tenant, left);
				})
			)
		);
	});

	const sweep = Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const idle = (held: Held) => now - held.usedAt >= idleMs;
		for (const proc of yield* processes)
			for (const tenant of new Set([...proc.roots.values()].filter(idle).map((h) => h.tenant)))
				yield* within('dropping an idle project', drop(proc, tenant, idle)).pipe(
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				);
	});

	const at =
		<A>(empty: A, work: (s: View, file: string, offset: number) => Promise<A>) =>
		(ws: LangWorkspace, position: LangPosition) =>
			run(ws, (s) => {
				const place = type_service.offset_in(s.held, position);
				if (place === undefined)
					return Promise.reject(
						fail('unknownFile', `${position.path} is not a file of this workspace`)
					);
				return place === null ? Promise.resolve(empty) : work(s, place.file, place.offset);
			});

	const evictIdle = pool.withPermit(
		Effect.gen(function* () {
			const idle = [...workspaces.values()].filter(
				(p) => p.waiting === 0 && p.state._tag === 'Idle'
			);
			for (const proc of idle) yield* stop(proc);
		})
	);

	const scope = yield* Scope.Scope;
	yield* Effect.addFinalizer(() =>
		Effect.forEach([...workspaces.values()], stop, { discard: true })
	);

	if (options.onPressure !== undefined) {
		const pressure = yield* Queue.dropping<void>(1);
		yield* Effect.addFinalizer(() => Queue.shutdown(pressure));
		yield* Queue.take(pressure).pipe(
			Effect.andThen(evictIdle),
			Effect.tapCause(Effect.logWarning),
			Effect.ignore,
			Effect.forever,
			Effect.forkIn(scope)
		);
		yield* options.onPressure(() => {
			Queue.offerUnsafe(pressure, undefined);
		});
	}

	yield* sweep.pipe(
		Effect.repeat(Schedule.spaced(Duration.millis(Math.min(60_000, idleMs)))),
		Effect.forkIn(scope)
	);

	const outline = (ws: LangWorkspace, path: string) =>
		run(ws, async (s) => {
			const sh = s.held.shadows.get(path);
			if (!s.held.files.has(path))
				throw fail('unknownFile', `${path} is not a file of this workspace`);
			const file = sh?.path ?? `${s.held.root}/${path}`;
			const sf = await s.source(file);
			const out: LangOutline[] = [];
			for (const statement of sf?.statements ?? []) {
				const atPos = await s.position(file, statement.getStart(sf));
				if (atPos !== undefined)
					out.push({
						kind: formatSyntaxKind(statement.kind),
						name: outlineName(statement),
						line: atPos.line
					});
			}
			return out;
		});

	const checkScript = (ws: LangWorkspace, input: ScriptCheckInput) => {
		const extraVirtual = new Map<string, string>();
		if (!ws.files.has('.norbital/names.ts') && input.fallbackNames !== undefined) {
			extraVirtual.set('.norbital/names.ts', input.fallbackNames);
		}
		if (input.moduleFiles !== undefined) {
			extraVirtual.set(type_service.SCOPE_DTS, input.scopeDts);
			for (const [name, source] of input.moduleFiles) {
				extraVirtual.set(`${type_service.PRIVATE_PREFIX}${name}`, source);
			}
			return run(
				ws,
				async (s): Promise<ScriptCheckResult> => {
					for (const [name] of input.moduleFiles ?? []) {
						const abs = `${s.held.root}/${type_service.PRIVATE_PREFIX}${name}`;
						const diags = (await s.diagnostics([abs])).filter((d) => d.category === 'error');
						if (diags.length > 0) {
							return {
								ok: false,
								diagnostics: diags.slice(0, 8).map(
									(d): ScriptDiagnostic => ({
										code: `TS${d.code}`,
										severity: 'error',
										line: d.line,
										column: d.column,
										message: `${name}:${d.line}:${d.column} ${d.message.slice(0, 500)}`
									})
								)
							};
						}
					}
					return { ok: true, js: '', warnings: [] };
				},
				{ kind: 'modules', extraVirtual }
			);
		}

		const hasModuleSyntax = /(?:^|\n)\s*(?:import|export)\b/.test(input.scopeDts);
		const inputsDecl =
			input.inputNames !== undefined && input.inputNames.length > 0
				? hasModuleSyntax
					? `\ndeclare global { const inputs: { ${input.inputNames.map((n) => `readonly ${n}: string;`).join(' ')} }; }\n`
					: `\ndeclare const inputs: { ${input.inputNames.map((n) => `readonly ${n}: string;`).join(' ')} };\n`
				: '';
		const wrapped = `async function __codeModeMain(input: CodeModeInput) {\n${input.code}\n}\n`;
		extraVirtual.set(type_service.SCOPE_DTS, `${input.scopeDts}${inputsDecl}`);
		extraVirtual.set(type_service.SCRIPT, wrapped);

		return run(
			ws,
			async (s): Promise<ScriptCheckResult> => {
				const scriptFile = `${s.held.root}/${type_service.SCRIPT}`;
				const sf = await s.source(scriptFile);
				const raw = [
					...(await s.project.program.getSyntacticDiagnostics(scriptFile)),
					...(await s.project.program.getSemanticDiagnostics(scriptFile))
				];
				const tsDiagnostics: ScriptDiagnostic[] = [];
				for (const d of raw) {
					const pos = d.pos ?? 0;
					const end = d.end ?? pos;
					const flat = [
						d.text,
						...(d.messageChain ?? []).map((m) => m.text)
					].join(' ');
					if (isUntypedValueDiagnostic(d.code, flat)) continue;
					if (sf !== undefined && d.code === 18047) {
						const nullishType = await s.project.checker.getTypeAtPosition(
							scriptFile,
							Math.max(pos, end - 1)
						);
						if (
							nullishType !== undefined &&
							isDynamicJsonTypeString(await s.project.checker.typeToString(nullishType))
						) {
							continue;
						}
					}
					if (sf !== undefined && d.code === 2698) {
						const targetOffset = spreadTargetOffset(sf, pos, end);
						if (targetOffset !== undefined) {
							const spreadType = await s.project.checker.getTypeAtPosition(scriptFile, targetOffset);
							if (
								spreadType !== undefined &&
								((spreadType.flags & TypeFlags.Unknown) !== 0 ||
									((spreadType.flags & TypeFlags.Object) !== 0 &&
										(await s.project.checker.getPropertiesOfType(spreadType)).length === 0))
							) {
								continue;
							}
						}
					}
					if (sf !== undefined && (d.code === 2362 || d.code === 2363 || d.code === 2365)) {
						const offsets = arithmeticOperandOffsets(sf, pos, end);
						let mixed = false;
						for (const offset of offsets) {
							const opType = await s.project.checker.getTypeAtPosition(scriptFile, offset);
							if (opType !== undefined && isUnionType(opType)) {
								const arms = await opType.getTypes();
								if (
									arms.some((t) => (t.flags & TypeFlags.StringLike) !== 0) &&
									arms.some((t) => (t.flags & TypeFlags.NumberLike) !== 0)
								) {
									mixed = true;
									break;
								}
							}
						}
						if (mixed) continue;
					}
					const { line, column } = scriptLineCol(wrapped, pos);
					const message = isWidenedLiteralMessage(flat)
						? `${flat} (A value declared apart from its call widens to string: write it inline in the call, or add \`as const\`.)`
						: flat;
					const names = sf === undefined ? undefined : namesAtOffset(sf, pos);
					tsDiagnostics.push({
						code: `TS${d.code}`,
						severity: 'error',
						line,
						column,
						message,
						...(names === undefined || names.length === 0 ? {} : { names })
					});
				}

				const shadow = tsDiagnostics.find((d) => d.code === 'TS2300' && d.message.includes("'input'"));
				if (shadow !== undefined) {
					tsDiagnostics.splice(0, tsDiagnostics.length, {
						...shadow,
						message:
							"'input' already names this script's own input (input.files): call your variable something else."
					});
				}

				const emptyAstOutcome: AstLintOutcome = {
					diagnostics: [],
					ledgerDiagnosticLines: new Set()
				};
				const astOutcome: AstLintOutcome =
					sf === undefined
						? emptyAstOutcome
						: lintScriptAst(sf, {
								http: input.http,
								...(input.allowMultiMutation === undefined
									? {}
									: { allowMultiMutation: input.allowMultiMutation })
							});

				const filteredTs = tsDiagnostics.filter(
					(d) =>
						!(
							((d.code === 'TS2322' && d.message.includes("not assignable to type 'never'")) ||
								d.code === 'TS2353') &&
							astOutcome.ledgerDiagnosticLines.has(d.line)
						)
				);
				const all = [...filteredTs, ...astOutcome.diagnostics];
				const errors = all.filter((d) => d.severity === 'error');
				const warnings = all.filter((d) => d.severity === 'warning');
				if (errors.length > 0) {
					return { ok: false, diagnostics: [...errors, ...warnings] };
				}
				const js = stripScriptToJs(wrapped, input.code, astOutcome.implicitFinalExpr);
				return { ok: true, js, warnings };
			},
			{ kind: 'script', extraVirtual }
		);
	};

	const describeTypes = (ws: LangWorkspace, input: TypeDescribeInput) => {
		if (input.expressions.length === 0) {
			return Effect.succeed<Metered<readonly DescribedType[]>>({ answer: [], cpuMs: 0 });
		}
		const aliases = input.expressions.map((expr, idx) => `export type __t${idx} = ${expr};`);
		const text = `${input.preamble}\n${aliases.join('\n')}\n`;
		const extraVirtual = new Map<string, string>();
		if (!ws.files.has('.norbital/names.ts') && input.fallbackNames !== undefined) {
			extraVirtual.set('.norbital/names.ts', input.fallbackNames);
		}
		return run(
			ws,
			async (s): Promise<readonly DescribedType[]> => {
				const file = `${s.held.root}/${type_service.PROBE}`;
				const diags = (await s.diagnostics([file])).filter((d) => d.category === 'error');
				const source = await s.source(file);
				const decls = new Map<string, { readonly node: Node; readonly line: number }>();
				for (const stmt of source?.statements ?? []) {
					if (isTypeAliasDeclaration(stmt) && stmt.name.text.startsWith('__t')) {
						const atPos = await s.position(file, stmt.getStart(source));
						decls.set(stmt.name.text, { node: stmt.type, line: atPos?.line ?? 0 });
					}
				}
				const results: DescribedType[] = [];
				for (let idx = 0; idx < input.expressions.length; idx++) {
					const aliasName = `__t${idx}`;
					const decl = decls.get(aliasName);
					const lineDiags =
						decl === undefined
							? diags
							: diags.filter((d) => d.line === decl.line);
					if (lineDiags.length > 0) {
						results.push({ ok: false, error: lineDiags.map((d) => d.message).join('; ') });
						continue;
					}
					const offset = text.lastIndexOf(aliasName);
					const hovered = await s.hover(
						file,
						offset,
						NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias
					);
					if (hovered?.type === undefined) {
						results.push({ ok: false, error: `Could not resolve type '${input.expressions[idx]}'.` });
						continue;
					}
					const symbol = aliasTargetNode(decl?.node);
					const docs =
						symbol === undefined ? '' : ((await s.hover(file, symbol.getEnd() - 1))?.docs ?? '');
					const members = await s.membersOf(file, offset);
					results.push({
						ok: true,
						type: hovered.type,
						docs,
						...(members.length === 0 ? {} : { members })
					});
				}
				return results;
			},
			{ kind: 'workspace', probe: text, ...(extraVirtual.size > 0 ? { extraVirtual } : {}) }
		);
	};

	return TypeService.of({
		forget,
		warm: (ws) => {
			const path = ws.files.has('src/+workspace.ts')
				? 'src/+workspace.ts'
				: ws.files.keys().next().value;
			return path === undefined
				? Effect.void
				: outline(ws, path).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore,
						Effect.forkIn(scope),
						Effect.asVoid
					);
		},
		hover: at<LangHover | null>(null, ops.hover),
		definition: at<LangPosition | null>(null, ops.definition),
		references: at<readonly LangPosition[]>([], ops.references),
		completions: at<readonly LangCompletion[]>([], ops.completions),
		signature: at<readonly string[]>([], ops.signature),
		outline,
		diagnose: (ws, path) =>
			run(ws, (s) => {
				if (!s.held.files.has(path))
					return Promise.reject(fail('unknownFile', `${path} is not a file of this workspace`));
				return s.diagnostics([s.held.shadows.get(path)?.path ?? `${s.held.root}/${path}`]);
			}),
		// a full diagnosis's types are the most a process holds, and its memory is not given back while it runs: it stops,
		// and the next request opens the project in a new one, diagnosing from the kept state (HRMS: 1.5 GiB → 0.5 GiB)
		diagnoseAll: (ws) =>
			run(
				ws,
				(s, reopen) =>
					type_service.diagnosis(s, ws.modules ?? '', diagnoses.get(ws.tenant), reopen),
				{ recycle: ({ full }) => full }
			).pipe(
				Effect.map(({ answer, cpuMs }) => {
					diagnoses.delete(ws.tenant);
					diagnoses.set(ws.tenant, answer.state);
					for (const tenant of diagnoses.keys()) {
						if (diagnoses.size <= DIAGNOSES) break;
						diagnoses.delete(tenant);
					}
					return { answer: answer.found, cpuMs };
				})
			),
		type: (ws, probe) => {
			const text = `${probe.imports}\nexport type __t = ${probe.type};\n`;
			const extraVirtual = new Map<string, string>();
			if (!ws.files.has('.norbital/names.ts') && probe.fallbackNames !== undefined) {
				extraVirtual.set('.norbital/names.ts', probe.fallbackNames);
			}
			return run(
				ws,
				async (s) => {
					const file = `${s.held.root}/${type_service.PROBE}`;
					const diagnostics = (await s.diagnostics([file])).filter((d) => d.category === 'error');
					if (diagnostics.length > 0) return { diagnostics };
					const hover = await s.hover(
						file,
						text.lastIndexOf('__t'),
						NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias
					);
					if (hover?.type === undefined) return null;
					const source = await s.source(file);
					const query = source?.statements
						.filter(isTypeAliasDeclaration)
						.find((declaration) => declaration.name.text === '__t')?.type;
					const symbol = aliasTargetNode(query);
					const docs =
						symbol === undefined ? '' : ((await s.hover(file, symbol.getEnd() - 1))?.docs ?? '');
					const members = await s.membersOf(file, text.lastIndexOf('__t'));
					return { type: hover.type, docs, ...(members.length === 0 ? {} : { members }) };
				},
				{ kind: 'workspace', probe: text, ...(extraVirtual.size > 0 ? { extraVirtual } : {}) }
			);
		},
		describeTypes,
		checkScript
	});
});

/** One unified TS 7 `TypeService` per host, its processes stopped when the layer's scope closes. */
export const TypeServiceLive = (options?: TypeServiceOptions) =>
	Layer.effect(TypeService, makeTypeService(options));

/** Adapts `TypeService` into the Promise + AbortSignal `TypingPort` handed across `HOST_API` v5. */
export const typing_port = (
	service: TypeServiceShape,
	resolveWorkspace: () => LangWorkspace | null | Promise<LangWorkspace | null>,
	options: {
		readonly onCpu?: (cpuMs: number) => void;
		readonly run?: <A, E>(
			effect: Effect.Effect<A, E>,
			runOptions?: { readonly signal?: AbortSignal }
		) => Promise<A>;
	} = {}
): TypingPort => {
	const execute =
		options.run ??
		(<A, E>(effect: Effect.Effect<A, E>, runOptions?: { readonly signal?: AbortSignal }) =>
			Effect.runPromise(effect, runOptions));
	const meter = <A>(effect: Effect.Effect<Metered<A>, TypeServiceError>, signal?: AbortSignal) =>
		execute(
			effect.pipe(
				Effect.tap(({ cpuMs }) =>
					Effect.sync(() => {
						if (cpuMs > 0) options.onCpu?.(cpuMs);
					})
				),
				Effect.tapError((e) =>
					Effect.sync(() => {
						if (e.cpuMs !== undefined && e.cpuMs > 0) options.onCpu?.(e.cpuMs);
					})
				),
				Effect.map(({ answer }) => answer)
			),
			signal === undefined ? undefined : { signal }
		);
	return {
		check_script: async (input, signal) => {
			const ws = await resolveWorkspace();
			if (ws === null) {
				return {
					ok: false,
					diagnostics: [
						{
							code: 'code-mode/type-service-unavailable',
							severity: 'error',
							line: 1,
							column: 1,
							message: 'Workspace type setup is unavailable for static checking.'
						}
					]
				};
			}
			return meter(service.checkScript(ws, input), signal);
		},
		describe_types: async (input, signal) => {
			const ws = await resolveWorkspace();
			if (ws === null) {
				return input.expressions.map(() => ({
					ok: false as const,
					error: 'Workspace type setup is unavailable.'
				}));
			}
			return meter(service.describeTypes(ws, input), signal);
		}
	};
};
