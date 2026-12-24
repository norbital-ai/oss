// A stored message as the panel shows it (`AgentRow`): the transcript read, its live patches and a restart's draft.
import { Option, Predicate, Schema, Struct } from 'effect';
import { storedInstant, STUDIO_ROLES } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { AgentRow } from '../../protocol/wire.ts';
import { given } from './json.ts';
import { ambient, authorOf, clip, FileRef, type MessageRow } from './schema.ts';
import { changesOf } from './source-changes.ts';

const StudioRole = Schema.Literals(STUDIO_ROLES);
const isStudio = Schema.is(StudioRole);
const isFileRef = Schema.is(FileRef);

/**
 * What the panel reads of a step's result: its `error`, the run a `wait` `settled`
 * (whose answer may be a file), an `act`'s write (`results` only in transcripts from the retired write list), a
 * `preview` URL and a held `approval`. A result of any other shape shows none of them.
 */
const Outcome = Schema.Struct({
	results: Schema.optionalKey(Schema.Array(Schema.Json)),
	error: Schema.optionalKey(Schema.Json),
	settled: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				result: Schema.optionalKey(Schema.Json),
				studio: Schema.optionalKey(StudioRole)
			})
		)
	),
	preview: Schema.optionalKey(Schema.String),
	approval: Schema.optionalKey(Schema.Struct({ id: Schema.String }))
});
const decodeOutcome = Schema.decodeUnknownOption(Outcome);
const outcomeOf = (result: unknown): typeof Outcome.Type =>
	Option.getOrElse(decodeOutcome(result), () => ({}));

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
/** The data a step answered: a script's answer comes as text, before its warnings and logs. */
const answerOf = (result: Json | undefined): Json | undefined =>
	typeof result === 'string'
		? Option.getOrUndefined(decodeJson(result.split(/\n\n(?:Warnings|Logs):\n/, 1)[0] ?? result))
		: result;

type ToolRow = Extract<MessageRow, { readonly role: 'tool' }>;
/** A tool row under the name the panel gives it, with what its result says. */
const stepOf = ({ content }: ToolRow) => {
	const result = content['approval_result'] ?? content.result;
	const answer = answerOf(result);
	return { ...content, ...content.display, result, answer, outcome: outcomeOf(answer) };
};
type Step = ReturnType<typeof stepOf>;

