// What a live voice call does next: the phases it moves through, what its microphone takes in, what it sends and in which
// order, and the greeting it owes a person who called Norbius by name. `voice.svelte.ts` holds the microphone, the line
// and the timers, and asks here.
// The line is the host's. It ends a call that was idle or ran too long, and says why; nothing here ends one, however long
// the person pauses, and no ended call is dialled again but by the person.
import type { VoiceCaptureMode } from './voice-audio.ts';

/** How long a person who called Norbius by name may go on speaking before they are greeted. */
export const GREETING_MS = 950;

export type VoiceModelId =
	'google/gemini-4-live' | 'google/gemini-live-duplex-1' | 'qwen/qwen3.8-omni-flash-realtime';
/** How the model hears of news: `async`, by a note it is sent; `duplex`, by the answer to a tool call alone. */
export type VoiceModelMode = 'async' | 'duplex';
export type VoiceTurnMode = 'auto' | 'manual';
export type Turn = 'listening' | 'user_speaking' | 'speaking';
/** The microphone: `held` while the person holds to talk; paused it hears its name alone, `checking` what it just heard. */
export type Mic = 'open' | 'muted' | 'held' | 'paused' | 'checking';

type Chosen = {
	/** Which call this is: one that starts is not the one before it, and nothing of that one counts any more. */
	readonly nth: number;
	readonly model: VoiceModelId;
	readonly turn_mode: VoiceTurnMode;
};
export type Live = Chosen & {
	readonly kind: 'live';
	readonly session: string;
	readonly mode: VoiceModelMode;
	readonly ready: boolean;
	readonly turn: Turn;
	readonly mic: Mic;
	/** How often it was paused: a name called in one pause does not end the next. */
	readonly pauses: number;
	readonly greeting: 'none' | 'due';
};
export type Call =
	| (Chosen & { readonly kind: 'idle' | 'connecting' })
	| Live
	| (Chosen & { readonly kind: 'error'; readonly message: string });

type Of<Event> = Event & { readonly of: number };
/** What only a live call takes: what the person does in it, and, `of` which call, what the line and the timers do. */
type LiveEvent =
	| { readonly kind: 'mute' | 'pause' | 'resume' | 'hold' | 'release' | 'interrupt' }
	| Of<
			| { readonly kind: 'session_ready' | 'audio_done' | 'response_done' }
			| { readonly kind: 'speech_started' | 'speech_stopped' | 'greeting_due' }
			| { readonly kind: 'audio'; readonly pcm: string }
			| { readonly kind: 'burst'; readonly pcm: Uint8Array }
			/** What a pause heard: what followed the name, or `null` where nobody called it. */
			| { readonly kind: 'heard'; readonly pause: number; readonly trailing: string | null }
	  >;
export type CallEvent =
	| ({ readonly kind: 'start' } & Omit<Chosen, 'nth'>)
	| ({ readonly kind: 'unsupported'; readonly message: string } & Omit<Chosen, 'nth'>)
	| { readonly kind: 'choose_model'; readonly model: VoiceModelId }
	| { readonly kind: 'choose_turns'; readonly turn_mode: VoiceTurnMode }
	| { readonly kind: 'hang_up' }
	| Of<
			| { readonly kind: 'ended'; readonly message: string }
			| {
					readonly kind: 'ready';
					readonly session: string;
					readonly model: VoiceModelId;
					readonly mode: VoiceModelMode;
			  }
	  >
	| LiveEvent;

export type CallTodo =
	| { readonly do: 'capture'; readonly as: VoiceCaptureMode }
	| { readonly do: 'play'; readonly pcm: string }
	| { readonly do: 'finish_utterance' | 'clear_playback' | 'chime' | 'flush_news' }
	| { readonly do: 'end_turn' | 'clear_input' }
	| { readonly do: 'listen_for_name'; readonly of: number; readonly pause: number }
	| { readonly do: 'stop_listening' | 'clear_greeting' }
	| { readonly do: 'start_greeting'; readonly of: number }
	| {
			readonly do: 'check_burst';
			readonly session: string;
			readonly of: number;
			readonly pause: number;
			readonly pcm: Uint8Array;
	  }
	| {
			readonly do: 'set_up';
			readonly session: string;
			readonly mode: VoiceModelMode;
			readonly turn_mode: VoiceTurnMode;
	  }
	| { readonly do: 'greet'; readonly session: string }
	| { readonly do: 'note'; readonly session: string; readonly text: string }
	| { readonly do: 'post'; readonly session: string; readonly command: 'interrupt' | 'close' }
	| { readonly do: 'forget_work' | 'close_line' }
	| ({ readonly do: 'restart' } & Omit<Chosen, 'nth'>);

