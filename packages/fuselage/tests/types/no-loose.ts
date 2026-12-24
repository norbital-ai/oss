// Nothing Fuselage hands a workspace or a Norbius script infers as `any` or `unknown`: what a model declares, every
// surface answers. `LooseAt` names the paths that do not; each surface below must name none.
import type { BigDecimal, Effect } from 'effect';
import type { BoardProps, FormProps, RecordOf, TableProps } from '@norbital-ai/ui';
import type { CodeModeReadAnswer } from '../../src/decl/code-mode.ts';
import type { ReadAnswer } from '../../src/decl/ctx.ts';
import type { AuthoredModelName, AutomationName, ReadableName } from '../../src/decl/names.ts';
import type {
	AutomationCtx,
	CreateInput,
	ListRow,
	Row,
	StartInput,
	StartOutput,
	StoredRow,
	UpdateInput,
	WriteCtx
} from '../../src/index.ts';
import type { PageContext } from '../../src/page/index.ts';
import type { TestEngine } from '../../src/tooling/test-engine.ts';
import './registry.ts';

type Leaf = string | number | bigint | boolean | symbol | null | undefined | Date | Uint8Array | BigDecimal.BigDecimal;
/** Where `T` holds `any` or `unknown`: a path per place, `never` for none. JSON is a type of its own, and passes. */
type LooseAt<T, At extends string = '', Deep extends readonly 0[] = []> = unknown extends T
	? `${At} is loose`
	: Deep['length'] extends 5
		? never
		: T extends Leaf
			? never
			: T extends readonly (infer I)[]
				? LooseAt<I, `${At}[]`, [...Deep, 0]>
				: T extends (...args: never) => infer R
					? unknown extends R
						? `${At}() is loose`
						: never
					: T extends object
						? { [K in keyof T & string]: LooseAt<T[K], `${At}.${K}`, [...Deep, 0]> }[keyof T & string]
						: never;
/** What is wrong with a surface: a loose path, or nothing to look at. */
type Found<Surface> = [Surface] extends [never] ? 'names nothing' : LooseAt<Surface>;
const typed = <Surface>(..._found: [Found<Surface>] extends [never] ? [] : [Found<Surface>]): void => {};

// the check itself finds what it is for
// @ts-expect-error a loose field is named by its path
typed<{ readonly rows: readonly { readonly total: unknown }[] }>();
// @ts-expect-error
typed<{ readonly a: { readonly b: any } }>();
// @ts-expect-error so is a surface that is not there
typed<never>();

// ── a model's rows and inputs, every model ──
type Each<M extends string, Of extends { [K in M]: unknown }> = { [K in M]: Of[K] };
typed<Each<ReadableName, { [M in ReadableName]: Row<M> }>>();
typed<Each<ReadableName, { [M in ReadableName]: ListRow<M> }>>();
typed<Each<ReadableName, { [M in ReadableName]: StoredRow<M> }>>();
typed<{ [M in AuthoredModelName]: CreateInput<M> }>();
typed<{ [M in AuthoredModelName]: UpdateInput<M> }>();
typed<{ [M in ReadableName]: RecordOf<M> }>();
typed<{ [A in AutomationName]: { input: StartInput<A>; output: StartOutput<A> } }>();

// ── what a body is given, and what a read answers it ──
typed<{ [M in AuthoredModelName]: WriteCtx<M> }>();
typed<{ automation: AutomationCtx; page: PageContext }>();
type Asked = {
	readonly orders: { readonly customer: {}; readonly lines: {} };
	readonly customers: { readonly aggregate: { readonly by: 'tier'; readonly count: true; readonly max: readonly ['created_at'] } };
	readonly sites: { readonly history: true; readonly approvals: true };
};
typed<ReadAnswer<Asked>>();

// ── a script's reads, as Norbius holds them ──
type Everything = {
	readonly reads: { readonly [M in ReadableName]: 'default' };
	readonly acts: {};
	readonly automations: AutomationName;
	readonly syncs: {};
	readonly ledgers: '$runs' | '$approvals' | '$logs' | '$audit';
	readonly settings: 'none';
	readonly tools: never;
};
typed<CodeModeReadAnswer<Everything, Asked>>();
typed<CodeModeReadAnswer<Everything, { readonly mine: { readonly model: 'orders'; readonly customer: {} } }>>();
typed<CodeModeReadAnswer<Everything, { readonly $runs: {}; readonly $approvals: {}; readonly $logs: {}; readonly $audit: {} }>>();

// ── what a view hands the page back ──
type Given<Callback> = Callback extends (...args: infer P) => unknown ? P : never;
type Summary = NonNullable<FormProps<'orders'>['sections']>[number]['summary'];
typed<{
	[P in 'values' | 'record' | 'fields']: FormProps<'orders'>[P];
}>();
typed<Given<Summary>>();
typed<Given<NonNullable<NonNullable<TableProps<'orders'>['actions']>[number]['run']>>>();
typed<Given<NonNullable<BoardProps<'orders'>['on_open']>>>();

// ── the test kit ──
type Kit = TestEngine['Service'];
declare const who: Effect.Success<ReturnType<Kit['as']>>;
declare const order: Row<'orders'>['id'];
const render = () => who.run('render', { order }),
	revisions = () => who.history('orders', order),
	stored = () => who.query({ orders: { customer: {} } });
typed<Effect.Success<ReturnType<typeof render>>>();
typed<Effect.Success<ReturnType<typeof revisions>>>();
typed<Effect.Success<ReturnType<typeof stored>>>();
