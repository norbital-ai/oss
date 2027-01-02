// Direct-import formal verification of production `connection-fsm.kernel.ts`: the health of a connected account.
// Each case is what the host keeps of one account, with the tone of its dot, its one line in the viewer's words and every
// fact its details list, written here by hand.
// Proves that a failing sync is told before failed sends, those before retrying ones, and those before what was sent; that
// one is enough and none is none; and that only what is known is listed.
import type { SyncHealth } from '../engine/sync/health-schema.ts';
import type { Delivery } from '../shell/settings/data.ts';
import {
	connectionHealth,
	troubleOf,
	type ConnectionHealthInput,
	type HealthFact,
	type HealthLine
} from './connection-fsm.kernel.ts';

type Case = {
	readonly input: ConnectionHealthInput;
	readonly tone: 'success' | 'warning' | 'destructive';
	readonly line: string;
	/** What the badge says in its place; `null` while the account is fine. */
	readonly trouble: string | null;
	readonly facts: readonly string[];
};

const SINCE = '2026-12-01T00:00:00Z';
const READ = '2026-12-08T09:00:00Z';
const LIVE = {
	instance: 'one',
	integration: 'kingdee',
	driver: 'kingdee',
	stored: true,
	state: 'connected'
} as const;
const NO_SENDS: Delivery = {
	sent: 0,
	pending: 0,
	retrying: 0,
	failed: 0,
	skipped: 0,
	nextRetry: null,
	lastError: null
};
const NO_SYNC: SyncHealth = {
	pending: 0,
	dead: 0,
	failed: 0,
	initialization: null,
	last_read_at: null,
	last_change_at: null,
	last_hint_at: null,
	lag_seconds: null,
	webhooks_quiet: false
};
const sends = (delivery: Partial<Delivery>): ConnectionHealthInput => ({
	stored: null,
	live: null,
	delivery: { ...NO_SENDS, ...delivery }
});
const sync = (health: Partial<SyncHealth>): ConnectionHealthInput => ({
	stored: null,
	live: null,
	sync: { ...NO_SYNC, ...health }
});
const sendFacts = (
	sent: number,
	queued: number,
	retrying: number,
	failed: number,
	skipped: number
) => [
	`sends: Sent = ${sent}`,
	`sends: Queued = ${queued}`,
	`sends: Retrying = ${retrying}`,
	`sends: Failed = ${failed}`,
	`sends: Skipped = ${skipped}`
];
const writeFacts = (pending: number, failed: number, dead: number) => [
	`sync: Pending writes = ${pending}`,
	`sync: Failed writes = ${failed}`,
	`sync: Dead letters = ${dead}`
];
const FINE = { tone: 'success', line: 'healthy, since unknown', trouble: null } as const;

