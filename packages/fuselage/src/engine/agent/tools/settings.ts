// `ctx.settings`: the person's own notices, and the Settings page's operations, each on an administrator's card.
import { isJsonObject } from '@norbital-ai/store';
import { Effect, Schema } from 'effect';
import { DbError, FacilityFailure } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { SetNotificationPreferences } from '../../../protocol/schema.ts';
import type { AgentSettings } from '../../../protocol/shell-schemas.ts';
import {
	applyWorkspaceSettings,
	settingsNow,
	workspaceSettingsOp,
	type WorkspaceSettingsOp
} from '../../../shell/settings/data.ts';
import { Audit } from '../../audit.ts';
import { audited, auditContext } from '../../audit-operation.ts';
import { type IdentityHost, SIGNUP_KEY } from '../../identity/session.ts';
import { ACCESS_KEY } from '../../identity/settings.ts';
import { ALERTS_KEY } from '../../notifications/workspace.sql.ts';
import { THEME_KEY } from '../../theme.ts';
import { AUTOMATIONS_DISABLED_KEY } from '../../runs/disabled.ts';
import { RETENTION_KEY } from '../../runs/retention.ts';
import { AGENT_KEY } from '../settings.ts';
import { internal, memberId, throughAgent } from './consent.ts';
import { settingsTool } from './definitions.ts';
import { err, ok } from './helpers.ts';
import { revisionSql, unchangedSql } from './settings.sql.ts';
import { CLOSED, type AddTool, type ToolContext } from './types.ts';

const invalid = (message: string) => FuselageError.make('invalid_input', 'decode', message);

/** Whether a change of the assistant's settings names one of its spending limits. */
const limitsSpending = (input: Json): boolean => {
	const holds = (value: Json | undefined, keys: readonly string[]) =>
		isJsonObject(value) && keys.some((key) => Object.hasOwn(value, key));
	return (
		holds(input, ['monthly', 'member', 'translation', 'policies']) ||
		holds(isJsonObject(input) ? input['system'] : undefined, ['monthly', 'task'])
	);
};

/** Refuses a model `given` names that the host does not list, as the Settings page offers them: System 1's from its deciders. */
const checkModels = Effect.fnUntraced(function* (
	x: ToolContext,
	given: Json,
	input: AgentSettings
) {
	const { models, deciders } = yield* x.aiModels,
		names = (key: string) => isJsonObject(given) && Object.hasOwn(given, key);
	const named = [
		...(names('system1') ? [{ id: input.system1, listing: deciders }] : []),
		...(names('system2') ? [{ id: input.system2, listing: models }] : []),
		...(names('strong') ? [{ id: input.strong, listing: models }] : []),
		...(names('models') ? input.models.map((id) => ({ id, listing: models })) : [])
	];
	const unlisted: string[] = [];
	for (const { id, listing } of named) {
		if (id == null) continue;
		if (listing._tag === 'Unavailable')
			return yield* FacilityFailure.invalid(
				`The host could not list its models just now (${listing.reason}), so none can be checked; try again later.`
			);
		if (!listing.models.some((model) => model.id === id)) unlisted.push(`'${id}'`);
	}
	if (unlisted.length > 0)
		return yield* FacilityFailure.invalid(
			`The host lists no model ${unlisted.join(', ')}: describe_workspace 'system.models' lists them.`
		);
});

/** The row a change is reviewed against, rebuilt from the validated operation: its card stores the revision alone, never SQL. */
export const targetOf = (change: WorkspaceSettingsOp) => {
	const config = (id: string) => ({
		id,
		table: 'sys_config',
		version: 'SELECT xmin::text FROM sys_config WHERE key = $1'
	});
	switch (change.op) {
		case 'set_agent':
			return config(AGENT_KEY);
		case 'set_retention':
			return config(RETENTION_KEY);
		case 'set_access':
			return config(ACCESS_KEY);
		case 'set_theme':
			return config(THEME_KEY);
		case 'setSignup':
			return config(SIGNUP_KEY);
		case 'set_automation_enabled':
			return config(AUTOMATIONS_DISABLED_KEY);
		case 'set_alerts':
			return config(ALERTS_KEY);
		case 'revokeInvitation':
		case 'resendInvitation':
			return {
				id: change.input.id,
				table: 'sys_invitation',
				version: 'SELECT revision::text FROM sys_invitation WHERE id = $1'
			};
		case 'rotateKey':
		case 'revokeKey':
			return {
				id: change.input.id,
				table: 'sys_api_key',
				version: 'SELECT revision::text FROM sys_api_key WHERE id = $1'
			};
		case 'endSessions':
			return {
				id: change.input.id,
				table: 'sys_user',
				version: "SELECT revision::text FROM sys_user WHERE id = $1 AND kind <> 'anonymous'"
			};
		default:
			return undefined;
	}
};
type Target = NonNullable<ReturnType<typeof targetOf>>;

