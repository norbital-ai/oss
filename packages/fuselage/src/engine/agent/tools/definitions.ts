import { Schema } from 'effect';
import {
	CONVERT_TARGETS,
	model_schema,
	PAPER_SIZES,
	type ToolBehavior
} from '@norbital-ai/host-api';
import { LIMITS } from '../../contracts.ts';
import { FILE_SHAPE } from '../run-js.ts';
import { JOBS } from './jobs.ts';
import {
	CLOSED,
	Decide,
	READ_LINES,
	ReadInput,
	RunInput,
	SettingsInput,
	ToolJson,
	WriteInput,
	type AgentTool,
	type Audience,
	type HostGives,
	type ToolDefinition,
	type ToolPolicy
} from './types.ts';

/** Audiences where a person attends directly (non-admin system tasks never bind confirmation-gated tools). */
const PEOPLE = ['staff', 'member', 'channel'] as const;

export const offers = (tool: ToolPolicy, audience: Audience, child: boolean, has: HostGives) =>
	(tool.audiences?.includes(audience) ?? true) &&
	!(child && tool.child === false) &&
	(tool.needs === undefined || has[tool.needs]);

export const defineTool = <
	S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }
>(
	name: string,
	spec: {
		readonly description: string;
		readonly parameters: S;
		readonly caller: AgentTool['caller'];
		readonly behavior?: ToolBehavior;
		readonly policy?: ToolPolicy;
	}
): ToolDefinition<S['Type']> => ({
	name,
	description: spec.description,
	caller: spec.caller,
	behavior: spec.behavior ?? {},
	...spec.policy,
	input: model_schema(spec.parameters),
	decode: Schema.decodeUnknownEffect(spec.parameters, CLOSED)
});

const READ_TEXT = `Read records. request: { "<model>": { …, "<relation>": { where, fields, order_by, limit, search, aggregate, "<relation>": { ... } } } }, each root once; output defaults to "default". order_by: "<field>", { "<field>": "asc"|"desc" } (one key, the field's name) or a list.
where: { <field>: { eq|ne|lt|lte|gt|gte|in|is_null: value, like: "%text%" (ignores case), contains: value (a JSON field) } }, { "$search": "<words>" } (each word required), and/or/not; on a relation { is|some|none|every: where } or { count|sum|avg|min|max: … }; a value may be { var: CEL over requestor, today, now }.
A period field takes only contains: a date (instant) in it, overlaps|contained_by|starts_within|ends_within: { from, to } ({ start, end } for instants; a null end is open), is_null.
search: words (ranked, not required), { <index>: input } or { semantic: text }. aggregate.by: field | { day|week|month|quarter|year: field } or a list of those; a measured field may be "<link>.<field>" through links to one record. Money in each row's own currency needs by: its currency field.
A root answers { rows, next, total } (total counts every match before limit, so omit aggregate when reading rows); with aggregate (no fields or search) { count, sum|avg|min|max: { <field>: value } } (sum, avg: decimal text), or with by { rows: [{ key, count, … }], next }. A row's relations: arrays of rows, a row or null, or their aggregate.`;

export const recordsTool = defineTool('read', {
	caller: 'script',
	behavior: { data: true },
	description: READ_TEXT,
	parameters: ReadInput
});

export const agentReadTool = defineTool('read', {
	caller: 'script',
	behavior: recordsTool.behavior,
	description: `${READ_TEXT}
On a root, history: true adds $history (each row's revisions), approvals: true adds $approvals (steps, deciders, moves).
Ledger roots answer { rows, next } newest first, filtered by their flat keys: "$runs" automation runs (automation: a name or prefix*; id: one in full with input, result, attempts and log); "$approvals": { model, ids, all } approval requests you see (a merge waits on its card), open unless all, the newest 200 (no limit or after); "$logs" live's runtime log; "$audit" the audit trail.`,
	parameters: ReadInput
});

export const describeTool = defineTool('describe_workspace', {
	caller: 'direct',
	behavior: { data: true },
	description:
		"Apps, models, automations and row counts. names gives each name's facts and its exact TypeScript declaration (read request, rows, writes, run input); 'system' lists native setup: connections, envoys, Assistant, retention, secret names.",
	parameters: Schema.Struct({ names: Schema.optionalKey(Schema.Array(Schema.String)) })
});