export type CallStep = { readonly call: Call; readonly todo: readonly CallTodo[] };
type LiveStep = { readonly call: Live; readonly todo: readonly CallTodo[] };

const CAPTURE: Readonly<Record<Mic, VoiceCaptureMode>> = {
	open: 'live',
	held: 'live',
	muted: 'muted',
	paused: 'standby',
	checking: 'standby'
};

/** Whether what comes now was started for this call, and not for one that was hung up since. */
export const isOf = (call: Call, nth: number): boolean => call.nth === nth;
export const isPaused = (mic: Mic): boolean => mic === 'paused' || mic === 'checking';
/** Whether what the microphone takes in goes down the line. */
export const sends = (call: Call): call is Live =>
	call.kind === 'live' && call.ready && (call.mic === 'open' || call.mic === 'held');
/** When a note brings news of a task: once nobody speaks and no pause is on. Never to a model that takes none. */
export const noteTime = (call: Call): 'now' | 'later' | 'never' => {
	if (call.kind !== 'live' || call.mode !== 'async') return 'never';
	return call.turn === 'listening' && !isPaused(call.mic) ? 'now' : 'later';
};
/** When the answer to a tool call brings it: at once, unless a pause is on, in which nobody would hear it. */
export const answerTime = (call: Call): 'now' | 'later' =>
	call.kind === 'live' && isPaused(call.mic) ? 'later' : 'now';

const stays = (call: Call): CallStep => ({ call, todo: [] });
const isOn = (call: Call): boolean => call.kind === 'connecting' || call.kind === 'live';
/** A person who holds to talk is heard only while they hold. */
const restingMic = (turn_mode: VoiceTurnMode): 'open' | 'muted' =>
	turn_mode === 'manual' ? 'muted' : 'open';
const turned = (call: Live, turn: Turn): Live => (call.turn === turn ? call : { ...call, turn });

/** Ends what waits beside a live call: the greeting it owes, and the ear for its name. */
const endWaits = (call: Live): readonly CallTodo[] => [
	...(call.greeting === 'due' ? [{ do: 'clear_greeting' } as const] : []),
	...(isPaused(call.mic) ? [{ do: 'stop_listening' } as const] : [])
];
/**
 * Ends a pause, and what it kept back is told. Notes wait on where a turn `follows`: the reply that ends it tells them.
 */
const resumed = (call: Live, follows: 'nothing' | 'a turn' = 'nothing'): LiveStep => {
	const mic = restingMic(call.turn_mode);
	const on: Live = { ...call, mic, greeting: 'none' };
	const tells = call.mode === 'duplex' || (follows === 'nothing' && noteTime(on) === 'now');
	return {
		call: on,
		todo: [
			...endWaits(call),
			{ do: 'capture', as: CAPTURE[mic] },
			...(tells ? [{ do: 'flush_news' } as const] : [])
		]
	};
};
/** Called by name: it goes on at once, with what the person said after the name, or a greeting if that was all. */
const named = (call: Live, trailing: string): LiveStep => {
	const on = resumed(call, 'a turn');
	const todo: readonly CallTodo[] = [{ do: 'chime' }, ...on.todo];
	if (call.mode !== 'async') return { call: on.call, todo };
	return trailing.length >= 2
		? { call: on.call, todo: [...todo, { do: 'note', session: call.session, text: trailing }] }
		: {
				call: { ...on.call, greeting: 'due' },
				todo: [...todo, { do: 'start_greeting', of: call.nth }]
			};
};

