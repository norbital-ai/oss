// Direct-import formal verification of production `voice.kernel.ts`: when a person hears the news of their tasks.
// News comes whenever it likes: while the model or the person speaks, and in a pause, which ends by a button, by the name
// called, or by holding to talk. A model is told by notes, or by answers to its tool calls, and replies to what it is
// told. `waits` and `told` are the news the page keeps back and has told, as `voice.svelte.ts` does what it is told.
// Proves:
// 1. News is told once, the oldest first, and none is lost while the call is on.
// 2. None is told in a pause, where nobody hears it, nor by a note while someone speaks.
// 3. Once a pause is over, news waits for nothing but the end of a turn or the reply that is on its way.
// 4. What a call that ends kept back is not told.
import {
	answerTime,
	isPaused,
	noteTime,
	stepCall,
	type Call,
	type CallEvent,
	type CallTodo,
	type VoiceModelMode,
	type VoiceTurnMode
} from './voice.kernel.ts';

/** The news that comes in a call, and the pauses it has. */
const NEWS = 2,
	PAUSES = 2;

let call: Call = { kind: 'connecting', nth: 1, model: 'google/gemini-4-live', turn_mode: 'auto' };
let came = 0;
let waits: readonly number[] = [];
let told: readonly number[] = [];
/** Whether the model is to say something: it was told something, or the person's turn ended. */
let reply: 'none' | 'on its way' = 'none';
let wrong: 'nothing' | 'in a pause' | 'over speech' = 'nothing';

const tellNews = () => {
	if (waits.length === 0) return;
	if (call.kind !== 'live' || isPaused(call.mic)) wrong = 'in a pause';
	else if (call.mode === 'async' && call.turn !== 'listening') wrong = 'over speech';
	told = [...told, ...waits];
	waits = [];
	reply = 'on its way';
};
const does = (todo: CallTodo) => {
	switch (todo.do) {
		case 'flush_news':
			return tellNews();
		case 'forget_work':
			waits = [];
			return;
		case 'note':
		case 'greet':
		case 'end_turn':
			reply = 'on its way';
	}
};
const take = (event: CallEvent) => {
	const next = stepCall(call, event);
	call = next.call;
	next.todo.forEach(does);
};

export function lineOpens(mode: VoiceModelMode, turn_mode: VoiceTurnMode) {
	if (call.kind !== 'connecting') return;
	take({ kind: 'choose_turns', turn_mode });
	take({ kind: 'ready', of: 1, session: 's', model: call.model, mode });
	take({ kind: 'session_ready', of: 1 });
}
export function newsComes() {
	if (call.kind !== 'live' || came === NEWS) return;
	const when = call.mode === 'duplex' ? answerTime(call) : noteTime(call);
	came += 1;
	if (when === 'never') return;
	waits = [...waits, came];
	if (when === 'now') tellNews();
}
export function pause() {
	if (call.kind === 'live' && call.pauses < PAUSES) take({ kind: 'pause' });
}
export function press(key: 'resume' | 'mute' | 'hold') {
	// outside a pause the microphone's own button is another story (`voice.verify.tla.ts`)
	if (key === 'mute' && (call.kind !== 'live' || !isPaused(call.mic))) return;
	take({ kind: key });
}
export function letsGo() {
	take({ kind: 'release' });
}
export function callsName(trailing: '' | 'go') {
	if (call.kind === 'live') take({ kind: 'heard', of: 1, pause: call.pauses, trailing });
}
export function greetingRunsOut() {
	take({ kind: 'greeting_due', of: 1 });
}
export function personSpeaks() {
	if (call.turn_mode === 'auto') take({ kind: 'speech_started', of: 1 });
}
export function personStops() {
	if (call.kind !== 'live' || call.turn !== 'user_speaking' || call.mic === 'held') return;
	take({ kind: 'speech_stopped', of: 1 });
	reply = 'on its way';
}
export function modelSpeaks() {
	if (reply === 'on its way') take({ kind: 'audio', of: 1, pcm: 'AA' });
}
export function modelIsDone() {
	if (reply === 'none') return;
	reply = 'none';
	take({ kind: 'response_done', of: 1 });
}
export function callEnds(how: 'hang_up' | 'ended') {
	if (call.kind !== 'live') return;
	take(how === 'hang_up' ? { kind: how } : { kind: how, of: 1, message: 'limit' });
}

const isInOrder = (news: readonly number[]) => news.every((one, at) => one === at + 1);
export function newsIsToldOnceTheOldestFirst() {
	return isInOrder(told) && (call.kind !== 'live' || isInOrder([...told, ...waits]));
}
export function noneIsLostWhileTheCallIsOn() {
	return call.kind !== 'live' || told.length + waits.length === came;
}
export function noneIsToldInAPauseNorByANoteOverSpeech() {
	return wrong === 'nothing';
}
export function afterAPauseItWaitsForATurnOrAReplyAlone() {
	if (call.kind !== 'live' || isPaused(call.mic) || waits.length === 0) return true;
	return (
		call.mode === 'async' &&
		(call.turn !== 'listening' || call.greeting === 'due' || reply === 'on its way')
	);
}
export function aCallThatEndsTellsNothingMore() {
	return call.kind === 'live' || waits.length === 0;
}
