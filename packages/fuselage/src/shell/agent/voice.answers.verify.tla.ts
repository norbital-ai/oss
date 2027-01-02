// Direct-import formal verification of production `voice.kernel.ts`: what each event does to a call, answer by answer.
// Each case is a call, what happens to it, where that leaves it and all that is done about it, in order, written here by
// hand. A case without `to` leaves the very same call, so the page shows nothing anew; one without `todo` does nothing.
import {
	answerTime,
	GREETING_MS,
	isOf,
	isPaused,
	noteTime,
	sends,
	stepCall,
	type Call,
	type CallEvent,
	type CallTodo,
	type Live,
	type Mic,
	type Turn,
	type VoiceTurnMode
} from './voice.kernel.ts';

type Case = {
	readonly call: Call;
	readonly event: CallEvent;
	readonly to?: Call;
	readonly todo?: readonly CallTodo[];
};

const MODEL = 'google/gemini-4-live';
const OTHER = 'qwen/qwen3.8-omni-flash-realtime';
const PCM = new Uint8Array(2);
const IDLE: Call = { kind: 'idle', nth: 5, model: MODEL, turn_mode: 'auto' };
const CONNECTING: Call = { ...IDLE, kind: 'connecting' };
const FAILED: Call = { kind: 'error', nth: 5, model: MODEL, turn_mode: 'auto', message: 'limit' };
/** A call that listens, on a model told of news by notes. */
const LIVE: Live = {
	kind: 'live',
	nth: 5,
	model: MODEL,
	turn_mode: 'auto',
	session: 's1',
	mode: 'async',
	ready: true,
	turn: 'listening',
	mic: 'open',
	pauses: 1,
	greeting: 'none'
};
/** One whose person holds to talk. */
const MANUAL: Live = { ...LIVE, turn_mode: 'manual', mic: 'muted' };
const HELD: Live = { ...MANUAL, mic: 'held', turn: 'user_speaking' };
const PAUSED: Live = { ...LIVE, mic: 'paused', pauses: 2 };
const CHECKING: Live = { ...PAUSED, mic: 'checking' };
const SPEAKING: Live = { ...LIVE, turn: 'speaking' };
/** A model told of news by the answers to its tool calls. */
const DUPLEX: Live = { ...LIVE, mode: 'duplex', pauses: 2 };
const WOKEN: Live = { ...LIVE, greeting: 'due' };

const LISTENS: CallTodo = { do: 'capture', as: 'live' };
const MUTES: CallTodo = { do: 'capture', as: 'muted' };
const QUIET: CallTodo = { do: 'clear_playback' };
const CLEARS: CallTodo = { do: 'clear_input' };
const TELLS: CallTodo = { do: 'flush_news' };
const DEAF: CallTodo = { do: 'stop_listening' };
const ends = (...waits: readonly CallTodo[]): readonly CallTodo[] => [
	...waits,
	{ do: 'forget_work' },
	{ do: 'close_line' }
];
const hangsUp = (...waits: readonly CallTodo[]): readonly CallTodo[] => [
	...waits,
	{ do: 'forget_work' },
	{ do: 'post', session: 's1', command: 'close' },
	{ do: 'close_line' }
];
const pauses = (...waits: readonly CallTodo[]): readonly CallTodo[] => [
	...waits,
	{ do: 'capture', as: 'standby' },
	QUIET,
	CLEARS,
	{ do: 'listen_for_name', of: 5, pause: 2 }
];
const setsUp = (turn_mode: VoiceTurnMode, mode: Live['mode'] = 'async'): CallTodo => ({
	do: 'set_up',
	session: 's1',
	mode,
	turn_mode
});
const ON: CallEvent = { kind: 'start', model: OTHER, turn_mode: 'manual' };
const LIMIT: CallEvent = { kind: 'ended', of: 5, message: 'limit' };
const BROKEN: CallEvent = { kind: 'ended', of: 5, message: 'broken' };
const READY: CallEvent = { kind: 'ready', of: 5, session: 's1', model: OTHER, mode: 'duplex' };
const LINE_OPENS = {
	...LIVE,
	model: OTHER,
	mode: 'duplex',
	ready: false,
	pauses: 0
} satisfies Live;
const named = (trailing: string | null, pause: number, of = 5): CallEvent => ({
	kind: 'heard',
	of,
	pause,
	trailing
});

