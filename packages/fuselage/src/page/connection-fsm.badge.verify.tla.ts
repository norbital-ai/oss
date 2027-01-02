// Direct-import formal verification of production `connection-fsm.kernel.ts`: several connections at once.
// Proves:
// 1. One badge for every connection of an integration says the broken one first, then a live one that needs a look, then
//    that one was never signed in beside one that is; a paused one beside a live one is no trouble, and a healthy
//    integration says that it is connected.
// 2. Each connection keeps its own name, words, tone and facts.
// 3. A connections page lists its own kind, each once: a member's the granted ones, else the accounts they hold; the
//    workspace's its accounts, then what it declares.
import {
	connectionsStanding,
	listedConnections,
	type ConnectionRow,
	type HealthFact
} from './connection-fsm.kernel.ts';

type Name =
	| 'live'
	| 'other live'
	| 'failing'
	| 'to review'
	| 'broken'
	| 'broken without a word'
	| 'never signed in'
	| 'signed out'
	| 'paused'
	| 'paused while failing';

const SINCE = '2026-12-01T00:00:00Z';
const BEGAN = '2026-12-08T09:00:00Z';
const attention = { state: 'attention', message: 'Login refused.' } as const;
const ROWS: Readonly<Record<Name, Pick<ConnectionRow, 'state' | 'status'>>> = {
	live: { state: 'connected', status: { state: 'connected', since: SINCE } },
	'other live': { state: 'connected', status: { state: 'connected' } },
	failing: {
		state: 'connected',
		status: { state: 'connected', health: attention, failing: { 'orders.sync.erp': BEGAN } }
	},
	'to review': { state: 'connected', status: { state: 'connected', health: attention } },
	broken: { state: 'error', status: { state: 'error', error: 'Host not found.' } },
	'broken without a word': { state: 'error', status: { state: 'error' } },
	'never signed in': { state: 'unpaired', status: null },
	'signed out': { state: 'unpaired', status: { state: 'unpaired', code: 'disconnected' } },
	paused: { state: 'paused', status: { state: 'connected', since: SINCE } },
	'paused while failing': {
		state: 'paused',
		status: { state: 'connected', health: attention, failing: { 'orders.sync.erp': BEGAN } }
	}
};
/** Phase, words, tone and facts of each, as its own line of the details. */
const EACH: Readonly<Record<Name, string>> = {
	live: `connected <Connected> success [Connected since ${SINCE}]`,
	'other live': 'connected <Connected> success []',
	failing: `connected <Sync failing · a day before ${BEGAN}> destructive [Failing since ${BEGAN}, Error Login refused.]`,
	'to review': 'connected <Needs review> warning [Error Login refused.]',
	broken: 'error <Error> destructive [Error Host not found.]',
	'broken without a word': 'error <Error> destructive []',
	'never signed in': 'not_connected <Not connected> neutral []',
	'signed out': 'disconnected <Disconnected> warning []',
	paused: 'paused <Paused> warning []',
	'paused while failing': 'paused <Paused> warning []'
};

const CONNECTED = '<Connected> success';
const REVIEW = '<Needs review> warning';
const FAILING = `<Sync failing · a day before ${BEGAN}> destructive`;
const ERROR = '<Error> destructive';
const BADGES = {
	none: [[], '<Not connected> neutral'],
	'one live': [['live'], CONNECTED],
	'two live': [['live', 'other live'], CONNECTED],
	'one failing': [['failing'], FAILING],
	'one to review': [['to review'], REVIEW],
	'one broken': [['broken'], ERROR],
	'one never signed in': [['never signed in'], '<Not connected> neutral'],
	'one signed out': [['signed out'], '<Disconnected> warning'],
	'one paused': [['paused'], '<Paused> warning'],
	'a paused one beside a live one': [['paused', 'live'], CONNECTED],
	'a paused one that was failing beside a live one': [['paused while failing', 'live'], CONNECTED],
	'a live one beside one never signed in': [['live', 'never signed in'], REVIEW],
	'one never signed in beside a live one': [['never signed in', 'live'], REVIEW],
	'a live one beside one signed out': [['live', 'signed out'], REVIEW],
	'a live one beside one to review': [['live', 'to review'], REVIEW],
	'a failing one behind a live one and one to review': [['live', 'to review', 'failing'], FAILING],
	'a broken one behind the rest': [['live', 'never signed in', 'paused', 'broken'], ERROR],
	'a broken one beside a paused one': [['paused', 'broken without a word'], ERROR],
	'two broken, the first one told': [['failing', 'broken'], FAILING],
	'none live, the first one told': [['paused', 'never signed in'], '<Paused> warning'],
	'none live, never signed in first': [['never signed in', 'paused'], '<Not connected> neutral']
} satisfies Readonly<Record<string, readonly [readonly Name[], string]>>;

