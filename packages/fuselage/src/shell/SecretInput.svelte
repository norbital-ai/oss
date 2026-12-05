<!--
	Masked secret input powered by `create_password_input`: visibility toggle, CapsLock warning and
	`data-agent-secret` protection so secret values never leak into agent snapshots.
-->
<script lang="ts">
	import { Icon, Input } from '@norbital-ai/ui';
	import { create_password_input } from '@norbital-ai/ui/behaviors';
	import type { HTMLInputAttributes } from 'svelte/elements';

	let {
		id,
		name,
		value = $bindable(),
		class: className,
		autocomplete = 'off',
		required = false,
		disabled = false,
		oninput,
		t
	}: {
		id?: string | undefined;
		name?: string | undefined;
		value?: string | undefined;
		class?: string | undefined;
		autocomplete?: HTMLInputAttributes['autocomplete'] | undefined;
		required?: boolean | undefined;
		disabled?: boolean | undefined;
		oninput?: HTMLInputAttributes['oninput'] | undefined;
		t: (key: string) => string;
	} = $props();

	const pw = create_password_input();
	const inputAttrs = $derived(pw.input_attrs());
	const toggleAttrs = $derived(pw.toggle_attrs());
</script>

<div class="flex flex-col gap-1">
	<div class="relative flex items-center">
		<Input
			{id}
			{name}
			{autocomplete}
			{required}
			{disabled}
			bind:value
			{oninput}
			{...inputAttrs}
			{@attach pw.input}
			class="pr-8 {className ?? ''}"
		/>
		<button
			{...toggleAttrs}
			aria-label={pw.visible ? t('Hide password') : t('Show password')}
			title={pw.visible ? t('Hide password') : t('Show password')}
			{disabled}
			class="text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute right-0.5 grid size-7 place-items-center rounded-xs transition-colors outline-hidden focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
		>
			<Icon name={pw.visible ? 'lucide:eye-off' : 'lucide:eye'} class="size-3.5" />
		</button>
	</div>
	{#if pw.caps_lock}
		<p class="text-xs text-warning" role="status" data-caps-lock>
			{t('Caps Lock is on')}
		</p>
	{/if}
</div>
