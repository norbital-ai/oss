import { Schema } from 'effect';
import {
	CONVERT_TARGETS,
	model_schema,
	PAPER_SIZES,
	type ToolBehavior
} from '@norbital-ai/host-api';
import { LIMITS } from '../../contracts.ts';
import { FILE_SHAPE, RUN_JS } from '../run-js.ts';
import { MODULE_NAMES } from '../skills.generated.ts';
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
Operational history only. Ledger roots take flat filters and answer { rows, next } newest first. "$runs" automation runs (automation: a name or prefix*; id: one in full with input, result, attempts and log); "$approvals": { model, ids, all } approval requests you see (a merge waits on its card), open unless all, the newest 200 (no limit or after); "$logs" live's runtime log; "$audit" the audit trail.`,
	parameters: ReadInput
});

export const describeTool = defineTool('describe_workspace', {
	caller: 'direct',
	behavior: { data: true },
	description:
		"Apps, models, automations and row counts. Pass names for facts and exact TypeScript declarations, 'system' for connections, envoys, Assistant, retention and secret names.",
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
		'Start a listed automation after confirmation. Calls return output. Jobs include immediate follow-up runs. Reuse key only for retries.',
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
		'Use listed ops. Own notifications apply immediately. Admin changes to members, invitations, sign-up, Assistant or retention need confirmation.',
	parameters: SettingsInput
});

export const connectTool = defineTool('connect', {
	caller: 'direct',
	policy: { audiences: ['staff', 'member'], child: false },
	behavior: { data: true },
	description:
		'Before advice or pairing, use describe_workspace by integration name for limits and owner. Create with non-secret config or pair by instance or envoy + integration. Private credential card. Returns state.',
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
		"Open 'Show me around' in the app for a goal or a general tour.",
	parameters: Schema.Struct({ goal: Schema.optionalKey(Schema.NonEmptyString) })
});

export const notifyMeTool = defineTool('notify_me', {
	caller: 'direct',
	policy: { audiences: ['staff'], child: false },
	description:
		'Notify the person when this work and its jobs finish or need them. Defaults to their preferred channel.',
	parameters: Schema.Struct({
		via: Schema.optionalKey(Schema.Literals(['email', 'sms']))
	})
});

export const syncTool = defineTool('sync', {
	caller: 'script',
	policy: { audiences: PEOPLE },
	behavior: { data: true },
	description:
		'Run a listed sync as you. Import reads a file. Template or export produces one. Ends at your next step.',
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
		'Recover a cut result by call id or the notice or job id shown.',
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

const inline = {
	code: Schema.optionalKey(Schema.String),
	input: Schema.optionalKey(ToolJson),
	files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))).annotate({
		description: `Ordered ${FILE_SHAPE}.`
	})
};
const bundled = (modules: boolean) => ({
	file: Schema.optionalKey(Schema.String).annotate({
		description: (modules ? `Private .ts id. Imports: .ts files, ${MODULE_NAMES}. No HTTP/tools. Or ` : '') +
			"'<skill or reference>/<path>' with args, /in and /out."
	}),
	args: Schema.optionalKey(Schema.Array(Schema.String))
});
const httpAccess = Schema.Union([Schema.Boolean, Schema.Literal('send')]).annotate({
	description: 'Use true for GET/HEAD or "send" for other methods with confirmation.'
});
// Keep decoding the full contract for precise refusals on replay. Show only this step's options.
const Script = Schema.Struct({ ...inline, ...bundled(true), http: Schema.optionalKey(httpAccess) });
const decodeScript = Schema.decodeUnknownEffect(Script, CLOSED);
export const runJsTool = (grant: {
	bundler: 'off' | 'tree' | 'module';
	http: 'off' | 'read' | 'send';
	files: boolean;
}): ToolDefinition<typeof Script.Type> => ({
	name: 'run_js',
	caller: 'direct',
	behavior: { data: true },
	description: [
		...(grant.bundler === 'off' ? [] : ['Choose code or file.']),
		'code: TypeScript. No imports, fences, disk or timers. await tools.<name>(input). Return value or final expression.',
		'Read input.files[0].bytes.',
		...(grant.files ? ['Export via return { files: [{ name, text }] } or { files: [{ name, base64 }] }.'] : []),
		...(grant.bundler === 'module' && grant.files
			? ['For imports return a .ts file with export default input => value. Run its id as file.']
			: []),
		'Literal input (unique end tag)',
		"// @input: report <<'END'",
		'# Q3 Summary',
		'END',
		'return inputs.report',
		'Write last. A hold stops the script. Approval runs only that write. Only similar `tools.act` writes may be allowed for the session.',
		`${LIMITS.guestCpuMs / 1000} s CPU, ${LIMITS.guestMemoryMiB} MiB, ${RUN_JS.wallMs / 1000} s wall, ${RUN_JS.toolCalls} host calls, ${RUN_JS.batch} per batch.`
	].join('\n'),
	input: model_schema(Schema.Struct({
		...inline,
		...(grant.bundler === 'off' ? {} : bundled(grant.bundler === 'module')),
		...(grant.http === 'off' ? {} : { http: Schema.optionalKey(grant.http === 'send' ? httpAccess : Schema.Boolean) })
	})),
	decode: decodeScript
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
	runJsTool({ bundler: 'module', http: 'send', files: true }),
	askTool,
	waitTool
];

/** The fixed tool list of an audience (a sub-agent's when `child`) on a host that gives what `has` says. */
export const fixedTools = (audience: Audience, child: boolean, has: HostGives): readonly AgentTool[] =>
	ALL_TOOLS.filter((tool) => offers(tool, audience, child, has)).map(
		({ name, description, input, caller, behavior }) => ({ name, description, input, caller, behavior })
	);

export const FIXED_NAMES: ReadonlySet<string> = new Set(ALL_TOOLS.map((tool) => tool.name));
