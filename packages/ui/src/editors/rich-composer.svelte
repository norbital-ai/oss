<!--
@component
Unified WYSIWYG inline message/comment composer with atomic removable badges (`@mention`, `#ticket`, workspace refs)
and a keyboard-driven floating suggestion menu (`@`, `#`, `/`). Shared by Norbius and Bulletin so both surfaces stay
predictable, stable, and visually consistent with their submitted messages.
-->
<script lang="ts" module>
	import type { CommandTrigger, ComposerChip } from './command-menu.js';

	/** Props for `RichComposer`, the shared WYSIWYG inline chip composer. */
	export type RichComposerProps = {
		/** Current serialized plain-text value (including serialized chips). */
		value: string;
		/** Called whenever the serialized text or live chip list changes. */
		on_change?: ((next: string, chips: readonly ComposerChip[]) => void) | undefined;
		/** Trigger definitions (`@`, `#`, `/`, etc.) that open the floating suggestion menu. */
		triggers?: readonly CommandTrigger[] | undefined;
		/** Reconstructs inline chips when `value` is set externally (e.g. saved draft or input history recall). */
		parse_chips?: ((text: string) => readonly (string | ComposerChip)[]) | undefined;
		/** Placeholder shown while empty. */
		placeholder?: string | undefined;
		/** Disables editing and dims the control. */
		disabled?: boolean | undefined;
		/** Surface chrome: `'boxed'` (standard bordered control) or `'plain'` (chromeless inside a dock/form). */
		variant?: 'boxed' | 'plain' | undefined;
		/** Preferred menu placement (`'top'` keeps footer actions unobstructed; flips automatically near viewport edge). */
		menu_side?: 'top' | 'bottom' | undefined;
		/** Classes for the editable surface. */
		class?: string | undefined;
		/** Accessible name of the composer (`aria-label`). */
		'aria-label'?: string | undefined;
		/** Optional `id` for `<label for>`. */
		id?: string | undefined;
		/** Virtual keyboard action key hint on the editable surface (default `'send'`). */
		enterkeyhint?: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send' | undefined;
		/** Keydown handler invoked after suggestion menu navigation and atomic chip deletion. */
		onkeydown?: ((event: KeyboardEvent) => void) | undefined;
		/** Paste handler invoked before plain-text insertion; call `event.preventDefault()` to handle files. */
		onpaste?: ((event: ClipboardEvent) => void) | undefined;
		/** Bindable editable host element (supports `.focus()`). */
		editor?: HTMLElement | null | undefined;
	};
</script>

