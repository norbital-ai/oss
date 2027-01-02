// Direct-import formal verification of production `connection-fsm.kernel.ts`: the card of each connection, in words.
// Each way a connection can stand is one row: what the person reads on its badge, in what tone, whose account it is and
// what went wrong, then the one button it offers, what the button says at rest and while it works, and what stops it.
// Proves the whole card for every row, with the host at work, with a viewer who may not change it, and with a provider
// the host does not have, each alone and together.
import {
	resolveConnectionState,
	type ConnectionAction,
	type ConnectionFsmInput,
	type ConnectionPhase,
	type ConnectionTone
} from './connection-fsm.kernel.ts';

type Stop = 'busy' | 'locked' | 'no provider';
type Card = {
	readonly input: ConnectionFsmInput;
	readonly phase: ConnectionPhase;
	readonly label: string;
	readonly tone: ConnectionTone;
	readonly account?: string;
	readonly detail?: string;
	readonly action: ConnectionAction;
	readonly button: string;
	/** What the button says while the host works; the same unless said. */
	readonly working?: string;
	readonly filled: boolean;
	readonly stops: readonly Stop[];
};

const LINK = {
	instance: 'one',
	integration: 'whatsapp',
	driver: 'whatsapp',
	stored: true
} as const;
const LIVE = '+65 1111';
const STORED = '+65 2222';
const connected = { state: 'connected', account: STORED } as const;
const signedOut = { state: 'unpaired', code: 'disconnected', account: STORED } as const;

const NOT_INSTALLED = {
	phase: 'not_installed',
	label: 'Not yet installed',
	tone: 'neutral',
	action: 'install',
	button: 'Install',
	working: 'Installing…',
	filled: false,
	stops: ['busy', 'locked', 'no provider']
} as const;
const NOT_CONNECTED = {
	phase: 'not_connected',
	label: 'Not connected',
	tone: 'neutral',
	action: 'connect',
	button: 'Connect',
	working: 'Connecting…',
	filled: true,
	stops: ['busy', 'locked', 'no provider']
} as const;
const CONNECTING = {
	phase: 'connecting',
	tone: 'info',
	action: 'continue',
	button: 'View status',
	filled: true,
	stops: ['busy']
} as const;
const SETTING_UP = {
	phase: 'connecting',
	tone: 'info',
	action: 'cancel',
	button: 'Cancel',
	filled: false,
	stops: ['busy', 'locked']
} as const;
const CONNECTED = {
	phase: 'connected',
	label: 'Connected',
	tone: 'success',
	action: 'disconnect',
	button: 'Disconnect',
	working: 'Disconnecting…',
	filled: false,
	stops: ['busy', 'locked']
} as const;
const DISCONNECTED = {
	phase: 'disconnected',
	label: 'Disconnected',
	tone: 'warning',
	action: 'reconnect',
	button: 'Reconnect',
	working: 'Connecting…',
	filled: true,
	stops: ['busy', 'locked', 'no provider']
} as const;
const PAUSED = {
	phase: 'paused',
	label: 'Paused',
	tone: 'warning',
	action: 'resume',
	button: 'Resume',
	working: 'Working…',
	filled: true,
	stops: ['busy', 'locked']
} as const;
const PAUSED_FOR_GOOD = {
	...PAUSED,
	action: 'manage',
	button: 'Manage',
	working: 'Manage',
	filled: false,
	stops: ['busy']
} as const;
const ERROR = {
	phase: 'error',
	label: 'Error',
	tone: 'destructive',
	action: 'retry',
	button: 'Retry',
	working: 'Connecting…',
	filled: true,
	stops: ['busy', 'locked', 'no provider']
} as const;

