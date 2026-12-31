import { Result } from 'effect';
import { getContext } from 'svelte';
import { value_object, type Value } from '../kinds/kind.js';
import { canMutateHistory } from '../utilities/url.js';

const CREATE_VALUES = Symbol('norbital.ui.create_values');
const CREATE_DRAFT = Symbol('norbital.ui.create_draft');
const ON_CREATED = Symbol('norbital.ui.on_created');

/** Options passed as the third argument to `open_record` to prefill create sheets, reopen a saved draft, pin an approval request, hook creation, or carry extra Svelte contexts. */
export type OpenRecordOptions = {
	/** Initial field values for a create sheet, read via `create_values()`. */
	readonly values?: Readonly<Record<string, unknown>>;
	/** Local create draft id to reopen into the creation form, read via `create_draft_id()`. */
	readonly draft?: string;
	/** Approval request id to open in fixated approval mode (its checkpoint, outcome badge and locked history). */
	readonly approval?: string | undefined;
	/** Callback invoked with the newly created record's id, read via `on_created_callback()`. */
	readonly on_created?: (id: string) => void;
	/** Additional opener contexts (e.g. `getAllContexts()`) merged alongside `values`, `draft`, and `on_created`. */
	readonly contexts?: ReadonlyMap<unknown, unknown>;
};

const isContextMap = (
	carry: ReadonlyMap<unknown, unknown> | OpenRecordOptions
): carry is ReadonlyMap<unknown, unknown> => carry instanceof Map;

const resolveCarry = (
	carry: ReadonlyMap<unknown, unknown> | OpenRecordOptions | undefined
): ReadonlyMap<unknown, unknown> | null => {
	if (carry === undefined) return null;
	if (isContextMap(carry)) return carry;
	const merged = new Map<unknown, unknown>(carry.contexts ?? []);
	if (carry.values !== undefined) merged.set(CREATE_VALUES, carry.values);
	if (carry.draft !== undefined) merged.set(CREATE_DRAFT, carry.draft);
	if (carry.on_created !== undefined) merged.set(ON_CREATED, carry.on_created);
	return merged.size === 0 ? null : merged;
};

let carried: { record: string; contexts: ReadonlyMap<unknown, unknown> } | null = null;
/** The history entry's create prefill (`remember_create`): a reload keeps what the opener's contexts gave the form. */
const CREATE = 'ui.create';
/** `history.state` as an object, without the create prefill a new entry must not inherit. */
const entryState = (): { readonly [key: string]: unknown } => {
	const state: unknown = history.state;
	if (typeof state !== 'object' || state === null) return {};
	return Object.fromEntries(Object.entries(state).filter(([key]) => key !== CREATE));
};
/**
 * Opens the shell's record sheet: `?record=<model>/<id|new>`, the form the shell's `fuselage.href` writes and reads,
 * stacked on any sheet already open.
 * Pass either a `ReadonlyMap` of opener contexts (`getAllContexts()`) or an `OpenRecordOptions` object
 * (`{ values?, on_created?, contexts? }`) to carry create prefill values, a creation callback, and/or page scope
 * into the mounted sheet. Carried data lives in memory only.
 */
export function open_record(
	model: string,
	id: string | 'new',
	carry?: ReadonlyMap<unknown, unknown> | OpenRecordOptions
): void {
	const approval =
		carry !== undefined &&
		!isContextMap(carry) &&
		typeof carry.approval === 'string' &&
		carry.approval !== ''
			? carry.approval
			: undefined;
	const key = approval === undefined ? `${model}/${id}` : `${model}/${id}@approval:${approval}`;
	const contexts = resolveCarry(carry);
	carried = contexts === null ? null : { record: key, contexts };
	if (!canMutateHistory()) return;
	const url = new URL(location.href);
	// the record-sheet stack: a record opened from an open sheet stacks on it; one already open becomes the top
	// a record just created replaces its own create sheet, never stacks on it
	const all = url.searchParams.getAll('record');
	const stack = id !== 'new' && all.at(-1) === `${model}/new` ? all.slice(0, -1) : all,
		at = stack.indexOf(key);
	url.searchParams.delete('record');
	for (const r of at < 0 ? [...stack, key] : stack.slice(0, at + 1))
		url.searchParams.append('record', r);
	history.pushState(entryState(), '', url);
	dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
}
/**
 * Reads the create-sheet prefill values carried by `open_record(model, 'new', { values })` from the
 * current Svelte component context; returns `{}` when none were provided.
 */
