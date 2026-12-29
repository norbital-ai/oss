<!--
	Open phone & desktop PWA install landing page at `/install`: renders inside `<Access>` before or after
	sign-in, detects the active browser and device automatically via `classifyInstallDevice`, and presents
	tailored install steps, native 1-tap prompts, or a scannable phone QR code.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Icon, Qr, Spinner, cn, initials } from '@norbital-ai/ui';
	import { AccessCard } from '@norbital-ai/ui/brand';
	import { Stack } from '@norbital-ai/ui/layout';
	import { base, based } from './nav.ts';
	import {
		buildInstallUrl,
		classifyInstallDevice,
		type AndroidBrowser,
		type IosInAppBrowser,
		type IosOtherBrowser
	} from './install-device.kernel.ts';

	type BeforeInstallPromptEvent = Event & {
		readonly prompt: () => Promise<void>;
		readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>;
	};

	const isInstallPromptEvent = (event: Event): event is BeforeInstallPromptEvent =>
		'prompt' in event &&
		typeof event.prompt === 'function' &&
		'userChoice' in event &&
		event.userChoice instanceof Promise;

	const readStandalone = (): boolean => {
		if (typeof window === 'undefined') return false;
		const mediaStandalone =
			typeof window.matchMedia === 'function' &&
			window.matchMedia('(display-mode: standalone)').matches;
		const iosStandalone =
			typeof navigator !== 'undefined' &&
			'standalone' in navigator &&
			navigator.standalone === true;
		return mediaStandalone || iosStandalone;
	};

	type PromptState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'prompting' }
		| { readonly _tag: 'accepted' }
		| { readonly _tag: 'dismissed' };

	type CopyState =
		{ readonly _tag: 'idle' } | { readonly _tag: 'copied' } | { readonly _tag: 'failed' };

	type InstallStep = {
		readonly icon: string;
		readonly text: string;
	};

	let {
		t,
		workspace,
		logo,
		signed_in = false
	}: {
		t: (key: string) => string;
		workspace?: string | undefined;
		logo?: string | undefined;
		signed_in?: boolean;
	} = $props();

	let standalone = $state(readStandalone());
	let deferredPrompt = $state.raw<BeforeInstallPromptEvent | null>(null);
	let promptState = $state<PromptState>({ _tag: 'idle' });
	let copyState = $state<CopyState>({ _tag: 'idle' });
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
	const platform =
		typeof navigator !== 'undefined' &&
		'platform' in navigator &&
		typeof navigator.platform === 'string'
			? navigator.platform
			: '';
	const maxTouchPoints =
		typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number'
			? navigator.maxTouchPoints
			: 0;

	onMount(() => {
		standalone = readStandalone();
		const onBeforeInstallPrompt = (event: Event) => {
			if (!isInstallPromptEvent(event)) return;
			event.preventDefault();
			deferredPrompt = event;
			if (promptState._tag !== 'accepted') promptState = { _tag: 'idle' };
		};
		const onAppInstalled = () => {
			deferredPrompt = null;
			standalone = true;
			promptState = { _tag: 'accepted' };
		};
		const mediaQuery =
			typeof window.matchMedia === 'function'
				? window.matchMedia('(display-mode: standalone)')
				: null;
		const onMediaChange = (event: MediaQueryListEvent) => {
			if (event.matches) standalone = true;
		};

		window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
		window.addEventListener('appinstalled', onAppInstalled);
		mediaQuery?.addEventListener('change', onMediaChange);

		return () => {
			window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
			window.removeEventListener('appinstalled', onAppInstalled);
			mediaQuery?.removeEventListener('change', onMediaChange);
			if (copyTimer !== undefined) clearTimeout(copyTimer);
		};
	});

	const deviceState = $derived(
		classifyInstallDevice({
			userAgent,
			platform,
			maxTouchPoints,
			standalone,
			hasInstallPrompt: deferredPrompt !== null
		})
	);

	const installUrl = $derived(
		typeof location === 'undefined'
			? buildInstallUrl('', base())
			: buildInstallUrl(location.origin, base())
	);

	const workspaceName = $derived(workspace?.trim() || 'Norbital');
	const workspaceMonogram = $derived(initials(workspaceName) || 'N');

	const inAppLabel = (app: Exclude<IosInAppBrowser, 'other'>): string => {
		switch (app) {
			case 'wechat':
				return t('WeChat');
			case 'whatsapp':
				return t('WhatsApp');
			case 'line':
				return t('LINE');
			case 'instagram':
				return t('Instagram');
			case 'facebook':
				return t('Facebook');
			case 'telegram':
				return t('Telegram');
			case 'lark':
				return t('Lark');
			case 'slack':
				return t('Slack');
		}
	};

	const iosOtherBrowserSteps = (browser: IosOtherBrowser): readonly InstallStep[] => {
		const shareStep =
			browser === 'chrome'
				? t('Tap the Share icon in Chrome’s address bar.')
				: browser === 'firefox'
					? t('Tap the menu or Share icon in Firefox.')
					: browser === 'edge'
						? t('Tap the menu at the bottom of Edge and choose Share.')
						: t('Tap the Share button in your browser.');
		return [
			{ icon: 'lucide:share', text: shareStep },
			{ icon: 'lucide:plus-square', text: t('Scroll down, tap Add to Home Screen, then tap Add.') },
			{
				icon: 'lucide:compass',
				text: t('If Add to Home Screen does not appear, copy the link below and open it in Safari.')
			}
		];
	};

	const androidBrowserSteps = (browser: AndroidBrowser): readonly InstallStep[] => {
		switch (browser) {
			case 'chrome':
				return [
					{
						icon: 'lucide:ellipsis-vertical',
						text: t('Tap the ⋮ menu in the top-right corner of Chrome.')
					},
					{ icon: 'lucide:download', text: t('Tap Install app or Add to Home screen.') },
					{ icon: 'lucide:check', text: t('Tap Install to add it to your Home Screen.') }
				];
			case 'firefox':
				return [
					{ icon: 'lucide:ellipsis-vertical', text: t('Tap the ⋮ menu in Firefox.') },
					{ icon: 'lucide:download', text: t('Tap Install or Add to Home screen.') },
					{ icon: 'lucide:check', text: t('Confirm to add the app to your Home Screen.') }
				];
			case 'samsung':
				return [
					{ icon: 'lucide:menu', text: t('Tap the ≡ menu at the bottom of Samsung Internet.') },
					{ icon: 'lucide:plus-square', text: t('Tap Add page to, then choose Home screen.') },
					{ icon: 'lucide:check', text: t('Tap Add to place it on your Home Screen.') }
				];
			case 'other':
				return [
					{ icon: 'lucide:ellipsis-vertical', text: t('Open your browser menu.') },
					{ icon: 'lucide:download', text: t('Choose Install app or Add to Home screen.') },
					{ icon: 'lucide:check', text: t('Confirm to launch it from your Home Screen.') }
				];
		}
	};

	const heading = $derived.by(() => {
		if (deviceState.kind === 'installed') {
			return {
				title: t('Installed on this device'),
				description: t('This workspace is ready to launch directly from your Home Screen.')
			};
		}
		if (promptState._tag === 'accepted') {
			return {
				title: t('App installation started'),
				description: t('This workspace is ready to launch directly from your Home Screen.')
			};
		}
		switch (deviceState.kind) {
			case 'ios_in_app':
				return {
					title: t('Open in Safari first'),
					description:
						deviceState.app === 'other'
							? t(
									'In-app browsers cannot install Home Screen apps directly. Open this link in Safari first.'
								)
							: t(
									'{app} cannot install Home Screen apps directly. Open this link in Safari first.'
								).replace('{app}', inAppLabel(deviceState.app))
				};
			case 'ios_safari':
				return {
					title: t('Add to Home Screen'),
					description: t('Install this workspace for quick full-screen access on your device.')
				};
			case 'ios_other_browser':
				return {
					title: t('Add to Home Screen'),
					description: t(
						'Tap Share and choose Add to Home Screen (iOS 16.4+), or copy the link and open it in Safari if the option is unavailable.'
					)
				};
			case 'android_prompt':
				return {
					title: t('Install on this phone'),
					description: t('Add this workspace to your Home Screen for one-tap full-screen access.')
				};
			case 'android_browser':
				return {
					title: t('Install on this phone'),
					description:
						promptState._tag === 'dismissed'
							? t('You can still install this workspace anytime from your browser menu.')
							: t(
									'Follow these quick steps in your browser to add this workspace to your Home Screen.'
								)
				};
			case 'desktop_prompt':
				return {
					title: t('Install this workspace'),
					description: t(
						'Install directly on this computer, or scan the QR code to install on your phone.'
					)
				};
			case 'desktop_qr':
				return {
					title: t('Install on your phone'),
					description: t('Scan with your phone’s camera — auto-detects iPhone or Android.')
				};
		}
	});

	async function triggerInstall(): Promise<void> {
		const prompt = deferredPrompt;
		if (prompt === null || promptState._tag === 'prompting') return;
		promptState = { _tag: 'prompting' };
		try {
			await prompt.prompt();
			const choice = await prompt.userChoice;
			deferredPrompt = null;
			promptState = choice.outcome === 'accepted' ? { _tag: 'accepted' } : { _tag: 'dismissed' };
		} catch (error) {
			console.warn('[fuselage] Install prompt failed:', error);
			deferredPrompt = null;
			promptState = { _tag: 'dismissed' };
		}
	}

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

