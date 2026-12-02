// Integration instances: the definitions an instance names, its row as the engine acts for it, the native
// `sys_integration` transform, an instance's live request (`ctx.request`, paced by the definition's `rate` and a `429`'s
// `Retry-After`) and the body runner sync bodies and the `test` body share. The transform reads the manifest's definitions and envoys, which no guest transform sees: the model's
// allowlists fix `integration` and `owner` at create; this keeps the rest true of the definition — a known definition,
// an owner only where its driver syncs personal accounts, an envoy only on a workspace instance of a conversation
// definition and a configuration that decodes with its defaults filled. Accounts remain runtime records. A host's operator
// observes, configures and restores an instance on its branch, outside any generation (`instance_admin` and after); the
// serving generations on the branch's epoch hear each change as they hear their own commits.
import { Clock, DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { type Captured, CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { EPOCH } from './outbound.ts';
import { Drivers } from '../ports.ts';
import { Manifest, Reads, Live, Wake, type Bridge } from '../services.ts';
import type { GuestShape } from '../services.ts';
import { prepareSend, sendPiece } from '../conversations/outbound.ts';
import { stableId } from '../conversations/store.ts';
import { parse_rate } from '../access/rate.ts';
import { type DatabaseRequest, ImportStart, InstanceState, Port } from '@norbital-ai/host-api';
import { KindSchema } from '@norbital-ai/store/kind';
import type { EngineManifest } from '../manifest.ts';
import type { Json } from '../../decl/values.ts';
import {
	allows_personal,
	allows_workspace,
	configuration_defaults,
	driver_name,
	driver_of,
	type DriverContract,
	type IntegrationSpec
} from '../../decl/runtime/integration.ts';
import { SYSTEM } from '../../system/index.ts';
import {
	LIMITS,
	cross_failure,
	type Bindings,
	type CrossAnswer,
	type EngineActor,
	type InputPath,
	type InvocationKind,
	type Outcome,
	type RowData
} from '../contracts.ts';
import { type EngineError } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { decodeInput } from '../callables/decode.ts';
import { enqueue, next_due, queue_events, triggers_of } from '../runs/queue.ts';
import type { Item } from '../write/flatten.ts';
import { Chain } from '../write/sql.ts';
import { validate_database_request, validate_database_result } from './database.ts';
import type { Credentials } from './credentials.ts';
import { decodeClassifierConfigStrict, decodeListeningScopeStrict } from './scope.ts';

/** A definition by name: the workspace's, else one of fuselage's conversation definitions. */
export const definitionOf = (m: EngineManifest, name: string): IntegrationSpec | undefined =>
	Object.hasOwn(m.integrations, name)
		? m.integrations[name]
		: Object.hasOwn(SYSTEM.integrations, name)
			? SYSTEM.integrations[name]
			: undefined;
/** The conversation a definition's driver carries, with the handle its senders are matched by. */
export const conversationOf = (
	def: IntegrationSpec
): DriverContract['conversation'] => driver_of(def).conversation;
/** Whether a definition carries a conversation. */
export const conversational = (def: IntegrationSpec): boolean => conversationOf(def) !== undefined;

type Refused = Extract<Outcome, { kind: 'refused' }>;
const refuse = (path: InputPath, field: string, message: string): Refused => {
	const row = path.find((p) => typeof p === 'number');
	return {
		kind: 'refused',
		code: 'refused',
		rule: 'sys_integration.transform',
		message,
		field,
		...(typeof row === 'number' ? { row } : {})
	};
};

/** A configuration as every instance stores it, a seeded one too: decoded against the definition's fields, their defaults filled. */
export function decodeConfiguration(
	def: IntegrationSpec,
	value: Json
): { value: Json } | { problem: string } {
	const d = decodeInput(def.configuration, value);
	if (d.problems.length > 0)
		return {
			problem: `The configuration is invalid: ${d.problems.map((p) => `${p.path} ${p.message}`).join('; ')}.`
		};
	// a null is absent unless the field is optional, so its default fills it as it fills a missing one
	const given = Object.entries(Predicate.isObject(value) ? value : {}).filter(
		([k, v]) => v !== null || def.configuration?.[k]?.optional === true
	);
	return { value: { ...configuration_defaults(def), ...Object.fromEntries(given) } };
}

/** The batch's rows as they will be written, or the first refusal. `stored` is an updated or deleted row's pre-image. */
export function instanceTransform(
	m: EngineManifest,
	items: readonly Item[],
	stored: (id: string) => RowData | undefined
): readonly Item[] | Refused {
	const out: Item[] = [];
	for (const it of items) {
		const c = it.change;
		if (c.model !== 'sys_integration') {
			out.push(it);
			continue;
		}
		if (c.op === 'delete') {
			out.push(it);
			continue;
		}
		const values = c.op === 'update' ? c.set : c.values;
		const pre = c.op === 'update' ? stored(c.id) : undefined;
		const name = String(pre?.['integration'] ?? values['integration']);
		const def = definitionOf(m, name);
		if (def === undefined)
			return refuse(c.path, 'integration', `No integration '${name}' is defined.`);
		const owner = pre === undefined ? (values['owner'] ?? null) : (pre['owner'] ?? null);
		if (pre === undefined && owner !== null && !allows_personal(def))
			return refuse(c.path, 'owner', `'${name}' cannot be connected as a personal account.`);
		if (pre === undefined && owner === null && !allows_workspace(def))
			return refuse(c.path, 'owner', `'${name}' is a personal-only integration and requires an owner.`);
		const start = values['import_start'];
		if (start !== undefined && start !== null) {
			const decoded = Schema.decodeUnknownOption(ImportStart)(start);
			if (Option.isNone(decoded))
				return refuse(c.path, 'import_start', 'Choose a valid import start.');
			if (decoded.value.kind === 'since') {
				const at = Date.parse(decoded.value.at),
					zone = decoded.value.zone;
				// a zone the runtime does not know has no named zone
				if (
					!Number.isFinite(at) ||
					Option.isNone(DateTime.zoneMakeNamed(zone))
				)
					return refuse(
						c.path,
						'import_start',
						'Choose a valid import instant and IANA time zone.'
					);
			}
		}
		let normalizedListen: Json | undefined;
		if (values['listen'] !== undefined) {
			if (values['listen'] !== null && !conversational(def))
				return refuse(
					c.path,
					'listen',
					`A listening scope applies only to a conversation integration; '${name}' is not one.`
				);
			const checked = decodeListeningScopeStrict(values['listen']);
			if ('problem' in checked) return refuse(c.path, 'listen', checked.problem);
			normalizedListen = checked.value;
		}
		let normalizedClassifier: Json | undefined;
		if (values['classifier'] !== undefined) {
			if (values['classifier'] !== null && !conversational(def))
				return refuse(
					c.path,
					'classifier',
					`Classifier settings apply only to a conversation integration; '${name}' is not one.`
				);
			const checked = decodeClassifierConfigStrict(values['classifier']);
			if ('problem' in checked) return refuse(c.path, 'classifier', checked.problem);
			normalizedClassifier = checked.value;
		}
		const hasConfig = !(values['configuration'] === undefined && pre !== undefined);
		let normalizedConfig: Json | undefined;
		if (hasConfig) {
			const decoded = decodeConfiguration(def, values['configuration'] ?? {});
			if ('problem' in decoded) return refuse(c.path, 'configuration', decoded.problem);
			normalizedConfig = decoded.value;
		}
		if (!hasConfig && normalizedListen === undefined && normalizedClassifier === undefined) {
			out.push(it);
			continue;
		}
		const patch: RowData = {
			...(normalizedConfig === undefined ? {} : { configuration: normalizedConfig }),
			...(normalizedListen === undefined ? {} : { listen: normalizedListen }),
			...(normalizedClassifier === undefined ? {} : { classifier: normalizedClassifier })
		};
		out.push({
			...it,
			change:
				c.op === 'update'
					? { ...c, set: { ...c.set, ...patch } }
					: { ...c, values: { ...c.values, ...patch } }
		});
	}
	return out;
}

/** Validates `sys_envoy_channel` creates and updates: active envoy, workspace conversation channel, and valid scope. */
export function envoyChannelTransform(
	m: EngineManifest,
	items: readonly Item[],
	envoys: ReadonlySet<string>,
	instances: ReadonlyMap<string, { readonly integration: string; readonly owner: string | null }>
): readonly Item[] | Refused {
	const out: Item[] = [];
	for (const it of items) {
		const c = it.change;
		if (c.model !== 'sys_envoy_channel' || c.op === 'delete') {
			out.push(it);
			continue;
		}
		const values = c.op === 'update' ? c.set : c.values;
		if (c.op !== 'update') {
			const envoy = values['envoy'];
			if (typeof envoy !== 'string' || !envoys.has(envoy))
				return refuse(c.path, 'envoy', `No active envoy '${String(envoy ?? '')}' exists.`);
			const integration = values['integration'];
			const inst = typeof integration === 'string' ? instances.get(integration) : undefined;
			if (inst === undefined)
				return refuse(c.path, 'integration', `No integration instance '${String(integration ?? '')}' exists.`);
			if (inst.owner !== null)
				return refuse(c.path, 'integration', 'A personal instance takes no envoy.');
			const def = definitionOf(m, inst.integration);
			if (def === undefined || !conversational(def))
				return refuse(
					c.path,
					'integration',
					`An envoy answers only on a conversation integration; '${inst.integration}' is not one.`
				);
		}
		if (values['scope'] !== undefined) {
			const checked = decodeListeningScopeStrict(values['scope']);
			if ('problem' in checked) return refuse(c.path, 'scope', checked.problem);
			out.push({
				...it,
				change:
					c.op === 'update'
						? { ...c, set: { ...c.set, scope: checked.value } }
						: { ...c, values: { ...c.values, scope: checked.value } }
			});
			continue;
		}
		out.push(it);
	}
	return out;
}

export type Instance = {
	id: string;
	integration: string;
	definition: IntegrationSpec;
	owner: string | null;
	active: boolean;
	configuration: Json;
	status: Json;
};
const InstanceSchema = Schema.Struct({
	id: Schema.String,
	integration: Schema.String,
	owner: Schema.NullOr(Schema.String),
	active: Schema.Boolean,
	configuration: Schema.Json,
	status: Schema.Json
});
export const instancesOf = (
	manifest: EngineManifest,
	db: Pick<TenantDbShape, 'rows'>,
	where: { ids: readonly string[] } | { integration: string }
) =>
	db
		.rows(InstanceSchema, {
			text: `SELECT id, integration, owner, active, configuration, status FROM sys_integration WHERE ${'ids' in where ? 'id IN (SELECT jsonb_array_elements_text($1::jsonb))' : 'integration = $1'} ORDER BY id`,
			params: ['ids' in where ? JSON.stringify(where.ids) : where.integration]
		})
		.pipe(
			Effect.map((rows) =>
				rows.flatMap((row): Instance[] => {
					const definition = definitionOf(manifest, row.integration);
					return definition === undefined ? [] : [{ ...row, definition }];
				})
			)
		);

const missing = (instance: string) =>
	FuselageError.make('not_found', 'facility', `no integration instance '${instance}'`);
/** An instance as an operator observes it: never its account, pairing or credential values. */
const ADMIN = `active, coalesce((SELECT array_agg(ec.envoy::text ORDER BY ec.envoy) FROM sys_envoy_channel ec WHERE ec.integration = sys_integration.id AND ec.active), ARRAY[]::text[]) AS envoys, status ->> 'state' AS state, EXISTS (SELECT 1 FROM fus_credential c WHERE c.instance = sys_integration.id) AS stored, revision`;
const Admin = Schema.Struct({
	active: Schema.Boolean,
	envoys: Schema.Array(Schema.String),
	state: Schema.NullOr(InstanceState).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
	stored: Schema.Boolean,
	revision: Schema.Number
});
/**
 * Where a branch change's captured images go: the serving generations on the environment epoch its statement
 * read, whose live lanes route them as their own commits.
 */
export type BranchPublication = (epoch: string, captured: readonly Captured[]) => void;
const branchCommit = <A extends typeof CapturedResult.Type & { readonly epoch: string }>(
	db: TenantDbShape,
	publish: BranchPublication,
	c: Chain,
	schema: Schema.Decoder<A>,
	select = ''
) =>
	// the branch serves no page of its own ('bootstrap'): its images go to the generations on its epoch
	nativeCommit(db.write, 'bootstrap', c, schema, `${EPOCH} AS epoch${select === '' ? '' : `, ${select}`}`).pipe(
		Effect.tap((answer) => Effect.sync(() => publish(answer.epoch, answer.captured)))
	);
/** `WorkspaceBranch.integrations.status`. */
export const instance_admin = Effect.fn('Integrations.instance_admin')(function* (
	db: TenantDbShape,
	instance: string
) {
	const found = yield* db.one(Admin, {
		text: `SELECT ${ADMIN} FROM sys_integration WHERE id = $1`,
		params: [instance]
	});
	if (Option.isNone(found)) return yield* missing(instance);
	return { instance, ...found.value };
});
/**
 * `WorkspaceBranch.integrations.configure`: one statement fenced by `revision` that pauses or resumes an instance.
 */
export const configure_instance = Effect.fn('Integrations.configure_instance')(function* (
	db: TenantDbShape,
	_m: EngineManifest,
	instance: string,
	change: { readonly active: boolean; readonly revision: number },
	publish: BranchPublication
) {
	const c = new Chain();
	const moved = capturePiece(
		c,
		'moved',
		'sys_integration',
		`UPDATE sys_integration SET active = ${c.p(change.active)}, revision = revision + 1
			WHERE id = ${c.p(instance)} AND revision = ${c.p(change.revision)}`,
		{ returning: ADMIN }
	);
	const { admin } = yield* branchCommit(
		db,
		publish,
		c,
		Schema.Struct({ ...CapturedResult.fields, epoch: Schema.String, admin: Schema.NullOr(Admin) }),
		`(SELECT to_jsonb(x) - '__fuselage_capture' FROM ${moved} x) AS admin`
	);
	if (admin !== null) return { instance, ...admin };
	const held = yield* db.one(Schema.Struct({ revision: Schema.Number }), {
		text: 'SELECT revision FROM sys_integration WHERE id = $1',
		params: [instance]
	});
	if (Option.isNone(held)) return yield* missing(instance);
	return yield* FuselageError.make(
		'conflict',
		'commit',
		`'${instance}' changed since revision ${change.revision}: read its status again`
	);
});
/**
 * `WorkspaceBranch.integrations.restore`: paused first, so a failed or interrupted restore never activates a copied
 * identity; every sealed value replaced under a rotated epoch, which fences any earlier link; then `active`, `unpaired`
 * until its own link opens. Key work runs before each statement. A failure names no value.
 */
export const restore_instance = Effect.fn('Integrations.restore_instance')(
	function* (
		db: TenantDbShape,
		sealed: Credentials,
		instance: string,
		values: { readonly [name: string]: Json },
		active: boolean,
		publish: BranchPublication
	) {
		const pause = new Chain();
		const paused = capturePiece(
			pause,
			'paused',
			'sys_integration',
			`UPDATE sys_integration SET active = false, revision = revision + 1 WHERE id = ${pause.p(instance)}`
		);
		const { n } = yield* branchCommit(
			db,
			publish,
			pause,
			Schema.Struct({ ...CapturedResult.fields, epoch: Schema.String, n: Schema.Number }),
			`(SELECT count(*) FROM ${paused})::int AS n`
		);
		if (n === 0) return yield* missing(instance);
		const saved = yield* sealed.open(instance);
		const changes = new Map<string, Json | null>(
			Array.from(saved.values.keys(), (name): [string, null] => [name, null])
		);
		for (const [name, value] of Object.entries(values)) changes.set(name, value);
		yield* sealed.write(instance, saved.epoch, changes, true);
		const done = new Chain();
		capturePiece(
			done,
			'restored',
			'sys_integration',
			`UPDATE sys_integration SET active = ${done.p(active)}, status = '{"state":"unpaired","account":null}'::jsonb, revision = revision + 1 WHERE id = ${done.p(instance)}`
		);
		yield* branchCommit(db, publish, done, Schema.Struct({ ...CapturedResult.fields, epoch: Schema.String }));
	},
	Effect.catchTag('Fenced', () =>
		Effect.fail(FuselageError.make('conflict', 'facility', 'the integration changed during credential restore'))
	)
);

export const writeStatus = (instance: string, patch: { readonly [key: string]: Json }) =>
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			db = yield* TenantDb,
			live = yield* Live,
			wake = yield* Wake;
		const c = new Chain(),
			at = new Date(yield* Clock.currentTimeMillis).toISOString(),
			p = c.p(patch),
			merged = `coalesce(i.status, '{}'::jsonb) || ${p}::jsonb`;
		const since = `CASE WHEN ${p}::jsonb -> 'state' IS NOT NULL AND i.status -> 'state' IS DISTINCT FROM ${p}::jsonb -> 'state' THEN jsonb_build_object('since', ${c.p(at)}::text) ELSE '{}'::jsonb END`;
		capturePiece(c,
			'status',
			'sys_integration',
			`UPDATE sys_integration i SET status = ${merged} || ${since}, revision = i.revision + 1 WHERE i.id = ${c.p(instance)} AND ${merged} IS DISTINCT FROM coalesce(i.status, '{}'::jsonb)`
		);
		// a status that changed is a `sys_integration` update to its listeners, so a notice needs no sweep
		const listening = triggers_of(manifest).writes.filter((w) => w.model === 'sys_integration');
		if (listening.length > 0)
			queue_events(c, listening, `${c.p(at)}::timestamptz`, `(SELECT 'sys_integration'::text AS c, id, 'update'::text AS op FROM status)`, 0);
		if (patch.state === 'connected')
			enqueue(
				c,
				[{ automation: 'sync.deliver', input: {}, due_at: at, cause: 'schedule', depth: 0 }],
				{
					when: `EXISTS (SELECT 1 FROM status x JOIN sys_outbox o ON o.instance = x.id WHERE o.status IN ('queued', 'sending'))`
				}
			);
		const answer = yield* nativeCommit(db.write, live.publish, c,
			Schema.Struct({
				...CapturedResult.fields,
				next_due: Schema.NullOr(Schema.String)
			}),
			`(${next_due(c)})::text AS next_due`
		);
		if (answer.next_due !== null) yield* wake.at(answer.next_due);
	});
