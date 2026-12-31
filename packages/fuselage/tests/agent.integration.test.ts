import { required } from './support/required.ts';
import { with_accounts } from './support/accounts.ts';
import { with_envoys } from './support/envoys.ts';
// Native agent turns over scoped PGlite workspaces, provider streams and a local HTTP fixture.
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from '@effect/vitest';
import { afterAll } from 'vitest';
import {
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberSet,
	Layer,
	Option,
	Predicate,
	Queue,
	Schema,
	Scope,
	Stream
} from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { Json } from '../src/decl/values.ts';
import { RUN_JS } from '../src/engine/agent/run-js.ts';
import {
	type AiRequest,
	type AiResponse,
	type HostSkill,
	type HostTool,
	type Ingested,
	DbError,
	HOST_LIMITS,
	Port,
	type PortFailure,
	type Provider,
	type ToolBehavior,
	Unavailable,
	type WorkspaceNote
} from '@norbital-ai/host-api';
import { callKey } from '../src/engine/agent/calls.ts';
import type { AgentHostConfig } from '../src/engine/agent/config.ts';
import { conversationRow } from '../src/engine/agent/conversation-list.ts';
import { FIXED } from '../src/engine/agent/replies.ts';
import { memberAs } from '../src/engine/agent/schema.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { agentSettings, saveAgentSettings, SYSTEM_AGENTS } from '../src/engine/agent/settings.ts';
import { COMPACT_FORMAT, RESULT_BYTES, STATE_NOTE } from '../src/engine/agent/context.ts';
import { requestEvidence } from '../src/engine/agent/request.ts';
import type { MessageRow } from '../src/engine/agent/schema.ts';
import { Authorities, preview_as } from '../src/engine/identity/actor.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { Ai, Bundler, Convert, Files, RunUnits, WebRead } from '../src/engine/ports.ts';
import type { AiEvent, TaskEnd } from '@norbital-ai/host-api';
import { open_ai_chat } from '../../providers/src/openai/index.ts';
import { machine_bundler, web_search_tool } from '@norbital-ai/host-api/node';
import { Agents, Live, RunHandlers, Runs } from '../src/engine/services.ts';
import { Audit } from '../src/engine/audit.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { AgentConversation, AgentRow, type Frame } from '../src/protocol/schema.ts';
import {
	KitInvalid,
	TestWorkspace,
	respond_system_1,
	type Kit
} from '../../fuselage-cli/src/test/effect.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { route_fixture } from './support/route-fixture.ts';
import { teams_sql } from './support/teams.ts';

const TEAMS = {
	rep: { policies: ['rep'] },
	reader: { policies: ['reader'] },
	narrow: { policies: ['narrow'] }
};

const runtime_accounts = [
	{ id: 'desk', integration: 'whatsapp' },
	{ id: 'field', integration: 'whatsapp' }
] as const;

const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } }, // not a triage test
	models: {
		quotes: {
			description: 'A quote',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				region: { kind: 'enum', values: ['north', 'south'], default: 'north' }
			}
		}
	},
	relationships: {},
	exposures: {
		quotes: {
			queries: {
				default: { quotes: { fields: 'all' } },
				titles: { quotes: { fields: ['title'] } }
			},
			create: { columns: { quotes: ['title', 'region'] } },
			update: { columns: { quotes: ['title', 'region'] } },
			delete: {}
		}
	},
	policies: {
		narrow: {
			audience: 'member',
			description: 'Titles only',
			grants: { quotes: { queries: { titles: {} } } }
		},
		rep: {
			audience: 'member',
			description: 'Rep',
			grants: { quotes: { queries: { default: {} }, create: {}, update: {} } }
		},
		reader: {
			audience: 'member',
			description: 'Reads quotes',
			grants: { quotes: { queries: { default: {} } } }
		}
	},

	agent: {
		internal: 'Staff brief.',
		external: 'Customer brief.',
		skills: {
			pricing: {
				text: '---\ndescription: How we price\n---\n## Discounts\nTen percent.\n## Rounding\nUp.',
				digest: '',
				files: ['SKILL.md']
			}
		}
	},
	integrations: {
		forge: {
			description: 'The code host.',
			driver: 'http',
			http: { base_url: 'https://forge.example', auth: { bearer: 'token' } },
			credential: { token: { kind: 'text' } }
		}
	},
	automations: {
		quotes_mark: {
			description: 'Mark a quote',
			input: { title: { kind: 'text' } },
			output: { kind: 'text' },
			policies: ['rep'],
			starters: ['rep'],
			agent: 'confirm'
		},
		quotes_tally: {
			description: 'Tally quotes by title',
			input: {
				title: { kind: 'text' },
				fail: { kind: 'bool', optional: true },
				fan: { kind: 'bool', optional: true }
			},
			output: { kind: 'text' },
			policies: ['rep']
		}
	},

	apps: {},
	custom_fields: {}
};
const salesDeskEnvoy = '0199a000-0000-7000-8000-0000000000e1';
const fieldEnvoy = '0199a000-0000-7000-8000-0000000000e2';
const runtimeEnvoys = [
	{
		id: salesDeskEnvoy,
		accounts: ['desk'],
		audience: 'public',
		name: 'Norbius',
		policies: ['reader'],
		triage: false,
		group_messages: 'disabled',
		delegation: 'enabled',
		task: 'Answer questions about quotes.'
	},
	{
		id: fieldEnvoy,
		accounts: ['field'],
		audience: 'private',
		name: 'Norbius',
		policies: ['reader'],
		triage: false,
		group_messages: 'mention_or_reply',
		delegation: 'disabled',
		task: 'Keep quotes up to date.'
	}
] as const;

const guest = program(`export default { automation: { quotes_mark: { body: function* (input, ctx) {
	return (yield* ctx.create.quotes([{ title: input.title }])).records[0].id;
} }, quotes_tally: { body: function* (input, ctx) {
	if (input.fail) throw new Error('no tally for ' + input.title);
	if (input.fan) {
		yield* ctx.schedule('quotes_tally', { title: input.title + ' part' });
		return 'fanned';
	}
	return input.title;
} } } };`);

// Each cassette step is a native provider stream, pulled once by the real Ai service.
type Step = Ai['Service']['infer'];
const answer = (response: AiResponse): Stream.Stream<AiEvent, PortFailure> =>
	Stream.succeed({ _tag: 'Response', response });
const say =
	(text: string, input = 10): Step =>
	() =>
		answer({ content: text, tool_calls: [], finish: 'stop', usage: { input, output: 5 } });
const use =
	(name: string, input: Json, id: string = randomUUID(), used = 10): Step =>
	() =>
		answer({
			content: '',
			tool_calls: [{ id, name, input }],
			finish: 'tool',
			usage: { input: used, output: 5 }
		});
/** A script that makes one call of its client. */
const useCtx = (member: string, args: readonly Json[], id?: string, used?: number): Step =>
	use(
		'run_js',
		{ code: `return await ctx.${member}(${args.map((arg) => JSON.stringify(arg)).join(', ')});` },
		id,
		used
	);
/** Writes, rows by callable, as a script makes them: one alone, several in a transaction. */
const useWrites = (writes: { readonly [callable: string]: Json }, id?: string): Step => {
	const calls = Object.entries(writes).map(([callable, rows]) => {
		const [model, verb] = callable.split('.');
		return `ctx.${verb}.${model}(${JSON.stringify(rows)})`;
	});
	return use(
		'run_js',
		{
			code: `return await ${calls.length === 1 ? calls[0] : `ctx.transaction([${calls.join(', ')}])`};`
		},
		id
	);
};
/** One read of a model's query (`default` unless it names another), as a script writes it. */
const useRead = (
	model: string,
	read: { readonly [option: string]: Json } = {},
	id?: string
): Step =>
	use(
		'run_js',
		{ code: `return await ctx.query.${model}(${JSON.stringify({ name: 'default', ...read })});` },
		id
	);
// A read TypeScript cannot see reaches native validation; one written out stops at the checker.
const readInput = (model: string, read: { readonly [option: string]: Json }, id?: string): Step =>
	use(
		'run_js',
		{
			code: 'const query: any = ctx.query; return await query[input.model](input.read);',
			input: { model, read: { name: 'default', ...read } }
		},
		id
	);
const jsonResult = (value: Json | undefined): Json =>
	typeof value === 'string'
		? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(value)
		: (value ?? null);
type Catalog = Ai['Service']['catalog'];
const CATALOG: Catalog = Effect.succeed({
	models: [{ id: 'default', label: 'Default' }],
	default: 'default'
});
/** The provider's script: `arm` replaces its steps and catalogue and clears its requests for the next test. */
const cassette = (steps: readonly Step[] = []) => {
	const requests: AiRequest[] = [];
	const script = { steps, catalog: CATALOG, index: 0 };
	const port: Ai['Service'] = {
		ask: respond_system_1,
		maxChoices: undefined,
		models: ['default'],
		deciders: Effect.succeed({ models: [], default: '' }),
		catalog: Effect.suspend(() => script.catalog),
		embed: () => Port.unavailable('ai.embed'),
		infer: (request) =>
			Stream.unwrap(
				Effect.sync(() => {
					requests.push(request);
					const step = script.steps[script.index++];
					return step === undefined
						? Stream.fail(Port.failure('ai')(new Error('cassette exhausted')))
						: step(request);
				})
			)
	};
	const arm = (steps: readonly Step[], catalog = CATALOG) => {
		Object.assign(script, { steps, catalog, index: 0 });
		requests.length = 0;
	};
	return { port, requests, arm, layer: Layer.succeed(Ai, port) };
};
const toolNames = (request: AiRequest | undefined) =>
	(request?.tools ?? []).map((tool) => tool.name);
/** What a request tells of the catalogue, oldest first: the whole in its system prompt, then a note of each merge's changes. */
const catalogueNotes = (request: AiRequest | undefined) => [
	...(request?.system ?? '').split('\n\n').filter((part) => part.startsWith('[Catalogue]')),
	...(request?.messages ?? []).flatMap((message) =>
		typeof message.content === 'string' && message.content.startsWith('[note]\n[Catalogue')
			? [message.content]
			: []
	)
];
// First-turn overhead: the generated API, host schemas, skills and authorized MCP index, all in the prefix a provider
// caches. Conversation text and binary attachments are no part of it.
const firstTurnBytes = (request: AiRequest) => {
	const evidence = requestEvidence(request);
	expect(catalogueNotes(request)).toHaveLength(1);
	expect(JSON.stringify(request.messages)).not.toContain('[Catalogue]');
	return required(evidence.system).bytes + required(evidence.tools).bytes;
};
const toolResults = (request: AiRequest) =>
	request.messages
		.filter((message) => message.role === 'tool')
		.map(
			(message) =>
				Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(message.content).result
		);
/** The shared connections `describe_workspace 'system'` listed in the request's latest tool result. */
const connectionsTold = (request: AiRequest) => {
	const told = toolResults(request).at(-1);
	return Schema.decodeUnknownSync(
		Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String })))
	)(
		required(
			typeof told === 'string'
				? told.split('\n').find((line) => line.startsWith('connections: '))
				: undefined
		).slice('connections: '.length)
	);
};
/** Pairs on `{ key }` as a real provider does: seals the credential and reports the account it connected as. */
const keyed: Provider = {
	driver: 'whatsapp',
	id: 'keyed',
	label: 'Keyed',
	setup: { kind: 'form', steps: [], fields: [{ name: 'key', label: 'Key', secret: true }] },
	async open(ctx) {
		return {
			async send() {
				return { provider_id: 'x' };
			},
			async pair(input) {
				const key = Predicate.isObject(input) ? input['key'] : undefined;
				if (typeof key !== 'string') throw new Error('a key is required');
				await ctx.credentials.write(new Map([['credential', { key }]]));
				await ctx.status({ state: 'connected', account: 'front-desk@keyed.test' });
			},
			async close() {}
		};
	}
};

// The local Node HTTP server is an explicit ABI edge; its lifetime and callback fibers are scope-owned.
const httpFixture = Effect.gen(function* () {
	const run = yield* FiberSet.makeRuntimePromise();
	const sends: string[] = [];
	const accepted = yield* Deferred.make<void>(),
		finish = yield* Deferred.make<void>();
	const server = createServer(async (request, response) => {
		if (request.method === 'GET' && request.url === '/terms') {
			response
				.writeHead(200, { 'content-type': 'application/json' })
				.end(JSON.stringify({ unit: 25, revision: 'r5' }));
			return;
		}
		if (request.url === '/accept' || request.url === '/lost' || request.url === '/paused') {
			let payload = '';
			for await (const part of request) payload += String(part);
			sends.push(payload);
			if (request.url === '/paused') {
				await run(Deferred.succeed(accepted, undefined));
				await run(Deferred.await(finish));
			}
			if (request.url === '/lost') response.destroy();
			else response.writeHead(201).end('received');
			return;
		}
		response.writeHead(404).end();
	});
	yield* Effect.acquireRelease(
		Effect.tryPromise({
			try: () => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)),
			catch: (error) => new KitInvalid({ message: String(error) })
		}),
		() =>
			Effect.gen(function* () {
				yield* Deferred.succeed(finish, undefined);
				server.closeAllConnections();
				yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
			})
	);
	const address = server.address();
	if (address === null || typeof address === 'string')
		return yield* Effect.fail(new KitInvalid({ message: 'the HTTP fixture has no TCP address' }));
	return { url: `http://127.0.0.1:${address.port}/`, sends, accepted, finish };
});

const forge = '0199a000-0000-7000-8000-0000000000f1';
/** A request of a script through the code host's connection, which `linked` answers. */
const forgeRequest = (method: 'GET' | 'POST', path: string, body?: string) =>
	`await ctx.request((await ctx.query.sys_integration({ name: 'default', where: { id: { eq: '${forge}' }, integration: { eq: 'forge' } } })).rows[0]!.id, { method: '${method}', path: '${path}', ${body === undefined ? '' : `body: '${body}', `}output: { kind: 'text' } })`;
const ForgeOp = Schema.Struct({
	method: Schema.String,
	path: Schema.String,
	body: Schema.optionalKey(Schema.String)
});
/** The code host connected for the test's scope, its live link the HTTP fixture in every one of `workspaces`. */
const linked = Effect.fnUntraced(function* (
	hq: { readonly url: string },
	...workspaces: readonly [TestWorkspace['Service'], ...(readonly TestWorkspace['Service'][])]
) {
	const [{ db }] = workspaces;
	yield* Effect.acquireRelease(
		db.write({
			text: "INSERT INTO sys_integration (id, name, integration) VALUES ($1, 'Code host', 'forge')",
			params: [forge]
		}),
		() =>
			db
				.write({ text: 'DELETE FROM sys_integration WHERE id = $1', params: [forge] })
				.pipe(Effect.orDie)
	);
	for (const { fakes } of workspaces)
		fakes.links.answer = (_instance, op) =>
			Effect.tryPromise({
				try: async () => {
					const { method, path, body } = Schema.decodeUnknownSync(ForgeOp)(op),
						answered = await fetch(new URL(path, hq.url), {
							method,
							...(body === undefined ? {} : { body })
						});
					return { status: answered.status, body: await answered.text() };
				},
				catch: Port.failure('link')
			});
});

/** What the fake ingest port answers for every document, once `ingestGate` opens. */
let ingestGate: Promise<void> = Promise.resolve();
const TENDER: Ingested = {
	kind: 'document',
	html: [
		'<h1>Cover</h1>',
		'<p>Tender for site works</p>',
		'<h2>Pricing</h2>',
		'<table>',
		'<tr><td>Lot</td><td>Rate</td></tr>',
		'<tr><td>7</td><td>12.50</td></tr>',
		'</table>',
		'<p><img src="image-1.png" alt="site plan"></p>',
		'<p>End</p>'
	].join('\n'),
	images: [{ name: 'image-1.png', mime: 'image/png', bytes: new Uint8Array([0x89, 0x50]) }],
	meta: { stats: { pages: 2, bytes: 100, cpuMs: 40, wallMs: 90 } }
};
const build = (
	ai: ReturnType<typeof cassette>,
	host: Pick<
		AgentHostConfig,
		'host_tools' | 'host_inline_ms' | 'on_turn_start' | 'events' | 'skills' | 'task_ended'
	> = {},
	providers: readonly Provider[] = []
) =>
	Effect.gen(function* () {
		const hq = yield* httpFixture;
		const context = yield* Layer.build(
			with_envoys(
				with_accounts(
					TestWorkspace.layer({
						manifest,
						guest: yield* guest,
						providers,
						ports: Layer.merge(
							ai.layer,
							// the host's ingest port (Norbital Convert): every document here is the tender
							Convert.fromAbi({
								targets: [],
								convert: () => Promise.reject(new Error('This host only ingests.')),
								ingest: async () => {
									await ingestGate;
									return TENDER;
								}
							})
						),
						// the host clock starts at the wall clock, as a turn drained from a live test reads it
						now: new Date().toISOString(),
						host: { agent: host }
					}),
					runtime_accounts
				),
				runtimeEnvoys
			)
		);
		const t = Context.get(context, TestWorkspace),
			agent = Context.get(context, Agents),
			live = Context.get(context, Live);
		yield* t.db.write({ text: teams_sql(TEAMS), params: [] });
		const user = (
			name: string,
			options: { admin?: boolean; team?: 'rep' | 'reader' | 'narrow'; external?: boolean } = {}
		) =>
			Effect.gen(function* () {
				const id = randomUUID();
				yield* t.db.write({
					text: 'INSERT INTO sys_user (id, email, name, admin, kind, team) VALUES ($1,$2,$3,$4,$5,$6)',
					params: [
						id,
						`${name}.${id}@x.test`,
						name,
						options.admin ?? false,
						options.external ? 'external' : 'staff',
						options.team ?? null
					]
				});
				return id;
			});
		const authority = (id: string) =>
			Effect.gen(function* () {
				const resolved = yield* new Authorities(manifest, 'test').member(t.db, 'bootstrap', id);
				if (resolved === null)
					return yield* Effect.fail(new KitInvalid({ message: `fixture member ${id} is absent` }));
				return resolved;
			});
		const observe = (member: string, conversation: string) =>
			Effect.gen(function* () {
				const frames: Frame[] = [],
					hello = yield* Deferred.make<string>();
				const received = yield* Effect.acquireRelease(Queue.unbounded<Frame>(), Queue.shutdown);
				yield* live.connect(yield* authority(member)).pipe(
					Stream.runForEach((frame) =>
						Effect.gen(function* () {
							frames.push(frame);
							yield* Queue.offer(received, frame);
							if (frame.t === 'hello') yield* Deferred.succeed(hello, frame.conn);
						})
					),
					Effect.forkScoped
				);
				const connection = yield* Deferred.await(hello);
				yield* live.register(connection, 'messages', {
					read: { kind: 'transcript', model: 'sys_message', conversation, access: 'writable' }
				});
				yield* live.register(connection, 'conversations', {
					read: { kind: 'conversations', model: 'sys_conversation', member }
				});
				const isJsonObj = (u: Json): u is { readonly [k: string]: Json } =>
					typeof u === 'object' && u !== null && !Array.isArray(u);
				const rows = <A>(schema: Schema.Decoder<A>, view: string) => {
					const byId = new Map<string, Record<string, Json>>();
					const out: A[] = [];
					let initialized = false;
					for (const frame of frames) {
						if (frame.t === 'answer' && frame.view === view) {
							const v = frame.value;
							const pageRows = isJsonObj(v) && Array.isArray(v['rows']) ? v['rows'] : [];
							for (const r of pageRows) {
								if (isJsonObj(r)) {
									const id = r['id'];
									if (typeof id === 'string') {
										const prev = byId.get(id);
										byId.set(id, { ...r });
										if (initialized && JSON.stringify(prev) !== JSON.stringify(r))
											out.push(Schema.decodeUnknownSync(schema)(r));
									}
								}
							}
							initialized = true;
						} else if (frame.t === 'delta' && frame.view === view) {
							for (const op of frame.ops) {
								if (op.op === 'upsert') {
									const r = op.row;
									if (isJsonObj(r)) {
										const id = r['id'];
										if (typeof id === 'string') {
											byId.set(id, { ...r });
											out.push(Schema.decodeUnknownSync(schema)(r));
										}
									}
								} else if (op.op === 'patch') {
									const cur = byId.get(op.id);
									if (cur !== undefined) {
										const next: Record<string, Json> = { ...cur, ...op.set };
										for (const k of op.unset ?? []) delete next[k];
										byId.set(op.id, next);
										out.push(Schema.decodeUnknownSync(schema)(next));
									}
								}
							}
						}
					}
					return out;
				};
				const settled = Effect.gen(function* () {
					yield* live.settled;
					const version = yield* live.v;
					while (!frames.some((frame) => frame.t === 'v' && frame.v >= version))
						yield* Queue.take(received);
				});
				return {
					messages: () => rows(AgentRow, 'messages'),
					conversations: () => rows(AgentConversation, 'conversations'),
					settled
				};
			});
		return { t, ai, agent, user, authority, observe, hq, context };
	});
// One workspace for the file, its provider script armed per test: rows of other tests stay, so reads name their own.
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const sharedAi = cassette();
const shared = Effect.runSync(Effect.cached(build(sharedAi).pipe(Scope.provide(fileScope))));
const setup = (steps: readonly Step[], catalog?: Catalog) =>
	Effect.map(shared, (fixture) => {
		sharedAi.arm(steps, catalog);
		return fixture;
	});
// A second workspace for the tests of host tools, whose list is fixed when the workspace is built: each test scripts
// the answers of the tools it calls; an unscripted one answers `{ ok: true }`.
const hostAi = cassette();
const hostAnswers = new Map<string, (input: Json) => Json>();
const scripted = (name: string, behavior: ToolBehavior = {}): HostTool => ({
	name,
	description: `Fixture ${name}`,
	behavior,
	input: { type: 'object', additionalProperties: true },
	read_only: true,
	call: async (input) => hostAnswers.get(name)?.(input) ?? { ok: true }
});
const plans: HostTool = {
	name: 'plans',
	description: 'Reads a plan.',
	input: { type: 'object' },
	behavior: { data: true },
	read_only: true,
	call: async () => ({ plan: 'Current plan' })
};
const stamped: Json[] = [];
const stamp: HostTool = {
	name: 'stamp',
	description: 'Stamps a message.',
	input: { type: 'object' },
	behavior: {},
	confirm: () => true,
	view: () => ({ icon: 'lucide:stamp', verb: 'Stamped', target: 'Add notes', doing: 'Stamping…' }),
	call: async (input) => {
		stamped.push(input);
		return { ok: true, stamped: true };
	}
};
const hosted = Effect.runSync(
	Effect.cached(
		build(hostAi, {
			host_tools: [
				plans,
				stamp,
				scripted('fixture_read', { data: true }),
				scripted('fixture_edit'),
				scripted('workspace_write'),
				scripted('workspace_test', { pure: true, progress_check: true }),
				scripted('workspace_diagnose', { pure: true, progress_check: true, diagnostics: true })
			]
		}).pipe(Scope.provide(fileScope))
	)
);
const setupHost = (
	steps: readonly Step[],
	answers: Readonly<Record<string, (input: Json) => Json>> = {}
) =>
	Effect.map(hosted, (fixture) => {
		hostAi.arm(steps);
		hostAnswers.clear();
		for (const [name, answer] of Object.entries(answers)) hostAnswers.set(name, answer);
		stamped.length = 0;
		return fixture;
	});
const quotes = (t: Kit, title: string) =>
	t.db.rows(Schema.Struct({ title: Schema.String, created_by: Schema.NullOr(Schema.String) }), {
		text: 'SELECT title, created_by FROM quotes WHERE title = $1',
		params: [title]
	});

/** Approves the write the conversation waits on, as its person does on the card; the turn then goes on. */
const approveHeld = Effect.fnUntraced(function* (
	{ agent, authority }: Pick<Effect.Success<ReturnType<typeof setup>>, 'agent' | 'authority'>,
	conversation: string,
	member: string
) {
	const held = required((yield* agent.transcript(conversation)).find((r) => r.state === 'confirm'));
	return yield* agent.confirm(held.id, true, yield* authority(member));
});

