// Connection lifecycle finite-state machine shared by connection cards, Settings and Envoys.
// Every card resolves deterministically to one phase, one status badge and one primary CTA button, lists only its page's
// kind of integration, and summarizes a connected account's health from what the host already keeps.
import type { InstanceStatus } from '@norbital-ai/host-api';
import type { ConnectionState, ConnectionStatus } from '../decl/runtime/connection.ts';
import type { IntegrationScope } from '../decl/runtime/integration.ts';
import type { SyncHealth } from '../engine/sync/health-schema.ts';
import type { IntegrationOffer } from '../protocol/schema.ts';
import type { Delivery } from '../shell/settings/data.ts';

/**
 * The lifecycle phases of a connection card:
 * - `not_installed`: no `sys_integration` record exists yet
 * - `not_connected`: record created, not yet paired (or pairing cancelled)
 * - `connecting`: pairing, connecting or reconnecting in progress
 * - `connected`: paired and active
 * - `disconnected`: manually disconnected by the user (`unpaired` with `code: 'disconnected'`)
 * - `paused`: record disabled (`active === false`)
 * - `error`: link or host failure requiring retry
 */
export type ConnectionPhase =
	| 'not_installed'
	| 'not_connected'
	| 'connecting'
	| 'connected'
	| 'disconnected'
	| 'paused'
	| 'error';

/** Semantic status tone mapped to `--tone-*` tokens. */
export type ConnectionTone = 'neutral' | 'info' | 'success' | 'warning' | 'destructive';

/** The primary state-transition action a card's CTA button triggers. */
export type ConnectionAction =
	| 'install'
	| 'connect'
	| 'continue'
	| 'cancel'
	| 'disconnect'
	| 'reconnect'
	| 'retry'
	| 'resume'
	| 'manage';

/** Primary button specification produced by the connection FSM for the card's current phase. */
export type ConnectionCta = {
	readonly action: ConnectionAction;
	readonly label: string;
	readonly variant: 'default' | 'outline';
	readonly disabled: boolean;
};

/** Resolved display snapshot for one connection card: phase, badge tone/label, account, detail and primary CTA. */
export type ConnectionSnapshot = {
	readonly phase: ConnectionPhase;
	/** Short badge label (English key for `t(...)`). */
	readonly label: string;
	readonly tone: ConnectionTone;
	/** Connected account identity when live. */
	readonly account: string | null;
	/** Concise error or detail message when present. */
	readonly detail: string | null;
	readonly cta: ConnectionCta;
};

/** Inputs to `resolveConnectionState` combining durable row state, live status and local UI flags. */
export type ConnectionFsmInput =
	| {
			readonly installed: false;
			readonly busy?: boolean | undefined;
			readonly error?: string | null | undefined;
			/** `false` when the host has no available provider for this integration. */
			readonly available?: boolean | undefined;
			/** Whether the caller has permission to mutate this connection. */
			readonly readonly?: boolean | undefined;
	  }
	| {
			readonly installed: true;
			readonly active?: boolean | undefined;
			readonly status: InstanceStatus | null;
			/** Fallback durable status from the `sys_integration` row while live status loads. */
			readonly storedStatus?: ConnectionStatus | null | undefined;
			readonly busy?: boolean | undefined;
			readonly error?: string | null | undefined;
			/** `false` when the host has no available provider for this integration. */
			readonly available?: boolean | undefined;
			/** Whether the pairing/setup sheet is currently open. */
			readonly setupOpen?: boolean | undefined;
			/** Whether the caller can resume a paused instance. */
			readonly canResume?: boolean | undefined;
			/** Whether the caller has permission to mutate this connection. */
			readonly readonly?: boolean | undefined;
	  };

/**
 * Pure FSM resolver: maps durable row + live host status + interaction flags into the card's
 * visual phase, badge tone and primary CTA transition.
 */
