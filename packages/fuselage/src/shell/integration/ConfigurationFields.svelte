<!-- @component A connection's configuration: the definition's own `+settings.svelte` when it has one, else its typed fields each in its kind's editor. -->
<script lang="ts">
	import type { Fields, Value } from '@norbital-ai/store/kind';
	import { Schema } from 'effect';
	import {
		DescriptionHint,
		Editor,
		Spinner,
		value_object,
		type FieldEditor,
		type UiContext
	} from '@norbital-ai/ui';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import { humanise_word } from '../i18n.ts';
	import type { ConnectionContext, IntegrationUi } from './setup.ts';

	let {
		ctx,
		page,
		connection,
		integration,
		fields,
		settings,
		field,
		t,
		translate = (key: string) => key
	}: {
		ctx: UiContext;
		/** What the definition's own settings are given. */
		page: ConnectionContext;
		/** The connection; `null` while it is being made. */
		connection: string | null;
		integration: string;
		fields: Fields;
		settings: IntegrationUi['settings'] | undefined;
		field: FieldEditor;
		/** Framework translator (e.g. for `optional`). */
		t: (key: string) => string;
		/** Workspace translator for `integrations.<name>.configuration.{fields,help}.<field>`. */
		translate?: (key: string) => string;
	} = $props();

	const obj = (v: Value | undefined): { readonly [k: string]: Value } => (value_object(v) ? v : {});
	const configText = (name: string, part: 'fields' | 'help') => {
		const key = `integrations.${integration}.configuration.${part}.${name}`;
		const text = translate(key);
		return text === key ? undefined : text;
	};
	const held = $derived(
		Schema.is(Schema.Record(Schema.String, Schema.Json))(field.value) ? field.value : {}
	);
	const labelOf = (name: string) => configText(name, 'fields') ?? humanise_word(name);
</script>

{#if settings !== undefined}
	{#await settings()}
		<p
			role="status"
			aria-busy="true"
			class="inline-flex items-center gap-2 text-sm text-muted-foreground"
		>
			<Spinner class="size-4" />{t('Loading…')}
		</p>
	{:then module}
		<div id={field.id}>
			<module.default
				ctx={page}
				{connection}
				value={held}
				on_change={(next) => field.on_change(next)}
				disabled={field.disabled}
			/>
		</div>
	{:catch cause}
		<p role="alert" class="text-sm text-destructive">
			{cause instanceof Error ? cause.message : String(cause)}
		</p>
	{/await}
{:else}
	<Stack gap="sm" id={field.id}>
		{#each Object.entries(fields) as [name, kind] (name)}
			{@const help = configText(name, 'help')}
			<Stack gap="xs" class="text-sm">
				<Inline gap="xs" align="center" class="min-w-0">
					<label class="text-label" for={`${field.id}-${name}`}>
						{labelOf(name)}{#if kind.optional === true}{' '}<span class="text-meta"
								>({t('optional')})</span
							>{/if}
					</label>
					{#if help}<DescriptionHint text={help} />{/if}
				</Inline>
				<Editor
					{ctx}
					id={`${field.id}-${name}`}
					{name}
					{kind}
					value={obj(field.value)[name] ?? null}
					on_change={(next) => field.on_change({ ...obj(field.value), [name]: next })}
				/>
			</Stack>
		{/each}
	</Stack>
{/if}
