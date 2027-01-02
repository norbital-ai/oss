<!--
@component
A record's frame: heading, state pill, actions, tabs, history and runs around its body (a registered representation, the
`children` snippet, or the generated view), with Edit / Save in the footer; a past revision shows read-only.
@example
<RecordShell {ctx} of="invoice" id={row.id} />
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import type {
		ModelKey,
		InsertOf,
		PolicyOf,
		PolicyRecordModelOf,
		RecordOf,
		Row
	} from '../model/types.js';
	import type { Outcome } from '../client/contract.js';
	import type { FormProps } from '../form/form.svelte';
	import type { RunsForProps } from '../runs/RunsFor.svelte';
	import { FormState } from '../form/form-state.svelte.js';
	import type { ProposalHost } from '../form/proposal.js';
	import type { RecordHistoryConfig } from './history.js';
	import type { RecordView } from './types.js';
	export type { RecordHistoryConfig, RecordHistorySource } from './history.js';

	/** An authored tab; a `keep_alive` tab stays mounted while hidden, so a form inside it keeps its state. */
	export type RecordTab = {
		/** The stable key; the record reopens on the tab it was last on. */
		name: string;
		/** The tab's label. */
		title: string;
		/** The tab's content. */
		body: Snippet;
		/** An Iconify id before the title. */
		icon?: string;
		/** A count after the title; `null` or `undefined` hides it. */
		count?: number | null;
		/** `danger`: what the tab holds needs attention, so its icon, title and count are red. */
		tone?: 'danger';
		keep_alive?: true;
	};
	/** How a view creates its own way: the footer's one button, which ⌘S presses too. */
	export type RecordCreate = {
		/** The button's words. */
		label: string;
		/** Not ready to create yet. */
		disabled?: boolean;
		/** Creating now (`use_act`'s `pending`). */
		pending?: boolean;
		run(): void;
	};
	/** One single-record action surfaced in the record header's single-lightning (`zap`) actions menu beside History. */
	export type RecordAction = {
		/** Stable key; defaults to `label`. */
		readonly key?: string;
		/** Iconify id (e.g. `'lucide:file-down'`). */
		readonly icon: string;
		/** Action label shown in the menu. */
		readonly label: string;
		/** Optional short description shown under the label (replaced by disabled reason when disabled). */
		readonly description?: string;
		/** Menu section (`'actions'` default, `'documents'`, `'danger'`). */
		readonly group?: 'actions' | 'documents' | 'danger';
		/** Destructive visual styling; defaults to `'danger'` group unless overridden. */
		readonly destructive?: boolean;
		/** `true` disables the action; a string disables it and displays that reason inline under the label. */
		readonly disabled?: boolean | string;
		/** Optional confirmation modal asked before running. */
		readonly confirm?: {
			readonly title: string;
			readonly body?: string;
			readonly confirm_label?: string;
			readonly cancel_label?: string;
			readonly destructive?: boolean;
		};
		/** Action handler: returning an `Effect` shows per-item pending state and toasts outcomes/errors; returning `void` closes the menu immediately. */
		readonly run: () => Effect.Effect<unknown, Error> | void;
	};
	/** The props of `RecordShell`, typed by the model `of` and policy context `ctx`. */
	type RecordShellProps<C extends ModelKey = ModelKey, Ctx extends UiContext = UiContext> = {
		/** The page context (`ctx`), passed whole. */
		ctx: Ctx;
		/** The record's model. */
		of: PolicyRecordModelOf<C, PolicyOf<Ctx>>;
		/** The stored row; absent with `mode="create"`. */
		id?: FormProps<C>['id'];
		/** Optional approval request id to view in fixated approval mode (its checkpoint, header outcome badge and locked history). */
		approval?: string | undefined;
		/** `view` (default) reads with an Edit button; `edit` opens in edit mode; `create` drafts a new record. */
		mode?: 'view' | 'edit' | 'create';
		/** Create mode: the pre-filled values (a page's scope). */
		values?: Partial<InsertOf<C>>;
		/** Kit-only: `RecordProposal` sends the write itself. */
		proposal?: ProposalHost;
		/** Generated view: create offers these beyond `values`' keys; update shows only these, in this order (else every field). */
		fields?: FormProps<C>['fields'];
		/** Pure draft rules, shared with the model's guarded write. */
		validate?: FormProps<C>['validate'];
		/**
		 * Generated view (read, edit, create): unassigned fields lead in one untitled, always-open group.
		 * Declared `Section`s follow in their authored order. Titles and summaries arrive translated.
		 */
		sections?: FormProps<C>['sections'];
		/** Generated view: a field's own editor by name, in place of its kind's (`Field editor`). */
		editors?: FormProps<C>['editors'];
		/** Generated view: a field's own readonly view by name, in place of its kind's (`Field view`). */
		viewers?: FormProps<C>['viewers'];
		/** The heading; default the record's label fields by kind (a create: "New <singular>"). */
		title?: string;
		/** Hide the model noun when the authored heading already identifies the record. */
		eyebrow?: boolean;
		/**
		 * A page-level shell: `false` drops its heading row and history scrubber when the page header already names the
		 * record. A `Snippet` replaces the heading on the same single line as the header tools, flushed to the start.
		 */
		header?: boolean | Snippet;
		/** A stored record stays in edit mode and saves as it is edited; a number sets the debounce in milliseconds (`true`: 700). The footer shows the save status. */
		auto_save?: boolean | number;
		/** A line under the heading: text, or field names shown by kind (`['customer', 'due_on']` → `Acme · Jan 2, 2026`). */
		subtitle?: string | readonly string[];
		/** Iconify id inside the state pill. */
		icon?: string;
		/** The state pill's text. */
		badge?: string;
		/** A UI-only lock reason: the footer shows a lock instead of Edit while the record is not in edit mode. */
		lock?: string;
		/** One sentence behind the pill. */
		hint?: string;
		/** Placed in the record header (e.g. an "Approve" action). */
		actions?: Snippet;
		/** Beside the label in the chrome (e.g. a timeline trigger). */
		trailing?: Snippet;
		/**
		 * Create mode: how the view creates, where that is not the model's own create (an automation that books), in place
		 * of the footer's Clear and Create. `false`: nothing to create yet (a choice before the form). The record's own
		 * draft is then never sent.
		 */
		create?: RecordCreate | false;
		/** Single-record actions hoisted into the header single-lightning (`zap`) menu directly left of History; hidden while a request holds the record. */
		record_actions?: readonly RecordAction[];
		/**
		 * A short line at the start of the footer, opposite Edit / Save (a status, what saving does). While a draft has
		 * unsaved changes the footer says so instead.
		 */
		footer?: string | Snippet;
		/** Authored tabs after the record's own; a tab an enclosing page's strip already shows is not repeated. */
		tabs?: readonly RecordTab[];
		/** Related records included in the native History popover, scoped by read queries. */
		history?: RecordHistoryConfig;
		/** Runs whose subject is this record, shown as a Runs tab. */
		runs?: readonly RunsForProps[];
		/**
		 * The representation's body; absent → the representation registered for `of`, else the generated view. It receives
		 * the record shown — the scrubbed revision while one is picked — as `use_record_view()` also does beneath. A model's
		 * `+representation.svelte` takes `{ view: RecordView<C> }` or reads `use_record_view()`, never `$props().row`/`record`.
		 */
		children?: Snippet<[RecordView<C>]>;
		/** A committed or approval-held save, after it is toasted. Default: a create opens the new record. */
		on_done?: (outcome: Outcome) => void;
	};
	// the tab each record was last on, for this page's life: reopening a record after a child record closes (a trial
	// opened from its project's Trials tab) lands where the person left it, not back on the first tab
	const lastTab = new Map<string, string>();
	const AUTO_SAVE_DEFAULT_MS = 700;
	const resolveAutoSave = (value: boolean | number | null | undefined): number | null =>
		value === true
			? AUTO_SAVE_DEFAULT_MS
			: typeof value === 'number' && Number.isFinite(value) && value >= 0
				? value
				: null;
</script>

