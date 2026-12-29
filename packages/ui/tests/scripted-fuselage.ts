import { Context, Effect, Layer, ManagedRuntime, Option, Schema } from 'effect';
import type { Value } from '@norbital-ai/store/kind';
import {
	create_fuselage,
	type Fuselage,
	type FuselageConfig
} from '../../fuselage/build/page/fuselage.js';
import type { EventSourceLike } from '../../fuselage/build/page/stream.js';
import { view_client } from '../../fuselage/build/page/view-client.js';
import type { ReadCatalog } from '../../fuselage/build/protocol/read-answer.js';
import { answered_rows } from '../../fuselage/build/protocol/record-contracts.js';
import { ApprovalFilter } from '../../fuselage/build/protocol/reads.js';
import {
	ActBody,
	LiveBody,
	QBody,
	SyncControlBody,
	WireError,
	WireRead,
	type Frame,
	type Outcome as WireOutcome
} from '../../fuselage/build/protocol/schema.js';
import { admitted, committed } from './act-envelope.ts';
import type { ApprovalView, ViewFuselage } from '../src/client/contract.ts';
import type {
	RecordCapabilities,
	RecordParentContext,
	RecordPermissions
} from '../src/record/types.ts';

class Client extends Context.Service<Client, Fuselage>()('ui/tests/ScriptedFuselage') {}
export type ReadReply = Value | Response | Promise<Value | Response>;
export type Script = {
	answer(read: WireRead): ReadReply;
	start?(automation: string, input: Value): void;
	act?(body: ActBody, key: string): WireOutcome | Effect.Effect<WireOutcome, Error>;
	sync_control?(
		body: SyncControlBody,
		key: string
	): WireOutcome | Effect.Effect<WireOutcome, Error>;
	operation_outputs?: FuselageConfig['operation_outputs'];
	/** The granted queries every model view and answer decodes against. */
	read_catalog?: ReadCatalog;
	catalog?: Parameters<typeof view_client>[2];
	/** The permissions of each row a read that asks for them answers; a `Response` refuses them all. */
	capabilities?(
		model: string,
		id: string,
		parent?: RecordParentContext
	): RecordCapabilities | null | Response | Promise<RecordCapabilities | null | Response>;
	/** One approval request by `id`, or the list a filter asks (`model`, `record` and `request` repeated, `all`). */
	approval?(
		params: URLSearchParams
	):
		| ApprovalView
		| null
		| readonly ApprovalView[]
		| Response
		| Promise<ApprovalView | null | readonly ApprovalView[] | Response>;
	/** `delete-verdict`: the model and every id asked about, in one request. */
	delete_verdict?(model: string, ids: readonly string[]): 'allow' | 'approve' | 'deny';
	/** A live read's changes: `emit` answers the read again; the returned function ends the subscription. */
	changes?(read: WireRead, emit: () => void): () => void;
	t?: ViewFuselage['t'];
	runs?: ViewFuselage['runs'];
	uuid?: () => string;
};
const decodeError = Schema.decodeUnknownOption(WireError);
const decodeJson = Schema.decodeUnknownSync(Schema.Json);
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
type Catalog = Parameters<typeof view_client>[2];
type Model = ReadCatalog['models'][string];
type Paths = ReadCatalog['queries'][string][string];

/**
 * The queries a host grants for a model catalogue, as `read_catalog` builds them from the same manifest: each model's
 * `default` (and the named one its views read) shows its fields, relation refs, `id` and audit columns, and joins its
 * declared relations.
 */