export const stepCall = (call: Call, event: CallEvent): CallStep => {
	if ('of' in event && !isOf(call, event.of)) return stays(call);
	const { nth, model, turn_mode } = call;
	switch (event.kind) {
		case 'start':
			if (isOn(call)) return stays(call);
			return {
				call: {
					kind: 'connecting',
					nth: nth + 1,
					model: event.model,
					turn_mode: event.turn_mode
				},
				todo: []
			};
		case 'unsupported':
			return {
				call: {
					kind: 'error',
					nth,
					model: event.model,
					turn_mode: event.turn_mode,
					message: event.message
				},
				todo: []
			};
		case 'choose_model':
			if (event.model === model) return stays(call);
			return isOn(call)
				? { call, todo: [{ do: 'restart', model: event.model, turn_mode }] }
				: { call: { kind: 'idle', nth, model: event.model, turn_mode }, todo: [] };
		case 'choose_turns': {
			if (event.turn_mode === turn_mode) return stays(call);
			if (call.kind !== 'live') return { call: { ...call, turn_mode: event.turn_mode }, todo: [] };
			const mic = isPaused(call.mic) ? call.mic : restingMic(event.turn_mode);
			return {
				call: { ...call, turn_mode: event.turn_mode, mic },
				todo: [
					{ do: 'capture', as: CAPTURE[mic] },
					{ do: 'set_up', session: call.session, mode: call.mode, turn_mode: event.turn_mode }
				]
			};
		}
		case 'hang_up':
			return {
				call: { kind: 'idle', nth: nth + 1, model, turn_mode },
				todo: isOn(call)
					? [
							...(call.kind === 'live' ? endWaits(call) : []),
							{ do: 'forget_work' },
							...(call.kind === 'live'
								? [{ do: 'post', session: call.session, command: 'close' } as const]
								: []),
							{ do: 'close_line' }
						]
					: []
			};
		case 'ended':
			// the line may break off behind the reason it gave: the first one is the person's
			if (!isOn(call)) return stays(call);
			return {
				call: { kind: 'error', nth, model, turn_mode, message: event.message },
				todo: [
					...(call.kind === 'live' ? endWaits(call) : []),
					{ do: 'forget_work' },
					{ do: 'close_line' }
				]
			};
		case 'ready': {
			if (call.kind !== 'connecting') return stays(call);
			const mic = restingMic(turn_mode);
			return {
				call: {
					kind: 'live',
					nth,
					model: event.model,
					turn_mode,
					session: event.session,
					mode: event.mode,
					ready: false,
					turn: 'listening',
					mic,
					pauses: 0,
					greeting: 'none'
				},
				todo: [
					{ do: 'capture', as: CAPTURE[mic] },
					{ do: 'set_up', session: event.session, mode: event.mode, turn_mode }
				]
			};
		}
	}
	return call.kind === 'live' ? stepLive(call, event) : stays(call);
};

const stepLive = (call: Live, event: LiveEvent): CallStep => {
	const { session, mic } = call;
	switch (event.kind) {
		case 'session_ready':
			return { call: { ...call, ready: true }, todo: [] };
		case 'mute': {
			if (isPaused(mic)) return resumed(call);
			const next = mic === 'muted' ? 'open' : 'muted';
			return { call: { ...call, mic: next }, todo: [{ do: 'capture', as: CAPTURE[next] }] };
		}
		case 'pause': {
			if (isPaused(mic)) return stays(call);
			const pause = call.pauses + 1;
			return {
				call: { ...call, mic: 'paused', pauses: pause, turn: 'listening', greeting: 'none' },
				todo: [
					...endWaits(call),
					{ do: 'capture', as: CAPTURE.paused },
					{ do: 'clear_playback' },
					{ do: 'clear_input' },
					{ do: 'listen_for_name', of: call.nth, pause }
				]
			};
		}
		case 'resume':
			return resumed(call);
		case 'burst':
			if (mic !== 'paused') return stays(call);
			return {
				call: { ...call, mic: 'checking' },
				todo: [{ do: 'check_burst', session, of: call.nth, pause: call.pauses, pcm: event.pcm }]
			};
		case 'heard':
			if (!isPaused(mic) || event.pause !== call.pauses) return stays(call);
			return event.trailing === null
				? { call: { ...call, mic: 'paused' }, todo: [] }
				: named(call, event.trailing);
		case 'greeting_due':
			if (call.greeting === 'none') return stays(call);
			return {
				call: { ...call, greeting: 'none' },
				todo: call.turn === 'listening' ? [{ do: 'greet', session }] : []
			};
		case 'hold': {
			if (!call.ready) return stays(call);
			const talks = call.turn_mode === 'manual' && mic !== 'held';
			const on = isPaused(mic) ? resumed(call, talks ? 'a turn' : 'nothing') : { call, todo: [] };
			if (!talks) return on;
			return {
				call: { ...on.call, mic: 'held', turn: 'user_speaking' },
				todo: [
					...on.todo,
					{ do: 'clear_playback' },
					{ do: 'clear_input' },
					{ do: 'capture', as: CAPTURE.held }
				]
			};
		}
		case 'release':
			if (mic !== 'held') return stays(call);
			return {
				call: { ...call, mic: 'muted', turn: 'listening' },
				todo: [{ do: 'capture', as: CAPTURE.muted }, { do: 'end_turn' }]
			};
		case 'interrupt':
			return {
				call: { ...call, turn: 'listening' },
				todo: [{ do: 'clear_playback' }, { do: 'post', session, command: 'interrupt' }]
			};
		case 'audio':
			if (isPaused(mic)) return stays(call);
			return { call: turned(call, 'speaking'), todo: [{ do: 'play', pcm: event.pcm }] };
		case 'audio_done':
		case 'response_done': {
			const next = call.turn === 'speaking' ? turned(call, 'listening') : call;
			return {
				call: next,
				todo: [
					{ do: 'finish_utterance' },
					...(event.kind === 'response_done' && noteTime(next) === 'now'
						? [{ do: 'flush_news' } as const]
						: [])
				]
			};
		}
		case 'speech_started':
			if (isPaused(mic)) return stays(call);
			return {
				call: { ...call, turn: 'user_speaking', greeting: 'none' },
				todo: [...endWaits(call), { do: 'clear_playback' }]
			};
		case 'speech_stopped':
			return call.turn === 'user_speaking' && mic !== 'held'
				? { call: turned(call, 'listening'), todo: [] }
				: stays(call);
	}
};