const OFFERS = [
	{ integration: 'email', scope: 'workspace', declared: true },
	{ integration: 'kingdee', scope: 'workspace', declared: true },
	{ integration: 'telegram', scope: 'workspace', declared: false },
	{ integration: 'slack', scope: 'workspace' },
	{ integration: 'my_email', scope: 'personal', declared: false },
	{ integration: 'my_calendar', scope: 'personal' }
] as const;
type Page = {
	readonly of: 'personal' | 'workspace';
	readonly accounts: readonly string[];
	readonly named?: readonly string[];
	readonly lists: string;
};
const PAGES = {
	'a member’s, by what their policies grant': {
		of: 'personal',
		accounts: ['my_email'],
		named: ['my_calendar', 'email', 'my_calendar', 'gone'],
		lists: 'my_calendar'
	},
	'a member’s, with nothing granted': {
		of: 'personal',
		accounts: ['my_email'],
		named: [],
		lists: ''
	},
	'a member’s, by the accounts they hold': {
		of: 'personal',
		accounts: ['my_email', 'telegram', 'my_email', 'gone'],
		lists: 'my_email'
	},
	'a member’s, without an account': { of: 'personal', accounts: [], lists: '' },
	'the workspace’s': { of: 'workspace', accounts: [], lists: 'email kingdee' },
	'the workspace’s, with accounts': {
		of: 'workspace',
		accounts: ['telegram', 'my_email', 'kingdee', 'telegram', 'gone'],
		lists: 'telegram kingdee email'
	},
	'the workspace’s, by name': {
		of: 'workspace',
		accounts: ['telegram'],
		named: ['slack', 'my_email', 'email'],
		lists: 'slack email'
	}
} satisfies Readonly<Record<string, Page>>;

let badge: keyof typeof BADGES = 'none';
let page: keyof typeof PAGES = 'the workspace’s';

export function readBadge(next: keyof typeof BADGES) {
	badge = next;
	page = 'the workspace’s';
}
export function openPage(next: keyof typeof PAGES) {
	page = next;
	badge = 'none';
}

const standing = () => {
	const names: readonly Name[] = BADGES[badge][0];
	const rows = names.map((name, at) => ({ id: `id${at}`, name, ...ROWS[name] }));
	return {
		names,
		said: connectionsStanding(
			rows,
			(key) => `<${key}>`,
			(at) => `a day before ${at}`
		)
	};
};
const factOf = ({ label, value }: HealthFact): string =>
	`${label} ${value.kind === 'instant' ? value.at : value.kind === 'text' ? value.text : 'a number'}`;

export function oneBadgeSaysTheWorstOfThem() {
	const { label, tone } = standing().said;
	return `${label} ${tone}` === BADGES[badge][1];
}

export function eachConnectionSpeaksForItself() {
	const { names, said } = standing();
	return (
		said.each.length === names.length &&
		names.every((name, at) => {
			const one = said.each[at];
			return (
				one !== undefined &&
				one.id === `id${at}` &&
				one.name === name &&
				`${one.phase} ${one.label} ${one.tone} [${one.facts.map(factOf).join(', ')}]` === EACH[name]
			);
		})
	);
}

export function aPageListsItsOwnKindOnce() {
	const { of, accounts, named, lists }: Page = PAGES[page];
	return (
		listedConnections(
			of,
			OFFERS,
			accounts.map((integration) => ({ integration })),
			named
		).join(' ') === lists
	);
}
