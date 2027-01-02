// What a `run_js` script of Norbius's has: `ctx`, the SDK's own members (`ScriptCtx`). What only Norbius has a use for (a file
// or a picture brought into its view, its memory, past messages) is a tool it calls itself, never a script's.
import type { PageFuselage } from '../page/page-fuselage.ts';
import type { Actor } from './access/actor.ts';
import type { QueryRead, Writer } from './ctx.ts';
import type { QueryName, ReadableName } from './names.ts';
import type { BrowserSnapshot, BrowserStep, IngestOptions } from '@norbital-ai/host-api';
import type {
	Browser,
	Call,
	DocumentOptions,
	DocumentSource,
	Files,
	Geo,
	Ingest,
	Request,
	Web
} from './runtime/facilities.ts';
import type { FileRef, FileText, Id } from './values.ts';
import type { WorkspaceClient } from './workspace-client.ts';

/**
 * `ctx` in a script: the page's own client (`PageFuselage`, `WorkspaceClient`), less what only a mounted page or a browser's
 * session has, and an automation's facilities. It writes as an automation does (`Writer`: no write goes on in the
 * background), and its `actor` is of the `Kind` it runs as. A file it makes is the person's own, so none takes a `for`.
 */
export type ScriptCtx<Kind extends Actor['kind'] = Actor['kind']> = Pick<
	PageFuselage,
	'query' | 'history' | 'run' | 'sync_control' | 'approvals' | 'clock' | 'policies'
> &
	WorkspaceClient &
	Writer & {
		readonly actor: Extract<Actor, { readonly kind: Kind }>;
		readonly request: Request;
		readonly web: Web;
		readonly geo: Geo;
		readonly browser: Omit<Browser, 'download'> & { download: Call<[url: string], FileRef> };
		/** The browser the person signed in to sites with by hand: it reads the sites they allowed; the person confirms each change there. */
		readonly signed_in: Pick<Browser, 'navigate' | 'snapshot' | 'close'> & {
			sites: Call<[], readonly string[]>;
			act: Call<
				[steps: readonly BrowserStep[], change?: { readonly site: string; readonly what: string }],
				BrowserSnapshot
			>;
			download: Call<[url: string], FileRef>;
		};
		readonly files: Omit<Files, 'put'> & {
			put: Call<[bytes: Uint8Array, options: { name: string; mime: string }], FileRef>;
		};
		readonly convert: {
			document: Call<[source: DocumentSource, options: DocumentOptions], FileRef>;
			ingest: Call<[file: FileText, options?: IngestOptions], Ingest>;
		};
	};

// ── the parts of what a call takes ──

/**
 * What `ctx.query.<C>` takes for the query `N`, as `describe_workspace` shows it: an order, an omission and a grouping take
 * the fields listed under `where`, which the compiler would spell out again for each.
 */
export type CodeModeQueryShown<
	C extends ReadableName,
	N extends QueryName<C> = QueryName<C>
> = Omit<QueryRead<C, N>, 'order_by' | 'aggregate' | 'omit'> & {
	readonly order_by?: "a field, { <field>: 'asc' | 'desc' }, { <link>: { <its field>: 'desc' } }, or a list of these";
	readonly omit?: "a list of what this read does without: '<field>', '<joined relation>' or '<joined relation>.<its field>'";
	readonly aggregate?: {
		readonly count?: true;
		readonly sum?: readonly Summed<C, N>[];
		readonly avg?: readonly Summed<C, N>[];
		readonly min?: 'a list of fields';
		readonly max?: 'a list of fields';
		readonly by?: 'a field, <link>.<its field>, { day | week | month | quarter | year: <date field> }, or a list of these';
	};
};
/** The model's own numbers a read sums; those of a link are `<link>.<its field>`. */
type Summed<C, N> =
	QueryRead<C, N> extends { readonly aggregate?: infer A }
		? NonNullable<A> extends { readonly sum?: readonly (infer F)[] }
			? Exclude<F, `${string}.${string}` | 'revision'>
			: never
		: never;

// ── script `input` ──

/** One conversation attachment entry in `input.files` inside a `run_js` script. */
export type CodeModeInputFile = {
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly type: string;
	readonly size: number;
	readonly bytes: Uint8Array;
};

/** What a `run_js` script's `input` holds beside the value it was given, whose own type its check adds: the files the call names, one or more. */
export type CodeModeScriptInput<HasFiles extends boolean = true> = HasFiles extends true
	? { readonly files: readonly [CodeModeInputFile, ...CodeModeInputFile[]] }
	: {};
