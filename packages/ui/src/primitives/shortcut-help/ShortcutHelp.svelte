<!--
@component
Minimal keyboard shortcut discovery dialog triggered by `?` outside text inputs, listing
shortcuts registered by currently mounted surfaces via `register_shortcut_scope`.
-->
<script lang="ts">
	import * as Dialog from '../dialog/index.js';
	import { ui_text } from '../utils.js';
	import {
		active_shortcut_scopes,
		create_shortcuts,
		format_shortcut
	} from '../../behaviors/shortcuts.svelte.js';

	let {
		open = $bindable(false),
		enabled = true,
		title,
		description,
		empty
	}: {
		/** Controlled open state of the shortcut reference dialog. */
		open?: boolean;
		/** Whether pressing `?` toggles the dialog (default `true`). */
		enabled?: boolean;
		/** Dialog heading text. */
		title?: string;
		/** Helper line shown beneath the heading. */
		description?: string;
		/** Fallback line when no shortcut scopes are registered. */
		empty?: string;
	} = $props();
	const t = ui_text();

	create_shortcuts(() => [
		{
			keys: '?',
			enabled: () => enabled,
			handler: () => {
				open = !open;
			}
		}
	]);

	const scopes = $derived(active_shortcut_scopes());

	function keySteps(spec: string): readonly string[] {
		return spec
			.trim()
			.split(/\s+/)
			.filter((part) => part !== '')
			.map((step) => format_shortcut(step));
	}
</script>

<Dialog.Root
	{open}
	on_open_change={(next) => {
		open = next;
	}}
>
	<Dialog.Content class="max-w-md gap-4" data-shortcut-help>
		<Dialog.Header>
			<Dialog.Title>{title ?? t('shortcutsTitle')}</Dialog.Title>
			<Dialog.Description>{description ?? t('shortcutsDescription')}</Dialog.Description>
		</Dialog.Header>
		{#if scopes.length === 0}
			<p class="text-muted-foreground text-xs">{empty ?? t('shortcutsEmpty')}</p>
		{:else}
			<div class="flex max-h-[60dvh] flex-col gap-4 overflow-y-auto pr-1">
				{#each scopes as scope (scope.id)}
					<section class="flex flex-col gap-1.5" data-shortcut-scope={scope.id}>
						<h3 class="text-overline">
							{scope.title}
						</h3>
						<ul class="divide-border/60 flex flex-col divide-y">
							{#each scope.entries as entry (`${scope.id}:${entry.keys}:${entry.label}`)}
								<li class="flex items-center justify-between gap-3 py-1.5 text-xs">
									<span class="text-foreground min-w-0 break-words">{entry.label}</span>
									<span class="flex shrink-0 flex-wrap items-center justify-end gap-1">
										{#each keySteps(entry.keys) as step, i (i)}
											<kbd
												class="border-border bg-muted text-foreground inline-flex min-w-5 items-center justify-center rounded border px-1.5 py-0.5 font-mono text-micro leading-none font-medium"
												>{step}</kbd
											>
										{/each}
									</span>
								</li>
							{/each}
						</ul>
					</section>
				{/each}
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>
