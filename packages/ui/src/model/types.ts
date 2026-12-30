import type { Value } from '@norbital-ai/store/kind';
import type { Json } from '@norbital-ai/store';
import type { OrderBy } from '../filter/order.js';
export type Values = { readonly [field: string]: Value };
export type Row = Values & { readonly id: string };
/** A page of rows and its cursor; a read request root's page also counts every row it matches (`total`). */
export type Page<T = Row> = { rows: readonly T[]; next: string | null; total?: number };
/**
 * The workspace's names as its views see them. Empty here, so ui stays workspace-agnostic: `@norbital-ai/fuselage` fills
 * `names` from the workspace's generated index, and `of`, `columns`, `values`, `record` and ids are then checked per
 * model. Unfilled (a host, ui's own tests), any name and any row goes.
 */
export interface Workspace {}
type Loose = {
	models: {
		[c: string]: {
			row: Row;
			record: Row;
			insert: { readonly [field: string]: Json };
			where: { readonly [key: string]: Json };
			order_by: OrderBy;
		};
	};
	automations: { [a: string]: Values };
};
type Shape = {
	models: {
		[c: string]: { row: Values; record: Values; insert: Values; where: unknown; order_by: unknown };
	};
	automations: { [a: string]: Values };
};
type Unusable = { models: {}; automations: {} };
type Names = Workspace extends { names: infer N }
	? [N] extends [never]
		? Loose
		: unknown extends N
			? Unusable
			: N extends Shape
				? N
				: Unusable
	: Loose;
type Models = Names['models'];
export type ModelKey = keyof Models & string;
/** A model, or caller-owned rows. */
export type ViewSource<R extends Values = Values> = ModelKey | readonly R[];
/** The row proved by the actual source supplied to a view. */
export type SourceRow<S> = S extends string
	? RowOf<S> & Values
	: S extends readonly (infer R extends Values)[]
		? R
		: Values;
/** A model's declared cells, including many layers; other sources retain their own row fields. */
export type SourceColumns<S> = S extends string
	? RecordOf<S> & { readonly [M in ManyOf<S>]: readonly Row[] }
	: SourceRow<S>;
/**
 * A model's row as a view's read returns it (json, custom and file fields only when selected), its whole row as a
 * record view reads it, its create input, its filter and its sort.
 */
export type RowOf<C> = C extends keyof Models ? Models[C]['row'] : Row;
/** A model's whole row as a record view reads it. */
export type RecordOf<C> = C extends keyof Models ? Models[C]['record'] : Row;
/** A model's many-relations a view may name as a column (read with their labels, one statement). */
export type ManyOf<C> = C extends keyof Models
	? Models[C] extends { many: infer M extends string }
		? M
		: never
	: never;
/** A model's create input. */
export type InsertOf<C> = C extends keyof Models ? Models[C]['insert'] : Values;
export type WhereOf<C> = C extends keyof Models
	? Models[C]['where']
	: Loose['models'][string]['where'];
export type OrderByOf<C> = C extends keyof Models
	? Models[C]['order_by']
	: Loose['models'][string]['order_by'];
export type FieldOf<C> = C extends unknown ? keyof RowOf<C> & string : never;
export type RecordFieldOf<C> = C extends unknown ? keyof RecordOf<C> & string : never;
export type IdOf<C> = C extends unknown
	? RowOf<C> extends { readonly id: infer I extends string }
		? I
		: string
	: never;
/** A declared automation and its input as a native start form sees them. */
export type AutomationKey = keyof Names['automations'] & string;
/** A declared automation's input, as a native start form sees it. */
export type AutomationInputOf<N> = N extends keyof Names['automations']
	? Names['automations'][N]
	: Values;

// ── Policy-aware view narrowing (augmented by `@norbital-ai/fuselage/page` via `Workspace['policies']`) ──

type PolicyViewTableShape = {
	readonly [policy: string]: {
		readonly readable: object;
		readonly creatable: object;
		readonly automations: object;
		readonly models: {
			readonly [model: string]: {
				readonly row: object;
				readonly columns: object;
				readonly where: unknown;
			};
		};
	};
};

type PolicyTable = Workspace extends { policies: infer P }
	? [P] extends [never]
		? never
		: P extends PolicyViewTableShape
			? P
			: never
	: never;

