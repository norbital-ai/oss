// What a request needs, looked up before its first step. System 1 says in one short call which of the catalogue's models,
// settings and skills carrying it out takes, and one note then tells of each what the model would otherwise spend its
// first steps on (`briefing`). Where System 1 does not answer in time the turn goes on without the note, and the model
// looks things up itself.
import type { DecisionRequest, DecisionResult } from '@norbital-ai/host-api';
import { Effect, FiberSet } from 'effect';
import type { Json } from '../../decl/values.ts';
import { decide } from '../decision.ts';
import { Ai } from '../ports.ts';
import { messages, outputText } from './context.ts';
import { clip, type MessageRow } from './schema.ts';
import { AUTHORING_SKILLS } from './skills.ts';
import { MODEL, SETTINGS, SKILL } from './tools/facts.ts';
import type { Catalogue, CatalogueIndex } from './tools/types.ts';
import { systemRow } from './turn-io.ts';
import { Turn, type Served } from './turn-state.ts';

/** What the note tells by kind: how sure System 1 is of a name, how many at most, and what it is asked of each. */
const KINDS = [
	{
		kind: MODEL,
		sure: 0.3,
		most: 7,
		ask: (name: string) => `Will carrying out the request read or change records of ${name}?`
	},
	{
		kind: SETTINGS,
		sure: 0.6,
		most: 1,
		ask: (_: string, line: string) => `Will carrying out the request use this operation? ${line}`
	}
] as const;
/** The one question about skills, which is a choice with none among them: asked one by one, each seems to help a little. */
const PROTOCOL = 'protocol',
	NONE = 'none',
	NONE_FOR =
		'None: an ordinary look-up, count or total, a preference or workspace setting, an invitation, or a change of a record or two.';
/** Unless none is needed, the skills told are those at least this likely, and no more than so many: each is long. */
const PROTOCOLS = { sure: 0.06, most: 3 };
/** Whether the request writes: a model it names then tells its writes too. */
const CHANGES = 'changes';
/** How long the turn waits for System 1. */
const WAIT_MS = 3_000;
/** The messages before the request that say what it is about, and how much of each. */
const EARLIER = { rows: 4, chars: 400 };

const textOf = (content: Json): string =>
	outputText(
		typeof content === 'object' && content !== null && 'text' in content
			? (content['text'] ?? '')
			: content
	);
const saidIn = (rows: readonly MessageRow[], all: readonly MessageRow[]): readonly string[] =>
	messages(rows, all).flatMap(({ role, content }) => {
		const said = role === 'tool' ? '' : textOf(content);
		return said === '' ? [] : [`${role}: ${said}`];
	});

const nameOf = (key: string) => key.slice(key.indexOf(':') + 1);
const keysOf = (index: CatalogueIndex, kind: string) =>
	Object.keys(index).filter((key) => key.startsWith(kind));
const questionsOf = (index: CatalogueIndex): DecisionRequest['questions'] => ({
	...Object.fromEntries(
		KINDS.flatMap(({ kind, ask }) =>
			keysOf(index, kind).map(
				(key) => [key, { type: 'noul', instructions: ask(nameOf(key), index[key] ?? '') }] as const
			)
		)
	),
	[PROTOCOL]: {
		type: 'choice',
		instructions: 'Which protocol does carrying out the request call for?',
		criteria: {
			[NONE]: NONE_FOR,
			...Object.fromEntries(keysOf(index, SKILL).map((key) => [nameOf(key), index[key] ?? '']))
		}
	},
	[CHANGES]: {
		type: 'noul',
		instructions:
			'Does the request ask to add, change, send or remove anything, rather than only to be told something?'
	}
});

const oddsOf = ({ answers }: DecisionResult, key: string): number => {
	const answer = answers[key];
	return answer?.type === 'noul' ? answer.noul : 0;
};
/** The likeliest of `odds` first, those below `sure` and past `most` left out. */
const surest = (
	odds: readonly (readonly [key: string, odds: number])[],
	{ sure, most }: { readonly sure: number; readonly most: number }
) =>
	odds
		.filter(([, odd]) => odd >= sure)
		.toSorted((a, b) => b[1] - a[1])
		.slice(0, most)
		.map(([key]) => key);