<script lang="ts" generics="C extends ModelKey, Ctx extends UiContext = UiContext">
	import { Effect } from 'effect';
	import { fork, observe_once } from '../effect/index.js';
	import { contentMotion } from '../form/content-motion.js';
	// The record frame: label, state pill, actions, the UI tab, authored tabs and Runs. One tab row: a nested
	// shell shows its body only, and a tab a page's own strip already shows is not repeated. The record's header carries
	// the record/approval toggle for native proposals and the history scrubber: a past revision shows
	// read-only in the body. Without a body it renders the model's `+representation.svelte` or the generated view.
	import Icon from '../primitives/icon/iconify.svelte';
	import { reset_inset } from '../layout/inset.svelte.js';
	import { getContext, onDestroy, setContext, untrack } from 'svelte';
	import Badge from '../primitives/badge/badge.svelte';
	import SteadyLabel from '../primitives/steady-label/steady-label.svelte';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import { Button } from '../primitives/button/index.js';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import { TAB_LEVEL, Tabs, type TabItem } from '../primitives/tabs/index.js';
	import Form from '../form/form.svelte';
	import FormBody from '../form/form-body.svelte';
	import Problems from '../form/problems.svelte';
	import ChildGrid from '../relations/ChildGrid.svelte';
	import Alert from '../primitives/alert/alert.svelte';
	import { fields_text, format, type Value as FieldValue } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import {
		create_draft_id,
		create_values,
		on_created_callback,
		open_record,
		remember_create,
		remembered_create,
		remembered_create_draft
	} from './navigation.js';
	import { actorKeyOf } from '../form/local-drafts.kernel.js';
	import { readLocalDraft } from '../form/local-drafts.svelte.js';
	import { randomId } from '../utilities/url.js';
	import { toast } from '../toast/toast.svelte.js';
	import { provide_model } from '../model/context.js';
	import { provideRecordView, representations } from './context.js';
	import { fuselage_of } from '../client/context.js';
	import { type RestorePreview } from './types.js';
	import * as Dialog from '../primitives/dialog/index.js';
	import Value from '../cell/Value.svelte';
	import type { ApprovalDecision, ApprovalView, HistorySnapshot } from '../client/contract.js';
	import { humanize } from '../text/messages.js';
	import { actOutcome, notify } from '../actions/outcome.js';
	import ApprovalControls from '../approval/ApprovalControls.svelte';
	import RequestChanges from '../approval/RequestChanges.svelte';
	import {
		HeldChanges,
		provide_held_changes,
		use_held_changes,
		type Held
	} from '../approval/changed.svelte.js';
	import { approvalOf, approvalStatus, frozen, lockText, moveText } from '../approval/row.js';
	import { matchesLock } from './lock.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { ui_text } from '../primitives/utils.js';
	import {
		Debounced,
		create_shortcuts,
		register_shortcut_scope,
		watch as changes
	} from '../behaviors/index.js';
	import { dissolve } from '../behaviors/handover.js';
	import { provideRecordController, use_record_controller } from '../form/form-state.svelte.js';
	import { changed, draftKey, formSpec, locked } from '../form/draft.js';
	import { pendingUnload } from '../form/unload.js';
	import { mapped, queryState, type ReadState } from '../read/state.js';
	import {
		checkpoints,
		historicalFields,
		historicalValue,
		resolveApprovalCheckpoint,
		resolveCheckpointDiff,
		skipText,
		type Checkpoint,
		type FieldChange
	} from './history.js';
	import { label, lowerLead, singular, msg } from '../text/messages.js';
	import { listRequest, refLabel, refOf, unref, type Refs } from '../relations/select.js';
	import { record_reading, type RecordReading } from './reading.svelte.js';
	import { by_id, first_of, request_json } from '../read/request.js';
	import { RUNS_GROUP } from '../runs/RunsFor.svelte';
	import RecordTimeline, { type HistoryView } from './RecordTimeline.svelte';
	import RunsFor from '../runs/RunsFor.svelte';

	let {
		ctx,
		of,
		id,
		approval,
		mode = 'view',
		values,
		proposal,
		fields = [],
		validate,
		sections = [],
		editors,
		viewers,
		title,
		eyebrow = true,
		header = true,
		auto_save,
		subtitle,
		icon,
		badge,
		lock,
		hint,
		actions,
		trailing,
		footer,
		create,
		record_actions,
		tabs = [],
		history: historyOptions,
		runs = [],
		children,
		on_done
	}: RecordShellProps<C, Ctx> = $props();
	// `of` and `id` are re-read whenever the parent updates (the shell's sheet list builds fresh entries on every URL
	// change); what loads (the read, the representation, the approvals) keys on their values, so an unchanged record
	// never drops to its skeleton and back
	const readOf = $derived(of),
		readId = $derived(id);
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const formText = ui_text();
	provide_model(() => of);

	const headerSnippet = $derived(typeof header === 'function' ? header : undefined);
	const showPageHeader = $derived(header !== false);
	// a representation that renders <RecordShell of={same}> without a body gets the generated view, not itself again;
	// a shell inside a framed shell (a record within a record's tab) shows its body only: a record view has one tab row
	const INSIDE = 'ui.views.record';
	// The native read feeds both the record view and Form's model-specific record contract.
	type StoredRecord = RecordOf<C> & Row;
	type Scrub = { readonly past: StoredRecord | null };
	type AutoSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'invalid' | 'error';
	type AutoSaveState = {
		readonly active: boolean;
		readonly status: AutoSaveStatus;
		retry(): void;
	};
	type Decoration = {
		head: Snippet;
		foot: Snippet;
		readonly eyebrow: string | null;
		readonly name: string;
		readonly auto_save: number | null;
		readonly create: RecordCreate | false | undefined;
		readonly record_actions: readonly RecordAction[] | undefined;
	};
	type FormSubmit = {
		readonly label: string | undefined;
		readonly writable: boolean;
		readonly disabled: boolean;
	};
	type NativeSubmit = {
		readonly entries: readonly FormSubmit[];
		add(entry: FormSubmit): () => void;
	};
	type Approvals = {
		readonly current: readonly ApprovalView[] | undefined;
		readonly loading: boolean;
		readonly error: unknown;
		refetch(): Effect.Effect<void>;
	};
	const carriedCreateValues = create_values<InsertOf<C>>();
	const carriedDraftId = create_draft_id();
	const carriedOnCreated = on_created_callback();
	const parent = getContext<
		| {
				readonly of: string;
				readonly id: string | undefined;
				readonly loaded: ReadState<Row | null>;
				readonly live: Row | null;
				readonly query: string | undefined;
				readonly permission: RecordReading['permission'];
				readonly permission_error: RecordReading['permission_error'];
				readonly approvals: Approvals;
				readonly approval: string | undefined;
				readonly open_history?: () => void;
				readonly proposing: boolean;
				readonly auto_save?: AutoSaveState;
				scrub?: Scrub;
				history?: { set(config: RecordHistoryConfig): void };
				decorate?: (entry: Decoration) => () => void;
		  }
		| undefined
	>(INSIDE);
	const inside = $derived(parent?.of);
	const nested = parent !== undefined;
	const framed = !nested;
	// The record frame shares its host's edge. Its tab strip and panels must line up
	// with the header and footer, even when there is no surrounding Bound.
	if (framed) reset_inset(true);
	const sameRecord = $derived(inside === of && parent?.id === id);
	const proposing = untrack(
		() => proposal !== undefined || (sameRecord && parent?.proposing === true)
	);
	// A representation can decorate its record, but the outer shell always owns the bounded native frame.
	let decorations = $state.raw<readonly Decoration[]>([]);
	const decoration = $derived(decorations.at(-1));
	function decorate(entry: Decoration): () => void {
		decorations = [...decorations, entry];
		return () => {
			decorations = decorations.filter((item) => item !== entry);
		};
	}
	const FORM_SUBMIT = Symbol.for('ui.record.form.submit');
	const inheritedSubmit = getContext<NativeSubmit | undefined>(FORM_SUBMIT);
	let formSubmits = $state.raw<readonly FormSubmit[]>([]);
	const nativeSubmit: NativeSubmit | undefined = framed
		? {
				get entries() {
					return formSubmits;
				},
				add(entry) {
					formSubmits = [...formSubmits, entry];
					return () => {
						formSubmits = formSubmits.filter((item) => item !== entry);
					};
				}
			}
		: untrack(() => sameRecord)
			? inheritedSubmit
			: undefined;
	setContext(FORM_SUBMIT, nativeSubmit);
	// the outermost shell of a stored record owns its header chrome: the toggle, the scrubber and the revision shown;
	// its own representation's shell (same model) shows that revision too
	const owner = untrack(() => mode !== 'create' && id !== undefined && framed);
	const scrub: Scrub | undefined = owner
		? {
				get past() {
					return past ?? approvalProjection;
				}
			}
		: untrack(() => sameRecord)
			? parent?.scrub
			: undefined;
	let historyConfig = $state<RecordHistoryConfig>({});
	changes(
		() => {
			if (historyOptions === undefined) return null;
			if (owner) return { config: historyOptions, history: undefined };
			return sameRecord ? { config: historyOptions, history: parent?.history } : null;
		},
		(next) => {
			if (next === null) return;
			if (owner) historyConfig = next.config;
			else next.history?.set(next.config);
		}
	);
	setContext(INSIDE, {
		get of() {
			return of;
		},
		get id() {
			return id;
		},
		get loaded() {
			return loaded;
		},
		get live() {
			return live;
		},
		get query() {
			return readQuery;
		},
		get permission() {
			return permission;
		},
		get permission_error() {
			return permissionFailure;
		},
		get approvals() {
			return requests;
		},
		get approval() {
			return effectiveApproval;
		},
		open_history: owner
			? () => (historyView = viewMode.kind === 'approval_open' ? 'request' : 'open')
			: untrack(() => sameRecord)
				? parent?.open_history
				: undefined,
		proposing,
		get auto_save() {
			return autoSaveState;
		},
		scrub,
		history: owner
			? {
					set(config: RecordHistoryConfig) {
						historyConfig = config;
					}
				}
			: untrack(() => sameRecord)
				? parent?.history
				: undefined,
		decorate: framed ? decorate : untrack(() => sameRecord) ? parent?.decorate : undefined
	});
	// the tab strips around this record (a page's own tabs): an authored tab they already show is not repeated
	const around = getContext<{ shown: readonly string[] } | undefined>(TAB_LEVEL);
	const registry = representations();
	// the representation's module loads on first use, so importing it (and `$fuselage`) waits for a record to show
	const Representation = $derived(
		inside === readOf || children !== undefined
			? undefined
			: registry?.[readOf]?.().then((m) => m.default)
	);

	// read in this component, the query is live: it follows the record's revisions until the shell unmounts.
	// A same-record representation shell inherits its owner's loaded row directly so its footer never flickers on mount.
	const found = record_reading(
		() => fuselage,
		() =>
			!sameRecord && mode !== 'create' && readId !== undefined
				? { of: readOf, id: readId, queries: kinds.catalog?.[readOf]?.queries ?? [] }
				: null
	);
	const loaded = $derived(sameRecord && parent !== undefined ? parent.loaded : found.state);
	const live = $derived(
		sameRecord && parent !== undefined ? parent.live : loaded.kind === 'ready' ? loaded.value : null
	);
	// the query the row was read through (absent: the view query)
	const readQuery = $derived(sameRecord && parent !== undefined ? parent.query : found.query);
	// what the viewer may do with it, live with the row it follows
	const permission = $derived(
		sameRecord && parent !== undefined ? parent.permission : found.permission
	);
	const permissionFailure = $derived(
		sameRecord && parent !== undefined ? parent.permission_error : found.permission_error
	);
	const complete = $derived(
		live === null ? null : fuselage.project_record(readOf, live, readQuery)
	);
	// ── the scrubber (owner only): the revision the body shows, read as of that revision; live when idle ──
	type HistoryScrub =
		| { readonly kind: 'live' }
		| { readonly kind: 'loading'; readonly revision: number; readonly request: number }
		| {
				readonly kind: 'snapshot';
				readonly revision: number;
				readonly snapshot: HistorySnapshot;
				readonly projection: StoredRecord | null;
				readonly changes: readonly FieldChange[];
				readonly restoreError: string | null;
		  }
		| { readonly kind: 'error'; readonly revision: number | null; readonly message: string };

	let scrubState = $state.raw<HistoryScrub>({ kind: 'live' });
	let asked = 0;
	const viewing = $derived(
		scrubState.kind === 'loading' || scrubState.kind === 'snapshot' ? scrubState.revision : null
	);
	const past = $derived(scrubState.kind === 'snapshot' ? scrubState.projection : null);
	const historical = $derived(scrubState.kind === 'snapshot' ? scrubState.snapshot : null);
	const historyError = $derived(
		scrubState.kind === 'error'
			? scrubState.message
			: scrubState.kind === 'snapshot'
				? scrubState.restoreError
				: null
	);
	const latest = $derived(typeof live?.['revision'] === 'number' ? live['revision'] : 0);
	function pick(r: number | null, _at?: string | null, changes: readonly FieldChange[] = []) {
		if (!canScrub) return;
		const request = ++asked;
		if (r === null || (latest > 0 && r >= latest) || id === undefined) {
			scrubState = { kind: 'live' };
			return;
		}
		scrubState = { kind: 'loading', revision: r, request };
		fork(
			fuselage.history(of, id, { at: { revision: r }, view: true }).pipe(
				Effect.tap((value) =>
					Effect.sync(() => {
						if (request !== asked) return;
						if (value === null) {
							scrubState = { kind: 'live' };
						} else {
							scrubState = {
								kind: 'snapshot',
								revision: r,
								snapshot: value,
								// an invalid revision's captured data is shown, never projected into the representation
								projection: value.incompatible.length === 0 ? value.projection : null,
								changes,
								restoreError: null
							};
						}
					})
				)
			),
			() => {
				if (request !== asked) return;
				scrubState = {
					kind: 'error',
					revision: r,
					message: msg(fuselage, 'record.historyFailed')
				};
			}
		);
	}
	// ── per-record restore: the viewed revision's own fields as a new latest revision, never a rollback ──
	// the preview is read when the person asks for it, not on every scrub step (each one is an act)
	const canRestore = $derived(
		owner &&
			viewing !== null &&
			historical !== null &&
			historical.incompatible.length === 0 &&
			id !== undefined &&
			!frozen(live) &&
			fuselage.restore !== undefined
	);
	let previewOf = $state<number | null>(null);
	const restorable = observe_once(() => {
		void latest;
		return canRestore &&
			previewOf !== null &&
			previewOf === viewing &&
			id !== undefined &&
			fuselage.restore
			? fuselage.restore.preview(of, id, previewOf)
			: null;
	});
	const restoring = $derived(
		restorable.current !== undefined && restorable.current?.revision === viewing
			? restorable.current
			: null
	);
	let restoreDialog = $state<'closed' | 'confirming' | 'restoring'>('closed');
	function restore(p: RestorePreview) {
		const client = fuselage.restore;
		if (client === undefined) return;
		restoreDialog = 'restoring';
		fork(
			actOutcome(client.run(p.model, p.record, p.revision, p.live)).pipe(
				Effect.tap((o) =>
					Effect.sync(() => {
						restoreDialog = 'closed';
						notify(fuselage, o, msg(fuselage, 'record.restored', { n: p.revision }));
						if (o.kind === 'pending_approval')
							submitted = { model: of, record: id, request_id: o.request_id };
						if (o.kind === 'committed' || o.kind === 'pending_approval') pick(null);
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (restoreDialog === 'restoring') restoreDialog = 'confirming';
					})
				)
			),
			(error) => {
				const message = fuselage.t(error.message);
				if (scrubState.kind === 'snapshot' && scrubState.revision === p.revision) {
					scrubState = { ...scrubState, restoreError: message };
				} else {
					scrubState = { kind: 'error', revision: p.revision, message };
				}
			}
		);
	}
	// the revisions' details load on the scrubber's first hover or focus, and again once the record moves on
	let wanted = $state(false);
	const history = $derived.by<Effect.Effect<readonly Checkpoint[], Error> | null>(() => {
		if (!wanted || id === undefined) return null;
		void latest;
		return fuselage.history(of, id).pipe(Effect.map(checkpoints));
	});
	// the generated form is a model form: its props are read at the model-key domain, which `C` narrows
	const formOf: ModelKey = $derived(of);
	let submitted = $state<{
		model: string;
		record: string | undefined;
		request_id: string;
	} | null>(null);
	const submittedId = $derived(
		submitted?.model === of && submitted.record === id ? submitted.request_id : null
	);
	const effectiveApproval = $derived(approval ?? (sameRecord ? parent?.approval : undefined));
	// the row's `$approval` is live: a decision that moves or closes its request refetches the panel and the badge
	const held = $derived(approvalOf(live));
	// a same-record representation's shell reads its owner's requests: one source for the header badge and the panel
	const inherited = untrack(() => sameRecord) ? parent?.approvals : undefined;
	const fetched = observe_once(() => {
		if (inherited !== undefined) return null;
		void latest;
		void held?.request_id;
		void held?.status;
		void held?.step;
		if (submittedId !== null)
			return fuselage.approvals
				.get(submittedId)
				.pipe(Effect.map((request) => (request === null ? [] : [request])));
		if (
			mode !== 'create' &&
			effectiveApproval === undefined &&
			loaded.kind !== 'ready' &&
			loaded.kind !== 'noAccess'
		)
			return null;
		if (readId === undefined) return Effect.succeed([]);
		const list = fuselage.approvals.list({ model: readOf, records: [readId], all: true });
		const targetApproval = effectiveApproval;
		if (targetApproval === undefined) return list;
		return Effect.flatMap(list, (items) =>
			items.some((request) => request.id === targetApproval)
				? Effect.succeed(items)
				: fuselage.approvals
						.get(targetApproval)
						.pipe(Effect.map((exact) => (exact === null ? items : [exact, ...items])))
		);
	});
	// a reload (after a decision, a new revision) keeps this record's last answer on screen: the panel, its error and
	// its form stay mounted until the next answer replaces them
	let kept = $state.raw<{ key: string; list: readonly ApprovalView[] } | null>(null);
	changes(
		() => fetched.current,
		(list) => {
			if (list !== undefined) kept = { key: `${readOf}/${readId}`, list };
		}
	);
	const requests: Approvals = inherited ?? {
		get current() {
			return fetched.current ?? (kept?.key === `${readOf}/${readId}` ? kept.list : undefined);
		},
		get loading() {
			return fetched.loading;
		},
		get error() {
			return fetched.error;
		},
		refetch: () => fetched.refetch()
	};
	const isOpenStatus = (status: ApprovalView['status']) =>
		status === 'Pending' || status === 'ChangesRequested';
	const openRequest = $derived(
		(requests.current ?? []).find((request) => isOpenStatus(request.status)) ?? null
	);
	// A pinned approval (opened from Approvals ongoing/completed) or a removed record's request (`live === null`).
	const requestedApproval = $derived(
		effectiveApproval !== undefined
			? ((requests.current ?? []).find((request) => request.id === effectiveApproval) ?? null)
			: mode !== 'create' &&
				  (loaded.kind === 'ready' || loaded.kind === 'noAccess') &&
				  live === null
				? ((requests.current ?? []).find(
						(request) => request.model === of && request.record === id
					) ?? null)
				: null
	);
	const closedApproval = $derived(
		requestedApproval !== null && !isOpenStatus(requestedApproval.status) ? requestedApproval : null
	);
	const approvalLoading = $derived(
		mode !== 'create' && effectiveApproval !== undefined && requests.current === undefined
	);
	const approvalId = $derived(
		submittedId ?? requestedApproval?.id ?? openRequest?.id ?? requests.current?.[0]?.id ?? null
	);
	// Explicit, mutually exclusive representation view states:
	// - `create`: drafting a new record
	// - `approval_closed`: archived/decided approval fixated on its approved checkpoint (read-only, hoisted header badge, in-place diffs, no history scrubbing)
	// - `approval_open`: explicitly opened approval (`approval` prop) while Pending/ChangesRequested (live provisional record, in-place diffs, approval controls, no history scrubbing)
	// - `checkpoint`: user-scrubbed past revision on a live record (read-only, `pastPill`, in-place diffs, scrubbing/restore enabled)
	// - `live`: normal live record (editable if permitted, scrubbing enabled; shows in-place diffs & approval controls when `openRequest !== null`)
	type RepresentationMode =
		| { readonly kind: 'create' }
		| { readonly kind: 'approval_open'; readonly request: ApprovalView | null }
		| { readonly kind: 'approval_closed'; readonly request: ApprovalView }
		| { readonly kind: 'checkpoint'; readonly revision: number }
		| { readonly kind: 'live' };
	const viewMode = $derived.by<RepresentationMode>(() => {
		if (mode === 'create') return { kind: 'create' };
		if (closedApproval !== null) return { kind: 'approval_closed', request: closedApproval };
		if (
			effectiveApproval !== undefined &&
			(requestedApproval !== null || requests.current === undefined)
		)
			return { kind: 'approval_open', request: requestedApproval };
		if (viewing !== null) return { kind: 'checkpoint', revision: viewing };
		return { kind: 'live' };
	});
	// Fixated approval mode locks the view to this approval: History opens read-only with no scrubbing to other revisions.
	const canScrub = $derived(viewMode.kind === 'live' || viewMode.kind === 'checkpoint');
	// a decision ends the reviewer's task on this record: the sheet showing it closes, saying what was decided; a record
	// nested in another's view leaves that record's sheet open
	const closeSheet = getContext<(() => void) | undefined>(Symbol.for('ui.sheet.close'));
	function decided(outcome: Outcome, decision: ApprovalDecision) {
		fork(requests.refetch());
		if (outcome.kind !== 'committed' || closeSheet === undefined || (nested && !sameRecord)) return;
		notify(fuselage, outcome, moveText(fuselage, decision));
		closeSheet();
	}
	const pending_approval = $derived(closedApproval === null && openRequest !== null);
	// the badge: the requests once they are read (a decision refetches them), the row's `$approval` only until then
	const openState = $derived(
		closedApproval !== null
			? null
			: requests.current === undefined
				? (held?.status ?? null)
				: openRequest === null
					? null
					: openRequest.status === 'ChangesRequested'
						? 'ChangesRequested'
						: 'Pending'
	);
	const DECISIVE_MOVE = new Set<ApprovalView['log'][number]['move']>([
		'approve',
		'reject',
		'request_changes',
		'supersede',
		'withdraw'
	]);
	const approvalDecision = $derived(
		closedApproval === null
			? null
			: ([...closedApproval.log].reverse().find((e) => DECISIVE_MOVE.has(e.move)) ?? null)
	);
	const approvalHistory = observe_once(() => {
		if (!owner || closedApproval === null || readId === undefined) return null;
		return fuselage.history(readOf, readId).pipe(Effect.map(checkpoints));
	});
	const approvalCheckpoint = $derived(
		closedApproval === null || approvalHistory.current === undefined
			? null
			: resolveApprovalCheckpoint(closedApproval, approvalHistory.current, of, id)
	);
	const approvalRevision = $derived(approvalCheckpoint?.revision ?? null);
	const approvalSnapshot = observe_once(() => {
		if (!owner || closedApproval === null || id === undefined || approvalRevision === null)
			return null;
		return fuselage.history(of, id, { at: { revision: approvalRevision }, view: true });
	});
	const approvalProjection = $derived<StoredRecord | null>(
		approvalSnapshot.current != null && approvalSnapshot.current.incompatible.length === 0
			? approvalSnapshot.current.projection
			: null
	);
	const shownPast = $derived(
		owner
			? viewMode.kind === 'approval_closed'
				? approvalProjection
				: viewMode.kind === 'checkpoint'
					? past
					: null
			: (scrub?.past ?? null)
	);
	const activeRevision = $derived(
		viewMode.kind === 'approval_closed'
			? approvalRevision
			: viewMode.kind === 'checkpoint'
				? viewing
				: null
	);
	const isHistorical = $derived(
		shownPast !== null ||
			viewMode.kind === 'checkpoint' ||
			viewMode.kind === 'approval_closed' ||
			approvalLoading
	);
	// In-place diffs shown directly on the representation's fields and sections:
	// active approvals show their held changes; archived approvals show the net changes of their checkpoint;
	// scrubbed history checkpoints show the changes introduced by that revision.
	const activeDiffs = $derived.by((): readonly Held[] => {
		if (id === undefined) return [];
		if (viewMode.kind === 'approval_open' || (viewMode.kind === 'live' && openRequest !== null)) {
			const activeOpen = viewMode.kind === 'approval_open' ? viewMode.request : openRequest;
			const heldRecords = activeOpen?.records ?? [];
			if (heldRecords.some((r) => r.model === of && r.id === id && r.op === 'create')) return [];
			const lines = new Set(
				Object.values(kinds.catalog?.[of]?.children ?? {}).map((child) => child.model)
			);
			return heldRecords.filter((r) =>
				r.model === of ? r.id === id && r.op === 'update' : lines.has(r.model)
			);
		}
		if (viewMode.kind === 'approval_closed') {
			if (approvalCheckpoint === null || approvalCheckpoint.op !== 'update') return [];
			const diffs = approvalCheckpoint.changes.flatMap((c) =>
				c.before === undefined ? [] : [{ field: c.field, before: c.before, after: c.after }]
			);
			return diffs.length === 0 ? [] : [{ model: of, id, op: 'update', changes: diffs }];
		}
		if (viewMode.kind === 'checkpoint') {
			if (scrubState.kind !== 'snapshot') return [];
			const diffs = resolveCheckpointDiff(scrubState.revision, scrubState.changes).flatMap((c) =>
				c.before === undefined ? [] : [{ field: c.field, before: c.before, after: c.after }]
			);
			return diffs.length === 0 ? [] : [{ model: of, id, op: 'update', changes: diffs }];
		}
		return [];
	});
	let historyView = $state<HistoryView>('closed');
	const openApprovalHistory = () => {
		if (owner)
			historyView =
				viewMode.kind === 'approval_open' || (viewMode.kind === 'live' && openRequest !== null)
					? 'request'
					: 'open';
		else parent?.open_history?.();
	};
	const aroundChanges = untrack(() => sameRecord) ? use_held_changes() : undefined;
	const requested =
		aroundChanges ??
		provide_held_changes(
			new HeldChanges(
				() => ctx,
				() => activeDiffs,
				owner
					? () =>
							(historyView =
								viewMode.kind === 'approval_open' ||
								(viewMode.kind === 'live' && openRequest !== null)
									? 'request'
									: 'open')
					: undefined
			)
		);
	const recorded = new HeldChanges(
		() => ctx,
		() => (closedApproval?.records ?? []).filter((r) => (r.changes ?? []).length > 0)
	);
	// a field draws its change as it mounts, so what is left once the view stands is what it does not show; a request over
	// several of these records may hold another's lines, which are not this view's to tell
	const untold = new Debounced(() => {
		const activeRequest =
			viewMode.kind === 'approval_open' || viewMode.kind === 'approval_closed'
				? viewMode.request
				: openRequest;
		const alone = activeRequest?.records.every((r) => r.model !== of || r.id === id) === true;
		return requested.undrawn((r) => alone || r.model === of);
	}, 150);
	// a valid past revision projects into the representation; an invalid one renders only its captured data
	const row = $derived(live);
	const shown = $derived(shownPast ?? row);
	const typedShown = $derived(shownPast ?? complete);
	const creating = $derived(mode === 'create' && !proposing);
	// what a create was opened with: its draft's prefill, what this history entry kept (a reload has no contexts to carry
	// it), then its opener's; read once a model, since the form's draft is written where this reads
	const opened = $derived.by(() => {
		const model = readOf;
		if (!creating) return { draft: undefined, values: {} };
		return untrack(() => {
			const kept = carriedDraftId ?? remembered_create_draft(model);
			const saved =
				kept === undefined
					? null
					: readLocalDraft(actorKeyOf(fuselage.actor), model, 'create', kept);
			return {
				draft: kept ?? 'default',
				values: Object.assign(
					{},
					saved?.prefill,
					carriedDraftId === undefined ? remembered_create(model) : {},
					carriedCreateValues
				)
			};
		});
	});
	// the values the form starts from and the view tells: this shell's own over what it was opened with (`Object.assign`:
	// a spread loses the model's value types)
	const given = $derived<Partial<InsertOf<C>>>(Object.assign({}, opened.values, values));
	const view = $derived.by<RecordView<C> | null>(() => {
		if (mode === 'create') {
			const v: RecordView<C> = {
				model: of,
				mode: 'create',
				values: given,
				for: () => v
			};
			return v;
		}
		if (typedShown === null) return null;
		const v: RecordView<C> = {
			model: of,
			mode: shownPast !== null ? 'view' : controller?.mode === 'edit' ? 'edit' : 'view',
			record: typedShown,
			...(shownPast !== null || controller?.capabilities == null
				? {}
				: { capabilities: controller.capabilities }),
			for: () => v
		};
		return v;
	});
	const goneActor = (p: { ref: string; name: string | null }) =>
		p.name ?? p.ref.replace(/^[a-z]+:/i, '');
	// A history scrub shows its selected record throughout nested forms.
	provideRecordView({
		get current() {
			return view;
		}
	});
	// One native frame claims the sheet even while loading or rendering a raw custom representation.
	const SHEET = Symbol.for('ui.sheet.header');
	const EYEBROW = Symbol.for('ui.sheet.eyebrow');
	const NAME = Symbol.for('ui.sheet.name');
	// the owner's toggle and scrubber sit in the sheet's title bar beside full screen and close; no shell below claims them
	const CHROME = Symbol.for('ui.sheet.chrome');
	// a proposal is a part of its host's sheet, whose title bar stays the host's
	const sheet = <T,>(key: symbol): T | undefined =>
		framed && proposing ? undefined : getContext<T | undefined>(key);
	const toChrome = sheet<(c: { tools: Snippet } | null) => void>(CHROME);
	const aroundSheet = sheet<(s: Snippet | null) => void>(SHEET);
	const aroundEyebrow = sheet<(text: string | null) => void>(EYEBROW);
	const aroundName = sheet<(text: string | null) => void>(NAME);
	// a page-level record (no sheet around it) frames itself the way a sheet does: an eyebrow row, then the heading the
	// framed shell claims beside the owner's toggles
	// In a nested phone drawer, size containment on the whole create frame can suppress
	// the footer's layout. Scope responsive form fields to the scrolling body instead.
	const sheetCreate = $derived(mode === 'create' && aroundSheet !== undefined);
	const page = framed && aroundSheet === undefined && toChrome === undefined;
	let pageHead = $state<Snippet | null>(null);
	let pageEyebrow = $state<string | null>(null);
	const toSheet = page ? (s: Snippet | null) => (pageHead = s) : aroundSheet;
	const toEyebrow = page ? (text: string | null) => (pageEyebrow = text) : aroundEyebrow;
	setContext(SHEET, toSheet);
	setContext(EYEBROW, toEyebrow);
	changes(
		() => (toSheet === undefined || !framed ? null : { publish: toSheet, head: frameHead }),
		(next) => {
			if (next === null) return;
			next.publish(next.head);
			return () => next.publish(null);
		}
	);
	changes(
		() =>
			toEyebrow === undefined || !framed
				? null
				: {
						publish: toEyebrow,
						text:
							decoration === undefined
								? headerSnippet === undefined && eyebrow && (heading || naming)
									? singular(fuselage, of)
									: null
								: decoration.eyebrow
					},
		(next) => {
			if (next === null) return;
			next.publish(next.text);
			return () => next.publish(null);
		}
	);
	const authoredDecoration: Decoration = {
		head,
		foot,
		get eyebrow() {
			return headerSnippet === undefined && eyebrow && (heading || naming)
				? singular(fuselage, of)
				: null;
		},
		get name() {
			return sheetName;
		},
		get auto_save() {
			return resolveAutoSave(auto_save);
		},
		get create() {
			return create;
		},
		get record_actions() {
			return record_actions;
		}
	};
	changes(
		() => (nested && sameRecord ? parent?.decorate : undefined),
		(publish) => publish?.(authoredDecoration)
	);
	setContext(CHROME, undefined);
	changes(
		() =>
			toChrome === undefined || !(owner || showRecordActions) ? null : { publish: toChrome, tools },
		(next) => {
			if (next === null) return;
			next.publish({ tools: next.tools });
			return () => next.publish(null);
		}
	);

	// ── the generated view: a display grid by the catalog's kinds (else the row's own keys); edits and creates are `Form` ──
	const exposure = $derived(kinds.catalog?.[of]);
	// a section naming a field the model does not have is ignored, said once to the author
	untrack(() => {
		const e = exposure;
		if (e === undefined) return;
		for (const s of sections)
			for (const f of s.fields)
				if (
					e.fields[f] === undefined &&
					e.relations?.[f] === undefined &&
					e.redacted?.[f] === undefined
				)
					console.warn(
						`[ui] RecordShell ${of}: section ${s.name} names unknown field ${f}; ignored`
					);
	});
	const inheritedController = use_record_controller();
	let localController = $state<FormState | null>(null);
	const sharedController = $derived.by(() => {
		const current = inheritedController?.current;
		return sameRecord &&
			current?.spec.target.of === 'model' &&
			current.spec.target.model === of &&
			current.spec.target.id === id
			? current
			: null;
	});
	const controller = $derived(sharedController ?? localController);
	// the approval lock (the host's `under_approval` restriction): editing is refused, and the row says who may edit
	const under_approval = $derived(
		controller?.capabilities?.update.reasons.includes('under_approval') === true
	);
	// a model's own-field lock is the declaration's, not a per-template callback: the page shows a lock, never Edit
	const modelLocked = $derived(
		live !== null &&
			(exposure?.locks ?? []).some(
				(rule) => (rule.except?.length ?? 0) === 0 && matchesLock(live, rule.where)
			)
	);
	const lockReason = $derived(
		lock ?? (modelLocked ? msg(fuselage, 'record.locked') : lockText(fuselage, approvalOf(row)))
	);

	const permissionError = $derived(
		permissionFailure === undefined ? null : msg(fuselage, 'record.permissionsFailed')
	);
	let destroyed = false;
	let latchedAutoSave = false;
	provideRecordController({
		get current() {
			return controller;
		},
		get historical() {
			return isHistorical;
		},
		get auto_save() {
			return autoSaveState.active;
		}
	});
	changes([() => of, () => id, () => live, () => exposure, () => modelLocked], () => {
		if (sharedController) return;
		const spec = formSpec(of, exposure, mode === 'create' ? 'create' : 'update', id);
		if (spec === null || (mode !== 'create' && live === null)) return;
		const current = localController;
		const created =
			current?.spec.target.of !== 'model' ||
			current.spec.target.model !== of ||
			current.spec.target.id !== id;
		if (created) {
			latchedAutoSave =
				!proposing &&
				mode !== 'create' &&
				resolveAutoSave(decoration?.auto_save ?? auto_save) !== null;
			const actorKey = actorKeyOf(fuselage.actor);
			const createDraftId = opened.draft;
			const prefill = Object.fromEntries(
				Object.entries<FieldValue | undefined>(given).flatMap(
					([field, value]): [string, FieldValue][] => (value === undefined ? [] : [[field, value]])
				)
			);
			// a create's prefill and draft id are kept in the history entry: a reload has no contexts to carry them
			if (creating) remember_create(of, prefill, createDraftId);
			const localDraftTarget =
				proposal !== undefined
					? undefined
					: mode === 'create' && createDraftId !== undefined
						? {
								actor: actorKey,
								model: of,
								kind: 'create' as const,
								id: createDraftId,
								prefill,
								on_id: (nextId: string) => remember_create(of, prefill, nextId)
							}
						: mode !== 'create' && id !== undefined
							? {
									actor: actorKey,
									model: of,
									kind: 'update' as const,
									id,
									prefill: {}
								}
							: undefined;
			localController = new FormState(
				spec,
				live,
				prefill,
				(acts, options) => fuselage.act(acts, options),
				{
					pending_approval: formText('pending_approval'),
					conflict: formText('conflict'),
					unknown: formText('unknown'),
					running: formText('running'),
					t: formText
				},
				(field) => locked(exposure?.fields ?? {}, live, exposure?.locks)(field),
				undefined,
				proposal === undefined
					? {
							kind: 'save',
							draft: draftKey(fuselage.actor, spec, prefill),
							...(localDraftTarget === undefined ? {} : { local: localDraftTarget })
						}
					: { kind: 'proposal', values: proposal.values, children: proposal.children }
			);
			localController.on_outcome(done);
			proposal?.on_form(localController);
			if (!proposing && mode !== 'create' && (mode !== 'edit' || spec.readonly || modelLocked)) {
				// a draft left on this record reopens in edit, unless the record has locked since: then it can never be saved
				if (latchedAutoSave && !spec.readonly && !modelLocked && lock === undefined) {
					localController.mode = 'edit';
				} else if (!localController.restored) {
					localController.mode = 'view';
				} else if (modelLocked) {
					localController.view();
				}
			}
		} else {
			current.spec = spec;
			if (live !== null) current.refresh(live, autoSaveDelay !== null);
		}
		if (created && mode !== 'create' && fuselage.permitted_query !== undefined)
			localController?.expect_capabilities();
	});
	changes([() => localController, () => permission, () => permissionFailure], () => {
		if (localController === null || mode === 'create') return;
		if (permissionFailure !== undefined) localController.fail_capabilities();
		else if (permission !== undefined) localController.capabilities = permission;
	});
	const beforeUnload = pendingUnload(() => localController?.pending === true);
	const editing = $derived(controller?.mode === 'edit');
	const autoSaveDelay = $derived(
		mode === 'create' || proposing ? null : resolveAutoSave(decoration?.auto_save ?? auto_save)
	);
	changes(
		() => autoSaveDelay !== null && mode !== 'create',
		(active) => {
			if (active) latchedAutoSave = true;
		}
	);
	const canAutoEdit = $derived(
		!sharedController &&
			autoSaveDelay !== null &&
			live !== null &&
			!isHistorical &&
			!modelLocked &&
			!under_approval &&
			lock === undefined &&
			localController !== null &&
			!localController.spec.readonly &&
			localController.can_submit
	);
	type AutoSavePhase =
		| { readonly phase: 'idle' }
		| {
				readonly phase: 'scheduled';
				readonly sig: string;
				readonly timer: ReturnType<typeof setTimeout>;
		  }
		| { readonly phase: 'saving'; readonly sig: string }
		| { readonly phase: 'saved' }
		| { readonly phase: 'failed'; readonly sig: string };
	let autoSave = $state.raw<AutoSavePhase>({ phase: 'idle' });
	const autoSaveFailedSig = $derived(autoSave.phase === 'failed' ? autoSave.sig : null);
	const clearAutoSaveTimer = () => {
		if (autoSave.phase === 'scheduled') {
			clearTimeout(autoSave.timer);
			autoSave = { phase: 'idle' };
		}
	};

	changes(
		() => `${of}/${id ?? ''}`,
		() => {
			clearAutoSaveTimer();
			autoSave = { phase: 'idle' };
		}
	);
	changes(
		() =>
			!sharedController &&
			autoSaveDelay !== null &&
			live !== null &&
			!isHistorical &&
			!modelLocked &&
			!under_approval &&
			lock === undefined &&
			localController !== null &&
			!localController.spec.readonly &&
			(localController.capabilities === undefined || localController.can_submit) &&
			localController.mode === 'view',
		(shouldEdit) => {
			if (shouldEdit && localController !== null) localController.mode = 'edit';
		}
	);
	changes(
		() =>
			!sharedController &&
			autoSaveDelay !== null &&
			localController !== null &&
			localController.mode === 'edit' &&
			localController.capabilities !== undefined &&
			!localController.can_submit,
		(cannotEdit) => {
			if (cannotEdit && localController !== null) localController.mode = 'view';
		}
	);
	changes([() => live, () => localController?.pending, () => autoSaveDelay], () => {
		if (sharedController || localController === null || live === null || autoSaveDelay === null)
			return;
		if (!localController.pending) localController.refresh(live, true);
	});
	function pendingDraftSignature(target: FormState | null): string {
		if (target === null || target.mode !== 'edit') return '';
		const diff = changed(target.base, target.values);
		const childrenOps = target.children;
		const hasChildren = Object.values(childrenOps).some((ops) => ops.length > 0);
		const extra = target.extra_acts;
		const hasExtra = Object.keys(extra).length > 0;
		if (Object.keys(diff).length === 0 && !hasChildren && !hasExtra) return '';
		return JSON.stringify({ diff, children: childrenOps, extra });
	}
	const draftSignature = $derived(canAutoEdit ? pendingDraftSignature(localController) : '');
	changes(
		() => draftSignature,
		(sig) => {
			if (autoSave.phase === 'failed' && sig !== autoSave.sig) {
				autoSave = { phase: 'idle' };
			} else if (autoSave.phase === 'saved' && sig !== '') {
				autoSave = { phase: 'idle' };
			}
		}
	);
	function runAutoSave(sig: string): void {
		const target = localController;
		if (
			target === null ||
			target.mode !== 'edit' ||
			target.pending ||
			!target.dirty ||
			!target.can_save ||
			target.requesting_approval ||
			target.resubmitting
		)
			return;
		latchedAutoSave = true;
		clearAutoSaveTimer();
		autoSave = { phase: 'saving', sig };
		fork(
			target.submit().pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (target !== localController) return;
						if (
							outcome === null ||
							(outcome.kind !== 'committed' && outcome.kind !== 'pending_approval')
						) {
							autoSave = { phase: 'failed', sig };
						} else if (outcome.kind === 'committed') {
							autoSave = { phase: 'saved' };
						} else {
							autoSave = { phase: 'idle' };
						}
					})
				)
			)
		);
	}
	changes(
		() => ({
			delay: autoSaveDelay,
			enabled: canAutoEdit && localController?.mode === 'edit',
			sig: draftSignature,
			pending: localController?.pending ?? false,
			canSave: localController?.can_save ?? false,
			approval:
				(localController?.requesting_approval ?? false) || (localController?.resubmitting ?? false),
			failedSig: autoSaveFailedSig,
			formDisabled: (nativeSubmit?.entries ?? []).some((entry) => entry.writable && entry.disabled)
		}),
		(state) => {
			clearAutoSaveTimer();
			if (
				state.delay === null ||
				!state.enabled ||
				state.sig === '' ||
				state.pending ||
				!state.canSave ||
				state.approval ||
				state.formDisabled ||
				state.sig === state.failedSig
			)
				return;
			const sig = state.sig;
			const timer = setTimeout(() => {
				if (autoSave.phase === 'scheduled' && autoSave.timer === timer) {
					runAutoSave(sig);
				}
			}, state.delay);
			autoSave = { phase: 'scheduled', sig, timer };
			return () => {
				if (autoSave.phase === 'scheduled' && autoSave.timer === timer) {
					clearTimeout(timer);
					autoSave = { phase: 'idle' };
				}
			};
		}
	);
	onDestroy(() => {
		destroyed = true;
		const failedSig = untrack(() => (autoSave.phase === 'failed' ? autoSave.sig : null));
		clearAutoSaveTimer();
		if (!latchedAutoSave) return;
		const sig = untrack(() => pendingDraftSignature(localController));
		if (sig !== '' && sig !== failedSig) runAutoSave(sig);
	});
	const ownAutoSave: AutoSaveState = {
		get active() {
			return autoSaveDelay !== null && mode !== 'create';
		},
		get status() {
			const d = localController;
			if (autoSaveDelay === null || d === null || mode === 'create') return 'idle';
			if (d.pending || autoSave.phase === 'saving') return 'saving';
			if (d.errors.size > 0 || d.semantic_errors.length > 0) return 'invalid';
			if (autoSave.phase === 'failed' || (d.notice !== null && d.notice.tone !== 'info'))
				return 'error';
			if (d.dirty || autoSave.phase === 'scheduled') return 'pending';
			return autoSave.phase === 'saved' ? 'saved' : 'idle';
		},
		retry() {
			if (autoSave.phase === 'failed') autoSave = { phase: 'idle' };
			const sig = draftSignature;
			if (sig !== '') runAutoSave(sig);
			else if (localController !== null && localController.dirty) fork(localController.submit());
		}
	};
	const autoSaveState = $derived(
		sameRecord && parent?.auto_save !== undefined ? parent.auto_save : ownAutoSave
	);

	function discardSavedDraft(target: FormState) {
		target.discard_draft();
		toast.success(msg(fuselage, 'draft.discarded'));
		if (mode === 'create' && closeSheet !== undefined && (!nested || sameRecord)) {
			closeSheet();
		} else if (mode !== 'create') {
			target.view();
		}
	}

	// ── Single-record header actions (`zap`) + built-in native Delete ──
	let recordActionsOpen = $state(false);
	let recordActionPending = $state<Readonly<Record<string, true>>>({});
	const effectiveRecordActions = $derived<readonly RecordAction[]>(
		decoration?.record_actions ?? record_actions ?? []
	);
	const canDeleteRecord = $derived.by(() => {
		if (
			mode === 'create' ||
			id === undefined ||
			live === null ||
			isHistorical ||
			openState !== null ||
			lock !== undefined ||
			modelLocked ||
			under_approval ||
			exposure?.delete !== true
		) {
			return false;
		}
		const grant = exposure.grants?.delete;
		if (grant !== undefined && grant !== 'allow' && grant !== 'conditional') return false;
		const caps = controller?.capabilities_state;
		if (
			caps?.status === 'ready' &&
			!caps.capabilities.delete.allowed &&
			!caps.capabilities.delete.proposal
		) {
			return false;
		}
		return true;
	});
	const recordActionBusy = $derived(Object.keys(recordActionPending).length > 0);
	const deleteThisRecord = () => {
		if (!canDeleteRecord || id === undefined || live === null) return;
		const recordId = id;
		const rev = typeof live['revision'] === 'number' ? live['revision'] : undefined;
		const verdict = fuselage.delete_verdict;
		const heldVerdict =
			verdict === undefined
				? Effect.succeed(false)
				: verdict(of, [recordId]).pipe(
						Effect.map((v) => v === 'approve'),
						Effect.tapCause(Effect.logWarning)
					);
		recordActionPending = { ...recordActionPending, __native_delete__: true };
		fork(
			heldVerdict.pipe(
				Effect.flatMap((approval) =>
					confirm_action({
						title: msg(fuselage, 'record.deleteConfirm'),
						body: msg(fuselage, approval ? 'view.deleteApproval' : 'view.deleteBody'),
						confirm_label: msg(fuselage, 'view.deleteButton'),
						cancel_label: msg(fuselage, 'record.cancel'),
						destructive: true
					})
				),
				Effect.flatMap((confirmed) => {
					if (!confirmed) return Effect.void;
					return actOutcome(
						fuselage.act({
							[`${of}.delete`]: [
								{ target: { id: recordId, ...(rev === undefined ? {} : { revision: rev }) } }
							]
						})
					).pipe(
						Effect.tap((outcome) =>
							Effect.sync(() => {
								notify(fuselage, outcome, msg(fuselage, 'record.deleted'));
								if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
									recordActionsOpen = false;
									if (
										outcome.kind === 'committed' &&
										closeSheet !== undefined &&
										(!nested || sameRecord)
									) {
										closeSheet();
									}
								}
							})
						)
					);
				}),
				Effect.catch((error) =>
					Effect.sync(() => {
						toast.error(fuselage.t(error instanceof Error ? error.message : String(error)));
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						const { __native_delete__: _done, ...rest } = recordActionPending;
						recordActionPending = rest;
					})
				),
				Effect.asVoid
			)
		);
	};
	const isOutcomeLike = (value: unknown): value is Outcome =>
		typeof value === 'object' &&
		value !== null &&
		'kind' in value &&
		['committed', 'pending_approval', 'refused', 'conflict', 'unknown', 'running'].includes(
			String(value.kind)
		);
	function runRecordAction(action: RecordAction, actionKey: string): void {
		if (recordActionPending[actionKey]) return;
		if (
			action.disabled === true ||
			(typeof action.disabled === 'string' && action.disabled !== '')
		) {
			return;
		}
		const execute = () => {
			let result: Effect.Effect<unknown, Error> | void;
			try {
				result = action.run();
			} catch (cause) {
				toast.error(fuselage.t(cause instanceof Error ? cause.message : String(cause)));
				return;
			}
			if (!Effect.isEffect(result)) {
				recordActionsOpen = false;
				return;
			}
			recordActionPending = { ...recordActionPending, [actionKey]: true };
			fork(
				result.pipe(
					Effect.tap((value) =>
						Effect.sync(() => {
							if (isOutcomeLike(value)) {
								notify(fuselage, value);
								if (value.kind === 'committed' || value.kind === 'pending_approval') {
									recordActionsOpen = false;
								}
							} else {
								recordActionsOpen = false;
							}
						})
					),
					Effect.catch((error) =>
						Effect.sync(() => {
							toast.error(fuselage.t(error instanceof Error ? error.message : String(error)));
						})
					),
					Effect.ensuring(
						Effect.sync(() => {
							const { [actionKey]: _done, ...rest } = recordActionPending;
							recordActionPending = rest;
						})
					),
					Effect.asVoid
				)
			);
		};
		if (action.confirm !== undefined) {
			const c = action.confirm;
			fork(
				confirm_action({
					title: c.title,
					...(c.body === undefined ? {} : { body: c.body }),
					confirm_label: c.confirm_label ?? action.label,
					cancel_label: c.cancel_label ?? msg(fuselage, 'record.cancel'),
					...(c.destructive === undefined ? {} : { destructive: c.destructive })
				}).pipe(
					Effect.tap((confirmed) =>
						Effect.sync(() => {
							if (confirmed) execute();
						})
					)
				)
			);
			return;
		}
		execute();
	}
	const recordActionGroups = $derived.by(() => {
		if (openState !== null || isHistorical) return [];
		type MenuEntry = { readonly key: string; readonly action: RecordAction };
		const buckets: Record<'actions' | 'documents' | 'danger', MenuEntry[]> = {
			actions: [],
			documents: [],
			danger: []
		};
		for (let i = 0; i < effectiveRecordActions.length; i++) {
			const action = effectiveRecordActions[i];
			if (action === undefined) continue;
			const group = action.group ?? (action.destructive ? 'danger' : 'actions');
			buckets[group].push({ key: action.key ?? `${group}:${i}:${action.label}`, action });
		}
		if (canDeleteRecord && !effectiveRecordActions.some((a) => a.key === 'delete')) {
			buckets.danger.push({
				key: '__native_delete__',
				action: {
					key: '__native_delete__',
					icon: 'lucide:trash-2',
					label: msg(fuselage, 'record.delete'),
					group: 'danger',
					destructive: true,
					run: deleteThisRecord
				}
			});
		}
		const ordered: {
			readonly group: 'actions' | 'documents' | 'danger';
			readonly title: string;
			readonly items: readonly MenuEntry[];
		}[] = [];
		if (buckets.actions.length > 0) {
			ordered.push({
				group: 'actions',
				title: msg(fuselage, 'record.actionsGroup'),
				items: buckets.actions
			});
		}
		if (buckets.documents.length > 0) {
			ordered.push({
				group: 'documents',
				title: msg(fuselage, 'record.documentsGroup'),
				items: buckets.documents
			});
		}
		if (buckets.danger.length > 0) {
			ordered.push({
				group: 'danger',
				title: msg(fuselage, 'record.dangerGroup'),
				items: buckets.danger
			});
		}
		return ordered;
	});
	const showRecordActions = $derived(recordActionGroups.length > 0);

	function done(o: Outcome) {
		const auto = latchedAutoSave || (autoSaveDelay !== null && mode !== 'create');
		if (!auto || o.kind === 'pending_approval') notify(fuselage, o);
		if (o.kind !== 'committed' && o.kind !== 'pending_approval') return;
		// the created record is this model's; an act's other writes (a transform's side rows) come first or last
		const mine = o.records.find((r) => r.model === of);
		if (o.kind === 'pending_approval') {
			submitted = { model: of, record: id ?? mine?.id, request_id: o.request_id };
		}
		if (!destroyed && (!auto || o.kind === 'pending_approval')) controller?.view();
		if (mode === 'create' && mine !== undefined && carriedOnCreated !== undefined) {
			carriedOnCreated(mine.id);
		}
		if (on_done) on_done(o);
		else if (mode === 'create' && mine !== undefined) open_record(of, mine.id);
	}

	// a lock that arrives while the record is being edited (its parent archived, say) returns it to reading
	changes(
		() => lock !== undefined && controller?.mode === 'edit',
		(held) => {
			if (held) controller?.view();
		}
	);

	// the heading: the author's title, else the record's label fields by kind, else the record id (a create keeps the model's label); above a record's own heading, the singular model label. While
	// the record loads nothing names it yet, and a bar holds the heading's place
	// a relation in the heading or subtitle reads as its target's label (a table cell's rule): one read of the record with
	// those targets' labels nested, never its id (blank until it arrives)
	const labelled = $derived(
		[
			...(exposure?.label_paths ?? exposure?.label ?? []),
			...(typeof subtitle === 'object' ? subtitle : [])
		].filter((f) => refLabel(kinds.catalog, of, f.split('.')[0] ?? f).length > 0)
	);
	const related = $derived(
		mode !== 'create' && id !== undefined && labelled.length > 0
			? mapped(
					fuselage.query(
						request_json(
							listRequest(kinds.catalog, of, { where: { id: { eq: id } }, limit: 1 }, [], labelled)
						)
					),
					(answer) => first_of(answer, of)
				)
			: null
	);
	const refs = $derived.by<Refs>(() => {
		const r = related?.current ?? null;
		if (r === null) return {};
		const resolved = unref(kinds.catalog, of, labelled, [r])[0];
		return resolved === undefined
			? {}
			: Object.fromEntries(
					labelled.flatMap((field) => {
						const ref = refOf(resolved, field);
						return ref === undefined ? [] : [[field, ref]];
					})
				);
	});
	const shownAs = (fs: readonly string[]) =>
		row === null || exposure === undefined
			? ''
			: fields_text(
					exposure.fields,
					{ ...row, ...Object.fromEntries(labelled.map((f) => [f, refs[f]?.text ?? null])) },
					fs,
					{
						locale: kinds.locale ?? fuselage.locale,
						zone: kinds.zone,
						currency: kinds.currency,
						t: (k) => fuselage.t(k),
						model: of
					}
				);
	const naming = $derived(
		title === undefined && mode !== 'create' && row === null && loaded.kind === 'loading'
	);
	const heading = $derived(
		title ??
			(mode !== 'create'
				? naming
					? ''
					: closedApproval !== null && closedApproval.label !== null
						? closedApproval.label
						: row !== null && typeof row['$label'] === 'string' && row['$label'].trim() !== ''
							? row['$label']
							: exposure?.record_label !== undefined && row !== null
								? recordText(exposure, { ...row, ...related?.current })
								: shownAs(exposure?.label ?? []) ||
									row?.id ||
									// a removed record its request never named reads as its model, never as its id
									(closedApproval === null
										? id
										: (closedApproval.label ?? singular(fuselage, of))) ||
									''
				: '')
	);
	const subline = $derived(
		typeof subtitle === 'string' ? subtitle : subtitle === undefined ? '' : shownAs(subtitle)
	);
	// the heading the header shows: the author's title, else the record's label, else the model noun
	const titled = $derived(
		heading ||
			(mode === 'create'
				? msg(fuselage, 'record.new', { what: lowerLead(singular(fuselage, of)) })
				: label(fuselage, of))
	);
	// the sheet's accessible name is the heading this frame claims; while the record loads, or before its representation
	// claims the header, the owner names it with the model noun
	const sheetName = $derived(
		mode === 'create' || loaded.kind === 'ready' ? titled : singular(fuselage, of)
	);
	changes(
		() =>
			aroundName === undefined || nested || !(framed || owner)
				? null
				: {
						publish: aroundName,
						name: decoration?.name ?? sheetName
					},
		(next) => {
			if (next === null) return;
			next.publish(next.name);
			return () => next.publish(null);
		}
	);
	// a Runs tab says "No runs yet" once, when none of its automations has a run
	let runCounts = $state<{ [automation: string]: number }>({});
	setContext(RUNS_GROUP, (automation: string, n: number) => {
		runCounts[automation] = n;
	});
	const noRuns = $derived(runs.every((r) => runCounts[r.automation] === 0));

	/** The view's own create, its representation's say first; `undefined`: the record's draft is what is sent. */
	const creates = $derived(mode === 'create' ? (decoration?.create ?? create) : undefined);
	if (framed && !proposing) {
		create_shortcuts(() => [
			{
				keys: 'mod+s',
				allow_in_input: true,
				enabled: () =>
					creates !== undefined
						? creates !== false && !creates.disabled && !creates.pending
						: controller !== null &&
							(controller.mode === 'edit' || controller.mode === 'create') &&
							!isHistorical &&
							controller.can_save &&
							(controller.mode === 'create' || controller.dirty),
				handler: () => {
					if (creates) creates.run();
					else if (controller !== null) fork(controller.submit());
				}
			}
		]);
		register_shortcut_scope(
			'record',
			() => msg(fuselage, 'record.tab.record'),
			() => [
				...(creates !== false && controller !== null && !controller.spec.readonly
					? [{ keys: 'mod+s', label: msg(fuselage, 'record.save') }]
					: []),
				...(aroundSheet !== undefined ? [{ keys: 'Escape', label: formText('close') }] : [])
			]
		);
	}

	const tabItems = $derived<TabItem[]>([
		{
			name: 'ui',
			title: msg(fuselage, 'record.tab.record'),
			icon: 'lucide:file-text',
			body,
			keep_alive: true
		},
		...tabs.filter((t) => !around?.shown.includes(t.name) && !around?.shown.includes(t.title)),
		...(runs.length > 0
			? [
					{
						name: 'runs',
						title: msg(fuselage, 'record.tab.runs'),
						icon: 'lucide:play',
						body: runsTab
					}
				]
			: [])
	]);
