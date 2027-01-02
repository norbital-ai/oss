<!--
@component
One titled section of a form or record body: a heading row (title, an optional ⓘ hint, a mark, actions) over its content.
A titled section collapses from its heading; the body is hidden, never unmounted, so every field in it still saves.
Closed, the heading shows `summary` so nothing important is out of sight. The viewer's open state is remembered per
model and section; a section holding a field with an error, or one an open request changed, opens itself.
A section groups at least two controls, or one large control (a structure, a list of objects, a map, code, long text
or a custom datatype's editor: a field that spans its row): content that is a single other field folds the section away, and that field joins the flow
under its own label. A large field alone keeps the section, and does not repeat the section's title as its own heading.
A closed section is its heading alone, with a chevron in place of its icon. Open, `size` says how it takes height in a bounded column (a record body, a
`Stack` in a sheet): `content` (the default) is always its whole content, and the column scrolls when they do not
fit; `fill` (a table, a long list) shares the height left, scrolling inside itself, never below `min_height` (default
its content or 16rem, whichever is less). Nothing scrolls sideways.
@example
<Section name="basis" title="Evidence basis" icon="lucide:list-checks" size="fill"><Table of="evidence" /></Section>
-->
<script lang="ts" module>
	import { getContext, setContext, type Snippet } from 'svelte';
	import type { FormState } from './form-state.svelte.js';
	import type { Row } from '../model/types.js';
	import { SvelteSet } from 'svelte/reactivity';

	/** The props of `Section`. */
	export type SectionProps = {
		/** The heading. Without one the section is plain content, always open. */
		title?: string;
		/** An Iconify id shown before the title. */
		icon?: string;
		/** What the section decides, behind an info icon beside the title. */
		hint?: string;
		/** The stable key the open state is remembered under (default `title`, which changes with the locale). */
		name?: string;
		/** No rule above: the first section of a body. */
		first?: boolean;
		/** Default true for a titled section. */
		collapsible?: boolean;
		/** Open until the viewer chooses otherwise. Default true: a secondary section passes `false`. */
		default_open?: boolean;
		/** Shown beside the title while collapsed ("3 files", "Not set"). */
		summary?: string | Snippet;
		/** What is wrong with its content: an icon with the count on the title row. */
		problems?: readonly string[];
		/** A mark on the title row — a state badge, never a control. */
		trailing?: Snippet;
		/** Controls that act on the section, at the end of the title row, with the enclosing form's draft. */
		actions?: Snippet<[FormState | undefined]>;
		/** `content` (default): its whole content; `fill`: shares the column's height left and scrolls inside itself. */
		size?: 'content' | 'fill';
		/** A `fill` section's floor (a CSS length; default its content or 16rem, whichever is less). */
		min_height?: string;
		/** The section's content: its fields or a view. */
		children: Snippet;
	};
	/**
	 * A declared section of a generated record view or form (`RecordShell`/`Form` `sections`): its fields, in order. Its
	 * title and summary arrive translated; `summary` may read the row shown (the draft while editing).
	 */
	export type RecordSection<R = Row> = {
		/** The stable key the open state is remembered under. */
		name: string;
		/** The heading; without one the fields render untitled. */
		title?: string;
		/** An Iconify id before the title. */
		icon?: string;
		/** One sentence behind an info icon beside the title. */
		hint?: string;
		/** The fields it holds, in order; a field listed by an earlier section stays there. */
		fields: readonly string[];
		/** Open until the viewer chooses otherwise. Default true. */
		default_open?: boolean;
		/** Shown beside the title while collapsed; a function reads the row shown, a draft while editing: a field may be missing. */
		summary?: string | { of(row: Partial<R>): string }['of'];
	};
	/** `names` grouped by `sections` in each section's order; standalone scalar fields and unassigned names lead together. */
	export function groupSections(
		sections: readonly RecordSection[],
		names: readonly string[],
		isWide: (name: string) => boolean
	): { section?: RecordSection; names: string[] }[] {
		const known = new Set(names);
		const listed = new Set<string>();
		const overview: string[] = [];
		const groups: { section?: RecordSection; names: string[] }[] = [];
		for (const section of sections) {
			const fields = section.fields.filter((f) => known.has(f) && !listed.has(f) && listed.add(f));
			const [first] = fields;
			if (first === undefined) continue;
			// A single scalar loses its heading in Section. Keep these together, even after permissions change.
			if (fields.length === 1 && !isWide(first)) overview.push(first);
			else groups.push({ section, names: fields });
		}
		for (const name of known) if (!listed.has(name)) overview.push(name);
		if (overview.length) groups.unshift({ names: overview });
		return groups;
	}
	const SECTION = Symbol.for('norbital.ui.section');
	const SECTION_TITLE = Symbol.for('norbital.ui.section.title');
	export type SectionHeadingContext = {
		readonly title: string | undefined;
		readonly sole: boolean;
		/** `marks`: what the heading shows for the control while it is the control's label (unsaved, an error). */
		readonly register: (id: string, marks?: () => Snippet | undefined) => () => void;
	};
	/** The enclosing section's heading and direct field-control count, so a sole matching field does not repeat the section's title. */
	export const useSectionHeading = () =>
		getContext<SectionHeadingContext | undefined>(SECTION_TITLE);
	/** The enclosing section's shown title: a lone structured field under it does not repeat it as its own heading. */
	export const useSectionTitle = () => useSectionHeading()?.title;
	/** Clears the enclosing section heading context for nested structured fields that own their own labels. */
	export const clearSectionHeading = () => {
		setContext(SECTION_TITLE, undefined);
	};
	/**
	 * A section groups at least two controls, or one large control (`data-field-large`, a field spanning its row): its content is a
	 * single other field, through single-child wrappers, it folds away and the field joins the flow under its own label.
	 */
	function loneSmallField(content: HTMLElement): boolean {
		const fields = [...content.querySelectorAll<HTMLElement>('[data-field]')].filter(
			(field) => field.parentElement?.closest('[data-field]') == null
		);
		const [only] = fields;
		if (fields.length !== 1 || only === undefined || only.hasAttribute('data-field-large'))
			return false;
		let at: HTMLElement = only;
		while (at.parentElement !== content) {
			const parent = at.parentElement;
			if (parent === null || parent.children.length !== 1) return false;
			at = parent;
		}
		return content.children.length === 1;
	}
	/** A `Field` names itself to its section, so an error on it, or a change asked of it, opens the section. */
	export const claimSectionField = (name: string) =>
		getContext<SvelteSet<string> | undefined>(SECTION)?.add(name);
</script>

<script lang="ts">
	import { bind_findable, create_disclosure, PersistedState } from '../behaviors/index.js';
	import { DISCLOSURE_DURATION, DISCLOSURE_EASING } from '../behaviors/motion.js';
	import { contentMotion } from './content-motion.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import { flushSync, onDestroy, untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { cn, ui_text, use_controls } from '../primitives/utils.js';
	import { use_model_key } from '../model/context.js';
	import { use_form } from './form-state.svelte.js';
	import { use_held_changes } from '../approval/changed.svelte.js';
	import ProblemMark from './problem-mark.svelte';

	let {
		title,
		icon,
		hint,
		name,
		first = false,
		collapsible = true,
		default_open = true,
		summary,
		problems = [],
		trailing,
		actions,
		size = 'content',
		min_height,
		children
	}: SectionProps = $props();
	const id = $props.id();
	const t = ui_text();
	const form = use_form();
	const controls = use_controls();
	const editing = $derived(
		form !== undefined && !controls.readonly && (form.mode === 'edit' || form.mode === 'create')
	);
	const fields = setContext(SECTION, new SvelteSet<string>());
	// a lone small field: no heading, no rule, never collapsed (measured from the rendered content, before it paints)
	let content = $state<HTMLElement | null>(null),
		lone = $state(false);
	$effect(() => {
		const node = content;
		if (node === null || title === undefined) return void (lone = false);
		const check = () => (lone = loneSmallField(node));
		check();
		const observer = new MutationObserver(check);
		observer.observe(node, { childList: true, subtree: true });
		return () => observer.disconnect();
	});
	const sectionControls = new SvelteMap<string, (() => Snippet | undefined) | undefined>();
	const soleMarks = $derived(
		sectionControls.size === 1 ? [...sectionControls.values()][0]?.() : undefined
	);
	setContext<SectionHeadingContext>(SECTION_TITLE, {
		get title() {
			return lone ? undefined : title;
		},
		get sole() {
			return sectionControls.size === 1;
		},
		register(controlId, marks) {
			sectionControls.set(controlId, marks);
			return () => {
				sectionControls.delete(controlId);
			};
		}
	});
	const titled = $derived(title !== undefined && !lone);
	const resolvedIcon = $derived(icon ?? 'lucide:layout-list');
	const canCollapse = $derived(titled && collapsible);
	const sectionModelKey = use_model_key() ?? '';
	const persistedOpen = new PersistedState<boolean>(
		() => `norbital.section:${sectionModelKey}:${name ?? title ?? ''}`,
		untrack(() => default_open),
		{
			serializer: {
				serialize: (v) => (v ? '1' : '0'),
				deserialize: (raw) => raw === '1'
			}
		}
	);
	const invalid = $derived(
		form !== undefined &&
			[...form.errors.keys()].some((k) => fields.has(k) || fields.has(k.split('.')[0] ?? k))
	);
	const held = use_held_changes();
	const asked = $derived.by(() => {
		const target = form?.spec.target;
		if (form === undefined || target?.of !== 'model' || target.id === undefined) return false;
		const { model, id } = target;
		return [...fields].some((name) => held?.was(model, id, name, form.row) !== undefined);
	});
	const shown = $derived(!canCollapse || persistedOpen.current || invalid || asked);
	let body = $state<HTMLElement | null>(null);
	// the natural height an open `fill` section shrinks no further than (with the default floor)
	let headingHeight = $state(0),
		contentHeight = $state(0);
	const fill = $derived(size === 'fill' && shown);
	const floor = $derived(
		min_height ?? `min(${headingHeight + contentHeight + (titled ? 16 : 0)}px, 16rem)`
	);
	/** Active disclosure height motion: `aria-expanded` follows the click, `hidden` the motion's end. */
	type MotionState =
		| { readonly phase: 'settled' }
		| { readonly phase: 'opening'; readonly cancel: () => void }
		| { readonly phase: 'closing'; readonly cancel: () => void };
	let motionState = $state<MotionState>({ phase: 'settled' });
	const cancelMotion = () => {
		if (motionState.phase !== 'settled') {
			const cancel = motionState.cancel;
			motionState = { phase: 'settled' };
			cancel();
		}
	};
	onDestroy(cancelMotion);
	const moving = (target: HTMLElement | null): target is HTMLElement =>
		target != null &&
		!target.hidden &&
		!document.hidden &&
		typeof target.animate === 'function' &&
		!window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	/** The body's height and opacity from one end to the other; a paused timeline ends on time regardless. */
	function startSlide(target: HTMLElement, phase: 'opening' | 'closing') {
		cancelMotion();
		const opening = phase === 'opening';
		// closing starts from the height shown, which a bounded column may hold below the content's
		const full = opening ? target.scrollHeight : target.offsetHeight;
		// the body's own resize motion (`contentMotion`) sits out the toggle: two height animations fight
		target.dataset['moving'] = '';
		target.dataset['disclosureMoving'] = '';
		const ends = [
			{ height: '0px', opacity: 0, overflow: 'clip' },
			{ height: `${full}px`, opacity: 1, overflow: 'clip' }
		];
		const animation = target.animate(opening ? ends : [...ends].reverse(), {
			duration: DISCLOSURE_DURATION,
			easing: DISCLOSURE_EASING
		});
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			delete target.dataset['moving'];
			delete target.dataset['disclosureMoving'];
			animation.cancel();
			if (motionState.phase === phase && motionState.cancel === finish) {
				motionState = { phase: 'settled' };
			}
		};
		motionState = { phase, cancel: finish };
		void animation.finished.then(finish, finish);
		timer = setTimeout(finish, 220);
	}
	function setSectionOpen(opening: boolean) {
		cancelMotion();
		persistedOpen.current = opening;
		if (opening) {
			// shown and animated in the same frame: the body never paints at full height before growing
			flushSync();
			if (moving(body)) startSlide(body, 'opening');
		} else if (moving(body)) {
			startSlide(body, 'closing');
		}
	}
	const disclosure = create_disclosure({
		id,
		open: () => shown,
		disabled: () => !canCollapse,
		on_open_change: setSectionOpen
	});
	const findable = bind_findable({
		open: () => shown || motionState.phase === 'closing',
		findable: () => canCollapse,
		on_reveal: () => {
			cancelMotion();
			persistedOpen.current = true;
		}
	});
