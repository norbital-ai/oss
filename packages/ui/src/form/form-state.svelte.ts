// The draft of one mounted `Form`, shared with its `Field`s by context. A field reads and writes the draft; unmounting
// a field (a lazy tab, a collapsed section) never drops its value, because the value lives here.
import { Effect, Fiber, FiberSet, Option, Schema } from 'effect';
import { flushSync, getContext, setContext, untrack } from 'svelte';

import { equal_json } from '@norbital-ai/store/kind';
import { default_ui_text, value_object, type Value } from '../kinds/kind.js';
import { randomId } from '../utilities/url.js';
import type { IdOf } from '../model/types.js';
import type { RecordCapabilities, RecordRestriction } from '../record/types.js';
import { actOutcome, automation_outcome } from '../actions/outcome.js';
import type { AutomationHandle, Outcome, RunHandle, ViewFuselage } from '../client/contract.js';
import {
	changed,
	check,
	payload,
	settle,
	startValues,
	type FormSpec,
	type Notice,
	type NoticeText,
	type Row
} from './draft.js';
import { ChildOperationSchema, childOperations, type ChildOperation } from './child-operations.js';
import { proposedValues, split, type FormPurpose, type LocalDraftTarget } from './proposal.js';
import { draftStorageKey, type LocalDraft } from './local-drafts.kernel.js';
import { deleteLocalDraft, readLocalDraft, saveLocalDraft } from './local-drafts.svelte.js';
import { resubmits } from '../approval/row.js';

const decodeDraftChildren = Schema.decodeUnknownOption(
	Schema.Record(Schema.String, Schema.Array(ChildOperationSchema))
);

/** A model's record id: a non-empty string. */
export const is_id = <C extends string>(value: unknown): value is IdOf<C> =>
	typeof value === 'string' && value !== '';

