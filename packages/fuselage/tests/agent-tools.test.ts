// The agent catalogue over typed native ports: atomic writes, approvals, workspace search and run waits.
import { madeBy } from '../src/engine/log.ts';
import { memberCap, SYSTEM_AGENTS } from '../src/engine/agent/settings.ts';
import { SYSTEM } from '../src/system/index.ts';
import { createHash } from 'node:crypto';
import { decode as decodePng, encode as encodePng } from 'fast-png';
import { getEventListeners } from 'node:events';
import { describe, expect, it } from '@effect/vitest';
import { afterAll } from 'vitest';
import {
	Clock,
	Context,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberSet,
	Layer,
	Option,
	Predicate,
	PubSub,
	Schema,
	Scope
} from 'effect';
import { TestClock } from 'effect/testing';
import type { Json } from '../src/decl/values.ts';
import {
	type BundlerPort,
	DbError,
	FacilityFailure,
	type HostTool,
	type HostToolContext,
	type HttpFetchOptions,
	type HttpRequest,
	type HttpResponse,
	type Ingested,
	type IngestFile,
	type LogRow,
	off,
	Port,
	type RawDb,
	REFERENCE,
	type Transform,
	type Transformed,
	type WorkspacePort
} from '@norbital-ai/host-api';
import type { Authority } from '../src/engine/contracts.ts';
import { FuselageError } from '../src/protocol/errors.ts';
import { sessionScoped } from '../src/protocol/schema.ts';
import {
	expandPermissionScope,
	permissionScopeOf,
	scopeMatches
} from '../src/engine/agent/permission-scope.ts';
import { conversationFiles, storeFile } from '../src/engine/agent/tools/files.ts';
import { RESULT_BYTES, system } from '../src/engine/agent/context.ts';
import { CallOrigin, HIT_CHARS, OVERVIEW_BYTES } from '../src/engine/agent/tools/types.ts';
import type { AgentEngine } from '../src/engine/agent/config.ts';
import {
	catalogue,
	connectionFact,
	jobs,
	type ToolContext,
	catalogueNote
} from '../src/engine/agent/tools.ts';
import { runJob } from '../src/engine/agent/tools/automations.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { setNotificationPreferences } from '../src/engine/notifications/preferences.ts';
import { learnedWork, workScope } from '../src/engine/agent/learning.ts';
import {
	SYSTEM_UI,
	SystemUiRequest,
	setupRequest,
	systemUiIntent,
	systemUiPath
} from '../src/protocol/system-ui.ts';
import { credentials } from '../src/engine/integrations/credentials.ts';
import { Secrets } from '../src/engine/secrets.ts';
import { layered, type EngineManifest } from '../src/engine/manifest.ts';
import {
	Ai,
	Browser,
	Bundler,
	Convert,
	Drivers,
	Files,
	GuestIsolates,
	Http,
	Images,
	Logs,
	WebRead
} from '../src/engine/ports.ts';
import { FacilitiesLive } from '../src/engine/facilities.ts';
import { CONTACT, files_of, skill_of, TRIM } from './support/run-file-trees.ts';
import {
	automationSignatures,
	buildCodeModeScopeDts
} from '../src/engine/agent/code-mode-scope.ts';
import {
	callablesFor,
	readPaths,
	sweeping,
	syncsFor,
	turnFacts,
	workspaceScope
} from '../src/engine/agent/tools/helpers.ts';
import { describeWorkspace } from '../src/engine/agent/tools/describe.ts';
import { pixelSize, tree_digest } from '@norbital-ai/host-api';
import { machine_bundler, typing_port } from '@norbital-ai/host-api/node';
import {
	Approvals,
	Automations,
	Callables,
	Facilities,
	HostIdentity,
	Live,
	Reads,
	Wake
} from '../src/engine/services.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import { audit_shape } from '../src/engine/audit.ts';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { storable } from '../src/engine/agent/schema.ts';
import { transcriptRow } from '../src/engine/agent/transcript-row.ts';
import { file_attachments } from '../src/engine/agent/attachments.ts';
import { seed_accounts } from './support/accounts.ts';
import { scriptChecker, scriptWorkspace } from './support/script-checker.ts';
import { MODEL_FILES, type ToolAnswer } from '../src/engine/agent/ai.ts';
import { attach } from '../src/engine/agent/tools/helpers.ts';
import { randomUUID } from 'node:crypto';
import { actor_ref } from '../src/engine/access/actor.ts';
import { targetOf as settingsTargetOf } from '../src/engine/agent/tools/settings.ts';

const checker = scriptChecker();
const typingPortFor = (m: EngineManifest, tenant = 'agent-tools') =>
	Effect.map(checker, (service) => typing_port(service, scriptWorkspace(tenant)));

const required = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined) throw new Error('Missing fixture value');
	return value;
};

const member = (
	o: {
		external?: boolean;
		admin?: boolean;
		tools?: readonly string[];
		team?: string;
		id?: string;
	} = {}
): Authority => ({
	key: 'k',
	actor: {
		kind: 'member',
		id: o.id ?? 'ann',
		email: null,
		phone: null,
		external: o.external ?? false,
		admin: o.admin ?? false,
		party: null,
		teams: o.team === undefined ? [] : [o.team],
		team_path: o.team === undefined ? [] : [o.team]
	},
	admin: o.admin ?? false,
	policies: [],
	// an administrator reads every query of every workspace model, as `compile_authority` grants it
	models:
		o.admin === true
			? Effect.runSync(
					compile_authority(
						manifest,
						{
							actor: { kind: 'system', run: 'r', by: { platform: 'test' } },
							admin: true,
							policies: []
						},
						'k'
					)
				).models
			: {},
	automations: [],
	capabilities: { apps: [], tools: o.tools ?? [], syncs: [], personal_connections: [] },
	limits: [],
	teamTree: []
});
const manifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en', agent: { triage: false } },
	exposures: {
		tasks: {
			queries: { default: { tasks: { fields: 'all' } } },
			create: { columns: { tasks: ['title'] } }
		}
	},
	models: {
		tasks: {
			description: 'A task',
			record_label: 'record.title',
			fields: { title: { kind: 'text' } },
			search: { text: ['title'] }
		}
	},
	relationships: {},
	integrations: {
		forge: {
			description: 'The code host.',
			driver: 'http',
			credential: { token: { kind: 'text' } },
			http: {
				base_url: 'https://forge.example/',
				auth: { bearer: 'token' },
				allow: {
					methods: ['GET'],
					paths: ['/repos/{owner}/{repo}', '/repos/{owner}/{repo}/tarball/{ref}']
				}
			}
		}
	},
	agent: { skills: {} },
	policies: {
		staff: {
			audience: 'member',
			description: '',
			grants: { tasks: { create: { verdict: true } } }
		}
	},
	automations: {},

	apps: {},
	custom_fields: {}
};
type EngineOverrides = Omit<Partial<AgentEngine>, 'db' | 'calls' | 'approvals' | 'files'> & {
	db?: Partial<RawDb>;
	calls?: Partial<AgentEngine['calls']>;
	acts?: AgentEngine['calls']['acts'];
	approvals?: Partial<AgentEngine['approvals']>;
	files?: Partial<Files['Service']>;
};
// One workspace for the file: every context runs its tools against this engine, its own pieces swapped in per test.
const fileScope = Effect.runSync(Scope.make());
afterAll(() => Effect.runPromise(Scope.close(fileScope, Exit.void)));
const workspace = Effect.runSync(
	Effect.cached(
		Layer.build(TestWorkspace.layer({ manifest })).pipe(
			Scope.provide(fileScope),
			Effect.tap((native) =>
				Context.get(native, TenantDb).write({
					text: "INSERT INTO sys_conversation (id, owner) VALUES ('c1', 'ann')",
					params: []
				})
			)
		)
	)
);
/** Each context's kit host runtime log: its rows (oldest first). */
const kitLogs = new WeakMap<ToolContext, LogRow[]>();
/** Each context's kit files origin: what `ctx.browser.download` fetches. */
const kitOrigins = new WeakMap<ToolContext, Map<string, Uint8Array>>();
const ctx = (
	over: Partial<Omit<ToolContext, 'engine' | 'jobs'>> = {},
	engine: EngineOverrides = {}
) =>
	Effect.gen(function* () {
		const m = engine.manifest ?? manifest;
		const native = yield* workspace;
		const db = Context.get(native, TenantDb),
			calls = Context.get(native, Callables),
			approvals = Context.get(native, Approvals),
			files = Context.get(native, Files);
		const tenant = TenantDb.typed({ ...db, ...engine.db });
		// a script's facilities, over the ports this test gives in place of the kit's
		const web = engine.web ?? Context.get(native, WebRead),
			browser = engine.browser ?? Context.get(native, Browser),
			ports = Layer.mergeAll(
				Layer.succeed(WebRead, web),
				Layer.succeed(Browser, browser),
				Layer.succeed(Convert, engine.convert ?? Context.get(native, Convert))
			);
		const facilities = Context.get(
			yield* Effect.scoped(
				Layer.build(
					FacilitiesLive.pipe(Layer.provide(ports), Layer.provide(Layer.succeedContext(native)))
				)
			),
			Facilities
		);
		const x: ToolContext = {
			engine: {
				manifest: m,
				db: tenant,
				live: Context.get(native, Live),
				ai: Context.get(native, Ai),
				announce: Context.get(native, Wake).at,
				calls: {
					...calls,
					...engine.calls,
					...(engine.acts === undefined ? {} : { acts: engine.acts })
				},
				automations: engine.automations ?? Context.get(native, Automations),
				read: Context.get(native, Reads).run,
				approvals: { ...approvals, ...engine.approvals },
				files: { ...files, ...engine.files },
				images: engine.images ?? Context.get(native, Images),
				...(engine.read === undefined ? {} : { read: engine.read }),
				...(engine.convert === undefined ? {} : { convert: engine.convert }),
				facilities,
				web,
				browser,
				drivers: engine.drivers ?? Context.get(native, Drivers),
				guest: engine.guest ?? Context.get(native, GuestIsolates),
				...(engine.http === undefined ? {} : { http: engine.http }),
				...(engine.bundler === undefined ? {} : { bundler: engine.bundler }),
				...(engine.audit === undefined ? {} : { audit: engine.audit }),
				...(engine.identity === undefined ? {} : { identity: engine.identity }),
				...(engine.credentials === undefined ? {} : { credentials: engine.credentials }),
				...(engine.stopRun === undefined ? {} : { stopRun: engine.stopRun }),
				...(engine.runEnds === undefined ? {} : { runEnds: engine.runEnds })
			},
			authority: member({ admin: true }),
			bindings: { now: '2026-09-26T00:00:00.000Z', today: '2026-09-26', tz: 'UTC' },
			turn: 't1',
			conv: {
				id: 'c1',
				title: null,
				owner: 'ann',
				envoy: null,
				integration: null,
				thread: null,
				kind: null,
				parent: null,
				status: 'idle',
				model: 'default',
				plan: null
			},
			mode: 'agent',
			inApp: true,
			approved: () => false,
			delegation: false,
			child: false,
			skills: {},
			agents: [],
			mcp: { tools: () => Effect.succeed([]), call: () => Port.unavailable('mcp') },
			logs: Context.get(native, Logs),
			mcpTools: [],
			host_tools: [],
			receipts: [],
			audience: 'staff',
			reading: new Set(),
			validators: new WeakMap(),
			files: [],
			looks: new Map(),
			jobs: yield* jobs(),
			setPlan: () => Effect.void,
			ask: () => true,
			messages: () => Effect.succeed([]),
			output: () => Effect.succeed(undefined),
			history: () => Effect.succeed([]),
			heard: Effect.never,
			notify: () => Effect.succeed({ reached: [], missing: [] }),
			preferences: (who, input) =>
				setNotificationPreferences(tenant, true, who, input, '2026-09-26T00:00:00.000Z'),
			aiModels: Effect.succeed({
				models: {
					_tag: 'Listed',
					models: [{ id: 'model-a', label: 'Model A' }],
					default: 'model-a'
				},
				deciders: { _tag: 'Listed', models: [{ id: 'fast-a', label: 'Fast A' }], default: 'fast-a' }
			}),
			subagent: {
				task: () => Effect.succeed({ id: 'child', running: false }),
				read: () => Effect.succeed(null),
				list: () => Effect.succeed([]),
				owns: () => Effect.succeed(false),
				stop: () => Effect.succeed(null),
				running: () => Effect.succeed(0),
				report: () => Effect.succeed(false)
			},
			...over
		};
		kitOrigins.set(x, Context.get(native, TestWorkspace).fakes.files.origin);
		kitLogs.set(x, Context.get(native, TestWorkspace).fakes.logs);
		return x;
	});
/** The file's shared runtime log, replaced by `rows` (`id` their position). */
const logRows = (
	x: ToolContext,
	rows: readonly (Pick<LogRow, 'at' | 'severity' | 'event' | 'invocation' | 'attributes'> &
		Partial<Pick<LogRow, 'run'>>)[]
) => {
	const log = kitLogs.get(x);
	if (log === undefined) throw new Error('no kit log for this context');
	log.length = 0;
	for (const row of rows)
		log.push({ run: null, conversation: null, turn: null, ...row, id: String(log.length + 1) });
};
/** The native catalogue exposes fixed model tools and the operations this actor can discover. */
const names = (x: ToolContext) => Effect.map(catalogue(x), (c) => c.direct.map((t) => t.name));
const tool = (x: ToolContext, name: string) =>
	Effect.map(catalogue(x), (c) => c.direct.find((tool) => tool.name === name));
const requiredTool = (x: ToolContext, name: string) =>
	Effect.flatMap(tool(x, name), (t) =>
		t === undefined ? Effect.die(new Error(`missing tool ${name}`)) : Effect.succeed(t)
	);
/** Whether a script of `x` has this group of `ctx`, as its reference declares it. */
/** Whether the reference has `group` of `ctx`: told whole, or named for `describe_workspace`. */
const onCtx = (x: ToolContext, group: string) =>
	Effect.map(catalogue(x), (c) =>
		new RegExp(`^(  ${group}(\\(|: \\{|;)|ctx\\.${group}(\\(|: \\{))`, 'm').test(c.api)
	);
/** A tool as the turn that holds `x` calls it. */
const result = (x: ToolContext, name: string, input: Json) =>
	Effect.flatMap(catalogue(x), (c) => c.run(name, input, 'call')).pipe(
		madeBy({ by: 'assistant', conversation: x.conv.id, turn: x.turn, invocation: x.turn })
	);