const HttpOp = Schema.Struct({
	method: Schema.Literals(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
	path: Schema.String,
	query: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
	),
	headers: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
	),
	body: Schema.optionalKey(Schema.Json),
	output: Schema.optionalKey(KindSchema)
});
const HttpResponse = Schema.Struct({
	status: Schema.Number,
	body: Schema.optionalKey(Schema.Json),
	/** A `429`'s or `503`'s `Retry-After`, in seconds (a host's http driver). */
	retryAfter: Schema.optionalKey(Schema.Number)
});
type RequestConfig = {
	manifest: EngineManifest;
	db: TenantDbShape;
	links: Drivers['Service'];
};
/** When an instance's next request may start (its `rate`), and until when its provider asked us to wait (`Retry-After`). */
type Pace = { next: number; blocked: number };
// ponytail: in-process per tenant database (the cell owns the tenant); a cross-cell budget would need a shared window
const paces = new WeakMap<TenantDbShape, Map<string, Pace>>();
const paceOf = (db: TenantDbShape, instance: string): Pace => {
	let all = paces.get(db);
	if (all === undefined) paces.set(db, (all = new Map()));
	let p = all.get(instance);
	if (p === undefined) all.set(instance, (p = { next: 0, blocked: 0 }));
	return p;
};
/** The milliseconds a definition's `rate` (`'10/s'`, `'600/min'`, `'5/10s'`) leaves between two requests. */
const spacing = (rate: IntegrationSpec['rate']): number => {
	if (rate === undefined) return 0;
	const { limit, windowMs } = parse_rate(rate);
	return windowMs / limit;
};
/** Until when an instance's provider asked (`Retry-After`) that nothing be sent to it; 0 when it did not. */
export const retryAfterOf = (db: TenantDbShape, instance: string): number =>
	paces.get(db)?.get(instance)?.blocked ?? 0;
