// The assistant's runtime settings: an administrator's monthly spending limits (the workspace's, each member's by
// default, and each member's by a policy they hold), the models members may pick and the models System 1, System 2 and
// strong run, kept in `sys_config` under `agent` so they change without a source release. All AI calls (chat,
// infer_facility, sys_1 decisions, embed) enforce and account against the monthly caps; model classes (`fast`, `default`,
// `strong`) route distinctly instead of flattening to one model.
import { Context, Effect, Exit, Layer, Option, Schema, Stream } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { AgentSettings, SYSTEM_AGENTS, TRANSLATION_USD } from '../../protocol/shell-schemas.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { Ai } from '../ports.ts';
import {
	agentSettingsSql,
	recordSpendSql,
	recordTranslationSql,
	saveAgentSettingsSql,
	spentSql,
	tasksSpentSql,
	translationSpentSql
} from './settings.sql.ts';

export { AgentSettings, SYSTEM_AGENTS };
export const AGENT_KEY = 'agent';
const NONE: AgentSettings = {
	monthly: null,
	member: null,
	translation: TRANSLATION_USD,
	policies: {},
	models: [],
	system1: null,
	system2: null,
	system: SYSTEM_AGENTS
};

/** Optional member/policy attribution for facility AI calls (`infer_facility`, `sys_1`, `embed`). */
export const SpendActor = Context.Reference<
	{ readonly member: string | null; readonly policies: readonly string[] } | undefined
>('fuselage/SpendActor', { defaultValue: () => undefined });

export const agentSettings = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(AgentSettings) }), agentSettingsSql())
		.pipe(Effect.map(Option.match({ onNone: () => NONE, onSome: ({ value }) => value })));

const AGENT_SETTINGS_CACHE_MS = 5_000;
type HeldAgentSettings = { readonly settings: AgentSettings; readonly stamp: number };
const rememberedAgentSettings = new WeakMap<
	TenantDbShape,
	readonly [read: Effect.Effect<HeldAgentSettings, EngineError>, forget: Effect.Effect<void>]
>();
const readStampedAgentSettings = (db: TenantDbShape) =>
	Effect.suspend(() => {
		const stamp = db.configWrites();
		return Effect.map(agentSettings(db), (settings): HeldAgentSettings => ({ settings, stamp }));
	});
/** Cached `agentSettings(db)` refreshed immediately on any local `sys_config` write (`db.configWrites()`) and within 5 s across processes. */
export const cachedAgentSettings = Effect.fn('Agents.cachedSettings')(function* (
	db: TenantDbShape
) {
	const memo =
		rememberedAgentSettings.get(db) ??
		(yield* Effect.cachedInvalidateWithTTL(readStampedAgentSettings(db), (exit) =>
			Exit.isSuccess(exit) ? AGENT_SETTINGS_CACHE_MS : 0
		));
	rememberedAgentSettings.set(db, memo);
	const [read, forget] = memo;
	const held = yield* read;
	if (held.stamp === db.configWrites()) return held.settings;
	yield* forget;
	return (yield* read).settings;
});

export const saveAgentSettings = (db: TenantDbShape, s: AgentSettings) =>
	db.write(saveAgentSettingsSql(s));

/** Atomically records non-chat AI facility spend (`infer_facility`, `sys_1`, `embed`) in the current UTC month bucket. */
export const recordSpend = Effect.fn('Agents.recordSpend')(function* (
	db: TenantDbShape,
	costUsd: number,
	member: string | null = null
) {
	for (const bucket of member === null ? [null] : [null, member])
		yield* db.write(recordSpendSql(costUsd, bucket));
});
/** Counts what translating records cost, beside the workspace's bucket `AdminAi` charges. */
export const recordTranslation = (db: TenantDbShape, costUsd: number) =>
	db.write(recordTranslationSql(costUsd));
/** What translating records cost this calendar month (UTC). */
export const translationSpent = (db: TenantDbShape) =>
	db.value(Schema.Number, translationSpentSql());

/** What replies and AI facilities cost this calendar month (UTC): the workspace's, and `member`'s own (sub-agents included). */
export const spent = (db: TenantDbShape, member: string | null) =>
	db.value(Schema.Number, spentSql(member));

/** What system agents' tasks cost: this calendar month (UTC) across all of them, or `task`'s alone since it began. */
const tasksSpent = (db: TenantDbShape, task: string | null) =>
	db.value(Schema.Number, tasksSpentSql(task));

/** Whether spend reaches a cap; what is in flight may answer it with no read. */
const reaches = Effect.fnUntraced(function* (
	cap: number | null,
	inFlight: number,
	spend: ReturnType<typeof spent>
) {
	return cap !== null && (inFlight >= cap || (yield* spend) + inFlight >= cap);
});

/** A member's monthly cap: the most generous of their policies' caps, else the default. */
export const memberCap = (s: AgentSettings, policies: readonly string[]) => {
	const caps = policies.flatMap((policy) => s.policies[policy] ?? []);
	return caps.length > 0 ? Math.max(...caps) : s.member;
};

/**
 * The limit a new step would cross, or null: the workspace's first, then the member's (by their policies).
 * `inFlightUsd` includes uncommitted spend accumulated earlier in the current turn.
 */
export const overLimit = Effect.fn('Agents.overLimit')(function* (
	db: TenantDbShape,
	s: AgentSettings,
	member: string | null,
	policies: readonly string[],
	inFlightUsd: number = 0
) {
	const inFlight = Number.isFinite(inFlightUsd) && inFlightUsd > 0 ? inFlightUsd : 0;
	if (yield* reaches(s.monthly, inFlight, spent(db, null))) return 'workspace' as const;
	if (member !== null && (yield* reaches(memberCap(s, policies), inFlight, spent(db, member))))
		return 'member' as const;
	return null;
});