const CASES = {
	// the phases
	'a start from idle dials': {
		call: IDLE,
		event: ON,
		to: { kind: 'connecting', nth: 6, model: OTHER, turn_mode: 'manual' }
	},
	'a start after a failure dials again': {
		call: FAILED,
		event: ON,
		to: { kind: 'connecting', nth: 6, model: OTHER, turn_mode: 'manual' }
	},
	'a start while it connects is the same call': { call: CONNECTING, event: ON },
	'a start during a call is the same call': { call: LIVE, event: ON },
	'a browser without a microphone says so': {
		call: IDLE,
		event: { kind: 'unsupported', model: OTHER, turn_mode: 'manual', message: 'no voice here' },
		to: { kind: 'error', nth: 5, model: OTHER, turn_mode: 'manual', message: 'no voice here' }
	},
	'the line opens': {
		call: CONNECTING,
		event: READY,
		to: LINE_OPENS,
		todo: [LISTENS, setsUp('auto', 'duplex')]
	},
	'the line opens for a person who holds to talk': {
		call: { ...CONNECTING, turn_mode: 'manual' },
		event: READY,
		to: { ...LINE_OPENS, turn_mode: 'manual', mic: 'muted' },
		todo: [MUTES, setsUp('manual', 'duplex')]
	},
	'the line of another call opens': { call: CONNECTING, event: { ...READY, of: 4 } },
	'a line opens once': { call: LIVE, event: READY },
	'an ended call is not opened again': { call: FAILED, event: READY },
	'the model takes what is said from now on': {
		call: { ...LIVE, ready: false },
		event: { kind: 'session_ready', of: 5 },
		to: LIVE
	},
	'a call hung up while it connects': {
		call: CONNECTING,
		event: { kind: 'hang_up' },
		to: { ...IDLE, nth: 6 },
		todo: ends()
	},
	'a call hung up': {
		call: LIVE,
		event: { kind: 'hang_up' },
		to: { ...IDLE, nth: 6 },
		todo: hangsUp()
	},
	'a paused call hung up': {
		call: PAUSED,
		event: { kind: 'hang_up' },
		to: { ...IDLE, nth: 6 },
		todo: hangsUp(DEAF)
	},
	'a call hung up as it checks a name': {
		call: CHECKING,
		event: { kind: 'hang_up' },
		to: { ...IDLE, nth: 6 },
		todo: hangsUp(DEAF)
	},
	'a call hung up before its greeting': {
		call: WOKEN,
		event: { kind: 'hang_up' },
		to: { ...IDLE, nth: 6 },
		todo: hangsUp({ do: 'clear_greeting' })
	},
	'a failure put away': { call: FAILED, event: { kind: 'hang_up' }, to: { ...IDLE, nth: 6 } },
	'nothing to hang up': { call: IDLE, event: { kind: 'hang_up' }, to: { ...IDLE, nth: 6 } },
	'the line ends while it connects': { call: CONNECTING, event: LIMIT, to: FAILED, todo: ends() },
	'the line ends': { call: LIVE, event: LIMIT, to: FAILED, todo: ends() },
	'the line ends in a pause': { call: PAUSED, event: LIMIT, to: FAILED, todo: ends(DEAF) },
	'the line ends before a greeting': {
		call: WOKEN,
		event: LIMIT,
		to: FAILED,
		todo: ends({ do: 'clear_greeting' })
	},
	'the line breaks off behind its reason': { call: FAILED, event: BROKEN },
	'the line of a call that was hung up ends': { call: IDLE, event: LIMIT },
	'the line of an earlier call ends': { call: LIVE, event: { ...LIMIT, of: 3 } },
	'the line of no call yet ends': { call: LIVE, event: { ...LIMIT, of: 6 } },
	// what the person chooses
	'the model it has': { call: LIVE, event: { kind: 'choose_model', model: MODEL } },
	'another model, before a call': {
		call: IDLE,
		event: { kind: 'choose_model', model: OTHER },
		to: { ...IDLE, model: OTHER }
	},
	'another model, after a failure': {
		call: FAILED,
		event: { kind: 'choose_model', model: OTHER },
		to: { ...IDLE, model: OTHER }
	},
	'another model, while it connects': {
		call: CONNECTING,
		event: { kind: 'choose_model', model: OTHER },
		todo: [{ do: 'restart', model: OTHER, turn_mode: 'auto' }]
	},
	'another model, during a call': {
		call: MANUAL,
		event: { kind: 'choose_model', model: OTHER },
		todo: [{ do: 'restart', model: OTHER, turn_mode: 'manual' }]
	},
	'the turns it has': { call: LIVE, event: { kind: 'choose_turns', turn_mode: 'auto' } },
	'to hold, before a call': {
		call: IDLE,
		event: { kind: 'choose_turns', turn_mode: 'manual' },
		to: { ...IDLE, turn_mode: 'manual' }
	},
	'to hold, after a failure that stays told': {
		call: FAILED,
		event: { kind: 'choose_turns', turn_mode: 'manual' },
		to: { ...FAILED, turn_mode: 'manual' }
	},
	'to hold, during a call': {
		call: SPEAKING,
		event: { kind: 'choose_turns', turn_mode: 'manual' },
		to: { ...MANUAL, turn: 'speaking' },
		todo: [MUTES, setsUp('manual')]
	},
	'to speak freely, while the person holds': {
		call: HELD,
		event: { kind: 'choose_turns', turn_mode: 'auto' },
		to: { ...LIVE, turn: 'user_speaking' },
		todo: [LISTENS, setsUp('auto')]
	},
	'to hold, in a pause that goes on': {
		call: PAUSED,
		event: { kind: 'choose_turns', turn_mode: 'manual' },
		to: { ...PAUSED, turn_mode: 'manual' },
		todo: [{ do: 'capture', as: 'standby' }, setsUp('manual')]
	},
	// the microphone
	muted: { call: LIVE, event: { kind: 'mute' }, to: { ...LIVE, mic: 'muted' }, todo: [MUTES] },
	'muted while held': {
		call: HELD,
		event: { kind: 'mute' },
		to: { ...HELD, mic: 'muted' },
		todo: [MUTES]
	},
	'heard again': {
		call: { ...LIVE, mic: 'muted' },
		event: { kind: 'mute' },
		to: LIVE,
		todo: [LISTENS]
	},
	'the microphone pressed in a pause': {
		call: PAUSED,
		event: { kind: 'mute' },
		to: { ...LIVE, pauses: 2 },
		todo: [DEAF, LISTENS, TELLS]
	},
	'nothing to mute': { call: CONNECTING, event: { kind: 'mute' } },
	paused: {
		call: SPEAKING,
		event: { kind: 'pause' },
		to: PAUSED,
		todo: pauses()
	},
	'paused before its greeting': {
		call: WOKEN,
		event: { kind: 'pause' },
		to: PAUSED,
		todo: pauses({ do: 'clear_greeting' })
	},
	'paused twice': { call: PAUSED, event: { kind: 'pause' } },
	'paused as it checks a name': { call: CHECKING, event: { kind: 'pause' } },
	'nothing to pause': { call: CONNECTING, event: { kind: 'pause' } },
	resumed: {
		call: PAUSED,
		event: { kind: 'resume' },
		to: { ...LIVE, pauses: 2 },
		todo: [DEAF, LISTENS, TELLS]
	},
	'resumed by a person who holds to talk': {
		call: { ...CHECKING, turn_mode: 'manual' },
		event: { kind: 'resume' },
		to: { ...MANUAL, pauses: 2 },
		todo: [DEAF, MUTES, TELLS]
	},
	'resumed, to a model told by answers': {
		call: { ...DUPLEX, mic: 'paused' },
		event: { kind: 'resume' },
		to: DUPLEX,
		todo: [DEAF, LISTENS, TELLS]
	},
	'resumed without a pause, while the model speaks': {
		call: SPEAKING,
		event: { kind: 'resume' },
		to: SPEAKING,
		todo: [LISTENS]
	},
	// a name called in a pause
	'a burst of speech in a pause is checked for the name': {
		call: PAUSED,
		event: { kind: 'burst', of: 5, pcm: PCM },
		to: CHECKING,
		todo: [{ do: 'check_burst', session: 's1', of: 5, pause: 2, pcm: PCM }]
	},
	'one burst at a time': { call: CHECKING, event: { kind: 'burst', of: 5, pcm: PCM } },
	'a burst outside a pause': { call: LIVE, event: { kind: 'burst', of: 5, pcm: PCM } },
	'another word': { call: CHECKING, event: named(null, 2), to: PAUSED },
	'the name alone': {
		call: CHECKING,
		event: named('', 2),
		to: { ...WOKEN, pauses: 2 },
		todo: [{ do: 'chime' }, DEAF, LISTENS, { do: 'start_greeting', of: 5 }]
	},
	'the name and a letter': {
		call: PAUSED,
		event: named('k', 2),
		to: { ...WOKEN, pauses: 2 },
		todo: [{ do: 'chime' }, DEAF, LISTENS, { do: 'start_greeting', of: 5 }]
	},
	'the name and two letters': {
		call: PAUSED,
		event: named('go', 2),
		to: { ...LIVE, pauses: 2 },
		todo: [{ do: 'chime' }, DEAF, LISTENS, { do: 'note', session: 's1', text: 'go' }]
	},
	'the name, to a model that takes no notes': {
		call: { ...DUPLEX, mic: 'paused' },
		event: named('go', 2),
		to: DUPLEX,
		todo: [{ do: 'chime' }, DEAF, LISTENS, TELLS]
	},
	'the name called in the pause before': { call: CHECKING, event: named('', 1) },
	'the name after the pause ended': { call: LIVE, event: named('go', 1) },
	'the name in an earlier call': { call: PAUSED, event: named('go', 2, 4) },
	'the greeting of a person who waits': {
		call: WOKEN,
		event: { kind: 'greeting_due', of: 5 },
		to: LIVE,
		todo: [{ do: 'greet', session: 's1' }]
	},
	'no greeting over the model': {
		call: { ...WOKEN, turn: 'speaking' },
		event: { kind: 'greeting_due', of: 5 },
		to: SPEAKING
	},
	'no greeting owed': { call: LIVE, event: { kind: 'greeting_due', of: 5 } },
	// hold to talk
	held: {
		call: { ...MANUAL, turn: 'speaking' },
		event: { kind: 'hold' },
		to: HELD,
		todo: [QUIET, CLEARS, LISTENS]
	},
	'held out of a pause': {
		call: { ...PAUSED, turn_mode: 'manual' },
		event: { kind: 'hold' },
		to: { ...HELD, pauses: 2 },
		todo: [DEAF, MUTES, QUIET, CLEARS, LISTENS]
	},
	'held out of a pause, to a model told by answers': {
		call: { ...DUPLEX, turn_mode: 'manual', mic: 'paused' },
		event: { kind: 'hold' },
		to: { ...DUPLEX, turn_mode: 'manual', mic: 'held', turn: 'user_speaking' },
		todo: [DEAF, MUTES, TELLS, QUIET, CLEARS, LISTENS]
	},
	'held before the model is ready': {
		call: { ...MANUAL, ready: false },
		event: { kind: 'hold' }
	},
	'held twice': { call: HELD, event: { kind: 'hold' } },
	'held by a person who speaks freely': { call: LIVE, event: { kind: 'hold' } },
	'held by a person who speaks freely, in a pause': {
		call: PAUSED,
		event: { kind: 'hold' },
		to: { ...LIVE, pauses: 2 },
		todo: [DEAF, LISTENS, TELLS]
	},
	'let go': {
		call: HELD,
		event: { kind: 'release' },
		to: MANUAL,
		todo: [MUTES, { do: 'end_turn' }]
	},
	'let go of nothing': { call: MANUAL, event: { kind: 'release' } },
	// who speaks
	'the model speaks': {
		call: LIVE,
		event: { kind: 'audio', of: 5, pcm: 'AA' },
		to: SPEAKING,
		todo: [{ do: 'play', pcm: 'AA' }]
	},
	'the model goes on': {
		call: SPEAKING,
		event: { kind: 'audio', of: 5, pcm: 'BB' },
		todo: [{ do: 'play', pcm: 'BB' }]
	},
	'the model speaks into a pause': { call: PAUSED, event: { kind: 'audio', of: 5, pcm: 'AA' } },
	'the model speaks in an earlier call': {
		call: LIVE,
		event: { kind: 'audio', of: 4, pcm: 'AA' }
	},
	'the model stops': {
		call: SPEAKING,
		event: { kind: 'audio_done', of: 5 },
		to: LIVE,
		todo: [{ do: 'finish_utterance' }]
	},
	'the model stops after the person began': {
		call: { ...LIVE, turn: 'user_speaking' },
		event: { kind: 'response_done', of: 5 },
		todo: [{ do: 'finish_utterance' }]
	},
	'the model is done, and news can be told': {
		call: SPEAKING,
		event: { kind: 'response_done', of: 5 },
		to: LIVE,
		todo: [{ do: 'finish_utterance' }, TELLS]
	},
	'the model is done in a pause': {
		call: PAUSED,
		event: { kind: 'response_done', of: 5 },
		todo: [{ do: 'finish_utterance' }]
	},
	interrupted: {
		call: SPEAKING,
		event: { kind: 'interrupt' },
		to: LIVE,
		todo: [QUIET, { do: 'post', session: 's1', command: 'interrupt' }]
	},
	'the person begins': {
		call: SPEAKING,
		event: { kind: 'speech_started', of: 5 },
		to: { ...LIVE, turn: 'user_speaking' },
		todo: [QUIET]
	},
	'the person begins before the greeting': {
		call: WOKEN,
		event: { kind: 'speech_started', of: 5 },
		to: { ...LIVE, turn: 'user_speaking' },
		todo: [{ do: 'clear_greeting' }, QUIET]
	},
	'speech in a pause': { call: PAUSED, event: { kind: 'speech_started', of: 5 } },
	'the person stops': {
		call: { ...LIVE, turn: 'user_speaking' },
		event: { kind: 'speech_stopped', of: 5 },
		to: LIVE
	},
	'the person stops, and still holds': { call: HELD, event: { kind: 'speech_stopped', of: 5 } },
	'the model speaks by then': { call: SPEAKING, event: { kind: 'speech_stopped', of: 5 } }
} satisfies Readonly<Record<string, Case>>;