export const instanceRequest = (
	cfg: RequestConfig,
	to: string,
	op: Json,
	known?: Effect.Effect<Instance | undefined, EngineError>,
	/** A sync write's `Idempotency-Key`, set on every http request it makes. */
	key?: string,
	fence?: Effect.Effect<void, EngineError>
): Effect.Effect<CrossAnswer, EngineError> =>
	Effect.gen(function* (): Effect.fn.Return<CrossAnswer, EngineError> {
		const instance = yield* known ??
			instancesOf(cfg.manifest, cfg.db, { ids: [to] }).pipe(Effect.map(([first]) => first));
		if (instance === undefined) return cross_failure('invalid_input', `No integration instance '${to}'.`);
		const driver = driver_of(instance.definition),
			kind = driver.request ?? driver.call;
		if (kind === undefined)
			return cross_failure(
				'invalid_input',
				`'${to}' is a ${driver_name(instance.definition)} instance; it takes no request.`
			);
		// a member's own account answers only its definition's bodies (they pass `known`), never an automation
		if (instance.owner !== null && known === undefined)
			return cross_failure(
				'invalid_input',
				`'${to}' is a member's own account; only its integration calls it.`
			);
		if (!instance.active)
			return {
				ok: false,
				error: { kind: 'unavailable', facility: `request ${to}`, reason: `'${to}' is paused` }
			};
		const decode: Effect.Effect<DatabaseRequest | typeof HttpOp.Type, FuselageError> =
			kind === 'database'
				? validate_database_request(op)
				: Schema.decodeUnknownEffect(HttpOp)(op, { errors: 'all', onExcessProperty: 'error' }).pipe(
						Effect.mapError(() =>
							FuselageError.make(
								'invalid_input',
								'admission',
								'An http request is { method, path, query?, headers?, body?, output }.'
							)
						)
					);
		const wire = yield* decode.pipe(Effect.catch((error) => Effect.succeed(error)));
		if (wire instanceof FuselageError) return cross_failure(wire.code, wire.message);
		const { output, ...plain } = 'output' in wire ? wire : { ...wire, output: undefined };
		const http =
			key === undefined || !('method' in plain)
				? plain
				: {
						...plain,
						headers: {
							...Object.fromEntries(
								Object.entries(plain.headers ?? {}).filter(
									([h]) => h.toLowerCase() !== 'idempotency-key'
								)
							),
							'idempotency-key': key
						}
					};
		// every request waits its turn under the definition's `rate`, and after a provider's `Retry-After`
		const pace = paceOf(cfg.db, to),
			rate = cfg.links.unpaced === true ? undefined : instance.definition.rate,
			now = yield* Clock.currentTimeMillis;
		let start = Math.max(now, pace.next, pace.blocked);
		pace.next = start + spacing(rate);
		for (;;) {
			const current = yield* Clock.currentTimeMillis;
			if (pace.blocked > start) {
				start = Math.max(pace.blocked, pace.next);
				pace.next = start + spacing(rate);
			}
			if (start <= current) break;
			yield* Effect.sleep(start - current);
		}
		if (fence !== undefined) yield* fence;
		const got = yield* cfg.links
			.request(to, http)
			.pipe(
				Port.call(
					`request ${to}`,
					kind === 'database' ? LIMITS.callMs.database : LIMITS.callMs.http
				),
				Effect.result
			);
		if (got._tag === 'Failure') {
			const error = got.failure;
			if (error._tag === 'Fenced') return cross_failure('fenced', error.message);
			return {
				ok: false,
				error:
					error._tag === 'Unavailable'
						? { kind: 'unavailable', facility: `request ${to}`, reason: error.reason }
						: {
								kind: error.kind,
								message: kind === 'database' ? 'Database request failed.' : error.message
							}
			};
		}
		if (kind === 'database')
			return yield* validate_database_result(
				got.success,
				Predicate.isObject(op) && typeof op['max_rows'] === 'number' ? op['max_rows'] : undefined
			).pipe(
				Effect.map((value) => ({ ok: true, value }) satisfies CrossAnswer),
				Effect.catch((error) =>
					Effect.succeed({
						ok: false,
						error: { kind: 'upstream', message: error.message }
					} satisfies CrossAnswer)
				)
			);
		const res = yield* Schema.decodeUnknownEffect(HttpResponse)(got.success).pipe(
			Effect.mapError(() =>
				FuselageError.make(
					'upstream',
					'facility',
					'The request answered an invalid response: a driver answers { status, body }.'
				)
			)
		);
		if ((res.status === 429 || res.status === 503) && res.retryAfter !== undefined)
			pace.blocked = Math.max(
				pace.blocked,
				(yield* Clock.currentTimeMillis) + res.retryAfter * 1000
			);
		if (res.status === 429)
			return {
				ok: false,
				error: { kind: 'rate_limited', message: `'${to}' is rate limited`, status: res.status }
			};
		if (res.status < 200 || res.status >= 300)
			return {
				ok: false,
				error: {
					kind:
						res.status >= 400 && res.status < 500 && res.status !== 408 ? 'invalid' : 'upstream',
					message: `'${to}' answered ${res.status}${typeof res.body === 'string' && res.body !== '' ? `: ${res.body.slice(0, 200)}` : ''}`,
					status: res.status
				}
			};
		if (output !== undefined) {
			const decoded = decodeInput({ value: output }, { value: res.body ?? null });
			if (decoded.problems.length > 0)
				return {
					ok: false,
					error: {
						kind: 'upstream',
						message: `'${to}' answered a body that is not the output: ${decoded.problems.map((problem) => `${problem.path} ${problem.message}`).join('; ')}`
					}
				};
		}
		return { ok: true, value: res.body ?? null };
	});
