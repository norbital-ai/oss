// The notices the platform running a workspace speaks (`sys_notification.source` 'workspace'): what its host tells it,
// a failed run, sync or connection, a job its pace guard holds back, and the month's AI spend. Only staff hear them, each
// member once per note.
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
import {
	type NoteLink,
	Port,
	type WorkspaceFault,
	type WorkspaceNote
} from '@norbital-ai/host-api';
import type { NoticeI18n } from '../../protocol/schema.ts';
import {
	DEFAULT_WORKSPACE_ALERTS,
	WorkspaceAlerts,
	type WorkspaceAlertsState
} from '../../protocol/shell-schemas.ts';
import { agentSettings, spent } from '../agent/settings.ts';
import { LIMITS, type Authority } from '../contracts.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import type { EngineError } from '../errors.ts';
import { bindingsAt } from '../query/reader.ts';
import { next_due } from '../runs/queue.ts';
import { Activation, AgentHost, Live, Manifest, Wake } from '../services.ts';
import { Chain } from '../write/sql.ts';
import { noticePiece, OWN_RECIPIENT } from './queue.ts';

/** Whether a note is told to whoever an agent works for: a staff member who hears it (`HEARS`). */
export const hears = (
	{ to }: Pick<WorkspaceNote, 'to'>,
	{ actor, admin }: Pick<Authority, 'actor' | 'admin'>
): boolean =>
	actor.kind === 'member' &&
	!actor.external &&
	(to === 'everyone' || (to === 'admins' ? admin : to.member === actor.id));
/** SQL: staff member `u` hears note `n`. */
const HEARS = `u.active AND u.kind = 'staff' AND CASE n."to"
	WHEN '"everyone"' THEN true WHEN '"admins"' THEN u.admin ELSE n."to"->>'member' = u.id END`;

const ALERTS_KEY = 'alerts';
/** Which of its own failures a workspace tells its administrators; all of them until one says otherwise. */
export const alertSettings = (db: Pick<TenantDbShape, 'one'>) =>
	db
		.one(Schema.Struct({ value: Schema.fromJsonString(WorkspaceAlerts) }), {
			text: 'SELECT value FROM sys_config WHERE key = $1',
			params: [ALERTS_KEY]
		})
		.pipe(
			Effect.map(
				Option.match({ onNone: () => DEFAULT_WORKSPACE_ALERTS, onSome: ({ value }) => value })
			)
		);
