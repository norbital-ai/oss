<!--
	Sign-in: a six-digit code, emailed or texted (a page runs the same two steps on-page through `fuselage.session`), on ui's
	`AccessCard`: which workspace, then Gmail-style saved accounts / address step, then the code step with an account pill.
	When hosted with platform SSO (`sso`), email-only sign-in hands off to the platform origin so one proven identity carries
	across every workspace.
-->
<script lang="ts">
	import { observe_once, fork } from '@norbital-ai/ui/effect';
	import { Effect, Option, Schema } from 'effect';
	import { onMount, tick } from 'svelte';
	import { Frame, Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import {
		Button,
		cn,
		Icon,
		initials,
		Input,
		Label,
		PhoneInput,
		PinInput,
		Popover,
		Spinner,
		type UiContext
	} from '@norbital-ai/ui';
	import { AccessCard } from '@norbital-ai/ui/brand';
	import { based, picker_frame } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';

	const RECENT_KEY = 'fuselage.signin.recent';
	const MAX_RECENT = 5;
	const RecentList = Schema.fromJsonString(Schema.Array(Schema.String));

	const readRecent = (): readonly string[] => {
		const raw = Option.getOrNull(
			Option.liftThrowable(() =>
				typeof localStorage === 'undefined' ? null : localStorage.getItem(RECENT_KEY)
			)()
		);
		if (raw === null) return [];
		const list = Option.getOrElse(Schema.decodeUnknownOption(RecentList)(raw), () => []);
		const seen = new Set<string>();
		const out: string[] = [];
		for (const item of list) {
			const normalized = item.trim();
			if (normalized.length === 0 || normalized.length > 320) continue;
			const key = normalized.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(normalized);
			if (out.length >= MAX_RECENT) break;
		}
		return out;
	};

	const saveRecent = (address: string): readonly string[] => {
		const trimmed = address.trim();
		if (trimmed.length === 0 || trimmed.length > 320) return readRecent();
		const key = trimmed.toLowerCase();
		const next = [trimmed, ...readRecent().filter((entry) => entry.toLowerCase() !== key)].slice(
			0,
			MAX_RECENT
		);
		Option.liftThrowable(() => {
			if (typeof localStorage !== 'undefined')
				localStorage.setItem(RECENT_KEY, JSON.stringify(next));
		})();
		return next;
	};

	const removeRecent = (address: string): readonly string[] => {
		const key = address.trim().toLowerCase();
		const next = readRecent().filter((entry) => entry.toLowerCase() !== key);
		Option.liftThrowable(() => {
			if (typeof localStorage !== 'undefined')
				localStorage.setItem(RECENT_KEY, JSON.stringify(next));
		})();
		return next;
	};

	/** Named under "Signing in to": the workspace's display name; `handle`, the tenant handle, only when it has none. */
	let {
		api,
		t,
		next,
		address: given = '',
		workspace,
		handle,
		sso,
		on_sso,
		apex,
		dark = false,
		locale = 'en',
		booted = true,
		on_ready
	}: {
		api: ShellApi;
		t: (key: string) => string;
		next: string;
		address?: string;
		workspace?: string | undefined;
		handle?: string | undefined;
		/** Optional host SSO entry URL: email-only workspaces hand sign-in to the platform origin. */
		sso?: string | undefined;
		on_sso?: (href: string) => void;
		/** The host's workspace picker, which also draws the account an email sign-in would use (`picker_frame`). */
		apex?: string | undefined;
		dark?: boolean;
		locale?: string;
		/** Whether the workspace has answered: before that its name and `sso` are not known. */
		booted?: boolean;
		/** The card that stays is drawn. Never called when sign-in goes straight on to the host. */
		on_ready?: () => void;
	} = $props();

	const methods = observe_once(() => api.methods());
	// Until the methods are read, and if the read fails, sign-in is by email.
	const byEmail = $derived(methods.current?.email ?? true);
	const byPhone = $derived(methods.current?.phone ?? false);
	// svelte-ignore state_referenced_locally
	let mode = $state<'email' | 'phone' | null>(
		given === '' ? null : given.includes('@') ? 'email' : 'phone'
	);
	// svelte-ignore state_referenced_locally
	let email = $state(given.includes('@') ? given : '');
	// svelte-ignore state_referenced_locally
	let phone = $state<string | null>(given !== '' && !given.includes('@') ? given : null);
	let code = $state('');
	let form = $state<HTMLFormElement>();
	let savedAccounts = $state<readonly string[]>([]);
	// svelte-ignore state_referenced_locally
	let enteringAddress = $state(given !== '');
	let pillOpen = $state(false);

	const signedOut =
		typeof location !== 'undefined' && new URLSearchParams(location.search).get('signed_out') === '1';

	type RequestStatus =
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'failed'; readonly message: string };
	type SignInFlow =
		| { readonly step: 'redirecting' }
		| { readonly step: 'address'; readonly status: RequestStatus }
		| {
				readonly step: 'code';
				readonly target: string;
				readonly channel: 'sms' | 'whatsapp';
				readonly status: RequestStatus;
		  };
	let flow = $state<SignInFlow>({ step: 'address', status: { kind: 'idle' } });
	/** A mobile number's code: texted (the default) or sent over WhatsApp, the member's choice. */
	let via = $state<'sms' | 'whatsapp'>('sms');
	const sent = $derived(flow.step === 'code');
	const busy = $derived(flow.step !== 'redirecting' && flow.status.kind === 'submitting');
	const error = $derived(
		flow.step !== 'redirecting' && flow.status.kind === 'failed' ? flow.status.message : null
	);
	const current = $derived(mode ?? (byEmail ? 'email' : 'phone'));
	const joins = $derived(methods.current?.signup.includes(current) ?? false);
	const address = $derived(current === 'phone' ? (phone ?? '') : email);
	const matchingSaved = $derived(
		savedAccounts.filter((entry) =>
			current === 'email' ? entry.includes('@') : !entry.includes('@')
		)
	);
	const phoneCtx: UiContext = {
		ui: {
			kinds: {
				get locale() {
					return methods.current?.locale ?? navigator.language;
				}
			}
		}
	};

	// Curated >= 5:1 WCAG AA contrast fills with white initials across light and dark modes.
	const AVATAR_TONES = [
		'#1d4ed8',
		'#047857',
		'#6d28d9',
		'#b45309',
		'#be123c',
		'#0f766e',
		'#4338ca',
		'#a21caf'
	] as const;
	const hue = (s: string) =>
		AVATAR_TONES[Math.abs([...s].reduce((h, c) => c.charCodeAt(0) + ((h << 5) - h), 0)) % AVATAR_TONES.length];

	onMount(() => {
		savedAccounts = readRecent();
	});

	const safeSso = $derived.by(() => {
		if (sso === undefined) return undefined;
		const parsed = URL.parse(
			sso,
			typeof location === 'undefined' ? 'http://localhost' : location.href
		);
		return parsed !== null && (parsed.protocol === 'https:' || parsed.protocol === 'http:')
			? sso
			: undefined;
	});

	/**
	 * Email sign-in is the host's: one proven identity for every workspace, so the card shows its one button and no
	 * address field. A workspace that signs people up by email keeps its own form, which also creates the account.
	 */
	const platformView = $derived(
		safeSso !== undefined &&
			byEmail &&
			current === 'email' &&
			!(methods.current?.signup.includes('email') ?? false)
	);
	const accountFrame = $derived(
		platformView ? picker_frame(apex, dark ? 'dark' : 'light', locale, 'account') : null
	);
	/** The frame that said it is drawn: one that is not the host's row (an error page) never shows. */
	let drawn = $state<string | null>(null);
	const showAccountChooser = $derived(
		!sent && !enteringAddress && matchingSaved.length > 0 && !methods.loading && !platformView
	);

	const known = $derived(booted && !methods.loading);
	// On a Colony-hosted email-only workspace, hand sign-in to the platform origin so one proven identity carries
	// across every workspace (and auto-signs in if the platform session is already active). After an explicit sign-out,
	// stay on the card so the person is never bounced back into the workspace they just left.
	$effect(() => {
		if (!known || flow.step === 'redirecting') return;
		if (
			safeSso === undefined ||
			signedOut ||
			!byEmail ||
			byPhone ||
			(methods.current?.signup.length ?? 0) > 0
		)
			return on_ready?.();
		flow = { step: 'redirecting' };
		if (on_sso !== undefined) on_sso(safeSso);
		else location.replace(safeSso);
	});

	/** The fieldset was disabled during submission. Keep focus elsewhere if the person has moved on. */
	function focusField() {
		void tick().then(() => {
			if (document.activeElement === document.body || form?.contains(document.activeElement))
				form?.querySelector<HTMLInputElement>('input:not([type="hidden"])')?.focus();
		});
	}

	function changeAddress() {
		flow = { step: 'address', status: { kind: 'idle' } };
		code = '';
		pillOpen = false;
		enteringAddress = true;
		focusField();
	}

	function sendTo(target: string, channel: 'sms' | 'whatsapp' = via): void {
		if (methods.loading || flow.step === 'redirecting' || flow.status.kind === 'submitting') return;
		flow = { step: 'address', status: { kind: 'submitting' } };
		fork(
			Effect.gen(function* () {
				const r = yield* Effect.result(api.send_code(target, channel));
				if (r._tag === 'Failure') {
					flow = { step: 'address', status: { kind: 'failed', message: r.failure.message } };
					focusField();
					return;
				}
				flow = { step: 'code', target, channel, status: { kind: 'idle' } };
				focusField();
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (flow.step !== 'redirecting' && flow.status.kind === 'submitting') {
							flow = { step: 'address', status: { kind: 'idle' } };
						}
					})
				)
			)
		);
	}

	function pickSaved(chosen: string): void {
		pillOpen = false;
		code = '';
		if (chosen.includes('@')) {
			mode = 'email';
			email = chosen;
		} else {
			mode = 'phone';
			phone = chosen;
		}
		sendTo(chosen);
	}

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		if (methods.loading || flow.step === 'redirecting' || flow.status.kind === 'submitting') return;
		const snapshot = flow;
		if (snapshot.step === 'address') {
			sendTo(address, via);
			return;
		}
		const target = snapshot.target;
		const digits = code;
		flow = { ...snapshot, status: { kind: 'submitting' } };
		let navigating = false;
		fork(
			Effect.gen(function* () {
				const r = yield* Effect.result(api.verify(target, digits));
				if (r._tag === 'Failure') {
					flow = {
						step: 'code',
						target: snapshot.target,
						channel: snapshot.channel,
						status: { kind: 'failed', message: r.failure.message }
					};
					focusField();
					return;
				}
				savedAccounts = saveRecent(target);
				navigating = true;
				location.assign(based(next));
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (!navigating && flow.step !== 'redirecting' && flow.status.kind === 'submitting') {
							flow = { ...snapshot, status: { kind: 'idle' } };
						}
					})
				)
			)
		);
	}
