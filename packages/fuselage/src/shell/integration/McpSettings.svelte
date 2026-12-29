<!-- @component An MCP server's configuration: its address, who Norbius may use it for (workspace scope only),
and optionally its tools (when rendered standalone outside the dedicated Tools tab). -->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		Combobox,
		FieldControl,
		Icon,
		Input,
		SegmentedControl,
		Spinner,
		type FieldEditor
	} from '@norbital-ai/ui';
	import { Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import type { McpLinkTool, McpLinkTools } from '@norbital-ai/host-api';
	import type { IntegrationClient } from '../../page/integrations.ts';
	import { McpRule, ruleOf } from '../../engine/agent/mcp-rule.ts';
	import type { Json } from '../../decl/values.ts';

	type Tools = Pick<IntegrationClient, 'tools' | 'approve_tools' | 'refresh_tools'>;
	let {
		client,
		connected = false,
		scope = 'workspace',
		show_tools = true,
		policies = [],
		on_inspect_policy = undefined,
		field,
		t
	}: {
		/** The connection's client; `null` while it is being made. */
		client: Tools | null;
		/** The server answers: until then it has no tools to list. */
		connected?: boolean;
		/** Workspace servers configure allowed policies; personal servers omit them. */
		scope?: 'workspace' | 'personal';
		/** Renders the inline tool list (false when a dedicated Tools tab owns tool inspection). */
		show_tools?: boolean;
		policies?: readonly string[];
		on_inspect_policy?: ((policy: string) => void) | undefined;
		field: Pick<FieldEditor, 'id' | 'value' | 'disabled' | 'on_change'>;
		t: (key: string) => string;
	} = $props();

	const Rules = Schema.Record(Schema.String, McpRule);
	const held = $derived(
		Schema.is(Schema.Record(Schema.String, Schema.Json))(field.value) ? field.value : {}
	);
	const text = (name: string) => {
		const value = held[name];
		return typeof value === 'string' ? value : '';
	};
	const chosen = $derived<{ readonly [tool: string]: McpRule }>(
		Option.getOrElse(Schema.decodeUnknownOption(Rules)(held['tools']), () => ({}))
	);
	const allowed = $derived(
		Array.isArray(held['policies'])
			? held['policies'].filter(
					(value): value is string => typeof value === 'string' && policies.includes(value)
				)
			: []
	);
	const set = (name: string, value: Json) => field.on_change({ ...held, [name]: value });

	const first = observe_once(() =>
		!show_tools || client === null || !connected ? null : client.tools()
	);
	/** What an act on the list answered, shown in place of the first read. */
	let acted = $state.raw<McpLinkTools | null>(null);
	type Acting =
		| { readonly status: 'idle' }
		| { readonly status: 'busy' }
		| { readonly status: 'failed'; readonly message: string };
	let acting = $state.raw<Acting>({ status: 'idle' });
	const listing = $derived(acted ?? first.current ?? null);
	const unseen = $derived((listing?.tools ?? []).filter((tool) => tool.state !== 'seen'));
	const busy = $derived(acting.status === 'busy' || first.loading);
	const act = (work: Effect.Effect<McpLinkTools, { readonly message: string }>) => {
		acting = { status: 'busy' };
		fork(
			work.pipe(
				Effect.tap((next) =>
					Effect.sync(() => {
						acted = next;
						acting = { status: 'idle' };
					})
				)
			),
			(error) => (acting = { status: 'failed', message: error.message })
		);
	};
	const RULES = McpRule.literals;
	const ruleLabel = { ask: 'Ask first', allow: 'Allow', off: 'Off' } as const;
	const summary = (tool: McpLinkTool) => tool.description.split('\n')[0]?.trim() ?? '';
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
	{#if show_tools && client !== null}
		<Stack gap="sm" data-mcp-tools>
			<Inline gap="sm" align="center" justify="between" class="min-h-8">
				<Inline gap="xs" align="center">
					<span class="text-label">{t('Tools')}</span>
					{#if busy}<Spinner class="size-4" />{/if}
				</Inline>
				<Inline gap="sm" align="center">
					{#if unseen.length > 0}
						<Button
							variant="outline"
							disabled={busy || field.disabled}
							data-mcp-approve
							onclick={() => act(client.approve_tools(unseen.map((tool) => tool.name)))}
						>
							{t('Use these tools')}
						</Button>
					{/if}
					{#if connected}
						<Button
							variant="outline"
							disabled={busy}
							data-mcp-refresh
							onclick={() => act(client.refresh_tools())}
						>
							{t('Check for changes')}
						</Button>
					{/if}
				</Inline>
			</Inline>
			{#if acting.status === 'failed'}
				<p role="alert" class="text-sm text-destructive [overflow-wrap:anywhere]">
					{acting.message}
				</p>
			{:else if first.error !== undefined && listing === null}
				<p role="alert" class="text-sm text-destructive [overflow-wrap:anywhere]">
					{first.error.message}
				</p>
			{/if}
			{#if !connected}
				<p class="text-meta">{t('The tools appear once this server is connected.')}</p>
			{:else if listing !== null && !listing.listed}
				<p class="text-meta">{t('The tools appear once this server is connected.')}</p>
			{:else if listing !== null && listing.tools.length === 0}
				<p class="text-meta">{t('This server lists no tools.')}</p>
			{:else if listing !== null}
				{#if unseen.length > 0}
					<p class="text-meta">
						{t(
							'Norbius is offered no new tool, and asks before a changed one, until you have looked at it.'
						)}
					</p>
				{/if}
				<ul class="divide-y divide-border/60 border-t border-border/60">
					{#each listing.tools as tool (tool.name)}
						<li
							class="flex min-w-0 items-start gap-3 py-2"
							data-mcp-tool={tool.name}
							data-state={tool.state}
						>
							<div class="min-w-0 flex-1">
								<Inline gap="xs" align="center" class="min-w-0">
									<span class="min-w-0 font-mono text-sm text-foreground [overflow-wrap:anywhere]"
										>{tool.name}</span
									>
									{#if tool.read_only}<Badge variant="outline" class="shrink-0">
											{t('Reads only')}
										</Badge>{/if}
									{#if tool.state === 'changed'}
										<Badge variant="outline" class="shrink-0 text-warning">{t('Changed')}</Badge>
									{/if}
								</Inline>
								{#if summary(tool) !== ''}
									<p class="line-clamp-2 text-meta [overflow-wrap:anywhere]">{summary(tool)}</p>
								{/if}
							</div>
							{#if tool.state === 'new'}
								<Badge variant="outline" class="shrink-0 text-warning">{t('New')}</Badge>
							{:else}
								<SegmentedControl
									class="max-md:w-32 flex-none"
									data-dense-control
									label={tool.name}
									value={ruleOf(chosen[tool.name], tool)}
									disabled={field.disabled}
									on_change={(rule) => set('tools', { ...chosen, [tool.name]: rule })}
									options={RULES.map((rule) => ({ value: rule, label: t(ruleLabel[rule]) }))}
								/>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</Stack>
	{/if}
</Stack>
