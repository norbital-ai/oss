// The Code Mode SDK as the model reads it: one commented TypeScript reference, the same bytes for every workspace. What
// a workspace adds (its models, relations, automations) is the catalogue's and `describe_workspace`'s; the checker
// (`TypingPort.check_script`) holds a script to the exact types of `decl/code-mode.ts`.
import { CONVERT_TARGETS, PAPER_SIZES } from '@norbital-ai/host-api';
import {
	byName,
	jsonSchemaToTs,
	optionalInput,
	safeKeyOf,
	type DeclaredTool
} from './code-mode-scope.ts';

/** What `read` takes and answers. `Field`, `Relation` and `Model` stand for names the catalogue lists. */
const READ_TYPES = `/**
 * "orders" stands for a model. To read it more than once in a request, name each other read: { late: { model: "orders", where: { … } } }. Each answers under its key.
 * const open = await tools.read({ request: { orders: { fields: ["code", "revision"], where: { status: { eq: "open" }, created_at: { gte: from, lt: to } }, customer_id: { fields: ["name"] } } } });
 * open is { orders: { rows: [{ id, code, revision, customer_id: { id, name } }], next, total } }: open.orders.rows[0].customer_id?.name.
 * Totals: { orders: { where: { … }, aggregate: { count: true, sum: ["net"], by: ["status", "currency"] } } }
 * answers { orders: { rows: [{ key: { status, currency }, count, sum: { net } }], next } }; without by, { orders: { count, sum: { net } } }.
 */
/** What to read of a model, or of a relation nested in it by name. {} reads every field. */
type Layer = {
  fields?: Field[]; // its own, all when omitted, id always, revision for a write. A link here is its id: a linked record's fields go in its join below
  where?: Where; // every key must hold
  order_by?: Order | Order[]; // Order = Field | { [Field]: "asc" | "desc" }
  limit?: number; // 1 to 10,000, the default
  search?: string; // ranks by these words
  aggregate?: Aggregate; // totals instead of rows, without fields, order_by or search
  [Relation]: Layer; // joins its whole model: an object or null by a link field, an array by the name of what links here
};
/** On the model itself, beside its Layer. */
type Root = {
  model?: string; // the model, where the key is a name of your own
  output?: string; // one the catalogue lists after "reads"
  after?: string; // the previous page's next
  as_of?: string; // rows as of this ISO instant
  search?: string | { [Index]: input } | { semantic: string };
  history?: true; approvals?: true; // each row gains $history, $approvals
};
type Where = {
  [Field]: { eq | ne | lt | lte | gt | gte: value } // an amount: number or text
    | { in: value[] } | { is_null: boolean }
    | { like: "%text%" } // ignores case
    | { has: value } // a list field
    | { contains: "2026-01-31" } | { overlaps | contained_by | starts_within | ends_within: { from, to } }; // a period alone
  [Relation]: { is: Where } | { some | none | every: Where } | { count: { gte: 1 } }; // is: a link, the rest: many
  and?: Where[]; or?: Where[]; not?: Where; $search?: string; // $search: every word
};
type Aggregate = {
  count?: true; min?: Field[]; max?: Field[]; // "link.field" reaches through one link
  sum?: Field[]; avg?: Field[]; // of money: put its currency field in by
  by?: Group | Group[]; // Group = Field | "link.field" | { day | week | month | quarter | year: Field }
};
/** A decimal or money value and every sum is text: Number(x) to compute. */
type Page = { rows: Row[]; next: string | null; total: number };
/** With by: { rows: ({ key: { [Field]: value } } & Totals)[], next }, in a relation Totals[]. */
type Totals = { count: number; sum: { [Field]: string | null }; avg; min; max };`;

/** Written values, by the kind the catalogue gives a field. */
const ACT_TYPES = `/** Values: date "2026-01-31", instant ISO with zone, decimal and money text or number, link and file the id, period { from, to } ({ start, end } of instants), point { lat, lng }, null to clear. */
type Act = {
  "<model>.create"?: NewRow[]; // give id: crypto.randomUUID() to refer to it further down the same act
  "<model>.update"?: { target: { id, revision }; set: Changes }[]; // revision as last read
  "<model>.delete"?: { target: { id, revision } }[];
  "<model>.import"?: { rows: NewRow[]; on_conflict: "update" | "keep" | "refuse"; dry_run?: true }; // matches rows by the model's key
};`;

export const LEDGER_NAMES = ['$runs', '$approvals', '$logs', '$audit'] as const;
export type Ledger = (typeof LEDGER_NAMES)[number];

const ledgerType = (names: readonly Ledger[]) =>
	names.length === 0
		? ''
		: `/** The workspace's own logs, newest first: own filters (describe tools.read.${names[0]}), where, search, order_by, limit. */
type Ledgers = { ${names.map((name) => `"${name}"?: Filters`).join('; ')} };`;

