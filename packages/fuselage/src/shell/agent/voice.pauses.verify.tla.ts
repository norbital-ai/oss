// Direct-import formal verification of production `voice.kernel.ts`: what a live call hears while it pauses.
// A person pauses twice, resumes by hand, calls Norbius by name, or says something else; the browser's own ear hears the
// name at once, a burst of speech is checked by the host and its answer comes whenever it likes, in the next pause too.
// Who called the name alone is owed a greeting, unless they or the model speak first.
// Proves:
// 1. The name ends the pause it was called in and no other, and what followed it is passed on, or a greeting is owed.
// 2. The ear is open for as long as a call pauses, and no longer; one burst is checked at a time.
// 3. A greeting is owed for as long as its timer runs, never in a pause, and is given once, while nobody speaks.
// 4. However long a pause is and whatever it hears, the call is still on, and the person can go on with it.
import { isPaused, stepCall, type Call, type CallEvent, type CallTodo } from './voice.kernel.ts';

type Pause = 1 | 2;

let call: Call = {
	kind: 'live',
	nth: 1,
	model: 'google/gemini-4-live',
	turn_mode: 'auto',
	session: 's',
	mode: 'async',
	ready: true,
	turn: 'listening',
	mic: 'open',
	pauses: 0,
	greeting: 'none'
};
/** The pause the ear listens in, 0 while it is shut; and the pauses whose burst is still being checked. */
let ear = 0;
let checks: Readonly<Record<Pause, 'none' | 'checking'>> = { 1: 'none', 2: 'none' };
let timer: 'none' | 'running' = 'none';
/** What the last name that was called came to. */
let called: 'nothing' | 'passed on' | 'greeted later' = 'nothing';
let wrong: 'nothing' | 'woken' | 'twice' | 'over speech' = 'nothing';

const does = (todo: CallTodo) => {
	switch (todo.do) {
		case 'listen_for_name':
			if (ear !== 0) wrong = 'twice';
			ear = todo.pause;
			return;
		case 'stop_listening':
			if (ear === 0) wrong = 'twice';
			ear = 0;
			return;
		case 'check_burst':
			if (checks[todo.pause === 1 ? 1 : 2] === 'checking') wrong = 'twice';
			checks = { ...checks, [todo.pause]: 'checking' };
			return;
		case 'start_greeting':
			if (timer === 'running') wrong = 'twice';
			timer = 'running';
			called = 'greeted later';
			return;
		case 'clear_greeting':
			if (timer === 'none') wrong = 'twice';
			timer = 'none';
			return;
		case 'note':
			if (todo.text !== 'go') wrong = 'woken';
			called = 'passed on';
			return;
		case 'greet':
			if (call.kind !== 'live' || call.turn !== 'listening') wrong = 'over speech';
	}
};
const take = (event: CallEvent) => {
	const before = call;
	const next = stepCall(before, event);
	call = next.call;
	if (before.kind === 'live' && call.kind === 'live' && isPaused(before.mic) && !isPaused(call.mic))
		if (
			event.kind !== 'resume' &&
			(event.kind !== 'heard' || event.pause !== before.pauses || event.trailing === null)
		)
			wrong = 'woken';
	next.todo.forEach(does);
};

export function pause() {
	if (call.kind === 'live' && call.pauses < 2) take({ kind: 'pause' });
}
export function resume() {
	if (ear > 0) take({ kind: 'resume' });
}
export function speaks(who: 'speech_started' | 'speech_stopped') {
	take({ kind: who, of: 1 });
}
export function modelSpeaks() {
	take({ kind: 'audio', of: 1, pcm: 'AA' });
}
export function burst() {
	take({ kind: 'burst', of: 1, pcm: new Uint8Array(0) });
}
/** What the burst of a pause was: another word, the name alone, or the name and more. */
export function burstWas(pause: Pause, trailing: null | '' | 'go') {
	if (checks[pause] === 'none') return;
	checks = { ...checks, [pause]: 'none' };
	hears(pause, trailing);
}
export function earHears(trailing: '' | 'go') {
	if (ear > 0) hears(ear, trailing);
}
const hears = (pause: number, trailing: null | '' | 'go') => {
	const due = call.kind === 'live' && isPaused(call.mic) && call.pauses === pause;
	called = 'nothing';
	take({ kind: 'heard', of: 1, pause, trailing });
	const should =
		!due || trailing === null ? 'nothing' : trailing === '' ? 'greeted later' : 'passed on';
	if (called !== should) wrong = 'woken';
	called = 'nothing';
};
export function greetingRunsOut() {
	if (timer === 'none') return;
	timer = 'none';
	take({ kind: 'greeting_due', of: 1 });
}

export function theNameEndsThePauseItWasCalledInAndNoOther() {
	return wrong !== 'woken';
}

export function theEarIsOpenForAsLongAsACallPauses() {
	return (
		wrong !== 'twice' &&
		call.kind === 'live' &&
		ear === (isPaused(call.mic) ? call.pauses : 0) &&
		(call.mic === 'checking') ===
			(isPaused(call.mic) && checks[call.pauses === 1 ? 1 : 2] === 'checking')
	);
}

export function aGreetingIsOwedWhileItsTimerRunsAndNeverInAPause() {
	return (
		wrong !== 'over speech' &&
		call.kind === 'live' &&
		(call.greeting === 'due') === (timer === 'running') &&
		(call.greeting === 'none' || !isPaused(call.mic))
	);
}

/** A pause is no hang-up: a person who comes back is heard, whatever was heard meanwhile. */
export function aPausedCallIsStillOnAndCanGoOn() {
	if (call.kind !== 'live' || !isPaused(call.mic)) return call.kind === 'live';
	const on = stepCall(call, { kind: 'resume' }).call;
	return on.kind === 'live' && on.mic === 'open' && call.turn === 'listening';
}
