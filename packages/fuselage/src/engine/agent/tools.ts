// The agent catalogue coordinator: binds native tools, file/source tools, run_js, sub-agents,
// MCP servers and host tools under the current actor and audience.
import { Effect, Option, Result, Schema } from 'effect';
import { Port } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import { readsAny } from '../access/authority.ts';
import { confirmed_send } from '../conversations/status.ts';
import type { EngineError } from '../errors.ts';
import { layered } from '../manifest.ts';
import { lower_read } from '../query/engine.ts';
import { row as systemRow } from '../system/rows.ts';
import { ToolAnswer } from './ai.ts';
import {
	buildSdkDeclarations,
	CODE_MODE_DIRECT_TOOLS,
	CODE_MODE_SCRIPT_EXCLUDED
} from './code-mode-lint.ts';
import { hiddenEditToolsForModel } from './model-policy.ts';
import { filesOf } from './context.ts';
import { isList, isObj } from './json.ts';
import { ambient, authorOf } from './schema.ts';
import {
	actTool,
	agentReadTool,
	connectTool,
	decideTool,
	fixedTools,
	geocodeTool,
	historyTool,
	inviteTool,
	offers,
	readMessagesTool,
	runAutomationTool,
	syncTool,
	updatePlanTool,
	walkthroughTool
} from './tools/definitions.ts';
import { bindFileTools, canRead, inputOfFile, sourceFile } from './tools/files.ts';
import {
	callablesFor,
	decodeView,
	err,
	guard,
	ok,
	readOutputs,
	receipt,
	requestId,
	sweeping
} from './tools/helpers.ts';
import { bindContributedTools } from './tools/host.ts';
import { jobFailed } from './tools/jobs.ts';
import {
	bindDescribeWorkspaceTool,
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
	REJECTED,
	TOOLS_PER_REQUEST,
	ToolRejected,
	type AddTool,
	type AgentTool,
	type BoundTool,
	type Catalogue,
	type CatalogueIndex,
	type HoldTool,
	type HostGives,
	type ToolContext
} from './tools/types.ts';
import { connectionOf, connectionRow, perform, runJob } from './tools/write.ts';

export { ToolAnswer } from './ai.ts';
export { JOBS, jobs } from './tools/jobs.ts';