</script>

<!-- in a bounded column: closed or `content`, its own height; open `fill`, the height left, down to `floor` -->
<section
	class={cn(
		'flex min-w-0 flex-col',
		fill ? 'min-h-0 flex-[1_1_0%]' : 'flex-none',
		!first && !lone && 'border-t pt-1 sm:pt-3',
		// as much space above the line to the next section as below it, whatever the section ends with
		'not-last:pb-2 sm:not-last:pb-3'
	)}
	style:min-height={fill ? floor : undefined}
	data-section={name ?? title}
	data-open={shown}
>
	{#if titled}
		<div
			class="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5"
			bind:clientHeight={headingHeight}
		>
			<h3 class="min-w-0 flex-1 text-sm font-semibold">
				{#if canCollapse}
					<button
						{...disclosure.trigger_attrs()}
						id={`${id}-trigger`}
						class="group/section max-sm:min-h-9 flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<span
							class="border-border bg-muted/40 text-muted-foreground grid size-5 shrink-0 place-items-center rounded-sm border"
							data-section-icon
						>
							<Icon
								icon={resolvedIcon}
								class={cn(
									'size-3 group-hover/section:hidden [@media(hover:none)]:hidden',
									!shown && 'hidden'
								)}
								aria-hidden="true"
							/>
							<Icon
								icon="lucide:chevron-right"
								class={cn(
									'size-3.5 transition-transform duration-[180ms] ease-[cubic-bezier(0.45,0,0.55,1)] motion-reduce:transition-none',
									// closed, it stands in the icon's place: a closed section never reads as an empty one
									shown && 'hidden rotate-90 group-hover/section:block [@media(hover:none)]:block'
								)}
								aria-hidden="true"
							/>
						</span>
						<span class="truncate">{title}</span>
						{#if !shown && summary !== undefined}
							<span class="text-meta truncate font-normal" data-section-summary>
								{#if typeof summary === 'string'}{summary}{:else}{@render summary()}{/if}
							</span>
						{/if}
					</button>
				{:else}
					<span class="flex min-w-0 items-center gap-1.5">
						<span
							class="border-border bg-muted/40 text-muted-foreground grid size-5 shrink-0 place-items-center rounded-sm border"
							data-section-icon
						>
							<Icon icon={resolvedIcon} class="size-3" aria-hidden="true" />
						</span>
						<span class="truncate">{title}</span>
					</span>
				{/if}
			</h3>
			{#if hint}
				<Tooltip
					side="bottom"
					align="start"
					side_offset={6}
					content_class="max-w-96 border bg-popover text-popover-foreground"
				>
					{#snippet trigger({ props })}
						<button
							{...props}
							type="button"
							aria-label={hint}
							class="hit-expand grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						>
							<Icon icon="lucide:info" class="size-3" aria-hidden="true" />
						</button>
					{/snippet}
					{#snippet content()}<p class="text-left text-xs text-muted-foreground">
							{hint}
						</p>{/snippet}
				</Tooltip>
			{/if}
			{@render soleMarks?.()}
			{#if problems.length > 0}
				<!-- no taller than the heading, so it comes and goes without moving anything -->
				<span class="relative -my-1.5 flex shrink-0">
					<ProblemMark
						problems={problems.map((text) => ({ text }))}
						summary={`${t('problems')}: ${problems.length}`}
					/>
					<span class="sr-only" role="alert">{problems.join(' ')}</span>
				</span>
			{/if}
			{@render trailing?.()}
			{#if actions}<span class="flex max-w-full shrink-0 flex-wrap items-center gap-2">
					{@render actions(form)}
				</span>{/if}
		</div>
	{/if}
	<!-- hidden, never unmounted: a collapsed field still belongs to the form's draft and its save -->
	<!-- Align section body content directly with the section title label (size-5 icon box + gap-1.5 = 1.625rem). -->
	<div
		bind:this={body}
		id={disclosure.content_attrs().id}
		data-state={disclosure.content_attrs()['data-state']}
		data-folded-into={shown ? undefined : `${id}-trigger`}
		{@attach findable}
		class={cn(
			'-my-1 min-h-0 min-w-0 overflow-x-clip py-1',
			titled && 'md:ps-[1.625rem]',
			fill && 'overflow-y-auto'
		)}
		use:contentMotion
	>
		<div
			class={cn(
				'grid min-w-0 [overflow-wrap:break-word] max-md:has-[>[data-field-control]]:[grid-template-columns:repeat(auto-fit,minmax(min(100%,9.5rem),1fr))] max-md:has-[>[data-field-control]]:[&>*:not([data-field-control])]:col-span-full max-md:has-[>[data-field-control]]:[&>[data-field-control]:has([data-date-input],[data-period-input],[data-time-range],[data-phone-input],[data-money-input],[data-file-field],[data-tags-input],[data-point-picker],[data-slot=input-group])]:col-span-full',
				editing ? 'gap-3 md:gap-4' : 'gap-2 md:gap-3',
				// the space under the heading moves with the body, so closing ends without a jump
				titled && 'pt-2 sm:pt-3'
			)}
			bind:this={content}
			bind:clientHeight={contentHeight}
		>
			{@render children()}
		</div>
	</div>
</section>