export const saveAlertSettings = (db: TenantDbShape, settings: WorkspaceAlerts) =>
	db
		.write({
			text: `INSERT INTO sys_config (key, value) VALUES ($1, $2)
				ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			params: [ALERTS_KEY, JSON.stringify(settings)]
		})
		.pipe(Effect.as(settings));
/** The settings beside the month's AI spend and its limit, as Command center shows them. */
export const alertsState = (db: TenantDbShape) =>
	Effect.all([alertSettings(db), agentSettings(db), spent(db, null)]).pipe(
		Effect.map(([settings, agent, ai_monthly_spent]): WorkspaceAlertsState => ({
			settings,
			ai_monthly_cap: agent.monthly,
			ai_monthly_spent
		}))
	);

/** Where the engine shows a failure the host does not follow up. */
const shown = ({ kind, run }: Pick<WorkspaceFault, 'kind' | 'run'>): NoteLink =>
	kind === 'integration'
		? { path: '/workspace/connection/integrations', label: 'Open integrations' }
		: {
				path: `/workspace/command-center/queue/runs${run === null ? '' : `/${encodeURIComponent(run)}`}`,
				label: 'Open the run'
			};

export type LocalizedWorkspaceNote = WorkspaceNote & { readonly i18n?: NoticeI18n | undefined };

export type WorkspaceNoticesShape = {
	/** Tells each note to the staff its `to` names, once each, in their inbox and on each channel switched on for them. */
	readonly tell: (notes: readonly LocalizedWorkspaceNote[]) => Effect.Effect<void, EngineError>;
	/** Tells the host of a failure, and administrators of its problem once in the workspace's day. */
	readonly failed: (fault: WorkspaceFault) => Effect.Effect<void>;
	/** Tells administrators, once in the workspace's day, that the pace guard holds `automation` back (`LIMITS.wakeSpin`). */
	readonly paced: (automation: string, run: string) => Effect.Effect<void>;
	/** Tells administrators once a month that AI spend passed their threshold, and once that it reached the limit. */
	readonly spending: Effect.Effect<void>;
	/**
	 * Tells administrators, once in the workspace's day per channel, that a notice did not go out on a channel switched
	 * on for its member (`channel` is the channel's name as people read it). Nothing was sent elsewhere instead.
	 */
	readonly undelivered: (channel: string, reason: string) => Effect.Effect<void>;
};
export class WorkspaceNotices extends Context.Service<WorkspaceNotices, WorkspaceNoticesShape>()(
	'fuselage/WorkspaceNotices'
) {}

export const WorkspaceNoticesLive = Layer.effect(
	WorkspaceNotices,
	Effect.gen(function* () {
		// whoever works on a preview watches it: what happens there is no news of the workspace
		if ((yield* Activation).preview === true)
			return {
				tell: () => Effect.void,
				failed: () => Effect.void,
				paced: () => Effect.void,
				spending: Effect.void,
				undelivered: () => Effect.void
			};
		const db = yield* TenantDb,
			live = yield* Live,
			wake = yield* Wake,
			{ workspace } = yield* Manifest,
			{ fault: follow } = yield* AgentHost;

		const enabledFor = (
			category: WorkspaceNote['category'],
			settings: WorkspaceAlerts
		): boolean => {
			switch (category) {
				case undefined:
					return true;
				case 'storage':
					return settings.storage_nearly_full;
				case 'maintenance':
					return settings.maintenance;
				case 'deployments':
					return settings.deployments;
				case 'bulletin_admin':
					return settings.bulletin_admin;
			}
		};

		const tell = Effect.fn('WorkspaceNotices.tell')(function* (
			notes: readonly LocalizedWorkspaceNote[]
		) {
			if (notes.length === 0) return;
			const settings = notes.some((note) => note.category !== undefined)
				? yield* alertSettings(db)
				: DEFAULT_WORKSPACE_ALERTS;
			const filtered = notes.filter((note) => enabledFor(note.category, settings));
			if (filtered.length === 0) return;
			const c = new Chain();
			noticePiece(
				c,
				'told',
				`INSERT INTO sys_notification (id, source, recipient, member, title, body, link, once, attachments, at)
SELECT 'event:' || n.id || ':' || u.id, 'workspace',
	CASE WHEN n.i18n IS NULL THEN ${OWN_RECIPIENT} ELSE ${OWN_RECIPIENT} || jsonb_build_object('i18n', n.i18n) END,
	u.id, n.title, n.body, n.link,
	'event:' || n.id || ':' || u.id, '[]'::jsonb, n.at::timestamptz
FROM jsonb_to_recordset(${c.p(JSON.stringify(filtered))}::jsonb)
	AS n(id text, at text, title text, body text, "to" jsonb, link jsonb, i18n jsonb)
JOIN sys_user u ON ${HEARS}
ON CONFLICT (once) DO NOTHING`
			);
			const told = yield* nativeCommit(
				db.write,
				live.publish,
				c,
				Schema.Struct({ ...CapturedResult.fields, next_due: Schema.NullOr(Schema.String) }),
				`${next_due(c)}::text AS next_due`
			);
			if (told.next_due !== null) yield* wake.at(told.next_due);
		});

		/** Where the host follows a failure up; `null` from one that does not, or could not be told. */
		const followed = (fault: WorkspaceFault) =>
			follow === undefined
				? Effect.succeed(null)
				: Port.attempt('agent.fault', () => follow(fault)).pipe(
						Port.call('agent.fault', LIMITS.callMs.http),
						Effect.tapCause(Effect.logWarning),
						Effect.orElseSucceed(() => null)
					);
		const failed = Effect.fn('WorkspaceNotices.failed')(function* (fault: WorkspaceFault) {
			const link = (yield* followed(fault)) ?? shown(fault);
			const settings = yield* alertSettings(db);
			if (!settings[`${fault.kind}_failed`]) return;
			const { now, today } = bindingsAt(yield* Clock.currentTimeMillis, workspace.tz);
			yield* tell([
				{
					id: `failed:${fault.kind}:${fault.name}:${today}`,
					at: now,
					title: `${fault.kind === 'automation' ? 'Automation' : 'Integration'} failed: ${fault.name}`,
					body: fault.error.trim().slice(0, 500) || undefined,
					to: 'admins',
					link,
					i18n: {
						title: {
							key:
								fault.kind === 'automation'
									? 'Automation failed: {name}'
									: 'Integration failed: {name}',
							values: { name: fault.name }
						},
						...(link.label ? { label: { key: link.label } } : {})
					}
				}
			]);
		});

		// held back, not failed: no fault for the host, and a title of its own under the same setting
		const paced = Effect.fn('WorkspaceNotices.paced')(function* (name: string, run: string) {
			if (!(yield* alertSettings(db)).automation_failed) return;
			const { now, today } = bindingsAt(yield* Clock.currentTimeMillis, workspace.tz);
			const seconds = LIMITS.wakeSpin.backoffMs / 1000,
				link = shown({ kind: 'automation', run });
			yield* tell([
				{
					id: `paced:${name}:${today}`,
					at: now,
					title: `Automation slowed: ${name}`,
					body: `Keeps starting itself; slowed to once every ${seconds} s`,
					to: 'admins',
					link,
					i18n: {
						title: { key: 'Automation slowed: {name}', values: { name } },
						body: {
							key: 'Keeps starting itself; slowed to once every {seconds} s',
							values: { seconds }
						},
						label: { key: link.label }
					}
				}
			]);
		});

		const spending = Effect.fn('WorkspaceNotices.spending')(function* () {
			const { ai_spend_threshold_pct: threshold } = yield* alertSettings(db);
			if (threshold === null) return;
			const { monthly } = yield* agentSettings(db);
			if (monthly === null || monthly <= 0) return;
			const current = yield* spent(db, null),
				pct = Math.round((current / monthly) * 1000) / 10;
			if (pct < threshold) return;
			const at = new Date(yield* Clock.currentTimeMillis).toISOString(),
				month = at.slice(0, 7),
				reached = current >= monthly;
			yield* tell([
				{
					id: `${reached ? 'ai_limit' : 'ai_spend'}:${month}`,
					at,
					title: reached
						? 'The monthly AI limit is reached'
						: `AI spend passed ${threshold}% of the monthly limit`,
					body: `Spent in ${month} (UTC): USD ${current.toFixed(2)} of USD ${monthly.toFixed(2)} (${pct}%).`,
					to: 'admins',
					link: { path: '/workspace/organization/assistant', label: 'Review the limit' },
					i18n: {
						title: reached
							? { key: 'The monthly AI limit is reached' }
							: {
									key: 'AI spend passed {threshold}% of the monthly limit',
									values: { threshold }
								},
						body: {
							key: 'Spent in {month} (UTC): USD {spent} of USD {limit} ({pct}%).',
							values: {
								month,
								spent: current.toFixed(2),
								limit: monthly.toFixed(2),
								pct
							}
						},
						label: { key: 'Review the limit' }
					}
				}
			]);
		});

		const undelivered = Effect.fn('WorkspaceNotices.undelivered')(function* (
			channel: string,
			reason: string
		) {
			const { now, today } = bindingsAt(yield* Clock.currentTimeMillis, workspace.tz);
			const link = { path: '/workspace/command-center/people', label: 'Open People' };
			yield* tell([
				{
					id: `undelivered:${channel}:${today}`,
					at: now,
					title: `Notification not delivered: ${channel}`,
					body: reason.trim().slice(0, 500) || undefined,
					to: 'admins',
					link,
					i18n: {
						title: { key: 'Notification not delivered: {channel}', values: { channel } },
						label: { key: link.label }
					}
				}
			]);
		});

		const logged = <E>(work: Effect.Effect<void, E>) =>
			work.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
		return {
			tell,
			failed: (fault) => logged(failed(fault)),
			paced: (automation, run) => logged(paced(automation, run)),
			spending: logged(Effect.suspend(spending)),
			undelivered: (channel, reason) => logged(undelivered(channel, reason))
		};
	})
);
