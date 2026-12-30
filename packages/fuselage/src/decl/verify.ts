// The `__verify` line. What a model literal cannot see, because it lives in another model (an inverse
// declared by another model's ref, a roll-up over a relation back, a FK named in `record_label`), is checked once over the whole
// generated names index: it ends with `export const __verify: Check<Verify> = true;`, which fails the type check
// with every message below. A model's own ref fields check their target and inverse in `model()`.
import type {
	AppName,
	Columns,
	DuplicateInverse,
	FieldName,
	ManyRels,
	ModelName,
	NamesPart,
	OneRels,
	OwnedInverse
} from './names.ts';
import type { CyclicPolicies, OrphanPolicies, ReservedPolicyErrors } from './policy-types.ts';
import type { PageName } from './runtime/names.ts';
import type { AppPageContext, ModelPageContext, ModelRecordView } from '../page/types.ts';
import type { Component } from 'svelte';

type Models = NamesPart<'models'>;
type Listed<X> = X extends readonly (infer E)[] ? Listed<E> : X;
type Each<X, K extends string> = X extends readonly (infer E)[]
	? E extends { [P in K]: infer V }
		? Listed<V>
		: never
	: never;
type WhereKeys<W> = W extends object
	? | Exclude<keyof W, 'and' | 'or' | 'not'>
		| (W extends { and: readonly (infer A)[] } ? WhereKeys<A> : never)
		| (W extends { or: readonly (infer A)[] } ? WhereKeys<A> : never)
		| (W extends { not: infer A } ? WhereKeys<A> : never)
	: never;
type Unknown<M, Names, Allowed, Where extends string> =
	Exclude<Names, Allowed> extends infer X
		? X extends string
			? `${M & string}: ${Where} names unknown field '${X}'`
			: never
		: never;
type Numeric = { kind: 'int' | 'decimal' | 'money' | 'sum' | 'count' };
type ChildNames<C> = keyof Columns<C> | keyof OneRels<C>;

type RollUp<M, P extends string, K> = K extends { kind: 'sum' | 'count' | 'state' | 'seq' }
	? K extends { kind: 'sum'; of: `${infer R}.${infer F}` }
		? R extends keyof ManyRels<M>
			? F extends keyof Columns<ManyRels<M>[R]>
				? Columns<ManyRels<M>[R]>[F] extends Numeric
					? Unknown<
							M,
							WhereKeys<K extends { where: infer W } ? W : never>,
							ChildNames<ManyRels<M>[R]>,
							`${P}.where`
						>
					: `${M & string}: ${P} sums '${F}', which is not a number`
				: `${M & string}: ${P} sums unknown field '${F}'`
			: `${M & string}: ${P} follows '${R}', which is not a relationship back to ${M & string}`
		: K extends { kind: 'count'; of: infer R }
			? R extends keyof ManyRels<M>
				? Unknown<
						M,
						WhereKeys<K extends { where: infer W } ? W : never>,
						ChildNames<ManyRels<M>[R]>,
						`${P}.where`
					>
				: `${M & string}: ${P} counts '${R & string}', which is not a relationship back to ${M & string}`
			: K extends { kind: 'state'; states: infer S }
				? Unknown<
						M,
						{ [X in keyof S]: S[X] extends { stamp: infer F } ? F : never }[keyof S],
						{
							[F in keyof Columns<M>]: Columns<M>[F] extends { kind: 'instant' } ? F : never;
						}[keyof Columns<M>],
						`${P}.stamp`
					>
				: K extends { kind: 'seq'; per: infer L }
					? Unknown<M, Listed<L>, FieldName<M>, `${P}.per`>
					: never
	: never;

