import { Validator } from '@cfworker/json-schema';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import { FacilityFailure, pixelSize, type PortFailure, ToolView } from '@norbital-ai/host-api';
import { sha256_hex, isJsonList, isJsonObject } from '@norbital-ai/store';
import { FOLDER_NOTES, role_at } from '../../../decl/layout.ts';
import type { Json } from '../../../decl/values.ts';
import { SYSTEM } from '../../../system/index.ts';
import { actor_ref } from '../../access/actor.ts';
import { queriesOf, readsAny } from '../../access/authority.ts';
import { routesApproval } from '../../approvals/lock.ts';
import type { Authority, Bindings, DeleteArm, Outcome, WriteArm } from '../../contracts.ts';
import { stableId } from '../../conversations/store.ts';
import type { EngineError } from '../../errors.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { midnight } from '../../query/eval.ts';
import type { Http } from '../../ports.ts';
import { MODEL_FILES, type ToolAnswer } from '../ai.ts';
import type { WorkspaceScope } from '../code-mode-scope.ts';
import { localTime, size } from '../context.ts';
import type { McpTool } from '../mcp.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { sourceLines, window } from '../ingest.ts';
import type { Receipt } from '../schema.ts';
import {
	APPROVE,
	LINE_CHARS,
	PAGE_BYTES,
	READ_LINES,
	TAIL_LINES,
	VERBS,
	type Spec,
	type ToolContext,
	type Validators,
	type OpenedFile
} from './types.ts';
import { failedAnswer } from './jobs.ts';

export const decodeView = Schema.decodeUnknownResult(ToolView);
const decodeJson = Schema.decodeUnknownOption(Schema.Json);

/** A tool handler's steps, as `AddTool` runs them. */
export type Handling = Effect.gen.Return<ToolAnswer, EngineError | PortFailure>;
/** What a tool's definition decodes its input to. */
export type InputOf<
	Tool extends { readonly decode: (input: unknown) => Effect.Effect<unknown, unknown> }
> = Effect.Success<ReturnType<Tool['decode']>>;

export const ok = (result: Json): ToolAnswer => ({ result });

export const err = (message: string): { result: Json } => ({ result: { error: message } });

type Settled = Extract<Outcome, { readonly kind: 'committed' | 'pending_approval' }>;
/** A write's or a start's receipt as the client answers it; one that did not happen fails, as the client's does. */
export const settled = (outcome: Outcome): Effect.Effect<Settled, PortFailure> => {
	switch (outcome.kind) {
		case 'committed': {
			const { kind, output, records } = outcome;
			return Effect.succeed({ kind, output, records });
		}
		case 'pending_approval':
			return Effect.succeed(outcome);
		case 'refused': {
			const { message, field, row, rows, rule } = outcome,
				at = [
					...(field === undefined ? [] : [`field ${field}`]),
					...(row === undefined ? [] : [`row ${row}`]),
					...(rows === undefined ? [] : [`rows ${rows.join(', ')}`]),
					...(rule === undefined ? [] : [`by ${rule}`])
				].join(', ');
			return FacilityFailure.invalid(at === '' ? message : `${message} (${at})`);
		}
		case 'conflict':
			return FacilityFailure.invalid(
				`Another write changed these records since they were read: ${outcome.records.map(({ model, id }) => `${model} ${id}`).join(', ')}. Read them again.`
			);
		case 'unknown':
			return FacilityFailure.invalid(
				`Whether ${outcome.invocation} was written could not be confirmed. Read the records before you write again.`
			);
	}
};

export const guard = (
	work: Effect.Effect<ToolAnswer, EngineError | PortFailure>
): Effect.Effect<ToolAnswer> =>
	work.pipe(Effect.catch((error) => Effect.succeed({ result: failedAnswer(error) })));

const PACKAGES =
	': installed packages are outside the workspace: workspace_lang reads their types.';

export const outsideSource = (asked: string, path: string): string | undefined => {
	if (path.split('/').includes('node_modules')) return `${asked}${PACKAGES}`;
	return before(path, '/') === '.norbital'
		? `${asked}: the build writes .norbital from your source (a model's binding from its +model.ts) and it is never read: workspace_lang reads its types.`
		: undefined;
};

