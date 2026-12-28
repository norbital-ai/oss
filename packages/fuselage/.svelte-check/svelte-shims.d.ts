/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

// Core Svelte type shims — always shipped into the project cache.
//
// The two reference directives above forcibly include the DOM lib
// regardless of the user's `compilerOptions.lib` setting. Rationale:
// Svelte components always run in a browser-like context (real DOM
// or a minimal polyfill), and the emit references DOM types via
// bind:this handlers, event handlers, `svelteHTML.createElement`
// paths, etc. Projects that narrow `lib` to exotic values like
// `["WebWorker"]` (seen in service-worker-only apps) would otherwise
// lose access to HTMLElement/document/alert/etc. at type-check time,
// firing TS2304 "Cannot find name" on every element binding. Upstream
// svelte-check takes the same approach in svelte-jsx-v4.d.ts; mirror it.
//
//
// Holds the Svelte 5 rune ambients ($state, $derived, $effect, $props,
// $bindable, $inspect, $host) plus the helper types emit references
// (__svn_store_get, __svn_type_ref). These have no equivalent in the
// real `svelte` npm package — runes are compiler macros, and the
// helpers are our private contract with the emit crate — so this file
// is written to the cache on every check, regardless of whether the
// user has `svelte` installed in node_modules.
//
// The `@@FALLBACK_BEGIN@@` … `@@FALLBACK_END@@` block below holds
// the `declare module 'svelte/*'` stand-ins for the real package.
// The runtime (typecheck/src/lib.rs) strips the whole block before
// writing the shim into the cache WHEN a real svelte install is
// reachable from the workspace. Without that strip, the fallback
// declarations would shadow the richer real types (e.g.
// `HTMLAnchorAttributes` from svelte/elements) and produce
// false-positive TS2305 errors on user code that uses names the
// fallback doesn't enumerate.

// Runes are declared at top level (script mode) rather than inside
// `declare global` because this file is a `.d.ts` script (no top-level
// imports/exports), so its declarations are already global.

// ---------- helpers used by emit ----------

/**
 * Value of a store, for the `$store` auto-subscription declaration
 * emit appends after the store's own declaration:
 *   `;let $foo = __svn_store_get(foo);`
 *
 * Same overloads as upstream's `__sveltets_2_store_get`: a store yields
 * its value type; `undefined` / `null` pass through; anything else
 * fails the call — inside the ignore region emit wraps it in, which
 * leaves `$foo` as `any`.
 */
declare function __svn_store_get<T = any>(store: SvelteStore<T>): T;
declare function __svn_store_get<Store extends SvelteStore<any> | undefined | null>(
    store: Store
): Store extends SvelteStore<infer T> ? T : Store;
declare function __sveltets_2_store_get<T = any>(store: SvelteStore<T>): T;
declare function __sveltets_2_store_get<Store extends SvelteStore<any> | undefined | null>(
    store: Store
): Store extends SvelteStore<infer T> ? T : Store;

/**
 * `$$slots`: one `boolean` per slot the template declares, keyed by the
 * slot names passed in (`{ name: '' }`), as upstream's
 * `__sveltets_2_slotsType`.
 */
declare function __svn_slots_type<Slots, Key extends keyof Slots>(slots: Slots): Record<Key, boolean>;
declare function __sveltets_2_slotsType<Slots, Key extends keyof Slots>(slots: Slots): Record<Key, boolean>;

/**
 * Surface a type-only template reference inside the type-check function
 * so TS6196 doesn't fire on `import type { Foo }` that's only used in a
 * `<Component prop={value as Foo} />`-style assertion. The body is a
 * pure type expression — no runtime cost.
 */
declare function __svn_type_ref<T>(): T;

// SVELTE-4-COMPAT: `ConstructorOfATypedSvelteComponent` is the ambient
// name upstream's shims give "any class-form Svelte component". User
// code in mid-migration codebases types props with it
// (`export let icon: ConstructorOfATypedSvelteComponent;`), and it is
// the class-form half of `__svn_ensure_component`'s constraint. Both
// declarations are upstream's, verbatim: the `$$prop_def` /
// `$$events_def` / `$$slot_def` fields are compile-time-only carriers
// of a class component's Props / Events / Slots.
/**
 * Ambient type only used for intellisense, DO NOT USE IN YOUR PROJECT
 */
declare type ATypedSvelteComponent = {
    /**
     * @internal This is for type checking capabilities only
     * and does not exist at runtime. Don't use this property.
     */
    $$prop_def: any;
    /**
     * @internal This is for type checking capabilities only
     * and does not exist at runtime. Don't use this property.
     */
    $$events_def: any;
    /**
     * @internal This is for type checking capabilities only
     * and does not exist at runtime. Don't use this property.
     */
    $$slot_def: any;

    $on(event: string, handler: any): () => void;
};

/**
 * Ambient type only used for intellisense, DO NOT USE IN YOUR PROJECT.
 *
 * If you're looking for the type of a Svelte Component, use `SvelteComponent` and `ComponentType` instead.
 */
declare type ConstructorOfATypedSvelteComponent = new (args: {
    target: any;
    props?: any;
}) => ATypedSvelteComponent;

// The other global types svelte-check's shim file declares without a
// prefix. A project's code can name them without an import (a helper
// type called `Expand` is common), and a second global declaration of
// one of them is a duplicate there; both hold here only if the names
// exist with the same definitions.
type AConstructorTypeOf<T, U extends any[] = any[]> = new (...args: U) => T;
type SvelteActionReturnType = {
    update?: (args: any) => void;
    destroy?: () => void;
} | void;
type SvelteTransitionConfig = {
    delay?: number;
    duration?: number;
    easing?: (t: number) => number;
    css?: (t: number, u: number) => string;
    tick?: (t: number, u: number) => void;
};
type SvelteTransitionReturnType = SvelteTransitionConfig | (() => SvelteTransitionConfig);
type SvelteAnimationReturnType = {
    delay?: number;
    duration?: number;
    easing?: (t: number) => number;
    css?: (t: number, u: number) => string;
    tick?: (t: number, u: number) => void;
};
type SvelteWithOptionalProps<Props, Keys extends keyof Props> = Omit<Props, Keys> & Partial<Pick<Props, Keys>>;
type SvelteAllProps = { [index: string]: any };
type SveltePropsAnyFallback<Props> = {
    [K in keyof Props]: Props[K] extends never ? never : Props[K] extends undefined ? any : Props[K];
};
type SvelteSlotsAnyFallback<Slots> = {
    [K in keyof Slots]: { [S in keyof Slots[K]]: Slots[K][S] extends undefined ? any : Slots[K][S] };
};
type SvelteRestProps = { [index: string]: any };
type SvelteSlots = { [index: string]: any };
type SvelteStore<T> = { subscribe: (run: (value: T) => any, invalidate?: any) => any };
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;
type KeysMatching<Obj, V> = { [K in keyof Obj]-?: Obj[K] extends V ? K : never }[keyof Obj];