export function resolveConnectionState(input: ConnectionFsmInput): ConnectionSnapshot {
	const busy = input.busy === true;
	const available = input.available !== false;
	const locked = input.readonly === true;

	if (!input.installed) {
		return {
			phase: 'not_installed',
			label: 'Not yet installed',
			tone: 'neutral',
			account: null,
			detail: input.error ?? null,
			cta: {
				action: 'install',
				label: busy ? 'Installing…' : 'Install',
				// a slot waiting to be set up is no call to action: the page's own stays the one filled button
				variant: 'outline',
				disabled: busy || !available || locked
			}
		};
	}

	const liveState = input.status?.state ?? input.storedStatus?.state;
	const code =
		input.status !== null && input.status.state === 'error'
			? (input.status.code ?? null)
			: (input.storedStatus?.code ?? null);
	const account =
		input.status !== null
			? 'account' in input.status
				? (input.status.account ?? null)
				: null
			: (input.storedStatus?.account ?? null);
	const linkError =
		input.error ??
		(input.status !== null
			? input.status.state === 'error'
				? input.status.error
				: null
			: (input.storedStatus?.error ?? null));
	const detail =
		input.status !== null && 'detail' in input.status ? (input.status.detail ?? null) : null;

	if (input.active === false) {
		return {
			phase: 'paused',
			label: 'Paused',
			tone: 'warning',
			account,
			detail: input.error ?? null,
			cta: input.canResume
				? {
						action: 'resume',
						label: busy ? 'Working…' : 'Resume',
						variant: 'default',
						disabled: busy || locked
					}
				: {
						action: 'manage',
						label: 'Manage',
						variant: 'outline',
						disabled: busy
					}
		};
	}

	if (liveState === 'error' || (input.error !== null && input.error !== undefined)) {
		return {
			phase: 'error',
			label: 'Error',
			tone: 'destructive',
			account,
			detail: linkError,
			cta: {
				action: 'retry',
				label: busy ? 'Connecting…' : 'Retry',
				variant: 'default',
				disabled: busy || !available || locked
			}
		};
	}

	if (liveState === 'pairing' || liveState === 'connecting' || liveState === 'reconnecting') {
		const label =
			liveState === 'pairing'
				? 'Pairing'
				: liveState === 'reconnecting'
					? 'Reconnecting'
					: 'Connecting';
		return {
			phase: 'connecting',
			label,
			tone: 'info',
			account,
			detail,
			cta:
				input.setupOpen === true
					? {
							action: 'cancel',
							label: 'Cancel',
							variant: 'outline',
							disabled: busy || locked
						}
					: {
							action: 'continue',
							label: liveState === 'pairing' ? 'Continue setup' : 'View status',
							variant: 'default',
							disabled: busy
						}
		};
	}

	if (liveState === 'connected') {
		return {
			phase: 'connected',
			label: 'Connected',
			tone: 'success',
			account,
			detail,
			cta: {
				action: 'disconnect',
				label: busy ? 'Disconnecting…' : 'Disconnect',
				variant: 'outline',
				disabled: busy || locked
			}
		};
	}

	if (code === 'disconnected') {
		return {
			phase: 'disconnected',
			label: 'Disconnected',
			tone: 'warning',
			account: null,
			detail: null,
			cta: {
				action: 'reconnect',
				label: busy ? 'Connecting…' : 'Reconnect',
				variant: 'default',
				disabled: busy || !available || locked
			}
		};
	}

	return {
		phase: 'not_connected',
		label: 'Not connected',
		tone: 'neutral',
		account: null,
		detail: null,
		cta: {
			action: 'connect',
			label: busy ? 'Connecting…' : 'Connect',
			variant: 'default',
			disabled: busy || !available || locked
		}
	};
}

/**
 * The definitions a connections page lists, only its own kind: the personal page the member's own accounts (`named`: what
 * their policies grant, else the accounts they hold), the workspace page the workspace's accounts and the definitions
 * declared for it. A definition of the other kind is never listed, whatever a page names.
 */
export function listedConnections(
	scope: IntegrationScope,
	offers: readonly Pick<IntegrationOffer, 'integration' | 'scope' | 'declared'>[],
	rows: readonly { readonly integration: string }[],
	named: readonly string[] | undefined
): readonly string[] {
	const own = new Set(
		offers.filter((offer) => offer.scope === scope).map((offer) => offer.integration)
	);
	const candidates =
		named ??
		(scope === 'personal'
			? rows.map((row) => row.integration)
			: [
					...rows.map((row) => row.integration),
					...offers.filter((offer) => offer.declared === true).map((offer) => offer.integration)
				]);
	return [...new Set(candidates)].filter((name) => own.has(name));
}

/** One health fact's value: the card formats instants in the viewer's locale. */
export type HealthValue =
	| { readonly kind: 'instant'; readonly at: string }
	| { readonly kind: 'count'; readonly count: number }
	| { readonly kind: 'seconds'; readonly seconds: number }
	| { readonly kind: 'text'; readonly text: string };