export const sourcePath = (path: string) =>
	path
		.split('/')
		.filter((part) => part !== '' && part !== '.')
		.reduce<string[]>((at, part) => (part === '..' ? at.slice(0, -1) : [...at, part]), [])
		.join('/');

export const truncatedNote = (shown: number) =>
	`(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`;

export const linePage = (
	text: string,
	offset = 1,
	limit = READ_LINES,
	format: 'html' | 'text' = 'html'
) => {
	const from = Math.max(1, offset),
		w = window(text, from, from + Math.min(Math.max(1, limit), READ_LINES) - 1, undefined, format);
	return from > w.total
		? { error: `Offset ${from} is out of range (${w.total} lines)` }
		: { window: w };
};

/** The first line a read shows: `offset`, counted from the end below 0; past the end, where the file's last lines start. */
const firstLine = (total: number, offset = 1, limit: number) => {
	if (offset < 0) return Math.max(1, total + 1 + offset);
	if (offset > total) return Math.max(1, total + 1 - Math.min(limit, TAIL_LINES));
	return Math.max(1, offset);
};

const clipped = (line: string) =>
	line.length > LINE_CHARS
		? `${line.slice(0, LINE_CHARS)}... (line truncated to ${LINE_CHARS} chars)`
		: line;

/** At most `most` numbered lines from `from`, and no more than a page's bytes unless the first alone is. */
const numberedLines = (all: readonly string[], from: number, most: number): readonly string[] => {
	const lines: string[] = [];
	let bytes = 0;
	for (const [at, raw] of all.slice(from - 1, from - 1 + most).entries()) {
		const line = `${from + at}: ${clipped(raw)}`;
		bytes += size(line);
		if (at > 0 && bytes > PAGE_BYTES) break;
		bytes += 1;
		lines.push(line);
	}
	return lines;
};

const continued = (next: number, total: number) =>
	next > total ? [] : [`[Output truncated. Continue reading with offset: ${next}]`];

export const filePage = (path: string, text: string, offset?: number, limit = READ_LINES) => {
	const all = sourceLines(text),
		total = all.length,
		from = firstLine(total, offset, limit),
		lines = numberedLines(all, from, Math.min(limit, READ_LINES)),
		next = from + lines.length;
	const shown = lines.length === 0 ? '0 lines' : `lines ${from}-${next - 1}`,
		past =
			offset === undefined || offset <= total
				? ''
				: ` (offset ${offset} is past the end; the file has ${total} ${total === 1 ? 'line' : 'lines'})`;
	return [`Read file ${path}, ${shown}${past}`, ...lines, ...continued(next, total)].join('\n');
};

/** The names directly in the folder `path`: its folders, each ending in `/`, then its files. */
const entriesIn = (path: string, files: readonly string[]): readonly string[] => {
	const prefix = path === '' ? '' : `${path}/`,
		inside = files
			.filter((file) => file.startsWith(prefix))
			.map((file) => file.slice(prefix.length)),
		folders = inside.filter((file) => file.includes('/')).map((file) => `${before(file, '/')}/`);
	return [folders, inside.filter((file) => !file.includes('/'))].flatMap((names) =>
		[...new Set(names)].sort((a, b) => a.localeCompare(b))
	);
};

export const directoryPage = (
	path: string,
	files: readonly string[],
	offset = 1,
	limit = READ_LINES
) => {
	const entries = entriesIn(path, files),
		from = Math.max(1, offset),
		shown = entries.slice(from - 1, from - 1 + Math.min(limit, READ_LINES)),
		next = from + shown.length;
	return [
		`Read directory ${path || '.'}, ${shown.length === 0 ? '0 entries' : `entries ${from}-${next - 1}`}`,
		...shown,
		...continued(next, entries.length)
	].join('\n');
};

const grepHeading = (count: number, truncated: boolean) => {
	if (truncated) return `Showing ${count} matching lines (more exist)`;
	return count === 0 ? 'No matches found' : `Found ${count} matches`;
};