// SVELTE-4-COMPAT: additive props-type widening for Svelte-4 components.
// A parent's `<Foo on:close={fn}>` is rewritten by our analyze pass to
// `{onclose: fn}` on the child's props object; a parent's
// `<Foo slot="x">` lands as `{slot: "x"}`. Neither key exists on Foo's
// declared Props when Foo uses Svelte-4 `createEventDispatcher` or
// upstream slot syntax. Intersecting `__SvnSvelte4PropsWiden<Props>`
// into the Props type argument of a Svelte-4 component's default
// export silences TS2353 on those keys without opening every
// component to any-prop abuse (only files that trip
// `is_svelte4_component` get the widen).
//
// `Omit<…, keyof P>` is load-bearing: WITHOUT it, a declared prop
// `onChange: (v: string) => void` intersects with the widen's
// `on${string}` signature `(e: CustomEvent<any>) => any`, collapsing
// the union to `never` and rejecting every caller's handler. With
// the Omit, already-declared on* keys pass through unchanged; the
// widen only introduces BRAND-NEW keys (handlers for events the
// component dispatches but doesn't declare as props, like Svelte-4
// `createEventDispatcher` usage).
//
// Handler type is deliberately lax: `CustomEvent<any>` rather than
// `CustomEvent<Detail>` for each specific event name — synthesising
// the exact detail shape from `createEventDispatcher<…>()`
// introspection is a later refinement.
// The handler signature `(e: any) => any` is load-bearing. Narrower
// signatures like `(e: CustomEvent<any>) => any` create an
// index-signature conflict with declared props like
// `onChange: (v: string) => void` — TS reports "Property onChange
// is incompatible with index signature" even when combined via
// `Omit`. Wider values (`any`) avoid the conflict but cause TS7031
// "binding element implicitly has an 'any' type" on destructures
// like `({detail}) => …` because destructuring a raw `any`
// parameter fires implicit-any in strict mode.
//
// `(e: any) => any` threads the needle: the parameter is
// explicitly-`any`-typed, so `({detail})` destructuring
// contextually types `detail: any` (not implicit). And the
// function-to-function assignability check treats `(v: string) =>
// void` as compatible with `(e: any) => any` via bivariance, so the
// index-signature conflict doesn't fire.
// Matches upstream's `__sveltets_2_PropsWithChildren<Props, Slots>`
// shape (svelte-shims-v4.d.ts:258-266) — only adds `children?: any`
// when the component has a default slot. Everything else (class, style,
// slot, on*) must be declared in user Props or users hit TS2353 —
// same strictness as upstream.
//
// Prior version intersected {slot?, class?, style?, children?} +
// {[index: string]: any} unconditionally; ANY non-empty intersection
// contaminated tsgo's assignability check for missing-required-prop
// cases — tsgo reported TS2322 "Type '{}' is not assignable" at the
// top level with the precise TS2741 as a sub-message (observed on
// language-tools/.../test-error/Index.svelte's `<Jsdoc />`). Matching
// upstream's minimal widen lets TS2741 surface directly.
declare type __SvnSvelte4PropsWiden<P> = 'children' extends keyof P
    ? {}
    : { children?: any };

// SVELTE-4-COMPAT: mirrors upstream's `__sveltets_2_PropsWithChildren`
// (svelte-shims-v4.d.ts:258-266) for the consumer-facing constructor /
// callable Props type when a Svelte-4 component has a default slot.
//
// The non-trivial branch: `P extends Record<string, never>` widens to
// `any`. Without that short-circuit, the natural shape
// `Partial<Record<string, never> & { children?: any }> & { children?:
// any }` collapses under TS's intersection rules to a type with a
// `[k: string]?: never` index signature plus an explicit `children?:
// any`. The index signature demands `never` for every string key —
// including `children` after Partial flattens — so a consumer's
// `props: { children: () => …}` fails TS2322 ("not assignable to
// 'Partial<Record<string, never>> & { children?: any }'"). Upstream's
// own comment names this exact trap: "the alternative is non-fixable
// type errors because of the way TypeScript index signatures work
// (they will always take precedence and make an impossible-to-satisfy
// children type)." Hence both upstream and our copy widen to `any`.
//
// `Widened` is the second parameter so emit can pass the
// already-computed `P & __SvnSvelte4PropsWiden<P>` (or, when the child
// uses `$$props`, `P & __SvnSvelte4PropsWiden<P> & __SvnAllProps`)
// directly. Centralising the conditional here keeps emit simple — it
// just emits `__SvnSvelte4SlotedProps<P, P & widen<P>>` for the
// has-default-slot branch.
declare type __SvnSvelte4SlotedProps<P, Widened> = P extends Record<
    string,
    never
>
    ? any
    : Widened & { children?: any };

// Applied CONDITIONALLY at the emit site (intersected into the widen
// only when the child component uses `$$props` / `$$restProps`). Mirror
// of upstream's `SvelteAllProps` (svelte-shims-v4.d.ts:39), which
// upstream applies via `__sveltets_2_with_any(…)` or
// `__sveltets_2_partial_with_any(…)` factory functions when the child's
// `uses$$props` flag is set. Components that DON'T reference those
// identifiers keep strict Props — matching upstream's TS2353 on
// undeclared attrs.
declare type __SvnAllProps = { [index: string]: any };
// `children?: any` mirrors upstream's `__sveltets_2_PropsWithChildren`
// widen (svelte-shims-v4.d.ts:258-266) — lets the consumer-side
// implicit-children emission (`children: () => __svn_snippet_return()`
// on `<Foo>body</Foo>` patterns) type-check against Svelte 4
// components that have `<slot>` usage. Previously we included a
// catch-all `{ [index: string]: any }` which accepted `children` but
// also contaminated tsgo's assignability check — TS2322 top-level
// error fired instead of the precise TS2741 on missing required props
// (observed on language-tools/.../test-error/Index.svelte's
// `<Jsdoc />` vs expected TS2741). Dropping the index sig requires
// users of Svelte 4 components to not pass undeclared attrs — same
// strictness as upstream.

/**
 * Default export of a component that is not a plain Svelte 5
 * `Component`: constructible like a Svelte 4 class and callable like a
 * Svelte 5 function component. Upstream's
 * `__sveltets_2_IsomorphicComponent`, verbatim. The call signature
 * takes the props plus the `$$events` / `$$slots` carriers — only
 * those two when the component declares no props at all.
 */
interface __SvnIsomorphicComponent<
    Props extends Record<string, any> = any,
    Events extends Record<string, any> = any,
    Slots extends Record<string, any> = any,
    Exports = {},
    Bindings = string,
