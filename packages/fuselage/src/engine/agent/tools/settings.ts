// `settings`: the person's own notices, and the Settings page's operations, each on an administrator's card.
import { Effect, Schema } from 'effect';
import { DbError, FacilityFailure } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { FuselageError } from '../../../protocol/errors.ts';
import { SetNotificationPreferences } from '../../../protocol/schema.ts';
import type { AgentSettings } from '../../../protocol/shell-schemas.ts';
import { applyWorkspaceSettings, WorkspaceSettingsOp } from '../../../shell/settings/data.ts';
import { Audit } from '../../audit.ts';
import { audited, auditContext } from '../../audit-operation.ts';
import { type IdentityHost, SIGNUP_KEY } from '../../identity/session.ts';
import { ACCESS_KEY, accessSettings } from '../../identity/settings.ts';
import { RETENTION_KEY, retentionState } from '../../runs/retention.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { isObj } from '../json.ts';
import { AGENT_KEY, agentSettings } from '../settings.ts';
import { internal, memberId, throughAgent } from './consent.ts';
import { settingsTool } from './definitions.ts';
import { err, ok } from './helpers.ts';
import { CLOSED, type AddTool, type SettingsInput, type ToolContext } from './types.ts';

const invalid = (message: string) => FuselageError.make('invalid_input', 'decode', message);

/** The whole input of `op`: one that takes only the keys it changes keeps the rest as stored. */
const wholeInput = Effect.fnUntraced(function* (
	db: Engine['db'],
	{ op, input }: typeof SettingsInput.Type
) {
	if (!isObj(input)) return input;
	switch (op) {
		case 'set_agent': {
			const system = isObj(input['system']) ? input['system'] : {};
			if (
				['monthly', 'member', 'policies'].some((key) => Object.hasOwn(input, key)) ||
				['monthly', 'task'].some((key) => Object.hasOwn(system, key))
			)
				return yield* invalid(
					'Spending limits are set by an administrator in Settings → Organization → Assistant, never here.'
				);
			const stored = yield* agentSettings(db);
			return { ...stored, ...input, system: { ...stored.system, ...system } };
		}
		case 'set_retention': {
			const { settings } = yield* retentionState(db);
			return { ...settings, ...input };
		}
		case 'set_access':
			return { ...(yield* accessSettings(db)), ...input };
		default:
			return input;
	}
});

/** Refuses a model `given` names that the host does not list, as the Settings page offers them: System 1's from its deciders. */
const checkModels = Effect.fnUntraced(function* (
	x: ToolContext,
	given: Json,
	input: AgentSettings
) {
	const { models, deciders } = yield* x.aiModels,
		names = (key: string) => isObj(given) && Object.hasOwn(given, key);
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
const targetOf = (change: WorkspaceSettingsOp) => {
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
		case 'setSignup':
			return config(SIGNUP_KEY);
		case 'revokeInvitation':
		case 'resendInvitation':
			return {
				id: change.input.id,
				table: 'sys_invitation',
				version: 'SELECT revision::text FROM sys_invitation WHERE id = $1'
			};
		default:
			return undefined;
	}
};
type Target = NonNullable<ReturnType<typeof targetOf>>;

/** The revision of a config row nobody has written yet. */
const UNWRITTEN = '-';
const STALE =
	'The target changed while approval was pending. Review the current settings and request a new confirmation.';

/** `identity` whose writes commit only while `target` is at the reviewed revision. */
const guarded = (identity: IdentityHost, target: Target, revision: string) => {
	const { db } = identity;
	return {
		...identity,
		db: {
			...db,
			write: (statement, given) => {
				// The reviewed row is locked until the audited write commits. Only a missing config row needs a table lock.
				const lock =
					revision === UNWRITTEN
						? { ...given, tables: [...(given?.tables ?? []), target.table] }
						: given;
				const unchanged = {
					text: `SELECT fus_assert(coalesce((${target.version} FOR UPDATE), '${UNWRITTEN}') = $2, 'stale_settings', NULL)`,
					params: [target.id, revision]
				};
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
		applyWorkspaceSettings(through, x.engine.manifest, authority, change).pipe(
			Effect.mapError((error) =>
				error instanceof DbError &&
				error.sqlstate === 'BA001' &&
				error.message.startsWith('stale_settings')
					? FuselageError.make('conflict', 'commit', STALE)
					: error
			)
		)
	).pipe(Effect.provideService(Audit, identity.audit ?? (yield* Audit)));
	// a change that answers nothing says what it set, so that nobody reads it back
	if (output === null || !('ids' in output))
		return ok({ kind: 'committed', output: output ?? { set: change.input } });
	const records = output.ids.map((id) => ({ model: 'sys_invitation', id }));
	x.receipts.push({ outcome: 'committed', callable: 'sys_invitation.create', records });
	return ok({ kind: 'committed', records, output });
});

export function bindSettings(x: ToolContext, add: AddTool): void {
	const { db, identity } = x.engine,
		{ authority: a } = x;
	add(settingsTool, function* (i) {
		if (i.op === 'notifications') {
			const member = memberId(a);
			if (member === null)
				return err('Personal notification settings apply to a signed-in member.');
			const preferences = yield* Schema.decodeUnknownEffect(
				SetNotificationPreferences,
				CLOSED
			)(i.input).pipe(Effect.mapError((error) => invalid(error.message)));
			return ok(yield* x.preferences(member, preferences));
		}
		if (!a.admin || identity === undefined)
			return err('Only a workspace administrator changes workspace settings.');
		const change = yield* Schema.decodeUnknownEffect(
			WorkspaceSettingsOp,
			CLOSED
		)({
			op: i.op,
			input: yield* wholeInput(db, i)
		}).pipe(Effect.mapError((error) => invalid(error.message)));
		if (change.op === 'set_agent') yield* checkModels(x, i.input, change.input);
		const target = targetOf(change);
		if (x.approved('settings', i)) return yield* commit(x, identity, change, target);
		if (target === undefined) return { confirm: true, input: i };
		const revision = yield* db.value(Schema.String, {
			text: `SELECT coalesce((${target.version}), '${UNWRITTEN}')`,
			params: [target.id]
		});
		return { confirm: true, input: i, revision };
	});
}