/** The names System 1 says the request takes. */
const pickedOf = (decision: DecisionResult, index: CatalogueIndex): readonly string[] => {
	const named = KINDS.flatMap((one) =>
			surest(
				keysOf(index, one.kind).map((key) => [key, oddsOf(decision, key)] as const),
				one
			)
		),
		protocol = decision.answers[PROTOCOL];
	if (protocol?.type !== 'choice' || protocol.choice === NONE) return named;
	const skills = Object.entries(protocol.probabilities)
		.filter(([name]) => name !== NONE)
		.map(([name, odds]) => [`${SKILL}${name}`, odds] as const);
	return [...named, ...surest(skills, PROTOCOLS)];
};
/** What telling `key` tells: a model told for a question is told again, with its writes, for a change. */
const tells = (key: string, changes: boolean) =>
	changes && key.startsWith(MODEL) ? [key, `write:${key}`] : [key];

const HEADING = '[Looked up for this request]';
/** How one request reads these models, in their own names: the nearest pattern is the one a script copies. */
const howToRead = (keys: readonly string[]): readonly string[] => {
	const models = keys.filter((key) => key.startsWith(MODEL)).map(nameOf);
	return models.length === 0
		? []
		: [
				`const a = await tools.read({ request: { ${models.map((model) => `${model}: {…}`).join(', ')}, total: { model: "${models[0]}", aggregate: {…} } } }); a.${models[0]}.rows, a.total.count. An aggregate takes no fields or order_by; with by it answers a.total.rows, each { key: { <by> }, count, sum: { <field> } }, for the script to sort. A linked record's fields go in its join: customer: { fields: ["name"] }, never "customer.name".`
			];
};

/** The look-up note's row for the newest input, or none: nothing new to look up, or nothing it needs. */
export const lookUp = Effect.fn('Agents.lookUp')(function* (
	{ rows }: Served,
	shown: readonly MessageRow[],
	{ index, briefing, warm }: Catalogue
) {
	const { agent, state } = yield* Turn;
	const { ai } = agent.config,
		{ inputs } = state;
	if (state.mode === 'compact' || inputs === state.lookedUp.inputs) return [];
	state.lookedUp = { inputs };
	yield* FiberSet.run(agent.detached, warm.pipe(Effect.ignoreCause({ log: 'Warn' })));
	const [asked, before] = [
		shown.filter((row) => inputs.includes(row.id)),
		shown.filter((row) => !inputs.includes(row.id) && row.role !== 'system')
	];
	const request = saidIn(asked, rows).join('\n');
	if (ai === undefined || !Ai.hasSystem1(ai) || request === '') return [];
	const earlier = saidIn(before, rows)
		.slice(-EARLIER.rows)
		.map((said) => clip(said, EARLIER.chars));
	const said = { request, ...(earlier.length === 0 ? {} : { earlier }) };
	const models = keysOf(index, MODEL).map((key) => index[key] ?? '');
	const decision = yield* decide(
		{ ai, logs: agent.logs },
		'assistant',
		{ state: { ...said, models }, questions: questionsOf(index) },
		{ ms: WAIT_MS, logged: said }
	).pipe(
		Effect.tapError(Effect.logWarning),
		Effect.orElseSucceed(() => undefined)
	);
	if (decision === undefined) return [];
	const changes = oddsOf(decision, CHANGES) >= 0.5,
		told = new Set(shown.flatMap(({ meta }) => (meta?.tag === 'note' ? (meta.told ?? []) : []))),
		keys = pickedOf(decision, index).filter(
			(key) => !tells(key, changes).every((one) => told.has(one))
		);
	// building takes the thought the model gives it by itself, and so does going on with it; other work takes little
	if (![...told, ...keys].some((key) => key.startsWith(SKILL) && AUTHORING_SKILLS.has(nameOf(key))))
		state.lookedUp = { inputs, effort: 'low' };
	if (keys.length === 0) return [];
	return [
		yield* systemRow(
			[HEADING, ...howToRead(keys), ...(yield* briefing(keys, changes))].join('\n'),
			{
				tag: 'note',
				told: keys.flatMap((key) => tells(key, changes))
			}
		)
	];
});
