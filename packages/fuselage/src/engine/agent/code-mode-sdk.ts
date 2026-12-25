// The Code Mode SDK as the model reads it: one commented TypeScript reference, the same bytes for every workspace. `ctx`
// is the pages' client; what a workspace adds to it (its models, relations, automations) is the catalogue's and
// `describe_workspace`'s. The checker (`TypingPort.check_script`) holds a script to the client's exact types.
import { LIMITS } from '../contracts.ts';
import {
	byName,
	jsonSchemaToTs,
	optionalInput,
	safeKeyOf,
	type DeclaredTool,
	type WorkspaceScope
} from './code-mode-scope.ts';
import { CLIENT_ANSWERS, SETTINGS_CALLS, TOOL_CALLS } from './tools.generated.ts';

/** The reads of `ctx`. `Field`, `Relation` and `Model` stand for names the catalogue lists. */
const READS = `/**
 * ctx is the client this workspace's pages and automations have. "orders" stands for a model, "list" for one of its queries:
 * const open = await ctx.query.orders({ name: "list", where: { status: { eq: "open" }, created_at: { gte: from, lt: to }, customer_id: { is: { name: { like: "%Lim%" } } } }, order_by: { created_at: "desc" }, limit: 20, omit: ["notes"] });
 * open is { rows, next, total }. Where "list" joins customer_id: open.rows[0]?.customer_id?.name. Where it does not, customer_id is the linked id, a string.
 * Totals: const sums = await ctx.query.orders({ name: "list", where: { … }, aggregate: { count: true, sum: ["net"], by: ["status", "currency"] } });
 * sums is { rows: [{ key: { status, currency }, count, sum: { net } }], next }; without by, { count, sum: { net } }, no rows.
 * A write: await ctx.update.orders([{ target: { id, revision }, set: { status: "sent" } }]).
 */
/** What a read of a model takes. The name alone decides what a row holds: a read lists no fields and adds no joins. */
type Read = {
  name: Query; // one the catalogue lists. Every row has id and revision too
  omit?: string[]; // what this read does without: a field, a join, or "<join>.<its field>". Leave out what is long and unused
  where?: Where; // every key must hold
  order_by?: Order | Order[]; // Order = Field | { [Field]: "asc" | "desc" } | { [link]: { [Field]: "asc" } }
  limit?: number; // 1 to 10,000, the default
  after?: string; // the previous page's next; on the first page left out, not undefined
  search?: string | { [Index]: input } | { semantic: string }; // words rank the rows
  aggregate?: Aggregate; // totals instead of rows: never with omit, order_by or search. A page has its total already
  as_of?: string; // rows as of this ISO instant
};
/** Of the fields and joins the named query has; created_at, created_by, updated_at and updated_by too, where the model keeps them. */
type Where = {
  [Field]: { eq | ne | lt | lte | gt | gte: value } // an amount: number or text
    | { in: value[] } | { is_null: boolean }
    | { like: "%text%" } // ignores case
    | { has: value } // a list field
    | { contains: "2026-01-31" } | { overlaps | contained_by | starts_within | ends_within: Period }; // a period is one value, { from, to } of days or { start, end } of instants, never filtered or sorted by one end: from now on is { slot: { starts_within: { start: now, end: null } } }, order_by { slot: "asc" }
  [Relation]: { is: Where } | { some | none | every: Where } | { count: { gte: 1 } }; // by the fields of what the query joins, is: one row, the rest: many. A link itself, joined or not: { eq: id } | { in: ids }
  and?: Where[]; or?: Where[]; not?: Where; $search?: string; // $search: every word
};
type Aggregate = {
  count?: true; min?: Field[]; max?: Field[]; // "link.field" reaches through one link
  sum?: Field[]; avg?: Field[]; // of money: put its currency field in by
  by?: Group | Group[]; // Group = Field | "link.field" | { day | week | month | quarter | year: Field }
};
/** A decimal or money value and every sum is text: Number(x) to compute. */
type Page = { rows: readonly Row[]; next: string | null; total: number }; // total: of all the rows it matches, on the first page
/** With by: { rows: ({ key: { [Field]: value } } & Totals)[], next }. */
type Totals = { count: number; sum: { [Field]: string | null }; avg; min; max };`;