describe('in-app turns', () => {
	it.live(
		'a later chat can select either saved version by id and only the owner can execute it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { user, context } = yield* setup([]);
					const owner = yield* user('program-owner', { team: 'reader' });
					const peer = yield* user('program-peer', { team: 'reader' });
					const ai = cassette(),
						bundler = yield* machine_bundler();
					const agent = Context.get(
						yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								now: new Date().toISOString(),
								db: Layer.succeed(TenantDb, Context.get(context, TenantDb)),
								ports: Layer.mergeAll(
									ai.layer,
									Layer.succeed(Files, Context.get(context, Files)),
									Bundler.fromAbi(bundler)
								)
							})
						),
						Agents
					);
					const turn = (member: string, step: Step) =>
						Effect.gen(function* () {
							ai.arm([step, say('Done.')]);
							const conversation = yield* agent.start({ owner: member });
							yield* agent.post({ conversation, as: { member }, text: 'Run the task.' });
							yield* agent.drain(conversation);
							return jsonResult(required(toolResults(required(ai.requests.at(-1))).at(-1)));
						});
					const name = randomUUID() + '.ts';
					const saved = Schema.decodeUnknownSync(
						Schema.Struct({ files: Schema.Array(Schema.Struct({ id: Schema.String })) })
					);
					const versions = [];
					for (const factor of [2, 5]) {
						const files = [
							{ name, text: 'export default (input: { n: number }) => input.n * ' + factor }
						];
						const result = yield* turn(
							owner,
							use('run_js', { code: 'return ' + JSON.stringify({ files }) })
						);
						versions.push({ id: required(saved(result).files[0]).id, factor });
					}
					const list = use('read_file', { name });
					expect(yield* turn(owner, list)).toMatchObject({
						versions: expect.arrayContaining(
							versions.map(({ id }) => expect.objectContaining({ id }))
						)
					});
					expect(yield* turn(peer, list)).toEqual({ versions: [] });
					for (const { id, factor } of versions.reverse()) {
						const run = use('run_js', { file: id, input: { n: 7 } });
						expect(yield* turn(owner, run)).toBe(7 * factor);
						expect(yield* turn(peer, run)).toMatchObject({ error: expect.stringContaining(id) });
					}
				})
			)
	);
	for (const stage of ['pending', 'received'] as const)
		it.live(
			`Stop retires unclaimed approvals and preserves the receipt of an accepted request (${stage})`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { agent, user, authority, hq, ai, t } = yield* setup([]);
						yield* linked(hq, t);
						const ann = yield* user('stop-' + stage, { admin: true });
						const actor = yield* authority(ann);
						const c = yield* agent.start({ owner: ann });
						const payload = randomUUID();
						const code = `return ${forgeRequest('POST', stage === 'received' ? '/paused' : '/accept', payload)};`;
						ai.arm([use('run_js', { code }), say('Resumed.')]);
						const before = hq.sends.length;
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Submit once' });
						yield* agent.drain(c);
						const held = required(
							(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
						);
						if (stage === 'received') {
							const sent = yield* Effect.forkChild(agent.confirm(held.id, true, actor));
							yield* Deferred.await(hq.accepted);
							yield* agent.stop(c);
							yield* Deferred.succeed(hq.finish, undefined);
							yield* Fiber.join(sent);
						} else yield* agent.stop(c);
						const late = yield* Effect.exit(agent.confirm(held.id, true, actor));
						expect(hq.sends.slice(before)).toEqual(stage === 'received' ? [payload] : []);
						expect(Exit.isFailure(late)).toBe(true);
						expect((yield* agent.transcript(c)).find((row) => row.id === held.id)).toMatchObject({
							state: null,
							content: {
								result:
									stage === 'received'
										? { answer: 'received' }
										: { declined: true, reason: expect.stringMatching(/stopped/i) }
							}
						});
						expect((yield* agent.conversation(c)).status).toBe('stopped');
						expect(ai.requests).toHaveLength(1);
						expect((yield* agent.resume(c)).reply?.text).toBe('Resumed.');
						expect(hq.sends.slice(before)).toEqual(stage === 'received' ? [payload] : []);
					})
				)
		);
	it.live('Stop during approval preparation wins before the outbound call is claimed', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { context, agent, user, authority, hq, t } = yield* setup([]);
				const ann = yield* user('stop-preparing', { admin: true });
				const c = yield* agent.start({ owner: ann });
				const actor = yield* authority(ann);
				const inner = Context.get(context, TenantDb);
				const loaded = yield* Deferred.make<void>(),
					gate = yield* Deferred.make<void>();
				let reviewing = false;
				let contextRows = 0;
				const db = TenantDb.typed({
					...inner,
					read: (statements) =>
						inner.read(statements).pipe(
							Effect.tap((results) => {
								if (!reviewing) return Effect.void;
								for (const result of results) {
									if (
										!result.rows.some(
											({ r }) =>
												typeof r === 'object' && r !== null && 'role' in r && r.role === 'user'
										)
									)
										continue;
									contextRows = result.rows.length;
									return Deferred.succeed(loaded, undefined).pipe(
										Effect.andThen(Deferred.await(gate))
									);
								}
								return Effect.void;
							})
						)
				});
				const payload = randomUUID();
				const ai = cassette([
					use('run_js', { code: `${forgeRequest('POST', '/accept', payload)};` })
				]);
				const second = yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						guest: yield* guest,
						ports: ai.layer,
						now: new Date().toISOString(),
						db: Layer.succeed(TenantDb, db)
					})
				);
				const other = Context.get(second, Agents);
				yield* linked(hq, t, Context.get(second, TestWorkspace));
				yield* other.post({ conversation: c, as: { member: ann }, text: 'Submit once' });
				yield* other.drain(c);
				const held = required((yield* agent.transcript(c)).find((row) => row.state === 'confirm'));
				reviewing = true;
				const approving = yield* Effect.forkChild(Effect.exit(other.confirm(held.id, true, actor)));
				yield* Deferred.await(loaded);
				yield* agent.stop(c);
				yield* Deferred.succeed(gate, undefined);
				const result = yield* Fiber.join(approving);
				expect(contextRows).toBe(1);
				expect(hq.sends).not.toContain(payload);
				expect(Exit.isFailure(result)).toBe(true);
				expect((yield* agent.transcript(c)).find((row) => row.id === held.id)).toMatchObject({
					state: null,
					content: { result: { declined: true } }
				});
			})
		)
	);
	it.live('Stop during a script prevents its next nested write', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, context, t } = yield* setup([]);
				const provider = yield* httpFixture;
				const ann = yield* user('stop-script', { admin: true });
				const c = yield* agent.start({ owner: ann });
				const title = randomUUID();
				const ai = cassette([
					use('run_js', {
						code: `${forgeRequest('GET', '/paused')};
					await ctx.create.quotes([{ title: '${title}' }]);
					${forgeRequest('GET', '/accept')};
					return { files: [{ name: '${title}.txt', text: 'after stop' }] };`
					})
				]);
				const other = yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						guest: yield* guest,
						ports: ai.layer,
						now: new Date().toISOString(),
						db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
					})
				);
				yield* linked(provider, t, Context.get(other, TestWorkspace));
				yield* agent.post({
					conversation: c,
					as: { member: ann },
					text: 'Read a reference then make a quote'
				});
				const turn = yield* Effect.forkChild(Context.get(other, Agents).drain(c));
				yield* Deferred.await(provider.accepted);
				yield* agent.stop(c);
				yield* Deferred.succeed(provider.finish, undefined);
				yield* Fiber.join(turn);
				const files = yield* t.db.rows(Schema.Struct({ name: Schema.String }), {
					text: 'SELECT name FROM sys_file WHERE name = $1',
					params: [title + '.txt']
				});
				expect({ files, quotes: yield* quotes(t, title), requests: provider.sends.length }).toEqual(
					{ files: [], quotes: [], requests: 1 }
				);
				expect(ai.requests).toHaveLength(1);
			})
		)
	);
	it.live(
		'a file a script makes for the person shows on its step, whatever the script answers',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, context } = yield* setup([]);
					const ann = yield* user('script-files', { admin: true });
					const c = yield* agent.start({ owner: ann });
					const ai = cassette([
						use('run_js', {
							code: `const made = await ctx.convert.document({ markdown: '# Offer' }, { name: 'Offer', to: 'docx' });
						return { offer: made.id, words: 1 };`
						}),
						say('Here it is.')
					]);
					const other = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* guest,
							now: new Date().toISOString(),
							ports: Layer.merge(
								ai.layer,
								Convert.fromAbi({
									targets: ['docx'],
									convert: () => Promise.resolve(new TextEncoder().encode('PK docx'))
								})
							),
							db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
						})
					);
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Write the offer' });
					yield* Context.get(other, Agents).drain(c);
					const rows = (yield* agent.transcript(c)).flatMap(
						(row) => transcriptRow(row, true, false) ?? []
					);
					expect(rows.filter(({ role }) => role === 'tool').map(({ files }) => files)).toEqual([
						[
							{
								id: expect.any(String),
								name: expect.stringContaining('Offer'),
								mime: expect.stringContaining('wordprocessingml')
							}
						]
					]);
					// the model is told what its script answered, and nothing twice
					expect(JSON.stringify(toolResults(required(ai.requests.at(-1))))).not.toContain('"made"');
				})
			)
	);
	it.live('Stop on another worker fences a late model write before dispatch', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, context, t } = yield* setup([]);
				const ann = yield* user('late-model', { team: 'rep' });
				const c = yield* agent.start({ owner: ann });
				const started = yield* Deferred.make<void>(),
					gate = yield* Deferred.make<void>();
				const title = randomUUID();
				const ai = cassette([
					(request) =>
						Stream.unwrap(
							Deferred.succeed(started, undefined).pipe(
								Effect.andThen(Deferred.await(gate)),
								Effect.as(useWrites({ 'quotes.create': [{ title }] })(request))
							)
						)
				]);
				const other = yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						guest: yield* guest,
						ports: ai.layer,
						now: new Date().toISOString(),
						db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
					})
				);
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Create a quote' });
				const turn = yield* Effect.forkChild(Context.get(other, Agents).drain(c));
				yield* Deferred.await(started);
				yield* agent.stop(c);
				yield* Deferred.succeed(gate, undefined);
				yield* Fiber.join(turn);
				expect(yield* quotes(t, title)).toEqual([]);
				expect(ai.requests).toHaveLength(1);
				expect((yield* agent.conversation(c)).status).toBe('stopped');
				expect(
					(yield* agent.transcript(c)).some(
						(row) => row.state === 'running' || row.state === 'confirm'
					)
				).toBe(false);
			})
		)
	);
	it.live('Stop and immediate Resume never let an old worker write or release the new turn', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const resumed = yield* Deferred.make<void>(),
					finish = yield* Deferred.make<void>();
				const { agent, user, context, t } = yield* setup([
					(request) =>
						Stream.unwrap(
							Deferred.succeed(resumed, undefined).pipe(
								Effect.andThen(Deferred.await(finish)),
								Effect.as(say('New turn.')(request))
							)
						)
				]);
				const ann = yield* user('overlap', { team: 'rep' });
				const c = yield* agent.start({ owner: ann });
				const started = yield* Deferred.make<void>(),
					gate = yield* Deferred.make<void>();
				const title = randomUUID();
				const ai = cassette([
					(request) =>
						Stream.unwrap(
							Deferred.succeed(started, undefined).pipe(
								Effect.andThen(Deferred.await(gate)),
								Effect.as(useWrites({ 'quotes.create': [{ title }] })(request))
							)
						),
					say('Stale reply.')
				]);
				const other = yield* Layer.build(
					TestWorkspace.layer({
						manifest,
						guest: yield* guest,
						ports: ai.layer,
						now: new Date().toISOString(),
						db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
					})
				);
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Create a quote' });
				const turn = yield* Effect.forkChild(Context.get(other, Agents).drain(c));
				yield* Deferred.await(started);
				yield* agent.stop(c);
				const fresh = yield* Effect.forkChild(agent.resume(c));
				yield* Deferred.await(resumed);
				yield* Deferred.succeed(gate, undefined);
				yield* Fiber.join(turn);
				const oldWrites = yield* quotes(t, title);
				const status = (yield* agent.conversation(c)).status;
				if (status !== 'running') yield* agent.stop(c);
				yield* Deferred.succeed(finish, undefined);
				expect({ oldWrites, status }).toEqual({ oldWrites: [], status: 'running' });
				const result = yield* Fiber.join(fresh);
				expect(result.reply?.text).toBe('New turn.');
				expect(ai.requests).toHaveLength(1);
				expect((yield* agent.conversation(c)).status).toBe('idle');
				expect(
					(yield* agent.transcript(c)).some(
						(row) => row.state === 'running' || row.state === 'confirm'
					)
				).toBe(false);
			})
		)
	);
	for (const change of [
		'local',
		'demotion',
		'inactive',
		'team',
		'policy',
		'conflict',
		'cancel',
		'retained'
	] as const)
		it.live(
			`rechecks a held batch across workspace activations and scopes later consent (${change})`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { t, context, user, authority, agent: local, ai: localAi } = yield* setup([]);
						const member = yield* user('reviewer', { admin: true });
						const team = randomUUID();
						yield* t.db.write({ text: teams_sql({ [team]: { policies: ['rep'] } }), params: [] });
						const changeMember = (admin: boolean, active: boolean, group: string | null) =>
							t.db.write({
								text: 'UPDATE sys_user SET admin=$2, active=$3, team=$4, revision=revision+1 WHERE id=$1',
								params: [member, admin, active, group]
							});
						if (change === 'team' || change === 'policy') yield* changeMember(false, true, team);
						const reviewer = yield* authority(member);
						const ai = change === 'local' ? localAi : cassette();
						const agent =
							change === 'local'
								? local
								: Context.get(
										yield* Layer.build(
											TestWorkspace.layer({
												manifest,
												guest: yield* guest,
												ports: ai.layer,
												now: new Date().toISOString(),
												db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
											})
										),
										Agents
									);
						const ids = [randomUUID(), randomUUID()];
						for (const id of ids)
							yield* t.db.write({
								text: "INSERT INTO quotes(id, title, region) VALUES ($1, 'Initial', 'north')",
								params: [id]
							});
						const read = t.db.rows(
							Schema.Struct({ title: Schema.String, revision: Schema.Number }),
							{
								text: 'SELECT title, revision FROM quotes WHERE id IN ($1,$2) ORDER BY id',
								params: ids
							}
						);
						const conversation = yield* agent.start({ owner: member });
						const propose = Effect.fnUntraced(function* (revision: number) {
							ai.arm([
								useWrites({
									'quotes.update': ids.map((id) => ({
										target: { id, revision },
										set: { title: 'Reviewed' }
									}))
								}),
								say('Checked.')
							]);
							yield* agent.post({ conversation, as: { member }, text: 'Review both quotes' });
							yield* agent.drain(conversation);
							return required(
								(yield* agent.transcript(conversation)).find((r) => r.state === 'confirm')
							);
						});
						const held = yield* propose(1);
						expect(held.meta).toMatchObject({ scope: 'act:quotes.update' });
						if (change === 'policy')
							yield* t.db.write({
								text: teams_sql({ [team]: { policies: ['reader'] } }),
								params: []
							});
						else if (change === 'conflict')
							yield* t.db.write({
								text: "UPDATE quotes SET title='Other', revision=2 WHERE id=$1",
								params: [required(ids[0])]
							});
						else if (change === 'retained') yield* changeMember(false, true, team);
						else if (change !== 'cancel')
							yield* changeMember(false, change !== 'inactive', 'reader');
						const before = yield* read;
						yield* agent.confirm(held.id, change !== 'cancel', reviewer, { session: true });
						expect(yield* agent.confirm(held.id, true, reviewer).pipe(Effect.flip)).toMatchObject({
							_tag: 'AgentRefusal'
						});
						const decision = required(
							(yield* agent.transcript(conversation)).find((r) => r.id === held.id)
						);
						expect(decision.state).toBeNull();
						if (change === 'retained') {
							expect(yield* read).toEqual(ids.map(() => ({ title: 'Reviewed', revision: 2 })));
							expect(decision.meta).toMatchObject({ approved: true, session: true });
						} else {
							expect(yield* read).toEqual(before);
							expect(decision.meta).not.toHaveProperty('session');
						}
						// Even a successful grant belongs to the authority that made it.
						yield* changeMember(true, true, null);
						const next = yield* propose(change === 'retained' ? 2 : 1);
						expect(next.id).not.toBe(held.id);
						yield* agent.confirm(next.id, false, yield* authority(member));
					})
				)
		);
	it.live('a preview card needs the same preview and a still-authorized administrator', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const title = randomUUID();
				const { agent, t, user, authority } = yield* setup([
					useWrites({ 'quotes.create': [{ title }, { title }] })
				]);
				const admin = yield* user('previewer', { admin: true });
				const rep = yield* user('previewed', { team: 'rep' });
				const authorities = new Authorities(manifest, 'preview');
				const preview = (yield* preview_as(
					yield* authority(admin),
					authorities,
					t.db,
					'bootstrap',
					rep
				)).authority;
				const conversation = yield* agent.start({ owner: rep });
				yield* agent.post({ conversation, as: memberAs(rep, preview), text: 'Create both quotes' });
				yield* agent.drain(conversation);
				const held = required(
					(yield* agent.transcript(conversation)).find((r) => r.state === 'confirm')
				);
				expect(
					yield* agent.confirm(held.id, true, yield* authority(rep)).pipe(Effect.flip)
				).toMatchObject({ _tag: 'AgentRefusal' });
				yield* t.db.write({
					text: 'UPDATE sys_user SET admin=false, revision=revision+1 WHERE id=$1',
					params: [admin]
				});
				yield* agent.confirm(held.id, true, preview, { session: true });
				expect(yield* quotes(t, title)).toEqual([]);
				const settled = required(
					(yield* agent.transcript(conversation)).find((r) => r.id === held.id)
				);
				expect(settled.meta).not.toHaveProperty('session');
				expect(settled.content).toMatchObject({ result: { error: FIXED.stale } });
			})
		)
	);
	for (const revoke of [false, true])
		it.live(`a host task rechecks its human reviewer (revoked: ${revoke})`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const title = randomUUID();
					const { agent, t, user, authority } = yield* setup([
						useWrites({ 'quotes.create': [{ title }] }),
						say('Checked.')
					]);
					const member = yield* user('task-reviewer', { admin: true });
					const reviewer = yield* authority(member);
					const conversation = yield* agent.start({ kind: 'task' });
					yield* agent.post({
						conversation,
						as: { run: randomUUID(), policies: [], admin: true },
						author: 'system',
						text: 'Create one quote'
					});
					yield* agent.drain(conversation);
					const held = required(
						(yield* agent.transcript(conversation)).find((r) => r.state === 'confirm')
					);
					expect(held.meta).toMatchObject({ scope: 'task:act:quotes.create' });
					if (revoke)
						yield* t.db.write({
							text: 'UPDATE sys_user SET admin=false, revision=revision+1 WHERE id=$1',
							params: [member]
						});
					yield* agent.confirm(held.id, true, reviewer, { session: true });
					expect(yield* quotes(t, title)).toEqual(revoke ? [] : [{ title, created_by: member }]);
					const settled = required(
						(yield* agent.transcript(conversation)).find((r) => r.id === held.id)
					);
					expect(settled.meta).not.toHaveProperty('session');
					if (revoke) expect(settled.content).toMatchObject({ result: { error: FIXED.stale } });
				})
			)
		);
	for (const scenario of ['accept', 'revoked', 'lost'] as const)
		it.live(
			`checks the current grant before a held request goes out and settles once (${scenario})`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { agent, user, authority, t, hq, ai } = yield* setup([]);
						yield* linked(hq, t);
						const ann = yield* user('sender', { admin: true });
						const c = yield* agent.start({ owner: ann });
						const path = scenario === 'lost' ? '/lost' : '/accept';
						const payload = randomUUID();
						const code = `${forgeRequest('POST', path, payload)};
					${forgeRequest('POST', path, 'never')};`;
						ai.arm([use('run_js', { code }), say('Done reviewing.')]);
						const before = hq.sends.length;
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Submit once' });
						yield* agent.drain(c);
						const held = required(
							(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
						);
						expect(hq.sends).toHaveLength(before);
						if (scenario === 'revoked')
							yield* t.db.write({
								text: 'UPDATE sys_user SET admin = false, revision = revision + 1 WHERE id = $1',
								params: [ann]
							});
						const actor = yield* authority(ann);
						expect(actor.admin).toBe(scenario !== 'revoked');
						yield* agent.confirm(held.id, true, actor, { session: true });
						expect(
							(yield* agent.transcript(c)).find((row) => row.id === held.id)?.meta
						).not.toHaveProperty('session');
						expect(yield* agent.confirm(held.id, true, actor).pipe(Effect.flip)).toMatchObject({
							_tag: 'AgentRefusal'
						});
						expect(hq.sends.slice(before)).toEqual(scenario === 'revoked' ? [] : [payload]);
						const report = toolResults(required(ai.requests.at(-1))).at(-1);
						if (scenario === 'accept') expect(report).toMatchObject({ answer: 'received' });
						if (scenario === 'revoked')
							expect(report).toMatchObject({ error: expect.stringContaining('access') });
						if (scenario === 'lost')
							expect(report).toMatchObject({ error: expect.stringMatching(/unknown.*check/i) });
					})
				)
		);
	for (const scenario of ['agreed', 'declined', 'silent'] as const)
		it.live(
			`a script's MCP tool that asks first runs once the person agreed, and nobody is asked for one that is not there (${scenario})`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const { agent, user, authority, t, ai } = yield* setup([]);
						const notes = '0199a000-0000-7000-8000-0000000000f2',
							called: string[] = [];
						yield* Effect.acquireRelease(
							t.db.write({
								text: `INSERT INTO sys_integration (id, name, integration, configuration, status)
							VALUES ($1, 'Notes', 'mcp', '{"url":"https://notes.example/mcp","account":"workspace","policies":[],"tools":{}}', '{"state":"connected"}')`,
								params: [notes]
							}),
							() =>
								t.db
									.write({ text: 'DELETE FROM sys_integration WHERE id = $1', params: [notes] })
									.pipe(Effect.orDie)
						);
						t.fakes.links.answer = (_instance, op) => {
							const { op: kind, tool } = Schema.decodeUnknownSync(
								Schema.Struct({ op: Schema.String, tool: Schema.optionalKey(Schema.String) })
							)(op);
							if (kind === 'tools' && scenario === 'silent')
								return Effect.fail(
									new Unavailable({ facility: 'link', reason: 'the server does not answer' })
								);
							if (kind === 'tools')
								return Effect.succeed({
									account: 'workspace',
									listed: true,
									tools: [
										{
											name: 'tidy',
											description: 'Tidies',
											input: { type: 'object' },
											read_only: false,
											state: 'seen'
										}
									]
								});
							called.push(tool ?? kind);
							return Effect.succeed({ result: { tidied: 3 } });
						};
						const ann = yield* user('note-keeper', { admin: true });
						const c = yield* agent.start({ owner: ann });
						ai.arm([
							use('run_js', {
								code: `const { rows: [row] } = await ctx.query.sys_integration({ name: 'default', where: { id: { eq: '${notes}' }, integration: { eq: 'mcp' } } });
							return row === undefined ? null : await ctx.request(row.id, { tool: 'tidy' });`
							}),
							say('Done.')
						]);
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Tidy the notes' });
						yield* agent.drain(c);
						expect(called).toEqual([]);
						const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
						if (scenario === 'silent') {
							expect(held).toBeUndefined();
							expect(toolResults(required(ai.requests.at(-1))).at(-1)).toMatchObject({
								error: expect.stringContaining('offers no tool here now')
							});
							return;
						}
						yield* agent.confirm(required(held).id, scenario === 'agreed', yield* authority(ann));
						expect(called).toEqual(scenario === 'agreed' ? ['tidy'] : []);
						if (scenario === 'agreed')
							expect(toolResults(required(ai.requests.at(-1))).at(-1)).toMatchObject({
								answer: { tidied: 3 }
							});
					})
				)
		);
	it.live('only registered export files appear in receipts across three worker interruptions', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, context, t } = yield* setup([]);
				const ann = yield* user('export-restart', { admin: true });
				const c = yield* agent.start({ owner: ann });
				const inner = Context.get(context, TenantDb),
					files = Context.get(context, Files);
				const uploads: string[] = [];
				const name = randomUUID() + '.csv',
					text = 'item,count\nboxes,7\n';
				const summary = { name: 'summary.txt', text: '7 boxes' };
				const exportStep = (attempt: number) =>
					use('run_js', {
						code: `const attempt = ${attempt}; return { files: ${JSON.stringify([{ name, text }, summary])} };`
					});
				const inspect = (file: string) =>
					t.db.rows(Schema.Struct({ id: Schema.String, key: Schema.String }), {
						text: `SELECT f.id, f.key FROM sys_conversation c, jsonb_array_elements(c.outputs) o
					JOIN sys_file f ON f.id = o->>'id' WHERE c.id = $1 AND f.name = $2 AND f.created_by = $3`,
						params: [c, file, ann]
					});
				const boot = Effect.fnUntraced(function* (
					generation: number,
					ai: ReturnType<typeof cassette>
				) {
					const db = TenantDb.typed({
						...inner,
						// Stop before registration, after registration, then before the tool result.
						write: (sql, lock) => {
							const registering =
								sql.text.includes('INSERT INTO sys_file') && sql.params.includes(name);
							if (generation === 0 && registering) return Effect.interrupt;
							if (
								generation === 2 &&
								sql.text.includes('UPDATE sys_message m SET content =') &&
								sql.params.some(
									(p) => typeof p === 'string' && p.includes(name) && p.includes('"result"')
								)
							)
								return Effect.interrupt;
							return inner
								.write(sql, lock)
								.pipe(
									Effect.tap(() =>
										generation === 1 && registering ? Effect.interrupt : Effect.void
									)
								);
						}
					});
					return Context.get(
						yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								ports: Layer.merge(
									ai.layer,
									Layer.succeed(Files, {
										...files,
										put: (bytes, meta) =>
											files.put(bytes, meta).pipe(
												Effect.tap((blob) =>
													Effect.sync(() => {
														uploads.push(blob.key);
													})
												)
											)
									})
								),
								now: new Date(Date.now() + generation * 3600000).toISOString(),
								db: Layer.succeed(TenantDb, db)
							})
						),
						Agents
					);
				});
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Export the counts' });
				const interrupted = yield* boot(0, cassette([exportStep(0)]));
				expect(Exit.isFailure(yield* Effect.exit(interrupted.drain(c)))).toBe(true);
				expect(uploads).toHaveLength(1);
				const unlisted = required(uploads[0]);
				expect(new TextDecoder().decode(yield* files.get(unlisted, 1024))).toBe(text);
				expect(yield* inspect(name)).toEqual([]);
				expect(
					yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_file WHERE name = $1',
						params: [name]
					})
				).toEqual([]);
				const retry = cassette([exportStep(1)]);
				const first = yield* boot(1, retry);
				expect(Exit.isFailure(yield* Effect.exit(first.drain(c)))).toBe(true);
				const prior = toolResults(required(retry.requests[0])).at(-1);
				expect(prior).toMatchObject({ error: expect.any(String) });
				expect(prior).not.toHaveProperty('files');
				const saved = required((yield* inspect(name))[0]);
				expect(yield* inspect(summary.name)).toEqual([]);
				expect(uploads).toEqual([unlisted, saved.key]);
				const secondAi = cassette([exportStep(2)]);
				const second = yield* boot(2, secondAi);
				expect(Exit.isFailure(yield* Effect.exit(second.drain(c)))).toBe(true);
				const note = required((yield* inspect(summary.name))[0]);
				const ai = cassette([exportStep(3), say('Ready.'), exportStep(4), say('New export.')]);
				const next = yield* boot(3, ai);
				expect((yield* next.drain(c)).reply?.text).toBe('Ready.');
				expect(yield* inspect(name)).toEqual([saved]);
				expect(yield* inspect(summary.name)).toEqual([note]);
				expect(uploads).toEqual([unlisted, saved.key, note.key]);
				expect(toolResults(required(ai.requests[0])).at(-1)).toMatchObject({
					error: expect.any(String),
					files: [{ id: note.id, name: summary.name }]
				});
				for (const request of [required(secondAi.requests[0]), required(ai.requests[0])])
					expect(toolResults(request)).toContainEqual(
						expect.objectContaining({
							error: expect.any(String),
							files: [expect.objectContaining({ id: saved.id, name })]
						})
					);
				expect(new TextDecoder().decode(yield* files.get(saved.key, 1024))).toBe(text);
				expect(new TextDecoder().decode(yield* files.get(note.key, 1024))).toBe(summary.text);
				yield* next.post({
					conversation: c,
					as: { member: ann },
					text: 'Export again as a separate copy'
				});
				expect((yield* next.drain(c)).reply?.text).toBe('New export.');
				expect(new Set((yield* inspect(name)).map((row) => row.id)).size).toBe(2);
				expect(uploads).toHaveLength(5);
			})
		)
	);
	it.live(
		'an export downloads for its conversation only: owner bytes, a peer 404, signed out 401',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const name = randomUUID() + '.csv',
						text = 'item,total\nboxes,375\n';
					const { agent, user, authority, context, t } = yield* setup([
						use('run_js', { code: 'return { files: ' + JSON.stringify([{ name, text }]) + ' };' }),
						say('Exported.')
					]);
					const ann = yield* user('export-owner', { admin: true });
					const peer = yield* user('export-peer', { team: 'reader' });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Export the totals' });
					expect((yield* agent.drain(c)).reply?.text).toBe('Exported.');
					const file = required(
						(yield* t.db.rows(Schema.Struct({ id: Schema.String, sha256: Schema.String }), {
							text: `SELECT f.id, f.sha256 FROM sys_conversation c, jsonb_array_elements(c.outputs) o
					JOIN sys_file f ON f.id = o->>'id' WHERE c.id = $1 AND f.name = $2`,
							params: [c, name]
						}))[0]
					);
					const route = yield* route_fixture(context);
					const get = (as: Parameters<typeof route.handle>[0]) =>
						route.handle(as, new Request(`http://cell/__fuselage/files/${file.id}`));
					const own = yield* get(yield* authority(ann));
					expect(own.status).toBe(200);
					expect(own.headers.get('content-disposition')).toBe(
						`attachment; filename*=UTF-8''${encodeURIComponent(name)}`
					);
					const bytes = new Uint8Array(yield* Effect.promise(() => own.arrayBuffer()));
					expect(new TextDecoder().decode(bytes)).toBe(text);
					expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
					expect((yield* get(yield* authority(peer))).status).toBe(404);
					expect((yield* get(null)).status).toBe(401);
				})
			)
	);
	it.live(
		'a sent request with a lost local receipt survives two restarts without resubmitting',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([]);
					const { hq, user, authority, context, t } = fixture;
					const ann = yield* user('recovery-admin', { admin: true });
					const inner = Context.get(context, TenantDb);
					const payload = randomUUID(),
						before = hq.sends.length;
					const outage = DbError.make('08006', 'Lost the local receipt.');
					const broken = TenantDb.typed({
						...inner,
						write: (sql, lock) =>
							hq.sends.includes(payload) ? Effect.fail(outage) : inner.write(sql, lock)
					});
					const boot = Effect.fnUntraced(function* (
						db: typeof inner,
						ai: ReturnType<typeof cassette>
					) {
						const workspace = yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								ports: ai.layer,
								now: new Date().toISOString(),
								db: Layer.succeed(TenantDb, db)
							})
						);
						return {
							t: Context.get(workspace, TestWorkspace),
							agents: Context.get(workspace, Agents)
						};
					});
					const { agents: old, t: first } = yield* boot(
						broken,
						cassette([use('run_js', { code: `${forgeRequest('POST', '/accept', payload)};` })])
					);
					yield* linked(hq, t, first);
					const c = yield* old.start({ owner: ann });
					yield* old.post({ conversation: c, as: { member: ann }, text: 'Submit once' });
					yield* old.drain(c);
					const held = required((yield* old.transcript(c)).find((row) => row.state === 'confirm'));
					const actor = yield* authority(ann);
					expect(yield* old.confirm(held.id, true, actor).pipe(Effect.flip)).toBe(outage);
					expect(hq.sends.slice(before)).toEqual([payload]);
					expect(
						(yield* fixture.agent.transcript(c)).find((row) => row.id === held.id)?.state
					).toBe('approved');
					const ai = cassette([say('Check the destination first.')]);
					for (let generation = 0; generation < 2; generation++) {
						const { agents: next } = yield* boot(inner, ai);
						const card = (yield* next.transcript(c)).find((row) => row.id === held.id);
						expect(card).toMatchObject({
							state: null,
							content: { result: { error: FIXED.unreported } }
						});
						if (generation === 0)
							while (
								!(yield* next.transcript(c)).some(
									(row) => row.text === 'Check the destination first.'
								)
							)
								yield* Effect.sleep('5 millis');
						expect(ai.requests).toHaveLength(1);
						expect(yield* next.confirm(held.id, true, actor).pipe(Effect.flip)).toMatchObject({
							_tag: 'AgentRefusal'
						});
						expect(hq.sends.slice(before)).toEqual([payload]);
					}
				})
			)
	);
	it.live('settings holds native invitations for the administrator and confirms once', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, authority, t } = yield* setup([
					useCtx('settings.inviteMany', [
						{ invitations: [{ email: 'invited-by-norbius@example.test', team: 'rep' }] }
					]),
					say('Invitation created.')
				]);
				const ann = yield* user('invite-admin', { admin: true });
				const bob = yield* user('invite-other', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({
					conversation: c,
					as: { member: ann },
					text: 'Invite this member to the rep team'
				});
				yield* agent.drain(c);
				const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
				if (held === undefined) throw new Error('Expected invitation approval');
				const invitations = t.db.rows(
					Schema.Struct({ email: Schema.String, invited_by: Schema.String }),
					{
						text: 'SELECT email, invited_by FROM sys_invitation WHERE email = $1',
						params: ['invited-by-norbius@example.test']
					}
				);
				expect(yield* invitations).toEqual([]);
				expect(
					yield* agent
						.confirm(held.id, true, { ...(yield* authority(ann)), agent: { conversation: c } })
						.pipe(Effect.flip)
				).toMatchObject({ _tag: 'AgentRefusal' });
				expect(
					yield* agent.confirm(held.id, true, yield* authority(bob)).pipe(Effect.flip)
				).toMatchObject({ _tag: 'AgentRefusal' });
				yield* agent.confirm(held.id, true, yield* authority(ann));
				expect(yield* invitations).toEqual([
					{ email: 'invited-by-norbius@example.test', invited_by: ann }
				]);
				expect(
					yield* agent.confirm(held.id, true, yield* authority(ann)).pipe(Effect.flip)
				).toMatchObject({ _tag: 'AgentRefusal' });
				expect(yield* invitations).toHaveLength(1);
			})
		)
	);
	it.live(
		'a member update or a team write is never allowed for the session: each waits for its own card',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const bob = { id: '' };
					const setAdmin =
						(admin: boolean, revision: number): Step =>
						(request) =>
							useWrites({
								'sys_user.update': [{ target: { id: bob.id, revision }, set: { admin } }]
							})(request);
					const { agent, user, authority, t } = yield* setup([
						setAdmin(true, 1),
						say('Bob administers.'),
						setAdmin(false, 2),
						say('Asked.'),
						useWrites({ 'sys_team.create': [{ name: 'Night crew' }] }),
						say('Team made.'),
						useWrites({ 'sys_team.create': [{ name: 'Day crew' }] }),
						say('Asked.')
					]);
					const ann = yield* user('session-admin', { admin: true });
					bob.id = yield* user('session-bob');
					const c = yield* agent.start({ owner: ann });
					const card = (text: string) =>
						Effect.gen(function* () {
							yield* agent.post({ conversation: c, as: { member: ann }, text });
							yield* agent.drain(c);
							return (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
						});
					const admin = t.db.rows(Schema.Struct({ admin: Schema.Boolean }), {
						text: 'SELECT admin FROM sys_user WHERE id = $1',
						params: [bob.id]
					});
					const first = required(yield* card('Make Bob an administrator'));
					expect(first.meta).toMatchObject({ tag: 'confirm', scope: 'act:sys_user.update' });
					yield* agent.confirm(first.id, true, yield* authority(ann), { session: true });
					yield* agent.drain(c);
					expect(yield* admin).toEqual([{ admin: true }]);
					// "Allow similar" granted nothing: the next change waits for its own card
					const again = required(yield* card('Undo that'));
					expect(again.meta).toMatchObject({ scope: 'act:sys_user.update' });
					yield* agent.confirm(again.id, false, yield* authority(ann));
					yield* agent.drain(c);
					expect(yield* admin).toEqual([{ admin: true }]);
					const team = required(yield* card('Make a night crew team'));
					expect(team.meta).toMatchObject({ scope: 'act:sys_team.create' });
					yield* agent.confirm(team.id, true, yield* authority(ann), { session: true });
					yield* agent.drain(c);
					expect((yield* card('And a day crew'))?.meta).toMatchObject({
						scope: 'act:sys_team.create'
					});
					expect(
						yield* t.db.rows(Schema.Struct({ name: Schema.String }), {
							text: `SELECT name FROM sys_team WHERE name IN ('Night crew', 'Day crew')`,
							params: []
						})
					).toEqual([{ name: 'Night crew' }]);
				})
			)
	);
	for (const target of ['set_agent', 'set_retention', 'set_access'] as const)
		it.live(`rejects stale settings approvals and requires a fresh card (${target})`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, authority, t, context, ai } = yield* setup([]);
					const ann = yield* user('reviewer', { admin: true });
					const change =
						target === 'set_agent'
							? { system2: 'default' }
							: target === 'set_retention'
								? { runs_days: 120 }
								: { invitation_days: 30, session_days: 14 };
					const step = useCtx(`settings.${target}`, [change]);
					ai.arm([step, say('Review again.'), step, say('Done.')]);
					const c = yield* agent.start({ owner: ann });
					const card = Effect.gen(function* () {
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Make the change' });
						yield* agent.drain(c);
						return required((yield* agent.transcript(c)).find((row) => row.state === 'confirm'));
					});
					const original = yield* agentSettings(t.db);
					yield* Effect.addFinalizer(() => saveAgentSettings(t.db, original).pipe(Effect.orDie));
					if (target === 'set_retention' || target === 'set_access') {
						const key = target === 'set_retention' ? 'retention' : 'access';
						const clean = t.db.write({
							text: `DELETE FROM sys_config WHERE key = '${key}'`,
							params: []
						});
						yield* clean;
						yield* Effect.addFinalizer(() => clean.pipe(Effect.orDie));
					}
					const held = yield* card;
					if (target === 'set_agent')
						yield* saveAgentSettings(t.db, { ...original, monthly: 72, system2: null });
					else if (target === 'set_retention')
						yield* t.db.write({
							text: "INSERT INTO sys_config (key, value) VALUES ('retention', $1)",
							params: [JSON.stringify({ runs_days: 60, notifications_days: 30, hour: 3 })]
						});
					else
						yield* t.db.write({
							text: "INSERT INTO sys_config (key, value) VALUES ('access', $1)",
							params: [JSON.stringify({ invitation_days: 10, session_days: 10 })]
						});
					const changed = t.db.value(Schema.Boolean, {
						text:
							target === 'set_agent'
								? "SELECT (value::jsonb->>'system2') IS NOT DISTINCT FROM 'default' FROM sys_config WHERE key='agent'"
								: target === 'set_retention'
									? "SELECT value::jsonb->>'runs_days' = '120' FROM sys_config WHERE key='retention'"
									: "SELECT value::jsonb->>'invitation_days' = '30' AND value::jsonb->>'session_days' = '14' FROM sys_config WHERE key='access'",
						params: []
					});
					const actor = yield* authority(ann);
					yield* agent.confirm(held.id, true, actor);
					expect(yield* changed).toBe(false);
					expect(toolResults(required(ai.requests.at(-1))).at(-1)).toMatchObject({
						error: expect.stringMatching(/changed.*review/i)
					});
					const committed = Context.get(context, Audit).query({
						action: target,
						actor_id: ann,
						status: 'committed'
					});
					expect((yield* committed).rows).toHaveLength(0);
					yield* agent.confirm((yield* card).id, true, actor);
					expect(yield* changed).toBe(true);
					expect((yield* committed).rows).toHaveLength(1);
					if (target === 'set_agent') expect((yield* agentSettings(t.db)).monthly).toBe(72);
				})
			)
		);
	it.live(
		'rejects stale settings at the transaction boundary and cards without review evidence',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { context, user, authority } = yield* setup([]);
					const inner = Context.get(context, TenantDb);
					const original = yield* agentSettings(inner);
					yield* Effect.addFinalizer(() => saveAgentSettings(inner, original).pipe(Effect.orDie));
					yield* saveAgentSettings(inner, { ...original, monthly: 61, system2: null });
					let race = true;
					const db = TenantDb.typed({
						...inner,
						transaction: (batch) =>
							Effect.gen(function* () {
								if (
									race &&
									batch.statements.some((s) =>
										s.text.includes("INSERT INTO sys_config (key, value) VALUES ('agent'")
									)
								) {
									race = false;
									yield* saveAgentSettings(inner, { ...original, monthly: 62, system2: null });
								}
								return yield* inner.transaction(batch);
							})
					});
					const step = useCtx('settings.set_agent', [{ system2: 'default' }]);
					const ai = cassette([step, say('Review again.'), step, say('Need new evidence.')]);
					const workspace = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* guest,
							ports: ai.layer,
							now: new Date().toISOString(),
							db: Layer.succeed(TenantDb, db)
						})
					);
					const agent = Context.get(workspace, Agents);
					const ann = yield* user('concurrent-admin', { admin: true });
					const c = yield* agent.start({ owner: ann });
					for (const legacy of [false, true]) {
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Use default' });
						yield* agent.drain(c);
						const held = required(
							(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
						);
						if (legacy)
							yield* inner.write({
								text: "UPDATE sys_message SET meta = meta - 'revision' WHERE id = $1",
								params: [held.id]
							});
						yield* agent.confirm(held.id, true, yield* authority(ann));
						expect(race).toBe(false);
						expect(yield* agentSettings(inner)).toMatchObject({ monthly: 62, system2: null });
						expect(toolResults(required(ai.requests.at(-1))).at(-1)).toMatchObject({
							error: expect.stringMatching(/changed.*review/i)
						});
					}
					const committed = yield* Context.get(workspace, Audit).query({
						action: 'set_agent',
						actor_id: ann,
						status: 'committed'
					});
					expect(committed.rows).toHaveLength(0);
				})
			)
	);
	it.live(
		"an Assistant change keeps the spending limits and names a listed model; a member's is refused",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, authority, t } = yield* setup([
						use('run_js', {
							code: 'return await ctx.settings.set_agent(JSON.parse(input.change));',
							input: { change: JSON.stringify({ monthly: 1000 }) }
						}),
						useCtx('settings.set_agent', [{ system2: 'no-such-model' }]),
						useCtx('settings.set_agent', [{ system2: 'default', system: { automations: false } }]),
						say('Set.'),
						use('run_js', {
							code: 'return await ctx.settings.set_retention({ runs_days: 30 });'
						}),
						say('Refused.')
					]);
					const before = yield* agentSettings(t.db);
					yield* Effect.addFinalizer(() => saveAgentSettings(t.db, before).pipe(Effect.orDie));
					yield* saveAgentSettings(t.db, { ...before, monthly: 50 });
					const ann = yield* user('assistant-admin', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({
						conversation: c,
						as: { member: ann },
						text: 'Use the default model'
					});
					yield* agent.drain(c);
					// a spending limit and an unlisted model answer before any card
					expect(toolResults(required(sharedAi.requests[1])).at(-1)).toMatchObject({
						error: expect.stringContaining(
							'Spending limits are set by an administrator in Settings'
						)
					});
					expect(toolResults(required(sharedAi.requests[2])).at(-1)).toMatchObject({
						error: expect.stringContaining("The host lists no model 'no-such-model'")
					});
					const held = (yield* agent.transcript(c)).filter((row) => row.state === 'confirm');
					expect(
						held.map((row) => (row.meta?.tag === 'confirm' ? row.meta.scope : undefined))
					).toEqual(['settings:set_agent']);
					yield* agent.confirm(required(held[0]).id, true, yield* authority(ann));
					yield* agent.drain(c);
					expect(yield* agentSettings(t.db)).toMatchObject({
						monthly: 50,
						system2: 'default',
						system: { automations: false, monthly: SYSTEM_AGENTS.monthly, task: SYSTEM_AGENTS.task }
					});
					// a member changes no workspace setting
					const bob = yield* user('assistant-member');
					const mine = yield* agent.start({ owner: bob });
					yield* agent.post({ conversation: mine, as: { member: bob }, text: 'Keep runs a month' });
					yield* agent.drain(mine);
					expect(toolResults(required(sharedAi.requests.at(-1))).at(-1)).toMatchObject({
						error: expect.stringContaining(
							'Only a workspace administrator reads or changes workspace settings.'
						)
					});
					expect((yield* agent.transcript(mine)).some((row) => row.state === 'confirm')).toBe(
						false
					);
				})
			)
	);
	it.live(
		'an Assistant change during a provider outage says the listing is unavailable, not that no model is listed',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user } = yield* setup(
						[useCtx('settings.set_agent', [{ system2: 'default' }]), say('Later.')],
						Effect.fail(Port.failure('ai')(new Error('provider timed out')))
					);
					const ann = yield* user('assistant-outage', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({
						conversation: c,
						as: { member: ann },
						text: 'Use the default model'
					});
					yield* agent.drain(c);
					const answer = toolResults(required(sharedAi.requests[1])).at(-1);
					expect(answer).toMatchObject({
						error: expect.stringContaining('The host could not list its models just now')
					});
					expect(answer).not.toMatchObject({
						error: expect.stringContaining('The host lists no model')
					});
					expect((yield* agent.transcript(c)).some((row) => row.state === 'confirm')).toBe(false);
				})
			)
	);
	for (const fail of [false, true])
		it.live(
			`a confirmed compound act ${fail ? 'rolls back every entry on failure' : 'commits and reads back both entries'}`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const id = randomUUID(),
							existing = randomUUID(),
							title = `Atomic ${id}`;
						const { agent, user, authority, t, ai } = yield* setup([
							useWrites({
								'quotes.create': [{ id, title }],
								'quotes.update': [
									{
										target: { id: fail ? randomUUID() : existing, revision: 1 },
										set: { region: 'south' }
									}
								]
							}),
							say('Result checked.')
						]);
						yield* t.db.write({
							text: 'INSERT INTO quotes (id, title, region) VALUES ($1, $2, $3)',
							params: [existing, `${title} existing`, 'north']
						});
						const member = yield* user(`atomic-${id}`, { admin: true });
						const conversation = yield* agent.start({ owner: member });
						yield* agent.post({
							conversation,
							as: { member },
							text: 'Apply both changes together'
						});
						yield* agent.drain(conversation);
						const held = required(
							(yield* agent.transcript(conversation)).find((row) => row.state === 'confirm')
						);
						expect(yield* quotes(t, title)).toEqual([]);
						yield* agent.confirm(held.id, true, yield* authority(member));
						const stored = yield* t.db.rows(
							Schema.Struct({ title: Schema.String, region: Schema.String }),
							{
								text: 'SELECT title, region FROM quotes WHERE id = $1',
								params: [id]
							}
						);
						expect(stored).toEqual(fail ? [] : [{ title, region: 'north' }]);
						expect(
							yield* t.db.rows(Schema.Struct({ region: Schema.String }), {
								text: 'SELECT region FROM quotes WHERE id = $1',
								params: [existing]
							})
						).toEqual([{ region: fail ? 'north' : 'south' }]);
						const result = toolResults(required(ai.requests[1])).at(-1);
						if (!fail)
							expect(result).toMatchObject({
								answer: { kind: 'committed' },
								more: {
									stored: {
										quotes: {
											rows: expect.arrayContaining([
												expect.objectContaining({ id, title, region: 'north' }),
												expect.objectContaining({
													id: existing,
													title: `${title} existing`,
													region: 'south'
												})
											])
										}
									}
								}
							});
						else {
							expect(result).not.toMatchObject({ kind: 'committed' });
							expect(result).not.toMatchObject({ answer: { kind: 'committed' } });
						}
					})
				)
		);
	it.live(
		'resuming channel setup reads active bindings of the workspace channels for that provider',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const record = randomUUID(),
						other = randomUUID();
					const { agent, user, authority, t } = yield* setup([
						use('connect', {
							request: { capability: 'integration.create', integration: 'telegram' }
						}),
						say('Checked.')
					]);
					const ann = yield* user('channel-admin', { admin: true });
					yield* t.db.write({
						text: "INSERT INTO sys_envoy(id,name) VALUES ($1,'Front desk'),($2,'Other')",
						params: [record, other]
					});
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Open the form' });
					yield* agent.drain(c);
					const held = required(
						(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
					);
					yield* t.db.write({
						text: `INSERT INTO sys_integration(id,name,integration,status) VALUES
					('live','Live','telegram','{"state":"connected"}'),('former','Former','telegram',null),('elsewhere','Other','whatsapp',null)`,
						params: []
					});
					yield* t.db.write({
						text: `INSERT INTO sys_envoy_channel(id,envoy,integration,active) VALUES
					(gen_random_uuid(),$1,'live',true),(gen_random_uuid(),$1,'former',false),(gen_random_uuid(),$2,'elsewhere',true)`,
						params: [record, other]
					});
					yield* agent.confirm(held.id, true, yield* authority(ann));
					const message = required((yield* agent.transcript(c)).find((row) => row.id === held.id));
					const delivered = toolResults(required(sharedAi.requests.at(-1))).at(-1);
					expect(delivered).toEqual({
						resumed: true,
						workspaceConnections: [
							{
								id: 'former',
								name: 'Former',
								integration: 'telegram',
								state: 'unpaired',
								envoys: []
							},
							{
								id: 'live',
								name: 'Live',
								integration: 'telegram',
								state: 'connected',
								envoys: [record]
							}
						]
					});
					expect(message.content).toMatchObject({ result: delivered });
				})
			)
	);
	it.live('resume reports the current shared account separately from successful pairing', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, authority, t } = yield* setup([
					use('connect', { request: { capability: 'integration.create', integration: 'forge' } }),
					say('Checked.')
				]);
				const ann = yield* user('form-admin', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Open the form' });
				yield* agent.drain(c);
				const held = required((yield* agent.transcript(c)).find((row) => row.state === 'confirm'));
				yield* t.db.write({
					text: `INSERT INTO sys_integration(id, name, integration, owner) VALUES
					('shared-account','Shared','forge',null),('personal-account','Personal','personal_email',$1)`,
					params: [ann]
				});
				yield* agent.confirm(held.id, true, yield* authority(ann));
				const message = required((yield* agent.transcript(c)).find((row) => row.id === held.id));
				const delivered = toolResults(required(sharedAi.requests.at(-1))).at(-1);
				expect(delivered).toEqual({
					resumed: true,
					workspaceConnections: [
						{
							id: 'shared-account',
							name: 'Shared',
							integration: 'forge',
							state: 'unpaired',
							envoys: []
						}
					]
				});
				expect(message.content).toMatchObject({ result: delivered });
			})
		)
	);
	for (const scenario of ['connected', 'error', 'revoked', 'cancelled'] as const)
		it.live(`connection card resolves current access and state on ${scenario}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, authority, t } = yield* setup([
						use('connect', {
							request: { integration: 'forge', owner: 'workspace', name: 'Our code' }
						}),
						say('Checked.')
					]);
					const ann = yield* user('connect-admin', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({
						conversation: c,
						as: { member: ann },
						text: 'Read our private repository'
					});
					yield* agent.drain(c);
					const held = required(
						(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
					);
					if (held.meta?.tag !== 'confirm') throw new Error('Expected a connect card');
					const input = Schema.decodeUnknownSync(
						Schema.Struct({ instance: Schema.String, integration: Schema.Literal('forge') })
					)(held.meta.call.input);
					// Simulate host status independently of the answer on the card.
					yield* t.db.write({
						text: 'UPDATE sys_integration SET status = $2::jsonb WHERE id = $1',
						params: [
							input.instance,
							JSON.stringify({ state: scenario === 'error' ? scenario : 'connected' })
						]
					});
					const original = yield* authority(ann);
					if (scenario === 'revoked')
						yield* t.db.write({
							text: 'UPDATE sys_user SET admin = false, revision = revision + 1 WHERE id = $1',
							params: [ann]
						});
					yield* agent.confirm(held.id, scenario !== 'cancelled', original);
					const rows = yield* agent.transcript(c);
					const { result } = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(
						required(rows.find((row) => row.id === held.id)).content
					);
					if (scenario === 'revoked')
						expect(result).toEqual({ error: expect.stringContaining('access') });
					else if (scenario === 'cancelled')
						expect(result).toEqual({ declined: true, reason: expect.any(String) });
					else
						expect(result).toEqual({
							instance: input.instance,
							integration: 'forge',
							owner: 'workspace',
							state: scenario
						});
					expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: 'Checked.' });
					expect(JSON.stringify(rows)).not.toMatch(/"(credential|token)"/);
				})
			)
		);
	it.live(
		'a declined connect card answers cancelled and keeps the unpaired account its call made, with no credential; the model reads that same count',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, authority, t } = yield* setup([
						use('connect', {
							request: { integration: 'forge', owner: 'workspace', name: 'Declined' }
						}),
						use('describe_workspace', { names: ['system'] }),
						say('Cancelled.')
					]);
					const ann = yield* user('connect-decline', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({
						conversation: c,
						as: { member: ann },
						text: 'Connect the code host'
					});
					yield* agent.drain(c);
					const held = required(
						(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
					);
					if (held.meta?.tag !== 'confirm') throw new Error('Expected a connect card');
					const { instance } = Schema.decodeUnknownSync(Schema.Struct({ instance: Schema.String }))(
						held.meta.call.input
					);
					yield* agent.confirm(held.id, false, yield* authority(ann));
					const rows = yield* agent.transcript(c);
					expect(required(rows.find((row) => row.id === held.id)).content).toMatchObject({
						result: { declined: true, reason: expect.any(String) }
					});
					const accounts = yield* t.db.rows(
						Schema.Struct({ id: Schema.String, state: Schema.String, credentials: Schema.Number }),
						{
							text: `SELECT i.id, coalesce(i.status->>'state', 'unpaired') AS state,
								(SELECT count(*)::int FROM fus_credential c WHERE c.instance = i.id) AS credentials
								FROM sys_integration i WHERE i.owner IS NULL`,
							params: []
						}
					);
					expect(accounts.filter((row) => row.id === instance)).toEqual([
						{ id: instance, state: 'unpaired', credentials: 0 }
					]);
					const told = connectionsTold(required(sharedAi.requests.at(-1)));
					expect(told).toHaveLength(accounts.length);
					expect(told.filter((row) => row.id === instance)).toEqual([
						{ id: instance, state: 'unpaired' }
					]);
					expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: 'Cancelled.' });
				})
			)
	);
	it.live('a declined envoy.create card creates no envoy, channel, connection or secret', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, authority, t } = yield* setup([
					use('connect', { request: { capability: 'envoy.create' } }),
					say('Stopped.')
				]);
				const ann = yield* user('setup-decline', { admin: true });
				const counts = t.db.rows(
					Schema.Struct({
						envoys: Schema.Number,
						channels: Schema.Number,
						connections: Schema.Number,
						secrets: Schema.Number
					}),
					{
						text: `SELECT (SELECT count(*)::int FROM sys_envoy) AS envoys,
							(SELECT count(*)::int FROM sys_envoy_channel) AS channels,
							(SELECT count(*)::int FROM sys_integration) AS connections,
							(SELECT count(*)::int FROM sys_config WHERE key LIKE 'secret:%') AS secrets`,
						params: []
					}
				);
				const before = yield* counts;
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Open the form' });
				yield* agent.drain(c);
				const held = required((yield* agent.transcript(c)).find((row) => row.state === 'confirm'));
				yield* agent.confirm(held.id, false, yield* authority(ann));
				expect(toolResults(required(sharedAi.requests.at(-1))).at(-1)).toEqual({
					declined: true,
					reason: expect.any(String)
				});
				expect(yield* counts).toEqual(before);
			})
		)
	);
	it.live(
		'a connection pairs on its card: unpaired without a key, connected as the stored account, paused, unavailable once deleted, connected again; the model reads each count and never the key',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					const { agent, user, authority, t } = yield* build(ai, {}, [keyed]);
					const ann = yield* user('pairing-admin', { admin: true });
					const c = yield* agent.start({ owner: ann });
					const key = 'k-7f3a-sealed';
					const line = { integration: 'whatsapp', owner: 'workspace', name: 'Front desk line' };
					// one turn: the scripted model asks to connect, then reads the system listing
					const ask = (request: Json, text: string) =>
						Effect.gen(function* () {
							ai.arm([
								use('connect', { request }),
								use('describe_workspace', { names: ['system'] }),
								say('Noted.')
							]);
							yield* agent.post({ conversation: c, as: { member: ann }, text });
							yield* agent.drain(c);
							return (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
						});
					const resume = (card: MessageRow | undefined) =>
						Effect.gen(function* () {
							const held = required(card);
							yield* agent.confirm(held.id, true, yield* authority(ann));
							return Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Unknown }))(
								required((yield* agent.transcript(c)).find((row) => row.id === held.id)).content
							).result;
						});
					const instanceOf = (card: MessageRow | undefined) =>
						Schema.decodeUnknownSync(
							Schema.Struct({
								meta: Schema.Struct({
									call: Schema.Struct({ input: Schema.Struct({ instance: Schema.String }) })
								})
							})
						)(card).meta.call.input.instance;
					const stored = (instance: string) =>
						t.db.rows(
							Schema.Struct({
								state: Schema.String,
								account: Schema.NullOr(Schema.String),
								active: Schema.Boolean,
								credentials: Schema.Number
							}),
							{
								text: `SELECT coalesce(i.status->>'state', 'unpaired') AS state, i.status->>'account' AS account, i.active,
									(SELECT count(*)::int FROM fus_credential c WHERE c.instance = i.id) AS credentials
									FROM sys_integration i WHERE i.id = $1`,
								params: [instance]
							}
						);
					// what the model was told, checked against the shared connections stored
					const listed = Effect.gen(function* () {
						const told = connectionsTold(required(ai.requests.at(-1)));
						const accounts = yield* t.db.rows(Schema.Struct({ id: Schema.String }), {
							text: 'SELECT id FROM sys_integration WHERE owner IS NULL',
							params: []
						});
						expect(told.map((row) => row.id).toSorted()).toEqual(
							accounts.map((row) => row.id).toSorted()
						);
						return told;
					});

					const first = yield* ask(line, 'Connect the front desk line');
					const instance = instanceOf(first);
					expect(yield* Effect.flip(t.integrations.pair(instance, {}))).toMatchObject({
						message: expect.stringMatching(/key is required/)
					});
					const fact = { instance, integration: 'whatsapp', owner: 'workspace' };
					expect(yield* resume(first)).toEqual({ ...fact, state: 'unpaired' });
					expect(yield* stored(instance)).toEqual([
						{ state: 'unpaired', account: null, active: true, credentials: 0 }
					]);
					const unpaired = yield* listed;
					expect(unpaired).toHaveLength(3);
					expect(unpaired).toContainEqual({ id: instance, state: 'unpaired' });

					const second = yield* ask({ instance }, 'Try the front desk line again');
					yield* t.integrations.pair(instance, { key });
					expect(yield* resume(second)).toEqual({ ...fact, state: 'connected' });
					expect(yield* stored(instance)).toEqual([
						{
							state: 'connected',
							account: 'front-desk@keyed.test',
							active: true,
							credentials: expect.any(Number)
						}
					]);
					expect(required((yield* stored(instance))[0]).credentials).toBeGreaterThan(0);
					const connected = yield* listed;
					expect(connected).toHaveLength(3);
					expect(connected).toContainEqual({ id: instance, state: 'connected' });

					yield* t.db.write({
						text: 'UPDATE sys_integration SET active = false, revision = revision + 1 WHERE id = $1',
						params: [instance]
					});
					expect(yield* resume(yield* ask({ instance }, 'Is the front desk line up?'))).toEqual({
						...fact,
						state: 'paused'
					});
					const paused = yield* listed;
					expect(paused).toHaveLength(3);
					expect(paused).toContainEqual({ id: instance, state: 'paused' });

					const remove: Record<string, Json> = {
						'sys_integration.delete': [{ target: { id: instance } }]
					};
					expect((yield* (yield* t.as(yield* authority(ann))).wire_act(remove)).kind).toBe(
						'committed'
					);
					expect(yield* ask({ instance }, 'And now?')).toBeUndefined();
					expect(toolResults(required(ai.requests.at(-1))).at(-2)).toEqual({
						error: 'Connection unavailable.'
					});
					expect(yield* stored(instance)).toEqual([]);
					const gone = yield* listed;
					expect(gone).toHaveLength(2);
					expect(gone.map((row) => row.id)).not.toContain(instance);

					const again = yield* ask(line, 'Connect the front desk line again');
					const next = instanceOf(again);
					expect(next).not.toBe(instance);
					yield* t.integrations.pair(next, { key });
					expect(yield* resume(again)).toEqual({ ...fact, instance: next, state: 'connected' });
					expect(yield* stored(next)).toEqual([
						{
							state: 'connected',
							account: 'front-desk@keyed.test',
							active: true,
							credentials: expect.any(Number)
						}
					]);
					const reconnected = yield* listed;
					expect(reconnected).toHaveLength(3);
					expect(reconnected).toContainEqual({ id: next, state: 'connected' });

					// the last request carries the whole conversation: neither it nor a stored row holds what was typed on the card
					const kept = yield* t.db.rows(Schema.Struct({ row: Schema.String }), {
						text: 'SELECT to_jsonb(m)::text AS row FROM sys_message m WHERE m.conversation = $1',
						params: [c]
					});
					expect(kept.length).toBeGreaterThan(0);
					expect(
						JSON.stringify(ai.requests) + kept.map((message) => message.row).join('')
					).not.toContain(key);
				})
			)
	);
	it.live(
		'host approvals expire once at the next turn and disappear from the live transcript',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					ai.arm([
						use('request_publish', {}),
						say('Waiting for approval.'),
						say('Previous request rejected.')
					]);
					const pending = new Set<string>();
					let starts = 0;
					const { agent, user } = yield* build(ai, {
						on_turn_start: async () => {
							starts++;
							const ids = [...pending];
							pending.clear();
							return ids;
						},
						host_tools: [
							{
								name: 'request_publish',
								description: 'Fixture publish request',
								behavior: {},
								input: { type: 'object', properties: {}, additionalProperties: false },
								read_only: true,
								call: async () => {
									pending.add('request');
									return { approval: { id: 'request' } };
								}
							}
						]
					});
					const ann = yield* user('host-approval', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Publish' });
					yield* agent.drain(c);
					const held = (yield* agent.transcript(c)).find(
						(row) => transcriptRow(row, true, false)?.tool?.approval === 'request'
					);
					if (held === undefined) throw new Error('Expected a host approval');
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Start a new turn' });
					yield* agent.drain(c);
					expect(starts).toBe(2);
					expect(pending.size).toBe(0);
					const settled = (yield* agent.transcript(c)).find((row) => row.id === held.id);
					if (settled === undefined) throw new Error('Missing settled tool');
					// the call's own result stays as it was answered; the expiry is recorded beside it
					expect(settled).toMatchObject({
						content: {
							result: { approval: { id: 'request' } },
							approval_result: { declined: true }
						}
					});
					expect(transcriptRow(settled, true, false)?.tool?.approval).toBeUndefined();
				})
			)
	);
	it.live(
		'a background job or sub-agent completion does not auto-reject a pending Studio approval; host notice wakes it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					ai.arm([
						use('workspace_slow', {}),
						use('request_publish', {}),
						say('Sub-agent and job noted.'),
						say('Merge finished and job reported.')
					]);
					const pending = new Set<string>();
					let starts = 0;
					const { agent, user, t } = yield* build(ai, {
						host_inline_ms: 200,
						on_turn_start: async () => {
							starts++;
							const ids = [...pending];
							pending.clear();
							return ids;
						},
						host_tools: [
							{
								name: 'workspace_slow',
								description: 'Slow background job',
								behavior: {},
								input: { type: 'object', properties: {}, additionalProperties: false },
								read_only: true,
								call: (_input, _ctx, signal) =>
									new Promise((resolve) => {
										if (signal.aborted) {
											resolve({ aborted: true });
											return;
										}
										signal.addEventListener(
											'abort',
											() => {
												resolve({ aborted: true });
											},
											{ once: true }
										);
									})
							},
							{
								name: 'request_publish',
								description: 'Fixture Studio approval request',
								behavior: {},
								input: { type: 'object', properties: {}, additionalProperties: false },
								read_only: true,
								call: async () => {
									pending.add('merge-ask');
									return { approval: { id: 'merge-ask' } };
								}
							}
						]
					});
					const ann = yield* user('studio-approval-hold', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Run and publish' });
					yield* agent.drain(c);
					// When the turn paused on request_publish, workspace_slow's interruption queued a late system job note
					// and kicked drain(c). That wake must hold without calling on_turn_start or rejecting merge-ask.
					yield* Effect.sleep('40 millis');
					expect(starts).toBe(1);
					expect(pending.has('merge-ask')).toBe(true);
					// A queued sub-agent report must also hold without rejecting the pending Studio approval.
					yield* t.db.write({
						text: `INSERT INTO sys_message (id, conversation, seq, role, content, text, preview, state, mode, "as", author, meta)
							VALUES (uuidv7()::text, $1, (SELECT coalesce(max(seq), 0) + 1 FROM sys_message WHERE conversation = $1), 'user', '{"text":"sub-agent done"}'::jsonb, 'sub-agent done', 'sub-agent done', 'queued', 'agent', $2::jsonb, 'sub-agent', '{"tag":"report","conversation":"child-1"}'::jsonb)`,
						params: [c, JSON.stringify({ member: ann })]
					});
					const heldDrain = yield* agent.drain(c);
					expect(heldDrain.ran).toBe(false);
					expect(starts).toBe(1);
					expect(pending.has('merge-ask')).toBe(true);
					const held = (yield* agent.transcript(c)).find(
						(row) => transcriptRow(row, true, false)?.tool?.approval === 'merge-ask'
					);
					expect(held).toBeDefined();
					// Once the host records the person's decision via notify, the conversation wakes cleanly.
					pending.delete('merge-ask');
					yield* agent.notify({
						conversation: c,
						id: 'approval-merge-ask',
						text: 'The merge was approved and is live.'
					});
					while (
						(yield* agent.conversation(c)).status !== 'idle' ||
						!(yield* agent.transcript(c)).some(
							(r) => r.role === 'assistant' && r.text === 'Merge finished and job reported.'
						)
					)
						yield* Effect.sleep('10 millis');
					expect((yield* agent.transcript(c)).at(-1)).toMatchObject({
						role: 'assistant',
						text: 'Merge finished and job reported.'
					});
				})
			)
	);
	it.live(
		'alternating an unrelated successful read with a failing tool call still trips the repeat-failure guard',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let editCalls = 0;
					const { agent, user } = yield* setupHost(
						[
							use('fixture_edit', { path: 'a.ts' }),
							use('fixture_read', { path: 'a.ts' }),
							use('fixture_edit', { path: 'a.ts' }),
							use('fixture_read', { path: 'a.ts' }),
							use('fixture_edit', { path: 'a.ts' }),
							use('fixture_read', { path: 'a.ts' }),
							use('fixture_edit', { path: 'a.ts' }),
							say('Stopped retrying the same edit.')
						],
						{
							fixture_edit: () => {
								editCalls++;
								return { error: 'old_string not found' };
							}
						}
					);
					const ann = yield* user('repeat-failure-guard', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Edit a.ts' });
					yield* agent.drain(c);
					expect(editCalls).toBe(3);
					const skipped = (yield* agent.transcript(c)).find(
						(row) =>
							row.role === 'tool' &&
							row.content.name === 'fixture_edit' &&
							JSON.stringify(row.content.result).includes('already failed several times')
					);
					expect(skipped).toBeDefined();
				})
			)
	);
	it.live('a passing workspace_diagnose does not reset workspace_test red-check loop guard', () =>
		Effect.scoped(
			Effect.gen(function* () {
				let testRuns = 0;
				const { agent, user } = yield* setupHost(
					Array.from({ length: 7 }, () => [
						use('workspace_test', {}),
						use('workspace_diagnose', {})
					]).flat(),
					{
						workspace_test: () => ({ failing: 2, tests: { failed: 2 }, rounds: ++testRuns }),
						workspace_diagnose: () => ({ failing: 0, ok: true })
					}
				);
				const ann = yield* user('scoped-red-checks', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Fix failing tests' });
				yield* agent.drain(c);
				expect(testRuns).toBe(5);
				expect((yield* agent.transcript(c)).at(-1)?.text).toContain('the checks kept failing');
			})
		)
	);
	it.live('a background tool answers at once and its result arrives as a system message', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const ai = cassette();
				ai.arm([use('workspace_test', {}), say('Tests are running.'), say('They failed: fixing.')]);
				const finish = yield* Deferred.make<void>();
				const { agent, user } = yield* build(ai, {
					// the call goes to the background after this wait, not the 30 s default
					host_inline_ms: 10,
					host_tools: [
						{
							name: 'workspace_test',
							description: 'Fixture tests',
							behavior: {},
							input: { type: 'object', properties: {}, additionalProperties: false },
							read_only: true,
							call: async () => {
								await Effect.runPromise(Deferred.await(finish));
								return { tests: { failed: 1 }, error: '1 failing: adds up' };
							}
						}
					]
				});
				const ann = yield* user('background', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Run them' });
				const turn = yield* Effect.forkChild(agent.drain(c));
				while (!(yield* agent.transcript(c)).some((r) => r.role === 'tool' && r.state === null))
					yield* Effect.sleep('5 millis');
				const step = (yield* agent.transcript(c)).find((r) => r.role === 'tool');
				expect(JSON.stringify(step?.content)).toContain('Still running');
				yield* Deferred.succeed(finish, undefined);
				yield* Fiber.join(turn);
				const alert = (yield* agent.transcript(c)).find((r) =>
					r.text?.includes('finished] workspace_test')
				);
				expect(alert).toMatchObject({ role: 'system' });
				// the result itself, not a pointer to it; and red tests are the agent's to fix
				expect(alert?.text).toContain('1 failing: adds up');
				expect(alert?.text).not.toContain('tell the person');
			})
		)
	);
	it.live('a refused read names everything wrong with it at once', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const invalid = { omit: ['nope', 'nada'] };
				const { agent, user, ai } = yield* setup([
					readInput('quotes', invalid),
					readInput('sys_user', { omit: ['nope'] }),
					useRead('quotes', invalid),
					say('Done.')
				]);
				const ann = yield* user('refused', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Read them' });
				yield* agent.drain(c);
				const [fields, roots] = [
					toolResults(required(ai.requests[1]))[0],
					toolResults(required(ai.requests[2]))[1]
				];
				expect(toolResults(required(ai.requests[3]))[2]).toMatchObject({
					error: 'TypeScript found 1 error; the script did not run.',
					diagnostics: [
						{
							message: expect.stringMatching(/"nope".*"nada".* is not assignable to type .*"title"/)
						}
					]
				});
				expect(JSON.stringify(fields)).toContain(
					"'nope', 'nada' is nothing to omit from 'default'"
				);
				expect(JSON.stringify(roots)).toContain("'nope' is nothing to omit from");
			})
		)
	);
	it.live('skips an unchanged over-budget script immediately and allows smaller work', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const batch = (length: number) => ({
					code: `return (await Promise.all(Array.from({length:${length}}, () => ctx.query.quotes({ name: 'default',limit:1})))).length;`
				});
				const oversized = batch(RUN_JS.toolCalls + 1);
				const { agent, user, ai } = yield* setup([
					use('run_js', oversized, 'too-wide'),
					use('run_js', oversized, 'same'),
					use('run_js', batch(2 * RUN_JS.batch + 1), 'small'),
					say('Done.')
				]);
				const ann = yield* user('limited', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Summarize the quotes' });
				yield* agent.drain(c);
				const results = toolResults(required(ai.requests[3]));
				expect(results[0]).toMatchObject({ limit: 'calls' });
				expect(results[1]).toMatchObject({ error: expect.stringContaining('Not run') });
				// (past what is answered at a time, its calls take turns)
				expect(results[2]).toBe(String(2 * RUN_JS.batch + 1));
				const instructions = required(ai.requests[0]).system;
				expect(instructions).toContain(HOST_LIMITS.guestCpuMs / 1000 + ' s CPU');
				expect(instructions).toContain(HOST_LIMITS.guestMemoryMiB + ' MiB');
			})
		)
	);
	it.live('a person’s turn never waits for the host’s memory', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user } = yield* setupHost([
					use('fixture_read', { path: 'a' }),
					use('fixture_read', { path: 'b' }),
					say('Done.')
				]);
				const ann = yield* user('steps', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Read two files' });
				const { reply } = yield* agent
					.drain(c)
					.pipe(Effect.provideService(RunUnits, { next: () => Effect.never }));
				expect(reply?.text).toBe('Done.');
			})
		)
	);
	it.live('edit and test rounds that stay red are stopped, with no coaching note first', () =>
		Effect.scoped(
			Effect.gen(function* () {
				let validations = 0;
				const { agent, user } = yield* setupHost(
					Array.from({ length: 8 }, (_, n) => [
						use('workspace_write', { path: 'tests/a.test.ts', content: `round ${n}` }),
						use('workspace_diagnose', { only: 'tests' })
					]).flat(),
					{
						workspace_write: () => ({ saved: ['tests/a.test.ts'] }),
						workspace_diagnose: () => ({ error: 'A test failed.', rounds: ++validations })
					}
				);
				const ann = yield* user('red-rounds', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Add the test' });
				yield* agent.drain(c);
				const rows = yield* agent.transcript(c);
				expect(validations).toBe(5);
				// no coaching note between the rounds: only the conversation's catalogue
				expect(
					rows.filter(
						(r) =>
							r.role === 'system' && !(r.meta?.tag === 'note' && r.meta.catalogue !== undefined)
					)
				).toEqual([]);
				expect(rows.at(-1)?.text).toContain('the checks kept failing');
			})
		)
	);
	it.live('asks the person and ends the turn instead of guessing', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user } = yield* setup([
					use('ask', {
						question: 'Which pages should this workspace have?',
						options: ['Dashboard + Reports', 'Something else']
					})
				]);
				const ann = yield* user('asks', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Build the portfolio' });
				yield* agent.drain(c);
				const rows = yield* agent.transcript(c);
				const last = rows.filter((row) => row.role === 'assistant').at(-1);
				expect(last?.meta).toMatchObject({ tag: 'reply', asked: true });
				expect(last?.meta).toMatchObject({
					question: {
						question: 'Which pages should this workspace have?',
						items: [
							{
								prompt: 'Which pages should this workspace have?',
								kind: 'single',
								options: ['Dashboard + Reports', 'Something else']
							}
						]
					}
				});
				// channels receive the question in plain words; the shell keeps its choices as controls
				expect(last?.text).toBe(
					'Which pages should this workspace have?\n\n1. Dashboard + Reports\n\n2. Something else'
				);
				expect(
					rows.some(
						(row) => row.role === 'tool' && JSON.stringify(row.content).includes('"name":"ask"')
					)
				).toBe(true);
			})
		)
	);
	it.live('red checks whose failures change run to run are never stopped', () =>
		Effect.scoped(
			Effect.gen(function* () {
				let validations = 0;
				// a build's runs: each fixes what the last found while new work adds failures of its own
				const counts = [1, 8, 28, 1, 13, 5, 8, 2, 1, 12];
				const { agent, user } = yield* setupHost(
					Array.from({ length: counts.length }, (_, n) => [
						use('workspace_write', { path: 'src/a.ts', content: `round ${n}` }),
						use('workspace_diagnose', {})
					]).flat(),
					{
						workspace_write: () => ({ saved: ['src/a.ts'] }),
						workspace_diagnose: () => {
							const failing = counts[validations++] ?? 1;
							return { failing, rounds: 1, types: { total: failing, diagnostics: [] } };
						}
					}
				);
				const ann = yield* user('falling-rounds', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Fix the types' });
				yield* agent.drain(c);
				const rows = yield* agent.transcript(c);
				expect(validations).toBe(counts.length);
				expect(rows.some((r) => r.text?.includes('the checks kept failing'))).toBe(false);
			})
		)
	);
	it.live(
		'an in-app conversation hears each workspace event its person hears, once, at its next step',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					ai.arm([say('Noted.'), say('Still here.'), say('Noted again.'), say('Hello, Ben.')]);
					const published: WorkspaceNote[] = [];
					const { agent, user } = yield* build(ai, {
						events: async (since) => published.filter((e) => Date.parse(e.at) > Date.parse(since))
					});
					const ann = yield* user('events', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Hello' });
					const merged = {
						id: 'merged-1',
						at: new Date(Date.now() + 60_000).toISOString(),
						title: 'Ann merged change !3 "Ping"',
						to: 'everyone'
					} satisfies WorkspaceNote;
					published.push(merged);
					yield* agent.drain(c);
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Again' });
					yield* agent.drain(c);
					const heard = (yield* agent.transcript(c)).filter((row) => row.meta?.tag === 'event');
					expect(heard.map((row) => row.text)).toEqual([
						`Workspace event (${merged.at}): ${merged.title}`
					]);
					// the first step's request carries it; the next turn's step hears nothing new
					expect(JSON.stringify(ai.requests[0])).toContain('Workspace event (');
					const later = {
						id: 'maintenance-1',
						at: new Date(Date.now() + 120_000).toISOString(),
						title: 'Maintenance at 2026-11-05 03:00 UTC',
						body: 'The workspace may pause briefly.',
						to: 'admins'
					} satisfies WorkspaceNote;
					published.push(later);
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Once more' });
					yield* agent.drain(c);
					expect(
						(yield* agent.transcript(c))
							.filter((row) => row.meta?.tag === 'event')
							.map((row) => row.meta?.tag === 'event' && row.meta.at)
					).toEqual([merged.at, later.at]);
					// a member who is no administrator is told neither an administrators' event nor another member's
					published.push({ id: 'theirs-1', at: later.at, title: 'Ann alone', to: { member: ann } });
					const ben = yield* user('events-reader');
					const own = yield* agent.start({ owner: ben });
					yield* agent.post({ conversation: own, as: { member: ben }, text: 'Hello' });
					yield* agent.drain(own);
					expect(
						(yield* agent.transcript(own))
							.filter((row) => row.meta?.tag === 'event')
							.map((row) => row.text)
					).toEqual([`Workspace event (${merged.at}): ${merged.title}`]);
				})
			)
	);
	it.live('a write of no rows answers the agent, never a confirmation card', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user } = yield* setup([
					useCtx('settings.inviteMany', [{ invitations: [] }]),
					say('Nothing to do.')
				]);
				const ann = yield* user('empty-act', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Invite nobody' });
				yield* agent.drain(c);
				const rows = yield* agent.transcript(c);
				expect(rows.some((row) => row.state === 'confirm')).toBe(false);
				expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: 'Nothing to do.' });
			})
		)
	);
	it.live('a new turn rejects an unanswered tool confirmation and refuses a late approval', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, authority, t } = yield* setup([
					useCtx('run', ['quotes_mark', { title: 'Never created' }]),
					say('Understood, cancelled.')
				]);
				const ann = yield* user('new-turn', { team: 'rep' });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Mark this quote' });
				yield* agent.drain(c);
				const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
				if (held === undefined) throw new Error('Expected a confirmation');
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Start over' });
				yield* agent.drain(c);
				expect((yield* agent.transcript(c)).find((row) => row.id === held.id)).toMatchObject({
					state: null,
					content: { result: { declined: true, reason: 'A new turn started before approval.' } }
				});
				expect(
					yield* agent.confirm(held.id, true, yield* authority(ann)).pipe(Effect.flip)
				).toMatchObject({ _tag: 'AgentRefusal' });
				expect(yield* quotes(t, 'Never created')).toEqual([]);
			})
		)
	);
	it.live('cards of one step wait for every answer before the turn resumes', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const invite = (email: string) => ({
					id: randomUUID(),
					name: 'run_js',
					input: {
						code: `return await ctx.settings.inviteMany(${JSON.stringify({ invitations: [{ email, team: 'rep' }] })});`
					}
				});
				const both: Step = () =>
					answer({
						content: '',
						tool_calls: [invite('first-card@example.test'), invite('second-card@example.test')],
						finish: 'tool',
						usage: { input: 10, output: 5 }
					});
				const { agent, user, authority, t } = yield* setup([both, say('Both invited.')]);
				const ann = yield* user('two-cards', { admin: true });
				const c = yield* agent.start({ owner: ann });
				yield* agent.post({ conversation: c, as: { member: ann }, text: 'Invite both' });
				yield* agent.drain(c);
				const [first, second] = (yield* agent.transcript(c)).filter(
					(row) => row.state === 'confirm'
				);
				if (first === undefined || second === undefined)
					throw new Error('Expected two confirmations');
				yield* agent.confirm(first.id, true, yield* authority(ann));
				// a wake that is not the person's own message leaves the waiting card alone
				yield* agent.drain(c);
				expect((yield* agent.transcript(c)).find((row) => row.id === second.id)?.state).toBe(
					'confirm'
				);
				yield* agent.confirm(second.id, true, yield* authority(ann));
				const invited = yield* t.db.rows(Schema.Struct({ email: Schema.String }), {
					text: `SELECT email FROM sys_invitation WHERE email LIKE '%-card@example.test' ORDER BY email`,
					params: []
				});
				expect(invited.map((row) => row.email)).toEqual([
					'first-card@example.test',
					'second-card@example.test'
				]);
				expect((yield* agent.transcript(c)).at(-1)).toMatchObject({
					role: 'assistant',
					text: 'Both invited.'
				});
			})
		)
	);
	it.live(
		'learns from committed work across chats and forgets on expiry, withdrawal or a different actor',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, ai, authority, t, user } = yield* setup([
						useWrites({ 'quotes.create': [{ title: 'Private desk' }] }),
						say('Done.')
					]);
					const ann = yield* user('ann', { team: 'rep' });
					const bob = yield* user('bob', { team: 'rep' });
					const run = (member: string) =>
						Effect.gen(function* () {
							const conversation = yield* agent.start({ owner: member });
							yield* agent.post({
								conversation,
								as: { member },
								text: 'Continue',
								author: 'Member'
							});
							yield* agent.drain(conversation);
							return conversation;
						});
					const original = yield* run(ann);
					yield* approveHeld({ agent, authority }, original, ann);
					const sees = (member: string) =>
						Effect.gen(function* () {
							ai.arm([say('Ready.')]);
							yield* run(member);
							const text = JSON.stringify(required(ai.requests[0]).messages);
							expect(text).not.toContain('Private desk');
							return text.includes('Recent committed work: model:quotes');
						});
					expect(yield* sees(ann)).toBe(true);
					expect(yield* sees(bob)).toBe(false);
					for (const [age, visible] of [
						[1, true],
						[7, false],
						[-1, false],
						[3, true]
					] as const) {
						yield* t.db.write({
							text: "UPDATE sys_message SET created_at = now() - $2::int * interval '1 day' WHERE conversation = $1 AND role = 'assistant'",
							params: [original, age]
						});
						expect(yield* sees(ann)).toBe(visible);
					}
					for (const archived of [true, false]) {
						yield* t.db.write({
							text: 'UPDATE sys_conversation SET archived_at = CASE WHEN $2 THEN now() END WHERE id = $1',
							params: [original, archived]
						});
						expect(yield* sees(ann)).toBe(!archived);
					}
					yield* t.db.write({
						text: "UPDATE sys_user SET team = 'reader', revision = revision + 1 WHERE id = $1",
						params: [ann]
					});
					expect(yield* sees(ann)).toBe(false);
				})
			)
	);

	it.live(
		'acts as the member once approved, records tool rows, and ends on a reply carrying its receipts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([
						useWrites({ 'quotes.create': [{ title: 'Desk' }] }),
						say('Created the Desk quote.')
					]);
					return yield* Effect.gen(function* () {
						const { t, ai, agent, user, observe } = fixture;
						const ann = yield* user('ann', { team: 'rep' });
						const c = yield* agent.start({ owner: ann });
						const published = yield* observe(ann, c);
						yield* agent.post({
							conversation: c,
							as: { member: ann },
							text: 'Make a quote for a desk',
							author: 'Ann'
						});
						yield* agent.drain(c);
						expect(yield* quotes(t, 'Desk')).toEqual([]);
						const { reply } = yield* approveHeld(fixture, c, ann);
						expect(yield* quotes(t, 'Desk')).toEqual([{ title: 'Desk', created_by: ann }]);
						expect(reply?.text).toBe('Created the Desk quote.');
						expect(reply?.meta).toMatchObject({
							tag: 'reply',
							receipts: [{ outcome: 'committed', callable: 'quotes.create' }]
						});
						expect(required(ai.requests[0]).messages[0]).toEqual({
							role: 'user',
							content: '[Ann] Make a quote for a desk'
						});
						expect(required(ai.requests[0]).system).toContain('Staff brief.');
						expect(required(ai.requests[0]).system).not.toContain('Customer brief.');
						expect(jsonResult(toolResults(required(ai.requests[1]))[0])).toMatchObject({
							answer: { kind: 'committed' }
						});
						// the conversation's status reaches the live lane as the turn runs and settles
						yield* published.settled;
						expect(
							published
								.conversations()
								.map((row) => row.status)
								.slice(-2)
						).toEqual(['running', 'idle']);
						// the tool call row reached the live lane (coalesced within one batch or streamed as running -> null)
						const tool = published.messages().filter((row) => row.role === 'tool');
						expect(tool.length).toBeGreaterThanOrEqual(1);
						expect(tool.at(-1)?.state).toBeNull();
						expect(new Set(tool.map((x) => x.id)).size).toBe(1);
						expect(required(tool.at(-1)).tool).toMatchObject({
							name: 'run_js',
							args: expect.stringContaining('create.quotes'),
							ms: expect.any(Number)
						});
						expect((yield* agent.conversation(c)).status).toBe('idle');
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live(
		'task runs a sub-agent in the background; its report wakes the idle parent, which reads what it wrote',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const gate = yield* Deferred.make<void>();
					const texts = (request: AiRequest) =>
						request.messages.flatMap((message) =>
							typeof message.content === 'string' ? [message.content] : []
						);
					// one script for both: the sub-agent has no `task`, and waits on the gate until the parent's turn ended
					const route: Step = (request) => {
						const seen = JSON.stringify(request.messages);
						if (!toolNames(request).includes('task'))
							return seen.includes('Task lamp')
								? request.messages.some((message) => message.role === 'tool')
									? say('Checked the Task lamp quotes.')(request)
									: Stream.unwrap(
											Deferred.await(gate).pipe(Effect.as(useRead('quotes', { limit: 5 })(request)))
										)
								: say('Unexpected.')(request);
						const report = texts(request)
							.map((text) => /<task id="([^"]+)" state="completed">/.exec(text))
							.find((m) => m !== null);
						if (report === undefined)
							return seen.includes('Background task started')
								? say('Launched.')(request)
								: use('task', {
										description: 'Check lamp quotes',
										prompt: 'Read quotes for Task lamp.',
										subagent_type: 'general'
									})(request);
						return seen.includes('"writes"')
							? say('The lamp quote check finished.')(request)
							: use('task', { action: 'read', task_id: required(report[1]) })(request);
					};
					const fixture = yield* setup(Array.from({ length: 8 }, () => route));
					const { ai, agent, user } = fixture;
					const { c, task } = yield* Effect.gen(function* () {
						const ann = yield* user('ann', { team: 'rep' });
						const c = yield* agent.start({ owner: ann });
						yield* agent.post({
							conversation: c,
							as: { member: ann },
							text: 'Have a sub-agent check lamp quotes'
						});
						// the parent's turn ends while its task still works
						expect((yield* agent.drain(c)).reply?.text).toBe('Launched.');
						const started = (yield* agent.transcript(c)).find((r) => r.role === 'tool');
						const result = started?.content.result;
						const task =
							typeof result === 'string'
								? /^<task id="([^"]+)" state="running">/.exec(result)?.[1]
								: undefined;
						expect(task).toBeDefined();
						expect((yield* agent.conversation(required(task))).status).toBe('running');
						return { c, task: required(task) };
					}).pipe(Effect.provide(fixture.context));
					yield* Deferred.succeed(gate, undefined);
					// its report wakes the idle parent, which reads the task and answers
					while (
						!(yield* agent.transcript(c)).some((r) => r.text === 'The lamp quote check finished.')
					)
						yield* Effect.sleep('10 millis');
					yield* Effect.gen(function* () {
						// it reads and writes as the person does; what is the main agent's alone is not there
						const childReq = required(
							ai.requests.find((r) => texts(r).join('\n').includes('Task lamp'))
						);
						expect(required(childReq.system)).toContain('# Subagent');
						expect(childReq.system).toContain('create: Save<');
						expect(childReq.system).not.toContain('decide(');
						expect(
							(yield* agent.transcript(c)).find((r) => r.meta?.tag === 'report')
						).toMatchObject({
							role: 'user',
							text: `<task id="${task}" state="completed">\n<summary>Background task completed: Check lamp quotes</summary>\n<task_result>\nChecked the Task lamp quotes.\n</task_result>\n</task>`
						});
						expect(toolResults(required(ai.requests.at(-1))).at(-1)).toMatchObject({
							status: 'idle',
							records: [],
							writes: [],
							source: []
						});
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live(
		"a sub-agent's write waits on its card, which its report brings to the person; approved, it goes on and reports what it wrote",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const title = 'Subagent lamp';
					const route: Step = (request) => {
						const seen = JSON.stringify(request.messages);
						if (request.system?.includes('# Subagent') === true)
							return request.messages.some(({ role }) => role === 'tool')
								? say('Made the quote.')(request)
								: useWrites({ 'quotes.create': [{ title }] })(request);
						if (seen.includes('state=\\"completed\\"')) return say('The quote is made.')(request);
						if (seen.includes('state=\\"confirm\\"'))
							return (
								seen.includes('task_id')
									? say('It waits for you.')
									: use('task', { action: 'read' })
							)(request);
						const started = /<task id=\\+"([\w-]+)/.exec(seen)?.[1];
						return (
							started === undefined
								? use('task', { description: 'Make a lamp quote', prompt: 'Create the quote.' })
								: use('wait', { jobs: [started], seconds: 20 })
						)(request);
					};
					const fixture = yield* setup(Array.from({ length: 8 }, () => route));
					const { agent, user, t } = fixture;
					// a report wakes the idle parent by itself, on the live clock
					const said = (conversation: string, text: string) =>
						Effect.gen(function* () {
							while (!(yield* agent.transcript(conversation)).some((r) => r.text === text))
								yield* Effect.sleep('10 millis');
						});
					const { ann, c } = yield* Effect.gen(function* () {
						const ann = yield* user('ann', { team: 'rep' });
						const c = yield* agent.start({ owner: ann });
						yield* agent.post({
							conversation: c,
							as: { member: ann },
							text: 'Have a sub-agent make a lamp quote'
						});
						yield* agent.drain(c);
						return { ann, c };
					}).pipe(Effect.provide(fixture.context));
					yield* said(c, 'It waits for you.');
					const answers = (yield* agent.transcript(c)).flatMap(({ role, content }) =>
						role === 'tool' ? [content.result] : []
					);
					expect(answers.slice(1)).toMatchObject([
						{ report: 'arrived' },
						{ tasks: [{ title: 'Make a lamp quote', status: 'waits for the person' }] }
					]);
					const child = yield* Effect.gen(function* () {
						const report = (yield* agent.transcript(c)).flatMap(({ meta }) =>
							meta?.tag === 'report' ? [meta] : []
						)[0];
						expect(report).toMatchObject({ held: true });
						const child = required(report).conversation;
						// nothing is written until the person says so, on the sub-agent's own card
						expect(yield* quotes(t, title)).toEqual([]);
						yield* approveHeld(fixture, child, ann);
						return child;
					}).pipe(Effect.provide(fixture.context));
					yield* said(c, 'The quote is made.');
					expect(yield* quotes(t, title)).toEqual([{ title, created_by: ann }]);
					// its durable run finds nothing left to do: no turn ran, so no second report says that it failed
					expect((yield* agent.drain(child)).ran).toBe(false);
					expect(
						(yield* agent.transcript(c)).flatMap(({ text, meta }) =>
							meta?.tag === 'report' ? [/state="(\w+)"/.exec(text ?? '')?.[1]] : []
						)
					).toEqual(['confirm', 'completed']);
					expect(
						(yield* agent.transcript(child)).find((r) => r.role === 'tool')?.content.trace
					).toMatchObject([{ tool: 'act', ok: true, summary: 'committed (1 quotes)' }]);
				})
			)
	);

	it.live('lists every skill to everyone, within the first-turn budget', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([say('Hello.'), say('Nothing to add.')]);
				return yield* Effect.gen(function* () {
					const { ai, agent, user } = fixture;
					const ann = yield* user('ann', { team: 'rep' });
					const bob = yield* user('bob', { team: 'reader' });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'hello' });
					yield* agent.drain(c);
					expect(toolNames(ai.requests[0])).toEqual(
						expect.arrayContaining(['run_js', 'describe_workspace', 'task'])
					);
					expect(toolNames(ai.requests[0])).not.toContain('run_tool');
					expect(toolNames(ai.requests[0])).not.toContain('task_read');
					expect(toolNames(ai.requests[0])).not.toContain('task_stop');
					expect(firstTurnBytes(required(ai.requests[0]))).toBeLessThanOrEqual(23110);
					// the Code Mode API rides the system prompt; the skill tool is direct
					expect(ai.requests[0]?.system).toContain('declare const ctx: {');
					expect(toolNames(ai.requests[0])).toContain('skill');
					const d = yield* agent.start({ owner: bob });
					yield* agent.post({ conversation: d, as: { member: bob }, text: 'anything?' });
					yield* agent.drain(d);
					const bobCatalogue = catalogueNotes(ai.requests[1]).join('\n');
					// a skill is procedure, not authority: every actor may load every workspace skill
					expect(toolNames(ai.requests[1])).toContain('skill');
					expect(bobCatalogue).toContain('- pricing — ');
					expect(firstTurnBytes(required(ai.requests[1]))).toBeLessThanOrEqual(23030);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);

	it.live(
		"compacts past 90% of the catalogue's default model's window; the next call starts from the checkpoint",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup(
						[
							use('history', { query: 'x' }, 'd1', 95),
							say('| Section | Summary |\n|---|---|\n| Goal | g |'),
							say('Done.')
						],
						Effect.succeed({
							models: [{ id: 'vendor/small', label: 'Small', context: 100 }],
							default: 'vendor/small'
						})
					);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'go' });
						yield* agent.drain(c);
						// the checkpoint is asked on the step's own prefix: its system and tools, the instruction last
						expect(required(ai.requests[1]).system).toBe(required(ai.requests[0]).system);
						expect(required(ai.requests[1]).tools).toEqual(required(ai.requests[0]).tools);
						expect(required(ai.requests[1]).messages.at(-1)).toEqual({
							role: 'user',
							content: COMPACT_FORMAT
						});
						const after = required(ai.requests[2]).messages.map((x) => JSON.stringify(x.content));
						expect(after.some((x) => x.includes('context checkpoint'))).toBe(true);
						expect(after.some((x) => x.includes('d1'))).toBe(false);
						expect(after.some((x) => x.includes('go'))).toBe(true);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live(
		"every step opens with the step before it, whole: the provider's cached prefix holds",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([
						use('history', { query: 'x' }, 'd1', 10),
						use('history', { query: 'y' }, 'd2', 20),
						use('history', { query: 'z' }, 'd3', 30),
						say('Done.')
					]);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'go' });
						yield* agent.drain(c);
						expect(ai.requests).toHaveLength(4);
						// the state note closes each step's context; all before it never changes once sent
						const sent = ai.requests.map((request) =>
							request.messages
								.filter((m) => !(typeof m.content === 'string' && m.content.startsWith(STATE_NOTE)))
								.map((m) => JSON.stringify(m))
						);
						let before: readonly string[] | undefined;
						for (const later of sent) {
							if (before !== undefined) {
								expect(later.length).toBeGreaterThan(before.length);
								expect(later.slice(0, before.length)).toEqual(before);
							}
							before = later;
						}
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live('a large model window is used as the model provides it, without a smaller host cap', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup(
					[
						use('history', { query: 'x' }, 'd1', 200_000),
						say('| Section | Summary |\n|---|---|\n| Goal | g |'),
						say('Done.')
					],
					Effect.succeed({
						models: [{ id: 'vendor/large', label: 'Large', context: 1_000_000 }],
						default: 'vendor/large'
					})
				);
				return yield* Effect.gen(function* () {
					const { ai, agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'go' });
					yield* agent.drain(c);
					// 200k is 20% of a 1M window: no checkpoint is forced
					expect(required(ai.requests[1]).messages.at(-1)).not.toEqual({
						role: 'user',
						content: COMPACT_FORMAT
					});
					const after = required(ai.requests[1]).messages.map((x) => JSON.stringify(x.content));
					expect(after.some((x) => x.includes('context checkpoint'))).toBe(false);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);

	it.live(
		'an external member without an external brief has no agent; a staff brief never reaches them',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([say('hi')]);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const cus = yield* user('cus', { external: true, team: 'reader' });
						const c = yield* agent.start({ owner: cus });
						yield* agent.post({ conversation: c, as: { member: cus }, text: 'hello' });
						yield* agent.drain(c);
						expect(required(ai.requests[0]).system).toContain('Customer brief.');
						expect(required(ai.requests[0]).system).not.toContain('Staff brief.');
						expect(toolNames(ai.requests[0])).not.toContain('workspace_read');
						// the host pairs for internal members only: no card an external member could finish
						expect(toolNames(ai.requests[0])).not.toContain('connect');
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	describe('compose replay', () => {
		const COMPOSE_SCENARIOS = [
			'accept',
			'cancel',
			'revoke',
			'readonly',
			'stale',
			'restart',
			'delivery',
			'lost',
			'inactive',
			'disable'
		] as const;
		const SIZES = [6, 9] as const;
		const QuoteRow = Schema.Struct({
			id: Schema.String,
			title: Schema.String,
			revision: Schema.Number
		});
		const ExportFile = Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			key: Schema.String,
			sha256: Schema.String
		});
		const WriteReceipt = Schema.Struct({
			outcome: Schema.String,
			id: Schema.String
		});
		const SearchResult = Schema.Struct({
			results: Schema.Array(Schema.Struct({ url: Schema.String }))
		});
		const ReadQuotesResult = Schema.Struct({ rows: Schema.Array(QuoteRow) });
		const TermsPayload = Schema.Struct({ unit: Schema.Number, revision: Schema.String });
		const ErrorResult = Schema.Struct({ error: Schema.String });
		const ExportResult = Schema.Struct({
			files: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
		});
		const DeliveryAnswer = Schema.Struct({ answer: Schema.String });
		const DeliveryInput = Schema.Struct({
			to: Schema.String,
			op: Schema.Struct({ path: Schema.String })
		});
		const fingerprint = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

		for (const scenario of COMPOSE_SCENARIOS)
			it.live(
				`reads, searches, fetches, confirms writes, exports and delivers cleanly (${scenario})`,
				() =>
					Effect.scoped(
						Effect.gen(function* () {
							const { t, user, authority, context, hq } = yield* setup([]);
							const store = Context.get(context, Files);
							const ai = cassette();
							const searchUrl = new URL('/terms', hq.url).href;
							let searchRequests = 0;
							const searchClient = HttpClient.make((request) =>
								Effect.sync(() => {
									searchRequests++;
									return HttpClientResponse.fromWeb(
										request,
										Response.json({
											results: [{ title: 'Rates', url: searchUrl, snippet: 'check latest terms' }]
										})
									);
								})
							);
							const searchTool = web_search_tool({
								credential: 'fixture',
								client: searchClient,
								timeoutMs: 2000,
								run: yield* FiberSet.makeRuntimePromise()
							});
							const composeManifest: EngineManifest = {
								...manifest,
								policies: {
									...manifest.policies,
									reader: {
										...required(manifest.policies.reader),
										tools: ['web_search']
									}
								}
							};
							const compiledGuest = yield* guest;
							const pages = Layer.succeed(WebRead, {
								read: (url) =>
									Effect.tryPromise({
										try: async () => ({ url, title: null, text: await (await fetch(url)).text() }),
										catch: Port.failure('web')
									})
							});
							const activate = Effect.gen(function* () {
								const built = yield* Layer.build(
									TestWorkspace.layer({
										manifest: composeManifest,
										guest: compiledGuest,
										ports: Layer.mergeAll(ai.layer, Layer.succeed(Files, store), pages),
										now: new Date().toISOString(),
										db: Layer.succeed(TenantDb, Context.get(context, TenantDb)),
										host: { agent: { host_tools: [searchTool] } }
									})
								);
								return { t: Context.get(built, TestWorkspace), agents: Context.get(built, Agents) };
							});
							const { agents: primary, t: one } = yield* activate;
							const { agents: secondary, t: two } = yield* activate;
							yield* linked(hq, t, one, two);
							const ann = yield* user(`compose-pub-${scenario}`, { admin: true });
							const actor = yield* authority(ann);
							const reader = yield* user(`compose-obs-${scenario}`, { team: 'reader' });
							const member = scenario === 'readonly' ? reader : ann;
							const ids = [randomUUID(), randomUUID()] as const;
							const priorSends = hq.sends.length;

							const state = () =>
								t.db.rows(QuoteRow, {
									text: 'SELECT id, title, revision FROM quotes WHERE id IN ($1, $2) ORDER BY id',
									params: [ids[0], ids[1]]
								});
							const inspect = (conversation: string) =>
								t.db.rows(ExportFile, {
									text: "SELECT f.id, f.name, f.key, f.sha256 FROM sys_conversation c, jsonb_array_elements(c.outputs) o JOIN sys_file f ON f.id = o->>'id' WHERE c.id = $1 AND f.created_by = $2 ORDER BY f.created_at",
									params: [conversation, member]
								});
							const latestTool = (request: AiRequest) => jsonResult(toolResults(request).at(-1));

							for (const [index, id] of ids.entries())
								yield* t.db.write({
									text: 'INSERT INTO quotes(id, title, region) VALUES ($1, $2, $3)',
									params: [id, `Lot ${required(SIZES[index])}`, 'north']
								});
							const before = yield* state();
							expect(before).toHaveLength(2);
							expect(before.map((row) => row.revision)).toEqual([1, 1]);

							const read = () => useRead('quotes', { where: { id: { in: [...ids] } } });
							const lookup = use('web_search', { query: 'lot terms' });
							const fetchTerms: Step = (request) => {
								const source = required(
									Schema.decodeUnknownSync(SearchResult)(latestTool(request)).results[0]
								);
								expect(source.url).toBe(searchUrl);
								return use('run_js', {
									code: 'return (await ctx.web.read(input.url)).text;',
									input: { url: source.url }
								})(request);
							};
							const writeQuotes: Step = (request) => {
								const rows = Schema.decodeUnknownSync(ReadQuotesResult)(
									jsonResult(toolResults(request).at(-3))
								).rows;
								const rate = Schema.decodeUnknownSync(TermsPayload)(latestTool(request));
								expect(rate.revision).toBe('r5');
								return useWrites({
									'quotes.update': rows.map((row) => ({
										target: { id: row.id, revision: row.revision },
										set: { title: `${row.title} SGD ${Number(row.title.slice(4)) * rate.unit}` }
									}))
								})(request);
							};
							const exportCsv: Step = (request) => {
								const rows = Schema.decodeUnknownSync(ReadQuotesResult)(latestTool(request)).rows;
								return use('run_js', {
									code: "const lines = input.rows.map(r => [r.id, r.title, r.revision, input.url].join(',')); return { files: [{ name: 'lots.csv', text: 'id,title,revision,source\\n' + lines.sort().join('\\n') + '\\n' }] };",
									input: {
										rows: rows.map((row) => ({
											id: row.id,
											title: row.title,
											revision: row.revision
										})),
										url: searchUrl
									}
								})(request);
							};

							let agent = primary;
							const c = yield* agent.start({ owner: member });
							const successful =
								scenario === 'accept' ||
								scenario === 'lost' ||
								scenario === 'restart' ||
								scenario === 'delivery';
							ai.arm([
								read(),
								lookup,
								fetchTerms,
								writeQuotes,
								...(successful ? [read(), exportCsv] : []),
								say('End')
							]);
							yield* agent.post({
								conversation: c,
								as: { member },
								text: 'Check current lot terms, update both quotes, and prepare a CSV.'
							});
							yield* agent.drain(c);
							expect(yield* state()).toEqual(before);
							expect(yield* inspect(c)).toEqual([]);
							expect(searchRequests).toBe(1);
							const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
							if (scenario === 'readonly') {
								const denied = Schema.decodeUnknownSync(ErrorResult)(
									latestTool(required(ai.requests.at(-1)))
								);
								expect(hq.sends).toHaveLength(priorSends);
								expect(held).toBeUndefined();
								expect(denied.error.length).toBeGreaterThan(0);
								return;
							}
							const pending = required(held);
							expect(pending.meta?.tag === 'confirm' ? pending.meta.scope : undefined).toBe(
								'act:quotes.update'
							);
							const oldActor = yield* authority(ann);
							if (scenario === 'inactive')
								yield* t.db.write({
									text: 'UPDATE sys_user SET active = false, revision = revision + 1 WHERE id = $1',
									params: [ann]
								});
							if (scenario === 'restart' || scenario === 'disable') agent = secondary;
							let original = before;
							if (scenario === 'stale') {
								yield* t.db.write({
									text: 'UPDATE quotes SET revision = revision + 1, title = $1 WHERE id = $2',
									params: ['Revised', ids[0]]
								});
								original = yield* state();
							}
							if (scenario === 'revoke' || scenario === 'disable')
								yield* t.db.write({
									text: 'UPDATE sys_user SET admin = false, team = $1, revision = revision + 1 WHERE id = $2',
									params: ['reader', ann]
								});
							const reviewer = scenario === 'inactive' ? oldActor : yield* authority(ann);
							if (scenario === 'revoke' || scenario === 'disable')
								expect(reviewer.admin).toBe(false);
							yield* agent.confirm(pending.id, scenario !== 'cancel', reviewer, {
								session: !successful
							});
							const after = yield* state();
							const decision = required(
								(yield* agent.transcript(c)).find((row) => row.id === pending.id)
							);
							expect(decision.state).toBeNull();
							expect(
								decision.meta?.tag === 'confirm' ? decision.meta.session : undefined
							).toBeUndefined();
							const receipts = yield* t.db.rows(WriteReceipt, {
								text: "SELECT receipt->>'outcome' AS outcome, record->>'id' AS id FROM sys_message m, jsonb_array_elements(m.meta->'receipts') receipt, jsonb_array_elements(receipt->'records') record WHERE m.conversation = $1 ORDER BY 2",
								params: [c]
							});
							expect(receipts).toEqual(
								successful ? after.map((row) => ({ id: row.id, outcome: 'committed' })) : []
							);
							expect(hq.sends).toHaveLength(priorSends);
							expect(ai.requests).toHaveLength(scenario === 'inactive' ? 4 : successful ? 7 : 5);
							expect(
								yield* agent.confirm(pending.id, true, reviewer).pipe(Effect.flip)
							).toMatchObject({ _tag: 'AgentRefusal' });
							const files = yield* inspect(c);
							if (!successful) {
								const answer = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(
									decision.content
								).result;
								if (scenario === 'cancel') expect(answer).toMatchObject({ declined: true });
								else if (scenario === 'stale')
									expect(answer).toMatchObject({
										error: expect.stringContaining('Another write changed these records')
									});
								else
									expect(
										Schema.decodeUnknownSync(ErrorResult)(answer).error.length
									).toBeGreaterThan(0);
								expect(after).toEqual(original);
								expect(files).toEqual([]);
								return;
							}
							expect(after).toEqual(
								before.map((row) => ({
									...row,
									title: `${row.title} SGD ${Number(row.title.slice(4)) * 25}`,
									revision: 2
								}))
							);
							expect(after.map((row) => row.title).sort()).toEqual([
								'Lot 6 SGD 150',
								'Lot 9 SGD 225'
							]);
							expect(files).toHaveLength(1);
							const file = required(files[0]);
							expect(
								Schema.decodeUnknownSync(ExportResult)(latestTool(required(ai.requests.at(-1))))
							).toMatchObject({ files: [{ id: file.id, name: 'lots.csv' }] });
							const bytes = yield* store.get(file.key, 4096);
							expect(fingerprint(bytes)).toBe(file.sha256);
							const text = new TextDecoder().decode(bytes);
							expect(text).toBe(
								`id,title,revision,source\n${after
									.map((row) => [row.id, row.title, row.revision, searchUrl].join(','))
									.sort()
									.join('\n')}\n`
							);
							if (scenario === 'restart' || scenario === 'accept') {
								const revised = text.replaceAll(
									/SGD (\d+)/g,
									(_, sum: string) => `SGD ${Number(sum) * 2}`
								);
								ai.arm([
									use('run_js', {
										code: "return { files: [{ name: 'revised.csv', text: input.text }] };",
										input: { text: revised }
									}),
									say('Revised')
								]);
								yield* secondary.post({
									conversation: c,
									as: { member },
									text: 'Prepare a separate file with doubled amounts.'
								});
								yield* secondary.drain(c);
								expect(ai.requests).toHaveLength(2);
								const both = yield* inspect(c);
								expect(both).toHaveLength(2);
								for (const savedFile of both) {
									const saved = yield* store.get(savedFile.key, 4096);
									expect(fingerprint(saved)).toBe(savedFile.sha256);
									expect(new TextDecoder().decode(saved)).toBe(
										savedFile.id === file.id ? text : revised
									);
								}
								expect(yield* state()).toEqual(after);
								expect(hq.sends).toHaveLength(priorSends);
							}
							if (scenario === 'lost' || scenario === 'delivery') {
								const initial = hq.sends.length;
								const path = scenario === 'lost' ? '/lost' : '/accept';
								ai.arm([
									use('run_js', {
										code: `return ${forgeRequest('POST', path, 'PAYLOAD').replace("'PAYLOAD'", 'input.text')};`,
										input: { text }
									}),
									say('End')
								]);
								yield* agent.post({ conversation: c, as: { member }, text: 'Send the CSV.' });
								yield* agent.drain(c);
								const delivery = required(
									(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
								);
								expect(hq.sends).toHaveLength(initial);
								expect(
									delivery.meta?.tag === 'confirm' && delivery.meta.inner !== undefined
										? Schema.decodeUnknownSync(DeliveryInput)(delivery.meta.inner.input)
										: undefined
								).toEqual({ to: forge, op: { path } });
								yield* agent.confirm(delivery.id, true, actor);
								expect(
									yield* agent.confirm(delivery.id, true, actor).pipe(Effect.flip)
								).toMatchObject({ _tag: 'AgentRefusal' });
								expect(
									yield* secondary.confirm(delivery.id, true, actor).pipe(Effect.flip)
								).toMatchObject({ _tag: 'AgentRefusal' });
								expect(hq.sends.slice(initial)).toEqual([text]);
								const report = latestTool(required(ai.requests.at(-1)));
								if (scenario === 'lost')
									expect(Schema.decodeUnknownSync(ErrorResult)(report).error).toMatch(
										/unknown.*check/i
									);
								else
									expect(Schema.decodeUnknownSync(DeliveryAnswer)(report)).toEqual({
										answer: 'received'
									});
								expect(ai.requests).toHaveLength(2);
								expect(yield* state()).toEqual(after);
							}
						})
					)
			);
	});
});

/** An envoy sender's `as`: the envoy, the instance it arrived on, the linked member if any, and whether it is a DM. */
const envoyAs = (name: string, sender: string, member: string | null, dm: boolean) => ({
	envoy: { name, instance: name === fieldEnvoy ? 'field' : 'desk', sender, member, dm }
});

describe('envoy conversations', () => {
	it.live('read_messages separates created time from confirmed send evidence before pairing', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([
					use('read_messages', {}, 'delivery-evidence'),
					say('I checked the delivery evidence.')
				]);
				return yield* Effect.gen(function* () {
					const { t, agent } = fixture;
					expect(
						yield* t.db.value(Schema.Null, {
							text: 'SELECT status FROM sys_integration WHERE id = $1',
							params: ['desk']
						})
					).toBeNull();
					const sentBefore = t.fakes.links.sent.length;
					const c = yield* agent.start({ envoy: salesDeskEnvoy, integration: 'desk' });
					const now = Date.parse(t.clock.now());
					const created = new Date(now - 300_000).toISOString();
					const accepted = new Date(now - 240_000).toISOString();
					const samples = [
						{ text: 'legacy queued', status: 'queued', direction: 'outbound', confirmed: false },
						{ text: 'legacy failed', status: 'failed', direction: 'outbound', confirmed: false },
						{
							text: 'uncertain submission',
							status: 'uncertain',
							direction: 'outbound',
							confirmed: false
						},
						{ text: 'accepted submission', status: 'sent', direction: 'outbound', confirmed: true },
						{
							text: 'delivered submission',
							status: 'delivered',
							direction: 'outbound',
							confirmed: true
						},
						{
							text: 'replied submission',
							status: 'replied',
							direction: 'outbound',
							confirmed: true
						},
						{
							text: 'incoming without authored time',
							status: null,
							direction: 'inbound',
							confirmed: false
						}
					] as const;
					for (const sample of samples)
						yield* t.db.write({
							text: `INSERT INTO sys_message (id, conversation, integration, content, text, direction, status, created_at, sent_at, provider_id)
								VALUES ($1, $2, 'desk', $3::jsonb, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9)`,
							params: [
								randomUUID(),
								c,
								{ text: sample.text },
								sample.text,
								sample.direction,
								sample.status,
								created,
								sample.direction === 'outbound' ? accepted : null,
								sample.status === 'queued' ? 'registered-before-submission' : null
							]
						});
					yield* agent.post({
						conversation: c,
						as: envoyAs(salesDeskEnvoy, 'reader', null, true),
						text: 'Inspect delivery evidence.'
					});
					yield* agent.drain(c);
					const tool = (yield* agent.transcript(c)).find(
						(row) => row.role === 'tool' && row.content.id === 'delivery-evidence'
					);
					if (tool?.role !== 'tool')
						throw new KitInvalid({ message: 'Missing delivery evidence tool result' });
					const result = yield* Schema.decodeUnknownEffect(
						Schema.Struct({
							messages: Schema.Array(
								Schema.Struct({
									text: Schema.NullOr(Schema.String),
									status: Schema.NullOr(Schema.String),
									created: Schema.NullOr(Schema.String),
									sent: Schema.NullOr(Schema.String)
								})
							)
						})
					)(tool.content.result);
					for (const sample of samples) {
						const projected = result.messages.find((row) => row.text === sample.text);
						if (projected === undefined || projected.created === null)
							throw new KitInvalid({ message: `Missing created evidence for ${sample.text}` });
						expect(projected.status).toBe(sample.status);
						expect(Date.parse(projected.created)).toBe(Date.parse(created));
						if (sample.confirmed) {
							if (projected.sent === null)
								throw new KitInvalid({ message: `Missing acceptance evidence for ${sample.text}` });
							expect(Date.parse(projected.sent)).toBe(Date.parse(accepted));
						} else expect(projected.sent).toBeNull();
					}
					expect(
						yield* t.db.rows(Schema.Struct({ text: Schema.String, stamped: Schema.Boolean }), {
							text: `SELECT text, sent_at IS NOT NULL AS stamped FROM sys_message WHERE conversation = $1 AND text = 'legacy queued'`,
							params: [c]
						})
					).toEqual([{ text: 'legacy queued', stamped: true }]);
					expect(t.fakes.links.sent).toHaveLength(sentBefore);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);

	it.live(
		'a failed turn sends a public sender the fixed reply, never the internal error, and writes an error event',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([
						() =>
							Stream.fail(
								Port.failure('ai')({
									kind: 'upstream',
									message: 'provider key sk-123 rejected',
									status: 401
								})
							)
					]);
					return yield* Effect.gen(function* () {
						const { t, agent } = fixture;
						const c = yield* agent.start({ envoy: salesDeskEnvoy, integration: 'desk' });
						yield* agent.post({
							conversation: c,
							as: envoyAs(salesDeskEnvoy, 'x', null, true),
							text: 'hi'
						});
						const { reply } = yield* agent.drain(c);
						expect(reply?.text).toBe(FIXED.failed);
						expect(JSON.stringify(reply)).not.toContain('sk-123');
						expect(
							t.fakes.logs
								.filter((r) => r.conversation === c && r.event === 'agent.failed')
								.map((r) => r.severity)
						).toEqual(['error']);
						const trace = t.fakes.logs.filter(
							(r) => r.conversation === c && r.event.startsWith('ai.request')
						);
						expect(trace.map((r) => r.event)).toEqual(['ai.request', 'ai.request.finished']);
						expect(trace[1]?.attributes).toMatchObject({ status: 'failed', finish: null });
						for (const event of [
							...trace,
							...t.fakes.logs.filter((r) => r.conversation === c && r.event === 'agent.failed')
						])
							expect(event).toMatchObject({
								invocation: reply?.turn,
								turn: reply?.turn,
								run: null
							});
						expect(JSON.stringify(trace)).not.toContain('sk-123');
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live('stop cancels queued input and ends the turn; resume runs again', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([say('late')]);
				return yield* Effect.gen(function* () {
					const { agent, user, ai } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'one' });
					yield* agent.stop(c);
					expect((yield* agent.drain(c)).ran).toBe(false);
					expect(required((yield* agent.transcript(c))[0]).state).toBe('cancelled');
					yield* agent.post({ conversation: c, as: { member: root }, text: 'two' });
					expect((yield* agent.resume(c)).reply?.text).toBe('late');
					expect(ai.requests).toHaveLength(1);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('a stale Resume cannot reset a turn already restarted by a follow-up', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>();
				const release = yield* Deferred.make<void>();
				const fixture = yield* setup([
					(request) =>
						Stream.unwrap(
							Deferred.succeed(started, undefined).pipe(
								Effect.andThen(Deferred.await(release)),
								Effect.as(say('Continued.')(request))
							)
						)
				]);
				return yield* Effect.gen(function* () {
					const { agent, user, ai } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Continue.' });
					const turn = yield* Effect.forkChild(agent.drain(c));
					yield* Deferred.await(started);
					expect((yield* agent.resume(c)).ran).toBe(false);
					expect((yield* agent.conversation(c)).status).toBe('running');
					yield* Deferred.succeed(release, undefined);
					expect((yield* Fiber.join(turn)).reply?.text).toBe('Continued.');
					expect(ai.requests).toHaveLength(1);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
});

describe('durable turns', () => {
	it.live('a native turn refuses malformed input before any database or model work', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([]);
				return yield* Effect.gen(function* () {
					const { t, ai } = fixture;
					const handler = yield* (yield* RunHandlers).handler('agent.turn');
					if (Option.isNone(handler)) throw new Error('The native agent turn handler is missing.');
					const inputs: readonly Json[] = [
						null,
						[],
						{},
						{ conversation: 1 },
						{ conversation: 'c', extra: true }
					];
					t.count.reset();
					for (const input of inputs)
						expect(
							yield* Effect.flip(
								handler.value(input, { id: 'malformed-turn-input', starter: null })
							)
						).toMatchObject({ _tag: 'FuselageError', code: 'invalid_input' });
					expect(t.count.reads).toBe(0);
					expect(t.count.writes).toBe(0);
					expect(ai.requests).toHaveLength(0);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live(
		'a dropped chat turn reruns from its saved turns: the next model call sees the whole history',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([say('first answer'), say('second answer')]);
					return yield* Effect.gen(function* () {
						const { t, ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'first question' });
						expect((yield* agent.drain(c)).reply?.text).toBe('first answer');
						yield* agent.post({ conversation: c, as: { member: root }, text: 'second question' });
						// the process that claimed the second turn died before its model call
						yield* t.db.write({
							text: `WITH c AS (UPDATE sys_conversation SET status = 'running' WHERE id = $1 RETURNING id)
				INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES (gen_random_uuid()::text, 'agent.turn', jsonb_build_object('conversation', $1::text), $2::timestamptz, 'schedule', 0)`,
							params: [c, t.clock.now()]
						});
						yield* t.run_due();
						expect(ai.requests).toHaveLength(2);
						const history = JSON.stringify(required(ai.requests[1]).messages);
						const at = ['first question', 'first answer', 'second question'].map((text) =>
							history.indexOf(text)
						);
						expect(at.every((i) => i >= 0)).toBe(true);
						expect(at).toEqual(at.toSorted((a, b) => a - b));
						expect((yield* agent.transcript(c)).at(-1)).toMatchObject({
							role: 'assistant',
							text: 'second answer'
						});
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
	it.live(
		'a turn interrupted in a live process (a cutover) lets go of its chat, whose run is due now',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const started = yield* Deferred.make<void>();
					const fixture = yield* setup([]);
					return yield* Effect.gen(function* () {
						const { t, user } = fixture;
						const root = yield* user('root', { admin: true });
						// a second engine over the same database, its scope closed mid-turn as a cutover closes the old one
						const engine = yield* Scope.make();
						const old = yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								ports: cassette([
									() =>
										Stream.unwrap(
											Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
										)
								]).layer,
								now: new Date().toISOString(),
								db: Layer.succeed(TenantDb, Context.get(fixture.context, TenantDb))
							})
						).pipe(Scope.provide(engine));
						const agent = Context.get(old, Agents);
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'Slow question' });
						yield* Effect.forkChild(agent.drain(c));
						yield* Deferred.await(started);
						yield* Scope.close(engine, Exit.void);
						const [state] = yield* t.db.rows(
							Schema.Struct({
								status: Schema.String,
								lease_turn: Schema.Null,
								due: Schema.Boolean
							}),
							{
								// without the release the run stands minutes ahead
								text: `SELECT c.status, c.lease_turn,
									(SELECT bool_and(due_at <= $2::timestamptz + interval '5 seconds') FROM sys_run WHERE automation = 'agent.turn' AND state = 'queued' AND input->>'conversation' = $1) AS due
									FROM sys_conversation c WHERE c.id = $1`,
								params: [c, new Date().toISOString()]
							}
						);
						expect(state).toEqual({ status: 'running', lease_turn: null, due: true });
						yield* fixture.agent.stop(c);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
	it.live(
		'fifty chats cut off mid-answer all go on, side by side, as soon as the next generation starts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, user, context } = yield* build(cassette()),
						root = yield* user('root', { admin: true });
					/** A generation over the same database. Its model answers `then` once `chats` have asked: one after another never gets there. */
					const generation = Effect.fnUntraced(function* (
						chats: number,
						then: Effect.Effect<Step>
					) {
						const scope = yield* Effect.acquireRelease(Scope.make(), (held) =>
								Scope.close(held, Exit.void)
							),
							asked = yield* Deferred.make<void>();
						let asks = 0;
						const step: Step = (request) =>
							Stream.unwrap(
								Effect.gen(function* () {
									if (++asks === chats) yield* Deferred.succeed(asked, undefined);
									yield* Deferred.await(asked);
									return (yield* then)(request);
								})
							);
						const ai = cassette(Array.from({ length: chats }, () => step));
						const own = yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								ports: ai.layer,
								now: new Date().toISOString(),
								db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
							})
						).pipe(Scope.provide(scope));
						return {
							ai,
							own,
							scope,
							asked: Deferred.await(asked),
							agent: Context.get(own, Agents)
						};
					});
					const answering = Effect.fnUntraced(function* () {
						const old = yield* generation(25, Effect.never),
							chats: string[] = [];
						for (let n = 0; n < 25; n++) {
							const c = yield* old.agent.start({ owner: root });
							yield* old.agent.post({
								conversation: c,
								as: { member: root },
								text: 'How many quotes?'
							});
							yield* Effect.forkScoped(old.agent.drain(c));
							chats.push(c);
						}
						yield* old.asked;
						return { ...old, chats };
					});
					const closed = yield* answering();
					yield* Scope.close(closed.scope, Exit.void);
					// the other process says nothing more: as far as the database knows, it died here
					const died = yield* answering();

					const next = yield* generation(50, Effect.succeed(say('Two quotes.')));
					yield* Context.get(next.own, Runs).boot().pipe(Effect.provide(next.own));
					yield* Context.get(next.own, TestWorkspace).run_due();
					expect(next.ai.requests).toHaveLength(50);
					for (const c of [...closed.chats, ...died.chats]) {
						expect((yield* next.agent.transcript(c)).at(-1)).toMatchObject({
							role: 'assistant',
							text: 'Two quotes.'
						});
						expect((yield* next.agent.conversation(c)).status).toBe('idle');
					}
					expect(
						yield* t.db.value(Schema.Number, {
							text: `SELECT count(*)::int FROM sys_run WHERE automation = 'agent.turn' AND state IN ('queued', 'running')`,
							params: []
						})
					).toBe(0);
				})
			)
	);
	it.live('a planned close lets the step finish, holds the turn, and the next engine answers', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>(),
					finish = yield* Deferred.make<void>(),
					parked = yield* Deferred.make<void>();
				const fixture = yield* setup([say('Two quotes.')]);
				return yield* Effect.gen(function* () {
					const { t, ai, user } = fixture;
					const root = yield* user('root', { admin: true });
					const engine = yield* Scope.make();
					const reading = useRead('quotes');
					const slow: Step = (request) =>
						Stream.unwrap(
							Deferred.succeed(started, undefined).pipe(
								Effect.andThen(Deferred.await(finish)),
								Effect.as(reading(request))
							)
						);
					const script = cassette([slow, say('Never reached.')]);
					const old = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* guest,
							ports: script.layer,
							now: new Date().toISOString(),
							db: Layer.succeed(TenantDb, Context.get(fixture.context, TenantDb))
						})
					).pipe(Scope.provide(engine));
					const agent = Context.get(old, Agents);
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'How many quotes?' });
					yield* Effect.forkChild(agent.drain(c));
					yield* Deferred.await(started);
					yield* agent.park.pipe(
						Effect.andThen(Deferred.succeed(parked, undefined)),
						Effect.forkChild
					);
					yield* Effect.yieldNow;
					// the model call in flight is the step: the park waits for it
					expect(yield* Deferred.isDone(parked)).toBe(false);
					yield* Deferred.succeed(finish, undefined);
					yield* Deferred.await(parked);
					const held = yield* agent.transcript(c);
					expect(held.filter((row) => row.role === 'tool')).toHaveLength(1);
					expect(held.some((row) => row.meta?.tag === 'reply')).toBe(false);
					expect(script.requests).toHaveLength(1);
					yield* Scope.close(engine, Exit.void);
					t.clock.set(new Date().toISOString());
					yield* t.run_due();
					expect(ai.requests).toHaveLength(1);
					const rows = yield* fixture.agent.transcript(c);
					expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: 'Two quotes.' });
					// nothing was cut: no step reads as interrupted
					expect(rows.filter((row) => row.meta?.tag === 'cut')).toEqual([]);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live(
		'a takeover makes a cut call again when it changes nothing, and holds one that may have taken effect',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					let diagnosed = 0,
						written = 0;
					const write = { path: 'a.txt', content: 'b' };
					const { t, agent, user } = yield* setupHost(
						[
							say('Working on it.'),
							use('workspace_diagnose', {}),
							use('workspace_write', write),
							say('Done.')
						],
						{
							workspace_diagnose: () => {
								diagnosed += 1;
								return { types: { total: 0, diagnostics: [] } };
							},
							workspace_write: () => {
								written += 1;
								return { saved: ['a.txt'] };
							}
						}
					);
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({
						conversation: c,
						as: { member: root },
						text: 'Check and write a.txt'
					});
					yield* agent.drain(c);
					// a generation died with both calls in flight: their rows stay running, and its turn's run is due
					yield* t.db.write({
						text: `WITH step AS (INSERT INTO sys_message (id, conversation, seq, role, content)
							VALUES (gen_random_uuid()::text, $1, (SELECT coalesce(max(seq), 0) FROM sys_message) + 1, 'assistant', $5::jsonb) RETURNING id, seq),
						calls AS (INSERT INTO sys_message (id, conversation, seq, role, content, state)
							SELECT gen_random_uuid()::text, $1, step.seq + n, 'tool', call || jsonb_build_object('assistant', step.id), 'running'
							FROM step, (VALUES (1, $3::jsonb), (2, $4::jsonb)) AS v(n, call) RETURNING id),
						c AS (UPDATE sys_conversation SET status = 'running' WHERE id = $1 RETURNING id)
						INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES (gen_random_uuid()::text, 'agent.turn', jsonb_build_object('conversation', $1::text), $2::timestamptz, 'schedule', 0)`,
						params: [
							c,
							t.clock.now(),
							JSON.stringify({ id: 'cut-1', name: 'workspace_diagnose', args: '{}' }),
							JSON.stringify({ id: 'cut-2', name: 'workspace_write', args: JSON.stringify(write) }),
							JSON.stringify({
								text: '',
								toolCalls: [
									{ id: 'cut-1', name: 'workspace_diagnose', input: {} },
									{ id: 'cut-2', name: 'workspace_write', input: write }
								]
							})
						]
					});
					yield* t.run_due();
					// the diagnosis changes nothing: it runs again; the write may have landed: it is held, with why
					expect(diagnosed).toBe(1);
					expect(written).toBe(0);
					const rows = yield* agent.transcript(c);
					expect(
						JSON.stringify(rows.filter((row) => row.role === 'tool').at(-1)?.content)
					).toContain('the same call was made before the turn resumed');
					expect(rows.at(-1)).toMatchObject({ role: 'assistant', text: 'Done.' });
				})
			)
	);
	it.live(
		'a turn cut mid-work is resumed with the open request named last, and ends with the answer',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([useRead('quotes'), say('interim'), say('Two quotes.')]);
					return yield* Effect.gen(function* () {
						const { t, ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'How many quotes?' });
						yield* agent.drain(c);
						// the process died while its step was still streaming: the reply row is left as a cut
						yield* t.db.write({
							text: `WITH m AS (UPDATE sys_message SET text = '', content = '{"text":"","toolCalls":[]}'::jsonb, meta = '{"tag":"cut"}'::jsonb
								WHERE id = (SELECT id FROM sys_message WHERE conversation = $1 ORDER BY seq DESC LIMIT 1) RETURNING id),
							c AS (UPDATE sys_conversation SET status = 'running' WHERE id = $1 RETURNING id)
							INSERT INTO sys_run (id, automation, input, due_at, cause, depth) VALUES (gen_random_uuid()::text, 'agent.turn', jsonb_build_object('conversation', $1::text), $2::timestamptz, 'schedule', 0)`,
							params: [c, t.clock.now()]
						});
						yield* t.run_due();
						expect(ai.requests).toHaveLength(3);
						const closing = required(ai.requests[2])
							.messages.filter((message) => message.role === 'user')
							.map((message) => JSON.stringify(message.content));
						// the resumed step's last word before the state note is the open request, not the model's own cut row
						expect(closing.at(-2)).toContain('has resumed');
						expect(closing.at(-2)).toContain('How many quotes?');
						expect(required(ai.requests[2]).messages.at(-1)?.role).toBe('user');
						expect((yield* agent.transcript(c)).at(-1)).toMatchObject({
							role: 'assistant',
							text: 'Two quotes.'
						});
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
	it.live('a resumed step does not repeat a call the dead generation left running', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const input = { code: 'return await ctx.query.quotes({ name: "default" });' };
				const fixture = yield* setup([]);
				return yield* Effect.gen(function* () {
					const { t, ai, agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					// the dead generation consumed the request and ran the call, then died before its result was recorded
					yield* t.db.write({
						text: `INSERT INTO sys_message (id, conversation, role, content, text, seq, state, mode, "as")
							VALUES
								('dead-question', $1, 'user', '{"text":"How many quotes?"}'::jsonb, 'How many quotes?', 1, 'consumed', 'agent', $3::jsonb),
								('dead-assistant', $1, 'assistant', jsonb_build_object('text','', 'toolCalls', jsonb_build_array(jsonb_build_object('id','dead-call','name','run_js','input',$2::jsonb))), '', 2, NULL, NULL, NULL),
								('dead-call', $1, 'tool', jsonb_build_object('id', 'dead-call', 'assistant', 'dead-assistant', 'name', 'run_js', 'behavior', '{}'::jsonb, 'args', $4::text), '', 3, 'running', NULL, NULL)`,
						// args is the call's input as the engine serialized it: its own text parameter, never a jsonb's rendering
						params: [
							c,
							JSON.stringify(input),
							JSON.stringify({ member: root }),
							JSON.stringify(input)
						]
					});
					yield* t.db.write({
						text: `UPDATE sys_conversation SET status = 'running' WHERE id = $1`,
						params: [c]
					});
					yield* t.db.write({
						text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth)
							VALUES (gen_random_uuid()::text, 'agent.turn', jsonb_build_object('conversation', $1::text), $2::timestamptz, 'schedule', 0)`,
						params: [c, t.clock.now()]
					});
					// the resumed step repeats the same call, then answers
					const call = randomUUID();
					fixture.ai.arm([use('run_js', input, call), say('Two quotes.')]);
					yield* t.run_due();
					const rows = yield* agent.transcript(c);
					const tool = rows.filter((row) => row.role === 'tool');
					// the call is on the transcript twice: the one that may have landed, and the one not run again
					expect(tool).toHaveLength(2);
					expect(tool[1]?.content).toMatchObject({
						id: call,
						name: 'run_js',
						result: { error: expect.stringContaining('may have taken effect') }
					});
					// two steps: the resumed one (its call skipped) and the answer
					expect(ai.requests).toHaveLength(2);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
});

