// Direct-import formal verification of production `connection-fsm.kernel.ts`.
// Proves every reachable combination of durable + live connection state maps to its exact expected phase,
// mutating CTAs stay disabled when `readonly` or `busy`, and `listedConnections` isolates `personal` vs `workspace`.
import {
	connectionHealth,
	connectionsStanding,
	listedConnections,
	resolveConnectionState,
	troubleOf,
	type ConnectionAction
} from './connection-fsm.kernel.ts';
import type { InstanceStatus } from '@norbital-ai/host-api';
import type { IntegrationOffer } from '../protocol/schema.ts';

type LiveKind = 'none' | 'unpaired' | 'pairing' | 'connecting' | 'connected' | 'error';
type LifecycleMode = 'not_installed' | 'paused' | LiveKind;
type AccessMode = 'normal' | 'readonly' | 'busy' | 'readonly_busy' | 'unavailable';
type AuxMode = 'clean' | 'disconnected' | 'error' | 'setup_open' | 'cant_resume';

const MUTATING: readonly ConnectionAction[] = [
	'install',
	'connect',
	'cancel',
	'disconnect',
	'reconnect',
	'retry',
	'resume'
];

const OFFERS: readonly Pick<IntegrationOffer, 'integration' | 'scope' | 'declared'>[] = [
	{ integration: 'gmail_personal', scope: 'personal', declared: false },
	{ integration: 'whatsapp_ws', scope: 'workspace', declared: true }
];

let mode: LifecycleMode = 'not_installed';
let access: AccessMode = 'normal';
let aux: AuxMode = 'clean';

const BASE_STATUS = {
	instance: 'inst-1',
	integration: 'whatsapp_ws',
	driver: 'whatsapp',
	stored: true
} as const;

const liveOf = (): LiveKind => (mode === 'not_installed' || mode === 'paused' ? 'none' : mode);

const statusOf = (): InstanceStatus | null => {
	switch (liveOf()) {
		case 'none':
			return null;
		case 'unpaired':
			return { ...BASE_STATUS, state: 'unpaired', since: '2026-01-01T00:00:00Z' };
		case 'pairing':
			return { ...BASE_STATUS, state: 'pairing', since: '2026-01-01T00:00:00Z' };
		case 'connecting':
			return { ...BASE_STATUS, state: 'connecting', since: '2026-01-01T00:00:00Z' };
		case 'connected':
			return {
				...BASE_STATUS,
				state: 'connected',
				since: '2026-01-01T00:00:00Z',
				account: 'acct@example.test'
			};
		case 'error':
			return {
				...BASE_STATUS,
				state: 'error',
				since: '2026-01-01T00:00:00Z',
				error: 'boom',
				code: 'failed'
			};
	}
};

const isInstalled = () => mode !== 'not_installed';
const isActive = () => mode !== 'paused';
const isReadonly = () => access === 'readonly' || access === 'readonly_busy';
const isBusy = () => access === 'busy' || access === 'readonly_busy';
const isAvailable = () => access !== 'unavailable';
const isDisconnectedCode = () => aux === 'disconnected';
const isHasError = () => aux === 'error';
const isSetupOpen = () => aux === 'setup_open';
const isCanResume = () => aux !== 'cant_resume';

const snapshot = () =>
	isInstalled()
		? resolveConnectionState({
				installed: true,
				active: isActive(),
				status: statusOf(),
				storedStatus: isDisconnectedCode()
					? { state: 'unpaired', code: 'disconnected', since: '2026-01-01T00:00:00Z' }
					: null,
				busy: isBusy(),
				error: isHasError() ? 'err' : null,
				available: isAvailable(),
				setupOpen: isSetupOpen(),
				canResume: isCanResume(),
				readonly: isReadonly()
			})
		: resolveConnectionState({
				installed: false,
				busy: isBusy(),
				error: isHasError() ? 'err' : null,
				available: isAvailable(),
				readonly: isReadonly()
			});

export function setMode(next: LifecycleMode) {
	mode = next;
}
export function setAccess(next: AccessMode) {
	access = next;
}
export function setAux(next: AuxMode) {
	aux = next;
}

export function phaseMatchesDurableAndLiveState() {
	const phase = snapshot().phase;
	if (!isInstalled()) return phase === 'not_installed';
	if (!isActive()) return phase === 'paused';
	const live = liveOf();
	if (live === 'error' || isHasError()) return phase === 'error';
	if (live === 'pairing' || live === 'connecting') return phase === 'connecting';
	if (live === 'connected') return phase === 'connected';
	if (isDisconnectedCode()) return phase === 'disconnected';
	return phase === 'not_connected';
}

export function mutatingCtaDisabledWhenReadonlyOrBusy() {
	const snap = snapshot();
	if ((isReadonly() || isBusy()) && MUTATING.includes(snap.cta.action)) {
		return snap.cta.disabled === true;
	}
	return true;
}

export function unavailableBlocksInstallConnectReconnectRetry() {
	const snap = snapshot();
	if (
		!isAvailable() &&
		(snap.cta.action === 'install' ||
			snap.cta.action === 'connect' ||
			snap.cta.action === 'reconnect' ||
			snap.cta.action === 'retry')
	) {
		return snap.cta.disabled === true;
	}
	return true;
}

export function scopeListingStrictlyIsolated() {
	const rows = [{ integration: 'gmail_personal' }, { integration: 'whatsapp_ws' }];
	const personal = listedConnections('personal', OFFERS, rows, ['gmail_personal', 'whatsapp_ws']);
	const workspace = listedConnections('workspace', OFFERS, rows, ['gmail_personal', 'whatsapp_ws']);
	if (personal.length !== 1 || personal[0] !== 'gmail_personal') return false;
	if (workspace.length !== 1 || workspace[0] !== 'whatsapp_ws') return false;
	const health = connectionHealth({ stored: null, live: statusOf() });
	const trouble = troubleOf(
		health.line,
		(k) => k,
		(at) => at
	);
	if (health.tone === 'success' && trouble !== null) return false;
	const live = liveOf();
	const standing = connectionsStanding(
		[
			{
				id: 'i1',
				name: 'Primary',
				state: isActive() ? 'connected' : 'paused',
				status: live === 'connected' ? { state: 'connected', since: '2026-01-01T00:00:00Z' } : null
			}
		],
		(k) => k,
		(at) => at
	);
	return standing.each.length === 1;
}