export const actTool = defineTool('act', {
	caller: 'script',
	policy: { child: false },
	behavior: { data: true },
	description: `Commit acts { "<model>.<verb>": input } atomically; input_file can hold that map. Reuse key only for the same operation. Mint UUIDs to link new rows across entries.
create: [{ column: value, relation: [new row | { id, revision }] }]; update: [{ target, set: { column, relation: { create, update, delete, link, unlink } } }]; delete: [{ target }]; import (keyed models): { rows, on_conflict: "update"|"keep"|"refuse", on_missing?: "create"|"skip", prune?, dry_run? } upserts by key. Targets and existing relation links need { id, revision }. Ref fields take a scalar id string, never a label or { id }; file fields take file ids. Read current ids, revisions and needed rows before a batch.
One act: ≤${LIMITS.act.rows.toLocaleString('en-US')} rows, ≤${LIMITS.act.inputBytes / 1_048_576} MiB input, one approval.`,
	parameters: WriteInput
});

export const runAutomationTool = defineTool('run', {
	caller: 'script',
	policy: { audiences: [...PEOPLE, 'system'], child: false },
	behavior: { data: true },
	description:
		'Run an automation from describe_workspace; the person confirms each start. Calls return output; a job ends after the runs it schedules at once. Reuse key only to retry the same job.',
	parameters: RunInput
});

export const decideTool = defineTool('decide', {
	caller: 'script',
	policy: { audiences: [...PEOPLE, 'system'], child: false },
	behavior: { data: true },
	description:
		'Decide an approval request as its authorized approver; the person confirms in the app.',
	parameters: Decide
});

export const settingsTool = defineTool('settings', {
	caller: 'script',
	policy: { audiences: ['staff', 'system'], child: false },
	behavior: { data: true },
	description:
		"Change a setting by op (the catalogue lists yours): your own notifications at once; an administrator's members, invitations, sign-up, Assistant and retention, each confirmed by the person.",
	parameters: SettingsInput
});

export const connectTool = defineTool('connect', {
	caller: 'direct',
	policy: { audiences: ['staff', 'member'], child: false },
	behavior: { data: true },
	description:
		'Create a connection with non-secret configuration, or pair one by instance or envoy + integration. owner is me or workspace; envoy deploys it. The person supplies credentials privately on a card. Answers its state after pairing.',
	parameters: Schema.Struct({
		integration: Schema.optionalKey(Schema.String),
		owner: Schema.optionalKey(Schema.Literals(['me', 'workspace'])),
		name: Schema.optionalKey(Schema.String),
		configuration: Schema.optionalKey(ToolJson),
		envoy: Schema.optionalKey(Schema.String),
		instance: Schema.optionalKey(Schema.String)
	})
});

export const walkthroughTool = defineTool('walkthrough', {
	caller: 'direct',
	policy: { audiences: ['staff'], child: false },
	description:
		"Opens the 'Show me around' walkthrough in the person's app tab: with goal, through that task; without, a tour of the workspace's main areas.",
	parameters: Schema.Struct({ goal: Schema.optionalKey(Schema.NonEmptyString) })
});

export const notifyMeTool = defineTool('notify_me', {
	caller: 'direct',
	policy: { audiences: ['staff'], child: false },
	description:
		"Email or text (SMS) the person, at their own address or number, once this conversation's work and its jobs are done or need them; via defaults to their preferred channel.",
	parameters: Schema.Struct({
		via: Schema.optionalKey(Schema.Literals(['email', 'sms']))
	})
});

export const syncTool = defineTool('sync', {
	caller: 'script',
	policy: { audiences: PEOPLE },
	behavior: { data: true },
	description:
		"Run a model's file sync from the catalogue: import reads a file in; template or export writes one. It reads and writes as you and ends at your next step.",
	parameters: Schema.Struct({
		model: Schema.String,
		sync: Schema.String,
		input: ToolJson,
		key: Schema.optionalKey(Schema.NonEmptyString)
	})
});

export const updatePlanTool = defineTool('update_plan', {
	caller: 'direct',
	policy: { audiences: ['staff', 'member'], child: false },
	description:
		'Plan mode only. Write the draft plan: body replaces it, patch { old, new } changes one exact passage.',
	parameters: Schema.Struct({
		body: Schema.optionalKey(Schema.String),
		patch: Schema.optionalKey(Schema.Struct({ old: Schema.String, new: Schema.String })),
		expected_revision: Schema.optionalKey(Schema.Number.check(Schema.isInt()))
	})
});

