// The guest edge: the one runtime per body invocation, bundled into guest.mjs only beside a generator
// body (`install` wires it into attach, `../body.ts`). A generator body runs through `runBody` over the lifted ctx:
// each member an uninterruptible Effect that crosses through the prelude's `call` with the author's call site, captured
// when the member is called. Avoid module-scope workflow construction in the guest prelude.
import * as Effect from 'effect/Effect';
import * as ConfigProvider from 'effect/ConfigProvider';
import { isArray } from 'effect/Array';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import * as Scheduler from 'effect/Scheduler';
import * as Schema from 'effect/Schema';
import * as DateTime from 'effect/DateTime';
import { equal_json } from '@norbital-ai/store/kind';
import { attached, type AttachedBody, type GeneratorBody } from '../body.ts';
import type { BodyError, BodyReturn } from '../ctx.ts';
import { Refusal } from '../errors/refusal.ts';
import { Verdict, type VerdictData } from '../access/policy.ts';
import { act_failure_tag } from '../errors/act-failure-tag.ts';
import { by_model } from './by-model.ts';
import { writer } from './writer.ts';
import type { FacilityMember } from './facility-members.ts';

/** The prelude's raw crossing: member, args and the author's captured call site. */
type Call = (member: string, args: readonly unknown[], site: string) => Promise<unknown>;
const CALL: unique symbol = Symbol.for('norbital.fuselage.call');
const CTX: unique symbol = Symbol.for('norbital.fuselage.ctx');
const SECRETS: unique symbol = Symbol.for('norbital.fuselage.secrets');
const outside: Call = () =>
	Promise.reject(new Error('a generator body runs inside the guest prelude only'));

type Family = 'engine' | 'act' | 'facility' | 'read';
const engineFault = (error: unknown): unknown => {
	if (!Predicate.hasProperty(error, 'kind') || error.kind !== 'fuselage') return error;
	const fault = new Error(
		Predicate.hasProperty(error, 'message') ? String(error.message) : 'engine failed'
	);
	fault.name = 'FuselageError';
	return Object.assign(fault, {
		code: Predicate.hasProperty(error, 'code') ? error.code : 'internal'
	});
};
const FAILED = {
	engine: (error: unknown) => Effect.die(engineFault(error)),
	read: (error: unknown) =>
		Effect.promise(() => import('../errors/read.ts')).pipe(
			Effect.flatMap(({ read_failure }) =>
				Option.match(read_failure(error), {
					onNone: () => Effect.die(engineFault(error)),
					onSome: Effect.fail
				})
			)
		),
	act: (error: unknown) =>
		Effect.promise(() => import('../errors/act.ts')).pipe(
			Effect.flatMap(({ act_failure }) =>
				Option.match(act_failure(error), {
					onNone: () => Effect.die(engineFault(error)),
					onSome: Effect.fail
				})
			)
		),
	facility: (error: unknown) =>
		Effect.promise(() => import('../errors/facility.ts')).pipe(
			Effect.flatMap(({ facility_failure }) =>
				Option.match(facility_failure(error), {
					onNone: () => Effect.die(engineFault(error)),
					onSome: Effect.fail
				})
			)
		)
};
const READS = new Set(['query', 'db.query', 'view', 'aggregate', 'history']);
/**
 * The path of the first `undefined` inside a read's `where`s. JSON drops one, so it is refused here: the read would
 * match more rows than its author wrote. (A `where` that is itself `undefined` is one left out.)
 */
const lost_operand = (value: unknown, path = '', filtering = false): string | undefined => {
	if (value === undefined) return filtering ? path : undefined;
	if (!isArray(value) && !Predicate.isObject(value)) return undefined;
	for (const [key, item] of Object.entries(value)) {
		const at = path === '' ? key : isArray(value) ? `${path}[${key}]` : `${path}.${key}`;
		if (item === undefined && !filtering) continue;
		const lost = lost_operand(item, at, filtering || key === 'where');
		if (lost !== undefined) return lost;
	}
	return undefined;
};
type CrossingFailure = Effect.Error<ReturnType<(typeof FAILED)[Family]>>;
const captureSite = (skip: Function): string => {
	const at: { stack?: string } = {};
	Error.captureStackTrace(at, skip);
	return (
		at.stack
			?.split('\n')
			.map((line) => line.trim())
			.find((line) => line !== '' && line !== 'Error') ?? 'unknown'
	);
};
/**
 * One member as an Effect: uninterruptible, so a sibling's failure never leaves its queued or in-flight call `unawaited`;
 * nothing crosses until the Effect runs (an unyielded call makes no crossing).
 */
