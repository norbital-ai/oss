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
import { CLIENT_ANSWERS, CLIENT_MEMBERS, TOOL_CALLS, type ToolCall } from './tools.generated.ts';

/** The reads of `ctx`. `Field`, `Relation` and `Model` stand for names the catalogue lists. */
const READS = `/**
 * ctx is the client this workspace's pages and automations have. Say its model orders has a query "default" that joins customer_id:
 * const { today, now } = ctx.clock(), from = PlainDate.addDays(today, -7), since = Instant.fromEpochMillis(Date.parse(now) - 3_600_000);
 * const open = await ctx.query.orders({ name: "default", where: { status: { eq: "open" }, created_at: { gte: since }, customer_id: { is: { name: { like: "%Lim%" } } } }, order_by: { created_at: "desc" }, limit: 20 });
 * const first = open.rows[0]?.customer_id?.name, ids = open.rows.flatMap((o) => o.customer_id?.id ?? []);
 * const { count } = await ctx.query.invoices({ name: "default", where: { due_on: { lt: from } }, aggregate: { count: true } }); // no by: no rows
 * const sums = await ctx.query.invoices({ name: "default", where: { customer_id: { in: ids } }, aggregate: { count: true, sum: ["net"], by: ["currency", { month: "due_on" }] } });
 * const lines = sums.rows.map((s) => [s.key.currency, s.key.due_on, s.count, s.sum.net]);
 */
/** The name alone decides what a row holds: a read lists no fields and adds no joins. */
type Read = {
  name: Query; // one the catalogue lists
  omit?: string[]; // fields and joins left out
  where?: Where; // every key must hold
  order_by?: Order | Order[]; // Order = Field | { [Field]: "asc" | "desc" } | { [Link]: { [Field]: "asc" } }
  limit?: number; // 1 to 10,000, the default
  after?: Cursor | null; // the last page's next. In a loop: const page = (after: Cursor | null) => ctx.query.orders({ name: "default", after })
  search?: string | { [Index]: input }; // words rank the rows; an index, or { semantic: text }, only where the model lists one
  aggregate?: Aggregate; // totals instead of rows: never with omit, order_by or search
  as_of?: string; // as they were at this ISO instant, of ids its where names
};
/** Of the fields the named query's row shows. */
type Where = {
  [Field]: { eq | ne | lt | lte | gt | gte: value } // an amount: number or text
    | { in: values } | { is_null: boolean } // all a file or an object takes: is_null
    | { like: "%text%" } // ignores case
    | { has: value } // a list field
    | { contains: "2026-01-31" } | { overlaps | contained_by | starts_within | ends_within: Period }; // Period = { from, to } of days | { start, end } of instants, both ends given: from now on is { slot: { starts_within: { start: now, end: null } } }
  [Link]: { eq: Id } | { in: Id[] } | { is_null: boolean } // joined or not; to one of several models: { customers: { eq: Id } }
    | { is: Where }; // of a row it joins, always inside is
  [Rows]: { some | none | every: Where } | { count: { gte: 1 } };
  and?: Where[]; or?: Where[]; not?: Where; $search?: string; // $search: every word
};
type Aggregate = {
  count?: true; min?: Field[]; max?: Field[]; // "link.field": through links the query joins
  sum?: Field[]; avg?: Field[]; // of money: put its currency field in by
  by?: Group | Group[]; // Group = Field | "link.field" | { day | week | month | quarter | year: Field }
};
type Id = string & { model };
/** Decimals, money and sums are text: Number(x) to compute. */
type Page = { rows: readonly Row[]; next: Cursor | null; total: number }; // total: of all the rows it matches, on the first page
type Totals = { count: number; sum: { [Field]: string | null }; avg; min; max }; // those asked for
type Groups = { rows: readonly (Totals & { key })[]; next }; // with by: no overall figure. A "link.field" is key["link.field"]`;

