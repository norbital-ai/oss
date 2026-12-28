<!--
	Personal settings at `/personal/settings/{preferences,notifications,memory[/<id>],browser}`:
	language, appearance and browser audio chimes; delivery channel and alerts; personal Norbius memory;
	and host-served browser sign-ins.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { Button, Icon, Surface, Tabs, cn } from '@norbital-ai/ui';
	import { create_radio_group } from '@norbital-ai/ui/behaviors';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { ShellApi } from '../api-types.ts';
	import { LOCALES, languageLabel } from '../i18n.ts';
	import { based, type PersonalSettingsSubRoute, type ShellBoot } from '../nav.ts';
	import type { SoundStatus } from '../sounds.ts';
	import { THEMES, type Theme } from '../theme.ts';
	import Memory from '../agent/Memory.svelte';
	import SystemPage from '../SystemPage.svelte';
	import Sounds from './Sounds.svelte';
	import organizationBanner from '../assets/banners/organization.jpg';

	let {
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
		notifications?:
			| (NonNullable<ShellBoot['notifications']> & {
					readonly saving?: boolean;
					readonly on_channel: (channel: 'email' | 'sms') => void;
					readonly on_approvals: (approvals: boolean) => void;
					readonly on_alerts: (alerts: boolean) => void;
					readonly on_bulletin: (bulletin: boolean) => void;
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
			availableLanguages.find((l) => l.toLowerCase() === primary) ??
			availableLanguages[0] ??
			'en'
		);
	});
	const langRadio = create_radio_group({
		items: () => availableLanguages,
		value: () => activeLanguage,
		orientation: 'vertical',
		on_change: (code) => {
			if (code !== activeLanguage) on_locale(code);
		}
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
</script>

{#snippet preferencesTab()}
	<Scroll name="personal-preferences" size="fill" layout="stack" gap="lg">
		<div class="flex max-w-xl flex-col gap-6">
			{#if availableLanguages.length > 1}
				<Stack gap="sm">
					<p class="text-xs font-medium text-foreground">{t('Language')}</p>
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
								type="button"
								class={cn(
									'flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
									selected ? 'border-primary bg-accent/60 font-medium' : 'border-border hover:bg-accent/40'
								)}
							>
								<span class="truncate">{languageLabel(code)}</span>
								{#if selected}<Icon name="lucide:check" class="size-4 shrink-0 text-primary" />{/if}
							</button>
						{/each}
					</div>
				</Stack>
			{/if}

			<Stack gap="sm">
				<p class="text-xs font-medium text-foreground">{t('Appearance')}</p>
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
								'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
								selected ? 'border-primary bg-accent/60 font-medium' : 'border-border hover:bg-accent/40'
							)}
						>
							<Icon name={THEME_ICON[x]} class="size-4 shrink-0" />
							<span>{t(THEME_LABEL[x])}</span>
						</button>
					{/each}
				</div>
			</Stack>

			<div class="h-px bg-border"></div>

			<Sounds
				section="preferences"
				enabled={chimes}
				status={sound_status}
				on_change={on_chimes}
				on_test={on_test_sound}
				{t}
			/>
		</div>
	</Scroll>
{/snippet}

{#snippet notificationsTab()}
	<Scroll name="personal-notifications" size="fill" layout="stack" gap="lg">
		<div class="max-w-xl">
			<Sounds
				section="notifications"
				enabled={chimes}
				status={sound_status}
				on_change={on_chimes}
				on_test={on_test_sound}
				{notifications}
				{t}
			/>
		</div>
	</Scroll>
{/snippet}

{#snippet memoryTab()}
	<Memory
		{api}
		load={() =>
			api.agent
				.memory()
				.pipe(
					Effect.map(({ notes }) => ({
						notes: notes.filter((note) => note.scope === 'personal')
					}))
				)}
		create="personal"
		selected={sub.kind === 'memory' ? (sub.id ?? null) : null}
		on_select={(id) =>
			on_navigate(
				id === null ? '/personal/settings/memory' : `/personal/settings/memory/${encodeURIComponent(id)}`
			)}
		about="Norbius reads these in every chat with you. Your administrators can see and manage them too, and you can ask Norbius to remember or forget something."
		{locale}
		{t}
	/>
{/snippet}

{#snippet browserTab()}
	{#if browser !== undefined}
		<Scroll name="personal-browser" size="fill" layout="stack" gap="md">
			<div class="max-w-2xl">
				<Surface
					as="section"
					tone="card"
					padding="none"
					radius="overlay"
					class="min-w-0"
					data-browser-sign-ins
				>
					<Inline align="start" gap="sm" class="p-4">
						<span
							class="grid size-9 shrink-0 place-items-center rounded-control border border-border bg-background"
						>
							<Icon name="lucide:globe" class="size-5" />
						</span>
						<Stack gap="xs" class="min-w-0 flex-1">
							<p class="text-sm font-medium text-foreground">{t('Sites Norbius can read as you')}</p>
							<p class="text-meta">
								{t(
									'Sign in to a site by hand and allow it. Norbius asks you before it changes anything there.'
								)}
							</p>
						</Stack>
						<Button variant="outline" href={`${based(browser)}?lang=${locale}`} data-sveltekit-reload>
							{t('Open')}
						</Button>
					</Inline>
				</Surface>
			</div>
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
			{ name: 'preferences', title: t('Preferences'), icon: 'lucide:sliders-horizontal', body: preferencesTab },
			...(notifications !== undefined
				? [{ name: 'notifications', title: t('Notifications'), icon: 'lucide:bell', body: notificationsTab }]
				: []),
			...(has_memory
				? [{ name: 'memory', title: t('Memory'), icon: 'lucide:brain', body: memoryTab }]
				: []),
			...(browser !== undefined
				? [{ name: 'browser', title: t('Browser sign-ins'), icon: 'lucide:globe', body: browserTab }]
				: [])
		]}
	/>
</SystemPage>