type UnionToIntersection<U> = [U] extends [never]
	? unknown
	: (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void
		? I
		: never;

/** Policy bound carried by a typed `PageContext<P>` (`never` for `AdminPageContext` or plain `UiContext`). */
export type PolicyOf<Ctx> = Ctx extends { readonly __policy: () => infer P } ? P : never;

/** Models readable by every policy in `P` (falls back to `ModelKey` for admin/plain `UiContext` or unaugmented UI). */
export type PolicyReadableModel<P> = [PolicyTable] extends [never]
	? ModelKey
	: [P] extends [never]
		? ModelKey
		: [P] extends [keyof PolicyTable]
			? keyof PolicyTable[P]['readable'] & ModelKey
			: never;

/** Models creatable by every policy in `P`. */
export type PolicyCreatableModel<P> = [PolicyTable] extends [never]
	? ModelKey
	: [P] extends [never]
		? ModelKey
		: [P] extends [keyof PolicyTable]
			? keyof PolicyTable[P]['creatable'] & ModelKey
			: never;

/** Automations startable by every policy in `P`. */
export type PolicyStartableAutomation<P> = [PolicyTable] extends [never]
	? AutomationKey
	: [P] extends [never]
		? AutomationKey
		: [P] extends [keyof PolicyTable]
			? keyof PolicyTable[P]['automations'] & AutomationKey
			: never;

/** Row fields readable by every policy in `P` for model `C` (used by `Board`/`Map` card snippets). */
export type PolicyModelRowOf<C, P> = [PolicyTable] extends [never]
	? RowOf<C>
	: [P] extends [never]
		? RowOf<C>
		: [P] extends [keyof PolicyTable]
			? [C] extends [keyof PolicyTable[P]['models']]
				? PolicyTable[P]['models'][C]['row']
				: never
			: never;

/** Row fields readable by every policy in `P` for source `S` (local row arrays pass through unchanged). */
export type PolicyRowIn<S, P> = [PolicyTable] extends [never]
	? SourceRow<S>
	: S extends string
		? [P] extends [never]
			? SourceRow<S>
			: [P] extends [keyof PolicyTable]
				? [S] extends [keyof PolicyTable[P]['models']]
					? PolicyTable[P]['models'][S]['row']
					: never
				: never
		: SourceRow<S>;

/** Column definitions readable by every policy in `P` for source `S`. */
export type PolicyColumnsIn<S, P> = [PolicyTable] extends [never]
	? SourceColumns<S>
	: S extends string
		? [P] extends [never]
			? SourceColumns<S>
			: [P] extends [keyof PolicyTable]
				? [S] extends [keyof PolicyTable[P]['models']]
					? PolicyTable[P]['models'][S]['columns']
					: never
				: never
		: SourceColumns<S>;

/** Shared field names readable by every policy in `P` on model `C`. */
export type PolicyFieldOf<C, P> = [PolicyTable] extends [never]
	? FieldOf<C>
	: keyof PolicyRowIn<C, P> & string;
export type PolicyRecordFieldOf<C, P> = [PolicyTable] extends [never]
	? RecordFieldOf<C>
	: keyof PolicyColumnsIn<C, P> & string;

/** Policy-constrained `of` prop for `Board` / `Map`. */
export type PolicyReadModelOf<C, P> = [PolicyTable] extends [never]
	? C
	: C & PolicyReadableModel<P>;

/** Policy-constrained `of` prop for `RecordShell`. */
export type PolicyRecordModelOf<C, P> = [PolicyTable] extends [never]
	? C
	: C & (PolicyReadableModel<P> | PolicyCreatableModel<P>);

/** Policy-constrained `of` prop for `Form`. */
export type PolicyFormSourceOf<S, P> = [PolicyTable] extends [never]
	? S
	: S &
			(S extends { automation: string }
				? { automation: PolicyStartableAutomation<P> }
				: PolicyReadableModel<P> | PolicyCreatableModel<P>);

/** Policy-constrained `of` prop for `Table`. */
export type PolicyTableSourceOf<S, R extends Values, K, P> = [PolicyTable] extends [never]
	? S & ViewSource<R & Partial<K>>
	: S & (S extends string ? PolicyReadableModel<P> : ViewSource<R & Partial<K>>);

/** Policy-guarded `where` clause for model `C` under policy set `P` (rejects predicates disjoint with policy scope). */
export type PolicyWhereOf<C, P> = [PolicyTable] extends [never]
	? unknown
	: [P] extends [never]
		? unknown
		: P extends keyof PolicyTable
			? C extends keyof PolicyTable[P]['models']
				? UnionToIntersection<PolicyTable[P]['models'][C]['where']>
				: never
			: never;
