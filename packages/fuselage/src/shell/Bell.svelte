<!--
	The sidebar's notification bell: the unread count on the bell and the installed
	app's badge, and a popover of the member's notices, each naming who speaks, business or system, and narrowed to
	either (`notices.ts`). The live inbox
	refreshes the full unread count independently of the displayed page. Opening a line marks it read and follows its
	link. In the list, j/k or the arrows move and u marks the line read.
-->
<script lang="ts">
	import { attach, observe, fork } from '@norbital-ai/ui/effect';
	import { Effect, Queue, Schema } from 'effect';
	import { getContext, tick } from 'svelte';
	import {
		create_roving_focus,
		DISCLOSURE_DURATION,
		DISCLOSURE_EASING,
		disclosure_slide,
		motion_duration,
		watch
	} from '@norbital-ai/ui/behaviors';
	import { SOUNDS, noticeArrivals, type Sounds } from './sounds.ts';
	import {
		Badge,
		Button,
		Icon,
		Popover,
		ReadonlyMarkdown,
		SegmentedControl,
		Spinner,
		cn
	} from '@norbital-ai/ui';
	import { Imposter, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import { notice_target } from '../protocol/wire.ts';
	import {
		cleanNoticeMarkdown,
		noticePlainText,
		parseNoticeInline,
		stripInlineMarkup
	} from '../protocol/notice-format.ts';
	import {
		groupNotices,
		hasNoticeUrl,
		localizeNotice,
		noticeAge,
		type NoticeGroup
	} from './notices.ts';
	import type { NoticeRow } from '../protocol/schema.ts';
	import { INBOX_READ, InboxReadAnswer, type ShellApi } from './api-types.ts';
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
	const notices = observe(() => fuselage.observe({ read: INBOX_READ }, InboxReadAnswer));
	const unread = $derived($notices?.unread ?? 0);
	let open = $state(false),
		shown = $state<'all' | NoticeGroup['source']>('all'),
		status = $state<'unread' | 'read'>('unread');
	let scrollEl = $state<HTMLElement | null>(null);
	const allGroups = $derived(
		groupNotices(($notices?.rows ?? []).map((row) => localizeNotice(row, t)))
	);
	const groups = $derived(allGroups.filter((group) => shown === 'all' || group.source === shown));
	const countOf = (source: NoticeGroup['source']) => {
		const rows = $notices?.rows ?? [];
		const count = rows.filter(
			(row) => row.source === source && (status === 'unread' ? !row.read : row.read)
		).length;
		return count === 0 ? {} : { count };
	};
	let expanded_groups = $state<ReadonlySet<string>>(new Set());
	let read_on_open = $state<ReadonlySet<string> | null>(null);
	const snapshotRead = (): ReadonlySet<string> | null =>
		$notices === undefined
			? null
			: new Set($notices.rows.filter((row) => row.read).map((row) => row.id));
	// Reading a line changes its styling now; it moves into read history on tab switch or next open.
	const archived = (group: NoticeGroup) =>
		group.unread.length === 0 && group.rows.every((row) => read_on_open?.has(row.id) ?? row.read);
	const current = $derived(groups.filter((group) => !archived(group)));
	const history = $derived(groups.filter(archived));
	const visible = $derived(status === 'unread' ? current : history);
	const read_count = $derived(history.reduce((n, group) => n + group.rows.length, 0));
	const now = $derived(open ? Date.now() : 0);
	function opened(next: boolean): void {
		open = next;
		expanded_groups = new Set();
		if (!next) return;
		shown = 'all';
		status = 'unread';
		read_on_open = snapshotRead();
	}
	function setShown(next: 'all' | NoticeGroup['source']): void {
		shown = next;
		if (scrollEl !== null) scrollEl.scrollTop = 0;
	}
	function setStatus(next: 'unread' | 'read'): void {
		status = next;
		expanded_groups = new Set();
		read_on_open = snapshotRead();
		if (scrollEl !== null) scrollEl.scrollTop = 0;
	}
	watch(
		() => [open, $notices] as const,
		([shown, answer]) => {
			if (shown && read_on_open === null && answer !== undefined)
				read_on_open = new Set(answer.rows.filter((row) => row.read).map((row) => row.id));
		}
	);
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
	const bodyNodes = new Map<string, HTMLElement>();
	const titleNodes = new Map<string, HTMLElement>();
	const activeAnims = new WeakMap<HTMLElement, Animation>();
	const registerNode = (map: Map<string, HTMLElement>, key: string) => (node: HTMLElement) => {
		map.set(key, node);
		return () => {
			if (map.get(key) === node) map.delete(key);
		};
	};
	function animateResize(node: HTMLElement | undefined, fromHeight: number): void {
		if (node === undefined) return;
		const toHeight = node.getBoundingClientRect().height;
		if (Math.abs(toHeight - fromHeight) < 1) return;
		const duration = motion_duration(DISCLOSURE_DURATION);
		if (duration <= 0 || typeof node.animate !== 'function' || document.hidden) return;
		const anim = node.animate(
			[
				{ height: `${fromHeight}px`, maxHeight: 'none', overflow: 'clip' },
				{ height: `${toHeight}px`, maxHeight: 'none', overflow: 'clip' }
			],
			{ duration, easing: DISCLOSURE_EASING }
		);
		activeAnims.set(node, anim);
		const finish = () => {
			if (activeAnims.get(node) === anim) activeAnims.delete(node);
		};
		void anim.finished.then(finish, finish);
	}
	function toggleExpand(rowKey: string, group: NoticeGroup): void {
		mark_read(group.unread);
		const bodyEl = bodyNodes.get(rowKey);
		const titleEl = titleNodes.get(rowKey);
		const fromBody = bodyEl?.getBoundingClientRect().height;
		const fromTitle = titleEl?.getBoundingClientRect().height;
		if (bodyEl !== undefined) activeAnims.get(bodyEl)?.cancel();
		if (titleEl !== undefined) activeAnims.get(titleEl)?.cancel();
		const next = new Set(expanded_groups);
		if (next.has(rowKey)) next.delete(rowKey);
		else next.add(rowKey);
		expanded_groups = next;
		void tick().then(() => {
			if (fromBody !== undefined) animateResize(bodyEl, fromBody);
			if (fromTitle !== undefined) animateResize(titleEl, fromTitle);
		});
	}
	function handleRowClick(
		event: MouseEvent,
		rowKey: string,
		group: NoticeGroup,
		newest: NoticeRow,
		expandable: boolean,
		isExpanded: boolean
	): void {
		if (isExpanded) return;
		if (event.target instanceof Element && event.target.closest('a[href], button')) return;
		if (window.getSelection()?.toString()) return;
		openGroup(rowKey, group, newest, expandable);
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
	function handleMarkdownClick(event: MouseEvent, group: NoticeGroup): void {
		const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (anchor instanceof HTMLAnchorElement) {
			const href = anchor.getAttribute('href');
			if (href && href !== '#') {
				mark_read(group.unread);
				try {
					const parsed = new URL(href, location.origin);
					event.preventDefault();
					open = false;
					if (parsed.origin === location.origin) {
						on_navigate(`${parsed.pathname}${parsed.search}${parsed.hash}`);
					} else {
						window.open(parsed.href, '_blank', 'noopener,noreferrer');
					}
					return;
				} catch {
					// fuselage-check:allow empty-catch -- malformed URL falls through to default anchor navigation
				}
			}
			open = false;
		}
	}
	const NOTICE_MD_CLASS =
		'text-tiny leading-4.5 text-foreground/90 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_h1]:mt-2 [&_h1]:mb-1 [&_h1]:text-xs [&_h1]:font-semibold [&_h2]:mt-2 [&_h2]:mb-1 [&_h2]:text-xs [&_h2]:font-semibold [&_h3]:mt-1.5 [&_h3]:mb-1 [&_h3]:text-tiny [&_h3]:font-semibold [&_h4]:mt-1.5 [&_h4]:mb-0.5 [&_h4]:text-tiny [&_h4]:font-semibold [&_p]:my-1 [&_ul]:my-1 [&_ul]:pl-4 [&_ol]:my-1 [&_ol]:pl-4 [&_li]:my-0.5 [&_table]:my-1.5 [&_table]:rounded [&_table]:border [&_table]:border-border/70 [&_table]:text-[11px] [&_table]:leading-4 [&_thead]:bg-muted/60 [&_th]:px-2 [&_th]:py-1 [&_th]:font-medium [&_th]:text-muted-foreground [&_th]:whitespace-nowrap [&_td]:px-2 [&_td]:py-1 [&_td]:align-top [&_tr]:border-b [&_tr]:border-border/50 [&_tbody_tr:last-child]:border-b-0 [&_:not(pre)>code]:inline-block [&_:not(pre)>code]:rounded-full [&_:not(pre)>code]:border [&_:not(pre)>code]:border-border [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0 [&_:not(pre)>code]:font-sans [&_:not(pre)>code]:text-[10px] [&_:not(pre)>code]:leading-4 [&_:not(pre)>code]:font-medium [&_:not(pre)>code]:text-foreground [&_a]:break-all [&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2 [&_a:hover]:opacity-80';
	function openGroup(
		rowKey: string,
		group: NoticeGroup,
		newest: NoticeRow,
		expandable: boolean
	): void {
		mark_read(group.unread);
		const target = notice_target(newest.link);
		if (target === null) {
			if (expandable) toggleExpand(rowKey, group);
			return;
		}
		followTarget(target);
	}
	const rowKeys = $derived(visible.map((group) => `${status}:${group.key}`));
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
			const key = active.slice(active.indexOf(':') + 1);
			mark_read(groups.find((group) => group.key === key)?.unread ?? []);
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

{#snippet inlineMarkup(text: string, group: NoticeGroup)}
	{#each parseNoticeInline(text) as seg, index (index)}
		{#if seg.kind === 'link'}<a
				href={seg.href}
				target="_blank"
				rel="noopener noreferrer"
				class="break-all text-primary underline underline-offset-2 hover:opacity-80"
				onclick={(event) => handleMarkdownClick(event, group)}
			>
				{seg.text}
			</a>{:else if seg.kind === 'badge'}<span
				class="mx-0.5 inline-block rounded-full border border-border bg-muted px-1.5 py-0 align-middle text-[10px] leading-4 font-medium text-foreground"
			>
				{seg.text}
			</span>{:else if seg.kind === 'strong'}<strong class="font-semibold text-foreground">
				{seg.text}
			</strong>{:else}{seg.text}{/if}
	{/each}
{/snippet}

{#snippet formattedBody(text: string, group: NoticeGroup)}
	{@const cleaned = cleanNoticeMarkdown(text)}
	{#if cleaned !== ''}
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div onclick={(event) => handleMarkdownClick(event, group)}>
			<ReadonlyMarkdown value={cleaned} breaks class={NOTICE_MD_CLASS} />
		</div>
	{/if}
{/snippet}

{#snippet section(groups: readonly NoticeGroup[], prefix: string)}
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
				{@const plainTitle = stripInlineMarkup(newest.title)}
				{@const cleanBody = newest.body ? cleanNoticeMarkdown(newest.body) : ''}
				{@const plainBody = cleanBody !== '' ? noticePlainText(cleanBody) : null}
				{@const isExpanded = expanded_groups.has(rowKey)}
				{@const bodyClipped = (plainBody?.length ?? 0) > 90 || cleanBody.includes('\n')}
				{@const expandable =
					bodyClipped || plainTitle.length > 50 || group.rows.length > 1 || hasNoticeUrl(cleanBody)}
				{@const hasFooter = isExpanded || expandable || target?.label !== undefined}
				<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
				<li
					class={cn(
						'min-h-11 transition-colors duration-100 hover:bg-accent has-[:focus-visible]:bg-accent',
						!isExpanded && 'cursor-pointer'
					)}
					data-notice-expanded={isExpanded ? 'true' : undefined}
					onclick={(event) => handleRowClick(event, rowKey, group, newest, expandable, isExpanded)}
				>
					<button
						type="button"
						tabindex={rov.tabindex}
						onfocus={rov.onfocus}
						{@attach roving.item(rowKey)}
						data-notice={group.key}
						data-notice-source={group.source}
						data-read={!fresh}
						onclick={() => openGroup(rowKey, group, newest, expandable)}
						class={cn(
							'block w-full cursor-pointer px-3 pt-2 text-left outline-none',
							cleanBody !== '' || hasFooter ? 'pb-1' : 'pb-2'
						)}
					>
						<Inline as="span" gap="xs" align="start">
							<span
								class={cn('mt-1.5 size-1.5 shrink-0 rounded-full', fresh && 'bg-primary')}
								aria-hidden="true"
							></span>
							<span
								title={plainTitle}
								{@attach registerNode(titleNodes, rowKey)}
								class={cn(
									'min-w-0 flex-1 text-xs font-medium break-words',
									!isExpanded && 'line-clamp-2',
									fresh ? 'text-foreground' : 'text-muted-foreground'
								)}
							>
								{@render inlineMarkup(newest.title, group)}
							</span>
							<Badge
								variant={group.source === 'workspace' ? 'info' : 'outline'}
								class="shrink-0 px-1.5 py-0 text-tiny"
							>
								{group.source === 'workspace' ? t('System') : t('Business')}
							</Badge>
							<time
								class="shrink-0 text-tiny text-muted-foreground tabular-nums"
								datetime={newest.at}
							>
								{noticeAge(newest.at, now, t)}
							</time>
						</Inline>
					</button>
					{#if cleanBody !== ''}
						<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
						<div
							data-notice-preview={!isExpanded ? '' : undefined}
							data-notice-detail={isExpanded ? '' : undefined}
							{@attach registerNode(bodyNodes, rowKey)}
							onclick={(event) => handleMarkdownClick(event, group)}
							class={cn(
								'px-3 pl-5.5 text-tiny',
								hasFooter ? 'pb-1' : 'pb-2',
								!isExpanded &&
									bodyClipped &&
									'max-h-24 overflow-hidden [mask-image:linear-gradient(to_bottom,black_68%,transparent)]'
							)}
						>
							<ReadonlyMarkdown value={cleanBody} breaks class={NOTICE_MD_CLASS} />
						</div>
					{/if}
					{#if isExpanded && group.rows.length > 1}
						<div
							transition:disclosure_slide
							class="overflow-clip px-3 pl-5.5 text-tiny"
							data-notice-detail={cleanBody === '' ? '' : undefined}
							data-notice-updates
						>
							<ul class="mt-1 space-y-1.5 border-t border-border/60 pt-2 pb-1">
								{#each group.rows.slice(1) as older (older.id)}
									<li class="space-y-0.5 text-muted-foreground">
										<div class="flex items-baseline justify-between gap-2">
											<span class="font-medium text-foreground/80 break-words">
												{@render inlineMarkup(older.title, group)}
											</span>
											<time class="shrink-0 tabular-nums" datetime={older.at}>
												{noticeAge(older.at, now, t)}
											</time>
										</div>
										{#if older.body}
											{@render formattedBody(older.body, group)}
										{/if}
									</li>
								{/each}
							</ul>
						</div>
					{/if}
					{#if hasFooter}
						<div class="flex items-center justify-between gap-2 px-3 pt-0.5 pb-2 pl-5.5 text-tiny">
							{#if target !== null && (isExpanded || target.label !== undefined)}
								<button
									type="button"
									data-notice-cta
									class="hit-expand inline-flex cursor-pointer items-center gap-1 rounded-xs font-medium text-primary hover:underline focus-visible:underline focus-visible:outline-none"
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
							{#if expandable}
								<span class="inline-flex items-center gap-2">
									{#if !isExpanded && updates}
										<span class="text-muted-foreground/80 tabular-nums">{updates}</span>
									{/if}
									<button
										type="button"
										data-notice-expand
										aria-expanded={isExpanded}
										class="hit-expand cursor-pointer rounded-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline focus-visible:outline-none"
										onclick={() => toggleExpand(rowKey, group)}
									>
										{isExpanded ? t('Show less') : t('Show more')}
									</button>
								</span>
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
					'relative grid size-8 place-items-center rounded-md p-0 hover:bg-accent active:bg-accent data-[state=open]:bg-accent',
					header && 'size-11'
				)}
			>
				<Icon name="lucide:bell" class="size-3.5 shrink-0" />
				{#if unread > 0}
					<Imposter
						as="span"
						placement="top-end"
						data-testid="notification-unread-badge"
						class={cn(
							'pointer-events-none min-w-3.5 rounded-full bg-primary px-1 text-center text-[8px] leading-3.5 font-medium text-primary-foreground',
							header ? 'top-1.5 right-1.5' : 'top-0.5 right-0.5'
						)}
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
		class="flex h-[min(28rem,calc(100dvh-var(--keyboard-inset,0px)-6rem))] w-[32rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0"
		on_open_auto_focus={(event) => {
			const first = rowKeys[0];
			if (first === undefined) return;
			event.preventDefault();
			void tick().then(() => roving.focus(first));
		}}
	>
		<div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-2">
			<p class="shrink-0 text-xs font-medium max-md:basis-full pointer-coarse:basis-full">
				{t('Notifications')}<span
					class="ml-1 inline-block min-w-[2ch] font-normal text-muted-foreground tabular-nums"
				>
					{unread > 0 ? unread : ''}
				</span>
			</p>
			<SegmentedControl
				label={t('Show notifications')}
				class="flex-nowrap md:[&_button]:h-6 md:[&_button]:gap-1 md:[&_button]:px-1.5 md:[&_button]:text-tiny"
				options={[
					{ value: 'all', label: t('All') },
					{ value: 'app', label: t('Business'), ...countOf('app') },
					{ value: 'workspace', label: t('System'), ...countOf('workspace') }
				]}
				value={shown}
				on_change={setShown}
			/>
			<div class="ml-auto flex shrink-0 items-center gap-1">
				<SegmentedControl
					label={t('Read status')}
					icon_only
					class="flex-nowrap [&_button]:h-6 [&_button]:min-w-6 [&_button]:px-1"
					options={[
						{ value: 'unread', label: t('Unread'), icon: 'lucide:mail' },
						{ value: 'read', label: t('Read'), icon: 'lucide:mail-open' }
					]}
					value={status}
					on_change={setStatus}
				/>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					class="size-7 shrink-0 text-muted-foreground hover:text-foreground"
					hint={t('Mark all read')}
					aria-label={t('Mark all read')}
					disabled={unread === 0}
					onclick={mark_all_read}
				>
					<Icon name="lucide:check-check" class="size-3.5" />
				</Button>
			</div>
		</div>
		{#if notices.error !== undefined || actionError !== null}<p
				class="shrink-0 border-b px-3 py-2 text-tiny text-destructive"
				role="alert"
			>
				{notices.error?.message ?? actionError}
			</p>{/if}
		<Scroll bind:ref={scrollEl} size="fill" name={t('Notifications')} fade={false}>
			{#if $notices === undefined && notices.error === undefined}
				<div
					role="status"
					aria-busy="true"
					class="grid h-full min-h-40 place-items-center px-3 py-8 text-tiny text-muted-foreground"
				>
					<span class="inline-flex items-center gap-2">
						<Spinner class="size-3.5" />{t('Loading…')}
					</span>
				</div>
			{:else if $notices !== undefined}
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<div
					role="group"
					aria-keyshortcuts="j k u"
					class="flex min-h-full flex-col"
					onkeydown={onListKey}
				>
					{#if visible.length === 0}
						<Stack
							align="center"
							justify="center"
							gap="xs"
							class="min-h-40 flex-1 px-4 py-8 text-center"
							data-notice-empty
						>
							<Icon name="lucide:inbox" class="mb-1 size-6 text-muted-foreground" />
							<p class="text-sm font-medium">
								{status === 'read'
									? t('No read notifications')
									: shown !== 'all'
										? t('Nothing new here')
										: unread > 0
											? t('No recent unread notifications')
											: read_count > 0
												? t('You’re all caught up')
												: t('No notifications yet')}
							</p>
							<p class="max-w-64 text-xs text-muted-foreground">
								{status === 'read'
									? t('Notifications you read will appear here.')
									: shown === 'all' && unread > 0
										? t('Older notifications are still included in your unread count.')
										: t('New notifications will appear here.')}
							</p>
						</Stack>
					{:else}
						{@render section(visible, status)}
					{/if}
				</div>
			{/if}
		</Scroll>
	</Popover.Content>
</Popover.Root>