export const skillTool = defineTool('skill', {
	caller: 'direct',
	behavior: { data: true },
	description: 'Read a skill: its SKILL.md and the files it holds, or one of those files (file).',
	parameters: Schema.Struct({
		name: Schema.String,
		file: Schema.optionalKey(Schema.String)
	})
});

export const historyTool = defineTool('history', {
	caller: 'script',
	policy: { audiences: PEOPLE },
	description:
		"Search earlier messages in this conversation, or scope mine for all of this person's.",
	parameters: Schema.Struct({
		query: Schema.String,
		scope: Schema.optionalKey(Schema.Literals(['this', 'mine'])),
		limit: Schema.optionalKey(Schema.Number.check(Schema.isInt()))
	})
});

export const readMessagesTool = defineTool('read_messages', {
	caller: 'script',
	policy: { audiences: ['staff', 'channel', 'system'] },
	behavior: { data: true },
	description:
		'Read messages (newest first, ≤50) from this chat or a permitted connection: id, text, delivery, files.',
	parameters: Schema.Struct({
		conversation: Schema.optionalKey(Schema.String),
		integration: Schema.optionalKey(Schema.String),
		sender: Schema.optionalKey(Schema.String),
		query: Schema.optionalKey(Schema.String),
		before: Schema.optionalKey(Schema.Number.check(Schema.isInt())),
		limit: Schema.optionalKey(Schema.Number.check(Schema.isInt()))
	})
});

export const readFileTool = defineTool('read_file', {
	caller: 'script',
	behavior: { data: true },
	description:
		"Read or view a conversation or record file by id or '<reference>/<path>': images ({ id }), documents, PDFs, sheets ({ name, columns, row_count, first_rows } each), recordings, archives and references. offset/limit/text page or search lines; image n, page n (PDF), or crops (≤8 [l,t,r,b] 0..1 regions, ≤3 zooms/doc/turn) show images; password unlocks a document.",
	parameters: Schema.Struct({
		id: Schema.String,
		path: Schema.optionalKey(Schema.String).annotate({
			description: "path inside a reference or archive ('a.zip/b.txt')"
		}),
		offset: Schema.optionalKey(Schema.Int).annotate({
			description: '1-based start line, or hit ordinal with text'
		}),
		limit: Schema.optionalKey(Schema.Int).annotate({ description: `lines, at most ${READ_LINES}` }),
		text: Schema.optionalKey(Schema.String),
		image: Schema.optionalKey(Schema.Number.check(Schema.isInt())),
		page: Schema.optionalKey(Schema.Number.check(Schema.isInt())),
		crops: Schema.optionalKey(
			Schema.Array(Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]))
				.check(Schema.isMaxLength(8))
				.annotate({ description: '[left, top, right, bottom], fractions 0 to 1' })
		),
		password: Schema.optionalKey(Schema.String).annotate({
			description: 'password for an encrypted file'
		})
	})
});

export const readOutputTool = defineTool('read_output', {
	caller: 'script',
	behavior: { data: true },
	description:
		'The whole result the transcript cut of a call (by call id) or host notice or job (by the id its cut names).',
	parameters: Schema.Struct({ call: Schema.String })
});

export const geocodeTool = defineTool('geocode', {
	caller: 'script',
	policy: { audiences: PEOPLE },
	description:
		'Places for an address or name (query), or at a point (reverse), each with the point a geolocation field takes.',
	parameters: Schema.Struct({
		query: Schema.optionalKey(Schema.String),
		reverse: Schema.optionalKey(Schema.Struct({ lat: Schema.Number, lng: Schema.Number }))
	})
});

export const readSource = defineTool('workspace_read', {
	caller: 'direct',
	policy: { audiences: ['staff', 'system'], needs: 'source' },
	behavior: { pure: true, data: true },
	description:
		'Read a workspace source file or directory (numbered lines/entries with offset/limit; use workspace_lang for package types).',
	parameters: Schema.Struct({
		path: Schema.String.annotate({ description: 'File or directory to read' }),
		offset: Schema.optionalKey(Schema.Int).annotate({
			description: '1-based start line or entry'
		}),
		limit: Schema.optionalKey(Schema.Int).annotate({
			description: 'Max lines or entries (default and cap 2000)'
		})
	})
});

