<!--
	Pairing an instance, drawn polymorphically from each provider's `SetupDescription`: provider chooser (when a driver
	offers several methods), copyable host endpoints (`webhook_url`, `redirect_url`) when required, then the chosen
	method's own fields, QR, pairing code, or OAuth sign-in. Secrets are masked and cleared once sent.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { everySecond } from '../seconds.ts';
	import { Effect } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		Combobox,
		confirm_action,
		Icon,
		Input,
		Qr,
		Spinner
	} from '@norbital-ai/ui';
	import { Cluster, Stack } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';
	import type { ProviderChoice, SetupField } from '@norbital-ai/host-api';
	import Facts from './Facts.svelte';
	import SecretInput from '../SecretInput.svelte';
	import {
		aboutOf,
		driverIcon,
		isSafeOAuthUrl,
		releaseSignIn,
		reserveSignIn,
		sayOf,
		signInTo,
		type IntegrationSetupProps
	} from './setup.ts';
	import { watch } from '@norbital-ai/ui/behaviors';

	let {
		status,
		error,
		busy,
		pair,
		unpair,
		cancel,
		controls = true,
		on_footer,
		t,
		locale
	}: Pick<
		IntegrationSetupProps,
		'status' | 'error' | 'busy' | 'pair' | 'unpair' | 't' | 'locale'
	> & {
		/** Reconnecting a connected instance: back to its summary without pairing. */
		cancel?: (() => void) | undefined;
		controls?: boolean | undefined;
		/** When hosted inside a Sheet, hands the pairing actions to the Sheet's pinned footer instead of drawing them inline. */
		on_footer?: ((footer: Snippet | null) => void) | undefined;
	} = $props();
	const pairUid = $props.id();
	const formId = `fuselage-pair-form-${pairUid}`;
	const say = $derived(sayOf(t, locale));
	const c = $derived(status);
	const retry = $derived(c?.state === 'error' || error !== null);
	const providers = $derived(c?.providers ?? []);
	/** Past this many a list is searched, not scanned. */
	const MANY = 8;
	let search = $state('');
	const listed = $derived(
		providers.filter((p) =>
			say(p.name ?? p.label)
				.toLowerCase()
				.includes(search.trim().toLowerCase())
		)
	);
	/** The operator's provider pick: auto (host's active or sole provider), explicit chooser, or a selected provider id. */
	let picked = $state<
		| { readonly kind: 'auto' }
		| { readonly kind: 'choose' }
		| { readonly kind: 'selected'; readonly id: string }
	>({ kind: 'auto' });
	const choice = $derived(
		picked.kind === 'choose'
			? undefined
			: providers.find(
					(p) =>
						p.id ===
						(picked.kind === 'selected'
							? picked.id
							: (c?.provider ?? (providers.length === 1 ? providers[0]?.id : null)))
				)
	);
	const copied = (k: string): string | null => {
		const u = aboutOf(c)[k];
		return typeof u === 'string' ? u : null;
	};
	const endpointFacts = $derived.by((): (readonly [string, Json])[] => {
		if (choice === undefined) return [];
		const out: (readonly [string, Json])[] = [];
		const wantsWebhook =
			choice.setup.webhook === true || choice.setup.steps.some((s) => s.copy === 'webhook_url');
		const wantsRedirect = choice.setup.steps.some((s) => s.copy === 'redirect_url');
		const webhook = copied('webhook_url');
		const redirect = copied('redirect_url');
		if (wantsWebhook && webhook !== null) out.push(['webhook_url', webhook]);
		if (wantsRedirect && redirect !== null) out.push(['redirect_url', redirect]);
		return out;
	});
	const consoleLink = $derived(choice?.setup.steps.find((s) => s.href !== undefined)?.href ?? null);
	const pairing = $derived(c?.pairing ?? null);
	const shown = $derived(
		c?.state !== 'error' && pairing !== null && (pairing.kind === 'qr' || pairing.kind === 'code')
			? pairing
			: null
	);
	let now = $state(Date.now());
	const expiresAt = $derived(shown?.expires_at === undefined ? null : Date.parse(shown.expires_at));
	watch(
		() => expiresAt,
		(deadline) => {
			if (deadline === null || Number.isNaN(deadline)) return;
			now = Date.now();
			return everySecond((at) => (now = at));
		}
	);
	const left = $derived(
		expiresAt === null || Number.isNaN(expiresAt)
			? null
			: Math.max(0, Math.ceil((expiresAt - now) / 1000))
	);
	const oauth = $derived(c?.state !== 'error' && pairing?.kind === 'oauth' ? pairing : null);
	const signIn = $derived(
		oauth?.value !== undefined && isSafeOAuthUrl(oauth.value) ? oauth.value : null
	);
	function popup(url: string): void {
		if (!isSafeOAuthUrl(url)) return;
		if (window.open(url, 'fuselage-oauth', 'popup,width=520,height=720') === null)
			window.location.assign(url);
	}
	watch(
		() => signIn,
		(url) => {
			if (url !== null) signInTo(url);
		}
	);
	// the provider asks for something typed first (a key, a client): the window a click kept for a sign-in closes
	watch(
		() => pairing?.kind,
		(kind) => {
			if (kind !== undefined && kind !== 'oauth') releaseSignIn();
		}
	);
	/** Starts pairing for `target` (defaults to `choice`). */
	function startFor(target: ProviderChoice | undefined = choice): void {
		if (target === undefined) return;
		if (target.setup.kind === 'oauth') reserveSignIn();
		fork(pair(providers.length > 1 ? { provider: target.id } : {}));
	}
	const start = () => startFor(choice);
	function pickProvider(p: ProviderChoice): void {
		picked = { kind: 'selected', id: p.id };
		values = {};
		const hasFields = (p.setup.fields ?? []).length > 0;
		if (!hasFields && (p.setup.kind === 'qr' || p.setup.kind === 'oauth')) {
			startFor(p);
		}
	}
	const waiting = $derived(c?.state === 'pairing' || c?.state === 'connecting');
	// a provider asking mid-pairing (`form`, or a single `credential`) outranks the description's own fields
	const fields = $derived<readonly SetupField[]>(
		pairing?.kind === 'form'
			? pairing.fields
			: pairing?.kind === 'credential'
				? [{ name: 'credential', label: pairing.label ?? t('Credential'), secret: true }]
				: (choice?.setup.fields ?? [])
	);
	let values = $state<Record<string, string>>({});

	function submit(e: SubmitEvent): void {
		e.preventDefault();
		if (choice === undefined) return;
		const input: { [k: string]: Json } = providers.length > 1 ? { provider: choice.id } : {};
		for (const f of fields) {
			const v = (values[f.name] ?? '').trim();
			if (v !== '') input[f.name] = v;
		}
		fork(pair(input));
		for (const f of fields) if (f.secret === true) values[f.name] = '';
	}

	const hasFooter = $derived(
		choice !== undefined &&
			c?.state !== 'connecting' &&
			(shown !== null ||
				signIn !== null ||
				(!waiting && choice.setup.kind !== 'none') ||
				(providers.length > 1 && c?.stored !== true && !waiting) ||
				cancel !== undefined)
	);
	watch([() => on_footer, () => hasFooter], ([report, active]) => {
		if (report === undefined) return;
		report(active ? sheetFooter : null);
		return () => report(null);
	});