> {
    new (
        options: import('svelte').ComponentConstructorOptions<Props>,
    ): import('svelte').SvelteComponent<Props, Events, Slots> & { $$bindings?: Bindings } & Exports;
    (
        internal: unknown,
        props: Props extends Record<string, never>
            ? { $$events?: Events; $$slots?: Slots }
            : Props & { $$events?: Events; $$slots?: Slots },
    ): Exports & { $set?: any; $on?: any };
    z_$$bindings?: Bindings;
}
/**
 * A runes component's default export when it has no generics, slots or
 * events: upstream's `__sveltets_2_fn_component(render)`. Like
 * `__svn_isomorphic_component`, the call builds the result type, so a
 * `declaration` project can name it outside the component.
 */
declare function __svn_fn_component<
    Props extends Record<string, any>,
    Exports extends Record<string, any>,
    Bindings extends string,
>(klass: {
    props: Props;
    exports?: Exports;
    bindings?: Bindings;
}): import('svelte').Component<Props, Exports, Bindings>;
declare const __sveltets_2_fn_component: typeof __svn_fn_component;
/**
 * A TypeScript component's default export (non-generic): upstream's
 * `__sveltets_2_isomorphic_component(render)`. The result type is built
 * here, from the global interface, so a `declaration` project can name
 * it outside the component. `typedEvents` carries the component's
 * declared or dispatched events for `__svn_ensure_component`'s
 * `$on` narrowing.
 */
declare function __svn_isomorphic_component<
    Props extends Record<string, any>,
    Events extends Record<string, any>,
    Slots extends Record<string, any>,
    Exports,
    Bindings,
    TypedEvents = never,
>(klass: {
    props: Props;
    events: Events;
    slots: Slots;
    exports?: Exports;
    bindings?: Bindings;
    typedEvents?: TypedEvents;
}): __SvnIsomorphicComponent<Props, Events, Slots, Exports, Bindings> &
    ([TypedEvents] extends [never] ? {} : { readonly __svn_events: TypedEvents });
/**
 * The render function's result as a value, for a default export that
 * cannot be annotated in a project with `isolatedDeclarations`: the
 * export is then typed from this value, as upstream types its own from
 * `$$render()`, and never from `typeof` the render function. Awaited,
 * because a script that awaits at its top makes the function async.
 * The wrappers apply what the other export shapes write as types.
 */
declare function __svn_rendered<R>(rendered: R): Awaited<R>;

declare function __svn_with_any_props<R extends { props: any }>(
    rendered: R,
): Omit<R, 'props'> & { props: R['props'] & __SvnAllProps };
declare function __svn_with_slot_children<R extends { props: any }>(
    rendered: R,
): Omit<R, 'props'> & { props: __SvnSvelte4SlotedProps<R['props'], R['props']> };
declare function __svn_with_slot_children_any<R extends { props: any }>(
    rendered: R,
): Omit<R, 'props'> & {
    props: __SvnSvelte4SlotedProps<R['props'], R['props'] & __SvnAllProps>;
};
/**
 * A legacy JavaScript component's props and slots as consumers see
 * them, for the same unannotated export: upstream's
 * `__sveltets_2_partial` and `__sveltets_2_partial_with_any`, verbatim.
 * The props named in `optionalProps` have a default.
 */
type __SvnWithOptionalProps<Props, Keys extends keyof Props> = Omit<Props, Keys> &
    Partial<Pick<Props, Keys>>;
declare function __svn_partial<Props = {}, Events = {}, Slots = {}, Exports = {}, Bindings = string>(
    render: { props: Props; events: Events; slots: Slots; exports?: Exports; bindings?: Bindings },
): {
    props: __SvnExpand<__SvnPropsAnyFallback<Props>>;
    events: Events;
    slots: __SvnExpand<__SvnSlotsAnyFallback<Slots>>;
    exports?: Exports;
    bindings?: Bindings;
};
declare function __svn_partial<
    Props = {},
    Events = {},
    Slots = {},
    Exports = {},
    Bindings = string,
    OptionalProps extends keyof Props = any,
>(
    optionalProps: OptionalProps[],
    render: { props: Props; events: Events; slots: Slots; exports?: Exports; bindings?: Bindings },
): {
    props: __SvnExpand<__SvnWithOptionalProps<__SvnPropsAnyFallback<Props>, OptionalProps>>;
    events: Events;
    slots: __SvnExpand<__SvnSlotsAnyFallback<Slots>>;
    exports?: Exports;
    bindings?: Bindings;
};
declare function __svn_partial_with_any<
    Props = {},
    Events = {},
    Slots = {},
    Exports = {},
    Bindings = string,
>(
    render: { props: Props; events: Events; slots: Slots; exports?: Exports; bindings?: Bindings },
): {
    props: __SvnExpand<__SvnPropsAnyFallback<Props> & __SvnAllProps>;
    events: Events;
    slots: __SvnExpand<__SvnSlotsAnyFallback<Slots>>;
    exports?: Exports;
    bindings?: Bindings;
};
declare function __svn_partial_with_any<
    Props = {},
    Events = {},
    Slots = {},
    Exports = {},
    Bindings = string,
    OptionalProps extends keyof Props = any,
>(
    optionalProps: OptionalProps[],
    render: { props: Props; events: Events; slots: Slots; exports?: Exports; bindings?: Bindings },
): {
    props: __SvnExpand<
        __SvnWithOptionalProps<__SvnPropsAnyFallback<Props>, OptionalProps> & __SvnAllProps
    >;
    events: Events;
    slots: __SvnExpand<__SvnSlotsAnyFallback<Slots>>;
    exports?: Exports;
    bindings?: Bindings;
};
declare const __sveltets_2_partial: typeof __svn_partial;
declare const __sveltets_2_partial_with_any: typeof __svn_partial_with_any;
/** Upstream's `__sveltets_2_isomorphic_component_slots`. */
declare function __svn_isomorphic_component_slots<
    Props extends Record<string, any>,
    Events extends Record<string, any>,
    Slots extends Record<string, any>,
    Exports,
    Bindings,
>(klass: {
    props: Props;
    events: Events;
    slots: Slots;
    exports?: Exports;
    bindings?: Bindings;
}): __SvnIsomorphicComponent<
    __sveltets_2_PropsWithChildren<Props, Slots>,
    Events,
    Slots,
    Exports,
    Bindings
>;
declare const __sveltets_2_isomorphic_component_slots: typeof __svn_isomorphic_component_slots;
declare function __svn_with_typed_events<R extends { events: any }>(
    rendered: R,
): R & { typedEvents: R['events'] };
/**
 * The props of a component with slots as its consumers pass them:
 * upstream's `__sveltets_2_PropsWithChildren`, verbatim. The content
 * mapper writes it into the annotation of a default export.
 */
type __sveltets_2_PropsWithChildren<Props, Slots> = Props &
    (Slots extends { default: any }
        ? Props extends Record<string, never>
            ? any
            : { children?: any }
        : {});
type __sveltets_2_IsomorphicComponent<
    Props extends Record<string, any> = any,
    Events extends Record<string, any> = any,
    Slots extends Record<string, any> = any,
    Exports = {},
    Bindings = string,
> = __SvnIsomorphicComponent<Props, Events, Slots, Exports, Bindings>;