/** The revision of a config row nobody has written yet. */
export const UNWRITTEN = '-';
const STALE =
	'The target changed while approval was pending. Review the current settings and request a new confirmation.';

/** `identity` whose first guarded write commits only while `target` is at the reviewed revision. */
const guarded = (identity: IdentityHost, target: Target, revision: string) => {
	const { db } = identity;
	let verified = false;
	return {
		...identity,
		db: {
			...db,
			write: (statement, given) => {
				if (verified) return db.write(statement, given);
				verified = true;
				// The reviewed row is locked until the audited write commits. Only a missing config row needs a table lock.
				const lock =
					revision === UNWRITTEN
						? { ...given, tables: [...(given?.tables ?? []), target.table] }
						: given;
				const unchanged = unchangedSql(target, revision);
				return db
					.transaction({
						...(lock === undefined ? {} : { lock }),
						statements: [unchanged, statement]
					})
					.pipe(
						Effect.flatMap(([, rows]) =>
							rows === undefined
								? Effect.fail(DbError.make('08P01', 'Missing settings write result.'))
								: Effect.succeed(rows)
						)
					);
			}
		}
	} satisfies IdentityHost;
};

const commit = Effect.fn('AgentTool.commitSettings')(function* (
	x: ToolContext,
	identity: IdentityHost,
	change: WorkspaceSettingsOp,
	target: Target | undefined
) {
	const revision = x.reviewedRevision;
	if (!internal(x.authority))
		return err('Only an active workspace administrator changes workspace settings.');
	if (
		target !== undefined &&
		(revision === undefined || (revision === UNWRITTEN && target.table !== 'sys_config'))
	)
		return err(STALE);
	const authority = throughAgent(x),
		through =
			target === undefined || revision === undefined
				? identity
				: guarded(identity, target, revision);
	// audited as the Settings page's own operation (`POST /settings`): one event, the identity writes inside it
	const output = yield* audited(
		identity.db,
		{ category: 'identity', action: change.op, ...auditContext(authority, change) },
		applyWorkspaceSettings(through, x.engine.manifest, authority, change, {
			rawDb: identity.db,
			publish: x.engine.live.publish,
			ends: x.engine.runEnds,
			wake: x.engine.wake
		}).pipe(
			Effect.mapError((error) =>
				error instanceof DbError &&
				error.sqlstate === 'BA001' &&
				error.message.startsWith('stale_settings')
					? FuselageError.make('conflict', 'commit', STALE)
					: error
			)
		)
	).pipe(Effect.provideService(Audit, identity.audit ?? (yield* Audit)));
	if (output !== null && 'ids' in output)
		x.receipts.push({
			outcome: 'committed',
			callable: 'sys_invitation.create',
			records: output.ids.map((id) => ({ model: 'sys_invitation', id }))
		});
	return ok(output);
});

export function bindSettings(x: ToolContext, add: AddTool): void {
	const { db, identity } = x.engine,
		{ authority: a } = x;
	add(settingsTool, function* ({ op, input = {} }) {
		if (op === 'notifications') {
			const member = memberId(a);
			if (member === null)
				return err('Personal notification settings apply to a signed-in member.');
			const preferences = yield* Schema.decodeUnknownEffect(
				SetNotificationPreferences,
				CLOSED
			)(input).pipe(Effect.mapError((error) => invalid(error.message)));
			return ok(yield* x.preferences({ id: member, admin: a.admin }, preferences));
		}
		if (!a.admin || identity === undefined)
			return err('Only a workspace administrator reads or changes workspace settings.');
		if (op === 'get') return ok(yield* settingsNow(identity, x.engine.manifest));
		if (op === 'set_agent' && limitsSpending(input))
			return err(
				'Spending limits are set by an administrator in Settings → Organization → Assistant, never here.'
			);
		const asked = { op, input },
			change = yield* workspaceSettingsOp(db, asked);
		if (change.op === 'set_agent') yield* checkModels(x, input, change.input);
		if (change.op === 'set_automation_enabled') {
			const spec = Object.hasOwn(x.engine.manifest.automations, change.input.automation)
				? x.engine.manifest.automations[change.input.automation]
				: undefined;
			if (spec === undefined)
				return err(`'${change.input.automation}' is not a declared automation.`);
			if (spec.mode === 'call')
				return err(`Call-mode automation '${change.input.automation}' cannot be turned off.`);
		}
		const target = targetOf(change);
		if (x.approved(settingsTool.name, asked)) return yield* commit(x, identity, change, target);
		if (target === undefined) return { confirm: true, input: asked };
		const revision = yield* db.value(Schema.String, revisionSql(target));
		return { confirm: true, input: asked, revision };
	});
}
