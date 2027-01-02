// The tools a host contributes to a step.
import { isJsonObject } from '@norbital-ai/store';
import { Effect, Predicate, Schema } from 'effect';
import { type Downloaded, type HostTool, type HostToolContext, Port } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { given } from '../json.ts';
import { viaConnection } from './connection.ts';
import { type Consent, internal } from './consent.ts';
import { FIXED_NAMES } from './definitions.ts';
import { conversationFiles, namedFiles, recordFile, storeFile } from './files.ts';
import { attach, err, type Handling, ok, validatorFor } from './helpers.ts';
import { jobId, JOBS } from './jobs.ts';
import { type AddTool, CallOrigin, type ToolContext } from './types.ts';

/** What plan mode answers a call that would change something. */
export const PLANNING = 'Plan mode changes nothing: put it in the plan.';
/** Binds a tool whose every call answers `reason`, where the conversation is offered it and this turn may not use it. */
export const refusing =
	(add: AddTool, reason: string): AddTool =>
	(definition, _handler, meta) =>
		add(
			definition,
			function* () {
				return err(reason);
			},
			meta
		);
/**
 * How what changes something is bound. Plan mode offers the same tools and refuses their calls: a conversation's `tools[]`
 * and reference, which its cached prefix opens with, never follow its mode.
 */
export const changing = ({ mode }: ToolContext, add: AddTool): AddTool =>
	mode === 'agent' ? add : refusing(add, PLANNING);

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Why a contributed tool is not offered under its name. */
const REJECTED = {
	unsupported: 'providers take 1 to 64 of A-Z, a-z, 0-9, _ and -',
	native: 'a native tool holds that name',
	shared: 'another contributed tool takes that name too'
} as const;
class ToolRejected extends Schema.TaggedError<ToolRejected>()('ToolRejected', {
	/** The provider-visible name it would have had. */
	tool: Schema.String,
	reason: Schema.Literals(['unsupported', 'native', 'shared']),
	message: Schema.String
}) {}
const rejectionOf = (name: string, holders: number): keyof typeof REJECTED | undefined => {
	if (!TOOL_NAME.test(name)) return 'unsupported';
	if (FIXED_NAMES.has(name)) return 'native';
	return holders > 1 ? 'shared' : undefined;
};

export const isStudioAuthoringTool = (tool: HostTool): boolean =>
	tool.studio !== undefined || tool.behavior.source_edit === true;
const asksApproval = (tool: HostTool): boolean =>
	tool.confirm !== undefined || tool.studio === 'merge' || tool.studio === 'rollback';

/** The host's tools this conversation may hold: a task's as its host offered them, a person's as their policies name them. */
const hostTools = (x: ToolContext): readonly HostTool[] => {
	const { authority: a, host_tools } = x,
		task = x.audience === 'system';
	if (!task && !(x.inApp && internal(a))) return [];
	const authors = x.draft !== undefined || (!task && x.workspace !== undefined && a.admin);
	return host_tools.filter(
		(host) =>
			(authors || !isStudioAuthoringTool(host)) &&
			(!(x.child || task) || !asksApproval(host)) &&
			!(x.child && host.child === false)
	);
};
const mayUse = ({ audience, authority: a }: ToolContext, host: HostTool): boolean =>
	audience === 'system' ||
	a.admin ||
	host.everyone === true ||
	a.capabilities.tools.includes(host.name) ||
	(host.source === true && host.read_only === true);

/** What a host call made: the pictures a `view` attached, and the files it kept. */
type Made = {
	readonly shown: { name: string; mime: string; bytes: Uint8Array }[];
	readonly kept: Downloaded[];
};

/** A call's result with the files it made, named once they are stored. */
export const withFiles = Effect.fnUntraced(function* (
	x: ToolContext,
	{ shown, kept }: Made,
	result: Json
) {
	const store = x.engine.files;
	if (!isJsonObject(result)) return result;
	const pictures =
		store === undefined
			? []
			: yield* Effect.forEach(shown, (file) => storeFile(x, store, file)).pipe(
					// what the model looks at is no file of the person's
					Effect.updateService(CallOrigin, (origin) => origin && { ...origin, made: [] })
				);
	(yield* CallOrigin)?.made.push(...pictures.map((file) => ({ ...file, seen: true })));
	const stored = [...pictures, ...(yield* Effect.forEach(kept, (file) => recordFile(x, file)))];
	return stored.length === 0 ? result : { ...result, files: stored };
});