/**
 * Props / slots of a legacy JavaScript component as consumers see them.
 * An untyped `export let x = undefined` has type `undefined`, which
 * upstream (`SveltePropsAnyFallback` / `SvelteSlotsAnyFallback`,
 * applied by `__sveltets_2_partial`) widens to `any` so any value can
 * be passed. `__SvnExpand` is upstream's `Expand`, which flattens the
 * result into a plain object type.
 */
type __SvnExpand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;
type __SvnPropsAnyFallback<Props> = {
    [K in keyof Props]: Props[K] extends never ? never : Props[K] extends undefined ? any : Props[K];
};
type __SvnSlotsAnyFallback<Slots> = {
    [K in keyof Slots]: { [S in keyof Slots[K]]: Slots[K][S] extends undefined ? any : Slots[K][S] };
};

// SVELTE-4-COMPAT: `$$Generic<T>` is Svelte 4's pre-Svelte-5-generics-attr
// syntax for declaring a generic type parameter on a component — written
// as `type T = $$Generic<any>`. The syntax has no Svelte 5 equivalent;
// we alias to `any` so the reference resolves and the user's type usage
// downstream type-checks (loosely).
declare type $$Generic<T = any> = T;

// SVELTE-4-COMPAT: `__svn_invalidate(() => expr)` wraps the RHS of a
// reactive declaration (`$: NAME = expr`) in a lazy thunk. The
// purpose is purely type-checking: the thunk body is NEVER invoked,
// so TS's control-flow analysis treats any identifier references
// inside as lazy. That matters when `expr` references a `const`
// function declared LATER in the script — e.g.:
//
//     $: foo = helper(x)
//     const helper = (x: X) => …
//
// Without the wrap, TS fires TS2448 "used before its declaration"
// on `helper` because `$: foo = …` becomes `let foo = helper(x)`
// at source position, and the `const helper` at a later position
// triggers TDZ. With the wrap (`let foo = __svn_invalidate(() =>
// helper(x))`), the reference is inside an uncalled arrow; TDZ
// analysis doesn't apply, and the return type still flows out as
// the inferred `T` of the thunk.
//
// Mirrors upstream svelte2tsx's `__sveltets_2_invalidate` helper.
declare function __svn_invalidate<T>(fn: () => T): T;





























































































// Internal helpers emitted by svelte-check-native into generated `.svelte.ts`
// files. Declared here so the generated code type-checks. The `__svn_*`
// prefix marks them as ours; user code shouldn't touch them.

/**
 * Iterable wrapper for `{#each}` blocks. Mirrors upstream's
 * `__sveltets_2_ensureArray` parameter exactly: the constraint fires
 * TS2345 on non-arraylike non-iterable expressions (`{#each {}}`,
 * `{#each 1}`). Svelte 5 iterates nothing for `undefined` / `null`, so
 * when the installed `svelte` exports `mount` the parameter widens to
 * accept them, and `Foo[] | undefined` infers `T` as `Foo[]` for item
 * typing. Svelte 4 throws on them, so there the widening is `never` and
 * a possibly undefined value fires TS2345.
 */
declare function __svn_each_items<T extends ArrayLike<unknown> | Iterable<unknown>>(
    value: T | (typeof import('svelte') extends { mount: any } ? (undefined | null) : never),
): Iterable<__SvnEachItem<T>>;

/** Resolved item type for `__svn_each_items`. The `0 extends 1 & T` guard preserves `any` (avoids the conditional-type-distribution-collapses-to-unknown trap). */
type __SvnEachItem<T> = 0 extends 1 & T
    ? any
    : T extends ArrayLike<infer U>
        ? U
        : T extends Iterable<infer U>
            ? U
            : never;

/**
 * Value-level item of an `{#each}` source, used to resolve a binding
 * exposed through a `<slot>`. Same signature as upstream's
 * `__sveltets_2_unwrapArr`: only an array-like source yields its item
 * type; any other source (a `Set`, a `Map`) infers `unknown`, so the
 * slot binding a consumer receives is `unknown` too.
 */
declare function __svn_unwrap_arr<T>(arr: ArrayLike<T>): T;
declare function __sveltets_2_unwrapArr<T>(arr: ArrayLike<T>): T;
/** Value-level result of an `{#await}` source (`__sveltets_2_unwrapPromiseLike`). */
declare function __svn_unwrap_promise_like<T>(promise: PromiseLike<T> | T): T;
declare function __sveltets_2_unwrapPromiseLike<T>(promise: PromiseLike<T> | T): T;
/**
 * The instance a component constructor creates. A slot `let:` name
 * resolves to `__svn_instance_of(Comp).$$slot_def['slot'].name`
 * (`__sveltets_2_instanceOf`); a component that is not a constructor
 * fails the argument check and resolves to `any`, as upstream's does.
 */
declare function __svn_instance_of<T = any>(type: new (...args: any[]) => T): T;
declare function __sveltets_2_instanceOf<T = any>(type: new (...args: any[]) => T): T;

/**
 * svelte2tsx's event-object helpers, verbatim: the TypeScript 7 mode's
 * emit writes a component's events the way svelte2tsx does.
 */
declare function __sveltets_2_mapWindowEvent<K extends keyof HTMLBodyElementEventMap>(
    event: K
): HTMLBodyElementEventMap[K];
declare function __sveltets_2_mapBodyEvent<K extends keyof WindowEventMap>(
    event: K
): WindowEventMap[K];
declare function __sveltets_2_mapElementEvent<K extends keyof HTMLElementEventMap>(
    event: K
): HTMLElementEventMap[K];
declare function __sveltets_2_bubbleEventDef<Events, K extends keyof Events>(
    events: Events, eventKey: K
): Events[K];
declare function __sveltets_2_bubbleEventDef(
    events: any, eventKey: string
): any;
declare const __sveltets_2_customEvent: CustomEvent<any>;
declare function __sveltets_2_toEventTypings<Typings>(): {[Key in keyof Typings]: CustomEvent<Typings[Key]>};
declare function __sveltets_2_unionType<T1, T2>(t1: T1, t2: T2): T1 | T2;
declare function __sveltets_2_unionType<T1, T2, T3>(t1: T1, t2: T2, t3: T3): T1 | T2 | T3;
declare function __sveltets_2_unionType<T1, T2, T3, T4>(t1: T1, t2: T2, t3: T3, t4: T4): T1 | T2 | T3 | T4;
declare function __sveltets_2_unionType(...types: any[]): any;
declare function __sveltets_2_transitionRest<P extends any[]>(fn: ((...args: P) => any) | null | undefined): P extends [any, any, any, ...infer Rest]
    ? Rest extends [any, ...any[]] ? [] : [{ direction: 'in' | 'out' | 'both' }]
    : [];
declare function __sveltets_2_transitionRest(fn: unknown): [];