/** Written values, by the kind the catalogue gives a field. */
const WRITES = `/** Values are written as rows show them, instants with a zone; a link is its id (to one of several models { model, id }), a file whole as a row or a tool answered it, null clears. */
type Save<Rows> = { [Model]: (rows: Rows, options?: { key?: string }) => Promise<Receipt> }; // key: to retry one write
type Receipt = { kind: "committed"; output; records: { model, id, revision }[] } | // nested rows too: .find((r) => r.model === "orders")?.id
  { kind: "pending_approval"; request_id; records };`;

/** An input longer than this many characters is left to `describe_workspace`: every turn pays for the reference. */
const LONG_INPUT = 300;

/** The members of `ctx` beside records, each by the entry it runs (`CLIENT_CALLS`), with what its types cannot say. */
const MEMBERS: readonly {
	readonly group: 'runs' | 'logs' | 'audit' | 'settings' | 'geo' | 'convert';
	readonly entry: string;
	readonly answer?: keyof typeof CLIENT_ANSWERS;
	readonly about: string;
}[] = [
	{
		group: 'runs',
		entry: 'runs',
		answer: 'Run',
		about: 'Automation runs, newest first, limit ≤500.'
	},
	{
		group: 'logs',
		entry: 'logs',
		answer: 'LogLine',
		about: 'The log, newest first, of that level or worse, limit ≤200. Without admin: of your own connection, or a run you see in full.'
	},
	{ group: 'audit', entry: 'audit', answer: 'AuditLine', about: 'Who did what, newest first, limit ≤200: each write, start, approval and sign-in. What anyone added or changed is one list({ category: "write", since }), of an actor_id or model too, never a read of each model.' },
	{
		group: 'settings',
		entry: 'settings',
		answer: 'Settings',
		about: 'A set_* takes the keys it changes; the person confirms each.'
	},
	{ group: 'geo', entry: 'geocode', about: 'Places; point is what a geolocation field takes.' },
	{
		group: 'convert',
		entry: 'convert',
		about:
			'Saves a document the person asked for: from markdown (Pandoc: separate blocks, pipe tables, data URI images, no wide tables; raw HTML only in html/epub; pptx: ## per slide), or a stored Office file to pdf.'
	}
];
const parametersOf = ({ parameters }: ToolCall, said: (parameter: ToolCall['parameters'][number]) => string) =>
	parameters.map((one) => `${one.name}${one.optional ? '?' : ''}: ${said(one)}`).join(', ');
/** `ctx.logs.list`, `ctx.audit.list`, …: the call as its types have it, or of `ctx.settings` every one; undefined for another path. */
export const memberCall = (path: string): string | undefined => {
	const [, group = '', name] = path.split('.'),
		answer = MEMBERS.find((one) => one.group === group)?.answer,
		calls = Object.entries(CLIENT_MEMBERS).flatMap(([key, of]) => {
			const call = of.at(-1);
			return call !== undefined && (key === `${group}.${name}` || (name === undefined && key.split('.')[0] === group))
				? [`ctx.${key}(${parametersOf(call, ({ type }) => type)}): ${call.answer}`]
				: [];
		});
	return calls.length === 0 ? undefined : `${calls.join('\n')}${answer === undefined ? '' : `; ${answer} = ${CLIENT_ANSWERS[answer]}`}`;
};
/** `set_agent(change: { … })`: a call of `settings` by its name, for the note of a request that changes one. */
export const settingCall = (name: string): string => {
	const call = CLIENT_MEMBERS[`settings.${name}`]?.at(-1);
	return `ctx.settings.${name}(${call === undefined ? '' : parametersOf(call, ({ type }) => type)})`;
};
/**
 * The lines of `ctx` for the members this step holds, as their types have them; a long input by its keys. `described`: the
 * step can ask for a call's shape, so what changes a setting, seldom called, is named alone.
 */
