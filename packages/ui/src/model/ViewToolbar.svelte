<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import type { Json } from '../client/contract.js';
	import type { Row, Values } from './types.js';
	import type { Fields } from '../kinds/kind.js';
	import type { ActionGrant, ModelExposure, ParserExposure } from '../kinds/context.js';
	import { formSpec } from '../form/draft.js';
	import { presentation } from '../kinds/registry.js';
	import { edgesFrom } from '../kinds/kind.js';
	/**
	 * The fields "Edit selected" offers: the caller's update columns, each edited by its kind's editor. A state is edited
	 * as the states some edge moves into (the host judges each row's move); other derived kinds are never written.
	 */
	export const editableFields = (exposure: ModelExposure | undefined) =>
		(formSpec('', exposure, 'update')?.fields ?? []).flatMap((field) => {
			const kind = field.kind;
			if (field.readonly || kind.hidden) return [];
			if (kind.kind !== 'state') return presentation(kind).derived ? [] : [field];
			const to = [...new Set(Object.keys(kind.states).flatMap((s) => edgesFrom(kind, s)))];
			return to.length === 0
				? []
				: [
						{
							...field,
							kind: {
								kind: 'enum' as const,
								values: to,
								...(kind.label === undefined ? {} : { label: kind.label })
							}
						}
					];
		});
	/** The many-relations "Edit selected" offers, one level deep: those the caller's update contract (`update.with`) admits. */
	export const editableRelations = (exposure: ModelExposure | undefined) =>
		Object.entries(exposure?.update?.with ?? {}).flatMap(([name, child]) =>
			child.create === undefined && !child.link && !child.unlink && !child.delete
				? []
				: [{ name, child }]
		);

	export type IdIn<R> = R extends { readonly id: infer I extends string } ? I : string;
	/**
	 * An author's actions-menu item: an icon, a name, a line of description and the handler itself. The menu owns
	 * the rest: an Effect the handler returns is the item's pending state, its failure or a refused outcome its error (in
	 * place and as a toast), an `Outcome` (a write's) is toasted, and a run handle (`ctx.run`) shows its run under the
	 * toolbar. A handler that returns no Effect closes the menu (it opened a sheet or a file picker of its own).
	 */
	export type ToolbarItem<R = Row> = {
		/** An Iconify id (`lucide:upload`). */
		icon: string;
		/** The item's walkthrough landmark; while the menu is closed, the menu's button stands for it. */
		landmark?: string;
		/** The item's label. */
		name: string;
		/** One line under the name. */
		description?: string;
		/** The handler, given the selected record ids (empty without selection). */
		run: (selected: IdIn<R>[]) => Effect.Effect<unknown, Error> | void;
		/** Turns row selection on; the item is disabled until records are selected. */
		requires_selection?: true;
		/** Why the item cannot run now (over this selection), or null when it can; shown instead of `description`. */
		disabled?: (selected: IdIn<R>[]) => string | null;
	};
	/**
	 * A view's whole chrome, one shape on `Table`, `Board` and `Map`. Every key defaults from the model's
	 * declaration and the viewer's grants; `toolbar={false}` renders none. A model with a declared file sync gets
	 * Import, Export and Template automatically (the sync's parsers and `context`); do not wire file buttons again.
	 */
	export type Toolbar<R = Row> =
		| false
		| {
				/** Default: the model's label. */
				title?: string | false;
				/** A form group's semantic error: marks its title and replaces its info text until corrected. */
				error?: string;
				/** Behind the info icon. Default: the model's declared description, else its model's. */
				description?: string | false;
				/** Default on where the model declares search fields. */
				search?: boolean;
				/** Inline search placeholder. */
				search_placeholder?: string;
				/** The filter-and-sort popover. Default on. */
				filter?: boolean;
				/** Author items in the actions menu, in a group of their own; `false` hides the menu. */
				actions?: readonly ToolbarItem<R>[] | false;
				/** "Export CSV" of the rows in view. Default on; replaced by "Export" when the model's file sync exports. */
				export?: boolean;
				/** "Delete selected records" when the model declares delete and the viewer may delete (turns selection on). Default on. */
				delete?: boolean;
				/** Record checkboxes (`Table` and `Board`). Default: on for permitted bulk edits, deletes or selection actions. */
				select?: boolean;
				/** The New button: the record sheet in create mode, or the author's own (a prefilled create). Default: the viewer may create. */
				new?: boolean | (() => void);
				/** A view-local control (a grouping, a lane toggle), placed before search. The page scope (entity, period) is AppShell's `actions`; never actions. */
				controls?: Snippet;
				/** Compact task controls at the right edge, before New. */
				trailing?: Snippet;
				/**
				 * What the view is scoped to (`{ company_id, period }`), handed to the model's file syncs: the import, its
				 * template and the export decode it against the sync's `context` fields. It narrows and defaults; it never authorizes.
				 */
				context?: { readonly [field: string]: Json };
		  };
	/** Selection follows the same actionable catalogue and explicit opt-outs in every record view. */
	export function selectionEnabled<R>(
		config: Toolbar<R> | undefined,
		exposure: ModelExposure | undefined
	): boolean {
		if (config === false || config?.actions === false || config?.select === false) return false;
		const grantActive =
			exposure?.grants !== undefined &&
			(exposure.grants.update !== 'unsupported' ||
				(config?.delete !== false && exposure.grants.delete !== 'unsupported'));
		return (
			config?.select === true ||
			grantActive ||
			(config?.delete !== false && exposure?.delete === true) ||
			editableFields(exposure).length > 0 ||
			editableRelations(exposure).length > 0 ||
			(config?.actions ?? []).some(
				(item) => item.requires_selection || typeof item.disabled === 'function'
			)
		);
	}
	const ACCEPT: { readonly [parser: string]: readonly string[] } = {
		xlsx: ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
		csv: ['.csv', 'text/csv'],
		tsv: ['.tsv', 'text/tab-separated-values'],
		json: ['.json', 'application/json'],
		ics: ['.ics', 'text/calendar'],
		txt: ['.txt', 'text/plain']
	};
	/** A file sync's picker `accept`: exactly its parsers' extensions and media types (default `xlsx`, `csv`). */
	export const acceptOf = (parser: readonly ParserExposure[] = ['xlsx', 'csv']): string =>
		parser
			.flatMap((p) => (typeof p === 'string' ? (ACCEPT[p] ?? []) : [p.type, ...p.extensions]))
			.join(',');
	type Exporter = {
		fields: readonly string[];
		labels: readonly string[];
		kinds?: Fields;
		read: () => Effect.Effect<readonly Values[], Error>;
	};
</script>

