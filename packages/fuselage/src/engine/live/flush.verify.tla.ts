// Direct-import formal verification of production `flush.kernel.ts` `planFlush`: a flush's work follows answers, not
// listeners. Proves, for one to three listeners of each answer: an answer is told once; a read is read again once, and
// a row once by its key, so the reads a flush runs do not grow with the listeners; an answer the batch leaves as it
// was enters the plan nowhere; and each view of an answer the batch changes, and each view holding none yet, is served
// once. Bounds: two reads; the first holds two distinct answers and may hold a view with none; each answer is told
// nothing, a read of the whole, a patch, or a patch that reads a row again (one row all three name).
import { planFlush, type Told } from './flush.kernel.ts';

/** What the batch tells an answer: nothing, a read of the whole, a patch by its images, a patch that reads a row again. */
type How = 'nothing' | 'reread' | 'patch' | 'fetch';

/** The answer most views of the first read hold. */
let first: How = 'nothing';
/** A second answer one more of its views holds. */
let second: How = 'nothing';
/** The second read's answer. */
let other: How = 'nothing';
/** Whether a view of the first read holds no answer yet. */
let fresh = false;

export function tells(answer: 'first' | 'second' | 'other', how: How) {
	if (answer === 'first') first = how;
	else if (answer === 'second') second = how;
	else other = how;
}
export function registers(waiting: boolean) {
	fresh = waiting;
}

type Read = 'one' | 'two';
type Answer = 'a1' | 'a2' | 'b1';
const howOf = (answer: Answer): How => (answer === 'a1' ? first : answer === 'a2' ? second : other);
/** The rows a patch of each answer reads again: one the first read's two answers and the second read's all name. */
const ROWS: { readonly [A in Answer]: readonly string[] } = {
	a1: ['row'],
	a2: ['row', 'row2'],
	b1: ['row']
};
const views = (answer: Answer, listeners: number): ReadonlySet<string> =>
	new Set(
		answer === 'a2' ? ['a2:1'] : Array.from({ length: listeners }, (_, i) => `${answer}:${i + 1}`)
	);
/** One flush over both reads, `listeners` views on each answer but the second: its plan, and how often each was told. */
const flushed = (listeners: number) => {
	const told = new Map<Answer, number>();
	const plan = planFlush<Read, Answer, string, string, Told<string>>(['one', 'two'], {
		answers: (read) =>
			(read === 'one' ? (['a1', 'a2'] as const) : (['b1'] as const)).map(
				(answer) => [answer, views(answer, listeners)] as const
			),
		unanswered: (read) => (read === 'one' && fresh ? ['new'] : []),
		tell: (_, answer) => {
			told.set(answer, (told.get(answer) ?? 0) + 1);
			const how = howOf(answer);
			return how === 'nothing'
				? { _tag: 'Nothing' }
				: how === 'reread'
					? { _tag: 'Reread' }
					: { _tag: 'Patch', fetch: how === 'fetch' ? ROWS[answer] : [] };
		},
		key: (row) => row
	});
	return { plan, told };
};
const ANSWERS: readonly Answer[] = ['a1', 'a2', 'b1'];
const LISTENERS = [1, 2, 3] as const;
/** How often a plan serves a view: in a patch of the answer it holds, or in a read of the whole. */
const served = (plan: ReturnType<typeof flushed>['plan'], view: string): number =>
	plan.patches.filter(({ views: holding }) => holding.has(view)).length +
	plan.rereads.reduce((sum, { views: taking }) => sum + taking.filter((v) => v === view).length, 0);

/** One resolve: an answer is told once, however many views hold it. */
export function anAnswerIsToldOnce() {
	return LISTENERS.every((listeners) => {
		const { told } = flushed(listeners);
		return ANSWERS.every((answer) => told.get(answer) === 1);
	});
}

/** A read is read again once and a row once by its key: the reads a flush runs are those one listener would cost. */
export function readsFollowAnswersNotListeners() {
	const rows = new Set(
		ANSWERS.flatMap((answer) => (howOf(answer) === 'fetch' ? ROWS[answer] : []))
	);
	const whole =
		Number(first === 'reread' || second === 'reread' || fresh) + Number(other === 'reread');
	return LISTENERS.every((listeners) => {
		const { plan } = flushed(listeners);
		return (
			plan.rereads.length === whole &&
			new Set(plan.rereads.map(({ read }) => read)).size === whole &&
			plan.fetches.size === rows.size &&
			[...rows].every((row) => plan.fetches.has(row))
		);
	});
}

/** A row is read again under the first read that asks for it, and the plan names each answer's own read and views. */
export function aRowIsReadUnderTheFirstReadThatAsksForIt() {
	const { plan } = flushed(2);
	const asks = (answer: Answer, row: string) =>
		howOf(answer) === 'fetch' && ROWS[answer].includes(row);
	return (
		[...plan.fetches].every(
			([key, { want, read }]) =>
				want === key && read === (asks('a1', key) || asks('a2', key) ? 'one' : 'two')
		) &&
		plan.patches.every(
			({ read, answer, views: holding, told }) =>
				read === (answer === 'b1' ? 'two' : 'one') &&
				[...holding].join() === [...views(answer, 2)].join() &&
				told.fetch.join() === (howOf(answer) === 'fetch' ? ROWS[answer].join() : '')
		)
	);
}

/** An answer the batch leaves as it was enters the plan nowhere: none of its views is served. */
export function anAnswerLeftAloneCostsItsViewsNothing() {
	return LISTENERS.every((listeners) => {
		const { plan } = flushed(listeners);
		return ANSWERS.every(
			(answer) =>
				howOf(answer) !== 'nothing' ||
				(plan.patches.every((patch) => patch.answer !== answer) &&
					[...views(answer, listeners)].every((view) => served(plan, view) === 0))
		);
	});
}

/** Each view of an answer the batch changes is served once, by its patch or by its read's whole; so is one holding none. */
export function eachViewOfAChangedAnswerIsServedOnce() {
	return LISTENERS.every((listeners) => {
		const { plan } = flushed(listeners);
		return (
			served(plan, 'new') === Number(fresh) &&
			ANSWERS.every((answer) => {
				const how = howOf(answer);
				return (
					how === 'nothing' ||
					([...views(answer, listeners)].every((view) => served(plan, view) === 1) &&
						plan.patches.filter((patch) => patch.answer === answer).length ===
							Number(how !== 'reread'))
				);
			})
		);
	});
}