type ModelErrors<M, D = Models[M & keyof Models]> =
	| Unknown<M, Listed<D extends { key: infer L } ? L : never>, FieldName<M>, 'key'>
	| Unknown<M, Each<D extends { unique: infer L } ? L : never, 'fields'>, FieldName<M>, 'unique'>
	| Unknown<
			M,
			Each<D extends { indexes: infer L } ? L : never, 'on'> extends infer I
				? I extends { lower: infer F }
					? F
					: I
				: never,
			FieldName<M>,
			'indexes'
	  >
	| Unknown<
			M,
			Each<D extends { no_overlap: infer L } ? L : never, 'key'>,
			FieldName<M>,
			'no_overlap'
	  >
	| Unknown<
			M,
			D extends { locks: infer L }
				? { [N in keyof L]: L[N] extends { except: infer F } ? Listed<F> : never }[keyof L]
				: never,
			FieldName<M> | OwnedInverse<M>,
			'constraints.locked.except'
	  >
	| Unknown<
			M,
			D extends { locks: infer L }
				? { [N in keyof L]: L[N] extends { where: infer W } ? WhereKeys<W> : never }[keyof L]
				: never,
			keyof Columns<M> | keyof OneRels<M>,
			'constraints.locked'
	  >
	| Unknown<
			M,
			D extends { check: infer C }
				? {
						[N in keyof C]: WhereKeys<C[N] extends { where: infer W; message: string } ? W : C[N]>;
					}[keyof C]
				: never,
			keyof Columns<M> | keyof OneRels<M>,
			'check'
	  >
	| (DuplicateInverse<M> extends infer I extends string
			? I extends unknown
				? `${M & string}: inverse '${I}' is declared twice`
				: never
			: never)
	| (D extends { fields: infer F }
			? { [P in keyof F & string]: RollUp<M, P, F[P]> }[keyof F & string]
			: never);

/** Native model captions a locale may carry alone: the base humanizes the declared name. */
type NativeLocaleKey =
	`models.${string}.label` | `models.${string}.singular` | `models.${string}.fields.${string}`;

/** Locale keys the base catalogue lacks, as messages (native model captions excepted). */
export type LocaleErrors<Locales = NamesPart<'locales'>, Base = NamesPart<'messages'>> = {
	[L in keyof Locales & string]: Exclude<
		keyof Locales[L],
		keyof Base | NativeLocaleKey
	> extends infer K
		? K extends string
			? `i18n: +${L}.messages.ts key '${K}' is not in +messages.ts`
			: never
		: never;
}[keyof Locales & string];

type PolicyErrors =
	| (CyclicPolicies extends infer P extends string
			? P extends unknown
				? `policy '${P}': cyclic extends graph`
				: never
			: never)
	| (ReservedPolicyErrors extends infer P extends string
			? P extends unknown
				? `policy '${P}': reserved principal name (cannot use 'admin' or '$*')`
				: never
			: never)
	| (OrphanPolicies extends infer P extends string
			? P extends unknown
				? `policy '${P}': does not reach any app, kiosk, or public surface`
				: never
			: never);

/** Every cross-file declaration error in the workspace, as messages; `never` when there is none. */
export type Verify =
	| { [M in keyof Models & string]: ModelErrors<M> }[keyof Models & string]
	| LocaleErrors
	| PolicyErrors;

/**
 * Seals a `+<page>.page.svelte` component against the policies declared on `app`/`page` in `+app.ts`
 * (emitted automatically inside in-memory `names.fuselage` — zero boilerplate in `+app.ts`).
 */
export type CheckPage<Comp, A extends AppName, Pg extends PageName<A>> =
	Comp extends Component<infer Props, infer _Exports, infer _Bindings>
		? Props extends { readonly ctx: infer ActualCtx }
			? AppPageContext<A, Pg> extends ActualCtx
				? true
				: `page '${A & string}/${Pg & string}': ctx prop does not accept AppPageContext<'${A & string}', '${Pg & string}'>`
			: true
		: true;

/**
 * Seals a `+representation.svelte` component against `ModelPageContext<M>` and `ModelRecordView<M>`
 * (emitted automatically inside in-memory `names.fuselage` — zero boilerplate in `+model.ts`).
 */
export type CheckRepresentation<Comp, M extends ModelName> =
	Comp extends Component<infer Props, infer _Exports, infer _Bindings>
		? Props extends { readonly ctx: infer ActualCtx; readonly view: infer ActualView }
			? ModelPageContext<M> extends ActualCtx
				? ModelRecordView<M> extends ActualView
					? true
					: `representation '${M & string}': view prop does not accept ModelRecordView<'${M & string}'>`
				: `representation '${M & string}': ctx prop does not accept ModelPageContext<'${M & string}'>`
			: true
		: true;

/**
 * `true` when `E` is `never`; otherwise an object type whose keys are the error messages, so tsc prints them. The generated `Check<Verify>` gate.
 */
export type Check<E> = [E] extends [never] ? true : { [K in E & string]: K }[E & string]; // `true` fails; tsc prints the messages