const CASES = {
	'nothing known': { ...FINE, input: { stored: null, live: null }, facts: [] },
	'connected, as its row says': {
		...FINE,
		input: { stored: { state: 'connected', since: SINCE, health: { state: 'ready' } }, live: null },
		line: `healthy, since ${SINCE}`,
		facts: [`connection: Connected since = at ${SINCE}`]
	},
	'connected again since its row was written': {
		...FINE,
		input: { stored: { state: 'connected', since: SINCE }, live: { ...LIVE, since: READ } },
		line: `healthy, since ${READ}`,
		facts: [`connection: Connected since = at ${READ}`]
	},
	'two syncs failing, and a send': {
		input: {
			...sends({ failed: 1 }),
			stored: {
				since: SINCE,
				health: { state: 'attention', code: 'unreachable', message: 'Login refused.' },
				// the one that began first is written later in the day, in another zone
				failing: {
					'orders.sync.erp': '2026-12-08T09:00:00Z',
					'stock.sync.erp': '2026-12-08T10:00:00+08:00'
				}
			}
		},
		tone: 'destructive',
		line: 'sync failing since 2026-12-08T10:00:00+08:00',
		trouble: '<Sync failing · long before 2026-12-08T10:00:00+08:00>',
		facts: [
			`connection: Connected since = at ${SINCE}`,
			'sync: Failing since = at 2026-12-08T10:00:00+08:00',
			'sync: Error = "Login refused."',
			...sendFacts(0, 0, 0, 1, 0)
		]
	},
	'a sync that failed with a code alone': {
		input: {
			stored: { health: { state: 'attention', code: 'unreachable' }, failing: { a: READ } },
			live: null
		},
		tone: 'destructive',
		line: `sync failing since ${READ}`,
		trouble: `<Sync failing · long before ${READ}>`,
		facts: [`sync: Failing since = at ${READ}`, 'sync: Error = "unreachable"']
	},
	'a sync that runs and holds something to look at, and a send retried': {
		input: {
			...sends({ retrying: 1 }),
			stored: { health: { state: 'attention', message: 'Review payment 1.' }, failing: {} }
		},
		tone: 'warning',
		line: 'sync to review',
		trouble: '<Needs review>',
		facts: ['sync: Error = "Review payment 1."', ...sendFacts(0, 0, 1, 0, 0)]
	},
	'something to look at, without a word why': {
		input: { stored: { health: { state: 'attention' } }, live: null },
		tone: 'warning',
		line: 'sync to review',
		trouble: '<Needs review>',
		facts: ['sync: Error = "Needs attention"']
	},
	'nothing sent in a day': { ...FINE, input: sends({}), facts: sendFacts(0, 0, 0, 0, 0) },
	'one sent, one queued, one skipped': {
		...FINE,
		input: sends({ sent: 1, pending: 2, skipped: 3 }),
		line: '1 sent',
		facts: sendFacts(1, 2, 0, 0, 3)
	},
	'one retried beside nine sent': {
		input: sends({ sent: 9, retrying: 1, nextRetry: READ }),
		tone: 'warning',
		line: '1 retrying',
		trouble: '<1 retrying to send>',
		facts: [...sendFacts(9, 0, 1, 0, 0), `sends: Next retry = at ${READ}`]
	},
	'one failed beside two retried and nine sent': {
		input: sends({ sent: 9, retrying: 2, failed: 1, lastError: 'Not on WhatsApp.' }),
		tone: 'destructive',
		line: '1 failed',
		trouble: '<1 failed to send in the last day>',
		facts: [...sendFacts(9, 0, 2, 1, 0), 'sends: Last error = "Not on WhatsApp."']
	},
	'a sync that never ran': { ...FINE, input: sync({}), facts: [] },
	'a sync that read': {
		...FINE,
		input: sync({
			last_read_at: READ,
			lag_seconds: 41.6,
			last_change_at: SINCE,
			last_hint_at: SINCE
		}),
		facts: [
			`sync: Last read = at ${READ}`,
			'sync: Read lag = 42 s',
			`sync: Last change = at ${SINCE}`,
			`sync: Last webhook = at ${SINCE}`,
			...writeFacts(0, 0, 0)
		]
	},
	'a source whose clock is ahead': {
		...FINE,
		input: sync({ last_read_at: READ, lag_seconds: -3 }),
		facts: [`sync: Last read = at ${READ}`, 'sync: Read lag = 0 s', ...writeFacts(0, 0, 0)]
	},
	'one write waiting': { ...FINE, input: sync({ pending: 1 }), facts: writeFacts(1, 0, 0) },
	'one write failed': { ...FINE, input: sync({ failed: 1 }), facts: writeFacts(0, 1, 0) },
	'one write given up': { ...FINE, input: sync({ dead: 1 }), facts: writeFacts(0, 0, 1) },
	'a first sync that stopped, and why': {
		...FINE,
		input: sync({ initialization: { failed: 1, message: 'No such account.' } }),
		facts: [...writeFacts(0, 0, 0), 'sync: Initial sync = "No such account."']
	},
	'a first sync that stopped without a word': {
		...FINE,
		input: sync({ initialization: { failed: 1, message: null } }),
		facts: [...writeFacts(0, 0, 0), 'sync: Initial sync = "Initial sync could not finish."']
	}
} satisfies Readonly<Record<string, Case>>;

let account: keyof typeof CASES = 'nothing known';

export function look(next: keyof typeof CASES) {
	account = next;
}

const wordsOf = (line: HealthLine): string => {
	switch (line.kind) {
		case 'sync_failing':
			return `sync failing since ${line.since}`;
		case 'sync_review':
			return 'sync to review';
		case 'sends_failed':
			return `${line.count} failed`;
		case 'sends_retrying':
			return `${line.count} retrying`;
		case 'sent':
			return `${line.count} sent`;
		case 'healthy':
			return `healthy, since ${line.since ?? 'unknown'}`;
	}
};
const factOf = ({ group, label, value }: HealthFact): string => {
	const text = () => {
		switch (value.kind) {
			case 'instant':
				return `at ${value.at}`;
			case 'count':
				return String(value.count);
			case 'seconds':
				return `${value.seconds} s`;
			case 'text':
				return `"${value.text}"`;
		}
	};
	return `${group}: ${label} = ${text()}`;
};

export function theLineSaysWhatIsWrongFirst() {
	const { input, tone, line }: Case = CASES[account];
	const health = connectionHealth(input);
	return health.tone === tone && wordsOf(health.line) === line;
}

export function theDetailsListWhatIsKnownAndNothingElse() {
	const { input, facts }: Case = CASES[account];
	return connectionHealth(input).facts.map(factOf).join('\n') === facts.join('\n');
}

/** In the viewer's language: the words are translated, then the count or the time is put in. */
export function theBadgeNamesTheTroubleOrSaysNothing() {
	const { input, trouble }: Case = CASES[account];
	return (
		troubleOf(
			connectionHealth(input).line,
			(key) => `<${key}>`,
			(at) => `long before ${at}`
		) === trouble
	);
}
