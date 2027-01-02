<!--
@component
The kit's select: a field-like trigger and a searchable option list in a popover, filtered locally or through `on_search`.
@example
<Combobox options={[{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }]} {value} on_change={(v) => (value = v)} />
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** One choice: `label` is shown and searched (with `keywords`); `group` heads a section. */
	export type ComboboxOption<V extends string = string> = {
		value: V;
		label: string;
		/** Fixed trailing information, kept visible beside a long label (e.g. an available balance). */
		suffix?: string;
		description?: string;
		icon?: string;
		group?: string;
		keywords?: string;
		/** Full hover tooltip; defaults to the label. */
		title?: string;
	};
	/** Inline creation option shown at the end of the list with a trailing `+` (Linear tag-creation pattern). */
	export type ComboboxCreateOption = {
		/** Label shown in the option (e.g. the typed text). */
		readonly label: string;
		/** Optional secondary hint shown before the label (e.g. `"Create"`). */
		readonly prefix?: string | undefined;
		/** True while an immediate create request is in flight. */
		readonly busy?: boolean | undefined;
		/** Invoked on click or Enter when highlighted. */
		on_create(): void;
	};
	/**
	 * The kit's only select (no native `<select>` anywhere): a trigger that reads like a field and a searchable list in
	 * a popover. Filters locally, or hands each keystroke to `on_search` (the caller replaces `options`, as `Picker` does).
	 */
	type ComboboxCommonProps<V extends string = string> = {
		/** Optional controlled open state; omit for uncontrolled popover state. */
		open?: boolean;
		/** The choices, in order; with `on_search` the caller replaces them per query. */
		options: readonly ComboboxOption<V>[];
		/** Offer a "none" row that clears the value. */
		clearable?: boolean;
		/** Trailing inline-creation option (rendered with a trailing `+`, navigable by arrow keys & Enter). */
		create_option?: ComboboxCreateOption | null;
		/** Replaces the search box and list inside the open popover (e.g. an inline-creation miniature form). */
		overlay?: Snippet;
		/** The trigger's text with nothing chosen, and its accessible name without `aria-label`. */
		placeholder?: string;
		/** The trigger's text when `value` is not among `options` (a picker's chosen row on another page). */
		display?: string;
		/** Show the search box; defaults to true. Pass `false` to opt out on fixed short selectors. */
		searchable?: boolean;
		/** Placeholder inside the search input. */
		search_placeholder?: string;
		/** Each keystroke's query (and `''` on open) instead of local filtering; the caller supplies matching `options`. */
		on_search?(query: string): void;
		/** Called as the list opens or closes. */
		on_open_change?(open: boolean): void;
		/** Async list status: `'loading'` shows the loading message, `'failed'` shows the failure message. */
		status?: 'idle' | 'loading' | 'failed';
		/** `ghost`: no border, fill or shadow; for a combobox in chrome or a toolbar, not a form. Same size either way. */
		variant?: 'default' | 'ghost';
		/** The trigger's id, for a `<label for>`; an enclosing `Field` or `FieldControl` supplies one. */
		id?: string;
		/** Shows the chosen label without a trigger or copy action; an enclosing readonly form sets it. */
		readonly?: boolean;
		/** The trigger stays, muted and inert; an enclosing disabled form sets it. */
		disabled?: boolean;
		/** Marks the trigger `aria-invalid` (error styling). */
		invalid?: boolean;
		/** Classes on the trigger. */
		class?: string;
		/** The trigger's accessible name; the chosen labels are appended. */
		'aria-label'?: string;
		/** Rendered between the search box and the list (tabs that scope `options`, with `on_search`). */
		header?: Snippet;
		/** Rendered below the scrollable option list. */
		footer?: Snippet;
		/** Rendered inside the trigger, before its chevron: a status the chosen value carries. */
		badge?: Snippet;
		/** The trigger's content, in place of the value and chevron (a workspace chip with its avatar). */
		trigger?: Snippet<[ComboboxOption<V> | null]>;
		/** A row's leading content, in place of `icon` (an avatar); its label and suffix still follow. */
		lead?: Snippet<[ComboboxOption<V>]>;
		/** A row's trailing status or badge content beside its label inside the full-row highlight. */
		trail?: Snippet<[ComboboxOption<V>]>;
		/** A row's leading controls beside its choice (a conversation's Archive and Delete); they never choose the row. */
		actions?: Snippet<[ComboboxOption<V>]>;
		/** A caller's empty state; loading and failed states keep the standard messages. */
		empty?: Snippet;
		/** Handle scope shortcuts before list navigation; preventing default resets the active option. */
		onkeydown?(event: KeyboardEvent): void;
	};
	/** A searchable choice field; `multiple: true` toggles an array of choices while keeping the list open. */
	export type ComboboxProps<
		V extends string = string,
		M extends boolean = false
	> = ComboboxCommonProps<V> & {
		/** `true`: `value` is an array and each pick toggles one choice, the list staying open. */
		multiple?: M;
	} & {
		/** The chosen value (`null` for none), or the chosen values when `multiple`. */
		value: M extends true ? readonly V[] : V | null;
		/** Called with the next value (or values) on each pick or clear. */
		on_change(next: M extends true ? readonly V[] : V | null): void;
	};