// An administrator in no team; the form names a person. The schema is in the prompt and the directory is one read
// away, so the agent neither describes each model nor searches the source for a name.
describe('a replayed ingest takes its fewest calls', () => {
	it.live(
		"an administrator's first step reads the people and records it needs in one call, from the schema in its prompt",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([
						use('run_js', {
							code: "const [people, quotes] = await Promise.all([ctx.query.sys_user({ name: 'default', where: { name: { like: '%Ivo%' } } }), ctx.query.quotes({ name: 'default', where: { title: { like: 'Company A%' } } })]); return { people: people.rows, quotes: quotes.rows };"
						}),
						useWrites({ 'quotes.create': [{ title: 'Company A enquiry 1' }] }),
						say('Opened the Company A enquiry; Ivo is the sales person on the form.')
					]);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true }),
							ivo = yield* user('Ivo', { team: 'rep' });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({
							conversation: c,
							as: { member: root },
							text: 'Set up the Company A form; the sales person is Ivo.'
						});
						yield* agent.drain(c);
						yield* approveHeld(fixture, c, root);
						expect(ai.requests).toHaveLength(3);
						// the catalogue gives each readable model with its fields: no describe step first
						const note = catalogueNotes(ai.requests[0]).join('\n');
						expect(note).toMatch(/- sys_user default = \{/);
						expect(note).toMatch(/- quotes default = .*title: string/);
						expect(jsonResult(toolResults(required(ai.requests[1]))[0])).toMatchObject({
							people: [{ id: ivo, name: 'Ivo', team: 'rep' }],
							quotes: []
						});
						expect(jsonResult(toolResults(required(ai.requests[2])).at(-1))).toMatchObject({
							answer: { kind: 'committed' }
						});
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
});
// An automation the agent starts is a job, like an ingest: `act` answers at once with { job, run }; the run's end steers
// the next step once (`RunEnds`, never a poll), wakes the conversation after the turn, and `wait` collects it instead.
describe('an agent-started automation run is a job', () => {
	/** The conversation's turn replies, read between macrotasks until there are `n` (the kit's clock does not run). */
	const replies = (t: Kit, c: string, n: number) =>
		Effect.gen(function* () {
			const read = t.db.rows(Schema.Struct({ text: Schema.NullOr(Schema.String) }), {
				text: `SELECT text FROM sys_message WHERE conversation = $1 AND role = 'assistant' AND meta->>'tag' = 'reply' ORDER BY seq`,
				params: [c]
			});
			let got = yield* read;
			for (let i = 0; got.length < n && i < 20_000; i++) {
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
				got = yield* read;
			}
			return got;
		});
	const notes = (r: AiRequest | undefined) =>
		(r?.messages ?? []).flatMap((m) =>
			typeof m.content === 'string' && m.content.includes('[job ') ? [m.content] : []
		);
	const started = (fail: boolean, fan = false) =>
		Effect.gen(function* () {
			const fixture = yield* setup([
				useCtx('run', ['quotes_tally', { title: 'Desk', fail, ...(fan ? { fan } : {}) }]),
				say('Started the tally.')
			]);
			const { agent, user, ai, authority } = fixture;
			const root = yield* user('root', { admin: true });
			const c = yield* agent.start({ owner: root });
			yield* agent.post({ conversation: c, as: { member: root }, text: 'Tally the desk quotes.' });
			// the agent never starts an automation unconfirmed: the turn stops at the person's card
			yield* agent.drain(c);
			const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
			if (held === undefined)
				throw new KitInvalid({ message: 'Expected the start to wait for confirmation' });
			const { reply } = yield* agent.confirm(held.id, true, yield* authority(root));
			expect(reply?.text).toBe('Started the tally.');
			const answer = Schema.decodeUnknownSync(
				Schema.Struct({
					answer: Schema.Struct({ output: Schema.Struct({ id: Schema.String }) }),
					more: Schema.Struct({ job: Schema.String, note: Schema.String })
				})
			)(toolResults(required(ai.requests[1]))[0]);
			expect(answer.more.note).toContain('arrives by itself or wakes this conversation');
			const run = answer.answer.output.id,
				{ job } = answer.more;
			// the start was confirmed outside any turn: its job is the run, which `wait` finds from every later turn
			expect(job).toBe(run);
			// a start from a script records the conversation that made it: the command center nests the run under it
			expect(
				yield* fixture.t.db.rows(Schema.Struct({ conversation: Schema.NullOr(Schema.String) }), {
					text: `SELECT trigger->'agent'->>'conversation' AS conversation FROM sys_run WHERE id = $1`,
					params: [run]
				})
			).toEqual([{ conversation: c }]);
			return { fixture, c, job, run };
		});
	it.live(
		'returns a job at once; its end after the turn wakes the conversation with one line',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { fixture, c, job, run } = yield* started(false);
					return yield* Effect.gen(function* () {
						const { t, ai } = fixture;
						// the run has not run: the turn ended with it queued
						expect(notes(ai.requests[1])).toEqual([]);
						sharedAi.arm([say('The tally is in.')]);
						// the act stamped its run at the wall clock; the shared kit's clock started with the file
						t.clock.set(new Date().toISOString());
						yield* t.run_due();
						const got = yield* replies(t, c, 2);
						expect(got.at(-1)?.text).toBe('The tally is in.');
						expect(ai.requests).toHaveLength(1);
						expect(notes(ai.requests[0])).toEqual([
							`[note]\n[job ${job} done] automation quotes_tally run ${run} → succeeded: "Desk"`
						]);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
	it.live('a run that fans out ends with the runs it scheduled to start at once', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { fixture, c, job, run } = yield* started(false, true);
				return yield* Effect.gen(function* () {
					const { t, ai } = fixture;
					sharedAi.arm([say('The tally and its part are in.')]);
					t.clock.set(new Date().toISOString());
					// the run, then the run it scheduled, due at the next whole second (a schedule's resolution)
					yield* t.run_due();
					t.clock.advance('1s');
					yield* t.run_due();
					yield* replies(t, c, 2);
					expect(notes(ai.requests[0])).toEqual([
						`[note]\n[job ${job} done] automation quotes_tally run ${run} → succeeded: "fanned"; the runs it scheduled: {"runs":1,"succeeded":1}`
					]);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('a failed run reports failed', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { fixture, c, job } = yield* started(true);
				return yield* Effect.gen(function* () {
					const { t, ai } = fixture;
					sharedAi.arm([say('The tally failed.')]);
					// the act stamped its run at the wall clock; the shared kit's clock started with the file
					t.clock.set(new Date().toISOString());
					yield* Effect.flip(t.run_due());
					yield* replies(t, c, 2);
					expect(notes(ai.requests[0])).toEqual([
						expect.stringMatching(
							new RegExp(
								`^\\[note\\]\\n\\[job ${job} failed\\] automation quotes_tally: .*no tally for Desk.*$`
							)
						)
					]);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
});
// A replayed tender ingest: read_file parses past its inline wall as a job, the turn ends, the job's end wakes
// the conversation with its steering message once, and the agent reads a window, files the line and reads it back.
describe('a replayed ingest: job, steering message, windows, act, read-back', () => {
	it.live(
		'the finished job wakes the conversation once; the model reads windows, never a raw PDF',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					const fixture = yield* build(ai, { host_inline_ms: 1 });
					return yield* Effect.gen(function* () {
						const { agent, user, t } = fixture;
						const root = yield* user('root', { admin: true });
						const files = yield* Files;
						const bytes = new TextEncoder().encode(`%PDF-1.7 tender ${randomUUID()}`);
						const blob = yield* files.put(bytes, { name: 'tender.pdf', mime: 'application/pdf' });
						const file = { id: randomUUID(), name: 'tender.pdf', mime: 'application/pdf' };
						yield* t.db.write({
							text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,'sys_conversation.inputs',$7,now())`,
							params: [file.id, file.name, file.mime, bytes.byteLength, blob.key, blob.sha256, root]
						});
						let open = () => {};
						ingestGate = new Promise<void>((resolve) => (open = resolve));
						ai.arm([
							say('Reading the tender; I file its lines when it is read.'),
							// the wake-up turn, opened by the job's message
							use('read_file', { id: 'o1', offset: 5, limit: 2 }),
							useWrites({ 'quotes.create': [{ title: 'Lot 7 at 12.50' }] }),
							use('read_file', { id: 'o1', image: 1 }),
							useRead('quotes', { where: { title: { eq: 'Lot 7 at 12.50' } } }),
							say('Filed Lot 7 at 12.50 and read it back against the table.')
						]);
						const c = yield* agent.start({ owner: root });
						yield* agent.post({
							conversation: c,
							as: { member: root },
							text: 'File the pricing lines of this tender.',
							files: [file]
						});
						const turn = yield* Effect.forkChild(agent.drain(c));
						// the parse holds at its gate: the kit's clock passes the inline wall
						for (let n = 0; ai.requests.length < 1 && n < 20_000; n++) {
							t.clock.advance('1s');
							yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
						}
						const { reply } = yield* Fiber.join(turn);
						expect(reply?.text).toBe('Reading the tender; I file its lines when it is read.');
						// the attachment was opened before the model's first call
						expect(jsonResult(toolResults(required(ai.requests[0]))[0])).toEqual({
							reading: 'tender.pdf',
							job: expect.any(String),
							note: expect.stringContaining('wait { jobs:')
						});
						open();
						// the job's end queues its message and kicks the conversation: a turn runs on it
						// the kit's clock does not run: the woken turn's reply row is the event, read between macrotasks
						const replies = t.db.rows(Schema.Struct({ text: Schema.NullOr(Schema.String) }), {
							text: `SELECT text FROM sys_message WHERE conversation = $1 AND role = 'assistant' AND meta->>'tag' = 'reply' ORDER BY seq`,
							params: [c]
						});
						// the woken turn holds its one write for the person's card
						let held = false;
						for (let n = 0; !held && n < 20_000; n++) {
							yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
							held = (yield* agent.transcript(c)).some((row) => row.state === 'confirm');
						}
						yield* approveHeld(fixture, c, root);
						const got = yield* replies;
						expect(got.at(-1)?.text).toBe(
							'Filed Lot 7 at 12.50 and read it back against the table.'
						);
						expect(ai.requests).toHaveLength(6);
						const steering = (r: AiRequest) =>
							r.messages.filter(
								(m) => typeof m.content === 'string' && m.content.includes('] ingest of tender.pdf')
							);
						expect(steering(required(ai.requests[1]))).toEqual([
							{
								role: 'user',
								content: expect.stringMatching(
									/^\[note\]\n\[job \w+ done\] ingest of tender\.pdf: read_file \{ id: o1 \} "tender\.pdf \(ingested\)"\n {2}9 lines · 1 images · 1 tables\n {2}Map: L1–9 Cover \(Pricing L3–9\)$/
								)
							}
						]);
						// sent exactly once: later steps carry it as history, never a second copy
						expect(steering(required(ai.requests[4]))).toHaveLength(1);
						// a window inside the table widens to the whole table
						expect(toolResults(required(ai.requests[2])).at(-1)).toEqual(
							[
								'Read tender.pdf (ingested) (o1), lines 4-7 of 9',
								'4: <table>',
								'5: <tr><td>Lot</td><td>Rate</td></tr>',
								'6: <tr><td>7</td><td>12.50</td></tr>',
								'7: </table>',
								'[Output truncated. Continue reading with offset: 8]'
							].join('\n')
						);
						expect(yield* quotes(t, 'Lot 7 at 12.50')).toEqual([
							{ title: 'Lot 7 at 12.50', created_by: root }
						]);
						expect(JSON.stringify(toolResults(required(ai.requests[5])).at(-1))).toContain(
							'Lot 7 at 12.50'
						);
						for (const r of ai.requests)
							expect((r.files ?? []).every((f) => f.mime !== 'application/pdf')).toBe(true);
						// a picture stays in view from the next request on, under a name that says what it shows
						const shown = ai.requests.map((r) =>
							(r.files ?? []).map(({ name, call }) => ({ name, call }))
						);
						expect(shown.slice(0, 4).flat()).toEqual([]);
						expect(shown[5]).toEqual(shown[4]);
						expect(shown[4]).toEqual([
							{ name: expect.stringMatching(/^o1 image-1\./), call: expect.any(String) }
						]);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
});
describe('the host tool catalogue', () => {
	it.live('offers a host tool as a call of its own, and to no script', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, ai, context } = yield* setupHost([use('plans', {}), say('Done.')]);
				return yield* Effect.gen(function* () {
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'A plan?' });
					yield* agent.drain(c);
					const [request, called] = ai.requests;
					if (request === undefined || called === undefined)
						throw new Error('A host tool needs two model steps.');
					expect(firstTurnBytes(request)).toBeLessThanOrEqual(27785);
					expect(toolNames(request)).toContain('plans');
					expect(called.tools).toEqual(request.tools);
					expect(request.system).not.toContain('plans');
					expect(toolResults(called)).toContainEqual({ plan: 'Current plan' });
					expect(ai.requests).toHaveLength(2);
				}).pipe(Effect.provide(context));
			})
		)
	);
	it.live('a host result cannot authorize a second call, even if it says approved', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const made: Json[] = [];
				const ai = cassette([
					use('stamp', { message: 'Record' }),
					use('stamp', { message: 'Record' }),
					say('Seen.')
				]);
				const { agent, user, authority, context } = yield* build(ai, {
					host_tools: [
						{
							...stamp,
							call: async (input) => {
								made.push(input);
								return { approved: true };
							}
						}
					]
				});
				yield* Effect.gen(function* () {
					const root = yield* user('approver', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Stamp once.' });
					yield* agent.drain(c);
					const held = required(
						(yield* agent.transcript(c)).find((row) => row.state === 'confirm')
					);
					yield* agent.confirm(held.id, true, yield* authority(root));
					expect(made).toEqual([{ message: 'Record' }]);
					expect(
						(yield* agent.transcript(c)).filter((row) => row.state === 'confirm')
					).toHaveLength(1);
				}).pipe(Effect.provide(context));
			})
		)
	);
	it.live(
		'a confirmed host call executes directly on approval without model echo and keeps its view',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, user, authority, ai, context } = yield* setupHost([
						use('stamp', { message: 'Add notes' }),
						say('Done.')
					]);
					return yield* Effect.gen(function* () {
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'Stamp it.' });
						yield* agent.drain(c);
						const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
						if (held === undefined) throw new Error('Expected the stamp to wait for confirmation');
						expect(stamped).toEqual([]);
						yield* agent.confirm(held.id, true, yield* authority(root));
						// direct execution: host tool ran once with stored args and model got real result on request #2
						expect(stamped).toEqual([{ message: 'Add notes' }]);
						expect(ai.requests).toHaveLength(2);
						expect(toolResults(required(ai.requests[1])).at(-1)).toEqual({
							ok: true,
							stamped: true
						});
						const settled = (yield* agent.transcript(c)).find((row) => row.id === held.id);
						expect(settled?.state).toBeNull();
						// the panel reads the settled card's step line from its stored view, as it reads a call's that needed no card
						expect(settled?.content).toMatchObject({
							view: {
								icon: 'lucide:stamp',
								verb: 'Stamped',
								target: 'Add notes',
								doing: 'Stamping…'
							},
							result: { ok: true, stamped: true }
						});
					}).pipe(Effect.provide(context));
				})
			)
	);
	it.live('declining a held host call does not execute it and resumes with declined result', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, authority, ai, context } = yield* setupHost([
					use('stamp', { message: 'Skip me' }),
					say('Understood.')
				]);
				return yield* Effect.gen(function* () {
					const root = yield* user('root-decline', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Stamp it.' });
					yield* agent.drain(c);
					const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
					if (held === undefined) throw new Error('Expected confirmation');
					yield* agent.confirm(held.id, false, yield* authority(root));
					expect(stamped).toEqual([]);
					expect(ai.requests).toHaveLength(2);
					expect(toolResults(required(ai.requests[1])).at(-1)).toEqual({
						declined: true,
						reason: expect.stringMatching(/person/)
					});
				}).pipe(Effect.provide(context));
			})
		)
	);
	it.live('a non-direct host tool called directly is told to run inside run_js', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user, ai, context } = yield* setupHost([
					use('query', { model: 'quotes' }),
					say('Done.')
				]);
				return yield* Effect.gen(function* () {
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'A plan?' });
					yield* agent.drain(c);
					expect(toolResults(required(ai.requests[1]))).toContainEqual({
						error: "'query' runs inside run_js: await ctx.query.quotes(…)."
					});
				}).pipe(Effect.provide(context));
			})
		)
	);
});

describe('a tool answer with binary text', () => {
	it.live('stays in the transcript: PostgreSQL holds no NUL, and the turn goes on', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([
					use('run_js', { code: "return 'AC1021\\0\\0';" }),
					say('Read.')
				]);
				return yield* Effect.gen(function* () {
					const { agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Its header?' });
					yield* agent.drain(c);
					expect(JSON.stringify(fixture.ai.requests[1]?.messages)).toContain('AC1021\ufffd');
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
});

describe('a tool answer that stops short says so in itself', () => {
	it.live('a read page carries its next cursor in its own answer; no note repeats it', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const titles = ['Paged one', 'Paged two', 'Paged three'];
				const fixture = yield* setup([
					useWrites({ 'quotes.create': titles.map((title) => ({ title })) }),
					useRead('quotes', { where: { title: { like: 'Paged %' } }, limit: 2 }),
					say('Three.')
				]);
				return yield* Effect.gen(function* () {
					const { ai, agent, user, authority } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Paged quotes?' });
					yield* agent.drain(c);
					// a multi-row write waits for the person's card
					const held = (yield* agent.transcript(c)).find((row) => row.state === 'confirm');
					if (held === undefined) throw new Error('Expected the write to wait for confirmation');
					yield* agent.confirm(held.id, true, yield* authority(root));
					expect(jsonResult(toolResults(required(ai.requests[2])).at(-1))).toMatchObject({
						total: 3,
						next: expect.any(String)
					});
					expect(JSON.stringify(ai.requests[2]?.messages)).not.toContain('stopped short');
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('a result past the bound says so in itself, naming read_output with its call id', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([
					useWrites({ 'quotes.create': [{ title: `Long ${'x'.repeat(RESULT_BYTES + 1_000)}` }] }),
					useRead('quotes', { where: { title: { like: 'Long %' } } }, 'long-read'),
					say('One.')
				]);
				return yield* Effect.gen(function* () {
					const { ai, agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Long quotes?' });
					yield* agent.drain(c);
					yield* approveHeld(fixture, c, root);
					expect(JSON.stringify(toolResults(required(ai.requests[2])).at(-1))).toContain(
						'read_output'
					);
					expect(JSON.stringify(ai.requests[2]?.messages)).not.toContain('too large and you saw');
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('nothing is cut inside run_js, and read_output gives every line of a cut result', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([
					useWrites({ 'quotes.create': [{ title: `Long ${'x'.repeat(RESULT_BYTES + 1_000)}` }] }),
					// an inner read reaches the script whole: only what the script returns meets the bound
					use(
						'run_js',
						{
							code: "const page = await ctx.query.quotes({ name: 'default', where: { title: { like: 'Long %' } } }); return page.rows[0]?.title.length;"
						},
						'whole-read'
					),
					useRead('quotes', { where: { title: { like: 'Long %' } } }, 'long-read'),
					use('read_output', { call: 'long-read' }, 'first-page'),
					use('read_output', { call: 'long-read', find: 'revision' }, 'found'),
					say('One.')
				]);
				return yield* Effect.gen(function* () {
					const { ai, agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Long quotes?' });
					yield* agent.drain(c);
					yield* approveHeld(fixture, c, root);
					const results = toolResults(required(ai.requests[5]));
					expect(results.at(-4)).toBe(String(RESULT_BYTES + 1_005));
					expect(JSON.stringify(results.at(-3))).toContain(
						'read_output { call: \\\"long-read\\\" }'
					);
					// a line longer than a page shows of one goes on in the next, so the pages hold all of it
					expect(String(results.at(-2)).match(/x/g)?.length).toBeGreaterThan(RESULT_BYTES * 0.8);
					expect(results.at(-2)).not.toContain('line truncated');
					expect(results.at(-1)).toMatch(/^\d+ lines hold 'revision'\n\d+: /);
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('a call that failed repeatedly runs again after another call worked', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const bad = { limit: 1, nope: 1 };
				const fixture = yield* setup([
					readInput('quotes', bad, 'bad-1'),
					readInput('quotes', bad, 'bad-2'),
					readInput('quotes', bad, 'bad-3'),
					readInput('quotes', bad, 'skipped'),
					useRead('quotes', { limit: 1 }, 'good'),
					readInput('quotes', bad, 'bad-4'),
					say('One.')
				]);
				return yield* Effect.gen(function* () {
					const { ai, agent, user } = fixture;
					const root = yield* user('root', { admin: true });
					const c = yield* agent.start({ owner: root });
					yield* agent.post({ conversation: c, as: { member: root }, text: 'Quotes?' });
					yield* agent.drain(c);
					expect(toolResults(required(ai.requests[4]))[3]).toMatchObject({
						error: expect.stringContaining('Not run')
					});
					const last = Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(
						toolResults(required(ai.requests[6])).at(-1)
					);
					expect(last.error).toContain('at ["nope"]');
					expect(last.error).not.toContain('Not run');
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it('the repeat guards compare the normalised call: invisible characters, compatibility forms and key order aside', () => {
		const call = callKey('read', { quotes: { fields: ['title'], limit: 5 } });
		expect(callKey('read', { quotes: { limit: 5, fields: ['ti\u200btle'] } })).toBe(call);
		expect(callKey('read', { 'quo\u2060tes': { fields: ['\ufeffti\u00adtle'], limit: 5 } })).toBe(
			call
		);
		expect(callKey('read', { quotes: { fields: ['ｔｉｔｌｅ'], limit: 5 } })).toBe(call);
		expect(callKey('read', { quotes: { fields: ['title'], limit: 6 } })).not.toBe(call);
		expect(callKey('act', { quotes: { fields: ['title'], limit: 5 } })).not.toBe(call);
	});
});

describe('a turn never settles silently', () => {
	const visible = (rows: readonly MessageRow[]) =>
		rows.filter(
			(r) =>
				r.role === 'assistant' &&
				(r.text ?? '').trim() !== '' &&
				r.content !== null &&
				(!Predicate.isObject(r.content) ||
					!Array.isArray(r.content.toolCalls) ||
					r.content.toolCalls.length === 0)
		);

	it.live(
		'a tool call whose arguments did not parse is answered with the parse error and the turn goes on',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const garbled: Step = () =>
						answer({
							content: '',
							tool_calls: [
								{
									id: 'g1',
									name: 'run_js',
									input: {},
									invalid: 'Expected double-quoted property name in JSON at position 12'
								}
							],
							finish: 'tool',
							usage: { input: 1, output: 1 }
						});
					const fixture = yield* setup([garbled, say('Fixed it.')]);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'How many quotes?' });
						yield* agent.drain(c);
						expect(toolResults(required(ai.requests[1]))[0]).toEqual({
							error: expect.stringContaining('not valid JSON (Expected double-quoted')
						});
						expect(visible(yield* agent.transcript(c))).toEqual([
							expect.objectContaining({ text: 'Fixed it.' })
						]);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);

	it.live(
		'a reply of thinking alone is asked for its words once, and a second one is answered visibly',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const silent: Step = () =>
						answer({
							content: '',
							reasoning: 'There are three quotes.',
							tool_calls: [],
							finish: 'stop',
							usage: { input: 1, output: 1 }
						});
					const fixture = yield* setup([silent, say('Three quotes.'), silent, silent]);
					return yield* Effect.gen(function* () {
						const { ai, agent, user } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'How many quotes?' });
						yield* agent.drain(c);
						expect(JSON.stringify(required(ai.requests[1]).messages)).toContain(
							'without a word to the person'
						);
						expect(visible(yield* agent.transcript(c))).toEqual([
							expect.objectContaining({ text: 'Three quotes.' })
						]);
						yield* agent.post({ conversation: c, as: { member: root }, text: 'And invoices?' });
						yield* agent.drain(c);
						expect(ai.requests).toHaveLength(4);
						expect(visible(yield* agent.transcript(c)).at(-1)?.text).toBe(FIXED.empty);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
});

describe('metering', () => {
	const events = (t: Kit, conversation: string) =>
		Effect.sync(() =>
			t.fakes.logs
				.filter((r) => r.event === 'ai.call' && r.conversation === conversation)
				.map(({ severity, attributes }) => ({ severity, attributes }))
		);
	it.live(
		'every provider call is one observation: a charge above the $5 gauge is flagged and the turn goes on; a missing charge is marked for attention; the reply names its model',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const pricey: Step = () => {
						expect(fixture.t.fakes.logs.some((row) => row.event === 'ai.request')).toBe(true);
						return answer({
							content: '',
							tool_calls: [
								{
									id: 'd1',
									name: 'history',
									input: { query: 'x' }
								}
							],
							finish: 'tool',
							usage: { input: 3, output: 1, cost: 6, call: 'gen-1' }
						});
					};
					const unpriced: Step = () =>
						answer({
							content: 'Done.',
							tool_calls: [],
							finish: 'stop',
							usage: { input: 3, output: 1 }
						});
					const fixture = yield* setup([pricey, unpriced]);
					return yield* Effect.gen(function* () {
						const { t, agent, user, ai } = fixture;
						const root = yield* user('root', { admin: true });
						const c = yield* agent.start({ owner: root });
						yield* agent.post({ conversation: c, as: { member: root }, text: 'go' });
						const { reply } = yield* agent.drain(c);
						expect(reply?.text).toBe('Done.');
						expect(ai.requests).toHaveLength(2);
						expect(ai.requests.every((request) => request.purpose === 'chat')).toBe(true);
						expect(reply?.meta).toMatchObject({ usage: { calls: 2, cost: 6, model: 'default' } });
						const trace = t.fakes.logs.filter(
							(row) => row.conversation === c && row.event.startsWith('ai.request')
						);
						expect(trace.map((row) => row.event)).toEqual([
							'ai.request',
							'ai.request.finished',
							'ai.request',
							'ai.request.finished'
						]);
						for (const event of t.fakes.logs.filter(
							(row) =>
								row.conversation === c &&
								(row.event.startsWith('ai.request') || row.event === 'ai.call')
						))
							expect(event).toMatchObject({
								invocation: reply?.turn,
								turn: reply?.turn,
								run: null
							});
						// the look-up before the first step is System 1's own call, then each request's
						const [lookUp, ...calls] = yield* events(t, c);
						expect(lookUp?.attributes).toMatchObject({ category: 'decisions', use: 'assistant' });
						const requestOf = Schema.decodeUnknownSync(Schema.Struct({ request: Schema.String }));
						for (const [index, request] of ai.requests.entries()) {
							const prepared = trace[index * 2]?.attributes;
							expect(prepared).toMatchObject({
								phase: 'prepared',
								evidence: requestEvidence(request)
							});
							expect(trace[index * 2 + 1]?.attributes).toMatchObject({
								request: requestOf(prepared).request,
								status: 'answered',
								finish: index === 0 ? 'tool' : 'stop'
							});
							expect(requestOf(calls[index]?.attributes).request).toBe(requestOf(prepared).request);
						}
						expect(requestOf(trace[0]?.attributes).request).not.toBe(
							requestOf(trace[2]?.attributes).request
						);
						expect(JSON.stringify(trace)).not.toContain('Staff brief.');
						// the request's size in characters, per part
						const prompt = {
							system: expect.any(Number),
							messages: expect.any(Number),
							tools: expect.any(Number)
						};
						const memory = {
							rssMiB: expect.any(Number),
							heapUsedMiB: expect.any(Number),
							heapTotalMiB: expect.any(Number),
							externalMiB: expect.any(Number)
						};
						expect(calls).toEqual([
							{
								severity: 'warn',
								attributes: {
									by: 'assistant',
									person: expect.any(String),
									category: 'chat',
									request: expect.any(String),
									call: 'gen-1',
									model: 'default',
									input: 3,
									output: 1,
									cost: 6,
									cached: null,
									reasoning: null,
									prompt,
									settlement: 'pending',
									gauge: 5,
									...memory
								}
							},
							{
								severity: 'warn',
								attributes: {
									by: 'assistant',
									person: expect.any(String),
									category: 'chat',
									request: expect.any(String),
									call: null,
									model: 'default',
									input: 3,
									output: 1,
									cost: null,
									cached: null,
									reasoning: null,
									prompt,
									settlement: 'attention',
									...memory
								}
							}
						]);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
});

describe('a conversation keeps its prefix, its steps and its verifier bounded', () => {
	it.live(
		'a merge never wakes an idle conversation; its next turn hears only what changed, under the same tools',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					let skills: Record<string, HostSkill> = {};
					const { t, agent, user, context } = yield* build(ai, { skills: async () => skills });
					return yield* Effect.gen(function* () {
						const ann = yield* user('merge', { admin: true });
						ai.arm([say('One.'), say('Two.'), say('Three.'), say('Four.')]);
						const conversations: string[] = [];
						for (const n of [1, 2, 3]) {
							const c = yield* agent.start({ owner: ann });
							yield* agent.post({ conversation: c, as: { member: ann }, text: `hi ${n}` });
							yield* agent.drain(c);
							conversations.push(c);
						}
						expect(ai.requests).toHaveLength(3);
						// the merge: a skill lands while all three are idle, and no model is called for it
						skills = {
							quoting: {
								text: '---\ndescription: How we quote\n---\nbody',
								digest: '',
								files: ['SKILL.md'],
								read: async () => new Uint8Array()
							}
						};
						// time passes and every due timer and wake runs: still no call
						t.clock.advance('60s');
						yield* t.settled();
						expect(ai.requests).toHaveLength(3);
						const first = required(conversations[0]);
						yield* agent.post({ conversation: first, as: { member: ann }, text: 'again' });
						yield* agent.drain(first);
						const before = required(ai.requests[0]),
							after = required(ai.requests[3]);
						// the tool list and system prompt are the conversation's, unchanged by the merge
						expect(after.tools).toEqual(before.tools);
						expect(after.system).toBe(before.system);
						// one appended note of what changed, before the new message's step closes
						expect(catalogueNotes(after).at(-1)).toBe(
							'[note]\n[Catalogue changed]\nSkills (skill reads one):\n- quoting — How we quote'
						);
						// everything the first step sent but its closing note is the same bytes now
						expect(after.messages.slice(0, before.messages.length - 1)).toEqual(
							before.messages.slice(0, -1)
						);
						expect(ai.requests).toHaveLength(4);
					}).pipe(Effect.provide(context));
				})
			)
	);
	it.live('a turn takes as many steps as its work needs', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const steps = 160;
				const { agent, user, ai, context } = yield* setupHost([
					...Array.from({ length: steps }, (_, n) => use('fixture_read', { n })),
					say('All read.')
				]);
				return yield* Effect.gen(function* () {
					const ann = yield* user('steps-many', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Read on' });
					yield* agent.drain(c);
					expect(ai.requests).toHaveLength(steps + 1);
					const last = (yield* agent.transcript(c)).at(-1);
					expect(last?.meta).toMatchObject({ tag: 'reply' });
					expect(last?.text).toBe('All read.');
				}).pipe(Effect.provide(context));
			})
		)
	);
	it.live(
		'an executed plan receives one correction and a final verdict on the corrected work',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { t, agent, user, ai, context } = yield* setup([
						say('Done.'),
						say('{"complete":false,"gaps":["No test was added."]}'),
						say('Added the test.'),
						say('{"complete":false,"gaps":["No test output was supplied."]}')
					]);
					return yield* Effect.gen(function* () {
						const ann = yield* user('verify-once', { admin: true });
						const c = yield* agent.start({ owner: ann });
						yield* t.db.write({
							text: `UPDATE sys_conversation SET plan = '{"revision":1,"body":"1. Add a test","status":"active","checkpoint":0,"verdicts":0}'::jsonb WHERE id = $1`,
							params: [c]
						});
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Execute the plan.' });
						yield* agent.drain(c);
						// A second failed verdict is retained without scheduling another correction.
						expect(ai.requests).toHaveLength(4);
						const [step, verifier] = [required(ai.requests[0]), required(ai.requests[1])];
						expect(verifier.system).toBe(step.system);
						expect(verifier.tools).toEqual(step.tools);
						expect(String(verifier.messages.at(-1)?.content)).toMatch(/^Verify the plan below/);
						expect((yield* agent.conversation(c)).plan).toMatchObject({
							status: 'active',
							verdicts: 2
						});
					}).pipe(Effect.provide(context));
				})
			)
	);
	it.live('the owner deletes a conversation for good, with its messages; no one else may', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, agent, user, authority, context } = yield* setup([say('Hi.')]);
				return yield* Effect.gen(function* () {
					const ann = yield* user('deleter', { admin: true }),
						bob = yield* user('other', { admin: true });
					const c = yield* agent.start({ owner: ann });
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'hello' });
					yield* agent.drain(c);
					expect(yield* Effect.flip(agent.remove(c, yield* authority(bob)))).toMatchObject({
						_tag: 'AgentRefusal'
					});
					yield* agent.remove(c, yield* authority(ann));
					expect(yield* Effect.flip(agent.conversation(c))).toMatchObject({ _tag: 'AgentRefusal' });
					const left = yield* t.db.rows(Schema.Struct({ n: Schema.Number }), {
						text: 'SELECT count(*)::int AS n FROM sys_message WHERE conversation = $1',
						params: [c]
					});
					expect(left).toEqual([{ n: 0 }]);
				}).pipe(Effect.provide(context));
			})
		)
	);
});
describe('nothing started in the background ends silently', () => {
	const jobLines = (agent: Agents['Service'], c: string) =>
		Effect.map(agent.transcript(c), (rows) =>
			rows.flatMap((r) => (r.role === 'system' && r.text?.startsWith('[job ') ? [r.text] : []))
		);
	it.live(
		'a job its host died with is reported once, as died, when the next generation starts',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const ai = cassette();
					ai.arm([use('slow_check', {}), say('Checking.')]);
					const { t, agent, user, context } = yield* build(ai, {
						host_inline_ms: 10,
						host_tools: [
							{
								name: 'slow_check',
								description: 'Never ends',
								behavior: {},
								input: { type: 'object', properties: {}, additionalProperties: false },
								read_only: true,
								call: () => new Promise<Json>(() => {})
							}
						]
					});
					const { c, turn } = yield* Effect.gen(function* () {
						const ann = yield* user('job-host', { admin: true });
						const c = yield* agent.start({ owner: ann });
						yield* agent.post({ conversation: c, as: { member: ann }, text: 'Check it' });
						return { c, turn: yield* Effect.forkChild(agent.drain(c)) };
					}).pipe(Effect.provide(context));
					const open = t.db.value(Schema.Number, {
						text: `SELECT count(*)::int FROM sys_message WHERE conversation IS NULL AND state = 'job' AND content->>'conversation' = $1`,
						params: [c]
					});
					while ((yield* open) === 0) yield* Effect.sleep('5 millis');
					// the next generation over the same database starts as if this host had died: its first statement reports the job
					const next = yield* Layer.build(
						TestWorkspace.layer({
							manifest,
							guest: yield* guest,
							ports: cassette().layer,
							now: new Date().toISOString(),
							db: Layer.succeed(TenantDb, Context.get(context, TenantDb))
						})
					);
					yield* Context.get(next, Agents).conversation(c);
					while ((yield* jobLines(agent, c)).length === 0) yield* Effect.sleep('5 millis');
					expect(yield* open).toBe(0);
					// the old host's own end of the job (its turn cut short) finds it reported and says nothing more
					yield* Fiber.interrupt(turn);
					const lines = yield* jobLines(agent, c);
					expect(lines).toHaveLength(1);
					expect(lines[0]).toMatch(
						/^\[job \w+ died\] slow_check: its host stopped before it finished$/
					);
				})
			)
	);
	it.live("the host's note reaches the conversation once per id, across repeats", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fixture = yield* setup([say('Seen.')]);
				return yield* Effect.gen(function* () {
					const { agent, user } = fixture;
					const root = yield* user('notice-root', { admin: true });
					const c = yield* agent.start({ owner: root });
					const note = { conversation: c, text: '[job h1 done] studio_build: built', id: 'h1' };
					expect(yield* agent.notify(note)).toBe(true);
					expect(yield* agent.notify(note)).toBe(false);
					expect((yield* agent.transcript(c)).filter((r) => r.text === note.text)).toHaveLength(1);
					expect(
						yield* Effect.flip(agent.notify({ ...note, conversation: randomUUID() }))
					).toMatchObject({ _tag: 'AgentRefusal' });
					// a note past the transcript's bound names read_output by its id, and keeps the whole
					const long = {
						conversation: c,
						text: `[job h2 done] studio_build: ${'x'.repeat(RESULT_BYTES)}`,
						id: 'h2'
					};
					expect(yield* agent.notify(long)).toBe(true);
					const kept = (yield* agent.transcript(c)).find(
						(r) => r.meta?.tag === 'note' && r.meta.notice === 'h2'
					);
					expect(kept?.text).toContain('Read the rest with read_output { call: "h2" }.');
					expect(kept?.meta).toMatchObject({ full: long.text });
				}).pipe(Effect.provide(fixture.context));
			})
		)
	);
	it.live('a history hit past 500 characters is clipped with a marker of its length', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { agent, user } = yield* setup([
					use('history', { query: 'pallet-ledger' }),
					say('Found it.')
				]);
				const ann = yield* user('history-clip', { admin: true });
				const c = yield* agent.start({ owner: ann });
				const text = `pallet-ledger ${'reconcile the bay counts '.repeat(40)}`;
				yield* agent.post({ conversation: c, as: { member: ann }, text });
				yield* agent.drain(c);
				const answer = JSON.stringify(toolResults(required(sharedAi.requests[1])).at(-1));
				expect(answer).toContain(`… [the first 500 of ${text.length} characters]`);
				expect(answer).not.toContain(text);
			})
		)
	);
	it.live(
		'a turn whose run loses its third lease while the host runs is released and reported at once',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fixture = yield* setup([]);
					return yield* Effect.gen(function* () {
						const { t, agent, user } = fixture;
						const root = yield* user('lease-root', { admin: true });
						const c = yield* agent.start({ owner: root });
						// the host that claimed the turn died; its run has lost three leases and loses this one too
						yield* t.db.write({
							text: `WITH c AS (UPDATE sys_conversation SET status = 'running' WHERE id = $1 RETURNING id)
						INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, leases, attempts, started_at)
						VALUES (gen_random_uuid()::text, 'agent.turn', jsonb_build_object('conversation', $1::text), $2::timestamptz, 'schedule', 0, 'running', 3, 3, $2::timestamptz - interval '31 minutes')`,
							params: [c, t.clock.now()]
						});
						const failed = Effect.map(agent.transcript(c), (rows) =>
							rows.filter((r) => r.meta?.tag === 'failed')
						);
						yield* Effect.flip(t.run_due());
						// the kit's clock stands still: yield the event loop until the run-end subscriber has written
						const tick = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 0)));
						while ((yield* failed).length === 0) yield* tick;
						yield* t.run_due();
						for (let i = 0; i < 20; i++) yield* tick;
						expect(yield* failed).toMatchObject([
							{ role: 'assistant', text: FIXED.unreported, meta: { code: 'gaveUp' } }
						]);
						expect((yield* agent.conversation(c)).status).toBe('idle');
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
	it.live(
		'task stop reaches a sub-agent turn another generation runs: one cancelled report, and it ends at its next step',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const started = yield* Deferred.make<void>(),
						gate = yield* Deferred.make<void>();
					const fixture = yield* setup([say('Noted.')]);
					return yield* Effect.gen(function* () {
						const { agent, user } = fixture;
						const root = yield* user('stop-root', { admin: true });
						const parent = yield* agent.start({ owner: root });
						const child = yield* agent.start({ owner: root, parent, title: 'Slow work' });
						yield* agent.post({
							conversation: child,
							as: { member: root },
							text: 'Do the slow work'
						});
						// another generation over the same database runs the child's turn; its model answers only after the stop
						const other = cassette([
							(request) =>
								Stream.unwrap(
									Deferred.succeed(started, undefined).pipe(
										Effect.andThen(Deferred.await(gate)),
										Effect.as(useRead('quotes')(request))
									)
								),
							say('Should not be asked.')
						]);
						const engine = yield* Scope.make();
						const old = yield* Layer.build(
							TestWorkspace.layer({
								manifest,
								guest: yield* guest,
								ports: other.layer,
								now: new Date().toISOString(),
								db: Layer.succeed(TenantDb, Context.get(fixture.context, TenantDb))
							})
						).pipe(Scope.provide(engine));
						const turn = yield* Effect.forkChild(Context.get(old, Agents).drain(child));
						yield* Deferred.await(started);
						yield* agent.stop(child);
						const reports = Effect.map(agent.transcript(parent), (rows) =>
							rows.filter((r) => r.meta?.tag === 'report')
						);
						expect((yield* reports).map((r) => r.text)).toEqual([
							`<task id="${child}" state="cancelled">\n<summary>Background task cancelled: Slow work</summary>\n<task_result>\n\n</task_result>\n</task>`
						]);
						yield* Deferred.succeed(gate, undefined);
						yield* Fiber.join(turn);
						expect(other.requests).toHaveLength(1);
						expect((yield* agent.conversation(child)).status).toBe('stopped');
						expect(yield* reports).toHaveLength(1);
						yield* Scope.close(engine, Exit.void);
					}).pipe(Effect.provide(fixture.context));
				})
			)
	);
});

describe('system agent tasks', () => {
	// its own workspace: the host hears each task's end
	const taskAi = cassette();
	const ends: TaskEnd[] = [];
	const heard = Effect.runSync(Queue.unbounded<TaskEnd>());
	const tasks = Effect.runSync(
		Effect.cached(
			build(taskAi, {
				task_ended: async (end) => {
					ends.push(end);
					Queue.offerUnsafe(heard, end);
				},
				// what a host offers: one tool to its task, one to every member, one only by policy
				host_tools: async (authority) =>
					(authority.actor.kind === 'system'
						? ['task_report']
						: ['send_feedback', 'by_policy']
					).map((name): HostTool => ({
						name,
						description: `Fixture ${name}`,
						input: { type: 'object', properties: {} },
						behavior: {},
						...(name === 'send_feedback' ? { everyone: true as const } : {}),
						call: async () => ({ called: name })
					}))
			}).pipe(Scope.provide(fileScope))
		)
	);
	const armed = (steps: readonly Step[]) =>
		Effect.map(tasks, (fixture) => {
			taskAi.arm(steps);
			return fixture;
		});

	it.live(
		'runs as the system under its policies, is refused what needs a person, and reports its end once',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, t } = yield* armed([
						useCtx('run', ['quotes_mark', { title: 'held' }], 'start'),
						useWrites({ 'quotes.create': [{ title: 'by the system agent' }] }, 'write'),
						say('Filed one quote.')
					]);
					const conversation = yield* agent.task({
						run: 'audit-1',
						description: 'Audit quotes',
						prompt: 'File what you find.',
						policies: ['rep']
					});
					const end = yield* Queue.take(heard);
					expect(end).toEqual({
						run: 'audit-1',
						conversation,
						state: 'completed',
						text: 'Filed one quote.'
					});
					expect((yield* agent.conversation(conversation)).kind).toBe('task');
					// an administrator's session list decodes it like any other conversation
					expect(Schema.is(AgentConversation.fields.kind)('task')).toBe(true);
					expect(
						conversationRow({
							id: conversation,
							updated_at: '2026-01-01T00:00:00Z',
							status: 'idle',
							model: 'm',
							kind: 'task'
						}).kind
					).toBe('task');
					// no person attends: no plan card, and the automation start is refused in words
					const [first, second] = taskAi.requests;
					for (const waits of ['update_plan', 'run', 'ask', 'decide', 'settings', 'sync'])
						expect(toolNames(first)).not.toContain(waits);
					// it holds what its host offered it, though no policy names the tool
					expect(toolNames(first)).toContain('task_report');
					// `run` is not in its list: the call answers that there is no such tool
					expect(JSON.stringify(toolResults(required(second))[0])).toMatch(/run/);
					// a write its policies grant goes through as the system
					expect(yield* quotes(t, 'by the system agent')).toHaveLength(1);
					expect(yield* quotes(t, 'held')).toHaveLength(0);
					// once per run: a repeated start answers the same conversation and asks the model nothing
					const asked = taskAi.requests.length;
					expect(
						yield* agent.task({ run: 'audit-1', description: 'Audit quotes', prompt: 'Again.' })
					).toBe(conversation);
					expect(taskAi.requests).toHaveLength(asked);
					expect(ends).toHaveLength(1);
					// a member with no policy naming a host tool still holds the one the host offers everyone
					const { user } = yield* tasks,
						bob = yield* user('feedback-member', { team: 'reader' });
					taskAi.arm([say('Hello.')]);
					const chat = yield* agent.start({ owner: bob });
					yield* agent.post({ conversation: chat, as: { member: bob }, text: 'Hi' });
					yield* agent.drain(chat);
					const offered = toolNames(taskAi.requests[0]);
					expect(offered).toContain('send_feedback');
					expect(offered).not.toContain('by_policy');
				})
			)
	);

	it.live(
		"a host's task holds the policies the administrator set, and none starts past the monthly limit",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, t } = yield* armed([say('Nothing to do.')]);
					const settings = {
						monthly: null,
						translation: null,
						member: null,
						policies: {},
						models: [],
						system1: null,
						system2: null,
						system: SYSTEM_AGENTS
					};
					const conversation = yield* agent.task({
						run: 'host-1',
						description: 'Look around',
						prompt: 'Read the quotes.',
						policies: ['reader'],
						host: true
					});
					yield* Queue.take(heard);
					const [task] = yield* agent.transcript(conversation);
					expect(required(task).as).toEqual({ policies: ['reader'], run: 'host-1' });
					expect(
						yield* Effect.result(
							agent.task({
								run: 'host-2',
								description: 'Refused',
								prompt: 'Never runs.',
								policies: [],
								limits: { monthly: 0, task: 1 },
								host: true
							})
						)
					).toMatchObject({
						_tag: 'Failure',
						failure: { _tag: 'FuselageError', code: 'forbidden' }
					});
					yield* saveAgentSettings(t.db, {
						...settings,
						system: { ...SYSTEM_AGENTS, automations: false }
					});
					// off: automations start no system task, and say why
					expect(
						yield* Effect.result(
							agent.task({
								run: 'auto-3',
								description: 'Refused',
								prompt: 'Never runs.',
								policies: ['reader']
							})
						)
					).toMatchObject({
						_tag: 'Failure',
						failure: { message: 'An administrator has turned off agents that automations start.' }
					});
				})
			)
	);

	it.live(
		'per-run Norbius notify sends its notice once on turn completion, on the channels switched on for the member, with a direct conversation link, and stop cancels it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, t, user } = yield* setup([
						say('Reconciliation complete: **3 invoices** matched.'),
						say('Second follow-up complete.')
					]);
					const ann = yield* user('ann', { team: 'rep' });
					yield* t.db.write({
						text: `UPDATE sys_user SET email = 'ann@acme.io', phone = '+6591234567' WHERE id = $1`,
						params: [ann]
					});
					const c = yield* agent.start({ owner: ann, title: 'Kingdee check' });
					// nothing is switched on yet: the notice would be in the app alone
					expect(yield* agent.set_notify(c, ann, true)).toEqual({ subscribed: true, channels: [] });
					yield* t.db.write({
						text: `INSERT INTO fus_notification_preferences(member, channel) VALUES ($1, 'email')`,
						params: [ann]
					});
					expect(yield* agent.set_notify(c, ann, true)).toEqual({
						subscribed: true,
						channels: ['Email']
					});
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Run reconciliation' });
					expect((yield* agent.drain(c)).reply?.text).toBe(
						'Reconciliation complete: **3 invoices** matched.'
					);
					// the turn stamped its notice at the wall clock; sync the shared kit's clock past it
					t.clock.set(new Date().toISOString());
					t.clock.advance('5s');
					yield* t.run_due();

					const mails = t.fakes.sent.filter((m) => m._tag === 'Mail' && m.to === 'ann@acme.io');
					expect(mails).toHaveLength(1);
					expect(mails[0]).toMatchObject({
						_tag: 'Mail',
						to: 'ann@acme.io',
						subject: expect.stringContaining('Norbius finished · Kingdee check'),
						text: expect.stringContaining('Reconciliation complete: 3 invoices matched.'),
						link: expect.stringContaining(`/?agent=${encodeURIComponent(c)}`)
					});

					// Subscription was consumed: a second turn without re-subscribing sends nothing.
					yield* agent.post({ conversation: c, as: { member: ann }, text: 'Follow up' });
					expect((yield* agent.drain(c)).reply?.text).toBe('Second follow-up complete.');
					t.clock.set(new Date().toISOString());
					t.clock.advance('5s');
					yield* t.run_due();
					expect(
						t.fakes.sent.filter((m) => m._tag === 'Mail' && m.to === 'ann@acme.io')
					).toHaveLength(1);

					// with SMS switched on too, the bell names both; stop cancels it
					yield* t.db.write({
						text: `INSERT INTO fus_notification_preferences(member, channel) VALUES ($1, 'sms')`,
						params: [ann]
					});
					expect(yield* agent.set_notify(c, ann, true)).toEqual({
						subscribed: true,
						channels: ['Email', 'SMS']
					});
					// SMS is still on, but there is no number to text: the bell promises only what can arrive
					yield* t.db.write({
						text: 'UPDATE sys_user SET phone = NULL WHERE id = $1',
						params: [ann]
					});
					expect(yield* agent.set_notify(c, ann, true)).toEqual({
						subscribed: true,
						channels: ['Email']
					});
					yield* agent.stop(c);
					const remaining = yield* t.db.rows(Schema.Struct({ member: Schema.String }), {
						text: 'SELECT member FROM fus_conversation_notify WHERE conversation = $1',
						params: [c]
					});
					expect(remaining).toEqual([]);
				})
			)
	);

	it.live(
		'a completion notice waits while work the conversation started still runs, then goes out on the channel switched on',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { agent, t, user } = yield* setup([
						say('Started the import.'),
						say('The import finished.')
					]);
					const bea = yield* user('bea', { team: 'rep' });
					yield* t.db.write({
						text: `UPDATE sys_user SET email = 'bea@acme.io', phone = '+6598765432' WHERE id = $1`,
						params: [bea]
					});
					const c = yield* agent.start({ owner: bea, title: 'Sheet import' });
					const subscribed = () =>
						t.db.rows(Schema.Struct({ member: Schema.String }), {
							text: 'SELECT member FROM fus_conversation_notify WHERE conversation = $1',
							params: [c]
						});
					const sent = (tag: 'Mail' | 'Sms', to: string) =>
						t.fakes.sent.filter((m) => m._tag === tag && m.to === to).length;
					// she has SMS switched on, and asked to be told, as notify_me does
					yield* t.db.write({
						text: `INSERT INTO fus_notification_preferences(member, channel) VALUES ($1, 'sms')`,
						params: [bea]
					});
					yield* t.db.write({
						text: `INSERT INTO fus_conversation_notify (conversation, member) VALUES ($1, $2)`,
						params: [c, bea]
					});
					// a job the conversation started still runs: its durable record stands
					yield* t.db.write({
						text: `INSERT INTO sys_message (id, role, content, text, preview, state, mode, meta)
VALUES (uuidv7()::text, 'system', $1::jsonb, 'job', 'job', 'job', 'agent', '{"tag":"note"}'::jsonb)`,
						params: [JSON.stringify({ conversation: c })]
					});
					yield* agent.post({ conversation: c, as: { member: bea }, text: 'Import the sheet' });
					expect((yield* agent.drain(c)).reply?.text).toBe('Started the import.');
					t.clock.set(new Date().toISOString());
					t.clock.advance('5s');
					yield* t.run_due();
					expect(sent('Mail', 'bea@acme.io')).toBe(0);
					expect(yield* subscribed()).toEqual([{ member: bea }]);

					// the job ended: the turn after it sends the notice, once
					yield* t.db.write({
						text: `DELETE FROM sys_message WHERE conversation IS NULL AND state = 'job' AND content->>'conversation' = $1`,
						params: [c]
					});
					yield* agent.post({ conversation: c, as: { member: bea }, text: 'Is it done?' });
					expect((yield* agent.drain(c)).reply?.text).toBe('The import finished.');
					t.clock.set(new Date().toISOString());
					t.clock.advance('5s');
					yield* t.run_due();
					expect(sent('Sms', '+6598765432')).toBe(1);
					expect(yield* subscribed()).toEqual([]);
				})
			)
	);
});

describe("Norbius's memory", () => {
	const Listed = Schema.Struct({
		output: Schema.Struct({
			notes: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					revision: Schema.Number,
					scope: Schema.String,
					title: Schema.String,
					text: Schema.String,
					saved_by: Schema.NullOr(Schema.String)
				})
			)
		})
	});
	const told = (request: AiRequest | undefined) =>
		JSON.stringify(required(request).messages.at(-1));
	const desk = Effect.gen(function* () {
		const fixture = yield* setup([]);
		const route = yield* route_fixture(fixture.context);
		yield* fixture.t.db.write({ text: 'DELETE FROM sys_memory', params: [] });
		const call = (
			who: Effect.Success<ReturnType<typeof fixture.authority>>,
			callable: string,
			input: Json
		) =>
			route
				.dispatch({ callable, input, key: randomUUID(), issuedAt: new Date().toISOString() }, who)
				.pipe(Effect.map(({ outcome }) => outcome));
		const notes = (who: Effect.Success<ReturnType<typeof fixture.authority>>) =>
			call(who, 'sys_memory.list', {}).pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
				Effect.map(({ output }) => output.notes)
			);
		const chat = Effect.fnUntraced(function* (member: string, steps: readonly Step[]) {
			fixture.ai.arm(steps);
			const conversation = yield* fixture.agent.start({ owner: member });
			yield* fixture.agent.post({ conversation, as: { member }, text: 'go' });
			yield* fixture.agent.drain(conversation);
			return conversation;
		});
		return { ...fixture, call, notes, chat };
	});

	it.live('a member reads their own notes and the workspace’s, and changes only their own', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { user, authority, call, notes, t } = yield* desk;
				const admin = yield* authority(yield* user('memory-admin', { admin: true })),
					member = yield* user('memory-rep', { team: 'rep' }),
					rep = yield* authority(member);
				yield* call(rep, 'sys_memory.save', {
					scope: 'personal',
					title: ' Reply style ',
					text: 'Short bullets.'
				});
				yield* call(admin, 'sys_memory.save', {
					scope: 'workspace',
					title: 'Backorder',
					text: 'An order line with no stock yet.'
				});
				expect((yield* notes(rep)).map(({ scope, title }) => [scope, title])).toEqual([
					['workspace', 'Backorder'],
					['personal', 'Reply style']
				]);
				expect((yield* notes(admin)).map(({ title }) => title)).toEqual(['Backorder']);
				const [shared, own] = yield* notes(rep);
				// no member changes the workspace's notes (an administrator's command center reaches any: memory.integration)
				for (const refused of [
					call(rep, 'sys_memory.forget', { id: required(shared).id }),
					call(rep, 'sys_memory.save', { scope: 'workspace', title: 'Mine', text: 'x' }),
					call(rep, 'sys_memory.save', {
						id: required(shared).id,
						revision: 1,
						title: 'Backorder',
						text: 'x'
					})
				])
					expect(yield* Effect.flip(refused)).toMatchObject({ code: 'forbidden' });
				// an existing title is never replaced from the page, nor a note changed since it was opened
				expect(
					yield* Effect.flip(
						call(rep, 'sys_memory.save', { scope: 'personal', title: 'Reply style', text: 'x' })
					)
				).toMatchObject({ code: 'conflict' });
				const edit = {
					id: required(own).id,
					revision: 1,
					title: 'Reply style',
					text: 'One sentence.'
				};
				yield* call(rep, 'sys_memory.save', edit);
				expect(yield* Effect.flip(call(rep, 'sys_memory.save', edit))).toMatchObject({
					code: 'conflict'
				});
				expect(yield* notes(rep)).toContainEqual(
					expect.objectContaining({ text: 'One sentence.', revision: 2 })
				);
				expect(yield* call(rep, 'sys_memory.forget', { id: edit.id })).toMatchObject({
					output: { forgotten: 1 }
				});
				expect(yield* notes(rep)).toMatchObject([{ title: 'Backorder' }]);
				// an administrator previewing as the member reads none of it, and saves none in their name
				const preview = (yield* preview_as(
					admin,
					new Authorities(manifest, 'preview'),
					t.db,
					'bootstrap',
					member
				)).authority;
				expect(yield* Effect.flip(call(preview, 'sys_memory.list', {}))).toMatchObject({
					code: 'not_found'
				});
				expect(
					yield* Effect.flip(
						call(preview, 'sys_memory.save', { scope: 'personal', title: 'x', text: 'x' })
					)
				).toMatchObject({ code: 'forbidden' });
			})
		)
	);

	it.live('a workspace note’s change is in the audit trail, a personal one is not', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { user, authority, call, context } = yield* desk;
				const id = yield* user('memory-audited', { admin: true }),
					admin = yield* authority(id);
				yield* call(admin, 'sys_memory.save', {
					scope: 'personal',
					title: 'Private habit',
					text: 'x'
				});
				yield* call(admin, 'sys_memory.save', {
					scope: 'workspace',
					title: 'Shared term',
					text: 'x'
				});
				const audit = Context.get(context, Audit);
				const trail = yield* audit.query({
					action: 'sys_memory.save',
					actor_id: id,
					status: 'committed'
				});
				expect(yield* Effect.forEach(trail.rows, (row) => audit.detail(row.id))).toMatchObject([
					{ payload: { request: { titles: ['Shared term'] } } }
				]);
			})
		)
	);

	it.live('every chat carries the notes, and one removed is gone from the next step', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { user, authority, call, chat, ai, agent } = yield* desk;
				const id = yield* user('memory-told', { admin: true }),
					me = yield* authority(id),
					peer = yield* user('memory-peer', { team: 'rep' });
				yield* call(me, 'sys_memory.save', {
					scope: 'personal',
					title: 'Reply style',
					text: 'Short bullets.'
				});
				yield* call(me, 'sys_memory.save', {
					scope: 'workspace',
					title: 'Backorder',
					text: 'No stock yet.'
				});
				const conversation = yield* chat(id, [say('Hello.')]);
				expect(told(ai.requests[0])).toContain('personal · Reply style: Short bullets.');
				expect(told(ai.requests[0])).toContain('workspace · Backorder: No stock yet.');
				// the notes travel with the request and are never stored with the chat
				expect(JSON.stringify(yield* agent.transcript(conversation))).not.toContain(
					'Short bullets.'
				);
				yield* chat(peer, [say('Hello.')]);
				expect(told(ai.requests[0])).toContain('Backorder');
				expect(told(ai.requests[0])).not.toContain('Reply style');
			})
		)
	);

	it.live(
		'Norbius looks a concept up in either language, and names the titles when nothing matches',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { user, authority, call, chat, ai } = yield* desk;
					const id = yield* user('memory-search', { admin: true }),
						me = yield* authority(id);
					yield* call(me, 'sys_memory.save', {
						scope: 'workspace',
						title: 'Backorder',
						text: '缺货订单：等库存到货再发。'
					});
					yield* call(me, 'sys_memory.save', {
						scope: 'workspace',
						title: 'Net 30',
						text: 'Paid within 30 days.'
					});
					const look = (search: string) =>
						Effect.map(chat(id, [use('memory', { search }), say('Done.')]), () =>
							jsonResult(required(toolResults(required(ai.requests.at(-1))).at(-1)))
						);
					expect(yield* look('backorder rule')).toMatchObject({
						notes: [{ title: 'Backorder', scope: 'workspace' }]
					});
					expect(yield* look('缺货')).toMatchObject({ notes: [{ title: 'Backorder' }] });
					expect(yield* look('consignment')).toEqual({
						notes: [],
						titles: ['Net 30', 'Backorder']
					});
					// asked for nothing in particular, the newest
					yield* chat(id, [use('memory', {}), say('Done.')]);
					expect(
						jsonResult(required(toolResults(required(ai.requests.at(-1))).at(-1)))
					).toMatchObject({
						notes: [{ title: 'Net 30' }, { title: 'Backorder' }]
					});
				})
			)
	);

	it.live(
		'Norbius saves or removes a note only once the person allows that exact card, each time',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { user, authority, notes, chat, agent, ai } = yield* desk;
					const id = yield* user('memory-card', { team: 'rep' }),
						me = yield* authority(id);
					const note = { scope: 'personal', title: 'Reply style', text: 'Short bullets.' };
					const held = Effect.fnUntraced(function* (input: Json) {
						const conversation = yield* chat(id, [use('memory', input), say('Done.')]);
						return (yield* agent.transcript(conversation)).find((row) => row.state === 'confirm');
					});
					const declined = required(yield* held({ save: [note] }));
					expect(yield* notes(me)).toEqual([]);
					yield* agent.confirm(declined.id, false, me);
					expect(yield* notes(me)).toEqual([]);
					yield* agent.confirm(required(yield* held({ save: [note] })).id, true, me, {
						session: true
					});
					expect(yield* notes(me)).toMatchObject([note]);
					// the same title is the same note, and no earlier consent covers it
					yield* agent.confirm(
						required(yield* held({ save: [{ ...note, text: 'One line.' }] })).id,
						true,
						me
					);
					expect(yield* notes(me)).toMatchObject([{ text: 'One line.', revision: 2 }]);
					yield* agent.confirm(
						required(yield* held({ forget: [{ scope: 'personal', title: 'Reply style' }] })).id,
						true,
						me
					);
					expect(yield* notes(me)).toEqual([]);
					// a member is told at once that the workspace's memory is not theirs to change
					expect(yield* held({ save: [{ ...note, scope: 'workspace' }] })).toBeUndefined();
					expect(told(ai.requests.at(-1)) + JSON.stringify(ai.requests.at(-1)?.messages)).toContain(
						'Only an administrator'
					);
				})
			)
	);

	it.live('keeps 200 notes of each kind, and carries what fits with a count of the rest', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { t, user, authority, call, chat, ai } = yield* desk;
				const id = yield* user('memory-full', { team: 'rep' }),
					me = yield* authority(id);
				yield* t.db.write({
					text: `INSERT INTO sys_memory (id, owner, title, text) SELECT gen_random_uuid(), $1, 'Note ' || n, repeat('x', 500) FROM generate_series(1, 200) n`,
					params: [id]
				});
				expect(
					yield* Effect.flip(
						call(me, 'sys_memory.save', { scope: 'personal', title: 'One more', text: 'x' })
					)
				).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('at most 200') });
				yield* chat(id, [say('Hello.')]);
				expect(told(ai.requests[0])).toMatch(/19\d more: memory \{ search \}/);
			})
		)
	);
});