/** Written values, by the kind the catalogue gives a field. */
const WRITES = `/** Values, exactly: date "2026-01-31", instant ISO with zone, decimal and money text "12.50", int and number a number, link the id (to one of several models { model, id }), file its { id, name, mime, size } as a tool answered it, period { from, to } ({ start, end } of instants), point { lat, lng }, null to clear. */
type Save<Rows> = { [Model]: (rows: Rows, options?: { key?: string }) => Promise<Receipt> }; // key: to retry one write
type Receipt = { kind: "committed"; output; records: { model, id, revision }[] } | { kind: "pending_approval"; request_id; records };`;

/** What `ctx` holds for a step that writes, and for one that only reads. */
const clientApi = (writes: boolean): string =>
	[
		READS,
		...(writes ? [WRITES] : []),
		`type Approval = ${CLIENT_ANSWERS.Approval};`,
		`type Revision = ${CLIENT_ANSWERS.Revision};`,
		'declare const ctx: {',
		'  /** Records by a named query, or their totals. Total with aggregate, not by reading rows. */',
		'  query: { [Model]: (read: Read) => Promise<Page | Totals> };',
		"  /** A record's revisions, oldest first: who, when, what changed. */",
		'  history(model: string, id: string, options?: { at: { instant: string } | { revision: number } }): Promise<Revision[]>;',
		...(writes
			? [
					`  /** Each saves its list, all or none. ≤${LIMITS.act.rows.toLocaleString('en-US')} rows, ≤${LIMITS.act.inputBytes / 1_048_576} MiB, one approval. */`,
					'  create: Save<NewRow[]>; // give id: crypto.randomUUID() to name it later in a transaction',
					'  update: Save<{ target: { id, revision }; set: Changes }[]>; // revision as last read',
					'  delete: Save<{ target: { id, revision } }[]>;',
					'  import: Save<{ rows: NewRow[]; on_conflict: "update" | "keep" | "refuse"; dry_run?: true }>; // matches rows by the model\'s key',
					'  transaction(writes: Write[], options?): Promise<Receipt>; // all or none: [ctx.create.orders([…]), ctx.update.customers([…])], not awaited',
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

const HTTP_API = `/** Only when run_js is given http: true (GET, HEAD) or http: "send" (other methods; each asks the person). */
declare function http(request: { url: string; method?: string; headers?: object; body?: string }): Promise<{ status: number; headers: object; text: string }>;`;

const comment = (text: string): string =>
	`  /** ${text.trim().replaceAll(/\s*\n\s*/g, '\n   * ')} */\n`;

/** A schema as the reference writes it: `readonly` tells a caller nothing. */
const written = (schema: Parameters<typeof jsonSchemaToTs>[0]) =>
	jsonSchemaToTs(schema).replaceAll('readonly ', '');

/** An input longer than this many characters is left to `describe_workspace`: every turn pays for the reference. */
const LONG_INPUT = 300;

/** One script tool as declared to the model: its doc and its calls, a native tool's as its types have them. */
const toolDeclaration =
	(described: boolean, settings: WorkspaceScope['settings']) =>
	(t: DeclaredTool): string => {
		const calls = (t.name === 'settings' && settings !== 'none' ? SETTINGS_CALLS[settings] : TOOL_CALLS[t.name]) ?? [
			{
				optional: optionalInput(t.input),
				input: written(t.input),
				answer: `Promise<${t.output === undefined ? 'Json' : written(t.output)}>`
			}
		];
		const said = calls.map(({ optional, input, answer }) => {
			const short = described && input.length > LONG_INPUT ? `Input /* describe_workspace 'tools.${t.name}' */` : input;
			return `  ${safeKeyOf(t.name)}(input${optional ? '?' : ''}: ${short}): ${answer};`;
		});
		return `${t.description.trim() === '' ? '' : comment(t.description)}${said.join('\n')}`;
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
		/** What the actor's `settings` changes. */
		readonly settings?: WorkspaceScope['settings'];
	}
): string {
	return [
		options.client === undefined ? '' : clientApi(options.client === 'writes'),
		'declare const tools: {',
		...byName(tools).map(toolDeclaration(options.described ?? false, options.settings ?? 'none')),
		'};',
		options.http ? HTTP_API : ''
	]
		.filter((part) => part !== '')
		.join('\n');
}