type BodyConfig = RequestConfig & {
	guest: GuestShape;
	live: Live['Service'];
	read: Reads['Service']['run'];
	bindings: () => Effect.Effect<Bindings>;
	crypto: SecureRandom.SecureRandom['Service'];
	/** The engine's wake: a message a sync write sent is queued for delivery at `at`. */
	announce: (at: string) => Effect.Effect<void>;
};
/**
 * One sync body (`syncRead`, `syncWrite`, target `'<model>.<sync>'`) or a definition's `test` (`integration`) in the guest,
 * for `instance`: workspace reads, `request` through the instance (`key` its `Idempotency-Key`) and, for a conversation
 * definition, `send` through it (a retried write with the same `key` queues the same message once).
 */
export const integrationBody = (
	cfg: BodyConfig,
	options: {
		id: string;
		actor: EngineActor;
		kind: InvocationKind;
		target: string;
		args: readonly Json[];
		instance: string;
		key?: string;
		configuration: Json;
		/** Recheck a sync delivery's claim after pacing and before every external operation. */
		fence?: Effect.Effect<void, EngineError>;
		/** The instance as the caller just read it: its requests check it instead of reading it again. */
		held?: Instance;
		/** Restored durable stream checkpoint state for `syncRead`. */
		streamState?: Json;
		/** Handles `stream.flush` crossings from `ctx.stream` / `ctx.paginate` / `ctx.from` in `syncRead`. */
		onStreamFlush?: (call: {
			readonly rows: readonly Json[];
			readonly checkpoint?: Json | undefined;
			readonly snapshot?: 'begin' | undefined;
			readonly done?: boolean | undefined;
		}) => Effect.Effect<{ readonly yield: boolean }, EngineError>;
	}
) =>
	Effect.gen(function* () {
		const bindings = yield* cfg.bindings();
		const known =
			options.held !== undefined
				? Effect.succeed<Instance | undefined>(options.held)
				: instancesOf(cfg.manifest, cfg.db, { ids: [options.instance] }).pipe(
						Effect.map(([first]) => first)
					);
		let sends = 0;
		const send = (message: Json) =>
			Effect.gen(function* (): Effect.fn.Return<CrossAnswer, EngineError> {
				const prepared = yield* prepareSend(
					cfg.manifest,
					cfg.db,
					options.instance,
					message,
					cfg.crypto
				);
				if ('error' in prepared) return cross_failure('invalid_input', prepared.error);
				const id = stableId('sync.send', options.key ?? options.id, String(sends++)),
					c = new Chain();
				sendPiece(
					c,
					{ ...prepared, id, ...(options.key === undefined ? {} : { syncWrite: options.key }) },
					bindings.now
				);
				if (options.fence !== undefined) yield* options.fence;
				yield* nativeCommit(cfg.db.write, cfg.live.publish, c, CapturedResult);
				yield* cfg.announce(bindings.now);
				return { ok: true, value: id };
			});
		const bridge: Bridge = {
			cross: (calls) =>
				Effect.gen(function* () {
					const reads = calls.flatMap((call) => (call._tag === 'read' ? [call.read] : []));
					const answers =
						reads.length === 0
							? []
							: yield* cfg.read(reads, { as: 'workspace' }, bindings).pipe(
									Effect.map((values) => values.map((value): CrossAnswer => ({ ok: true, value }))),
									Effect.catch((error) =>
										Effect.succeed(
											reads.map(() =>
												cross_failure(error._tag === 'FuselageError' ? error.code : 'internal', error.message)
											)
										)
									)
								);
					let index = 0;
					return yield* Effect.forEach(
						calls,
						(call): Effect.Effect<CrossAnswer> => {
							if (call._tag === 'read')
								return Effect.succeed(
												answers[index++] ?? cross_failure('internal', 'the read returned no answer')
								);
							const done =
								call._tag === 'request' && call.to === null
									? instanceRequest(
											cfg,
											options.instance,
											call.operation,
											known,
											options.key,
											options.fence
										)
									: call._tag === 'send' && options.kind === 'syncWrite'
										? send(call.message)
										: call._tag === 'stream.flush' &&
											  options.kind === 'syncRead' &&
											  options.onStreamFlush !== undefined
											? options.onStreamFlush(call).pipe(
													Effect.map((value): CrossAnswer => ({ ok: true, value }))
												)
											: undefined;
							return done === undefined
								? Effect.succeed(
												cross_failure('unsupported', `an integration body cannot ${call._tag} here`)
									)
								: done.pipe(
										Effect.catch((error) =>
											Effect.succeed(
												cross_failure(error._tag === 'FuselageError' ? error.code : 'internal', error.message)
											)
										)
									);
						},
						// a write's sends keep their order (their ids are numbered)
						{ concurrency: options.kind === 'syncWrite' ? 1 : 'unbounded' }
					);
				})
		};
		const result = yield* cfg.guest.invoke(
			{
				id: options.id,
				kind: options.kind,
				target: options.target,
				input: options.kind === 'integration' ? [...options.args] : (options.args[0] ?? null),
				ctx: {
					actor: options.actor,
					now: bindings.now,
					today: bindings.today,
					tz: bindings.tz,
					seed: options.id,
					instance: options.instance,
					...(options.key === undefined ? {} : { key: options.key }),
					...(options.streamState === undefined ? {} : { $stream: options.streamState }),
					configuration: options.configuration
				},
				budget: {
					crossings: options.kind === 'syncRead' ? LIMITS.crossings.syncRead : LIMITS.crossings.sync,
					readBytes: LIMITS.readBytes
				}
			},
			bridge
		);
		if (result.kind === 'ok') return result.output;
		return yield* Effect.fail(
			result.kind === 'failed' ? result.error : FuselageError.make('refused', 'guest', result.message)
		);
	});