/** What a call sends down its line: sound, the end of a turn the person held, and the word to forget an unfinished one. */
type Said =
	| { readonly kind: 'audio'; readonly pcm: Uint8Array }
	| { readonly kind: 'commit' | 'clear_input' };
/** One request is on its way at a time and the rest waits, so that the host takes it all in the order it was said. */
export type Outbox = {
	readonly sending: 'nothing' | 'a request';
	readonly waiting: readonly Said[];
};
export const NOTHING_SAID: Outbox = { sending: 'nothing', waiting: [] };
export type OutboxEvent =
	| { readonly kind: 'audio'; readonly pcm: Uint8Array; readonly mic: Mic }
	| { readonly kind: 'commit' | 'clear_input' }
	/** The host took the request. */
	| { readonly kind: 'sent' };
export type Request =
	| { readonly kind: 'audio'; readonly pcm: readonly Uint8Array[] }
	| { readonly kind: 'commit' | 'clear_input' };

/** The most pieces of sound in one request (2 s; the host refuses 6), and that wait for a person who speaks freely. */
const PIECES = 20;

const said = (
	waiting: readonly Said[],
	event: Exclude<OutboxEvent, { readonly kind: 'sent' }>
): readonly Said[] => {
	// the turn that goes on is the sound behind the last one that ended
	const from = waiting.findLastIndex(({ kind }) => kind !== 'audio') + 1;
	const [ended, turn] = [waiting.slice(0, from), waiting.slice(from)];
	if (event.kind !== 'audio')
		return event.kind === 'commit' ? [...waiting, event] : [...ended, event];
	// a line too slow for a person who speaks freely skips what is old; one who holds to talk is heard whole
	const kept = event.mic === 'held' ? turn : turn.slice(-PIECES + 1);
	return [...ended, ...kept, { kind: 'audio', pcm: event.pcm }];
};

/** Takes `event` in, and the next request to send, if none is on its way. */
export const stepOutbox = (
	outbox: Outbox,
	event: OutboxEvent
): { readonly outbox: Outbox; readonly send: Request | null } => {
	const waiting = event.kind === 'sent' ? outbox.waiting : said(outbox.waiting, event);
	const sending = event.kind === 'sent' ? 'nothing' : outbox.sending;
	const first = waiting[0];
	if (sending === 'a request' || first === undefined)
		return { outbox: { sending, waiting }, send: null };
	if (first.kind !== 'audio')
		return { outbox: { sending: 'a request', waiting: waiting.slice(1) }, send: first };
	const pcm: Uint8Array[] = [];
	for (const one of waiting) {
		if (one.kind !== 'audio' || pcm.length === PIECES) break;
		pcm.push(one.pcm);
	}
	return {
		outbox: { sending: 'a request', waiting: waiting.slice(pcm.length) },
		send: { kind: 'audio', pcm }
	};
};