const lifted = (call: Call, member: string, family: Family, callerSite?: Function) => {
	const invoke = (
		site: string,
		args: readonly unknown[]
	): Effect.Effect<unknown, CrossingFailure> => {
		// every read (a request, a record's history) fails with `ReadFailed`
		const failureFamily = family === 'engine' && READS.has(member) ? 'read' : family;
		const lost = failureFamily === 'read' ? lost_operand(args[1]) : undefined;
		if (lost !== undefined)
			return FAILED.read({
				kind: 'fuselage',
				code: 'invalid',
				message: `${lost}: is undefined; leave it out, or say what it compares with`
			});
		return Effect.uninterruptible(
			Effect.callback<unknown, CrossingFailure>((resume) => {
				call(member, args, site).then(
					(value) =>
						resume(
							family === 'act'
								? Effect.suspend<unknown, CrossingFailure, never>(() =>
										act_failure_tag(value) === undefined
											? Effect.succeed(value)
											: Effect.promise(() => import('../errors/act.ts')).pipe(
													Effect.flatMap(({ act_failure }) => {
														const failure = act_failure(value);
														return Option.isSome(failure)
															? Effect.fail(failure.value)
															: Effect.succeed(value);
													})
												)
									)
								: Effect.succeed(value)
						),
					(error: unknown) => resume(FAILED[failureFamily](error))
				);
			})
		);
	};
	const cross = (...args: readonly unknown[]): Effect.Effect<unknown, CrossingFailure> =>
		// the author's frame: by the time the Effect runs the stack is the fiber's
		invoke(captureSite(callerSite ?? cross), args);
	return Object.assign(cross, {
		at: (site: string, ...args: readonly unknown[]) => invoke(site, args)
	});
};
const refuse = (
	message: unknown,
	at?: {
		readonly field?: string | undefined;
		readonly row?: number | undefined;
		readonly values?: Refusal['values'];
	}
): Effect.Effect<never, Refusal> =>
	Effect.fail(
		new Refusal({ message: String(message), values: at?.values, field: at?.field, row: at?.row })
	);
const RowChange = Schema.Struct({
	before: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
	set: Schema.Record(Schema.String, Schema.Unknown),
	after: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))
});
const decodeRowChanges = Schema.decodeUnknownSync(Schema.Array(RowChange));
const changesOf = (input: unknown) =>
	decodeRowChanges(input).map((change) => ({
		...change,
		changed: (...fields: readonly string[]) => {
			const names =
				fields.length === 0 ? Object.keys({ ...change.before, ...change.after }) : fields;
			return names.some((field) => !equal_json(change.before?.[field], change.after?.[field]));
		}
	}));
