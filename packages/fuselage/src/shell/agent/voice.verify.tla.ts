// Direct-import formal verification of production `voice.kernel.ts`: whole calls, from the first ring to what is left.
// A person starts a call, pauses, mutes, holds to talk and hangs up in any order, then starts another; the microphone
// opens late, the line ends with its reason or breaks off, and what the first call left behind (a name being checked, a
// line that breaks) arrives in the second. `held` is what the page holds for it, as `voice.svelte.ts` does what it is
// told. What a pause hears is `voice.pauses.verify.tla.ts`.
// Proves:
// 1. A call is dialled by its person alone, and ends by a hang-up or by its line: no pause, however long, ends one.
// 2. The microphone does what the page says it does, and the line takes turns as the person chose.
// 3. A call that ended, whatever phase it was in, leaves nothing open, listening or to do, and keeps the first reason.
// 4. Nothing of an earlier call touches the one that is on.
import {
	isPaused,
	stepCall,
	type Call,
	type CallEvent,
	type CallTodo,
	type VoiceTurnMode
} from './voice.kernel.ts';

/** A microphone that is shut or does one thing, a line with its turns, an ear for the name, and the work it gave. */
type Held = {
	readonly microphone: 'shut' | 'live' | 'standby' | 'muted';
	readonly line: 'shut' | 'dialled' | VoiceTurnMode;
	readonly ear: 'shut' | 'open';
	readonly work: 'none' | 'given';
};

const MODEL = 'google/gemini-4-live';
/** The calls a person starts. */
const CALLS = 2;

let call: Call = { kind: 'idle', nth: 0, model: MODEL, turn_mode: 'auto' };
let held: Held = { microphone: 'shut', line: 'shut', ear: 'shut', work: 'none' };
let started = 0;
/** The call whose pause heard something that is still being checked; 0 for none. */
let checked = 0;
/** Why the line of this call ended, the first time it said so. */
let reason: 'none' | 'limit' | 'broken' = 'none';
let wrong: 'nothing' | 'phase' | 'stray' = 'nothing';

const MOVES: Readonly<Record<Call['kind'], readonly Call['kind'][]>> = {
	idle: ['connecting'],
	connecting: ['live', 'error', 'idle'],
	live: ['error', 'idle'],
	error: ['connecting', 'idle']
};
/** What moves a call into each phase, and nothing else. */
const BY: Readonly<Record<Call['kind'], CallEvent['kind']>> = {
	idle: 'hang_up',
	connecting: 'start',
	live: 'ready',
	error: 'ended'
};

const does = (todo: CallTodo) => {
	switch (todo.do) {
		case 'capture':
			if (held.microphone === 'shut') wrong = 'stray';
			held = { ...held, microphone: todo.as };
			return;
		case 'listen_for_name':
			held = { ...held, ear: 'open' };
			return;
		case 'stop_listening':
			held = { ...held, ear: 'shut' };
			return;
		case 'check_burst':
			checked = todo.of;
			return;
		case 'set_up':
			held = { ...held, line: todo.turn_mode };
			return;
		case 'forget_work':
			held = { ...held, work: 'none' };
			return;
		case 'close_line':
			held = { ...held, line: 'shut', microphone: 'shut' };
			return;
		case 'post':
		case 'end_turn':
		case 'clear_input':
			if (held.line === 'shut' || held.line === 'dialled') wrong = 'stray';
	}
};
const take = (event: CallEvent) => {
	const before = call;
	const next = stepCall(before, event);
	call = next.call;
	if (before.kind !== call.kind)
		if (!MOVES[before.kind].includes(call.kind) || BY[call.kind] !== event.kind) wrong = 'phase';
	if ('of' in event && event.of !== before.nth && (call !== before || next.todo.length > 0))
		wrong = 'stray';
	next.todo.forEach(does);
};

export function start(turn_mode: VoiceTurnMode) {
	if (started === CALLS) return;
	const nth = call.nth;
	take({ kind: 'start', model: MODEL, turn_mode });
	if (call.nth === nth) return;
	started += 1;
	reason = 'none';
}
export function hangUp() {
	if (call.kind !== 'idle') take({ kind: 'hang_up' });
}
export function chooseTurns(turn_mode: VoiceTurnMode) {
	take({ kind: 'choose_turns', turn_mode });
}
export function press(key: 'mute' | 'resume' | 'hold' | 'release') {
	take({ kind: key });
}
export function pause() {
	if (call.kind !== 'live' || call.pauses === 0) take({ kind: 'pause' });
}

export function microphoneOpens() {
	if (call.kind === 'connecting' && held.microphone === 'shut')
		held = { ...held, microphone: 'live', line: 'dialled' };
}
export function lineOpens() {
	if (held.line !== 'dialled') return;
	take({ kind: 'ready', of: call.nth, session: 's', model: MODEL, mode: 'async' });
	take({ kind: 'session_ready', of: call.nth });
}
/** It says why it ends and breaks off behind that, or just breaks off. */
export function lineEnds(why: 'limit' | 'broken') {
	if (reason === 'none' && (call.kind === 'connecting' || call.kind === 'live')) reason = why;
	take({ kind: 'ended', of: call.nth, message: why });
}
export function lineOfTheLastCallBreaks() {
	take({ kind: 'ended', of: call.nth - 1, message: 'late' });
}
export function taskIsGiven() {
	if (call.kind === 'live') held = { ...held, work: 'given' };
}
export function pauseHearsABurst() {
	if (checked === 0) take({ kind: 'burst', of: call.nth, pcm: new Uint8Array(0) });
}
export function burstWasTheName() {
	const of = checked;
	checked = 0;
	if (of > 0) take({ kind: 'heard', of, pause: 1, trailing: 'go' });
}

export function onlyItsPersonDialsACallAndOnlyItsLineOrTheyEndIt() {
	return wrong !== 'phase' && (call.kind === 'idle' || started > 0);
}

const TAKES = {
	open: 'live',
	held: 'live',
	muted: 'muted',
	paused: 'standby',
	checking: 'standby'
} as const;
export function theMicrophoneAndTheLineDoWhatTheCallSays() {
	if (call.kind !== 'live') return true;
	return (
		held.microphone === TAKES[call.mic] &&
		held.line === call.turn_mode &&
		(held.ear === 'open') === isPaused(call.mic) &&
		(call.mic !== 'held' || call.turn_mode === 'manual')
	);
}

export function anEndedCallLeavesNothingBehind() {
	return (
		(call.kind !== 'idle' && call.kind !== 'error') ||
		(held.microphone === 'shut' &&
			held.line === 'shut' &&
			held.ear === 'shut' &&
			held.work === 'none')
	);
}

export function aCallThatEndedKeepsItsFirstReason() {
	return call.kind !== 'error' || call.message === reason;
}

/** Whatever comes late of a call that is over changes nothing, and nothing is sent down a line that is not open. */
export function nothingStraysFromCallToCall() {
	return wrong !== 'stray';
}