/**
 * Reviewer follow-up #2: extract a child component's events surface
 * for the parent's bubbled-event projection. When the wrapper has
 * `<Child on:NAME />` (no value, event-bubble shorthand), the
 * wrapper's own `$$Events` carries NAME with Child's declared event
 * type — projected as `__SvnComponentEvents<typeof Child>["NAME"]`.
 *
 * Three branches:
 *   1. `__svn_events` marker present (iso shape with declared
 *      $$Events) → return the marker's E.
 *   2. Plain `Component<P, X, B>` (fn-component shape, no events
 *      surface) → return `Record<string, any>` so the projected
 *      event types as `any` (matches upstream's lax fallback for
 *      runes-only components).
 *   3. Anything else (synthetic dynamic-component root, malformed
 *      input) → `Record<string, any>` lax fallback.
 *
 * Mirrors upstream svelte2tsx's `__sveltets_2_bubbleEventDef(
 * __sveltets_2_instanceOf(<Comp>).$$events_def, '<name>')`
 * semantics at type-level — we project from the typed marker
 * directly, no runtime helper call needed.
 */
/**
 * Reviewer follow-up #3 (round 4): also extract events from
 * legacy / external `SvelteComponentTyped<Props, Events, Slots>`
 * class constructors that don't carry the `__svn_events` marker.
 * Pre-fix only the marker branch fired, so package-installed
 * Svelte-3-style components forwarded their events as `any` when
 * a wrapper bubbled them.
 *
 * Branch order:
 *   1. `__svn_events` marker — our overlay's strict shape.
 *   2. Class constructor returning a `SvelteComponent<P, E, S>`
 *      instance — covers both legacy `SvelteComponentTyped<P, E,
 *      S>` (deprecated alias) and our own iso interface's `new`
 *      sig when the marker is absent. Inferring `E` directly
 *      from `SvelteComponent`'s second type parameter.
 *   3. Callable `Component<P, X, B>` (Svelte-5 fn-component
 *      shape) — no events parameter. Fall through to
 *      `Record<string, any>` for the lax fallback (matches
 *      upstream's behavior for runes-only components).
 */
type __SvnComponentEvents<C> = C extends { readonly __svn_events: infer E }
    ? E
    : C extends new (...args: any[]) => import('svelte').SvelteComponent<any, infer E extends Record<string, any>, any>
      ? E
      : Record<string, any>;

/**
 * SlotHandler PLAN Stage 4: extract a child component's slot
 * surface for the parent's let-forwarded slot projection. When
 * a wrapper has `<Wrapper let:tooltip><slot {tooltip}/></Wrapper>`,
 * the slot-def's `tooltip` entry projects as
 * `__SvnComponentSlots<typeof Wrapper>['default']['tooltip']`.
 *
 * Branch order:
 *   1. `__svn_slots` marker — reserved for a future strict-shape
 *      opt-in (no current emit path produces it).
 *   2. Class constructor returning a `SvelteComponent<P, E, S>`
 *      instance — extracts `S` directly. Covers our iso interface's
 *      `new` signature AND legacy `SvelteComponentTyped<P, E, S>`
 *      class components.
 *   3. Anything else (callable `Component<P, X, B>` /
 *      synthetic root) → `Record<string, Record<string, any>>` so
 *      `[slotName][propName]` indexing falls through to `any`
 *      without a TS lookup error.
 */
type __SvnComponentSlots<C> = C extends { readonly __svn_slots: infer S }
    ? S
    : C extends new (...args: any[]) => import('svelte').SvelteComponent<any, any, infer S extends Record<string, any>>
      ? S
      : Record<string, Record<string, any>>;

/**
 * Reviewer follow-up #3b: convert a wrapped `$$Events` map back to
 * the DETAIL form for `createEventDispatcher`'s type argument. The
 * wrapped form `{ name: CustomEvent<T> }` is what the user declares
 * in `interface $$Events`; the dispatcher's `<T>` wants the inner
 * detail type for each entry, so unwrap each `CustomEvent<…>`
 * back to `…`.
 *
 * Mirrors upstream `__sveltets_2_CustomEvents` in
 * `svelte2tsx/svelte-shims.d.ts`. Used in the synthesised
 * `createEventDispatcher<__SvnCustomEvents<$$Events>>()` rewrite —
 * after the rewrite, `dispatch('name', detail)` calls type-check
 * `detail` against the original `$$Events.name` payload type.
 */
/**
 * Reviewer follow-up #4 (round 4): filter to keys whose declared
 * value is `CustomEvent<…>` so non-CustomEvent declared events
 * don't leak into the dispatcher's signature. Pre-fix the helper
 * kept every key of `$$Events` and merely unwrapped CustomEvent —
 * so an `interface $$Events { click: MouseEvent }` would
 * incorrectly permit `dispatch('click', …)` on an event that's
 * actually a native DOM event (which Svelte's runtime can't
 * dispatch via `createEventDispatcher`).
 *
 * Mirrors upstream `__sveltets_2_CustomEvents` byte-for-byte
 * (`svelte-shims.d.ts:139-141`): `KeysMatching<T, CustomEvent>`
 * narrows to dispatchable entries; the inner conditional
 * unwraps the detail type per entry.
 */
type __SvnKeysMatching<Obj, V> = {
    [K in keyof Obj]-?: Obj[K] extends V ? K : never;
}[keyof Obj];

type __SvnCustomEvents<T> = {
    [K in __SvnKeysMatching<T, CustomEvent>]: T[K] extends CustomEvent ? T[K]['detail'] : T[K];
};

/**
 * Fresh `any` placeholder. Used as the anchor / target argument in the
 * emitted `new Comp({ target: __svn_any(), props: {...} })` call.
 *
 * Declared generic with `T = any` so callers can narrow the return at
 * the call site when needed; default usage gets plain `any`.
 */
declare function __svn_any<T = any>(): T;

/**
 * `<svelte:self>`: an untyped instance. A component cannot name its own
 * type inside its render function, so svelte2tsx constructs it with
 * `__sveltets_2_createComponentAny({ props })` (InlineComponent.ts):
 * any props, any events and slots. Upstream's declaration, verbatim;
 * our emit uses the `__svn_` alias.
 */
declare function __sveltets_2_createComponentAny(
    props: Record<string, any>,
): import('svelte').SvelteComponent<any, any, any>;
declare const __svn_create_component_any: typeof __sveltets_2_createComponentAny;

/**
 * JS-overlay definite-assign: `let b; b = __svn_any(b);` is the JS
 * equivalent of the TS-overlay `let b!: T;` splice — a self-assign
 * through an any-cast helper that satisfies TS flow analysis without
 * emitting TS-only syntax (`!:`, `as`) that would fire TS8010 in a
 * `.svelte.svn.js` file. Mirrors upstream svelte2tsx's
 * `__sveltets_2_any(name)` self-assignment pattern (see
 * ExportedNames.ts; produces `b = __sveltets_2_any(b)` after each
 * Svelte-4 `export let` declaration).
 *
 * Return type is `any` unconditionally — the purpose is to widen,
 * not preserve, so downstream reads aren't flow-narrowed back to
 * the original (possibly uninitialised-shaped) type.
 */