/** Builds only the members that this invocation kind admits; the prelude carries no ctx functions. */
const lift = (call: Call, raw: unknown): unknown => {
	if (!Predicate.isObject(raw)) return raw;
	const kind = raw[CTX];
	const cross = (member: string, family: Family = 'engine') => lifted(call, member, family);
	const facility = (member: FacilityMember) => cross(member, 'facility');
	const clock = {
		now: raw['now'],
		today: raw['today'],
		tz: raw['tz'],
		today_in: (zone: string) =>
			DateTime.formatIsoDate(DateTime.makeZonedUnsafe(String(raw['now']), { timeZone: zone }))
	};
	type ScanCursor = {
		readonly lastId: string | null;
		readonly batchIndex: number;
	} & ({ readonly hasAcc: false } | { readonly hasAcc: true; readonly acc: unknown });
	type ScanState = {
		readonly done: Set<string>;
		readonly cursors: Map<string, ScanCursor>;
		readonly results: Map<string, unknown>;
	};
	const restoredScan = (): ScanState => {
		const s = Predicate.isObject(raw['$scan']) ? raw['$scan'] : undefined;
		const done = new Set<string>(
			s !== undefined && isArray(s['done'])
				? s['done'].filter((x): x is string => typeof x === 'string')
				: []
		);
		const cursors = new Map<string, ScanCursor>();
		if (s !== undefined && Predicate.isObject(s['cursors'])) {
			for (const [key, val] of Object.entries(s['cursors'])) {
				if (Predicate.isObject(val) && typeof val['batchIndex'] === 'number') {
					const lastId = typeof val['lastId'] === 'string' ? val['lastId'] : null;
					cursors.set(
						key,
						Object.hasOwn(val, 'acc')
							? { lastId, batchIndex: val['batchIndex'], hasAcc: true, acc: val['acc'] }
							: { lastId, batchIndex: val['batchIndex'], hasAcc: false }
					);
				}
			}
		}
		const results = new Map<string, unknown>(
			s !== undefined && Predicate.isObject(s['results']) ? Object.entries(s['results']) : []
		);
		return { done, cursors, results };
	};
	const scanState = restoredScan();
	let scanCounter = 0;
	const scanKeyOf = (root: string, detail: unknown): Effect.Effect<string> =>
		Effect.try({
			try: () => `${scanCounter++}:${root}:${JSON.stringify(detail)}`,
			catch: (cause) =>
				new Error(`Batched ctx.query.${root} requires JSON-serializable options: ${String(cause)}`)
		}).pipe(Effect.orDie);
	const serializeScanState = () => ({
		done: [...scanState.done],
		cursors: Object.fromEntries(
			[...scanState.cursors.entries()].map(([k, v]) => [
				k,
				{
					lastId: v.lastId,
					batchIndex: v.batchIndex,
					...(v.hasAcc ? { acc: v.acc } : {})
				}
			])
		),
		results: Object.fromEntries(scanState.results)
	});
	const checkpointCross = cross('scan.checkpoint');
	const isGenerator = (value: unknown): value is BodyReturn<unknown> =>
		Predicate.isObject(value) && typeof Reflect.get(value, 'next') === 'function';
	let activeBatch: { readonly salt: string; actSeq: number } | null = null;
	const makeQuery = (member: string, allowBatch: boolean) =>
		by_model((model) => {
			const queryFn = (
				read: unknown,
				onBatch?: (
					rows: readonly unknown[],
					meta: { readonly index: number; readonly last: boolean; readonly acc?: unknown }
				) => unknown,
				opts?: { readonly initial?: unknown }
			): Effect.Effect<unknown, unknown> => {
				// Capture before any tail return so strict-mode engines with proper tail calls (JSC/Bun) keep queryFn on the stack.
				const site = captureSite(queryFn);
				if (onBatch === undefined) return baseQuery.at(site, model, read);
				if (!allowBatch)
					return Effect.die(
						new Error(
							`Batched ctx.query.${model}(read, onBatch) is only available in automations, sync.read, and file.write.`
						)
					);
				if (typeof onBatch !== 'function')
					return Effect.die(
						new Error(`ctx.query.${model}: the second argument must be a batch callback function.`)
					);
				return Effect.gen(function* () {
					if (activeBatch !== null)
						return yield* Effect.die(new Error('Nested batched ctx.query reads are not allowed.'));
					if (!Predicate.isObject(read) || isArray(read))
						return yield* Effect.die(
							new Error(`ctx.query.${model}: a read is { name, where?, … }.`)
						);
					const hasInitial = opts !== undefined && Object.hasOwn(opts, 'initial');
					const rawLimit = typeof read['limit'] === 'number' ? read['limit'] : 250;
					const limit = Math.max(1, Math.min(1_000, Math.floor(rawLimit)));
					const scanKey = yield* scanKeyOf(model, {
						name: read['name'],
						where: read['where'] ?? null
					});
					if (scanState.done.has(scanKey)) {
						return hasInitial ? scanState.results.get(scanKey) : undefined;
					}
					const restored = scanState.cursors.get(scanKey);
					let afterCursor: string | null = restored?.lastId ?? null;
					let batchIndex = restored?.batchIndex ?? 0;
					let acc: unknown = restored?.hasAcc
						? restored.acc
						: hasInitial
							? opts?.initial
							: undefined;
					for (;;) {
						const page = yield* baseQuery.at(site, model, {
							...read,
							order_by: ['id'],
							limit,
							...(afterCursor === null ? {} : { after: afterCursor })
						});
						if (!Predicate.isObject(page) || !isArray(page['rows']))
							return yield* Effect.die(
								new Error(`Batched ctx.query.${model} received a malformed answer.`)
							);
						const rows = page['rows'];
						const nextCursor = typeof page['next'] === 'string' ? page['next'] : null;
						if (rows.length === 0) {
							scanState.done.add(scanKey);
							scanState.cursors.delete(scanKey);
							if (hasInitial) scanState.results.set(scanKey, acc);
							yield* checkpointCross({ checkpoint: serializeScanState() });
							return hasInitial ? acc : undefined;
						}
						const isLast = nextCursor === null || rows.length < limit;
						const meta = hasInitial
							? { index: batchIndex, last: isLast, acc }
							: { index: batchIndex, last: isLast };
						const batchResult = yield* Effect.suspend((): Effect.Effect<unknown, unknown> => {
							activeBatch = { salt: `${scanKey}:${batchIndex}`, actSeq: 0 };
							const produced = onBatch(rows, meta);
							return isGenerator(produced) ? body_effect(() => produced) : Effect.succeed(produced);
						}).pipe(
							Effect.ensuring(
								Effect.sync(() => {
									activeBatch = null;
								})
							)
						);
						if (hasInitial) acc = batchResult;
						batchIndex++;
						afterCursor = nextCursor;
						if (isLast) {
							scanState.done.add(scanKey);
							scanState.cursors.delete(scanKey);
							if (hasInitial) scanState.results.set(scanKey, acc);
						} else {
							scanState.cursors.set(
								scanKey,
								hasInitial
									? { lastId: afterCursor, batchIndex, hasAcc: true, acc }
									: { lastId: afterCursor, batchIndex, hasAcc: false }
							);
						}
						const ck = yield* checkpointCross({ checkpoint: serializeScanState(), more: !isLast });
						if (isLast) return hasInitial ? acc : undefined;
						if (Predicate.isObject(ck) && ck['yield'] === true)
							return yield* Effect.die(new Error('Scan yielded for durable continuation.'));
					}
				});
			};
			const baseQuery = lifted(call, member, 'engine');
			return queryFn;
		});
	const written = writer((acts, options, site) => {
		const act = lifted(call, 'act', 'act', site);
		// a write of a batched read repeats under its batch's own key
		const key =
			options?.key ??
			(activeBatch === null
				? undefined
				: `${String(raw['seed'] ?? '')}:scan:${activeBatch.salt}:${activeBatch.actSeq++}`);
		return key === undefined ? act(acts) : act(acts, { key });
	});
	const allowCallerBatch = kind === 'automation' || kind === 'effect';
	const reads = {
		query: makeQuery('query', allowCallerBatch),
		history: cross('history')
	};
	const writes = {
		...written,
		schedule: cross('schedule'),
		unschedule: cross('unschedule'),
		notify: cross('notify')
	};
	const actor = { actor: raw['actor'], invocation_id: raw['invocation_id'] };
	const policies = isArray(raw['policies'])
		? Object.freeze([...raw['policies']])
		: Object.freeze([]);
	const allowWorkspaceBatch =
		kind === 'syncRead' || (kind === 'syncWrite' && raw['fileExport'] === true);
	const workspace = {
		query: makeQuery('db.query', allowWorkspaceBatch)
	};
	const snapshotWorkspace = {
		query: makeQuery('db.query', false)
	};
	// a sync body's instance: its configuration, `request` through it, and `send` (a conversation driver's message)
	const instance = {
		configuration: raw['configuration'] ?? {},
		request: cross('request', 'facility'),
		send: cross('send', 'facility')
	};
	switch (kind) {
		case 'create':
		case 'update':
		case 'delete':
			return {
				...clock,
				...actor,
				policies,
				admin: raw['admin'] === true,
				approving: raw['approving'] === true,
				refuse,
				...snapshotWorkspace
			};
		case 'syncRead':
			return { ...clock, ...actor, ...workspace, refuse, ...instance };
		case 'syncWrite':
			return {
				...clock,
				...actor,
				...(raw['fileExport'] === true ? workspace : snapshotWorkspace),
				refuse,
				...instance,
				...(raw['fileExport'] === true
					? {
							files: {
								get: cross('files.get', 'facility'),
								image: cross('files.image', 'facility')
							}
						}
					: {})
			};
		case 'parse':
			return {
				...clock,
				...actor,
				...snapshotWorkspace,
				refuse,
				...instance,
				files: { get: cross('files.get', 'facility') }
			};
		// a write grant's check: workspace reads and the three verdicts (decl `PolicyCtx`)
		case 'policy':
			return {
				...clock,
				...actor,
				policies,
				query: snapshotWorkspace.query,
				allow: Verdict.allow,
				refuse,
				approve: Verdict.approve
			};
		// the compiler's own wrapper of a public page: it asks each read the page made, as the wire would carry it
		case 'page':
			return {
				...clock,
				...actor,
				read: (read: { readonly m: string; readonly a: readonly unknown[] }) =>
					cross(read.m)(...read.a)
			};
		case 'tool':
			return {
				...clock,
				...actor,
				...reads,
				...writes,
				refuse,
				policies,
				admin: raw['admin'] === true,
				target: raw['row']
			};
		case 'automation':
		case 'effect':
			return {
				...clock,
				...actor,
				...reads,
				...writes,
				refuse,
				attempt: raw['attempt'],
				// an automation's trigger with its run id (a call has no id) and the member who asked; an effect has neither
				...(Predicate.isObject(raw['run']) && Predicate.isObject(raw['run']['trigger'])
					? {
							trigger: {
								...raw['run']['trigger'],
								...(raw['run']['id'] === undefined ? {} : { id: raw['run']['id'] })
							},
							starter: raw['run']['starter'] ?? null
						}
					: {}),
				send: cross('send'),
				progress: cross('progress'),
				request: cross('request', 'facility'),
				sync_control: cross('sync_control', 'act'),
				logs: { list: cross('logs.list', 'read') },
				web: { read: facility('web.read') },
				files: {
					meta: facility('files.meta'),
					get: facility('files.get'),
					url: facility('files.url'),
					image: facility('files.image'),
					put: facility('files.put')
				},
				convert: {
					document: facility('convert.document'),
					record: facility('convert.record'),
					ingest: facility('convert.ingest')
				},
				browser: {
					navigate: facility('browser.navigate'),
					snapshot: facility('browser.snapshot'),
					act: facility('browser.act'),
					evaluate: facility('browser.evaluate'),
					download: facility('browser.download'),
					close: facility('browser.close')
				},
				ai: {
					sys_1: { decide: facility('ai.sys_1.decide') },
					sys_2: { infer: facility('ai.sys_2.infer'), task: facility('ai.sys_2.task') },
					embed: facility('ai.embed')
				},
				geo: { search: facility('geo.search'), reverse: facility('geo.reverse') }
			};
		case 'integration':
			return { configuration: instance.configuration, request: instance.request };
		// a definition's webhook handler: reads and acts as the webhook's policies
		case 'webhook':
			return {
				...clock,
				...actor,
				...reads,
				...written,
				refuse,
				instance: raw['instance'],
				configuration: instance.configuration
			};
		default:
			throw new TypeError(`Unknown guest context kind: ${String(kind)}`);
	}
};