const memberLines = (
	held: readonly (typeof MEMBERS)[number][],
	settings: WorkspaceScope['settings'],
	described: boolean
): readonly string[] =>
	held.flatMap(({ group, about }) => {
		const named: string[] = [],
			calls = Object.entries(CLIENT_MEMBERS).flatMap(([path, of]) => {
				const [name, member] = path.split('.'),
					call = of.at(-1);
				if (name !== group || call === undefined) return [];
				if (group === 'settings' && settings === 'own' && member !== 'notifications') return [];
				if (group === 'settings' && settings !== 'own' && described && member !== undefined && member !== 'get') {
					named.push(member);
					return [];
				}
				return [`${member ?? ''}(${parametersOf(call, ({ type, keys }) => keys ?? type)}): ${call.answer};`];
			});
		if (named.length > 0) calls.push(`${named.join(' | ')}(input: Input /* describe_workspace 'ctx.settings' */): Promise<object>;`);
		const [only = ''] = calls;
		return [
			...(group === 'settings' && settings === 'own' ? [] : [`  /** ${about} */`]),
			...(calls.length === 1 && only.startsWith('(') ? [`  ${group}${only}`] : [`  ${group}: {`, ...calls.map((call) => `    ${call}`), '  };'])
		];
	});

/** What `ctx` holds for a step that writes, and for one that only reads: beside its records, the members `held`. */
const clientApi = (
	writes: boolean,
	held: readonly (typeof MEMBERS)[number][],
	settings: WorkspaceScope['settings'],
	described: boolean
): string =>
	[
		READS,
		...(writes ? [WRITES] : []),
		`type Approval = ${CLIENT_ANSWERS.Approval};`,
		`type Revision = ${CLIENT_ANSWERS.Revision};`,
		...held.flatMap(({ group, answer }) =>
			answer === undefined || (group === 'settings' && settings === 'own') ? [] : [`type ${answer} = ${CLIENT_ANSWERS[answer]};`]
		),
		'declare const ctx: {',
		'  query: { [Model]: (read: Read) => Promise<Page | Totals | Groups> };',
		"  /** A record's revisions, oldest first. */",
		'  history(model: Model, id: Id, options?: { at: { instant: string } | { revision: number } }): Promise<Revision[]>;',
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
					'  sync_control(model: string, sync: string, input: Input /* describe_workspace "<model>.<sync>" */): Promise<Receipt>;'
				]
			: []),
		'  approvals: {',
		'    list(filter?: { model?: Model; records?: string[]; ids?: string[]; all?: boolean }): Promise<Approval[]>; // open ones unless all',
		'    get(id: string): Promise<Approval | null>;',
		...(writes
			? ['    decide(id: string, decision: { revision: number; decision: "approve" | "reject" | "request_changes" | "withdraw"; reason?: string }): Promise<object>; // the person confirms']
			: []),
		'  };',
		...memberLines(held, settings, described),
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

/** One script tool as declared to the model: its doc and its calls, a native tool's as its types have them. */
const toolDeclaration =
	(described: boolean) =>
	(t: DeclaredTool): string => {
		const calls: readonly ToolCall[] = TOOL_CALLS[t.name] ?? [
			{
				parameters: [{ name: 'input', optional: optionalInput(t.input), type: written(t.input) }],
				answer: `Promise<${t.output === undefined ? 'Json' : written(t.output)}>`
			}
		];
		const said = calls.map((call) => {
			const input = parametersOf(call, ({ type }) =>
				described && type.length > LONG_INPUT ? `Input /* describe_workspace 'tools.${t.name}' */` : type
			);
			return `  ${safeKeyOf(t.name)}(${input}): ${call.answer};`;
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
		/** Whether the step holds an entry that `ctx` runs. */
		readonly held?: (entry: string) => boolean;
		readonly described?: boolean;
		/** What the actor's `settings` changes. */
		readonly settings?: WorkspaceScope['settings'];
	}
): string {
	return [
		options.client === undefined
			? ''
			: clientApi(
					options.client === 'writes',
					MEMBERS.filter(({ entry }) => options.held?.(entry) === true),
					options.settings ?? 'none',
					options.described ?? false
				),
		'declare const tools: {',
		...byName(tools).map(toolDeclaration(options.described ?? false)),
		'};',
		options.http ? HTTP_API : ''
	]
		.filter((part) => part !== '')
		.join('\n');
}