export function create_values<T = Record<string, unknown>>(): Partial<T> {
	return getContext<Partial<T> | undefined>(CREATE_VALUES) ?? {};
}
/**
 * Reads the local create draft id carried by `open_record(model, 'new', { draft })` from the
 * current Svelte component context, or `undefined` when opening a fresh creation form.
 */
export function create_draft_id(): string | undefined {
	return getContext<string | undefined>(CREATE_DRAFT);
}
/**
 * Reads the `on_created` callback carried by `open_record(model, 'new', { on_created })` from the
 * current Svelte component context, or `undefined` when none was provided.
 */
export function on_created_callback(): ((id: string) => void) | undefined {
	return getContext<((id: string) => void) | undefined>(ON_CREATED);
}
/** Keeps a create sheet's prefill and active draft id in this history entry, so a reload restores them. */
export function remember_create(
	model: string,
	values: { readonly [field: string]: Value },
	draft?: string
): void {
	if (!canMutateHistory() || (Object.keys(values).length === 0 && draft === undefined)) return;
	history.replaceState(
		{
			...entryState(),
			[CREATE]: {
				model,
				values: JSON.stringify(values),
				...(draft === undefined ? {} : { draft })
			}
		},
		'',
		location.href
	);
}
/** The prefill `remember_create` kept for a create of `model` in this history entry; none is `{}`. */
export function remembered_create(model: string): { readonly [field: string]: Value } {
	if (typeof history === 'undefined') return {};
	const state: unknown = history.state;
	const kept = value_object(state) ? state[CREATE] : undefined;
	if (!value_object(kept) || kept['model'] !== model || typeof kept['values'] !== 'string')
		return {};
	const text = kept['values'];
	const values: unknown = Result.getOrUndefined(Result.try(() => JSON.parse(text)));
	return value_object(values) ? values : {};
}
/** The create draft id `remember_create` kept for `model` in this history entry, or `undefined`. */
export function remembered_create_draft(model: string): string | undefined {
	if (typeof history === 'undefined') return undefined;
	const state: unknown = history.state;
	const kept = value_object(state) ? state[CREATE] : undefined;
	if (!value_object(kept) || kept['model'] !== model || typeof kept['draft'] !== 'string')
		return undefined;
	return kept['draft'];
}
/**
 * The contexts of the views on the page, by model: a sheet opened with nothing carried (a reload or a link with
 * `?record=` in it) takes the scope of the page it opens over, as its own New button would have given it.
 */
const onPage = new Map<string, ReadonlyMap<unknown, unknown>>();
const listeners = new Set<() => void>();
/** A view offers its page's contexts for its model while mounted; the returned function withdraws them. */
export function offerContexts(model: string, contexts: ReadonlyMap<unknown, unknown>): () => void {
	onPage.set(model, contexts);
	for (const l of listeners) l();
	return () => {
		if (onPage.get(model) === contexts) onPage.delete(model);
	};
}
/** The page's contexts for `model`: a view's own model first; else the page's (`'*'`, offered by `AppShell`). */
export const page_contexts = (model: string) => onPage.get(model) ?? onPage.get('*');
/** Subscribes to a view offering its contexts after a reader asked; the returned function unsubscribes. */
export function on_page_contexts(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
/** The contexts the last `open_record` of this record carried, taken once: the shell's sheet sets them above its
 * `RecordShell`; an opening that carried none (a reload, a link) takes the page's own (`page_contexts`). */
export function carried_contexts(
	model: string,
	id: string,
	approval?: string
): ReadonlyMap<unknown, unknown> | undefined {
	const key = approval === undefined ? `${model}/${id}` : `${model}/${id}@approval:${approval}`;
	const c = carried?.record === key ? carried.contexts : undefined;
	if (c !== undefined) carried = null;
	return c;
}