<script lang="ts" generics="R extends object = Row">
	import type { Attachment } from 'svelte/attachments';
	import { FiberSet, Option, Predicate, Schema } from 'effect';

	import { fork, attach } from '../effect/index.js';
	import { Button } from '../primitives/button/index.js';
	import * as Popover from '../primitives/popover/index.js';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { getAllContexts, tick, untrack, onDestroy } from 'svelte';
	import Editor from '../kinds/lazy-editor.svelte';
	import { enum_text, initial, likeWhere, problems } from '../kinds/kind.js';
	import { cn, merge_props, narrowViewport, ui_text } from '../primitives/utils.js';
	import { offerContexts, open_record } from '../record/navigation.js';
	import { fuselage_of, words_of } from '../client/context.js';
	import { type Outcome, type ProtocolFailure, type RunHandle } from '../client/contract.js';
	import { complete } from '../filter/node.js';
	import {
		fieldHumanizer,
		filterText,
		localizedOp,
		nodeParts,
		pathLabel,
		sortText
	} from '../filter/text.js';
	import { pathOf } from '../filter/catalog.js';
	import { CSV_BOM, csvCell } from '../table/csv.js';
	import { filesOf } from '../cell/value.js';
	import { humanize, label, msg, catalogText } from '../text/messages.js';
	import { actOutcome, notify, outcomeText } from '../actions/outcome.js';
	import { searchIndexes, SLASH, type SearchIndex } from '../table/model.js';
	import { and } from '../filter/scope.js';
	import { unref } from '../relations/select.js';
	import type { ViewState } from '../filter/view-state.svelte.js';
	import Glyph, { type GlyphName } from '../primitives/icon/Glyph.svelte';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import { follow_run, starts_run } from '../runs/follow.js';
	import RunStatus from '../runs/RunStatus.svelte';
	import ViewPopover from '../filter/ViewPopover.svelte';
	import FilterSummary from '../filter/FilterSummary.svelte';
	import ToolbarSearch from './toolbar/ToolbarSearch.svelte';
	import { provide_toolbar_scope } from './toolbar/scope-context.js';
	import { computeTrailingCollapse } from '../behaviors/overflow.kernel.js';
	import { scrollAffordance } from '../layout/scroll-affordance.svelte.js';
	import { download_text_file } from '../utilities/download.js';
	import { toast } from '../toast/toast.svelte.js';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import { record_labels } from '../record/labels.svelte.js';
	import { watch as live } from '../read/live.svelte.js';
	import { create_listbox, create_toolbar, watch } from '../behaviors/index.js';

	let {
		ctx,
		landmark,
		config = {},
		model,
		view,
		catalog,
		source = model ?? '',
		author,
		hidden_author,
		sortable = [],
		groupable,
		groupBy = null,
		onGroupBy,
		q = $bindable(''),
		searchable = false,
		selected,
		on_settled,
		exporter,
		on_add,
		on_probe,
		locked = false,
		integrated = false
	}: {
		ctx: UiContext;
		/** The view's walkthrough landmark; its New button is `<landmark>:new` and its actions menu `<landmark>:actions`. */
		landmark?: string | undefined;
		config?: Toolbar<R> | undefined;
		/** The model the defaults come from; omitted for a source without one. */
		model?: string;
		view?: ViewState;
		catalog: { readonly [c: string]: ModelExposure };
		/** The view popover's model (a local array's `$local`). */
		source?: string;
		author?: Json;
		/** A fixed scope included in the view's rows but never shown in the view popover. */
		hidden_author?: Json;
		sortable?: readonly string[];
		/** Columns eligible for section grouping inside the view popover. */
		groupable?: readonly { readonly field: string; readonly label: string }[];
		/** Currently active grouping field, or `null` when ungrouped. */
		groupBy?: string | null;
		/** Called when the viewer changes or clears the grouping field. */
		onGroupBy?: (field: string | null) => void;
		q?: string;
		searchable?: boolean;
		/** The selected ids when the view selects rows (then a record action runs over one of them). */
		selected?: readonly IdIn<R>[] | undefined;
		/** After an act over the selection settles. */
		on_settled?: () => void;
		exporter?: Exporter;
		/** A local array's "Add row", in New's place. */
		on_add?: () => void;
		/** A search index's search (`/<index>` and its input, `/semantic` and its text), or `null` back to the box's text; absent: the view shows no ranked rows. */
		on_probe?: (probe: { index: string; input: Json } | null) => void;
		/** Optional table-level read-only/locked badge shown beside the title. */
		locked?: string | false;
		/** Embed inside card. */
		integrated?: boolean;
	} = $props();
	// a local source (a host's custom view) needs only words; the client is read when a model's action runs
	const fuselage = $derived(fuselage_of(ctx));
	const words = $derived(words_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const cfg = $derived(config === false ? null : (config ?? {}));
	const x = $derived(model === undefined ? undefined : (catalog[model] ?? kinds.catalog?.[model]));
	const title = $derived(
		cfg?.title === false ? '' : (cfg?.title ?? (model === undefined ? '' : label(words, model)))
	);
	const about = $derived(
		cfg?.error ??
			(cfg?.description === false
				? ''
				: (cfg?.description ?? (x?.description ? words.t(x.description) : '')))
	);
	const offered = $derived(searchable && cfg?.search !== false);
	// `/` at the start of the box lists the model's search modes; the picked one is a chip. `semantic` keeps
	// the box as its text, searched on Enter; a search index swaps the box for its input's editors (custom datatypes in
	// their own renderers) and hands the view its probe. Backspace on an empty box (or the chip's ×) is back to the text search.
	const t = ui_text();
	// the model's declared search fields, else its label's text fields (the Table searches those by `like`)
	const lexicalFields = $derived(
		(x?.search?.length ?? 0) > 0
			? (x?.search ?? [])
			: (x?.label ?? []).filter((f) => likeWhere(x, [f], 'x') !== undefined)
	);
	// a local array (a custom view's rows) searches its own columns, even when it names the model its menu acts on
	const local = $derived(model === undefined || source !== model);
	const lexical = $derived(local || lexicalFields.length > 0);
	const indexes = $derived(
		offered && !local
			? searchIndexes(x, on_probe !== undefined, {
					meaning: t('searchMeaning'),
					raw: t('searchRaw'),
					view: t('searchView')
				})
			: []
	);
	// the search icon exists only over something searchable: the model's search fields or a declared index
	const canSearch = $derived(offered && (lexical || indexes.length > 0));
	const fieldWords = $derived(fieldHumanizer(words));
	const filterCopy = $derived(filterText(words));
	// a model's declared search fields; a local array searches the columns it shows (the roster's people)
	const fieldsSearched = $derived(
		local || model === undefined
			? Object.keys(catalog[source]?.fields ?? {}).map((f) =>
					pathLabel(catalog, source, f, fieldWords)
				)
			: // `$label` is the record's generated label, which its own fields already name
				lexicalFields
					.filter((s) => !s.startsWith('$'))
					.map((s) => pathLabel(catalog, model, s, fieldWords))
	);
	let index = $state<string | null>(null);
	let text = $state(untrack(() => q));
	let values = $state<Values>({});
	let box = $state<HTMLInputElement>();
	const chosen = $derived(indexes.find((i) => i.name === index));
	// a `/…` with no index chosen is the picker's, never a search term: the rows stay unfiltered
	const picking = $derived(index === null && SLASH.test(text));
	const menuOf = $derived(picking ? indexes.filter((i) => i.name.startsWith(text.slice(1))) : []);
	const searchListbox = create_listbox({
		items: () => menuOf.map((i) => ({ value: i.name, label: i.name, disabled: i.why !== null })),
		focus: 'virtual',
		filter: false,
		on_activate: (item) => {
			const target = menuOf.find((i) => i.name === item.value);
			if (target !== undefined && target.why === null) void pick(target);
		}
	});
	const searchActive = $derived(
		searchListbox.active === undefined
			? -1
			: menuOf.findIndex((i) => i.name === searchListbox.active)
	);
	const ready = $derived(
		chosen?.input !== undefined &&
			Object.entries(chosen.input).every(([f, k]) => problems(k, values[f] ?? null).size === 0)
	);
	// what the view reads: the text, or nothing while a search mode or the `/` list holds the box
	const send = () => (q = index === null && lexical && !SLASH.test(text) ? text : '');
	/** `/semantic`: the box's text, nearest in meaning, on Enter. */
	const meaning = () =>
		on_probe?.(text.trim() === '' ? null : { index: 'semantic', input: text.trim() });
	// repository-health:allow EFF3 -- This selection helper only updates presentation state and focuses the rendered input.
	async function pick(i: SearchIndex) {
		if (i.why !== null) return;
		index = i.name;
		text = '';
		values = Object.fromEntries(Object.entries(i.input ?? {}).map(([f, k]) => [f, initial(k)]));
		send();
		// repository-health:allow EFF3 -- Wait for the presentation update before moving DOM focus.
		await tick();
		box?.focus();
	}
	function clear() {
		if (index !== null) on_probe?.(null);
		index = null;
		send();
	}
	function typing(value: string) {
		text = value;
		const first = menuOf.find((i) => i.why === null);
		if (first !== undefined) searchListbox.highlight(first.name);
		const named = index === null ? /^\/(\S+)\s$/.exec(value)?.[1] : undefined;
		const i = indexes.find((x) => x.name === named);
		if (i !== undefined && i.why === null) return void pick(i);
		send();
	}
	function key(e: KeyboardEvent) {
		if (e.key === 'Backspace' && index !== null && text === '') {
			e.preventDefault();
			clear();
		} else if (
			(e.key === 'ArrowDown' ||
				e.key === 'ArrowUp' ||
				e.key === 'Home' ||
				e.key === 'End' ||
				e.key === 'Enter') &&
			menuOf.length > 0
		) {
			searchListbox.input_attrs(picking).onkeydown(e);
		}
	}
	const canFilter = $derived(view !== undefined && cfg?.filter !== false);
	const createGrant = $derived<ActionGrant>(
		on_add !== undefined
			? 'allow'
			: model === undefined
				? typeof cfg?.new === 'function'
					? 'allow'
					: 'unsupported'
				: (x?.grants?.create ?? (x?.create !== undefined ? 'allow' : 'unsupported'))
	);
	const canNew = $derived(
		cfg?.new !== false && (createGrant === 'allow' || createGrant === 'conditional')
	);
	const showDeniedNew = $derived(cfg?.new !== false && createGrant === 'denied');
	// the page's contexts ride into the shell's sheet, which mounts outside the page (its create scope)
	const contexts = getAllContexts();
	// svelte-ignore state_referenced_locally
	onDestroy(model === undefined ? () => {} : offerContexts(model, contexts));
	const create = () =>
		on_add
			? on_add()
			: typeof cfg?.new === 'function'
				? cfg.new()
				: model !== undefined
					? open_record(model, 'new', contexts)
					: undefined;
	const searchHint = $derived.by(() => {
		const f = fieldsSearched.slice(0, 3);
		return f.length === 0
			? msg(words, 'table.search')
			: msg(words, 'table.searchIn', { fields: f.join(', ') });
	});

	// ── the actions menu: the model's syncs (Sync now; Import, Download template, Export), export, delete-selected, the author's items ──
	const picked = $derived(selected ?? []);
	const items = $derived(cfg?.actions === false || cfg?.actions === undefined ? [] : cfg.actions);
	// native sync controls: a remote read's Sync now; a file sync's import
	// (its picker accepting exactly its parsers), template and export in each declared format
	const syncs = $derived(cfg?.actions === false ? [] : Object.entries(x?.syncs ?? {}));
	const remotes = $derived(
		syncs.flatMap(([name, s]) => (s.kind === 'remote' ? [{ name, with: s.with }] : []))
	);
	// a file sync whose required context the view does not supply (a page-driven export) is the page's to start
	const files = $derived(
		syncs.flatMap(([name, s]) =>
			s.kind === 'file' && (s.context ?? []).every((f) => cfg?.context?.[f] !== undefined)
				? [
						{
							name,
							accept: acceptOf(s.parser),
							import: s.import === true && kinds.upload !== undefined,
							export: s.export ?? []
						}
					]
				: []
		)
	);
	const canExport = $derived(
		cfg?.actions !== false &&
			cfg?.export !== false &&
			exporter !== undefined &&
			!files.some((f) => f.export.length > 0)
	);
	// two syncs of one kind are told apart by name: the catalogue's `models.<model>.syncs.<sync>.label`, else the humanized name
	const told = (text: string, name: string, of: readonly unknown[]) =>
		of.length > 1
			? `${text} · ${label(words, `${model}.syncs.${name}`, undefined, humanize(name))}`
			: text;
	const importKey = (sync: string) => `import:${sync}`;
	type Group = 'actions' | 'import' | 'general';
	// Every menu row carries its words and handler; bulk edit/delete live in the selection footer/dock.
	type Entry = {
		key: string;
		landmark?: string;
		group: Group;
		glyph: GlyphName;
		icon?: string;
		text: string;
		hint?: string;
		why: string | null;
		button: string;
		act: () => Effect.Effect<unknown, Error> | void;
		danger?: true;
		/** A file sync's import: its run's progress and findings show on this row. */
		sync?: string;
	};
	const entries = $derived.by((): Entry[] => {
		const ids = [...picked];
		const selectFirst = msg(words, 'view.selectRows');
		const run = msg(words, 'view.run');
		const modelName = model;
		return [
			...items.map((item): Entry => ({
				key: `item:${item.name}`,
				...(item.landmark ? { landmark: item.landmark } : {}),
				group: 'actions',
				glyph: 'play',
				icon: item.icon,
				text: item.name,
				why:
					item.disabled?.(ids) ??
					(item.requires_selection && picked.length === 0 ? selectFirst : null),
				button: run,
				act: () => item.run([...picked]),
				...(item.description === undefined ? {} : { hint: item.description })
			})),
			...(modelName === undefined
				? []
				: remotes.map((r): Entry => ({
						key: `sync:${r.name}`,
						group: 'import',
						glyph: 'sync',
						text: told(msg(words, 'view.sync'), r.name, remotes),
						hint: msg(words, 'view.syncFrom', {
							source: humanize(r.with)
						}),
						why: null,
						button: msg(words, 'view.syncButton'),
						act: () => fuselage.sync_control(modelName, r.name, {})
					}))),
			...(modelName === undefined
				? []
				: files.flatMap((f): Entry[] => [
						...(f.import
							? [
									{
										key: importKey(f.name),
										group: 'import',
										glyph: 'upload',
										text: told(msg(words, 'view.import'), f.name, files),
										why: null,
										button: msg(words, 'view.upload'),
										act: () => void pickers[f.name]?.click(),
										sync: f.name
									} satisfies Entry,
									// the import's sheet: an export of what the page shows, a run whose file RunStatus links
									{
										key: `template:${f.name}`,
										group: 'import',
										glyph: 'download',
										text: told(msg(words, 'view.template'), f.name, files),
										hint: msg(words, 'view.templateHint'),
										why: null,
										button: msg(words, 'view.download'),
										act: () =>
											fuselage.sync_control(modelName, f.name, { mode: 'template', ...scoped() })
									} satisfies Entry
								]
							: []),
						...f.export.map((to): Entry => ({
							key: `export:${f.name}:${to}`,
							group: 'import',
							glyph: 'download',
							text: told(
								f.export.length > 1
									? msg(words, 'view.exportAs', { format: to.toUpperCase() })
									: msg(words, 'view.export'),
								f.name,
								files
							),
							hint: msg(words, 'view.exportHint'),
							why: null,
							button: msg(words, 'view.download'),
							act: () => {
								const where = shown();
								return fuselage.sync_control(modelName, f.name, {
									mode: 'export',
									to,
									...scoped(),
									...(where === undefined ? {} : { where })
								});
							}
						}))
					])),
			...(canExport
				? [
						{
							key: 'export',
							group: 'import',
							glyph: 'download',
							text: msg(words, 'table.export'),
							hint: msg(words, 'view.exportHint'),
							why: null,
							button: msg(words, 'view.download'),
							act: exportCsv
						} satisfies Entry
					]
				: [])
		];
	});
	const groups = $derived(
		(
			[
				['actions', msg(words, 'view.group.actions')],
				['import', msg(words, 'view.group.import')],
				['general', msg(words, 'view.group.general')]
			] as const
		)
			.map(([g, title]) => ({ g, title, of: entries.filter((e) => e.group === g) }))
			.filter((x) => x.of.length > 0)
	);
	const menu = $derived(entries.length > 0);

	let searchOpen = $state(false),
		menuOpen = $state(false);
	watch(
		() => ctx.ui.landmarks?.activeToolbar,
		(intent) => {
			if (landmark && intent) menuOpen = intent.key === landmark;
		}
	);
	/** A control of this toolbar as the walkthrough landmark it carries for the view. */
	const anchor = (control: 'new' | 'actions') =>
		ctx.ui.landmarks?.anchor(landmark && `${landmark}:${control}`);
	/** The closed menu's button carries the landmarks of the items inside it. */
	const foldedItems = (button: Element) => {
		const ends = items.map((item) => ctx.ui.landmarks?.anchor(item.landmark)(button));
		return () => {
			for (const end of ends) end?.();
		};
	};
	// the icon reads as on while a search holds the view
	const searching = $derived(text !== '' || index !== null);
	let pickers = $state<{ [sync: string]: HTMLInputElement | undefined }>({});
	let runs = $state<{ automation: string; id: string }[]>([]);
	// each row's state, as a query's is: running, done (briefly), or failed with its message until it runs again
	type Status = { state: 'pending' } | { state: 'done' } | { state: 'failed'; message: string };
	let status = $state<{ [key: string]: Status }>({});
	const mark = (key: string, s: Status) => {
		status = { ...status, [key]: s };
		if (s.state === 'done')
			if (fibers !== null)
				fork(
					FiberSet.run(
						fibers,
						Effect.sleep('2500 millis').pipe(
							Effect.andThen(
								Effect.sync(() => {
									if (status[key] === s)
										status = Object.fromEntries(
											Object.entries(status).filter(([name]) => name !== key)
										);
								})
							)
						)
					)
				);
	};
	const ok = (o: Outcome) => o.kind === 'committed' || o.kind === 'pending_approval';
	const isOutcome = (v: unknown): v is Outcome =>
		typeof v === 'object' &&
		v !== null &&
		'kind' in v &&
		['committed', 'pending_approval', 'refused', 'conflict', 'unknown', 'running'].includes(
			String(v.kind)
		);
	const say = (outcome: Outcome, saved?: string) => {
		notify(words, outcome, saved);
		if (outcome.kind === 'committed')
			for (const file of filesOf(outcome.output))
				window.open(fuselage.file_url(file), '_blank', 'noopener');
		if (ok(outcome)) on_settled?.();
	};
	const track = (handle: RunHandle) =>
		Effect.suspend(() => {
			runs = [...runs, ...handle.ids.map((id) => ({ automation: handle.automation, id }))];
			menuOpen = false;
			return actOutcome(handle).pipe(
				Effect.map((outcome) => {
					if (!ok(outcome)) return outcome;
					follow_run(ctx, handle);
					return undefined;
				})
			);
		});
	class ToolbarActionFailed extends Schema.TaggedError<ToolbarActionFailed>()(
		'ToolbarActionFailed',
		{ message: Schema.String, cause: Schema.Unknown }
	) {}
	let fibers: FiberSet.FiberSet<void, never> | null = null;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			const owned = yield* FiberSet.make<void, never>();
			fibers = owned;
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					if (fibers === owned) fibers = null;
				})
			);
			yield* Effect.never;
		})
	);
	/** Every menu action is a native Effect owned by this toolbar's mounted element. */
	const errorTag = (error: Error): string | undefined =>
		'_tag' in error && typeof error._tag === 'string' ? error._tag : undefined;
	function perform<A, E extends Error>(
		key: string,
		action: () => Effect.Effect<A, E> | void
	): void {
		if (status[key]?.state === 'pending' || fibers === null) return;
		const owned = fibers;
		const broke = (cause: unknown) =>
			new ToolbarActionFailed({
				cause,
				message: cause instanceof Error ? cause.message : String(cause)
			});
		const work = Effect.try({ try: action, catch: broke }).pipe(
			Effect.flatMap((output): Effect.Effect<void, E | ProtocolFailure> => {
				// a handler typed `() => void` may still return a value
				if (!Effect.isEffect(output)) {
					menuOpen = false;
					return Effect.void;
				}
				mark(key, { state: 'pending' });
				const finish = (value: unknown) =>
					Effect.sync(() => {
						if (isOutcome(value)) {
							say(value);
							// a running act is not a failure: its toast says it goes on in the background
							if (!ok(value) && value.kind !== 'running') {
								mark(key, { state: 'failed', message: outcomeText(words, value) });
								return;
							}
						}
						mark(key, { state: 'done' });
					});
				return starts_run(output)
					? track(output).pipe(Effect.tap(finish), Effect.asVoid)
					: output.pipe(Effect.tap(finish), Effect.asVoid);
			}),
			// nothing watches this fiber: a defect left alone would keep the row pending for good
			Effect.catchDefect((defect) => Effect.fail(broke(defect))),
			Effect.catch((error) =>
				Effect.sync(() => {
					const tag = errorTag(error);
					const message =
						tag === 'ActConflict'
							? outcomeText(words, { kind: 'conflict' })
							: tag === 'ActUnknown'
								? outcomeText(words, { kind: 'unknown' })
								: words.t(error.message);
					toast.error(message);
					mark(key, { state: 'failed', message });
				})
			)
		);
		fork(FiberSet.run(owned, work));
	}

	// ── a file sync's import: the file is uploaded to `<c>.$import.<s>` (refused unless one of its parsers reads it), then the
	// run reads it back and imports it in one step. Its run is watched to its end: pending, done with its counts and any
	// warnings, or refused with its findings (nothing written), or held for approval. A finding's `at` is the record's sheet
	// row or line; 0 is the file as a whole. Its `i18n` is its message's key and values, as a notice's holds its title's.
	type Finding = { at: number; field: string | null; message: string; severity: 'warn' | 'refuse' };
	const Said = Schema.Struct({
		key: Schema.String,
		values: Schema.optionalKey(
			Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))
		)
	});
	let imported = $state<{ sync: string; id: string } | null>(null);
	const importRun = live(() =>
		imported === null || model === undefined || fuselage.runs === undefined
			? null
			: fuselage.runs.list({
					automation: `${model}.sync.${imported.sync}`,
					where: { id: { eq: imported.id } },
					limit: 1
				})
	);
	const importRow = $derived(
		imported === null ? undefined : importRun.value?.rows.find((r) => r.id === imported?.id)
	);
	const importOut = $derived(
		importRow?.status === 'succeeded' && Predicate.isObject(importRow.result)
			? importRow.result
			: null
	);
	const findings = $derived(
		(Array.isArray(importOut?.['findings']) ? importOut['findings'] : []).flatMap(
			(f): Finding[] => {
				if (!Predicate.isObject(f)) return [];
				// a message key is read in this reader's language; a key their catalogue lacks leaves the stored text
				const stored = String(f['message'] ?? ''),
					i18n = Option.getOrUndefined(Schema.decodeUnknownOption(Said)(f['i18n'])),
					said = i18n === undefined ? stored : words.t(i18n.key, i18n.values);
				return [
					{
						at: typeof f['at'] === 'number' ? f['at'] : 0,
						field: typeof f['field'] === 'string' ? f['field'] : null,
						message: said === i18n?.key ? stored : said,
						severity: f['severity'] === 'warn' ? 'warn' : 'refuse'
					}
				];
			}
		)
	);
	const importStatus = $derived.by((): Status | undefined => {
		if (imported === null) return undefined;
		const r = importRow;
		if (r === undefined || !['succeeded', 'failed', 'stopped', 'skipped'].includes(r.status))
			return { state: 'pending' };
		if (r.status !== 'succeeded')
			return {
				state: 'failed',
				message:
					r.error?.message ??
					r.error?.code ??
					catalogText(words, `run.status.${r.status}`, r.status)
			};
		if (importOut?.['applied'] === false)
			return {
				state: 'failed',
				message: msg(words, 'view.importRefused')
			};
		return { state: 'done' };
	});
	/** The row the watched import shows on. */
	const watching = (e: Entry) => imported !== null && e.sync === imported.sync;
	const pending = $derived(
		Object.values(status).some((s) => s.state === 'pending') || importStatus?.state === 'pending'
	);
	const counts = $derived(
		importOut?.['applied'] === true
			? msg(words, 'view.imported', {
					created: Number(importOut['created'] ?? 0),
					updated: Number(importOut['updated'] ?? 0),
					deleted: Number(importOut['deleted'] ?? 0)
				})
			: ''
	);
	// the run ends while the menu is closed: say so, and open the menu on its findings (refusals, or the warnings of what it imported)
	watch(
		() => importStatus?.state,
		(now, before) => {
			if (now === undefined || now === 'pending' || now === before) return;
			if (now === 'done') {
				// an import held for approval wrote nothing yet: it says so as any held write does
				if (importOut?.['pending_approval'] === true) notify(words, { kind: 'pending_approval' });
				else toast.success(counts);
				if (findings.length > 0) menuOpen = true;
			} else if (now === 'failed' && importStatus?.state === 'failed') {
				toast.error(importStatus.message);
				menuOpen = true;
			}
		}
	);
	const scoped = (): { readonly [k: string]: Json } =>
		cfg?.context === undefined ? {} : { context: cfg.context };
	/** What the page shows: the author's scope and the viewer's filter. */
	const shown = () => and(and(author, hidden_author), view?.where);
	function startImport(modelName: string, sync: string, file: string) {
		const h = fuselage.sync_control(modelName, sync, { mode: 'import', file, ...scoped() });
		if (fuselage.runs === undefined) return track(h); // no run reads here: RunStatus says so
		return actOutcome(h).pipe(
			Effect.map((outcome) => {
				if (!ok(outcome)) return outcome;
				imported = { sync, id: h.id };
				return undefined;
			})
		);
	}
	function importFile(sync: string, file: File | undefined) {
		const upload = kinds.upload;
		const modelName = model;
		if (file === undefined || upload === undefined || modelName === undefined) return;
		imported = null;
		perform(importKey(sync), () =>
			upload(file, `${modelName}.$import.${sync}`).pipe(
				Effect.flatMap((ref) => startImport(modelName, sync, ref.id)),
				Effect.ensuring(
					Effect.sync(() => {
						const picker = pickers[sync];
						if (picker) picker.value = '';
					})
				)
			)
		);
	}

	// a download the browser builds: the rows in view, the view's columns; enums in their words, dates as ISO text,
	// behind a BOM so Excel reads UTF-8 (Chinese included)
	function exportCsv() {
		return Effect.gen(function* () {
			if (exporter === undefined) return;
			const rawRows = yield* exporter.read();
			const rows =
				model === undefined ? rawRows : unref(kinds.catalog, model, exporter.fields, rawRows, true);
			const cell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
			const kindOf = (f: string) =>
				exporter.kinds?.[f] ??
				((model === undefined ? undefined : kinds.catalog?.[model]) ?? catalog[source])?.fields[f];
			const enumWords = (f: string) => (v: string) =>
				enum_text(v, { t: (k) => words.t(k), ...(model === undefined ? {} : { model }), field: f });
			const text =
				CSV_BOM +
				[
					exporter.labels,
					...rows.map((r) =>
						exporter.fields.map((f) => csvCell(r, f, kindOf(f), enumWords(f), words.locale))
					)
				]
					.map((line) => line.map(cell).join(','))
					.join('\r\n');
			download_text_file({ name: `${model ?? 'rows'}.csv`, content: text });
		});
	}
	const named = record_labels(
		() => fuselage,
		() => kinds.catalog ?? catalog
	);
	/** The catalogue's words for an operator on a path, localized when the viewer's locale overrides English. */
	const opWords = (
		op: string,
		path: string,
		r?: import('../filter/catalog.js').Resolved | null
	) => {
		const offered = view?.offers.find((o) => o.op === op && pathOf(o.path).endsWith(path))?.opLabel;
		const translated = localizedOp(words, op, r ?? null);
		return words.locale.toLowerCase().startsWith('en') ? (offered ?? translated) : translated;
	};
	const chips = $derived(
		view === undefined
			? []
			: view.rows.flatMap((n, i) =>
					// an incomplete row (a field, no value yet) stays in the builder; it is not applied, so it is no chip
					complete(n)
						? [
								{
									i,
									parts: nodeParts(
										catalog,
										source,
										n,
										fieldWords,
										named,
										opWords,
										words.locale,
										filterCopy
									)
								}
							]
						: []
				)
	);
	// Single-row toolbar across desktop and mobile: trailing scope controls auto-compact into a More
	// popover before `+ New` can ever wrap onto a second line.
	const headingAction = false;
	let managedScopeCount = $state(0);
	provide_toolbar_scope({
		register: () => {
			managedScopeCount++;
			return () => {
				managedScopeCount = Math.max(0, managedScopeCount - 1);
			};
		}
	});
	let trailingCollapsed = $state(false);
	let trailingOpen = $state(false);
	let trailingNeededWidth = 0;
	let trailingNarrow = narrowViewport.current;
	let integratedCompact = $state(false);
	let trailingActiveCount = $state(0);
	let trailingShelf = $state<HTMLElement | null>(null);
	let trailingContent = $state<HTMLElement | null>(null);
	let controlsShelf = $state<HTMLElement | null>(null);
	let controlsContent = $state<HTMLElement | null>(null);

	const countActiveControls = (root: HTMLElement | null): number => {
		if (root === null) return 0;
		const matches = root.querySelectorAll(
			'[aria-pressed="true"], [data-active="true"], [data-state="on"], [data-active-count], input:checked'
		);
		let total = 0;
		for (const el of matches) {
			const explicit = Number(el.getAttribute('data-active-count'));
			total += Number.isFinite(explicit) && explicit > 0 ? explicit : 1;
		}
		return total;
	};

	const refreshFoldedIndicators = () => {
		trailingActiveCount =
			countActiveControls(trailingContent) +
			(integrated && integratedCompact ? countActiveControls(controlsContent) : 0);
	};

	const observeToolbarWidth: Attachment<HTMLElement> = (el) => {
		let frame = 0;
		const check = () => {
			const w = el.clientWidth;
			if (w <= 0) return;
			const next = w < 448;
			if (next !== integratedCompact) {
				integratedCompact = next;
				refreshFoldedIndicators();
			}
		};
		const schedule = () => {
			if (frame !== 0) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				check();
			});
		};
		check();
		const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
		observer?.observe(el);
		return () => {
			if (frame !== 0) cancelAnimationFrame(frame);
			observer?.disconnect();
		};
	};

	const watchFoldedActivity: Attachment<HTMLElement> = (el) => {
		const refresh = () => refreshFoldedIndicators();
		el.addEventListener('change', refresh, true);
		el.addEventListener('click', refresh, true);
		return () => {
			el.removeEventListener('change', refresh, true);
			el.removeEventListener('click', refresh, true);
		};
	};

	const adoptNode =
		(
			getNode: () => HTMLElement | null,
			getShelf: () => HTMLElement | null,
			inPopover = false
		): Attachment<HTMLElement> =>
		(host) => {
			const node = getNode();
			const shelf = getShelf();
			if (node === null) return;
			node.dataset.toolbarInPopover = inPopover ? 'true' : '';
			host.append(node);
			refreshFoldedIndicators();
			return () => {
				if (node.parentNode === host && shelf !== null) {
					delete node.dataset.toolbarInPopover;
					shelf.append(node);
				}
			};
		};

	const trailingSlot: Attachment<HTMLElement> = (el) => {
		let frame = 0;
		const measure = () => {
			if (managedScopeCount > 0) {
				if (trailingCollapsed) trailingCollapsed = false;
				return;
			}
			// Reset cached desktop width when responsive breakpoint changes (e.g. phone hides text labels).
			if (narrowViewport.current !== trailingNarrow) {
				trailingNarrow = narrowViewport.current;
				trailingNeededWidth = 0;
				if (trailingCollapsed) {
					trailingCollapsed = false;
					trailingOpen = false;
					return;
				}
			}
			const room = el.clientWidth;
			if (room <= 0) return;
			if (!trailingCollapsed) {
				const needed = el.scrollWidth;
				if (needed > room + 1) trailingNeededWidth = Math.max(trailingNeededWidth, needed);
				const next = computeTrailingCollapse({
					room,
					neededWidth: needed > room + 1 ? needed : 0,
					currentlyCollapsed: false
				});
				if (next) {
					trailingCollapsed = true;
					refreshFoldedIndicators();
				}
			} else {
				const next = computeTrailingCollapse({
					room,
					neededWidth: trailingNeededWidth,
					currentlyCollapsed: true
				});
				if (!next) {
					trailingCollapsed = false;
					trailingOpen = false;
				}
			}
		};
		const schedule = () => {
			if (frame !== 0) return;
			frame = requestAnimationFrame(() => {
				frame = 0;
				measure();
			});
		};
		const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
		observer?.observe(el);
		return () => {
			if (frame !== 0) cancelAnimationFrame(frame);
			observer?.disconnect();
		};
	};
	const toolbarItems = $derived.by((): readonly string[] => {
		const keys: string[] = [];
		if (about) keys.push('about');
		if (canSearch) keys.push('search');
		if (canFilter && view !== undefined) keys.push('filter');
		if (menu) keys.push('actions');
		if (canNew) keys.push('new');
		return keys;
	});
	const toolbar = create_toolbar({
		items: () => toolbarItems,
		orientation: 'horizontal'
	});
	const toolbarRoot = $derived(toolbar.root_attrs());
	const toolbarLabel = $derived(title || (model === undefined ? undefined : label(words, model)));
	const toolbarItemAttrs = (key: string) => ({
		...toolbar.item_attrs(key),
		'data-toolbar-item': ''
	});