declare function __svn_any(x: any): any;
/**
 * svelte2tsx's own name. The content mapper's `$:` comma-list rewrite
 * (`$: a, b, update()` → `__sveltets_2_any(a), …`) calls it.
 */
declare function __sveltets_2_any(...dummy: any[]): any;

/**
 * Type-erasing wrapper that returns `{}` regardless of its inputs.
 * Mirrors upstream svelte2tsx's `__sveltets_2_empty` (svelte-shims-v4.d.ts:139).
 *
 * Used to wrap `data-*` attribute pairs in DOM-element createElement
 * calls so TS sees the value expression as a real read (suppressing
 * TS6133 on identifiers used only there) without polluting the
 * strict typed-attribute interface with the dynamic key. Emit
 * pattern (matches upstream Attribute.ts:86-94):
 *
 *     svelteHTML.createElement("div", {
 *         ...__svn_empty({"data-tid": tid}),
 *     });
 *
 * The spread of `{}` injects nothing into the resulting object,
 * so per-element strict typing still works; the inner `{...}`
 * literal is type-checked normally so `tid` counts as referenced.
 */
declare function __svn_empty(...dummy: any[]): {};

/**
 * `interface $$Props` cross-check shim. When the component declares a
 * Svelte-4 `$$Props` interface AND a sibling `export let X: T`, the
 * render fn returns its props as
 *
 *     { ...__svn_ensure_right_props<{ X: T; ... }>(__svn_any("") as $$Props) } as $$Props
 *
 * (mirrors upstream svelte2tsx's `__sveltets_2_ensureRightProps` —
 * `svelte-shims-v4.d.ts:62`). The type-arg constraint fires TS2345
 * when `$$Props['X']` is wider than `T` (optional vs required) or
 * missing a let-declared name. The `: {}` return is intentionally
 * empty so the spread leaves the surrounding `as $$Props` cast as
 * the props' final type — no inference leak from the assertion.
 */
declare function __svn_ensure_right_props<Props>(props: Props): {};

/**
 * Svelte 5 `bind:X={getter, setter}` helper. Mirrors upstream
 * `__sveltets_2_get_set_binding` (svelte2tsx/svelte-shims-v4.d.ts:269)
 * with the `__svn_*` prefix mandated by CLAUDE.md architecture rule #6.
 *
 * `T` is inferred once per call site. The getter's return and the
 * setter's parameter are BOTH checked against `T`, and the return
 * flows to the prop slot — so a mismatched setter (e.g. `bind:value={
 * () => s, (n: number) => …}` where the child expects `string`) fires
 * TS2322/TS2345 at the call site. Without this helper, emit would
 * invoke just the getter (`(getter)()`) and the setter would go
 * type-unchecked.
 */
declare function __svn_get_set_binding<T>(
    get: (() => T) | null | undefined,
    set: (t: T) => void,
): T;
declare const __sveltets_2_get_set_binding: typeof __svn_get_set_binding;

/**
 * Slot-prop type-checker factory. Mirrors upstream
 * `__sveltets_2_createCreateSlot<Slots>` (svelte2tsx/svelte-shims-
 * v4.d.ts:135) with the `__svn_*` prefix mandated by CLAUDE.md rule
 * #6.
 *
 * Emit calls this once per render fn (gated on the presence of
 * `<slot>` elements) and stashes the result in
 * `const __svn_create_slot = __svn_create_create_slot<$$Slots>();`.
 * Each `<slot name="X" prop1={…} prop2={…}>` then emits as
 * `__svn_create_slot("X", { prop1: …, prop2: … });` — the inner
 * call's signature checks the slot name against `keyof $$Slots`
 * (TS2345 on unknown names) and the attrs object against
 * `$$Slots[Name]` (TS2322 on prop type mismatches, TS2353 on excess
 * props).
 *
 * When no `interface $$Slots` is declared, the default
 * `Record<string, Record<string, any>>` keeps every slot+attr pair
 * silent — Svelte-4 components that opt out of strict slot typing
 * pay no false-positive cost.
 */
declare function __svn_create_create_slot<
    Slots = Record<string, Record<string, any>>,
>(): <SlotName extends keyof Slots>(
    slotName: SlotName,
    attrs: Slots[SlotName],
) => Record<string, any>;

/**
 * Carries the literal-string union of bindable prop names through
 * the render-fn's `bindings:` field for runes-mode components.
 * Mirrors upstream `__sveltets_$$bindings` (svelte2tsx/svelte-shims-
 * v4.d.ts:271) with the `__svn_*` prefix mandated by CLAUDE.md rule
 * #6.
 *
 * Each `bind:NAME={target}` site on a component instantiation emits
 * `__svn_inst_N.$$bindings = 'NAME';` post-`new`. The instance's
 * `$$bindings?: B` field is `?: 'a' | 'b'` for runes-mode components
 * with `let { a = $bindable(), b = $bindable() } = $props()`, so
 * assigning a non-bindable name fires TS2322 with the upstream
 * "Cannot use 'bind:' with this property" message after LS post-
 * filter. Svelte-4 components route through `bindings: string` (lax
 * — every `export let` / `export function` is bindable) so this
 * helper never fires there.
 */
declare function __svn_$$bindings<Bindings extends string[]>(
    ...bindings: Bindings
): Bindings[number];

/**
 * Normalize a component value to a constructor, so every instantiation
 * is emitted the same way:
 *
 *     { const $$_CN = __svn_ensure_component(Comp);
 *       new $$_CN({ target: __svn_any(), props: { ... } }); }
 *
 * Same declaration as upstream's `__sveltets_2_ensureComponent`:
 *
 *   - A class-form component (anything constructible into a value with
 *     the `$$prop_def` / `$$events_def` / `$$slot_def` carriers — our
 *     own `$$IsomorphicComponent` defaults included) passes through, so
 *     a generic class keeps its type parameters for the `new` site.
 *   - A Svelte 5 `Component<Props, Exports, Bindings>` becomes a
 *     constructor whose instance is `SvelteComponent<Props,
 *     Props['$$events'], Props['$$slots']>`. Props that do not declare
 *     `$$events` / `$$slots` leave the instance's events and slots
 *     `unknown`, so `on:` handlers, `slot="…"` children and `let:`
 *     bindings on such a component are not typed.
 *   - Anything else fails the constraint (a plain class: TS2345 at the
 *     component name) or, when it is callable like a `Component` (a
 *     helper function, `Date`), maps to `never`, which the `new`
 *     reports (TS2351).
 *
 * The intermediate local is what makes generic inference work: TS binds
 * the construct signature's generics at the `new` site, where the
 * concrete prop values are visible.
 */
declare function __svn_ensure_component<
    T extends
        | ConstructorOfATypedSvelteComponent
        | (typeof import('svelte') extends { mount: any }
              ? // @ts-ignore svelte.Component doesn't exist in Svelte 4
                import('svelte').Component<any, any, any>
              : never)
        | null
        | undefined,
