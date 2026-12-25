// The step's catalogue: binds each family of tools to the actor and audience, then types and lists what it bound.
import { Effect } from 'effect';
import { automationSignatures, buildCodeModeScopeDts, inputType } from './code-mode-scope.ts';
import { warmChecker } from './code-mode-check.ts';
import { codeModeApi, LEDGER_NAMES } from './code-mode-sdk.ts';
import { namesFromManifest } from './code-mode-names.ts';
import { bindAct, bindDecide } from './tools/act.ts';
import { bindRun, bindSync } from './tools/automations.ts';
import { catalogueIndex, layerAt, modelCard, writeLimits } from './tools/catalogue.ts';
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
import { geocodeTool } from './tools/definitions.ts';
import { bindDescribeWorkspaceTool, bindSkillTool, type Declarations } from './tools/describe.ts';
import { briefing } from './tools/facts.ts';
import { callablesFor, fileSyncs, mcpNames, ok, scriptHttp, workspaceScope } from './tools/helpers.ts';
import { bindContributedTools } from './tools/host.ts';
import { ledgerRoots } from './tools/ledgers.ts';
import { bindMedia } from './tools/media.ts';
import { bindNewFiles } from './tools/new-files.ts';
import { readTool } from './tools/read.ts';
import { bindReadFile } from './tools/read-file.ts';
import { bindHistory, bindMemory, bindReadMessages } from './tools/recall.ts';
import { bindRead } from './tools/records.ts';
import { bindScript } from './tools/script.ts';
import { bindSettings } from './tools/settings.ts';
import { bindSourceTools, visibleSource } from './tools/source.ts';
import { toolTable } from './tools/table.ts';
import { APPROVE, type AddTool, type Catalogue, type ToolContext } from './tools/types.ts';

export { connectionFact } from './tools/connect.ts';
export { turnFacts } from './tools/helpers.ts';
export { JOBS, jobs } from './tools/jobs.ts';
export { catalogueNote } from './tools/catalogue.ts';
export { readInferTool } from './tools/read.ts';
export {
	CLOSED,
	WriteInput,
	type AttachmentPort,
	type Skill,
	type ToolContext,
	type Validators
} from './tools/types.ts';

function bindGeocode({ geocoder }: ToolContext, add: AddTool): void {
	if (geocoder === undefined) return;
	add(geocodeTool, function* ({ query, reverse }) {
		const hits =
			reverse === undefined
				? yield* geocoder.search(query ?? '')
				: [yield* geocoder.reverse(reverse)].filter((hit) => hit !== null);
		return ok(hits.slice(0, 8).map(({ label, address, point }) => ({ label, address, location: point })));
	});
}

/** The actor may change at a steer, so a step binds every handler under its admitted authority. */
export const catalogue = Effect.fn('AgentTool.catalogue')(function* (x: ToolContext) {
	const { engine: e, authority: a } = x,
		agent = x.mode === 'agent',
		acts = callablesFor(e.manifest, a),
		syncs = fileSyncs(e.manifest, a),
		automations = a.automations.filter((name) => {
			const automation = e.manifest.automations[name];
			return automation !== undefined && automation.agent !== 'never';
		}),
		ledgers = ledgerRoots(x),
		ledgerNames = LEDGER_NAMES.filter((name) => ledgers[name] !== undefined),
		read = readTool(x),
		httpGranted = scriptHttp(x) !== undefined;
	/** The staff member this turn is with in the app: only they set up their own notices, settings and connections. */
	const member = x.inApp && !x.child && internal(a) ? memberId(a) : null;
	const table = toolTable(x),
		{ add } = table,
		consent = consentOf(x);

	bindRead(x, add, read, ledgers, ledgerNames);
	// what the calls take, known once every tool is bound
	let declared: Declarations = { signatures: new Map(), scopeDts: '', fallbackNames: '', inputOf: () => undefined, layerOf: () => undefined, limitsOf: () => ({ needs: [], never: [] }) };
	bindDescribeWorkspaceTool(
		x, read, add,
		() => declared,
		(tool) => table.get(tool) !== undefined
	);
	bindWalkthrough(x, add);
	if (agent && member !== null) bindNotifyMe(x, add, member);
	if (agent && acts.size > 0) bindAct(x, add, consent, acts);
	if (agent && automations.length > 0) bindRun(x, add, consent, automations);
	if (agent && acts.has(APPROVE)) bindDecide(x, add, consent);
	if (agent && (member !== null || consent.attendance === 'administrator')) bindSettings(x, add);
	if (agent && member !== null) bindConnect(x, add, member);
	if (agent && syncs.length > 0) bindSync(x, add, syncs);
	if (!agent) bindUpdatePlan(x, add);
	bindSkillTool(x.skills, add);
	bindHistory(x, add);
	bindMemory(x, add);
	bindReadMessages(x, add);
	bindReadFile(x, add);
	bindNewFiles(x, add, consent);
	bindMedia(x, add);
	bindGeocode(x, add);
	bindSourceTools(x, visibleSource(x), add);
	if (agent) bindTask(x, add);
	bindScript(x, add, table, consent, {
		declared: () => declared,
		cardOf: (name) => modelCard(e.manifest, a, name) ?? declared.signatures.get(name)
	});
	bindAsk(x, add);
	bindWait(x, add);
	yield* bindContributedTools(x, add, consent);

	const offered = table.tools('workspace'),
		mcpTools = table.tools('mcp'),
		scripted = offered.filter((tool) => tool.caller === 'script'),
		callable = [...offered.filter((tool) => tool.caller !== 'direct'), ...mcpTools],
		administers = a.admin && e.identity !== undefined ? 'workspace' : 'own',
		scope = workspaceScope(e.manifest, a, acts, syncs, table.get('settings') === undefined ? 'none' : administers);
	declared = {
		signatures: automationSignatures(e.manifest, scope),
		scopeDts: buildCodeModeScopeDts({ manifest: e.manifest, scope }, callable, {
			http: httpGranted,
			files: true,
			ledgers: ledgerNames
		}),
		fallbackNames: namesFromManifest(e.manifest),
		inputOf: (path) => inputType(path, scope, callable),
		layerOf: (path, output) => layerAt(e.manifest, a, path, output),
		limitsOf: (callable) => writeLimits(e.manifest, a, callable)
	};

	return {
		direct: offered.filter((tool) => tool.caller !== 'script'),
		api: e.guest === undefined ? '' : codeModeApi(scripted, { http: httpGranted, ledgers: ledgerNames, described: true }),
		available: [...offered, ...mcpTools],
		index: catalogueIndex(
			e.manifest,
			a,
			x.skills,
			// the servers whose tools were bound, each with the calls they answer to
			[...Map.groupBy(mcpNames(x.mcpTools), ([{ server }]) => server)].flatMap(([server, tools]) => {
				// in one order whatever order the server lists them in: the line reads the same on every turn
				const calls = tools
					.map(([, name]) => name)
					.filter((name) => mcpTools.some((bound) => bound.name === name))
					.sort();
				const [first] = tools;
				return first === undefined || calls.length === 0
					? []
					: [{ server, label: first[0].label, tools: calls }];
			}),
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
		briefing: (keys, changes) => briefing(x, read, keys, changes),
		warm: warmChecker(x.typeService, declared),
		presentation: table.presentation,
		run: table.run
	} satisfies Catalogue;
});