</script>

<script lang="ts" generics="V extends string = string, M extends boolean = false">
	import Icon from '../icon/icon-wrapper.svelte';
	import Spinner from '../spinner/spinner.svelte';
	import { tick } from 'svelte';
	import { CONTROL_ICON, CONTROL_SIZE, SELECT_TRIGGER, SELECT_VALUE } from '../../kinds/classes.js';
	import { pickerFrame } from '../../kinds/popover-alignment.svelte.js';
	import * as Popover from '../popover/index.js';
	import { claimFieldControl, cn, coarsePointer, ui_text, use_controls } from '../utils.js';
	import { create_listbox, virtual_list, watch } from '../../behaviors/index.js';

	const GHOST = `${CONTROL_SIZE} flex items-center justify-between whitespace-nowrap rounded-md bg-transparent text-left font-normal outline-none transition-[color,background-color] duration-[var(--motion-fast)] ease-out hover:bg-muted active:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:text-destructive`;

	const props: ComboboxProps<V, M> = $props();
	function isMultiple(p: ComboboxProps<V, M>): p is ComboboxProps<V, M> & ComboboxProps<V, true> {
		return p.multiple === true;
	}
	function isSingle(p: ComboboxProps<V, M>): p is ComboboxProps<V, M> & ComboboxProps<V, false> {
		return p.multiple !== true;
	}
	let {
		open: controlledOpen,
		options,
		value,
		clearable = false,
		create_option = null,
		overlay,
		placeholder,
		display,
		searchable,
		search_placeholder,
		on_search,
		on_open_change,
		status = 'idle',
		variant = 'default',
		id: ownId,
		readonly: ownReadonly,
		disabled: ownDisabled,
		invalid = false,
		class: className,
		'aria-label': ariaLabel,
		header,
		footer,
		badge,
		trigger,
		lead,
		trail,
		actions,
		empty
	} = $derived(props);
	// svelte-ignore state_referenced_locally -- the id is fixed at mount
	const id = ownId ?? claimFieldControl();
	const t = ui_text();
	const controls = use_controls();
	const readonly = $derived(ownReadonly ?? controls.readonly);
	const disabled = $derived(ownDisabled ?? controls.disabled);
	let internalOpen = $state(false);
	const open = $derived(controlledOpen ?? internalOpen);
	let query = $state('');
	const NONE_KEY = '\u0000none';
	const CREATE_KEY = '\u0000create';
	let list = $state<HTMLElement | null>(null),
		search = $state<HTMLInputElement | null>(null),
		triggerEl = $state<HTMLElement | null>(null);
	const current = $derived(options.find((o) => o.value === value));
	const selectedValues = $derived(isMultiple(props) ? props.value : []);
	const selectedLabels = $derived(
		selectedValues.map((v) => options.find((o) => o.value === v)?.label ?? v)
	);
	const selectionText = $derived(selectedLabels.join(', '));
	const multiLabel = $derived(
		selectedLabels.length <= 2
			? selectionText
			: t('selectedCount').replace('{n}', String(selectedLabels.length))
	);
	const withSearch = $derived(searchable ?? true);
	const shown = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (on_search !== undefined || q === '') return options;
		return options.filter((o) =>
			`${o.label} ${o.keywords ?? ''} ${o.value}`.toLowerCase().includes(q)
		);
	});
	// the "none" row is row 0 when offered, and a pick never slides the rows under the pointer: a list of many stays open
	// across picks, so its row is always there; a list of one closes on its pick, so its row is there for a value held as
	// it opened
	type RowItem = ComboboxOption<V> | null | { readonly __create: true };
	const CREATE_ROW: RowItem = { __create: true };
	const isCreateRow = (row: RowItem): row is { readonly __create: true } =>
		row !== null && '__create' in row;
	let opened_held = $state(false);
	const rows = $derived<readonly RowItem[]>([
		...(clearable && (isMultiple(props) || opened_held) ? [null] : []),
		...shown,
		...(create_option != null ? [CREATE_ROW] : [])
	]);
	const rowKey = (row: RowItem) =>
		row === null ? NONE_KEY : isCreateRow(row) ? CREATE_KEY : row.value;
	/** Where the highlight starts as the list opens or filters: a search, or a list of many, whose clear row is always there, on its first option. */
	const firstRow = () =>
		isMultiple(props) || query !== '' ? (rows.find((r) => r !== null) ?? rows[0]) : rows[0];
	/** From a typed search until the person moves the highlight, it stays on the first answer, however late that comes. */
	let on_first = false;
	const lb = create_listbox({
		id: id ?? undefined,
		items: () =>
			rows.map((row) =>
				row === null
					? { value: NONE_KEY, label: t('none') }
					: isCreateRow(row)
						? { value: CREATE_KEY, label: create_option?.label ?? '' }
						: { value: row.value, label: row.label }
			),
		focus: 'virtual',
		filter: false,
		mode: () => (isMultiple(props) ? 'multiple' : 'single'),
		selected: () =>
			isMultiple(props)
				? props.value
				: isSingle(props) && props.value !== null
					? [props.value]
					: [],
		on_activate: (item) => {
			if (item.value === CREATE_KEY) {
				if (create_option && !create_option.busy) create_option.on_create();
				return;
			}
			const row =
				item.value === NONE_KEY
					? null
					: (rows.find(
							(r): r is ComboboxOption<V> => r !== null && !isCreateRow(r) && r.value === item.value
						) ?? null);
			choose(row);
		}
	});
	watch(
		() => [shown, create_option?.label ?? null] as const,
		() => {
			const first = firstRow();
			if (on_first && first !== undefined) lb.highlight(rowKey(first));
		}
	);
	const active = $derived(
		lb.active === undefined
			? 0
			: Math.max(
					0,
					rows.findIndex((r) => rowKey(r) === lb.active)
				)
	);
	const activeOptionId = $derived(open ? lb.active_id : undefined);
	// a group heading is its own list entry, so a long list (every time zone) windows over measured entries
	const entries = $derived(
		rows.flatMap((row, i): ({ head: string; i: number } | { row: RowItem; i: number })[] => {
			const prev = rows[i - 1];
			const group = row !== null && !isCreateRow(row) ? row.group : undefined;
			const prevGroup =
				prev !== undefined && prev !== null && !isCreateRow(prev) ? prev.group : undefined;
			return group !== undefined && group !== prevGroup
				? [
						{ head: group, i },
						{ row, i }
					]
				: [{ row, i }];
		})
	);
	const entryOf = $derived(
		new Map(entries.flatMap((e, k) => ('head' in e ? [] : [[e.i, k] as const])))
	);
	const entryKey = (k: number) => {
		const e = entries[k];
		if (e === undefined) throw new RangeError('The combobox entry is outside its list.');
		return 'head' in e
			? `head:${e.i}`
			: `row:${e.row === null ? NONE_KEY : isCreateRow(e.row) ? CREATE_KEY : e.row.value}`;
	};
	const win = virtual_list({
		count: () => entries.length,
		key: entryKey,
		estimate: 32,
		threshold: 100
	});
	/** Brings row `i` into view: by the window's offsets when windowed (it may not be mounted yet). */
	const reveal = (i: number) =>
		win.on
			? win.reveal(entryOf.get(i) ?? 0)
			: list?.querySelector(`[data-index="${i}"]`)?.scrollIntoView({ block: 'nearest' });

	async function toggle(next: boolean) {
		if (next) opened_held = value !== null;
		internalOpen = next;
		on_open_change?.(next);
		if (!next) return;
		query = '';
		on_first = false;
		on_search?.('');
		const match = rows.find(
			(r): r is ComboboxOption<V> =>
				r !== null &&
				!isCreateRow(r) &&
				(isMultiple(props) ? props.value.includes(r.value) : r.value === props.value)
		);
		const target = match ?? firstRow();
		if (target !== undefined) lb.highlight(rowKey(target));
		await tick();
		// a focused search raises the on-screen keyboard over the short list: touch taps the box to type
		(coarsePointer.current ? list : (search ?? list))?.focus();
		reveal(active);
	}
	function choose(row: ComboboxOption<V> | null) {
		if (isMultiple(props)) {
			props.on_change(
				row === null
					? []
					: props.value.includes(row.value)
						? props.value.filter((v) => v !== row.value)
						: [...props.value, row.value]
			);
		} else if (isSingle(props)) {
			props.on_change(row?.value ?? null);
			void toggle(false);
		}
	}
	function keydown(e: KeyboardEvent) {
		props.onkeydown?.(e);
		if (e.defaultPrevented) {
			const first = firstRow();
			if (first !== undefined) lb.highlight(rowKey(first));
			return;
		}
		// Header and footer controls keep their native keyboard activation.
		if (
			e.target !== search &&
			e.target !== list &&
			!(e.target instanceof Element && e.target.closest('[role="option"]'))
		)
			return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
			on_first = false;
			lb.input_attrs(open).onkeydown(e);
			void tick().then(() => reveal(active));
		} else if (e.key === 'Enter') {
			// the rows still answer the search before this one
			if (on_first && status === 'loading') e.preventDefault();
			else lb.input_attrs(open).onkeydown(e);
		}
	}
