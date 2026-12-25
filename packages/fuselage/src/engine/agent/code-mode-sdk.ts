// The Code Mode SDK as the model reads it: one commented TypeScript reference, the same bytes for every workspace. `ctx`
// is the pages' client; what a workspace adds to it (its models, relations, automations) is the catalogue's and
// `describe_workspace`'s. The checker (`TypingPort.check_script`) holds a script to the client's exact types.
import { CONVERT_TARGETS, PAPER_SIZES } from '@norbital-ai/host-api';
import { LIMITS } from '../contracts.ts';
import {
	byName,
	jsonSchemaToTs,
	optionalInput,
	safeKeyOf,
	type DeclaredTool
} from './code-mode-scope.ts';

/** The reads of `ctx`. `Field`, `Relation` and `Model` stand for names the catalogue lists. */
const READS = `/**
 * ctx is the client this workspace's pages and automations have. "orders" stands for a model:
 * const { orders } = await ctx.query({ orders: { fields: ["code", "revision"], where: { status: { eq: "open" }, created_at: { gte: from, lt: to }, customer_id: { is: { name: { like: "%Lim%" } } } }, order_by: { created_at: "desc" }, limit: 20, customer_id: { fields: ["name"] } } });
 * orders is { rows: [{ id, code, revision, customer_id: { id, name } }], next, total }: orders.rows[0]?.customer_id?.name. A link not joined is its id alone, a string.
 * Totals: ctx.query({ orders: { where: { … }, aggregate: { count: true, sum: ["net"], by: ["status", "currency"] } } })
 * answers { orders: { rows: [{ key: { status, currency }, count, sum: { net } }], next } }; without by, { orders: { count, sum: { net } } }, no rows.
 * A write: ctx.act({ "orders.update": [{ target: { id, revision }, set: { status: "sent" } }] }).
 */
/** What to read of a model, or of a relation nested in it by name. {} reads every field. */
type Layer = {
  fields?: Field[]; // of those the catalogue gives this model or this join, all when omitted, id always, revision for a write. A link here is its id: a linked record's fields go in its join below, never "customer_id.name"
  where?: Where; // every key must hold
  order_by?: Order | Order[]; // Order = Field | { [Field]: "asc" | "desc" }, on the model itself also { [link]: { [Field]: "asc" } }
  limit?: number; // 1 to 10,000, the default
  search?: string; // ranks by these words
  aggregate?: Aggregate; // totals instead of rows: never with fields, order_by or search. A page has its total already
  [Relation]: Layer; // a join the catalogue lists under this model, beside fields and never in them: an object or null by a link field, an array by the name of what links here. No other joins: read that model too, in the same query, and match by id
};
/** On the model itself, beside its Layer. */
type Root = {
  output?: string; // one the catalogue lists after "reads"
  after?: string; // the previous page's next; on the first page left out, not undefined
  as_of?: string; // rows as of this ISO instant
  search?: string | { [Index]: input } | { semantic: string };
};
type Where = {
  [Field]: { eq | ne | lt | lte | gt | gte: value } // an amount: number or text
    | { in: value[] } | { is_null: boolean }
    | { like: "%text%" } // ignores case
    | { has: value } // a list field
    | { contains: "2026-01-31" } | { overlaps | contained_by | starts_within | ends_within: Period }; // a period alone, by the names of its own ends: { from, to } or { start, end }
  [Relation]: { is: Where } | { some | none | every: Where } | { count: { gte: 1 } }; // of a join's fields. is: a link, always, as customer_id above; the rest: many. A link's own id: { eq: id }
  and?: Where[]; or?: Where[]; not?: Where; $search?: string; // $search: every word
};
type Aggregate = {
  count?: true; min?: Field[]; max?: Field[]; // "link.field" reaches through one link
  sum?: Field[]; avg?: Field[]; // of money: put its currency field in by
  by?: Group | Group[]; // Group = Field | "link.field" | { day | week | month | quarter | year: Field }
};
/** A decimal or money value and every sum is text: Number(x) to compute. */
type Page = { rows: readonly Row[]; next: string | null; total: number }; // total: of all the rows it matches, on the first page
/** With by: { rows: ({ key: { [Field]: value } } & Totals)[], next }, in a relation Totals[]. */
type Totals = { count: number; sum: { [Field]: string | null }; avg; min; max };`;