>(
    type: T,
): NonNullable<
    T extends ConstructorOfATypedSvelteComponent
        ? T
        : typeof import('svelte') extends { mount: any }
          ? // @ts-ignore svelte.Component doesn't exist in Svelte 4
            T extends import('svelte').Component<
                infer Props extends Record<string, any>,
                infer Exports extends Record<string, any>,
                infer Bindings extends string
            >
              ? new (
                    options: import('svelte').ComponentConstructorOptions<Props>,
                ) => import('svelte').SvelteComponent<Props, Props['$$events'], Props['$$slots']> &
                    Exports & { $$bindings: Bindings }
              : never
          : never
>;
declare function __sveltets_2_ensureComponent<
    T extends
        | ConstructorOfATypedSvelteComponent
        | (typeof import('svelte') extends { mount: any }
              ? // @ts-ignore svelte.Component doesn't exist in Svelte 4
                import('svelte').Component<any, any, any>
              : never)
        | null
        | undefined,
>(
    type: T,
): NonNullable<
    T extends ConstructorOfATypedSvelteComponent
        ? T
        : typeof import('svelte') extends { mount: any }
          ? // @ts-ignore svelte.Component doesn't exist in Svelte 4
            T extends import('svelte').Component<
                infer Props extends Record<string, any>,
                infer Exports extends Record<string, any>,
                infer Bindings extends string
            >
              ? new (
                    options: import('svelte').ComponentConstructorOptions<Props>,
                ) => import('svelte').SvelteComponent<Props, Props['$$events'], Props['$$slots']> &
                    Exports & { $$bindings: Bindings }
              : never
          : never
>;

/**
 * Partial<> variant that widens each prop with `| null`. Required
 * props become optional (same as `Partial<>` — bind:, spread, and
 * implicit children absorb the "missing" case), AND variables the
 * user typed `T | null` (common with `bind:this` stored in `$state<T
 * | null>(null)`) can be passed in without a TS2322 "`HTMLElement |
 * null` not assignable to `HTMLElement | undefined`" mismatch.
 * Excess-property checks (typo'd prop names) and contextual-typing
 * flow (callback destructures, snippet params) are preserved.
 */
type __SvnPropsPartial<P> = { [K in keyof P]?: P[K] | null };

// v0.3 Item 7: the `__svn_bind_this_check<El>(target)` shim that
// previously lived here was removed. Its `target: El | null |
// undefined` signature rejected legitimate broader-type declarations
// (`let el: HTMLElement | null` on a `<div>`) because `HTMLElement`
// is a SUPERTYPE of `HTMLDivElement`. Current Item 7 emit uses the
// assignment-direction shape (matches upstream's Binding.ts:85-93):
//     void /* bind:this */ ((): void => {
//         EXPR = null as any as HTMLElementTagNameMap['tag'];
//     });
// where the LHS-accepts-RHS check correctly admits broader
// declared types while still flagging truly-wrong element types
// (e.g. `HTMLSpanElement` declared, bound on `<input>`).

/**
 * Branded-`any` return for snippet arrow-callback bodies. Svelte's
 * `Snippet<[...]>` type brands its return shape so a bare
 * `(args) => void` can't structurally satisfy it. The arrow emits a
 * `return __svn_snippet_return();` tail so the callback assigns
 * cleanly into a `Snippet<[...]>` prop slot while contextual typing
 * still flows from the slot's signature into the parameters.
 */
declare function __svn_snippet_return(): any;

/**
 * CSS-custom-property prop on a component — Svelte 5 accepts
 * `<Foo --accent-color="red">` as a CSS variable passthrough to
 * the component's wrapper, NOT as a typed prop. Emit spreads the
 * value through this helper so the key contributes `{}` (nothing)
 * to the component's Props object — no TS2353 "does not exist in
 * type" against the component's declared Props. Mirrors upstream
 * svelte2tsx's `__sveltets_2_cssProp`.
 */
declare function __svn_css_prop(prop: Record<string, any>): {};

/**
 * Action-directive return shape — matches Svelte's `ActionReturn` plus
 * the `$$_attributes` hook svelte2tsx uses to forward action-declared
 * attributes back onto the element.
 */
type __SvnActionReturnType =
    | {
          update?: (args: any) => void;
          destroy?: () => void;
          $$_attributes?: Record<string, any>;
      }
    | void;

/**
 * Wraps an action invocation — `action(element, params)` — so its
 * return value type-checks against `ActionReturn` and any
 * `$$_attributes` the action advertises can be picked up by the
 * enclosing element's attribute pass.
 *
 * The important half for us is the ARGUMENT side: `action(element,
 * params)` is a real function call, so TypeScript contextually types
 * `params` against the action's declared second parameter. For
 * `use:enhance={({formData}) => ...}` that flows `SubmitFunction`'s
 * parameter shape into the arrow's destructure — and fires TS2339 on
 * any property name that isn't on that shape (the user-reported
 * `{form, data, submit}` miss).
 */
declare function __svn_ensure_action<T extends __SvnActionReturnType>(
    actionCall: T,
): T extends { $$_attributes?: any } ? T['$$_attributes'] : {};

/**
 * Transition-directive return shape — matches Svelte's
 * `TransitionConfig` (or a thunk producing one). Mirrors upstream's
 * `__sveltets_2_SvelteTransitionReturnType` at
 * `language-tools/packages/svelte2tsx/svelte-shims-v4.d.ts:175-176`.
 */
type __SvnTransitionConfig = {
    delay?: number;
    duration?: number;
    easing?: (t: number) => number;
    css?: (t: number, u: number) => string;
    tick?: (t: number, u: number) => void;
};
type __SvnTransitionReturnType = __SvnTransitionConfig | (() => __SvnTransitionConfig);

/**
 * Wraps a `transition:` / `in:` / `out:` directive invocation —
 * `transitionFn(element, params)` — so its return value type-checks
 * against `TransitionConfig`. The wrapper is also the syntactic
 * anchor the diagnostic post-filter
 * (`crates/typecheck/src/filters.rs::is_overlay_in_ensure_transition_call`)
 * uses to drop TS2554 "Expected 3 arguments" — Svelte's transition
 * runtime supplies the optional 3rd `_context` parameter, but tsgo
 * fires 2554 when the user's transition function declares it as
 * required and we only pass 2 args at the synthetic call site. Mirrors
 * upstream's `__sveltets_2_ensureTransition` + the
 * `expectedTransitionThirdArgument` filter at
 * `language-server/src/plugins/typescript/features/DiagnosticsProvider.ts:663-700`.
 */
declare function __svn_ensure_transition(transitionCall: __SvnTransitionReturnType): {};

