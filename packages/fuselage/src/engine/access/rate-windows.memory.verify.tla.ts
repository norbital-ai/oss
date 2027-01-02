// Direct-import formal verification of production `rate-windows.kernel.ts`: what its memory keeps, told as stories.
// Each story is one process: what it loads, who asks when, and after each step the answer written here by hand.
// Proves:
// 1. Counts saved before a restart hold after it, never lower what was counted since, and loading stops when the memory
//    is full.
// 2. A full memory drops the windows that ended and nothing else if that makes room, else one bucket of the window that
//    ends soonest for each new one. A minute that starts with a day ends by itself, loaded or counted here.
// 3. It holds 50,000 buckets unless told otherwise, and two people share none, however alike their names.
import { RateWindows, type Charge, type OpenWindowRow } from './rate-windows.kernel.ts';

type Step =
	| { readonly load: readonly OpenWindowRow[]; readonly at: number; readonly size: number }
	| {
			readonly ask: readonly Charge[];
			readonly at: number;
			/** `in`, or the seconds to wait. */
			readonly says: 'in' | number;
			readonly size: number;
	  };
type Story = {
	/** How many buckets it may hold; left out, what a workspace's memory holds. */
	readonly max?: number;
	readonly steps: readonly Step[];
};

const MINUTE = 60_000;
const DAY = 86_400_000;
const minutely = (bucket: string, limit = 1): Charge => ({
	rule: 'act',
	bucket,
	limit,
	windowMs: MINUTE
});
const daily = (bucket: string): Charge => ({ rule: 'start', bucket, limit: 1, windowMs: DAY });
const saved = (bucket: string, n: number): OpenWindowRow => ({
	rule: 'act',
	bucket,
	end: MINUTE,
	n
});

/** Saved counts of as many buckets, each named by one character: a longer name takes the checker as much longer. */
const savedOf = (count: number): readonly OpenWindowRow[] => {
	const rows: OpenWindowRow[] = [];
	for (let at = 0; at < count; at++)
		rows.push({ rule: '', bucket: String.fromCharCode(at), end: MINUTE, n: 1 });
	return rows;
};

const STORIES = {
	'a limit of none lets nobody in': {
		max: 10,
		steps: [{ ask: [minutely('a', 0)], at: 0, says: 60, size: 1 }]
	},
	'nothing charged is let in': { max: 10, steps: [{ ask: [], at: 0, says: 'in', size: 0 }] },
	'a request counts in every bucket, refused or not': {
		max: 10,
		steps: [
			{ ask: [minutely('a'), minutely('all', 2)], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('a'), minutely('all', 2)], at: 0, says: 60, size: 2 },
			{ ask: [minutely('b'), minutely('all', 2)], at: 0, says: 60, size: 3 }
		]
	},
	'one bucket under two rules is two': {
		max: 10,
		steps: [
			{ ask: [minutely('a')], at: 0, says: 'in', size: 1 },
			{ ask: [{ ...minutely('a'), rule: 'read' }], at: 0, says: 'in', size: 2 },
			// one letter apart, and the same letters parted elsewhere
			{ ask: [{ ...minutely('a'), rule: 'oct' }], at: 0, says: 'in', size: 3 },
			{ ask: [{ ...minutely('ta'), rule: 'ac' }], at: 0, says: 'in', size: 4 }
		]
	},
	'a restart keeps what was used': {
		max: 10,
		steps: [
			{ load: [saved('a', 2), saved('b', 3)], at: 0, size: 2 },
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('a', 3)], at: 0, says: 60, size: 2 },
			{ ask: [minutely('b', 3)], at: 0, says: 60, size: 2 }
		]
	},
	'a count saved late does not lower the one in memory': {
		max: 10,
		steps: [
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 1 },
			{ load: [saved('a', 1)], at: 0, size: 1 },
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('a', 3)], at: 0, says: 60, size: 1 }
		]
	},
	'a higher saved count takes the place of the one in memory': {
		max: 10,
		steps: [
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 1 },
			{ load: [saved('a', 2)], at: 0, size: 1 },
			{ ask: [minutely('a', 3)], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('a', 3)], at: 0, says: 60, size: 1 }
		]
	},
	'loading stops when the memory is full': {
		max: 2,
		steps: [
			{ load: [saved('a', 1), saved('b', 1), saved('c', 1)], at: 0, size: 2 },
			{ ask: [minutely('a')], at: 0, says: 60, size: 2 },
			{ ask: [minutely('b')], at: 0, says: 60, size: 2 },
			{ ask: [minutely('c')], at: 0, says: 'in', size: 2 }
		]
	},
	'a minute that ended leaves a full memory first': {
		max: 3,
		steps: [
			{ ask: [daily('d')], at: MINUTE, says: 'in', size: 1 },
			{ ask: [minutely('a')], at: 2 * MINUTE, says: 'in', size: 2 },
			{ ask: [minutely('b')], at: 2 * MINUTE, says: 'in', size: 3 },
			{ ask: [minutely('c')], at: 3 * MINUTE, says: 'in', size: 2 },
			{ ask: [daily('d')], at: 3 * MINUTE, says: 86_220, size: 2 }
		]
	},
	'a saved count equal to the one in memory leaves its window as long as it was': {
		max: 4,
		steps: [
			{ ask: [minutely('a')], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('b')], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('c')], at: 0, says: 'in', size: 3 },
			{ load: [saved('a', 1)], at: 0, size: 3 },
			{ ask: [minutely('d')], at: MINUTE, says: 'in', size: 4 },
			// all three of the first minute go, not only the oldest half
			{ ask: [minutely('e')], at: MINUTE, says: 'in', size: 2 }
		]
	},
	'a saved minute ends with its minute, and what is still open stays': {
		max: 3,
		steps: [
			{
				load: [{ rule: 'start', bucket: 'd', end: DAY, n: 1 }, saved('a', 1), saved('b', 1)],
				at: 0,
				size: 3
			},
			{ ask: [minutely('c')], at: MINUTE, says: 'in', size: 2 },
			{ ask: [daily('d')], at: MINUTE, says: 86_340, size: 2 }
		]
	},
	'one bucket leaves a memory full of open windows for each new one': {
		max: 4,
		steps: [
			{ ask: [minutely('a')], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('b')], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('c')], at: 0, says: 'in', size: 3 },
			{ ask: [minutely('d')], at: 0, says: 'in', size: 4 },
			{ ask: [minutely('e')], at: 0, says: 'in', size: 4 },
			{ ask: [minutely('b')], at: 0, says: 60, size: 4 },
			{ ask: [minutely('c')], at: 0, says: 60, size: 4 },
			{ ask: [minutely('d')], at: 0, says: 60, size: 4 },
			{ ask: [minutely('a')], at: 0, says: 'in', size: 4 }
		]
	},
	'a day outlasts a memory full of open minutes': {
		max: 3,
		steps: [
			{ ask: [daily('d')], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('a')], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('b')], at: 0, says: 'in', size: 3 },
			{ ask: [minutely('c')], at: 0, says: 'in', size: 3 },
			{ ask: [minutely('e')], at: 0, says: 'in', size: 3 },
			{ ask: [daily('d')], at: 0, says: 86_400, size: 3 }
		]
	},
	'a minute is not kept in a memory full of open days': {
		max: 2,
		steps: [
			{ ask: [daily('d')], at: 0, says: 'in', size: 1 },
			{ ask: [daily('e')], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('a')], at: 0, says: 'in', size: 2 },
			{ ask: [minutely('a')], at: 0, says: 'in', size: 2 },
			{ ask: [daily('d')], at: 0, says: 86_400, size: 2 },
			{ ask: [daily('e')], at: 0, says: 86_400, size: 2 }
		]
	},
	'a minute that starts with a day does not end the day': {
		max: 4,
		steps: [
			{ ask: [minutely('a')], at: 0, says: 'in', size: 1 },
			{ ask: [minutely('b')], at: 0, says: 'in', size: 2 },
			{ ask: [daily('d')], at: 0, says: 'in', size: 3 },
			{ ask: [minutely('c')], at: 0, says: 'in', size: 4 },
			// the minute ended for all three, though it started with the day
			{ ask: [minutely('e')], at: MINUTE, says: 'in', size: 2 },
			{ ask: [daily('d')], at: MINUTE, says: 86_340, size: 2 }
		]
	},
	'a workspace holds 50,000 buckets': {
		steps: [
			{
				load: savedOf(50_001),
				at: 0,
				size: 50_000
			},
			{ ask: [minutely('one more')], at: 0, says: 'in', size: 50_000 }
		]
	}
} satisfies Readonly<Record<string, Story>>;