export const grepSource = defineTool('workspace_grep', {
	caller: 'direct',
	policy: { audiences: ['staff', 'system'], needs: 'source' },
	behavior: { pure: true, data: true },
	description:
		'Search workspace source by regex or literal. count returns match/file totals; otherwise limit caps excerpts.',
	parameters: Schema.Struct({
		count: Schema.optionalKey(Schema.Boolean),
		pattern: Schema.NonEmptyString.annotate({
			description: 'Regex or literal text to match'
		}),
		path: Schema.optionalKey(Schema.String).annotate({
			description: 'File or directory to search (default: root)'
		}),
		include: Schema.optionalKey(Schema.NonEmptyString).annotate({
			description: 'Glob filter (e.g. "*.ts", "*.svelte")'
		}),
		literal: Schema.optionalKey(Schema.Boolean).annotate({
			description: 'Match pattern literally (default: false)'
		}),
		caseSensitive: Schema.optionalKey(Schema.Boolean).annotate({
			description: 'Case-sensitive match (default: true)'
		}),
		limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
			description: 'Max matching lines (default: 100)'
		})
	})
});

export const globSource = defineTool('workspace_glob', {
	caller: 'direct',
	policy: { audiences: ['staff', 'system'], needs: 'source' },
	behavior: { pure: true, data: true },
	description: 'Find workspace source paths matching a glob (e.g. "src/**/*.svelte").',
	parameters: Schema.Struct({
		pattern: Schema.NonEmptyString.annotate({ description: 'Glob pattern' }),
		path: Schema.optionalKey(Schema.String).annotate({
			description: 'Directory to search (default: root)'
		}),
		hidden: Schema.optionalKey(Schema.Boolean).annotate({
			description: 'Include hidden files (default: false)'
		}),
		limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
			description: 'Max paths returned (default: 100)'
		})
	})
});

export const listSource = defineTool('workspace_list_dir', {
	caller: 'direct',
	policy: { audiences: ['staff', 'system'], needs: 'source' },
	behavior: { pure: true, data: true },
	description: 'List workspace source tree under path (default: root) with folder roles.',
	parameters: Schema.Struct({ path: Schema.optionalKey(Schema.String) })
});

export const taskTool = defineTool('task', {
	caller: 'direct',
	policy: { child: false, needs: 'delegation' },
	behavior: { data: true },
	description: `Manage background subagents (≤4 running). action: 'start' (default) launches or resumes (with task_id) a 'general' or active envoy subagent and returns task_id immediately (result wakes you later; subagents cannot run approval-gated tools); 'read' inspects status, recent messages/steps, writes and source diffs; 'stop' stops a running task.`,
	parameters: Schema.Struct({
		action: Schema.optionalKey(Schema.Literals(['start', 'read', 'stop'])),
		task_id: Schema.optionalKey(Schema.String),
		description: Schema.optionalKey(Schema.String).annotate({
			description: "Short (3-5 words) description (for 'start')"
		}),
		prompt: Schema.optionalKey(Schema.String).annotate({
			description: "Task instructions for the subagent (required for 'start')"
		}),
		subagent_type: Schema.optionalKey(Schema.String)
	})
});

export const downloadTool = defineTool('download', {
	caller: 'script',
	policy: { audiences: ['staff'], child: false },
	description:
		"Save a public http(s) file (≤100 MiB) as the person's: media, PDF, HTML, CAD, or data (csv/tsv by name, xlsx, docx, pptx, zip).",
	parameters: Schema.Struct({ url: Schema.String })
});

