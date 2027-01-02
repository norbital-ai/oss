<!--
	The workspace sidebar: the workspace switcher (a top-level link to the host's platform-origin workspace picker)
	with the finder and the collapse toggle; the model's sections as icon-tile rows (Norbius wears its strip); and the
	account footer — its label, the environment badge, the sync dot, the bell and the Settings/System/Kiosks menu, then
	the account card whose menu holds language, appearance, feedback (where the host takes it), team preview and
	sign-out. Collapsed (`expanded` false) it is a 3rem icon rail with tooltips.
-->
<script lang="ts">
	import { tourAnchor } from './tour-dom.ts';
	import { fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import type { Snippet } from 'svelte';
	import { untrack } from 'svelte';
	import { create_radio_group, disclosure_slide, watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Combobox,
		Icon,
		Popover,
		Spinner,
		Tooltip,
		cn,
		initials
	} from '@norbital-ai/ui';
	import { FEATURE_COLORS, NorbiusStrip } from '@norbital-ai/ui/brand';
	import { Frame, Imposter, Inline, Stack } from '@norbital-ai/ui/layout';
	import type { SyncStatus } from '../page/fuselage.ts';
	import { NORBIUS, type NavItem, type NavModel, type Translate } from './model.ts';
	import RenameNotice from './RenameNotice.svelte';
	import Awaiting from './agent/Awaiting.svelte';
	import type { Awaiting as AwaitingKind } from './agent/chime.ts';
	import type { ShellNotice } from '@norbital-ai/host-api';
	import { based } from './nav.ts';
	import { LOCALES, languageLabel } from './i18n.ts';
	import { THEMES, type Theme } from './theme.ts';
	import { shortcutLabel } from './keyboard.ts';

	let {
		model,
		pinned = false,
		app_only = false,
		expanded = true,
		mobile = false,
		t,
		environment = null,
		languages,
		locale = 'en',
		on_locale,
		theme = 'system',
		on_theme,
		awaiting = null,
		on_connections,
		tourMenu = null,
		on_settings,
		on_install_phone,
		on_feedback,
		sync = 'idle',
		previewing = false,
		load_teams,
		load_policies,
		on_preview_team,
		on_preview_policy,
		on_end_preview,
		on_search,
		on_toggle,
		on_navigate,
		on_sign_out,
		bell,
		member,
		notice
	}: {
		model: NavModel;
		/** A shell bound to this workspace (an app): its identity shows without a way to another workspace. */
		pinned?: boolean;
		/** A workspace preview contains application navigation only, without account controls. */
		tourMenu?: { open: 'account' | 'more' | null; groups?: readonly string[] } | null;
		app_only?: boolean;
		expanded?: boolean;
		mobile?: boolean;
		t: Translate;
		environment?: string | null;
		languages?: readonly string[] | undefined;
		locale?: string;
		on_locale?: (locale: string) => void;
		theme?: Theme;
		on_theme?: (theme: Theme) => void;
		/** What Norbius left unseen: a dot on its icon. */
		awaiting?: AwaitingKind | null;
		/** Opens `/personal/connection`. */
		on_connections?: () => void;
		/** Opens `/personal/settings`. */
		on_settings?: () => void;
		/** Opens the Install on phone QR dialog. */
		on_install_phone?: () => void;
		/** The host takes feedback: the menu offers its dialog. */
		on_feedback?: () => void;
		sync?: SyncStatus;
		/** A preview runs: the menu offers its end. `load_teams` is an administrator's: the teams a preview may take. */
		previewing?: boolean;
		load_teams?: () => Promise<readonly { id: string; name: string }[]>;
		load_policies?: () => Promise<readonly { name: string; audience: string }[]>;
		on_preview_team?: (team: string) => void;
		on_preview_policy?: (policy: string) => void;
		on_end_preview?: () => void;
		on_search?: () => void;
		on_toggle?: () => void;
		on_navigate: (href: string) => void;
		on_sign_out: () => Effect.Effect<void>;
		/** The notification bell (it reads the live inbox the shell owns). */
		bell?: Snippet<[boolean]>;
		/** Scopes rename dismissals to the signed-in member on this device. */
		member?: string | undefined;
		/** The host's sidebar notice. */
		notice?: ShellNotice | undefined;
	} = $props();

	const availableLanguages = $derived(languages ?? LOCALES);
	const activeLanguage = $derived.by(() => {
		const norm = locale.toLowerCase();
		const exact = availableLanguages.find((l) => l.toLowerCase() === norm);
		if (exact !== undefined) return exact;
		const primary = norm.split('-')[0] ?? norm;
		return (
			availableLanguages.find((l) => l.toLowerCase() === primary) ?? availableLanguages[0] ?? 'en'
		);
	});
	const langRadio = create_radio_group({
		items: () => availableLanguages,
		value: () => activeLanguage,
		orientation: 'vertical',
		on_change: pick_language
	});
	function pick_language(code: string): void {
		popover = { _tag: 'closed' };
		on_locale?.(code);
	}
	const themeRadio = create_radio_group({
		items: () => THEMES,
		value: () => theme,
		orientation: 'horizontal',
		on_change: (next) => {
			const match = THEMES.find((x) => x === next);
			if (match !== undefined) on_theme?.(match);
		}
	});
	// the versions `fuselage build` bakes into the client; absent when the shell is mounted unbuilt (tests)
	const build = typeof __FUSELAGE_BUILD__ === 'undefined' ? null : __FUSELAGE_BUILD__;
	const mod = shortcutLabel('');
	const withKey = (label: string, key: string) => `${label} · ${mod}${key}`;
	const THEME_ICON: { readonly [x in Theme]: string } = {
		light: 'lucide:sun',
		dark: 'lucide:moon',
		system: 'lucide:monitor'
	};
	const THEME_LABEL: { readonly [x in Theme]: string } = {
		light: 'Light',
		dark: 'Dark',
		system: 'System'
	};
	// `idle` is the stream nobody asked for (no live read is open), not a failure; `connecting` is opening or retrying a drop
	const SYNC: { readonly [s in SyncStatus]: { dot: string; label: string } } = {
		live: { dot: 'bg-success', label: 'Connected' },
		connecting: { dot: 'animate-pulse bg-muted-foreground/60', label: 'Reconnecting' },
		idle: { dot: 'bg-muted-foreground/40', label: 'Idle' },
		closed: { dot: 'bg-destructive', label: 'Connection closed' }
	};

	const follow = (event: MouseEvent, href: string) => {
		event.preventDefault();
		on_navigate(href);
	};
	/** The avatar fallback's hue comes from the member identifier. */
	const hue = (s: string) =>
		`hsl(${Math.abs([...s].reduce((h, c) => c.charCodeAt(0) + ((h << 5) - h), 0)) % 360} 65% 55%)`;
	// a row with children is a disclosure, open while it or a descendant holds the active page
	const hasActive = (item: NavItem): boolean =>
		item.active || (item.children?.some((child) => hasActive(child)) ?? false);
	const activeGroups = (items: readonly NavItem[]): string[] =>
		items.flatMap((item) =>
			item.children === undefined
				? []
				: [...(hasActive(item) ? [item.key] : []), ...activeGroups(item.children)]
		);
	/** What waits behind the More menu. */
	const waiting = $derived(
		model.utilities.reduce(
			(sum, group) => sum + (group.children ?? []).reduce((n, item) => n + (item.badge ?? 0), 0),
			0
		)
	);
	const holdingPage = () => model.sections.flatMap((s) => activeGroups(s.items));
	// the group of the page a person arrives on is open from the first frame: only one they go to later slides open
	let open = $state<{ [key: string]: boolean }>(
		Object.fromEntries(untrack(holdingPage).map((key) => [key, true]))
	);
	watch(holdingPage, (keys) => {
		for (const k of keys) open[k] = true;
	});

	type NavPopover =
		| { readonly _tag: 'closed' }
		| { readonly _tag: 'more' }
		| { readonly _tag: 'account'; readonly langOpen: boolean };
	let popover = $state<NavPopover>({ _tag: 'closed' });
	const langOpen = $derived(popover._tag === 'account' && popover.langOpen);
	const switchHref = $derived.by(() => {
		const raw = model.workspace.switch;
		if (raw === null) return null;
		const parsed = URL.parse(
			raw,
			typeof location === 'undefined' ? 'http://localhost' : location.href
		);
		if (parsed === null || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:'))
			return null;
		return parsed.toString();
	});
	let teams = $state<Promise<readonly { id: string; name: string }[]> | null>(null);
	let previewPolicies = $state<Promise<readonly { name: string; audience: string }[]> | null>(null);
	watch(
		() => tourMenu,
		(intent) => {
			if (!intent) return;
			for (const key of intent.groups ?? []) open[key] = true;
			popover =
				intent.open === 'account'
					? { _tag: 'account', langOpen: false }
					: intent.open === 'more'
						? { _tag: 'more' }
						: { _tag: 'closed' };
		}
	);
	let signingOut = $state(false);
	function sign_out(): void {
		signingOut = true;
		fork(
			Effect.suspend(on_sign_out).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						signingOut = false;
					})
				)
			)
		);
	}

	const ROW =
		'relative flex w-full min-w-0 items-center gap-2 overflow-hidden pointer-coarse:min-h-9 rounded-md text-left outline-hidden ring-sidebar-ring focus-visible:ring-2 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground';
	const PILL =
		'min-w-3.5 rounded-full bg-primary px-1 text-center text-[8px] leading-3.5 font-medium text-primary-foreground';
	const SUB =
		'flex h-7 w-full min-w-0 pointer-coarse:min-h-9 items-center gap-2 overflow-hidden rounded-md py-0 pr-2 pl-1.5 text-left text-xs text-sidebar-foreground outline-hidden ring-sidebar-ring focus-visible:ring-2 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground';
	const LABEL = 'min-w-0 flex-1 truncate text-xs font-normal';
	const TOOL = 'size-8 rounded-md p-0 hover:bg-accent active:bg-accent data-[state=open]:bg-accent';