export function read_catalog_of(catalog: Catalog): ReadCatalog {
	const described = (model: string, exposure: Catalog[string]): Model => {
		const fields: Model['fields'] = {
			// the host expands a custom field to JSON of its shape; the fixture knows no shapes
			...Object.fromEntries(
				Object.entries(exposure.fields).map(([name, kind]) => {
					if (kind.kind !== 'custom') return [name, kind];
					const { kind: _kind, of: _of, ...common } = kind;
					return [name, { kind: 'json', ...common }];
				})
			),
			...Object.fromEntries(
				Object.entries(exposure.relations ?? {}).map(([name, relation]) => {
					const [first, ...rest] = relation.targets;
					return [
						name,
						{
							kind: 'ref',
							to: first !== undefined && rest.length === 0 ? first : relation.targets,
							...(relation.optional === true ? { optional: true } : {})
						}
					] as const;
				})
			),
			id: { kind: 'ref', to: model },
			...(exposure.audit === false ? {} : { revision: { kind: 'int' } })
		};
		return {
			fields,
			always: [],
			heavy: Object.keys(fields).filter((name) =>
				['json', 'custom', 'file'].includes(fields[name]?.kind ?? '')
			)
		};
	};
	const queries = Object.entries(catalog).map(([model, exposure]) => {
		/** The model a path of relations ends at, and whether it lists rows; `undefined` where the catalogue has none. */
		const at = (path: string): Paths[string] | undefined => {
			let of: string | undefined = model,
				many = false;
			for (const relation of path.split('.')) {
				const here: Catalog[string] | undefined = of === undefined ? undefined : catalog[of];
				many = here?.relations?.[relation] === undefined;
				of = here?.relations?.[relation]?.targets[0] ?? here?.children?.[relation]?.model;
			}
			return of === undefined || catalog[of] === undefined
				? undefined
				: { model: of, fields: 'all', ...(many ? { many } : {}) };
		};
		// every one-relation nests (fixture catalogues seldom list `layers`)
		const joined = [
			...Object.keys(exposure.relations ?? {}),
			...(exposure.many ?? []),
			...(exposure.layers ?? [])
		];
		const paths: Paths = {
			[model]: { model, fields: 'all' },
			...Object.fromEntries(
				joined.flatMap((path) => {
					const level = at(path);
					return level === undefined ? [] : [[`${model}.${path}`, level]];
				})
			)
		};
		return [
			model,
			{ default: paths, ...(exposure.query === undefined ? {} : { [exposure.query]: paths }) }
		] as const;
	});
	return {
		models: Object.fromEntries(
			Object.entries(catalog).map(([model, exposure]) => [model, described(model, exposure)])
		),
		queries: Object.fromEntries(queries)
	};
}

/**
 * Script decoded wire requests; the real browser client owns reads (once over `/q`, live over `/live` and its stream),
 * read revival and native action failures. The live side speaks the host's frames: `hello` on connect, then an `answer`
 * per registered view, again whenever `changes` emits.
 */
