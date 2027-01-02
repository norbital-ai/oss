// The Code Mode SDK as the model reads it: one commented TypeScript reference of the members of `ctx` a conversation holds.
// `ctx` is the pages' client and an automation's facilities; what a workspace adds to it (its models, relations,
// automations) is the catalogue's and `describe_workspace`'s. The checker (`TypingPort.check_script`) holds a script to the
// client's exact types.
import { LIMITS } from '../contracts.ts';
import { SCRIPT_VALUES } from './code-mode-scope.ts';
import { CLIENT_ANSWERS, CLIENT_MEMBERS, type ToolCall } from './tools.generated.ts';

/** How a script changes what it finds. */
const CHANGE = `
 * Read and change in one script, where one row is meant:
 * const found = await ctx.query.orders({ name: "default", where: { number: { eq: "SO-7" } } }), [order, other] = found.rows;
 * if (order === undefined || other !== undefined) return found;
 * return await ctx.update.orders([{ target: { id: order.id, revision: order.revision }, set: { status: "held" } }]);`;
/** The reads of `ctx`. `Field`, `Relation` and `Model` stand for names the catalogue lists. */
const reads = (writes: boolean) => `/**
 * ctx is the client this workspace's pages and automations have. Say an order's row shows customer_id: { id, name }:
 * const { today, now } = ctx.clock(), since = Instant.fromEpochMillis(Date.parse(now) - 3_600_000);
 * return await Promise.all([
 *   ctx.query.customers({ name: "default", where: { $search: "lim" } }), // every model that could hold a name or word, by $search
 *   ctx.query.orders({ name: "default", order_by: { created_at: "desc" }, limit: 20, where: { created_at: { gte: since }, customer_id: { is: { name: { like: "%Lim%" } } } } }), // rows, total
 *   ctx.query.orders({ name: "default", where: { status: { in: ["open", "held"] } }, aggregate: { count: true } }), // count: without by there are no rows
 *   ctx.query.invoices({ name: "default", where: { due_on: { lt: PlainDate.addDays(today, -7) } }, aggregate: { count: true, sum: ["net"], by: ["customer_id.name", { month: "due_on" }] } }) // rows of { key, count, sum }
 * ]);${writes ? CHANGE : ''}
 */
/** The name alone decides what a row holds: a read lists no fields and adds no joins. */
type Read = {
  name: Query; // one the catalogue lists
  omit?: Field[]; // fields and joins of that named query left out
  where?: Where; // every key must hold
  order_by?: Order | Order[]; // Order = Field | { [Field]: "asc" | "desc" } | { [Link]: { [Field]: "asc" } }; a period goes by its start: { slot: "asc" }
  limit?: number; // 1 to 10,000, the default; a page also ends at 4 MiB: first omit wide joins
  after?: Cursor | null; // the last page's next. In a loop through a function, else untyped: const page = (after: Cursor | null) => ctx.query.orders({ name: "default", after })
  search?: string | { [Index]: input }; // words rank the rows; an index, or { semantic: text }, only where the model lists one
  aggregate?: Aggregate; // totals instead of rows, never with omit, order_by or search
  as_of?: string; // as they were at this ISO instant, of ids its where names
};
/** Of the fields the named query's row shows. */
type Where = {
  [Field]: { eq | ne | lt | lte | gt | gte: value | { field: Field } } // an amount: number or text
    | { in: values } | { is_null: boolean } // all a file takes
    | { like: "%text%" } // a text field, ignores case
    | { has: value } // a list field
    | { contains: { [key]: value } } // an object field
    | { from | to | start | end: { gte | lt | …: value } } // a period field, by an end
    | { contains: "2026-01-31" } | { overlaps | contained_by | starts_within | ends_within: Period }; // or whole: Period = { from, to } of days | { start, end } of instants, both given
  [Link]: { eq: Id } | { in: Id[] } | { is_null: boolean }
    | { is: Where }; // of a link shown with braces, by the fields in them, always inside is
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
type Totals = { count: number; sum: { [Field]: string | null }; avg; min; max }; // aggregate: those asked for, no rows
type Groups = { rows: readonly (Totals & { key })[]; next }; // aggregate with by: no overall figure`;

/** Written values, by the kind the catalogue gives a field. */
const WRITES = `/** Values are written as rows show them, instants with a zone; a link is its id (to one of several models { model, id }), a file whole as a row or a tool answered it, null clears. */
type Save<Rows> = { [Model]: (rows: Rows, options?: { key?: string }) => Promise<Receipt> }; // key: to retry one write`;
/** What a write or a start answers. */
const RECEIPT = `type Receipt = { kind: "committed"; output; records: { model, id, revision }[] } | // nested rows too
  { kind: "pending_approval"; request_id; records }; // only of a write an approval may hold: return the receipt, test no kind`;