export const grepAnswer = (
	hits: readonly { readonly path: string; readonly line: number; readonly text: string }[],
	truncated: boolean
) => {
	// each file's hits under its path, a blank line before every file but the first
	const lines = hits.flatMap(({ path, line, text }, at) => [
		...(path === hits[at - 1]?.path ? [] : ['', `${path}:`]),
		`  Line ${line}: ${text}`
	]);
	return [
		grepHeading(hits.length, truncated),
		...lines.slice(1),
		...(truncated ? ['', truncatedNote(hits.length)] : [])
	].join('\n');
};

/** What a glob's tokens match; any other is itself. */
const GLOB: { readonly [token: string]: string } = {
	'**/': '(?:.*/)?',
	'**': '.*',
	'*': '[^/]*',
	'?': '[^/]',
	'{': '(?:'
};
/** Inside braces a comma parts the choices and `}` ends them; outside, both are themselves. */
const BRACED: { readonly [token: string]: string } = { ',': '|', '}': ')' };

/** A glob as ripgrep's `--glob` reads it: `**`, `*`, `?` and `{a,b}`; with no `/` it matches at any depth. */
export const globRegExp = (glob: string) => {
	const rooted = glob.includes('/') ? glob.replace(/^\.?\//, '') : `**/${glob}`;
	let braces = 0;
	const regex = rooted.replace(/\*\*\/?|[*?{},.+^$()|\\[\]]/g, (token) => {
		const braced = braces > 0 ? BRACED[token] : undefined;
		if (token === '{') braces++;
		if (braced === ')') braces--;
		return braced ?? GLOB[token] ?? `\\${token}`;
	});
	// a brace left open closes at the end
	return new RegExp(`^${regex}${')'.repeat(braces)}$`);
};

/** What a path of the tree is for: its role, said once by the first file that has it, else its folder's note. */
const treeNote = (path: string, noted: Set<string>): string | undefined => {
	const role = path.endsWith('/') ? undefined : role_at(path);
	if (role === undefined || noted.has(role.role)) return FOLDER_NOTES[path];
	noted.add(role.role);
	return role.note;
};

const INNER = { branch: '├── ', stem: '│   ' } as const;
const LAST = { branch: '└── ', stem: '    ' } as const;

/** The lines of a folder's `files`, each named from that folder, whose own path is `path`. */
const treeLines = (
	files: readonly string[],
	path: string,
	indent: string,
	noted: Set<string>
): readonly string[] => {
	const entries = Map.groupBy(files, (file) => before(file, '/')),
		names = [...entries.keys()].sort();
	return names.flatMap((name, at) => {
		const { branch, stem } = at === names.length - 1 ? LAST : INNER,
			inside = (entries.get(name) ?? [])
				.filter((file) => file !== name)
				.map((file) => file.slice(name.length + 1)),
			shown = inside.length === 0 ? name : `${name}/`,
			note = treeNote(`${path}${shown}`, noted);
		return [
			`${indent}${branch}${shown}${note ? `  ${note}` : ''}`,
			...treeLines(inside, `${path}${shown}`, `${indent}${stem}`, noted)
		];
	});
};

export const sourceTree = (files: readonly string[]): string =>
	['/  <- cwd', ...treeLines(files, '', '', new Set())].join('\n');

const deletesChild = (row: Json): boolean =>
	isJsonObject(row) &&
	isJsonObject(row['set']) &&
	Object.values(row['set']).some((v) => isJsonObject(v) && v['delete'] !== undefined);
const sweepingRows = (input: Json | undefined): boolean =>
	isJsonList(input) && (input.length > 1 || input.some(deletesChild));
const sweepingImport = (input: Json | undefined): boolean =>
	isJsonObject(input) &&
	input['dry_run'] !== true &&
	((isJsonList(input['rows']) && input['rows'].length > 1) || isJsonObject(input['prune']));

/**
 * A write refused where no person can confirm it: a delete, a batch of more than one row, an import that prunes, or an
 * update that deletes a child.
 */
export const sweeping = (callable: string, input: Json | undefined): boolean => {
	switch (callable.slice(callable.lastIndexOf('.') + 1)) {
		case 'delete':
			return true;
		case 'import':
			return sweepingImport(input);
		case 'create':
		case 'update':
			return sweepingRows(input);
		default:
			return false;
	}
};

/** Whether the person's scripts reach outside the workspace: staff in the app, whose policies say so. */
export const reachesWeb = ({ authority: a, inApp }: ToolContext): boolean =>
	inApp &&
	a.actor.kind === 'member' &&
	!a.actor.external &&
	(a.admin || a.capabilities.tools.includes('http'));

/** What a skill's file fetches with. */
export const scriptHttp = (x: ToolContext): Http['Service'] | undefined => {
	const {
		beforeCall,
		engine: { http }
	} = x;
	if (http === undefined || !reachesWeb(x)) return undefined;
	return beforeCall === undefined
		? http
		: {
				fetch: (request, options) => Effect.andThen(beforeCall, () => http.fetch(request, options))
			};
};

export const readsOnly = (http: Http['Service']): Http['Service'] => ({
	fetch: (request, options) =>
		['GET', 'HEAD'].includes(request.method.toUpperCase())
			? http.fetch(request, options)
			: Effect.fail(
					FacilityFailure.invalid(
						`a ${request.method.toUpperCase()} needs http: 'send', which the person confirms`
					)
				)
});

export const before = (text: string, separator: string) => {
	const at = text.indexOf(separator);
	return at < 0 ? text : text.slice(0, at);
};

export function skillOf(text: string): { description: string; body: string } {
	const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text);
	const description =
		fm?.[1] === undefined ? '' : (/^description:\s*(.*)$/m.exec(fm[1])?.[1] ?? '').trim();
	return { description, body: fm === null ? text : text.slice(fm[0].length) };
}

