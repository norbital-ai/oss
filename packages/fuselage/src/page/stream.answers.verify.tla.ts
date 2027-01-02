// Direct-import formal verification of production `stream.kernel.ts`, its answers one by one.
// Each thing a tab can hear is put to a tab that follows and knows no greeting yet, one that knows one, a leader whose
// stream has not greeted it, one whose has, and a tab that closed, beside the whole answer written here. Then why a stream
// ended, what the next one waits for, and how long an address that refused one says to wait.
import {
	brokenAs,
	CLOSED,
	hears,
	JOINED,
	LEADS,
	toldSeconds,
	waitsFor,
	type Heard,
	type Part,
	type Said
} from './stream.kernel.ts';

type Answer = readonly [given: string, due: string];
type Question =
	| 'a frame for all'
	| 'a frame for me'
	| 'a frame for another'
	| 'a greeting for all'
	| 'a greeting for me'
	| 'a greeting for another'
	| 'a question'
	| 'views attached'
	| 'views detached'
	| 'how a stream ended'
	| 'what the next waits for'
	| 'how long it was told';

const TABS: readonly Part[] = [
	JOINED,
	{ part: 'follows', hello: 'h0' },
	LEADS,
	{ part: 'leads', hello: 'h0' },
	CLOSED
];
const words = (heard: Heard<string>): string => {
	switch (heard.does) {
		case 'nothing':
			return '-';
		case 'deliver':
			return `deliver ${heard.data}`;
		case 'greet':
			return `greet ${heard.hello}`;
		case 'answer':
			return `answer ${heard.to} ${heard.hello}`;
		case 'hold':
			return 'attach' in heard.hold
				? `attach ${heard.hold.attach.join(' ')} of ${heard.hold.tab}`
				: `detach ${heard.hold.detach.join(' ')} of ${heard.hold.tab}`;
	}
};
/** What each of the five tabs, called `me`, does with it. */
const each = (said: Said<string>): string =>
	TABS.map((tab) => words(hears(tab, 'me', said))).join(', ');

const broke = (heard: boolean, address: string | undefined): string => {
	const line = brokenAs(heard, address);
	return line.ended === 'refused' ? `refused by ${line.by}` : line.ended;
};

const answers = (question: Question): readonly Answer[] => {
	switch (question) {
		case 'a frame for all':
			return [
				[each('f1'), 'deliver f1, deliver f1, -, -, -'],
				[each(''), 'deliver , deliver , -, -, -']
			];
		case 'a frame for me':
			return [[each({ to: 'me', frame: 'f1' }), 'deliver f1, deliver f1, -, -, -']];
		case 'a frame for another':
			return [[each({ to: 'you', frame: 'f1' }), '-, -, -, -, -']];
		case 'a greeting for all':
			// a new connection's: who knew another before attaches again
			return [[each({ hello: 'h1' }), 'greet h1, greet h1, -, -, -']];
		case 'a greeting for me':
			return [[each({ hello: 'h1', to: 'me' }), 'greet h1, -, -, -, -']];
		case 'a greeting for another':
			return [[each({ hello: 'h1', to: 'you' }), '-, -, -, -, -']];
		case 'a question':
			return [[each({ ask: 'you' }), '-, -, -, answer you h0, -']];
		case 'views attached':
			return [
				[
					each({ tab: 'you', attach: ['v1', 'v2'] }),
					'-, -, attach v1 v2 of you, attach v1 v2 of you, -'
				]
			];
		case 'views detached':
			return [
				[each({ tab: 'you', detach: ['v1'] }), '-, -, detach v1 of you, detach v1 of you, -']
			];
		case 'how a stream ended':
			return [
				[broke(false, '/live'), 'refused by /live'],
				[broke(true, '/live'), 'broken'],
				// a tab that follows opened no address that could be asked why
				[broke(false, undefined), 'broken'],
				[broke(true, undefined), 'broken']
			];
		case 'what the next waits for':
			return [
				[waitsFor('asked'), 'nothing'],
				[waitsFor('hidden'), 'visible'],
				[waitsFor('refused'), 'told'],
				[waitsFor('broken'), 'backoff']
			];
		case 'how long it was told':
			return [
				[String(toldSeconds(503, '30')), '30'],
				[String(toldSeconds(503, '0.5')), '0.5'],
				[String(toldSeconds(503, '0')), '0'],
				[String(toldSeconds(503, '-5')), '0'],
				[String(toldSeconds(503, null)), '0'],
				[String(toldSeconds(503, 'Sat, 02 Jan 2027 10:00:00 GMT')), '0'],
				[String(toldSeconds(429, '30')), '0'],
				[String(toldSeconds(200, '30')), '0'],
				[String(toldSeconds(504, '30')), '0']
			];
	}
};

let question: Question = 'a frame for all';

export function ask(next: Question) {
	question = next;
}

export function everyAnswerIsTheOneDue() {
	return answers(question).every(([given, due]) => given === due);
}
