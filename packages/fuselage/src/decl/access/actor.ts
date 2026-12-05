// `Actor`: who a request runs as. Members hold their teams' policies; the others are static.
import type { AppName, AutomationName } from '../names.ts';
import type { Id, RecordRef } from '../values.ts';

/** A transport address of an outside sender (a phone number, a Telegram id, an email address). */
export type Handle = string;
// ponytail: the platform automations (integration links and identity); the runs area owns the closed list.
/**
 * A platform automation a `system` actor can run as: notification delivery,
 * membership sync, embedding and pure index backfill.
 */
type PlatformAutomation =
	'notifications.deliver' | 'fuselage.membership' | 'fuselage.embed' | 'fuselage.index';

type Member = {
	kind: 'member';
	id: Id<'sys_user'>;
	email: string | null;
	phone: string | null;
	external: boolean;
	teams: readonly Id<'sys_team'>[];
	team_path: readonly string[];
	admin: boolean;
	party: RecordRef | null;
};

/**
 * Who a request runs as, discriminated by `kind`: a `member` (with teams and admin), an `envoy` answering a sender on
 * the instance it is deployed on, a public `visitor` of an app, an `api_key`, or the `system` running an automation, a
 * remote sync's read or write for one instance (`'<model>.sync.<sync>'`: the engine never sends a sync's own writes back
 * through it), or a platform run. `system` is the one reserved identity of the platform's own work: an automation run or
 * a remote sync page is it, holding the automation's or sync's `policies` whoever started it (who did is the run's
 * `trigger`, `ctx.trigger`), and its `actor.*` operands name no member, party or team (a remote sync's carries only
 * `actor.instance`), so an actor-scoped grant matches nothing (`fuselage check` refuses an automation or sync holding one).
 */
export type Actor =
	| Member
	| ({
			kind: 'envoy';
			envoy: Id<'sys_envoy'>;
			instance: Id<'sys_integration'>;
			sender: Handle;
	  } & (
			| { member: null; linked?: never }
			| { member: Id<'sys_user'>; linked?: Member }
	  )) // the linked sender, either audience
	| { kind: 'visitor'; app: AppName; visitor: string; anonymous?: true }
	| { kind: 'api_key'; key: Id<'sys_api_key'> }
	| {
			kind: 'system';
			run: Id<'sys_run'>;
			by:
				| { automation: AutomationName }
				| { platform: PlatformAutomation }
				| { sync: `${string}.sync.${string}`; instance: Id<'sys_integration'> };
	  };
