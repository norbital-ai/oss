// What a burst's triage asks System 1 and reads from its answer: whether the text has ended and how long to hold it, for
// the in-app throttle (`agent/throttle.ts`) and channel triage (`conversations/triage.ts`), whose files it prepares.
import { Effect, Option } from 'effect';
import type { DecisionRequest } from '@norbital-ai/host-api';
import { triageAttachments } from '../agent/attachments.ts';
import type { FileRef } from '../agent/schema.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import { ask, type decisionEvent } from '../decision.ts';
import type { Ai, Files, Images, Logs } from '../ports.ts';

type TriageDecision = Parameters<typeof decisionEvent>[2];

export const WINDOW_ROWS = 30;
/** Below this the decider is guessing: a guessed hold is only delay, and a guessed filter leaves a person unanswered. */
const SURE_PROBABILITY = 0.7;

const COMPLETENESS = {
	complete: 'it can be acted on as sent: a question, request or statement, however short or casual',
	partial:
		'it is visibly unfinished: it stops mid-sentence, ends on a connective or a colon, or announces a next part that has not arrived'
} as const;

/** The score's levels: one per second of hold, so its continuous `score` is the hold in seconds. */
export const holdLevels = (maxMs: number): readonly string[] =>
	Array.from({ length: maxMs / 1000 + 1 }, (_, i) => `${i} s`);

export const completenessQuestions = (
	levels: readonly string[]
): Pick<DecisionRequest['questions'], 'text' | 'hold'> => ({
	text: {
		type: 'choice',
		instructions:
			'Read the pending messages as one text, in order, after the earlier ones: has it ended?',
		criteria: COMPLETENESS
	},
	hold: {
		type: 'score',
		instructions: 'If it is partial, how many seconds until its next part is likely to arrive?',
		criteria: levels
	}
});

type TriageAttachmentRow = {
	readonly id: string;
	readonly files: readonly (typeof FileRef.Type)[];
};

/**
 * Prepares attachments for a triage batch under a 4-second budget and returns a per-row lookup
 * (falling back to unread metadata if preparation timed out or failed) plus flattened image parts.
 */
export const prepareTriageAttachments = Effect.fn('Triage.prepareAttachments')(function* (
	db: TenantDbShape,
	media: {
		readonly files: Files['Service'];
		readonly images: Images['Service'];
		readonly logs: Logs['Service'];
	},
	rows: readonly TriageAttachmentRow[],
	ctx: { readonly now: string; readonly conversation: string }
) {
	const prepared = yield* triageAttachments(
		db,
		media,
		rows.map((r) => ({ id: r.id, files: r.files })),
		ctx
	).pipe(
		Effect.timeoutOption('4 seconds'),
		Effect.map((result) => (Option.isSome(result) ? result.value : undefined)),
		Effect.tapCause(Effect.logWarning),
		Effect.catch(() => Effect.succeed(undefined))
	);
	const attachmentState = (r: TriageAttachmentRow) =>
		prepared?.get(r.id) ?? {
			attachments: r.files.map((f) => ({
				name: f.name ?? 'file',
				mime: f.mime ?? '',
				unread: true
			})),
			parts: [],
			unread: r.files.length > 0
		};
	const imageParts = rows.flatMap((r) => attachmentState(r).parts);
	return { attachmentState, imageParts };
});

/** Runs a System 1 triage decision, normalizing Unavailable and FacilityFailure into `TriageDecision`. */
export const askTriage = (ai: Ai['Service'], req: DecisionRequest): Effect.Effect<TriageDecision> =>
	ask(ai, req).pipe(
		Effect.catch((error) =>
			Effect.succeed(
				error._tag === 'Unavailable'
					? { kind: 'unavailable' as const, facility: error.facility, reason: error.reason }
					: {
							kind: error.kind,
							message: error.message,
							...(error.status === undefined ? {} : { status: error.status })
						}
			)
		)
	);

/** Whether System 1 answered `question` with `choice` and is sure of it; a failed decision is sure of nothing. */
export const surely = (
	d: TriageDecision,
	bad: boolean,
	question: string,
	choice: string
): boolean => {
	const answer = !bad && 'answers' in d ? d.answers[question] : undefined;
	return (
		answer?.type === 'choice' &&
		answer.choice === choice &&
		(answer.probabilities[choice] ?? 0) >= SURE_PROBABILITY
	);
};

/** Whether System 1 judged the pending burst visibly unfinished with sufficient confidence. */
export const isPartialDecision = (d: TriageDecision, bad: boolean): boolean =>
	surely(d, bad, 'text', 'partial');

/** Clamped hold duration in seconds (at least 1 s, at most `maxMs / 1000`). */
export const holdSeconds = (d: TriageDecision, bad: boolean, maxMs: number): number => {
	const score = !bad && 'answers' in d ? d.answers['hold'] : undefined;
	return Math.min(maxMs / 1000, Math.max(1, score?.type === 'score' ? score.score : 1));
};