/** A yield is a microtask, never the prelude's zero-delay timer (each of which is a `take()` round trip). */
const scheduler = new Scheduler.MixedScheduler('sync');
/** Check foreign JavaScript producers without replacing Effect's iterator, failure or cancellation machinery. */
const body_effect = <O>(body: () => BodyReturn<O>): Effect.Effect<O, BodyError> =>
	Effect.gen(function* () {
		const iterator = body();
		const candidate: unknown = iterator;
		if (!Predicate.isObject(candidate) || typeof candidate['next'] !== 'function')
			return yield* Effect.die(
				new TypeError('a declaration body must return a generator iterator')
			);
		let step = iterator.next();
		for (;;) {
			const result: unknown = step;
			if (
				!Predicate.isObject(result) ||
				typeof result['done'] !== 'boolean' ||
				!('value' in result)
			)
				return yield* Effect.die(
					new TypeError('a declaration body returned an invalid iterator result')
				);
			if (step.done) return step.value;
			const effect = step.value;
			const yielded: unknown = effect;
			if (!Effect.isEffect(yielded))
				return yield* Effect.die(
					new TypeError(
						'a declaration body must yield Effects; use yield* for effectful operations'
					)
				);
			step = iterator.next(yield* effect);
		}
	});
/** The one edge per invocation: one `runPromiseExit`, the body's output or its `finalOf` as the prelude's answer. */
export const runBody = <O>(body: () => BodyReturn<O>): Promise<O> => {
	const secrets: unknown = Reflect.get(globalThis, SECRETS);
	return Effect.runPromiseExit(
		body_effect(body).pipe(
			Effect.provideService(
				ConfigProvider.ConfigProvider,
				ConfigProvider.fromUnknown(secrets ?? {})
			)
		),
		{ scheduler }
	).then((exit) => {
		if (Exit.isSuccess(exit)) return exit.value;
		return import('./guest-failure.ts').then(({ finalOf }) => {
			throw finalOf(exit.cause);
		});
	});
};