/**
 * Intersect up to N action-return-attributes types so they flow
 * through `svelteHTML.createElement("tag", actions, attrs)`'s 3-arg
 * overload. Upstream `svelte2tsx` emits this as `__sveltets_2_union`;
 * the signature is the same — return type is `T1 & T2 & T3 & …`.
 *
 * Called as `__svn_union(__svn_action_0, __svn_action_1, …)` when an
 * element has `use:` directives. The intersection is the second arg
 * to `svelteHTML.createElement` (the `attrsEnhancers: T` slot); the
 * attrs literal's type becomes `Elements[Key] & T` which tsgo
 * eagerly expands (unlike the 2-arg overload's `Elements[Key]` alias
 * form). This gives TS2353 diagnostic messages against the expanded
 * `Omit<HTMLAttributes<HTMLDivElement>, never> & HTMLAttributes<any>`
 * form that matches upstream byte-for-byte.
 */
declare function __svn_union<T1, T2, T3, T4, T5, T6, T7, T8, T9, T10>(
    t1: T1,
    t2?: T2,
    t3?: T3,
    t4?: T4,
    t5?: T5,
    t6?: T6,
    t7?: T7,
    t8?: T8,
    t9?: T9,
    t10?: T10,
): T1 & T2 & T3 & T4 & T5 & T6 & T7 & T8 & T9 & T10;

/**
 * Map an HTML/SVG tag name back to the real element type so action
 * directives emit `action(__svn_map_element_tag('form'), params)` with
 * a proper `HTMLFormElement` in the first slot. Actions that declare a
 * specific element type (e.g. `Action<HTMLFormElement, P>`) are checked
 * against the concrete type.
 *
 * Same overloads as upstream's `svelteHTML.mapElementTag`: any other
 * tag — a custom element, `svelte:window`, `svelte:element` — maps to
 * `any`, so the directive's element parameter is unconstrained there.
 */
declare function __svn_map_element_tag<K extends keyof ElementTagNameMap>(
    tag: K,
): ElementTagNameMap[K];
declare function __svn_map_element_tag<K extends keyof SVGElementTagNameMap>(
    tag: K,
): SVGElementTagNameMap[K];
declare function __svn_map_element_tag(tag: any): any;

/**
 * Phantom value used as the second argument to animate-directive call
 * emissions. Svelte's `Animation` typing declares
 *
 *     (node: Element, animation: { from: DOMRect; to: DOMRect }, params?: P) => AnimationConfig
 *
 * — the middle slot has a fixed structural shape we don't synthesize
 * at the call site. Mirrors upstream svelte2tsx's
 * `__sveltets_2_AnimationMove`. See the `animate:` directive emit
 * (`crates/emit/src/nodes/animation.rs`).
 */
declare const __svn_AnimationMove: { from: DOMRect; to: DOMRect };
declare var __sveltets_2_AnimationMove: { from: DOMRect; to: DOMRect };

/**
 * Result shape an `animate:` function must return. Mirrors upstream's
 * `__sveltets_2_SvelteAnimationReturnType`: an all-optional object
 * type, so a function returning anything with no property in common
 * (a cleanup thunk, a number) fails as a weak-type mismatch (TS2559).
 */
type __SvnAnimationReturnType = {
    delay?: number;
    duration?: number;
    easing?: (t: number) => number;
    css?: (t: number, u: number) => string;
    tick?: (t: number, u: number) => void;
};
type __sveltets_2_SvelteAnimationReturnType = __SvnAnimationReturnType;
/** Wraps an `animate:NAME(...)` call so its result is checked as an animation config. */
declare function __svn_ensure_animation(animationCall: __SvnAnimationReturnType): {};
declare function __sveltets_2_ensureAnimation(animationCall: __SvnAnimationReturnType): {};

/**
 * Wraps the call of a `{@render EXPR}` tag. The parameter is the value
 * a Svelte snippet returns — a branded type no ordinary function
 * produces — so rendering something that is not a snippet (a function
 * returning `void` or `string`) fails the argument check (TS2345).
 * `undefined` / `null` pass, for optional-chained `{@render s?.()}`.
 */
declare function __svn_ensure_snippet(
    val: ReturnType<import('svelte').Snippet> | undefined | null,
): any;
declare function __sveltets_2_ensureSnippet(
    val: ReturnType<import('svelte').Snippet> | undefined | null,
): any;

/**
 * Validate that a style-directive value expression type-checks
 * against the set of legal CSS-value runtime types. Emitted for
 * each `style:prop={value}` as
 *   `__svn_ensure_type(String, Number, value);`
 * and for each text+mustache quoted form as
 *   `__svn_ensure_type(String, Number, \`…${expr}…\`);`
 *
 * The single-type form accepts `T | undefined | null`; the two-type
 * form accepts `T1 | T2 | undefined | null`. Passing an `unknown`
 * binding fires TS2345 "Argument of type 'unknown' is not
 * assignable…", mirroring upstream svelte2tsx's
 * `__sveltets_2_ensureType` behavior
 * (`language-tools/packages/svelte2tsx/svelte-shims-v4.d.ts:180-181`).
 *
 * Historical note: previously the 3rd param was loose `unknown`.
 * That was a workaround for charting-lib-style Canvas/Html/Svg
 * TS7034/7005 false-positives on Svelte-4 `export let zIndex =
 * undefined` props. The JS-overlay flip (`.svelte.svn.js` for
 * lang=js sources) routes those files through `noImplicitAny:false`,
 * so the strict constraint is safe now. The stricter form is
 * load-bearing for CMS-style component-preview / style-directive
 * TS2345/TS18046 diagnostics.
 */
declare function __svn_ensure_type<T>(
    type: new (...args: any[]) => T,
    el: T | undefined | null,
): {};
declare function __svn_ensure_type<T1, T2>(
    type1: new (...args: any[]) => T1,
    type2: new (...args: any[]) => T2,
    el: T1 | T2 | undefined | null,
): {};

// Ambient `svelteHTML` namespace — VENDORED from Svelte's own
// `svelte-html.d.ts` (svelte@5.55.4, MIT-licensed). svelte-check
// loads that file from the installed `svelte` package (falling back
// to svelte2tsx's `svelte-jsx-v4.d.ts` only when the package has
// none), so DOM-element emit (`svelteHTML.createElement("tag",
// { …attrs })`) is typed from `svelte/elements`: every key of
// `SvelteHTMLElements`, including `<svelte:boundary>` and the user's
// own augmentations of that interface, reaches
// `IntrinsicElements` through the `extends` clause.
//
// The runtime (typecheck/src/lib.rs) does the same: when the
// workspace's svelte ships `svelte-html.d.ts`, the block between the
// `SVELTE_HTML` begin/end markers below is blanked and that file
// goes into the overlay's `files` instead, so the element typings
// track the user's Svelte version exactly (5.19 still lists the
// `svelte:*` keys itself; 5.55 inherits them). This copy is what a
// workspace without such a file gets.




























































































































































































































//
// We declare only what's needed to make type-checking succeed for code
// that imports from the standard `svelte/*` entry points. When the real
// `svelte` package IS installed, its declarations win because they live
// inside node_modules and are loaded first by tsgo's resolver.
//
// This file is regenerated into the cache directory on every check;
// edits here belong in svn-typecheck's source.














































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































