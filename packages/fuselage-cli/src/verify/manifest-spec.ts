// Auto-synthesized formal verification over a workspace's compiled `EngineManifest` (zero authored spec boilerplate).
// Proves universal workspace laws:
//   1. State Reachability: every declared state is reachable from `initial`.
//   2. Policy Liveness: every non-terminal state has at least one policy permitting an outgoing transition.
//   3. Write-Trigger Termination: AST-based detection of unguarded cyclic `on: [{ model }]` automation write-trigger loops.
//   4. Mermaid `stateDiagram-v2` emission for Foundry with broken/unreachable states highlighted.
import type {
	CheckDiagnostic,
	ManifestLawCheck,
	ManifestVerifyReport
} from '@norbital-ai/host-api';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { isRecord, read as readSyntax, walk } from '../compiler/check/syntax.ts';
import {
	findPolicyTrappedStates,
	findUnguardedTriggerCycles,
	findUnreachableStates,
	type PolicyMoveGrant,
	type StateGraph,
	type TriggerEdge
} from './graph.kernel.ts';

export type { ManifestLawCheck, ManifestVerifyReport };

type StateFieldDef = Readonly<{
	readonly initial: string;
	readonly states: Readonly<Record<string, Readonly<{ readonly to?: readonly string[] }>>>;
}>;

type StateFieldEntry = Readonly<{
	readonly model: string;
	readonly field: string;
	readonly def: StateFieldDef;
}>;

/** Extracts every declared `state` field on user models from `EngineManifest`. */
function stateFieldsOf(manifest: EngineManifest): readonly StateFieldEntry[] {
	const out: StateFieldEntry[] = [];
	for (const [modelName, model] of Object.entries(manifest.models)) {
		if (modelName.startsWith('sys_') || modelName.startsWith('fus_')) continue;
		for (const [fieldName, field] of Object.entries(model.fields)) {
			if (field.kind === 'state') {
				out.push({ model: modelName, field: fieldName, def: field });
			}
		}
	}
	return out;
}

const toStateGraph = (def: StateFieldDef): StateGraph => ({
	initial: def.initial,
	transitions: Object.fromEntries(
		Object.entries(def.states).map(([state, spec]) => [state, spec.to ?? []])
	)
});

/** Collects every policy's update move grants for `modelName.fieldName`. */
function policyMoveGrants(
	manifest: EngineManifest,
	modelName: string,
	fieldName: string
): readonly PolicyMoveGrant[] {
	const grants: PolicyMoveGrant[] = [];
	for (const policy of Object.values(manifest.policies)) {
		const update = policy.grants[modelName]?.update;
		if (update === undefined) continue;
		if (update.moves === 'all') grants.push({ moves: 'all' });
		else grants.push({ moves: update.moves?.[fieldName] ?? [] });
	}
	return grants;
}

/** Emits a Mermaid `stateDiagram-v2` chart for a model's state machine, highlighting broken states. */
function renderStateMermaid(
	model: string,
	field: string,
	def: StateFieldDef,
	unreachable: ReadonlySet<string>,
	trapped: ReadonlySet<string>
): string {
	const lines: string[] = [`stateDiagram-v2`, `  %% ${model}.${field}`, `  [*] --> ${def.initial}`];
	for (const [state, spec] of Object.entries(def.states)) {
		const tos = spec.to ?? [];
		if (tos.length === 0) {
			lines.push(`  ${state} --> [*]`);
		} else {
			for (const next of tos) lines.push(`  ${state} --> ${next}`);
		}
	}
	const broken = new Set([...unreachable, ...trapped]);
	if (broken.size > 0) {
		lines.push(`  classDef broken fill:#fecaca,stroke:#dc2626,color:#7f1d1d`);
		for (const state of broken) lines.push(`  class ${state} broken`);
	}
	return lines.join('\n');
}

function checkStateReachability(entry: StateFieldEntry): {
	readonly law: ManifestLawCheck;
	readonly unreachable: ReadonlySet<string>;
	readonly error: CheckDiagnostic | undefined;
} {
	const { model, field, def } = entry;
	const allStates = Object.keys(def.states);
	const unreachableList = findUnreachableStates(toStateGraph(def));
	const unreachable = new Set(unreachableList);
	if (unreachable.size === 0) {
		return {
			law: {
				law: 'state-reachability',
				model,
				ok: true,
				detail: `${model}.${field}: all ${allStates.length} states reachable from '${def.initial}'`
			},
			unreachable,
			error: undefined
		};
	}
	const list = unreachableList.join(', ');
	return {
		law: {
			law: 'state-reachability',
			model,
			ok: false,
			detail: `${model}.${field} has unreachable state(s): ${list}`
		},
		unreachable,
		error: {
			code: 'verify/state-unreachable',
			path: `src/data/model/${model}/+model.ts`,
			message: `Model '${model}' field '${field}' declares unreachable state(s) from '${def.initial}': ${list}`,
			help: 'Add a transition path reaching these states or remove dead states from the state machine.'
		}
	};
}

