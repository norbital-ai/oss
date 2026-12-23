<!-- @component An MCP server's configuration: its address, whose account it uses, who Norbius may use it for, and what
each of its tools does (asks first, runs, or is off). The tools are the ones its administrator has seen: a new one is
not offered, and a changed one asks, until "Use these tools" says they were looked at. -->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		Combobox,
		FieldControl,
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
	import { releaseSignIn, reserveSignIn, signInTo } from './setup.ts';

	type Tools = Pick<IntegrationClient, 'tools' | 'approve_tools' | 'refresh_tools' | 'sign_in'>;
	let {
		client,
		connected = false,
		policies,
		field,
		t
	}: {
		/** The connection's client; `null` while it is being made. */
		client: Tools | null;
		/** The server answers: until then it has no tools to list. */
		connected?: boolean;
		policies: readonly string[];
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

	const first = observe_once(() => (client === null || !connected ? null : client.tools()));
	const ACCOUNTS = ['workspace', 'personal'] as const;
	/** The definition's default, shown before the person has chosen. */
	const account = $derived(ACCOUNTS.find((value) => value === text('account')) ?? 'workspace');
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
	/** The viewer signs in for themselves, in the window their click opened; the list is read again once they are back. */
	const signIn = (own: Tools) => {
		reserveSignIn();
		acting = { status: 'busy' };
		fork(
			own.sign_in().pipe(
				Effect.tap((answer) =>
					Effect.sync(() => {
						if ('url' in answer) signInTo(answer.url);
						else releaseSignIn();
						acting = { status: 'idle' };
					})
				)
			),
			(error) => {
				releaseSignIn();
				acting = { status: 'failed', message: error.message };
			}
		);
	};
	const RULES = McpRule.literals;
	const ruleLabel = { ask: 'Ask first', allow: 'Allow', off: 'Off' } as const;
	const summary = (tool: McpLinkTool) => tool.description.split('\n')[0]?.trim() ?? '';
</script>

<Stack gap="lg" id={field.id}>
	{#if text('plugin') !== ''}
		<p class="text-meta" data-mcp-plugin>{t('From the plugin {name}').replace('{name}', text('plugin'))}</p>
	{/if}
	<!-- a row each: the address and the policies take the width, the two accounts stay as wide as their words -->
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
		<FieldControl
			id={`${field.id}-account`}
			label={t('Whose account')}
			help={t(
				'Workspace is one sign-in everyone uses. Each person asks every person to sign in themselves, the first time they need it.'
			)}
			wide
		>
			<SegmentedControl
				id={`${field.id}-account`}
				class="w-fit"
				label={t('Whose account')}
				value={account}
				disabled={field.disabled}
				on_change={(next) => set('account', next)}
				options={[
					{ value: 'workspace', label: t('Workspace') },
					{ value: 'personal', label: t('Each person') }
				]}
			/>
		</FieldControl>
		<FieldControl
			id={`${field.id}-policies`}
			label={t('Who Norbius may use it for')}
			help={t(
				'Administrators always may. A task an automation starts uses the workspace’s account, and only tools that run without asking.'
			)}
			wide
		>
			<Combobox
				id={`${field.id}-policies`}
				multiple
				aria-label={t('Who Norbius may use it for')}
				placeholder={t('Choose policies')}
				options={policies.map((policy) => ({ value: policy, label: policy }))}
				value={allowed}
				disabled={field.disabled}
				on_change={(next) => set('policies', Array.isArray(next) ? next : [])}
			/>
		</FieldControl>
	</Grid>
	{#if client !== null}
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
					{#if listing?.listed === true}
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
				{#if listing.account === 'personal'}
					<Inline gap="sm" align="center" justify="between">
						<p class="text-meta">
							{t('Sign in to this server yourself to read its tools, then check for changes.')}
						</p>
						<Inline gap="sm" align="center" class="shrink-0">
							<Button variant="outline" disabled={busy} data-mcp-sign-in onclick={() => signIn(client)}>
								{t('Sign in')}
							</Button>
							<Button variant="outline" disabled={busy} onclick={() => act(client.refresh_tools())}>
								{t('Check for changes')}
							</Button>
						</Inline>
					</Inline>
				{:else}
					<p class="text-meta">{t('The tools appear once this server is connected.')}</p>
				{/if}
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
									<span class="min-w-0 font-mono text-sm text-foreground [overflow-wrap:anywhere]">{tool.name}</span>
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
								<!-- a tool nobody has looked at has no rule to choose yet -->
								<Badge variant="outline" class="shrink-0 text-warning">{t('New')}</Badge>
							{:else}
								<!-- three words side by side where there is room, one short picker where there is not -->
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
