<!--
	Personal settings at `/personal/settings/{preferences,notifications,memory[/<id>],browser}`:
	language, appearance and browser audio chimes; the channels notices also go out on; personal Norbius memory;
	and host-served browser sign-ins.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { onMount } from 'svelte';
	import { Button, Icon, Qr, Tabs, cn, type UiContext } from '@norbital-ai/ui';
	import { create_radio_group } from '@norbital-ai/ui/behaviors';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { ShellApi } from '../api-types.ts';
	import { LOCALES, languageLabel } from '../i18n.ts';
	import { buildInstallUrl } from '../install-device.kernel.ts';
	import { base, based, type PersonalSettingsSubRoute, type ShellBoot } from '../nav.ts';
	import type { SoundStatus } from '../sounds.ts';
	import { THEMES, type Theme } from '../theme.ts';
	import type { NotificationLinkCode } from '../../protocol/schema.ts';
	import Memory from '../agent/Memory.svelte';
	import ChannelList from '../notifications/ChannelList.svelte';
	import SystemPage from '../SystemPage.svelte';
	import Sounds from './Sounds.svelte';
	import organizationBanner from '../assets/banners/organization.jpg';

	let {
		ctx,
		api,
		sub,
		on_navigate,
		locale,
		languages,
		on_locale,
		theme,
		on_theme,
		chimes,
		sound_status,
		on_chimes,
		on_test_sound,
		notifications,
		has_memory,
		browser,
		t
	}: {
		ctx?: UiContext | undefined;
		api: ShellApi;
		sub: PersonalSettingsSubRoute;
		on_navigate: (href: string, replace?: boolean) => void;
		locale: string;
		languages?: readonly string[] | undefined;
		on_locale: (locale: string) => void;
		theme: Theme;
		on_theme: (theme: Theme) => void;
		chimes: boolean;
		sound_status: SoundStatus;
		on_chimes: (enabled: boolean) => void;
		on_test_sound: () => void;
		/** A staff member's notification channels and what changes them; nobody else has the tab. */
		notifications?:
			| (NonNullable<ShellBoot['notifications']> & {
					readonly busy: string | null;
					readonly link: (NotificationLinkCode & { readonly channel: string }) | null;
					readonly on_toggle: (channel: string, on: boolean) => void;
					readonly on_link: (channel: string) => void;
					readonly on_refresh: () => void;
			  })
			| undefined;
		has_memory: boolean;
		browser?: string | undefined;
		t: (key: string) => string;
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
		on_change: (code) => on_locale(code)
	});
	const themeRadio = create_radio_group({
		items: () => THEMES,
		value: () => theme,
		orientation: 'horizontal',
		on_change: (next) => {
			const match = THEMES.find((x) => x === next);
			if (match !== undefined) on_theme(match);
		}
	});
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

	const availableTabs = $derived.by(() => {
		const list: ('preferences' | 'notifications' | 'memory' | 'browser')[] = ['preferences'];
		if (notifications !== undefined) list.push('notifications');
		if (has_memory) list.push('memory');
		if (browser !== undefined) list.push('browser');
		return list;
	});
	const activeTab = $derived(availableTabs.includes(sub.kind) ? sub.kind : 'preferences');

	type CopyState =
		{ readonly _tag: 'idle' } | { readonly _tag: 'copied' } | { readonly _tag: 'failed' };

	let copyState = $state<CopyState>({ _tag: 'idle' });
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	onMount(() => {
		return () => {
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	const installUrl = $derived(
		typeof location === 'undefined'
			? buildInstallUrl('', base())
			: buildInstallUrl(location.origin, base())
	);

	async function copyInstallLink(): Promise<void> {
		if (copyTimer !== undefined) {
			clearTimeout(copyTimer);
			copyTimer = undefined;
		}
		let ok = false;
		if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
			try {
				await navigator.clipboard.writeText(installUrl);
				ok = true;
			} catch (error) {
				console.warn('[fuselage] Clipboard write failed:', error);
			}
		}
		copyState = ok ? { _tag: 'copied' } : { _tag: 'failed' };
		copyTimer = setTimeout(() => {
			copyState = { _tag: 'idle' };
			copyTimer = undefined;
		}, 2500);
	}
</script>

{#snippet preferencesTab()}
	<Scroll name="personal-preferences" size="fill">
		<div class="flex w-full flex-col gap-5 pb-4 text-xs">
			<div
				class={cn('grid gap-5', availableLanguages.length > 1 && 'md:grid-cols-2 md:items-start')}
			>
				{#if availableLanguages.length > 1}
					<section class="flex flex-col gap-2">
						<p class="text-overline">{t('Language')}</p>
						<div
							{...langRadio.root_attrs()}
							aria-label={t('Language')}
							class="grid gap-2 sm:grid-cols-2"
							data-personal-language
						>
							{#each availableLanguages as code (code)}
								{@const selected = code === activeLanguage}
								<button
									{...langRadio.item_attrs(code)}
									{@attach langRadio.item(code)}
									onclick={() => on_locale(code)}
									type="button"
									class={cn(
										'flex items-center justify-between gap-2 rounded-control border px-3 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
										selected
											? 'border-primary bg-accent/60 font-medium'
											: 'border-border hover:bg-accent/40'
									)}
								>
									<span class="truncate">{languageLabel(code)}</span>
									{#if selected}<Icon
											name="lucide:check"
											class="size-3.5 shrink-0 text-primary"
										/>{/if}
								</button>
							{/each}
						</div>
					</section>
				{/if}

				<section class="flex flex-col gap-2">
					<p class="text-overline">{t('Appearance')}</p>
					<div
						{...themeRadio.root_attrs()}
						aria-label={t('Appearance')}
						class="grid grid-cols-3 gap-2"
						data-personal-theme
					>
						{#each THEMES as x (x)}
							{@const selected = theme === x}
							<button
								{...themeRadio.item_attrs(x)}
								{@attach themeRadio.item(x)}
								type="button"
								class={cn(
									'flex items-center justify-center gap-2 rounded-control border px-3 py-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
									selected
										? 'border-primary bg-accent/60 font-medium'
										: 'border-border hover:bg-accent/40'
								)}
							>
								<Icon name={THEME_ICON[x]} class="size-3.5 shrink-0" />
								<span>{t(THEME_LABEL[x])}</span>
							</button>
						{/each}
					</div>
				</section>
			</div>

			<div class="border-t border-border/60 pt-4">
				<Sounds
					enabled={chimes}
					status={sound_status}
					on_change={on_chimes}
					on_test={on_test_sound}
					{t}
				/>
			</div>

			<div class="border-t border-border/60 pt-4">
				<section class="flex flex-col gap-3" data-personal-install-phone>
					<p class="text-overline">{t('Install on phone')}</p>
					<div class="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
						<!-- Scanners need a white quiet zone, so the code stays on white in both themes. -->
						<div class="shrink-0 rounded-lg border border-border/60 bg-white p-2 shadow-xs">
							<Qr
								value={installUrl}
								size={148}
								alt={t('QR code to install this workspace on your phone')}
								class="block rounded-xs"
							/>
						</div>
						<div class="flex min-w-0 flex-1 flex-col gap-2">
							<p class="font-medium text-foreground">{t('Open this workspace as an app')}</p>
							<p class="text-meta">
								{t(
									'Scan with your phone camera to install this workspace as an app. Instructions adapt automatically for iPhone and Android.'
								)}
							</p>
							<div class="flex flex-wrap items-center gap-2 pt-0.5">
								<Button
									type="button"
									variant="outline"
									class="min-h-11 touch-manipulation sm:min-h-8"
									onclick={() => void copyInstallLink()}
									data-personal-install-copy
								>
									<span class="grid place-items-center">
										<span
											class={cn(
												'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
												copyState._tag !== 'idle' && 'invisible'
											)}
											aria-hidden={copyState._tag !== 'idle'}
										>
											<Icon name="lucide:copy" class="size-3.5 shrink-0" />
											<span>{t('Copy link')}</span>
										</span>
										<span
											class={cn(
												'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
												copyState._tag !== 'copied' && 'invisible'
											)}
											aria-hidden={copyState._tag !== 'copied'}
										>
											<Icon name="lucide:check" class="size-3.5 shrink-0 text-success" />
											<span>{t('Link copied')}</span>
										</span>
										<span
											class={cn(
												'col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5',
												copyState._tag !== 'failed' && 'invisible'
											)}
											aria-hidden={copyState._tag !== 'failed'}
										>
											<Icon name="lucide:info" class="size-3.5 shrink-0 text-destructive" />
											<span>{t('Could not copy link')}</span>
										</span>
									</span>
								</Button>
								<Button
									type="button"
									variant="outline"
									class="min-h-11 touch-manipulation sm:min-h-8"
									onclick={() => on_navigate('/install')}
									data-personal-install-guide
								>
									<Icon name="lucide:smartphone" class="size-3.5 shrink-0" />
									<span>{t('Open install guide')}</span>
								</Button>
							</div>
							<span class="sr-only" aria-live="polite">
								{#if copyState._tag === 'copied'}
									{t('Link copied')}
								{:else if copyState._tag === 'failed'}
									{t('Could not copy link')}
								{/if}
							</span>
						</div>
					</div>
				</section>
			</div>
		</div>
	</Scroll>
{/snippet}

{#snippet notificationsTab()}
	<Scroll name="personal-notifications" size="fill">
		<div class="w-full pb-4 text-xs">
			{#if notifications !== undefined}
				<ChannelList
					channels={notifications.channels}
					intro={t(
						'Every notification arrives in the app. Switch on where else it should reach you.'
					)}
					busy={notifications.busy}
					on_toggle={notifications.on_toggle}
					on_link={notifications.on_link}
					link={notifications.link}
					on_refresh={notifications.on_refresh}
					{t}
				/>
			{/if}
		</div>
	</Scroll>
{/snippet}

{#snippet memoryTab()}
	<Memory
		{ctx}
		{api}
		load={() =>
			api.agent.memory().pipe(
				Effect.map(({ notes }) => ({
					notes: notes.filter((note) => note.scope === 'personal')
				}))
			)}
		create="personal"
		selected={sub.kind === 'memory' ? (sub.id ?? null) : null}
		on_select={(id) =>
			on_navigate(
				id === null
					? '/personal/settings/memory'
					: `/personal/settings/memory/${encodeURIComponent(id)}`
			)}
		about="Norbius reads these in every chat with you. Your administrators can see and manage them too, and you can ask Norbius to remember or forget something."
		{locale}
		{t}
	/>
{/snippet}

{#snippet browserTab()}
	{#if browser !== undefined}
		<Scroll name="personal-browser" size="fill">
			<section
				class="flex w-full flex-wrap items-center justify-between gap-3 pb-4 text-xs"
				data-browser-sign-ins
			>
				<Inline align="start" gap="sm" class="min-w-0 flex-1">
					<Icon name="lucide:globe" class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
					<Stack gap="xs" class="min-w-0 flex-1">
						<p class="font-medium text-foreground">{t('Sites Norbius can read as you')}</p>
						<p class="text-meta">
							{t(
								'Sign in to a site by hand and allow it. Norbius asks you before it changes anything there.'
							)}
						</p>
					</Stack>
				</Inline>
				<Button variant="outline" href={`${based(browser)}?lang=${locale}`} data-sveltekit-reload>
					{t('Open')}
				</Button>
			</section>
		</Scroll>
	{/if}
{/snippet}

<SystemPage
	name="personal-settings"
	title={t('Personal settings')}
	icon="lucide:sliders-horizontal"
	banner={organizationBanner}
	description={t('Your language, appearance, notifications, Norbius memory and browser sign-ins.')}
	bounded
>
	<Tabs
		class="min-h-0 flex-1"
		value={activeTab}
		on_value_change={(next) => on_navigate(`/personal/settings/${next}`)}
		tabs={[
			{
				name: 'preferences',
				title: t('Preferences'),
				icon: 'lucide:sliders-horizontal',
				body: preferencesTab
			},
			...(notifications !== undefined
				? [
						{
							name: 'notifications',
							title: t('Notifications'),
							icon: 'lucide:bell',
							body: notificationsTab
						}
					]
				: []),
			...(has_memory
				? [{ name: 'memory', title: t('Memory'), icon: 'lucide:brain', body: memoryTab }]
				: []),
			...(browser !== undefined
				? [
						{
							name: 'browser',
							title: t('Browser sign-ins'),
							icon: 'lucide:globe',
							body: browserTab
						}
					]
				: [])
		]}
	/>
</SystemPage>