function checkPolicyLiveness(
	manifest: EngineManifest,
	entry: StateFieldEntry
): {
	readonly law: ManifestLawCheck;
	readonly trapped: ReadonlySet<string>;
	readonly error: CheckDiagnostic | undefined;
} {
	const { model, field, def } = entry;
	const nonTerminal = Object.keys(def.states).filter((s) => (def.states[s]?.to?.length ?? 0) > 0);
	const trappedList = findPolicyTrappedStates(
		toStateGraph(def),
		policyMoveGrants(manifest, model, field)
	);
	const trapped = new Set(trappedList);
	if (trapped.size === 0) {
		return {
			law: {
				law: 'policy-liveness',
				model,
				ok: true,
				detail: `${model}.${field}: all ${nonTerminal.length} non-terminal states have permitted transitions`
			},
			trapped,
			error: undefined
		};
	}
	const list = trappedList.join(', ');
	return {
		law: {
			law: 'policy-liveness',
			model,
			ok: false,
			detail: `${model}.${field} non-terminal state(s) have no policy granting an outgoing move: ${list}`
		},
		trapped,
		error: {
			code: 'verify/policy-state-trap',
			path: `src/data/model/${model}/+model.ts`,
			message: `Model '${model}' field '${field}' has non-terminal state(s) with no policy granting update.moves: ${list}`,
			help: 'Grant an appropriate policy update.moves out of these states, or mark them terminal (omit `to`).'
		}
	};
}

const WRITE_VERBS = new Set(['create', 'update', 'delete', 'import']);

/** Extracts `ctx.(create|update|delete|import).<model>` writes via AST walk (immune to comments & strings). */
function extractAstWrites(filename: string, source: string): ReadonlySet<string> {
	const written = new Set<string>();
	if (source.trim().length === 0) return written;
	const [script] = readSyntax(filename, source).scripts;
	if (script === undefined) return written;
	walk(script.program, (cur) => {
		if (cur['type'] !== 'MemberExpression' || cur['computed'] !== false) return;
		const inner = cur['object'];
		const prop = cur['property'];
		if (
			!isRecord(inner) ||
			inner['type'] !== 'MemberExpression' ||
			inner['computed'] !== false ||
			!isRecord(prop) ||
			prop['type'] !== 'Identifier' ||
			typeof prop['name'] !== 'string'
		)
			return;
		const verbNode = inner['property'];
		if (
			!isRecord(verbNode) ||
			verbNode['type'] !== 'Identifier' ||
			typeof verbNode['name'] !== 'string' ||
			!WRITE_VERBS.has(verbNode['name'])
		)
			return;
		const model = prop['name'];
		const rawVerb = verbNode['name'];
		if (rawVerb === 'import') {
			written.add(`${model}:create`);
			written.add(`${model}:update`);
		} else {
			written.add(`${model}:${rawVerb}`);
		}
	});
	return written;
}

function checkTriggerCycles(
	manifest: EngineManifest,
	automationSources: ReadonlyMap<string, string>
): { readonly laws: readonly ManifestLawCheck[]; readonly errors: readonly CheckDiagnostic[] } {
	type Verb = 'create' | 'update' | 'delete';
	const ALL_VERBS: readonly Verb[] = ['create', 'update', 'delete'];
	const edges: TriggerEdge[] = [];

	for (const [autoName, auto] of Object.entries(manifest.automations)) {
		if (auto.mode === 'call' || auto.on === undefined) continue;
		const src = automationSources.get(autoName) ?? '';
		const written = extractAstWrites(`+${autoName}.automation.ts`, src);
		for (const trigger of auto.on) {
			if ('cron' in trigger || 'at' in trigger) continue;
			const guarded =
				trigger.enters === true ||
				(trigger.changed !== undefined && trigger.changed.length > 0) ||
				trigger.where !== undefined;
			const triggerVerbs: readonly Verb[] =
				trigger.verbs !== undefined && trigger.verbs.length > 0 ? trigger.verbs : ALL_VERBS;
			for (const verb of triggerVerbs) {
				const fromNode = `${trigger.model}:${verb}`;
				for (const targetNode of written) {
					edges.push({ from: fromNode, to: targetNode, via: autoName, guarded });
				}
			}
		}
	}

	const cycles = findUnguardedTriggerCycles(edges);

	if (cycles.length === 0) {
		return {
			laws: [
				{
					law: 'trigger-termination',
					ok: true,
					detail: `No unguarded write-trigger cycles across ${Object.keys(manifest.automations).length} automations`
				}
			],
			errors: []
		};
	}

	return {
		laws: cycles.map((cycle) => ({
			law: 'trigger-termination' as const,
			ok: false,
			detail: `Unguarded write-trigger cycle: ${cycle}`
		})),
		errors: cycles.map((cycle) => ({
			code: 'verify/trigger-cycle',
			path: 'src/automation',
			message: `Unguarded write-trigger cycle detected: ${cycle}`,
			help: 'Guard the write trigger with `enters: true`, `changed: [...]`, or `where: { ... }` so the trigger loop terminates.'
		}))
	};
}

/**
 * Verifies all universal workspace laws directly from `EngineManifest` (and optional automation source map for
 * AST-backed write-trigger cycle detection). Pure and deterministic (<5 ms even on HRMS).
 */
export function verifyManifest(
	manifest: EngineManifest,
	automationSources?: ReadonlyMap<string, string>
): ManifestVerifyReport {
	const laws: ManifestLawCheck[] = [];
	const errors: CheckDiagnostic[] = [];
	const warnings: CheckDiagnostic[] = [];
	const mermaid: Record<string, string> = {};

	for (const entry of stateFieldsOf(manifest)) {
		const reach = checkStateReachability(entry);
		laws.push(reach.law);
		if (reach.error !== undefined) errors.push(reach.error);

		const live = checkPolicyLiveness(manifest, entry);
		laws.push(live.law);
		if (live.error !== undefined) errors.push(live.error);

		mermaid[`${entry.model}.${entry.field}`] = renderStateMermaid(
			entry.model,
			entry.field,
			entry.def,
			reach.unreachable,
			live.trapped
		);
	}

	if (automationSources !== undefined) {
		const triggers = checkTriggerCycles(manifest, automationSources);
		laws.push(...triggers.laws);
		errors.push(...triggers.errors);
	}

	return {
		ok: errors.length === 0,
		laws,
		errors,
		warnings,
		mermaid
	};
}