export async function scriptedFuselage(script: Script) {
	const sources = new Set<EventSourceLike>();
	const views = new Map<string, () => void>();
	let version = 0;
	const push = (frame: Frame) => {
		for (const source of sources)
			source.onmessage?.(new MessageEvent('message', { data: JSON.stringify(frame) }));
	};
	/** A read's answer; the approvals read's is the approval script's. */
	const replyTo = async (read: WireRead): Promise<Value | Response> => {
		if (read.m !== 'approvals') return script.answer(read);
		const filter = Schema.decodeUnknownSync(ApprovalFilter)(read.a[0] ?? {});
		const params = new URLSearchParams([
			...(filter.model === undefined ? [] : [['model', filter.model]]),
			...(filter.records ?? []).map((id) => ['record', id]),
			...(filter.ids ?? []).map((id) => ['request', id]),
			...(filter.all === true ? [['all', '1']] : [])
		]);
		const listed = (await script.approval?.(params)) ?? [];
		return listed instanceof Response ? listed : decodeJsonText(JSON.stringify(listed));
	};
	/** Each view's rows as last judged: the host judges again only those that changed. */
	const judged = new Map<string, string>();
	/** What the host judges of an answer's changed rows, as the read's permission scope asks. */
	const judge = async (
		view: string,
		read: WireRead,
		value: Value
	): Promise<RecordPermissions | Response> => {
		const scope = read.permissions;
		const permissions: Record<string, Record<string, RecordCapabilities | null>> = {};
		for (const { key, root, id, row } of answered_rows(decodeJson(value))) {
			const now = JSON.stringify(row);
			if (judged.get(`${view}:${key}`) === now) continue;
			const permission =
				(await script.capabilities?.(
					root,
					id,
					scope === undefined || scope === true ? undefined : scope.parent
				)) ?? null;
			if (permission instanceof Response) return permission;
			judged.set(`${view}:${key}`, now);
			(permissions[root] ??= {})[id] = permission;
		}
		return permissions;
	};
	// one view's passes run in turn, as the host's do
	const judging = new Map<string, Promise<void>>();
	const permissions = async (view: string, read: WireRead, value: Value) => {
		await judging.get(view);
		const answered = await judge(view, read, value);
		if (!views.has(view)) return;
		if (answered instanceof Response)
			push({ t: 'unjudged', view, code: 'internal', message: answered.statusText });
		else if (Object.keys(answered).length > 0) push({ t: 'permissions', view, rows: answered });
	};
	const answer = async (view: string, read: WireRead) => {
		const reply = await replyTo(read);
		if (!(reply instanceof Response)) {
			push({ t: 'answer', view, v: ++version, value: reply });
			// the rows first, and no answer waits for their permissions
			if (read.permissions !== undefined) judging.set(view, permissions(view, read, reply));
			return;
		}
		const failure = Option.getOrUndefined(decodeError(await reply.json().catch(() => null)));
		push({
			t: 'error',
			view,
			code: failure?.error.code ?? 'internal',
			message: failure?.error.message ?? reply.statusText
		});
	};
	const openStream = (): EventSourceLike => {
		const source: EventSourceLike = {
			onmessage: null,
			onerror: null,
			close: () => {
				sources.delete(source);
				if (sources.size !== 0) return;
				for (const release of views.values()) release();
				views.clear();
			}
		};
		sources.add(source);
		setTimeout(() => push({ t: 'hello', conn: 'c1', v: version }), 0);
		return source;
	};
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url),
			path = url.pathname;
		if (path.endsWith('/delete-verdict')) {
			const value = script.delete_verdict?.(
				url.searchParams.get('model') ?? '',
				url.searchParams.getAll('id')
			);
			return value === undefined ? new Response(null, { status: 404 }) : Response.json({ value });
		}
		if (path.endsWith('/approval')) {
			const value = (await script.approval?.(url.searchParams)) ?? null;
			return value instanceof Response ? value : Response.json(value === null ? null : { value });
		}
		const text = await request.text();
		if (path.endsWith('/live')) {
			const body = Schema.decodeUnknownSync(Schema.fromJsonString(LiveBody))(text);
			for (const view of body.drop ?? []) {
				views.get(view)?.();
				views.delete(view);
			}
			for (const { view, read } of body.add ?? []) {
				views.get(view)?.();
				views.set(view, script.changes?.(read, () => void answer(view, read)) ?? (() => {}));
				void answer(view, read);
			}
			return Response.json({ errors: [] });
		}
		if (path.endsWith('/q')) {
			const body = Schema.decodeUnknownSync(Schema.fromJsonString(QBody))(text);
			const answers: Value[] = [];
			for (const read of body.reads) {
				const reply = await replyTo(read);
				if (reply instanceof Response) return reply;
				answers.push(reply);
			}
			return Response.json({ answers });
		}
		if (path.endsWith('/act')) {
			const body = Schema.decodeUnknownSync(Schema.fromJsonString(ActBody))(text);
			if ('callable' in body && body.callable === 'run') {
				const start = Schema.decodeUnknownSync(
					Schema.Struct({
						automation: Schema.String,
						runs: Schema.optionalKey(Schema.Array(Schema.Struct({ input: Schema.Json })))
					})
				)(body.input);
				for (const run of start.runs ?? []) script.start?.(start.automation, run.input);
			}
			const reply: WireOutcome | Effect.Effect<WireOutcome, Error> =
				script.act?.(body, request.headers.get('Idempotency-Key') ?? '') ?? committed(body);
			const outcome = Effect.isEffect(reply) ? await runtime.runPromise(reply) : reply;
			return Response.json({ outcome, v: 0 });
		}
		if (path.endsWith('/sync')) {
			const body = Schema.decodeUnknownSync(Schema.fromJsonString(SyncControlBody))(text);
			const reply: WireOutcome | Effect.Effect<WireOutcome, Error> =
				script.sync_control?.(body, request.headers.get('Idempotency-Key') ?? '') ?? admitted(body);
			const outcome = Effect.isEffect(reply) ? await runtime.runPromise(reply) : reply;
			return Response.json({ outcome, v: 0 });
		}
		throw new Error(`Unexpected fixture request ${path}`);
	};
	const read_catalog = script.read_catalog ?? read_catalog_of(script.catalog ?? {});
	const runtime = ManagedRuntime.make(
		Layer.effect(
			Client,
			create_fuselage({
				actor: null,
				policies: [],
				locale: 'en',
				base: 'https://fixture.test',
				fetch,
				open_stream: openStream,
				operation_outputs: script.operation_outputs ?? { automations: {} },
				read_catalog,
				uuid: script.uuid ?? (() => 'r1'),
				now: () => '2026-01-02T03:04:05.000Z'
			})
		)
	);
	const native = await runtime.runPromise(Client);
	const { options: _options, delete_verdict: _delete_verdict, ...core } = native;
	const { permitted_query, ...views_client } = view_client(
		core,
		read_catalog,
		script.catalog ?? {}
	);
	const fuselage: ReturnType<typeof view_client> = {
		...views_client,
		clock: () => ({ today: '2026-01-02', now: '2026-01-02T03:04:05.000Z' }),
		...(script.capabilities === undefined || permitted_query === undefined
			? {}
			: { permitted_query }),
		...(script.delete_verdict === undefined ? {} : { delete_verdict: native.delete_verdict }),
		...(script.t === undefined ? {} : { t: script.t }),
		...(script.runs === undefined ? {} : { runs: script.runs })
	};
	const dispose = async () => {
		for (const release of views.values()) release();
		views.clear();
		await runtime.dispose();
	};
	return { fuselage, client: native, runtime, dispose };
}