/** Written values, by the kind the catalogue gives a field. */
const ACTS = `/** Values, exactly: date "2026-01-31", instant ISO with zone, decimal and money text "12.50", int and number a number, link the id (to one of several models { model, id }), file its { id, name, mime, size } as a tool answered it, period { from, to } ({ start, end } of instants), point { lat, lng }, null to clear. */
type Acts = {
  "<model>.create"?: NewRow[]; // give id: crypto.randomUUID() to refer to it further down the same act
  "<model>.update"?: { target: { id, revision }; set: Changes }[]; // revision as last read
  "<model>.delete"?: { target: { id, revision } }[];
  "<model>.import"?: { rows: NewRow[]; on_conflict: "update" | "keep" | "refuse"; dry_run?: true }; // matches rows by the model's key
};
type Receipt = { kind: "committed"; output; records: { model, id, revision }[] } | { kind: "pending_approval"; request_id; records };`;

/** What `ctx` holds for a step that writes, and for one that only reads. */
const clientApi = (writes: boolean): string =>
	[
		READS,
		...(writes ? [ACTS] : []),
		'declare const ctx: {',
		'  /** Records of one or more models, joined and filtered, or their totals. Ask only for the fields you use. Total with aggregate, not by reading rows. A request names a model once: to read it twice, query twice. */',
		'  query(request: { [Model]: Layer & Root }): Promise<{ [Model]: Page | Totals }>;',
		"  /** A record's revisions, oldest first: who, when, what changed. */",
		'  history(model: string, id: string, options?: { at: { instant: string } | { revision: number } }): Promise<{ revision, at, actor, cause, changed }[]>;',
		...(writes
			? [
					`  /** Writes records, all of them or none. Put what belongs together in one act. Reuse a key only for retries. ≤${LIMITS.act.rows.toLocaleString('en-US')} rows, ≤${LIMITS.act.inputBytes / 1_048_576} MiB, one approval. */`,
					'  act(acts: Acts, options?: { key?: string }): Promise<Receipt>;',
					'  /** Starts an automation; the person confirms. A call answers its output, a job { kind, output: { id, ids } } at once. A list of inputs is one run each. */',
					'  run(automation: string, input: object | object[]): Promise<output | Receipt>;',
					'  /** Runs a listed sync. */',
					'  sync_control(model: string, sync: string, input: { mode: "import"; file: string } | { mode: "template" | "export"; to?: string; where?: Where } | {}): Promise<Receipt>;'
				]
			: []),
		'  approvals: {',
		'    list(filter?: { model?: string; records?: string[]; ids?: string[]; all?: boolean }): Promise<Approval[]>; // open ones unless all',
		'    get(id: string): Promise<Approval | null>;',
		...(writes
			? ['    decide(id: string, decision: { revision: number; decision: "approve" | "reject" | "request_changes" | "withdraw"; reason?: string }): Promise<object>; // the person confirms']
			: []),
		'  };',
		'  clock(): { today: string; now: string }; actor: { kind, id, email, admin, teams, party }; policies: string[]; // actor.id: the person asking',
		'};'
	].join('\n');

/** What each ledger takes beside filters of its own, each a value. */
const LEDGER = '{ since?, until?, limit?, after?';
/** Each native script tool's signature; its description is its doc. The rest are read off their JSON Schemas. */
const SIGNATURES: { readonly [tool: string]: string } = {
	runs: `runs(input: ${LEDGER}, id?, automation?, status?: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "skipped", cause? }): Promise<{ rows: { id, automation, status, cause, due, finished, attempt_count, error, progress }[]; total; next }>`,
	logs: `logs(input: ${LEDGER}, level?: "info" | "warn" | "error", text?, by?, person?, automation?, envoy?, connection?, run?, conversation? }): Promise<{ rows: { id, at, level, event, by, person, automation, connection, run, conversation, attributes }[]; next }>`,
	audit: `audit(input: ${LEDGER}, id?, text?, category?, action?, status?, model?, record?, run?, actor_id? }): Promise<{ rows: { id, at, category, action, status, actor, model, record, revision, run }[]; next }>`,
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

/**
 * The reference in the system prompt: `ctx` where the script has one, then each tool under its doc. `described` when the
 * turn holds `describe_workspace` too.
 */
export function codeModeApi(
	tools: readonly DeclaredTool[],
	options: {
		readonly http: boolean;
		readonly client?: 'reads' | 'writes';
		readonly described?: boolean;
	}
): string {
	return [
		options.client === undefined ? '' : clientApi(options.client === 'writes'),
		'declare const tools: {',
		...byName(tools).map(toolDeclaration(options.described ?? false)),
		'};',
		options.http ? HTTP_API : ''
	]
		.filter((part) => part !== '')
		.join('\n');
}