/** A call of `ctx` longer than this many characters is left to `describe_workspace`: every turn pays for the reference. */
const LONG_CALL = 500;

/** The members of `ctx` beside records, with what their types cannot say: `about` is for who holds a call that answers `answer`. */
const MEMBERS: readonly {
	readonly group:
		| 'runs'
		| 'logs'
		| 'audit'
		| 'settings'
		| 'web'
		| 'browser'
		| 'signed_in'
		| 'files'
		| 'convert'
		| 'geo';
	readonly answer?: keyof typeof CLIENT_ANSWERS;
	readonly about: string;
}[] = [
	{
		group: 'runs',
		answer: 'Run',
		about:
			'Automation runs, newest first, limit ≤500, no total; automation stands beside where, not in it: list({ automation: "close_month", where: { status: { eq: "failed" } }, limit: 5 }).'
	},
	{
		group: 'logs',
		answer: 'LogLine',
		about:
			"The log, newest first, of that level or worse, limit ≤200; its words are in event and attributes. Without admin: your own connection's, or a run's you see in full."
	},
	{
		group: 'audit',
		answer: 'AuditLine',
		about:
			'Who did what, newest first, limit ≤200: each write, start, approval and sign-in. All that anyone changed is one list({ category: "write", since }): no line, no change. Rows loaded with the workspace have no line. What was written is in get(id).payload.'
	},
	{
		group: 'settings',
		answer: 'Settings',
		about:
			'get answers { agent, retention, access, theme, alerts, signup, disabled_automations }. A set_* takes the keys it changes; the person confirms each.'
	},
	{ group: 'web', about: 'A public page as text; raw: its markup and links too.' },
	{
		group: 'browser',
		answer: 'BrowserSnapshot',
		about:
			'A browser of its own, unseen by the person, open until close, with its own sign-ins. text is the page with a [ref] on each control; find and from narrow it.'
	},
	{
		group: 'signed_in',
		answer: 'BrowserSnapshot',
		about:
			'The sites the person signed in to by hand and allowed, sites(), read as them; no other address opens, and it runs no script. The person confirms every act that is more than hover, scroll and wait: act([{ click: "e5" }], { site, what: "Confirm order 1042" }), one change to a call, what in their words; press takes { ref, key }. A sign-in page, or a page not shown: ask them to sign in again under My connections.'
	},
	{
		group: 'files',
		about:
			"Stored files, by the value a file field holds. get ≤4 MiB; put keeps a file as the person's."
	},
	{
		group: 'convert',
		about:
			'document saves one the person asked for: from markdown (Pandoc: separate blocks, pipe tables, data URI images, no wide tables; raw HTML only in html/epub; pptx: ## per slide), or a stored Office file to pdf. ingest reads a stored one.'
	},
	{ group: 'geo', about: 'Places; point is what a geolocation field takes.' }
];
type Member = (typeof MEMBERS)[number];
/** What one call's types cannot say, by its path. */
const NOTES: { readonly [path: string]: string } = {
	'browser.download':
		"keeps the file at a URL (media, PDF, HTML, CAD, data, ≤100 MiB) as the person's",
	'audit.list':
		'the assistant is no actor_kind: what it did stands under the member who asked, list({ category: "write", actor_id: ctx.actor.id })'
};
/** Whether the step holds the member of `ctx` at a path (`runs.stop`). */
type Held = (path: string) => boolean;
const REQUEST = `/**
 * A live request through a connection: ctx.request(row.id, op), row one of ctx.query.sys_integration({ name: "default", where: { integration: { eq: "<its integration>" } } }), whose state is "connected".
 * op: { method, path (under the connection's address), query?, headers?, body?, output: { kind: "json" } }, a database's { op: "read", table: { schema, name }, columns, where?, max_rows }, or an MCP server's { tool, input }. The person confirms each that changes something.
 */
ctx.request(to: InstanceId, op: object): Promise<Json>;`;
const parametersOf = (
	{ parameters }: ToolCall,
	said: (parameter: ToolCall['parameters'][number]) => string
) => parameters.map((one) => `${one.name}${one.optional ? '?' : ''}: ${said(one)}`).join(', ');
/** `ctx.logs.list`, `ctx.audit.list`, …: the call as its types have it, or of `ctx.settings` every one; undefined for another path. */
export const memberCall = (path: string): string | undefined => {
	const [, group = '', name] = path.split('.'),
		answer = MEMBERS.find((one) => one.group === group)?.answer,
		calls = Object.entries(CLIENT_MEMBERS).flatMap(([key, of]) =>
			key === `${group}.${name}` || (name === undefined && key.split('.')[0] === group)
				? of.map((call) => `ctx.${key}(${parametersOf(call, ({ type }) => type)}): ${call.answer}`)
				: []
		);
	return calls.length === 0
		? undefined
		: `${calls.join('\n')}${answer === undefined ? '' : `; ${answer} = ${CLIENT_ANSWERS[answer]}`}`;
};
/** `set_agent(change: { … })`: a call of `settings` by its name, for the note of a request that changes one. */
export const settingCall = (name: string): string => {
	const call = CLIENT_MEMBERS[`settings.${name}`]?.at(-1);
	return `ctx.settings.${name}(${call === undefined ? '' : parametersOf(call, ({ type }) => type)})`;
};
/** Whether the step holds a call that answers the group's `answer`, whose type the reference then names. */
const answers = (held: Held, { group, answer }: Member): boolean =>
	Object.entries(CLIENT_MEMBERS).some(
		([path, of]) =>
			path.startsWith(`${group}.`) &&
			held(path) &&
			of.some((call) => answer === undefined || call.answer.includes(answer))
	);
