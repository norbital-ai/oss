import { Option, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import type { LogRow } from '@norbital-ai/host-api';
import type { AgentRow } from '../../protocol/wire.ts';

/** One `decision.made` event's attributes as the decision matrix reads them (`decisionEvent`); a missing answer is a dash. */
const DecisionAnswer = Schema.Union([
	Schema.Struct({
		type: Schema.Literal('choice'),
		choice: Schema.String
	}),
	Schema.Struct({
		type: Schema.Literal('score'),
		score: Schema.Number,
		confidence: Schema.Number
	}),
	Schema.Struct({
		type: Schema.Literal('noul'),
		noul: Schema.Number
	})
]);
type DecisionAnswer = typeof DecisionAnswer.Type;
const Said = Schema.Struct({
	from: Schema.optionalKey(Schema.String),
	text: Schema.optionalKey(Schema.String)
});
const DecisionAttributes = Schema.Struct({
	use: Schema.optionalKey(Schema.String),
	action: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	questions: Schema.optionalKey(Schema.Array(Schema.String)),
	answers: Schema.optionalKey(Schema.Record(Schema.String, DecisionAnswer)),
	verdicts: Schema.optionalKey(Schema.Array(Schema.String)),
	state: Schema.optionalKey(
		Schema.Struct({
			directive: Schema.optionalKey(Schema.String),
			assistant: Schema.optionalKey(Schema.String),
			pending: Schema.optionalKey(
				Schema.Array(Schema.Struct({ ...Said.fields, id: Schema.optionalKey(Schema.String) }))
			),
			earlier: Schema.optionalKey(Schema.Array(Said))
		})
	)
});
type DecisionAttributes = typeof DecisionAttributes.Type;
const NO_DECISION: DecisionAttributes = {};
/** An event that is no decision the matrix can read shows as an empty one. */
export const decision_of = (a: Json): DecisionAttributes =>
	Option.getOrElse(Schema.decodeUnknownOption(DecisionAttributes)(a), () => NO_DECISION);
export const answer_of = (a: DecisionAnswer | undefined): string => {
	if (a === undefined) return '—';
	switch (a.type) {
		case 'choice':
			return a.choice;
		case 'score':
			return `${a.score} (${a.confidence})`;
		case 'noul':
			return String(a.noul);
	}
};
export type Decided = { event: LogRow; d: DecisionAttributes };

/**
 * The transcript's messages as a decision sees them: a decision is logged when messages arrive, before they are consumed,
 * so a step, a reply or a streamed token leaves it as it was and rereads no log.
 */
export const messageFrame = (rows: readonly Pick<AgentRow, 'id' | 'role' | 'state'>[]): string => {
	const messages = rows.filter((row) => row.role === 'user'),
		last = messages.at(-1);
	return `${messages.length}:${last?.id}:${last?.state}`;
};