export const runJsTool = defineTool('run_js', {
	caller: 'direct',
	behavior: { data: true },
	description: [
		'Run JavaScript or TypeScript in a confined V8 runtime that calls the Code Mode API (`tools.<name>(input)`) and HTTP; only what the script returns comes back.',
		'Write plain JavaScript/TypeScript and send it exactly as written: no code fence, and no JSON or other wrapper around it.',
		'Each call is a fresh program; nothing carries over. No imports, filesystem or timers (no `setTimeout` or sleep).',
		"file '<skill>/<path>' runs that skill's script instead, with args, the files at /in/<name> and the skill at /app; what it writes to /out becomes the person's files.",
		'Prefer an explicit `return`; else the last top-level expression is the result.',
		"Put multi-line markdown or text for structured calls in an input block and read it as `inputs.<name>`; nothing in it needs escaping. Pick a tag that doesn't appear in the text. To end the text with a newline, leave an empty line before the closing tag.",
		"// @input: report <<'END'",
		'# Q3 Summary',
		'Revenue: `$120k` (C:\\reports\\q3)',
		'END',
		'await tools.document({ to: "pdf", name: "q3-summary.pdf", markdown: inputs.report })',
		"A write not yet allowed (`tools.act`, `tools.run`…) ends the script there and asks the person; approved, only it runs and its answer is the result, so put writes last. Only similar `tools.act` writes may be allowed for the session. Limits: 3 s CPU, 256 MiB, 60 s wall, ≤200 tool calls."
	].join('\n'),
	parameters: Schema.Struct({
		code: Schema.optionalKey(Schema.String),
		input: Schema.optionalKey(ToolJson),
		file: Schema.optionalKey(Schema.String),
		args: Schema.optionalKey(Schema.Array(Schema.String)),
		files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))).annotate({
			description: `conversation files: input.files is an array of ${FILE_SHAPE}, in this order`
		}),
		http: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('send')]))
	})
});

export const askTool = defineTool('ask', {
	caller: 'direct',
	policy: { audiences: PEOPLE },
	description:
		'Ask structured questions (choices = MCQ, multiple: true = MRQ, no choices = free text) and end the turn.',
	parameters: Schema.Struct({
		question: Schema.optionalKey(Schema.String),
		options: Schema.optionalKey(Schema.Array(Schema.String)),
		multiple: Schema.optionalKey(Schema.Boolean),
		questions: Schema.optionalKey(
			Schema.Array(
				Schema.Struct({
					prompt: Schema.String,
					options: Schema.optionalKey(Schema.Array(Schema.String)),
					multiple: Schema.optionalKey(Schema.Boolean)
				})
			)
		)
	})
});

export const waitTool = defineTool('wait', {
	caller: 'direct',
	description: `Wait up to ${JOBS.waitMs / 1000} s for the first of jobs (default: any of this turn) to end. A finished job also arrives at your next step.`,
	parameters: Schema.Struct({
		jobs: Schema.optionalKey(Schema.Array(Schema.String)),
		seconds: Schema.optionalKey(Schema.Number.check(Schema.isInt()))
	})
});

export const documentTool = defineTool('document', {
	caller: 'script',
	policy: { audiences: PEOPLE },
	description:
		"Make a file from pandoc markdown (blank lines between blocks, pipe tables, images as data URIs) and offer it to the person; a file field takes its id. Raw HTML renders only in html and epub; wide tables overflow. In pptx each ## starts a slide.",
	parameters: Schema.Struct({
		to: Schema.Literals(CONVERT_TARGETS),
		name: Schema.String,
		markdown: Schema.String,
		page: Schema.optionalKey(Schema.Literals(PAPER_SIZES)),
		landscape: Schema.optionalKey(Schema.Boolean)
	})
});

export const HistoryRevisions = Schema.Array(
	Schema.StructWithRest(
		Schema.Struct({
			actor: Schema.NullOr(Schema.Struct({ kind: Schema.String, id: Schema.String }))
		}),
		[Schema.Record(Schema.String, Schema.Json)]
	)
);

const ALL_TOOLS = [
	agentReadTool,
	describeTool,
	actTool,
	runAutomationTool,
	decideTool,
	settingsTool,
	connectTool,
	walkthroughTool,
	notifyMeTool,
	syncTool,
	updatePlanTool,
	skillTool,
	historyTool,
	readMessagesTool,
	readFileTool,
	readOutputTool,
	geocodeTool,
	readSource,
	grepSource,
	globSource,
	listSource,
	taskTool,
	documentTool,
	downloadTool,
	runJsTool,
	askTool,
	waitTool
];

/** The fixed tool list of an audience (a sub-agent's when `child`) on a host that gives what `has` says. */
export const fixedTools = (audience: Audience, child: boolean, has: HostGives): readonly AgentTool[] =>
	ALL_TOOLS.filter((tool) => offers(tool, audience, child, has)).map(
		({ name, description, input, caller, behavior }) => ({ name, description, input, caller, behavior })
	);

export const FIXED_NAMES: ReadonlySet<string> = new Set(ALL_TOOLS.map((tool) => tool.name));