/** What a Studio result says it shows, for the panel's caption: these facts, at its top level. */
const ABOUT = [
	'environment',
	'release',
	'commit',
	'message',
	'branch',
	'url',
	'viewport',
	'capturedAt'
] as const;
function aboutOf(result: Json | undefined): Record<string, string> | undefined {
	if (!Predicate.isObject(result)) return undefined;
	const out: Record<string, string> = {};
	for (const key of ABOUT) {
		const value: unknown = result[key];
		if (typeof value === 'string' || typeof value === 'number') out[key] = String(value);
		else if (
			Predicate.isObject(value) &&
			typeof value['width'] === 'number' &&
			typeof value['height'] === 'number'
		)
			out[key] = `${value['width']}×${value['height']}`;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}

// A script can return a tool's file list directly. Require the complete CodeModeFile shape on every row.
const scriptFiles = Schema.decodeUnknownOption(
	Schema.Array(
		Schema.Struct({
			id: Schema.NonEmptyString,
			name: Schema.NonEmptyString,
			mime: Schema.NonEmptyString,
			size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
		})
	),
	{ onExcessProperty: 'error' }
);
const filesField = (value: unknown): readonly unknown[] | undefined =>
	Predicate.isObject(value) && Array.isArray(value['files']) ? value['files'] : undefined;
/**
 * The files a step made: those it stored, then those its answer lists. Script data can use names like `preview` or
 * `results` for unrelated values, so they are found on their own.
 */
const filesMade = ({ name, answer, outcome, made = [] }: Step): readonly FileRef[] => {
	const settled = outcome.settled?.result;
	const listed =
		name === 'run_js' && Array.isArray(answer)
			? Option.getOrUndefined(scriptFiles(answer))
			: undefined;
	const offered: readonly unknown[] =
		listed ??
		filesField(answer) ??
		filesField(Predicate.isObject(answer) ? answer['answer'] : undefined) ??
		(Predicate.isObject(settled) ? [settled, ...Object.values(settled)] : []);
	const answered = offered.filter(
		(file): file is FileRef => isFileRef(file) && file.id !== undefined && file.mime !== undefined
	);
	return [
		...made,
		...answered
			.filter(({ id }) => !made.some((file) => file.id === id))
			// what a step names but did not store for the person is, as a picture, one it looked at
			.map((file) => (file.mime?.startsWith('image/') ? { ...file, seen: true } : file))
	];
};

/** The runs one `act` write started (`run`) and queued (`runs`); a write of another shape started none. */
const decodeRuns = Schema.decodeUnknownOption(
	Schema.Struct({
		run: Schema.optionalKey(Schema.String),
		runs: Schema.optionalKey(
			Schema.Array(Schema.Struct({ run: Schema.optionalKey(Schema.String) }))
		)
	})
);
const STARTS_RUNS: ReadonlySet<string> = new Set(['act', 'run', 'sync']);
const runsOf = ({ name, result, outcome }: Step): readonly string[] => {
	if (!STARTS_RUNS.has(name)) return [];
	const ids = [result, ...(outcome.results ?? [])]
		.flatMap((write) => Option.toArray(decodeRuns(write)))
		.flatMap(({ run, runs }) => [run, ...(runs ?? []).map((queued) => queued.run)]);
	return [...new Set(ids.flatMap((id) => id ?? []))];
};

const decodeWalkthrough = Schema.decodeUnknownOption(
	Schema.Struct({ walkthrough: Schema.Literal(true), goal: Schema.String })
);
const goalOf = ({ name, answer }: Step): string | undefined =>
	name === 'walkthrough' ? Option.getOrUndefined(decodeWalkthrough(answer))?.goal : undefined;

/** What a step started or opened, by ids and words never clipped. */
const linksOf = (step: Step) => {
	const { name, result, outcome } = step;
	const runs = runsOf(step);
	return given({
		child:
			name === 'task' && typeof result === 'string'
				? /^<task id="([^"]+)"/.exec(result)?.[1]
				: undefined,
		runs: runs.length > 0 ? runs : undefined,
		walkthrough: goalOf(step),
		// a live change the host holds for the person (`approval.decide`)
		approval: outcome.approval?.id
	});
};

const traceOf = (step: Step | null) => (step?.trace?.length ? step.trace : undefined);

/** What a step shows. Only `wait` can relay a host job's trusted role; an ordinary tool's data cannot create a preview. */
const shownBy = ({ name, result, outcome, studio }: Step) => {
	const { settled } = outcome;
	if (name !== 'wait' || settled?.studio === undefined) return { result, outcome, role: studio };
	const relayed = settled.result;
	return { result: relayed, outcome: outcomeOf(relayed), role: studio ?? settled.studio };
};
const toolOf = (step: Step, row: MessageRow): NonNullable<AgentRow['tool']> => {
	const { name, behavior, args, view, ms } = step;
	const { result, outcome, role } = shownBy(step);
	const { error, preview } = outcome,
		studio = isStudio(role) ? role : undefined,
		clipped = studio === 'logs' || behavior?.data === true ? 20000 : 600;
	return {
		name,
		behavior: behavior ?? {},
		failed: error !== undefined && error !== null,
		// a copied step is history: nothing it names still acts for this conversation
		...(row.copied_from == null ? linksOf(step) : {}),
		...given({
			running: row.state === 'running' ? (true as const) : undefined,
			args,
			result: step.result === undefined ? undefined : clip(step.result, clipped),
			preview,
			about:
				studio === undefined && step.outcome.preview === undefined ? undefined : aboutOf(result),
			changes: changesOf(step),
			studio,
			view,
			trace: traceOf(step),
			ms
		})
	};
};

