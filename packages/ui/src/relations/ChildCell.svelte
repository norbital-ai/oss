<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import Field from '../form/field.svelte';
	import { provideForm, type FormState } from '../form/form-state.svelte.js';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import { provide_model } from '../model/context.js';
	import { fuselage_of } from '../client/context.js';
	import { msg } from '../text/messages.js';
	let {
		ctx,
		form,
		name,
		readonly = false,
		disabled = false,
		pending_permissions = false,
		dense = true
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** Row form state controller owning this cell. */
		form: FormState;
		/** Exposed field name on the child model. */
		name: string;
		/** Render as read-only value text instead of an input control. */
		readonly?: boolean;
		/** Disable interactive editing while a save is pending. */
		disabled?: boolean;
		/** Show a loading spinner until row permissions resolve. */
		pending_permissions?: boolean;
		/** Use compact table-cell density (hides visible label). Default `true`. */
		dense?: boolean;
	} = $props();
	// svelte-ignore state_referenced_locally -- each mounted cell belongs to one native row controller.
	provideForm(form);
	provide_model(() => (form.spec.target.of === 'model' ? form.spec.target.model : ''));
	const fuselage = $derived(fuselage_of(ctx));
</script>

{#if pending_permissions}<span role="status" aria-label={msg(fuselage, 'child.loadingPermissions')}
		><Spinner class="size-4" /></span
	>
{:else if dense}<Field {ctx} {name} {readonly} {disabled} dense />
{:else}<Field {ctx} {name} {readonly} {disabled} />{/if}
