<!--
@component
A keyboard-driven menu at a textarea's caret, opened by trigger characters (`/` commands, `@` mentions); a pick rewrites the text.
-->
<script lang="ts" module>
	import type { CommandTrigger } from './command-menu.js';

	/**
	 * A filtered, keyboard-driven list anchored at a textarea's caret, opened by trigger characters (`/` commands, `@`
	 * mentions). It listens on the textarea it is given, so any textarea gets it: ↑/↓ move, Enter or Tab picks, Esc
	 * closes; the pick rewrites the text and dispatches `input`, so `bind:value` follows.
	 */
	export type CommandMenuProps = {
		/** The textarea whose caret and keystrokes drive the command menu. */
		textarea: HTMLTextAreaElement | null;
		/** Trigger definitions (for example `/` commands or `@` mentions) that open and populate the menu. */
		triggers: readonly CommandTrigger[];
	};
</script>

<script lang="ts">
	import { Effect, FiberHandle } from 'effect';
	import { attach, fork } from '../effect/index.js';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import { tick } from 'svelte';
	import {
		create_dismiss,
		create_floating,
		create_listbox,
		portal,
		virtual_list
	} from '../behaviors/index.js';
	import { cn, ui_text } from '../primitives/utils.js';
	import {
		applyItem,
		caretRect,
		findTrigger,
		type CommandItem,
		type Found
	} from './command-menu.js';

	let { textarea, triggers }: CommandMenuProps = $props();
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
				readonly anchor: DOMRect;
				readonly phase: MenuPhase;
		  };

	// raw: the trigger is compared by identity
	let menu = $state.raw<MenuState>({ status: 'closed' });
	let list = $state<HTMLElement | null>(null);
	let request_id = 0;
	/** Esc closes the menu for this trigger until the writer types a new one. */
	let dismissed = -1;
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
	const active = $derived(
		lb.active === undefined ? -1 : items.findIndex((item) => item.id === lb.active)
	);
	// a group heading is its own entry, so a long list windows over measured entries (as `Combobox`)
	const entries = $derived(
		items.flatMap((item, i): ({ head: string; i: number } | { item: CommandItem; i: number })[] =>
			item.group !== undefined && item.group !== items[i - 1]?.group
				? [{ head: item.group, i }, { item, i }]
				: [{ item, i }]
		)
	);
	const entryOf = $derived(
		new Map(entries.flatMap((e, k) => ('head' in e ? [] : [[e.i, k] as const])))
	);
	const entryKey = (k: number) => {
		const e = entries[k];
		if (e === undefined) throw new RangeError('The command menu entry is outside its list.');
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
	function refresh() {
		const ta = textarea;
		const f =
			ta === null || ta.selectionStart !== ta.selectionEnd
				? null
				: findTrigger(ta.value, ta.selectionStart, triggers);
		if (f === null || f.start === dismissed) {
			menu = { status: 'closed' };
			if (f === null) dismissed = -1;
			return;
		}
		if (ta === null) return;
		const nextAnchor = caretRect(ta, f.start);
		if (
			menu.status === 'open' &&
			menu.found.trigger === f.trigger &&
			menu.found.query === f.query &&
			menu.found.start === f.start
		) {
			menu = { ...menu, found: f, anchor: nextAnchor };
			return;
		}
		const current = ++request_id;
		menu = { status: 'open', found: f, anchor: nextAnchor, phase: { status: 'loading' } };
		const work = f.trigger.items(f.query).pipe(
			Effect.tap((next) =>
				Effect.sync(() => {
					if (
						current === request_id &&
						menu.status === 'open' &&
						menu.found.trigger === f.trigger &&
						menu.found.query === f.query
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
							if (current === request_id && menu.status === 'open') {
								menu = { ...menu, phase: { status: 'error', message: error.message } };
							}
						})
					)
				)
			)
		);
		if (request !== undefined) fork(FiberHandle.run(request, work));
	}
	function pick(item: CommandItem) {
		if (item.disabled) return;
		const ta = textarea;
		if (ta === null || menu.status !== 'open') return;
		const r = applyItem(ta.value, menu.found, ta.selectionStart, item);
		ta.value = r.text;
		ta.setSelectionRange(r.caret, r.caret);
		ta.dispatchEvent(new Event('input', { bubbles: true }));
		ta.focus();
		item.run?.();
		menu = { status: 'closed' };
		refresh();
	}
	function explore(item: CommandItem) {
		const drill = item.drill;
		if (drill !== undefined) pick({ ...item, insert: drill.insert, keep: true });
	}
	function keydown(e: KeyboardEvent) {
		if (menu.status !== 'open' || e.isComposing) return;
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
			lb.input_attrs(open).onkeydown(e);
		} else if (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowRight') {
			const item = items[active];
			if (e.key === 'ArrowRight' && item?.drill === undefined) return;
			// nothing to pick: the key is the owner's own
			if (menu.phase.status !== 'loading' && items.length === 0) return;
			if (item !== undefined) {
				if (e.key !== 'Enter' && item.drill !== undefined) explore(item);
				else pick(item);
			}
		} else if (
			e.key === 'Escape' ||
			((e.key === 'Backspace' || e.key === 'ArrowLeft') &&
				/^\S+\s$/.test(menu.found.query) &&
				items.some((item) => item.back))
		) {
			const back = items.find((item) => item.back);
			if (back) pick(back);
			else {
				dismissed = menu.found.start;
				menu = { status: 'closed' };
			}
		} else return;
		// the owner's own Enter (send, submit) must not also fire
		e.preventDefault();
		e.stopPropagation();
		void tick().then(() =>
			win.on
				? win.reveal(entryOf.get(active) ?? 0)
				: list?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
		);
	}
	$effect(() => {
		const ta = textarea;
		if (ta === null) return;
		const events = ['input', 'click', 'keyup'] as const;
		const later = () => queueMicrotask(refresh);
		ta.addEventListener('keydown', keydown);
		for (const name of events) ta.addEventListener(name, later);
		return () => {
			ta.removeEventListener('keydown', keydown);
			for (const name of events) ta.removeEventListener(name, later);
		};
	});
	const dismiss = create_dismiss({
		open: () => open,
		ignore: () => [textarea],
		on_dismiss: (reason) => {
			if (reason === 'escape') {
				const back = items.find((item) => item.back);
				if (back) {
					pick(back);
					return;
				}
			}
			if (menu.status === 'open') {
				dismissed = menu.found.start;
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
		side: 'bottom',
		align: 'start',
		side_offset: 4,
		padding: 8,
		flip: true,
		escape: false,
		outside: false
	});
</script>

<div class="contents" {@attach lifetime}>
	{#if menu.status === 'open'}
		<div {@attach portal()} class="contents">
			<div
				{@attach floating.content}
				{@attach dismiss.surface}
				style={floating.style}
				class="z-50 w-80 max-w-[calc(100vw-2rem)] rounded-control border bg-popover p-1 text-popover-foreground shadow-deep"
				data-command-menu={menu.found.trigger.char}
			>
					<ul bind:this={list} id={lb.id} role="listbox" class="max-h-72 overflow-auto">
						{#if menu.phase.status === 'loading'}<li role="status" class="px-2 py-2 text-sm text-muted-foreground">
								{t('searching')}
							</li>{:else if menu.phase.status === 'error'}<li
								role="alert"
								class="px-2 py-2 text-sm text-destructive"
							>
								{menu.phase.message}
							</li>{:else if items.length === 0}<li
								role="status"
								class="px-2 py-2 text-sm text-muted-foreground"
							>
								{t('noResults')}
							</li>{/if}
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
									class="px-2 pt-2 pb-1 text-overline text-muted-foreground"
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
									aria-selected={i === active && !item.disabled}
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
											'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm',
											item.drill && 'pr-9',
											i === active && !item.disabled && 'bg-accent text-accent-foreground'
										)}
										onmousedown={(e) => e.preventDefault()}
										onmousemove={() => {
											if (!item.disabled) lb.highlight(item.id);
										}}
										onclick={() => pick(item)}
									>
										{#if item.icon}<Icon
												name={item.icon}
												class="size-4 shrink-0 text-muted-foreground"
											/>{/if}
										<span class="min-w-0 flex-1">
											<span class="block truncate">{item.label}</span>
											{#if item.description}<span class="block text-xs text-muted-foreground"
													>{item.description}</span
												>{/if}
										</span>
										{#if item.back}<Icon
												name="lucide:chevron-down"
												class="size-3.5 shrink-0 text-muted-foreground"
											/>{:else if item.keep && !item.drill}<Icon
												name="lucide:chevron-right"
												class="size-3.5 shrink-0 text-muted-foreground"
											/>{/if}
									</button>
									{#if item.drill}<button
											type="button"
											tabindex="-1"
											aria-label={item.drill.label}
											title={item.drill.label}
											class="absolute inset-y-0 right-0 grid w-8 place-items-center rounded-sm text-muted-foreground hover:bg-accent"
											onmousedown={(e) => e.preventDefault()}
											onclick={() => explore(item)}
											><Icon name="lucide:chevron-right" class="size-3.5" /></button
										>{/if}
								</li>
							{/if}
						{/each}
						{#if win.after > 0}<li role="presentation" style="height:{win.after}px"></li>{/if}
					</ul>
					{#if items.some((item) => item.drill || item.back)}<div
							class="mt-1 flex gap-3 border-t px-2 pt-2 pb-1 text-xs text-muted-foreground"
						>
							<span><kbd>Enter</kbd> {t('selectItem')}</span>{#if items[active]?.drill}<span
									><kbd>Tab</kbd> {t('explore')}</span
								>{/if}{#if items.some((item) => item.back)}<span class="ml-auto"
									><kbd>Esc</kbd> {t('back')}</span
								>{/if}
						</div>{/if}
			</div>
		</div>
	{/if}
</div>