const FIRST = 'a start from idle dials';
let at: keyof typeof CASES = FIRST;
export function look(next: keyof typeof CASES) {
	if (at === FIRST) at = next;
}

const isSame = (a: unknown, b: unknown): boolean => {
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
	const [one, other] = [Object.entries(a), new Map(Object.entries(b))];
	return (
		one.length === other.size &&
		one.every(([key, value]) => other.has(key) && isSame(value, other.get(key)))
	);
};

export function theCallGoesWhereItShould() {
	const { call, event, to }: Case = CASES[at];
	const next = stepCall(call, event).call;
	return to === undefined ? next === call : isSame(next, to);
}

export function thisIsDoneAboutItAndNothingElse() {
	const { call, event, todo = [] }: Case = CASES[at];
	return isSame(stepCall(call, event).todo, todo);
}

const MICS: Readonly<Record<Mic, { readonly heard: boolean; readonly paused: boolean }>> = {
	open: { heard: true, paused: false },
	held: { heard: true, paused: false },
	muted: { heard: false, paused: false },
	paused: { heard: false, paused: true },
	checking: { heard: false, paused: true }
};
const WHEN: Readonly<Record<Turn, 'now' | 'later'>> = {
	listening: 'now',
	speaking: 'later',
	user_speaking: 'later'
};
/** Only a live call whose model is ready sends what an open microphone takes in; news waits for a pause to end, and a note until nobody speaks. */
export function onlyAnOpenMicrophoneSendsAndNewsWaitsItsTurn() {
	const { call }: Case = CASES[at];
	if (call.kind !== 'live')
		return !sends(call) && noteTime(call) === 'never' && answerTime(call) === 'now';
	const { heard, paused } = MICS[call.mic];
	return (
		isPaused(call.mic) === paused &&
		sends(call) === (heard && call.ready) &&
		noteTime(call) === (call.mode === 'duplex' ? 'never' : paused ? 'later' : WHEN[call.turn]) &&
		answerTime(call) === (paused ? 'later' : 'now')
	);
}

/** A call knows its own, and a person who was woken has most of a second to go on speaking. */
export function aCallIsToldFromTheOthers() {
	const { call }: Case = CASES[at];
	return isOf(call, 5) && !isOf(call, 4) && !isOf(call, 6) && GREETING_MS === 950;
}