</script>

<span hidden {@attach lifetime}></span>
{#snippet menuRow(e: Entry)}
	{@const st =
		watching(e) && importStatus !== undefined && status[e.key]?.state !== 'failed'
			? importStatus
			: status[e.key]}
	<!-- one row: the icon in its tile, the name over its description (or why it cannot run, or its error), its button -->
	<div
		class="flex min-w-0 items-center gap-3 rounded-md px-2 py-2"
		data-menu-item={e.key}
		data-status={st?.state}
	>
		<span
			class="bg-muted grid size-8 shrink-0 place-items-center rounded-md {e.danger
				? 'text-destructive'
				: 'text-muted-foreground'}"
		>
			{#if e.icon}<Icon name={e.icon} class="size-4" />{:else}<Glyph
					name={e.glyph}
					class="size-4"
				/>{/if}
		</span>
		<span class="min-w-0 flex-1">
			<span class="block truncate text-sm font-medium {e.danger ? 'text-destructive' : ''}"
				>{e.text}</span
			>
			{#if st?.state === 'failed'}<span
					role="alert"
					class="text-destructive block text-xs"
					data-menu-error>{st.message}</span
				>
			{:else if watching(e) && st?.state === 'done' && counts !== ''}<span
					class="text-muted-foreground block text-xs">{counts}</span
				>
			{:else if e.why ?? e.hint}<span class="text-muted-foreground block text-xs"
					>{e.why ?? e.hint}</span
				>{/if}
		</span>
		<Button
			variant={e.danger ? 'destructive' : 'outline'}
			class="shrink-0 px-2.5"
			{@attach ctx.ui.landmarks?.anchor(e.landmark)}
			aria-label={e.text}
			aria-busy={st?.state === 'pending'}
			disabled={e.why !== null || st?.state === 'pending'}
			title={e.why ?? undefined}
			onclick={() => perform(e.key, e.act)}
		>
			{#if st?.state === 'pending'}<Spinner class="size-3.5" label={msg(words, 'view.running')} />
			{:else if st?.state === 'done'}<Glyph name="check" class="size-3.5" />{/if}
			{st?.state === 'done' ? msg(words, 'view.done') : e.button}
		</Button>
	</div>
	{#if watching(e) && imported !== null && findings.length > 0 && (st?.state === 'done' || st?.state === 'failed')}
		<!-- the import's findings: each sheet row's problem, its column captioned as the sheet's header is (the sync's own
		     caption, then the model field's, then its name); refusals wrote nothing, warnings came with what it imported -->
		<div class="border-border mx-2 mb-1 grid gap-2 rounded-md border p-2" data-import-findings>
			<ul class="grid max-h-48 gap-1 overflow-y-auto text-xs">
				{#each findings as f, i (i)}
					{@const at = [
						f.at === 0 ? '' : msg(words, 'view.row', { row: f.at }),
						f.field === null
							? ''
							: model === undefined
								? f.field
								: label(
										words,
										`${model}.syncs.${imported.sync}.schema`,
										f.field,
										pathLabel(catalog, model, f.field, fieldWords)
									)
					]
						.filter((x) => x !== '')
						.join(' · ')}
					<li class="flex items-start gap-1.5" data-finding={f.severity}>
						<Glyph
							name="alert"
							class="mt-px size-3.5 shrink-0 {f.severity === 'refuse'
								? 'text-destructive'
								: 'text-tone-warning-text'}"
						/>
						<span class="min-w-0"
							>{#if at !== ''}<span class="font-medium">{at}:</span>{' '}{/if}{f.message}</span
						>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
{/snippet}

{#if cfg !== null}
	{#snippet createAction()}
		{#if canNew}
			{#if createGrant === 'conditional'}
				<Tooltip text={msg(words, 'view.grantConditional')}>
					{#snippet trigger({ props })}
						<Button
							{...merge_props(props, toolbarItemAttrs('new'))}
							{@attach toolbar.item('new')}
							{@attach anchor('new')}
							size="default"
							class={cfg.trailing && !headingAction
								? 'shrink-0 border border-dashed px-2.5 @xl:px-3'
								: 'ml-auto shrink-0 border border-dashed px-2.5 @xl:px-3'}
							aria-label={msg(words, 'table.new')}
							data-view-new
							data-grant="conditional"
							onclick={create}
						>
							<Glyph name="plus" class="size-4 shrink-0" /><span class="hidden truncate @sm:inline"
								>{on_add ? msg(words, 'table.add') : msg(words, 'table.new')}</span
							>
						</Button>
					{/snippet}
				</Tooltip>
			{:else}
				<Button
					{...toolbarItemAttrs('new')}
					{@attach toolbar.item('new')}
					{@attach anchor('new')}
					size="default"
					class={cfg.trailing && !headingAction
						? 'shrink-0 px-2.5 @xl:px-3'
						: 'ml-auto shrink-0 px-2.5 @xl:px-3'}
					aria-label={msg(words, 'table.new')}
					data-view-new
					data-grant="allow"
					onclick={create}
				>
					<Glyph name="plus" class="size-4 shrink-0" /><span class="hidden truncate @sm:inline"
						>{on_add ? msg(words, 'table.add') : msg(words, 'table.new')}</span
					>
				</Button>
			{/if}
		{:else if showDeniedNew}
			<Tooltip text={msg(words, 'view.grantDeniedCreate')}>
				{#snippet trigger({ props })}
					<span
						{...props}
						class={cfg.trailing && !headingAction
							? 'inline-flex shrink-0'
							: 'ml-auto inline-flex shrink-0'}
					>
						<Button
							size="default"
							variant="outline"
							class="text-muted-foreground shrink-0 px-2.5 opacity-50 @xl:px-3"
							aria-label={msg(words, 'table.new')}
							disabled
							data-view-new
							data-grant="denied"
						>
							<Glyph name="plus" class="size-4 shrink-0" /><span class="hidden truncate @sm:inline"
								>{on_add ? msg(words, 'table.add') : msg(words, 'table.new')}</span
							>
						</Button>
					</span>
				{/snippet}
			</Tooltip>
		{/if}
	{/snippet}
	<div
		{@attach observeToolbarWidth}
		class={integrated
			? '@container flex min-w-0 flex-col'
			: '@container flex min-w-0 flex-col gap-1.5'}
		data-view-toolbar
		data-toolbar-integrated={integrated || undefined}
	>
		{#if cfg.trailing}
			<div bind:this={trailingShelf} hidden>
				<div
					bind:this={trailingContent}
					{@attach watchFoldedActivity}
					class={[
						'flex min-w-0 flex-nowrap items-center gap-1 data-[toolbar-in-popover=true]:w-full data-[toolbar-in-popover=true]:flex-col data-[toolbar-in-popover=true]:items-stretch data-[toolbar-in-popover=true]:gap-2 data-[toolbar-in-popover=true]:[&>*]:w-full data-[toolbar-in-popover=true]:[&>*]:max-w-full',
						managedScopeCount > 0 ? 'flex-1 justify-end' : 'shrink-0'
					]}
				>
					{@render cfg.trailing()}
				</div>
			</div>
		{/if}
		{#if integrated && cfg.controls}
			<div bind:this={controlsShelf} hidden>
				<div
					bind:this={controlsContent}
					{@attach watchFoldedActivity}
					class="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 data-[toolbar-in-popover=true]:w-full data-[toolbar-in-popover=true]:flex-col data-[toolbar-in-popover=true]:items-stretch data-[toolbar-in-popover=true]:gap-2 data-[toolbar-in-popover=true]:[&>*]:w-full data-[toolbar-in-popover=true]:[&>*]:max-w-full"
				>
					{@render cfg.controls()}
				</div>
			</div>
		{/if}
		{#each files.filter((f) => f.import) as f (f.name)}<input
				bind:this={pickers[f.name]}
				type="file"
				accept={f.accept}
				class="hidden"
				data-view-import={f.name}
				onchange={(e) => importFile(f.name, e.currentTarget.files?.[0])}
			/>{/each}
		{#snippet searchPanelBody()}
			{#if chosen?.input !== undefined}
				<!-- a search index: its input fields' own editors under the chip, two to a row (a custom datatype's editor
				     takes the row), run on submit as the view's `{ search: { <index>: input } }` read -->
				<form
					class="border-border grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] items-start gap-2 border-t px-2.5 py-2.5"
					data-similar-input={index}
					onsubmit={(e) => {
						e.preventDefault();
						if (ready) on_probe?.({ index: chosen.name, input: values });
					}}
				>
					{#each Object.entries(chosen.input) as [f, k] (f)}
						<div
							class="grid min-w-0 gap-1 text-xs {k.kind === 'custom' ? 'col-span-full' : ''}"
							data-similar-field={f}
						>
							<span class="text-muted-foreground">{k.label ?? humanize(f)}</span>
							<Editor
								{ctx}
								kind={k}
								value={values[f] ?? null}
								on_change={(v) => (values = { ...values, [f]: v })}
								name={f}
							/>
						</div>
					{/each}
					<Button
						type="submit"
						class="col-span-full justify-self-end"
						disabled={!ready}
						data-similar-run><Glyph name="search" />{t('searchRun')}</Button
					>
				</form>
			{:else if picking}
				<div
					id={searchListbox.id}
					class="border-border grid min-w-0 gap-0.5 border-t p-1.5"
					role="listbox"
					data-search-indexes
				>
					{#if menuOf.length === 0}<p
							class="text-muted-foreground px-2 py-1.5 text-sm"
							data-search-none
						>
							{indexes.length === 0 ? t('searchNone') : t('noResults')}
						</p>{/if}
					{#each menuOf as i, at (i.name)}
						{@const opt = searchListbox.option_attrs(i.name)}
						<button
							id={opt.id}
							type="button"
							role="option"
							aria-selected={at === searchActive}
							data-highlighted={opt['data-highlighted']}
							class={cn(
								'hover:bg-accent min-w-0 rounded-sm px-2 py-1.5 text-left text-sm disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-9',
								at === searchActive && 'bg-accent'
							)}
							disabled={i.why !== null}
							title={i.why ?? i.hint}
							onmousemove={() => {
								if (i.why === null) searchListbox.highlight(i.name);
							}}
							onclick={() => pick(i)}
							data-active={at === searchActive ? 'true' : undefined}
							data-search-option={i.name}
						>
							<span class="block font-medium">/{i.name}</span><span
								class="text-muted-foreground block truncate text-xs">{i.why ?? i.hint}</span
							>
						</button>
					{/each}
				</div>
			{:else if index === null && text === '' && ((lexical && fieldsSearched.length > 3) || indexes.length > 0)}
				<!-- extra searchable fields beyond the 3 shown in the placeholder, and the commands `/` offers -->
				<div
					class="border-border text-muted-foreground grid min-w-0 gap-1.5 border-t px-2.5 py-2 text-xs"
					data-search-help
				>
					{#if lexical && fieldsSearched.length > 3}
						<p data-search-fields>
							{t('searchFields').replace('{fields}', fieldsSearched.join(', '))}
						</p>
					{/if}
					{#if indexes.length > 0}
						<p class="font-medium">{t('searchCommands')}</p>
						{#each indexes as i (i.name)}
							<button
								type="button"
								class="hover:bg-accent hover:text-foreground -mx-1 flex min-w-0 items-baseline gap-2 rounded-sm px-1 py-0.5 text-left disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-9 pointer-coarse:items-center"
								disabled={i.why !== null}
								title={i.why ?? i.hint}
								onclick={() => pick(i)}
								data-search-command={i.name}
							>
								<span class="text-foreground shrink-0 font-mono">/{i.name}</span><span
									class="min-w-0 flex-1 truncate">{i.why ?? i.hint}</span
								>
							</button>
						{/each}
					{/if}
				</div>
			{/if}
		{/snippet}
		{#if integrated}
			{@const integratedFolded =
				(trailingCollapsed && managedScopeCount === 0) || integratedCompact}
			{@const integratedOverflowHasItems =
				(cfg.trailing !== undefined && managedScopeCount === 0 && integratedFolded) ||
				(cfg.controls !== undefined && integratedCompact)}
			<div
				role={toolbarRoot.role}
				aria-label={toolbarLabel || undefined}
				aria-orientation={toolbarRoot['aria-orientation']}
				onkeydown={(event) => {
					if (
						!event.defaultPrevented &&
						event.target instanceof Element &&
						event.target.closest('[data-toolbar-item]') !== null
					) {
						toolbarRoot.onkeydown(event);
					}
				}}
				class="flex shrink-0 flex-nowrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
			>
				{#if canFilter && view !== undefined}
					<ViewPopover
						{ctx}
						{view}
						{catalog}
						model={source}
						{author}
						{sortable}
						{groupable}
						{groupBy}
						{onGroupBy}
						trigger_attrs={toolbarItemAttrs('filter')}
						trigger_attach={toolbar.item('filter')}
					/>
				{/if}
				{#if cfg.controls && !integratedCompact}
					<div
						class="flex shrink-0 flex-wrap items-center gap-1.5"
						data-view-controls
						{@attach adoptNode(
							() => controlsContent,
							() => controlsShelf
						)}
					></div>
				{/if}
				{#if canSearch && indexes.length === 0 && !integratedCompact}
					<div
						class="flex min-h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 pointer-coarse:min-h-9 focus-within:border-ring/70"
					>
						<Glyph name="search" class="size-3.5 shrink-0 text-muted-foreground" />
						<input
							bind:this={box}
							{...toolbarItemAttrs('search')}
							{@attach toolbar.item('search')}
							class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
							type="search"
							inputmode="search"
							enterkeyhint="search"
							autocomplete="off"
							placeholder={cfg.search_placeholder ?? searchHint}
							aria-label={cfg.search_placeholder ?? searchHint}
							value={text}
							oninput={(e) => typing(e.currentTarget.value)}
							data-search
						/>
						{#if text !== ''}
							<button
								type="button"
								class="hit-expand grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors [--hit-target:0px] hover:bg-surface-hover hover:text-foreground active:bg-accent"
								aria-label={t('searchClear')}
								onclick={clear}
							>
								<Glyph name="x" class="size-3" />
							</button>
						{/if}
					</div>
				{:else}
					{#if canSearch}
						<ToolbarSearch
							bind:open={searchOpen}
							active={searching}
							label={cfg.search_placeholder ?? searchHint}
							trigger_attrs={toolbarItemAttrs('search')}
							trigger_attach={toolbar.item('search')}
							panel_class={chosen?.input === undefined
								? 'w-[min(26rem,calc(100vw-1rem))]'
								: 'w-[min(36rem,calc(100vw-1rem))]'}
							on_open_auto_focus={(e) => {
								e.preventDefault();
								box?.focus();
							}}
						>
							<div class="flex min-h-9 flex-wrap items-center gap-1.5 px-2.5">
								<Glyph name="search" class="text-muted-foreground size-3.5 shrink-0" />
								{#if index !== null}
									<span
										class="bg-accent inline-flex h-6 shrink-0 items-center gap-1 rounded-full pr-1 pl-2 text-xs"
										title={chosen?.hint}
										data-search-index={index}
									>
										/{index}<button
											type="button"
											class="hit-expand hover:bg-background active:bg-accent grid size-4 place-items-center rounded-full [--hit-target:0px]"
											aria-label={t('searchClear')}
											onclick={clear}><Glyph name="x" class="size-3" /></button
										>
									</span>
								{/if}
								{#if chosen?.input === undefined}
									<input
										bind:this={box}
										class="placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-xs outline-none"
										type="search"
										inputmode="search"
										enterkeyhint="search"
										autocomplete="off"
										role="combobox"
										aria-autocomplete="list"
										aria-controls={searchListbox.id}
										aria-expanded={picking}
										aria-activedescendant={picking ? searchListbox.active_id : undefined}
										placeholder={index === 'semantic'
											? t('searchMeaning')
											: lexical
												? `${cfg.search_placeholder ?? searchHint}${indexes.length > 0 ? ` · ${t('searchCommands')}` : ''}`
												: t('searchPick')}
										aria-label={cfg.search_placeholder ?? searchHint}
										value={text}
										oninput={(e) => typing(e.currentTarget.value)}
										onkeydown={(e) => {
											if (e.key === 'Enter' && index === 'semantic') meaning();
											if (e.key === 'Enter' && !picking) searchOpen = false;
											else key(e);
										}}
										data-search
									/>
									{#if text !== ''}
										<button
											type="button"
											class="hit-expand text-muted-foreground hover:bg-surface-hover hover:text-foreground active:bg-accent grid size-5 shrink-0 place-items-center rounded-sm transition-colors [--hit-target:0px]"
											aria-label={t('searchClear')}
											onclick={clear}
										>
											<Glyph name="x" class="size-3" />
										</button>
									{/if}
								{/if}
							</div>
							{@render searchPanelBody()}
						</ToolbarSearch>
					{/if}
					<span class="flex-1"></span>
				{/if}
				{#if locked}
					<span
						data-view-locked
						title={locked}
						class="border-border bg-muted/50 text-muted-foreground inline-flex h-8 max-w-[9rem] shrink-0 items-center gap-1 rounded-sm border px-2 text-micro font-medium"
					>
						<Glyph name="lock" class="size-2.5 shrink-0" />
						<span class="truncate">{locked}</span>
					</span>
				{/if}
				{#if about}
					<Popover.Root>
						<Popover.Trigger
							{...toolbarItemAttrs('about')}
							{@attach toolbar.item('about')}
							class={[
								'grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card transition-colors hover:bg-surface-hover hover:text-foreground active:scale-[0.98] active:bg-surface-hover',
								cfg.error ? 'text-destructive' : 'text-muted-foreground'
							]}
							aria-label={msg(words, 'view.about', {
								what: title || (model === undefined ? '' : label(words, model))
							})}
							title={about}
							data-view-about><Glyph name="info" class="size-3.5" /></Popover.Trigger
						>
						<Popover.Content
							align="end"
							class="w-[min(24rem,calc(100vw-1rem))] space-y-2 p-3 text-xs leading-relaxed"
							data-view-description
						>
							<p>{about}</p>
						</Popover.Content>
					</Popover.Root>
				{/if}
				{#if cfg.trailing || integratedOverflowHasItems}
					<div
						{@attach trailingSlot}
						class="flex min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5 overflow-x-clip"
						data-view-trailing
						data-trailing-collapsed={integratedOverflowHasItems ? 'true' : undefined}
					>
						{#if integratedOverflowHasItems}
							<Popover.Root
								bind:open={trailingOpen}
								on_open_change={() => refreshFoldedIndicators()}
							>
								<Popover.Trigger>
									{#snippet child({ props })}
										<Button
											{...props}
											type="button"
											variant={trailingActiveCount > 0 ? 'secondary' : 'outline'}
											size={trailingActiveCount > 0 ? 'default' : 'icon'}
											class={cn(
												'relative shrink-0',
												trailingActiveCount > 0 && 'border-brand/40 text-brand-text gap-1 px-2'
											)}
											aria-label={trailingActiveCount > 0
												? `${t('moreFilters')} (${trailingActiveCount})`
												: t('moreFilters')}
											title={t('moreFilters')}
											data-view-trailing-more
											data-active-count={trailingActiveCount > 0 ? trailingActiveCount : undefined}
										>
											<Glyph name="more" class="size-4 shrink-0" />
											{#if trailingActiveCount > 0}
												<span class="text-xs font-semibold tabular-nums">{trailingActiveCount}</span
												>
											{:else}
												<span
													aria-hidden="true"
													class="bg-brand absolute top-1.5 right-1.5 size-1.5 rounded-full"
												></span>
											{/if}
										</Button>
									{/snippet}
								</Popover.Trigger>
								<Popover.Content
									align="end"
									class="flex max-h-[min(70dvh,32rem)] w-[min(22rem,calc(100vw-1rem))] flex-col gap-2 overflow-y-auto p-3"
									data-view-trailing-popover
								>
									{#if cfg.controls && integratedCompact}
										<div
											class="min-w-0 w-full"
											{@attach adoptNode(
												() => controlsContent,
												() => controlsShelf,
												true
											)}
										></div>
									{/if}
									{#if cfg.trailing && managedScopeCount === 0}
										<div
											class="min-w-0 w-full"
											{@attach adoptNode(
												() => trailingContent,
												() => trailingShelf,
												true
											)}
										></div>
									{/if}
								</Popover.Content>
							</Popover.Root>
						{:else if cfg.trailing}
							<div
								class="flex shrink-0 items-center"
								{@attach adoptNode(
									() => trailingContent,
									() => trailingShelf
								)}
							></div>
						{/if}
					</div>
				{/if}
				{#if menu}
					<Popover.Root bind:open={menuOpen}>
						<Popover.Trigger>
							{#snippet child({ props })}
								<button
									{...props}
									{...toolbarItemAttrs('actions')}
									type="button"
									aria-label={msg(words, 'view.actions')}
									title={msg(words, 'view.actions')}
									aria-busy={pending}
									{@attach anchor('actions')}
									{@attach menuOpen ? undefined : foldedItems}
									{@attach toolbar.item('actions')}
									data-view-actions
									class="grid size-8 shrink-0 place-items-center rounded-sm border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground active:scale-[0.98] active:bg-surface-hover"
								>
									{#if pending}<Spinner label={msg(words, 'view.running')} />{:else}<Glyph
											name="more"
											class="size-3.5"
										/>{/if}
								</button>
							{/snippet}
						</Popover.Trigger>
						<Popover.Content
							align="end"
							class="flex max-h-[min(70dvh,36rem)] w-[min(26rem,calc(100vw-1rem))] flex-col overflow-y-auto p-1.5"
							interact_outside_behavior={landmark &&
							ctx.ui.landmarks?.activeToolbar?.key === landmark
								? 'ignore'
								: 'close'}
							data-view-menu
						>
							{#each groups as grp, gi (grp.g)}
								<p
									class={[
										'text-overline text-muted-foreground px-2 pb-1',
										gi === 0 ? 'pt-1' : 'mt-1 border-t pt-2'
									]}
									data-menu-group={grp.g}
								>
									{grp.title}
								</p>
								{#each grp.of as e (e.key)}
									{@render menuRow(e)}
								{/each}
							{/each}
						</Popover.Content>
					</Popover.Root>
				{/if}
				{#if canNew}
					<Button
						{...toolbarItemAttrs('new')}
						{@attach toolbar.item('new')}
						{@attach anchor('new')}
						size="default"
						class="h-8 shrink-0 px-2.5 text-xs"
						aria-label={msg(words, 'table.new')}
						data-view-new
						data-grant={createGrant === 'conditional' ? 'conditional' : 'allow'}
						onclick={create}
					>
						<Glyph name="plus" class="size-3.5 shrink-0" /><span class="hidden truncate @sm:inline"
							>{on_add ? msg(words, 'table.add') : msg(words, 'table.new')}</span
						>
					</Button>
				{/if}
			</div>
			{#if chips.length > 0 || (view?.order.length ?? 0) > 0}
				<div
					{@attach scrollAffordance()}
					class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-2.5 py-1.5 text-xs max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>*]:shrink-0"
					data-view-chips
				>
					{#each chips as c (c.i)}
						<span
							class="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 text-xs"
							data-filter-chip
						>
							<FilterSummary parts={c.parts} />
							<button
								type="button"
								class="hit-expand text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
								aria-label={msg(words, 'view.removeFilter')}
								onclick={() => view?.setRows(view.rows.filter((_, j) => j !== c.i))}>×</button
							>
						</span>
					{/each}
					{#each view?.order ?? [] as k, i (k.field)}
						<span
							class="inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-card px-2 py-0.5 text-xs"
							data-sort-chip
						>
							<span class="min-w-0 truncate"
								>{k.near === undefined
									? `${pathLabel(catalog, source, k.field, fieldWords)} ${k.dir === 'asc' ? '↑' : '↓'}`
									: sortText(catalog, source, k, fieldWords)}</span
							>
							<button
								type="button"
								class="hit-expand text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
								aria-label={msg(words, 'view.removeSort')}
								onclick={() => view?.setOrder(view.order.filter((_, j) => j !== i))}>×</button
							>
						</span>
					{/each}
					<button
						type="button"
						class="hit-expand text-xs text-muted-foreground transition-colors hover:text-foreground active:text-foreground"
						onclick={() => view?.clear()}
					>
						{msg(words, 'view.clearAll')}
					</button>
				</div>
			{/if}
			{#if view?.notice}<p
					role="status"
					class="shrink-0 border-b border-border px-2.5 py-1 text-xs text-muted-foreground"
					data-view-notice
				>
					{view.notice}
				</p>{/if}
			{#each runs as r (r.id)}<RunStatus
					{ctx}
					automation={r.automation}
					run={r.id}
					download
				/>{/each}
		{:else}
			<div
				role={toolbarRoot.role}
				aria-label={toolbarLabel || undefined}
				aria-orientation={toolbarRoot['aria-orientation']}
				onkeydown={(event) => {
					if (
						!event.defaultPrevented &&
						event.target instanceof Element &&
						event.target.closest('[data-toolbar-item]') !== null
					) {
						toolbarRoot.onkeydown(event);
					}
				}}
				class="flex min-w-0 flex-nowrap items-center gap-1"
			>
				<div class="contents">
					{#if title}<h2
							class={[
								'truncate text-sm font-semibold max-md:text-base',
								title.length > 8 ? 'min-w-[min(6rem,45%)]' : 'shrink-0',
								cfg.error && 'text-destructive'
							]}
							data-view-title
						>
							{title}
						</h2>{/if}
					{#if locked}
						<span
							data-view-locked
							title={locked}
							class="border-border bg-muted/50 text-muted-foreground inline-flex max-w-[9rem] shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium"
						>
							<Glyph name="lock" class="size-2.5 shrink-0" />
							<span class="truncate">{locked}</span>
						</span>
					{/if}
					{#if about}
						{@const aboutBlocks = (() => {
							type Block =
								| { readonly kind: 'text'; readonly text: string }
								| { readonly kind: 'list'; readonly items: readonly string[] };
							const blocks: Block[] = [];
							for (const section of about.split(/\n{2,}/)) {
								const lines = section
									.split('\n')
									.map((line) => line.trim())
									.filter(Boolean);
								let list: string[] = [];
								const flush = () => {
									if (list.length > 0) {
										blocks.push({ kind: 'list', items: list });
										list = [];
									}
								};
								for (const line of lines) {
									if (line.startsWith('• ')) list.push(line.slice(2).trim());
									else {
										flush();
										blocks.push({ kind: 'text', text: line });
									}
								}
								flush();
							}
							return blocks;
						})()}
						<!-- a popover, not a hover tooltip: a tap on a phone opens it too -->
						<Popover.Root>
							<Popover.Trigger
								{...toolbarItemAttrs('about')}
								{@attach toolbar.item('about')}
								class={[
									'hover:bg-accent hover:text-foreground grid size-8 shrink-0 place-items-center rounded-sm',
									cfg.error ? 'text-destructive' : 'text-foreground/70'
								]}
								aria-label={msg(words, 'view.about', {
									what: title || (model === undefined ? '' : label(words, model))
								})}
								title={about}
								data-view-about><Glyph name="info" class="size-4" /></Popover.Trigger
							>
							<Popover.Content
								align="start"
								class="w-[min(24rem,calc(100vw-1rem))] space-y-2 p-3 text-sm leading-relaxed"
								data-view-description
							>
								{#each aboutBlocks as block, i (i)}
									{#if block.kind === 'list'}
										<ul class="space-y-1">
											{#each block.items as item, j (j)}
												<li class="flex gap-2">
													<span
														class="text-muted-foreground shrink-0 select-none"
														aria-hidden="true">•</span
													>
													<span class="min-w-0">{item}</span>
												</li>
											{/each}
										</ul>
									{:else}
										<p>{block.text}</p>
									{/if}
								{/each}
							</Popover.Content>
						</Popover.Root>
					{/if}
					{#if headingAction}{@render createAction()}{/if}
				</div>
				<!-- view controls stay left; compact task controls and New share the right edge without wrapping -->
				{#if cfg.controls}<div
						class="flex min-w-0 shrink-0 flex-nowrap items-center gap-1"
						data-view-controls
					>
						{@render cfg.controls()}
					</div>{/if}
				{#if canSearch}
					<!-- the search is an icon: its popover opens with the box focused, and says what it searches and which
				     `/` commands the model offers -->
					<ToolbarSearch
						bind:open={searchOpen}
						active={searching}
						label={searchHint}
						trigger_attrs={toolbarItemAttrs('search')}
						trigger_attach={toolbar.item('search')}
						panel_class={chosen?.input === undefined
							? 'w-[min(26rem,calc(100vw-1rem))]'
							: 'w-[min(36rem,calc(100vw-1rem))]'}
						on_open_auto_focus={(e) => {
							e.preventDefault();
							box?.focus();
						}}
					>
						<div class="flex min-h-9 flex-wrap items-center gap-1.5 px-2.5">
							<Glyph name="search" class="text-muted-foreground size-3.5 shrink-0" />
							{#if index !== null}
								<span
									class="bg-accent inline-flex h-6 shrink-0 items-center gap-1 rounded-full pr-1 pl-2 text-xs"
									title={chosen?.hint}
									data-search-index={index}
								>
									/{index}<button
										type="button"
										class="hit-expand hover:bg-background active:bg-accent grid size-4 place-items-center rounded-full [--hit-target:0px]"
										aria-label={t('searchClear')}
										onclick={clear}><Glyph name="x" class="size-3" /></button
									>
								</span>
							{/if}
							{#if chosen?.input === undefined}
								<input
									bind:this={box}
									class="placeholder:text-muted-foreground h-9 min-w-0 flex-1 bg-transparent text-xs outline-none"
									type="search"
									inputmode="search"
									enterkeyhint="search"
									autocomplete="off"
									role="combobox"
									aria-autocomplete="list"
									aria-controls={searchListbox.id}
									aria-expanded={picking}
									aria-activedescendant={picking ? searchListbox.active_id : undefined}
									placeholder={index === 'semantic'
										? t('searchMeaning')
										: lexical
											? `${searchHint}${indexes.length > 0 ? ` · ${t('searchCommands')}` : ''}`
											: t('searchPick')}
									aria-label={searchHint}
									value={text}
									oninput={(e) => typing(e.currentTarget.value)}
									onkeydown={(e) => {
										if (e.key === 'Enter' && index === 'semantic') meaning();
										if (e.key === 'Enter' && !picking) searchOpen = false;
										else key(e);
									}}
									data-search
								/>
							{/if}
						</div>
						{@render searchPanelBody()}
					</ToolbarSearch>
				{/if}
				{#if canFilter && view !== undefined}<ViewPopover
						{ctx}
						{view}
						{catalog}
						model={source}
						{author}
						{sortable}
						{groupable}
						{groupBy}
						{onGroupBy}
						trigger_attrs={toolbarItemAttrs('filter')}
						trigger_attach={toolbar.item('filter')}
					/>{/if}
				{#if menu}
					<Popover.Root bind:open={menuOpen}>
						<Popover.Trigger>
							{#snippet child({ props })}
								<Button
									{...props}
									{...toolbarItemAttrs('actions')}
									size="icon"
									variant="ghost"
									class="text-foreground/75 hover:text-foreground"
									hint={msg(words, 'view.actions')}
									aria-label={msg(words, 'view.actions')}
									aria-busy={pending}
									{@attach anchor('actions')}
									{@attach menuOpen ? undefined : foldedItems}
									{@attach toolbar.item('actions')}
									data-view-actions
								>
									{#if pending}<Spinner label={msg(words, 'view.running')} />{:else}<Glyph
											name={narrowViewport.current ? 'more' : 'zaps'}
											class="size-3.5 pointer-coarse:size-[18px]"
										/>{/if}
								</Button>
							{/snippet}
						</Popover.Trigger>
						<Popover.Content
							align="start"
							class="flex max-h-[min(70dvh,36rem)] w-[min(26rem,calc(100vw-1rem))] flex-col overflow-y-auto p-1.5"
							interact_outside_behavior={landmark &&
							ctx.ui.landmarks?.activeToolbar?.key === landmark
								? 'ignore'
								: 'close'}
							data-view-menu
						>
							{#each groups as grp, gi (grp.g)}
								<p
									class={[
										'text-overline text-muted-foreground px-2 pb-1',
										gi === 0 ? 'pt-1' : 'mt-1 border-t pt-2'
									]}
									data-menu-group={grp.g}
								>
									{grp.title}
								</p>
								{#each grp.of as e (e.key)}
									{@render menuRow(e)}
								{/each}
							{/each}
						</Popover.Content>
					</Popover.Root>
				{/if}
				{#if cfg.trailing}<div
						{@attach trailingSlot}
						class="ml-auto flex min-w-14 flex-1 flex-nowrap items-center justify-end gap-1 overflow-x-clip"
						data-view-trailing
						data-trailing-collapsed={trailingCollapsed && managedScopeCount === 0
							? 'true'
							: undefined}
					>
						{#if trailingCollapsed && managedScopeCount === 0}
							<Popover.Root
								bind:open={trailingOpen}
								on_open_change={() => refreshFoldedIndicators()}
							>
								<Popover.Trigger>
									{#snippet child({ props })}
										<Button
											{...props}
											type="button"
											variant={trailingActiveCount > 0 ? 'secondary' : 'outline'}
											size={trailingActiveCount > 0 ? 'default' : 'icon'}
											class={cn(
												'relative shrink-0',
												trailingActiveCount > 0 && 'border-brand/40 text-brand-text gap-1 px-2'
											)}
											aria-label={trailingActiveCount > 0
												? `${t('moreFilters')} (${trailingActiveCount})`
												: t('moreFilters')}
											title={t('moreFilters')}
											data-view-trailing-more
											data-active-count={trailingActiveCount > 0 ? trailingActiveCount : undefined}
										>
											<Glyph name="more" class="size-4 shrink-0" />
											{#if trailingActiveCount > 0}
												<span class="text-xs font-semibold tabular-nums">{trailingActiveCount}</span
												>
											{:else}
												<span
													aria-hidden="true"
													class="bg-brand absolute top-1.5 right-1.5 size-1.5 rounded-full"
												></span>
											{/if}
										</Button>
									{/snippet}
								</Popover.Trigger>
								<Popover.Content
									align="end"
									class="flex max-h-[min(70dvh,32rem)] w-[min(22rem,calc(100vw-1rem))] flex-col gap-2 overflow-y-auto p-3"
									data-view-trailing-popover
								>
									<div
										class="min-w-0 w-full"
										{@attach adoptNode(
											() => trailingContent,
											() => trailingShelf,
											true
										)}
									></div>
								</Popover.Content>
							</Popover.Root>
						{:else}
							<div
								class="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-1"
								{@attach adoptNode(
									() => trailingContent,
									() => trailingShelf
								)}
							></div>
						{/if}
					</div>{/if}
				{#if !headingAction}{@render createAction()}{/if}
			</div>
			{#if chips.length > 0 || (view?.order.length ?? 0) > 0}
				<div
					{@attach scrollAffordance()}
					class="flex flex-wrap items-center gap-1 text-xs max-md:flex-nowrap max-md:overflow-x-auto max-md:snap-x max-md:snap-proximity max-md:[&>*]:shrink-0 max-md:[&>*]:snap-start"
					data-view-chips
				>
					{#each chips as c (c.i)}
						<span
							class="bg-muted/60 inline-flex h-6 max-w-full items-center gap-1 rounded-full border pr-1 pl-2 pointer-coarse:h-9 pointer-coarse:rounded-overlay pointer-coarse:pr-0 pointer-coarse:pl-3"
							data-filter-chip
						>
							<FilterSummary parts={c.parts} />
							<button
								type="button"
								class="text-muted-foreground hover:bg-accent active:bg-accent grid size-4 shrink-0 place-items-center rounded-full pointer-coarse:rounded-overlay"
								aria-label={msg(words, 'view.removeFilter')}
								onclick={() => view?.setRows(view.rows.filter((_, j) => j !== c.i))}
								><Glyph name="x" class="size-3" /></button
							>
						</span>
					{/each}
					{#each view?.order ?? [] as k, i (k.field)}
						<span
							class="bg-muted/60 inline-flex h-6 max-w-full items-center gap-1 rounded-full border pr-1 pl-2 pointer-coarse:h-9 pointer-coarse:rounded-overlay pointer-coarse:pr-0 pointer-coarse:pl-3"
							data-sort-chip
						>
							<span class="min-w-0 truncate"
								>{k.near === undefined
									? `${pathLabel(catalog, source, k.field, fieldWords)} ${k.dir === 'asc' ? '↑' : '↓'}`
									: sortText(catalog, source, k, fieldWords)}</span
							>
							<button
								type="button"
								class="text-muted-foreground hover:bg-accent active:bg-accent grid size-4 shrink-0 place-items-center rounded-full pointer-coarse:rounded-overlay"
								aria-label={msg(words, 'view.removeSort')}
								onclick={() => view?.setOrder(view.order.filter((_, j) => j !== i))}
								><Glyph name="x" class="size-3" /></button
							>
						</span>
					{/each}
				</div>
			{/if}
			{#if view?.notice}<p role="status" class="text-muted-foreground text-xs" data-view-notice>
					{view.notice}
				</p>{/if}
			{#each runs as r (r.id)}<RunStatus
					{ctx}
					automation={r.automation}
					run={r.id}
					download
				/>{/each}
		{/if}
	</div>
{/if}
