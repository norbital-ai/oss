<!--
@component
	`AccessFrame`: the one access look — Fuselage's sign-in and invitation, and a host's workspace picker. The
	Norbius band behind, the Norbital mark and environment badge, the language and theme switches and the "secure access"
	overline, then one content-sized card. Every string is the caller's, in its own locale.
-->
<svelte:options runes />

<script lang="ts">
	import type { Snippet } from 'svelte';
	import logo from '../../assets/logo.svg';
	import { create_radio_group } from '../behaviors/index.js';
	import Badge from '../primitives/badge/badge.svelte';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { watchKeyboard } from '../primitives/sheet/keyboard.js';
	import { cn, ui_text, ui_text_for } from '../primitives/utils.js';
	import { Bound, Center, Frame, Imposter, Inline, Stack } from '../layout/index.js';
	import NorbiusField from './norbius-field.svelte';

	/** Keep the shared access card continuous when its page or form step changes. */
	function accessHeight(content: HTMLElement) {
		const panel = content.parentElement;
		if (panel === null) return;
		const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
		let animation: Animation | undefined;
		const measure = () => {
			const style = getComputedStyle(panel);
			const natural =
				content.getBoundingClientRect().height +
				Number.parseFloat(style.borderTopWidth) +
				Number.parseFloat(style.borderBottomWidth);
			return Math.min(natural, Number.parseFloat(style.maxBlockSize) || natural);
		};
		let height = measure();
		const resize = () => {
			const next = measure();
			if (Math.abs(next - height) < 1) return;
			const from = animation ? panel.getBoundingClientRect().height : height;
			animation?.cancel();
			height = next;
			if (reduced.matches || typeof panel.animate !== 'function') return;
			animation = panel.animate([{ height: `${from}px` }, { height: `${next}px` }], {
				duration: 240,
				easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
			});
		};
		const observer = new ResizeObserver(resize);
		observer.observe(content);
		const motionChanged = () => {
			if (reduced.matches) animation?.cancel();
		};
		reduced.addEventListener('change', motionChanged);
		window.addEventListener('resize', resize);
		return () => {
			observer.disconnect();
			reduced.removeEventListener('change', motionChanged);
			window.removeEventListener('resize', resize);
			animation?.cancel();
		};
	}

	let {
		environment,
		environment_label,
		home,
		languages,
		locale,
		on_locale,
		dark,
		on_theme,
		labels,
		wide = false,
		children,
		footer
	}: {
		/** The deploy environment: nothing in production, `development` reads `local`, anything else as itself. */
		environment?: string | null | undefined;
		/** Optional localized label for the environment badge. */
		environment_label?: string | undefined;
		/** Where the mark links, if anywhere. */
		home?: string | undefined;
		/** Available languages (`code` + native `label`); the Globe switcher renders when more than one is offered. */
		languages: readonly { readonly code: string; readonly label: string }[];
		/** Currently active locale tag. */
		locale: string;
		/** A language was selected from the Globe menu; the caller switches to `code`. */
		on_locale: (code: string) => void;
		/** The current theme is dark: the theme switch offers light. */
		dark: boolean;
		/** The theme switch was pressed; the caller toggles `dark`. */
		on_theme: () => void;
		/** The chrome's accessible names and the overline, in the caller's locale. */
		labels: { switchLanguage: string; lightMode: string; darkMode: string; secureAccess: string };
		/** A full-measure card instead of the narrow one. Default false. */
		wide?: boolean;
		/** The card's content. */
		children: Snippet;
		/** Navigation below the card, such as changing workspace. */
		footer?: Snippet | undefined;
	} = $props();

	let langOpen = $state(false);
	const activeCode = $derived.by(() => {
		const norm = locale.toLowerCase();
		const exact = languages.find((item) => item.code.toLowerCase() === norm);
		if (exact !== undefined) return exact.code;
		const primary = norm.split('-')[0] ?? norm;
		return (
			languages.find((item) => item.code.toLowerCase() === primary)?.code ?? languages[0]?.code
		);
	});

	const langRadio = create_radio_group({
		items: () => languages.map((item) => item.code),
		value: () => activeCode ?? '',
		orientation: 'vertical',
		on_change: (code) => {
			langOpen = false;
			on_locale(code);
		}
	});

	const t = ui_text();
	$effect(() => {
		watchKeyboard();
	});
	const badge = $derived.by(() => {
		const e = environment?.trim() ?? '';
		if (e === '' || e === 'production') return null;
		const kind = e === 'development' ? 'local' : e;
		const localized = ui_text_for(locale);
		const label =
			environment_label ??
			(kind === 'local'
				? (localized.envLocal ?? t('envLocal'))
				: kind === 'staging'
					? (localized.envStaging ?? t('envStaging'))
					: kind === 'preview'
						? (localized.envPreview ?? t('envPreview'))
						: kind);
		return { kind, label };
	});