</script>

{#snippet avatar(name: string, identifier: string, logo: string | null, size: string)}
	<Frame ratio="square" class={cn('rounded-full text-tiny font-medium', size)}>
		{#if logo}<img src={logo} alt="" class="size-full rounded-md object-cover" />
		{:else}<Inline
				as="span"
				justify="center"
				class="size-full rounded-full"
				style="background-color: {hue(identifier)}">{name}</Inline
			>{/if}
	</Frame>
{/snippet}

<!-- the bell's count pill: the same for what waits on the viewer as for notifications -->
{#snippet pill(count: number, corner: boolean, inset = false)}
	{@const shown = count > 99 ? '99+' : count}
	{#if corner}<Imposter
			as="span"
			placement="top-end"
			data-testid="nav-count-badge"
			class={cn('pointer-events-none', inset ? 'top-0.5 right-0.5' : '-top-1 -right-1', PILL)}
			aria-hidden="true">{shown}</Imposter
		>{:else}<span data-testid="nav-count-badge" class={cn('ml-auto shrink-0', PILL)}>{shown}</span
		>{/if}
{/snippet}

{#snippet tile(item: NavItem)}
	{@const color = item.feature_color === undefined ? null : FEATURE_COLORS[item.feature_color]}
	<!-- relative: a Frame fits its children, so the pill sits on this wrapper, over the tile's corner -->
	<span class="relative inline-flex shrink-0">
		<Frame
			ratio="square"
			class={cn('size-6 rounded-md', color?.iconWrapperClass ?? 'bg-transparent text-foreground')}
		>
			{#if item.href === NORBIUS}<span class="relative inline-flex"
					><NorbiusStrip size={20} /><Awaiting kind={awaiting} {t} /></span
				>
			{:else}<Icon
					name={item.icon ?? 'lucide:layout-grid'}
					class={cn('size-3.5', color?.icon_class)}
				/>{/if}
		</Frame>
		{#if item.badge !== undefined}{@render pill(item.badge, true)}{/if}
	</span>
{/snippet}

{#snippet tip(
	text: string,
	side: 'right' | 'bottom' | 'top',
	disabled: boolean,
	trigger: Snippet<[{ props: Record<string, unknown> }]>
)}
	<Tooltip {side} {text} {disabled} {trigger} />
{/snippet}

{#snippet itemControl(
	item: NavItem,
	nested: boolean,
	props: Record<string, unknown>,
	utility: boolean
)}
	{@const disclosure = (nested || expanded) && item.children !== undefined}
	<svelte:element
		this={disclosure ? 'button' : 'a'}
		{...props}
		{@attach tourAnchor((utility ? 'link:' : 'nav:') + item.key)}
		type={disclosure ? 'button' : undefined}
		href={disclosure ? undefined : based(item.href)}
		aria-current={!disclosure && item.active ? 'page' : undefined}
		aria-expanded={disclosure ? open[item.key] === true : undefined}
		aria-haspopup={!nested && item.href === NORBIUS ? 'dialog' : undefined}
		data-active={item.active && (nested || !disclosure) ? 'true' : undefined}
		data-testid={!nested && item.href === NORBIUS ? 'workspace-agent-trigger' : undefined}
		class={nested ? SUB : cn(ROW, expanded ? 'h-7 p-2 pr-7' : 'size-8 justify-center p-1')}
		onclick={(e: MouseEvent) => {
			if (nested && popover._tag === 'more') popover = { _tag: 'closed' };
			if (disclosure) open[item.key] = !open[item.key];
			else follow(e, item.href);
		}}
	>
		{#if !nested && item.active && !disclosure}<span
				class="absolute top-1/4 left-0.5 h-1/2 w-0.5 rounded-lg bg-brand"
				aria-hidden="true"
			></span>{/if}
		{#if nested}
			<Frame as="span" ratio="square" class="size-6"
				><Icon
					name={item.icon ?? (disclosure ? 'lucide:folder' : 'lucide:file')}
					class="size-3.5"
				/></Frame
			>
		{:else}{@render tile(item)}{/if}
		{#if nested || expanded}
			<span class={LABEL}>{item.label}</span>
			{#if !nested && item.href === NORBIUS}
				<kbd
					class="pointer-events-none absolute top-1/2 right-2 hidden h-5 -translate-y-1/2 rounded-md border border-border bg-muted px-1.5 py-px font-mono text-tiny leading-4 font-medium text-muted-foreground select-none sm:inline-block"
					aria-hidden="true">{mod}K</kbd
				>
			{:else if item.children !== undefined}
				<Icon
					name="lucide:chevron-right"
					class={cn(
						nested
							? 'ml-auto size-3 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none'
							: 'pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
						open[item.key] && 'rotate-90'
					)}
				/>
			{/if}
			{#if nested && !disclosure && item.badge !== undefined}{@render pill(item.badge, false)}{/if}
		{/if}
	</svelte:element>
{/snippet}

{#snippet branch(item: NavItem, nested = false, utility = false)}
	<li class={nested ? undefined : 'relative'}>
		{#if nested}
			{@render itemControl(item, true, {}, utility)}
		{:else}
			{#snippet link({ props }: { props: Record<string, unknown> })}
				{@render itemControl(item, false, props, utility)}
			{/snippet}
			{@render tip(
				item.href === NORBIUS ? withKey(item.label, 'K') : item.label,
				'right',
				expanded || mobile,
				link
			)}
		{/if}
		{#if (nested || expanded) && item.children !== undefined && open[item.key]}
			<div transition:disclosure_slide>
				<Stack
					as="ul"
					gap="xs"
					class={nested
						? 'mr-0 ml-4 border-l border-sidebar-border py-0.5 pr-0 pl-2'
						: 'mr-0 ml-5 border-l border-sidebar-border py-0.5 pr-0 pl-2'}
				>
					{#each item.children as child (child.key)}{@render branch(child, true, utility)}{/each}
				</Stack>
			</div>
		{/if}
	</li>
{/snippet}

{#snippet searchButton(extra: string)}
	{#if on_search !== undefined && !app_only}
		{#snippet trigger({ props }: { props: Record<string, unknown> })}
			<Button
				{...props}
				type="button"
				variant="ghost"
				size="icon"
				class={cn('shrink-0', extra)}
				aria-label={`${t('Find')} (${mod}/)`}
				onclick={on_search}
				data-testid="workspace-omni-trigger"
			>
				<Icon name="lucide:search" class="size-4" />
			</Button>
		{/snippet}
		{@render tip(withKey(t('Find'), '/'), expanded ? 'bottom' : 'right', mobile, trigger)}
	{/if}
{/snippet}

{#snippet toggle(extra: string, tabindex: number | undefined)}
	{#if on_toggle !== undefined}
		{#snippet trigger({ props }: { props: Record<string, unknown> })}
			<Button
				{...props}
				type="button"
				variant="ghost"
				size="icon"
				{tabindex}
				class={cn('shrink-0', extra)}
				data-sidebar="trigger"
				aria-label={t(expanded ? 'Collapse sidebar' : 'Expand sidebar')}
				onclick={on_toggle}
			>
				<Icon name="lucide:panel-left" class="size-4" />
			</Button>
		{/snippet}
		{@render tip(
			withKey(t(expanded ? 'Collapse sidebar' : 'Expand sidebar'), 'B'),
			'bottom',
			!expanded,
			trigger
		)}
	{/if}
{/snippet}

{#snippet identity()}
	{@render avatar(
		initials(model.workspace.name) || '?',
		model.workspace.name,
		model.workspace.logo,
		'size-6'
	)}
	{#if expanded}<span class="min-w-0 flex-1 truncate text-left text-xs font-medium">
			{model.workspace.name}
		</span>{/if}
{/snippet}

{#snippet switcher()}
	{#if pinned || app_only || switchHref === null}
		<div
			data-testid="workspace-identity"
			class={cn(
				'flex min-w-0 items-center gap-2 text-sm',
				expanded ? 'h-8 w-full px-2' : 'size-8 justify-center p-0'
			)}
		>
			{@render identity()}
		</div>
	{:else}
		<!-- Top-level platform-origin navigation: zero workspace-origin iframe or membership exposure.
		     `target="_self"` keeps Zen/Firefox pinned tabs in the same window across hosts. -->
		<a
			href={switchHref}
			target="_self"
			data-sveltekit-reload
			data-testid="workspace-switcher"
			title={t('Switch workspace')}
			aria-label={`${model.workspace.name}: ${t('Switch workspace')}`}
			class={cn(
				'group/switcher flex min-w-0 items-center gap-2 rounded-md text-sm outline-hidden ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent focus-visible:ring-2 pointer-coarse:min-h-9',
				expanded ? 'h-8 w-full px-2' : 'size-8 shrink-0 justify-center p-0'
			)}
		>
			{@render identity()}
			{#if expanded}<Icon
					name="lucide:arrow-up-right"
					class="size-3.5 shrink-0 text-muted-foreground/70 transition-colors group-hover/switcher:text-sidebar-accent-foreground"
				/>{/if}
		</a>
	{/if}
{/snippet}

<nav
	aria-label={t('Workspace navigation')}
	class="flex h-full min-h-0 w-full flex-col overflow-x-hidden bg-sidebar text-xs text-sidebar-foreground"
>
	<div class="shrink-0 p-2">
		{#if expanded}
			<Inline gap="xs" class="h-8">
				<div class="min-w-0 flex-1">{@render switcher()}</div>
				{@render searchButton('')}
				{@render toggle('', undefined)}
			</Inline>
		{:else}
			<!-- collapsed: the workspace mark, swapped for the expand toggle on hover (always visible on touch/no-hover) -->
			<div class="group/org relative mx-auto size-8">
				<div
					class="size-8 transition-opacity group-hover/org:pointer-events-none group-hover/org:opacity-0 [@media(hover:none)]:pointer-events-none [@media(hover:none)]:opacity-0 pointer-coarse:pointer-events-none pointer-coarse:opacity-0"
				>
					{@render switcher()}
				</div>
				<Imposter
					placement="fill"
					class="pointer-events-none opacity-0 group-hover/org:pointer-events-auto group-hover/org:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
				>
					{@render toggle('', -1)}
				</Imposter>
			</div>
		{/if}
	</div>

	<div
		class={cn('flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto', !expanded && 'overflow-hidden')}
	>
		{#each model.sections.filter((section) => !app_only || section.key === 'applications') as section (section.key)}
			{#if section.items.some((i) => !(mobile && i.href === NORBIUS))}
				<Stack gap="none" class="relative w-full p-2">
					<p
						class={cn(
							'flex h-8 shrink-0 items-center rounded-md px-2 text-overline transition-[margin,opacity] duration-200 ease-linear',
							!expanded && '-mt-8 opacity-0'
						)}
					>
						{section.label}
					</p>
					<!-- a phone's top bar carries Norbius; the drawer does not repeat it -->
					<Stack as="ul" gap="xs" class="w-full"
						>{#each section.items.filter((i) => !(mobile && i.href === NORBIUS)) as item (item.key)}{@render branch(
								item
							)}{/each}</Stack
					>
				</Stack>
			{/if}
		{/each}
	</div>

	{#if !app_only}<Stack
			gap="sm"
			class="shrink-0 border-t border-border bg-muted/30 px-2 py-1.5 pb-[max(0.375rem,var(--safe-bottom,env(safe-area-inset-bottom,0px)))]"
		>
			{#if notice?.rename !== undefined}
				{@const rename = notice.rename}
				{@const preference = member && `fuselage.rename:${model.workspace.handle}:${member}`}
				{#key JSON.stringify([preference, rename])}
					<RenameNotice {rename} {preference} {expanded} {t} />
				{/key}
			{:else if notice !== undefined}
				<a
					href={notice.link === undefined ? undefined : based(notice.link.href)}
					target="_self"
					title={expanded ? undefined : notice.text}
					aria-label={expanded ? undefined : notice.text}
					data-shell-notice
					class={cn(
						'flex items-center gap-2 rounded-md px-2 py-1.5 text-xs',
						notice.tone === 'warning' ? 'bg-warning/15' : 'bg-muted',
						!expanded && 'mx-auto size-8 justify-center p-0'
					)}
				>
					<Icon name="lucide:circle-alert" class="size-3.5 shrink-0" />
					{#if expanded}<span class="min-w-0 flex-1 wrap-anywhere">{notice.text}</span
						>{#if notice.link !== undefined}<span class="shrink-0 font-medium underline"
								>{notice.link.action ?? t('Open')}</span
							>{/if}{/if}
				</a>
			{/if}
			{#if expanded}
				<Inline justify="between" align="center" gap="xs" class="h-8 px-1">
					<Inline gap="xs">
						<p class="text-overline">{t('Account')}</p>
						{#if environment !== null}
							<Badge
								variant={environment === 'staging' ? 'warning' : 'outline'}
								class="shrink-0 px-1.5 py-0 text-tiny leading-4 font-semibold"
								role="status"
								data-testid="environment-badge">{t(environment)}</Badge
							>
						{/if}
						<span
							class={cn('size-1.5 shrink-0 rounded-full', SYNC[sync].dot)}
							title={t(SYNC[sync].label)}
							role="img"
							aria-label={t(SYNC[sync].label)}
							data-sync={sync}
						></span>
					</Inline>
					<Inline gap="xs" align="center" class="-mr-1">
						{@render bell?.(true)}
						{@render more()}
					</Inline>
				</Inline>
			{:else}
				<Stack gap="xs" align="center">
					{#if environment !== null}
						<span
							class={cn(
								'size-2 rounded-full',
								environment === 'staging' ? 'bg-warning' : 'bg-muted-foreground/50'
							)}
							title={t(environment)}
							role="img"
							aria-label={t(environment)}
							data-testid="environment-badge"
						></span>
					{/if}
					{@render bell?.(false)}
					{@render more()}
				</Stack>
			{/if}
			{@render account()}
			{#if !expanded}<div class="mx-auto">{@render searchButton('')}</div>{/if}
		</Stack>{/if}
</nav>

{#snippet more()}
	{#if model.utilities.length > 0}
		<Popover.Root
			bind:open={
				() => popover._tag === 'more',
				(o) => {
					if (o) popover = { _tag: 'more' };
					else if (popover._tag === 'more') popover = { _tag: 'closed' };
				}
			}
		>
			<Popover.Trigger>
				{#snippet child({ props })}
					<button
						{...props}
						type="button"
						{@attach tourAnchor('more')}
						aria-label={t('More')}
						data-active={model.utilities.some((u) => u.active) ? 'true' : undefined}
						class={cn(
							TOOL,
							'relative grid place-items-center data-[active=true]:bg-sidebar-accent'
						)}
					>
						<Icon name="lucide:ellipsis" class="size-3.5" />
						{#if waiting > 0}{@render pill(waiting, true, true)}{/if}
					</button>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content
				interact_outside_behavior={tourMenu?.open === 'more' ? 'ignore' : 'close'}
				side={expanded ? 'top' : 'right'}
				align={expanded ? 'end' : 'start'}
				side_offset={8}
				class="w-64 p-2"
			>
				<Stack gap="sm">
					{#each model.utilities as group (group.key)}
						<div>
							<p class="px-1.5 pb-1 text-overline">{group.label}</p>
							<Stack as="ul" gap="xs"
								>{#each group.children ?? [group] as item (item.key)}{@render branch(
										item,
										true,
										true
									)}{/each}</Stack
							>
						</div>
					{/each}
				</Stack>
			</Popover.Content>
		</Popover.Root>
	{/if}
{/snippet}

{#snippet account()}
	<Popover.Root
		bind:open={
			() => popover._tag === 'account',
			(o) => {
				if (o) popover = { _tag: 'account', langOpen: false };
				else if (popover._tag === 'account') popover = { _tag: 'closed' };
			}
		}
		on_open_change={(o) => {
			if (o && load_teams !== undefined && teams === null) teams = load_teams();
			if (o && load_policies !== undefined && previewPolicies === null)
				previewPolicies = load_policies();
		}}
	>
		<Popover.Trigger>
			{#snippet child({ props })}
				<button
					{...props}
					type="button"
					aria-label={t('Open account menu')}
					{@attach tourAnchor('account')}
					data-testid="workspace-account"
					class={cn(
						'flex w-full min-w-0 items-center gap-2 overflow-visible rounded-md text-left text-xs outline-hidden hover:bg-accent active:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent',
						expanded ? 'h-11 bg-popover px-2 py-1.5' : 'mx-auto size-8 justify-center p-0'
					)}
				>
					{@render avatar(
						initials(model.user.name, 1) || '?',
						model.user.email || model.user.name,
						null,
						expanded ? 'size-6' : 'size-8'
					)}
					{#if expanded}
						<span class="min-w-0 flex-1">
							<span class="block truncate text-xs font-medium">{model.user.name}</span>
							<span class="block truncate text-tiny text-muted-foreground">{model.user.email}</span>
						</span>
						<Icon name="lucide:chevron-up" class="ml-auto size-3.5 text-muted-foreground" />
					{/if}
				</button>
			{/snippet}
		</Popover.Trigger>
		<Popover.Content
			interact_outside_behavior={tourMenu?.open === 'account' ? 'ignore' : 'close'}
			side={expanded ? 'top' : 'right'}
			align={expanded ? 'center' : 'start'}
			side_offset={8}
			same_width={expanded}
			class={expanded ? 'p-1' : 'w-60 p-1'}
		>
			<div class="px-2 py-1.5">
				<p class="text-xs font-medium wrap-anywhere">{model.user.name}</p>
				{#if model.user.email}<p class="text-tiny text-muted-foreground wrap-anywhere">
						{model.user.email}
					</p>{/if}
				<p class="text-tiny text-muted-foreground wrap-anywhere">
					{t('Role: {role}').replace('{role}', model.user.role)}
				</p>
				{#if build !== null}<p
						class="text-tiny text-muted-foreground"
						data-build
						title={`${build.local ? `Fuselage ${build.fuselage} · ` : ''}Bun ${build.bun}`}
					>
						{build.workspace === null ? '' : `${t('Workspace')} ${build.workspace} · `}Fuselage {build.local
							? t('local build')
							: build.fuselage}
					</p>{/if}
			</div>
			<div class="-mx-1 my-1 h-px bg-border"></div>
			{#if on_locale !== undefined && availableLanguages.length > 1}
				<Button
					type="button"
					variant="ghost"
					class="h-9 w-full justify-start px-2 text-xs font-normal"
					aria-label={t('Switch language')}
					aria-expanded={langOpen}
					data-testid="workspace-language-toggle"
					onclick={() => {
						if (popover._tag === 'account')
							popover = { _tag: 'account', langOpen: !popover.langOpen };
					}}
				>
					<Icon name="lucide:globe" class="size-3.5" /><span>{t('Language')}</span><span
						class="ml-auto text-muted-foreground">{languageLabel(activeLanguage)}</span
					><Icon
						name="lucide:chevron-down"
						class={cn(
							'size-3 text-muted-foreground transition-transform duration-[var(--motion-base)] ease-spring-snappy motion-reduce:transition-none',
							langOpen && 'rotate-180'
						)}
					/>
				</Button>
				{#if langOpen}
					<div
						transition:disclosure_slide
						{...langRadio.root_attrs()}
						aria-label={t('Language')}
						class="mb-1 flex flex-col gap-0.5 rounded-md bg-muted/40 p-1"
						data-testid="workspace-language-list"
					>
						{#each availableLanguages as code (code)}
							{@const active = code === activeLanguage}
							<button
								{...langRadio.item_attrs(code)}
								{@attach langRadio.item(code)}
								onclick={() => pick_language(code)}
								class={cn(
									'flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-xs outline-hidden transition-colors hover:bg-accent hover:text-accent-foreground active:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
									active && 'font-medium text-foreground'
								)}
							>
								<span class="min-w-0 flex-1 truncate">{languageLabel(code)}</span>
								{#if active}
									<Icon name="lucide:check" class="size-3.5 shrink-0" />
								{/if}
							</button>
						{/each}
					</div>
				{/if}
			{/if}
			{#if on_theme !== undefined}
				<Inline gap="sm" class="min-h-9 w-full px-2 text-xs font-normal pointer-coarse:min-h-11">
					<Icon name={THEME_ICON[theme]} class="size-3.5" /><span class="flex-1"
						>{t('Appearance')}</span
					>
					<Inline
						gap="none"
						{...themeRadio.root_attrs()}
						aria-label={t('Appearance')}
						class="ml-auto shrink-0 rounded-md bg-muted p-0.5"
						data-testid="workspace-theme-toggle"
					>
						{#each THEMES as x (x)}
							<button
								{...themeRadio.item_attrs(x)}
								{@attach themeRadio.item(x)}
								aria-label={t(THEME_LABEL[x])}
								title={t(THEME_LABEL[x])}
								class={cn(
									'grid size-7 place-items-center rounded-sm text-muted-foreground hover:text-foreground active:bg-background/80 pointer-coarse:size-9',
									theme === x && 'bg-background text-foreground shadow-sm'
								)}
							>
								<Icon name={THEME_ICON[x]} class="size-3.5 pointer-coarse:size-4" />
							</button>
						{/each}
					</Inline>
				</Inline>
			{/if}
			{#if on_connections !== undefined}
				<Button
					type="button"
					variant="ghost"
					class="h-9 w-full justify-start px-2 text-xs font-normal"
					aria-label={t('My connections')}
					{@attach tourAnchor('my-connections')}
					data-testid="workspace-my-connections"
					onclick={() => {
						popover = { _tag: 'closed' };
						on_connections();
					}}
				>
					<Icon name="lucide:plug" class="size-3.5" /><span>{t('My connections')}</span>
				</Button>
			{/if}
			{#if on_settings !== undefined}
				<Button
					type="button"
					variant="ghost"
					class="h-9 w-full justify-start px-2 text-xs font-normal"
					aria-label={t('Personal settings')}
					data-testid="workspace-personal-settings"
					onclick={() => {
						popover = { _tag: 'closed' };
						on_settings();
					}}
				>
					<Icon name="lucide:sliders-horizontal" class="size-3.5" /><span
						>{t('Personal settings')}</span
					>
				</Button>
			{/if}
			{#if on_install_phone !== undefined}
				<Button
					type="button"
					variant="ghost"
					class="h-9 w-full justify-start px-2 text-xs font-normal"
					aria-label={t('Install on phone')}
					data-testid="workspace-install-phone"
					onclick={() => {
						popover = { _tag: 'closed' };
						on_install_phone();
					}}
				>
					<Icon name="lucide:smartphone" class="size-3.5" /><span>{t('Install on phone')}</span>
				</Button>
			{/if}
			{#if on_feedback !== undefined}
				<Button
					type="button"
					variant="ghost"
					class="h-9 w-full justify-start px-2 text-xs font-normal"
					onclick={() => {
						popover = { _tag: 'closed' };
						on_feedback();
					}}
				>
					<Icon name="lucide:message-square-text" class="size-3.5" /><span>{t('Feedback')}</span>
				</Button>
			{/if}
			{#if previewPolicies !== null || teams !== null || previewing}
				<div class="-mx-1 my-1 h-px bg-border"></div>
				{#if previewPolicies !== null}
					<p class="px-2 pt-2 pb-1 text-overline">{t('Preview as a policy')}</p>
					{#await previewPolicies}
						<p class="px-2 pb-1"><Spinner class="size-3.5" /></p>
					{:then list}
						<div class="px-1 pb-1">
							<Combobox
								variant="ghost"
								class="w-full"
								value={null}
								placeholder={t('Choose a policy')}
								aria-label={t('Preview as a policy')}
								options={list.map((x) => ({
									value: x.name,
									label: `${x.name} (${x.audience})`
								}))}
								on_change={(policy) => {
									if (policy !== null) on_preview_policy?.(policy);
								}}
							/>
						</div>
					{:catch error}
						<p class="px-2 pb-1 text-xs text-destructive" role="alert">
							{error instanceof Error ? error.message : t('Could not load policies.')}
						</p>
					{/await}
				{/if}
				{#if teams !== null}
					<p class="px-2 pt-2 pb-1 text-overline">{t('Preview as a team')}</p>
					{#await teams}
						<p class="px-2 pb-1"><Spinner class="size-3.5" /></p>
					{:then list}
						<div class="px-1 pb-1">
							<Combobox
								variant="ghost"
								class="w-full"
								value={null}
								placeholder={t('Choose a team')}
								aria-label={t('Preview as a team')}
								options={list.map((x) => ({ value: x.id, label: x.name }))}
								on_change={(id) => {
									if (id !== null) on_preview_team?.(id);
								}}
							/>
						</div>
					{:catch error}
						<p class="px-2 pb-1 text-xs text-destructive" role="alert">
							{error instanceof Error ? error.message : t('Could not load teams.')}
						</p>
						<Button
							type="button"
							variant="ghost"
							class="h-8 w-full justify-start px-2 text-xs font-normal"
							onclick={() => {
								if (load_teams !== undefined) teams = load_teams();
							}}
						>
							<Icon name="lucide:refresh-cw" class="size-3.5" /><span>{t('Try again')}</span>
						</Button>
					{/await}
				{/if}
				{#if previewing}
					<Button
						type="button"
						variant="ghost"
						class="h-9 w-full justify-start px-2 text-xs font-normal text-destructive hover:bg-destructive/10 hover:text-destructive"
						onclick={on_end_preview}
					>
						<Icon name="lucide:user-x" class="size-3.5" /><span>{t('End preview')}</span>
					</Button>
				{/if}
			{/if}
			<div class="-mx-1 my-1 h-px bg-border"></div>
			<Button
				type="button"
				variant="ghost"
				class="h-9 w-full justify-start px-2 text-xs font-normal hover:bg-destructive/10 hover:text-destructive"
				disabled={signingOut}
				onclick={sign_out}
			>
				<Icon name="lucide:log-out" class="size-3.5" /><span>{t('Sign out')}</span>
				{#if signingOut}<Spinner class="ml-auto size-3.5" />{/if}
			</Button>
		</Popover.Content>
	</Popover.Root>
{/snippet}