/**
 * A member of `ctx` as this step holds it, as its types have it; a long input by its keys. A very long one, and what
 * changes a setting, seldom called, is named alone: `describe_workspace` answers its shape.
 */
const memberLines = (held: Held, of: Member): readonly string[] => {
	const { group, about, answer } = of,
		whole = answers(held, of),
		named: string[] = [];
	const calls = Object.entries(CLIENT_MEMBERS).flatMap(([path, overloads]) => {
		const [name, member = ''] = path.split('.');
		if (name !== group || !held(path)) return [];
		if (group === 'settings' && whole && member !== 'get') {
			named.push(member);
			return [];
		}
		return overloads.map((call) => {
			const line = `${member}(${parametersOf(call, ({ type, keys }) => keys ?? type)}): ${call.answer};`,
				note = NOTES[path];
			if (line.length > LONG_CALL)
				return `${member}(${call.parameters.map((one) => one.name).join(', ')}): Promise<…>; // describe_workspace 'ctx.${path}'`;
			return note === undefined ? line : `${line} // ${note}`;
		});
	});
	if (named.length > 0)
		calls.push(
			`${named.join(' | ')}(input: Input /* describe_workspace 'ctx.settings' */): Promise<object>;`
		);
	if (calls.length === 0) return [];
	return [
		...(whole ? [`/** ${about} */`] : []),
		`ctx.${group}: {`,
		...calls.map((call) => `  ${call}`),
		'};',
		...(!whole || answer === undefined || answer === 'Settings'
			? []
			: [`type ${answer} = ${CLIENT_ANSWERS[answer]};`])
	];
};

/** The workspace's own records of what happened: a question in four asks one, so the reference tells their calls. */
const LEDGERS = ['history', 'approvals', 'runs', 'logs', 'audit'];
/**
 * What of `ctx` few scripts need, by name: what it is for, and the question by which System 1 says a request takes it. The
 * reference names each; its calls are told where a request needs them (`lookUp`), or by `describe_workspace`.
 */
const PARTS: { readonly [name: string]: { readonly use: string; readonly ask?: string } } = {
	settings: { use: 'workspace settings, members invited, notices' },
	sync_control: {
		use: 'refreshing a sync now',
		ask: 'Does the request ask to refresh a sync with an outside system?'
	},
	web: { use: 'reading a public page', ask: 'Does the request need a public web page?' },
	browser: {
		use: 'a browser of its own, and downloads',
		ask: 'Does the request need a public web page to be used or downloaded from, not only read?'
	},
	signed_in: {
		use: 'the outside sites the person signed in to, read as them',
		ask: 'Does the request need an outside site, portal or web account where the person has a sign-in of their own?'
	},
	files: {
		use: 'stored files: their bytes, pictures, saving one',
		ask: 'Does the request name an attached or stored file, photo or scan to work on, or ask for one to be saved?'
	},
	convert: {
		use: 'making or reading a document',
		ask: 'Does the request ask for a document such as a PDF or a report file?'
	},
	geo: {
		use: 'places and coordinates',
		ask: 'Does the request need the coordinates of an address?'
	},
	request: {
		use: 'a live request through a connection',
		ask: 'Does the request name an outside service, API or connected system to call?'
	}
};
const APPROVALS = (held: Held): string =>
	[
		'ctx.approvals: {',
		'  list(filter?: { model?: Model; records?: string[]; ids?: string[]; all?: boolean; limit?: number }): Promise<Approval[]>; // open ones unless all, no rows or total',
		'  get(id: string): Promise<Approval | null>;',
		...(held('approvals.decide')
			? [
					'  decide(id: string, decision: { revision: number; decision: "approve" | "reject" | "request_changes" | "withdraw"; reason?: string }): Promise<object>; // the person confirms'
				]
			: []),
		'};',
		`type Approval = ${CLIENT_ANSWERS.Approval};`
	].join('\n');
