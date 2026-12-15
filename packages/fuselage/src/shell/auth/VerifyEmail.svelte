<!--
	Email change verification: inspecting the link consumes nothing; confirming applies the new email to `sys_user`.
-->
<script lang="ts">
	import { observe_once, fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import { AccessCard } from '@norbital-ai/ui/brand';
	import { Button, Spinner } from '@norbital-ai/ui';
	import { based } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';

	let {
		api,
		t,
		token,
		signed_in,
		workspace
	}: {
		api: ShellApi;
		t: (key: string) => string;
		token: string;
		signed_in: boolean;
		workspace?: string | undefined;
	} = $props();

	const view = observe_once(() => api.email_change(token));
	let state = $state<
		| { readonly kind: 'idle' }
		| { readonly kind: 'submitting' }
		| { readonly kind: 'done'; readonly email: string }
		| { readonly kind: 'failed'; readonly message: string }
	>({ kind: 'idle' });
	const busy = $derived(state.kind === 'submitting');

	const confirm = Effect.fn('VerifyEmail.confirm')(function* () {
		if (state.kind === 'submitting') return;
		state = { kind: 'submitting' };
		const r = yield* Effect.result(api.confirm_email_change(token));
		if (r._tag === 'Success') {
			state = { kind: 'done', email: r.success.email };
		} else {
			state = { kind: 'failed', message: r.failure.message };
		}
	});
</script>

<AccessCard
	eyebrow={workspace ? t('Verify email for') : undefined}
	name={workspace}
	title={t('Verify your new email')}
>
	<p
		class="access-error text-sm leading-relaxed text-muted-foreground"
		role={view.error || view.current?.status === 'expired' ? 'alert' : 'status'}
		aria-busy={view.loading || busy}
	>
		{#if state.kind === 'done'}
			{t('Your email address has been updated to {email}.').replace('{email}', state.email)}
		{:else if view.loading}
			{t('Loading…')}
		{:else if view.error}
			{view.error.message}
		{:else if view.current?.status === 'expired'}
			{t('This verification link has expired.')}
		{:else if view.current}
			{t('Confirm updating your account email to {email}.').replace('{email}', view.current.email)}
		{/if}
	</p>
	<p role="alert" class="access-error text-sm text-destructive">
		{state.kind === 'failed' ? state.message : ''}
	</p>
	{#if state.kind === 'done'}
		<Button
			class="access-action w-full"
			onclick={() => location.assign(based(signed_in ? '/' : '/sign-in'))}
		>
			{signed_in ? t('Open workspace') : t('Sign in')}
		</Button>
	{:else if view.loading || view.current?.status === 'open'}
		<Button
			class="access-action w-full"
			disabled={view.loading || busy}
			onclick={() => fork(confirm())}
		>
			<span class="access-progress" aria-hidden="true">
				{#if view.loading || busy}<Spinner class="h-4 w-4" />{/if}
			</span>
			{t('Confirm email change')}
		</Button>
	{/if}
</AccessCard>