/** What a health fact is about: the account's link, its syncs, or its sends over the last day. */
export type HealthGroup = 'connection' | 'sync' | 'sends';
/** One line of a connection's health details: an English `label` for `t(...)` and its value. */
export type HealthFact = {
	readonly group: HealthGroup;
	readonly label: string;
	readonly value: HealthValue;
};
/** The card's one line: what is wrong first, else what the account last did. */
export type HealthLine =
	| { readonly kind: 'sync_failing'; readonly since: string }
	/** A sync runs, and holds something a person must look at. */
	| { readonly kind: 'sync_review' }
	| { readonly kind: 'sends_failed'; readonly count: number }
	| { readonly kind: 'sends_retrying'; readonly count: number }
	| { readonly kind: 'sent'; readonly count: number }
	| { readonly kind: 'healthy'; readonly since: string | null };
/** A connected account's health: a tone for its dot, one line, and the facts its details list. */
export type ConnectionHealth = {
	readonly tone: Extract<ConnectionTone, 'success' | 'warning' | 'destructive'>;
	readonly line: HealthLine;
	readonly facts: readonly HealthFact[];
};
/** What a connected account's health is read from; nothing here is tracked for the card alone. */
export type ConnectionHealthInput = {
	/** The row's durable `sys_integration.status`: when its link state began, its syncs' `health` and `failing`. */
	readonly stored: ConnectionStatus | null;
	/** The live link status, once the host answered. */
	readonly live: InstanceStatus | null;
	/** Its outbound deliveries over the last day, where the page reads them (an administrator's Settings). */
	readonly delivery?: Delivery | undefined;
	/** Its syncs' read and write health, once the details asked for it. */
	readonly sync?: SyncHealth | undefined;
};

/**
 * A connected account's health: a failing sync first, then failed and retrying sends, else what it sent or how long it has
 * been connected. Its facts hold only what is known: a sync's facts once it has read, written or failed.
 */
export function connectionHealth(input: ConnectionHealthInput): ConnectionHealth {
	const { stored } = input;
	const since = input.live?.since ?? stored?.since ?? null;
	const health = stored?.health;
	const failingSince =
		Object.values(stored?.failing ?? {}).toSorted((a, b) => Date.parse(a) - Date.parse(b))[0] ??
		null;
	const sync = input.sync;
	const synced =
		sync !== undefined &&
		(sync.last_read_at !== null ||
			sync.pending + sync.dead + sync.failed > 0 ||
			sync.initialization !== null);
	const sends = input.delivery;
	const facts: HealthFact[] = [
		...(since === null
			? []
			: [fact('connection', 'Connected since', { kind: 'instant', at: since })]),
		...(health?.state === 'attention'
			? [
					...(failingSince === null
						? []
						: [fact('sync', 'Failing since', { kind: 'instant', at: failingSince })]),
					fact('sync', 'Error', {
						kind: 'text',
						text: health.message ?? health.code ?? 'Needs attention'
					})
				]
			: []),
		...(sync === undefined || !synced
			? []
			: [
					...(sync.last_read_at === null
						? []
						: [fact('sync', 'Last read', { kind: 'instant', at: sync.last_read_at })]),
					...(sync.lag_seconds === null
						? []
						: [
								fact('sync', 'Read lag', {
									kind: 'seconds',
									seconds: Math.max(0, Math.round(sync.lag_seconds))
								})
							]),
					...(sync.last_change_at === null
						? []
						: [fact('sync', 'Last change', { kind: 'instant', at: sync.last_change_at })]),
					...(sync.last_hint_at === null
						? []
						: [fact('sync', 'Last webhook', { kind: 'instant', at: sync.last_hint_at })]),
					fact('sync', 'Pending writes', { kind: 'count', count: sync.pending }),
					fact('sync', 'Failed writes', { kind: 'count', count: sync.failed }),
					fact('sync', 'Dead letters', { kind: 'count', count: sync.dead }),
					...(sync.initialization === null
						? []
						: [
								fact('sync', 'Initial sync', {
									kind: 'text',
									text: sync.initialization.message ?? 'Initial sync could not finish.'
								})
							])
				]),
		...(sends === undefined
			? []
			: [
					fact('sends', 'Sent', { kind: 'count', count: sends.sent }),
					fact('sends', 'Queued', { kind: 'count', count: sends.pending }),
					fact('sends', 'Retrying', { kind: 'count', count: sends.retrying }),
					fact('sends', 'Failed', { kind: 'count', count: sends.failed }),
					fact('sends', 'Skipped', { kind: 'count', count: sends.skipped }),
					...(sends.nextRetry === null
						? []
						: [fact('sends', 'Next retry', { kind: 'instant', at: sends.nextRetry })]),
					...(sends.lastError === null
						? []
						: [fact('sends', 'Last error', { kind: 'text', text: sends.lastError })])
				])
	];
	if (health?.state === 'attention')
		return failingSince === null
			? { tone: 'warning', line: { kind: 'sync_review' }, facts }
			: { tone: 'destructive', line: { kind: 'sync_failing', since: failingSince }, facts };
	if (sends !== undefined && sends.failed > 0)
		return { tone: 'destructive', line: { kind: 'sends_failed', count: sends.failed }, facts };
	if (sends !== undefined && sends.retrying > 0)
		return { tone: 'warning', line: { kind: 'sends_retrying', count: sends.retrying }, facts };
	if (sends !== undefined && sends.sent > 0)
		return { tone: 'success', line: { kind: 'sent', count: sends.sent }, facts };
	return { tone: 'success', line: { kind: 'healthy', since }, facts };
}