/** The built-in models an administrator reads without a grant: members, teams, invitations, connections, envoys and their channels, the workspace. */
const ADMIN_READS: ReadonlySet<string> = new Set([
	'sys_user',
	'sys_team',
	'sys_invitation',
	'sys_integration',
	'sys_envoy',
	'sys_envoy_channel',
	'sys_workspace'
]);

/**
 * The read queries of `root` the actor may read (`default` first, then the named ones in declaration order). An
 * administrator reads every workspace model and `ADMIN_READS`; another built-in model only through a grant.
 */
export function readQueries(m: EngineManifest, a: Authority, root: string): readonly string[] {
	if (root === 'sys_run') return [];
	const administered = !Object.hasOwn(SYSTEM.models, root) || ADMIN_READS.has(root);
	return queriesOf(m, root).filter((query) =>
		(a.models[root]?.read[query]?.[root] ?? []).some(
			(arm) => administered || arm.policy !== '$admin'
		)
	);
}

export const queryLayers = (m: EngineManifest, root: string, query: string) => {
	const spec = layered(m).exposures[root];
	return spec?.queries[query] ?? {};
};

/**
 * What the actor may read: each read root (a model with `read`, never the run ledger) with a query it may read, with
 * every layer path those queries declare.
 */
export function readPaths(m: EngineManifest, a: Authority): string[] {
	return Object.keys(layered(m).exposures).flatMap((root) => [
		...new Set(readQueries(m, a, root).flatMap((query) => Object.keys(queryLayers(m, root, query))))
	]);
}

/** The relations directly below `path` among layer paths: `lines` below `orders` in `orders.lines` and `orders.lines.item`. */
export const relationsBelow = (paths: readonly string[], path: string): readonly string[] =>
	paths
		.filter((one) => one.startsWith(`${path}.`))
		.map((one) => one.slice(path.length + 1))
		.filter((relation) => !relation.includes('.'));

/** The grants under which the actor writes `model` by `verb`; an import writes as a create or an update. */
export const writeArms = (
	a: Authority,
	model: string,
	verb: (typeof VERBS)[number]
): readonly (WriteArm | DeleteArm)[] => {
	const grants = a.models[model];
	if (grants === undefined) return [];
	return verb === 'import' ? [...grants.create, ...grants.update] : grants[verb];
};