{#snippet stepList(steps: readonly InstallStep[])}
	<ol
		class="flex flex-col gap-3 rounded-lg border border-border bg-background/60 p-3.5"
		data-install-steps
	>
		{#each steps as step, index (step.text)}
			<li class="flex items-start gap-3">
				<span
					aria-hidden="true"
					class="grid size-8 shrink-0 place-items-center rounded-md border border-border/70 bg-muted/60 text-foreground"
				>
					<Icon name={step.icon} class="size-4" />
				</span>
				<div
					class="flex min-w-0 flex-1 items-start gap-2 pt-1 text-sm leading-snug text-foreground"
				>
					<span class="shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums">
						{index + 1}.
					</span>
					<span class="min-w-0 flex-1 break-words">{step.text}</span>
				</div>
			</li>
		{/each}
	</ol>
{/snippet}

{#snippet copyButton(variant: 'default' | 'outline')}
	<Button
		type="button"
		{variant}
		class="access-action min-h-11 w-full touch-manipulation"
		onclick={() => void copyInstallLink()}
		data-install-copy
	>
		<span class="grid place-items-center">
			<span
				class={cn(
					'col-start-1 row-start-1 inline-flex items-center justify-center gap-2',
					copyState._tag !== 'idle' && 'invisible'
				)}
				aria-hidden={copyState._tag !== 'idle'}
			>
				<Icon name="lucide:copy" class="size-4 shrink-0" />
				<span>{t('Copy link')}</span>
			</span>
			<span
				class={cn(
					'col-start-1 row-start-1 inline-flex items-center justify-center gap-2',
					copyState._tag !== 'copied' && 'invisible'
				)}
				aria-hidden={copyState._tag !== 'copied'}
			>
				<Icon name="lucide:check" class="size-4 shrink-0 text-success" />
				<span>{t('Link copied')}</span>
			</span>
			<span
				class={cn(
					'col-start-1 row-start-1 inline-flex items-center justify-center gap-2',
					copyState._tag !== 'failed' && 'invisible'
				)}
				aria-hidden={copyState._tag !== 'failed'}
			>
				<Icon name="lucide:info" class="size-4 shrink-0 text-destructive" />
				<span>{t('Could not copy link')}</span>
			</span>
		</span>
	</Button>
	<span class="sr-only" aria-live="polite">
		{#if copyState._tag === 'copied'}
			{t('Link copied')}
		{:else if copyState._tag === 'failed'}
			{t('Could not copy link')}
		{/if}
	</span>
	{#if copyState._tag === 'failed'}
		<div class="rounded-md border border-border bg-muted/50 p-2.5 text-xs">
			<p class="mb-1 text-muted-foreground">
				{t('Copy this link manually and open it in Safari:')}
			</p>
			<p class="select-all break-all font-mono text-foreground">{installUrl}</p>
		</div>
	{/if}
{/snippet}

{#snippet promptInstallButton(label: string)}
	{@const prompting = promptState._tag === 'prompting'}
	<Button
		type="button"
		class="access-action min-h-11 w-full touch-manipulation"
		disabled={prompting}
		onclick={() => void triggerInstall()}
		data-install-prompt
	>
		<span class="grid place-items-center">
			<span
				class={cn(
					'col-start-1 row-start-1 inline-flex items-center justify-center gap-2',
					prompting && 'invisible'
				)}
				aria-hidden={prompting}
			>
				<Icon name="lucide:download" class="size-4 shrink-0" />
				<span>{label}</span>
			</span>
			<span
				class={cn(
					'col-start-1 row-start-1 inline-flex items-center justify-center gap-2',
					!prompting && 'invisible'
				)}
				aria-hidden={!prompting}
			>
				<Spinner class="size-4 shrink-0" />
				<span>{t('Installing…')}</span>
			</span>
		</span>
	</Button>
{/snippet}

<Stack gap="md" class="min-w-0" data-install-device={deviceState.kind}>
	<header class="flex min-w-0 items-center gap-3">
		{#if logo}
			<img
				src={logo}
				alt=""
				width="40"
				height="40"
				class="size-10 shrink-0 rounded-lg border border-border bg-card object-cover"
			/>
		{:else}
			<span
				aria-hidden="true"
				class="grid size-10 shrink-0 place-items-center rounded-lg border border-border bg-muted text-sm font-semibold text-foreground"
			>
				{workspaceMonogram}
			</span>
		{/if}
		<div class="min-w-0 flex-1">
			<p class="text-overline">{t('Install app')}</p>
			<p class="break-words text-base font-medium text-foreground">{workspaceName}</p>
		</div>
	</header>

	<AccessCard title={heading.title} description={heading.description}>
		{#if deviceState.kind === 'installed' || promptState._tag === 'accepted'}
			<div class="flex flex-col gap-3">
				<div
					role="status"
					class="inline-flex w-fit items-center gap-2 rounded-full border border-success/30 bg-success/10 px-3 py-1 text-xs font-medium text-success"
				>
					<Icon name="lucide:circle-check" class="size-4 shrink-0" />
					<span>{t('Installed on this device')}</span>
				</div>
				<Button
					href={based('/')}
					data-sveltekit-reload={signed_in ? undefined : ''}
					class="access-action min-h-11 w-full touch-manipulation"
				>
					{t('Open workspace')}
				</Button>
			</div>
		{:else if deviceState.kind === 'ios_in_app'}
			<div class="flex flex-col gap-3">
				<div
					role="note"
					class="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs leading-relaxed text-foreground"
				>
					<Icon name="lucide:info" class="mt-0.5 size-4 shrink-0 text-warning" />
					<p class="min-w-0 flex-1 break-words">{heading.description}</p>
				</div>
				{@render copyButton('default')}
				{@render stepList([
					{
						icon: 'lucide:ellipsis',
						text: t(
							'Tap ⋯ in the corner and choose Open in Safari, or paste the copied link into Safari.'
						)
					},
					{
						icon: 'lucide:share',
						text: t('In Safari, tap the Share button at the bottom of the screen.')
					},
					{
						icon: 'lucide:plus-square',
						text: t('Scroll down, tap Add to Home Screen, then tap Add.')
					}
				])}
			</div>
		{:else if deviceState.kind === 'ios_safari'}
			{@render stepList([
				{
					icon: 'lucide:share',
					text:
						deviceState.formFactor === 'ipad'
							? t('Tap the Share button in the top bar of Safari.')
							: t('Tap the Share button at the bottom of Safari.')
				},
				{
					icon: 'lucide:plus-square',
					text: t('Scroll down and tap Add to Home Screen.')
				},
				{
					icon: 'lucide:check',
					text: t('Tap Add to launch full-screen from your Home Screen.')
				}
			])}
		{:else if deviceState.kind === 'ios_other_browser'}
			<div class="flex flex-col gap-3">
				{@render stepList(iosOtherBrowserSteps(deviceState.browser))}
				{@render copyButton('outline')}
			</div>
		{:else if deviceState.kind === 'android_prompt'}
			{@render promptInstallButton(t('Install app'))}
		{:else if deviceState.kind === 'android_browser'}
			{@render stepList(androidBrowserSteps(deviceState.browser))}
		{:else if deviceState.kind === 'desktop_prompt'}
			<div class="flex flex-col gap-4">
				{@render promptInstallButton(t('Install on this computer'))}
				<div class="flex flex-col items-center gap-3 border-t border-border pt-4 text-center">
					<!-- Scanners need a white quiet zone, so the code stays on white in both themes. -->
					<div class="rounded-lg border border-border/60 bg-white p-2.5 shadow-xs">
						<Qr
							value={installUrl}
							size={184}
							alt={t('QR code to install {workspace} on your phone').replace(
								'{workspace}',
								workspaceName
							)}
							class="block rounded-xs"
						/>
					</div>
					<p class="max-w-xs text-xs text-muted-foreground">
						{t('Scan with your phone’s camera — auto-detects iPhone or Android.')}
					</p>
					{@render copyButton('outline')}
				</div>
			</div>
		{:else}
			<div class="flex flex-col items-center gap-3 text-center">
				<!-- Scanners need a white quiet zone, so the code stays on white in both themes. -->
				<div class="rounded-lg border border-border/60 bg-white p-3 shadow-xs">
					<Qr
						value={installUrl}
						size={200}
						alt={t('QR code to install {workspace} on your phone').replace(
							'{workspace}',
							workspaceName
						)}
						class="block rounded-xs"
					/>
				</div>
				{@render copyButton('outline')}
			</div>
		{/if}

		{#if deviceState.kind !== 'installed' && promptState._tag !== 'accepted'}
			<div class="pt-1 text-center">
				<a
					href={based('/')}
					data-sveltekit-reload={signed_in ? undefined : ''}
					data-install-open-browser
					class="inline-flex min-h-11 items-center justify-center rounded-md px-3 text-sm text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{t('Open in browser instead')}
				</a>
			</div>
		{/if}
	</AccessCard>
</Stack>
