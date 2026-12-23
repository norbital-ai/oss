// A turn's model calls: each one logged and metered, the checkpoint that shortens its transcript, and the check of a
// finished plan. Every call opens with the step's own prefix, so the provider's cache serves it.
import { textOf, uuidv7, type AiRequest, type AiResponse } from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import { Cause, Clock, Effect, Exit, Schema } from 'effect';
import { modelCall } from './ai.ts';
import { COMPACT_FORMAT, modelTranscript } from './context.ts';
import { j } from './json.ts';
import { AI_GAUGE_USD } from './limits.ts';
import { fit, memoryOf, sequenceRanges } from './request.ts';
import { Unusable, type MessageRow, type Plan } from './schema.ts';
import { systemRow } from './turn-io.ts';
import { Turn, type Step, type Streamer } from './turn-state.ts';

/**
 * Each provider call is one immutable `ai.call` observation: its call id (the metering key), model, tokens
 * and charge, `settlement: 'pending'` for the meter; a call reported without a charge or id is `attention`, never a guessed cost.
 */
const meter = Effect.fn('Agents.recordUsage')(function* (
	{ usage }: AiResponse,
	model: string,
	request: string
) {
	const { agent, state } = yield* Turn;
	const { cost, call } = usage,
		over = cost !== undefined && cost > AI_GAUGE_USD,
		incomplete = cost === undefined || call === undefined,
		cacheDrop = state.spend(usage);
	yield* agent.logs.write({
		severity: incomplete || over || cacheDrop ? 'warn' : 'info',
		event: 'ai.call',
		attributes: {
			category: 'chat',
			request,
			call: call ?? null,
			...(usage.provider === undefined ? {} : { provider: usage.provider }),
			model,
			input: usage.input,
			output: usage.output,
			cached: usage.cached ?? null,
			reasoning: usage.reasoning ?? null,
			prompt: usage.prompt ?? null,
			cost: cost ?? null,
			settlement: incomplete ? 'attention' : 'pending',
			...(over ? { gauge: AI_GAUGE_USD } : {}),
			...(cacheDrop ? { cacheDrop: true } : {}),
			...memoryOf()
		}
	});
});

/** One model call on the step's prefix, logged as it goes out and as it ends. */
export const observed = Effect.fn('Agents.model')(function* (
	operation: 'chat' | 'compact' | 'verify',
	step: Step,
	request: Omit<AiRequest, 'model' | 'purpose' | 'system' | 'tools'>,
	live?: Streamer
) {
	const { agent } = yield* Turn;
	const { conv, sender } = step,
		{ plan } = conv,
		id = uuidv7(),
		startedAt = yield* Clock.currentTimeMillis;
	const response = yield* modelCall(
		agent.config.ai,
		{ ...step.prefix, ...request },
		{
			wallMs: agent.config.wall_ms,
			onDelta: live?.delta,
			onReasoning: live?.reasoning,
			onRequest: (evidence) =>
				agent.logs.write({
					event: 'ai.request',
					attributes: {
						request: id,
						phase: 'prepared',
						operation,
						manifest: agent.manifestHash,
						evidence,
						context: {
							through: step.rows.at(-1)?.seq ?? 0,
							projected: sequenceRanges(step.shown.map((row) => row.seq)),
							plan:
								plan === null
									? null
									: {
											status: plan.status,
											checkpoint: plan.checkpoint,
											sha256: sha256_hex(JSON.stringify(plan))
										},
							senderHash:
								operation === 'chat' && 'envoy' in sender ? sha256_hex(sender.envoy.sender) : null
						}
					}
				})
		}
	).pipe(
		Effect.onExit((exit) =>
			Effect.gen(function* () {
				yield* agent.logs.write({
					event: 'ai.request.finished',
					attributes: {
						request: id,
						status: Exit.isSuccess(exit)
							? 'answered'
							: Cause.hasInterruptsOnly(exit.cause)
								? 'interrupted'
								: 'failed',
						finish: Exit.isSuccess(exit) ? exit.value.finish : null,
						milliseconds: (yield* Clock.currentTimeMillis) - startedAt,
						...memoryOf()
					}
				});
			})
		)
	);
	yield* meter(response, conv.model, id);
	return response;
});

/**
 * A checkpoint summary, the instruction appended to the transcript; one past the window (`overflowed`) is summarised
 * from its newest part. An empty summary is asked for once more; answers whether the checkpoint was written, and a
 * failed one is not tried again this turn. `/compact` keeps no input: it only asked for this.
 */