export function mayDecide(m: Engine['manifest'], a: Authority): boolean {
	return (
		a.actor.kind === 'member' &&
		!a.actor.external &&
		Object.values(m.policies).some((policy) => Object.values(policy.grants).some(routesApproval))
	);
}

/** A sync this actor may start: a file sync's modes (`import` writes, `template` and `export` read); a refresh has none. */
export type Sync = {
	readonly model: string;
	readonly sync: string;
	readonly modes: readonly ('import' | 'template' | 'export')[];
};

const syncModes = (a: Authority, model: string): Sync['modes'] => [
	...(a.admin || writeArms(a, model, 'import').length > 0 ? (['import'] as const) : []),
	...(readsAny(a, model) ? (['template', 'export'] as const) : [])
];

/**
 * The syncs a member may start (`Callables.sync_control`): a file sync's import where they write the model, its template
 * and export where they read it, and a refresh from another system where a policy or administration lets them.
 */
export const syncsFor = (m: EngineManifest, a: Authority): Sync[] => {
	if (a.actor.kind !== 'member') return [];
	return Object.entries(m.exposures).flatMap(([model, spec]) =>
		Object.entries(spec.syncs ?? {}).flatMap(([sync, entry]): Sync[] => {
			if (entry.with !== 'file')
				return entry.read === true &&
					readsAny(a, model) &&
					(a.admin || a.capabilities.syncs.includes(`${model}.${sync}`))
					? [{ model, sync, modes: [] }]
					: [];
			const modes = syncModes(a, model);
			return modes.length === 0 ? [] : [{ model, sync, modes }];
		})
	);
};

/** What the actor reaches of the workspace, as its Code Mode types and declarations show it. */
export const workspaceScope = (
	m: EngineManifest,
	a: Authority,
	acts: ReadonlyMap<string, Spec>,
	automations: readonly string[],
	syncs: readonly Sync[],
	settings: 'none' | 'own' | 'workspace' = a.admin ? 'workspace' : 'own'
): WorkspaceScope => {
	const writable: WorkspaceScope['writable'] = (model, verb, path) => {
		const arms = a.admin
			? [layered(m).exposures[model]?.[verb]?.columns ?? {}]
			: (a.models[model]?.[verb] ?? []).map((arm) => arm.columns);
		return new Set(
			arms.flatMap((columns) => [
				...(columns[path] ?? []),
				...relationsBelow(Object.keys(columns), path)
			])
		);
	};
	return {
		writable,
		acts: new Set(acts.keys()),
		automations: new Set(automations),
		syncs: new Set(syncs.map((one) => `${one.model}.${one.sync}`)),
		settings
	};
};

/** Whether `model` takes `verb` at all: an import needs its create, and a key to match rows by. */
const declares = (m: EngineManifest, model: string, verb: (typeof VERBS)[number]): boolean => {
	const exposure = m.exposures[model];
	return verb === 'import'
		? exposure?.create !== undefined && (m.models[model]?.key?.length ?? 0) > 0
		: exposure?.[verb] !== undefined;
};

export function callablesFor(m: EngineManifest, a: Authority): Map<string, Spec> {
	const acts = new Map<string, Spec>();
	for (const model of Object.keys(m.exposures)) {
		const spec: Spec =
			Object.hasOwn(SYSTEM.models, model) && model !== 'sys_user' ? { confirm: true } : {};
		const verbs = VERBS.filter(
			(verb) => declares(m, model, verb) && (a.admin || writeArms(a, model, verb).length > 0)
		);
		for (const verb of verbs) acts.set(`${model}.${verb}`, spec);
	}
	if (mayDecide(m, a)) acts.set(APPROVE, { confirm: true });
	return acts;
}

/**
 * The step's facts, in the closing note (the system prompt names the identity): what a row read just now does not say of
 * itself (that its day is behind, whose clock its times are on, what its amounts are in), and an envoy's sender.
 */