const CARDS = {
	'not installed': { ...NOT_INSTALLED, input: { installed: false } },
	'installing failed': {
		...NOT_INSTALLED,
		input: { installed: false, error: 'No seat left.' },
		detail: 'No seat left.'
	},
	'installed, never connected': {
		...NOT_CONNECTED,
		input: { installed: true, status: null, storedStatus: null }
	},
	'installed, its row not read yet': { ...NOT_CONNECTED, input: { installed: true, status: null } },
	'signed out by its provider': {
		...NOT_CONNECTED,
		input: { installed: true, status: { ...LINK, state: 'unpaired' }, storedStatus: connected }
	},
	pairing: {
		...CONNECTING,
		label: 'Pairing',
		button: 'Continue setup',
		detail: 'Scan the code.',
		input: { installed: true, status: { ...LINK, state: 'pairing', detail: 'Scan the code.' } }
	},
	connecting: {
		...CONNECTING,
		label: 'Connecting',
		account: LIVE,
		input: { installed: true, status: { ...LINK, state: 'connecting', account: LIVE } }
	},
	reconnecting: {
		...CONNECTING,
		label: 'Reconnecting',
		account: LIVE,
		detail: 'The phone is offline.',
		input: {
			installed: true,
			status: {
				...LINK,
				state: 'reconnecting',
				account: LIVE,
				detail: 'The phone is offline.'
			},
			storedStatus: connected
		}
	},
	'pairing with its sheet open': {
		...SETTING_UP,
		label: 'Pairing',
		input: { installed: true, setupOpen: true, status: { ...LINK, state: 'pairing' } }
	},
	'connecting with its sheet open': {
		...SETTING_UP,
		label: 'Connecting',
		input: { installed: true, setupOpen: true, status: { ...LINK, state: 'connecting' } }
	},
	connected: {
		...CONNECTED,
		account: LIVE,
		detail: 'Importing chats.',
		input: {
			installed: true,
			active: true,
			status: { ...LINK, state: 'connected', account: LIVE, detail: 'Importing chats.' },
			storedStatus: signedOut
		}
	},
	'connected, as its row says while the host is asked': {
		...CONNECTED,
		account: STORED,
		input: { installed: true, status: null, storedStatus: connected }
	},
	'disconnected by a person': {
		...DISCONNECTED,
		input: { installed: true, status: { ...LINK, state: 'unpaired' }, storedStatus: signedOut }
	},
	'disconnected by a person, as its row says': {
		...DISCONNECTED,
		input: { installed: true, status: null, storedStatus: signedOut }
	},
	'paused, and the viewer may resume it': {
		...PAUSED,
		account: STORED,
		input: {
			installed: true,
			active: false,
			canResume: true,
			status: null,
			storedStatus: connected
		}
	},
	'paused while its link failed': {
		...PAUSED,
		input: {
			installed: true,
			active: false,
			canResume: true,
			status: { ...LINK, state: 'error', error: 'Login refused.' }
		}
	},
	'resuming failed': {
		...PAUSED,
		detail: 'Try again later.',
		input: {
			installed: true,
			active: false,
			canResume: true,
			status: null,
			error: 'Try again later.'
		}
	},
	'paused, and the viewer may not resume it': {
		...PAUSED_FOR_GOOD,
		input: { installed: true, active: false, canResume: false, status: null }
	},
	'its link failed': {
		...ERROR,
		account: LIVE,
		detail: 'Login refused.',
		input: {
			installed: true,
			status: { ...LINK, state: 'error', error: 'Login refused.', account: LIVE },
			storedStatus: connected
		}
	},
	'its link failed after a person disconnected it': {
		...ERROR,
		detail: 'Login refused.',
		input: {
			installed: true,
			status: { ...LINK, state: 'error', error: 'Login refused.', code: 'disconnected' }
		}
	},
	'its link failed, as its row says': {
		...ERROR,
		account: STORED,
		detail: 'Host not found.',
		input: {
			installed: true,
			status: null,
			storedStatus: { state: 'error', error: 'Host not found.', account: STORED }
		}
	},
	'what the person asked for failed while it was connected': {
		...ERROR,
		account: LIVE,
		detail: 'Could not disconnect.',
		input: {
			installed: true,
			status: { ...LINK, state: 'connected', account: LIVE },
			error: 'Could not disconnect.'
		}
	}
} satisfies Readonly<Record<string, Card>>;

let standing: keyof typeof CARDS = 'not installed';
let busy = false;
let locked = false;
let provided = true;

export function show(
	next: keyof typeof CARDS,
	atWork: boolean,
	readonly: boolean,
	hasProvider: boolean
) {
	standing = next;
	busy = atWork;
	locked = readonly;
	provided = hasProvider;
}

/** What is not so is left out, as a card of an ordinary connection leaves it. */
const shown = () =>
	resolveConnectionState({
		...CARDS[standing].input,
		...(busy ? { busy } : {}),
		...(locked ? { readonly: locked } : {}),
		...(provided ? {} : { available: provided })
	});

export function theBadgeSaysHowTheConnectionStands() {
	const card: Card = CARDS[standing];
	const { phase, label, tone, account, detail } = shown();
	return (
		phase === card.phase &&
		label === card.label &&
		tone === card.tone &&
		account === (card.account ?? null) &&
		detail === (card.detail ?? null)
	);
}

export function theButtonOffersTheOneNextStep() {
	const card: Card = CARDS[standing];
	const { action, label, variant } = shown().cta;
	return (
		action === card.action &&
		label === (busy ? (card.working ?? card.button) : card.button) &&
		variant === (card.filled ? 'default' : 'outline')
	);
}

/** It can be pressed whenever nothing stops it, and only then. */
export function theButtonIsStoppedByItsOwnReasonsOnly() {
	const { stops }: Card = CARDS[standing];
	return (
		shown().cta.disabled ===
		((busy && stops.includes('busy')) ||
			(locked && stops.includes('locked')) ||
			(!provided && stops.includes('no provider')))
	);
}