export const compact = Effect.fn('Agents.compact')(function* (
	step: Step,
	origin: 'manual' | 'automatic',
	overflowed: boolean = false
) {
	const { state } = yield* Turn;
	const { rows, conv } = step;
	state.compacting();
	const history = modelTranscript(rows, conv);
	const written = yield* Effect.gen(function* () {
		const response = yield* observed('compact', step, {
			messages: [
				...(overflowed ? fit(history, 240_000) : history),
				{ role: 'user', content: COMPACT_FORMAT }
			]
		});
		const summary = textOf(response.content);
		if (summary.trim() === '')
			return yield* new Unusable({ message: 'the compaction response was empty' });
		const waiting = rows.flatMap((row) =>
			row.state === 'queued' || row.state === 'pending' ? [row.id] : []
		);
		yield* systemRow(summary, {
			tag: 'compact',
			cutoff: rows.at(-1)?.seq ?? 0,
			keep: [...(origin === 'manual' ? [] : state.inputs), ...waiting],
			origin
		});
		return true;
	}).pipe(
		Effect.retry({ times: 1, while: (error) => error instanceof Unusable }),
		Effect.catchTag(['Unusable', 'FacilityFailure', 'Unavailable'], (error) =>
			Effect.as(Effect.logWarning(error), false)
		)
	);
	state.compacted(written);
	return written;
});

const Verdict = Schema.Struct({
	complete: Schema.Boolean,
	gaps: Schema.Array(Schema.String),
	summary: Schema.optionalKey(Schema.String)
});
/** An independent reading of the plan against the work. */
const verify = Effect.fn('Agents.verify')(function* (step: Step, plan: Plan) {
	const response = yield* observed('verify', step, {
		messages: [
			...modelTranscript(step.rows, step.conv),
			{
				role: 'user',
				content: [
					'Verify the plan below against the work above as an independent reviewer: completion claims are not evidence. Mark complete only when evidence shows every required outcome in the user request and plan was satisfied. A failed or untested required release or acceptance gate is a gap, even when the plan anticipated failure and the result was correctly reported. Do not relax the original requirement. List each unmet outcome in gaps. Answer JSON only, with no tool call: {"complete": boolean, "gaps": string[], "summary": string}.',
					`Plan revision ${plan.revision}:\n${plan.body}`
				].join('\n\n')
			}
		],
		output: { kind: 'json' }
	});
	if (response.finish === 'cut')
		return yield* new Unusable({ message: 'the verifier response was cut' });
	const read = typeof response.content === 'string' ? Schema.fromJsonString(Verdict) : Verdict;
	const verdict = yield* Schema.decodeUnknownEffect(read)(response.content).pipe(
		Effect.mapError((error) => new Unusable({ message: error.message }))
	);
	return { ...verdict, complete: verdict.complete && verdict.gaps.length === 0 };
});

/** The step's rows with its reply: the cut row it continued where that stands, else a new one at the end. */
const withReply = (rows: readonly MessageRow[], reply: MessageRow): readonly MessageRow[] => {
	const at = rows.findIndex((row) => row.id === reply.id);
	return at < 0 ? [...rows, reply] : rows.with(at, reply);
};
/**
 * Checks an executed plan once the turn replied (`row`). The first gap report is queued as input and allows one
 * correction; the plan is checked once more after it, and no further.
 */
export const verifyPlan = Effect.fn('Agents.verifyPlan')(function* (step: Step, row: MessageRow) {
	const { agent, id, state } = yield* Turn;
	const { conv, sender } = step,
		{ plan } = conv;
	if (state.mode !== 'agent' || plan?.status !== 'active' || plan.verdicts >= 2) return;
	const replied = {
		...step,
		rows: withReply(step.rows, row),
		shown: withReply(step.shown, row)
	};
	const verdict = yield* verify(replied, plan).pipe(
		Effect.catchTag(['Unusable', 'FacilityFailure', 'Unavailable'], (error) =>
			Effect.as(Effect.logWarning(error), null)
		)
	);
	const complete = verdict?.complete === true,
		gaps = verdict?.gaps ?? ['The verifier could not reach a verdict.'];
	yield* agent.store.setConv(
		id,
		'plan = $2::jsonb',
		j({
			...plan,
			status: complete ? 'verified' : 'active',
			verdicts: plan.verdicts + 1
		} satisfies Plan)
	);
	const text = [
		`Plan verification: ${complete ? 'complete' : 'incomplete'}.`,
		verdict?.summary ?? '',
		...gaps.map((gap) => `- ${gap}`)
	];
	yield* systemRow(
		text.filter((line) => line !== '').join('\n'),
		{ tag: 'verdict', complete, gaps },
		verdict !== null && !complete && plan.verdicts === 0
			? { state: 'queued', mode: 'agent', as: sender }
			: {}
	);
});
