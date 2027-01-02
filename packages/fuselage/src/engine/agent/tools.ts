// The step's catalogue: binds each family of tools to the actor and audience, then types and lists what it bound.
import { Effect } from 'effect';
import { CLIENT_CALLS } from './client-calls.ts';
import { automationSignatures, buildCodeModeScopeDts, callInput } from './code-mode-scope.ts';
import { warmChecker } from './code-mode-check.ts';
import { codeModeApi, partOf, partsOf } from './code-mode-sdk.ts';
import { bindAct, bindDecide } from './tools/act.ts';
import { bindRun, bindSync } from './tools/automations.ts';
import { catalogueIndex } from './tools/catalogue.ts';
import { mcpTool } from './tools/definitions.ts';
import { bindConnect } from './tools/connect.ts';
import { consentOf, internal, memberId } from './tools/consent.ts';
import {
	bindAsk,
	bindNotifyMe,
	bindTask,
	bindUpdatePlan,
	bindWait,
	bindWalkthrough
} from './tools/conversation.ts';
import { bindDescribeWorkspaceTool, bindSkillTool } from './tools/describe.ts';
import { bindFacilities, bindRequest } from './tools/facilities.ts';
import { briefing } from './tools/facts.ts';
import { callablesFor, syncsFor, workspaceScope } from './tools/helpers.ts';
import { bindContributedTools, changing, refusing } from './tools/host.ts';
import { bindMcp, mcpServersOf, silentLines } from './tools/mcp.ts';
import { bindLedgers } from './tools/ledgers.ts';
import { bindMedia } from './tools/media.ts';
import { bindReadFile } from './tools/read-file.ts';
import { bindHistory, bindMemory, bindReadMessages } from './tools/recall.ts';
import { bindApprovals, bindReads } from './tools/records.ts';
import { bindScript } from './tools/script.ts';
import { bindSettings } from './tools/settings.ts';
import type { Declarations } from './tools/shapes.ts';
import { bindSourceTools, visibleSource } from './tools/source.ts';
import { toolTable } from './tools/table.ts';
import { APPROVE, type Catalogue, type ToolContext } from './tools/types.ts';

export { connectionFact } from './tools/connect.ts';
export { turnFacts } from './tools/helpers.ts';
export { JOBS } from './tools/jobs.ts';
export { catalogueNote } from './tools/catalogue.ts';
export { readInferTool } from './tools/read.ts';
export {
	type AttachmentPort,
	type Skill,
	type ToolContext,
	type Validators
} from './tools/types.ts';

/** What `update_plan` answers outside plan mode. */
const NOT_PLANNING = 'update_plan writes the draft in plan mode only: do the work instead.';

/** The actor may change at a steer, so a step binds every handler under its admitted authority. */
export const catalogue = Effect.fn('AgentTool.catalogue')(function* (x: ToolContext) {
	const { engine: e, authority: a } = x,
		agent = x.mode === 'agent',
		acts = callablesFor(e.manifest, a),
		syncs = syncsFor(e.manifest, a),
		automations = a.automations.filter((name) => {
			const automation = e.manifest.automations[name];
			return automation !== undefined && automation.agent !== 'never';
		});
	/** The staff member this turn is with in the app: only they set up their own notices, settings and connections. */
	const member = x.inApp && !x.child && internal(a) ? memberId(a) : null;
	const table = toolTable(x),
		{ add } = table,
		change = changing(x, add),
		consent = consentOf(x);

	bindReads(x, add);
	bindApprovals(x, add);
	bindLedgers(x, add);
	// what the calls take, and what a script of this step is checked against: known once every tool is bound
	let declared: Declarations = { signatures: new Map(), scopeDts: '', inputOf: () => undefined },
		scriptDts = '';
	bindDescribeWorkspaceTool(
		x,
		add,
		() => declared,
		(tool) => table.get(tool) !== undefined,
		(name) => partOf(held, name)
	);
	bindWalkthrough(x, add);
	if (member !== null) bindNotifyMe(x, change, member);
	if (acts.size > 0) bindAct(x, change, consent, acts);
	if (automations.length > 0) bindRun(x, change, consent, automations);
	if (acts.has(APPROVE)) bindDecide(x, change, consent);
	if (member !== null || consent.attendance === 'administrator') bindSettings(x, change);
	if (member !== null) bindConnect(x, change);
	if (syncs.length > 0) bindSync(x, change, consent, syncs);
	bindUpdatePlan(x, agent ? refusing(add, NOT_PLANNING) : add);
	bindSkillTool(x.skills, add);
	bindHistory(x, add);
	bindMemory(x, add);
	bindReadMessages(x, add);
	bindReadFile(x, add);
	const { browses } = bindFacilities(x, add, consent);
	bindRequest(x, add, consent);
	bindMedia(x, add);
	bindSourceTools(x, visibleSource(x), add);
	bindTask(x, change);
	bindScript(x, add, table, consent, () => scriptDts);
	bindAsk(x, add);
	bindWait(x, add);
	bindMcp(x, change, consent);
	yield* bindContributedTools(x, add, consent);

	const administers = a.admin && e.identity !== undefined ? 'workspace' : 'own',
		scope = workspaceScope(
			e.manifest,
			a,
			acts,
			automations,
			syncs,
			table.get('settings') === undefined ? 'none' : administers
		),
		dtsOf = (reach: typeof scope) =>
			buildCodeModeScopeDts({ manifest: e.manifest, authority: a, scope: reach }, { files: true });
	declared = {
		signatures: automationSignatures(e.manifest, scope),
		scopeDts: dtsOf(scope),
		inputOf: (path) => callInput(path, scope)
	};
	// a plan changes nothing: its scripts have the client's reads alone
	scriptDts = agent
		? declared.scopeDts
		: dtsOf(workspaceScope(e.manifest, a, new Map(), [], [], 'none'));

	/** The members of `ctx` this step answers: where a policy gives part of a group, that part alone. */
	const held = (path: string): boolean => {
		const entry = CLIENT_CALLS[path]?.entry;
		if (entry === undefined || table.get(entry) === undefined) return false;
		if (entry === 'settings' && scope.settings === 'own') return path === 'settings.notifications';
		return entry !== 'browser' || path === 'browser.download' || browses;
	};

	const servers = table.get(mcpTool.name) === undefined ? [] : x.mcpTools;
	return {
		direct: table.direct(),
		api: e.guest === undefined ? '' : codeModeApi(held),
		index: {
			...catalogueIndex(
				e.manifest,
				a,
				x.skills,
				mcpServersOf(servers),
				acts,
				new Map(
					automations.flatMap((name) => {
						const signature = declared.signatures.get(name);
						return signature === undefined ? [] : [[name, signature] as const];
					})
				),
				syncs,
				member === null ? 'none' : administers
			),
			...silentLines(servers)
		},
		parts: e.guest === undefined ? {} : partsOf(held),
		briefing: (keys, changes) => briefing(x, declared, keys, changes, (name) => partOf(held, name)),
		warm: warmChecker(x.typeService, scriptDts),
		presentation: table.presentation,
		run: table.run
	} satisfies Catalogue;
});
