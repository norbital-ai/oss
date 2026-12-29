<!--
@component
Dedicated `Tools` panel for an MCP server's Representation Sheet, with Level-2 tunneling
(`/<scope>/connection/mcp/<id>/tools/<tool-name>`) showing full tool metadata, rule selection,
and JSON Schema via `<StructuredData>`.
-->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		EmptyState,
		Icon,
		SegmentedControl,
		Spinner,
		StructuredData,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import { Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { McpLinkTool, McpLinkTools } from '@norbital-ai/host-api';
	import type { Json } from '../../decl/values.ts';
	import { McpRule, ruleOf } from '../../engine/agent/mcp-rule.ts';
	import type { IntegrationClient } from '../../page/integrations.ts';
	import type { ConnectionContext } from './setup.ts';

	let {
		ctx,
		page,
		connection,
		revision,
		configuration_value = {},
		client,
		connected,
		can_edit,
		selected_tool = null,
		on_select_tool,
		on_saved,
		t
	}: {
		ctx: UiContext;
		page: ConnectionContext;
		connection: { readonly id: string; readonly name: string };
		revision?: number | undefined;
		configuration_value?: Json | undefined;
		client: Pick<IntegrationClient, 'tools' | 'approve_tools' | 'refresh_tools'>;
		connected: boolean;
		can_edit: boolean;
		selected_tool?: string | null;
		on_select_tool?: (tool: string | null) => void;
		on_saved?: (() => void) | undefined;
		t: (key: string) => string;
	} = $props();

	const Rules = Schema.Record(Schema.String, McpRule);
	const held = $derived(
		Schema.is(Schema.Record(Schema.String, Schema.Json))(configuration_value)
			? configuration_value
			: {}
	);
	let optimisticRules = $state<Record<string, McpRule>>({});
	const chosen = $derived<{ readonly [tool: string]: McpRule }>({
		...Option.getOrElse(Schema.decodeUnknownOption(Rules)(held['tools']), () => ({})),
		...optimisticRules
	});

	const first = observe_once(() => (!connected ? null : client.tools()));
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

	const saveRule = (toolName: string, rule: McpRule) => {
		const fuselage = page.ui.fuselage;
		if (!can_edit || fuselage === undefined) return;
		const nextTools = { ...chosen, [toolName]: rule };
		optimisticRules = { ...optimisticRules, [toolName]: rule };
		const nextConfig: { [k: string]: Json } = { ...held, tools: nextTools };
		fork(
			fuselage
				.act({
					'sys_integration.update': [
						{
							target:
								revision === undefined ? { id: connection.id } : { id: connection.id, revision },
							set: { configuration: nextConfig }
						}
					]
				})
				.pipe(
					Effect.tap((outcome) =>
						Effect.sync(() => {
							if (outcome.kind === 'committed') {
								optimisticRules = {};
								on_saved?.();
							} else {
								const next = { ...optimisticRules };
								delete next[toolName];
								optimisticRules = next;
								toast.error(t('Could not save the tool rule.'));
							}
						})
					)
				),
			(cause) => {
				const next = { ...optimisticRules };
				delete next[toolName];
				optimisticRules = next;
				toast.error(cause.message);
			}
		);
	};

	const RULES = McpRule.literals;
	const ruleLabel = { ask: 'Ask first', allow: 'Allow', off: 'Off' } as const;
	const summary = (tool: McpLinkTool) => tool.description.split('\n')[0]?.trim() ?? '';
	const openedTool = $derived(
		selected_tool === null
			? null
			: (listing?.tools.find((tool) => tool.name === selected_tool) ?? null)
	);
</script>

<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-mcp-tools-panel>
	{#if selected_tool !== null}
		<div class="flex items-center justify-between gap-2 border-b border-border pb-2">
			<Button variant="ghost" class="-ml-2 h-8 px-2 text-xs" onclick={() => on_select_tool?.(null)}>
				<Icon name="lucide:arrow-left" class="size-3.5" />
				{t('Back')}: {connection.name}
			</Button>
			{#if openedTool !== null && openedTool.state !== 'new'}
				<SegmentedControl
					data-dense-control
					label={openedTool.name}
					value={ruleOf(chosen[openedTool.name], openedTool)}
					disabled={!can_edit}
					on_change={(rule) => saveRule(openedTool.name, rule)}
					options={RULES.map((rule) => ({ value: rule, label: t(ruleLabel[rule]) }))}
				/>
			{/if}
		</div>
		{#if busy && openedTool === null}
			<div class="flex items-center gap-2 py-6 text-xs text-muted-foreground" role="status">
				<Spinner class="size-3.5" />{t('Loading…')}
			</div>
		{:else if openedTool === null}
			<EmptyState
				variant="inset"
				icon="search"
				title={t('Tool not found')}
				hint={t('This tool is no longer advertised by the server.')}
			/>
		{:else}
			<Scroll name="mcp-tool-detail" size="fill" layout="stack" gap="md">
				<Stack gap="xs">
					<Inline gap="xs" align="center">
						<h3 class="font-mono text-sm font-semibold text-foreground wrap-anywhere">
							{openedTool.name}
						</h3>
						{#if openedTool.read_only}
							<Badge variant="outline">{t('Reads only')}</Badge>
						{/if}
						{#if openedTool.state === 'new'}
							<Badge variant="outline" class="text-warning">{t('New')}</Badge>
						{:else if openedTool.state === 'changed'}
							<Badge variant="outline" class="text-warning">{t('Changed')}</Badge>
						{/if}
					</Inline>
					{#if openedTool.description !== ''}
						<p class="whitespace-pre-wrap text-sm text-muted-foreground">
							{openedTool.description}
						</p>
					{/if}
				</Stack>
				{#if openedTool.state !== 'seen' && can_edit}
					<div
						class="flex items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs"
					>
						<span>
							{openedTool.state === 'new'
								? t('This tool is new and hidden from Norbius until approved.')
								: t('This tool changed since it was last approved.')}
						</span>
						<Button
							variant="outline"
							disabled={busy}
							onclick={() => act(client.approve_tools([openedTool.name]))}
						>
							{t('Use this tool')}
						</Button>
					</div>
				{/if}
				<Stack gap="xs">
					<p class="text-label">{t('Input schema')}</p>
					<StructuredData {ctx} value={openedTool.input} name={openedTool.name} />
				</Stack>
			</Scroll>
		{/if}
	{:else}
		<Inline gap="sm" align="center" justify="between" class="min-h-8 shrink-0">
			<Inline gap="xs" align="center">
				<span class="text-label">{t('Tools')}</span>
				{#if listing?.listed === true}
					<Badge variant="outline" class="tabular-nums">{listing.tools.length}</Badge>
				{/if}
				{#if busy}<Spinner class="size-3.5" />{/if}
			</Inline>
			<Inline gap="xs" align="center">
				{#if unseen.length > 0 && can_edit}
					<Button
						variant="outline"
						disabled={busy}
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
			<p role="alert" class="text-sm text-destructive wrap-anywhere">{acting.message}</p>
		{:else if first.error !== undefined && listing === null}
			<p role="alert" class="text-sm text-destructive wrap-anywhere">{first.error.message}</p>
		{/if}

		{#if !connected}
			<EmptyState
				variant="inset"
				icon="link"
				title={t('Not connected')}
				hint={t('The tools appear once this server is connected.')}
			/>
		{:else if listing === null && busy}
			<div class="flex items-center gap-2 py-6 text-xs text-muted-foreground" role="status">
				<Spinner class="size-3.5" />{t('Loading…')}
			</div>
		{:else if listing === null || !listing.listed || listing.tools.length === 0}
			<EmptyState
				variant="inset"
				icon="search"
				title={t('This server lists no tools.')}
				hint={t('Check for changes after updating the remote MCP server.')}
			/>
		{:else}
			{#if unseen.length > 0}
				<p class="text-meta shrink-0">
					{t(
						'Norbius is offered no new tool, and asks before a changed one, until you have looked at it.'
					)}
				</p>
			{/if}
			<Scroll name="mcp-tools-list" size="fill">
				<ul class="divide-y divide-border/60 border-t border-border/60">
					{#each listing.tools as tool (tool.name)}
						<li
							class="flex min-w-0 items-start gap-3 py-2"
							data-mcp-tool={tool.name}
							data-state={tool.state}
						>
							<button
								type="button"
								class="min-w-0 flex-1 rounded-sm text-left outline-hidden hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
								onclick={() => on_select_tool?.(tool.name)}
							>
								<Inline gap="xs" align="center" class="min-w-0">
									<span
										class="min-w-0 font-mono text-xs font-medium text-foreground [overflow-wrap:anywhere]"
									>
										{tool.name}
									</span>
									{#if tool.read_only}
										<Badge variant="outline" class="shrink-0">{t('Reads only')}</Badge>
									{/if}
									{#if tool.state === 'changed'}
										<Badge variant="outline" class="shrink-0 text-warning">{t('Changed')}</Badge>
									{/if}
								</Inline>
								{#if summary(tool) !== ''}
									<p class="line-clamp-2 text-meta [overflow-wrap:anywhere]">{summary(tool)}</p>
								{/if}
							</button>
							{#if tool.state === 'new'}
								<Badge variant="outline" class="shrink-0 text-warning">{t('New')}</Badge>
							{:else}
								<SegmentedControl
									class="max-md:w-32 flex-none"
									data-dense-control
									label={tool.name}
									value={ruleOf(chosen[tool.name], tool)}
									disabled={!can_edit}
									on_change={(rule) => saveRule(tool.name, rule)}
									options={RULES.map((rule) => ({ value: rule, label: t(ruleLabel[rule]) }))}
								/>
							{/if}
						</li>
					{/each}
				</ul>
			</Scroll>
		{/if}
	{/if}
</div>