<script lang="ts">
	import { Effect, FiberHandle } from 'effect';
	import { tick } from 'svelte';
	import {
		create_dismiss,
		create_floating,
		create_listbox,
		is_composing,
		portal,
		virtual_list,
		watch
	} from '../behaviors/index.js';
	import { attach, fork } from '../effect/index.js';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import { claimFieldControl, cn, coarsePointer, ui_text } from '../primitives/utils.js';
	import { findTrigger, type CommandItem, type Found } from './command-menu.js';
	import { buildChipElement, isComposerChip, serializeComposer } from './rich-composer.js';

	let {
		value = $bindable(''),
		on_change,
		triggers = [],
		parse_chips,
		placeholder = '',
		disabled = false,
		variant = 'boxed',
		menu_side = 'top',
		class: className,
		'aria-label': ariaLabel,
		id = claimFieldControl(),
		enterkeyhint = 'send',
		onkeydown,
		onpaste,
		editor: editorEl = $bindable(null)
	}: RichComposerProps = $props();

	const t = ui_text();

	type MenuPhase =
		| { readonly status: 'loading' }
		| { readonly status: 'ready'; readonly items: readonly CommandItem[] }
		| { readonly status: 'error'; readonly message: string };

	type MenuState =
		| { readonly status: 'closed' }
		| {
				readonly status: 'open';
				readonly found: Found;
				readonly node: Text;
				readonly start: number;
				readonly end: number;
				readonly anchor: DOMRect;
				readonly phase: MenuPhase;
		  };

	let listEl = $state<HTMLUListElement | null>(null);
	let menu = $state.raw<MenuState>({ status: 'closed' });
	let dismissed = $state<{ readonly node: Text; readonly start: number } | null>(null);
	let hasContent = $state(false);
	let lastSynced = '';
	let requestId = 0;

	const open = $derived(menu.status === 'open');
	const items = $derived<readonly CommandItem[]>(
		menu.status === 'open' && menu.phase.status === 'ready' ? menu.phase.items : []
	);

	const lb = create_listbox({
		items: () =>
			items.map((item) => ({ value: item.id, label: item.label, disabled: item.disabled })),
		focus: 'virtual',
		filter: false,
		on_activate: (selected) => {
			const item = items.find((entry) => entry.id === selected.value);
			if (item !== undefined) pick(item);
		}
	});
	const activeIndex = $derived(
		lb.active === undefined ? -1 : items.findIndex((item) => item.id === lb.active)
	);

	const entries = $derived(
		items.flatMap((item, i): ({ head: string; i: number } | { item: CommandItem; i: number })[] =>
			item.group !== undefined && item.group !== items[i - 1]?.group
				? [
						{ head: item.group, i },
						{ item, i }
					]
				: [{ item, i }]
		)
	);
	const entryOf = $derived(
		new Map(entries.flatMap((e, k) => ('head' in e ? [] : [[e.i, k] as const])))
	);
	const entryKey = (k: number) => {
		const e = entries[k];
		if (e === undefined) throw new RangeError('The composer menu entry is outside its list.');
		return 'head' in e ? `head:${e.i}` : `item:${e.item.id}`;
	};
	const win = virtual_list({
		count: () => entries.length,
		key: entryKey,
		estimate: 32,
		threshold: 100
	});

	let request: FiberHandle.FiberHandle | undefined;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			request = yield* FiberHandle.make();
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					request = undefined;
				})
			);
			yield* Effect.never;
		})
	);

	const setCaret = (node: Node, offset: number) => {
		const sel = window.getSelection();
		if (sel === null) return;
		const range = document.createRange();
		range.setStart(node, offset);
		range.collapse(true);
		sel.removeAllRanges();
		sel.addRange(range);
	};

	const setCaretToEnd = (root: HTMLElement) => {
		const sel = window.getSelection();
		if (sel === null) return;
		const range = document.createRange();
		range.selectNodeContents(root);
		range.collapse(false);
		sel.removeAllRanges();
		sel.addRange(range);
	};

	const renderExternalValue = (root: HTMLElement, next: string) => {
		root.replaceChildren();
		if (next === '') {
			hasContent = false;
			return;
		}
		const segments = parse_chips !== undefined ? parse_chips(next) : [next];
		const removeLabel = t('remove');
		for (const seg of segments) {
			if (typeof seg === 'string') {
				if (seg.length > 0) root.append(document.createTextNode(seg));
			} else {
				root.append(buildChipElement(seg, removeLabel));
			}
		}
		hasContent = true;
		if (document.activeElement === root) setCaretToEnd(root);
	};

	const syncFromDom = () => {
		if (editorEl === null) return;
		const serialized = serializeComposer(editorEl);
		lastSynced = serialized.text;
		value = serialized.text;
		hasContent = serialized.hasVisual;
		on_change?.(serialized.text, serialized.chips);
	};

	watch(
		() => [editorEl, value] as const,
		([el, next]) => {
			if (el === null) return;
			if (next === lastSynced && (next === '' ? !hasContent : el.childNodes.length > 0)) return;
			renderExternalValue(el, next);
			lastSynced = next;
			if (next === '') {
				menu = { status: 'closed' };
				dismissed = null;
			}
		}
	);

	watch(
		() => disabled,
		(off) => {
			if (off) menu = { status: 'closed' };
		}
	);

	const anchorRectFor = (node: Text, start: number, end: number): DOMRect => {
		const box = editorEl?.getBoundingClientRect();
		const range = document.createRange();
		range.setStart(node, start);
		range.setEnd(node, end);
		const caret = range.getBoundingClientRect();
		if (box === undefined) return caret;
		// Vertically anchor to the composer frame so the menu sits cleanly above or below without covering draft lines;
		// horizontally track the trigger on wide boxes and align cleanly to the box start on narrow/phone widths.
		const left =
			box.width < 420 || (caret.width === 0 && caret.height === 0)
				? box.left
				: Math.max(box.left, Math.min(caret.left, box.right - 220));
		return new DOMRect(left, box.top, Math.max(1, caret.width), box.height);
	};

	/** Prefix character representing what immediately precedes `node` inside `root` for `start: 'text' | 'line' | 'word'`. */
	const leadingContextFor = (root: HTMLElement, node: Text): string => {
		let cur: Node | null = node;
		while (cur !== null && cur !== root) {
			const prev = cur.previousSibling;
			if (prev !== null) {
				if (
					(prev instanceof HTMLElement &&
						(prev.tagName === 'BR' || prev.tagName === 'DIV' || prev.tagName === 'P')) ||
					(cur instanceof HTMLElement && (cur.tagName === 'DIV' || cur.tagName === 'P'))
				) {
					return '\n';
				}
				return 'x';
			}
			cur = cur.parentNode;
		}
		return '';
	};

	const refreshMenu = () => {
		if (editorEl === null || disabled || triggers.length === 0) {
			menu = { status: 'closed' };
			return;
		}
		const sel = window.getSelection();
		if (
			sel === null ||
			!sel.isCollapsed ||
			sel.anchorNode === null ||
			!editorEl.contains(sel.anchorNode) ||
			!(sel.anchorNode instanceof Text)
		) {
			menu = { status: 'closed' };
			return;
		}
		const node = sel.anchorNode;
		const offset = sel.anchorOffset;
		const prefix = leadingContextFor(editorEl, node);
		const rawFound = findTrigger(prefix + node.data, prefix.length + offset, triggers);
		if (rawFound === null || rawFound.start < prefix.length) {
			dismissed = null;
			menu = { status: 'closed' };
			return;
		}
		const start = rawFound.start - prefix.length;
		const found: Found = { trigger: rawFound.trigger, start, query: rawFound.query };
		if (dismissed !== null && dismissed.node === node && dismissed.start === start) {
			menu = { status: 'closed' };
			return;
		}
		const nextAnchor = anchorRectFor(node, start, offset);
		if (
			menu.status === 'open' &&
			menu.node === node &&
			menu.start === start &&
			menu.found.trigger === found.trigger &&
			menu.found.query === found.query
		) {
			menu = { ...menu, end: offset, found, anchor: nextAnchor };
			return;
		}
		const current = ++requestId;
		menu = {
			status: 'open',
			found,
			node,
			start,
			end: offset,
			anchor: nextAnchor,
			phase: { status: 'loading' }
		};
		const work = found.trigger.items(found.query).pipe(
			Effect.tap((next) =>
				Effect.sync(() => {
					if (
						current === requestId &&
						menu.status === 'open' &&
						menu.found.trigger === found.trigger &&
						menu.found.query === found.query
					) {
						menu = { ...menu, phase: { status: 'ready', items: [...next] } };
						const initial = next.find((item) => !item.disabled && !item.back);
						if (initial !== undefined) lb.highlight(initial.id);
					}
				})
			),
			Effect.catch((error) =>
				Effect.logWarning(error).pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							if (current === requestId && menu.status === 'open') {
								menu = { ...menu, phase: { status: 'error', message: error.message } };
							}
						})
					)
				)
			)
		);
		if (request !== undefined) fork(FiberHandle.run(request, work));
	};

	const pick = (item: CommandItem) => {
		if (item.disabled || editorEl === null || menu.status !== 'open') return;
		const { node, start, end, found } = menu;
		if (!editorEl.contains(node) || node.parentNode === null) {
			menu = { status: 'closed' };
			return;
		}
		const before = node.data.slice(0, start);
		const after = node.data.slice(end);
		const parent = node.parentNode;

		if (item.chip !== undefined) {
			const chipEl = buildChipElement(item.chip, t('remove'));
			const trailing = after.startsWith(' ') || after.startsWith('\u00A0') ? after : ` ${after}`;
			const afterNode = document.createTextNode(trailing);
			if (before.length > 0) parent.insertBefore(document.createTextNode(before), node);
			parent.insertBefore(chipEl, node);
			parent.insertBefore(afterNode, node);
			parent.removeChild(node);
			dismissed = null;
			menu = { status: 'closed' };
			editorEl.focus();
			setCaret(afterNode, 1);
			item.run?.();
			syncFromDom();
			return;
		}

		const insert =
			item.insert ?? (item.run === undefined ? `${found.trigger.char}${item.label} ` : '');
		node.data = before + insert + after;
		const caret = before.length + insert.length;
		dismissed = null;
		menu = { status: 'closed' };
		editorEl.focus();
		setCaret(node, caret);
		item.run?.();
		syncFromDom();
		if (item.keep === true) refreshMenu();
	};

	const explore = (item: CommandItem) => {
		const drill = item.drill;
		if (drill !== undefined) pick({ ...item, chip: undefined, insert: drill.insert, keep: true });
	};

	const removeChip = (chip: HTMLElement) => {
		if (editorEl === null || chip.parentNode === null) return;
		const parent = chip.parentNode;
		const next = chip.nextSibling;
		const prev = chip.previousSibling;
		const index = [...parent.childNodes].indexOf(chip);
		if (
			next instanceof Text &&
			(next.data.startsWith(' ') || next.data.startsWith('\u00A0')) &&
			(prev === null ||
				(prev instanceof Text && (prev.data === '' || /[\s\u00A0]$/.test(prev.data))))
		) {
			next.deleteData(0, 1);
		}
		chip.remove();
		editorEl.focus();
		if (prev instanceof Text && editorEl.contains(prev)) {
			setCaret(prev, prev.data.length);
		} else if (next instanceof Text && editorEl.contains(next)) {
			setCaret(next, 0);
		} else {
			setCaret(parent, Math.min(index, parent.childNodes.length));
		}
		menu = { status: 'closed' };
		syncFromDom();
	};

	const findAdjacentChip = (direction: 'backward' | 'forward'): HTMLElement | null => {
		if (editorEl === null) return null;
		const sel = window.getSelection();
		if (
			sel === null ||
			!sel.isCollapsed ||
			sel.anchorNode === null ||
			!editorEl.contains(sel.anchorNode)
		) {
			return null;
		}
		const { anchorNode, anchorOffset } = sel;
		if (direction === 'backward') {
			if (anchorNode instanceof Text) {
				if (anchorOffset > 0) return null;
				let sib: Node | null = anchorNode.previousSibling;
				while (sib instanceof Text && sib.data === '') sib = sib.previousSibling;
				return isComposerChip(sib) ? sib : null;
			}
			if (anchorNode instanceof Element && anchorOffset > 0) {
				let sib: Node | null = anchorNode.childNodes[anchorOffset - 1] ?? null;
				while (sib instanceof Text && sib.data === '') sib = sib.previousSibling;
				return isComposerChip(sib) ? sib : null;
			}
		} else {
			if (anchorNode instanceof Text) {
				if (anchorOffset < anchorNode.data.length) return null;
				let sib: Node | null = anchorNode.nextSibling;
				while (sib instanceof Text && sib.data === '') sib = sib.nextSibling;
				return isComposerChip(sib) ? sib : null;
			}
			if (anchorNode instanceof Element && anchorOffset < anchorNode.childNodes.length) {
				let sib: Node | null = anchorNode.childNodes[anchorOffset] ?? null;
				while (sib instanceof Text && sib.data === '') sib = sib.nextSibling;
				return isComposerChip(sib) ? sib : null;
			}
		}
		return null;
	};

	const handleKeydown = (event: KeyboardEvent) => {
		if (is_composing(event)) return;
		if (menu.status === 'open') {
			let handled = false;
			if (
				event.key === 'ArrowDown' ||
				event.key === 'ArrowUp' ||
				event.key === 'Home' ||
				event.key === 'End'
			) {
				lb.input_attrs(open).onkeydown(event);
				handled = true;
			} else if (event.key === 'Enter' || event.key === 'Tab' || event.key === 'ArrowRight') {
				const item = items[activeIndex];
				if (event.key === 'ArrowRight' && item?.drill === undefined) {
					// Not a drillable row: let the caret move naturally.
				} else if (menu.phase.status !== 'loading' && items.length === 0) {
					// Nothing to pick: let the owner handle Enter (e.g. submit/send).
				} else {
					if (item !== undefined) {
						if (event.key !== 'Enter' && item.drill !== undefined) explore(item);
						else pick(item);
					}
					handled = true;
				}
			} else if (
				event.key === 'Escape' ||
				((event.key === 'Backspace' || event.key === 'ArrowLeft') &&
					/^\S+\s$/.test(menu.found.query) &&
					items.some((item) => item.back))
			) {
				const back = items.find((item) => item.back);
				if (back !== undefined) pick(back);
				else {
					dismissed = { node: menu.node, start: menu.start };
					menu = { status: 'closed' };
				}
				handled = true;
			}
			if (handled) {
				event.preventDefault();
				event.stopPropagation();
				void tick().then(() =>
					win.on
						? win.reveal(entryOf.get(activeIndex) ?? 0)
						: listEl
								?.querySelector(`[data-index="${activeIndex}"]`)
								?.scrollIntoView({ block: 'nearest' })
				);
				return;
			}
		}

		if (event.key === 'Backspace') {
			const chip = findAdjacentChip('backward');
			if (chip !== null) {
				event.preventDefault();
				removeChip(chip);
				return;
			}
		}
		if (event.key === 'Delete') {
			const chip = findAdjacentChip('forward');
			if (chip !== null) {
				event.preventDefault();
				removeChip(chip);
				return;
			}
		}

		onkeydown?.(event);
	};

	const handlePaste = (event: ClipboardEvent) => {
		onpaste?.(event);
		if (event.defaultPrevented || editorEl === null) return;
		event.preventDefault();
		const plain = event.clipboardData?.getData('text/plain') ?? '';
		if (plain === '') return;
		const sel = window.getSelection();
		if (sel === null || sel.rangeCount === 0) return;
		const range = sel.getRangeAt(0);
		if (!editorEl.contains(range.commonAncestorContainer)) return;
		range.deleteContents();
		const textNode = document.createTextNode(plain);
		range.insertNode(textNode);
		setCaret(textNode, plain.length);
		syncFromDom();
		refreshMenu();
	};

	const handleClick = (event: MouseEvent) => {
		const removeBtn =
			event.target instanceof Element ? event.target.closest('[data-chip-remove]') : null;
		const chip = removeBtn?.closest('[data-composer-chip]');
		if (chip instanceof HTMLElement && editorEl?.contains(chip)) {
			event.preventDefault();
			event.stopPropagation();
			removeChip(chip);
			return;
		}
		queueMicrotask(refreshMenu);
	};

	$effect(() => {
		const el = editorEl;
		if (el === null) return;
		// Attach keydown directly on the editable host so `stopPropagation()` halts bubbling before ancestors see it.
		el.addEventListener('keydown', handleKeydown);
		return () => {
			el.removeEventListener('keydown', handleKeydown);
		};
	});

	const dismiss = create_dismiss({
		open: () => open,
		ignore: () => [editorEl],
		on_dismiss: (reason) => {
			if (reason === 'escape') {
				const back = items.find((item) => item.back);
				if (back !== undefined) {
					pick(back);
					return;
				}
			}
			if (menu.status === 'open') {
				dismissed = { node: menu.node, start: menu.start };
				menu = { status: 'closed' };
			}
		}
	});

	const floating = create_floating({
		open: () => open,
		anchor: () => {
			if (menu.status !== 'open') return null;
			const rect = menu.anchor;
			return { getBoundingClientRect: () => rect };
		},
		side: () => menu_side,
		align: 'start',
		side_offset: 6,
		padding: 8,
		flip: true,
		escape: false,
		outside: false
	});