const HTML = [
	'<h1>Cover</h1>',
	'<p>Tender for site works</p>',
	'<h2>Pricing</h2>',
	'<table>',
	'<tr><td>Lot</td><td>Rate</td></tr>',
	'<tr><td>7</td><td>12.50</td></tr>',
	'</table>',
	'<p><img src="image-1.png" alt="site plan"></p>',
	'<p>End</p>'
].join('\n');
const PNG = encodePng({
	width: 2,
	height: 1,
	channels: 4,
	depth: 8,
	data: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255])
});
const tender: Ingested = {
	kind: 'document',
	html: HTML,
	images: [{ name: 'image-1.png', mime: 'image/png', bytes: PNG }],
	meta: { stats: { pages: 2, bytes: 100, cpuMs: 40, wallMs: 90 } }
};
/** A context whose conversation holds one file of the person's. */
const holding = (
	conversation: string,
	file: { name: string; mime: string; bytes: Uint8Array },
	over: Parameters<typeof ctx>[0] = {},
	engine: Parameters<typeof ctx>[1] = {}
) =>
	Effect.gen(function* () {
		const x = yield* ctx(
			{
				attachments: { read: () => Effect.die('read through ingest') },
				...over
			},
			engine
		);
		x.conv = { ...x.conv, id: conversation };
		const files = required(x.engine.files);
		const blob = yield* files.put(file.bytes, file);
		const id = randomUUID();
		yield* x.engine.db.write({
			text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,'sys_conversation.inputs',now(),'ann')`,
			params: [id, file.name, file.mime, file.bytes.length, blob.key, blob.sha256]
		});
		yield* x.engine.db.write({
			text: `INSERT INTO sys_conversation (id, owner, inputs) VALUES ($1, 'ann', $2::jsonb)`,
			params: [conversation, JSON.stringify([{ id, name: file.name, mime: file.mime }])]
		});
		return { x, id };
	});
/** A converter that makes files of files as `make` answers. */
const transforming = (
	make: (files: readonly IngestFile[], how: Transform) => Transformed
): { convert: NonNullable<AgentEngine['convert']> } => ({
	convert: {
		targets: ['pdf', 'docx'],
		convert: () => Effect.die('converts files alone'),
		transform: (files, how) =>
			Effect.try({
				try: () => make(files, how),
				catch: (cause) =>
					cause instanceof FacilityFailure ? cause : FacilityFailure.invalid(String(cause))
			})
	}
});
/** A page as a browser shows it. */
const page = (url: string) => ({ url, title: null, text: 'Page' });
/** A host's browser that only says where each call went; with `sites`, one the person signed in to those with by hand. */
const browsing = (calls: Json[] = [], sites?: readonly string[]): Browser['Service'] => ({
	...(sites === undefined ? {} : { signIns: () => Effect.succeed(sites) }),
	navigate: (profile, to) =>
		Effect.sync(() => {
			const url = 'url' in to ? to.url : 'about:blank';
			calls.push({ profile, to: url });
			return page(url);
		}),
	openWorkspace: (profile, target, caller) =>
		Effect.sync(() => {
			calls.push({ profile, path: target.path ?? '/', conversation: caller.conversation });
			return { ...page('https://live.test/app/x'), page: 'ok' };
		}),
	snapshot: () => Effect.succeed(page('https://law.example/')),
	act: (profile, steps, site) =>
		Effect.sync(() => {
			calls.push({ profile, steps: steps.length, ...(site === undefined ? {} : { site }) });
			return page('https://law.example/');
		}),
	evaluate: () => Effect.succeed(null),
	screenshot: () => Effect.succeed(PNG),
	download: () => Effect.die('unused download'),
	close: () => Effect.void,
	scoped: () => Effect.die('unused scoped')
});
/** One call of `ctx` as a script makes it. */
const called = (x: ToolContext, code: string) => result(x, 'run_js', { code: `return ${code};` });
/** describe_workspace's whole answer for one name: its summary and its card. */
const described = (x: ToolContext, name: string) =>
	Effect.map(
		result(x, 'describe_workspace', { names: [name] }),
		(answer) => Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(answer).result
	);
const scopeOf = (m: EngineManifest, a: Authority) =>
	workspaceScope(m, a, callablesFor(m, a), a.automations, syncsFor(m, a));
/** Each automation this caller starts, by its call on one line. */
const declared = (m: EngineManifest, a: Authority) => automationSignatures(m, scopeOf(m, a));
/** What a write takes for this authority, as the host's checker spells it. */
const takenBy = (m: EngineManifest, a: Authority, act: string, tenant = 'agent-tools-describe') =>
	Effect.gen(function* () {
		const expr = `import('@norbital-ai/fuselage').WriteInput<"${act}">`;
		const preamble = buildCodeModeScopeDts(
			{ manifest: m, authority: a, scope: scopeOf(m, a) },
			{ files: true }
		);
		const typing = typing_port(yield* checker, scriptWorkspace(tenant));
		const [first] = yield* Effect.promise(() =>
			typing.describe_types({ preamble, expressions: [expr] })
		);
		if (first?.ok !== true) throw new Error(`${expr}: ${first?.error ?? 'no answer'}`);
		return first.type;
	});
const first = <A>(items: readonly A[]): A => {
	const item = items[0];
	if (item === undefined) throw new Error('fixture produced no item');
	return item;
};
describe('walkthroughs and completion notices', () => {
	it.effect(
		"a walkthrough with no task named opens a tour at once; notify_me reaches only the person's own contacts",
		() =>
			Effect.gen(function* () {
				const asked: [string, string | undefined][] = [];
				const x = yield* ctx({
					notify: (member, via) =>
						Effect.sync(() => {
							asked.push([member, via]);
							return {
								reached: [],
								missing: ['sms: they have no mobile number on file that can receive text messages']
							};
						})
				});
				expect(yield* result(x, 'walkthrough', {})).toEqual({
					result: { walkthrough: true, goal: '' }
				});
				expect(yield* result(x, 'walkthrough', { goal: ' File a claim ' })).toEqual({
					result: { walkthrough: true, goal: 'File a claim' }
				});
				expect(yield* result(x, 'notify_me', { via: 'sms' })).toEqual({
					result: {
						notifies: [],
						missing: ['sms: they have no mobile number on file that can receive text messages'],
						carries:
							'your last reply as text and a link back to this conversation; files stay here, not attached'
					}
				});
				expect(asked).toEqual([[expect.any(String), 'sms']]);
				// an address or number is never the model's to give: the person's own contacts alone
				expect(yield* result(x, 'notify_me', { via: 'sms', to: '+6580000000' })).toEqual({
					result: { error: expect.stringContaining("Invalid parameters for tool 'notify_me'") }
				});
				expect(asked).toHaveLength(1);
			})
	);
});

describe('native question and browser boundaries', () => {
	it.effect(
		'admits one structured question with clean choices and leaves its wording on the card',
		() =>
			Effect.gen(function* () {
				const questions: Parameters<ToolContext['ask']>[0][] = [];
				const x = yield* ctx({
					ask: (question) => {
						if (questions.length > 0) return false;
						questions.push(question);
						return true;
					}
				});
				expect(
					yield* result(x, 'ask', {
						question: '  Which account?  ',
						options: [' Singapore ', '', 'Malaysia', 'Singapore']
					})
				).toEqual({
					result: { asked: true, to: 'the person' }
				});
				expect(questions).toEqual([
					{
						question: 'Which account?',
						items: [
							{ prompt: 'Which account?', kind: 'single', options: ['Singapore', 'Malaysia'] }
						]
					}
				]);
				expect(yield* result(x, 'ask', { question: 'A second question?' })).toEqual({
					result: { error: 'One question is already waiting in this step.' }
				});
				expect(questions).toHaveLength(1);
			})
	);
	it.effect(
		'admits multi-question MCQ, MRQ, and free-text forms and normalizes options cleanly',
		() =>
			Effect.gen(function* () {
				const questions: Parameters<ToolContext['ask']>[0][] = [];
				const x = yield* ctx({
					ask: (question) => {
						questions.push(question);
						return true;
					}
				});
				expect(
					yield* result(x, 'ask', {
						question: 'Invite details needed',
						questions: [
							{ prompt: ' Email address ' },
							{
								prompt: 'Team',
								options: ['Sales', 'Sales', 'Operations', '']
							},
							{
								prompt: 'Regions',
								options: ['SG', 'MY', 'CN'],
								multiple: true
							}
						]
					})
				).toEqual({
					result: { asked: true, to: 'the person' }
				});
				expect(
					yield* result(x, 'ask', { question: 'Which?', options: ['  '], multiple: true })
				).toEqual({
					result: { error: 'Supply at least one non-empty choice or omit options for free text.' }
				});
				// no choices is a free-text question, however it is said
				yield* result(x, 'ask', { question: 'Which site?', options: [] });
				expect(questions.pop()).toEqual({
					question: 'Which site?',
					items: [{ prompt: 'Which site?', kind: 'text' }]
				});
				expect(questions).toEqual([
					{
						question: 'Invite details needed',
						items: [
							{ prompt: 'Email address', kind: 'text' },
							{ prompt: 'Team', kind: 'single', options: ['Sales', 'Operations'] },
							{
								prompt: 'Regions',
								kind: 'multiple',
								options: ['SG', 'MY', 'CN']
							}
						]
					}
				]);
			})
	);
	it.effect(
		'a script has a browser of its own where the host gives one and the actor may use it',
		() =>
			Effect.gen(function* () {
				const browser = browsing(),
					drives = (
						over: Parameters<typeof ctx>[0],
						engine: Parameters<typeof ctx>[1] = { browser }
					) =>
						Effect.gen(function* () {
							const x = yield* ctx(over, engine);
							return {
								// the whole browser, not the download alone
								navigates: (yield* described(x, 'ctx.browser')).includes('\n  navigate('),
								sees: (yield* catalogue(x)).direct.some(({ name }) => name === 'view_page')
							};
						});
				const base = yield* ctx();
				for (const over of [
					{},
					{ inApp: false },
					{ child: true },
					{ conv: { ...base.conv, run: 'daily-report' } },
					{ authority: member({ tools: ['browser'] }) }
				])
					expect(yield* drives(over)).toEqual({ navigates: true, sees: true });
				for (const over of [
					{ mode: 'plan' as const },
					{ authority: member() },
					{
						authority: {
							...base.authority,
							preview: { by: 'admin', team: null, impersonate: true as const }
						}
					}
				])
					expect(yield* drives(over)).toEqual({ navigates: false, sees: false });
				// no browser on this host
				expect(yield* drives({}, {})).toEqual({ navigates: false, sees: false });
			})
	);
	it.live(
		"ctx.browser drives the person's own tab of this conversation, and view_page brings its picture into view",
		() =>
			Effect.gen(function* () {
				const calls: Json[] = [],
					x = yield* ctx({}, { browser: browsing(calls) }),
					profile = 'person:ann\u0000c1';
				expect(
					yield* called(x, "(await ctx.browser.navigate('https://law.example/')).url")
				).toMatchObject({
					result: 'https://law.example/'
				});
				expect(
					yield* called(x, "(await ctx.browser.act([{ click: 'e1' }, { click: 'e2' }])).text")
				).toMatchObject({ result: 'Page' });
				expect(calls).toEqual([
					{ profile, to: 'https://law.example/' },
					{ profile, steps: 2 }
				]);
				expect(yield* result(x, 'view_page', {})).toMatchObject({
					result: { attached: expect.stringContaining('2×1 px'), files: [{ mime: 'image/png' }] }
				});
				expect(x.files.map(({ mime }) => mime)).toEqual(['image/png']);
				// a workspace page is opened as the person, in the same tab
				expect(
					yield* result(x, 'view_page', { workspace: { environment: 'live', path: '/app/x' } })
				).toMatchObject({
					result: { page: 'ok', url: 'https://live.test/app/x' }
				});
				expect(calls.at(-1)).toEqual({ profile, path: '/app/x', conversation: 'c1' });
				expect(
					yield* result(x, 'view_page', {
						workspace: { environment: 'live', path: '//evil.example' }
					})
				).toMatchObject({
					result: { error: expect.stringContaining("Invalid parameters for tool 'view_page'") }
				});
			})
	);
	it.effect(
		'the browser a person signed in to is theirs alone, in the app, where the host has one',
		() =>
			Effect.gen(function* () {
				const offered = (
					over: Parameters<typeof ctx>[0],
					browser = browsing([], ['portal.test'])
				) =>
					Effect.map(
						Effect.flatMap(ctx(over, { browser }), (x) => described(x, 'ctx.signed_in')),
						(told) => told.includes('\n  act(')
					);
				const { authority } = yield* ctx();
				for (const over of [{}, { authority: member({ tools: ['browser'] }) }])
					expect(yield* offered(over)).toBe(true);
				for (const over of [
					{ authority: member() },
					{ authority: member({ tools: ['browser'], external: true }) },
					{ authority: { ...authority, preview: { by: 'admin', team: null } } },
					{ authority: { ...authority, agent: { conversation: 'c1' } } },
					{
						authority: {
							...authority,
							actor: { kind: 'system' as const, run: 'r', by: { automation: 'nightly' } }
						},
						audience: 'system' as const
					},
					{
						authority: {
							...authority,
							actor: {
								kind: 'envoy' as const,
								envoy: 'desk',
								instance: 'wa',
								sender: '+65',
								member: null
							}
						},
						audience: 'channel' as const
					},
					{ inApp: false },
					{ mode: 'plan' as const }
				])
					expect(yield* offered(over)).toBe(false);
				// a preview's host names no sites
				expect(yield* offered({}, browsing())).toBe(false);
			})
	);
	it.live(
		'a signed-in site is read without a card; a change there waits for the person, who may allow that site alone',
		() =>
			Effect.gen(function* () {
				const calls: Json[] = [],
					browser = browsing(calls, ['portal.test', 'bank.test']),
					profile = 'signed_in:ann\u0000c1',
					x = yield* ctx({}, { browser }),
					confirms = (site: string) =>
						`await ctx.signed_in.act([{ click: 'e5' }], { site: '${site}', what: 'Confirm order 1042' })`;
				expect(yield* called(x, '(await ctx.signed_in.sites()).join()')).toMatchObject({
					result: 'portal.test,bank.test'
				});
				yield* called(x, "await ctx.signed_in.navigate('https://portal.test/orders')");
				yield* called(x, "await ctx.signed_in.act([{ hover: 'e1' }])");
				const read = [
					{ profile, to: 'https://portal.test/orders' },
					{ profile, steps: 1 }
				];
				expect(calls).toEqual(read);
				for (const [code, why] of [
					["await ctx.signed_in.act([{ click: 'e5' }])", 'take { site, what }'],
					[
						"await ctx.signed_in.act([{ press: 'Enter' }], { site: 'portal.test', what: 'Send' })",
						'names its control'
					],
					[confirms('mail.test'), 'mail.test is no site the person allowed']
				] as const)
					expect(yield* called(x, code)).toMatchObject({
						result: { error: expect.stringContaining(why) }
					});
				expect(
					yield* called(yield* ctx({ child: true }, { browser }), confirms('portal.test'))
				).toMatchObject({
					result: { error: expect.stringContaining('Subagents change nothing') }
				});
				expect(yield* called(x, confirms('portal.test'))).toMatchObject({
					confirm: true,
					inner: { name: 'signed_in' },
					scope: 'browser:portal.test'
				});
				expect(calls).toEqual(read);
				const granted = new Set(expandPermissionScope('browser:portal.test')),
					allowed = yield* ctx(
						{ approved: (name, input) => scopeMatches(granted, name, input) },
						{ browser }
					);
				yield* called(allowed, confirms('portal.test'));
				expect(calls).toEqual([...read, { profile, steps: 1, site: 'portal.test' }]);
				expect(yield* called(allowed, confirms('bank.test'))).toMatchObject({
					confirm: true,
					scope: 'browser:bank.test'
				});
				expect(yield* result(x, 'view_page', { signed_in: true })).toMatchObject({
					result: { files: [{ mime: 'image/png' }] }
				});
				expect(
					yield* result(x, 'view_page', { signed_in: true, workspace: { environment: 'live' } })
				).toMatchObject({
					result: { error: expect.stringContaining('opens no page of the workspace') }
				});
			})
	);
});
describe('job waits', () => {
	it.effect('retains a host preview role when its job is collected later', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const list = yield* jobs();
				const id = yield* list.add(
					'workspace_preview',
					Effect.succeed({ preview: 'https://preview.test/' }),
					{ studio: 'preview' }
				);
				expect(yield* list.wait([id], 1000)).toMatchObject({
					job: id,
					studio: 'preview',
					result: { preview: 'https://preview.test/' }
				});
			})
		)
	);
	it.effect('releases abort listeners after completed waits and retains uncollected jobs', () =>
		Effect.gen(function* () {
			const list = yield* jobs();
			const signal = yield* Effect.abortSignal;
			for (let i = 0; i < 12; i++) {
				const id = yield* list.add('work', Effect.succeed(i));
				expect(yield* list.wait([id], 60_000)).toMatchObject({ job: id, result: i });
				expect(list.has(id)).toBe(false);
				expect(getEventListeners(signal, 'abort')).toHaveLength(0);
			}
			const id = yield* list.add('held', Effect.never);
			const entered = yield* Deferred.make<void>();
			const waiting = yield* Effect.forkChild(
				Deferred.succeed(entered, undefined).pipe(Effect.andThen(list.wait([id], 60_000)))
			);
			yield* Deferred.await(entered);
			yield* Fiber.interrupt(waiting);
			expect(list.has(id)).toBe(true);
			const timed = yield* Effect.forkChild(list.wait([id], 1));
			yield* TestClock.adjust('1 millis');
			expect(yield* Fiber.join(timed)).toBeNull();
			expect(list.has(id)).toBe(true);
		})
	);
	it.effect('closing a turn scope interrupts every admitted job', () =>
		Effect.gen(function* () {
			const started = yield* Deferred.make<void>(),
				released = yield* Deferred.make<void>();
			yield* Effect.scoped(
				Effect.gen(function* () {
					const turnJobs = yield* jobs();
					yield* turnJobs.add(
						'in-flight model tool',
						Effect.scoped(
							Effect.gen(function* () {
								yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
								yield* Deferred.succeed(started, undefined);
								return yield* Effect.never;
							})
						)
					);
					yield* Deferred.await(started);
				})
			);
			expect(yield* Deferred.isDone(released)).toBe(true);
		})
	);
});
it.effect('a host without source or delegation never advertises those tools', () =>
	Effect.gen(function* () {
		const plain = yield* ctx({ workspace: undefined, delegation: false });
		const authority = yield* compile_authority(
			manifest,
			{ actor: member().actor, admin: false, policies: ['staff'] },
			'writer'
		);
		expect((yield* catalogue(yield* ctx({ authority }))).index['model:tasks']).toContain(
			'no query'
		);
		const offered = (yield* catalogue(plain)).direct.map((tool) => tool.name);
		for (const name of [
			'workspace_read',
			'workspace_grep',
			'workspace_glob',
			'workspace_list_dir',
			'task'
		])
			expect(offered).not.toContain(name);
	})
);

it.effect('omits the script API and instructions when the host has no guest runtime', () =>
	Effect.gen(function* () {
		const x = yield* ctx();
		const c = yield* catalogue({ ...x, engine: { ...x.engine, guest: undefined } });
		expect(c.direct.map((t) => t.name)).not.toContain('run_js');
		expect(c.api).toBe('');
		expect(system({ api: c.api, authors: false, child: false })).not.toContain('# Code Mode');
	})
);

it.effect(
	'advertises only executable bindings and explains inline file results where they are used',
	() =>
		Effect.gen(function* () {
			for (const audience of ['staff', 'member', 'channel', 'system'] as const)
				for (const mode of ['agent', 'plan'] as const)
					for (const child of [false, true]) {
						const c = yield* catalogue(yield* ctx({ audience, child, mode }));
						for (const tool of c.direct) expect(tool.caller, tool.name).toBe('direct');
						expect(c.api).toContain('declare const ctx: {');
						const script = c.direct.find((t) => t.name === 'run_js');
						expect(script?.input).not.toHaveProperty('properties.file');
						expect(script?.input).not.toHaveProperty('properties.args');
						expect(script?.input).not.toHaveProperty('properties.http');
						expect(script?.description).toContain('input.files[0].bytes');
						if (mode === 'agent') expect(script?.description).toContain('return { files:');
						else expect(script?.description).not.toContain('return { files:');
					}
		})
);

describe('job steering lines', () => {
	it.effect('a finished job leaves one line for the next step; wait collects it instead', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const list = yield* jobs();
				const a = yield* list.add('first', Effect.succeed({ ok: true }));
				const b = yield* list.add(
					'second',
					Effect.fail(FuselageError.make('invalid_input', 'decode', 'bad input'))
				);
				const c = yield* list.add('third', Effect.succeed(3), {
					done: (id) => `[job ${id} done] custom`
				});
				expect(yield* list.settled(10_000)).toBe(true);
				expect(yield* list.wait([c], 1000)).toMatchObject({ job: c, result: 3 });
				expect(list.take()).toEqual([
					{ text: `[job ${a} done] first: {"ok":true}`, meta: { tag: 'note' } },
					{ text: `[job ${b} failed] second: bad input`, meta: { tag: 'note' } }
				]);
				expect(list.take()).toEqual([]);
				expect(list.pending()).toEqual([]);
			})
		)
	);
	it.effect(
		'a cut line names read_output by the job and its note keeps the whole; a run job names $runs',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const list = yield* jobs();
					const big = 'x'.repeat(RESULT_BYTES + 1000);
					const host = yield* list.add('browser', Effect.succeed(big));
					const run = yield* list.add('automation tidy', Effect.succeed(big), {
						more: 'Read the run whole with $runs.'
					});
					expect(yield* list.settled(10_000)).toBe(true);
					const lines = list.take();
					const hostLine = lines.find((line) => line.text.startsWith(`[job ${host} done]`));
					const runLine = lines.find((line) => line.text.startsWith(`[job ${run} done]`));
					expect(hostLine?.text).toContain(`Read the rest with read_output { call: "${host}" }.`);
					expect(hostLine?.text.length).toBeLessThan(big.length);
					expect(hostLine?.meta).toEqual({
						tag: 'note',
						job: host,
						full: `[job ${host} done] browser: ${JSON.stringify(big)}`
					});
					expect(runLine?.text).toContain('Read the run whole with $runs.');
					expect(runLine?.meta).toEqual({ tag: 'note' });
				})
			)
	);
	it.effect('a detached job outlives the turn: its line, and any left untaken, go to late', () =>
		Effect.gen(function* () {
			const late: string[] = [];
			const detached = yield* FiberSet.make<unknown, never>();
			const gate = yield* Deferred.make<void>();
			let id = '',
				untaken = '';
			yield* Effect.scoped(
				Effect.gen(function* () {
					const list = yield* jobs({
						detached,
						late: (lines) => Effect.sync(() => late.push(...lines.map((line) => line.text)))
					});
					id = yield* list.add('ingest of a.pdf', Deferred.await(gate).pipe(Effect.as('ok')), {
						detach: true
					});
					untaken = yield* list.add('quick', Effect.succeed(1));
					yield* list.settled(10_000);
					// a detached job does not hold the turn open
					expect(list.running()).toBe(0);
				})
			);
			expect(late).toEqual([`[job ${untaken} done] quick: 1`]);
			yield* Deferred.succeed(gate, undefined);
			yield* FiberSet.awaitEmpty(detached);
			expect(late).toEqual([
				`[job ${untaken} done] quick: 1`,
				`[job ${id} done] ingest of a.pdf: "ok"`
			]);
		}).pipe(Effect.scoped)
	);
});
describe('jobs cut short', () => {
	it.effect(
		'a turn job its turn ends early still ends in one line; a run job leaves its end to the run',
		() =>
			Effect.gen(function* () {
				const late: string[] = [];
				const watched = new Set<string>();
				const detached = yield* FiberSet.make<unknown, never>();
				let id = '';
				yield* Effect.scoped(
					Effect.gen(function* () {
						const list = yield* jobs({
							detached,
							watched,
							late: (lines) => Effect.sync(() => late.push(...lines.map((line) => line.text)))
						});
						id = yield* list.add('workspace_test', Effect.never);
						yield* list.add('automation quotes_mark', Effect.never, {
							detach: true,
							alias: 'run-1'
						});
						// the host carries this one on and reports its end itself
						expect(
							yield* list.add('studio_build', Effect.never, { id: 'host-job', reported: true })
						).toBe('host-job');
						expect([...watched]).toEqual(['run-1']);
					})
				);
				expect(late).toEqual([`[job ${id} stopped] workspace_test: cut short before it finished`]);
				yield* FiberSet.clear(detached);
				// the run's watcher stopped: its end now reaches the conversation by itself, and no line repeats it
				expect(late).toHaveLength(1);
				expect(watched.size).toBe(0);
			}).pipe(Effect.scoped)
	);
});
describe('spending caps', () => {
	it('a member gets the most generous cap among their policies, else the default', () => {
		const s = {
			monthly: null,
			translation: null,
			member: 5,
			policies: { rep: 2, lead: 20 },
			models: [],
			system1: null,
			system2: null,
			system: SYSTEM_AGENTS
		};
		expect(memberCap(s, ['rep', 'lead'])).toBe(20);
		expect(memberCap(s, ['rep'])).toBe(2);
		expect(memberCap(s, ['other'])).toBe(5);
		expect(memberCap({ ...s, member: null }, [])).toBeNull();
	});
});
describe('tool schemas', () => {
	it.effect(
		'every parameter declares its type: an untyped one reaches a routed model as { item: … } (Jev, staging)',
		() =>
			Effect.gen(function* () {
				const untyped: string[] = [];
				const walk = (schema: Json, at: string): void => {
					if (!Predicate.isObject(schema)) return;
					if (
						at !== '' &&
						schema['type'] === undefined &&
						schema['anyOf'] === undefined &&
						schema['enum'] === undefined &&
						schema['$ref'] === undefined
					)
						untyped.push(at);
					const properties = schema['properties'];
					if (Predicate.isObject(properties))
						for (const [key, value] of Object.entries(properties)) walk(value, `${at}.${key}`);
					if (schema['items'] !== undefined) walk(schema['items'], `${at}[]`);
				};
				const workspace: WorkspacePort = {
					files: async () => [],
					read: async () => null
				};
				const tools = [
					...(yield* catalogue(yield* ctx({ inApp: false, audience: 'channel' }))).direct,
					...(yield* catalogue(yield* ctx({ workspace, authority: member() }))).direct
				];
				expect(tools.map((t) => t.name)).toEqual(
					expect.arrayContaining(['run_js', 'workspace_grep', 'workspace_glob'])
				);
				// the JSON Schema each tool is offered with, its definitions included
				for (const t of tools) {
					const schema = t.input;
					expect(
						Predicate.isObject(schema) && schema['type'],
						`${t.name}: Moonshot refuses a form with no type at its root`
					).toBe('object');
					walk(schema, t.name);
					const defs = Predicate.isObject(schema) ? schema['$defs'] : undefined;
					if (Predicate.isObject(defs))
						for (const [name, definition] of Object.entries(defs))
							walk(definition, `${t.name}.$defs.${name}`);
				}
				expect(untyped).toEqual([]);
			})
	);
});
describe('fewer calls for the common paths', () => {
	it.effect('query takes a model and its read as the client sends them', () =>
		Effect.gen(function* () {
			const reads: Parameters<AgentEngine['read']>[0][number][] = [];
			const id = '01a17f00-7596-7197-9dc4-f6789dfe8829';
			const answer = { rows: [{ id, title: 'Fix the van' }], next: 'cursor' };
			const x = yield* ctx(
				{},
				{
					read: (irs) =>
						Effect.sync(() => {
							reads.push(...irs);
							return [answer];
						})
				}
			);
			expect(
				yield* result(x, 'query', {
					model: 'tasks',
					read: { name: 'default', where: { id: { eq: id } }, search: '', after: 'c0' }
				})
			).toMatchObject({ result: answer });
			expect(reads).toHaveLength(1);
			// no default of the agent's own and no dropped option: the request is lowered as the client's is
			expect(JSON.stringify(reads)).toContain('"limit":10000,"after":"c0"');
			yield* result(x, 'query', {
				model: 'tasks',
				read: { name: 'default', limit: 5, aggregate: { count: true } }
			});
			expect(JSON.stringify(reads.at(-1))).toContain('aggregate');
			expect(reads).toHaveLength(2);
			expect(yield* result(x, 'query', { model: 'secrets', read: { name: 'default' } })).toEqual({
				result: { error: "'secrets' is no model to read here" }
			});
			expect(
				yield* result(x, 'query', { model: 'tasks', read: { name: 'default', describe: true } })
			).toEqual({ result: { error: 'tasks: Expected no excess property\n  at ["describe"]' } });
			expect(reads).toHaveLength(2);
		})
	);
	it.effect('what currency money is in: a model says only what differs from the workspace', () =>
		Effect.gen(function* () {
			const x = yield* ctx(
				{},
				{
					manifest: {
						...manifest,
						workspace: { ...manifest.workspace, currency: 'SGD' },
						models: {
							tasks: {
								...required(manifest.models.tasks),
								fields: {
									title: { kind: 'text' },
									fee: { kind: 'money' },
									amount: { kind: 'money', currency: 'currency' },
									currency: { kind: 'currency' }
								}
							}
						}
					}
				}
			);
			const listed = (yield* catalogue(x)).index['model:tasks'];
			expect(listed).toContain(" · amount in each row's currency");
			// the workspace's own is told beside the time, where an answer is written: a joined row stands on another line
			expect(listed).not.toContain('fee in');
			expect(turnFacts(x.engine, x.authority, x.bindings)).toContain('Money is in SGD unless');
		})
	);
	it.effect("a row's times are said on the clock of the person who asks", () =>
		Effect.gen(function* () {
			const x = yield* ctx({}),
				at = { now: '2026-12-27T17:30:00.000Z', today: '2026-12-28', tz: 'Asia/Singapore' },
				told = (tz: string, theirs?: string) =>
					turnFacts(
						{ ...x.engine, manifest: { ...manifest, workspace: { ...manifest.workspace, tz } } },
						x.authority,
						at,
						theirs
					);
			expect(told('Asia/Singapore')).toContain(
				'Say times in Asia/Singapore (+08:00 now): rows hold them in UTC.'
			);
			expect(told('Asia/Singapore', 'America/New_York')).toContain(
				'Say times in America/New_York (-05:00 now)'
			);
			expect(told('UTC')).toContain('Say times in UTC, as rows hold them.');
		})
	);
	it.effect('a searchable model names what its search does not look in', () =>
		Effect.gen(function* () {
			const tasks = required(manifest.models.tasks);
			const of = (fields: typeof tasks.fields) =>
				Effect.gen(function* () {
					const x = yield* ctx(
						{},
						{
							manifest: {
								...manifest,
								models: { tasks: { ...tasks, fields, search: { text: ['title'] } } }
							}
						}
					);
					return (yield* catalogue(x)).index['model:tasks'];
				});
			expect(yield* of({ title: { kind: 'text' }, lines: { kind: 'json' } })).toContain(
				' · $search (not lines) · '
			);
			expect(yield* of({ title: { kind: 'text' } })).toContain(' · $search · ');
		})
	);
	it.effect("describe_workspace answers a name's card, and reads nothing for it", () =>
		Effect.gen(function* () {
			const reads: Parameters<AgentEngine['read']>[0][number][] = [];
			const x = yield* ctx(
				{},
				{
					read: (irs) =>
						Effect.sync(() => {
							reads.push(...irs);
							return [{ rows: [] }];
						})
				}
			);
			const card = yield* described(x, 'tasks');
			expect(card).toMatch(/\n {2}rows of "default": .*title: string/);
			expect(card).toMatch(/\n {2}ctx\.create\.tasks$/);
			expect(reads).toHaveLength(0);
		})
	);
	const outputs: EngineManifest = {
		...manifest,
		models: {
			tasks: {
				...required(manifest.models.tasks),
				fields: { title: { kind: 'text' }, cost: { kind: 'int' } }
			}
		},
		exposures: {
			tasks: {
				queries: { default: { tasks: { fields: 'all' } }, brief: { tasks: { fields: ['title'] } } }
			}
		},
		policies: {
			viewer: { audience: 'member', description: '', grants: { tasks: { queries: { brief: {} } } } }
		}
	};
	const viewer = Effect.runSync(
		compile_authority(outputs, { actor: member().actor, admin: false, policies: ['viewer'] }, 'v')
	);
	it.live('a grouping by a field its link does not offer is refused with those it does', () =>
		Effect.gen(function* () {
			const linked: EngineManifest = {
				...outputs,
				models: {
					...outputs.models,
					project: {
						description: '',
						record_label: 'record.title',
						fields: { title: { kind: 'text' }, code: { kind: 'text' } }
					}
				},
				relationships: { 'tasks.project': { to: 'project' } },
				exposures: {
					tasks: {
						queries: {
							default: { tasks: { fields: 'all' }, 'tasks.project': { fields: ['title'] } }
						}
					}
				},
				policies: {}
			};
			const authority = yield* compile_authority(
				linked,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const x = yield* ctx(
				{ authority, typeService: yield* typingPortFor(linked, 'agent-tools-linked') },
				{ manifest: linked }
			);
			const grouped = (aggregate: string) =>
				Effect.map(
					result(x, 'run_js', {
						code: `return await ctx.query.tasks({ name: 'default', aggregate: ${aggregate} });`
					}),
					JSON.stringify
				);
			const said = /project\.code.* is not assignable to type .*\bproject\.title\b/;
			expect(yield* grouped("{ count: true, by: 'project.code' }")).toMatch(said);
			expect(yield* grouped("{ count: true, by: ['title', 'project.code'] }")).toMatch(said);
			expect(yield* grouped("{ max: ['project.code'] }")).toMatch(said);
			// a filter across the link: its card shows the form, and a field the joined row lacks is named with those it has
			expect(yield* described(x, 'tasks')).toContain(
				'where, beside plain fields: { project: { is: { title: { eq: … } } } }; any link by id { project: { in: ["019…"] } }'
			);
			const crossed = yield* result(x, 'run_js', {
				code: "return await ctx.query.tasks({ name: 'default', where: { project: { is: { code: { eq: 'a' } } } } });"
			});
			expect(JSON.stringify(crossed)).toMatch(
				/no such key': \\"code\\"; readonly 'there are': [^}]*title/
			);
			expect(JSON.stringify(crossed)).not.toContain('no such key\': \\"is\\"');
		})
	);
	it.live('a list a script is answered is read-only, and what may be null is dropped by name', () =>
		Effect.gen(function* () {
			const authority = yield* compile_authority(
				outputs,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const x = yield* ctx(
				{ authority, typeService: yield* typingPortFor(outputs, 'agent-tools-output') },
				{ manifest: outputs }
			);
			const said = JSON.stringify(
				yield* result(x, 'run_js', {
					code: `const { rows } = await ctx.query.tasks({ name: 'default' });
const sorted = [...rows].sort((a, b) => a.title.localeCompare(b.title));
const makers: string[] = sorted.map((row) => row.created_by).filter((id) => id != null);
rows.push(...sorted);
return makers;`
				})
			);
			// the one slip there is, and nothing said of the lines above it
			expect(said).toContain("Property 'push' does not exist on type 'readonly");
			expect(said.match(/"code\\?":\\?"TS/g)).toHaveLength(1);
		})
	);
	it.live('the catalogue tells the queries that show the most, and a card every one held', () =>
		Effect.gen(function* () {
			const authority = yield* compile_authority(
				outputs,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const x = yield* ctx({ authority }, { manifest: outputs });
			const line = (yield* catalogue(x)).index['model:tasks'];
			expect(line).toContain('default');
			expect(line).not.toContain('brief');
			expect(yield* described(x, 'tasks')).toContain('  queries default · brief');
			// who holds the narrow one alone is told it
			const y = yield* ctx({ authority: viewer }, { manifest: outputs });
			expect((yield* catalogue(y)).index['model:tasks']).toContain('brief');
		})
	);
	it.live('a field no query has is refused with the query asked and what it does offer', () =>
		Effect.gen(function* () {
			const authority = yield* compile_authority(
				outputs,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const x = yield* ctx(
				{ authority, typeService: yield* typingPortFor(outputs, 'agent-tools-output') },
				{ manifest: outputs }
			);
			const read = (query: string) =>
				Effect.map(
					result(x, 'run_js', {
						code: `return await ctx.query.tasks({ name: '${query}', omit: ['worth'] });`
					}),
					JSON.stringify
				);
			expect(yield* read('brief')).toMatch(/worth.* is not assignable to type .*\btitle\b/);
			expect(yield* read('brief')).not.toContain('cost');
			expect(yield* read('default')).toMatch(
				/worth.* is not assignable to type .*\bcost\b.*\btitle\b/
			);
		})
	);
	it.effect(
		'reports the same actual write grant in onboarding, the model detail and the callable set',
		() =>
			Effect.gen(function* () {
				for (const writable of [false, true]) {
					const m: EngineManifest = {
						...outputs,
						exposures: {
							tasks: {
								...required(outputs.exposures.tasks),
								create: { columns: { tasks: ['title'] } }
							}
						},
						policies: {
							viewer: {
								audience: 'member',
								description: '',
								grants: {
									tasks: {
										queries: { brief: {} },
										...(writable ? { create: {} } : {})
									}
								}
							}
						}
					};
					const authority = yield* compile_authority(
						m,
						{ actor: member().actor, admin: false, policies: ['viewer'] },
						'v'
					);
					const x = yield* ctx({ authority }, { manifest: m });
					const expected = writable ? 'writes create' : 'read-only';
					expect(callablesFor(m, authority).has('tasks.create')).toBe(writable);
					expect((yield* catalogue(x)).index['model:tasks']).toContain(expected);
					for (const names of [[], ['tasks']])
						expect(describeWorkspace(m, authority, declared(m, authority), names)).toContain(
							`  queries brief\n  ${expected}`
						);
				}
			})
	);
	it.effect(
		'a read names its query; the catalogue and describe answer with the queries the caller holds',
		() =>
			Effect.gen(function* () {
				const reads: Parameters<AgentEngine['read']>[0][number][] = [];
				const x = yield* ctx(
					{ authority: viewer },
					{
						manifest: outputs,
						read: (irs) =>
							Effect.sync(() => {
								reads.push(...irs);
								return [{ tasks: { rows: [] } }];
							})
					}
				);
				// the catalogue note gives each model's fields in the queries the caller holds, never another's
				const line = (yield* catalogue(x)).index['model:tasks'] ?? '';
				expect(line).toContain('tasks brief = { title: string }');
				expect(line).not.toContain('cost');
				yield* result(x, 'query', { model: 'tasks', read: { name: 'brief' } });
				expect(JSON.stringify(reads)).toContain('"query":"brief"');
				// a read that names none is refused before it leaves
				reads.length = 0;
				expect(yield* result(x, 'query', { model: 'tasks', read: {} })).toMatchObject({
					result: { error: expect.stringContaining('name') }
				});
				expect(reads).toEqual([]);
				// an administrator reads every query
				const admin = yield* compile_authority(
					outputs,
					{ actor: member({ admin: true }).actor, admin: true, policies: [] },
					'a'
				);
				const card = yield* described(
					yield* ctx({ authority: admin }, { manifest: outputs }),
					'tasks'
				);
				expect(card).toContain('  queries default');
				expect(card).toContain('brief');
				expect(card).toContain('{ title: string; cost: number }');
			})
	);
	it.effect("describe of a narrower holder shows the query it holds, never another's fields", () =>
		Effect.gen(function* () {
			const card = yield* described(
				yield* ctx({ authority: viewer }, { manifest: outputs }),
				'tasks'
			);
			expect(card).toContain('  rows of "brief": { title: string }');
			expect(card).not.toContain('cost');
		})
	);
	it.effect("describe lists only the columns the caller's policies let it write", () =>
		Effect.gen(function* () {
			const narrow: EngineManifest = {
				...manifest,
				models: {
					tasks: {
						...required(manifest.models.tasks),
						fields: { title: { kind: 'text' }, status: { kind: 'text', optional: true } }
					}
				},
				exposures: {
					tasks: {
						queries: { default: { tasks: { fields: 'all' } } },
						create: { columns: { tasks: ['title', 'status'] } }
					}
				},
				policies: {
					clerk: {
						audience: 'member',
						description: '',
						grants: {
							tasks: { queries: { default: {} }, create: { columns: { tasks: ['title'] } } }
						}
					}
				}
			};
			const clerk = yield* compile_authority(
				narrow,
				{ actor: member().actor, admin: false, policies: ['clerk'] },
				'k'
			);
			const x = yield* ctx(
				{ authority: clerk, typeService: yield* typingPortFor(narrow, 'lab-narrow') },
				{ manifest: narrow }
			);
			expect(yield* described(x, 'tasks')).toMatch(
				/\n {2}ctx\.create\.tasks\(\{ title: string; id\?: Id<"tasks"> \}\[\]\)/
			);
		})
	);
	it.effect(
		'describe names the policies whose check judges a write, never with an allowing arm held',
		() =>
			Effect.gen(function* () {
				const checked: EngineManifest = {
					...manifest,
					policies: {
						clerk: {
							audience: 'member',
							description: '',
							grants: {
								tasks: {
									queries: { default: {} },
									create: { columns: { tasks: ['title'] }, verdict: true }
								}
							}
						}
					}
				};
				const clerk = yield* compile_authority(
					checked,
					{ actor: member().actor, admin: false, policies: ['clerk'] },
					'k'
				);
				const x = yield* ctx({ authority: clerk }, { manifest: checked });
				expect(yield* described(x, 'tasks')).toContain(' · checked by clerk');
				const admin = yield* compile_authority(
					checked,
					{ actor: member().actor, admin: true, policies: ['clerk'] },
					'k'
				);
				const y = yield* ctx({ authority: admin }, { manifest: checked });
				expect(yield* described(y, 'tasks')).not.toContain('checked by');
			})
	);
	it.effect("describe names the columns each write takes and a create's required ones", () =>
		Effect.gen(function* () {
			const x = yield* ctx({ typeService: yield* typingPortFor(manifest) });
			// `?` marks what may be left out
			expect(yield* described(x, 'tasks')).toMatch(
				/\n {2}ctx\.create\.tasks\(\{ title: string; id\?: Id<"tasks"> \}\[\]\)/
			);
		})
	);
	it.effect(
		'describe names how a root is searched: its readable text fields and each index with its input format',
		() =>
			Effect.gen(function* () {
				const searched: EngineManifest = {
					...manifest,
					models: {
						tasks: {
							...required(manifest.models.tasks),
							fields: { title: { kind: 'text' }, note: { kind: 'text' } },
							search: {
								text: ['title', 'note'],
								indexes: {
									colour: {
										description: 'Colour',
										dim: 3,
										metric: 'l2',
										input: {
											light: { kind: 'enum', values: ['D65', 'A'] },
											lab: { kind: 'custom', of: 'lab' }
										}
									}
								}
							}
						}
					},
					exposures: { tasks: { queries: { default: { tasks: { fields: ['title'] } } } } },
					custom_fields: {
						lab: {
							description: 'L*a*b*',
							shape: { kind: 'object', fields: { l: { kind: 'number', min: 0, max: 100 } } }
						}
					}
				};
				const x = yield* ctx({}, { manifest: searched });
				const card = yield* described(x, 'tasks');
				// `note` is outside the query read, so a search never matches it
				expect(card).toContain(
					'  search: "<words>" ranks over title; where: { $search: "<words>" } keeps the rows that hold every word'
				);
				expect(card).toContain(
					'  search { colour: {"light":"enum D65 | A","lab":{"l":"number 0..100"}} } Colour'
				);
				// a model without one is narrowed with where alone
				const { search: _search, ...unsearched } = required(manifest.models.tasks);
				const y = yield* ctx({}, { manifest: { ...manifest, models: { tasks: unsearched } } });
				expect(yield* described(y, 'tasks')).not.toContain('search');
			})
	);
	it.effect(
		'act submits the complete map through one native request and reuses only an explicit operation key',
		() =>
			Effect.gen(function* () {
				const writes: { key: string; input: Json }[] = [];
				const act: AgentEngine['calls']['acts'] = (r) =>
					Effect.sync(() => {
						writes.push(...r.acts.map(({ input }) => ({ key: r.key, input })));
						return {
							captured: [],
							v: 0,
							outcome: { kind: 'committed', output: null, records: [] }
						};
					});
				const x = yield* ctx({ inApp: false }, { acts: act }),
					create = { acts: { 'tasks.create': [{ title: 'a' }, { title: 'b' }] } };
				yield* result(x, 'act', { ...create, key: 'operation-one' });
				yield* result({ ...x, turn: 'retry' }, 'act', { ...create, key: 'operation-one' });
				yield* result(x, 'act', { ...create, key: 'operation-two' });
				expect(writes.map(({ input }) => input)).toEqual([
					create.acts['tasks.create'],
					create.acts['tasks.create'],
					create.acts['tasks.create']
				]);
				expect(writes[0]?.key).toBe(writes[1]?.key);
				expect(writes[0]?.key).not.toBe(writes[2]?.key);
			})
	);
	it.effect(
		'reports read-back and queue lookup failures without losing the committed write receipt',
		() =>
			Effect.gen(function* () {
				const records = [
					{ model: 'tasks', id: '0199a000-0000-7000-8000-000000000001', revision: 1 }
				];
				const act: AgentEngine['calls']['acts'] = () =>
					Effect.succeed({
						captured: [],
						v: 0,
						outcome: { kind: 'committed', output: null, records }
					});
				const x = yield* ctx(
					{ inApp: false },
					{
						acts: act,
						read: () =>
							Effect.fail(FuselageError.make('internal', 'decode', 'read-back unavailable')),
						db: { read: () => Effect.fail(DbError.make('XX000', 'queue unavailable')) }
					}
				);
				const answer = yield* result(x, 'act', { acts: { 'tasks.create': [{ title: 'A' }] } });
				expect(answer).toMatchObject({
					result: {
						kind: 'committed',
						records
					},
					more: {
						stored: {
							error: expect.stringContaining(
								'The write committed. Its rows could not be read: read-back unavailable'
							)
						},
						runs: {
							error: expect.stringContaining(
								'The write committed. The runs it queued could not be read: queue unavailable'
							)
						}
					}
				});
			})
	);

	it.effect('an act that wrote nothing says so: the record already holds the supplied values', () =>
		Effect.gen(function* () {
			const act: AgentEngine['calls']['acts'] = () =>
				Effect.succeed({
					captured: [],
					v: 0,
					outcome: {
						kind: 'committed',
						output: null,
						records: [],
						unchanged: [{ model: 'tasks', id: 't1' }]
					}
				});
			const x = yield* ctx({ inApp: false }, { acts: act });
			expect(yield* result(x, 'act', { acts: { 'tasks.create': [{ title: 'a' }] } })).toMatchObject(
				{
					result: {
						kind: 'committed'
					},
					more: {
						note: 'no change: tasks t1 already holds these values (a write callback may derive them)'
					}
				}
			);
		})
	);
});
describe('approval decisions', () => {
	it.effect(
		'offered to staff when writes need approval; they decide as themselves, confirming first in the app',
		() =>
			Effect.gen(function* () {
				expect(
					yield* tool(yield* ctx({ authority: member({ external: true }) }), 'decide')
				).toBeUndefined();
				const decided: Parameters<AgentEngine['approvals']['decide']>[0][] = [];
				const approvals: Partial<AgentEngine['approvals']> = {
					decide: (d) =>
						Effect.sync(() => {
							decided.push(d);
							return { kind: 'decided', request_id: d.request_id, status: 'Approved', skipped: [] };
						})
				};
				const input = { request_id: 'r1', revision: 7, decision: 'approve', reason: 'ok' };
				expect(
					yield* result(
						yield* ctx({ authority: member({ team: 'Leads' }) }, { approvals }),
						'decide',
						input
					)
				).toEqual({ confirm: true, input });
				expect(
					yield* result(
						yield* ctx({ authority: member({ team: 'Leads' }), inApp: false }, { approvals }),
						'decide',
						input
					)
				).toEqual({
					result: { kind: 'decided', request_id: 'r1', status: 'Approved', skipped: [] }
				});
				expect(decided[0]).toMatchObject({
					request_id: 'r1',
					revision: 7,
					decision: 'approve',
					reason: 'ok',
					authority: { actor: { id: 'ann' } }
				});
			})
	);
});
describe('skill', () => {
	it.effect(
		'a skill answers its whole SKILL.md body and the files it holds; a file by its exact path',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({
					skills: {
						authoring: skill_of({
							'SKILL.md': '---\ndescription: How to author\n---\n## Start\nRead the reference.\n',
							'references/repository-rebuild.md': '# Rebuild\nTrack every requirement.\n'
						})
					}
				});
				expect(yield* result(x, 'skill', { name: 'authoring' })).toEqual({
					result: '## Start\nRead the reference.\n\n\nFiles: references/repository-rebuild.md'
				});
				expect(
					yield* result(x, 'skill', { name: 'authoring', file: 'references/repository-rebuild.md' })
				).toEqual({ result: '# Rebuild\nTrack every requirement.\n' });
				expect(
					yield* result(x, 'skill', { name: 'authoring', file: 'repository-rebuild' })
				).toEqual({
					result:
						'repository-rebuild is references/repository-rebuild.md:\n\n# Rebuild\nTrack every requirement.\n'
				});
				expect(yield* result(x, 'skill', { name: 'authoring', file: 'stock' })).toEqual({
					result:
						"authoring has no file 'stock': this is the skill itself.\n\n## Start\nRead the reference.\n\n\nFiles: references/repository-rebuild.md"
				});
				expect(yield* result(x, 'skill', { name: 'missing' })).toEqual({
					result: { error: "No skill 'missing'. Skills: authoring" }
				});
			})
	);
	it.effect(
		'the catalogue lists a skill by name and description, and the skill is a direct tool',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({
					skills: {
						authoring: skill_of({
							'SKILL.md': '---\ndescription: How to author\n---\n## Models\nModel rules.\n',
							'references/models.md': '# Models ref\nDetail A.\n'
						})
					}
				});
				const cat = yield* catalogue(x);
				expect(cat.index['skill:authoring']).toBe('authoring — How to author');
				expect(cat.direct.map((t) => t.name)).toContain('skill');
				expect(cat.api).not.toContain('skill(input');
			})
	);
});
describe('working-source tools', () => {
	const source: { [path: string]: string } = {
		'src/a.ts': 'x\nfuselage.read(tasks)\nexport function total(a: number) {\nreturn a;\n}\n',
		'src/app/b.svelte': '<p>{fuselage.READ}</p>'
	};
	const workspace: WorkspacePort = {
		files: async () => Object.keys(source),
		read: async (path) => source[path] ?? null
	};
	it.effect(
		'grep has a required pattern, regex/literal matching, a path scope and bounded results',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ workspace, authority: member() });
				const search = yield* requiredTool(x, 'workspace_grep');
				expect(search.input).toMatchObject({ required: ['pattern'] });
				expect(yield* result(x, 'workspace_grep', {})).toMatchObject({
					result: {
						error: expect.stringContaining("Invalid parameters for tool 'workspace_grep'")
					}
				});
				const grep = (input: Json) =>
					Effect.map(result(x, 'workspace_grep', input), (answer) =>
						String(Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(answer).result)
					);
				expect(yield* grep({ pattern: 'fuselage\\.(read|READ)' })).toMatch(
					/^Found 2 matches\nsrc\/a\.ts:\n {2}Line 2: .*\n\nsrc\/app\/b\.svelte:\n {2}Line 1: /
				);
				expect(yield* grep({ pattern: 'fuselage.read', literal: true })).toMatch(
					/^Found 1 matches\nsrc\/a\.ts:/
				);
				expect(
					yield* grep({
						pattern: 'FUSELAGE.READ',
						literal: true,
						caseSensitive: false,
						path: 'src/app'
					})
				).toContain('src/app/b.svelte:');
				expect(yield* grep({ pattern: 'fuselage', include: '*.svelte' })).not.toContain('src/a.ts');
				expect(yield* grep({ pattern: 'fuselage', include: '*.{ts,svelte}' })).toContain(
					'src/a.ts'
				);
				expect(yield* grep({ pattern: 'nothing here at all' })).toBe('No matches found');
				const cut = yield* grep({ pattern: '.', limit: 1 });
				expect(cut).toContain('Showing 1 matching lines (more exist)');
				expect(
					yield* result(x, 'workspace_grep', { pattern: 'fuselage', count: true, limit: 1 })
				).toMatchObject({ result: { matchingLines: 2, matchingFiles: 2 } });
				expect(cut).toContain('(Results are truncated: showing first 1 results.');
				expect(yield* grep({ pattern: 'fuselage.read', literal: true, path: '.' })).toContain(
					'src/a.ts:'
				);
				expect(yield* result(x, 'workspace_grep', { pattern: '[' })).toMatchObject({
					result: { error: expect.stringContaining('Invalid regex pattern: ') }
				});
				// a folder that does not exist is searched from the nearest one there is, which the answer says
				expect(yield* grep({ pattern: 'fuselage', path: 'src/data/model/lines' })).toMatch(
					/^src\/data\/model\/lines does not exist: searched src\.\n[^]*src\/a\.ts:/
				);
				expect(yield* grep({ pattern: 'fuselage', path: 'nowhere' })).toContain(
					'nowhere does not exist: searched the whole source.'
				);
				expect(
					yield* result(x, 'workspace_grep', {
						pattern: 'fuselage',
						path: 'src/lines',
						count: true
					})
				).toMatchObject({
					result: { note: 'src/lines does not exist: searched src.', matchingFiles: 2 }
				});
				expect(yield* result(x, 'workspace_grep', { pattern: '[', path: 'nowhere' })).toMatchObject(
					{
						result: { error: expect.stringContaining('Invalid regex pattern: ') }
					}
				);
				expect(
					yield* result(x, 'workspace_glob', { pattern: '*.ts', path: 'src/lines' })
				).toMatchObject({
					result: expect.stringMatching(
						/^src\/lines does not exist: searched src\.\n[^]*src\/a\.ts/
					)
				});
			})
	);
	it.effect('a grep hit on a long line is clipped with a marker naming workspace_read', () =>
		Effect.gen(function* () {
			const long = `const minified = ${'1,'.repeat(HIT_CHARS)};`;
			const x = yield* ctx({
				workspace: { files: async () => ['src/min.ts'], read: async () => long },
				authority: member()
			});
			const answer = String(
				Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(
					yield* result(x, 'workspace_grep', { pattern: 'minified' })
				).result
			);
			expect(answer).toContain(
				`… [the first ${HIT_CHARS} of ${long.length} characters; workspace_read reads the line]`
			);
			expect(answer).not.toContain(long);
		})
	);
	it.effect(
		"list_dir shows the tree with its roles; read lists a directory and glob finds files, OpenCode's way",
		() =>
			Effect.gen(function* () {
				const files = [
					'.prettierrc',
					'README.md',
					'src/+workspace.ts',
					'src/agent/tool/plans/+tool.ts',
					'src/agent/tool/plans/run.ts',
					'src/app/board/+app.ts',
					'src/app/board/+board.page.svelte'
				];
				const draft: WorkspacePort = { files: async () => files, read: async () => 'x' };
				const x = yield* ctx({ workspace, draft, authority: member({ admin: true }) });
				const text = (tool: string, input: Json) =>
					Effect.map(result(x, tool, input), (answer) =>
						String(Schema.decodeUnknownSync(Schema.Struct({ result: Schema.Json }))(answer).result)
					);
				const whole = yield* text('workspace_list_dir', {});
				expect(whole.split('\n')[0]).toBe('/  <- cwd');
				expect(whole).toContain('+board.page.svelte');
				const plans = yield* text('workspace_list_dir', { path: 'src/agent/tool' });
				expect(plans).toContain('run.ts');
				expect(plans).not.toContain('+app.ts');
				expect(yield* result(x, 'workspace_list_dir', { path: 'nowhere' })).toMatchObject({
					result: { error: expect.stringContaining('no such directory') }
				});
				expect(yield* text('workspace_read', { path: 'src/agent/tool/plans' })).toBe(
					'Read directory src/agent/tool/plans, entries 1-2\n+tool.ts\nrun.ts'
				);
				expect(yield* text('workspace_read', { path: '.', limit: 2 })).toBe(
					'Read directory ., entries 1-2\nsrc/\n.prettierrc\n[Output truncated. Continue reading with offset: 3]'
				);
				expect(yield* text('workspace_glob', { pattern: '*.svelte' })).toBe(
					'src/app/board/+board.page.svelte'
				);
				expect(yield* text('workspace_glob', { pattern: '**/+*.ts', path: 'src/agent' })).toBe(
					'src/agent/tool/plans/+tool.ts'
				);
				expect(yield* text('workspace_glob', { pattern: '*' })).not.toContain('.prettierrc');
				expect(yield* text('workspace_glob', { pattern: '*', hidden: true })).toContain(
					'.prettierrc'
				);
				expect(yield* text('workspace_glob', { pattern: '*.py' })).toBe('No files found');
				expect(
					yield* result(x, 'workspace_glob', { pattern: '*', path: 'README.md' })
				).toMatchObject({
					result: { error: 'Search path is not a directory: README.md' }
				});
			})
	);
	it.effect(
		'read and list default to the current author tree without a draft flag; other staff read published source',
		() =>
			Effect.gen(function* () {
				let revision = 'first';
				const draft: WorkspacePort = {
					files: async () => ['src/current.ts', 'migrations/physical.json'],
					read: async (path) => (path === 'src/current.ts' ? revision : '{}')
				};
				const x = yield* ctx({ workspace, draft, authority: member() });
				expect(
					yield* result(x, 'workspace_read', { path: 'migrations/physical.json' })
				).toMatchObject({
					result: 'Read file migrations/physical.json, lines 1-1\n1: {}'
				});
				expect(yield* result(x, 'workspace_list_dir', {})).toMatchObject({
					result: expect.stringContaining('current.ts')
				});
				expect(yield* result(x, 'workspace_read', { path: 'src/current.ts' })).toMatchObject({
					result: 'Read file src/current.ts, lines 1-1\n1: first'
				});
				// the same path spelling workspace_grep accepts
				expect(yield* result(x, 'workspace_read', { path: './src/current.ts' })).toMatchObject({
					result: 'Read file src/current.ts, lines 1-1\n1: first'
				});
				expect(yield* result(x, 'workspace_read', { path: '/src/current.ts' })).toMatchObject({
					result: 'Read file src/current.ts, lines 1-1\n1: first'
				});
				expect(yield* result(x, 'workspace_read', { path: 'src/old/../current.ts' })).toMatchObject(
					{
						result: 'Read file src/current.ts, lines 1-1\n1: first'
					}
				);
				revision = 'saved replacement';
				expect(yield* result(x, 'workspace_read', { path: 'src/current.ts' })).toMatchObject({
					result: 'Read file src/current.ts, lines 1-1\n1: saved replacement'
				});
				expect(
					yield* result(x, 'workspace_grep', { pattern: 'saved replacement', literal: true })
				).toMatchObject({ result: expect.stringContaining('src/current.ts:\n  Line 1: saved') });
				expect(
					yield* result(yield* ctx({ workspace, authority: member() }), 'workspace_read', {
						path: 'src/a.ts',
						offset: 2,
						limit: 1
					})
				).toMatchObject({ result: expect.stringContaining('\n2: fuselage.read(tasks)') });
				expect(yield* result(x, 'workspace_read', { path: '../elsewhere' })).toMatchObject({
					result: { error: 'File not found: ../elsewhere' }
				});
				// installed packages and what the build writes are no source: not found, with no advice
				for (const path of [
					'node_modules/@norbital-ai/fuselage/build/decl/runtime/agent.d.ts',
					'.norbital/names.ts'
				])
					expect(yield* result(x, 'workspace_read', { path })).toMatchObject({
						result: { error: `File not found: ${path}` }
					});
				// OpenCode's pages: past the end is the tail, a negative offset counts from the end
				revision = 'a\nb\nc\n';
				expect(
					yield* result(x, 'workspace_read', { path: 'src/current.ts', offset: 9 })
				).toMatchObject({
					result:
						'Read file src/current.ts, lines 1-3 (offset 9 is past the end; the file has 3 lines)\n1: a\n2: b\n3: c'
				});
				expect(
					yield* result(x, 'workspace_read', { path: 'src/current.ts', offset: -1 })
				).toMatchObject({
					result: 'Read file src/current.ts, lines 3-3\n3: c'
				});
				expect(
					yield* result(x, 'workspace_read', { path: 'src/current.ts', offset: 1, limit: 2 })
				).toMatchObject({
					result:
						'Read file src/current.ts, lines 1-2\n1: a\n2: b\n[Output truncated. Continue reading with offset: 3]'
				});
				expect(
					yield* tool(
						yield* ctx({ workspace, authority: member({ external: true }) }),
						'workspace_read'
					)
				).toBeUndefined();
			})
	);
});
describe('reading the source is every staff member’s; changing it is an administrator’s', () => {
	const source: { [path: string]: string } = {
		'src/data/model/tasks/+model.ts': 'model({})',
		'src/data/model/payroll/+model.ts': 'model({})',
		'src/access_control/policy/+rep.policy.ts': 'export default {}'
	};
	const workspace: WorkspacePort = {
		files: async () => Object.keys(source),
		read: async (path) => source[path] ?? null
	};
	const host = (name: string, o: Partial<HostTool> = {}): HostTool => ({
		name,
		description: name,
		behavior: {},
		input: { type: 'object', properties: {} },
		call: async () => ({ ok: name }),
		...o
	});
	const host_tools = [
		host('workspace_lang', { read_only: true, source: true }),
		host('workspace_write'),
		host('workspace_preview', { studio: 'preview' }),
		host('workspace_review', { read_only: true, studio: 'logs' }),
		host('web_search', { read_only: true })
	];
	it.effect(
		'a tool that starts a sandbox job reaches an administrator or a policy naming it, never anyone else',
		() =>
			Effect.gen(function* () {
				const offered = (authority: Authority) =>
					ctx({ workspace, host_tools: [host('reference')], authority }).pipe(
						Effect.flatMap(names)
					);
				expect(yield* offered(member({ admin: true }))).toContain('reference');
				expect(yield* offered(member({ tools: ['reference'] }))).toContain('reference');
				expect(yield* offered(member())).not.toContain('reference');
				expect(yield* offered(member({ external: true, tools: ['reference'] }))).not.toContain(
					'reference'
				);
				const envoy: Authority = {
					...member({ admin: true, tools: ['reference'] }),
					actor: { kind: 'envoy', envoy: 'desk', instance: 'wa', sender: '+65', member: null }
				};
				expect(yield* offered(envoy)).not.toContain('reference');
			})
	);
	// a member whose policy reads tasks and nothing else
	const reader = Effect.runSync(
		compile_authority(
			{
				...manifest,
				policies: {
					staff: {
						audience: 'member',
						description: '',
						grants: { tasks: { queries: { default: {} } } }
					}
				}
			},
			{ actor: member().actor, policies: ['staff'], admin: false },
			'reader'
		)
	);
	it.effect(
		'a member without admin reads the source of the models they read and the read-only source tools, never a mutating one',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ workspace, host_tools, authority: reader });
				const offered = yield* names(x);
				expect(offered).toEqual(
					expect.arrayContaining([
						'workspace_grep',
						'workspace_glob',
						'workspace_list_dir',
						'workspace_lang'
					])
				);
				for (const mutating of [
					'workspace_write',
					'workspace_preview',
					'workspace_review',
					'web_search'
				])
					expect(offered).not.toContain(mutating);
				expect(yield* result(x, 'workspace_lang', {})).toMatchObject({
					result: { ok: 'workspace_lang' }
				});
				const listed = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(
					yield* result(x, 'workspace_list_dir', {})
				).result;
				expect(listed).toContain('tasks/');
				expect(listed).not.toContain('payroll/');
				expect(
					yield* result(x, 'workspace_read', { path: 'src/data/model/payroll/+model.ts' })
				).toMatchObject({ result: { error: 'File not found: src/data/model/payroll/+model.ts' } });
				expect(
					yield* result(x, 'workspace_read', { path: 'src/access_control/policy/+rep.policy.ts' })
				).toMatchObject({
					result: { error: 'File not found: src/access_control/policy/+rep.policy.ts' }
				});
				expect(
					yield* result(x, 'workspace_grep', { pattern: 'model(', literal: true })
				).toMatchObject({
					result: expect.stringContaining('src/data/model/tasks/+model.ts:')
				});
				// an administrator holds every host tool and reads all of the source
				const admin = yield* ctx({ workspace, host_tools, authority: member({ admin: true }) });
				expect(yield* names(admin)).toEqual(
					expect.arrayContaining(['workspace_lang', 'workspace_write', 'workspace_review'])
				);
				expect(
					yield* result(admin, 'workspace_grep', { pattern: 'model(', literal: true })
				).toMatchObject({
					result: expect.stringContaining('src/data/model/payroll/+model.ts:')
				});
				// a host tool that changes something is never a source tool, whatever it claims
				const claims = yield* ctx({
					workspace,
					host_tools: [host('workspace_merge', { source: true, studio: 'merge' })],
					authority: reader
				});
				expect(yield* names(claims)).not.toContain('workspace_merge');
			})
	);
	it.effect(
		'an administrator in no team reads the member directory, so a person a document names resolves',
		() =>
			Effect.gen(function* () {
				const holder = member({ admin: true }).actor;
				const admin = yield* compile_authority(
					manifest,
					{ actor: holder, policies: [], admin: true },
					'a'
				);
				expect(readPaths(manifest, admin)).toContain('sys_user');
				// other built-in models stay a grant's
				expect(readPaths(manifest, admin)).not.toContain('sys_conversation');
			})
	);
	it.effect(
		'an administrator reads the teams and invitations a setting names; a member reads the teams alone',
		() =>
			Effect.gen(function* () {
				const admin = yield* ctx(),
					team = randomUUID();
				yield* admin.engine.db.write({
					text: `INSERT INTO sys_team (id, name) VALUES ($1, 'Field crew')`,
					params: [team]
				});
				const teams = { model: 'sys_team', read: { name: 'default', where: { id: { eq: team } } } };
				const invitations = { model: 'sys_invitation', read: { name: 'default', limit: 1 } };
				expect(yield* result(admin, 'query', teams)).toMatchObject({
					result: { rows: [{ id: team, name: 'Field crew' }], total: 1 }
				});
				expect(yield* result(admin, 'query', invitations)).toMatchObject({ result: { rows: [] } });
				const staff = yield* ctx({
					authority: yield* compile_authority(
						manifest,
						{ actor: member().actor, policies: [], admin: false },
						'm'
					)
				});
				expect(yield* result(staff, 'query', teams)).toMatchObject({
					result: { rows: [{ id: team, name: 'Field crew' }] }
				});
				expect(yield* result(staff, 'query', invitations)).toEqual({
					result: {
						error:
							"no held policy grants reading 'sys_invitation' as its 'default' query; the caller holds none"
					}
				});
				yield* admin.engine.db.write({
					text: 'DELETE FROM sys_team WHERE id = $1',
					params: [team]
				});
			})
	);
});
describe("settings: one's own notices at once, workspace settings an in-app administrator's", () => {
	it.effect("sets the asker's own notice preferences with no card, and no one else's", () =>
		Effect.gen(function* () {
			const me = randomUUID(),
				other = randomUUID(),
				x = yield* ctx({ authority: member({ id: me }) });
			yield* x.engine.db.write({
				text: `INSERT INTO sys_user (id, email, name) VALUES ($1, $2, 'Me'), ($3, $4, 'Other')`,
				params: [me, `${me}@acme.co`, other, `${other}@acme.co`]
			});
			const stored = x.engine.db.rows(
				Schema.Struct({
					member: Schema.String,
					channel: Schema.String,
					approvals: Schema.Boolean,
					alerts: Schema.Boolean
				}),
				{
					text: 'SELECT member, channel, approvals, alerts FROM fus_notification_preferences WHERE member IN ($1, $2)',
					params: [me, other]
				}
			);
			expect(
				yield* result(x, 'settings', { op: 'notifications', input: { approvals: true } })
			).toEqual({
				result: { channel: 'email', approvals: true, alerts: true, bulletin: true }
			});
			expect(
				yield* result(x, 'settings', { op: 'notifications', input: { alerts: false } })
			).toEqual({
				result: { channel: 'email', approvals: true, alerts: false, bulletin: true }
			});
			expect(yield* stored).toEqual([
				{ member: me, channel: 'email', approvals: true, alerts: false }
			]);
			// its input names no member: another person's preferences are beyond it
			expect(
				yield* result(x, 'settings', {
					op: 'notifications',
					input: { member: other, approvals: false }
				})
			).toEqual({ result: { error: expect.stringContaining('member') } });
			// text messages need a mobile number on the account, which only the account page verifies
			expect(
				yield* result(x, 'settings', { op: 'notifications', input: { channel: 'sms' } })
			).toEqual({
				result: { error: 'Add a mobile number to your account before using SMS notifications.' }
			});
			expect(yield* stored).toEqual([
				{ member: me, channel: 'email', approvals: true, alerts: false }
			]);
			// a member changes no workspace setting
			expect(yield* result(x, 'settings', { op: 'setSignup', input: { open: false } })).toEqual({
				result: { error: 'Only a workspace administrator reads or changes workspace settings.' }
			});
			yield* x.engine.db.write({
				text: 'DELETE FROM sys_user WHERE id IN ($1, $2)',
				params: [me, other]
			});
		})
	);
	it.effect(
		'is offered to in-app staff and admin system tasks alone: never a non-admin system agent, a sub-agent or an envoy',
		() =>
			Effect.gen(function* () {
				const has = { source: false, delegation: false };
				expect(fixedTools('staff', false, has).map((tool) => tool.name)).toContain('settings');
				expect(fixedTools('system', false, has).map((tool) => tool.name)).toContain('settings');
				for (const audience of ['channel', 'member'] as const)
					expect(fixedTools(audience, false, has).map((tool) => tool.name)).not.toContain(
						'settings'
					);
				expect(yield* onCtx(yield* ctx(), 'settings')).toBe(true);
				for (const [audience, child] of [
					['channel', false],
					['member', false],
					['staff', true]
				] as const) {
					expect(yield* onCtx(yield* ctx({ audience, child }), 'settings')).toBe(false);
				}
				// non-admin system agent is never bound the settings tool
				const nonAdminSys = yield* ctx({
					audience: 'system',
					inApp: false,
					authority: yield* compile_authority(
						manifest,
						{
							actor: { kind: 'system', run: 'r-nonadmin', by: { automation: 'nightly' } },
							admin: false,
							policies: []
						},
						'sys-nonadmin'
					)
				});
				expect(yield* onCtx(nonAdminSys, 'settings')).toBe(false);

				// host-started admin system task sees settings, and both settings and single-row DB writes require explicit human confirmation
				const adminSys = yield* ctx({
					audience: 'system',
					inApp: false,
					authority: yield* compile_authority(
						manifest,
						{
							actor: { kind: 'system', run: 'r-admin', by: { platform: 'agent' } },
							admin: true,
							policies: []
						},
						'sys-admin'
					)
				});
				expect(yield* onCtx(adminSys, 'settings')).toBe(true);
				const discovery = yield* described(adminSys, 'system');
				expect(discovery).toContain('assistant now: ');
				expect(discovery).not.toContain('{"setup":');
				expect(
					yield* result(adminSys, 'act', {
						acts: { 'tasks.create': [{ title: 'Admin system write requires confirmation' }] }
					})
				).toMatchObject({ confirm: true });
				expect(yield* onCtx(yield* ctx({ inApp: false }), 'settings')).toBe(false);
			})
	);
});
describe('describe_workspace', () => {
	const lab: EngineManifest = {
		...manifest,
		workspace: { tz: 'Asia/Singapore', locale: 'en-SG', currency: 'SGD', apps: ['lab/trials'] },
		models: {
			trial: {
				description: 'a colour-matching attempt',
				record_label: 'record.code',
				fields: {
					code: { kind: 'text' },
					status: {
						kind: 'state',
						initial: 'draft',
						states: { draft: { to: ['approved'] }, approved: {} }
					}
				}
			},
			trial_line: {
				description: 'one measured value',
				record_label: 'record.value',
				fields: { value: { kind: 'text' } }
			},
			secret: { description: 'hidden', record_label: 'record.x', fields: { x: { kind: 'text' } } }
		},
		relationships: { 'trial_line.trial': { to: 'trial', inverse: 'lines', owned: true } },
		exposures: {
			trial: {
				queries: { default: { trial: { fields: 'all' }, 'trial.lines': { fields: 'all' } } },
				create: { columns: { trial: ['code'] }, effect: true },
				syncs: { import_csv: { with: 'file', parser: ['csv'] } }
			},
			secret: { queries: { default: { secret: { fields: 'all' } } }, delete: {} }
		},
		policies: {
			matcher: {
				audience: 'member',
				description: '',
				grants: { trial: { queries: { default: {} }, create: {} } }
			}
		},
		automations: {
			close_month: {
				description: 'closes the month',
				policies: ['matcher'],
				starters: ['matcher'],
				input: { month: { kind: 'date' } },
				on: [{ cron: '0 2 1 * *' }],
				agent: 'confirm'
			},
			purge: { description: 'deletes everything', policies: ['matcher'] }
		},
		messages: {
			'app.trials.title': 'Trials',
			'app.trials.description': 'Colour matching',
			'nav.lab': 'Lab',
			'page.list': 'All trials'
		},
		groups: { lab: { title: 'nav.lab', icon: 'lucide:flask', default_child: 'trials' } },
		apps: {
			'lab/trials': {
				title: 'app.trials.title',
				description: 'app.trials.description',
				icon: 'lucide:flask',
				policies: ['matcher'],
				pages: { list: { title: 'page.list' }, kiosk: { title: 'page.kiosk', portal: true } }
			}
		}
	};
	const matcher = Effect.runSync(
		compile_authority(lab, { actor: member().actor, admin: false, policies: ['matcher'] }, 'm')
	);
	it('reports the declared owner even when two integrations use the same driver', () => {
		const catalog = describeWorkspace(lab, matcher, declared(lab, matcher), [
			'email',
			'personal_email',
			'forge'
		]);
		expect(catalog).toMatch(/^email .* · owner workspace$/m);
		expect(catalog).toMatch(/^personal_email .* · owner me$/m);
		expect(catalog).toMatch(/^forge .*The code host\..* · owner workspace$/m);
	});
	it.effect('a write says where a state may move for its caller, and what it does not take', () =>
		Effect.gen(function* () {
			const moving: EngineManifest = {
				...manifest,
				models: {
					job: {
						description: 'A job',
						record_label: 'record.title',
						fields: {
							title: { kind: 'text' },
							fee: { kind: 'decimal', scale: 2 },
							tags: { kind: 'text', many: true, default: [] },
							status: {
								kind: 'state',
								initial: 'open',
								states: {
									open: { to: ['doing', 'dropped'] },
									doing: { to: ['done'] },
									done: {},
									dropped: { to: ['open'] }
								}
							}
						}
					}
				},
				exposures: {
					job: {
						queries: { default: { job: { fields: 'all' } } },
						create: { columns: { job: ['title', 'fee', 'tags'] } },
						update: { columns: { job: ['fee', 'tags', 'status'] } }
					}
				},
				policies: {
					fitter: {
						audience: 'member',
						description: '',
						grants: {
							job: {
								queries: { default: {} },
								update: {
									columns: { job: ['fee', 'tags', 'status'] },
									moves: { status: ['open->doing', 'doing->done'] }
								}
							}
						}
					}
				}
			};
			const card = Effect.fnUntraced(function* (admin: boolean) {
				const authority = yield* compile_authority(
					moving,
					{ actor: member({ admin }).actor, admin, policies: admin ? [] : ['fitter'] },
					admin ? 'boss' : 'fitter'
				);
				return yield* described(yield* ctx({ authority }, { manifest: moving }), 'job');
			});
			const own = yield* card(true),
				fitter = yield* card(false);
			expect(own).toContain('  create takes no status; update takes no title');
			expect(own).toContain(
				'  status moves only from open to doing or dropped, doing to done, dropped to open'
			);
			expect(fitter).toContain('  status moves only from open to doing, doing to done');
			expect(fitter).not.toContain('create takes no');
			expect(own).toContain('tags: { has: value }');
		})
	);
	it.effect('maps what the caller reaches, and nothing it cannot', () =>
		Effect.gen(function* () {
			const map = describeWorkspace(lab, matcher, declared(lab, matcher));
			expect(map).toContain('# Workspace tz Asia/Singapore · locale en-SG · currency SGD');
			expect(map).toContain('lab "Lab" ▸ lab/trials "Trials": Colour matching');
			expect(map).toContain('  ├ /app/lab/trials/list "All trials"');
			expect(map).toContain('  ├ /app/lab/trials/kiosk "page.kiosk" portal');
			expect(map).toContain('trial "a colour-matching attempt"');
			expect(
				describeWorkspace(lab, matcher, declared(lab, matcher), [], new Map([['trial', 3]]))
			).toContain('trial "a colour-matching attempt" · 3 rows');
			expect(map).toContain('  writes create');
			expect(map).toContain('  effects and notices on create');
			expect(map).toContain('  syncs import_csv (file)');
			expect(map).toContain(
				'ctx.run("close_month", { month: string }) "closes the month" · cron 0 2 1 * * · agent confirm'
			);
			expect(map).not.toContain('secret');
			expect(map).not.toContain('purge');
			// an administrator sees the model the matcher cannot
			const admin = yield* compile_authority(
				lab,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			expect(describeWorkspace(lab, admin, declared(lab, admin))).toContain('secret "hidden"');
		})
	);
	it.live(
		'gives an administrator the native write schema without granting a system data read',
		() =>
			Effect.gen(function* () {
				const all = layered(lab);
				const admin = yield* compile_authority(
					all,
					{ actor: member({ admin: true }).actor, admin: true, policies: [] },
					'a'
				);
				const typeService = yield* typingPortFor(all, 'lab-sys-envoy');
				const adminX = yield* ctx(
					{ authority: admin, inApp: true, typeService },
					{ manifest: all }
				);
				const matcherX = yield* ctx(
					{ authority: matcher, inApp: true, typeService },
					{ manifest: all }
				);
				const text = yield* described(adminX, 'sys_envoy');
				expect(text).toMatch(
					/\n {2}ctx\.create\.sys_envoy\(\(\{ audience\?: "private" \| "public"; .*\bname, task\?: string/
				);
				expect(text).toContain('write-only');
				expect(text).not.toContain('rows of');
				expect(readPaths(all, admin)).not.toContain('sys_envoy');
				expect(yield* described(matcherX, 'sys_envoy')).toBe(
					'Nothing named sys_envoy that you can reach.'
				);
			})
	);
	it.live('types only the models, columns and writes the engine takes from the actor', () =>
		Effect.gen(function* () {
			const all = layered(lab);
			const adminAuth = yield* compile_authority(
				all,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const personAuth = yield* compile_authority(
				all,
				{ actor: member().actor, admin: false, policies: ['matcher'] },
				'm'
			);
			const personUserUpdate = yield* takenBy(
				all,
				personAuth,
				'sys_user.update',
				'lab-acts-person'
			);
			const adminTeamCreate = yield* takenBy(all, adminAuth, 'sys_team.create', 'lab-acts-admin');
			const adminTeamDelete = yield* takenBy(all, adminAuth, 'sys_team.delete', 'lab-acts-admin');
			const adminIntUpdate = yield* takenBy(
				all,
				adminAuth,
				'sys_integration.update',
				'lab-acts-admin'
			);
			for (const decl of [personUserUpdate, adminTeamCreate, adminTeamDelete, adminIntUpdate]) {
				expect(decl).not.toContain('$id');
				expect(decl).not.toMatch(/\b(any|unknown)\b/);
			}
			// a member writes no built-in model but their own name, time_zone and preferences
			expect(
				[...scopeOf(all, personAuth).acts].filter((act) =>
					/^sys_(team|envoy|envoy_channel|integration)\./.test(act)
				)
			).toEqual([]);
			expect(personUserUpdate).toContain('name?:');
			expect(personUserUpdate).toContain('preferences?:');
			expect(personUserUpdate).toContain('time_zone?:');
			// an administrator's write takes the columns the model declares, and no other
			expect(adminTeamCreate).toMatch(/\{ name\b[^?]/);
			expect(adminTeamCreate).toContain('parent?:');
			expect(adminTeamCreate).toContain('policies?:');
			expect(adminTeamDelete).toContain('target:');
			expect(adminIntUpdate).not.toContain('epoch');
		})
	);
	it.live('types the children a grant writes through their parent', () =>
		Effect.gen(function* () {
			const nested: EngineManifest = {
				...lab,
				exposures: {
					...lab.exposures,
					trial: {
						queries: { default: { trial: { fields: 'all' }, 'trial.lines': { fields: 'all' } } },
						create: { columns: { trial: ['code'], 'trial.lines': ['value'] } },
						update: { columns: { trial: ['code'], 'trial.lines': ['value'] } }
					}
				},
				policies: {
					matcher: {
						audience: 'member',
						description: '',
						grants: { trial: { queries: { default: {} }, create: {}, update: {} } }
					}
				}
			};
			const a = yield* compile_authority(
				nested,
				{ actor: member().actor, admin: false, policies: ['matcher'] },
				'm'
			);
			const createType = yield* takenBy(nested, a, 'trial.create', 'lab-nested');
			const updateType = yield* takenBy(nested, a, 'trial.update', 'lab-nested');
			expect(createType).toContain('lines?:');
			expect(createType).toContain('value');
			expect(updateType).toContain('lines?:');
			expect(updateType).toContain('create?:');
			expect(updateType).toContain('update?:');
			expect(updateType).toContain('delete?:');
			expect(createType).not.toMatch(/\b(any|unknown)\b/);
			expect(updateType).not.toMatch(/\b(any|unknown)\b/);
		})
	);
	it.live(
		'a card spells a json shape and what a create may leave out, and names the check only to a person held to it',
		() =>
			Effect.gen(function* () {
				const rich: EngineManifest = {
					...lab,
					models: {
						...lab.models,
						trial: {
							description: 'a colour-matching attempt',
							record_label: 'record.code',
							fields: {
								code: { kind: 'text' },
								ledger: { kind: 'text' },
								trade: {
									kind: 'json',
									shape: {
										kind: 'union',
										by: 'kind',
										arms: {
											domestic: { delivery_date: { kind: 'date', optional: true } },
											foreign: { shipping_terms: { kind: 'enum', values: ['FOB', 'CIF'] } }
										}
									}
								}
							}
						}
					},
					exposures: {
						...lab.exposures,
						trial: {
							queries: { default: { trial: { fields: 'all' } } },
							create: {
								columns: { trial: ['code', 'ledger', 'trade'] },
								filled: { trial: ['ledger'] }
							}
						}
					},
					policies: {
						matcher: {
							audience: 'member',
							description: '',
							grants: { trial: { queries: { default: {} }, create: { verdict: true } } }
						}
					}
				};
				const adminAuth = yield* compile_authority(
					rich,
					{ actor: member({ admin: true }).actor, admin: true, policies: ['matcher'] },
					'a'
				);
				const staffAuth = yield* compile_authority(
					rich,
					{ actor: member().actor, admin: false, policies: ['matcher'] },
					'm'
				);
				const typeService = yield* typingPortFor(rich, 'lab-rich');
				const adminX = yield* ctx(
					{ authority: adminAuth, inApp: true, typeService },
					{ manifest: rich }
				);
				const staffX = yield* ctx(
					{ authority: staffAuth, inApp: true, typeService },
					{ manifest: rich }
				);
				const adminCard = yield* described(adminX, 'trial');
				const staffCard = yield* described(staffX, 'trial');
				// `filled` columns and a union's arms are said; only a person held to a check is told of it
				expect(adminCard).toMatch(
					/\n {2}ctx\.create\.trial\(\(\{ code, ledger\?: string; trade: .*; id\?: Id<"trial"> \}\)\[\]\)$/
				);
				expect(staffCard).toMatch(/\n {2}ctx\.create\.trial\(.*\) · checked by matcher$/);
				const takes = yield* described(adminX, 'ctx.create.trial');
				expect(takes).toContain('{ delivery_date?: null | PlainDate; kind: "domestic" }');
				expect(takes).toMatch(/\{ kind: "foreign"; shipping_terms: "CIF" \| "FOB" \}/);
				expect(takes).not.toMatch(/\b(any|unknown|never)\b/);
				const adminPrompt = system({
					authors: false,
					child: false,
					authority: adminAuth,
					api: 'declare const ctx: {};'
				});
				expect(adminPrompt).toContain(
					'Administrators hold full access across all workspace models and settings regardless of team policies'
				);
				expect(adminPrompt).toContain('No tool of yours is in it');
				const staffPrompt = system({
					authors: false,
					child: false,
					authority: staffAuth,
					api: 'declare const ctx: {};'
				});
				expect(staffPrompt).not.toContain('Administrators hold full access');
			})
	);
	it.effect('stays within the cap, naming the rest for a call with names', () =>
		Effect.gen(function* () {
			const many = Object.fromEntries(
				Array.from({ length: 400 }, (_, n) => [
					`model_${n}`,
					{
						description: `the ${n}th model of a large workspace`,
						record_label: 'record.x',
						fields: { x: { kind: 'text' as const } }
					}
				])
			);
			const big: EngineManifest = {
				...lab,
				models: { ...lab.models, ...many },
				exposures: {
					...lab.exposures,
					...Object.fromEntries(
						Object.keys(many).map((n) => [
							n,
							{ queries: { default: { [n]: { fields: 'all' as const } } } }
						])
					)
				}
			};
			const admin = yield* compile_authority(
				big,
				{ actor: member({ admin: true }).actor, admin: true, policies: [] },
				'a'
			);
			const map = describeWorkspace(big, admin, declared(big, admin));
			expect(new TextEncoder().encode(map).byteLength).toBeLessThanOrEqual(OVERVIEW_BYTES);
			expect(map).toMatch(/Also \(describe_workspace \{ names \}\): .*model_\d+.* more/);
		})
	);
	it.effect('the plain map counts each readable model in one read', () =>
		Effect.gen(function* () {
			const map = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(
				yield* result(yield* ctx(), 'describe_workspace', {})
			).result;
			expect(map).toMatch(/\n\w+ ".*" · \d+ rows?\n/);
		})
	);
	it.live('names answer each item in full, through the tool', () =>
		Effect.gen(function* () {
			const x = yield* ctx(
				{ authority: matcher, inApp: false, typeService: yield* typingPortFor(lab) },
				{ manifest: lab }
			);
			expect(yield* result(x, 'describe_workspace', { names: ['trial'] })).toEqual({
				result: expect.stringContaining(
					[
						'trial "a colour-matching attempt"',
						'  queries default',
						'  writes create',
						'  effects and notices on create',
						'  syncs import_csv (file)'
					].join('\n')
				)
			});
			const card = yield* described(x, 'trial');
			expect(card).toMatch(
				/\n {2}rows of "default": Kept & \{ code: string; status: "draft" \| "approved"; lines: \(Kept & \{ value: string; trial: Id<"trial"> \}\)\[\] \}\n/
			);
			// what a read shows and a write does not take is said beside the write
			expect(card).toMatch(
				/\n {2}ctx\.create\.trial\(\{ code: string; id\?: Id<"trial"> \}\[\]\)\n {2}create takes no status$/
			);
			// a write by its name answers its exact input, a relation path the fields a read of it nests
			expect(yield* described(x, 'trial.create')).toMatch(
				/^ctx\.create\.trial\(\{ code: string; id\?: Id<"trial"> \}\[\]\)$/
			);
			expect(yield* described(x, 'ctx.create.trial')).toMatch(/^ctx\.create\.trial\(\{ code\b/);
			// a read's options are spelled out, its filter by each field's kind
			const read = yield* described(x, 'ctx.query.trial');
			expect(read).toMatch(/where\?: \{ .*\bcode\?.*like\?: string/);
			expect(read).toMatch(/^ctx\.query\.trial\(\{ name: "default"; .*\} \}\)$/);
			// a field a joined record does not offer is refused with those it does
			const refused = JSON.stringify(
				yield* result(x, 'run_js', {
					code: "const r = await ctx.query.trial({ name: 'default' }); return r.rows[0]?.lines[0]?.shade;"
				})
			);
			expect(refused).toMatch(/Property 'shade' does not exist on type .*\bvalue\b/);
			expect(yield* described(x, 'ctx.query.secret')).toBe(
				'Nothing named ctx.query.secret that you can call.'
			);
			expect(yield* described(x, 'ctx.query')).toContain('ctx.query.<model>');
			expect(yield* result(x, 'describe_workspace', { names: ['secret'] })).toEqual({
				result: 'Nothing named secret that you can reach.'
			});
			const closeDesc = yield* result(x, 'describe_workspace', { names: ['close_month'] });
			expect(closeDesc).toEqual({
				result: expect.stringContaining(
					'ctx.run("close_month", { month: string }) "closes the month" · cron 0 2 1 * * · agent confirm'
				)
			});
			// a file sync is named as the catalogue lists it
			const syncDesc = yield* result(x, 'describe_workspace', { names: ['trial.import_csv'] });
			expect(syncDesc).toEqual({
				result: expect.stringContaining(
					'ctx.sync_control("trial", "import_csv", { mode: "import"; file: Id'
				)
			});
			expect(syncDesc).toEqual({
				result: expect.stringContaining('mode: "import"')
			});
			expect(yield* result(x, 'describe_workspace', { names: ['lab/trials'] })).toEqual({
				result: expect.stringContaining('lab/trials "Trials": Colour matching')
			});
			// several names, each answered
			expect(yield* result(x, 'describe_workspace', { names: ['close_month', 'purge'] })).toEqual({
				result: expect.stringContaining('Nothing named purge that you can reach.')
			});
		})
	);
});
it.effect(
	'system discovery maps native setup targets and restricts them to an in-app administrator',
	() =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const initial = yield* described(x, 'system');
			for (const line of ['connections: []', 'envoys: []', 'secrets: none'])
				expect(initial).toContain(line);
			// each envoy with its settings and revision, and each channel binding a card may update or delete
			const envoy = randomUUID(),
				instance = randomUUID(),
				binding = randomUUID();
			yield* Effect.addFinalizer(() =>
				Effect.gen(function* () {
					yield* x.engine.db.write({
						text: 'DELETE FROM sys_envoy WHERE id = $1',
						params: [envoy]
					});
					yield* x.engine.db.write({
						text: 'DELETE FROM sys_integration WHERE id = $1',
						params: [instance]
					});
				}).pipe(Effect.orDie)
			);
			yield* x.engine.db.write({
				text: `INSERT INTO sys_integration (id, integration, name) VALUES ($1, 'telegram', 'Desk')`,
				params: [instance]
			});
			yield* x.engine.db.write({
				text: `INSERT INTO sys_envoy (id, name, task, triage, triage_scope) VALUES ($1, 'Front desk', 'Greet guests', true, 'group')`,
				params: [envoy]
			});
			yield* x.engine.db.write({
				text: `INSERT INTO sys_envoy_channel (id, envoy, integration, group_messages) VALUES ($1, $2, $3, 'all')`,
				params: [binding, envoy, instance]
			});
			for (const [setup, record, target] of [['integration.manage', instance, 'Desk']] as const) {
				const form = { request: { capability: setup, record } };
				expect(yield* result(x, 'connect', form)).toEqual({
					confirm: true,
					input: { setup, record, target }
				});
				expect(yield* result(x, 'connect', { ...form, target: 'Misleading' })).toMatchObject({
					result: { error: expect.any(String) }
				});
			}
			const system = yield* described(x, 'system');
			expect(system).toContain(
				JSON.stringify({ request: { capability: 'integration.create', integration: 'forge' } })
			);
			const forms = system.split('\n').filter((line) => line.startsWith('{"request":'));
			const available = new Set<string>();
			for (const line of forms) {
				const args = Schema.decodeUnknownSync(
					Schema.fromJsonString(Schema.Struct({ request: SystemUiRequest }))
					// the request ends where its description begins: a form's settings nest inside it
				)(line.slice(0, line.lastIndexOf('} ') + 1));
				const { request } = args;
				available.add(request.capability);
				const url = new URL(systemUiPath(request), 'https://workspace.example');
				expect(systemUiIntent(url)?.request).toEqual(request);
				if (!('record' in request))
					expect(yield* result(x, 'connect', args)).toMatchObject({ confirm: true });
			}
			expect([...available].sort()).toEqual(
				Object.keys(SYSTEM_UI)
					.filter((key) => key !== 'secret.set')
					.sort()
			);
			const rows = (label: string) =>
				Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Json)))(
					required(system.split('\n').find((line) => line.startsWith(label))).slice(label.length)
				);
			expect(rows('envoys: ')).toEqual([
				{
					id: envoy,
					name: 'Front desk',
					audience: 'private',
					task: 'Greet guests',
					policies: [],
					group_messages: 'mention_or_reply',
					delegation: 'disabled',
					triage: true,
					triage_scope: 'group',
					dm: 'union',
					active: true,
					revision: 1
				}
			]);
			expect(rows('envoy channels: ')).toEqual([
				{
					id: binding,
					envoy,
					integration: instance,
					scope: null,
					group_messages: 'all',
					active: true,
					revision: 1
				}
			]);
			// the Assistant's and retention's current values, and the models a setting may name
			expect(system).toContain(
				'assistant now: {"system1":null,"system2":null,"models":[],"triage":false,"personal_mcp":false,"system":{"automations":true}}; ctx.settings.set_agent(change: { system1?, system2?: null | string; models?: string[]; '
			);
			expect(yield* described(x, 'system.models')).toContain(
				"System 1 models: fast-a\nSystem 2 and members' models: model-a"
			);
			expect(system).toContain(
				'access now, in days: {"invitation_days":7,"session_days":7}; ctx.settings.set_access('
			);
			expect(system).toContain(
				'retention cleanup now, workspace time: {"notifications_days":30,"runs_days":90}; ctx.settings.set_retention('
			);
			expect(system).toContain(
				'disabled automations now: []; ctx.settings.set_automation_enabled('
			);
			expect(system).toContain('policy rate limits:');
			const ordinary = yield* ctx({ authority: member() });
			expect(yield* result(ordinary, 'describe_workspace', { names: ['system'] })).toEqual({
				result: 'system: nothing you may set up.'
			});
		}).pipe(Effect.scoped)
);
it.effect(
	'settings tool set_automation_enabled pre-validates non-job automations, confirms with revision, catches stale revisions, and reconciles timers on re-enable',
	() =>
		Effect.gen(function* () {
			const m: EngineManifest = {
				...manifest,
				models: {
					...manifest.models,
					tasks: {
						description: 'Task',
						record_label: 'record.title',
						fields: {
							title: { kind: 'text' },
							due_at: { kind: 'instant', optional: true }
						}
					}
				},
				automations: {
					...manifest.automations,
					nightly: {
						description: 'Nightly job',
						on: [{ cron: '0 2 * * *' }],
						policies: ['rep']
					},
					rpc: {
						description: 'Call-mode RPC',
						mode: 'call',
						policies: ['rep']
					}
				}
			};
			const identity = Context.get(yield* workspace, HostIdentity);
			const base = yield* ctx({}, { manifest: m, identity });
			yield* Effect.addFinalizer(() =>
				base.engine.db
					.write({
						text: "DELETE FROM sys_config WHERE key = 'automations.disabled'",
						params: []
					})
					.pipe(Effect.ignore)
			);
			// Pre-validation rejects unknown and mode:'call' BEFORE asking confirmation.
			expect(
				yield* result(base, 'settings', {
					op: 'set_automation_enabled',
					input: { automation: 'missing', enabled: false }
				})
			).toEqual({ result: { error: "'missing' is not a declared automation." } });
			expect(
				yield* result(base, 'settings', {
					op: 'set_automation_enabled',
					input: { automation: 'rpc', enabled: false }
				})
			).toEqual({ result: { error: "Call-mode automation 'rpc' cannot be turned off." } });

			// Unapproved call returns confirmation card with target revision.
			const card = yield* result(base, 'settings', {
				op: 'set_automation_enabled',
				input: { automation: 'nightly', enabled: false }
			});
			expect(card).toMatchObject({
				confirm: true,
				input: { op: 'set_automation_enabled', input: { automation: 'nightly', enabled: false } },
				revision: expect.any(String)
			});
			const rev = 'revision' in card && typeof card.revision === 'string' ? card.revision : '';

			// Confirmed turn-off succeeds and records nightly in automations.disabled.
			const approvedOff = yield* ctx(
				{ approved: () => true, reviewedRevision: rev },
				{ manifest: m, identity }
			);
			expect(
				yield* result(approvedOff, 'settings', {
					op: 'set_automation_enabled',
					input: { automation: 'nightly', enabled: false }
				})
			).toEqual({ result: { automation: 'nightly', enabled: false, stopped: 0 } });

			// Re-using the old revision is rejected as stale.
			const staleOn = yield* ctx(
				{ approved: () => true, reviewedRevision: rev },
				{ manifest: m, identity }
			);
			expect(
				yield* result(staleOn, 'settings', {
					op: 'set_automation_enabled',
					input: { automation: 'nightly', enabled: true }
				})
			).toEqual({
				result: {
					error:
						'The target changed while approval was pending. Review the current settings and request a new confirmation.'
				}
			});

			// Fresh confirmation card for turn-on succeeds (including reconcileTimers) without false stale_settings.
			const onCard = yield* result(base, 'settings', {
				op: 'set_automation_enabled',
				input: { automation: 'nightly', enabled: true }
			});
			const onRev =
				'revision' in onCard && typeof onCard.revision === 'string' ? onCard.revision : '';
			const approvedOn = yield* ctx(
				{ approved: () => true, reviewedRevision: onRev },
				{ manifest: m, identity }
			);
			expect(
				yield* result(approvedOn, 'settings', {
					op: 'set_automation_enabled',
					input: { automation: 'nightly', enabled: true }
				})
			).toEqual({ result: { automation: 'nightly', enabled: true, stopped: 0 } });
		}).pipe(Effect.scoped)
);
it.effect(
	'settings tool targetOf covers rotateKey, revokeKey, and endSessions with valid revision queries while SettingsInput keeps them off-limits to agents',
	() =>
		Effect.gen(function* () {
			const identity = Context.get(yield* workspace, HostIdentity);
			const base = yield* ctx({}, { identity });
			const keyId = 'k-guard-test';
			const userId = 'u-guard-test';
			const anonId = 'u-guard-anon';

			yield* base.engine.db.write({
				text: "INSERT INTO sys_user (id, name, kind, active, admin, revision) VALUES ($1, 'Target', 'staff', true, false, 1), ($2, 'Visitor', 'anonymous', true, false, 1) ON CONFLICT (id) DO UPDATE SET revision = 1",
				params: [userId, anonId]
			});
			yield* base.engine.db.write({
				text: "INSERT INTO sys_api_key (id, name, prefix, hash, revision) VALUES ($1, 'ops', 'deadbeef0001', 'hash', 1) ON CONFLICT (id) DO UPDATE SET revision = 1",
				params: [keyId]
			});
			yield* Effect.addFinalizer(() =>
				Effect.all([
					base.engine.db.write({ text: 'DELETE FROM sys_api_key WHERE id = $1', params: [keyId] }),
					base.engine.db.write({
						text: 'DELETE FROM sys_user WHERE id IN ($1, $2)',
						params: [userId, anonId]
					})
				]).pipe(Effect.ignore)
			);

			const rotTarget = settingsTargetOf({ op: 'rotateKey', input: { id: keyId } });
			const revTarget = settingsTargetOf({ op: 'revokeKey', input: { id: keyId } });
			const endTarget = settingsTargetOf({ op: 'endSessions', input: { id: userId } });
			const anonTarget = settingsTargetOf({ op: 'endSessions', input: { id: anonId } });
			expect(rotTarget).toEqual({
				id: keyId,
				table: 'sys_api_key',
				version: 'SELECT revision::text FROM sys_api_key WHERE id = $1'
			});
			expect(revTarget).toEqual(rotTarget);
			expect(endTarget).toEqual({
				id: userId,
				table: 'sys_user',
				version: "SELECT revision::text FROM sys_user WHERE id = $1 AND kind <> 'anonymous'"
			});
			if (rotTarget === undefined || endTarget === undefined || anonTarget === undefined)
				return yield* Effect.die('expected revision targets');

			// Revision queries execute cleanly against PGlite and track bumps while excluding anonymous rows
			expect(
				yield* base.engine.db.value(Schema.String, {
					text: `SELECT coalesce((${rotTarget.version}), '-')`,
					params: [rotTarget.id]
				})
			).toBe('1');
			yield* base.engine.db.write({
				text: 'UPDATE sys_api_key SET revision = revision + 1 WHERE id = $1',
				params: [keyId]
			});
			expect(
				yield* base.engine.db.value(Schema.String, {
					text: `SELECT coalesce((${rotTarget.version}), '-')`,
					params: [rotTarget.id]
				})
			).toBe('2');
			expect(
				yield* base.engine.db.value(Schema.String, {
					text: `SELECT coalesce((${endTarget.version}), '-')`,
					params: [endTarget.id]
				})
			).toBe('1');
			expect(
				yield* base.engine.db.value(Schema.String, {
					text: `SELECT coalesce((${anonTarget.version}), '-')`,
					params: [anonTarget.id]
				})
			).toBe('-');

			// SettingsInput still rejects API key and session ops from the agent tool surface
			for (const op of ['rotateKey', 'revokeKey', 'endSessions']) {
				const denied = yield* result(base, 'settings', { op, input: { id: keyId } });
				expect(denied).toMatchObject({ result: { error: expect.any(String) } });
			}
		}).pipe(Effect.scoped)
);
it.effect('reads the host model catalogue only when requested and authorized', () =>
	Effect.gen(function* () {
		let reads = 0;
		const x = yield* ctx();
		const aiModels = x.aiModels.pipe(
			Effect.tap(() =>
				Effect.sync(() => {
					reads++;
				})
			)
		);
		const admin = { ...x, aiModels };
		expect(yield* described(admin, 'system')).toContain('system.models');
		expect(yield* described({ ...admin, authority: member() }, 'system.models')).toBe(
			'system: nothing you may set up.'
		);
		expect(reads).toBe(0);
		const both = yield* result(admin, 'describe_workspace', { names: ['system', 'system.models'] });
		expect(both).toEqual({ result: expect.stringContaining('System 1 models: fast-a') });
		expect(both).toEqual({ result: expect.stringContaining('connections: []') });
		expect(reads).toBe(1);
	})
);
it.effect('system discovery names a provider that could not list its models, never "none"', () =>
	Effect.gen(function* () {
		const x = yield* ctx({
			aiModels: Effect.succeed({
				models: {
					_tag: 'Listed',
					models: [{ id: 'model-a', label: 'Model A' }],
					default: 'model-a'
				},
				deciders: { _tag: 'Unavailable', reason: 'provider timed out' }
			})
		});
		const system = yield* described(x, 'system.models');
		expect(system).toContain(
			"System 1 models: unavailable (provider timed out)\nSystem 2 and members' models: model-a"
		);
	})
);

describe('read_file parses a file: filed in the outputs, read in windows', () => {
	/** A conversation `conversation` holding one uploaded file as its input; its context reads it. */
	const outputs = (x: ToolContext) =>
		Effect.map(
			x.engine.db.read([
				{ text: 'SELECT outputs FROM sys_conversation WHERE id = $1', params: [x.conv.id] }
			]),
			([r]) => r?.rows[0]?.['outputs']
		);
	it.effect(
		'reads convertible UTF-8 text without a converter and never substitutes it for parsed data',
		() =>
			Effect.gen(function* () {
				const sample = randomUUID();
				const file = {
					name: 'items.csv',
					mime: 'text/csv',
					bytes: new TextEncoder().encode(`order,qty\n${sample},75\n`)
				};
				const raw = yield* holding(randomUUID(), file);
				expect(yield* result(raw.x, 'read_file', { id: raw.id, find: sample })).toMatchObject({
					result: { total: 1, hits: [{ from: 2, text: `${sample},75` }] }
				});
				const converted = yield* holding(randomUUID(), file, {
					ingest: () => Effect.succeed(tender)
				});
				expect(
					yield* result(converted.x, 'read_file', { id: converted.id, offset: 1 })
				).toMatchObject({
					result: expect.stringContaining('Tender for site works')
				});
				const invalid = yield* holding(randomUUID(), { ...file, bytes: new Uint8Array([0, 255]) });
				expect(yield* result(invalid.x, 'read_file', { id: invalid.id })).toMatchObject({
					result: { error: expect.stringContaining('cannot parse') }
				});
			})
	);
	it.effect('repeated attachments keep their exact file identity for reads and scripts', () =>
		Effect.gen(function* () {
			const text = `observation ${randomUUID()}`;
			const { x, id } = yield* holding(`c-${randomUUID()}`, {
				name: 'observation.txt',
				mime: 'text/plain',
				bytes: new TextEncoder().encode(text)
			});
			yield* x.engine.db.write({
				text: 'UPDATE sys_conversation SET inputs = inputs || inputs WHERE id = $1',
				params: [x.conv.id]
			});
			expect(yield* result(x, 'read_file', { id, offset: 1 })).toMatchObject({
				result: expect.stringContaining(text)
			});
			expect(
				yield* result(x, 'run_js', {
					files: [{ id }],
					code: 'return new TextDecoder().decode(input.files[0].bytes);'
				})
			).toMatchObject({ result: text });
			const other = {
				id: id.slice(0, 8) + randomUUID().slice(8),
				name: 'other.txt',
				mime: 'text/plain'
			};
			yield* x.engine.db.write({
				text: 'UPDATE sys_conversation SET inputs = inputs || $2::jsonb WHERE id = $1',
				params: [x.conv.id, JSON.stringify([other])]
			});
			expect(yield* result(x, 'read_file', { id, offset: 1 })).toMatchObject({
				result: expect.stringContaining(text)
			});
			expect(yield* result(x, 'read_file', { id: id.slice(0, 8), offset: 1 })).toMatchObject({
				result: { error: expect.stringContaining(other.id) }
			});
		})
	);
	it.effect(
		'a data ingest stores data.json and its images, no HTML; read_file answers its summary',
		() =>
			Effect.gen(function* () {
				const bytes = new TextEncoder().encode(`rates ${randomUUID()}`);
				const json = {
					sheets: [
						{
							name: 'Rates',
							columns: ['Item', 'Rate'],
							rows: [
								['Labour', 42.5],
								['Plant', 80]
							],
							images: [{ name: 'image-1.png', row: 0, col: 1 }]
						}
					]
				};
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{
						name: 'rates.xlsx',
						mime: `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`,
						bytes
					},
					{
						ingest: () =>
							Effect.succeed({
								kind: 'data',
								json,
								images: [{ name: 'image-1.png', mime: 'image/png', bytes: PNG }],
								meta: { stats: { pages: null, bytes: 50, cpuMs: 2, wallMs: 3 } }
							})
					}
				);
				const answer = yield* result(x, 'read_file', { id });
				const listed = yield* outputs(x);
				const entry = Array.isArray(listed) ? listed[0] : undefined;
				const data =
					Predicate.isObject(entry) && Array.isArray(entry['files'])
						? entry['files'].find((f) => Predicate.isObject(f) && f['name'] === 'data.json')
						: undefined;
				const dataId = Predicate.isObject(data) ? String(data['id']) : '';
				expect(entry).toEqual({
					id: dataId,
					name: 'rates.xlsx (data)',
					mime: 'application/json',
					size: JSON.stringify(json).length,
					files: [
						expect.objectContaining({ name: 'images/image-1.png', mime: 'image/png' }),
						expect.objectContaining({ name: 'data.json', mime: 'application/json' })
					],
					ingest: expect.objectContaining({
						output: 'o1',
						source: id,
						status: 'ready',
						job: expect.any(String)
					})
				});
				const parsed = {
					output: 'o1',
					file: 'rates.xlsx (data)',
					sheets: [
						{
							name: 'Rates',
							columns: ['Item', 'Rate'],
							row_count: 2,
							first_rows: first(json.sheets).rows,
							images: [{ name: 'image-1.png', row: 0, col: 1 }]
						}
					],
					note: `its rows: run_js { files: [{ id: '${dataId}' }] }; input.files[0].bytes hold JSON { sheets: [{ name, columns, rows }] }; its images: read_file { id: o1, image: n }`
				};
				expect(answer).toEqual({
					result: {
						...parsed,
						about: [
							'  Rates (2 rows)',
							`  Compute from it with run_js, never retype: data.json ${dataId} — run_js { files: [{ id }] }`
						]
					}
				});
				// read_file collected the job: no steering line follows
				expect(x.jobs.take()).toEqual([]);
				expect(yield* result(x, 'read_file', { id: 'o1' })).toEqual({ result: parsed });
				expect(yield* result(x, 'read_file', { id: 'o1', find: 'Labour' })).toEqual({
					result: { error: expect.stringContaining('o1 is data, not lines: find it with run_js') }
				});
				// where a stored file prints, the summary names the call; a plan makes no files
				const { convert } = transforming(() => ({ files: [], log: '' })),
					printing = { ...x, engine: { ...x.engine, convert } },
					call = `ctx.convert.document({ file: { id: '${id}' } }, { to: 'pdf', name: 'sheet.pdf' })`;
				expect(yield* result(printing, 'read_file', { id: 'o1' })).toEqual({
					result: { ...parsed, note: expect.stringContaining(call) }
				});
				expect(yield* result({ ...printing, mode: 'plan' }, 'read_file', { id: 'o1' })).toEqual({
					result: parsed
				});
				expect(yield* result(x, 'read_file', { id: 'o1', image: 1 })).toMatchObject({
					result: { image: 'image-1.png' }
				});
				// a picture says what it shows; one in view already is not shown again
				yield* result(x, 'read_file', { id: 'o1', image: 1 });
				expect(x.files.map(({ mime, name }) => ({ mime, name }))).toEqual([
					{ mime: 'image/png', name: 'o1 image-1.png' }
				]);
				expect(
					kitLogs
						.get(x)
						?.filter((r) => r.event === 'ingest.convert' && r.conversation === x.conv.id)
						.map((r) => r.attributes)
				).toEqual([
					expect.objectContaining({ kind: 'data', cached: false, bytes: 50, cpuMs: 2, wallMs: 3 })
				]);
			})
	);
	it.effect(
		'read_file answers a short CSV with its text beside its summary, and a long one without',
		() =>
			Effect.gen(function* () {
				for (const [text, whole] of [
					['Item,Rate\nLabour,42.5\n', true],
					[`Item,Rate\n${'Labour,42.5\n'.repeat(2000)}`, false]
				] as const) {
					const { x, id } = yield* holding(
						`c-${randomUUID()}`,
						{ name: 'rates.csv', mime: 'text/csv', bytes: new TextEncoder().encode(text) },
						{
							ingest: () =>
								Effect.succeed({
									kind: 'data',
									json: {
										sheets: [{ name: 'rates', columns: ['Item', 'Rate'], rows: [['Labour', 42.5]] }]
									},
									images: [],
									meta: { stats: { pages: null, bytes: 50, cpuMs: 2, wallMs: 3 } }
								})
						}
					);
					const answer = yield* result(x, 'read_file', { id });
					expect(answer).toMatchObject({ result: { sheets: [{ name: 'rates' }] } });
					if (whole) expect(answer).toMatchObject({ result: { text } });
					else expect(answer).not.toHaveProperty('result.text');
				}
			})
	);
	it.effect('read_file({ id }) opens a standalone image attachment directly', () =>
		Effect.gen(function* () {
			const { x: imgX, id: imgId } = yield* holding(
				`c-${randomUUID()}`,
				{ name: 'shot.png', mime: 'image/png', bytes: PNG },
				{ attachments: { read: () => Effect.succeed({ mime: 'image/png', bytes: PNG }) } }
			);
			expect(yield* result(imgX, 'read_file', { id: imgId })).toEqual({
				result: { attached: '2×1 px, in view for the rest of this turn' }
			});
			expect(imgX.files[0]?.mime).toBe('image/png');
		})
	);
	it.effect(
		'read_file refuses a source path naming where source is read, and a cut call naming read_output',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({
					attachments: { read: () => Effect.die('no file is read') },
					output: (call) => Effect.succeed(call === 'call_7' ? { whole: true } : undefined)
				});
				expect(yield* result(x, 'read_file', { id: 'src/i18n/+messages.ts' })).toEqual({
					result: { error: expect.stringContaining('not workspace source') }
				});
				expect(yield* result(x, 'read_file', { id: 'src/i18n/+messages.ts' })).toEqual({
					result: { error: expect.not.stringContaining('workspace_read') }
				});
				expect(yield* result(x, 'read_file', { id: 'call_7' })).toEqual({
					result: { error: expect.stringContaining('read_output { call: "call_7" }') }
				});
				// staff with the workspace's source: the answer names the tool that reads it
				const workspace: WorkspacePort = { files: async () => [], read: async () => null };
				const staff = yield* ctx({
					workspace,
					attachments: { read: () => Effect.die('no file is read') }
				});
				expect(yield* result(staff, 'read_file', { id: 'src/i18n/+messages.ts' })).toEqual({
					result: {
						error: expect.stringContaining(
							'not workspace source: workspace_read { path } reads that.'
						)
					}
				});
				// an envoy's audience never reads source, so it is never pointed there
				const channel = yield* ctx({
					workspace,
					audience: 'channel',
					attachments: { read: () => Effect.die('no file is read') }
				});
				expect(yield* result(channel, 'read_file', { id: 'src/i18n/+messages.ts' })).toEqual({
					result: { error: expect.not.stringContaining('workspace_read') }
				});
			})
	);
	const scan = () =>
		holding(
			`c-${randomUUID()}`,
			{
				name: 'form.pdf',
				mime: 'application/pdf',
				bytes: new TextEncoder().encode(`%PDF form ${randomUUID()}`)
			},
			{
				ingest: () =>
					Effect.succeed({
						...tender,
						html: '<section data-page="1" data-read>\n<img src="image-1.png" alt="">\n<p>Plates: 15</p>\n</section>',
						images: [{ name: 'image-1.png', mime: 'image/png', bytes: PNG }]
					})
			}
		);
	it.live('a read answers its lines every time: nothing is withheld as already read', () =>
		Effect.gen(function* () {
			const { x, id } = yield* scan();
			for (let again = 0; again < 2; again++)
				for (const file of [id, 'o1'])
					expect(yield* result(x, 'read_file', { id: file, offset: 1, limit: 4 })).toMatchObject({
						result: expect.stringContaining('\n3: Plates: 15\n')
					});
		})
	);
	it.effect(
		'a large page comes whole and in enlarged parts, which make room for the next one',
		() =>
			Effect.gen(function* () {
				const page = (width: number, height: number) =>
					encodePng({ width, height, channels: 1, depth: 8, data: new Uint8Array(width * height) });
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{
						name: 'plans.pdf',
						mime: 'application/pdf',
						bytes: new TextEncoder().encode(`%PDF plans ${randomUUID()}`)
					},
					{
						ingest: () =>
							Effect.succeed({
								...tender,
								images: [
									{ name: 'image-1.png', mime: 'image/png', bytes: page(1000, 1300) },
									{ name: 'image-2.png', mime: 'image/png', bytes: page(1300, 1000) }
								]
							})
					}
				);
				yield* result(x, 'read_file', { id, offset: 1, limit: 1 });
				x.files.length = 0;
				const enlarged =
					'in view for the rest of this turn as four pictures, the whole and its three parts enlarged: read it from them';
				for (const image of [1, 2, 1])
					expect(yield* result(x, 'read_file', { id: 'o1', image })).toEqual({
						result: {
							image: `image-${image}.png`,
							attached: `${image === 1 ? '1000×1300' : '1300×1000'} px, ${enlarged}`
						}
					});
				const parts = (n: number) =>
					[1, 2, 3].map((part) => `o1 image-${n}.png, part ${part} of 3 enlarged`);
				expect(x.files.map(({ name }) => name)).toEqual([
					'o1 image-1.png',
					...parts(1),
					'o1 image-2.png',
					...parts(2)
				]);
				// each part runs across the shorter side, so a line is never cut
				expect(
					x.files.map(({ bytes }) => pixelSize(bytes)).map((at) => at && at.width > at.height)
				).toEqual([false, true, true, true, true, false, false, false]);
				// with the view full, parts go before any whole picture, and then what earlier calls opened
				const more = (n: number) => ({ mime: 'image/png', bytes: PNG, id: `more-${n}` });
				for (let n = 0; x.files.length < MODEL_FILES.count; n++) attach(x.files, more(n));
				attach(x.files, more(99));
				expect(x.files.some(({ part }) => part)).toBe(false);
				expect(x.files.map(({ name }) => name)).toContain('o1 image-1.png');
				for (const file of x.files.slice(0, 2)) file.call = 'earlier';
				for (let n = 100; x.files.length < MODEL_FILES.count; n++) attach(x.files, more(n));
				expect(attach(x.files, more(199))).toBe('shown');
				expect(x.files.map(({ name }) => name)).not.toContain('o1 image-1.png');
				expect(attach(x.files, { ...more(200), bytes: new Uint8Array(MODEL_FILES.bytes) })).toBe(
					'none'
				);
			})
	);
	it.effect(
		'parses a document inside the inline wall and answers its window; the entry is grouped; windows read it',
		() =>
			Effect.gen(function* () {
				const bytes = new TextEncoder().encode(`%PDF tender ${randomUUID()}`);
				let calls = 0;
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{ name: 'tender.pdf', mime: 'application/pdf', bytes },
					{ ingest: () => Effect.sync(() => (calls++, tender)) }
				);
				// a window inside the table reads the table whole, and none of its images
				expect(yield* result(x, 'read_file', { id, offset: 5, limit: 1 })).toEqual({
					result: [
						'9 lines · 1 images · 1 tables',
						'Map: L1–9 Cover (Pricing L3–9)',
						'Read tender.pdf (ingested) (o1), lines 4-7 of 9',
						'4: <table>',
						'5: <tr><td>Lot</td><td>Rate</td></tr>',
						'6: <tr><td>7</td><td>12.50</td></tr>',
						'7: </table>',
						'[Output truncated. Continue reading with offset: 8]'
					].join('\n')
				});
				expect(x.jobs.take()).toEqual([]);
				expect(calls).toBe(1);
				// one grouped entry: the HTML is its file; the index and images ride under it
				expect(yield* outputs(x)).toEqual([
					{
						id: expect.any(String),
						name: 'tender.pdf (ingested)',
						mime: 'text/html',
						size: HTML.length,
						files: [
							expect.objectContaining({ name: 'tender.html', mime: 'text/html' }),
							expect.objectContaining({ name: 'images/image-1.png', mime: 'image/png' }),
							expect.objectContaining({ name: 'index.json', mime: 'application/json' })
						],
						ingest: expect.objectContaining({
							output: 'o1',
							source: id,
							status: 'ready',
							job: expect.any(String),
							lines: 9
						})
					}
				]);
				expect(
					kitLogs
						.get(x)
						?.filter((r) => r.event === 'ingest.convert' && r.conversation === x.conv.id)
				).toEqual([
					expect.objectContaining({
						turn: 't1',
						attributes: expect.objectContaining({
							kind: 'document',
							cached: false,
							pages: 2,
							bytes: 100,
							cpuMs: 40,
							wallMs: 90
						})
					})
				]);
				expect(x.files).toEqual([]);
				expect(yield* result(x, 'read_file', { id: 'o1', offset: 4, limit: 4 })).toMatchObject({
					result: expect.stringContaining('\n4: <table>\n')
				});
				expect(yield* result(x, 'read_file', { id, offset: 8 })).toEqual({
					result: [
						'Read tender.pdf (ingested) (o1), lines 8-9 of 9',
						'8: <p><img src="image-1.png" alt="site plan"></p>',
						'9: End',
						'image-1.png: 2×1 px, in view for the rest of this turn'
					].join('\n')
				});
				expect(x.files.map((f) => f.mime)).toEqual(['image/png']);
				expect(yield* result(x, 'read_file', { id: 'o1', find: '12.50' })).toMatchObject({
					result: {
						total: 1,
						hits: [{ from: 4, to: 7, text: '<tr><td>7</td><td>12.50</td></tr>' }]
					}
				});
				expect(yield* result(x, 'read_file', { id: 'o1', image: 1 })).toMatchObject({
					result: { image: 'image-1.png' }
				});
				// the same file again is the same output
				expect(yield* result(x, 'read_file', { id })).toMatchObject({
					result: expect.stringContaining('(o1), lines 1-9 of 9')
				});
				expect(calls).toBe(1);
			})
	);
	it.live('past the inline wall the parse is a job, and its end steers the next step once', () =>
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{
					name: 'tender.pdf',
					mime: 'application/pdf',
					bytes: new TextEncoder().encode(`%PDF tender ${randomUUID()}`)
				},
				{ inlineMs: 1, ingest: () => Effect.as(Deferred.await(gate), tender) }
			);
			expect(yield* result(x, 'read_file', { id })).toMatchObject({
				result: {
					reading: 'tender.pdf',
					job: expect.any(String),
					note: expect.stringContaining('wait { jobs:')
				}
			});
			const j = first(x.jobs.pending()).job;
			yield* Deferred.succeed(gate, undefined);
			expect(yield* x.jobs.settled(10_000)).toBe(true);
			expect(x.jobs.take().map((line) => line.text)).toEqual([
				[
					`[job ${j} done] ingest of tender.pdf: read_file { id: o1 } "tender.pdf (ingested)"`,
					'  9 lines · 1 images · 1 tables',
					'  Map: L1–9 Cover (Pricing L3–9)'
				].join('\n')
			]);
			expect(x.jobs.take()).toEqual([]);
		})
	);
	it.effect('reuses exact uploads across conversations and keeps renamed documents distinct', () =>
		Effect.gen(function* () {
			const bytes = new TextEncoder().encode(`%PDF shared ${randomUUID()}`);
			let calls = 0;
			const scanned = {
				...tender,
				html: tender.html + '\n<section data-page="2">\n<p>No text on this page.</p>\n</section>'
			};
			const read = (name: string) =>
				Effect.gen(function* () {
					const { x, id } = yield* holding(
						randomUUID(),
						{ name, mime: 'application/pdf', bytes },
						{
							ingest: (file) =>
								Effect.sync(() => {
									calls++;
									return { ...scanned, html: scanned.html.replace('Cover', file.name) };
								})
						}
					);
					const answer = yield* result(x, 'read_file', { id, offset: 1, limit: 2 });
					expect(answer).toMatchObject({ result: expect.stringContaining('no text on pages 2') });
					expect(answer).toMatchObject({
						result: expect.stringContaining(
							`(o1), lines 1-2 of 12\n1: <h1>${name}</h1>\n2: Tender for site works`
						)
					});
					expect(yield* outputs(x)).toMatchObject([
						{
							ingest: { source: id, status: 'ready' },
							files: expect.arrayContaining([
								expect.objectContaining({ name: name.replace('.pdf', '.html') })
							])
						}
					]);
					return x;
				});
			yield* read('a.pdf');
			const other = yield* read('a.pdf');
			expect(calls).toBe(1);
			expect(
				kitLogs
					.get(other)
					?.filter((r) => r.event === 'ingest.convert' && r.conversation === other.conv.id)
					.map((r) => r.attributes)
			).toEqual([expect.objectContaining({ cached: true })]);
			yield* read('b.pdf');
			yield* read('b.pdf');
			expect(calls).toBe(2);
		})
	);
	it.effect(
		'a password read is kept under its password: a reader without it converts again, one with it reuses it',
		() =>
			Effect.gen(function* () {
				const bytes = new TextEncoder().encode(`%PDF locked ${randomUUID()}`);
				const asked: (string | undefined)[] = [];
				const port = {
					ingest: (_: unknown, read?: { readonly password?: string }) =>
						Effect.sync(() => (asked.push(read?.password), tender))
				};
				const read = (password?: string) =>
					Effect.gen(function* () {
						const { x, id } = yield* holding(
							`c-${randomUUID()}`,
							{ name: 'locked.pdf', mime: 'application/pdf', bytes },
							port
						);
						return yield* result(x, 'read_file', {
							id,
							...(password === undefined ? {} : { password })
						});
					});
				expect(yield* read('pw')).toMatchObject({ result: expect.stringContaining('(o1)') });
				yield* read();
				yield* read('pw');
				expect(asked).toEqual(['pw', undefined]);
			})
	);
	it.live('a failed job says so once; reading it while it runs says it is still ingesting', () =>
		Effect.gen(function* () {
			const gate = yield* Deferred.make<void>();
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{ name: 'bad.pdf', mime: 'application/pdf', bytes: new TextEncoder().encode(randomUUID()) },
				{
					inlineMs: 1,
					ingest: () =>
						Deferred.await(gate).pipe(
							Effect.andThen(
								Effect.fail(
									new FacilityFailure({ kind: 'upstream', message: 'the PDF is encrypted' })
								)
							)
						)
				}
			);
			expect(yield* result(x, 'read_file', { id })).toMatchObject({
				result: { reading: 'bad.pdf', job: expect.any(String) }
			});
			const j = first(x.jobs.pending()).job;
			expect(yield* result(x, 'read_file', { id: 'o1' })).toEqual({
				result: { note: expect.stringContaining('Still being read: wait { jobs:') }
			});
			yield* Deferred.succeed(gate, undefined);
			yield* x.jobs.settled(10_000);
			expect(x.jobs.take().map((line) => line.text)).toEqual([
				`[job ${j} failed] reading bad.pdf: the PDF is encrypted`
			]);
		})
	);
	it.effect('a read a restart cut short starts over, and never stays reading', () =>
		Effect.gen(function* () {
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{
					name: 'long.pdf',
					mime: 'application/pdf',
					bytes: new TextEncoder().encode(randomUUID())
				},
				{
					ingest: () =>
						Effect.succeed({
							kind: 'document',
							html: '<p>Back again</p>',
							images: [],
							meta: { stats: { pages: 1, bytes: 1, cpuMs: 1, wallMs: 1 } }
						})
				}
			);
			// what the generation before this one left behind: an entry with no job running it
			yield* x.engine.db.write({
				text: 'UPDATE sys_conversation SET outputs = $2::jsonb WHERE id = $1',
				params: [
					x.conv.id,
					JSON.stringify([
						{
							name: 'long.pdf (ingested)',
							mime: 'text/html',
							ingest: { output: 'o1', source: id, sha256: 'a', status: 'ingesting', job: 'gone' }
						}
					])
				]
			});
			expect(yield* result(x, 'read_file', { id })).toMatchObject({
				result: expect.stringContaining('\n1: Back again')
			});
		})
	);
	it.effect('a failed parse answers why, inline and when its output is read again', () =>
		Effect.gen(function* () {
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{ name: 'bad.pdf', mime: 'application/pdf', bytes: new TextEncoder().encode(randomUUID()) },
				{
					ingest: () =>
						Effect.fail(new FacilityFailure({ kind: 'upstream', message: 'the PDF is encrypted' }))
				}
			);
			expect(yield* result(x, 'read_file', { id })).toMatchObject({
				result: { error: expect.stringContaining('the PDF is encrypted') }
			});
			expect(yield* result(x, 'read_file', { id: 'o1' })).toMatchObject({
				result: { error: expect.stringContaining('the PDF is encrypted') }
			});
		})
	);
	it.effect('a recording without words says so: an empty transcript reads as silence', () =>
		Effect.gen(function* () {
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{ name: 'hum.mp3', mime: 'audio/mpeg', bytes: new TextEncoder().encode(randomUUID()) },
				{
					ingest: () =>
						Effect.succeed({
							kind: 'document',
							html: '',
							images: [],
							meta: { stats: { pages: null, bytes: 36, cpuMs: 0, wallMs: 900 } }
						})
				}
			);
			expect(yield* result(x, 'read_file', { id })).toMatchObject({
				result: expect.stringMatching(/^No words were heard in it/)
			});
		})
	);
	it.effect(
		"audio is Convert's speaker sections, its transcript derived, its model calls an ai.call observation",
		() =>
			Effect.gen(function* () {
				const html = [
					'<section data-speaker="S1" data-start="1" data-end="3"><time>00:00:01</time> Pour on Friday?</section>',
					'<section data-speaker="S2" data-start="4" data-end="65"><time>00:00:04</time> Agreed.</section>'
				].join('\n');
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{
						name: 'site-meeting.m4a',
						mime: 'audio/mp4',
						bytes: new TextEncoder().encode(randomUUID())
					},
					{
						ingest: () =>
							Effect.succeed({
								kind: 'document',
								html,
								images: [],
								meta: {
									usage: {
										calls: ['gen-1'],
										model: 'gemini-x',
										input: 900,
										output: 40,
										cost: 0.002
									},
									stats: { pages: null, bytes: 36, cpuMs: 0, wallMs: 900 }
								}
							})
					}
				);
				const answer = yield* result(x, 'read_file', { id });
				const said =
					'result' in answer && typeof answer.result === 'string' ? answer.result.split('\n') : [];
				expect(said.slice(0, 2)).toEqual([
					'00:01:05 · 2 speakers · 2 lines',
					'Map: L1–1 S1 00:00:01 · L2–2 S2 00:00:04'
				]);
				expect(said[2]).toMatch(/^Typed JSON for run_js .*: transcript\.json \S+ — run_js/);
				expect(said.slice(3)).toEqual([
					'Read site-meeting.m4a (transcript) (o1), lines 1-2 of 2',
					...html.split('\n').map((l, i) => `${i + 1}: ${l}`)
				]);
				const listed = yield* outputs(x);
				const entry = Array.isArray(listed) ? listed[0] : undefined;
				const stored =
					Predicate.isObject(entry) && Array.isArray(entry['files'])
						? entry['files'].find((f) => Predicate.isObject(f) && f['name'] === 'transcript.json')
						: undefined;
				const [read] = yield* x.engine.db.read([
					{
						text: 'SELECT key, size FROM sys_file WHERE id = $1',
						params: [Predicate.isObject(stored) ? String(stored['id']) : '']
					}
				]);
				const key = read?.rows[0]?.['key'],
					size = read?.rows[0]?.['size'];
				if (typeof key !== 'string' || typeof size !== 'number')
					throw new Error('no transcript.json');
				expect(
					JSON.parse(new TextDecoder().decode(yield* required(x.engine.files).get(key, size)))
				).toEqual({
					duration_ms: 65_000,
					speakers: ['S1', 'S2'],
					segments: [
						{ speaker: 'S1', start: 1, end: 3, text: 'Pour on Friday?' },
						{ speaker: 'S2', start: 4, end: 65, text: 'Agreed.' }
					]
				});
				expect(
					kitLogs.get(x)?.find((r) => r.event === 'ai.call' && r.conversation === x.conv.id)
				).toMatchObject({
					turn: 't1',
					attributes: {
						calls: ['gen-1'],
						model: 'gemini-x',
						cost: 0.002,
						facility: 'convert.ingest',
						settlement: 'pending'
					}
				});
			})
	);
	it.effect('no parser, and no converter, are immediate answers', () =>
		Effect.gen(function* () {
			const video = yield* holding(`c-${randomUUID()}`, {
				name: 'site.mp4',
				mime: 'video/mp4',
				bytes: new Uint8Array([1])
			});
			// what happened, and nothing about which other tool to reach for
			expect(yield* result(video.x, 'read_file', { id: video.id, offset: 1 })).toEqual({
				result: { error: 'site.mp4 (video/mp4, 1 bytes): binary; no parser for this format.' }
			});
			const pdf = yield* holding(`c-${randomUUID()}`, {
				name: 'a.pdf',
				mime: 'application/pdf',
				bytes: new Uint8Array([2])
			});
			expect(yield* result(pdf.x, 'read_file', { id: pdf.id })).toEqual({
				result: { error: 'This host cannot parse files.' }
			});
			expect(yield* result(pdf.x, 'read_file', { id: pdf.id, offset: 1 })).toEqual({
				result: { error: 'This host cannot parse files.' }
			});
		})
	);
	it.effect(
		'an archive lists its files; path reads one through the same ingest, under its own cache entry',
		() =>
			Effect.gen(function* () {
				const asked: (string | undefined)[] = [];
				const doc = (html: string): Ingested => ({
					kind: 'document',
					html,
					images: [],
					meta: { stats: { pages: null, bytes: 1, cpuMs: 1, wallMs: 1 } }
				});
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{
						name: 'repo.zip',
						mime: 'application/zip',
						bytes: new TextEncoder().encode(`PK ${randomUUID()}`)
					},
					{
						ingest: (_, read) =>
							Effect.sync(() => {
								asked.push(read?.entry);
								return read?.entry === undefined
									? doc('<pre>\nrepo/src/app.ts  19 bytes\nrepo/README.md  12 bytes\n</pre>')
									: doc('<pre>\nif (a &lt; b) {}\n</pre>');
							})
					}
				);
				expect(yield* result(x, 'read_file', { id })).toMatchObject({
					result: expect.stringContaining(
						'\n1: repo/src/app.ts  19 bytes\n2: repo/README.md  12 bytes'
					)
				});
				const entry =
					'Read repo.zip/repo/src/app.ts (ingested) (o2), lines 1-1 of 1\n1: if (a < b) {}';
				expect(yield* result(x, 'read_file', { id, path: 'repo/src/app.ts' })).toMatchObject({
					result: expect.stringContaining(entry)
				});
				// the listing's output names the same archive; a read already made is read again, not converted
				expect(yield* result(x, 'read_file', { id: 'o1', path: '/repo/src/app.ts' })).toEqual({
					result: entry
				});
				expect(asked).toEqual([undefined, 'repo/src/app.ts']);
				const text = yield* holding(`c-${randomUUID()}`, {
					name: 'main.rs',
					mime: 'application/octet-stream',
					bytes: new TextEncoder().encode('fn main() {}')
				});
				// a type no reader knows is read as the text it is
				expect(yield* result(text.x, 'read_file', { id: text.id })).toMatchObject({
					result: expect.stringContaining('\n1: fn main() {}')
				});
				expect(yield* result(text.x, 'read_file', { id: text.id, path: 'a' })).toEqual({
					result: {
						error: 'main.rs is not an archive: path names a file inside a zip, tar or tar.gz.'
					}
				});
			})
	);
	it.live(
		'ten first reads of one entry at once convert it once, across conversations; the listing once',
		() =>
			Effect.gen(function* () {
				const asked: (string | undefined)[] = [];
				const bytes = new TextEncoder().encode(`PK ${randomUUID()}`);
				const doc = (html: string): Ingested => ({
					kind: 'document',
					html,
					images: [],
					meta: { stats: { pages: null, bytes: 1, cpuMs: 1, wallMs: 1 } }
				});
				const port = {
					ingest: (_: unknown, read?: { readonly entry?: string }) =>
						Effect.sleep(20).pipe(
							Effect.as(
								read?.entry === undefined
									? doc('<pre>\nsrc/a.ts  5 bytes\n</pre>')
									: doc('<pre>\nlet a\n</pre>')
							),
							Effect.tap(() => Effect.sync(() => asked.push(read?.entry)))
						)
				};
				const readers = yield* Effect.forEach(Array.from({ length: 10 }), () =>
					holding(`c-${randomUUID()}`, { name: 'repo.zip', mime: 'application/zip', bytes }, port)
				);
				const answers = yield* Effect.forEach(
					readers,
					({ x, id }) => result(x, 'read_file', { id, path: 'src/a.ts' }),
					{
						concurrency: 'unbounded'
					}
				);
				expect(
					answers.every(
						(answer) =>
							'result' in answer &&
							typeof answer.result === 'string' &&
							answer.result.includes('1: let a')
					)
				).toBe(true);
				yield* Effect.forEach(readers, ({ x, id }) => result(x, 'read_file', { id }), {
					concurrency: 'unbounded'
				});
				expect(asked).toEqual(['src/a.ts', undefined]);
			})
	);
	it.live(
		'run_js hands the named files over as input.files, one typed shape; a wrong read throws naming it',
		() =>
			Effect.gen(function* () {
				const { x, id } = yield* holding(`c-${randomUUID()}`, {
					name: 'notes.txt',
					mime: 'text/plain',
					bytes: new TextEncoder().encode('hello')
				});
				const run = (code: string) => result(x, 'run_js', { files: [{ id }], code });
				expect(
					yield* run(
						'const [f] = input.files; return [f.id, f.name, f.type, f.size, new TextDecoder().decode(f.bytes), f.bytes instanceof Uint8Array];'
					)
				).toEqual({ result: JSON.stringify([id, 'notes.txt', 'text/plain', 5, 'hello', true]) });
				expect(yield* run('return input.files[0].data;')).toEqual({
					result: {
						error: expect.stringContaining(
							"TypeError: input.files[0] has no 'data': each file is { id, name, type, size, bytes: Uint8Array }"
						)
					}
				});
				expect(yield* run("return input.files['notes.txt'].bytes;")).toEqual({
					result: {
						error: expect.stringContaining(
							"TypeError: input.files has no 'notes.txt': it is an array of 1 { id, name, type, size, bytes: Uint8Array }"
						)
					}
				});
			})
	);
	it.effect('a file with no parser says so when read whole, never that read_file parses it', () =>
		Effect.gen(function* () {
			const video = yield* holding(`c-${randomUUID()}`, {
				name: 'site.mp4',
				mime: 'video/mp4',
				bytes: new Uint8Array([1])
			});
			const { db, files, images } = video.x.engine;
			if (files === undefined || images === undefined) throw new Error('the kit stores files');
			video.x.attachments = file_attachments(db, files, images);
			expect(yield* result(video.x, 'read_file', { id: video.id })).toEqual({
				result: { error: 'site.mp4 (video/mp4, 1 bytes): binary; no parser for this format.' }
			});
			// a host whose converter runs ffmpeg shows its frames over its length, each with its time
			const asked: (readonly string[])[] = [];
			let length = '00:00:30.00';
			Object.assign(
				video.x.engine,
				transforming((_, how) => {
					const args = 'ffmpeg' in how ? how.ffmpeg : [];
					asked.push(args);
					return args.length > 2
						? { files: [{ name: 'frames.jpg', bytes: PNG }], log: '' }
						: {
								files: [],
								log: `  Duration: ${length}, start: 0\n  Stream #0:0: Video: h264\n  encoder: x`
							};
				})
			);
			expect(yield* result(video.x, 'read_file', { id: video.id })).toMatchObject({
				result: {
					attached: expect.stringMatching(
						/in view.*: 12 frames in reading order, one every 2\.5 s/
					),
					lines: ['Duration: 00:00:30.00, start: 0', 'Stream #0:0: Video: h264'],
					note: expect.stringContaining('-ss and -t before -i')
				}
			});
			expect(asked[1]?.join(' ')).toContain('fps=12/30:round=up');
			expect(video.x.files.map(({ name }) => name)).toEqual(['site.mp4, 12 frames']);
			// an hour is not decoded whole
			length = '01:00:00.00';
			yield* result(video.x, 'read_file', { id: video.id });
			expect(asked.at(-1)?.slice(0, 2)).toEqual(['-skip_frame', 'nokey']);
		})
	);
	it.effect('a text attachment past its window says how to read on by line offset', () =>
		Effect.gen(function* () {
			const text = 'a line of the log\n'.repeat(5_000);
			const log = yield* holding(`c-${randomUUID()}`, {
				name: 'run.log',
				mime: 'text/plain',
				bytes: new TextEncoder().encode(text)
			});
			const { db, files, images } = log.x.engine;
			if (files === undefined || images === undefined) throw new Error('the kit stores files');
			expect(
				yield* file_attachments(db, files, images).read({ id: log.id, name: 'run.log' })
			).toMatchObject({
				name: 'run.log',
				truncated: `only the first ${64 * 1024} of ${text.length} characters are shown; read_file { id: '${log.id}', offset: <line> } reads on by line`
			});
			// a drawing is read as it is written
			const drawing = yield* holding(`c-${randomUUID()}`, {
				name: 'plan.svg',
				mime: 'image/svg+xml',
				bytes: new TextEncoder().encode('<svg><text>Jul</text></svg>')
			});
			expect(
				yield* file_attachments(drawing.x.engine.db, files, images).read({
					id: drawing.id,
					name: 'plan.svg'
				})
			).toMatchObject({ text: '<svg><text>Jul</text></svg>' });
		})
	);
});
describe('native automation and sync controls', () => {
	it.effect(
		'identifies an automation request by actor, conversation, turn and call, never by equal inputs',
		() =>
			Effect.gen(function* () {
				const started: Parameters<AgentEngine['calls']['start']>[0][] = [];
				const engine: EngineOverrides = {
					manifest: {
						...manifest,
						automations: { tidy: { description: '', policies: ['staff'] } }
					},
					db: {
						read: () =>
							Effect.succeed([{ rows: [{ id: 'another-members-active-run' }], affected: 0 }])
					},
					calls: {
						start: (request) =>
							Effect.sync(() => {
								started.push(request);
								return { kind: 'committed', output: null, records: [] };
							})
					}
				};
				const x = yield* ctx(
					{
						inApp: false,
						authority: { ...member({ id: 'ann', admin: true }), automations: ['tidy'] }
					},
					engine
				);
				const c = yield* catalogue(x);
				const input = { automation: 'tidy', input: {} };
				yield* c.run('run', input, 'request-one');
				yield* c.run('run', input, 'request-one');
				yield* c.run('run', input, 'request-two');
				const other = yield* ctx(
					{
						inApp: false,
						authority: { ...member({ id: 'bea', admin: true }), automations: ['tidy'] }
					},
					engine
				);
				yield* (yield* catalogue(other)).run('run', input, 'request-one');
				yield* (yield* catalogue({ ...x, turn: 'next-turn' })).run('run', input, 'request-one');
				yield* (yield* catalogue({ ...x, conv: { ...x.conv, id: 'another-conversation' } })).run(
					'run',
					input,
					'request-one'
				);
				expect(started).toHaveLength(6);
				const ids = started.map((request) => first(request.runs).id);
				expect(ids[0]).toBe(ids[1]);
				expect(new Set(ids).size).toBe(5);
			})
	);
	it.effect(
		"starts authored automations through run and file syncs through sync; an outside system's refresh too",
		() =>
			Effect.gen(function* () {
				const started: Parameters<AgentEngine['calls']['start']>[0][] = [];
				const synced: Parameters<AgentEngine['calls']['sync_control']>[0][] = [];
				const m: EngineManifest = {
					...manifest,
					policies: {},
					exposures: {
						tasks: {
							queries: { default: { tasks: { fields: 'all' } } },
							syncs: {
								sheet: { with: 'file', parser: ['json'], schema: { a: { kind: 'int' } } },
								erp: { with: 'erp', read: true }
							}
						}
					},
					integrations: {
						erp: {
							description: 'An ERP',
							driver: 'http',
							http: { base_url: 'https://erp.example' }
						}
					},
					automations: {
						tidy: {
							description: '',
							policies: ['staff'],
							input: { day: { kind: 'date', optional: true } }
						}
					}
				};
				const calls: Partial<AgentEngine['calls']> = {
					start: (request) =>
						Effect.sync(() => {
							started.push(request);
							return { kind: 'committed', output: { kind: 'queued' }, records: [] };
						}),
					sync_control: (request) =>
						Effect.sync(() => {
							synced.push(request);
							return { kind: 'committed', output: { kind: 'queued' }, records: [] };
						})
				};
				let active: string | null = null;
				const db: Partial<RawDb> = {
					read: () =>
						Effect.sync(() => [{ rows: active === null ? [] : [{ id: active }], affected: 0 }])
				};
				const authority = { ...member({ admin: true }), automations: ['tidy'] };
				const x = yield* ctx({ authority, inApp: false }, { manifest: m, calls, db });
				expect(describeWorkspace(m, authority, declared(m, authority))).toContain(
					'ctx.run("tidy", { day?: string | null })'
				);
				expect(
					yield* result(x, 'run', { automation: 'tidy', input: { day: '2026-09-01' } })
				).toMatchObject({
					result: { kind: 'committed', output: { automation: 'tidy', ids: [expect.any(String)] } }
				});
				// a list of inputs is one run each
				expect(
					yield* result(x, 'run', {
						automation: 'tidy',
						input: [{ day: '2026-09-02' }, { day: '2026-09-03' }]
					})
				).toMatchObject({ result: { output: { ids: [expect.any(String), expect.any(String)] } } });
				expect(started).toMatchObject([
					{ automation: 'tidy', runs: [{ input: { day: '2026-09-01' } }] },
					{
						automation: 'tidy',
						runs: [{ input: { day: '2026-09-02' } }, { input: { day: '2026-09-03' } }]
					}
				]);
				for (const automation of ['purge', 'tasks.sync.sheet', 'tasks.sync.erp'])
					expect(yield* result(x, 'run', { automation, input: {} })).toEqual({
						result: { error: `You may not run '${automation}'. Yours: tidy` }
					});
				for (const input of [
					{ mode: 'import', file: 'f1' },
					{ mode: 'export', to: 'json' },
					{ mode: 'template' }
				])
					yield* result(x, 'sync', { model: 'tasks', sync: 'sheet', input });
				expect(yield* result(x, 'sync', { model: 'tasks', sync: 'erp', input: {} })).toMatchObject({
					result: { kind: 'committed', output: { automation: 'tasks.sync.erp' } }
				});
				expect(yield* result(x, 'sync', { model: 'tasks', sync: 'crm', input: {} })).toEqual({
					result: { error: 'You may not run tasks.crm. Your syncs: tasks.sheet, tasks.erp' }
				});
				expect(synced.map(({ model, sync, input }) => ({ model, sync, input }))).toEqual([
					{ model: 'tasks', sync: 'sheet', input: { mode: 'import', file: 'f1' } },
					{ model: 'tasks', sync: 'sheet', input: { mode: 'export', to: 'json' } },
					{ model: 'tasks', sync: 'sheet', input: { mode: 'template' } },
					{ model: 'tasks', sync: 'erp', input: {} }
				]);
				// the catalogue lists the file sync with its modes, and the remote one as a refresh
				const index = (yield* catalogue(x)).index;
				expect(index['sync:tasks.sheet']).toBe(
					'ctx.sync_control("tasks", "sheet", { mode, … }) — import | template | export'
				);
				expect(index['sync:tasks.erp']).toBe('ctx.sync_control("tasks", "erp", {}) — refresh');
				active = 'run-1';
				expect(
					yield* result(x, 'run', { automation: 'tidy', input: { day: '2026-09-01' } })
				).toMatchObject({ result: { kind: 'committed' } });
				expect(started).toHaveLength(3);
				expect(started[0]?.runs).toEqual(started[2]?.runs);
			})
	);
});
describe('wait', () => {
	it.effect('keeps a queued run pending and follows its eventual result', () =>
		Effect.gen(function* () {
			let state = 'queued';
			const read = yield* Deferred.make<void>();
			const runEnds = yield* PubSub.unbounded<readonly string[]>();
			const x = yield* ctx(
				{},
				{
					runEnds,
					db: {
						read: (statements) =>
							Effect.gen(function* () {
								yield* Deferred.succeed(read, undefined);
								// the run scheduled no runs of its own
								if (first(statements).text.includes('WITH RECURSIVE tree'))
									return [{ affected: 0, rows: [] }];
								return [
									{
										affected: 0,
										rows: [
											{
												id: 'suspended-run',
												automation: 'tidy',
												cause: 'start',
												state,
												due_at: '2026-11-16T00:00:00Z',
												alive_at: null,
												finished_at: null,
												progress: null,
												output: state === 'succeeded' ? { completed: true } : null,
												error: null,
												attempts: 1,
												results: [],
												input: {},
												actor: 'member:ann',
												starter: null,
												trigger: null,
												trigger_name: null
											}
										]
									}
								];
							})
					}
				}
			);
			yield* runJob(x.jobs, x.engine, x.authority, 'automation.tidy', ['suspended-run']);
			yield* Deferred.await(read);
			yield* TestClock.adjust(1);
			expect(x.jobs.pending()).toEqual([expect.objectContaining({ done: false })]);
			state = 'succeeded';
			yield* PubSub.publish(runEnds, ['suspended-run']);
			expect(yield* x.jobs.wait(['suspended-run'], 1000)).toMatchObject({
				result: { status: 'succeeded', result: { completed: true } }
			});
		})
	);
	it.effect(
		'a run end past the transcript bound names ctx.runs.list, where the run is read whole',
		() =>
			Effect.gen(function* () {
				const runEnds = yield* PubSub.unbounded<readonly string[]>();
				const x = yield* ctx(
					{},
					{
						runEnds,
						db: {
							read: (statements) =>
								Effect.succeed(
									first(statements).text.includes('WITH RECURSIVE tree')
										? [{ affected: 0, rows: [] }]
										: [
												{
													affected: 0,
													rows: [
														{
															id: 'long-run',
															automation: 'tidy',
															cause: 'start',
															state: 'succeeded',
															due_at: '2026-11-16T00:00:00Z',
															alive_at: null,
															finished_at: null,
															progress: null,
															output: { report: 'x'.repeat(RESULT_BYTES) },
															error: null,
															attempts: 1,
															results: [],
															input: {},
															actor: 'member:ann',
															starter: null,
															trigger: null,
															trigger_name: null
														}
													]
												}
											]
								)
						}
					}
				);
				yield* runJob(x.jobs, x.engine, x.authority, 'automation.tidy', ['long-run']);
				expect(yield* x.jobs.settled(10_000)).toBe(true);
				const [line] = x.jobs.take();
				expect(line?.text).toContain(
					'Read the run whole with ctx.runs.list({ where: { id: { eq: "long-run" } } }) in run_js.'
				);
				expect(line?.meta).toEqual({ tag: 'note' });
			})
	);
	it.effect(
		'follows an automation run act started until it ends, and says when there is no such run',
		() =>
			Effect.gen(function* () {
				let state = 'running';
				const read = yield* Deferred.make<void>();
				const db: Partial<RawDb> = {
					read: (statements) =>
						Effect.gen(function* () {
							const parameter = first(statements).params[0];
							if (typeof parameter !== 'string')
								return yield* Effect.fail(
									new DbError({ message: 'malformed array literal', sqlstate: '22P02' })
								);
							const ids = yield* Schema.decodeUnknownEffect(
								Schema.fromJsonString(Schema.Array(Schema.String))
							)(parameter).pipe(
								Effect.mapError(
									(error) => new DbError({ message: error.message, sqlstate: '22P02' })
								)
							);
							yield* Deferred.succeed(read, undefined);
							return [
								{
									affected: 0,
									rows: ids.includes('run-1')
										? [
												{
													id: 'run-1',
													automation: 'tidy',
													cause: 'start',
													state,
													due_at: 'd',
													alive_at: 's',
													finished_at: null,
													progress: null,
													output: state === 'succeeded' ? { ok: true } : null,
													error: null,
													attempts: 1,
													results: [],
													input: {},
													actor: null,
													starter: null,
													trigger: null,
													trigger_name: null
												}
											]
										: []
								}
							];
						})
				};
				const x = yield* ctx({}, { db });
				const still = yield* Effect.forkChild(result(x, 'wait', { jobs: ['run-1'], seconds: 1 }));
				yield* TestClock.adjust('1 second');
				expect(yield* Fiber.join(still)).toMatchObject({
					result: {
						settled: null,
						running: [{ id: 'run-1', status: 'running', alive_at: 's' }],
						note: expect.stringContaining('end the turn rather than wait again')
					}
				});
				const waiting = yield* Effect.forkChild(
					result(x, 'wait', { jobs: ['run-1'], seconds: 10 })
				);
				yield* Deferred.await(read);
				state = 'succeeded';
				yield* TestClock.adjust('3 seconds');
				expect(yield* Fiber.join(waiting)).toMatchObject({
					result: { settled: { id: 'run-1', status: 'succeeded', result: { ok: true } } }
				});
				expect(yield* result(x, 'wait', { jobs: ['nope'] })).toEqual({
					result: { error: 'No job or automation run nope.' }
				});
			})
	);
	it.effect('gives way to new input: the jobs keep running and the step ends', () =>
		Effect.gen(function* () {
			const x = yield* ctx({ heard: Effect.void });
			const job = yield* x.jobs.add('slow', Effect.never);
			expect(yield* result(x, 'wait', { jobs: [job], seconds: 120 })).toMatchObject({
				result: {
					settled: null,
					pending: [{ job, done: false }],
					note: expect.stringContaining('New input arrived')
				}
			});
		})
	);
	it.effect('surfaces a failed background operation and preserves its job identity', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const job = yield* x.jobs.add(
				'workspace_diagnose',
				Effect.succeed({ error: 'check timed out' })
			);
			expect(yield* result(x, 'wait', { jobs: [job] })).toMatchObject({
				result: { error: 'check timed out', settled: { job, result: { error: 'check timed out' } } }
			});
		})
	);
	it.effect('says there is nothing to wait for instead of answering as if the time passed', () =>
		Effect.gen(function* () {
			const x = yield* ctx(),
				started = yield* Clock.currentTimeMillis;
			expect(yield* result(x, 'wait', { seconds: 30 })).toMatchObject({
				result: {
					settled: null,
					pending: [],
					waited: 0,
					note: expect.stringContaining('pass its run id')
				}
			});
			expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(1_000);
		})
	);
});
describe('convert', () => {
	const saved = (answer: ToolAnswer) =>
		Schema.decodeUnknownSync(Schema.Struct({ result: Schema.fromJsonString(Schema.Json) }))(answer)
			.result;
	it.live('converts the markdown it is given and stores the file for the person', () =>
		Effect.gen(function* () {
			const asked: string[] = [];
			const x = yield* ctx(
				{},
				{
					convert: {
						targets: ['pdf', 'pptx'],
						convert: (source, to) =>
							Effect.sync(() => {
								asked.push(`${to}:${'markdown' in source ? source.markdown : ''}`);
								return new Uint8Array([37, 80, 68, 70]);
							})
					}
				}
			);
			expect(
				saved(
					yield* called(
						x,
						"await ctx.convert.document({ markdown: '# Hi' }, { to: 'pdf', name: 'Report.pdf' })"
					)
				)
			).toMatchObject({ name: 'Report.pdf', mime: 'application/pdf', size: 4 });
			expect(asked).toEqual(['pdf:# Hi']);
		})
	);
	it.live('prints a stored Office file to PDF by its id, and nothing the caller cannot read', () =>
		Effect.gen(function* () {
			const asked: string[] = [];
			const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				{ name: 'Quote.docx', mime, bytes: new Uint8Array([80, 75, 3, 4]) },
				{},
				transforming((files, how) => {
					asked.push(JSON.stringify([files.map(({ name }) => name), how]));
					return {
						files: [{ name: 'Quote.pdf', bytes: new Uint8Array([37, 80, 68, 70, 45]) }],
						log: ''
					};
				})
			);
			const print = (source: Json, to = 'pdf') =>
				called(
					x,
					`await ctx.convert.document(${JSON.stringify(source)}, { to: '${to}', name: 'Quote v2.pdf' })`
				);
			expect(saved(yield* print({ file: { id } }))).toMatchObject({
				name: 'Quote v2.pdf',
				mime: 'application/pdf',
				size: 5
			});
			expect(asked).toEqual(['[["Quote.docx"],{"to":"pdf"}]']);
			for (const [answer, why] of [
				[yield* print({ file: { id } }, 'docx'), 'pdf'],
				[yield* print({ file: { id: randomUUID() } }), 'No file you can read']
			] as const)
				expect(answer).toMatchObject({ result: { error: expect.stringContaining(why) } });
			expect(asked).toHaveLength(1);
		})
	);
});
describe('ffmpeg', () => {
	const photo = {
		name: 'site.png',
		mime: 'image/png',
		bytes: encodePng({ width: 4, height: 4, channels: 1, depth: 8, data: new Uint8Array(16) })
	};
	/** The calls of one step: the message that made them. */
	const step = (message: string) =>
		Effect.provideService(CallOrigin, { turn: 't', message, made: [] });
	it.effect('what it writes comes into view, or is saved where asked; sound always is', () =>
		Effect.gen(function* () {
			const asked: Json[] = [];
			let written: { name: string; bytes: Uint8Array }[] = [{ name: 'top.png', bytes: PNG }];
			const { x, id } = yield* holding(
				`c-${randomUUID()}`,
				photo,
				{},
				transforming((files, how) => {
					asked.push([
						files.map(({ name, mime, key }) => [name, mime, key !== undefined]),
						'ffmpeg' in how ? [...how.ffmpeg] : []
					]);
					return { files: written, log: written.length === 0 ? 'Duration: 00:00:02' : '' };
				})
			);
			const args = ['-i', id, '-vf', 'crop=iw:ih/2:0:0', 'top.png'];
			expect(yield* result(x, 'ffmpeg', { args })).toEqual({
				result: {
					files: [],
					shown: 'top.png: 2×1 px, in view for the rest of this turn, not saved'
				}
			});
			expect(asked).toEqual([[[[id, 'image/png', true]], args]]);
			expect(x.files.map(({ name, mime }) => [name, mime])).toEqual([
				[`top.png, made from ${id}`, 'image/png']
			]);
			expect(yield* result(x, 'ffmpeg', { args, save: true })).toMatchObject({
				result: {
					files: [{ id: expect.any(String), name: 'top.png', mime: 'image/png' }],
					shown: 'top.png: 2×1 px, in view for the rest of this turn'
				}
			});
			written = [{ name: 'note.mp3', bytes: new TextEncoder().encode('ID3 sound') }];
			expect(yield* result(x, 'ffmpeg', { args })).toMatchObject({
				result: { files: [{ name: 'note.mp3', mime: 'audio/mpeg' }] }
			});
			expect(x.files).toHaveLength(1);
			written = [];
			expect(yield* result(x, 'ffmpeg', { args: ['-i', id], save: true })).toEqual({
				result: { files: [], log: 'Duration: 00:00:02' }
			});
		})
	);
	it.effect(
		'a page of a PDF is an input of its own; a file it cannot read, or no file, is refused',
		() =>
			Effect.gen(function* () {
				const asked: string[] = [];
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					{
						name: 'plans.pdf',
						mime: 'application/pdf',
						bytes: new TextEncoder().encode(`%PDF ${randomUUID()}`)
					},
					{
						ingest: (_, read) =>
							Effect.succeed({
								...tender,
								images: [{ name: `page-${read?.page}.png`, mime: 'image/png', bytes: PNG }]
							})
					},
					transforming((files) => {
						for (const { name, mime, bytes } of files)
							asked.push(`${name.replace(id, 'plans')} ${mime} ${bytes instanceof Uint8Array}`);
						return { files: [{ name: 'a.png', bytes: PNG }], log: '' };
					})
				);
				expect(yield* result(x, 'ffmpeg', { args: ['-i', `${id}#page=2`, 'a.png'] })).toMatchObject(
					{
						result: { shown: expect.stringContaining('in view') }
					}
				);
				expect(asked).toEqual(['plans#page=2 image/png true']);
				for (const [args, why] of [
					[['-i', id, 'a.png'], `#page=1`],
					[['-i', randomUUID(), 'a.png'], 'no file you can read'],
					[['-version'], 'after an -i']
				] as const)
					expect(yield* result(x, 'ffmpeg', { args })).toMatchObject({
						result: { error: expect.stringContaining(why) }
					});
			})
	);
	it.effect(
		'a fourth step does not look closer at the same picture, and its own words tell why a run failed',
		() =>
			Effect.gen(function* () {
				let fails = false;
				const { x, id } = yield* holding(
					`c-${randomUUID()}`,
					photo,
					{},
					transforming(() => {
						if (fails) throw FacilityFailure.invalid("No such filter: 'zoom'");
						return { files: [{ name: 'a.png', bytes: PNG }], log: '' };
					})
				);
				const look = result(x, 'ffmpeg', { args: ['-i', id, 'a.png'] });
				for (const message of ['m1', 'm1', 'm1', 'm2', 'm3'])
					expect(yield* look.pipe(step(message))).toMatchObject({ result: { files: [] } });
				expect(yield* look.pipe(step('m4'))).toMatchObject({
					result: { error: expect.stringContaining('uncertain') }
				});
				// a file for the person is no look
				expect(
					yield* result(x, 'ffmpeg', { args: ['-i', id, 'a.png'], save: true }).pipe(step('m5'))
				).toMatchObject({ result: { files: [{ name: 'a.png' }] } });
				fails = true;
				expect(yield* look.pipe(step('m2'))).toEqual({
					result: { error: "No such filter: 'zoom'" }
				});
			})
	);
});
describe("a script's files", () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const Kept = Schema.Struct({
		result: Schema.fromJsonString(
			Schema.Struct({ id: Schema.String, name: Schema.String, mime: Schema.String })
		)
	});
	const download = (x: ToolContext, url: string) =>
		called(x, `await ctx.browser.download('${url}')`);
	/** A context whose conversation is a row, so its files join it. */
	const conversing = Effect.fnUntraced(function* (
		over: Parameters<typeof ctx>[0] = {},
		engine: Parameters<typeof ctx>[1] = {}
	) {
		const x = yield* ctx(over, engine);
		x.conv = { ...x.conv, id: randomUUID() };
		yield* x.engine.db.write({
			text: "INSERT INTO sys_conversation (id, owner) VALUES ($1, 'ann')",
			params: [x.conv.id]
		});
		return x;
	});
	const rowOf = (x: ToolContext, id: string) =>
		Effect.map(
			x.engine.db.rows(
				Schema.Struct({ key: Schema.String, sha256: Schema.String, field: Schema.String }),
				{
					text: 'SELECT key, sha256, field FROM sys_file WHERE id = $1',
					params: [id]
				}
			),
			first
		);
	it.live(
		"ctx.browser.download keeps a media URL as the person's output file, with the host's key and sha256",
		() =>
			Effect.gen(function* () {
				const x = yield* conversing({ approved: () => true });
				kitOrigins.get(x)?.set('https://law.example/seal.png?v=2', png);
				const { result: file } = Schema.decodeUnknownSync(Kept)(
					yield* download(x, 'https://law.example/seal.png?v=2')
				);
				expect(file).toMatchObject({ name: 'seal.png', mime: 'image/png' });
				const row = yield* rowOf(x, file.id);
				expect(row).toMatchObject({
					sha256: createHash('sha256').update(png).digest('hex'),
					field: 'sys_conversation.outputs'
				});
				// the row names the blob the host stored: the engine never held the bytes
				expect([...(yield* required(x.engine.files).get(row.key, 100))]).toEqual([...png]);
			})
	);
	it.live(
		"a download answers the host's refusal, and stores nothing; without a browser it waits for the person",
		() =>
			Effect.gen(function* () {
				const x = yield* conversing({ approved: () => true }),
					stored = () =>
						x.engine.db.rows(Schema.Struct({ id: Schema.String }), {
							text: 'SELECT id FROM sys_file',
							params: []
						});
				const before = yield* stored();
				kitOrigins
					.get(x)
					?.set('https://law.example/index.ts', new TextEncoder().encode('export {}'));
				for (const [name, why] of [
					['index.ts', 'neither media'],
					['gone.png', 'The URL answered 404.']
				] as const)
					expect(yield* download(x, `https://law.example/${name}`)).toMatchObject({
						result: { error: expect.stringContaining(why) }
					});
				expect(yield* stored()).toEqual(before);
				expect(yield* download(yield* conversing(), 'https://law.example/seal.png')).toMatchObject({
					confirm: true,
					scope: 'tool:browser'
				});
			})
	);
	it.effect('downloads only for a person in the app, or through a browser of the actor', () =>
		Effect.gen(function* () {
			const downloads = (...given: Parameters<typeof ctx>) =>
				Effect.map(
					Effect.flatMap(ctx(...given), (x) => described(x, 'ctx.browser')),
					(told) => told.includes('  download(')
				);
			expect(yield* downloads()).toBe(true);
			for (const over of [
				{ inApp: false },
				{ child: true },
				{ mode: 'plan' as const },
				{ audience: 'channel' as const }
			])
				expect(yield* downloads(over)).toBe(false);
			expect(yield* downloads({ inApp: false }, { browser: browsing() })).toBe(true);
		})
	);
	it.live('ctx.files takes bytes and gives them back, and reads only what the person may', () =>
		Effect.gen(function* () {
			const x = yield* conversing();
			const answer = yield* called(
				x,
				"await (async () => { const file = await ctx.files.put(new Uint8Array([7, 8, 9]), { name: 'three.bin', mime: 'text/plain' }); return { ...file, bytes: Array.from(await ctx.files.get(file)), meta: (await ctx.files.meta(file)).bytes }; })()"
			);
			const { result: file } = Schema.decodeUnknownSync(
				Schema.Struct({
					result: Schema.fromJsonString(
						Schema.Struct({
							id: Schema.String,
							name: Schema.String,
							bytes: Schema.Array(Schema.Int),
							meta: Schema.Int
						})
					)
				})
			)(answer);
			expect(file).toMatchObject({ name: 'three.bin', bytes: [7, 8, 9], meta: 3 });
			expect(yield* rowOf(x, file.id)).toMatchObject({ field: 'sys_conversation.outputs' });
			const read = `await ctx.files.meta({ id: '${file.id}' })`;
			for (const other of [
				{
					...x,
					authority: member({ id: 'bob' }),
					conv: { ...x.conv, id: randomUUID(), owner: 'bob' }
				},
				{
					...x,
					authority: member({ external: true, id: 'guest' }),
					conv: { ...x.conv, id: randomUUID(), owner: 'guest' }
				}
			])
				expect(yield* called(other, read)).toMatchObject({
					result: { error: expect.stringContaining('No file you can read') }
				});
			// a plan keeps nothing
			expect(
				yield* called(
					{ ...x, mode: 'plan' },
					"await ctx.files.put(new Uint8Array([1]), { name: 'a.txt', mime: 'text/plain' })"
				)
			).toMatchObject({ result: { error: expect.stringContaining('Plan mode') } });
		})
	);
});
describe('run_js', () => {
	const rows = Array.from({ length: 3 }, (_, i) => ({
		sku: `s${i}`,
		qty: i % 7,
		price: i * 1.5
	}));
	const run = (x: ToolContext, input: Json) => result(x, 'run_js', input);
	it.effect('offers the session only for record writes, as the confirm card does', () =>
		Effect.gen(function* () {
			const described = (yield* requiredTool(yield* ctx(), 'run_js')).description;
			expect(described).toContain('Only similar writes may be allowed for the session.');
			expect(sessionScoped('act:quotes.create')).toBe(true);
			for (const scope of ['run:nightly_sync', 'settings:set_agent', 'act:sys_team.create'])
				expect(sessionScoped(scope)).toBe(false);
		})
	);
	/** A local test origin: the engine's `Http`, answering one API path and recording every request. */
	const origin = () => {
		const asked: (readonly [HttpRequest, HttpFetchOptions])[] = [];
		const stock: HttpResponse = {
			status: 200,
			headers: [['content-type', 'application/json']],
			body: new TextEncoder().encode(JSON.stringify(rows))
		};
		const http: Http['Service'] = {
			fetch: (request, options) =>
				Effect.sync(() => {
					asked.push([request, options]);
					return stock;
				})
		};
		return { asked, http };
	};
	it.live(
		'runs the code it is given under a name of its own, and neither where the name is a stored file',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx();
				expect(yield* run(x, { code: 'return 4', file: 'report.ts' })).toMatchObject({
					result: '4'
				});
				expect(yield* run(x, { code: 'return 4', file: 'fixture/index.js' })).toMatchObject({
					result: { error: expect.stringContaining('Omit code to run a file') }
				});
			})
	);
	it.live('checks the whole batch before dispatch and bounds concurrent requests', () =>
		Effect.gen(function* () {
			const asked: string[] = [];
			let active = 0,
				peak = 0;
			const x = yield* ctx(
				{},
				{
					web: {
						read: (url) =>
							Effect.gen(function* () {
								peak = Math.max(peak, ++active);
								yield* Effect.yieldNow;
								active--;
								asked.push(url);
								return { url, title: null, text: 'text' };
							})
					}
				}
			);
			const batch = (n: number) =>
				run(x, {
					code: `return (await Promise.all(Array.from({ length: ${n} }, (_, i) => ctx.web.read('https://api.test/' + i)))).length`
				});
			expect(yield* batch(201)).toMatchObject({
				result: { limit: 'calls', error: expect.stringContaining('200') }
			});
			expect(asked).toHaveLength(0);
			// (more than are answered at a time take turns)
			expect(yield* batch(40)).toMatchObject({ result: '40' });
			expect(asked).toHaveLength(40);
			expect(peak).toBeLessThanOrEqual(4);
			expect(peak).toBeGreaterThan(0);
		})
	);
	it.live('a call at a time spends the same total, and stops before the extra one', () =>
		Effect.gen(function* () {
			let read = 0;
			const x = yield* ctx(
				{},
				{ web: { read: (url) => Effect.sync(() => (read++, { url, title: null, text: '' })) } }
			);
			expect(
				yield* run(x, {
					code: "for (let i = 0; i < 201; i++) await ctx.web.read('https://api.test/' + i); return 'unbounded';"
				})
			).toMatchObject({ result: { limit: 'calls', error: expect.stringContaining('200') } });
			expect(read).toBe(200);
		})
	);
	it.live('classifies a host refusal and lets the next smaller run succeed', () =>
		Effect.gen(function* () {
			for (const [code, resource] of [
				['cpu_budget', 'CPU'],
				['memory', 'Memory']
			] as const) {
				const guest = Context.get(yield* workspace, GuestIsolates);
				let attempts = 0;
				const constrained = yield* ctx(
					{},
					{
						guest: {
							open: (...args) =>
								++attempts === 1
									? Effect.fail(FuselageError.make(code, 'guest', 'host quota'))
									: guest.open(...args)
						}
					}
				);
				const answer = yield* run(constrained, { code: 'return Array(1000).fill(1);' });
				expect(answer).toMatchObject({
					result: {
						limit: code,
						error: expect.stringContaining(resource + ' budget exhausted. Reduce')
					}
				});
				expect(yield* run(constrained, { code: 'return 6 * 7;' })).toEqual({ result: '42' });
				expect(attempts).toBe(2);
			}
		})
	);
	it.live('rejects malformed binary output before keeping any files', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const files = [
				{ name: 'incomplete.txt', text: 'must not persist' },
				{ name: 'bad.png', base64: '%%%not-base64%%%' }
			];
			expect(yield* run(x, { code: 'return ' + JSON.stringify({ files }) })).toMatchObject({
				result: { error: expect.stringContaining('base64') }
			});
			expect(
				yield* x.engine.db.rows(Schema.Struct({ name: Schema.String }), {
					text: "SELECT name FROM sys_file WHERE name IN ('incomplete.txt', 'bad.png')",
					params: []
				})
			).toEqual([]);
		})
	);
	it.live(
		'a failed store ends the export, names the files already kept and keeps nothing after it',
		() =>
			Effect.gen(function* () {
				const base = yield* ctx();
				const files = required(base.engine.files);
				let puts = 0;
				const x: ToolContext = {
					...base,
					engine: {
						...base.engine,
						files: {
							...files,
							put: (bytes, meta) =>
								++puts === 2
									? Effect.fail(
											new FacilityFailure({ kind: 'too_large', message: 'over the file limit' })
										)
									: files.put(bytes, meta)
						}
					}
				};
				const names = ['kept-first.csv', 'lost-second.csv', 'never-third.csv'];
				const code =
					'return { files: ' + JSON.stringify(names.map((name) => ({ name, text: name }))) + ' };';
				const stored = () =>
					base.engine.db.rows(Schema.Struct({ id: Schema.String, name: Schema.String }), {
						text: "SELECT id, name FROM sys_file WHERE name IN ('kept-first.csv', 'lost-second.csv', 'never-third.csv') ORDER BY name",
						params: []
					});
				expect(yield* run(x, { code })).toMatchObject({
					result: {
						error: expect.stringContaining('lost-second.csv was not kept: over the file limit'),
						files: [{ id: expect.any(String), name: 'kept-first.csv' }]
					}
				});
				const [kept, ...rest] = yield* stored();
				expect(kept?.name).toBe('kept-first.csv');
				expect(rest).toEqual([]);
				expect(puts).toBe(2);
				// The same call again in this turn finishes the export without storing the first file twice.
				const whole = Schema.decodeUnknownSync(
					Schema.Struct({
						result: Schema.fromJsonString(
							Schema.Struct({ files: Schema.Array(Schema.Struct({ id: Schema.String })) })
						)
					})
				)(yield* run(x, { code }));
				expect(whole.result.files.map((file) => file.id)).toContain(kept?.id);
				expect((yield* stored()).map((row) => row.name)).toEqual(names);
				expect(puts).toBe(4);
			})
	);
	it.live('an answer over the size limit keeps none of its files', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const answer = yield* run(x, {
				code: "return { files: [{ name: 'oversized-answer.txt', text: 'x'.repeat(5 * 1024 * 1024) }] };"
			});
			expect(answer).toMatchObject({
				result: { error: expect.stringContaining('the answer is over 4 MiB') }
			});
			expect(
				yield* x.engine.db.rows(Schema.Struct({ name: Schema.String }), {
					text: "SELECT name FROM sys_file WHERE name = 'oversized-answer.txt'",
					params: []
				})
			).toEqual([]);
		})
	);
	const programs = Effect.fnUntraced(function* () {
		const port = yield* machine_bundler();
		/** The trees and entries a bundle was asked of: the bundler keeps each, so this many were built. */
		const bundled = new Set<string>();
		const counted: BundlerPort = {
			bundle: (request, signal) => {
				bundled.add(`${request.digest} ${request.entry}`);
				return port.bundle(request, signal);
			}
		};
		const service = Context.get(yield* Layer.build(Bundler.fromAbi(counted)), Bundler);
		const { http, asked } = origin();
		const base = yield* ctx();
		const conversation = () =>
			ctx({ conv: { ...base.conv, id: randomUUID() } }, { bundler: service, http });
		const x = yield* conversation(),
			next = yield* conversation();
		yield* x.engine.db.write({
			text: "INSERT INTO sys_conversation (id, owner) VALUES ($1, 'ann'), ($2, 'ann')",
			params: [x.conv.id, next.conv.id]
		});
		const saved = Schema.decodeUnknownSync(
			Schema.Struct({
				result: Schema.fromJsonString(
					Schema.Struct({
						files: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
					})
				)
			})
		);
		const save = Effect.fnUntraced(function* (name: string, text: string, key = 'text') {
			const code = 'return { files: ' + JSON.stringify([{ name, [key]: text }]) + ' };';
			return first(saved(yield* run(x, { code })).result.files).id;
		});
		return { x, next, save, saved, bundled, asked };
	});
	it.live(
		'file runs commit output only after a successful exit, even if they wrote before failing',
		() =>
			Effect.gen(function* () {
				const { x } = yield* programs();
				const write =
					"const fs = require('fs'); fs.writeFileSync('/out/staged.csv', 'order,total\\n1,375'); console.log('written');";
				const task = skill_of({
					'SKILL.md': '---\ndescription: Output fixture\n---\n',
					'index.js':
						write +
						" if (process.argv[2] === 'throw') throw Error('unfinished'); process.exit(Number(process.argv[2]));"
				});
				const author = { ...x, skills: { fixture: task } };
				const outputs = () =>
					x.engine.db.rows(Schema.Struct({ name: Schema.String }), {
						text: "SELECT f.name FROM sys_file f JOIN sys_conversation c ON c.outputs @> jsonb_build_array(jsonb_build_object('id', f.id)) WHERE c.id = $1",
						params: [x.conv.id]
					});
				for (const mode of ['throw', 'invalid', '1', '17', '0']) {
					const answer = yield* run(author, { file: 'fixture/index.js', args: [mode] });
					expect(answer).toMatchObject({
						result: {
							console: ['written'],
							...(mode === 'throw'
								? { error: expect.stringContaining('unfinished') }
								: mode === 'invalid'
									? { error: expect.stringContaining('exit code') }
									: { exitCode: Number(mode) })
						}
					});
					expect(yield* outputs()).toEqual(mode === '0' ? [{ name: 'staged.csv' }] : []);
				}
			})
	);
	it.live('makes file and code exclusive and tells the caller which field to omit', () =>
		Effect.gen(function* () {
			const { x, save } = yield* programs();
			const tool = yield* requiredTool(x, 'run_js');
			expect(tool.description).toContain('Choose code or file.');
			expect((yield* requiredTool(yield* ctx(), 'run_js')).description).not.toContain(
				'Choose code or file.'
			);
			const file = yield* save('answer.ts', 'export default () => 42;');
			for (const code of ['', 'return 0;'])
				expect(yield* run(x, { code, file })).toMatchObject({
					result: { error: expect.stringMatching(/omit code.*omit file/i) }
				});
			expect(yield* run(x, { file })).toEqual({ result: '42' });
			expect(yield* run(x, { code: 'return 0;' })).toEqual({ result: '0' });
		})
	);
	it.live(
		'its description names private TypeScript only where the caller can save and run it',
		() =>
			Effect.gen(function* () {
				const { x } = yield* programs();
				expect((yield* requiredTool(x, 'run_js')).description).toContain(
					'export default input => value'
				);
				expect((yield* requiredTool(yield* ctx(), 'run_js')).description).not.toContain(
					'export default'
				);
			})
	);
	it.live('lists only the owner’s exact-name file versions with content identities', () =>
		Effect.gen(function* () {
			const { next, save } = yield* programs();
			const name = randomUUID() + '.ts';
			const one = yield* save(name, 'export default () => 1;');
			const two = yield* save(name, 'export default () => 2;');
			const list = (x: ToolContext) => result(x, 'read_file', { name });
			const {
				result: { versions }
			} = Schema.decodeUnknownSync(
				Schema.Struct({
					result: Schema.Struct({
						versions: Schema.Array(Schema.Struct({ id: Schema.String, sha256: Schema.String }))
					})
				})
			)(yield* list(next));
			expect(new Set(versions.map((v) => v.id))).toEqual(new Set([one, two]));
			expect(new Set(versions.map((v) => v.sha256)).size).toBe(2);
			const other = {
				...next,
				authority: member({ id: 'bob', admin: true }),
				conv: { ...next.conv, owner: 'bob' }
			};
			expect(yield* list(other)).toEqual({ result: { versions: [] } });
			expect(yield* result(next, 'read_file', { name: '%.ts' })).toEqual({
				result: { versions: [] }
			});
			for (const patch of [{ child: true }, { inApp: false }, { authority: other.authority }])
				expect(yield* list({ ...next, ...patch })).toMatchObject({
					result: { error: expect.any(String) }
				});
			expect(yield* result(next, 'read_file', { name, id: one })).toMatchObject({
				result: { error: expect.any(String) }
			});
		})
	);
	it.live('checks the supplied TypeScript versions before bundling and can roll back', () =>
		Effect.gen(function* () {
			const { next, bundled, save } = yield* programs();
			const context = {
				...next,
				typeService: yield* typingPortFor(next.engine.manifest, 'agent-tools-modules')
			};
			const file = yield* save(
				'entry.ts',
				"import { value } from './source.ts';\nexport default (): number => value;"
			);
			const number = yield* save('source.ts', 'export const value = 4;');
			const string = yield* save('source.ts', "export const value = '4';");
			const execute = (id: string) => run(context, { file, files: [{ id }] });
			expect(yield* execute(number)).toEqual({ result: '4' });
			const built = bundled.size;
			expect(yield* execute(string)).toMatchObject({
				result: { error: expect.stringMatching(/entry\.ts:2:.*TS2322/) }
			});
			const invalid = yield* save('source.ts', "export const value: number = '4';");
			expect(yield* execute(invalid)).toMatchObject({
				result: { error: expect.stringMatching(/source\.ts:1:.*TS2322/) }
			});
			const oversized = 'return 1; //' + '界'.repeat(45000);
			expect(yield* run(context, { code: oversized })).toMatchObject({
				result: { error: expect.stringContaining('KiB') }
			});
			const large = yield* storeFile(next, required(next.engine.files), {
				name: 'source.ts',
				mime: 'text/plain',
				bytes: new TextEncoder().encode('export const value = 4;' + ' '.repeat(128 * 1024))
			});
			expect(yield* execute(large.id)).toMatchObject({
				result: { error: expect.stringContaining('KiB') }
			});
			expect(bundled.size).toBe(built);
			expect(yield* execute(number)).toEqual({ result: '4' });
		})
	);
	it.live('preserves ordered same-name data by id while imports still require unique paths', () =>
		Effect.gen(function* () {
			const { next, save } = yield* programs();
			const file = yield* save(
				'compare.ts',
				'export default input => input.files.map(f => [f.name, f.bytes[0]]);'
			);
			const files = [{ id: yield* save('same.txt', 'a') }, { id: yield* save('same.txt', 'b') }];
			for (const program of [
				{ file },
				{ code: 'return input.files.map(f => [f.name, f.bytes[0]])' }
			])
				expect(yield* run(next, { ...program, files })).toEqual({
					result: '[["same.txt",97],["same.txt",98]]'
				});
			const other = yield* save('compare.ts', 'export default () => 42;');
			expect(yield* run(next, { file, files: [{ id: other }] })).toMatchObject({
				result: { error: expect.stringContaining('Two files') }
			});
		})
	);
	it.live('never registers an export without its conversation', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const missing = { ...x, conv: { ...x.conv, id: randomUUID() } };
			const name = randomUUID() + '.txt';
			const saved = yield* Effect.exit(
				storeFile(missing, required(x.engine.files), {
					name,
					mime: 'text/plain',
					bytes: new TextEncoder().encode('example')
				})
			);
			expect(Exit.isFailure(saved)).toBe(true);
			expect(
				yield* x.engine.db.value(Schema.Number, {
					text: 'SELECT count(*)::int FROM sys_file WHERE name = $1',
					params: [name]
				})
			).toBe(0);
		})
	);
	it.live('reconciles an uncertain export commit only against the exact listed file', () =>
		Effect.gen(function* () {
			const { x, saved } = yield* programs();
			const db = x.engine.db;
			const outage = DbError.make({
				sqlstate: '08006',
				message: 'Export acknowledgement lost.',
				outcome_unknown: true
			});
			const publish = (commit: boolean) =>
				run(
					{
						...x,
						engine: {
							...x.engine,
							db: TenantDb.typed({
								...db,
								write: (statement, lock) =>
									!statement.text.includes('INSERT INTO sys_file')
										? db.write(statement, lock)
										: commit
											? db.write(statement, lock).pipe(Effect.andThen(Effect.fail(outage)))
											: Effect.fail(outage)
							})
						}
					},
					{ code: 'return { files: [{ name: "reconcile.txt", text: "saved" }] };' }
				);
			expect(yield* publish(false)).toMatchObject({ result: { error: expect.any(String) } });
			const id = first(saved(yield* publish(true)).result.files).id;
			expect(first(saved(yield* publish(false)).result.files).id).toBe(id);
			yield* db.write({
				text: "UPDATE sys_conversation SET outputs = '[]' WHERE id = $1",
				params: [x.conv.id]
			});
			expect(yield* publish(false)).toMatchObject({ result: { error: expect.any(String) } });
		})
	);
	it.live('publishes identical exports only once per actor, conversation and turn', () =>
		Effect.gen(function* () {
			const { x: base, next, saved } = yield* programs();
			const files = required(base.engine.files),
				uploads: string[] = [];
			const x: ToolContext = {
				...base,
				engine: {
					...base.engine,
					files: {
						...files,
						put: (bytes, meta) =>
							files.put(bytes, meta).pipe(
								Effect.tap((blob) =>
									Effect.sync(() => {
										uploads.push(blob.key);
									})
								)
							)
					}
				}
			};
			const publish = Effect.fnUntraced(function* (
				context: ToolContext,
				text = 'first',
				name = 'example.txt'
			) {
				const code = 'return { files: ' + JSON.stringify([{ name, text }]) + ' };';
				return first(saved(yield* run(context, { code })).result.files).id;
			});
			const [id, concurrent] = yield* Effect.all([publish(x), publish(x)], { concurrency: 2 });
			expect(concurrent).toBe(id);
			expect(yield* publish(x)).toBe(id);
			expect(uploads).toHaveLength(1);
			expect(
				yield* x.engine.db.value(Schema.Number, {
					text: 'SELECT jsonb_array_length(outputs) FROM sys_conversation WHERE id = $1',
					params: [x.conv.id]
				})
			).toBe(1);
			const changed = yield* publish(x, 'edited');
			const renamed = yield* publish(x, 'first', 'another.txt');
			const retry = yield* publish({ ...x, turn: randomUUID() });
			const separate = yield* publish(next);
			const other = yield* publish({ ...x, authority: member({ id: 'other' }) });
			expect(new Set([id, changed, renamed, retry, separate, other]).size).toBe(6);
			yield* x.engine.db.write({
				text: "UPDATE sys_file SET created_by = 'other' WHERE id = $1",
				params: [id]
			});
			const conflict = yield* Effect.exit(publish(x));
			expect(conflict._tag).toBe('Failure');
		})
	);
	it.live(
		'runs a private oscillator against the analytic solution and converges on smaller steps',
		() =>
			Effect.gen(function* () {
				const { next, save } = yield* programs();
				const file = yield* save(
					'oscillator.ts',
					[
						'export default function solve({ steps }: { steps: number }) {',
						'  const h = 1 / steps;',
						'  let x = 1, v = 0;',
						'  for (let i = 0; i < steps; i++) {',
						'    const dx = v - 0.5 * h * x, dv = -x - 0.5 * h * v;',
						'    x += h * dx; v += h * dv;',
						'  }',
						'  return { x, v };',
						'}'
					].join('\n')
				);
				const decoded = Schema.decodeUnknownSync(
					Schema.Struct({
						result: Schema.fromJsonString(Schema.Struct({ x: Schema.Number, v: Schema.Number }))
					})
				);
				let previous = Infinity;
				for (const steps of [10, 20, 40, 80]) {
					const { x, v } = decoded(yield* run(next, { file, input: { steps } })).result;
					const error = Math.hypot(x - Math.cos(1), v + Math.sin(1));
					expect(error).toBeLessThan(previous / 3.9);
					previous = error;
				}
				expect(previous).toBeLessThan(0.000027);
			})
	);
	it.live(
		'reuses a tested TypeScript crop in a new contact sheet and checks every reopened pixel',
		() =>
			Effect.gen(function* () {
				const { x, next, save, saved } = yield* programs();
				const trim = yield* save('trim.ts', TRIM);
				const data = new Uint8Array(4 * 4 * 4);
				const red = [255, 0, 0, 255],
					blue = [0, 0, 255, 128],
					clear = [0, 0, 0, 0];
				data.set(red, 20);
				data.set(blue, 40);
				const photo = (name: string, pixels: Uint8Array) =>
					save(
						name,
						Buffer.from(
							encodePng({ width: 4, height: 4, channels: 4, depth: 8, data: pixels })
						).toString('base64'),
						'base64'
					);
				const original = yield* photo('source.png', data);
				const output = Effect.fnUntraced(function* (
					context: ToolContext,
					file: string,
					ids: string[]
				) {
					const response = yield* run(context, { file, files: ids.map((id) => ({ id })) });
					expect(response).toMatchObject({ result: expect.stringContaining('output.png') });
					const { id } = first(saved(response).result.files);
					const opened = yield* conversationFiles(context, [{ id }]);
					const image = decodePng(first(opened).bytes);
					return [image.width, image.height, [...image.data]];
				});
				expect(yield* output(x, trim, [original])).toEqual([
					2,
					2,
					[...red, ...clear, ...clear, ...blue]
				]);
				data.fill(0);
				const empty = yield* photo('empty.png', data);
				expect(yield* output(x, trim, [empty])).toEqual([4, 4, [...data]]);
				data.set(blue, 60);
				const point = yield* photo('point.png', data);
				expect(yield* output(x, trim, [point])).toEqual([1, 1, blue]);
				const sheet = yield* save('contact.ts', CONTACT);
				expect(yield* output(next, sheet, [trim, original, point])).toEqual([
					3,
					2,
					[...red, ...clear, ...blue, ...clear, ...blue, ...clear]
				]);
				const huge = encodePng({ width: 4, height: 4, channels: 4, depth: 8, data });
				new DataView(huge.buffer, huge.byteOffset).setUint32(16, 0xffffffff);
				const id = yield* save('oversized.png', Buffer.from(huge).toString('base64'), 'base64');
				expect(yield* run(next, { file: trim, files: [{ id }] })).toMatchObject({
					result: { error: expect.stringContaining('pixel budget exceeded') }
				});
			})
	);
	it.live(
		'reopens private TypeScript by id in a fresh conversation and pins each imported version',
		() =>
			Effect.gen(function* () {
				const { x, next, save, saved, bundled, asked } = yield* programs();
				const file = yield* save(
					'report.ts',
					[
						"import { scale } from './math';",
						'export default ({ n, files }: { n: number, files: { bytes: Uint8Array }[] }) => ({',
						"  files: [{ name: 'result.txt', text: String(scale(n + files[0].bytes[0])) }],",
						'  count: files.length, tools: typeof tools, network: typeof fetch',
						'});'
					].join('\n')
				);
				const factor = yield* save('math.ts', 'export const scale = (x: number) => x * 2;');
				const broken = yield* save('math.ts', "import './missing'; export const scale = () => 0;");
				const data = yield* save('input.txt', 'A');
				const execute = (id: string) => ({ file, input: { n: 4 }, files: [{ id }, { id: data }] });
				const before = bundled.size;
				const system: Authority = {
					...member(),
					actor: { kind: 'system', run: 'r1', by: { automation: 'triage' } }
				};
				for (const authority of [
					member({ id: 'other', admin: true }),
					member({ external: true }),
					system
				]) {
					expect(yield* run({ ...x, authority }, execute(factor))).toMatchObject({
						result: { error: expect.any(String) }
					});
				}
				for (const http of [true, 'send']) {
					expect(yield* run(next, { ...execute(factor), http })).toMatchObject({
						result: { error: expect.stringContaining('without') }
					});
				}
				expect(bundled.size).toBe(before);
				const success = yield* run(next, execute(factor));
				expect(success).toMatchObject({ result: expect.stringContaining('"count":1') });
				expect(success).toMatchObject({
					result: expect.stringContaining('"tools":"undefined","network":"undefined"')
				});
				const output = first(saved(success).result.files);
				expect(output.name).toBe('result.txt');
				expect(
					yield* next.engine.db.rows(Schema.Struct({ id: Schema.String }), {
						text: 'SELECT id FROM sys_conversation WHERE outputs @> $1::jsonb',
						params: [JSON.stringify([{ id: output.id }])]
					})
				).toEqual([{ id: next.conv.id }]);
				expect(
					yield* run(next, {
						code: 'return new TextDecoder().decode(input.files[0].bytes)',
						files: [{ id: output.id }]
					})
				).toEqual({ result: '138' });
				const failure = yield* run(next, execute(broken));
				expect(failure).toMatchObject({
					result: { error: expect.stringMatching(/math\.ts:1:.*missing/) }
				});
				const recovered = yield* run({ ...next, turn: randomUUID() }, execute(factor));
				expect(first(saved(recovered).result.files).id).not.toBe(output.id);
				expect(bundled.size).toBe(before + 2);
				const packed = yield* save(
					'codec.ts',
					[
						"import { zlibSync, unzlibSync } from 'fflate';",
						'export default ({ files }) => Array.from(unzlibSync(zlibSync(files[0].bytes)));'
					].join('\n')
				);
				expect(yield* run(next, { file: packed, files: [{ id: data }] })).toEqual({
					result: '[65]'
				});
				const missing = yield* save(
					'unknown.ts',
					"import 'nonexistent-package'; export default () => 1;"
				);
				expect(yield* run(next, { file: missing })).toMatchObject({
					result: { error: expect.stringMatching(/unknown\.ts:1:.*nonexistent-package/) }
				});
				expect(asked).toEqual([]);
			})
	);
	it.live(
		"a skill's file fetches where it is asked and granted: no redirects, at most 4 MiB, a send held for the person",
		() =>
			Effect.gen(function* () {
				const { x, asked } = yield* programs();
				const skills = {
					fixture: skill_of({
						'SKILL.md': '---\ndescription: Fetches\n---\n',
						'index.js': [
							'try {',
							'	const [, , method] = process.argv;',
							"	const r = await fetch('https://api.test/stock', { method, headers: { accept: 'application/json' }, ...(method === 'POST' ? { body: 'x' } : {}) });",
							'	console.log(r.status, (await r.json()).length);',
							'} catch (e) {',
							'	console.log(e.message);',
							'	process.exitCode = 1;',
							'}',
							'export {};'
						].join('\n')
					})
				};
				const fetching = (at: ToolContext, method: string, http?: Json) =>
					run(
						{ ...at, skills },
						{ file: 'fixture/index.js', args: [method], ...(http === undefined ? {} : { http }) }
					);
				expect(yield* fetching(x, 'GET')).toMatchObject({ result: { exitCode: 1 } });
				expect(asked).toEqual([]);
				expect(yield* fetching(x, 'GET', true)).toMatchObject({
					result: { console: ['200 3'], exitCode: 0 }
				});
				expect(asked).toEqual([
					[
						{
							method: 'GET',
							url: 'https://api.test/stock',
							headers: [['accept', 'application/json']]
						},
						{ redirects: 0, max_bytes: 4 * 1024 * 1024 }
					]
				]);
				// `true` only reads; to send, the person confirms the run
				expect(yield* fetching(x, 'POST', true)).toMatchObject({
					result: { console: [expect.stringContaining("needs http: 'send'")], exitCode: 1 }
				});
				expect(yield* fetching(x, 'POST', 'send')).toEqual({ confirm: true });
				expect(asked).toHaveLength(1);
				expect(yield* fetching({ ...x, approved: () => true }, 'POST', 'send')).toMatchObject({
					result: { exitCode: 0 }
				});
				expect(asked.map(([request]) => request.method)).toEqual(['GET', 'POST']);
				for (const restricted of [
					{ ...x, child: true },
					{ ...x, mode: 'plan' as const }
				]) {
					const readOnly = yield* requiredTool(restricted, 'run_js');
					expect(readOnly.input).toHaveProperty('properties.http.type', 'boolean');
				}
				expect(
					yield* fetching({ ...x, authority: member({ id: 'ann' }) }, 'GET', true)
				).toMatchObject({
					result: { error: expect.any(String) }
				});
				expect(asked).toHaveLength(2);
			})
	);
	it.live(
		"a script has the SDK and no tool of the model's: none by name, none across the bridge",
		() =>
			Effect.gen(function* () {
				let ran = 0;
				const host: HostTool = {
					name: 'lookup',
					description: 'lookup',
					behavior: {},
					input: { type: 'object', properties: {} },
					read_only: true,
					call: async () => (ran++, { ok: true })
				};
				const authority = member({ admin: true }),
					x = yield* ctx({ authority, host_tools: [host] }),
					checked = yield* ctx({
						authority,
						host_tools: [host],
						typeService: yield* typingPortFor(manifest, 'agent-tools-direct')
					});
				expect(yield* run(x, { code: 'return typeof tools;' })).toEqual({ result: 'undefined' });
				for (const member of ['tool', 'lookup', 'describe_workspace', 'http'])
					expect(
						yield* run(x, {
							code: `return await globalThis[Symbol.for('norbital.fuselage.call')]('${member}', ['lookup', {}]).catch((e) => e.message);`
						}),
						member
					).toMatchObject({ result: `a script has no '${member}'` });
				expect(ran).toBe(0);
				expect(yield* run(checked, { code: 'return await tools.lookup({});' })).toMatchObject({
					result: { diagnostics: [{ message: "Cannot find name 'tools'." }] }
				});
				// the call it takes instead is the model's own
				expect((yield* catalogue(x)).direct.map(({ name }) => name)).toContain('lookup');
				expect(yield* result(x, 'lookup', {})).toEqual({ result: { ok: true } });
			})
	);
	it.live(
		'ctx.request goes through a connection the person may use, and waits for them where it changes something',
		() =>
			Effect.gen(function* () {
				const native = yield* workspace,
					{ links } = Context.get(native, TestWorkspace).fakes;
				const x = yield* ctx();
				const [own, theirs, shared] = [randomUUID(), randomUUID(), randomUUID()];
				yield* x.engine.db.write({
					text: "INSERT INTO sys_user (id, email, name, kind) VALUES ('ann', 'ann@example.test', 'Ann', 'staff'), ('bob', 'bob@example.test', 'Bob', 'staff') ON CONFLICT DO NOTHING",
					params: []
				});
				yield* x.engine.db.write({
					text: "INSERT INTO sys_integration (id, integration, name, owner, active, configuration) VALUES ($1, 'forge', 'Mine', 'ann', true, '{}'), ($2, 'forge', 'Bob', 'bob', true, '{}'), ($3, 'forge', 'Everyone', NULL, true, '{}')",
					params: [own, theirs, shared]
				});
				const sent: Json[] = [];
				links.answer = (instance, op) =>
					Effect.sync(() => {
						sent.push({ instance, op });
						return { status: 200, headers: {}, body: { ok: true } };
					});
				const ask = (at: ToolContext, to: string, method: string) =>
					called(
						at,
						`await ctx.request('${to}', { method: '${method}', path: '/repos/east/calc', output: { kind: 'json' } })`
					);
				expect(yield* ask(x, own, 'GET')).toMatchObject({ result: expect.stringContaining('ok') });
				expect(yield* ask(x, shared, 'GET')).toMatchObject({
					result: expect.stringContaining('ok')
				});
				expect(sent).toHaveLength(2);
				// a colleague's own connection is never another's, an administrator's included
				expect(yield* ask(x, theirs, 'GET')).toMatchObject({
					result: { error: expect.any(String) }
				});
				expect(yield* ask(x, own, 'POST')).toMatchObject({ confirm: true, scope: 'tool:request' });
				for (const barred of [
					{ ...x, child: true },
					{ ...x, mode: 'plan' as const }
				])
					expect(yield* ask(barred, own, 'POST')).toMatchObject({
						result: { error: expect.any(String) }
					});
				expect(sent).toHaveLength(2);
				// a workspace connection the integration does not lend is its administrators'
				const staff = { ...x, authority: member({ tools: ['http'] }) };
				expect(yield* ask(staff, own, 'GET')).toMatchObject({
					result: expect.stringContaining('ok')
				});
				expect(yield* ask(staff, shared, 'GET')).toMatchObject({
					result: { error: expect.any(String) }
				});
				expect(sent).toHaveLength(3);
				// without a policy for the web, a script has no such call
				expect(yield* onCtx({ ...x, authority: member() }, 'request')).toBe(false);
				yield* x.engine.db.write({
					text: 'DELETE FROM sys_integration WHERE id IN ($1, $2, $3)',
					params: [own, theirs, shared]
				});
			})
	);
	it.live('its input is typed by the value given', () =>
		Effect.gen(function* () {
			const x = yield* ctx({
				authority: member({ admin: true }),
				typeService: yield* typingPortFor(manifest, 'agent-tools-input')
			});
			const input = {
				at: { day: '2026-12-01', by: null },
				rows: [
					{ title: 'a', qty: 1 },
					{ title: 'b', note: 'late' }
				],
				none: []
			};
			expect(
				yield* run(x, {
					input,
					code: 'let qty = 0; for (const r of input.rows) qty += r.qty ?? 0; return [input.at.day.slice(0, 4), qty, input.rows.map((r) => r.title), input.none.length];'
				})
			).toEqual({ result: '["2026",1,["a","b"],0]' });
			expect(yield* run(x, { input, code: 'return input.rows[0]?.colour;' })).toMatchObject({
				result: {
					diagnostics: [{ message: expect.stringContaining("Property 'colour' does not exist") }]
				}
			});
			expect(
				yield* run(x, { input: [2, 3], code: 'return input.reduce((a, b) => a + b, 0);' })
			).toEqual({ result: '5' });
		})
	);
	it.live('a refused call says what TypeScript found, by the names the call takes', () =>
		Effect.gen(function* () {
			const x = yield* ctx({
				authority: member({ admin: true }),
				typeService: yield* typingPortFor(manifest, 'agent-tools-takes')
			});
			const Refused = Schema.Struct({
				result: Schema.Struct({
					error: Schema.String,
					diagnostics: Schema.Array(
						Schema.Struct({ code: Schema.String, line: Schema.Int, message: Schema.String })
					)
				})
			});
			for (const [code, said] of [
				[
					"ctx.query.tasks({ name: 'default', limit: '5' })",
					/^Type 'string' is not assignable to type 'number'\.$/
				],
				[
					"ctx.query.tasks({ name: 'default', where: { title: { contains_text: 'a' } } })",
					/'no such key': "contains_text"; readonly 'there are': .*"like"/
				],
				[
					"ctx.query.tasks({ name: 'default', omit: ['owner'] })",
					/Type '"owner"' is not assignable to type/
				],
				// (a query of every field answers the system columns too: only the last is refused)
				[
					"(await ctx.query.tasks({ name: 'default' })).rows.map((r) => [r.created_at, r.updated_by, r.colour])",
					/^Property 'colour' does not exist/
				],
				[
					"ctx.create.tasks([{ name: 'a' }])",
					/'name' does not exist in type '\{ readonly title: string;/
				],
				['ctx.create.tasks([{}])', /Property 'title' is missing/]
			] as const) {
				const { result } = Schema.decodeUnknownSync(Refused)(
					yield* run(x, { code: `return await ${code};` })
				);
				expect(result.error).toBe('TypeScript found 1 error; the script did not run.');
				expect(result.diagnostics[0]?.message, code).toMatch(said);
			}
		})
	);
	it.live('transforms its input rows, its console lines beside the answer', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const totals: Record<string, number> = {};
			for (const r of rows) totals[r.qty] = (totals[r.qty] ?? 0) + r.price;
			expect(
				yield* run(x, {
					input: rows,
					code:
						'const by = {};\n' +
						'for (const r of input) by[r.qty] = (by[r.qty] ?? 0) + r.price;\n' +
						"console.log(input.length, 'rows');\n" +
						'return by;'
				})
			).toEqual({ result: `${JSON.stringify(totals)}\n\nLogs:\n3 rows` });
		})
	);
	it.live('reopens a returned CSV by id, derives another and preserves the original', () =>
		Effect.gen(function* () {
			const x = yield* ctx({ typeService: yield* typingPortFor(manifest, 'agent-tools-csv') });
			const file = Schema.decodeUnknownSync(
				Schema.Struct({
					result: Schema.fromJsonString(
						Schema.Struct({
							files: Schema.Tuple([Schema.Struct({ id: Schema.String })])
						})
					)
				})
			);
			const original = file(
				yield* run(x, {
					code: "return { files: [{ name: 'items.csv', text: 'qty,price\\n75,5\\n' }] };"
				})
			).result.files[0];
			const derived = file(
				yield* run(x, {
					files: [original],
					code: `const csv = new TextDecoder().decode(input.files[0].bytes);
const [qty = 0, price = 0] = (csv.trim().split('\\n')[1] ?? '').split(',').map(Number);
return { files: [{ name: 'total.csv', text: 'total\\n' + qty * price + '\\n' }] };`
				})
			).result.files[0];
			expect(derived.id).not.toBe(original.id);
			expect(
				yield* run(x, {
					files: [original, derived],
					code: 'return input.files.map(f => new TextDecoder().decode(f.bytes));'
				})
			).toEqual({ result: JSON.stringify(['qty,price\n75,5\n', 'total\n375\n']) });
		})
	);
	it.live("keeps a returned CSV, PNG and SVG as the person's outputs and refuses an ELF", () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
			const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0]);
			const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
			const answer = yield* run(x, {
				input: [
					{ name: 'totals.csv', text: 'sku,qty\ns1,2\n' },
					{ name: 'dot.png', base64: base64(png) },
					{ name: 'sales.svg', text: '<svg/>' },
					{ name: 'tool', base64: base64(elf) }
				],
				code: "return { note: 'done', files: input };"
			});
			const formatted = Schema.decodeUnknownSync(Schema.Struct({ result: Schema.String }))(
				answer
			).result;
			const [payload, warnings] = formatted.split('\n\nWarnings:\n');
			expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(payload ?? '')).toEqual({
				note: 'done',
				files: [
					{ id: expect.any(String), name: 'totals.csv', mime: 'text/csv', size: 13 },
					{ id: expect.any(String), name: 'dot.png', mime: 'image/png', size: png.byteLength },
					{ id: expect.any(String), name: 'sales.svg', mime: 'image/svg+xml', size: 6 }
				]
			});
			expect(warnings).toBe('- [RefusedFile] {"name":"tool","reason":"an executable"}');
			expect(
				yield* x.engine.db.rows(
					Schema.Struct({ name: Schema.String, mime: Schema.String, field: Schema.String }),
					{
						text: `SELECT name, mime, field FROM sys_file WHERE name IN ('totals.csv', 'dot.png', 'sales.svg', 'tool') ORDER BY name`,
						params: []
					}
				)
			).toEqual([
				{ name: 'dot.png', mime: 'image/png', field: 'sys_conversation.outputs' },
				{ name: 'sales.svg', mime: 'image/svg+xml', field: 'sys_conversation.outputs' },
				{ name: 'totals.csv', mime: 'text/csv', field: 'sys_conversation.outputs' }
			]);
		})
	);
	it.live('has no require, process, fetch, delayed timers, http or tools', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			expect(
				Schema.decodeUnknownSync(Schema.Struct({ result: Schema.fromJsonString(Schema.Json) }))(
					yield* run(x, {
						code:
							'let delayed;\n' +
							"try { setTimeout(() => {}, 10); delayed = 'ran'; } catch (e) { delayed = e.message; }\n" +
							'return { require: typeof require, process: typeof process, fetch: typeof fetch, setInterval: typeof setInterval, http: typeof http, tools: typeof tools, delayed };'
					})
				)
			).toEqual({
				result: {
					require: 'undefined',
					process: 'undefined',
					fetch: 'undefined',
					setInterval: 'undefined',
					http: 'undefined',
					tools: 'undefined',
					delayed: expect.stringContaining('no clock')
				}
			});
		})
	);
	it.live("an answer's own `files` data is data; only the person's file shape is kept", () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			expect(
				yield* run(x, { code: "return { title: 'x', files: [{ name: 'a.mp4', size: '5' }] };" })
			).toEqual({ result: JSON.stringify({ title: 'x', files: [{ name: 'a.mp4', size: '5' }] }) });
		})
	);
	it.live("reports a throw and a syntax error at the script's line", () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			expect(yield* run(x, { code: "const a = 1;\nthrow new Error('boom ' + a);" })).toEqual({
				result: { error: expect.stringMatching(/^Error: boom 1 \(line 2:\d+\)$/) }
			});
			expect(yield* run(x, { code: 'const x = ;' })).toEqual({
				result: { error: "SyntaxError: Unexpected token ';' (line 1:11)" }
			});
		})
	);
	it.live('ends a script that never does, and loads no module', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			expect(yield* run(x, { code: 'for (;;) {}' })).toMatchObject({
				result: { limit: 'cpu_budget' }
			});
			expect(yield* run(x, { code: "return Object.keys(await import('node:fs'));" })).toMatchObject(
				{
					result: {
						error: expect.stringMatching(/awaits something that never settles|dynamic import/i)
					}
				}
			);
			expect(yield* run(x, { code: "return 'still here';" })).toEqual({ result: 'still here' });
		})
	);
	it.live('inline code takes no http: it reads pages and requests with ctx', () =>
		Effect.gen(function* () {
			const { x, asked } = yield* programs();
			for (const http of [true, 'send'])
				expect(yield* run(x, { http, code: 'return 1;' })).toEqual({
					result: { error: expect.stringContaining('ctx.web.read') }
				});
			expect(asked).toEqual([]);
		})
	);
});
describe('confirmation coverage', () => {
	const envoy: Authority = {
		...member(),
		actor: { kind: 'envoy', envoy: 'desk', instance: 'wa', sender: '6591234567', member: null }
	};
	it.effect(
		'one plain create or update holds for the member in the app, and runs where their chat has no card',
		() =>
			Effect.gen(function* () {
				let sent = 0;
				const acts: AgentEngine['calls']['acts'] = () =>
					Effect.sync(() => {
						sent++;
						return {
							v: 1,
							captured: [],
							outcome: { kind: 'committed', output: null, records: [] }
						};
					});
				const engine = {
					acts,
					manifest: {
						...manifest,
						exposures: {
							tasks: {
								queries: { default: { tasks: { fields: 'all' as const } } },
								create: { columns: { tasks: ['title'] } },
								update: { columns: { tasks: ['title'] } }
							}
						}
					}
				};
				const create = { acts: { 'tasks.create': [{ title: 'one' }] } },
					update = {
						acts: { 'tasks.update': [{ target: { id: 't1', revision: 1 }, set: { title: 'two' } }] }
					};
				for (const input of [create, update]) {
					expect(yield* result(yield* ctx({}, engine), 'act', input)).toMatchObject({
						confirm: true
					});
					expect(sent).toBe(0);
					for (const over of [{ approved: () => true }, { inApp: false }])
						expect(yield* result(yield* ctx(over, engine), 'act', input)).toMatchObject({
							result: { kind: 'committed' }
						});
					expect(sent).toBe(2);
					sent = 0;
				}
			})
	);
	it('a delete, a batch, a pruning import and a nested delete need a person; one plain create or update does not', () => {
		expect(sweeping('jobs.delete', [{ target: { id: 'j1', revision: 1 } }])).toBe(true);
		expect(
			sweeping('jobs.update', [
				{ target: { id: 'j1' }, set: {} },
				{ target: { id: 'j2' }, set: {} }
			])
		).toBe(true);
		expect(
			sweeping('jobs.update', [
				{ target: { id: 'j1' }, set: { lines: { delete: [{ id: 'l1' }] } } }
			])
		).toBe(true);
		for (const rows of [[], [{}]]) {
			const input = { rows, on_conflict: 'update', prune: { title: { like: '%' } } };
			expect(sweeping('jobs.import', input)).toBe(true);
			expect(sweeping('jobs.import', { ...input, dry_run: true })).toBe(false);
		}
		expect(sweeping('jobs.import', { rows: [{}, {}], on_conflict: 'update', dry_run: true })).toBe(
			false
		);
		expect(sweeping('jobs.create', [{ title: 'one' }])).toBe(false);
		expect(sweeping('jobs.update', [{ target: { id: 'j1' }, set: { status: 'done' } }])).toBe(
			false
		);
	});
	it('the files a run_js answer holds surface on its transcript row', () => {
		const row = transcriptRow(
			{
				id: 'm2',
				conversation: 'c1',
				seq: 2,
				role: 'tool',
				state: null,
				text: null,
				turn: 't1',
				as: null,
				mode: null,
				author: null,
				supersedes: null,
				copied_from: null,
				content: {
					id: 'call-2',
					assistant: 'a2',
					name: 'run_js',
					result: {
						answer: {
							rows: 530,
							files: [{ id: 'f-csv', name: 'leads.csv', mime: 'text/csv', size: 1024 }]
						}
					}
				},
				meta: null
			},
			true,
			false
		);
		expect(row?.files).toEqual([{ id: 'f-csv', name: 'leads.csv', mime: 'text/csv' }]);
	});
	const mcp = (calls: Json[]): ToolContext['mcp'] => ({
		tools: () => Effect.succeed([]),
		call: (_tool, input) =>
			Effect.sync(() => {
				calls.push(input);
				return { result: { ok: true } };
			})
	});
	const kagi = (tool: string, input: Json) => ({ server: 'kagi', tool, input });
	const mcpTools = [
		{
			instance: 'kagi',
			server: 'kagi',
			label: 'Kagi',
			scope: 'workspace' as const,
			name: 'web_search',
			description: 'Kagi',
			input: { type: 'object' },
			ask: true
		}
	];
	it.effect(
		"an MCP call holds for the person's card, runs once approved and is refused to an envoy",
		() =>
			Effect.gen(function* () {
				const calls: Json[] = [];
				expect(
					yield* result(
						yield* ctx({ mcpTools, mcp: mcp(calls) }),
						'mcp',
						kagi('web_search', { q: 'x' })
					)
				).toEqual({ confirm: true });
				expect(calls).toEqual([]);
				expect(
					yield* result(
						yield* ctx({ mcpTools, mcp: mcp(calls), approved: () => true }),
						'mcp',
						kagi('web_search', { q: 'x' })
					)
				).toEqual({ result: { ok: true } });
				expect(calls).toEqual([{ q: 'x' }]);
				expect(
					yield* result(
						yield* ctx({ mcpTools, mcp: mcp(calls), authority: envoy, inApp: false }),
						'mcp',
						kagi('web_search', { q: 'y' })
					)
				).toEqual({ result: { error: expect.stringContaining('An envoy cannot') } });
				expect(calls).toEqual([{ q: 'x' }]);
			})
	);
	it.effect(
		'an MCP tool the administrator lets run takes no card, for a person or a task, and a call that needs the person’s own sign-in says where',
		() =>
			Effect.gen(function* () {
				const calls: Json[] = [];
				const reads = mcpTools.map((tool) => ({ ...tool, name: 'lookup', ask: false }));
				expect(
					yield* result(
						yield* ctx({ mcpTools: reads, mcp: mcp(calls) }),
						'mcp',
						kagi('lookup', { q: 'x' })
					)
				).toEqual({ result: { ok: true } });
				expect(calls).toEqual([{ q: 'x' }]);
				// a task nobody attends calls what asks nothing, and is refused what asks
				const task = {
					audience: 'system',
					inApp: false,
					authority: yield* compile_authority(
						manifest,
						{
							actor: { kind: 'system', run: 'r-task', by: { automation: 'nightly' } },
							admin: false,
							policies: []
						},
						'sys-task'
					)
				} as const;
				expect(
					yield* result(
						yield* ctx({ ...task, mcpTools: reads, mcp: mcp(calls) }),
						'mcp',
						kagi('lookup', { q: 'y' })
					)
				).toEqual({ result: { ok: true } });
				expect(
					yield* result(
						yield* ctx({ ...task, mcpTools, mcp: mcp(calls) }),
						'mcp',
						kagi('web_search', { q: 'z' })
					)
				).toEqual({ result: { error: expect.stringContaining('A system agent cannot') } });
				expect(calls).toEqual([{ q: 'x' }, { q: 'y' }]);
			})
	);
	it.effect(
		'MCP failures use one bounded text reason and never return a partial payload as success',
		() =>
			Effect.gen(function* () {
				const run = Effect.fnUntraced(function* (reply: Json) {
					const x = yield* ctx({
						mcpTools,
						mcp: {
							tools: () => Effect.succeed([]),
							call: () => Effect.succeed({ result: reply })
						},
						approved: () => true
					});
					return yield* result(x, 'mcp', kagi('web_search', {}));
				});
				const structured = { isError: true, field: 'domain data' };
				const image = { type: 'image', data: 'hidden' };
				const ok = { isError: false, structured };
				expect(yield* run(ok)).toEqual({ result: ok });
				expect(yield* run({ isError: true, structured, content: [image] })).toEqual({
					result: { error: expect.stringContaining('before retrying') }
				});
				const text = 'x'.repeat(600);
				expect(
					yield* run({ isError: true, structured, content: [image, { type: 'text', text }] })
				).toEqual({
					result: { error: text.slice(0, 512) }
				});
			})
	);
	it.effect('a host tool that declares confirm holds', () =>
		Effect.gen(function* () {
			let ran = 0;
			const commit: HostTool = {
				name: 'workspace_commit',
				description: 'commit',
				behavior: {},
				input: { type: 'object', properties: {} },
				confirm: () => true,
				call: async () => {
					ran++;
					return { ok: true };
				}
			};
			expect(yield* result(yield* ctx({ host_tools: [commit] }), 'workspace_commit', {})).toEqual({
				confirm: true
			});
			expect(ran).toBe(0);
		})
	);
});
describe('run_js over a repository reference', () => {
	const COMMIT = '446c7ac5b0b7d74ae03e546ef2ab3f3a0844f04b',
		NAME = `calc@${COMMIT.slice(0, 12)}`;
	const tree = files_of({
		'src/main.js':
			"const { add } = require('./lib/add');\nconsole.log(JSON.stringify({ sum: add(2, 3), fetch: typeof fetch }));\n",
		'src/lib/add.js': 'module.exports.add = (a, b) => a + b;\n'
	});
	it.effect('reads only its owner’s snapshot of a public repository', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const files = x.engine.files;
			if (!files) return yield* Effect.die(new Error('No file store'));
			const source = yield* files.put(new TextEncoder().encode('the text'), {
				name: 'main.ts',
				mime: 'text/plain'
			});
			const save = (repository: string, access: Json) =>
				storeFile(x, files, {
					name: `${repository}@${COMMIT.slice(0, 12)}`,
					mime: REFERENCE.mime,
					bytes: new TextEncoder().encode(
						JSON.stringify({
							...(access === null ? {} : { access }),
							repository: `https://github.com/east/${repository}`,
							commit: COMMIT,
							digest: repository,
							files: [{ path: 'main.ts', key: source.key, bytes: source.bytes }]
						})
					)
				});
			const open = yield* save('open', 'public');
			expect(yield* result(x, 'read_file', { id: open.id, path: 'main.ts' })).toMatchObject({
				result: expect.stringContaining('the text')
			});
			const bob = { ...x, authority: member({ id: 'bob', admin: true }) };
			expect(yield* result(bob, 'read_file', { id: open.id, path: 'main.ts' })).toMatchObject({
				result: { error: expect.any(String) }
			});
			for (const kept of [
				yield* save('closed', { integration: 'forge', instance: 'east' }),
				yield* save('unsaid', null)
			]) {
				expect(yield* result(x, 'read_file', { id: kept.id, path: 'main.ts' })).toMatchObject({
					result: { error: expect.stringContaining('Fetch it again') }
				});
				expect(yield* result(x, 'run_js', { file: kept.id + '/main.ts' })).toMatchObject({
					result: { error: expect.any(String) }
				});
			}
		})
	);
	it.effect('pins a reference by its file id when two repositories use the same short name', () =>
		Effect.gen(function* () {
			const bundled: string[] = [];
			const x = yield* ctx(
				{},
				{
					bundler: {
						bundle: (request) =>
							Effect.sync(() => {
								bundled.push(request.digest);
								return { errors: [] };
							})
					}
				}
			);
			const files = x.engine.files;
			if (!files) return yield* Effect.die(new Error('No file store'));
			const name = 'mirror@aaaaaaaaaaaa';
			const make = Effect.fnUntraced(function* (owner: string) {
				const path = 'calc.ts';
				const bytes = new TextEncoder().encode('export const value = "' + owner + '";');
				const file = yield* files.put(bytes, { name: path, mime: 'text/plain' });
				const digest = tree_digest([[path, bytes]]);
				const index = {
					access: 'public',
					repository: 'https://github.com/' + owner + '/mirror',
					commit: 'a'.repeat(40),
					digest,
					files: [{ path, key: file.key, bytes: file.bytes }]
				};
				const snapshot = {
					name,
					mime: REFERENCE.mime,
					bytes: new TextEncoder().encode(JSON.stringify(index))
				};
				const ref = yield* storeFile(x, files, snapshot);
				return { id: ref.id, digest, owner, snapshot };
			});
			const east = yield* make('east');
			yield* storeFile(x, files, east.snapshot);
			const read = (id: string) => result(x, 'read_file', { id, path: 'calc.ts' });
			expect(yield* read(name)).toMatchObject({ result: expect.stringContaining('"east"') });
			const west = yield* make('west');
			const ambiguity = { result: { error: expect.stringContaining('file id') } };
			expect(yield* read(name)).toMatchObject(ambiguity);
			expect(yield* result(x, 'run_js', { file: name + '/calc.ts' })).toMatchObject(ambiguity);
			expect(bundled).toEqual([]);
			for (const ref of [east, west]) {
				const page = yield* read(ref.id);
				expect(page).toMatchObject({ result: expect.stringContaining('"' + ref.owner + '"') });
				expect(page).toMatchObject({
					result: expect.stringContaining(
						`${ref.id}/calc.ts" (https://github.com/${ref.owner}/mirror @ ${'a'.repeat(40)}), lines 1-1`
					)
				});
				expect(yield* result(x, 'read_file', { id: ref.id + '/calc.ts' })).toMatchObject({
					result: expect.stringContaining('"' + ref.owner + '"')
				});
				yield* result(x, 'run_js', { file: ref.id + '/calc.ts' });
				expect(yield* result(x, 'run_js', { file: ref.id + '/calc.ts', http: true })).toMatchObject(
					{
						result: { error: expect.any(String) }
					}
				);
			}
			expect(bundled).toEqual([east.digest, west.digest]);
			const other = { ...x, authority: member({ id: 'other', admin: true }) };
			expect(yield* result(other, 'read_file', { id: east.id })).toMatchObject({
				result: { error: expect.stringContaining('No repository reference') }
			});
			expect(yield* result(other, 'run_js', { file: east.id + '/calc.ts' })).toMatchObject({
				result: { error: expect.stringContaining('No repository reference') }
			});
			expect(bundled).toHaveLength(2);
		})
	);
	it.live("runs a reference's file from its index's tree: no fetch, http refused", () =>
		Effect.gen(function* () {
			const asked: HttpRequest[] = [];
			const http: Http['Service'] = {
				fetch: (request) =>
					Effect.sync(() => {
						asked.push(request);
						return { status: 200, headers: [], body: new Uint8Array() };
					})
			};
			// the host's reference tool as Colony's keeps one: each file by its address, the index as the person's file
			let store: Files['Service'] | undefined;
			const reference: HostTool = {
				name: 'reference',
				description: 'a repository reference',
				behavior: {},
				input: { type: 'object', properties: {} },
				call: (_input, context) =>
					Effect.runPromise(
						Effect.gen(function* () {
							yield* Effect.sleep('20 millis');
							const files = store;
							if (files === undefined) return yield* Effect.die(new Error('no files'));
							const listed = yield* Effect.forEach(tree, ([path, bytes]) =>
								Effect.map(files.put(bytes, { name: path, mime: 'text/plain' }), (blob) => ({
									path,
									key: blob.key,
									bytes: blob.bytes
								}))
							);
							const index = {
								access: 'public',
								repository: 'https://github.com/acme/calc',
								commit: COMMIT,
								digest: tree_digest(tree),
								files: listed
							};
							const blob = yield* files.put(new TextEncoder().encode(JSON.stringify(index)), {
								name: NAME,
								mime: REFERENCE.mime
							});
							context.keep?.({ ...blob, name: NAME });
							return { reference: NAME };
						})
					)
			};
			// the bundler stands in: what it is handed is the reference's tree, at the asked entry
			const bundled: { entry: string; paths: string[] }[] = [];
			const service: Bundler['Service'] = {
				bundle: (request) =>
					Effect.sync(() => {
						bundled.push({ entry: request.entry, paths: request.files.map(([path]) => path) });
						return { errors: [] };
					})
			};
			const x = yield* ctx({ host_tools: [reference], inlineMs: 1 }, { bundler: service, http });
			const script = yield* requiredTool(x, 'run_js');
			expect(script.input).toHaveProperty('properties.file');
			expect(script.input).toHaveProperty('properties.args');
			store = x.engine.files;
			yield* result(x, 'reference', {});
			// past the inline wall the file is still recorded, and `wait` hands it over
			const waited = yield* result(x, 'wait', { jobs: [first(x.jobs.pending()).job] });
			expect(waited).toMatchObject({
				result: {
					settled: { result: { reference: NAME, files: [{ name: NAME, mime: REFERENCE.mime }] } }
				}
			});
			const listing = (input: Json) => result(x, 'read_file', input);
			// the index's own file id reads as its name: the tree
			const kept = Schema.decodeUnknownSync(
				Schema.Struct({
					result: Schema.Struct({
						settled: Schema.Struct({
							result: Schema.Struct({ files: Schema.Array(Schema.Struct({ id: Schema.String })) })
						})
					})
				})
			)(waited);
			expect(yield* listing({ id: first(kept.result.settled.result.files).id })).toMatchObject({
				result: expect.stringContaining('src/lib/add.js')
			});
			// a listing names each file by the id read_file takes back
			expect(yield* listing({ id: `${NAME}/src/lib` })).toMatchObject({
				result: expect.stringContaining(`${NAME}/src/lib/add.js`)
			});
			expect(yield* listing({ id: `${NAME}/src/lib/`, find: 'a + b' })).toMatchObject({
				result: `${NAME}/src/lib/add.js:1: module.exports.add = (a, b) => a + b;`
			});
			// Searching a second page advances by matching lines, even when one line contains the term twice.
			expect(
				yield* listing({ id: NAME, path: 'src/main.js', find: 'add', limit: 1 })
			).toMatchObject({
				result: expect.stringContaining('Continue with offset: 2')
			});
			expect(
				yield* listing({ id: NAME, path: 'src/main.js', find: 'add', offset: 2 })
			).toMatchObject({
				result: expect.stringMatching(new RegExp(`^${NAME}/src/main\\.js:2: console\\.log`))
			});
			// Attachments and repository references share the id + path form.
			for (const id of [NAME, first(kept.result.settled.result.files).id]) {
				expect(yield* listing({ id, path: 'src/main.js', find: 'console.log' })).toMatchObject({
					result: expect.stringMatching(new RegExp(`^${id}/src/main\\.js:2: console\\.log`))
				});
				expect(yield* listing({ id, path: 'absent.txt' })).toEqual({
					result: { error: `${id} has no file 'absent.txt'.` }
				});
			}
			// The same paging and filtering controls apply to a repository's folders and individual files.
			expect(yield* listing({ id: NAME, limit: 1 })).toMatchObject({
				result: expect.stringContaining('Continue reading with offset: 2')
			});
			expect(yield* listing({ id: NAME, offset: 2, limit: 1 })).toMatchObject({
				result: expect.not.stringContaining('src/main.js')
			});
			expect(yield* listing({ id: `${NAME}/src/main.js`, find: 'console.log' })).toMatchObject({
				result: expect.stringMatching(new RegExp(`^${NAME}/src/main\\.js:2: console\\.log`))
			});
			expect(yield* listing({ id: `${NAME}/src/main.js`, find: 'missing' })).toMatchObject({
				result: `Nothing in ${NAME}/src/main.js holds 'missing'.`
			});
			expect(yield* listing({ id: `${NAME}/tests` })).toEqual({
				result: { error: `${NAME} has no file 'tests'.` }
			});
			const run = (input: Json) => result(x, 'run_js', input);
			yield* run({ file: `${NAME}/src/main.js` });
			expect(bundled).toEqual([{ entry: 'src/main.js', paths: tree.map(([path]) => path) }]);
			expect(yield* run({ file: `${NAME}/src/main.js`, http: true })).toEqual({
				result: {
					error: "A repository reference's file runs without fetch: run it without http."
				}
			});
			expect(yield* run({ file: `${NAME}/src/none.js` })).toEqual({
				result: { error: `The reference ${NAME} has no text file 'src/none.js'.` }
			});
			expect(yield* run({ file: 'other@0123456789ab/src/main.js' })).toEqual({
				result: {
					error:
						"No repository reference 'other@0123456789ab' is yours: bring it in with reference first."
				}
			});
			expect(asked).toEqual([]);
		})
	);
});
describe('a sub-agent', () => {
	it.effect(
		'has no plan or sub-agents of its own: one level deep, and its question goes to its delegating agent',
		() =>
			Effect.gen(function* () {
				expect(yield* names(yield* ctx({ mode: 'plan' }))).toContain('update_plan');
				const parent = yield* ctx({ delegation: true, agents: ['general', 'envoy-1'] });
				expect(yield* names(parent)).toContain('task');
				expect(yield* names(parent)).not.toContain('task_read');
				expect(yield* names(parent)).not.toContain('task_stop');
				// a guessed type is refused with the real list; a task answers at once with its id
				expect(
					yield* result(parent, 'task', {
						description: 'Check',
						prompt: 'Check it',
						subagent_type: 'explore'
					})
				).toMatchObject({
					result: {
						error: expect.stringContaining(
							'Unknown agent type: explore is not a valid agent type. Agent types: general, envoy-1'
						)
					}
				});
				expect(
					yield* result(parent, 'task', {
						description: 'Check',
						prompt: 'Check it',
						subagent_type: 'general'
					})
				).toMatchObject({
					result: expect.stringMatching(
						/^<task id="child" state="running">\n<summary>Background task started<\/summary>/
					)
				});
				expect(yield* result(parent, 'task', { action: 'read', task_id: 'child' })).toMatchObject({
					result: expect.any(Object)
				});
				expect(yield* result(parent, 'task', { action: 'stop', task_id: 'child' })).toMatchObject({
					result: expect.any(Object)
				});
				// without an id, read lists its sub-agents
				expect(yield* result(parent, 'task', { action: 'read' })).toEqual({
					result: { tasks: [] }
				});
				expect(yield* result(parent, 'task', { action: 'stop' })).toMatchObject({
					result: { error: expect.stringContaining('task_id') }
				});
				const child = [
					...(yield* names(yield* ctx({ mode: 'plan', child: true }))),
					...(yield* names(yield* ctx({ child: true })))
				];
				for (const n of [
					'update_plan',
					'task',
					'act',
					'run',
					'decide',
					'settings',
					'page',
					'connect'
				])
					expect(child).not.toContain(n);
				expect(child).toEqual(expect.arrayContaining(['wait', 'ask']));
				// it writes and starts what the person may; decisions and settings stay with its delegating agent
				const working = yield* ctx({ child: true });
				const { api } = yield* catalogue(working);
				for (const call of ['  create: Save<', 'ctx.runs: {']) expect(api).toContain(call);
				for (const call of ['decide(', '  settings;', 'stop(']) expect(api).not.toContain(call);
				const childHost = yield* names(
					yield* ctx({
						child: true,
						mcpTools: [
							{
								instance: 'ext',
								server: 'ext',
								label: 'Ext',
								scope: 'workspace' as const,
								name: 'send',
								description: 'send',
								input: { type: 'object' },
								ask: true
							}
						],
						host_tools: [
							{
								name: 'workspace_merge',
								description: 'merge',
								studio: 'merge',
								behavior: {},
								input: { type: 'object', properties: {} },
								call: async () => ({ ok: true })
							},
							{
								name: 'confirmed_tool',
								description: 'confirmed',
								behavior: {},
								input: { type: 'object', properties: {} },
								confirm: () => true,
								call: async () => ({ ok: true })
							},
							{
								name: 'workspace_test',
								description: 'test',
								child: false,
								behavior: {},
								input: { type: 'object', properties: {} },
								call: async () => ({ ok: true })
							},
							{
								name: 'workspace_edit',
								description: 'edit',
								behavior: { source_edit: true },
								input: { type: 'object', properties: {} },
								call: async () => ({ ok: true })
							}
						],
						draft: { files: async () => [], read: async () => null }
					})
				);
				for (const n of ['mcp', 'workspace_merge', 'confirmed_tool', 'workspace_test'])
					expect(childHost).not.toContain(n);
				expect(childHost).toContain('workspace_edit');
				expect(
					yield* result(yield* ctx({ child: true }), 'ask', { question: 'Which one?' })
				).toEqual({
					result: { asked: true, to: 'the delegating agent' }
				});
				// a child's fixed list leaves the delegation, planning and approval-gated tools out
				const fixed = (yield* catalogue(yield* ctx({ child: true }))).direct.map((t) => t.name);
				for (const n of [
					'task',
					'update_plan',
					'act',
					'run',
					'decide',
					'settings',
					'page',
					'connect'
				])
					expect(fixed).not.toContain(n);
			})
	);
});
describe('runs and logs', () => {
	const runs = (x: ToolContext) =>
		x.engine.db.write({
			text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, attempts, results, error, actor, finished_at) VALUES
			('r1', 'billing.invoice', '{"month":"09"}', '2026-09-20T01:00:00Z', 'schedule', 0, 'succeeded', 1, '[]', NULL, NULL, '2026-09-20T01:00:05Z'),
			('r2', 'billing.invoice', '{"month":"10"}', '2026-09-21T01:00:00Z', 'schedule', 0, 'failed', 2, '[{"attempt":1,"at":"2026-09-21T01:00:04Z","state":"failed","error":{"code":"timeout"}},{"attempt":2,"at":"2026-09-21T01:00:09Z","state":"failed","error":{"code":"guest","message":"boom"}}]', '{"code":"guest","message":"boom"}', NULL, '2026-09-21T01:00:09Z'),
			('r3', 'billing.dunning', '{}', '2026-09-22T01:00:00Z', 'start', 0, 'queued', 0, '[]', NULL, NULL, NULL),
			('r4', 'tidy', '{"secret":1}', '2026-09-23T01:00:00Z', 'start', 0, 'stopped', 1, '[]', '{"code":"stopped","message":"The run was stopped."}', $1, '2026-09-23T01:00:01Z'),
			('r5', 'tidy', '{}', '2026-09-24T01:00:00Z', 'start', 0, 'succeeded', 1, '[]', NULL, 'member:someone-else', NULL)
		ON CONFLICT (id) DO NOTHING`,
			params: [actor_ref(member().actor)]
		});
	const ids = (answer: unknown) =>
		Schema.decodeUnknownSync(
			Schema.Struct({
				result: Schema.Struct({
					rows: Schema.Array(Schema.Struct({ id: Schema.String })),
					next: Schema.NullOr(Schema.String)
				})
			})
		)(answer).result;
	it.effect(
		'lists runs by automation, status and time, pages with the cursor, and hides what the actor may not read',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx();
				yield* runs(x);
				const all = ids(yield* result(x, 'runs', {}));
				expect(all.rows.map((r) => r.id)).toEqual(['r5', 'r4', 'r3', 'r2', 'r1']);
				expect(
					ids(yield* result(x, 'runs', { automation: 'billing.invoice' })).rows.map((r) => r.id)
				).toEqual(['r2', 'r1']);
				for (const [where, found] of [
					[{ status: { eq: 'failed' } }, ['r2']],
					[{ status: { eq: 'stopped' } }, ['r4']],
					[{ cause: { eq: 'schedule' } }, ['r2', 'r1']],
					[{ due_at: { gte: '2026-09-21T00:00:00Z', lt: '2026-09-23T00:00:00Z' } }, ['r3', 'r2']],
					// a run kept no longer is no row, as of any read
					[{ id: { eq: 'gone' } }, []]
				] as const)
					expect(ids(yield* result(x, 'runs', { where })).rows.map((r) => r.id)).toEqual(found);
				const one = ids(yield* result(x, 'runs', { limit: 2 }));
				expect([one.rows.map((r) => r.id), one.next !== null]).toEqual([['r5', 'r4'], true]);
				const two = ids(yield* result(x, 'runs', { limit: 2, after: one.next ?? '' }));
				const three = ids(yield* result(x, 'runs', { limit: 2, after: two.next ?? '' }));
				expect([two.rows.map((r) => r.id), three.rows.map((r) => r.id), three.next]).toEqual([
					['r3', 'r2'],
					['r1'],
					null
				]);
				expect(yield* result(x, 'runs', { where: { status: { eq: 'failed' } } })).toMatchObject({
					result: {
						rows: [
							{
								id: 'r2',
								status: 'failed',
								attempt_count: 2,
								error: { code: 'guest', message: 'boom' },
								input: { month: '10' },
								attempts: [{ error: { code: 'timeout' } }, { error: { code: 'guest' } }],
								finished_at: expect.stringContaining('2026-09-21')
							}
						]
					}
				});
				// a run's log is the log's, asked by run
				logRows(x, [
					{
						at: '2026-09-21T01:00:00.000Z',
						severity: 'error',
						event: 'console',
						invocation: 'r2:2',
						run: 'r2',
						attributes: { automation: 'billing.invoice', level: 'error', line: 'boom' }
					},
					{
						at: '2026-09-21T01:00:00.000Z',
						severity: 'info',
						event: 'console',
						invocation: 'r1:1',
						run: 'r1',
						attributes: {}
					}
				]);
				expect(yield* result(x, 'logs', { run: 'r2' })).toMatchObject({
					result: {
						rows: [
							{
								event: 'console',
								level: 'error',
								automation: 'billing.invoice',
								attributes: { line: 'boom' }
							}
						],
						next: null
					}
				});
				expect(yield* result(x, 'runs', { after: 'nope' })).toEqual({
					result: { error: 'runs.list: after is the next a page answered.' }
				});
				// a member holding billing.invoice: its runs in full, a run they started with its result, nobody else's
				const holder = yield* ctx({ authority: { ...member(), automations: ['billing.invoice'] } });
				yield* runs(holder);
				expect(ids(yield* result(holder, 'runs', {})).rows.map((r) => r.id)).toEqual([
					'r4',
					'r2',
					'r1'
				]);
				const one_of = (id: string) => result(holder, 'runs', { where: { id: { eq: id } } });
				expect(yield* one_of('r1')).toMatchObject({
					result: { rows: [{ input: { month: '09' } }] }
				});
				expect(yield* one_of('r4')).toMatchObject({
					result: {
						rows: [{ status: 'stopped', error: { code: 'stopped' }, input: { secret: 1 } }]
					}
				});
				expect(yield* one_of('r5')).toEqual({ result: { rows: [], next: null } });
				// and the log of the runs they see in full alone
				expect(yield* result(holder, 'logs', { run: 'r2' })).toMatchObject({
					result: { next: null }
				});
				for (const asked of [{ run: 'r5' }, {}])
					expect(yield* result(holder, 'logs', asked)).toMatchObject({
						result: { error: expect.stringContaining('Only an administrator reads the log') }
					});
			})
	);
	it.effect('stops a run the person sees in full, once they confirm', () =>
		Effect.gen(function* () {
			const stopped: string[] = [];
			const x = yield* ctx(
				{},
				{
					stopRun: (_authority, id) =>
						Effect.sync(() => {
							stopped.push(id);
							return Option.none();
						})
				}
			);
			expect(yield* result(x, 'stop_run', { id: 'r3' })).toMatchObject({
				confirm: true,
				input: { id: 'r3' }
			});
			expect(stopped).toEqual([]);
			expect(yield* result({ ...x, approved: () => true }, 'stop_run', { id: 'r3' })).toEqual({
				result: { error: 'You see no run r3 in full, so you cannot stop it.' }
			});
			expect(stopped).toEqual(['r3']);
		})
	);
	it.effect('a filter its rows do not take is refused, never answered with silence', () =>
		Effect.gen(function* () {
			const audit = yield* audit_shape(memory_audit().port).pipe(Effect.provide(BunCrypto.layer));
			const x = yield* ctx({}, { audit });
			for (const name of ['runs', 'logs', 'audit'])
				expect(yield* result(x, name, { colour: 'red' }), name).toMatchObject({
					result: { error: expect.stringContaining('Expected no excess property\n  at ["colour"]') }
				});
		})
	);
	it.effect("a run's values come whole: the transcript, not the ledger, bounds what is shown", () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const big = { text: 'x'.repeat(6_000) };
			yield* x.engine.db.write({
				text: `INSERT INTO sys_run (id, automation, input, due_at, cause, depth, state, attempts, results, error, actor, finished_at)
				VALUES ('rb', 'billing.invoice', $1::jsonb, '2026-09-25T01:00:00Z', 'start', 0, 'succeeded', 1, '[]', NULL, NULL, NULL)`,
				params: [JSON.stringify(big)]
			});
			const answer = Schema.decodeUnknownSync(
				Schema.Struct({
					result: Schema.Struct({
						rows: Schema.Tuple([Schema.Struct({ input: Schema.Struct({ text: Schema.String }) })])
					})
				})
			)(yield* result(x, 'runs', { where: { id: { eq: 'rb' } } }));
			expect(answer.result.rows[0].input.text).toBe(big.text);
		})
	);
	it.effect(
		'reads the runtime log by level, text, run and time, newest first, for administrators only',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx();
				yield* runs(x);
				logRows(x, [
					{
						at: '2026-09-21T01:00:01.000Z',
						severity: 'info',
						event: 'console',
						invocation: 'r2:1',
						run: 'r2',
						attributes: { automation: 'billing.invoice', line: 'starting' }
					},
					{
						at: '2026-09-21T01:00:02.000Z',
						severity: 'warn',
						event: 'facility.failed',
						invocation: 'r2:1',
						run: 'r2',
						attributes: { facility: 'http', automation: 'billing.invoice' }
					},
					{
						at: '2026-09-21T01:00:03.000Z',
						severity: 'error',
						event: 'console',
						invocation: 'r2:2',
						run: 'r2',
						attributes: { automation: 'billing.invoice', line: 'y'.repeat(3000) }
					},
					{
						at: '2026-09-22T01:00:00.000Z',
						severity: 'info',
						event: 'connection.read_failed',
						invocation: 'a1',
						attributes: {
							by: 'connection',
							connection: 'crm',
							person: 'u-none',
							message: 'Wrong password'
						}
					}
				]);
				const events = (input: Json) =>
					Effect.map(
						result(x, 'logs', input),
						(answer) =>
							Schema.decodeUnknownSync(
								Schema.Struct({
									result: Schema.Struct({
										rows: Schema.Array(
											Schema.Struct({
												id: Schema.String,
												event: Schema.String,
												level: Schema.String,
												automation: Schema.NullOr(Schema.String),
												attributes: Schema.Json
											})
										),
										next: Schema.NullOr(Schema.String)
									})
								})
							)(answer).result
					);
				expect((yield* events({ level: 'warn' })).rows.map((l) => l.level)).toEqual([
					'error',
					'warn'
				]);
				expect((yield* events({ text: 'STARTING' })).rows.map((l) => l.event)).toEqual(['console']);
				expect((yield* events({ run: 'r2' })).rows).toHaveLength(3);
				expect((yield* events({ automation: 'billing.invoice' })).rows).toHaveLength(3);
				// what one connection, or one person's own account, ran into
				for (const of of [
					{ connection: 'crm' },
					{ by: 'connection' },
					{ person: 'u-none', connection: 'crm' }
				])
					expect((yield* events(of)).rows.map((l) => l.event)).toEqual(['connection.read_failed']);
				expect((yield* events({ person: 'u-none', connection: 'other' })).rows).toEqual([]);
				expect(
					(yield* events({
						since: '2026-09-21T01:00:02Z',
						until: '2026-09-22T00:00:00Z'
					})).rows.map((l) => l.level)
				).toEqual(['error', 'warn']);
				const newest = (yield* events({ run: 'r2' })).rows[0];
				// a log line's attributes come whole, its long line among them, and who made it beside them
				expect(newest).toMatchObject({
					automation: 'billing.invoice',
					attributes: { line: 'y'.repeat(3000) }
				});
				const page = yield* events({ run: 'r2', limit: 2 });
				expect(
					(yield* events({ run: 'r2', after: page.next ?? '' })).rows.map((l) => l.event)
				).toEqual(['console']);
			})
	);
	it.effect("reads a connection's lines by its name as by its id", () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const [desk, second] = [randomUUID(), randomUUID()];
			const connect = (id: string, name: string) =>
				x.engine.db.write({
					text: "INSERT INTO sys_integration (id, integration, name) VALUES ($1, 'telegram', $2)",
					params: [id, name]
				});
			const read = (connection: string) =>
				Effect.map(result(x, 'logs', { connection }), (answer) => JSON.stringify(answer));
			yield* connect(desk, 'Front Desk');
			logRows(x, [
				{
					at: '2026-09-20T01:00:00.000Z',
					severity: 'info',
					event: 'desk.read',
					invocation: 'a2',
					attributes: { by: 'connection', connection: desk }
				}
			]);
			for (const connection of [desk, 'front desk', 'telegram'])
				expect(yield* read(connection), connection).toContain('"event":"desk.read"');
			expect(yield* read('back desk')).not.toContain('desk.read');
			yield* connect(second, 'Back Desk');
			expect(yield* read('telegram')).toContain(
				"2 connections are called 'telegram'. Give one's id: "
			);
			yield* x.engine.db.write({
				text: 'DELETE FROM sys_integration WHERE id IN ($1, $2)',
				params: [desk, second]
			});
		})
	);
});

describe('host web search', () => {
	const seen: HostToolContext[] = [];
	const host = (name: string): HostTool => ({
		name,
		description: name,
		behavior: {},
		input: { type: 'object', properties: {} },
		read_only: true,
		call: async (_input, context) => {
			seen.push(context);
			return { ok: name };
		}
	});
	const host_tools = [host('web_search')];
	it.effect(
		'a host that cannot serve a call answers code unavailable; another failure only its message',
		() =>
			Effect.gen(function* () {
				const failing = (name: string, thrown: unknown): HostTool => ({
					...host(name),
					call: () => Promise.reject(thrown)
				});
				const x = yield* ctx({
					host_tools: [
						failing('down', { kind: 'unavailable', facility: 'sandbox', reason: 'not running' }),
						failing('broke', new Error('boom'))
					]
				});
				expect(yield* result(x, 'down', {})).toEqual({
					result: { error: 'not running', code: 'unavailable' }
				});
				expect(yield* result(x, 'broke', {})).toEqual({ result: { error: 'boom' } });
			})
	);
	it.effect('a schema the validator cannot follow never ends the turn', () =>
		Effect.gen(function* () {
			const dangling: HostTool = {
				...host('dangling'),
				input: { type: 'object', properties: { x: { $ref: '#/$defs/Gone' } } }
			};
			expect(yield* result(yield* ctx({ host_tools: [dangling] }), 'dangling', { x: 1 })).toEqual({
				result: { ok: 'dangling' }
			});
		})
	);
	it.effect('the host call carries the turn question', () =>
		Effect.gen(function* () {
			seen.length = 0;
			yield* result(yield* ctx({ host_tools, question: 'who won?' }), 'web_search', {});
			expect(seen.map((c) => c.question)).toEqual(['who won?']);
		})
	);
	it.effect(
		'never picks between two connections by row order or retries an unavailable grant',
		() =>
			Effect.gen(function* () {
				const native = yield* workspace;
				const db = Context.get(native, TenantDb);
				const sealed = yield* credentials(db, Context.get(native, Secrets)).pipe(
					Effect.provide(BunCrypto.layer)
				);
				const east = 'a-' + randomUUID(),
					west = 'b-' + randomUUID();
				const sent: string[] = [];
				const http: Http['Service'] = {
					fetch: (request) =>
						Effect.sync(() => {
							sent.push(Object.fromEntries(request.headers)['authorization'] ?? '');
							return { status: 404, headers: [], body: new Uint8Array() };
						})
				};
				const probe: HostTool = {
					...host('lookup'),
					call: async (input, context, signal) => {
						const request = {
							method: 'GET',
							path: '/repos/acme/calc',
							max_bytes: 4096,
							...Schema.decodeUnknownSync(
								Schema.Struct({ instance: Schema.optionalKey(Schema.String) })
							)(input)
						};
						const answer = await context.request?.('forge', request, signal);
						return { status: answer?.status ?? null };
					},
					input: { type: 'object', properties: { instance: { type: 'string' } } }
				};
				const x = yield* ctx({ host_tools: [probe] }, { credentials: sealed, http });
				const lookup = (instance?: string) =>
					result(x, 'lookup', instance === undefined ? {} : { instance });
				for (const [id, name] of [
					[west, 'west'],
					[east, 'east']
				] as const) {
					yield* db.write({
						text: "INSERT INTO sys_integration (id, integration, name, active) VALUES ($1, 'forge', $2, true)",
						params: [id, name]
					});
					yield* sealed.write(id, null, new Map([['credential', { token: name }]]));
				}
				expect(yield* lookup()).toMatchObject({
					result: { error: expect.stringContaining('instance') }
				});
				expect(sent).toEqual([]);
				for (const id of [west, east])
					expect(yield* lookup(id)).toMatchObject({ result: { status: 404 } });
				expect(sent).toEqual(['Bearer west', 'Bearer east']);
				yield* db.write({
					text: 'UPDATE sys_integration SET active = false WHERE id = $1',
					params: [west]
				});
				expect(yield* lookup(west)).toMatchObject({
					result: { error: expect.stringContaining('unavailable') }
				});
				const plain = { ...x, authority: member({ tools: ['lookup'] }) };
				expect(yield* result(plain, 'lookup', { instance: east })).toMatchObject({
					result: { error: expect.stringContaining('unavailable') }
				});
				// Revoked between the database lookup and the credential read.
				const revoked = yield* ctx(
					{ host_tools: [probe] },
					{
						credentials: {
							...sealed,
							read: (id) =>
								sealed
									.read(id)
									.pipe(Effect.map((saved) => ({ ...saved, row: { ...saved.row, active: false } })))
						},
						http
					}
				);
				expect(yield* result(revoked, 'lookup', { instance: east })).toMatchObject({
					result: { error: expect.stringContaining('unavailable') }
				});
				expect(sent).toHaveLength(2);
				expect(yield* lookup()).toMatchObject({ result: { status: 404 } });
				expect(sent).toEqual(['Bearer west', 'Bearer east', 'Bearer east']);
				yield* db.write({
					text: 'DELETE FROM sys_integration WHERE id IN ($1, $2)',
					params: [east, west]
				});
			})
	);
	it.effect(
		"a host tool requests through the actor's connection, signed host-side: it never reads the token, and the connection's allow binds it",
		() =>
			Effect.gen(function* () {
				const native = yield* workspace;
				const db = Context.get(native, TenantDb);
				const sealed = yield* credentials(db, Context.get(native, Secrets)).pipe(
					Effect.provide(BunCrypto.layer)
				);
				const instance = randomUUID(),
					TOKEN = 'TEST-0000000000';
				yield* db.write({
					text: `INSERT INTO sys_integration (id, integration, name, active) VALUES ($1, 'forge', 'Forge', true)`,
					params: [instance]
				});
				yield* sealed.write(instance, null, new Map([['credential', { token: TOKEN }]]));
				const sent: HttpRequest[] = [];
				const http: Http['Service'] = {
					fetch: (request) =>
						Effect.sync(() => {
							sent.push(request);
							return { status: 200, headers: [], body: new Uint8Array([0x1f, 0x8b]) };
						})
				};
				const attempt = (
					context: HostToolContext,
					integration: string,
					method: string,
					path: string
				) =>
					context.request === undefined
						? Promise.resolve('no request')
						: context
								.request(
									integration,
									{ method, path, max_bytes: 1024 },
									new AbortController().signal
								)
								.then(
									(response) => (response === undefined ? 'not connected' : response.status),
									(error: unknown) => (error instanceof Error ? error.message : 'refused')
								);
				const probe: HostTool = {
					...host('probe'),
					call: async (_, context) => ({
						keys: Object.keys(context).toSorted(),
						tarball: await attempt(context, 'forge', 'GET', '/repos/acme/calc/tarball/main'),
						post: await attempt(context, 'forge', 'POST', '/repos/acme/calc/issues'),
						issues: await attempt(context, 'forge', 'GET', '/repos/acme/calc/issues'),
						escape: await attempt(context, 'forge', 'GET', '../user/repos'),
						absent: await attempt(context, 'absent', 'GET', '/')
					})
				};
				const x = yield* ctx({ host_tools: [probe] }, { credentials: sealed, http });
				const answer = yield* result(x, 'probe', {});
				expect(answer).toMatchObject({
					result: {
						tarball: 200,
						post: expect.stringContaining('does not allow POST /repos/acme/calc/issues'),
						issues: expect.stringContaining('does not allow GET /repos/acme/calc/issues'),
						escape: expect.stringContaining("leaves the integration's base URL"),
						absent: 'not connected'
					}
				});
				// the tool's context holds no credential, and nothing it answered names the token
				expect(JSON.stringify(answer)).not.toContain('"credential"');
				expect(JSON.stringify(answer)).not.toContain(TOKEN);
				// only the allowed request reached the network, signed there
				expect(
					sent.map((r) => [r.method, r.url, Object.fromEntries(r.headers)['authorization']])
				).toEqual([
					['GET', 'https://forge.example/repos/acme/calc/tarball/main', `Bearer ${TOKEN}`]
				]);
				// a paused connection holds nothing
				yield* db.write({
					text: 'UPDATE sys_integration SET active = false WHERE id = $1',
					params: [instance]
				});
				expect(yield* result(x, 'probe', {})).toMatchObject({
					result: { tarball: 'not connected' }
				});
				// a workspace connection lends its token to an administrator's host tools alone, unless its definition lends it
				yield* db.write({
					text: 'UPDATE sys_integration SET active = true WHERE id = $1',
					params: [instance]
				});
				const plain = yield* ctx(
					{ host_tools: [probe], authority: member({ tools: ['probe'] }) },
					{ credentials: sealed, http }
				);
				expect(yield* result(plain, 'probe', {})).toMatchObject({
					result: { tarball: 'not connected' }
				});
				expect(sent).toHaveLength(1);
				yield* db.write({ text: 'DELETE FROM sys_integration WHERE id = $1', params: [instance] });
			})
	);
});

describe('approvals, record history and the audit trail', () => {
	const created = Effect.fnUntraced(function* (x: ToolContext) {
		const answer = Schema.decodeUnknownSync(
			Schema.Struct({
				more: Schema.Struct({
					stored: Schema.Struct({
						tasks: Schema.Struct({ rows: Schema.Array(Schema.Struct({ id: Schema.String })) })
					})
				})
			})
		)(
			yield* result({ ...x, approved: () => true }, 'act', {
				acts: { 'tasks.create': [{ title: 'audited' }] }
			})
		);
		return first(answer.more.stored.tasks.rows).id;
	});
	it.effect(
		'record history names who changed a record by their label to a reader, and answers none to one who cannot read it',
		() =>
			Effect.gen(function* () {
				const ada = '0199a000-0000-4000-8000-00000000ada1';
				// its own turn: an invocation's ids derive from it, so this create is not a replay of another test's
				const admin = yield* ctx({ turn: 'ada', authority: member({ admin: true, id: ada }) });
				yield* admin.engine.db.write({
					text: "INSERT INTO sys_user (id, email, name, kind, admin) VALUES ($1, 'ada@example.test', 'Ada Lovelace', 'staff', true) ON CONFLICT DO NOTHING",
					params: [ada]
				});
				const id = yield* created(admin);
				expect(yield* result(admin, 'record_history', { model: 'tasks', id })).toMatchObject({
					result: [{ revision: 1, actor: { kind: 'member' }, changed: { title: 'audited' } }]
				});
				// staff may create tasks but read none: no history either
				const staff = yield* ctx({
					authority: Effect.runSync(
						compile_authority(
							manifest,
							{ actor: member().actor, admin: false, policies: ['staff'] },
							's'
						)
					)
				});
				expect(yield* result(staff, 'record_history', { model: 'tasks', id })).toEqual({
					result: []
				});
			})
	);
	it.effect(
		'approvals are judged by whether the person reads the record, as their own screens are',
		() =>
			Effect.gen(function* () {
				const id = yield* created(yield* ctx());
				const seen: boolean[] = [];
				const approvals: Partial<AgentEngine['approvals']> = {
					list: (_filter, _authority, readable) =>
						Effect.map(readable([['tasks', id]]), (can) => {
							seen.push(...can);
							return [];
						}),
					view: () => Effect.succeed(Option.none())
				};
				const staff = Effect.runSync(
					compile_authority(
						manifest,
						{ actor: member().actor, admin: false, policies: ['staff'] },
						's'
					)
				);
				for (const authority of [member({ admin: true }), staff])
					expect(yield* result(yield* ctx({ authority }, { approvals }), 'approvals', {})).toEqual({
						result: []
					});
				expect(seen).toEqual([true, false]);
			})
	);
	it.effect('query takes the shapes its reference states: order_by keyed by the field', () =>
		Effect.gen(function* () {
			const x = yield* ctx();
			const { api } = yield* catalogue(x);
			expect(api).toContain('Order = Field | { [Field]: "asc" | "desc" }');
			expect(
				yield* result(x, 'query', {
					model: 'tasks',
					read: { name: 'default', order_by: [{ title: 'desc' }] }
				})
			).toMatchObject({ result: { rows: expect.any(Array) } });
			// `field` is no field's name: the field names the key
			expect(
				yield* result(x, 'query', {
					model: 'tasks',
					read: { name: 'default', order_by: [{ field: 'title' }] }
				})
			).toMatchObject({ result: { error: expect.stringContaining("'field' is asc or desc") } });
		})
	);
	it.effect('only an administrator reads the audit trail', () =>
		Effect.gen(function* () {
			const audit = yield* audit_shape(memory_audit().port).pipe(Effect.provide(BunCrypto.layer));
			const admin = yield* ctx({}, { audit });
			expect(yield* result(admin, 'audit', { limit: 5 })).toEqual({
				result: { rows: [], next: null }
			});
			for (const x of [
				yield* ctx({ authority: member() }, { audit }),
				yield* ctx({ authority: member({ admin: true, external: true }) }, { audit }),
				yield* ctx()
			])
				expect(yield* onCtx(x, 'audit')).toBe(false);
		})
	);
});

it.effect('offers only bound ledgers in the script API', () =>
	Effect.gen(function* () {
		const audit = yield* audit_shape(memory_audit().port).pipe(Effect.provide(BunCrypto.layer));
		for (const [x, trail] of [
			[yield* ctx({}, { audit }), true],
			[yield* ctx(), false],
			[yield* ctx({ authority: member() }, { audit }), false],
			[yield* ctx({ authority: member({ admin: true, external: true }) }, { audit }), false]
		] as const) {
			const c = yield* catalogue(x);
			for (const [group, bound] of Object.entries({ logs: true, audit: trail, runs: true }))
				expect(yield* onCtx(x, group), group).toBe(bound);
			expect(c.api.replaceAll(/"[^"]*"/g, '')).not.toMatch(/\b(any|unknown)\b/);
		}
	})
);

describe('a transcript row', () => {
	it('holds no NUL, and keeps a backslash that only reads like one', () => {
		expect(storable({ text: 'AC\0\0', code: '\\u0000', [`k\0`]: 1 })).toEqual({
			text: 'AC\ufffd\ufffd',
			code: '\\u0000',
			'k\ufffd': 1
		});
		const clean = { text: 'plain' };
		expect(storable(clean)).toBe(clean);
	});
});

describe('the catalogue', () => {
	it.effect(
		'lists host tools by name for the roles holding them, and one mcp tool for every MCP server',
		() =>
			Effect.gen(function* () {
				const host_calls: HostToolContext[] = [];
				const mcp_calls: { server: string; tool: string; input: Json }[] = [];
				const operation: HostTool = {
					name: 'workspace_lang',
					description: 'Read exported types',
					input: { type: 'object' },
					behavior: {},
					read_only: true,
					source: true,
					call: async (_input, context) => {
						host_calls.push(context);
						return { ok: true };
					}
				};
				const external = {
					instance: 'search',
					server: 'search',
					label: 'Search',
					scope: 'workspace' as const,
					name: 'web_search',
					description: 'Search',
					input: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
					ask: true
				};
				const x = yield* ctx({
					typeService: yield* typingPortFor(manifest),
					host_tools: [operation],
					mcpTools: [external],
					// each MCP call holds for the person's card; these run as approved
					approved: () => true,
					mcp: {
						tools: () => Effect.succeed([external]),
						call: (tool, input) =>
							Effect.sync(() => {
								mcp_calls.push({ server: tool.server, tool: tool.name, input });
								return { result: { ok: true } };
							})
					}
				});
				const offered = yield* catalogue(x);
				const ordinary = yield* catalogue(yield* ctx({ authority: member() }));
				const listed = (c: typeof offered) => c.direct.map(({ name }) => name);
				expect(listed(offered)).toEqual([...listed(ordinary), 'mcp', 'workspace_lang']);
				expect(listed(offered)).toEqual(expect.arrayContaining(['run_js', 'describe_workspace']));
				// A plan cannot call a writing host tool or use the approved MCP operation.
				const planning = yield* catalogue(
					yield* ctx({
						host_tools: [{ ...operation, read_only: false }],
						mcpTools: [external],
						mode: 'plan'
					})
				);
				expect(listed(planning)).not.toContain('workspace_lang');
				expect(planning.index['mcp:search']).toBeUndefined();
				expect(listed(planning)).not.toContain('mcp');
				// the catalogue names the server and its tools on one line; what each does and takes is read on request
				expect(offered.index['mcp:search']).toBe('search (Search) — 1 tool: web_search');
				expect(offered.api).not.toContain('web_search');
				expect(yield* offered.run('describe_workspace', { names: ['mcp:search'] }, 'list')).toEqual(
					{
						result:
							"Search: 1 of 1 tools. describe_workspace 'mcp:search.<tool>' gives one's input.\n- web_search — Search"
					}
				);
				expect(
					yield* offered.run('describe_workspace', { names: ['mcp:search nothing'] }, 'none')
				).toEqual({
					result:
						"Search: 0 of 1 tools hold 'nothing'. describe_workspace 'mcp:search.<tool>' gives one's input."
				});
				expect(yield* offered.run('describe_workspace', { names: ['mcp:other'] }, 'other')).toEqual(
					{
						result: "No MCP server named 'other' that you can use."
					}
				);
				const card =
					'mcp { server: "search", tool: "web_search", input } — Search\ninput: {"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}';
				expect(
					yield* offered.run('describe_workspace', { names: ['mcp:search.web_search'] }, 'describe')
				).toEqual({
					result: card
				});
				expect(
					yield* offered.run('describe_workspace', { names: ['mcp:search.nothing'] }, 'unknown')
				).toEqual({
					result: "search has no tool 'nothing': describe_workspace 'mcp:search' lists its tools."
				});
				expect(host_calls).toEqual([]);
				expect(yield* offered.run('workspace_lang', {}, 'host-call')).toEqual({
					result: { ok: true }
				});
				expect(host_calls).toMatchObject([{ call_id: 'host-call', conversation: x.conv.id }]);
				const call = (server: string, tool: string, input: Json) =>
					offered.run('mcp', { server, tool, input }, 'mcp-call');
				expect(yield* call('search', 'web_search', { q: 'news' })).toEqual({
					result: { ok: true }
				});
				// a call the server would refuse is refused here, with what the tool takes
				expect(yield* call('search', 'web_search', { q: 7 })).toEqual({
					result: {
						error: expect.stringMatching(
							/^Invalid input: .*\nmcp \{ server: "search", tool: "web_search", input \}/s
						)
					}
				});
				expect(yield* call('search', 'nothing', {})).toEqual({
					result: {
						error: "search has no tool 'nothing': describe_workspace 'mcp:search' lists its tools."
					}
				});
				expect(yield* call('other', 'web_search', {})).toEqual({
					result: { error: "No MCP server 'other'. Yours: search." }
				});
				expect(mcp_calls).toEqual([{ server: 'search', tool: 'web_search', input: { q: 'news' } }]);
			})
	);
	it.effect(
		'fixes each audience its own tool list: a channel never sees the source or a browser',
		() =>
			Effect.gen(function* () {
				const listOf = (audience: 'staff' | 'member' | 'channel') =>
					Effect.flatMap(
						ctx({ audience, workspace: { files: async () => [], read: async () => null } }),
						(x) => Effect.map(catalogue(x), (c) => c.direct.map((t) => t.name))
					);
				const channel = yield* listOf('channel'),
					staff = yield* listOf('staff'),
					external = yield* listOf('member');
				for (const hidden of [
					'workspace_read',
					'workspace_grep',
					'workspace_glob',
					'workspace_list_dir',
					'page',
					'view_page'
				])
					expect(channel).not.toContain(hidden);
				expect(channel).toContain('run_js');
				expect(staff).toEqual(expect.arrayContaining(['workspace_read', 'run_js']));
				expect(staff).not.toContain('page');
				expect(staff).not.toContain('update_plan');
				expect(external).not.toContain('workspace_read');
				const plan = yield* catalogue(yield* ctx({ mode: 'plan' }));
				expect(plan.direct.map((t) => t.name)).toContain('update_plan');
				expect(plan.api).not.toContain('act(input');
				expect(plan.api).not.toContain('settings(input');
				const first = yield* catalogue(yield* ctx());
				const again = yield* catalogue(yield* ctx());
				expect(again.direct).toEqual(first.direct);
				expect(again.api).toBe(first.api);
			})
	);
	it('a merge appends only what changed: added or changed lines and removed names, counts past ten', () => {
		const base = {
			'skill:pricing': 'pricing — How we price',
			'model:tasks': 'tasks default = { title: string } · writes create',
			'mcp:search': 'search (Search) — 1 tool: web_search'
		};
		// the first note lists every line, the MCP servers among them
		const whole =
			catalogueNote({ 'type:Tone': 'Tone = "warm" | "cold"', ...base }, undefined) ?? '';
		expect(whole.split('\n').filter((line) => line.startsWith('- '))).toEqual([
			'- pricing — How we price',
			'- Tone = "warm" | "cold"',
			'- tasks default = { title: string } · writes create',
			'- search (Search) — 1 tool: web_search'
		]);
		expect(catalogueNote(base, base)).toBeUndefined();
		const merged = {
			'skill:pricing': 'pricing — How we price now',
			'model:tasks': 'tasks default = { title: string } · writes create',
			'mcp:news': 'news (News) — 1 tool: latest'
		};
		expect(catalogueNote(merged, base)).toBe(
			"[Catalogue changed]\nSkills (skill reads one):\n- pricing — How we price now\nMCP servers (call mcp { server, tool, input }; describe_workspace 'mcp:<server>' lists a server's tools with what each does, 'mcp:<server>.<tool>' gives one's input):\n- news (News) — 1 tool: latest\nRemoved: search"
		);
		const many = Object.fromEntries(
			Array.from({ length: 11 }, (_, n) => [`skill:s${n}`, `s${n} — x`])
		);
		expect(catalogueNote(many, base)).toBe(
			'[Catalogue changed] 11 added, 0 changed, 3 removed: describe_workspace and skill read them.'
		);
	});
	it.effect(
		'for an administrator with no MCP, tools[] and the Code Mode API stay under 21,500 characters and name no model of the workspace',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx(
					{
						workspace: { files: async () => [], read: async () => null },
						delegation: true,
						skills: { authoring: skill_of({ 'SKILL.md': '---\ndescription: x\n---\n' }) }
					},
					{
						browser: browsing(),
						web: { read: (url) => Effect.succeed({ url, title: null, text: '' }) },
						convert: { targets: ['pdf'], convert: () => Effect.succeed(new Uint8Array()) }
					}
				);
				const offered = yield* catalogue(x);
				const texts = [
					...offered.direct.map((t) => `${t.description}${JSON.stringify(t.input)}`),
					offered.api
				];
				expect(texts.join('').length).toBeLessThan(21_500);
				for (const model of Object.keys(manifest.models))
					for (const text of texts) expect(text).not.toContain(model);
			})
	);
});

it.effect(
	'keys work hints to the effective authority, release and committed visible operations',
	() =>
		Effect.gen(function* () {
			const x = yield* ctx({ authority: member() });
			const own = { ...x, conv: { ...x.conv, owner: 'ann' } };
			const scope = required(workScope(own, 'v1'));
			expect(workScope(own, 'v2')).not.toBe(scope);
			for (const team of ['north', 'south'])
				expect(workScope({ ...own, authority: member({ team }) }, 'v1')).not.toBe(scope);
			for (const patch of [
				{ parent: 'parent' },
				{ envoy: 'bridge' },
				{ integration: 'source' },
				{ run: 'task' }
			])
				expect(workScope({ ...own, conv: { ...own.conv, ...patch } }, 'v1')).toBeUndefined();
			for (const authority of [member({ external: true }), member({ id: 'ben' })])
				expect(workScope({ ...own, authority }, 'v1')).toBeUndefined();
			for (const patch of [
				{ child: true },
				{ inApp: false },
				{ authority: { ...own.authority, preview: { by: 'admin', team: null } } }
			])
				expect(workScope({ ...own, ...patch }, 'v1')).toBeUndefined();
			for (let mask = 0; mask < 16; mask++) {
				const visible = (mask & 1) !== 0,
					committed = (mask & 2) !== 0;
				const model = 'item' + (mask >> 2);
				const key = 'model:' + model;
				const receipt = { callable: model + '.create', records: [{ model, id: 'private' }] };
				expect(
					learnedWork(
						{
							...own,
							receipts: [
								{
									...receipt,
									outcome: committed ? 'committed' : 'pending_approval'
								}
							]
						},
						scope,
						visible ? { [key]: model } : {}
					)
				).toEqual(visible && committed ? { learned: { scope, keys: [key] } } : {});
			}
		})
);

it('round trips setup identities without interpreting them as navigation or a second action', () => {
	for (const suffix of [
		'?',
		'#',
		'&setup=secret.set',
		'/../../',
		'文',
		'+',
		'%26',
		'a'.repeat(511)
	]) {
		const record = 'a' + suffix;
		const request = required(setupRequest('api_key.manage', record));
		const url = new URL(systemUiPath(request), 'https://workspace.example');
		expect(url.pathname).toBe('/workspace/connection/api-keys');
		expect(systemUiIntent(url)?.request).toEqual({ capability: 'api_key.manage', record });
		url.pathname = '/workspace/secrets';
		expect(systemUiIntent(url)).toBeNull();
	}
	for (const record of [undefined, '', 'a'.repeat(513), 123])
		expect(setupRequest('api_key.manage', record)).toBeUndefined();
});

describe('connect: the agent makes the connection, the person pairs it on a card', () => {
	it.effect('uses current policy summaries and bound search without scanning a working tree', () =>
		Effect.gen(function* () {
			let walks = 0;
			const source = {
				files: async () => {
					walks++;
					return ['docs/guide.md'];
				},
				read: async () => null
			};
			const policies = Object.fromEntries(
				Array.from({ length: 25 }, (_, index) => [
					'role_' + index,
					{
						...required(manifest.policies['staff']),
						description: 'desk ' + index + '中'.repeat(200)
					}
				])
			);
			const x = yield* ctx({ draft: source }, { manifest: layered({ ...manifest, policies }) });
			const summary = yield* described(x, 'system');
			const line = required(summary.split('\n').find((s) => s.startsWith('Declared policies')));
			const listed = Schema.decodeUnknownSync(
				Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
			)(line.slice(line.indexOf('{')));
			expect(Object.keys(listed)).toEqual(Object.keys(policies).slice(0, 12));
			expect(listed['role_0']).toBe('desk 0' + '中'.repeat(153) + '…');
			expect(summary).toContain('workspace_grep');
			expect(walks).toBe(0);
			expect(
				yield* described({ ...x, draft: undefined, workspace: undefined }, 'system')
			).not.toContain('workspace_grep');
			expect(yield* described({ ...x, authority: member() }, 'system')).toBe(
				'system: nothing you may set up.'
			);
		})
	);
	it.effect('offers only usable forms as the workspace gains policies and connections', () =>
		Effect.gen(function* () {
			const x = yield* ctx({}, { manifest: layered({ ...manifest, policies: {} }) });
			const initial = yield* described(x, 'system');
			expect(initial).toContain('Define a workspace policy');
			expect(initial).toContain('envoys: []');
			const plan = { ...x, mode: 'plan' as const };
			expect(yield* described(plan, 'system')).toContain('connections: []');
			expect(yield* described(plan, 'system')).not.toContain('{"request":{"capability":');
			for (const args of [
				{ capability: 'envoy.create' },
				{ capability: 'channel.create', record: 'missing' },
				{ capability: 'integration.manage', record: 'missing' },
				{ capability: 'secret.set', record: 'toString' }
			]) {
				expect(initial).not.toContain('{"request":{"capability":"' + args.capability + '"');
				expect(yield* result(x, 'connect', { request: args })).toMatchObject({
					result: { error: expect.any(String) }
				});
			}
			const ready = yield* ctx({}, { manifest: layered(manifest) });
			expect(yield* described(ready, 'system')).toContain(
				'{"request":{"capability":"envoy.create"}}'
			);
			expect(
				yield* result(ready, 'connect', { request: { capability: 'envoy.create' } })
			).toMatchObject({ confirm: true });
		})
	);
	it.effect(
		'offers native setup only to the managing actor and never creates a record on offer',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ turn: 'setup-offer' }, { manifest: layered(manifest) });
				const count = () => x.engine.db.read([{ text: 'SELECT id FROM sys_envoy', params: [] }]);
				const before = yield* count();
				const preset = { capability: 'integration.create', integration: 'forge' };
				expect(yield* result(x, 'connect', { request: preset })).toEqual({
					confirm: true,
					input: { setup: preset.capability, integration: preset.integration }
				});
				const intent = required(setupRequest(preset.capability, undefined, preset.integration));
				const url = new URL(systemUiPath(intent), 'https://workspace.example');
				expect(systemUiIntent(url)?.request).toEqual({
					capability: preset.capability,
					integration: preset.integration
				});
				const request = { capability: 'envoy.create' };
				expect(yield* result(x, 'connect', { request })).toEqual({
					confirm: true,
					input: { setup: request.capability }
				});
				for (const invalid of [
					{ capability: 'integration.create', integration: 'absent' },
					{ capability: 'integration.create', integration: 'personal_email' },
					{ capability: 'member.invite', integration: 'forge' },
					{ capability: 'channel.create', record: 'absent' },
					{ capability: 'envoy.create', record: 'bogus' },
					{ capability: 'envoy.create', owner: 'workspace', integration: 'forge' },
					{ capability: 'envoy.create', configuration: { name: 'Unexpected' } },
					{ capability: 'channel.create', record: randomUUID(), owner: 'workspace' },
					{ instance: randomUUID(), name: 'Ignored' },
					{ capability: 'constructor' }
				])
					expect(yield* result(x, 'connect', { request: invalid })).toMatchObject({
						result: { error: expect.any(String) }
					});
				const schema = (context: ToolContext) =>
					catalogue(context).pipe(
						Effect.map(({ direct }) =>
							JSON.stringify(required(direct.find((tool) => tool.name === 'connect')).input)
						)
					);
				expect(yield* schema(x)).toContain(request.capability);
				const restricted = { ...x, authority: member() };
				const input = yield* schema(restricted);
				expect(input).toContain('instance');
				expect(input).not.toContain('capability');
				expect(yield* result(restricted, 'connect', { request })).toMatchObject({
					result: { error: expect.any(String) }
				});
				expect(yield* count()).toEqual(before);
			})
	);
	const Held = Schema.Struct({
		confirm: Schema.Literal(true),
		input: Schema.Struct({ instance: Schema.String, integration: Schema.String })
	});
	const row = (x: ToolContext, id: string) =>
		x.engine.db.rows(
			Schema.Struct({
				integration: Schema.String,
				owner: Schema.NullOr(Schema.String)
			}),
			{ text: 'SELECT integration, owner FROM sys_integration WHERE id = $1', params: [id] }
		);
	const user = (x: ToolContext, id: string, email: string, admin = false) =>
		x.engine.db.write({
			text: "INSERT INTO sys_user (id, email, name, kind, admin) VALUES ($1, $2, $2, 'staff', $3) ON CONFLICT DO NOTHING",
			params: [id, email, admin]
		});
	it.effect(
		'creates a workspace connection through the guarded write and holds a card; no credential in the answer',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ turn: 'connect-forge' }, { manifest: layered(manifest) });
				const answer = yield* result(x, 'connect', {
					request: {
						integration: 'forge',
						owner: 'workspace',
						name: 'Our code'
					}
				});
				const held = Schema.decodeUnknownSync(Held)(answer);
				expect(held.input.integration).toBe('forge');
				expect(yield* row(x, held.input.instance)).toEqual([{ integration: 'forge', owner: null }]);
				expect(JSON.stringify(answer)).not.toMatch(/credential|token|secret/i);
				// a channel sender never gets the tool; nor does a turn with no card to show
				expect(
					fixedTools('channel', false, { source: true, delegation: true }).map((t) => t.name)
				).not.toContain('connect');
				expect(
					yield* names(yield* ctx({ inApp: false }, { manifest: layered(manifest) }))
				).not.toContain('connect');
			})
	);
	it.effect(
		'a workspace-declared integration connects the same way, and describe_workspace lists it',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const declared: EngineManifest = {
						...manifest,
						integrations: {
							crm: {
								description: 'The CRM account.',
								driver: 'http',
								http: { base_url: 'https://api.crm.example', auth: { bearer: 'api_key' } },
								credential: { api_key: { kind: 'text' } }
							}
						}
					};
					const native = yield* Layer.build(TestWorkspace.layer({ manifest: declared }));
					const x = yield* ctx(
						{ turn: 'connect-crm' },
						{
							manifest: layered(declared),
							db: Context.get(native, TenantDb),
							calls: Context.get(native, Callables)
						}
					);
					const held = Schema.decodeUnknownSync(Held)(
						yield* result(x, 'connect', {
							request: {
								integration: 'crm',
								owner: 'workspace',
								configuration: {}
							}
						})
					);
					expect(yield* row(x, held.input.instance)).toEqual([{ integration: 'crm', owner: null }]);
					expect(yield* described(x, 'system')).toContain(
						JSON.stringify({ request: { capability: 'integration.create', integration: 'crm' } })
					);
					expect(yield* result(x, 'describe_workspace', {})).toEqual({
						result: expect.stringContaining('crm "The CRM account."')
					});
					expect(
						yield* result(x, 'connect', { request: { integration: 'nope', owner: 'workspace' } })
					).toEqual({
						result: { error: expect.stringContaining('crm') }
					});
				})
			)
	);
	it.effect('a personal connection is the caller own: owner me, never a colleague', () =>
		Effect.gen(function* () {
			const una = '0199a000-0000-4000-8000-0000000c0a01';
			const x = yield* ctx(
				{ turn: 'connect-mine', authority: member({ admin: true, id: una }) },
				{ manifest: layered(manifest) }
			);
			yield* user(x, una, 'una@example.test', true);
			const held = Schema.decodeUnknownSync(Held)(
				yield* result(x, 'connect', { request: { integration: 'personal_email', owner: 'me' } })
			);
			expect(yield* row(x, held.input.instance)).toEqual([
				{ integration: 'personal_email', owner: una }
			]);
			// there is no way to name someone else as the owner
			expect(
				yield* result(x, 'connect', {
					request: {
						integration: 'personal_email',
						owner: '0199a000-0000-4000-8000-0000000c0a02'
					}
				})
			).toEqual({
				result: { error: expect.stringContaining('Invalid parameters') }
			});
			// a colleague's personal connection is theirs to pair
			const colleague = '0199a000-0000-4000-8000-0000000c0a03';
			const other = yield* ctx(
				{ turn: 'connect-theirs', authority: member({ admin: true, id: colleague }) },
				{ manifest: layered(manifest) }
			);
			const unavailable = yield* result(other, 'connect', { request: { instance: 'absent' } });
			expect(unavailable).toMatchObject({ result: { error: expect.any(String) } });
			expect(
				yield* result(other, 'connect', { request: { instance: held.input.instance } })
			).toEqual(unavailable);
			expect(
				yield* result(x, 'connect', {
					request: { instance: held.input.instance, integration: 'forge' }
				})
			).toEqual(unavailable);
			expect(yield* result(x, 'connect', { request: { instance: held.input.instance } })).toEqual(
				held
			);
			const system = yield* result(other, 'describe_workspace', { names: ['system'] });
			expect(system).toMatchObject({ result: expect.stringContaining('# System') });
			expect(JSON.stringify(system)).not.toContain(held.input.instance);
		})
	);
	it.effect('a caller without the write grant is refused and nothing is created', () =>
		Effect.gen(function* () {
			const x = yield* ctx(
				{ turn: 'connect-refused', authority: member() },
				{ manifest: layered(manifest) }
			);
			const before = yield* x.engine.db.rows(Schema.Struct({ n: Schema.Number }), {
				text: 'SELECT count(*)::int AS n FROM sys_integration',
				params: []
			});
			const answer = yield* result(x, 'connect', {
				request: { integration: 'forge', owner: 'workspace' }
			});
			expect(Schema.is(Held)(answer)).toBe(false);
			expect(
				yield* x.engine.db.rows(Schema.Struct({ n: Schema.Number }), {
					text: 'SELECT count(*)::int AS n FROM sys_integration',
					params: []
				})
			).toEqual(before);
		})
	);
	it.effect(
		'connect refuses creating a channel and binding an envoy in one step: create and connect the channel first',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ turn: 'connect-atomic' }, { manifest: layered(manifest) });
				const envoy = crypto.randomUUID();
				const args = { envoy, integration: 'whatsapp', owner: 'workspace', name: 'Atomic line' };
				const installed = () =>
					x.engine.db.rows(
						Schema.Struct({ id: Schema.String, envoy: Schema.NullOr(Schema.String) }),
						{
							text: 'SELECT i.id, ec.envoy::text FROM sys_integration i LEFT JOIN sys_envoy_channel ec ON ec.integration=i.id WHERE i.name=$1',
							params: [args.name]
						}
					);
				yield* x.engine.db.write({
					text: "INSERT INTO sys_envoy (id, name, active) VALUES ($1, 'Atomic desk', true)",
					params: [envoy]
				});
				expect(yield* result(x, 'connect', { request: args })).toMatchObject({
					result: {
						error: expect.stringContaining('Create and connect the workspace channel first')
					}
				});
				expect(yield* installed()).toEqual([]);
			})
	);
	it.effect("an envoy's unpaired channel is paired in place: a card, no second row", () =>
		Effect.gen(function* () {
			const x = yield* ctx({ turn: 'connect-envoy' }, { manifest: layered(manifest) });
			const envoy = '0199a000-0000-7000-8000-0000000c0e01';
			yield* x.engine.db.write({
				text: "INSERT INTO sys_envoy (id, name) VALUES ($1, 'Desk') ON CONFLICT DO NOTHING",
				params: [envoy]
			});
			yield* seed_accounts(x.engine.db, [{ id: 'connect-desk', integration: 'whatsapp' }]);
			yield* x.engine.db.write({
				text: "INSERT INTO sys_envoy_channel (id, envoy, integration) VALUES (gen_random_uuid(), $1::uuid, 'connect-desk')",
				params: [envoy]
			});
			expect(yield* result(x, 'connect', { request: { integration: 'whatsapp', envoy } })).toEqual({
				confirm: true,
				input: { instance: 'connect-desk', integration: 'whatsapp' }
			});
			// once the host reports it connected, the call answers the fact, without a card
			yield* x.engine.db.write({
				text: `UPDATE sys_integration SET status = '{"state":"connected"}'::jsonb WHERE id = 'connect-desk'`,
				params: []
			});
			expect(yield* result(x, 'connect', { request: { instance: 'connect-desk' } })).toEqual({
				result: {
					instance: 'connect-desk',
					integration: 'whatsapp',
					owner: 'workspace',
					state: 'connected'
				}
			});
		})
	);
	it.effect(
		'an external member is offered no connect and makes no connection: the host pairs for internal members only',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx(
					{ turn: 'connect-external', audience: 'member', authority: member({ external: true }) },
					{ manifest: layered(manifest) }
				);
				const accounts = x.engine.db.rows(Schema.Struct({ n: Schema.Number }), {
					text: 'SELECT count(*)::int AS n FROM sys_integration',
					params: []
				});
				const before = yield* accounts;
				expect(
					fixedTools('member', false, { source: true, delegation: true }).map((t) => t.name)
				).not.toContain('connect');
				// the binding follows the actor, whatever audience a turn was built for
				for (const audience of ['member', 'staff'] as const) {
					const offered = { ...x, audience };
					expect(yield* names(offered)).not.toContain('connect');
					for (const request of [
						{ integration: 'personal_email', owner: 'me' },
						{ integration: 'forge', owner: 'workspace' },
						{ instance: 'absent' }
					] as const)
						expect(yield* result(offered, 'connect', { request })).toEqual({
							result: { error: expect.stringContaining("Tool 'connect' is not available") }
						});
				}
				expect(yield* accounts).toEqual(before);
			})
	);
	it.effect(
		"a member holding a personal_connections policy pairs their own account: never one for the workspace, never a colleague's",
		() =>
			Effect.gen(function* () {
				const policied: EngineManifest = {
					...manifest,
					workspace: {
						...manifest.workspace,
						personal_connections: [{ type: 'personal_email', policies: ['connector'] }]
					},
					policies: {
						connector: {
							audience: 'member',
							description: 'Connects a personal mailbox',
							grants: {}
						}
					}
				};
				const holder = (id: string) =>
					compile_authority(
						policied,
						{ actor: member({ id }).actor, admin: false, policies: ['connector'] },
						id
					);
				const vera = '0199a000-0000-4000-8000-0000000c0b01',
					wren = '0199a000-0000-4000-8000-0000000c0b02';
				const x = yield* ctx(
					{ turn: 'connect-personal-shared', authority: yield* holder(vera) },
					{ manifest: layered(policied) }
				);
				yield* user(x, vera, 'vera@example.test');
				yield* user(x, wren, 'wren@example.test');
				const accounts = x.engine.db.rows(Schema.Struct({ n: Schema.Number }), {
					text: 'SELECT count(*)::int AS n FROM sys_integration',
					params: []
				});
				const before = yield* accounts;
				expect(
					yield* result(x, 'connect', {
						request: { integration: 'personal_email', owner: 'workspace' }
					})
				).toMatchObject({
					result: {
						error: expect.stringContaining(
							'You may only connect your own allowed personal integrations.'
						)
					}
				});
				expect(yield* accounts).toEqual(before);
				const own = { ...x, turn: 'connect-personal-own' };
				const held = Schema.decodeUnknownSync(Held)(
					yield* result(own, 'connect', { request: { integration: 'personal_email', owner: 'me' } })
				);
				expect(yield* row(x, held.input.instance)).toEqual([
					{ integration: 'personal_email', owner: vera }
				]);
				const colleague = yield* ctx(
					{ turn: 'connect-personal-colleague', authority: yield* holder(wren) },
					{ manifest: layered(policied) }
				);
				expect(
					yield* result(colleague, 'connect', { request: { instance: held.input.instance } })
				).toEqual({
					result: { error: 'Connection unavailable.' }
				});
				// asking again holds the same account, never a second
				expect(
					yield* result(own, 'connect', { request: { instance: held.input.instance } })
				).toEqual(held);
				expect(yield* accounts).toEqual([{ n: required(before[0]).n + 1 }]);
			})
	);
	it.effect(
		'a connection its provider failed keeps the stored state name, error, in the connect answer and the system listing',
		() =>
			Effect.gen(function* () {
				const x = yield* ctx({ turn: 'connect-error' }, { manifest: layered(manifest) });
				yield* seed_accounts(x.engine.db, [
					{
						id: 'connect-revoked',
						integration: 'forge',
						status: { state: 'error', error: 'The grant was revoked.', code: 'loggedOut' }
					}
				]);
				expect(yield* connectionFact(x.engine, x.authority, 'connect-revoked')).toEqual({
					instance: 'connect-revoked',
					integration: 'forge',
					owner: 'workspace',
					state: 'error',
					error: 'The grant was revoked.'
				});
				const listed = required(
					(yield* described(x, 'system'))
						.split('\n')
						.find((line) => line.startsWith('connections: '))
				);
				expect(
					Schema.decodeUnknownSync(
						Schema.fromJsonString(
							Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }))
						)
					)(listed.slice('connections: '.length))
				).toContainEqual({ id: 'connect-revoked', state: 'error' });
			})
	);
});

describe('capability identity: one advertised name, one operation', () => {
	const hostTool = (name: string, calls: string[]): HostTool => ({
		name,
		description: name,
		behavior: {},
		input: { type: 'object', properties: {} },
		call: async () => {
			calls.push(name);
			return { host: name };
		}
	});
	const mcpTool = (server: string, name: string) => ({
		instance: server,
		server,
		label: server,
		scope: 'workspace' as const,
		name,
		description: name,
		input: { type: 'object' },
		ask: true
	});
	type McpCall = { server: string; tool: string };
	const recording = (calls: McpCall[]): ToolContext['mcp'] => ({
		tools: () => Effect.succeed([]),
		call: ({ server, name: tool }) =>
			Effect.sync(() => {
				calls.push({ server, tool });
				return { result: { server, tool } };
			})
	});
	const unavailable = (name: string) => ({
		result: { error: expect.stringContaining(`Tool '${name}' is not available`) }
	});
	const HAS = { source: true, delegation: true };
	it('each audience lists every native tool once, and the tab only to staff', () => {
		for (const audience of ['staff', 'member', 'channel'] as const) {
			const listed = fixedTools(audience, false, HAS).map((t) => t.name);
			expect(new Set(listed).size).toBe(listed.length);
		}
		expect(fixedTools('member', false, HAS).map((t) => t.name)).not.toContain('page');
	});
	it.effect(
		'a host tool named like a native, or a name providers refuse, is offered nowhere and never runs',
		() =>
			Effect.gen(function* () {
				const calls: string[] = [];
				const offered = yield* catalogue(
					yield* ctx({
						host_tools: [
							hostTool('act', calls),
							hostTool('query', calls),
							hostTool('web.search', calls),
							hostTool('x'.repeat(65), calls),
							hostTool('describe_workspace', calls),
							hostTool('mcp', calls)
						]
					})
				);
				expect(offered.direct.map((t) => t.name)).not.toContain('web.search');
				expect(offered.direct.map((t) => t.name)).not.toEqual(expect.arrayContaining(['act']));
				expect(offered.direct.map((t) => t.name)).not.toEqual(expect.arrayContaining(['query']));
				expect(offered.direct.filter((t) => t.name === 'describe_workspace')).toHaveLength(1);
				expect(offered.direct.map((t) => t.name)).not.toContain('mcp');
				// `act` stays the native atomic write: its own answer, never a host call
				expect(yield* offered.run('act', { acts: {} }, 'c1')).toEqual({
					result: { error: 'A transaction holds at least one write.' }
				});
				expect(yield* offered.run('web.search', {}, 'c3')).toMatchObject(unavailable('web.search'));
				expect(calls).toEqual([]);
			})
	);
	it.effect('host tools sharing a name are all refused, whatever order they come in', () =>
		Effect.gen(function* () {
			const calls: string[] = [];
			const fleet = hostTool('lookup', calls),
				studio = hostTool('lookup', calls),
				notes = hostTool('notes', calls);
			for (const over of [
				{ host_tools: [notes, studio, fleet] },
				{ host_tools: [fleet, notes, studio] }
			]) {
				const offered = yield* catalogue(yield* ctx(over));
				expect(
					offered.direct.filter((t) => t.name === 'notes' || t.name === 'lookup').map((t) => t.name)
				).toEqual(['notes']);
				expect(yield* offered.run('lookup', {}, 'c')).toMatchObject(unavailable('lookup'));
			}
			expect(calls).toEqual([]);
		})
	);
	it.effect(
		'a call names its server and tool as they are: no two tools are ever taken for one',
		() =>
			Effect.gen(function* () {
				const pairs = [
					['s', 'a.b'],
					['s', 'a_b'],
					['s', 'a-b'],
					['google-docs', 'read_doc'],
					['3cx', 'call'],
					['s', '検索'],
					['s', '検索する'],
					['s', `${'x'.repeat(99)}y`]
				] as const;
				const calls: McpCall[] = [];
				const offered = yield* catalogue(
					yield* ctx({
						mcpTools: pairs.map(([server, name]) => mcpTool(server, name)),
						mcp: recording(calls),
						approved: () => true
					})
				);
				for (const [server, tool] of pairs) {
					expect(yield* offered.run('mcp', { server, tool, input: {} }, 'c')).toEqual({
						result: { server, tool }
					});
					expect(
						yield* offered.run('describe_workspace', { names: [`mcp:${server}.${tool}`] }, 'd')
					).toMatchObject({
						result: expect.stringContaining(`tool: ${JSON.stringify(tool)}, input }`)
					});
				}
				expect(calls).toEqual(pairs.map(([server, tool]) => ({ server, tool })));
				// connections that share a name are told apart by an administrator, never by their order
				const twice = yield* ctx({
					mcpTools: [mcpTool('s', 'send'), { ...mcpTool('s', 'send'), instance: 'other' }],
					mcp: recording(calls),
					approved: () => true
				});
				expect(yield* result(twice, 'mcp', { server: 's', tool: 'send', input: {} })).toEqual({
					result: { error: expect.stringContaining("Two connections are named 's'") }
				});
				expect(calls).toHaveLength(pairs.length);
			})
	);
	it.effect('an approval, for once or for the session, is of one tool of one server', () =>
		Effect.gen(function* () {
			const calls: McpCall[] = [];
			const call = (tool: string) => ({ server: 's', tool, input: { q: 1 } });
			const scope = permissionScopeOf('mcp', call('a.b')),
				granted = new Set(expandPermissionScope(scope));
			expect(scope).toBe('mcp:s.a.b');
			const offered = yield* catalogue(
				yield* ctx({
					mcpTools: [mcpTool('s', 'a.b'), mcpTool('s', 'send')],
					mcp: recording(calls),
					approved: (name, input) => scopeMatches(granted, name, input)
				})
			);
			expect(yield* offered.run('mcp', call('send'), 'c1')).toEqual({ confirm: true });
			expect(yield* offered.run('mcp', call('a.b'), 'c2')).toEqual({
				result: { server: 's', tool: 'a.b' }
			});
			expect(calls).toEqual([{ server: 's', tool: 'a.b' }]);
		})
	);
	it.effect(
		'two hundred tools of a server are one line of the catalogue, read a few at a time',
		() =>
			Effect.gen(function* () {
				const calls: McpCall[] = [];
				const names = Array.from({ length: 200 }, (_, i) => `t${String(i).padStart(3, '0')}`);
				const offered = yield* catalogue(
					yield* ctx({
						mcpTools: names.toReversed().map((name) => mcpTool('s', name)),
						mcp: recording(calls),
						approved: () => true
					})
				);
				expect(offered.index['mcp:s']).toBe('s (s) — 200 tools');
				const some = yield* offered.run('describe_workspace', { names: ['mcp:s'] }, 'list');
				expect(
					'result' in some && typeof some.result === 'string' ? some.result.split('\n') : []
				).toEqual([
					"s: 200 of 200 tools. describe_workspace 'mcp:s.<tool>' gives one's input.",
					...names.slice(0, 40).map((name) => `- ${name} — ${name}`),
					"160 more: put words after the server's name to narrow them ('mcp:s <words>')."
				]);
				expect(yield* offered.run('describe_workspace', { names: ['mcp:s t199'] }, 'one')).toEqual({
					result:
						"s: 1 of 200 tools hold 't199'. describe_workspace 'mcp:s.<tool>' gives one's input.\n- t199 — t199"
				});
				expect(yield* offered.run('mcp', { server: 's', tool: 't199', input: {} }, 'c1')).toEqual({
					result: { server: 's', tool: 't199' }
				});
				expect(calls).toEqual([{ server: 's', tool: 't199' }]);
			})
	);
	it.effect('an unknown capability is unavailable', () =>
		Effect.gen(function* () {
			const offered = yield* catalogue(yield* ctx());
			expect(yield* offered.run('nope', {}, 'c1')).toMatchObject(unavailable('nope'));
		})
	);
	it.effect('a tool the actor is not granted, or one holding for a card, performs nothing', () =>
		Effect.gen(function* () {
			const calls: string[] = [],
				mcpCalls: McpCall[] = [];
			const denied = yield* catalogue(
				yield* ctx({ authority: member(), host_tools: [hostTool('lookup', calls)] })
			);
			expect(denied.direct.map((t) => t.name)).not.toContain('lookup');
			expect(yield* denied.run('lookup', {}, 'c1')).toMatchObject(unavailable('lookup'));
			const held = yield* catalogue(
				yield* ctx({
					host_tools: [{ ...hostTool('lookup', calls), confirm: () => true }],
					mcpTools: [mcpTool('s', 'send')],
					mcp: recording(mcpCalls)
				})
			);
			expect(yield* held.run('lookup', {}, 'c2')).toEqual({ confirm: true });
			expect(yield* held.run('mcp', { server: 's', tool: 'send', input: {} }, 'c3')).toEqual({
				confirm: true
			});
			expect(calls).toEqual([]);
			expect(mcpCalls).toEqual([]);
		})
	);
});
