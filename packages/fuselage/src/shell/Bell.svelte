<!--
	The sidebar's notification bell: the unread count on the bell and the installed
	app's badge, and a popover of the member's notices, sorted so the reader need not (`notices.ts`). The live inbox
	refreshes the full unread count independently of the displayed page. Opening a line marks it read and follows its
	link. In the list, j/k or the arrows move and u marks the line read.
-->
<script lang="ts">
	import { attach, observe, fork } from '@norbital-ai/ui/effect';
	import { Effect, Queue, Schema } from 'effect';
	import { getContext, tick } from 'svelte';
	import { create_roving_focus, watch } from '@norbital-ai/ui/behaviors';
	import { SOUNDS, noticeArrivals, type Sounds } from './sounds.ts';
	import { Button, Icon, Popover, Spinner, cn } from '@norbital-ai/ui';
	import { Imposter, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import { notice_target } from '../protocol/wire.ts';
	import {
		hasNoticeUrl,
		noticeAge,
		noticeSegments,
		sortNotices,
		type NoticeGroup
	} from './notices.ts';
	import type { NoticeRow } from '../protocol/schema.ts';
	import { NoticesReadAnswer, type ShellApi } from './api-types.ts';
	import type { ShellFuselage } from './runtime.ts';

	let {
		api,
		fuselage,
		t,
		expanded = true,
		header = false,
		on_arrival,
		on_navigate
	}: {
		api: Pick<ShellApi, 'mark_notices_read' | 'mark_all_notices_read'>;
		fuselage: Pick<ShellFuselage, 'observe'>;
		t: (key: string) => string;
		expanded?: boolean;
		/** In a phone's top bar: the list drops below the bell, kept inside the screen. */
		header?: boolean;
		/** A notice arrived (the chime's moment). */
		on_arrival?: () => void;
		on_navigate: (href: string) => void;
	} = $props();

	// svelte-ignore state_referenced_locally
	const notices = observe(() => fuselage.observe({ read: { m: 'inbox', a: [] } }, NoticesReadAnswer));
	const sorted = $derived(sortNotices($notices?.rows ?? []));
	const unread = $derived($notices?.unread ?? 0);
	let open = $state(false),
		showWorkspace = $state(false);
	let read_open = $state(false);
	let expanded_groups = $state<ReadonlySet<string>>(new Set());
	let read_on_open = $state<ReadonlySet<string> | null>(null);
	// Reading a line changes its styling now; it moves into history only on the next open.
	const archived = (group: NoticeGroup) => group.unread.length === 0 &&
		group.rows.every((row) => read_on_open?.has(row.id) ?? row.read);
	const for_you = $derived(sorted.forYou.filter((group) => !archived(group)));
	const workspace = $derived(sorted.workspace.filter((group) => !archived(group)));
	const read_for_you = $derived(sorted.forYou.filter(archived));
	const read_workspace = $derived(sorted.workspace.filter(archived));
	const read_count = $derived([...read_for_you, ...read_workspace].reduce((n, group) => n + group.rows.length, 0));
	const workspaceShown = $derived(showWorkspace || for_you.length === 0);
	const now = $derived(open ? Date.now() : 0);
	const workspaceUnread = $derived(workspace.reduce((count, group) => count + group.unread.length, 0));
	function opened(next: boolean): void {
		open = next;
		expanded_groups = new Set();
		if (!next) return;
		read_open = false;
		showWorkspace = false;
		read_on_open = $notices === undefined ? null : new Set($notices.rows.filter((row) => row.read).map((row) => row.id));
	}
	watch(() => [open, $notices] as const, ([shown, answer]) => {
		if (shown && read_on_open === null && answer !== undefined)
			read_on_open = new Set(answer.rows.filter((row) => row.read).map((row) => row.id));
	});
	const sounds = getContext<Sounds | undefined>(SOUNDS);
	const arrivals = noticeArrivals();
	watch(
		() => $notices,
		(answer) => {
			if (answer === undefined || !arrivals(answer.rows)) return;
			sounds?.play('notification');
			on_arrival?.();
		}
	);

	let actionError = $state<string | null>(null);
	const mark_read = (ids: readonly string[]) => {
		if (ids.length === 0) return;
		actionError = null;
		fork(
			api.mark_notices_read(ids).pipe(
				Effect.tapError((error) => Effect.logWarning('Failed to mark notices read', error)),
				Effect.catch((error) =>
					Effect.sync(() => {
						actionError = error.message;
					})
				)
			)
		);
	};
	const mark_all_read = () => {
		actionError = null;
		fork(
			api.mark_all_notices_read().pipe(
				Effect.tapError((error) => Effect.logWarning('Failed to mark all notices read', error)),
				Effect.catch((error) =>
					Effect.sync(() => {
						actionError = error.message;
					})
				)
			)
		);
	};
	function toggleExpand(rowKey: string, group: NoticeGroup): void {
		mark_read(group.unread);
		const next = new Set(expanded_groups);
		if (next.has(rowKey)) next.delete(rowKey);
		else next.add(rowKey);
		expanded_groups = next;
	}
	function followTarget(target: NonNullable<ReturnType<typeof notice_target>>): void {
		open = false;
		if (target.kind === 'path') {
			on_navigate(target.href);
			return;
		}
		try {
			const parsed = new URL(target.href);
			if (parsed.origin === location.origin) {
				on_navigate(`${parsed.pathname}${parsed.search}${parsed.hash}`);
				return;
			}
		} catch {
			// fuselage-check:allow empty-catch -- malformed URL falls through to external window.open
		}
		window.open(target.href, '_blank', 'noopener,noreferrer');
	}
	function followInlineUrl(event: MouseEvent, href: string, group: NoticeGroup): void {
		mark_read(group.unread);
		try {
			const parsed = new URL(href);
			if (parsed.origin === location.origin) {
				event.preventDefault();
				open = false;
				on_navigate(`${parsed.pathname}${parsed.search}${parsed.hash}`);
				return;
			}
		} catch {
			// fuselage-check:allow empty-catch -- malformed URL falls through to default external anchor navigation
		}
		open = false;
	}
	function openGroup(rowKey: string, group: NoticeGroup, newest: NoticeRow): void {
		mark_read(group.unread);
		const target = notice_target(newest.link);
		if (target === null) {
			const body = newest.body ?? '';
			if (body !== '' || group.rows.length > 1 || newest.title.length > 50)
				toggleExpand(rowKey, group);
			return;
		}
		followTarget(target);
	}
	const rowKeys = $derived.by((): readonly string[] => {
		const out: string[] = [];
		if (for_you.length + workspace.length > 0) {
			for (const g of for_you) if (g.rows[0] !== undefined) out.push(`personal:${g.key}`);
			if (workspace.length > 0) {
				if (for_you.length > 0) out.push('toggle:workspace');
				if (workspaceShown) {
					for (const g of workspace) if (g.rows[0] !== undefined) out.push(`workspace:${g.key}`);
				}
			}
		}
		if (read_count > 0) {
			out.push('toggle:read');
			if (read_open) {
				for (const g of read_for_you)
					if (g.rows[0] !== undefined) out.push(`read-personal:${g.key}`);
				for (const g of read_workspace)
					if (g.rows[0] !== undefined) out.push(`read-workspace:${g.key}`);
			}
		}
		return out;
	});
	const roving = create_roving_focus({
		items: () => rowKeys,
		orientation: 'vertical',
		loop: false
	});
	function onListKey(event: KeyboardEvent): void {
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		if (event.key === 'j' || event.key === 'k') {
			const keys = rowKeys;
			const cur = roving.active !== undefined ? keys.indexOf(roving.active) : -1;
			const next = keys[Math.max(0, Math.min(keys.length - 1, cur + (event.key === 'j' ? 1 : -1)))];
			if (next !== undefined) {
				event.preventDefault();
				roving.focus(next);
			}
			return;
		}
		if (event.key === 'u') {
			const active = roving.active;
			if (active === undefined) return;
			const sep = active.indexOf(':');
			const kind = sep > 0 ? active.slice(0, sep) : '';
			const key = sep > 0 ? active.slice(sep + 1) : '';
			if (kind === 'personal' || kind === 'read-personal') {
				mark_read(sorted.forYou.find((group) => group.key === key)?.unread ?? []);
			} else if (kind === 'workspace' || kind === 'read-workspace') {
				mark_read(sorted.workspace.find((group) => group.key === key)?.unread ?? []);
			}
			return;
		}
		roving.root_attrs().onkeydown(event);
	}
	class AppBadgeFailed extends Schema.TaggedError<AppBadgeFailed>()('AppBadgeFailed', {
		operation: Schema.Literals(['set', 'clear']),
		cause: Schema.Defect()
	}) {}
	/** One component-owned queue keeps each set, clear and next set in order. */
	const appBadge = attach(() =>
		Effect.gen(function* () {
			if (
				typeof navigator.setAppBadge !== 'function' ||
				typeof navigator.clearAppBadge !== 'function'
			)
				return;
			const updates = yield* Queue.sliding<number>(1);
			let current = 0;
			const clear = Effect.tryPromise({
				try: () => navigator.clearAppBadge(),
				catch: (cause) => new AppBadgeFailed({ operation: 'clear', cause })
			}).pipe(
				Effect.uninterruptible,
				Effect.catch((error) => Effect.logWarning(error))
			);
			yield* Effect.addFinalizer(() => (current > 0 ? clear : Effect.void));
			yield* Effect.acquireRelease(
				Effect.sync(() =>
					notices.subscribe((value) => {
						Queue.offerUnsafe(updates, value?.unread ?? 0);
					})
				),
				(unsubscribe) => Effect.sync(unsubscribe)
			);
			yield* Effect.forever(
				Queue.take(updates).pipe(
					Effect.flatMap((count) =>
						Effect.gen(function* () {
							if (count === current) return;
							const previous = current;
							current = 0;
							if (previous > 0) yield* clear;
							current = count;
							if (count > 0)
								yield* Effect.tryPromise({
									try: () => navigator.setAppBadge(count),
									catch: (cause) => new AppBadgeFailed({ operation: 'set', cause })
								}).pipe(
									Effect.uninterruptible,
									Effect.catch((error) => Effect.logWarning(error))
								);
						})
					)
				)
			);
		})
	);
</script>

{#snippet linkedText(text: string, group: NoticeGroup)}
	{#each noticeSegments(text) as seg, index (index)}
		{#if seg.kind === 'link'}<a
				href={seg.href}
				target="_blank"
				rel="noopener noreferrer"
				class="break-all text-primary underline underline-offset-2 hover:opacity-80"
				onclick={(event) => followInlineUrl(event, seg.href, group)}>{seg.text}</a
			>{:else}{seg.text}{/if}
	{/each}
{/snippet}

{#snippet section(groups: readonly NoticeGroup[], scope: 'personal' | 'workspace', prefix: string)}
	<Stack as="ul" gap="none" divided>
		{#each groups as group (group.key)}
			{@const newest = group.rows[0]}
			{#if newest !== undefined}
				{@const fresh = group.unread.length > 0}
				{@const rowKey = `${prefix}:${group.key}`}
				{@const rov = roving.item_attrs(rowKey)}
				{@const target = notice_target(newest.link)}
				{@const updates =
					group.rows.length > 1
						? t('{count} updates').replace('{count}', String(group.rows.length))
						: null}
				{@const detail = [updates, newest.body].filter(Boolean).join(' · ')}
				{@const isExpanded = expanded_groups.has(rowKey)}
				{@const expandable =
					detail.length > 90 ||
					detail.includes('\n') ||
					newest.title.length > 50 ||
					group.rows.length > 1 ||
					hasNoticeUrl(detail)}
				<li data-notice-expanded={isExpanded ? 'true' : undefined}>
					<button
						type="button"
						tabindex={rov.tabindex}
						onfocus={rov.onfocus}
						{@attach roving.item(rowKey)}
						data-notice={group.key}
						data-notice-scope={scope}
						data-read={!fresh}
						onclick={() => openGroup(rowKey, group, newest)}
						class="min-h-11 w-full px-3 py-2 text-left outline-none hover:bg-accent focus-visible:bg-accent"
					>
						<Inline as="span" gap="xs" align="start">
							<span
								class={cn('mt-1.5 size-1.5 shrink-0 rounded-full', fresh && 'bg-primary')}
								aria-hidden="true"
							></span>
							<span
								title={newest.title}
								class={cn(
									'min-w-0 flex-1 text-xs break-words',
									!isExpanded && 'line-clamp-2',
									fresh ? 'font-medium' : 'text-muted-foreground'
								)}>{newest.title}</span
							>
							<time class="shrink-0 text-tiny text-muted-foreground tabular-nums" datetime={newest.at}
								>{noticeAge(newest.at, now)}</time
							>
						</Inline>
						{#if !isExpanded && detail !== ''}<span
								title={detail}
								class="mt-0.5 line-clamp-3 pl-2.5 text-tiny break-words text-muted-foreground"
								>{detail}</span
							>{/if}
					</button>
					{#if isExpanded}
						<div class="space-y-2 px-3 pb-2.5 pl-5.5 text-tiny" data-notice-detail>
							{#if newest.body}
								<p class="whitespace-pre-wrap break-words text-foreground/90">
									{@render linkedText(newest.body, group)}
								</p>
							{/if}
							{#if group.rows.length > 1}
								<ul class="space-y-1.5 border-t border-border/60 pt-2">
									{#each group.rows.slice(1) as older (older.id)}
										<li class="space-y-0.5 text-muted-foreground">
											<div class="flex items-baseline justify-between gap-2">
												<span class="font-medium text-foreground/80 break-words">{older.title}</span>
												<time class="shrink-0 tabular-nums" datetime={older.at}
													>{noticeAge(older.at, now)}</time
												>
											</div>
											{#if older.body}
												<p class="whitespace-pre-wrap break-words">
													{@render linkedText(older.body, group)}
												</p>
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
							<div class="flex items-center justify-between gap-2 pt-0.5">
								{#if target !== null}
									<button
										type="button"
										data-notice-cta
										class="inline-flex cursor-pointer items-center gap-1 font-medium text-primary hover:underline"
										onclick={() => {
											mark_read(group.unread);
											followTarget(target);
										}}
									>
										<span>{target.label ?? t('Open')}</span>
										<Icon
											name={target.kind === 'url' ? 'lucide:external-link' : 'lucide:arrow-right'}
											class="size-3 shrink-0"
										/>
									</button>
								{:else}
									<span></span>
								{/if}
								<button
									type="button"
									data-notice-expand
									class="cursor-pointer text-muted-foreground hover:text-foreground hover:underline"
									onclick={() => toggleExpand(rowKey, group)}
								>
									{t('Show less')}
								</button>
							</div>
						</div>
					{:else if expandable || target?.label !== undefined}
						<div class="flex items-center justify-between gap-2 px-3 pb-2 pl-5.5 text-tiny">
							{#if target !== null && target.label !== undefined}
								<button
									type="button"
									data-notice-cta
									class="inline-flex cursor-pointer items-center gap-1 font-medium text-primary hover:underline"
									onclick={() => {
										mark_read(group.unread);
										followTarget(target);
									}}
								>
									<span>{target.label}</span>
									<Icon
										name={target.kind === 'url' ? 'lucide:external-link' : 'lucide:arrow-right'}
										class="size-3 shrink-0"
									/>
								</button>
							{:else}
								<span></span>
							{/if}
							{#if expandable}
								<button
									type="button"
									data-notice-expand
									class="cursor-pointer text-muted-foreground hover:text-foreground hover:underline"
									onclick={() => toggleExpand(rowKey, group)}
								>
									{t('Show more')}
								</button>
							{/if}
						</div>
					{/if}
				</li>
			{/if}
		{/each}
	</Stack>
{/snippet}

<Popover.Root bind:open on_open_change={opened}>
	<Popover.Trigger>
		{#snippet child({ props })}
			<button
				{...props}
				type="button"
				title={t('Notifications')}
				data-testid="notification-bell"
				{@attach appBadge}
				aria-label={unread > 0
					? t('{count} unread notifications').replace('{count}', String(unread))
					: t('Notifications')}
				class={cn(
					'relative grid size-8 place-items-center rounded-md p-0 hover:bg-accent data-[state=open]:bg-accent',
					header && 'size-11'
				)}
			>
				<Icon name="lucide:bell" class="size-3.5 shrink-0" />
				{#if unread > 0}
					<Imposter
						as="span"
						placement="top-end"
						data-testid="notification-unread-badge"
						class="-top-0.5 -right-0.5 z-auto min-w-3.5 rounded-full bg-primary px-1 text-center text-[8px] leading-3.5 font-medium text-primary-foreground"
					>
						{unread > 99 ? '99+' : unread}
					</Imposter>
				{/if}
			</button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content
		side={header ? 'bottom' : expanded ? 'top' : 'right'}
		align={header || expanded ? 'end' : 'start'}
		side_offset={8}
		collision_padding={8}
		class="w-96 max-w-[calc(100vw-1rem)] p-0"
		on_open_auto_focus={(event) => {
			const first = rowKeys[0];
			if (first === undefined) return;
			event.preventDefault();
			void tick().then(() => roving.focus(first));
		}}
	>
		<Inline justify="between" gap="sm" class="min-h-12 border-b px-3 py-2">
			<p class="text-xs font-medium">
				{t('Notifications')}{#if unread > 0}<span class="ml-1.5 font-normal text-muted-foreground"
						>{unread}</span
					>{/if}
			</p>
			{#if unread > 0}
				<Button
					type="button"
					variant="ghost"
					class="px-2 text-tiny"
					onclick={mark_all_read}>{t('Mark all read')}</Button
				>
			{/if}
		</Inline>
		{#if notices.error !== undefined || actionError !== null}<p
				class="border-b px-3 py-2 text-tiny text-destructive"
				role="alert"
			>
				{notices.error?.message ?? actionError}
			</p>{/if}
		<Scroll name={t('Notifications')} class="max-h-[min(24rem,calc(100dvh-8rem))]" fade={false}>
			{#if $notices === undefined && notices.error === undefined}
				<div role="status" aria-busy="true" class="grid min-h-40 place-items-center px-3 py-8 text-tiny text-muted-foreground">
					<span class="inline-flex items-center gap-2"><Spinner class="size-3.5" />{t('Loading…')}</span>
				</div>
			{:else if $notices !== undefined}
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<div role="group" aria-keyshortcuts="j k u" onkeydown={onListKey}>
					{#if for_you.length + workspace.length === 0}
						<Stack align="center" justify="center" gap="xs" class="min-h-40 px-4 py-8 text-center" data-notice-empty>
							<Icon name="lucide:inbox" class="mb-1 size-6 text-muted-foreground" />
							<p class="text-sm font-medium">{unread > 0 ? t('No recent unread notifications') : read_count > 0 ? t('You’re all caught up') : t('No notifications yet')}</p>
							<p class="max-w-64 text-xs text-muted-foreground">{unread > 0 ? t('Older notifications are still included in your unread count.') : t('New notifications will appear here.')}</p>
						</Stack>
					{:else}
						{#if for_you.length > 0}{@render section(for_you, 'personal', 'personal')}{/if}
						{#if workspace.length > 0}
							{#if for_you.length > 0}
								{@const wsToggle = roving.item_attrs('toggle:workspace')}
								<button type="button" tabindex={wsToggle.tabindex} onfocus={wsToggle.onfocus} {@attach roving.item('toggle:workspace')} data-notice-toggle aria-expanded={workspaceShown} onclick={() => showWorkspace = !showWorkspace}
									class="min-h-11 w-full border-t px-3 py-2 text-left outline-none hover:bg-accent focus-visible:bg-accent">
									<Inline as="span" gap="xs">
										<Icon name={workspaceShown ? 'lucide:chevron-down' : 'lucide:chevron-right'} class="size-3.5 shrink-0 text-muted-foreground" />
										<span class="min-w-0 flex-1 truncate text-xs text-muted-foreground">{t('Workspace updates')}</span>
										{#if workspaceUnread > 0}<span class="text-tiny text-muted-foreground tabular-nums">{workspaceUnread}</span>{/if}
									</Inline>
								</button>
							{/if}
							{#if workspaceShown}{@render section(workspace, 'workspace', 'workspace')}{/if}
						{/if}
					{/if}
					{#if read_count > 0}
						{@const readToggle = roving.item_attrs('toggle:read')}
						<details class="group/read border-t" open={read_open} ontoggle={(event) => read_open = event.currentTarget.open}>
							<summary tabindex={readToggle.tabindex} onfocus={readToggle.onfocus} {@attach roving.item('toggle:read')} data-notice-toggle class="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs text-muted-foreground outline-none hover:bg-accent focus-visible:bg-accent [&::-webkit-details-marker]:hidden">
								<Icon name="lucide:chevron-right" class="size-3.5 shrink-0 transition-transform group-open/read:rotate-90 motion-reduce:transition-none" />
								<span class="flex-1 font-medium">{t('Read')}</span><span class="tabular-nums">{read_count}</span>
							</summary>
							{#if read_open}
								{#if read_for_you.length > 0}{@render section(read_for_you, 'personal', 'read-personal')}{/if}
								{#if read_workspace.length > 0}
									{#if read_for_you.length > 0}<p class="border-t px-3 py-2 text-tiny text-muted-foreground">{t('Workspace updates')}</p>{/if}
									{@render section(read_workspace, 'workspace', 'read-workspace')}
								{/if}
							{/if}
						</details>
					{/if}
				</div>
			{/if}
		</Scroll>
	</Popover.Content>
</Popover.Root>