/**
 * People whose names one part of a bucket's key does not tell apart, two by two: the first half of the hash gives both the
 * same number, or the second half does, or the 32 low bits of the key do. The rest of the key must.
 */
const ALIKE = {
	'in the first half': [
		['jqsojfhl', '1if9ke1ho'],
		['djbuftrd', '1q7m2wrff0'],
		['bgvrl8mx9', '24kbu6vi2x']
	],
	'in the second half': [
		['gj0ki4frd', 'p036l9vu4'],
		['k0vtfbt3o', '18rz9jr18d'],
		['xb4fmbi7x', '1b3l6c20nd']
	],
	'in the low bits': [
		['sqd435mx', '77d9s7odl'],
		['3jkzbc4', '9ajf1y3y4'],
		['25ve41w3ex', '29poyy3d1o'],
		['220kugf56x', '2ulaxr29u4'],
		['3av8zb4r0', '2wg96fg7wd'],
		['2078ycmsmc', '3jdp9tf6f0']
	],
	nowhere: [['a', 'b']]
} satisfies Readonly<Record<string, readonly (readonly [string, string])[]>>;

let story: keyof typeof STORIES = 'nothing charged is let in';
let alike: keyof typeof ALIKE = 'nowhere';

export function tell(next: keyof typeof STORIES) {
	story = next;
	alike = 'nowhere';
}
export function twoAsk(next: keyof typeof ALIKE) {
	alike = next;
	story = 'nothing charged is let in';
}

export function everyStepOfAStoryIsAnsweredAsWritten() {
	const { max, steps }: Story = STORIES[story];
	const windows = new RateWindows(max);
	return steps.every((step) => {
		if ('load' in step) {
			windows.load(step.load, step.at);
			return windows.size === step.size;
		}
		const verdict = windows.charge(step.ask, step.at);
		return (verdict.ok ? 'in' : verdict.retryAfter) === step.says && windows.size === step.size;
	});
}

export function noTwoPeopleShareALimit() {
	const pairs: readonly (readonly [string, string])[] = ALIKE[alike];
	return pairs.every(([one, other]) => {
		const windows = new RateWindows();
		const asks = (who: string) =>
			windows.charge([minutely(`${who}-9d1e-4f7a-8a43-5e2f1b7c9d08.example`)], 0).ok;
		return asks(one) && asks(other) && !asks(one) && !asks(other);
	});
}