</script>

<Bound clip size="fill" class="access-frame">
	<div class="access-backdrop"><NorbiusField /></div>

	<Center
		measure={wide ? 'full' : 'narrow'}
		layout="stack"
		justify="center"
		class={['access-content', wide && 'access-content-wide']}
	>
		<Imposter placement="top" class="access-header">
			<Inline as="header" justify="between" gap="md" class="access-header-content">
				<Inline
					as={home === undefined ? 'div' : 'a'}
					href={home}
					gap="sm"
					align="center"
					class="access-brand w-fit rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
				>
					<Frame as="span" ratio="square" class="access-mark">
						<img src={logo} alt="" aria-hidden="true" class="size-full" />
					</Frame>
					<span class="text-sm font-semibold">Norbital</span>
					{#if badge !== null}
						<Badge
							variant={badge.kind === 'staging' ? 'warning' : 'outline'}
							data-testid="environment-badge">{badge.label}</Badge
						>
					{/if}
				</Inline>
				<Inline gap="xs" align="center">
					{#if languages.length > 1}
						<Popover.Root bind:open={langOpen}>
							<Popover.Trigger>
								{#snippet child({ props })}
									<button
										{...props}
										type="button"
										aria-label={labels.switchLanguage}
										data-testid="access-language-trigger"
										class="grid size-11 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-foreground"
									>
										<Icon name="lucide:globe" class="size-4" />
									</button>
								{/snippet}
							</Popover.Trigger>
							<Popover.Content align="end" side_offset={6} class="w-44 p-1">
								<div
									{...langRadio.root_attrs()}
									aria-label={labels.switchLanguage}
									class="flex flex-col gap-0.5"
								>
									{#each languages as item (item.code)}
										{@const active = item.code === activeCode}
										<button
											{...langRadio.item_attrs(item.code)}
											{@attach langRadio.item(item.code)}
											class={cn(
												'flex min-h-11 w-full items-center gap-2 rounded-sm px-2 text-left text-sm outline-hidden transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring',
												active && 'font-medium text-foreground'
											)}
										>
											<span class="min-w-0 flex-1 truncate">{item.label}</span>
											{#if active}
												<Icon name="lucide:check" class="size-3.5 shrink-0" />
											{/if}
										</button>
									{/each}
								</div>
							</Popover.Content>
						</Popover.Root>
					{/if}
					<button
						type="button"
						onclick={on_theme}
						aria-label={dark ? labels.lightMode : labels.darkMode}
						data-testid="access-theme-trigger"
						class="grid size-11 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
					>
						<Icon name={dark ? 'lucide:sun' : 'lucide:moon'} class="size-4" />
					</button>
					<p class="text-overline hidden sm:block">{labels.secureAccess}</p>
				</Inline>
			</Inline>
		</Imposter>
		<Stack as="main" gap="none" style={`--access-footer-space: ${footer ? '3.25rem' : '0px'}`}>
			<section class="access-panel">
				<div class="access-panel-body" {@attach accessHeight}>
					{@render children()}
				</div>
			</section>
			{@render footer?.()}
		</Stack>
	</Center>
</Bound>