export function turnFacts(e: Engine, a: Authority, b: Bindings, tz?: string): string {
	const x = a.actor,
		{ tz: wtz, currency } = e.manifest.workspace,
		zone = tz ?? wtz,
		offset = DateTime.zonedOffsetIso(DateTime.makeZonedUnsafe(b.now, { timeZone: zone }));
	return (
		`Now: ${localTime(b.now, wtz)} (${wtz}, ${b.now}; the day begins ${midnight(b.today, wtz)})${tz === undefined || tz === wtz ? '' : `; theirs ${localTime(b.now, tz)} (${tz})`}. An earlier date is past, not upcoming or current, whatever a state says. Say times in ${zone}${zone === 'UTC' ? ', as rows hold them' : ` (${offset} now): rows hold them in UTC`}.` +
		(currency === undefined ? '' : ` Money is in ${currency} unless its line or row says else.`) +
		(x.kind === 'envoy'
			? ` The newest message is from ${x.sender}${x.linked === undefined ? '' : `, linked to ${x.linked.email ?? x.linked.id} (member id ${x.linked.id})`}.`
			: '')
	);
}

export function receipt(receipts: Receipt[], callable: string, o: Outcome): void {
	if (o.kind !== 'committed' && o.kind !== 'pending_approval') return;
	const records = o.records.map(({ model, id }) => ({ model, id }));
	receipts.push(
		o.kind === 'committed'
			? { outcome: 'committed', callable, records }
			: { outcome: 'pending_approval', callable, request_id: o.request_id, records }
	);
}

export const requestId = (
	x: Pick<ToolContext, 'authority' | 'turn'> & { readonly conv: { readonly id: string } },
	call: string,
	key?: string
) =>
	stableId(
		'agent.run',
		actor_ref(x.authority.actor),
		x.conv.id,
		...(key === undefined ? [x.turn, call] : [key])
	);

const wholePicture = ({ part }: OpenedFile) => part !== true;
const openedNow = ({ call }: OpenedFile) => call === undefined;
/**
 * Puts a file in the turn's view. Where there is no room, enlarged parts go first and then what earlier calls opened:
 * the model can open either again.
 */
export const attach = (files: OpenedFile[], file: OpenedFile): 'shown' | 'none' => {
	if (file.id !== undefined && files.some((f) => f.id === file.id)) return 'shown';
	const room = () =>
		files.length < MODEL_FILES.count &&
		files.reduce((sum, f) => sum + f.bytes.byteLength, file.bytes.byteLength) <= MODEL_FILES.bytes;
	for (const stays of file.part === true ? [] : [wholePicture, openedNow])
		if (!room()) files.splice(0, files.length, ...files.filter(stays));
	if (!room()) return 'none';
	files.push(file);
	return 'shown';
};

const ATTACHED = {
	shown: 'in view for the rest of this turn',
	enlarged:
		'in view for the rest of this turn as four pictures, the whole and its three parts enlarged: read it from them',
	none: 'not shown: too many images at once'
} as const;

/** What the model is told of a picture in its view: the file's own size, which the view may show scaled down, and how. */
export const told = (picture: Uint8Array, seen: keyof typeof ATTACHED): string => {
	const size = pixelSize(picture);
	return `${size === undefined ? '' : `${size.width}×${size.height} px, `}${ATTACHED[seen]}`;
};

export const validatorOf = (json: { readonly [k: string]: Json }) => {
	const validator = new Validator(json, '2020-12', false);
	return (value: unknown): Json | string => {
		const checked = Result.try(() => validator.validate(value));
		if (Result.isSuccess(checked) && !checked.success.valid)
			return `Invalid input: ${checked.success.errors.map((error) => `${error.instanceLocation}: ${error.error}`).join('; ')}`;
		return Option.getOrElse(decodeJson(value), () => 'Invalid input: not JSON');
	};
};

export const validatorFor = (validators: Validators, input: { readonly [key: string]: Json }) => {
	const valid = validators.get(input) ?? validatorOf(input);
	validators.set(input, valid);
	return valid;
};