/** What a row's `meta` shows; a failure's reason reaches staff, never a sender. */
const marksOf = (
	meta: MessageRow['meta'],
	step: Step | null,
	staff: boolean
): Partial<AgentRow> => {
	switch (meta?.tag) {
		case 'scheduled':
			return given({ due: meta.at });
		case 'answer':
			return { answer_to: meta.question };
		case 'compact': {
			const { cutoff, keep, origin = 'automatic' } = meta;
			return { compact: { cutoff, keep: [...keep], origin } };
		}
		case 'failed':
			return given({ detail: staff ? meta.detail : undefined, usage: meta.usage });
		case 'reply': {
			const { receipts, asked, question, answered, usage } = meta;
			return given({ receipts, asked, question, answered, usage });
		}
		case 'report':
			return { report: given({ conversation: meta.conversation, asked: meta.asked }) };
		case 'confirm': {
			const { name, input } = meta.inner ?? meta.call;
			return { call: given({ name, input, scope: meta.scope, pre_trace: traceOf(step) }) };
		}
		default:
			return {};
	}
};
/** What a copied row does not show: it is history, so it asks, reports and spends nothing here. */
const LIVE = ['usage', 'asked', 'question', 'answered', 'report', 'call'] as const;

/** A message that came in and admission left unanswered: chatter, an unknown sender, one over a limit. */
const unanswered = ({ role, direction }: MessageRow): boolean =>
	role === null && direction === 'inbound';
/** Whether the panel leaves a row out. Every message that came in shows in an instance's thread. */
const leftOut = (row: MessageRow, thread: boolean): boolean => {
	if (row.meta?.tag === 'aside' || row.state === 'cancelled') return true;
	return !thread && (unanswered(row) || (ambient(row) && row.as === null));
};
const roleOf = ({ role, direction }: MessageRow): AgentRow['role'] => {
	if (role !== null) return role;
	if (direction === 'inbound') return 'user';
	return direction === 'outbound' ? 'assistant' : null;
};
const reasoningOf = (row: MessageRow): string | undefined => {
	if (row.role !== 'assistant' || typeof row.content !== 'object') return undefined;
	return row.content?.reasoning || undefined;
};
/** The files a message carries, or else those its step made. */
const filesOf = ({ files }: MessageRow, step: Step | null): AgentRow['files'] => {
	const attached = files ?? [],
		shown = attached.length > 0 || step === null ? attached : filesMade(step);
	return shown.length === 0
		? undefined
		: shown.map(({ id, name = 'file', mime = '', seen }) =>
				given({ id, name, mime, seen: seen === true ? seen : undefined })
			);
};

/**
 * A transcript row as the panel shows it: text, state, the held call of a confirmation card, a reply's receipts; `null`
 * for a row the panel leaves out (a cancelled input, and outside an instance's thread an ambient row no member posted).
 */
export function transcriptRow(row: MessageRow, staff: boolean, thread: boolean): AgentRow | null {
	const { id, seq, text, meta, state } = row;
	if (leftOut(row, thread)) return null;
	const step = row.role === 'tool' ? stepOf(row) : null,
		marks = marksOf(meta, step, staff);
	return {
		id,
		seq,
		role: roleOf(row),
		text,
		state,
		tag: meta?.tag ?? (ambient(row) || unanswered(row) ? 'ambient' : null),
		author: authorOf(row),
		...given({
			turn: row.turn ?? undefined,
			supersedes: row.supersedes ?? undefined,
			at: row.created_at === undefined ? undefined : storedInstant(row.created_at),
			files: filesOf(row, step),
			reasoning: reasoningOf(row),
			// a confirmation card once settled (state cleared) is a step like any other: its outcome shows outside the fold
			tool:
				step !== null && (meta?.tag !== 'confirm' || state === null) ? toolOf(step, row) : undefined
		}),
		...(row.copied_from == null ? marks : Struct.omit(marks, LIVE))
	};
}