const HISTORY = `/** Oldest first. */
ctx.history(model: Model, id: Id, options?: { at: { instant: string } | { revision: number } }): Promise<Revision[]>;
type Revision = ${CLIENT_ANSWERS.Revision};`;
/** A part's calls as this step holds them; none for a name that is no part, or that the step does not hold. */
export const partOf = (held: Held, name: string): string | undefined => {
	switch (name) {
		case 'history':
			return HISTORY;
		case 'approvals':
			return APPROVALS(held);
		case 'sync_control':
			return held('sync_control')
				? 'ctx.sync_control(model: string, sync: string, input: Input /* describe_workspace "<model>.<sync>" */): Promise<Receipt>;'
				: undefined;
		case 'request':
			return held('request') ? REQUEST : undefined;
		default: {
			const member = MEMBERS.find(({ group }) => group === name),
				told = member === undefined ? [] : memberLines(held, member);
			return told.length === 0 ? undefined : told.join('\n');
		}
	}
};
const partsHeld = (held: Held) =>
	Object.entries(PARTS).filter(([name]) => partOf(held, name) !== undefined);
/** The parts this step holds and tells on demand, by name, with the question whether a request takes each. */
export const partsOf = (held: Held): { readonly [name: string]: string } =>
	Object.fromEntries(
		partsHeld(held).flatMap(([name, { ask }]) => (ask === undefined ? [] : [[name, ask]]))
	);

/** The reference in the system prompt: `ctx` as this step holds it, no call of it that the step does not. */
export const codeModeApi = (held: Held): string =>
	[
		reads(held('write')),
		...(held('write') ? [WRITES] : []),
		...(['write', 'run', 'sync_control'].some(held) ? [RECEIPT] : []),
		'declare const ctx: {',
		'  query.<model>(read: Read): Promise<Page>; // with aggregate Totals, with by in it Groups, typed exactly',
		...(held('write')
			? [
					`  /** Each saves its list, all or none. ≤${LIMITS.act.rows.toLocaleString('en-US')} rows, ≤${LIMITS.act.inputBytes / 1_048_576} MiB, one approval. */`,
					'  create: Save<NewRow[]>; // give id: crypto.randomUUID() to name it later in a transaction',
					'  update: Save<{ target: { id, revision }; set: Changes }[]>; // revision as last read',
					'  delete: Save<{ target: { id, revision } }[]>;',
					'  import: Save<{ rows: NewRow[]; on_conflict: "update" | "keep" | "refuse"; dry_run?: true }>; // matches rows by the model\'s key',
					'  transaction(writes: Write[], options?): Promise<Receipt>; // all or none: [ctx.create.orders([…]), ctx.update.customers([…])], not awaited'
				]
			: []),
		...(held('run')
			? [
					'  /** Starts an automation; the person confirms. A call answers its output, a job { kind, output: { id, ids } } at once. A list of inputs is one run each. */',
					'  run(automation: AutomationName, input: object | object[]): Promise<output | Receipt>;'
				]
			: []),
		'  /** The calls of these are told in the note [Looked up for this request] where it needs them. For another, first call describe_workspace { names: ["ctx.files"] }. */',
		...partsHeld(held).map(([name, { use }]) => `  ${name}; // ${use}`),
		'  clock(): { today: PlainDate; now: Instant };',
		'  actor: { kind, id, email, admin, teams, party }; policies: string[]; // values. actor.id: the person asking',
		'  // history, approvals, runs, logs and audit: below',
		'};',
		...LEDGERS.flatMap((name) => partOf(held, name) ?? []),
		`// Beside ctx a script has ${SCRIPT_VALUES.join(', ')} and ES2025: nothing else is there.`
	].join('\n');
