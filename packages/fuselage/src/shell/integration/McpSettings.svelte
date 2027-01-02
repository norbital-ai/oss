<!-- @component An MCP server's configuration: its address, and who Norbius may use it for (workspace scope only). Its
tools are `McpToolsPanel`'s. -->
<script lang="ts">
	import { Schema } from 'effect';
	import { Combobox, FieldControl, Icon, Input, type FieldEditor } from '@norbital-ai/ui';
	import { Grid, Stack } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';

	let {
		scope = 'workspace',
		policies = [],
		on_inspect_policy = undefined,
		field,
		t
	}: {
		/** Workspace servers configure allowed policies; personal servers omit them. */
		scope?: 'workspace' | 'personal';
		policies?: readonly string[];
		on_inspect_policy?: ((policy: string) => void) | undefined;
		field: Pick<FieldEditor, 'id' | 'value' | 'disabled' | 'on_change'>;
		t: (key: string) => string;
	} = $props();

	const held = $derived(
		Schema.is(Schema.Record(Schema.String, Schema.Json))(field.value) ? field.value : {}
	);
	const text = (name: string) => {
		const value = held[name];
		return typeof value === 'string' ? value : '';
	};
	const allowed = $derived(
		Array.isArray(held['policies'])
			? held['policies'].filter(
					(value): value is string => typeof value === 'string' && policies.includes(value)
				)
			: []
	);
	const set = (name: string, value: Json) => field.on_change({ ...held, [name]: value });
</script>

<Stack gap="lg" id={field.id}>
	{#if text('plugin') !== ''}
		<p class="text-meta" data-mcp-plugin>
			{t('From the plugin {name}').replace('{name}', text('plugin'))}
		</p>
	{/if}
	<Grid minimum="card" gap="md">
		<FieldControl id={`${field.id}-url`} label={t('Server address')} required wide>
			<Input
				id={`${field.id}-url`}
				type="url"
				placeholder="https://"
				autocomplete="off"
				value={text('url')}
				disabled={field.disabled}
				oninput={(event) => set('url', event.currentTarget.value.trim())}
			/>
		</FieldControl>
		{#if scope === 'workspace'}
			<FieldControl
				id={`${field.id}-policies`}
				label={t('Allowed policies')}
				help={t(
					'Administrators always may. A task an automation starts uses the workspace’s connection, and only tools that run without asking.'
				)}
				wide
			>
				<div class="flex flex-col gap-2">
					<Combobox
						id={`${field.id}-policies`}
						multiple
						aria-label={t('Allowed policies')}
						placeholder={t('Choose policies')}
						options={policies.map((policy) => ({ value: policy, label: policy }))}
						value={allowed}
						disabled={field.disabled}
						on_change={(next) => set('policies', Array.isArray(next) ? next : [])}
					/>
					{#if on_inspect_policy !== undefined && allowed.length > 0}
						<div class="flex flex-wrap gap-1.5">
							{#each allowed as policy (policy)}
								<button
									type="button"
									data-policy-chip={policy}
									onclick={() => on_inspect_policy(policy)}
									class="inline-flex items-center gap-1 rounded-badge border border-border bg-muted/50 px-2 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
								>
									<span>{policy}</span>
									<Icon name="lucide:arrow-up-right" class="size-3 text-muted-foreground" />
								</button>
							{/each}
						</div>
					{/if}
				</div>
			</FieldControl>
		{/if}
	</Grid>
</Stack>