/**
 * The system limit a task's next step would cross, or null: the month's first, then the task's own. `task` null asks
 * whether a new task may start.
 */
export const overTaskLimit = Effect.fn('Agents.overTaskLimit')(function* (
	db: TenantDbShape,
	s: AgentSettings,
	task: string | null,
	inFlightUsd: number = 0,
	limits: Readonly<{ monthly: number | null; task: number | null }> = s.system
) {
	if (yield* reaches(limits.monthly, inFlightUsd, tasksSpent(db, null))) return 'monthly' as const;
	if (task !== null && (yield* reaches(limits.task, inFlightUsd, tasksSpent(db, task))))
		return 'task' as const;
	return null;
});

/** A model a turn may run: its own when allowed (or every model is), else the first allowed. */
export const allowedModel = (s: AgentSettings, model: string) => {
	const [first] = s.models;
	return first === undefined || s.models.includes(model) ? model : first;
};

/**
 * The administrator's model for a class (`'fast'`, `'default'`, `'strong'`), when the catalog lists it. `undefined`
 * leaves the class to the host's own model.
 */
export const resolveModelClass = (
	model: string,
	s: AgentSettings,
	catalog: { readonly models: readonly { readonly id: string }[] } | undefined
): string | undefined => {
	const picks =
		model === 'fast' ? [s.system1] : model === 'strong' ? [s.strong, s.system2] : [s.system2];
	const listed = new Set(catalog?.models.map(({ id }) => id));
	return picks.find((id) => id != null && listed.has(id)) ?? undefined;
};

/** The settings and the ledger fail as the host's AI does. */
export const upstream = Effect.mapError(
	(error: EngineError) => new FacilityFailure({ kind: 'upstream', message: error.message })
);

/**
 * The host's AI under the administrator's picks and monthly spend caps:
 * - decisions (`ask`) run on `system1` when listed;
 * - model classes route distinctly: `'fast'` -> `system1` -> `'fast'`, `'default'` -> `system2` -> `'default'`,
 *   `'strong'` -> `strong` -> `system2` -> `'strong'`; a class left is the host's own model;
 * - named models go as is;
 * - all `ask`, `infer`, and `embed` calls enforce workspace/member monthly spend caps, and non-chat calls
 *   (`sys_1`, `infer_facility`) record their USD cost in the monthly spend bucket.
 */
export const AdminAi = Layer.effect(
	Ai,
	Effect.gen(function* () {
		const ai = yield* Ai,
			db = yield* TenantDb,
			notices = yield* WorkspaceNotices;
		const settings = agentSettings(db).pipe(upstream);
		/** Admits a non-chat call under the caps; answers the member it is charged to. */
		const admit = Effect.fnUntraced(function* (s: AgentSettings) {
			const { member, policies } = (yield* SpendActor) ?? { member: null, policies: [] };
			const over = yield* overLimit(db, s, member, policies).pipe(upstream);
			if (over !== null)
				return yield* new FacilityFailure({
					kind: 'invalid',
					message: `Monthly ${over} AI spending limit reached.`
				});
			return member;
		});
		const charge = (cost: number | undefined, member: string | null) =>
			cost === undefined || !Number.isFinite(cost) || cost <= 0
				? Effect.void
				: recordSpend(db, cost, member).pipe(
						Effect.tapCause(Effect.logWarning),
						upstream,
						Effect.andThen(notices.spending)
					);
		const resolveClass = Effect.fn('AdminAi.resolveClass')(function* (
			model: string,
			s: AgentSettings
		) {
			const picked =
				model === 'fast'
					? s.system1 !== null
					: s.system2 !== null || (model === 'strong' && s.strong != null);
			if (!picked || !ai.models.includes(model)) return model;
			const catalog = yield* ai.catalog.pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.orElseSucceed(() => undefined)
			);
			return resolveModelClass(model, s, catalog) ?? model;
		});
		const ask: typeof ai.ask = (request, model) =>
			Effect.gen(function* () {
				const s = yield* settings,
					member = yield* admit(s);
				const pick = model === undefined ? s.system1 : null;
				const listed = pick !== null && (yield* ai.deciders).models.some(({ id }) => id === pick);
				const result = yield* ai.ask(request, listed ? pick : model);
				yield* charge(result.cost_usd, member);
				return result;
			});
		return {
			...ai,
			// an unbound decision function stays the one `hasSystem1` knows
			ask: Ai.hasSystem1(ai) ? ask : ai.ask,
			infer: (request) =>
				Stream.unwrap(
					Effect.gen(function* () {
						const s = yield* settings;
						// Chat turns already enforce workspace, member, and task spend caps (including in-flight cost) in `turn-step.ts`
						const member = request.purpose === 'chat' ? null : yield* admit(s);
						const model = yield* resolveClass(request.model, s);
						const events = ai.infer(model === request.model ? request : { ...request, model });
						return request.purpose === 'chat'
							? events
							: events.pipe(
									Stream.tap((event) =>
										event._tag === 'Response'
											? charge(event.response.usage.cost, member)
											: Effect.void
									)
								);
					})
				),
			embed: (inputs, model, dimensions) =>
				settings.pipe(
					Effect.flatMap(admit),
					Effect.andThen(() => ai.embed(inputs, model, dimensions))
				)
		};
	})
);