</script>

{#snippet accountAvatar(value: string, size: string)}
	<Frame
		ratio="square"
		aria-hidden="true"
		class={cn('shrink-0 rounded-full text-tiny font-medium text-white', size)}
	>
		<Inline
			as="span"
			justify="center"
			class="size-full rounded-full"
			style="background-color: {hue(value)}">{initials(value.split('@')[0] ?? value, 1) || '?'}</Inline
		>
	</Frame>
{/snippet}

<svelte:window
	onmessage={(event) => {
		if (
			accountFrame !== null &&
			event.origin === accountFrame.origin &&
			event.data === 'norbital:account:drawn'
		)
			drawn = accountFrame.src;
	}}
/>

{#if flow.step === 'redirecting'}
	<AccessCard
		eyebrow={handle || workspace ? t('Signing in to') : undefined}
		name={workspace || handle}
		title={t('Sign in')}
	>
		<div class="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground" role="status">
			<Spinner class="size-4" />
			<span>{t('Opening…')}</span>
		</div>
	</AccessCard>
{:else}
	<AccessCard
		eyebrow={handle || workspace ? t('Signing in to') : undefined}
		name={workspace || handle}
		title={sent
			? t('Enter your code')
			: showAccountChooser
				? t('Choose an account')
				: joins
					? t('Sign in or sign up')
					: t('Sign in')}
		description={flow.step === 'code' ? t('Sent to {email}').replace('{email}', flow.target) : undefined}
	>
		<Stack gap="sm">
			{#if platformView}
				{#if accountFrame !== null}
					<iframe
						src={accountFrame.src}
						title={t('The account you will sign in with')}
						class={cn(
							'block h-9 w-full border-0 bg-transparent transition-opacity duration-150',
							drawn === accountFrame.src ? 'opacity-100' : 'invisible opacity-0'
						)}
					></iframe>
				{/if}
				<!-- the host's own page: a full load, which the shell's router leaves alone -->
				<Button href={safeSso} data-sveltekit-reload class="access-action w-full">
					{t('Continue with email')}
				</Button>
				{#if byPhone}
					<button
						type="button"
						class="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
						onclick={() => (mode = 'phone')}
					>
						{t('Use a mobile number instead')}
					</button>
				{/if}
			{:else}
				<form onsubmit={submit} bind:this={form} aria-busy={methods.loading || busy}>
					<fieldset class="min-w-0" disabled={methods.loading || busy}>
						<Stack gap="sm">
							{#if flow.step === 'code'}
								{@const activeTarget = flow.target}
								{@const otherSaved = matchingSaved.filter(
									(entry) => entry.toLowerCase() !== activeTarget.toLowerCase()
								)}
								<div class="flex">
									<Popover.Root bind:open={pillOpen}>
										<Popover.Trigger>
											{#snippet child({ props })}
												<button
													{...props}
													type="button"
													aria-label={`${activeTarget}: ${t('Switch account')}`}
													class="inline-flex max-w-full min-h-9 items-center gap-2 rounded-full border border-border bg-card py-1 pr-2.5 pl-1.5 text-xs font-medium text-foreground transition-colors outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
												>
													{@render accountAvatar(activeTarget, 'size-6')}
													<span class="min-w-0 truncate">{activeTarget}</span>
													<Icon
														name="lucide:chevron-down"
														class={cn(
															'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
															pillOpen && 'rotate-180'
														)}
													/>
												</button>
											{/snippet}
										</Popover.Trigger>
										<Popover.Content side="bottom" align="start" side_offset={6} class="w-64 p-1">
											<Stack gap="xs">
												<div class="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs">
													{@render accountAvatar(activeTarget, 'size-6')}
													<span class="min-w-0 flex-1 truncate font-medium">{activeTarget}</span>
													<Icon name="lucide:check" class="size-3.5 shrink-0 text-muted-foreground" />
												</div>
												{#if otherSaved.length > 0}
													<div class="-mx-1 h-px bg-border"></div>
													{#each otherSaved as entry (entry)}
														<button
															type="button"
															onclick={() => pickSaved(entry)}
															class="flex min-h-8 w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
														>
															{@render accountAvatar(entry, 'size-6')}
															<span class="min-w-0 flex-1 truncate font-medium">{entry}</span>
														</button>
													{/each}
												{/if}
												<div class="-mx-1 h-px bg-border"></div>
												<button
													type="button"
													onclick={changeAddress}
													class="flex min-h-8 w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
												>
													<Icon name="lucide:user-plus" class="size-3.5 shrink-0 text-muted-foreground" />
													<span class="min-w-0 flex-1 truncate">{t('Use another account')}</span>
												</button>
											</Stack>
										</Popover.Content>
									</Popover.Root>
								</div>
								<Stack gap="xs">
									<Label for="fuselage-code">{t('Six-digit code')}</Label>
									<!-- the sixth digit submits, on completion -->
									<PinInput
										input_id="fuselage-code"
										aria-describedby={error ? 'sign-in-error' : undefined}
										bind:value={code}
										aria-invalid={error !== null}
										on_complete={() => form?.requestSubmit()}
									/>
								</Stack>
							{:else if showAccountChooser}
								<div
									class="overflow-hidden rounded-lg border border-border bg-card divide-y divide-border"
									role="region"
									aria-label={t('Choose an account')}
								>
									{#each matchingSaved as entry, index (entry)}
										<div class="group/acct flex min-h-12 items-center gap-1 pr-2 transition-colors hover:bg-accent/60">
											<button
												type="button"
												onclick={() => pickSaved(entry)}
												class="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
											>
												{@render accountAvatar(entry, 'size-8 text-xs')}
												<span class="min-w-0 flex-1">
													<span class="block truncate text-sm font-medium text-foreground">{entry}</span>
													{#if index === 0}
														<span class="block text-xs text-muted-foreground">{t('Last used')}</span>
													{/if}
												</span>
											</button>
											<button
												type="button"
												aria-label={t('Remove {account}').replace('{account}', entry)}
												onclick={() => {
													savedAccounts = removeRecent(entry);
												}}
												class="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring group-hover/acct:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-70"
											>
												<Icon name="lucide:x" class="size-3.5" />
											</button>
										</div>
									{/each}
									<button
										type="button"
										onclick={() => {
											enteringAddress = true;
											focusField();
										}}
										class="flex min-h-11 w-full items-center gap-3 px-3 py-2.5 text-left text-sm font-medium text-foreground transition-colors outline-hidden hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
									>
										<Frame
											ratio="square"
											class="size-8 shrink-0 rounded-full border border-border bg-muted/60 text-muted-foreground"
										>
											<Icon name="lucide:user-plus" class="size-4" />
										</Frame>
										<span class="min-w-0 flex-1 truncate">{t('Use another account')}</span>
									</button>
								</div>
							{:else if current === 'phone'}
								<Stack gap="xs">
									<Label for="fuselage-phone">{t('Mobile number')}</Label>
									{#key methods.current?.locale ?? navigator.language}
										<PhoneInput
											ctx={phoneCtx}
											id="fuselage-phone"
											invalid={error !== null}
											value={phone}
											on_change={(v) => {
												mode = 'phone';
												phone = typeof v === 'string' ? v : null;
											}}
										/>
									{/key}
								</Stack>
							{:else}
								<Stack gap="xs">
									<Label for="fuselage-email">{t('Email address')}</Label>
									<Input
										id="fuselage-email"
										name="email"
										aria-invalid={error !== null}
										aria-describedby={error ? 'sign-in-error' : undefined}
										type="email"
										autocomplete="email"
										required
										placeholder="you@company.com"
										bind:value={email}
										oninput={() => (mode = 'email')}
									/>
								</Stack>
							{/if}
							<p id="sign-in-error" class="access-error text-sm text-destructive" role="alert">{error ?? ''}</p>
							{#if !showAccountChooser}
								<Grid
									tracks={!sent && current === 'phone' && methods.current?.whatsapp
										? 'repeat(2, minmax(0, 1fr))'
										: 'minmax(0, 1fr)'}
									gap="sm"
								>
									<Button
										type="submit"
										class="access-action w-full"
										disabled={methods.loading ||
											busy ||
											(sent ? code.length !== 6 : current === 'phone' ? phone === null : email === '')}
										onclick={() => (via = 'sms')}
									>
										<span class="access-progress" aria-hidden="true">
											{#if methods.loading || (busy && (sent || current !== 'phone' || via === 'sms'))}
												<Spinner class="h-4 w-4" />
											{/if}
										</span>
										<span>
											{sent
												? t('Verify and continue')
												: current === 'phone'
													? t('Text me')
													: t('Send sign-in code')}
										</span>
									</Button>
									{#if !sent && current === 'phone' && methods.current?.whatsapp}
										<Button
											type="submit"
											variant="outline"
											class="access-action w-full"
											disabled={methods.loading || busy || phone === null}
											onclick={() => (via = 'whatsapp')}
										>
											<span class="access-progress" aria-hidden="true">
												{#if busy && via === 'whatsapp'}<Spinner class="h-4 w-4" />{/if}
											</span>
											<span>{t('WhatsApp me')}</span>
										</Button>
									{/if}
								</Grid>
								{#if !sent && enteringAddress && matchingSaved.length > 0}
									<button
										type="button"
										disabled={busy}
										class="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
										onclick={() => {
											enteringAddress = false;
										}}
									>
										{t('Back to saved accounts')}
									</button>
								{/if}
							{/if}
							{#if !sent && byEmail && byPhone}
								<button
									type="button"
									disabled={busy}
									class="text-sm underline underline-offset-4 text-muted-foreground hover:text-foreground"
									onclick={() => {
										mode = current === 'phone' ? 'email' : 'phone';
										enteringAddress = false;
										flow = { step: 'address', status: { kind: 'idle' } };
										code = '';
									}}
								>
									{current === 'phone' ? t('Use email instead') : t('Use a mobile number instead')}
								</button>
							{/if}
						</Stack>
					</fieldset>
				</form>
			{/if}
		</Stack>
		{#snippet hint()}
			{#if sent}
				{t('The code expires in ten minutes.')}
				<button
					type="button"
					disabled={busy}
					class="min-h-11 underline underline-offset-4 hover:text-foreground"
					onclick={changeAddress}
				>
					{current === 'phone' ? t('Change number') : t('Change email')}
				</button>
			{:else if platformView}
				{t('Sign in with your Norbital account to open this workspace.')}
			{:else if current === 'phone'}
				{joins
					? t(
							"We'll send a six-digit code by text or WhatsApp. New here? The same code creates your account."
						)
					: t("We'll send a six-digit code by text or WhatsApp. No password required.")}
			{:else}
				{joins
					? t("We'll email you a six-digit code. New here? The same code creates your account.")
					: t("We'll email you a six-digit code. No password required.")}
			{/if}
		{/snippet}
	</AccessCard>
{/if}
<span class="sr-only" role="status">{methods.loading ? t('Loading…') : ''}</span>

<style>
	fieldset {
		min-inline-size: 0;
		margin: 0;
		padding: 0;
		border: 0;
	}
</style>