export type Act = ViewFuselage['act'];
let inLayoutUpdate = false;
let layoutChanges: (() => void)[] = [];
let layoutFrame: number | undefined;
/** One layout change (edit/read-only) with the browser's own crossfade; reduced motion and older browsers change at once. */
function transitionLayout(change: () => void): void {
	// Nested forms follow the outer form in the same update; a second transition would cancel this one.
	if (inLayoutUpdate) {
		change();
		return;
	}
	const start =
		typeof document === 'undefined' || !('startViewTransition' in document)
			? undefined
			: document.startViewTransition;
	if (
		start === undefined ||
		(typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
	) {
		change();
		return;
	}
	layoutChanges.push(change);
	if (layoutFrame !== undefined) return;
	// One form action can update several mounted forms (the record and its child grids): one transition for all of them.
	layoutFrame = requestAnimationFrame(() => {
		layoutFrame = undefined;
		const changes = layoutChanges;
		layoutChanges = [];
		const run = () => {
			inLayoutUpdate = true;
			try {
				for (const update of changes) update();
			} finally {
				inLayoutUpdate = false;
			}
		};
		try {
			// The browser abandons a crossfade whose viewport changes under it (a rotated phone): the change is applied all the same.
			start.call(document, () => flushSync(run)).ready.catch(() => undefined);
		} catch {
			run();
		}
	});
}

/** Explicit lifecycle of per-record capability gating on a `FormState`. */
export type CapabilitiesState =
	| { readonly status: 'unrequired' }
	| { readonly status: 'loading' }
	| { readonly status: 'failed' }
	| { readonly status: 'not_found' }
	| { readonly status: 'ready'; readonly capabilities: RecordCapabilities };

/** One invariant a registered rule finds broken: `field` is any key the rule chooses (`repayments.3.amount`). */
export type SemanticIssue = { readonly field: string; readonly message: string };

/** Explicit lifecycle of a derived (watcher) field on a `FormState`. */
export type FieldDeriveState<V extends Value = Value> =
	| { readonly status: 'inactive' }
	| { readonly status: 'tracking'; readonly source?: string; readonly value: V }
	| { readonly status: 'overridden'; readonly source?: string; readonly latest: V };

/**
 * Reactive derived (watcher) field specification: tracks `fn(form)` until the user manually edits the field,
 * then locks to the user's input until reattached or reset.
 */
export type FieldDerive<V extends Value = Value, F extends FormState = FormState> = {
	/**
	 * Reactive derivation function. Returning `undefined` leaves the current value intact
	 * (e.g. while an async lookup is loading); returning `null` clears an optional field.
	 */
	readonly fn: (form: F) => V | undefined;
	/**
	 * Whether tracking is enabled. Defaults to `form.mode === 'create'`, so edit forms never
	 * overwrite existing server values unless explicitly enabled.
	 */
	readonly enabled?: boolean | ((form: F) => boolean);
	/**
	 * Initial tracking mode before the user interacts:
	 * - `'track'`: start tracking and apply `fn(form)` (default in `create` mode);
	 * - `'match'`: track if the existing value already matches `fn(form)` or is empty, else start detached without overwriting (default in `edit` mode);
	 * - `'manual'`: always start detached until the user explicitly opts in.
	 */
	readonly initial?: 'track' | 'match' | 'manual';
	/** Localized short description of what is tracked (shown on hover over the tracking toggle icon). */
	readonly source?: string;
};

/**
 * The draft of one mounted `Form`: values, errors, notice and pending state, shared with its `Field`s; values survive a field unmounting.
 */
export class FormState {
	spec: FormSpec;
	mode = $state<'view' | 'edit' | 'create'>('edit');
	base = $state<Record<string, Value>>({});
	values = $state<Record<string, Value>>({});
	errors = $state<Map<string, string>>(new Map());
	// A server refusal describes the submitted combination. Its field only tells us where to show it.
	#refused = false;
	#clearRefusal(): void {
		if (!this.#refused) return;
		this.errors = new Map();
		this.#refused = false;
	}
	notice = $state<Notice | null>(null);
	/** The native automation start, whose run status is followed independently of queue admission. */
	run = $state.raw<RunHandle | null>(null);
	pending = $state(false);
	capabilities_state = $state<CapabilitiesState>({ status: 'unrequired' });
	children = $state<Record<string, readonly ChildOperation[]>>({});
	/** Native child controllers survive a custom body or historical snapshot unmounting. */
	child_forms = new Map<string, FormState>();
	/** A draft restored from this browser's storage, or a proposal, so a page does not replace it with fresh defaults. */
	restored = false;
	readonly purpose: FormPurpose;
	/** A proposal's values for this form's own fields. */
	readonly #own: Row;
	/** A proposal's values this form has no field for, written as they were given. */
	readonly beyond: Row;
	/** What a proposal opened with over `base`: its own values, and each value the form itself filled since. */
	#opened = $state.raw<Row>({});
	#opened_children = $state.raw<Readonly<Record<string, readonly ChildOperation[]>>>({});
	readonly #child_seeds: Readonly<Record<string, readonly Row[]>>;
	#storageKey: string | undefined;
	#localDraft: LocalDraftTarget | undefined;
	#draftPrefill: Row;
	#hasSavedDraft = $state(false);
	#savedAt = $state<string | null>(null);
	/** `true` once the user has performed a real edit or restored an existing draft (prevents initial derive sync from dirtying an untouched form). */
	#userEdited = false;
	/** Fields the row's state lock leaves read-only (advice; the host enforces). */
	locked: (field: string) => boolean;
	/** Other writes the view's edits leave (`{ 'model.verb': rows }`), sent in this form's act: one Save commits the view. */
	extra = $state.raw<() => Readonly<Record<string, Value>>>(() => ({}));
	/** `extra` without the writes that hold no row. */
	readonly extra_acts = $derived(
		Object.fromEntries(
			Object.entries(this.extra()).filter(([, rows]) => !Array.isArray(rows) || rows.length > 0)
		)
	);
	readonly #dirtyChildren = $derived(
		[...new Set([...Object.keys(this.children), ...Object.keys(this.#opened_children)])].some(
			(relation) =>
				!equal_json(this.children[relation] ?? [], this.#opened_children[relation] ?? [])
		)
	);
	get dirty(): boolean {
		return (
			Object.keys(changed(this.base, this.values)).length > 0 ||
			(this.purpose.kind === 'proposal'
				? Object.values(this.children).some((operations) => operations.length > 0)
				: this.#dirtyChildren) ||
			Object.keys(this.extra_acts).length > 0
		);
	}
	/** Whether the person changed what a proposal opened with. */
	readonly edited = $derived(
		Object.keys(changed({ ...this.base, ...this.#opened }, this.values)).length > 0 ||
			[...new Set([...Object.keys(this.children), ...Object.keys(this.#opened_children)])].some(
				(relation) =>
					!equal_json(this.children[relation] ?? [], this.#opened_children[relation] ?? [])
			)
	);
	/** The draft over the row it starts from (the record, else the prefill): a money field reads its currency sibling here even when that is no input. */
	#around = $state.raw<Row>({});
	readonly row: Row = $derived({ ...this.#around, ...this.values });
	/** The client-minted idempotency key of this draft's act: reused only to retry an `unknown` outcome. */
	#key: string;
	#revision = $state<number | undefined>(undefined);
	#act: Act;
	#start: ViewFuselage['run'] | undefined;
	#startAttempt:
		{ readonly key: string; readonly input: string; readonly handle: AutomationHandle } | undefined;
	#text: NoticeText;
	/** Uploads in flight (a file field's bytes going to the host): a submit waits for them. */
	#uploads = new Set<FiberSet.FiberSet<unknown, Error>>();
	#outcomes = new Set<(outcome: Outcome) => void>();
	#beforeOutcomes = new Set<(outcome: Outcome) => void>();
	#resets = new Set<() => void>();
	#validators = new Set<() => Effect.Effect<boolean>>();
	#confirms = new Set<() => Effect.Effect<boolean>>();
	#rules = $state.raw<readonly (() => readonly SemanticIssue[])[]>([]);
	/** `true` once submit/validate has run, so untouched create fields stay clean until interacted with or submitted. */
	submitted = $state(false);
	#touched = $state.raw<ReadonlySet<string>>(new Set());
	#overridden = $state.raw<ReadonlySet<string>>(new Set());
	#settledDerives = new Set<string>();
	#derivations = $state.raw<Readonly<Record<string, FieldDerive<Value>>>>({});
	#deriveDepth = 0;
	/** Optional client-minted id (`new_id(model)`) attached to a create payload so the form's other writes can reference it. */
	create_id: string | undefined = undefined;
	/** Every registered rule's current issues; kept apart from `errors` so fixing a value clears its issue at once. */
	readonly semantic_errors: readonly SemanticIssue[] = $derived(
		this.#rules.flatMap((rule) => rule())
	);
	readonly #visible_semantic_errors: readonly SemanticIssue[] = $derived(
		this.semantic_errors.filter((issue) => this.submitted || this.#touched.has(issue.field))
	);
	/** Explicit check/refusal errors take precedence over semantic issues on the same field. */
	readonly field_errors: ReadonlyMap<string, string> = $derived.by(() => {
		if (this.#visible_semantic_errors.length === 0) return this.errors;
		const all = new Map(this.errors);
		for (const issue of this.#visible_semantic_errors)
			if (!all.has(issue.field)) all.set(issue.field, issue.message);
		return all;
	});

	constructor(
		spec: FormSpec,
		record: Row | null,
		prefill: Row,
		act: Act,
		text: NoticeText,
		locked: (field: string) => boolean = () => false,
		start?: ViewFuselage['run'],
		purpose: FormPurpose = { kind: 'save' }
	) {
		this.spec = spec;
		this.purpose = purpose;
		const { own, beyond } =
			purpose.kind === 'proposal' ? split(spec, purpose.values) : { own: {}, beyond: {} };
		this.#own = own;
		this.beyond = beyond;
		this.mode =
			spec.target.of === 'automation' || spec.target.mode === 'create' ? 'create' : 'edit';
		this.#around = record ?? prefill;
		this.#revision = typeof record?.['revision'] === 'number' ? record['revision'] : undefined;
		this.base = startValues(spec, record, prefill);
		this.#propose();
		this.#act = act;
		this.#start = start;
		this.#text = text;
		this.#localDraft = purpose.kind === 'save' ? purpose.local : undefined;
		this.#draftPrefill =
			purpose.kind === 'save' && purpose.local !== undefined
				? { ...purpose.local.prefill }
				: { ...prefill };
		this.#storageKey =
			purpose.kind === 'save'
				? purpose.local !== undefined
					? draftStorageKey(
							purpose.local.actor,
							purpose.local.model,
							purpose.local.kind,
							purpose.local.id
						)
					: purpose.draft
				: undefined;
		// a create form's child rows can be seeded from values (`components`), the same way its scalar fields are
		this.#child_seeds =
			spec.target.of === 'model' && spec.target.mode === 'create'
				? Object.fromEntries(
						Object.entries(spec.children ?? {}).flatMap(([relation]) => {
							const seeded =
								purpose.kind === 'proposal'
									? purpose.children[relation]?.flatMap((operation) =>
											operation.action === 'create' ? [operation.values] : []
										)
									: prefill[relation];
							return Array.isArray(seeded)
								? [[relation, seeded.filter(value_object)] as const]
								: [];
						})
					)
				: {};
		this.locked = (field) => {
			if (locked(field)) return true;
			const state = this.capabilities_state;
			if (state.status === 'unrequired') return false;
			if (state.status !== 'ready' || !this.can_submit) return true;
			return !(
				state.capabilities.fields[field]?.writable || state.capabilities.fields[field]?.proposal
			);
		};
		this.#key = randomId();
		this.#restore();
	}

	/** Starts the draft at what it opened with: `base`, and a proposal's own values and children over it. */
	#propose(): void {
		const children = this.purpose.kind === 'proposal' ? this.purpose.children : {};
		this.#opened = this.#own;
		this.#opened_children = children;
		// a derived rule leaves what the proposal set
		this.#overridden = new Set(Object.keys(this.#own));
		this.values = { ...this.base, ...this.#own };
		this.children = children;
		this.restored = this.purpose.kind === 'proposal';
	}

	/** The storage key for one child row's draft: the parent form's key, the relation and the row id. */
	child_storage_key(relation: string, key: string): string | undefined {
		return this.#storageKey === undefined ? undefined : `${this.#storageKey}/${relation}/${key}`;
	}

	/** The child rows a create form was opened with (the previous trial's pigments, say). */
	child_seeds(relation: string): readonly Row[] {
		return this.#child_seeds[relation] ?? [];
	}

	#storage(): Storage | null {
		try {
			return typeof localStorage === 'undefined' ? null : localStorage;
		} catch {
			return null;
		}
	}

	/** The stable id of this form's structured local draft slot, when supported. */
	get draft_id(): string | undefined {
		return this.#localDraft?.id;
	}
	/** Whether this form currently holds an auto-saved local draft visible in tables, boards, and row accents. */
	get has_saved_draft(): boolean {
		return this.#hasSavedDraft;
	}
	/** ISO timestamp of the last local draft save, or `null`. */
	get saved_draft_at(): string | null {
		return this.#savedAt;
	}

	/** Removes any saved local draft for this form and resets its fields. */
	discard_draft(): void {
		this.reset();
	}

	#restore(): void {
		if (this.#storageKey === undefined || this.spec.readonly === true || this.mode === 'view')
			return;
		if (this.#localDraft !== undefined) {
			const saved = readLocalDraft(
				this.#localDraft.actor,
				this.#localDraft.model,
				this.#localDraft.kind,
				this.#localDraft.id
			);
			if (saved === null) return;
			this.#draftPrefill = { ...this.#draftPrefill, ...saved.prefill };
			this.values = {
				...this.values,
				...Object.fromEntries(
					Object.entries(saved.values).filter(([name]) =>
						this.spec.fields.some((field) => field.name === name && !field.readonly)
					)
				)
			};
			this.children = Object.fromEntries(
				Object.entries(saved.children).filter(
					([relation]) => this.spec.children?.[relation] !== undefined
				)
			);
			if (saved.overrides !== undefined) {
				this.#overridden = new Set(saved.overrides);
			}
			this.#hasSavedDraft = true;
			this.#savedAt = saved.saved_at;
			this.#userEdited = true;
			this.restored = true;
			return;
		}
		const storage = this.#storage();
		const raw = storage?.getItem(this.#storageKey);
		if (raw == null) return;
		try {
			const saved: unknown = JSON.parse(raw);
			if (!value_object(saved)) return;
			const values = value_object(saved['values']) ? saved['values'] : {};
			this.values = {
				...this.values,
				...Object.fromEntries(
					Object.entries(values).filter(([name]) =>
						this.spec.fields.some((field) => field.name === name && !field.readonly)
					)
				)
			};
			const children = Option.getOrUndefined(decodeDraftChildren(saved['children']));
			if (children !== undefined)
				this.children = Object.fromEntries(
					Object.entries(children).filter(
						([relation]) => this.spec.children?.[relation] !== undefined
					)
				);
			const overrides = saved['overrides'];
			if (Array.isArray(overrides))
				this.#overridden = new Set(
					overrides.filter((name): name is string => typeof name === 'string')
				);
			this.#userEdited = true;
			this.restored = true;
		} catch (cause) {
			// a draft from an older build or another origin: log and drop the corrupt entry
			console.warn('Discarding corrupt form draft', this.#storageKey, cause);
			try {
				storage?.removeItem(this.#storageKey);
			} catch (removeCause) {
				console.warn('Failed to remove corrupt form draft', this.#storageKey, removeCause);
			}
		}
	}

	#persist(): void {
		if (this.#storageKey === undefined || this.spec.readonly === true || this.mode === 'view')
			return;
		const diff = changed(this.base, this.values);
		const children = Object.fromEntries(
			Object.entries(this.children).filter(([, operations]) => operations.length > 0)
		);
		const overrides = [...this.#overridden].sort();
		if (this.#localDraft !== undefined) {
			if (
				Object.keys(diff).length === 0 &&
				!this.#dirtyChildren &&
				overrides.length === 0 &&
				Object.keys(this.#child_seeds).length === 0
			) {
				deleteLocalDraft(
					this.#localDraft.actor,
					this.#localDraft.model,
					this.#localDraft.kind,
					this.#localDraft.id
				);
				this.#hasSavedDraft = false;
				this.#savedAt = null;
				return;
			}
			const previousId = this.#localDraft.id;
			const targetId =
				this.#localDraft.kind === 'create' &&
				previousId === 'default' &&
				this.#localDraft.on_id !== undefined
					? randomId()
					: previousId;
			if (targetId !== previousId) {
				deleteLocalDraft(
					this.#localDraft.actor,
					this.#localDraft.model,
					this.#localDraft.kind,
					previousId
				);
				this.#localDraft = { ...this.#localDraft, id: targetId };
				this.#storageKey = draftStorageKey(
					this.#localDraft.actor,
					this.#localDraft.model,
					this.#localDraft.kind,
					targetId
				);
				this.#localDraft.on_id?.(targetId);
			}
			const values =
				this.#localDraft.kind === 'create'
					? {
							...Object.fromEntries(Object.entries(this.values).filter(([, v]) => v !== null)),
							...diff
						}
					: diff;
			const now = new Date().toISOString();
			const ok = saveLocalDraft({
				id: targetId,
				kind: this.#localDraft.kind,
				actor: this.#localDraft.actor,
				model: this.#localDraft.model,
				...(this.#localDraft.kind === 'update' ? { record_id: targetId } : {}),
				prefill: this.#draftPrefill,
				values,
				children,
				...(overrides.length > 0 ? { overrides } : {}),
				saved_at: now
			});
			if (ok) {
				this.#hasSavedDraft = true;
				this.#savedAt = now;
			}
			return;
		}
		const storage = this.#storage();
		if (storage === null) return;
		try {
			if (
				Object.keys(diff).length === 0 &&
				Object.keys(children).length === 0 &&
				overrides.length === 0 &&
				Object.keys(this.#child_seeds).length === 0
			) {
				storage.removeItem(this.#storageKey);
				return;
			}
			storage.setItem(
				this.#storageKey,
				JSON.stringify({
					values: diff,
					children,
					...(overrides.length > 0 ? { overrides } : {})
				})
			);
		} catch {
			// fuselage-check:allow empty-catch -- localStorage quota or security denial leaves the form functional without a saved draft
		}
	}

	/**
	 * A view refreshes from the current row; editing keeps its original revision and draft unless `merge` is set
	 * (auto-save), which advances untouched fields and `#around` from newer/current revisions without clobbering edits.
	 */
	refresh(record: Row, merge = false): void {
		const incomingRev = typeof record['revision'] === 'number' ? record['revision'] : undefined;
		if (
			merge &&
			this.mode === 'edit' &&
			incomingRev !== undefined &&
			this.#revision !== undefined &&
			incomingRev < this.#revision
		)
			return;
		this.#around = record;
		if (this.mode === 'view') {
			this.base = startValues(this.spec, record);
			this.values = { ...this.base };
			this.#revision = incomingRev;
			return;
		}
		if (!merge || this.mode !== 'edit' || this.pending) return;
		if (
			this.dirty &&
			incomingRev !== undefined &&
			this.#revision !== undefined &&
			incomingRev !== this.#revision
		)
			return;
		const nextBase = startValues(this.spec, record);
		const edited = changed(this.base, this.values);
		const nextValues: Record<string, Value> = { ...nextBase };
		for (const [field, value] of Object.entries(edited)) nextValues[field] = value;
		this.base = nextBase;
		this.values = nextValues;
		this.#revision = incomingRev;
		this.#persist();
	}
	/** A custom create body's presets fill untouched defaults once. */
	prefill(values: Row): void {
		if (this.mode !== 'create') return;
		const edited = changed(this.base, this.values);
		for (const [field, value] of Object.entries(values))
			if (
				!(field in this.#around) &&
				!(field in edited) &&
				this.spec.fields.some((f) => f.name === field && !f.readonly)
			) {
				this.#around = { ...this.#around, [field]: value };
				this.#draftPrefill = { ...this.#draftPrefill, [field]: value };
				this.base[field] = value;
				this.values[field] = value;
			}
	}
	edit(): void {
		if (!this.spec.readonly && this.mode === 'view') {
			this.#settledDerives.clear();
			this.#userEdited = this.#hasSavedDraft;
			transitionLayout(() => (this.mode = 'edit'));
		}
	}
	view(): void {
		if (this.purpose.kind === 'proposal') return;
		transitionLayout(() => {
			this.reset();
			this.mode = 'view';
			if (this.spec.target.of === 'model' && this.spec.target.mode === 'update')
				this.refresh(this.#around);
		});
	}
	/** Whether this one field differs from what the form opened with (the row, else the defaults). */
	field_dirty(name: string): boolean {
		return (
			this.mode !== 'view' &&
			Object.keys(
				changed({ [name]: this.base[name] ?? null }, { [name]: this.values[name] ?? null })
			).length > 0
		);
	}
	get capabilities(): RecordCapabilities | null | undefined {
		switch (this.capabilities_state.status) {
			case 'ready':
				return this.capabilities_state.capabilities;
			case 'not_found':
				return null;
			case 'unrequired':
			case 'loading':
			case 'failed':
				return undefined;
		}
	}
	set capabilities(value: RecordCapabilities | null | undefined) {
		if (value === undefined) {
			this.capabilities_state =
				this.capabilities_state.status === 'unrequired'
					? { status: 'unrequired' }
					: { status: 'loading' };
		} else if (value === null) {
			this.capabilities_state = { status: 'not_found' };
		} else {
			this.capabilities_state = { status: 'ready', capabilities: value };
		}
	}
	expect_capabilities(reset = true): void {
		if (reset || this.capabilities_state.status === 'unrequired') {
			this.capabilities_state = { status: 'loading' };
		}
	}
	fail_capabilities(): void {
		this.capabilities_state = { status: 'failed' };
	}
	get can_submit(): boolean {
		const state = this.capabilities_state;
		return (
			state.status === 'unrequired' ||
			(state.status === 'ready' &&
				(state.capabilities.update.allowed === true || state.capabilities.update.proposal === true))
		);
	}
	/** Permission plus validity: Save stays disabled while any error or visible broken invariant remains. */
	get can_save(): boolean {
		return (
			this.can_submit &&
			!this.pending &&
			this.errors.size === 0 &&
			this.#visible_semantic_errors.length === 0
		);
	}
	/** Registers a synchronous invariant rule, re-evaluated reactively; returns its unregister. */
	add_validation(rule: () => readonly SemanticIssue[]): () => void {
		this.#rules = [...this.#rules, rule];
		return () => {
			this.#rules = this.#rules.filter((r) => r !== rule);
		};
	}
	/** The first broken invariant's message for exactly this key. */
	semantic_error(field: string): string | undefined {
		return this.semantic_errors.find((issue) => issue.field === field)?.message;
	}
	/** The row's request asks for changes and this draft is its requester's: saving resubmits it (Save reads "Resubmit"). */
	get resubmitting(): boolean {
		return this.can_submit && resubmits(this.#around);
	}
	get requesting_approval(): boolean {
		if (this.spec.proposal_only === true) return true;
		if (
			Object.values(this.children).some((operations) =>
				operations.some((operation) => operation.proposal === true)
			)
		)
			return true;
		if (this.capabilities_state.status !== 'ready') return false;
		const { capabilities } = this.capabilities_state;
		return (
			(!capabilities.update.allowed && capabilities.update.proposal) ||
			Object.keys(changed(this.base, this.values)).some(
				(field) =>
					capabilities.fields[field]?.writable === false &&
					capabilities.fields[field]?.proposal === true
			)
		);
	}
	readable(field: string): boolean {
		const state = this.capabilities_state;
		if (state.status === 'unrequired' || state.status === 'loading' || state.status === 'failed')
			return true;
		return state.status === 'ready' && Object.hasOwn(state.capabilities.fields, field);
	}
	restrictions(field: string): readonly RecordRestriction[] {
		return this.capabilities_state.status === 'ready'
			? (this.capabilities_state.capabilities.fields[field]?.reasons ?? [])
			: [];
	}

	get(name: string): Value {
		return this.spec.fields.find((f) => f.name === name)?.readonly ||
			this.restrictions(name).includes('sync_owned')
			? (this.#around[name] ?? null)
			: (this.values[name] ?? null);
	}
	id<C extends string>(name: string): IdOf<C> | null {
		const v = this.get(name);
		return is_id<C>(v) ? v : null;
	}
	set(name: string, value: Value): void {
		if (
			this.spec.readonly ||
			this.spec.fields.find((f) => f.name === name)?.readonly ||
			this.locked(name)
		)
			return;
		const changedValue = !equal_json(this.values[name] ?? null, value ?? null);
		if (changedValue) this.#userEdited = true;
		if (changedValue && this.#derivationEnabled(name) && !this.#overridden.has(name)) {
			this.#settledDerives.add(name);
			this.#overridden = new Set([...this.#overridden, name]);
		}
		if (this.#refused && !Object.is(this.values[name], value)) this.#clearRefusal();
		this.values[name] = value;
		// an editor that writes a relation whole replaces what a proposal queued for it
		if (this.purpose.kind === 'proposal' && this.children[name] !== undefined) {
			const { [name]: _replaced, ...children } = this.children;
			this.children = children;
		}
		if (!this.#touched.has(name)) this.#touched = new Set([...this.#touched, name]);
		// a field's own problem clears as it is edited; the rest stay until the next submit
		if (this.errors.size > 0)
			this.errors = new Map(
				[...this.errors].filter(([k]) => k !== name && !k.startsWith(`${name}.`))
			);
		this.#persist();
	}
	/** Internal/derived write: updates the field value without marking it manually overridden or touched. */
	set_derived(name: string, value: Value, initial = false): void {
		if (
			this.spec.readonly ||
			this.spec.fields.find((f) => f.name === name)?.readonly ||
			this.locked(name)
		)
			return;
		if (equal_json(this.values[name] ?? null, value ?? null)) return;
		if (initial && !this.#userEdited) {
			// Initial derive sync on an untouched edit form must never mutate stored values (including null) or dirty the form.
			if (this.mode === 'edit') return;
			// On an untouched create form, seat initial derived defaults into both base and values without persisting a blank draft.
			if (!this.#touched.has(name)) this.#opened = { ...this.#opened, [name]: value };
			this.base[name] = value;
			this.values[name] = value;
			return;
		}
		if (this.#refused) this.#clearRefusal();
		if (!this.#touched.has(name)) this.#opened = { ...this.#opened, [name]: value };
		this.values[name] = value;
		if (this.errors.size > 0)
			this.errors = new Map(
				[...this.errors].filter(([k]) => k !== name && !k.startsWith(`${name}.`))
			);
		this.#persist();
	}
	/** Names of fields with registered derived (watcher) rules on this form. */
	get derived_fields(): readonly string[] {
		return Object.keys(this.#derivations);
	}
	/** Registers a derived (watcher) rule for `name`; returns an unregister function. */
	register_derive(name: string, spec: FieldDerive<Value>): () => void {
		untrack(() => {
			this.#derivations = { ...this.#derivations, [name]: spec };
		});
		return () => {
			untrack(() => {
				if (this.#derivations[name] !== spec) return;
				const next = { ...this.#derivations };
				delete next[name];
				this.#derivations = next;
			});
		};
	}
	#derivationEnabled(name: string): boolean {
		const spec = this.#derivations[name];
		if (
			spec === undefined ||
			this.mode === 'view' ||
			this.spec.readonly === true ||
			this.spec.fields.find((f) => f.name === name)?.readonly === true ||
			this.locked(name)
		)
			return false;
		if (spec.enabled === undefined) return this.mode === 'create';
		return typeof spec.enabled === 'function' ? spec.enabled(this) : spec.enabled;
	}
	#initialDeriveMode(spec: FieldDerive<Value>): 'track' | 'match' | 'manual' {
		return spec.initial ?? (this.mode === 'create' ? 'track' : 'match');
	}
	#startsDetached(name: string, spec: FieldDerive<Value>, computed: Value): boolean {
		const initialMode = this.#initialDeriveMode(spec);
		if (initialMode === 'manual') return true;
		if (initialMode === 'match') {
			const current = this.values[name] ?? null;
			return !equal_json(current, computed);
		}
		return false;
	}
	/** Reactive state of a field's derived watcher (`inactive | tracking | overridden`). */
	derive_state(name: string): FieldDeriveState {
		const spec = this.#derivations[name];
		if (spec === undefined || !this.#derivationEnabled(name)) return { status: 'inactive' };
		const computed = spec.fn(this);
		const value = computed === undefined ? (this.values[name] ?? null) : computed;
		const detachedInitially =
			!this.#settledDerives.has(name) &&
			computed !== undefined &&
			this.#startsDetached(name, spec, computed);
		if (this.#overridden.has(name) || detachedInitially)
			return {
				status: 'overridden',
				...(spec.source === undefined ? {} : { source: spec.source }),
				latest: value
			};
		return {
			status: 'tracking',
			...(spec.source === undefined ? {} : { source: spec.source }),
			value
		};
	}
	/** Evaluates and applies currently tracking derived fields (with cycle protection). */
	sync_derived(targetName?: string): void {
		if (this.#deriveDepth >= 4) return;
		this.#deriveDepth++;
		try {
			const names = targetName === undefined ? Object.keys(this.#derivations) : [targetName];
			for (const name of names) {
				const spec = this.#derivations[name];
				if (spec === undefined || !this.#derivationEnabled(name) || this.#overridden.has(name))
					continue;
				const next = spec.fn(this);
				if (next === undefined) continue;
				const wasSettled = this.#settledDerives.has(name);
				if (!wasSettled) {
					this.#settledDerives.add(name);
					if (this.#startsDetached(name, spec, next)) {
						this.#overridden = new Set([...this.#overridden, name]);
						continue;
					}
				}
				untrack(() =>
					this.set_derived(name, next, !wasSettled || (this.mode === 'create' && !this.#userEdited))
				);
			}
		} finally {
			this.#deriveDepth--;
		}
	}
	/** Opts `name` out of live derived tracking without altering its current value. */
	detach_derive(name: string): void {
		this.#settledDerives.add(name);
		if (this.#overridden.has(name)) return;
		this.#userEdited = true;
		this.#overridden = new Set([...this.#overridden, name]);
		this.#persist();
	}
	/** Clears a manual override on `name` and immediately snaps back to live tracking. */
	reattach_derive(name: string): void {
		this.#settledDerives.add(name);
		this.#userEdited = true;
		if (this.#overridden.has(name)) {
			const nextSet = new Set(this.#overridden);
			nextSet.delete(name);
			this.#overridden = nextSet;
		}
		this.sync_derived(name);
		this.#persist();
	}
	/** Toggles live derived tracking for `name`: opts in if manual/overridden, or switches to manual if tracking. */
	toggle_derive(name: string): void {
		if (this.#overridden.has(name)) this.reattach_derive(name);
		else this.detach_derive(name);
	}
	/** Holds a submit until `work` (an upload writing its ref into the draft) settles. */
	track<A, E extends Error>(work: Effect.Effect<A, E>): Effect.Effect<A, E> {
		return Effect.scoped(
			Effect.gen({ self: this }, function* () {
				const uploads = yield* FiberSet.make<unknown, Error>();
				this.#uploads.add(uploads);
				const fiber = yield* FiberSet.run(uploads, work);
				return yield* Fiber.join(fiber).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							this.#uploads.delete(uploads);
						})
					)
				);
			})
		);
	}
	#drain = Effect.gen({ self: this }, function* () {
		while (this.#uploads.size > 0) {
			const pending = [...this.#uploads];
			yield* Effect.forEach(pending, (uploads) => FiberSet.awaitEmpty(uploads), {
				discard: true
			});
			for (const uploads of pending) this.#uploads.delete(uploads);
		}
	});

	on_outcome(receive: (outcome: Outcome) => void): () => void {
		this.#outcomes.add(receive);
		return () => this.#outcomes.delete(receive);
	}
	on_reset(reset: () => void): () => void {
		this.#resets.add(reset);
		return () => this.#resets.delete(reset);
	}
	before_outcome(receive: (outcome: Outcome) => void): () => void {
		this.#beforeOutcomes.add(receive);
		return () => this.#beforeOutcomes.delete(receive);
	}
	before_submit(validate: () => Effect.Effect<boolean>): () => void {
		this.#validators.add(validate);
		return () => this.#validators.delete(validate);
	}
	/** Asked once the draft is valid, before it is sent: `false` (the person declined) sends nothing. */
	confirm_submit(ask: () => Effect.Effect<boolean>): () => void {
		this.#confirms.add(ask);
		return () => this.#confirms.delete(ask);
	}
	get revision(): number | undefined {
		return this.#revision;
	}
	queue_children(relation: string, operations: readonly ChildOperation[]): void {
		const input = this.spec.children?.[relation];
		if (
			input === undefined ||
			operations.some((operation) => input[operation.action] === undefined)
		)
			throw new Error('This child operation is not declared by the parent input.');
		const previous = this.children[relation] ?? [];
		if (equal_json(previous, operations)) return;
		this.#clearRefusal();
		if (operations.length > 0) this.#userEdited = true;
		this.children = { ...this.children, [relation]: operations };
		this.#persist();
	}
	/** What a proposal does to `relation`, as its editor writes it. */
	opened_children(relation: string): readonly ChildOperation[] {
		return this.#opened_children[relation] ?? [];
	}
	/** Queues initial or proposed children as their own editor writes them, which is no edit of the person's. */
	open_children(relation: string, operations: readonly ChildOperation[]): void {
		const input = this.spec.children?.[relation];
		if (
			input === undefined ||
			operations.some((operation) => input[operation.action] === undefined)
		)
			throw new Error('This child operation is not declared by the parent input.');
		if (this.purpose.kind === 'proposal' || !this.#hasSavedDraft) {
			this.#opened_children = { ...this.#opened_children, [relation]: operations };
		}
		this.children = { ...this.children, [relation]: operations };
	}
	validate(): boolean {
		this.submitted = true;
		this.#refused = false;
		this.errors = check(this.spec, this.values, this.#text.t);
		return this.errors.size === 0 && this.semantic_errors.length === 0;
	}
	prepare(): Effect.Effect<boolean> {
		return Effect.gen({ self: this }, function* () {
			this.pending = true;
			yield* this.#drain;
			return this.can_submit && this.validate();
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					this.pending = false;
				})
			)
		);
	}

	/** A parent transaction settles the same native child draft without submitting it separately. */
	accept(outcome: Outcome, sent: Row = this.values): void {
		const target = this.spec.target;
		if (
			target.of === 'model' &&
			(outcome.kind === 'committed' || outcome.kind === 'pending_approval')
		) {
			const own = outcome.records.find(
				(record) => record.model === target.model && record.id === target.id
			);
			if (own !== undefined) {
				this.#revision = own.revision;
				if (outcome.kind === 'committed')
					this.#around = { ...this.#around, ...changed(this.base, sent), revision: own.revision };
			}
		}
		const settled = settle(this.spec, this.base, sent, outcome, this.#text);
		this.base = settled.base;
		if (settled.draft !== null) this.values = settled.draft;
		this.#refused = outcome.kind === 'refused' && settled.errors.size > 0;
		this.errors = settled.errors;
		this.notice = settled.notice;
		if (settled.newKey) this.#key = randomId();
		if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
			this.children = {};
			this.#clearStorage();
		} else {
			this.#persist();
		}
		for (const receive of this.#beforeOutcomes) receive(outcome);
		for (const receive of this.#outcomes) receive(outcome);
	}
	/** Waits for uploads, then asks every rule of the form: `false` leaves its problems on the fields. */
	#ready = Effect.gen({ self: this }, function* () {
		yield* this.#drain;
		const valid = yield* Effect.forEach([...this.#validators], (validate) => validate(), {
			concurrency: 'unbounded'
		});
		if (!this.validate() || valid.some((value) => !value)) return false;
		for (const ask of this.#confirms) if (!(yield* ask())) return false;
		return true;
	});
	/** What this draft writes of its row: a create's values or an update's changes, and what a proposal gave beyond the form. */
	writes(): Record<string, Value> {
		if (this.purpose.kind === 'proposal')
			return { ...this.beyond, ...proposedValues(this.spec, this.base, this.values, this.#own) };
		return this.spec.target.of === 'model' && this.spec.target.mode === 'update'
			? changed(this.base, this.values)
			: Object.fromEntries(Object.entries(this.values).filter(([, value]) => value !== null));
	}
	/** A proposal's row as its form shows it now: a create's values, an update's `{ target, set }`. */
	proposed_row(): Row {
		const target = this.spec.target,
			id = target.of === 'model' ? target.id : undefined,
			mode = id === undefined ? 'create' : 'update';
		const row = { ...this.writes(), ...childOperations(this.children, mode).set };
		if (id === undefined)
			return this.create_id === undefined ? row : { id: this.create_id, ...row };
		const revision = this.#revision;
		return { target: { id, ...(revision === undefined ? {} : { revision }) }, set: row };
	}
	/** `proposed_row` once the form is valid, for its host to send; `null` while it has a problem to fix. */
	propose(): Effect.Effect<Row | null> {
		return Effect.gen({ self: this }, function* () {
			if (this.pending) return null;
			this.pending = true;
			this.notice = null;
			if (!(yield* this.#ready)) return null;
			if (Object.keys(this.extra_acts).length > 0) {
				this.notice = {
					tone: 'danger',
					text: (this.#text.t ?? default_ui_text)('proposalWritesElsewhere')
				};
				return null;
			}
			return this.proposed_row();
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					this.pending = false;
				})
			)
		);
	}
	/** Sends the draft; the draft stays until the outcome settles it. Resolves `null` when nothing was sent. */
	submit(): Effect.Effect<Outcome | null> {
		return Effect.gen({ self: this }, function* () {
			if (this.purpose.kind === 'proposal' || this.pending || !this.can_submit) return null;
			this.pending = true;
			if (!(yield* this.#ready)) return null;
			const scalar = payload(this.spec, this.base, this.values, this.#revision);
			const target = this.spec.target;
			if (target.of === 'automation') {
				if (scalar === null) return null;
				const start = this.#start;
				if (start === undefined)
					return yield* Effect.die(
						new Error('An automation form requires a start implementation.')
					);
				this.notice = null;
				const sent = { ...this.values };
				const input = JSON.stringify(scalar);
				const handle =
					this.#startAttempt?.key === this.#key && this.#startAttempt.input === input
						? this.#startAttempt.handle
						: start(target.automation, scalar);
				this.#startAttempt = { key: this.#key, input, handle };
				const result = yield* Effect.result(automation_outcome(handle));
				if (result._tag === 'Failure') {
					this.notice = { tone: 'danger', text: result.failure.message };
					return null;
				}
				const outcome = result.success;
				this.run =
					handle.mode === 'job' &&
					(outcome.kind === 'committed' || outcome.kind === 'running' || outcome.kind === 'unknown')
						? handle
						: null;
				this.accept(outcome, sent);
				if (outcome.kind === 'committed' && handle.mode === 'job')
					this.notice = { tone: 'info', text: this.#text.running, run: handle.id };
				return outcome;
			}
			const nested = childOperations(this.children, target.mode);
			const hasChildren = Object.keys(nested.set).length > 0;
			const withCreateId = (row: Value | null) =>
				target.of === 'model' &&
				target.mode === 'create' &&
				this.create_id !== undefined &&
				value_object(row)
					? { id: this.create_id, ...row }
					: row;
			const input = !hasChildren
				? withCreateId(scalar)
				: target.of === 'model' && target.mode === 'create'
					? withCreateId({ ...(value_object(scalar) ? scalar : {}), ...nested.set })
					: {
							target: {
								id: target.id ?? null,
								...(this.#revision === undefined ? {} : { revision: this.#revision })
							},
							set: {
								...(value_object(scalar) && value_object(scalar['set']) ? scalar['set'] : {}),
								...nested.set
							}
						};
			const acts = {
				...(input === null ? {} : { [this.spec.callable]: [input] }),
				...this.extra_acts
			};
			if (Object.keys(acts).length === 0) return null;
			this.notice = null;
			const sent = { ...this.values };
			const result = yield* Effect.result(actOutcome(this.#act(acts, { key: this.#key })));
			// A confirmed action's unreadable output is not a retryable unknown outcome.
			if (result._tag === 'Failure') {
				this.notice = { tone: 'danger', text: result.failure.message };
				return null;
			}
			const outcome = result.success;
			this.accept(outcome, sent);
			return outcome;
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					this.pending = false;
				})
			)
		);
	}
	reset(): void {
		this.#key = randomId();
		this.#propose();
		this.errors = new Map();
		this.#refused = false;
		this.submitted = false;
		this.#touched = new Set();
		this.#settledDerives.clear();
		this.#userEdited = false;
		this.notice = null;
		this.run = null;
		this.#startAttempt = undefined;
		for (const form of this.child_forms.values()) form.reset();
		this.child_forms.clear();
		this.#clearStorage();
		this.sync_derived();
		for (const reset of this.#resets) reset();
	}

	#clearStorage(): void {
		this.#hasSavedDraft = false;
		this.#savedAt = null;
		if (this.#localDraft !== undefined) {
			deleteLocalDraft(
				this.#localDraft.actor,
				this.#localDraft.model,
				this.#localDraft.kind,
				this.#localDraft.id
			);
			return;
		}
		if (this.#storageKey === undefined) return;
		try {
			const storage = this.#storage();
			if (storage === null) return;
			storage.removeItem(this.#storageKey);
			for (let i = storage.length - 1; i >= 0; i--) {
				const key = storage.key(i);
				if (key?.startsWith(`${this.#storageKey}/`)) storage.removeItem(key);
			}
		} catch {
			// fuselage-check:allow empty-catch -- localStorage security denial leaves nothing to clear on form reset
		}
	}
}

const KEY = Symbol.for('norbital.ui.form');
export const provideForm = (form: FormState) => setContext(KEY, form);
/** The enclosing `Form`'s state, or `undefined` outside a form. */
export const use_form = (): FormState | undefined => getContext<FormState | undefined>(KEY);

const RECORD_CONTROLLER = Symbol.for('norbital.ui.recordController');
/** The enclosing record's shared form state, historical-view guard, and auto-save flag. */
export type RecordControllerScope = {
	readonly current: FormState | null;
	readonly historical?: boolean;
	readonly auto_save?: boolean;
};
export const provideRecordController = (scope: RecordControllerScope) =>
	setContext(RECORD_CONTROLLER, scope);
/** The enclosing native record controller; check `historical` before refreshing or entering edit mode after an action. */
export const use_record_controller = () =>
	getContext<RecordControllerScope | undefined>(RECORD_CONTROLLER);