</script>

<div class="relative w-full min-w-0" {@attach lifetime}>
	{#if !hasContent && placeholder !== ''}
		<span
			class={cn(
				'pointer-events-none absolute truncate text-sm text-muted-foreground select-none',
				variant === 'boxed' ? 'top-2 right-3 left-3' : 'top-1.5 right-0 left-0'
			)}
			aria-hidden="true"
		>
			{placeholder}
		</span>
	{/if}
	<!-- svelte-ignore a11y_interactive_supports_focus -->
	<div
		bind:this={editorEl}
		{id}
		contenteditable={disabled ? 'false' : 'true'}
		role="textbox"
		aria-multiline="true"
		aria-label={ariaLabel}
		aria-placeholder={placeholder || undefined}
		aria-disabled={disabled || undefined}
		aria-controls={open ? lb.id : undefined}
		data-rich-composer
		data-value={value}
		{enterkeyhint}
		spellcheck="true"
		class={cn(
			'w-full overflow-y-auto text-sm leading-relaxed break-words whitespace-pre-wrap text-foreground outline-hidden',
			variant === 'boxed'
				? 'min-h-[3.75rem] max-h-48 rounded-control border border-border-control bg-surface-input px-3 py-2 shadow-control transition-[color,border-color,box-shadow] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 pointer-coarse:rounded-touch'
				: 'min-h-10 max-h-[min(22dvh,10rem)] bg-transparent px-0 py-1.5',
			disabled && 'cursor-not-allowed opacity-50',
			className
		)}
		oninput={() => {
			syncFromDom();
			refreshMenu();
		}}
		onkeyup={(event) => {
			if (
				event.key === 'ArrowLeft' ||
				event.key === 'ArrowRight' ||
				event.key === 'Home' ||
				event.key === 'End'
			) {
				refreshMenu();
			}
		}}
		onclick={handleClick}
		onpointerdown={(event) => {
			const removeBtn =
				event.target instanceof Element ? event.target.closest('[data-chip-remove]') : null;
			if (removeBtn !== null) event.preventDefault();
		}}
		onpaste={handlePaste}
	></div>
</div>

{#if menu.status === 'open'}
	<div {@attach portal()} class="contents">
		<div
			{@attach floating.content}
			{@attach dismiss.surface}
			style={floating.style}
			class="z-50 w-80 max-w-[calc(100vw-2rem)] rounded-control border border-border bg-popover p-1 text-popover-foreground shadow-deep"
			data-command-menu={menu.found.trigger.char}
		>
			<ul bind:this={listEl} id={lb.id} role="listbox" class="max-h-72 overflow-auto">
				{#if menu.phase.status === 'loading'}
					<li role="status" class="px-2 py-2 text-sm text-muted-foreground">
						{t('searching')}
					</li>
				{:else if menu.phase.status === 'error'}
					<li role="alert" class="px-2 py-2 text-sm text-destructive">
						{menu.phase.message}
					</li>
				{:else if items.length === 0}
					<li role="status" class="px-2 py-2 text-sm text-muted-foreground">
						{t('noResults')}
					</li>
				{/if}
				{#if win.on}
					<li role="presentation" style="height:{win.before}px" {@attach win.anchor}></li>
				{/if}
				{#each win.slice(entries) as e, j (entryKey(win.start + j))}
					{@const i = e.i}
					{#if 'head' in e}
						<li
							role="presentation"
							class="px-2 pt-2 pb-1 text-overline font-medium text-muted-foreground select-none"
							{@attach win.measure(entryKey(win.start + j))}
						>
							{e.head}
						</li>
					{:else}
						{@const item = e.item}
						{@const opt = lb.option_attrs(item.id)}
						<li
							id={opt.id}
							role="option"
							aria-selected={i === activeIndex && !item.disabled}
							aria-disabled={item.disabled || undefined}
							data-highlighted={opt['data-highlighted']}
							data-index={i}
							data-item={item.id}
							class={cn('relative', item.depth && 'ml-3 border-l border-border pl-2')}
							{@attach win.measure(entryKey(win.start + j))}
						>
							<button
								type="button"
								disabled={item.disabled}
								aria-expanded={item.back ? true : undefined}
								tabindex="-1"
								class={cn(
									'flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm disabled:cursor-default disabled:opacity-60',
									item.drill && 'pr-9',
									i === activeIndex && !item.disabled && 'bg-accent text-accent-foreground'
								)}
								onpointerdown={(e) => e.preventDefault()}
								onpointermove={() => {
									if (!item.disabled) lb.highlight(item.id);
								}}
								onclick={() => pick(item)}
							>
								{#if item.icon}
									<Icon name={item.icon} class="size-4 shrink-0 text-muted-foreground" />
								{/if}
								<span class="min-w-0 flex-1">
									<span class="block truncate font-medium">{item.label}</span>
									{#if item.description}
										<span class="block truncate text-xs text-muted-foreground">
											{item.description}
										</span>
									{/if}
								</span>
								{#if item.back}
									<Icon
										name="lucide:chevron-down"
										class="size-3.5 shrink-0 text-muted-foreground"
									/>
								{:else if item.keep && !item.drill}
									<Icon
										name="lucide:chevron-right"
										class="size-3.5 shrink-0 text-muted-foreground"
									/>
								{/if}
							</button>
							{#if item.drill}
								<button
									type="button"
									tabindex="-1"
									aria-label={item.drill.label}
									title={item.drill.label}
									class="absolute inset-y-0 right-0 grid w-8 cursor-pointer place-items-center rounded-sm text-muted-foreground hover:bg-accent"
									onpointerdown={(e) => e.preventDefault()}
									onclick={() => explore(item)}
								>
									<Icon name="lucide:chevron-right" class="size-3.5" />
								</button>
							{/if}
						</li>
					{/if}
				{/each}
				{#if win.after > 0}
					<li role="presentation" style="height:{win.after}px"></li>
				{/if}
			</ul>
			{#if !coarsePointer.current && items.some((item) => item.drill || item.back)}
				<div
					class="mt-1 flex gap-3 border-t border-border/60 px-2 pt-2 pb-1 text-xs text-muted-foreground"
				>
					<span><kbd>Enter</kbd> {t('selectItem')}</span>
					{#if items[activeIndex]?.drill}
						<span><kbd>Tab</kbd> {t('explore')}</span>
					{/if}
					{#if items.some((item) => item.back)}
						<span class="ml-auto"><kbd>Esc</kbd> {t('back')}</span>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/if}