/** One call as the host sees it: who asks, from where, and what it may attach, keep and request. */
const hostContext = (
	x: ToolContext,
	{ name, studio }: HostTool,
	{ shown, kept }: Made,
	call: Pick<HostToolContext, 'call_id' | 'job' | 'files'>
): HostToolContext => {
	const { actor, agent } = x.authority;
	return {
		actor,
		conversation: x.conv.id,
		turn: x.turn,
		...call,
		...given({ agent, question: x.question }),
		attach: (file) => {
			attach(x.files, file);
			if (studio !== 'view') return;
			const kind = file.mime.split('/')[1] ?? 'png';
			shown.push({ name: `${name}-${shown.length + 1}.${kind}`, ...file });
		},
		keep: (file) => kept.push(file),
		request: (integration, request, signal) =>
			Effect.runPromise(viaConnection(x, integration, request), { signal })
	};
};

function* callHost(
	x: ToolContext,
	consent: Consent,
	host: HostTool,
	input: Json,
	call_id: string
): Handling {
	const { name, behavior, studio } = host;
	const held =
		host.confirm?.(input) === true ? consent.hold(name, input, `use ${name} this way`) : undefined;
	if (held !== undefined) return held;
	const named = host.files === true ? yield* conversationFiles(x, namedFiles(input)) : [],
		files = named.map((file) => [file.name, file.bytes] as const);
	const job = jobId(),
		made: Made = { shown: [], kept: [] },
		context = hostContext(x, host, made, { call_id, job, files });
	const work = Port.attempt(name, (signal) => host.call(input, context, signal)).pipe(
		Port.call(name, host.wall_ms ?? JOBS.hostMs),
		Effect.flatMap((result) => withFiles(x, made, result))
	);
	yield* x.jobs.add(name, work, {
		id: job,
		behavior,
		...given({ studio, reported: host.reports_end }),
		alert: (id, result) => `[job ${id} finished] ${name}: ${JSON.stringify(result)}`
	});
	const inline = yield* x.jobs.wait([job], JOBS.inlineMs);
	return ok(
		inline?.result ?? {
			job,
			note: 'Still running; keep working. Its result arrives by itself, or wait returns it.'
		}
	);
}

function bindHostTool(x: ToolContext, add: AddTool, consent: Consent, host: HostTool): void {
	const { name, description, input: schema, behavior, studio } = host;
	if (!Predicate.isObject(schema) || !mayUse(x, host)) return;
	const view = host.view === undefined ? undefined : (input: Json) => host.view?.(input),
		bind = host.read_only === true ? add : changing(x, add);
	bind(
		{
			name,
			description,
			input: schema,
			caller: 'direct',
			behavior,
			decode: Effect.succeed
		},
		function* (asked, call_id) {
			const input = validatorFor(x.validators, schema)(asked);
			return typeof input === 'string'
				? err(input)
				: yield* callHost(x, consent, host, input, call_id);
		},
		given({ studio, view })
	);
}

/** Binds each contributed tool under its name, once the name is one a provider takes and no other tool holds. */
export const bindContributedTools = Effect.fn('AgentTool.bindContributed')(function* (
	x: ToolContext,
	add: AddTool,
	consent: Consent
) {
	const contributed = hostTools(x),
		holders = Object.groupBy(contributed, ({ name }) => name);
	for (const host of contributed) {
		const { name } = host,
			reason = rejectionOf(name, holders[name]?.length ?? 0);
		if (reason === undefined) {
			bindHostTool(x, add, consent, host);
			continue;
		}
		yield* Effect.logWarning(
			new ToolRejected({
				tool: name,
				reason,
				message: `host tool '${name}' is not offered: ${REJECTED[reason]}`
			})
		);
	}
});
