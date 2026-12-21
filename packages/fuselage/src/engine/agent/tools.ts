// The agent catalogue coordinator: binds native tools, file/source tools, run_js, sub-agents,
// MCP servers and host tools under the current actor and audience.
import { Effect, Option, Result, Schema } from 'effect';
import { Port } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { integrationChoices } from '../integrations/instances.ts';
import { workspaceChoice } from '../../protocol/system-ui.ts';
import { SetNotificationPreferences } from '../../protocol/schema.ts';
import { confirmed_send } from '../conversations/status.ts';
import type { EngineError } from '../errors.ts';
import { layered } from '../manifest.ts';
import { lower_read } from '../query/engine.ts';
import { row as systemRow } from '../system/rows.ts';
import { ToolAnswer } from './ai.ts';
import {
	automationSignatures,
	buildCodeModeScopeDts,
	buildTypeQueryPreamble,
	codeModeApi,
	toolDeclaration,
	typeExpressionsForName,
	type WorkspaceScope
} from './code-mode-lint.ts';
import { namesFromManifest } from './code-mode-names.ts';
import { hiddenEditToolsForModel } from './model-policy.ts';
import { filesOf } from './context.ts';
import { isList, isObj } from './json.ts';
import { ambient, authorOf, TASK } from './schema.ts';
import {
	actTool,
	agentReadTool,
	connectTool,
	pairTool,
	decideTool,
	geocodeTool,
	historyTool,
	memoryTool,
	notifyMeTool,
	offers,
	readMessagesTool,
	runAutomationTool,
	settingsTool,
	syncTool,
	updatePlanTool,
	walkthroughTool
} from './tools/definitions.ts';
import { forget, memoryOwner, remember, searchMemory } from './memory.ts';
import { bindFileTools, canRead, inputOfFile, sourceFile } from './tools/files.ts';
import {
	callablesFor,
	decodeView,
	err,
	fileSyncs,
	guard,
	ok,
	readOutputs,
	receipt,
	requestId,
	sweeping,
	workspaceScope
} from './tools/helpers.ts';
import { bindContributedTools } from './tools/host.ts';
import { jobFailed } from './tools/jobs.ts';
import {
	bindDescribeWorkspaceTool,
	setupBlock,
	bindSkillTool,
	catalogueIndex,
	ledgerRoots,
	readAs,
	readTool,
	withExtras
} from './tools/read.ts';
import { bindRuntimeTools } from './tools/runtime.ts';
import { bindSourceTools, visibleSource } from './tools/source.ts';
import {
	APPROVE,
	AUTOMATION,
	CLOSED,
	type AddTool,
	type AgentTool,
	type BoundTool,
	type Catalogue,
	type CatalogueIndex,
	type HoldTool,
	type HostGives,
	type ToolContext
} from './tools/types.ts';
import { commitActs, commitSettings, connectionFact, runJob, settingsOp, settingsTarget, startAutomation } from './tools/write.ts';

export { ToolAnswer } from './ai.ts';
export { JOBS, jobs } from './tools/jobs.ts';

const ConversationInputsRow = Schema.Struct({ id: Schema.String, inputs: Schema.Json });
export {
	CLOSED,
	Decide,
	OVERVIEW_BYTES,
	RunInput,
	TEXT_FIRST_BYTES,
	ToolJson,
	WriteInput,
	type AgentTool,
	type AttachmentPort,
	type Audience,
	type Catalogue,
	type CatalogueIndex,
	type ReadToolContext,
	type Skill,
	type SourceSearch,
	type ToolContext,
	type Validators
} from './tools/types.ts';
export { fixedTools } from './tools/definitions.ts';
export { globRegExp, readOutputs, readPaths, sweeping, turnFacts } from './tools/helpers.ts';
export {
	catalogueNote,
	describeWorkspace,
	messageCatalogue,
	readInferTool,
	readTool
} from './tools/read.ts';
export { connectionFact, runJob } from './tools/write.ts';

const InstanceRow = systemRow('sys_integration', ['id']);

/** The goal a walkthrough opens with when the person named no task. */