</script>

<svelte:window onbeforeunload={beforeUnload} />

<!-- where the record's open request stands; it opens History on everything the request changed -->
{#snippet requestBadge()}
	{#if openState !== null}
		{@const deleting = openState === 'Pending' && held?.pending_delete === true}
		{@const stands =
			openState === 'ChangesRequested'
				? msg(fuselage, 'approval.status.ChangesRequested')
				: deleting
					? msg(fuselage, 'table.pendingDelete')
					: msg(fuselage, 'record.pending')}
		{@const hint =
			untold.current > 0
				? msg(fuselage, 'record.pendingMore', { n: untold.current })
				: requested.open !== undefined && requested.rows.length > 0
					? msg(fuselage, 'record.pendingShow')
					: deleting || openState === 'ChangesRequested'
						? stands
						: lockReason}
		<Tooltip text={hint}>
			{#snippet trigger({ props })}
				<button
					{...props}
					{...requested.open === undefined ? {} : { onclick: requested.open }}
					type="button"
					class="hit-expand focus-visible:ring-ring/40 inline-flex shrink-0 rounded-badge outline-none focus-visible:ring-2"
					aria-label={hint === stands ? stands : `${stands}. ${hint}`}
					data-view="approval-badge"
				>
					<Badge
						variant={deleting ? 'destructive' : 'outline'}
						class={deleting
							? undefined
							: 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text'}
						>{stands}{#if untold.current > 0}<span class="tabular-nums" data-untold
								>+{untold.current}</span
							>{/if}</Badge
					>
				</button>
			{/snippet}
		</Tooltip>
	{/if}
{/snippet}

<!-- hoisted header badge for archived/decided approvals (zero layout shift; clicking opens read-only History) -->
{#snippet outcomeBadge()}
	{#if closedApproval !== null}
		{@const status = approvalStatus(fuselage, closedApproval.status)}
		{@const by = approvalDecision === null ? null : goneActor(approvalDecision.by)}
		{@const labelText = by === null ? status : `${status} · ${by}`}
		{@const reason = approvalDecision?.reason ?? null}
		{@const tone =
			closedApproval.status === 'Approved' || closedApproval.status === 'Superseded'
				? 'border-tone-success-border bg-tone-success-bg text-tone-success-text'
				: closedApproval.status === 'Rejected'
					? 'border-tone-destructive-border bg-tone-destructive-bg text-tone-destructive-text'
					: 'border-tone-neutral-border bg-tone-neutral-bg text-tone-neutral-text'}
		{@const iconName =
			closedApproval.status === 'Approved' || closedApproval.status === 'Superseded'
				? 'lucide:circle-check'
				: closedApproval.status === 'Rejected'
					? 'lucide:circle-x'
					: 'lucide:undo-2'}
		{@const tooltipText = reason ? `${labelText} — “${reason}”` : labelText}
		<Tooltip text={tooltipText}>
			{#snippet trigger({ props })}
				<button
					{...props}
					type="button"
					onclick={openApprovalHistory}
					class="hit-expand focus-visible:ring-ring/40 inline-flex min-w-0 max-w-60 shrink-0 cursor-pointer rounded-badge outline-none focus-visible:ring-2"
					data-view="approval-outcome"
					data-status={closedApproval.status}
					data-action={approvalDecision?.move}
				>
					<Badge variant="outline" class={`max-w-full gap-1 ${tone}`}>
						<Icon icon={iconName} class="size-3 shrink-0" />
						<span class="truncate">{labelText}</span>
						{#if reason}<span class="sr-only" data-reason> — “{reason}”</span>{/if}
						{#if untold.current > 0}<span class="shrink-0 tabular-nums" data-untold
								>+{untold.current}</span
							>{/if}
					</Badge>
				</button>
			{/snippet}
		</Tooltip>
	{/if}
{/snippet}

<!-- badge shown when this record or create form holds an explicitly saved local draft -->
{#snippet localDraftBadge()}
	{#if !isHistorical && controller?.has_saved_draft === true}
		<Badge
			variant="outline"
			class="border-tone-info-border bg-tone-info-bg text-tone-info-text shrink-0 gap-1"
			data-view="local-draft-badge"
		>
			<Icon icon="lucide:file-pen-line" class="size-3 shrink-0" />
			{msg(fuselage, mode === 'create' ? 'draft.local' : 'draft.edit')}
		</Badge>
	{/if}
{/snippet}

{#snippet head()}
	{#if headerSnippet !== undefined}
		<div
			class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @sm:flex-nowrap"
			data-record-head
		>
			<div
				class="mr-auto flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 @sm:flex-nowrap"
			>
				{@render headerSnippet()}
				{@render requestBadge()}
				{@render outcomeBadge()}
				{@render localDraftBadge()}
				{#if trailing}{@render trailing()}{/if}
			</div>
			{#if actions}{@render actions()}{/if}
		</div>
	{:else}
		<div class="flex min-w-0 flex-col" data-record-head>
			{#if eyebrow && (heading || naming) && toEyebrow === undefined}<span
					class="text-micro text-muted-foreground truncate leading-4"
				>
					{singular(fuselage, of)}
				</span>{/if}
			<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @sm:flex-nowrap">
				<div class="mr-auto flex min-w-0 flex-1 flex-col gap-0.5">
					<div class="flex min-w-0 items-center gap-2">
						{#if naming}<div
								class="bg-muted h-5 w-40 animate-pulse rounded motion-reduce:animate-none"
								data-read="loading"
							></div>{:else}<h2
								class={[
									'min-w-0 truncate text-sm leading-5 font-semibold',
									held?.pending_delete === true &&
										shownPast === null &&
										'text-muted-foreground line-through'
								]}
							>
								{titled}
							</h2>{/if}
						{#if badge || icon}
							{#if hint}
								<Tooltip text={hint}>
									{#snippet trigger({ props })}
										<button
											{...props}
											type="button"
											class="hit-expand focus-visible:ring-ring/40 inline-flex max-w-1/2 shrink-0 rounded-badge outline-none focus-visible:ring-2"
										>
											<Badge variant="outline" class="max-w-full">
												{#if icon}<Icon {icon} class="size-3 shrink-0" />{/if}<span
													class="truncate"
												>
													{badge ?? ''}
												</span>
											</Badge>
										</button>
									{/snippet}
								</Tooltip>
							{:else}
								<Badge variant="outline" class="max-w-1/2">
									{#if icon}<Icon {icon} class="size-3 shrink-0" />{/if}<span class="truncate">
										{badge ?? ''}
									</span>
								</Badge>
							{/if}
						{/if}
						{@render requestBadge()}
						{@render outcomeBadge()}
						{@render localDraftBadge()}
						{#if trailing}{@render trailing()}{/if}
					</div>
					{#if subline}<p class="text-muted-foreground truncate text-sm">{subline}</p>{/if}
				</div>
				{#if actions}{@render actions()}{/if}
			</div>
		</div>
	{/if}
{/snippet}

{#snippet frameHead()}
	{@render (decoration?.head ?? head)()}
{/snippet}

{#snippet autoSaveIndicator(status: AutoSaveStatus, noticeText: string | null)}
	<span
		class="text-meta inline-flex min-w-0 items-center gap-1.5 truncate"
		role="status"
		aria-live="polite"
		data-record-autosave={status}
	>
		{#if status === 'saving'}
			<Icon icon="lucide:loader-circle" class="size-3.5 shrink-0 animate-spin" />
			<span class="truncate">{formText('saving')}</span>
		{:else if status === 'pending'}
			<Icon icon="lucide:circle-dot" class="size-3 shrink-0" />
			<span class="truncate">{formText('unsaved')}</span>
		{:else if status === 'invalid'}
			<span class="inline-flex min-w-0 items-center gap-1.5 text-destructive">
				<Icon icon="lucide:circle-alert" class="size-3.5 shrink-0" />
				<span class="truncate">{msg(fuselage, 'record.fixErrorsToSave')}</span>
			</span>
		{:else if status === 'error'}
			<span class="inline-flex min-w-0 items-center gap-1.5 text-destructive">
				<Icon icon="lucide:triangle-alert" class="size-3.5 shrink-0" />
				<span class="truncate">{noticeText ?? msg(fuselage, 'record.autoSaveFailed')}</span>
			</span>
		{:else}
			<Icon icon="lucide:check" class="size-3.5 shrink-0 text-tone-success-text" />
			<span class="truncate">
				{msg(fuselage, status === 'saved' ? 'record.saved' : 'record.allChangesSaved')}
			</span>
		{/if}
	</span>
{/snippet}

{#snippet foot()}
	<!-- The frame owns this footer; a same-record representation supplies its authored note and actions. -->
	{@const draft = controller}
	{@const target = draft?.spec.target.of === 'model' ? draft.spec.target : undefined}
	{@const matches = target !== undefined && target.model === of && target.id === id}
	{@const current =
		!isHistorical &&
		live !== null &&
		exposure?.update !== undefined &&
		matches &&
		target?.mode === 'update'}
	{@const blocked = lock !== undefined || modelLocked || under_approval}
	<!-- a request waiting to be decided is the record's one matter: the footer holds its decision and nothing else -->
	{@const deciding = openState === 'Pending'}
	{@const canEdit = current && draft?.mode === 'view' && !blocked && !deciding && draft.can_submit}
	{@const inEdit = current && draft?.mode === 'edit'}
	{@const autoEdit =
		inEdit &&
		autoSaveState.active &&
		draft !== null &&
		!draft.requesting_approval &&
		!draft.resubmitting}
	{@const formEntries = nativeSubmit?.entries ?? []}
	{@const formDisabled = formEntries.some((entry) => entry.writable && entry.disabled)}
	{@const creating =
		mode === 'create' &&
		create === undefined &&
		matches &&
		target?.mode === 'create' &&
		draft?.mode === 'create' &&
		!draft.spec.readonly &&
		(formEntries.length === 0 || formEntries.some((entry) => entry.writable))}
	{@const lockedHere =
		!isHistorical &&
		live !== null &&
		!inEdit &&
		!canEdit &&
		!creating &&
		(openState === null ? blocked : openRequest?.moves.length === 0)}
	{#if autoEdit && footer === undefined}
		<div class="mr-auto flex min-w-0 items-center">
			{@render autoSaveIndicator(
				autoSaveState.status,
				draft.notice ? fuselage.t(draft.notice.text) : null
			)}
		</div>
	{:else}
		{@const unsaved = !autoEdit && inEdit && draft?.dirty === true}
		<!-- "Unsaved changes" takes only the room the buttons leave: typing never wraps the row -->
		<span class={['text-meta min-w-0 truncate', unsaved ? 'flex-1' : 'mr-auto']} role="status">
			{#if unsaved}{#if !draft.pending}{formText('unsaved')}{/if}
			{:else if typeof footer === 'string'}{footer}
			{:else if footer}{@render footer()}
			{:else if openRequest?.status === 'ChangesRequested' && openRequest.mine}{msg(
					fuselage,
					'approval.resubmitOnSave'
				)}{/if}
		</span>
	{/if}
	{#if draft !== null && matches && !autoEdit && (inEdit || mode === 'create')}<Problems
			{ctx}
			form={draft}
		/>{/if}
	{#if lockedHere}
		<Tooltip text={lockReason}>
			{#snippet trigger({ props })}
				<Button {...props} variant="outline" disabled aria-label={lockReason} data-record-lock>
					<Icon icon="lucide:lock" class="size-3.5" />
				</Button>
			{/snippet}
		</Tooltip>
	{:else if autoEdit}
		{#if footer !== undefined}
			{@render autoSaveIndicator(
				autoSaveState.status,
				draft.notice ? fuselage.t(draft.notice.text) : null
			)}
		{/if}
		{#if autoSaveState.status === 'error'}
			<Button variant="outline" onclick={() => autoSaveState.retry()} data-record-retry>
				<Icon icon="lucide:refresh-cw" class="size-3.5" />{formText('retry')}
			</Button>
		{/if}
	{:else if canEdit && !autoSaveState.active}
		{#if exposure?.grants?.update === 'conditional'}
			<Tooltip text={msg(fuselage, 'view.grantConditional')}>
				{#snippet trigger({ props })}
					<Button
						{...props}
						variant="outline"
						class="min-w-[4.25rem] justify-center border-dashed"
						data-grant="conditional"
						onclick={() => draft?.edit()}
					>
						{msg(fuselage, 'record.edit')}
					</Button>
				{/snippet}
			</Tooltip>
		{:else}
			<Button
				variant="outline"
				class="min-w-[4.25rem] justify-center"
				onclick={() => draft?.edit()}
			>
				{msg(fuselage, 'record.edit')}
			</Button>
		{/if}
	{:else if !isHistorical && live !== null && !inEdit && !creating && !deciding && exposure?.grants?.update === 'denied'}
		<Tooltip text={msg(fuselage, 'view.grantDeniedEdit')}>
			{#snippet trigger({ props })}
				<span {...props} class="inline-flex">
					<Button
						variant="outline"
						class="text-muted-foreground min-w-[4.25rem] justify-center opacity-50"
						disabled
						data-grant="denied"
					>
						{msg(fuselage, 'record.edit')}
					</Button>
				</span>
			{/snippet}
		</Tooltip>
	{:else if inEdit && draft !== null}
		{@const idleSave = draft.resubmitting
			? msg(fuselage, 'record.resubmit')
			: draft.requesting_approval
				? msg(fuselage, 'record.requestApproval')
				: formText('save')}
		{@const pendingSave = formText('saving')}
		{@const saving = draft.pending ? pendingSave : idleSave}
		<div
			class="inline-flex max-w-full flex-wrap items-center justify-end gap-2"
			role="group"
			aria-label={msg(fuselage, 'record.editing')}
		>
			<Button
				variant="ghost"
				disabled={draft.pending}
				onclick={() => {
					if (!draft.dirty && !draft.has_saved_draft) return void draft.view();
					fork(
						confirm_action({
							title: draft.has_saved_draft
								? msg(fuselage, 'draft.discardConfirm')
								: formText('discardDraft'),
							confirm_label: formText('discard'),
							cancel_label: formText('cancel'),
							destructive: true
						}).pipe(
							Effect.tap((confirmed) =>
								Effect.sync(() => {
									if (confirmed) discardSavedDraft(draft);
								})
							)
						)
					);
				}}
			>
				<Icon icon="lucide:undo-2" class="size-3.5" />{msg(fuselage, 'record.cancel')}
			</Button>
			<Button
				disabled={!draft.can_save || !draft.dirty || formDisabled}
				onclick={() => fork(draft.submit())}
				data-record-save
			>
				{#if draft.pending}<Icon
						icon="lucide:loader-circle"
						class="size-3.5 animate-spin"
					/>{/if}<SteadyLabel text={saving} other={draft.pending ? idleSave : pendingSave} />
			</Button>
		</div>
	{:else if mode === 'create' && create}
		<Button
			disabled={create.disabled || create.pending}
			aria-busy={create.pending}
			onclick={() => create.run()}
			data-record-save
		>
			{#if create.pending}<Icon
					icon="lucide:loader-circle"
					class="size-3.5 animate-spin"
				/>{/if}{create.label}
		</Button>
	{:else if creating && draft !== null}
		{@const idleCreate = draft.resubmitting
			? msg(fuselage, 'record.resubmit')
			: draft.requesting_approval
				? formText('requestApproval')
				: (formEntries.find((entry) => entry.writable && entry.label !== undefined)?.label ??
					formText('create'))}
		{@const pendingCreate = formText('saving')}
		<div
			class="inline-flex max-w-full flex-wrap items-center justify-end gap-2"
			role="group"
			aria-label={formText('create')}
		>
			<Button
				variant="outline"
				disabled={draft.pending || formDisabled || (!draft.dirty && !draft.has_saved_draft)}
				onclick={() => {
					fork(
						confirm_action({
							title: msg(fuselage, 'draft.discardConfirm'),
							confirm_label: formText('discard'),
							cancel_label: formText('cancel'),
							destructive: true
						}).pipe(
							Effect.tap((confirmed) =>
								Effect.sync(() => {
									if (confirmed) discardSavedDraft(draft);
								})
							)
						)
					);
				}}
				data-record-discard-draft
			>
				{draft.restored ? formText('discardLocalDraft') : formText('clear')}
			</Button>
			<Button
				disabled={!draft.can_save || formDisabled}
				onclick={() => fork(draft.submit())}
				data-record-save
			>
				{#if draft.pending}<Icon
						icon="lucide:loader-circle"
						class="size-3.5 animate-spin"
					/>{/if}<SteadyLabel
					text={draft.pending ? pendingCreate : idleCreate}
					other={draft.pending ? idleCreate : pendingCreate}
				/>
			</Button>
		</div>
	{/if}
{/snippet}

{#snippet recordForm(
	props: Pick<FormProps<ModelKey>, 'mode' | 'id' | 'record' | 'values' | 'readonly'>
)}
	<Form
		{ctx}
		of={formOf}
		{...props}
		{validate}
		{...fields.length > 0 ? { fields } : {}}
		{sections}
		{editors}
		{viewers}
		size="content"
	/>
{/snippet}

{#snippet generated()}
	<!-- the form fills the body; a child grid follows below it, where the body scrolls -->
	{#if mode === 'create'}
		{@render recordForm({ mode: 'create', values })}
	{:else if typedShown !== null && editing && id !== undefined && !isHistorical}
		{@render recordForm({ mode: 'update', id, record: typedShown })}
	{:else if typedShown !== null}
		<div class="contents" data-view="record-generated">
			{#key shownPast}{@render recordForm({
					mode: 'update',
					id,
					record: typedShown,
					readonly: true
				})}{/key}
		</div>
	{:else if controller !== null && shown !== null && exposure !== undefined}
		<!-- Narrow queries keep their real native draft; only complete records enter an authored representation. -->
		<FormBody
			{ctx}
			spec={controller.spec}
			record={shown}
			values={{}}
			model_fields={exposure.fields}
			act={(acts, options) => fuselage.act(acts, options)}
			{validate}
			{...fields.length > 0 ? { fields } : {}}
			{sections}
			{editors}
			{viewers}
			readonly={!editing}
			size="content"
		/>
	{/if}
	{#key controller}{#each Object.keys(controller?.spec.children ?? {}) as relation (relation)}
			<ChildGrid {ctx} {of} {id} {relation} save="parent" />
		{/each}{/key}
{/snippet}

{#snippet body()}
	<!-- the body fits the record: a section or table inside scrolls itself; past their floors, the body scrolls. It is
	     exactly as wide as the frame around it: a wider body gives that frame a width to be scrolled sideways by -->
	<div
		class="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto [overflow-wrap:break-word]"
		data-record-body
	>
		<!-- Keep a non-null view available to authored cleanup during teardown. -->
		{#if children && view}
			{#each view === null ? [] : [view] as readyView}
				{#key shownPast}{@render children(readyView)}{/key}
			{/each}
		{:else}{@render generated()}{/if}
	</div>
{/snippet}

{#snippet tools()}
	{@const hasHistory =
		(live !== null && latest >= 1) ||
		viewMode.kind === 'approval_closed' ||
		viewMode.kind === 'approval_open'}
	<!-- single-record actions (`zap`) directly left of history scrubber, beside full screen and close -->
	{#if showRecordActions || hasHistory}
		<div class="flex items-center gap-0.5" data-record-tools>
			{#if showRecordActions}
				<Popover.Root bind:open={recordActionsOpen}>
					<Popover.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								size="icon"
								variant="ghost"
								class="size-9 md:size-8 text-foreground/75 hover:text-foreground active:scale-[0.98] active:bg-muted"
								hint={msg(fuselage, 'record.actions')}
								aria-label={msg(fuselage, 'record.actions')}
								aria-busy={recordActionBusy}
								data-record-actions
							>
								{#if recordActionBusy}
									<Spinner class="size-3.5" label={msg(fuselage, 'view.running')} />
								{:else}
									<Glyph name="zap" class="size-4" />
								{/if}
							</Button>
						{/snippet}
					</Popover.Trigger>
					<Popover.Content
						align="end"
						class="flex max-h-[min(70dvh,32rem)] w-[min(22rem,calc(100vw-1rem))] flex-col overflow-y-auto p-1.5"
						data-record-actions-menu
					>
						{#each recordActionGroups as grp, gi (grp.group)}
							{#if recordActionGroups.length > 1 || grp.group === 'danger'}
								<p
									class={[
										'text-overline text-muted-foreground px-2 pb-1',
										gi === 0 ? 'pt-1' : 'border-border mt-1 border-t pt-2'
									]}
									data-record-action-group={grp.group}
								>
									{grp.title}
								</p>
							{/if}
							{#each grp.items as entry (entry.key)}
								{@const item = entry.action}
								{@const reason =
									typeof item.disabled === 'string' && item.disabled.trim() !== ''
										? item.disabled
										: undefined}
								{@const isDisabled =
									item.disabled === true ||
									reason !== undefined ||
									Boolean(recordActionPending[entry.key])}
								{@const busy = Boolean(recordActionPending[entry.key])}
								{@const subtext = reason ?? item.description}
								<button
									type="button"
									disabled={isDisabled}
									aria-busy={busy}
									data-record-action={entry.key}
									class={[
										'flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55',
										item.destructive
											? 'text-destructive hover:bg-destructive/10'
											: 'text-foreground hover:bg-accent'
									]}
									onclick={() => runRecordAction(item, entry.key)}
								>
									<span class="mt-0.5 grid size-4 shrink-0 place-items-center">
										{#if busy}
											<Spinner class="size-3.5" label={msg(fuselage, 'view.running')} />
										{:else}
											<Icon icon={item.icon} class="size-3.5 shrink-0" />
										{/if}
									</span>
									<span class="flex min-w-0 flex-1 flex-col gap-0.5">
										<span class="truncate font-medium">{item.label}</span>
										{#if subtext}
											<span
												class={[
													'text-[11px] leading-snug whitespace-normal',
													reason !== undefined ? 'text-muted-foreground' : 'text-muted-foreground'
												]}
											>
												{subtext}
											</span>
										{/if}
									</span>
								</button>
							{/each}
						{/each}
					</Popover.Content>
				</Popover.Root>
			{/if}
			{#if hasHistory}
				<RecordTimeline
					bind:shown={historyView}
					held={requested}
					row={live ?? {}}
					{ctx}
					{of}
					{latest}
					viewing={activeRevision}
					{history}
					config={historyConfig}
					approvals={requests.current ?? []}
					{pending_approval}
					can_scrub={canScrub}
					onload={() => (wanted = true)}
					onpick={pick}
				/>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet pastPill(state: Extract<HistoryScrub, { kind: 'loading' | 'snapshot' }>)}
	<!-- a past revision is read-only; back to current is the live, editable record -->
	<div
		class="border-brand/25 bg-brand/10 text-brand-text flex w-fit max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-control border py-1 pr-1.5 pl-2.5 text-xs @sm:flex-nowrap @sm:rounded-full @sm:py-0.5 @sm:pr-1"
		role="status"
		data-record-past={state.revision}
	>
		<Glyph name="history" class="size-3.5 shrink-0" />
		<span class="min-w-0 truncate">
			{#if state.kind === 'loading'}
				{msg(fuselage, 'record.historyLoading')}
			{:else}
				{msg(fuselage, 'record.viewingRevision', {
					n: String(state.revision),
					when: format({ kind: 'instant' }, String(state.snapshot.at ?? ''), {
						locale: fuselage.locale,
						zone: kinds.zone
					})
				})}
			{/if}
		</span>
		{#if state.kind === 'snapshot' && state.snapshot.incompatible.length > 0}<Badge
				variant="warning"
			>
				{msg(fuselage, 'record.historyInvalid')}
			</Badge>{/if}
		<button
			type="button"
			class="hit-expand hover:bg-brand/15 active:bg-brand/25 focus-visible:ring-ring/40 shrink-0 rounded-full px-2 py-0.5 font-medium focus-visible:ring-2 focus-visible:outline-none"
			data-record-back
			onclick={() => pick(null)}
		>
			{msg(fuselage, 'record.backToCurrent')}
		</button>
		{#if canRestore}<button
				type="button"
				class="hit-expand bg-brand/15 hover:bg-brand/25 active:bg-brand/30 focus-visible:ring-ring/40 shrink-0 rounded-full px-2 py-0.5 font-medium focus-visible:ring-2 focus-visible:outline-none"
				data-record-restore
				onclick={() => {
					previewOf = state.revision;
					restoreDialog = 'confirming';
				}}
			>
				{msg(fuselage, 'record.restore')}
			</button>{/if}
	</div>
	{#if restoring !== null}{@render restorePreview(restoring)}{/if}
{/snippet}

{#snippet historicalRecord(snapshot: HistorySnapshot)}
	<div class="flex min-w-0 flex-col gap-4 pb-4">
		{#if snapshot.incompatible.length > 0}<Alert variant="warning" size="sm" data-history-invalid>
				<p class="text-sm">{msg(fuselage, 'record.historyInvalidRaw')}</p>
			</Alert>{/if}
		<section
			class="grid min-w-0 grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2"
			aria-label={msg(fuselage, 'record.historicalRecord')}
			data-history-schema={snapshot.schema_version}
		>
			{#each historicalFields(snapshot) as [field, value] (field)}
				{@const archived = historicalValue(snapshot.fields[field], value)}
				{@const wideField =
					archived.kind.many === true ||
					archived.kind.kind === 'object' ||
					archived.kind.kind === 'record' ||
					archived.kind.kind === 'union' ||
					archived.kind.kind === 'json' ||
					(archived.value !== null && typeof archived.value === 'object')}
				<div
					class={['flex min-w-0 flex-col gap-1.5', wideField && 'sm:col-span-2']}
					data-history-field={field}
					data-field={field}
				>
					<div class="flex flex-wrap items-center gap-2">
						<span class="text-label">
							{label(fuselage, of, field, snapshot.fields[field]?.label)}
						</span>
						{#if snapshot.incompatible.includes(field)}<Badge
								variant="warning"
								data-history-incompatible={field}
							>
								{msg(fuselage, 'record.historyUncompatible')}
							</Badge>{/if}
					</div>
					<div class="min-w-0 text-sm">
						<Value
							{ctx}
							value={archived.value}
							kind={archived.kind}
							row={snapshot.values}
							name={field}
							link={false}
						/>
					</div>
				</div>
			{/each}
		</section>
	</div>
{/snippet}

{#snippet restorePreview(p: RestorePreview)}
	<!-- the preview: each own field it writes (current → this version) and each it leaves, with why -->
	<Dialog.Root
		open={restoreDialog !== 'closed'}
		on_open_change={(open) => {
			if (!open) restoreDialog = 'closed';
		}}
	>
		<Dialog.Content class="max-w-lg" data-restore-preview={p.revision}>
			<Dialog.Header>
				<Dialog.Title>
					{msg(fuselage, 'record.restoreTitle', {
						n: p.revision
					})}
				</Dialog.Title>
				<Dialog.Description>{msg(fuselage, 'record.restoreHint')}</Dialog.Description>
			</Dialog.Header>
			{#if p.changes.length === 0}<p class="text-muted-foreground text-sm" data-restore-nothing>
					{msg(fuselage, 'record.restoreNothing')}
				</p>{/if}
			<ul class="flex flex-col gap-2 text-sm" data-restore-changes>
				{#each p.changes as c (c.field)}<li
						class="grid grid-cols-1 items-baseline gap-x-2 gap-y-0.5 @sm:grid-cols-[8rem_1fr]"
						data-restore-field={c.field}
					>
						<span class="text-muted-foreground truncate">{label(fuselage, of, c.field)}</span>
						<span class="flex min-w-0 flex-wrap items-baseline gap-1.5">
							<span class="text-muted-foreground line-through">
								<Value
									{ctx}
									value={c.current}
									kind={exposure?.fields[c.field]}
									name={c.field}
									dense
								/>
							</span>
							<Glyph name="right" class="size-3 shrink-0" />
							<Value
								{ctx}
								value={c.restored}
								kind={exposure?.fields[c.field]}
								name={c.field}
								dense
							/>
							{#if c.approval}<Badge variant="warning">
									{msg(fuselage, 'record.restoreApproval')}
								</Badge>{/if}
						</span>
					</li>{/each}
			</ul>
			{#if p.skipped.length > 0}
				<p class="text-muted-foreground text-xs font-medium">
					{msg(fuselage, 'record.restoreSkipped')}
				</p>
				<ul class="flex flex-col gap-1 text-xs" data-restore-skipped>
					{#each p.skipped as c (c.field)}<li
							class="grid grid-cols-1 gap-x-2 gap-y-0.5 @sm:grid-cols-[8rem_1fr]"
							data-restore-skip={c.field}
							data-reason={c.reason}
						>
							<span class="text-muted-foreground truncate">{label(fuselage, of, c.field)}</span>
							<span class="flex min-w-0 flex-wrap items-center gap-2">
								{#if c.reason === 'incompatible' || c.reason === 'definition_changed'}<Badge
										variant="warning"
									>
										{skipText(fuselage, c.reason)}
									</Badge><Value {ctx} value={c.restored} dense />
								{:else}{skipText(fuselage, c.reason)}{/if}
							</span>
						</li>{/each}
				</ul>
			{/if}
			<Dialog.Footer>
				<Button variant="ghost" onclick={() => (restoreDialog = 'closed')}>
					{msg(fuselage, 'record.cancel')}
				</Button>
				{#if p.changes.length > 0}<Button
						disabled={restoreDialog === 'restoring'}
						data-restore-confirm
						onclick={() => restore(p)}
					>
						{msg(fuselage, 'record.restore')}
					</Button>{/if}
			</Dialog.Footer>
		</Dialog.Content>
	</Dialog.Root>
{/snippet}

{#snippet skeleton()}
	<!-- the record's shape while it loads : a header, the tab strip and a grid of fields -->
	<div
		class="skeleton-in flex flex-col gap-4"
		role="status"
		aria-busy="true"
		aria-label={msg(fuselage, 'view.loading')}
		data-read="loading"
		out:dissolve
	>
		<div class="bg-muted h-5 w-48 animate-pulse rounded motion-reduce:animate-none"></div>
		<div class="flex gap-4 border-b pb-2">
			{#each [16, 14, 12] as w (w)}<div
					class="bg-muted h-3.5 animate-pulse rounded motion-reduce:animate-none"
					style="width:{w * 4}px"
				></div>{/each}
		</div>
		<div class="grid grid-cols-1 gap-3 @sm:grid-cols-2">
			{#each [0, 1, 2, 3, 4, 5] as i (i)}<div class="flex flex-col gap-1.5">
					<div class="bg-muted h-3 w-20 animate-pulse rounded motion-reduce:animate-none"></div>
					<div class="bg-muted h-4 w-3/4 animate-pulse rounded motion-reduce:animate-none"></div>
				</div>{/each}
		</div>
	</div>
{/snippet}

{#snippet failure(text: string)}
	<Alert variant="destructive" data-read="error">
		<Glyph name="alert" class="size-4" />
		<p class="text-sm break-words">{text}</p>
	</Alert>
{/snippet}

{#snippet runsTab()}
	<div class="flex flex-col gap-3">
		{#each runs as r (r.automation)}<RunsFor {...r} />{/each}
		{#if noRuns}<p class="text-muted-foreground text-sm" data-read="empty">
				{msg(fuselage, 'run.none')}
			</p>{/if}
	</div>
{/snippet}

{#snippet content()}
	{#if approvalLoading}
		{@render skeleton()}
	{:else if closedApproval !== null && (approvalHistory.loading || approvalSnapshot.loading)}
		{@render skeleton()}
	{:else if closedApproval !== null && approvalSnapshot.current != null && (approvalSnapshot.current.incompatible.length > 0 || approvalSnapshot.current.projection === null)}
		{@render historicalRecord(approvalSnapshot.current)}
	{:else if closedApproval !== null && shownPast === null}
		<EmptyState icon="lock" read="not_found" title={msg(fuselage, 'record.not_found')} />
		<!-- the record is gone or not the viewer's to read: what its request changed, as the request keeps it -->
		{#if recorded.rows.length > 0}<RequestChanges {ctx} held={recorded} model={of} />{/if}
	{:else if mode !== 'create' && live === null && requests.loading}
		{@render skeleton()}
	{:else if shownPast === null && controller?.capabilities === null && fuselage.permitted_query !== undefined}
		<EmptyState icon="lock" read="not_found" title={msg(fuselage, 'record.not_found')} />
	{:else if (mode === 'create' || live !== null) && controller === null && exposure !== undefined && shownPast === null}
		{@render skeleton()}
	{:else if Representation && view}
		<!-- a representation chunk that fails to load says which model's view and why -->
		{#await Representation}{@render skeleton()}{:then R}
			{#each view === null ? [] : [view] as readyView}
				{#key shownPast}<R view={readyView} {ctx} />{/key}
			{/each}
		{:catch e}{@render failure(
				msg(fuselage, 'record.viewFailed', {
					model: label(fuselage, of),
					cause: e instanceof Error ? e.message : String(e)
				})
			)}{/await}
	{:else if mode !== 'create' && shown === null && loaded.kind === 'loading'}
		{@render skeleton()}
	{:else if shown === null && ((mode !== 'create' && loaded.kind === 'ready') || loaded.kind === 'noAccess')}
		<EmptyState icon="lock" read="not_found" title={msg(fuselage, 'record.not_found')} />
	{:else if shown === null && loaded.kind === 'error'}
		{@render failure(loaded.message)}
	{:else}
		{#if mode === 'create' || tabItems.length === 1}{@render body()}
		{:else if nested && !sameRecord}{@render body()}{#if openRequest !== null}<ApprovalControls
					{ctx}
					request={openRequest}
					on_outcome={decided}
				/>{/if}
		{:else}<Tabs
				tabs={tabItems}
				value={proposing ? undefined : lastTab.get(`${of}/${id}`)}
				on_value_change={(v) => {
					if (!proposing) lastTab.set(`${of}/${id}`, v);
				}}
			/>{/if}
	{/if}
{/snippet}

{#if framed}
	<article
		class={[
			'sheet-bleed flex h-full min-h-0 min-w-0 flex-col gap-1.5 overflow-hidden md:gap-3',
			!sheetCreate && '@container'
		]}
		data-view="record"
		data-record-state={viewMode.kind}
		use:contentMotion
		data-model={of}
		data-held={approvalId ?? undefined}
	>
		{#if page}
			<!-- Page and sheet headers use the same authored contribution; neither belongs to the scrollable body. -->
			{#if showPageHeader}<header class="flex shrink-0 flex-col" data-record-chrome>
					{#if pageEyebrow}<span class="text-micro text-muted-foreground truncate leading-4">
							{pageEyebrow}
						</span>{/if}
					<div class="flex flex-nowrap items-center gap-x-2">
						<div class="min-w-0 flex-1 overflow-hidden">{@render pageHead?.()}</div>
						{#if owner || showRecordActions}{@render tools()}{/if}
					</div>
				</header>{/if}
		{:else if toSheet === undefined}<header class="shrink-0">{@render frameHead()}</header>{/if}
		{#if owner && viewMode.kind === 'checkpoint' && (scrubState.kind === 'loading' || scrubState.kind === 'snapshot')}<div
				class="shrink-0"
			>
				{@render pastPill(scrubState)}
			</div>{/if}
		{#if owner && historyError !== null}<Alert variant="destructive" class="shrink-0" role="alert">
				{historyError}
			</Alert>{/if}
		<!-- Disable historical record actions while keeping approval decisions in the footer independent. -->
		<fieldset
			disabled={viewMode.kind === 'checkpoint' || viewMode.kind === 'approval_closed'}
			class={[
				'm-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto border-0 p-0',
				sheetCreate && '@container'
			]}
			data-record-main
		>
			{#if permissionError}<Alert variant="destructive" role="alert">{permissionError}</Alert>{/if}
			{#if owner && viewMode.kind === 'checkpoint' && scrubState.kind === 'loading'}{@render skeleton()}
			{:else if owner && viewMode.kind === 'checkpoint' && scrubState.kind === 'snapshot' && (scrubState.snapshot.incompatible.length > 0 || scrubState.projection === null)}{@render historicalRecord(
					scrubState.snapshot
				)}
			{:else}{@render content()}{/if}
		</fieldset>
		{#if !proposing && closedApproval === null}<footer
				class={[
					'sheet-bleed flex min-h-11 shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-2 border-t pt-1 md:min-h-12 md:pt-3',
					openRequest === null && '@sm:flex-nowrap'
				]}
				data-record-foot
			>
				<fieldset disabled={viewMode.kind === 'checkpoint'} class="contents">
					{#if mode === 'create' || live !== null}{@render (decoration?.foot ?? foot)()}{/if}
				</fieldset>
				{#if live !== null && openRequest !== null}
					<ApprovalControls {ctx} request={openRequest} inline on_outcome={decided} />
				{/if}
			</footer>{/if}
	</article>
{:else}
	<!-- A nested shell supplies body/tabs and contributes chrome, without another native frame or footer. -->
	<div class="@container flex h-full min-h-0 min-w-0 flex-col gap-3">
		{#if permissionError}<Alert variant="destructive" role="alert">{permissionError}</Alert>{/if}
		{@render content()}
	</div>
{/if}