</script>

{#snippet sheetFooter()}
	{#if choice !== undefined && c?.state !== 'connecting'}
		<Cluster gap="sm" align="center">
			{#if providers.length > 1 && c?.stored !== true && shown === null && signIn === null && !waiting}
				<Button variant="ghost" disabled={busy} onclick={() => (picked = { kind: 'choose' })}>
					{t('Choose another method')}
				</Button>
			{/if}
			{#if cancel !== undefined}
				<Button variant="ghost" disabled={busy} onclick={cancel}>{t('Cancel')}</Button>
			{/if}
			{#if shown !== null}
				<Button
					variant={left === 0 ? 'default' : 'outline'}
					disabled={busy}
					onclick={start}
					data-pairing-refresh
				>
					{t('Get a new code')}
				</Button>
			{:else if signIn !== null}
				<Button
					href={signIn}
					target="_blank"
					rel="noopener noreferrer"
					onclick={(event) => {
						if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
						event.preventDefault();
						popup(signIn);
					}}
				>
					{t(oauth?.label ?? 'Sign in')}
				</Button>
			{:else if choice.setup.kind === 'oauth' && !waiting}
				<Button disabled={busy} onclick={start} data-sign-in data-connect={retry ? '' : undefined}>
					{retry ? t('Try again') : say(choice.label)}
				</Button>
			{:else if choice.setup.kind === 'qr' && fields.length === 0 && !waiting}
				<Button disabled={busy} onclick={start} data-connect={retry ? '' : undefined}>
					{busy ? t('Connecting…') : retry ? t('Try again') : t('Connect')}
				</Button>
			{:else if !waiting && choice.setup.kind !== 'none'}
				<Button type="submit" form={formId} disabled={busy} data-connect={retry ? '' : undefined}>
					{busy ? t('Connecting…') : retry ? t('Try again') : t('Connect')}
				</Button>
			{/if}
		</Cluster>
	{/if}
{/snippet}

{#snippet form(inlineSubmit: boolean)}
	<form
		id={inlineSubmit ? undefined : formId}
		class="flex flex-col gap-3"
		onsubmit={submit}
		data-setup-form
	>
		{#each fields as f (f.name)}
			{#if f.secret === true && f.options === undefined}
				{@const fieldId = `${pairUid}-${f.name}`}
				<div class="flex flex-col gap-1 text-sm">
					<label for={fieldId} class="text-label"
						>{say(f.label)}{#if f.optional === true}{' '}<span class="text-meta"
								>({t('optional')})</span
							>{/if}</label
					>
					<SecretInput
						id={fieldId}
						class="h-8 font-mono"
						name={f.name}
						autocomplete="off"
						required={f.optional !== true}
						bind:value={values[f.name]}
						{t}
					/>
					{#if f.hint !== undefined}<span class="text-meta">{say(f.hint)}</span>{/if}
				</div>
			{:else}
				<label class="flex flex-col gap-1 text-sm">
					<span class="text-label"
						>{say(f.label)}{#if f.optional === true}{' '}<span class="text-meta"
								>({t('optional')})</span
							>{/if}</span
					>
					{#if f.options !== undefined}
						<Combobox
							aria-label={say(f.label)}
							value={values[f.name] ?? f.options[0]?.value ?? null}
							on_change={(v) => {
								if (v !== null) values[f.name] = v;
							}}
							options={f.options.map((o) => ({ value: o.value, label: say(o.label) }))}
						/>
					{:else}
						<Input
							class="h-8"
							name={f.name}
							type="text"
							autocomplete="off"
							required={f.optional !== true}
							bind:value={values[f.name]}
						/>
					{/if}
					{#if f.hint !== undefined}<span class="text-meta">{say(f.hint)}</span>{/if}
				</label>
			{/if}
		{/each}
		{#if inlineSubmit}
			<Cluster gap="sm">
				<Button type="submit" disabled={busy} data-connect={retry ? '' : undefined}
					>{busy ? t('Connecting…') : retry ? t('Try again') : t('Connect')}</Button
				>
				{#if cancel !== undefined}<Button variant="ghost" disabled={busy} onclick={cancel}
						>{t('Cancel')}</Button
					>{/if}
			</Cluster>
		{/if}
	</form>
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col gap-4" data-setup-view="pair">
	{#if c !== null && providers.length === 0}
		<div class="flex flex-1 flex-col items-center justify-center py-8 text-center">
			<p class="max-w-sm text-meta">
				{t('This host offers no provider for this integration’s driver.')}
			</p>
		</div>
	{:else if c !== null && choice === undefined && c.state !== 'connecting'}
		<Stack gap="md" data-provider-choice>
			<p class="text-sm font-medium text-foreground">{t('Choose how to connect')}</p>
			<Stack gap="sm">
				{#if providers.length > MANY}
					<Input
						type="search"
						placeholder={t('Search platforms')}
						aria-label={t('Search platforms')}
						bind:value={search}
						data-provider-search
					/>
				{/if}
				{#each listed as p (p.id)}
					<button
						type="button"
						class="group flex w-full items-center gap-3.5 rounded-control border border-border-control bg-surface-subtle px-4 py-3.5 text-left transition-colors outline-hidden hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
						data-provider={p.id}
						disabled={p.available === false}
						title={p.available === false ? t('Not available on this host') : undefined}
						onclick={() => pickProvider(p)}
					>
						<span
							class="grid size-10 shrink-0 place-items-center rounded-control border border-border bg-background"
						>
							<Icon name={p.icon ?? driverIcon(c.driver)} class="size-5" />
						</span>
						<span class="min-w-0 flex-1">
							<span class="flex flex-wrap items-center gap-2">
								<span class="truncate text-sm font-medium text-foreground"
									>{say(p.name ?? p.label)}</span
								>
								{#if p.name !== undefined}
									<Badge variant="outline" data-provider-maintainer>{say(p.label)}</Badge>
								{/if}
							</span>
							{#if p.available === false}
								<span class="mt-0.5 block text-meta">{t('Not available on this host')}</span>
							{:else if p.description !== undefined}
								<span class="mt-0.5 line-clamp-2 block text-meta">{say(p.description)}</span>
							{/if}
						</span>
						<Icon
							name="lucide:chevron-right"
							class="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
						/>
					</button>
				{/each}
			</Stack>
		</Stack>
	{:else if choice !== undefined && c?.state !== 'connecting'}
		{#if providers.length > 1 || consoleLink !== null}
			<Cluster
				gap="sm"
				justify="between"
				align="center"
				class="rounded-control border border-border bg-surface-subtle px-3.5 py-2.5"
			>
				<span class="flex min-w-0 items-center gap-2.5">
					<span
						class="grid size-7 shrink-0 place-items-center rounded-control border border-border bg-background"
					>
						<Icon name={choice.icon ?? driverIcon(c?.driver ?? '')} class="size-4" />
					</span>
					<span class="min-w-0 truncate text-sm font-medium text-foreground">
						{say(choice.name ?? choice.label)}
					</span>
					{#if choice.name !== undefined}
						<Badge variant="outline">{say(choice.label)}</Badge>
					{/if}
				</span>
				<Cluster gap="xs" align="center">
					{#if consoleLink !== null}
						<Button variant="ghost" href={consoleLink} target="_blank" rel="noopener noreferrer">
							{t('Provider console')}
							<Icon name="lucide:external-link" class="size-3.5" />
						</Button>
					{/if}
					{#if providers.length > 1 && on_footer === undefined}
						<Button
							variant="ghost"
							disabled={busy || c?.stored === true}
							onclick={() => (picked = { kind: 'choose' })}
						>
							{t('Choose another method')}
						</Button>
					{/if}
				</Cluster>
			</Cluster>
		{/if}
		{#if endpointFacts.length > 0}
			<Facts facts={endpointFacts} {t} />
		{/if}
		{#if choice.setup.kind === 'none'}
			<Facts facts={Object.entries(aboutOf(c)).filter(([k]) => k !== 'webhook_url')} {t} />
		{/if}

		{#if shown !== null}
			<div
				class="flex flex-1 flex-col items-center justify-center gap-3 py-6 text-center"
				data-pairing={shown.kind}
			>
				{#if left === 0}
					<p class="text-sm font-medium text-foreground" role="status" data-pairing-expired>
						{t('This code expired.')}
					</p>
				{:else if shown.kind === 'qr'}
					<!-- Scanners need a white quiet zone, so the code stays on paper in both themes. -->
					<Qr
						value={shown.value}
						alt={t('Scannable code for {instance}').replace('{instance}', c?.instance ?? '')}
						size={220}
						class="rounded-md bg-white p-2.5 shadow-xs"
					/>
					<p class="max-w-sm text-center text-meta">
						{t('On your phone, open Linked devices → Link a device and scan this QR code.')}
					</p>
				{:else}
					<code
						class="rounded-md border border-border bg-muted px-4 py-2.5 font-mono text-xl tracking-widest"
						>{shown.value}</code
					>
					<p class="max-w-sm text-center text-meta">
						{t('On your phone, open Linked devices → Link with phone number and enter this code.')}
					</p>
				{/if}
				{#if left !== null && left > 0}<p class="text-meta tabular-nums" data-pairing-expiry>
						{t('Expires in {n}s').replace('{n}', String(left))}
					</p>{/if}
				{#if on_footer === undefined}
					<Button
						variant={left === 0 ? 'default' : 'ghost'}
						disabled={busy}
						onclick={start}
						data-pairing-refresh>{t('Get a new code')}</Button
					>
				{/if}
			</div>
		{:else if signIn !== null}
			<div
				class="flex flex-1 flex-col items-center justify-center gap-3 py-8 text-center"
				data-pairing="oauth"
			>
				{#if on_footer === undefined}
					<Button
						href={signIn}
						target="_blank"
						rel="noopener noreferrer"
						onclick={(event) => {
							if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
							event.preventDefault();
							popup(signIn);
						}}>{t(oauth?.label ?? 'Sign in')}</Button
					>
				{/if}
				<p class="max-w-sm text-meta" aria-live="polite">
					{t('Sign in in the window that opens; this page updates when you are done.')}
				</p>
			</div>
		{:else if waiting && (choice.setup.kind === 'qr' || choice.setup.kind === 'code' || choice.setup.kind === 'oauth')}
			<div
				class="flex flex-1 flex-col items-center justify-center gap-3 py-10 text-center"
				role="status"
				aria-live="polite"
			>
				<Spinner class="size-5 text-muted-foreground" />
				<p class="max-w-sm text-meta">
					{choice.setup.kind === 'oauth' ? t('Opening sign-in…') : t('Generating pairing code…')}
				</p>
			</div>
		{:else if choice.setup.kind === 'oauth'}
			{#if on_footer === undefined}
				<Cluster gap="sm">
					<Button disabled={busy} onclick={start} data-sign-in data-connect={retry ? '' : undefined}
						>{retry ? t('Try again') : say(choice.label)}</Button
					>
					{#if cancel !== undefined}<Button variant="ghost" disabled={busy} onclick={cancel}
							>{t('Cancel')}</Button
						>{/if}
				</Cluster>
			{:else}
				<div class="flex flex-1 flex-col items-center justify-center gap-2 py-8 text-center">
					<p class="max-w-sm text-meta">
						{t('Continue below to sign in and authorize this account.')}
					</p>
				</div>
			{/if}
		{:else if choice.setup.kind === 'qr' && fields.length === 0}
			{#if on_footer === undefined}
				<Cluster gap="sm">
					<Button disabled={busy} onclick={start} data-connect={retry ? '' : undefined}>
						{busy ? t('Connecting…') : retry ? t('Try again') : t('Connect')}
					</Button>
					{#if cancel !== undefined}
						<Button variant="ghost" disabled={busy} onclick={cancel}>{t('Cancel')}</Button>
					{/if}
				</Cluster>
			{:else}
				<div class="flex flex-1 flex-col items-center justify-center gap-2 py-8 text-center">
					<Icon
						name={choice.icon ?? driverIcon(c?.driver ?? '')}
						class="size-7 text-muted-foreground"
					/>
					<p class="max-w-sm text-meta">
						{busy
							? t('Connecting…')
							: choice.setup.steps[0]?.text
								? say(choice.setup.steps[0].text)
								: t('Click Connect below to generate a QR code to scan with your phone.')}
					</p>
				</div>
			{/if}
		{:else if choice.setup.kind !== 'none'}
			{@render form(on_footer === undefined)}
		{/if}
	{/if}
	{#if controls && c?.stored === true && cancel === undefined}
		<Cluster gap="sm">
			<Button
				variant="ghost"
				class="text-destructive"
				disabled={busy}
				data-disconnect
				onclick={() =>
					fork(
						confirm_action({
							title: t('Disconnect {name}?').replace(
								'{name}',
								choice === undefined ? '' : say(choice.name ?? choice.label)
							),
							body: t('This logs the account out and deletes its stored credentials.'),
							confirm_label: t('Disconnect'),
							cancel_label: t('Cancel'),
							destructive: true
						}).pipe(Effect.flatMap((confirmed) => (confirmed ? unpair() : Effect.void)))
					)}>{t('Disconnect')}</Button
			>
		</Cluster>
	{/if}
</div>