/** The actor may change at a steer, so a step binds every handler under its admitted authority. */
export const catalogue = Effect.fn('AgentTool.catalogue')(function* (x: ToolContext) {
	const e = x.engine,
		a = x.authority,
		acts = callablesFor(e.manifest, a),
		agent = x.mode === 'agent',
		staff = a.actor.kind === 'member' && !a.actor.external,
		has: HostGives = { source: (x.draft ?? x.workspace) !== undefined, delegation: x.delegation };
	const entries = new Map<string, BoundTool>(),
		mcpEntries = new Map<string, BoundTool>();

	const hiddenEdit = hiddenEditToolsForModel(x.model);
	const add: AddTool = (definition, handler, meta = {}, destination = entries) => {
		if (!offers(definition, x.audience, x.child, has) || hiddenEdit.has(definition.name)) return;
		if (definition.caller === 'script' && e.guest === undefined) return;
		const { name, description, input, output, behavior } = definition;
		const { view, ...shown } = meta;
		destination.set(name, {
			tool: { name, description, input, ...(output === undefined ? {} : { output }), caller: definition.caller, behavior, ...shown },
			...(view === undefined ? {} : { view }),
			run: (given, callId) =>
				definition.decode(given, { ...CLOSED, errors: 'all' }).pipe(
					Effect.mapError(
						(error) => new Error(`Invalid parameters for tool '${name}': ${error.message}`)
					),
					Effect.tap((decoded) => Effect.annotateCurrentSpan({ tool: name, parameters: decoded })),
					Effect.flatMap((decoded) => guard(Effect.gen(() => handler(decoded, callId))))
				)
		});
	};

	// Host-started admin system tasks hold administrator read/tool rights, but every tenant DB write and workspace setting
	// change pauses for explicit human administrator confirmation. Non-admin system tasks and envoys have no card.
	const adminTask =
		!x.child &&
		a.admin &&
		(a.actor.kind === 'system' || (x.conv.kind === TASK && a.actor.kind === 'member' && !a.actor.external));
	const unattended = a.actor.kind === 'envoy' || (a.actor.kind === 'system' && !adminTask);
	const noCard = (what: string) =>
		err(
			a.actor.kind === 'envoy'
				? `An envoy cannot ${what}: that needs a person's confirmation in the app, and this chat has no card. Say so.`
				: `A system agent cannot ${what}: that needs a person's confirmation in the app, and no person attends this task. Say so.`
		);
	const hold: HoldTool = (name, input, what) =>
		unattended
			? noCard(what)
			: (!adminTask && a.actor.kind !== 'member') || x.approved(name, input)
				? undefined
				: { confirm: true };

	const read = readTool(x);
	const ledgers = ledgerRoots(x);
	const ledgerNames = Object.keys(ledgers);
	if (read !== undefined || ledgerNames.length > 0)
		add(agentReadTool(ledgerNames), function* ({ request }) {
			const roots = Object.entries(request);
			const ledger = roots.filter(([root]) => root.startsWith('$'));
			const asked = Object.fromEntries(
				roots
					.filter(([root]) => !root.startsWith('$'))
					.map(([root, node]) => {
						const { history: _history, approvals: _approvals, ...rest } = node;
						return [root, rest];
					})
			);
			const extras = Object.fromEntries(
				roots.flatMap(([root, node]) =>
					!root.startsWith('$') &&
					!root.includes('.') &&
					(node['history'] === true || node['approvals'] === true)
						? [
								[
									root,
									{
										history: node['history'] === true,
										approvals: node['approvals'] === true,
										output: typeof node['output'] === 'string' ? node['output'] : undefined
									}
								] as const
							]
						: []
				)
			);
			const unknown = ledger.find(([root]) => ledgers[root] === undefined);
			if (unknown !== undefined)
				return err(
					`No '${unknown[0]}' you may read. Ledgers: ${ledgerNames.join(', ') || 'none'}`
				);
			const records =
				Object.keys(asked).length === 0
					? undefined
					: read === undefined
						? err('You read no models.')
						: yield* read.run({ request: asked }, (full) => withExtras(x, full, extras));
			const answers = yield* Effect.forEach(ledger, ([root, node]) =>
				Effect.map(
					ledgers[root]?.(node) ?? Effect.succeed<ToolAnswer>(err(`No '${root}'.`)),
					(answer) => [root, answer] as const
				)
			);
			const failed = [records, ...answers.map(([, answer]) => answer)].find(
				(answer) => answer !== undefined && 'result' in answer && jobFailed(answer.result) !== undefined
			);
			if (failed !== undefined) return failed;
			const part = (answer: ToolAnswer | undefined): Json =>
				answer === undefined || !('result' in answer) ? null : answer.result;
			const base = part(records);
			return ok({
				...(isObj(base) ? base : {}),
				...Object.fromEntries(answers.map(([root, answer]) => [root, part(answer)]))
			});
		});

	// the catalogue's declarations, resolved on demand through the unified TS 7 TypeService (set once every tool is bound)
	let signatures: ReadonlyMap<string, string> = new Map();
	let resolveDeclarations: (names: readonly string[]) => Effect.Effect<ReadonlyMap<string, string>> =
		() => Effect.succeed(new Map());
	const fallbackNames = namesFromManifest(e.manifest);
	bindDescribeWorkspaceTool(
		x, read, add,
		() => ({ signatures, resolve: resolveDeclarations }),
		(tool) => entries.has(tool)
	);

	add(walkthroughTool, function* (i) {
		if (
			!x.inApp ||
			x.child ||
			x.conv.owner === null ||
			x.conv.integration !== null ||
			x.conv.envoy !== null ||
			x.conv.run != null ||
			!staff
		)
			return err('Walkthroughs are only available in an active in-app workspace tab.');
		if (a.preview !== undefined)
			return err('Walkthroughs are unavailable while previewing another role.');
		// no goal is the overview, which the shell plans from the member's reachable targets with no model
		const goal = i.goal?.trim() ?? '';
		if (goal.length > 600) return err('Keep the walkthrough goal within 600 characters.');
		return ok({ walkthrough: true, goal });
	});

	const me = a.actor.kind === 'member' ? a.actor.id : null;
	if (agent && x.inApp && !x.child && staff && me !== null)
		add(notifyMeTool, function* (i) {
			const { reached, missing } = yield* x.notify(me, i.via);
			return ok({
				notifies: reached.map(({ channel, destination }) => `${channel} to ${destination}`),
				...(missing.length === 0 ? {} : { missing }),
				// what the person receives, so the model does not promise attachments
				carries: 'your last reply as text and a link back to this conversation; files stay here, not attached'
			});
		});

	const file_syncs = fileSyncs(e.manifest, a);

	const withFileRefs = Effect.fn('AgentTool.fileRefs')(function* (callable: string, input: Json) {
		const dot = callable.lastIndexOf('.'),
			model = callable.slice(0, dot),
			verb = callable.slice(dot + 1),
			fields = e.manifest.models[model]?.fields ?? {};
		const files = Object.keys(fields).filter((f) => fields[f]?.kind === 'file');
		if (files.length === 0 || !['create', 'update', 'import'].includes(verb)) return input;
		const ref = Effect.fn('AgentTool.fileRef')(function* (given: Json) {
			const named = isObj(given) && typeof given['id'] === 'string' ? given['id'] : given;
			if (typeof named !== 'string') return given;
			const [file] = yield* sourceFile(x, named);
			if (file === undefined || !(yield* canRead(x, file.id)))
				return `No file ${named} you can read.`;
			return { id: file.id, name: file.name, mime: file.mime, size: file.size };
		});
		const row: (r: Json) => Effect.Effect<Json, EngineError> = Effect.fn('AgentTool.fileRow')(
			function* (r: Json) {
				if (!isObj(r)) return r;
				const out: { [key: string]: Json } = { ...r };
				for (const f of files) {
					const v = r[f];
					if (v === undefined) continue;
					const refs = yield* Effect.forEach(isList(v) ? v : [v], ref);
					const missing = refs.find((one) => typeof one === 'string');
					if (missing !== undefined) return missing;
					out[f] = isList(v) ? refs : (refs[0] ?? null);
				}
				if (verb === 'update' && isObj(r['set'])) {
					const set = yield* row(r['set']);
					if (typeof set === 'string') return set;
					out['set'] = set;
				}
				return out;
			}
		);
		const rows =
			verb === 'import' && isObj(input) && isList(input['rows'])
				? input['rows']
				: isList(input)
					? input
					: [];
		const done = yield* Effect.forEach(rows, row);
		const missing = done.find((one) => typeof one === 'string');
		if (missing !== undefined) return missing;
		return verb === 'import' && isObj(input) ? { ...input, rows: done } : done;
	});

	const automations = a.automations.filter(
		(n) => e.manifest.automations[n] !== undefined && e.manifest.automations[n]?.agent !== 'never'
	);

	if (agent && acts.size > 0)
		add(actTool, function* (i, id) {
			if (i.acts !== undefined && i.input_file !== undefined)
				return err('Give acts or input_file, not both.');
			if (typeof i.input_file === 'string') {
				const loaded = yield* inputOfFile(x, i.input_file);
				if ('error' in loaded) return err(loaded.error);
				if (!isObj(loaded.input)) return err('The input file must contain an act map.');
				i = { acts: loaded.input, ...(i.key === undefined ? {} : { key: i.key }) };
			}
			const list = Object.entries(i.acts ?? {});
			if (list.length === 0) return err('An act needs a non-empty map of generated writes.');
			const inputs: Record<string, Json> = {};
			for (const [callable, input] of list) {
				if (!acts.has(callable) || callable === APPROVE)
					return err(
						`You may not write '${callable}'. Read describe_workspace for your generated writes.`
					);
				if (isList(input) && input.length === 0)
					return err(`'${callable}' was given no rows: there is nothing to write.`);
				const filed = yield* withFileRefs(callable, input);
				if (typeof filed === 'string') return err(filed);
				inputs[callable] = filed;
			}
			const prepared = { acts: inputs, ...(i.key === undefined ? {} : { key: i.key }) };
			const mutations = list.filter(
				([callable, input]) =>
					!(callable.endsWith('.import') && isObj(input) && input['dry_run'] === true)
			);
			const sweep =
				mutations.length > 1 || mutations.some(([callable, input]) => sweeping(callable, input));
			const personalUserFields = new Set(['name', 'preferences', 'time_zone']);
			const adminUserUpdate = (callable: string, input: Json): boolean => {
				if (callable !== 'sys_user.update') return false;
				if (!Array.isArray(input)) return true;
				const selfId = a.actor.kind === 'member' ? a.actor.id : null;
				return input.some((row) => {
					if (!isObj(row)) return true;
					const target = isObj(row['target']) ? row['target'] : null;
					const set = isObj(row['set']) ? row['set'] : null;
					if (target?.['id'] !== selfId) return true;
					if (set === null) return false;
					return Object.keys(set).some((key) => !personalUserFields.has(key));
				});
			};
			const setup = list.some(
				([callable, input]) => acts.get(callable)?.confirm === true || adminUserUpdate(callable, input)
			);
			if (unattended && sweep) return noCard('delete or write a batch');
			if (a.actor.kind === 'system' && !adminTask && setup) return noCard("change the workspace's setup");
			if (
				((adminTask && mutations.length > 0) ||
					(x.inApp && (setup || (sweep && a.actor.kind === 'member')))) &&
				!x.approved('act', prepared)
			)
				return { confirm: true, input: prepared } as const;
			return ok(yield* commitActs(x, prepared, id));
		});

	if (agent && automations.length > 0)
		add(runAutomationTool, function* (i, id) {
			const normalized = i.automation.startsWith(`${AUTOMATION}.`)
				? i.automation.slice(AUTOMATION.length + 1)
				: i.automation;
			if (!automations.includes(normalized))
				return err(`You may not run '${i.automation}'. Yours: ${automations.join(', ')}`);
			i = normalized === i.automation ? i : { ...i, automation: normalized };
			if (i.input !== undefined && i.input_file !== undefined)
				return err('Give input or input_file, not both.');
			if (i.input_file !== undefined) {
				const loaded = yield* inputOfFile(x, i.input_file);
				if ('error' in loaded) return err(loaded.error);
				i = {
					automation: i.automation,
					input: loaded.input,
					...(i.key === undefined ? {} : { key: i.key })
				};
			}
			if (unattended) return noCard('start an automation');
			if ((x.inApp || adminTask) && !x.approved('run', i)) return { confirm: true, input: i } as const;
			// a start from a script records the conversation that made it, so the run nests under it
			const answer = yield* startAutomation(x, i, id);
			return ok(yield* runJob(x.jobs, e, a, `${AUTOMATION}.${i.automation}`, answer));
		});

	if (agent && acts.has(APPROVE))
		add(decideTool, function* (i) {
			if (unattended) return noCard('decide an approval');
			if ((x.inApp || adminTask) && !x.approved('decide', i)) return { confirm: true, input: i } as const;
			return ok(yield* e.approvals.decide({
				...i,
				authority: { ...a, agent: { conversation: x.conv.id } },
				now: x.bindings.now
			}));
		});

	// one's own notices change at once; an administrator's workspace settings each wait for the person's card
	if (agent && !x.child && ((x.inApp && staff && me !== null) || adminTask))
		add(settingsTool, function* (i) {
			if (i.op === 'notifications') {
				if (me === null) return err('Personal notification settings apply to a signed-in member.');
				return ok(
					yield* x.preferences(
						me,
						yield* Schema.decodeUnknownEffect(SetNotificationPreferences, CLOSED)(i.input).pipe(
							Effect.mapError((error) => FuselageError.make('invalid_input', 'decode', error.message))
						)
					)
				);
			}
			if (!a.admin || e.identity === undefined)
				return err('Only a workspace administrator changes workspace settings.');
			const change = yield* settingsOp(e.db, i.op, i.input);
			if (change.op === 'set_agent') {
				// a model the host lists, as the Settings page offers them: System 1's deciders, the catalogue for the rest
				const given = isObj(i.input) ? i.input : {},
					listed = yield* x.aiModels,
					{ input } = change;
				const named = (
					[
						['system1', listed.deciders],
						['system2', listed.models],
						['strong', listed.models]
					] as const
				)
					.flatMap(([key, listing]) => {
						const id = input[key];
						return Object.hasOwn(given, key) && id != null ? [{ id, listing }] : [];
					})
					.concat(
						Object.hasOwn(given, 'models')
							? input.models.map((id) => ({ id, listing: listed.models }))
							: []
					);
				const down = named.flatMap(({ listing }) =>
					listing._tag === 'Unavailable' ? [listing.reason] : []
				);
				if (down.length > 0)
					return err(
						`The host could not list its models just now (${down[0]}), so none can be checked; try again later.`
					);
				const unlisted = named.flatMap(({ id, listing }) =>
					listing._tag === 'Listed' && !listing.models.some((m) => m.id === id) ? [id] : []
				);
				if (unlisted.length > 0)
					return err(
						`The host lists no model ${unlisted.map((model) => `'${model}'`).join(', ')}: describe_workspace 'system.models' lists them.`
					);
			}
			const target = settingsTarget(change);
			if (!x.approved('settings', i)) {
				const revision = target === undefined ? {} : {
					revision: yield* e.db.value(Schema.String, { text: `SELECT coalesce((${target.version}), '-')`, params: [target.id] })
				};
				return { confirm: true, input: i, ...revision } as const;
			}
			return ok(yield* commitSettings(x, change, target));
		});

	// the host pairs for internal members only: no other actor could finish a card
	if (agent && x.inApp && staff && !x.child && me !== null)
		add(a.admin ? connectTool : pairTool, function* ({ request: i }, id) {
			if ('capability' in i) {
				if (!a.admin) return err('Only workspace administrators can open these forms.');
				// The model uses the native form schema. Held cards retain their existing wire shape.
				const { capability: setup, ...fields } = i;
				const input = { setup, ...fields };
				if ('integration' in i) {
					const offered = integrationChoices(e.manifest).some((choice) =>
						choice.integration === i.integration && workspaceChoice(choice)
					);
					if (!offered) return err('Choose a listed workspace provider.');
				}
				const blocked = setupBlock(e.manifest, i.capability, 'record' in i ? i.record : undefined);
				if (blocked) return err(blocked);
				if (i.capability === 'integration.manage') {
					const [target] = yield* e.db.rows(systemRow('sys_integration', ['name']), {
						text: 'SELECT name FROM sys_integration WHERE owner IS NULL AND id::text = $1',
						params: [i.record]
					});
					if (!target) return err('Choose a shared connection.');
					return { confirm: true, input: { ...input, target: target.name } } as const;
				}
				if (i.capability === 'channel.create') {
					const [target] = yield* e.db.rows(systemRow('sys_envoy', ['name']), {
						text: 'SELECT name FROM sys_envoy WHERE id::text = $1',
						params: [i.record]
					});
					if (!target) return err('Choose an existing envoy.');
					return { confirm: true, input: { ...input, target: target.name } } as const;
				}
				return { confirm: true, input } as const;
			}
			const held = (instance: string, integration: string) =>
				({ confirm: true, input: { instance, integration } }) as const;
			const existing = 'instance' in i
				? i.instance
				: i.envoy === undefined
					? undefined
					: (yield* e.db.rows(InstanceRow, {
							text: 'SELECT i.id FROM sys_envoy_channel ec JOIN sys_integration i ON i.id = ec.integration WHERE ec.envoy::text = $1 AND i.integration = $2 AND ec.active ORDER BY i.id LIMIT 1',
							params: [i.envoy, i.integration]
						}))[0]?.id;
			if (existing !== undefined) {
				const fact = yield* connectionFact(e, a, existing, i.integration);
				if (!fact) return err('Connection unavailable.');
				return fact.state === 'connected' || fact.state === 'reconnecting'
					? ok(fact) : held(fact.instance, fact.integration);
			}
			if ('instance' in i || i.owner === undefined)
				return err('give integration and owner (me or workspace), or instance');
			const definitions = layered(e.manifest).integrations;
			if (!Object.hasOwn(definitions, i.integration))
				return err(
					`No integration '${i.integration}'. Integrations: ${Object.keys(definitions).join(', ')}`
				);
			// Keep the same identity on replay. A failed binding must not strand an installation.
			const instance = i.envoy === undefined ? undefined : requestId(x, id + ':instance');
			const answer = yield* commitActs(
				x,
				{
					acts: {
						'sys_integration.create': [
							{
								...(instance === undefined ? {} : { id: instance }),
								integration: i.integration,
								name: i.name ?? i.integration,
								...(i.owner === 'me' ? { owner: me } : {}),
								...(i.configuration === undefined ? {} : { configuration: i.configuration })
							}
						],
						...(instance === undefined || i.envoy === undefined ? {} : {
							'sys_envoy_channel.create': [{ envoy: i.envoy, integration: instance }]
						})
					}
				},
				id
			);
			if (answer.kind === 'committed') {
				const made = answer.records.find((r) => r.model === 'sys_integration');
				if (made) return held(made.id, i.integration);
			}
			return ok(answer);
		});

	if (agent && file_syncs.length > 0)
		add(syncTool, function* (i, id) {
			if (!file_syncs.some((entry) => entry.model === i.model && entry.sync === i.sync))
				return err(
					`You may not run ${i.model}.${i.sync}. Your file syncs: ${file_syncs.map((one) => `${one.model}.${one.sync}`).join(', ')}`
				);
			const automation = `${i.model}.sync.${i.sync}`,
				input = i.input;
			const run = requestId(x, id, i.key);
			const outcome = yield* e.calls.sync_control({
				model: i.model,
				sync: i.sync,
				id: run,
				input,
				authority: a,
				bindings: x.bindings,
				...(x.inApp ? { agent: { conversation: x.conv.id } } : {})
			});
			receipt(x.receipts, automation, outcome);
			return ok(yield* runJob(x.jobs, e, a, automation, { run, outcome }));
		});

	if (x.mode === 'plan') {
		add(updatePlanTool, function* (i) {
			const plan = x.conv.plan,
				rev = plan?.revision ?? 0;
			if (i.expected_revision !== undefined && i.expected_revision !== rev)
				return err(`The plan is at revision ${rev}; read it again before editing.`);
			if (typeof i.body === 'string') {
				yield* x.setPlan(i.body);
				return ok({ saved: true, revision: rev + 1 });
			}
			const p = i.patch;
			if (p?.old === undefined || plan === null)
				return err('Give body, or a patch against an existing plan.');
			const count = plan.body.split(p.old).length - 1;
			if (count !== 1)
				return err(
					count === 0
						? 'That passage is not in the plan.'
						: 'That passage occurs more than once; quote more of it.'
				);
			yield* x.setPlan(plan.body.replace(p.old, p.new ?? ''));
			return ok({ saved: true, revision: rev + 1 });
		});
	}

	bindSkillTool(x.skills, add);

	add(historyTool, function* (i) {
		return ok(
			yield* x.history(
				i.query,
				i.scope === 'mine' ? 'mine' : 'this',
				Math.max(1, Math.min(i.limit ?? 20, 50))
			)
		);
	});

	const remembers = x.inApp && !x.child ? memoryOwner(a) : null;
	if (remembers !== null)
		add(memoryTool, function* (i) {
			if (!('save' in i) && !('forget' in i)) {
				const { notes, ...rest } = yield* searchMemory(e, remembers, i, x.bindings.tz);
				return ok({
					notes: notes.map(({ scope, title, text, at, created, status, superseded_by }) => ({
						scope,
						title,
						text,
						at,
						created,
						...(status === 'current'
							? {}
							: { status, ...(superseded_by === null ? {} : { superseded_by: superseded_by.title }) })
					})),
					...rest
				});
			}
			if (!agent) return err('Plan mode changes nothing: put it in the plan.');
			const named = 'save' in i ? i.save : i.forget;
			if (!a.admin && named.some((note) => note.scope === 'workspace'))
				return err("Only an administrator changes the workspace's memory. Offer a personal note instead.");
			if (!x.approved('memory', i)) return { confirm: true, input: i } as const;
			return ok(
				'save' in i
					? yield* remember(e, a, i.save)
					: yield* forget(e, a, (note) =>
							i.forget.some(({ scope, title }) => scope === note.scope && title === note.title)
						)
			);
		});

	const canReadMessages = readOutputs(e.manifest, a, 'sys_message').length > 0;
	if (x.conv.integration !== null || canReadMessages) {
		add(readMessagesTool, function* (i) {
			const limit = Math.max(1, Math.min(i.limit ?? 50, 50));
			const cross =
				i.conversation !== undefined ||
				i.integration !== undefined ||
				i.sender !== undefined ||
				i.query !== undefined;
			if (x.conv.integration !== null && !cross) {
				const rows = yield* x.messages({
					limit,
					...(i.before === undefined ? {} : { before: i.before })
				});
				return ok({
					messages: rows.map((r) => ({
						id: r.id,
						seq: r.seq,
						from: r.role === 'assistant' ? 'you' : authorOf(r),
						sender: r.sender ?? null,
						message: r.provider_id ?? null,
						status: r.status ?? null,
						sent:
							r.direction === 'outbound' && !confirmed_send(r.status) ? null : (r.sent_at ?? null),
						created: r.created_at ?? null,
						text: r.text,
						files: filesOf(r),
						addressed: !ambient(r)
					}))
				});
			}
			if (!canReadMessages)
				return err('Your policies do not grant reading messages from other connections.');
			const where: Record<string, Json> = {
				deleted_at: { is_null: true },
				...(i.conversation !== undefined ? { conversation: { eq: i.conversation } } : {}),
				...(i.integration !== undefined
					? { integration: { eq: i.integration } }
					: i.conversation === undefined
						? { integration: { is_null: false } }
						: {}),
				...(i.sender !== undefined && i.sender.trim() !== ''
					? {
							or: [
								{ sender: { like: `%${i.sender.trim()}%` } },
								{ sender_name: { like: `%${i.sender.trim()}%` } }
							]
						}
					: {}),
				...(i.query !== undefined && i.query.trim() !== ''
					? { text: { like: `%${i.query.trim()}%` } }
					: {}),
				...(i.before !== undefined ? { seq: { lt: i.before } } : {})
			};
			const output = readOutputs(e.manifest, a, 'sys_message')[0] ?? 'default';
			const ir = yield* lower_read(e.manifest, 'query', [
				{
					sys_message: {
						...(output === 'default' ? {} : { output }),
						where,
						fields: [
							'seq',
							'conversation',
							'integration',
							'direction',
							'role',
							'author',
							'sender',
							'sender_name',
							'provider_id',
							'status',
							'sent_at',
							'created_at',
							'text',
							'email',
							'addressed',
							'delivery',
							'error'
						],
						order_by: { seq: 'desc' },
						limit
					}
				}
			]);
			const raw = yield* readAs(x)(ir);
			const page = isObj(raw) && isObj(raw['sys_message']) ? raw['sys_message'] : null;
			const rows = page !== null && isList(page['rows']) ? page['rows'].filter(isObj) : [];
			const convIds = [
				...new Set(
					rows.flatMap((r) => (typeof r['conversation'] === 'string' ? [r['conversation']] : []))
				)
			];
			const inputsByMessage = new Map<string, Json[]>();
			if (convIds.length > 0) {
				const convs = yield* e.db.rows(
					ConversationInputsRow,
					{
						text: 'SELECT id, inputs FROM sys_conversation WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
						params: [JSON.stringify(convIds)]
					}
				);
				for (const conv of convs) {
					if (!isList(conv.inputs)) continue;
					for (const item of conv.inputs) {
						if (!isObj(item) || typeof item['message'] !== 'string') continue;
						const { message: msgId, ...rest } = item;
						const list = inputsByMessage.get(msgId) ?? [];
						list.push(rest);
						inputsByMessage.set(msgId, list);
					}
				}
			}
			return ok({
				messages: rows.map((r) => {
					const id = typeof r['id'] === 'string' ? r['id'] : '';
					const direction = typeof r['direction'] === 'string' ? r['direction'] : null;
					const status = typeof r['status'] === 'string' ? r['status'] : null;
					const email = isObj(r['email']) ? r['email'] : null;
					const subject = email !== null && typeof email['subject'] === 'string' ? email['subject'] : null;
					return {
						id,
						seq: typeof r['seq'] === 'number' ? r['seq'] : null,
						conversation: typeof r['conversation'] === 'string' ? r['conversation'] : null,
						integration: typeof r['integration'] === 'string' ? r['integration'] : null,
						direction,
						from:
							r['role'] === 'assistant'
								? 'you'
								: typeof r['author'] === 'string'
									? r['author']
									: typeof r['sender_name'] === 'string'
										? r['sender_name']
										: typeof r['sender'] === 'string'
											? r['sender']
											: null,
						sender: typeof r['sender'] === 'string' ? r['sender'] : null,
						message: typeof r['provider_id'] === 'string' ? r['provider_id'] : null,
						...(subject === null ? {} : { subject }),
						status,
						sent:
							direction === 'outbound' && !confirmed_send(status)
								? null
								: typeof r['sent_at'] === 'string'
									? r['sent_at']
									: null,
						created: typeof r['created_at'] === 'string' ? r['created_at'] : null,
						text: typeof r['text'] === 'string' ? r['text'] : null,
						files: inputsByMessage.get(id) ?? [],
						addressed: r['addressed'] !== false,
						...(isList(r['delivery']) && r['delivery'].length > 0 ? { delivery: r['delivery'] } : {}),
						...(typeof r['error'] === 'string' ? { error: r['error'] } : {})
					};
				})
			});
		});
	}

	bindFileTools(x, add, hold, agent, staff);

	if (x.geocoder !== undefined) {
		add(geocodeTool, function* (i) {
			const geo = x.geocoder;
			if (geo === undefined) return err('The geocoder is not available here.');
			const r =
				i.reverse === undefined
					? yield* geo.search(i.query ?? '')
					: yield* geo.reverse(i.reverse).pipe(Effect.map((hit) => (hit === null ? [] : [hit])));
			return ok(
				r.slice(0, 8).map((hit) => ({ label: hit.label, address: hit.address, location: hit.point }))
			);
		});
	}

	const source = visibleSource(x);
	bindSourceTools(x, source, add);

	let self: Catalogue['run'] | undefined;
	let scopeDts = '';
	const httpGranted = bindRuntimeTools(x, add, hold, {
		agent,
		staff,
		skills: Object.entries(x.skills),
		entries,
		mcpEntries,
		getSelf: () => self,
		getScopeDts: () => scopeDts,
		fallbackNames,
		declarationOf: (name) =>
			Effect.map(resolveDeclarations([name]), (map) => map.get(name))
	});

	const encodeAnswer = Schema.encodeUnknownEffect(ToolAnswer);
	const execute = (
		registry: ReadonlyMap<string, BoundTool>,
		name: string,
		input: unknown,
		callId: string
	) => {
		const entry = registry.get(name);
		if (entry === undefined)
			return Effect.succeed(
				err(
					`Tool '${name}' is not available in this step. Available tools: ${[...registry.keys()].join(', ') || 'none'}`
				)
			);
		return Effect.andThen(x.beforeCall ?? Effect.void, () => entry.run(input, callId)).pipe(
			Effect.flatMap((answer) =>
				encodeAnswer(answer).pipe(
					Effect.mapError(
						(error) => new Error(`Failed to encode result for tool '${name}': ${error.message}`)
					),
					Effect.as(answer)
				)
			),
			Effect.catch((error) => Effect.succeed(err(error.message)))
		);
	};

	const runMcp: Catalogue['run'] = (name, input, callId) =>
		execute(mcpEntries, name, input, callId);

	yield* bindContributedTools(x, add, hold, mcpEntries, agent, staff);

	const run: Catalogue['run'] = (name, input, callId) =>
		entries.has(name) || !mcpEntries.has(name)
			? execute(entries, name, input, callId)
			: runMcp(name, input, callId);
	self = run;

	// Expose each bound operation once. Exact workspace & SDK types resolve through the unified TS 7 TypeService.
	const offered = Array.from(entries.values(), (entry) => entry.tool);
	const mcpTools = Array.from(mcpEntries.values(), (entry) => entry.tool);
	const scripted = offered.filter((tool) => tool.caller === 'script');
	const allScriptTools = [...scripted, ...mcpTools];
	const scopeSettings: 'none' | 'own' | 'workspace' = entries.has('settings')
		? a.admin && e.identity !== undefined
			? 'workspace'
			: 'own'
		: 'none';
	const scope: WorkspaceScope = workspaceScope(e.manifest, a, acts, file_syncs, scopeSettings);
	scopeDts = buildCodeModeScopeDts(e.manifest, scope, allScriptTools, {
		http: httpGranted,
		files: true,
		ledgers: ledgerNames,
		target: 'global'
	});
	const queryPreamble = buildTypeQueryPreamble(
		buildCodeModeScopeDts(e.manifest, scope, allScriptTools, {
			http: httpGranted,
			files: true,
			ledgers: ledgerNames,
			includeGlobals: false,
			target: 'module'
		})
	);
	const declarationCache = new Map<string, string | undefined>();
	const fallbackToolDecls = new Map(allScriptTools.map((tool) => [tool.name, toolDeclaration(tool)] as const));
	resolveDeclarations = (names: readonly string[]) =>
		Effect.gen(function* () {
			const missing = [...new Set(names)].filter((name) => !declarationCache.has(name));
			if (missing.length > 0) {
				const typeService = x.typeService;
				if (typeService === undefined) {
					for (const name of missing) {
						const bare = name.startsWith('tools.') ? name.slice('tools.'.length) : name;
						declarationCache.set(name, fallbackToolDecls.get(bare));
					}
				} else {
					const items: { readonly name: string; readonly label: string; readonly expr: string }[] = [];
					const perName = new Map<string, { readonly label: string; readonly expr: string }[]>();
					for (const name of missing) {
						const exprs = typeExpressionsForName(e.manifest, scope, allScriptTools, name);
						if (exprs.length === 0) {
							declarationCache.set(name, undefined);
							continue;
						}
						perName.set(name, [...exprs]);
						for (const item of exprs) items.push({ name, ...item });
					}
					if (items.length > 0) {
						const described = yield* Port.attempt('typing', (signal) =>
							typeService.describe_types(
								{
									preamble: queryPreamble,
									expressions: items.map((item) => item.expr),
									fallbackNames
								},
								signal
							)
						).pipe(
							Effect.tapCause(Effect.logWarning),
							Effect.orElseSucceed(() => [])
						);
						const byName = new Map<string, string[]>();
						for (let i = 0; i < items.length; i++) {
							const item = items[i];
							const answer = described[i];
							if (item === undefined || answer === undefined || !answer.ok || answer.type.trim() === '') continue;
							const list = byName.get(item.name) ?? [];
							list.push(`// ${item.label}\n${answer.type}`);
							byName.set(item.name, list);
						}
						for (const name of perName.keys()) {
							const blocks = byName.get(name);
							declarationCache.set(
								name,
								blocks !== undefined && blocks.length > 0 ? blocks.join('\n') : undefined
							);
						}
					}
				}
			}
			const out = new Map<string, string>();
			for (const name of names) {
				const hit = declarationCache.get(name);
				if (hit !== undefined) out.set(name, hit);
			}
			return out;
		});
	signatures = automationSignatures(e.manifest, scope);

	const index: CatalogueIndex = catalogueIndex(
		e.manifest,
		a,
		x.skills,
		mcpTools,
		acts,
		new Map(
			automations.flatMap((name) => {
				const signature = signatures.get(name);
				return signature === undefined ? [] : [[name, signature] as const];
			})
		),
		file_syncs,
		!x.inApp || x.child || !staff ? 'none' : a.admin && e.identity !== undefined ? 'workspace' : 'own'
	);

	return {
		direct: offered.filter((tool) => tool.caller === 'direct'),
		api: e.guest === undefined ? '' : codeModeApi(scripted, { http: httpGranted, ledgers: ledgerNames }),
		available: [...offered, ...mcpTools],
		index,
		presentation: (name, input) => {
			const bound = entries.get(name) ?? mcpEntries.get(name);
			const definition = bound?.tool;
			const view =
				bound?.view === undefined
					? undefined
					: Result.getOrUndefined(
							Result.try(() => bound.view?.(input ?? {})).pipe(Result.flatMap(decodeView))
						);
			return {
				name,
				input: input === undefined ? {} : input,
				...(definition?.studio === undefined ? {} : { studio: definition.studio }),
				...(view === undefined ? {} : { view }),
				behavior: definition?.behavior ?? {}
			};
		},
		run
	} satisfies Catalogue;
});