/** Each native script tool's signature; its description is its doc. The rest are read off their JSON Schemas. */
const SIGNATURES: { readonly [tool: string]: string } = {
	read: 'read(input: { request: { [Model]: Layer & Root } & Ledgers }): Promise<{ [Model]: Page | Totals }>',
	act: 'act(input: { acts: Act; key?: string } | { input_file: string; key?: string }): Promise<{ kind: "committed"; records: { model, id, revision }[]; output; stored } | { kind: "pending_approval"; request_id; records }>',
	run: 'run(input: { automation: string; input?: object; input_file?: string; key?: string }): Promise<output | { job, run, outcome, note }>',
	sync: 'sync(input: { model: string; sync: string; input: { mode: "import"; file: string } | { mode: "template" | "export"; to?: string; where?: Where }; key?: string }): Promise<{ job, run, outcome, note }>',
	settings: 'settings(input: { op: string; input: object }): Promise<object>',
	read_file:
		'read_file(input: { id: string; path?: string; offset?: number; limit?: number; text?: string; image?: number; page?: number; password?: string } | { name: string }): Promise<string | { text?, lines?, sheets?, entries?, attached?, note? }>',
	read_output: 'read_output(input: { call: string }): Promise<string>',
	ffmpeg:
		'ffmpeg(input: { args: string[]; save?: boolean }): Promise<{ files: { id, name, mime, size }[]; shown?: string; log?: string }> // ["-i", id, "-vf", "crop=iw/2:ih/4:0:ih/2,scale=1600:-1", "a.jpg"]',
	convert: `convert(input: { id: string; to: "pdf"; name?: string } | { name: string; markdown: string; to: "pdf"; page?: ${PAPER_SIZES.map((size) => `"${size}"`).join(' | ')}; landscape?: boolean } | { name: string; markdown: string; to: ${CONVERT_TARGETS.filter((to) => to !== 'pdf').map((to) => `"${to}"`).join(' | ')} }): Promise<{ files: { id, name, mime, size }[] }>`,
	download: 'download(input: { url: string }): Promise<{ file: { id, name, mime, size } }>',
	history:
		'history(input: { query: string; scope?: "this" | "mine"; limit?: number }): Promise<{ hits: { conversation, seq, role, author, text, at }[] }>',
	memory:
		'memory(input: { search?: string; created?: { from?: string; to?: string }; updated?: { from?: string; to?: string } } | { save: { scope: "personal" | "workspace"; title: string; text: string }[] } | { forget: { scope, title }[] }): Promise<{ notes: { scope, title, text, at }[]; titles? } | { saved } | { forgotten }>',
	decide:
		'decide(input: { request_id: string; revision: number; decision: "approve" | "reject" | "request_changes" | "withdraw"; reason?: string }): Promise<object>',
	read_messages:
		'read_messages(input?: { conversation?: string; integration?: string; sender?: string; query?: string; before?: number; limit?: number }): Promise<{ messages: { id, seq, from, text, files, sent }[] }>',
	geocode:
		'geocode(input: { query: string } | { reverse: { lat: number; lng: number } }): Promise<{ label, address, location }[]>'
};

const HTTP_API = `/** Only when run_js is given http: true (GET, HEAD) or http: "send" (other methods; each asks the person). */
declare function http(request: { url: string; method?: string; headers?: object; body?: string }): Promise<{ status: number; headers: object; text: string }>;`;

const comment = (text: string): string =>
	`  /** ${text.trim().replaceAll(/\s*\n\s*/g, '\n   * ')} */\n`;

/** A schema as the reference writes it: `readonly` tells a caller nothing. */
const written = (schema: Parameters<typeof jsonSchemaToTs>[0]) =>
	jsonSchemaToTs(schema).replaceAll('readonly ', '');

/** A host tool's input longer than this many characters is left to `describe_workspace`: every turn pays for the reference. */
const LONG_INPUT = 300;

/** One script tool as declared to the model: its doc and signature. */
const toolDeclaration =
	(described: boolean) =>
	(t: DeclaredTool): string => {
		const input = written(t.input),
			short =
				described && input.length > LONG_INPUT
					? `Input /* describe_workspace 'tools.${t.name}' */`
					: input;
		return `${t.description.trim() === '' ? '' : comment(t.description)}  ${
			SIGNATURES[t.name] ??
			`${safeKeyOf(t.name)}(input${optionalInput(t.input) ? '?' : ''}: ${short}): Promise<${t.output === undefined ? 'Json' : written(t.output)}>`
		};`;
	};

/** The types a tool's signature names, given with it. */
const toolTypes = (name: string, ledgers: readonly Ledger[]): readonly string[] =>
	name === 'read' ? [READ_TYPES, ledgerType(ledgers)] : name === 'act' ? [ACT_TYPES] : [];

/**
 * The reference in the system prompt: the types the tools take, then each tool under its doc. `described` when the
 * turn holds `describe_workspace` too.
 */
export function codeModeApi(
	tools: readonly DeclaredTool[],
	options: {
		readonly http: boolean;
		readonly ledgers?: readonly Ledger[];
		readonly described?: boolean;
	}
): string {
	const sorted = byName(tools);
	return [
		...sorted.flatMap((t) => toolTypes(t.name, options.ledgers ?? LEDGER_NAMES)),
		'declare const tools: {',
		...sorted.map(toolDeclaration(options.described ?? false)),
		'};',
		options.http ? HTTP_API : ''
	]
		.filter((part) => part !== '')
		.join('\n');
}