/** Raw invocation arguments are prepared only at the prelude's unknown module boundary. */
const prepare_args = (args: readonly unknown[], at: number): readonly unknown[] => {
	const hook: unknown = Reflect.get(globalThis, CALL);
	const call: Call = (...args) => {
		if (typeof hook !== 'function') return outside(...args);
		const answer: unknown = hook(...args);
		return Promise.resolve(answer);
	};
	const ctx = args[at];
	const kind = Predicate.isObject(ctx) ? ctx[CTX] : undefined;
	const changes = ['create', 'update', 'delete', 'effect', 'policy'].includes(String(kind))
		? changesOf(args[0])
		: undefined;
	const fileEmit = lifted(call, 'file.emit', 'read');
	const fileExport =
		kind === 'syncWrite' &&
		Predicate.isObject(ctx) &&
		ctx['fileExport'] === true &&
		Predicate.isObject(args[0])
			? {
					...args[0],
					emit: (rows: readonly unknown[]) => fileEmit({ rows }).pipe(Effect.asVoid)
				}
			: undefined;
	return args.map((arg, i) =>
		i === at
			? lift(call, arg)
			: i === 0 && changes !== undefined
				? changes
				: i === 0 && fileExport !== undefined
					? fileExport
					: arg
	);
};
/** The generator tag supplies the authoring diagnostic; the typed producer and body_effect own execution proof. */
const described_body = <A extends readonly unknown[], W>(
	body: GeneratorBody<A>,
	wrapped: AttachedBody<A, W>,
	at: number
): AttachedBody<A, W> => {
	if (Object.prototype.toString.call(body) !== '[object GeneratorFunction]')
		throw new Error(
			`a ctx-bearing body must be a generator function, function* (…): ${String(body).slice(0, 120)}`
		);
	Object.defineProperty(wrapped, 'name', { value: body.name });
	Object.defineProperty(wrapped, Symbol.for('norbital.fuselage.prepare'), {
		value: (args: readonly unknown[]) => prepare_args(args, at)
	});
	return Object.defineProperty(wrapped, Symbol.for('norbital.fuselage.generator'), { value: body });
};
/** A typed producer runs with its original tuple and returns its exact result. */
const wrap = <A extends readonly unknown[], O>(
	body: GeneratorBody<A, O>,
	at: number
): AttachedBody<A, O> => described_body(body, (...args: A) => runBody(() => body(...args)), at);

/** Policy values have their own typed native boundary rather than claiming the authored result is unchanged. */
const wrap_verdict = <A extends readonly unknown[]>(
	body: GeneratorBody<A, Verdict>,
	at: number
): AttachedBody<A, VerdictData> =>
	described_body(
		body,
		(...args: A) =>
			// A policy refusal is one arm's refusal. Other admitting arms still get their verdict.
			runBody(function* () {
				return yield* body_effect(() => body(...args)).pipe(
					Effect.map(Verdict.dataOf),
					Effect.catchIf(
						(error): error is Refusal => error instanceof Refusal,
						({ message, values, field, row }) =>
							Effect.succeed({
								kind: 'refuse' as const,
								message,
								...(values === undefined ? {} : { values }),
								at: {
									...(field === undefined ? {} : { field }),
									...(row === undefined ? {} : { row })
								}
							})
					)
				);
			}),
		at
	);
/** Wires the edge into attach: a bundle that carries it calls this before any of its bodies attach. */
export const install = (): void => {
	attached.wrap = wrap;
	attached.verdict = wrap_verdict;
};