</script>

{#if readonly}
	{@const label = isMultiple(props)
		? selectionText
		: (current?.label ?? display ?? (isSingle(props) ? (props.value ?? '') : ''))}
	<span
		{id}
		data-selector-value
		class={cn(SELECT_VALUE, !label && 'text-muted-foreground', className)}
	>
		<span class="line-clamp-3 min-w-0 break-words" title={label || undefined}
			>{label || t('none')}</span
		>
	</span>
{:else}
	<Popover.Root {open} on_open_change={toggle}>
		<Popover.Trigger
			bind:ref={triggerEl}
			{id}
			{disabled}
			role="combobox"
			data-selector-trigger={variant !== 'ghost' || undefined}
			aria-expanded={open}
			aria-controls={open ? lb.id : undefined}
			aria-activedescendant={!withSearch ? activeOptionId : undefined}
			aria-label={props.multiple && selectionText
				? `${ariaLabel ?? placeholder ?? t('select')}: ${selectionText}`
				: ariaLabel}
			title={props.multiple ? selectionText : undefined}
			aria-invalid={invalid ? 'true' : undefined}
			class={cn(
				variant === 'ghost' ? GHOST : cn(SELECT_TRIGGER, 'whitespace-nowrap active:bg-accent/60'),
				className
			)}
		>
			{#if trigger}{@render trigger(current ?? null)}{:else}
				<span
					class={cn(
						'flex min-w-0 flex-1 items-center gap-1.5',
						(props.multiple ? selectedValues.length === 0 : current === undefined) &&
							display === undefined &&
							'text-muted-foreground'
					)}
				>
					{#if current?.icon}<Icon name={current.icon} class={CONTROL_ICON} />{/if}
					<span class="min-w-0 flex-1 truncate"
						>{(props.multiple ? multiLabel || undefined : current?.label) ??
							display ??
							placeholder ??
							t('select')}</span
					>
					{#if !props.multiple && current?.suffix}<span
							class="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
							>{current.suffix}</span
						>{/if}
					{@render badge?.()}
				</span>
				<Icon name="lucide:chevrons-up-down" class="{CONTROL_ICON} selector-chevron" />
			{/if}
		</Popover.Trigger>
		<!-- in an input group the list hangs from the group's frame, as wide as it, not from this picker's part of it -->
		<Popover.Content
			custom_anchor={pickerFrame(triggerEl)}
			align="start"
			same_width
			min_width={overlay !== undefined
				? 280
				: variant === 'ghost'
					? 256
					: lead !== undefined
						? 320
						: 192}
			class="gap-1 overflow-hidden p-1"
			onkeydown={overlay !== undefined ? undefined : keydown}
			on_escape_keydown={() => triggerEl?.focus({ preventScroll: true })}
			on_open_auto_focus={(e: Event) => {
				if (coarsePointer.current) e.preventDefault();
			}}
		>
			{#if overlay !== undefined}
				{@render overlay()}
			{:else}
				{#if withSearch}
					<div class="relative flex items-center border-b">
						<input
							bind:this={search}
							type="search"
							inputmode="search"
							enterkeyhint="search"
							autocomplete="off"
							autocapitalize="none"
							autocorrect="off"
							spellcheck={false}
							role="combobox"
							aria-autocomplete="list"
							aria-expanded={open}
							aria-controls={lb.id}
							aria-activedescendant={activeOptionId}
							class={cn(
								'h-8 w-full min-w-0 rounded-sm bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground',
								query !== '' && 'pe-7'
							)}
							placeholder={search_placeholder ?? t('search')}
							value={query}
							oninput={(e) => {
								query = e.currentTarget.value;
								on_first = true;
								const first = firstRow();
								if (first !== undefined) lb.highlight(rowKey(first));
								on_search?.(query);
							}}
						/>
						{#if query !== ''}
							<button
								type="button"
								tabindex="-1"
								aria-label={t('clear')}
								data-combobox-clear
								class="hit-expand text-muted-foreground hover:text-foreground active:bg-accent absolute end-1 grid size-6 shrink-0 place-items-center rounded-sm transition-colors duration-[var(--motion-fast)] [--hit-target:0px]"
								onclick={() => {
									query = '';
									on_first = true;
									const first = firstRow();
									if (first !== undefined) lb.highlight(rowKey(first));
									on_search?.('');
									search?.focus({ preventScroll: true });
								}}
							>
								<Icon name="lucide:x" class="size-3.5" />
							</button>
						{/if}
					</div>
				{/if}
				{@render header?.()}
				<ul
					bind:this={list}
					id={lb.id}
					class="max-h-64 overflow-x-hidden overflow-y-auto overscroll-contain outline-none"
					role="listbox"
					aria-multiselectable={props.multiple ? true : undefined}
					tabindex="-1"
				>
					{#if win.on}<li
							role="presentation"
							style="height:{win.before}px"
							{@attach win.anchor}
						></li>{/if}
					{#each win.slice(entries) as e, j (entryKey(win.start + j))}
						{@const i = e.i}
						{#if 'head' in e}
							<li
								role="presentation"
								class="truncate px-2 pt-2 pb-1 text-overline text-muted-foreground"
								title={e.head}
								{@attach win.measure(entryKey(win.start + j))}
							>
								{e.head}
							</li>
						{:else if isCreateRow(e.row) && create_option != null}
							{@const opt = lb.option_attrs(CREATE_KEY)}
							<li
								id={opt.id}
								role="option"
								aria-selected="false"
								data-highlighted={opt['data-highlighted']}
								data-index={i}
								data-combobox-create
								class={cn('min-w-0', shown.length > 0 && 'mt-0.5 border-t border-border/60 pt-0.5')}
								{@attach win.measure(entryKey(win.start + j))}
							>
								<button
									type="button"
									tabindex="-1"
									disabled={create_option.busy}
									class={cn(
										'flex h-8 w-full min-w-0 items-center gap-2 overflow-hidden rounded-sm px-2 text-left text-sm disabled:opacity-60',
										i === active && 'bg-accent text-accent-foreground'
									)}
									onmousemove={() => {
										on_first = false;
										lb.highlight(CREATE_KEY);
									}}
									onclick={() => {
										if (!create_option.busy) create_option.on_create();
									}}
								>
									<span class="min-w-0 flex-1 truncate">
										{#if create_option.prefix}<span class="text-muted-foreground"
												>{create_option.prefix}{' '}</span
											>{/if}<span class="font-medium">{create_option.label}</span>
									</span>
									<span
										class="inline-flex size-5 shrink-0 items-center justify-center rounded bg-brand/12 text-brand-text"
										aria-hidden="true"
									>
										{#if create_option.busy}
											<Spinner class="size-3" />
										{:else}
											<Icon name="lucide:plus" class="size-3.5" />
										{/if}
									</span>
								</button>
							</li>
						{:else if !isCreateRow(e.row)}
							{@const row = e.row}
							{@const key = rowKey(row)}
							{@const opt = lb.option_attrs(key)}
							{@const selected =
								row === null
									? false
									: isMultiple(props)
										? props.value.includes(row.value)
										: row.value === props.value}
							{@const optionTitle =
								row === null
									? undefined
									: (row.title ??
										[row.label, row.description, row.suffix].filter(Boolean).join(' · '))}
							<li
								id={opt.id}
								role="option"
								aria-selected={selected}
								data-highlighted={opt['data-highlighted']}
								data-selected={!props.multiple && selected ? 'true' : undefined}
								data-index={i}
								data-value={row?.value ?? ''}
								class={cn(
									'relative min-w-0 rounded-sm',
									actions && row !== null && 'flex items-center px-1',
									i === active
										? 'bg-accent text-accent-foreground'
										: !props.multiple &&
												selected &&
												'bg-sidebar-accent/70 text-sidebar-accent-foreground'
								)}
								onmousemove={() => {
									on_first = false;
									lb.highlight(key);
								}}
								{@attach win.measure(entryKey(win.start + j))}
							>
								{#if actions && row !== null}<span
										class="shrink-0 empty:hidden"
										data-combobox-actions>{@render actions(row)}</span
									>{/if}
								{#if !props.multiple && selected}
									<span
										aria-hidden="true"
										class="pointer-events-none absolute top-1.5 bottom-1.5 left-0.5 w-0.5 rounded-full bg-brand"
									></span>
								{/if}
								<button
									type="button"
									tabindex="-1"
									title={optionTitle}
									class={cn(
										'flex w-full min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-sm text-left text-sm active:bg-accent/80',
										actions && row !== null ? 'px-1.5' : 'px-2',
										row?.description ? 'h-12' : 'h-8'
									)}
									onclick={() => choose(row)}
								>
									{#if row === null}
										<span class="min-w-0 flex-1 truncate text-muted-foreground">{t('none')}</span>
									{:else}
										{#if lead}{@render lead(row)}{:else if row.icon}<Icon
												name={row.icon}
												class="size-4 shrink-0 text-muted-foreground"
											/>{/if}
										<span class="min-w-0 flex-1 overflow-hidden">
											<span
												class={cn(
													'block truncate',
													!props.multiple && selected && 'font-semibold text-brand-text'
												)}>{row.label}</span
											>
											{#if row.description}<span
													class="block truncate text-xs text-muted-foreground"
													>{row.description}</span
												>{/if}
										</span>
										{#if row.suffix}<span
												class="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
												>{row.suffix}</span
											>{/if}
										{#if trail}<span class="flex shrink-0 items-center" data-combobox-trail
												>{@render trail(row)}</span
											>{/if}
										{#if props.multiple}<span
												aria-hidden="true"
												class={cn(
													// its own fill: a box that is only a border vanishes on the highlighted row
													'flex size-4 shrink-0 items-center justify-center rounded border border-input bg-background',
													selected && 'border-primary bg-primary text-primary-foreground'
												)}
												>{#if selected}<Icon name="lucide:check" class="size-3" />{/if}</span
											>{/if}
									{/if}
								</button>
							</li>
						{/if}
					{:else}
						<li
							class={status === 'idle' && empty ? undefined : 'p-2 text-xs text-muted-foreground'}
						>
							{#if status === 'idle' && empty}{@render empty()}{:else}{status === 'loading'
									? t('search')
									: status === 'failed'
										? t('optionsUnavailable')
										: t('noResults')}{/if}
						</li>
					{/each}
					{#if win.after > 0}<li role="presentation" style="height:{win.after}px"></li>{/if}
				</ul>
				{@render footer?.()}
			{/if}
		</Popover.Content>
	</Popover.Root>
{/if}
