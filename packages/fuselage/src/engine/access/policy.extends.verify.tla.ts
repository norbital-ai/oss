// Direct-import formal verification of production `policy.kernel.ts`: what a policy that `extends` others may write.
// A writer, the two policies it extends and one it does not, each reading the model by any of its queries: every row a
// write reaches is held against what the writer holds, its own and inherited, and against what it reached alone.
import { writePredicates, writeReach } from './policy.kernel.ts';
import type { Arm, Authority } from '../contracts.ts';
import type { Pred } from '@norbital-ai/store';

/** What one policy reads of the model: its `default` query, the public card of it, or the card only lent to it. */
type Reads = 'nothing' | 'default' | 'card' | 'both' | 'a lent card';
type Name = 'writer' | 'first' | 'second' | 'stranger';
type Query = 'default' | 'card';

const NAMES: readonly Name[] = ['writer', 'first', 'second', 'stranger'];
const EXTENDED: readonly Name[] = ['first', 'second'];
const QUERIES: readonly Query[] = ['default', 'card'];

let held: Readonly<Record<Name, Reads>> = {
	writer: 'nothing',
	first: 'nothing',
	second: 'nothing',
	stranger: 'nothing'
};

const shows = (name: Name, query: Query): boolean => held[name] === query || held[name] === 'both';
const rows = (name: Name, query: Query): Pred => ({
	t: 'cmp',
	field: 'set',
	op: 'eq',
	arg: { _tag: 'Lit', value: `${query} of ${name}` }
});
const armsOf = (query: Query): readonly Arm[] =>
	NAMES.flatMap((policy): readonly Arm[] => {
		if (shows(policy, query)) return [{ policy, where: rows(policy, query) }];
		return query === 'card' && held[policy] === 'a lent card'
			? [{ policy, where: rows(policy, query), lent: true }]
			: [];
	});

/** The rows an update reaches whose grants are the writer's, `inherits` what it extends. */
const reached = (writers: Authority['models'][string]['update']): readonly string[] => {
	const authority: Authority = {
		key: 'k',
		actor: {
			kind: 'member',
			id: 'u1',
			email: null,
			phone: null,
			external: false,
			party: null,
			teams: [],
			team_path: [],
			admin: false
		},
		admin: false,
		policies: ['writer'],
		models: {
			order: {
				read: { card: { order: armsOf('card') }, default: { order: armsOf('default') } },
				create: [],
				update: writers,
				delete: [],
				erase: [],
				moves: {}
			}
		},
		automations: [],
		capabilities: { apps: [], syncs: [], tools: [], personal_connections: [] },
		limits: [],
		teamTree: []
	};
	return (writePredicates(authority, 'order', 'update') ?? ['unscoped']).map((pred) =>
		typeof pred !== 'string' && pred.t === 'cmp' && pred.arg._tag === 'Lit'
			? String(pred.arg.value)
			: 'unscoped'
	);
};
const WRITER = { policy: 'writer', columns: { order: ['note'] }, check: false };
const extending = () => reached([{ ...WRITER, inherits: EXTENDED }]);

export function hold(writer: Reads, first: Reads, second: Reads, stranger: 'nothing' | 'both') {
	held = { writer, first, second, stranger };
}

/** Every row the writer's `default` shows it, its own or inherited. */
export function aWriteReachesWhatDefaultShows() {
	const rowsReached = extending();
	return (['writer', ...EXTENDED] as const).every(
		(name) => rowsReached.includes(`default of ${name}`) === shows(name, 'default')
	);
}

/** A card beside `default` widens nothing: the writer's own counts where it has no `default`, an inherited one where nothing else does. */
export function aCardCountsOnlyWhereNothingWiderDoes() {
	const rowsReached = extending(),
		other =
			QUERIES.some((query) => shows('writer', query)) ||
			EXTENDED.some((name) => shows(name, 'default'));
	return (
		rowsReached.includes('card of writer') === (held.writer === 'card') &&
		EXTENDED.every(
			(name) => rowsReached.includes(`card of ${name}`) === (held[name] === 'card' && !other)
		)
	);
}

/** Never the rows of a policy it does not extend, nor one scope twice, also where a policy it extends writes too. */
export function aWriteReachesNobodyElsesRowsAndNoneTwice() {
	const both = reached([
		{ ...WRITER, inherits: EXTENDED },
		{ ...WRITER, policy: 'first' }
	]);
	return [extending(), both].every(
		(rowsReached) =>
			new Set(rowsReached).size === rowsReached.length &&
			rowsReached.every((row) => row !== 'unscoped' && !row.endsWith('stranger'))
	);
}

/** To extend a policy takes no row from what the writer changes alone, and a writer that reads nothing gains what it inherits. */
export function extendingOnlyAdds() {
	const rowsReached = extending(),
		blind = [...EXTENDED, 'writer' as const].every((name) =>
			QUERIES.every((query) => !shows(name, query))
		);
	return (
		reached([WRITER]).every((row) => rowsReached.includes(row)) &&
		(rowsReached.length === 0) === blind
	);
}

/** `fuselage check` asks of the declared scopes, where nothing is lent, and hears what the engine does of its arms. */
export function theCheckHearsTheSame() {
	const declared = QUERIES.flatMap((query) =>
		NAMES.flatMap((policy) => (shows(policy, query) ? [{ policy, query }] : []))
	);
	const told = writeReach(declared, [{ policy: 'writer', inherits: EXTENDED }]).map(
			({ policy, query }) => `${query} of ${policy}`
		),
		rowsReached = extending();
	return told.length === rowsReached.length && told.every((row) => rowsReached.includes(row));
}