const ConversationInputsRow = Schema.Struct({ id: Schema.String, inputs: Schema.Json });
export {
	CLOSED,
	Decide,
	InviteInput,
	OVERVIEW_BYTES,
	RunInput,
	TEXT_FIRST_BYTES,
	ToolJson,
	TOOLS_PER_REQUEST,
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
export { connectionFact, perform, performed, runJob } from './tools/write.ts';

const InstanceRow = systemRow('sys_integration', ['id']);

/** The actor may change at a steer, so a step binds every handler under its admitted authority. */
export const catalogue = Effect.fn('AgentTool.catalogue')(function* (x: ToolContext) {
	const e = x.engine,
		a = x.authority,
		acts = callablesFor(e.manifest, a, x.inApp && !x.child && e.identity !== undefined),
		agent = x.mode === 'agent',
		staff = a.actor.kind === 'member' && !a.actor.external,
		has: HostGives = { source: (x.draft ?? x.workspace) !== undefined, delegation: x.delegation };
	const entries = new Map<string, BoundTool>(),
		mcpEntries = new Map<string, BoundTool>();

	const add: AddTool = (definition, handler, meta = {}, destination = entries) => {
		if (!offers(definition, x.audience, x.child, has)) return;
		const { name, description, input, behavior } = definition;
		const { view, ...shown } = meta;
		destination.set(name, {
			tool: { name, description, input, behavior, ...shown },
			...(view === undefined ? {} : { view }),
			scripts: definition.scripts !== false,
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

	// one rule for every tool that waits for a person's word: no person attends an envoy's chat or a system agent's task
	const unattended = a.actor.kind === 'envoy' || a.actor.kind === 'system';
	const noCard = (what: string) =>
		err(
			a.actor.kind === 'envoy'
				? `An envoy cannot ${what}: that needs a person's confirmation in the app, and this chat has no card. Say so.`
				: `A system agent cannot ${what}: that needs a person's confirmation in the app, and no person attends this task. Say so.`
		);
	const hold: HoldTool = (name, input, what) =>
		unattended
			? noCard(what)
			: a.actor.kind !== 'member' || x.approved(name, input)
				? undefined
				: { confirm: true };

	const read = readTool(x);
	const ledgers = ledgerRoots(x);
	if (read !== undefined || Object.keys(ledgers).length > 0)
		add(agentReadTool, function* ({ request }, call) {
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
					`No '${unknown[0]}' you may read. Ledgers: ${Object.keys(ledgers).join(', ') || 'none'}`
				);
			const records =
				Object.keys(asked).length === 0
					? undefined
					: read === undefined
						? err('You read no models.')
						: yield* read.run({ request: asked }, (full) => withExtras(x, full, extras));
			const answers = yield* Effect.forEach(ledger, ([root, node]) =>
				Effect.map(
					ledgers[root]?.(node, call) ?? Effect.succeed<ToolAnswer>(err(`No '${root}'.`)),
					(answer) => [root, answer] as const
				)
			);
			if (records === undefined && answers.length === 1 && answers[0] !== undefined)
				return answers[0][1];
			const failed = [records, ...answers.map(([, answer]) => answer)].find(
				(answer) => answer !== undefined && 'result' in answer && jobFailed(answer.result) !== undefined
			);
			if (failed !== undefined) return failed;
			const part = (answer: ToolAnswer | undefined, key: 'result' | 'full'): Json =>
				answer === undefined || !('result' in answer)
					? null
					: key === 'full' && answer.full !== undefined
						? answer.full
						: answer.result;
			const merge = (key: 'result' | 'full'): Json => {
				const base = part(records, key);
				return {
					...(isObj(base) ? base : {}),
					...Object.fromEntries(answers.map(([root, answer]) => [root, part(answer, key)]))
				};
			};
			return { result: merge('result'), full: merge('full'), bounded: true };
		});

	bindDescribeWorkspaceTool(x, read, add);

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
		const goal = i.goal.trim();
		if (goal === '') return err('Give a non-empty goal for the walkthrough.');
		if (goal.length > 600) return err('Keep the walkthrough goal within 600 characters.');
		return ok({ walkthrough: true, goal });
	});

	const sync_controls =
		a.actor.kind !== 'member'
			? []
			: Object.entries(e.manifest.exposures).flatMap(([model, spec]) =>
					Object.entries(spec.syncs ?? {}).flatMap(([sync, entry]) => {
						if (entry.with === 'file') {
							const grants = a.models[model];
							const modes = [
								...(a.admin || (grants?.create.length ?? 0) + (grants?.update.length ?? 0) > 0
									? ['import']
									: []),
								...(readsAny(a, model) ? ['template', 'export'] : [])
							];
							return modes.length === 0 ? [] : [{ model, sync, kind: 'file', modes }];
						}
						return entry.read === true &&
							readsAny(a, model) &&
							(a.admin || a.capabilities.syncs.includes(`${model}.${sync}`))
							? [{ model, sync, kind: 'remote', modes: ['read'] }]
							: [];
					})
				);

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
				if (!acts.has(callable) || callable === APPROVE || callable === 'sys_invitation.create')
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
			const setup = list.some(([callable]) => acts.get(callable)?.confirm === true);
			if (unattended && sweep) return noCard('delete or write a batch');
			if (a.actor.kind === 'system' && setup) return noCard("change the workspace's setup");
			if (x.inApp && (setup || (sweep && a.actor.kind === 'member')) && !x.approved('act', prepared))
				return { confirm: true, input: prepared } as const;
			return ok(yield* perform(x, 'act', prepared, id));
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
			if (x.inApp && !x.approved('run', i)) return { confirm: true, input: i } as const;
			const answer = yield* perform(x, 'run', i, id);
			return ok(yield* runJob(x.jobs, e, a, `${AUTOMATION}.${i.automation}`, answer));
		});

	if (agent && acts.has(APPROVE))
		add(decideTool, function* (i, id) {
			if (x.inApp && !x.approved('decide', i)) return { confirm: true, input: i } as const;
			return ok(yield* perform(x, 'decide', i, id));
		});

	if (agent && acts.has('sys_invitation.create'))
		add(inviteTool, function* (i) {
			if (!x.approved('invite', i)) return { confirm: true, input: i } as const;
			return ok(yield* perform(x, 'invite', i, 'invite'));
		});

	const me = a.actor.kind === 'member' ? a.actor.id : null;
	if (agent && x.inApp && !x.child && me !== null)
		add(connectTool, function* (i, id) {
			const held = (instance: string, integration: string) =>
				({ confirm: true, input: { instance, integration } }) as const;
			const existing =
				i.instance ??
				(i.envoy === undefined || i.integration === undefined
					? undefined
					: (yield* e.db.rows(InstanceRow, {
							text: 'SELECT i.id FROM sys_envoy_channel ec JOIN sys_integration i ON i.id = ec.integration WHERE ec.envoy::text = $1 AND i.integration = $2 AND ec.active ORDER BY i.id LIMIT 1',
							params: [i.envoy, i.integration]
						}))[0]?.id);
			if (existing !== undefined) {
				const row = yield* connectionRow(e, existing);
				if (row === undefined) return err(`No connection '${existing}'.`);
				if (row.owner !== null && row.owner !== me)
					return err('Only its owner pairs a personal connection.');
				if (row.owner === null && !acts.has('sys_integration.update'))
					return err('You may not manage workspace connections.');
				const fact = connectionOf(row);
				return fact.state === 'connected' ? ok(fact) : held(row.id, row.integration);
			}
			if (i.integration === undefined || i.owner === undefined)
				return err('give integration and owner (me or workspace), or instance');
			const definitions = layered(e.manifest).integrations;
			if (!Object.hasOwn(definitions, i.integration))
				return err(
					`No integration '${i.integration}'. Integrations: ${Object.keys(definitions).join(', ')}`
				);
			const answer = yield* perform(
				x,
				'act',
				{
					acts: {
						'sys_integration.create': [
							{
								integration: i.integration,
								name: i.name ?? i.integration,
								...(i.owner === 'me' ? { owner: me } : {}),
								...(i.configuration === undefined ? {} : { configuration: i.configuration })
							}
						]
					}
				},
				id
			);
			const made =
				isObj(answer) && answer['kind'] === 'committed' && isList(answer['records'])
					? answer['records'].find((r) => isObj(r) && r['model'] === 'sys_integration')
					: undefined;
			if (isObj(made) && typeof made['id'] === 'string') {
				if (i.envoy !== undefined) {
					const bindAnswer = yield* perform(
						x,
						'act',
						{
							acts: {
								'sys_envoy_channel.create': [{ envoy: i.envoy, integration: made['id'] }]
							}
						},
						`${id}:bind`
					);
					if (!isObj(bindAnswer) || bindAnswer['kind'] !== 'committed') return ok(bindAnswer);
				}
				return held(made['id'], i.integration);
			}
			return ok(answer);
		});

	if (agent && sync_controls.length > 0)
		add(syncTool, function* (i, id) {
			if (!sync_controls.some((entry) => entry.model === i.model && entry.sync === i.sync))
				return err(
					'You may not use this sync. Read describe_workspace for your native sync controls.'
				);
			const automation = `${i.model}.sync.${i.sync}`,
				input = i.input ?? {};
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
	let sdkDts = '';
	bindRuntimeTools(x, add, hold, {
		agent,
		staff,
		source,
		skills: Object.entries(x.skills),
		entries,
		mcpEntries,
		getSelf: () => self,
		getSdkDts: () => sdkDts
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
		return entry.run(input, callId).pipe(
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

	const { hostOffered, mcpTools } = yield* bindContributedTools(
		x,
		add,
		hold,
		mcpEntries,
		agent,
		staff
	);

	const fixed = fixedTools(x.audience, x.child, has);
	const over = new Set(
		mcpTools
			.map((tool) => tool.name)
			.sort()
			.slice(Math.max(0, TOOLS_PER_REQUEST - fixed.length - hostOffered.length))
	);
	for (const name of over) {
		mcpEntries.delete(name);
		yield* Effect.logWarning(
			new ToolRejected({
				tool: name,
				reason: 'limit',
				message: `MCP tool '${name}' is not offered: ${REJECTED.limit}`
			})
		);
	}
	const advertised = mcpTools.filter((tool) => !over.has(tool.name));
	const run: Catalogue['run'] = (name, input, callId) =>
		entries.has(name) || !mcpEntries.has(name)
			? execute(entries, name, input, callId)
			: runMcp(name, input, callId);
	self = run;

	const hiddenEdit = hiddenEditToolsForModel(x.model);
	const visibleHostOffered = hostOffered.filter((tool) => !hiddenEdit.has(tool.name));

	const scriptTools = [...entries.values(), ...mcpEntries.values()]
		.filter(
			(entry) => !hiddenEdit.has(entry.tool.name) && !CODE_MODE_SCRIPT_EXCLUDED.has(entry.tool.name)
		)
		.map((entry) => entry.tool);
	const httpGranted =
		x.inApp && staff && (a.admin || a.capabilities.tools.includes('http')) && e.http !== undefined;
	const generated = buildSdkDeclarations(scriptTools, {
		manifest: e.manifest,
		http: httpGranted,
		hasFiles: true
	});
	sdkDts = generated.checkerDts;
	const sdkPrompt = generated.promptSummary;

	const mapDirect = (list: readonly AgentTool[]) =>
		list.filter((tool) => CODE_MODE_DIRECT_TOOLS.has(tool.name));

	const index: CatalogueIndex = catalogueIndex(
		e.manifest,
		a,
		x.skills,
		advertised,
		acts,
		automations,
		sync_controls
	);

	const mcp: readonly AgentTool[] = [];
	return {
		fixed: mapDirect(fixed),
		host: mapDirect(visibleHostOffered),
		mcp,
		available: [...entries.values(), ...mcpEntries.values()].map((entry) => entry.tool),
		index,
		sdkPrompt,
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