const fact = (group: HealthGroup, label: string, value: HealthValue): HealthFact => ({
	group,
	label,
	value
});

/** What is wrong with a connected account, as its badge says it; none while it is fine. */
export const troubleOf = (
	line: HealthLine,
	t: (key: string) => string,
	ago: (at: string) => string
): string | null => {
	switch (line.kind) {
		case 'sync_failing':
			return t('Sync failing · {when}').replace('{when}', ago(line.since));
		case 'sync_review':
			return t('Needs review');
		case 'sends_failed':
			return t('{count} failed to send in the last day').replace('{count}', String(line.count));
		case 'sends_retrying':
			return t('{count} retrying to send').replace('{count}', String(line.count));
		case 'sent':
		case 'healthy':
			return null;
	}
};

/** One connection as a page reads it. */
export type ConnectionRow = {
	readonly id: string;
	readonly name: string;
	readonly state: ConnectionState;
	readonly status: ConnectionStatus | null;
};
/** How one connection stands, in words, with what its details list. */
export type ConnectionStanding = {
	readonly id: string;
	readonly name: string;
	readonly phase: ConnectionPhase;
	readonly label: string;
	readonly tone: ConnectionTone;
	readonly facts: readonly HealthFact[];
};
const standingOf = (
	{ id, name, state, status }: ConnectionRow,
	t: (key: string) => string,
	ago: (at: string) => string
): ConnectionStanding => {
	const { phase, label, tone, detail } = resolveConnectionState({
		installed: true,
		active: state !== 'paused',
		status: null,
		storedStatus: status
	});
	if (phase !== 'connected')
		return {
			id,
			name,
			phase,
			label: t(label),
			tone,
			facts: detail === null ? [] : [fact('connection', 'Error', { kind: 'text', text: detail })]
		};
	const { line, tone: health, facts } = connectionHealth({ stored: status, live: null }),
		trouble = troubleOf(line, t, ago);
	return {
		id,
		name,
		phase,
		label: trouble ?? t(label),
		tone: trouble === null ? tone : health,
		facts
	};
};
/**
 * What one badge says of every connection of an integration: the broken one first, then a live one that needs a look, then
 * one never signed in beside one that is. A connection somebody paused is no trouble beside a live one.
 */
export function connectionsStanding(
	rows: readonly ConnectionRow[],
	t: (key: string) => string,
	ago: (at: string) => string
): Pick<ConnectionStanding, 'label' | 'tone'> & { readonly each: readonly ConnectionStanding[] } {
	const each = rows.map((row) => standingOf(row, t, ago)),
		live = each.filter(({ phase }) => phase === 'connected');
	const { label, tone } = each.find((one) => one.tone === 'destructive') ??
		live.find((one) => one.tone === 'warning') ??
		(live.length > 0 &&
		each.some(({ phase }) => phase === 'not_connected' || phase === 'disconnected')
			? { label: t('Needs review'), tone: 'warning' as const }
			: undefined) ??
		live[0] ??
		each[0] ?? { label: t('Not connected'), tone: 'neutral' as const };
	return { label, tone, each };
}
