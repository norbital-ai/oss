// Direct-import formal verification of production `turn-machine.kernel.ts`: where a turn stands.
// The real class lives through every order of four events: the model starts and stops writing, answers, is cut short,
// asks the person, replies, and the turn ends. Each time it is held against the phase the rules written here give.
// As `turn-step.ts` has it, a model that writes stops before the turn goes on; only a turn that broke replies over it.
// Proves:
// 1. A reply its provider cut is continued by the next model call and by any after a failed one, until the model answers.
// 2. A step asks the person once: the first question stands, and the second is refused.
// 3. The turn's last word is its reply while nothing was written after it, and it outlives the end of the turn.
// 4. A turn worked exactly when it took a step or has a reply.
import type { AgentQuestion } from '../../protocol/schema.ts';
import type { MessageRow } from './schema.ts';
import { TurnState, type Streamer, type TurnCut } from './turn-machine.kernel.ts';

type Event = 'write' | 'stop writing' | 'answered' | 'cut short' | 'ask' | 'replied' | 'end';

const STREAMER: Streamer = {
	delta: () => undefined,
	reasoning: () => undefined,
	end: () => {
		throw new Error('unused');
	}
};
const rowOf = (id: string): MessageRow => ({
	id,
	conversation: 'c',
	seq: 1,
	role: 'assistant',
	content: null,
	text: id,
	state: null,
	mode: null,
	as: null,
	author: null,
	meta: null,
	supersedes: null,
	turn: 't'
});
const cutOf = (note: string): TurnCut => ({
	row: rowOf(note),
	note,
	text: '',
	reasoning: '',
	segments: []
});
const questionOf = (question: string): AgentQuestion => ({
	question,
	items: [{ prompt: question, kind: 'text' }]
});

let history: readonly Event[] = [];
/** Where the turn stands by the rules: the cut reply it goes on with, the question it asks, its last word. */
let tag: 'Open' | 'Writing' | 'Cut' | 'Asking' | 'Replied' | 'Ended' = 'Open';
let cut = 'none';
let question = 'none';
let reply = 'none';
/** Whether the last event was a question, and whether the step took it. */
let asked: 'not asked' | 'taken' | 'refused' = 'not asked';

const happens = (event: Event) => {
	history = [...history, event];
	asked = 'not asked';
};
const goesOn = () => history.length < 4 && tag !== 'Ended';
const steps = () => goesOn() && tag !== 'Writing';

export function write() {
	if (!steps()) return;
	happens('write');
	tag = 'Writing';
	question = 'none';
	reply = 'none';
}

/** The request failed, or its answer is not kept yet. */
export function stopsWriting() {
	if (!goesOn() || tag !== 'Writing') return;
	happens('stop writing');
	tag = cut === 'none' ? 'Open' : 'Cut';
}

export function answers() {
	if (!steps()) return;
	happens('answered');
	tag = 'Open';
	cut = 'none';
	question = 'none';
	reply = 'none';
}

export function isCutShort() {
	if (!steps()) return;
	happens('cut short');
	tag = 'Cut';
	cut = `cut ${history.length}`;
	question = 'none';
	reply = 'none';
}

export function asks() {
	if (!steps()) return;
	happens('ask');
	asked = tag === 'Asking' ? 'refused' : 'taken';
	if (tag === 'Asking') return;
	tag = 'Asking';
	question = `question ${history.length}`;
	cut = 'none';
	reply = 'none';
}

export function replies() {
	if (!goesOn()) return;
	happens('replied');
	tag = 'Replied';
	reply = `reply ${history.length}`;
	cut = 'none';
	question = 'none';
}

/** A turn may be ended twice: one that lost its conversation has nothing left to settle. */
export function ends() {
	if (history.length === 4) return;
	happens('end');
	tag = 'Ended';
	cut = 'none';
	question = 'none';
}

const lived = () => {
	const state = new TurnState();
	let took: typeof asked = 'not asked';
	history.forEach((event, at) => {
		took = 'not asked';
		if (event === 'write') state.write(STREAMER);
		else if (event === 'stop writing') state.stopWriting();
		else if (event === 'answered') state.answered(7);
		else if (event === 'cut short') state.cutShort(cutOf(`cut ${at + 1}`));
		else if (event === 'replied') state.replied(rowOf(`reply ${at + 1}`));
		else if (event === 'end') state.end();
		else took = state.ask(questionOf(`question ${at + 1}`)) ? 'taken' : 'refused';
	});
	return { state, took };
};

export function aTurnStandsWhereItsEventsLeftIt() {
	const { phase } = lived().state;
	return phase._tag === tag && (phase._tag !== 'Writing' || phase.streamer === STREAMER);
}

/** `cut` is what the next model call continues; while the model writes, the phase keeps it for a call that fails. */
export function aCutReplyIsContinuedUntilTheModelAnswers() {
	const { state } = lived();
	const held = state.phase._tag === 'Writing' ? state.phase.cut : state.cut;
	return (
		(held?.note ?? 'none') === cut && (tag === 'Cut' ? state.cut !== null : state.cut === null)
	);
}

export function aStepAsksThePersonOnce() {
	const { state, took } = lived();
	const { phase } = state;
	return (
		took === asked && (phase._tag === 'Asking' ? phase.question.question : 'none') === question
	);
}

export function theLastWordOutlivesTheTurnsEnd() {
	return (lived().state.reply?.id ?? 'none') === reply;
}

/** A turn that heard nothing has no end to report. */
export function aTurnWorkedWhenItTookAStepOrReplied() {
	const { state } = lived();
	return [0, 1, 2].every((steps) => {
		state.steps = steps;
		return state.worked === (steps >= 1 || reply !== 'none');
	});
}
