<!--
	Sign-in: a six-digit code, emailed or texted (a page runs the same two steps on-page through `fuselage.session`), on ui's
	`AccessCard`: which workspace, then the address step, then the code step. Where the workspace
	lets newcomers sign up, the same two steps join them.
-->
<script lang="ts">
	import { observe_once, fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import { tick } from 'svelte';
	import { Grid, Stack } from '@norbital-ai/ui/layout';
	import { Button, Input, Label, PhoneInput, PinInput, Spinner, type UiContext } from '@norbital-ai/ui';
	import { AccessCard } from '@norbital-ai/ui/brand';
	import { based } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';

	/** Named under "Signing in to": the workspace's display name; `handle`, the tenant handle, only when it has none. */
	let {
		api,
		t,
		next,
		address: given = '',
		workspace,
		handle
	}: {
		api: ShellApi;
		t: (key: string) => string;
		next: string;
		address?: string;
		workspace?: string | undefined;
		handle?: string | undefined;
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
	type RequestStatus =
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'failed'; readonly message: string };
	type SignInFlow =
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
	const busy = $derived(flow.status.kind === 'submitting');
	const error = $derived(flow.status.kind === 'failed' ? flow.status.message : null);
	const current = $derived(mode ?? (byEmail ? 'email' : 'phone'));
	const joins = $derived(methods.current?.signup.includes(current) ?? false);
	const address = $derived(current === 'phone' ? (phone ?? '') : email);
	const phoneCtx: UiContext = {
		ui: {
			kinds: {
				get locale() {
					return methods.current?.locale ?? navigator.language;
				}
			}
		}
	};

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
		focusField();
	}

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		if (methods.loading || flow.status.kind === 'submitting') return;
		const snapshot = flow;
		const target = snapshot.step === 'code' ? snapshot.target : address;
		const digits = code;
		const channel = snapshot.step === 'code' ? snapshot.channel : via;
		flow =
			snapshot.step === 'code'
				? { ...snapshot, status: { kind: 'submitting' } }
				: { step: 'address', status: { kind: 'submitting' } };
		let navigating = false;
		fork(
			Effect.gen(function* () {
				const r =
					snapshot.step === 'code'
						? yield* Effect.result(api.verify(target, digits))
						: yield* Effect.result(api.send_code(target, channel));
				if (r._tag === 'Failure') {
					flow =
						snapshot.step === 'code'
							? {
									step: 'code',
									target: snapshot.target,
									channel: snapshot.channel,
									status: { kind: 'failed', message: r.failure.message }
								}
							: { step: 'address', status: { kind: 'failed', message: r.failure.message } };
					focusField();
					return;
				}
				if (snapshot.step === 'code') {
					navigating = true;
					location.assign(based(next));
				} else {
					flow = { step: 'code', target, channel, status: { kind: 'idle' } };
				}
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (!navigating && flow.status.kind === 'submitting') {
							flow =
								flow.step === 'code'
									? { ...flow, status: { kind: 'idle' } }
									: { step: 'address', status: { kind: 'idle' } };
						}
					})
				)
			)
		);
	}
</script>

<AccessCard
	eyebrow={handle || workspace ? t('Signing in to') : undefined}
	name={workspace || handle}
	title={sent ? t('Enter your code') : joins ? t('Sign in or sign up') : t('Sign in')}
	description={flow.step === 'code' ? t('Sent to {email}').replace('{email}', flow.target) : undefined}
>
	<form onsubmit={submit} bind:this={form} aria-busy={methods.loading || busy}>
		<fieldset class="min-w-0" disabled={methods.loading || busy}>
			<Stack gap="sm">
				{#if sent}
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
				{#if !sent && byEmail && byPhone}
					<button
						type="button"
						disabled={busy}
						class="text-sm underline underline-offset-4 text-muted-foreground hover:text-foreground"
						onclick={() => {
							mode = current === 'phone' ? 'email' : 'phone';
							changeAddress();
						}}
					>
						{current === 'phone' ? t('Use email instead') : t('Use a mobile number instead')}
					</button>
				{/if}
			</Stack>
		</fieldset>
	</form>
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
<span class="sr-only" role="status">{methods.loading ? t('Loading…') : ''}</span>

<style>
	fieldset {
		min-inline-size: 0;
		margin: 0;
		padding: 0;
		border: 0;
	}
</style>
