<!--
	Settings → Organization → Policies (`/workspace/organization/policies[/<name>]`):
	Read-only inspector for every source-declared policy's description, reverse usage,
	resolved rate limits (`Workspace policy` vs `Engine default` vs `Platform`), model grants,
	and capabilities — plus a collapsible Workspace Baseline & Platform Security Limits strip.
-->
<script lang="ts">
	import { Badge, Button, EmptyState, Icon, Sheet, Table, type UiContext } from '@norbital-ai/ui';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import type { PolicyLimitView, PolicySummary } from '../../protocol/shell-schemas.ts';
	import { MEMBER_RATE_DEFAULTS, VISITOR_RATE_DEFAULTS } from '../../engine/access/authority.ts';
	import { PLATFORM_SECURITY_LIMITS } from './policy-catalogue.ts';

	let {
		ctx,
		t,
		policies,
		selected = null,
		has_foundry = false,
		on_preview_policy,
		on_navigate
	}: {
		ctx: UiContext;
		t: (key: string) => string;
		policies: readonly PolicySummary[];
		selected?: string | null;
		has_foundry?: boolean;
		on_preview_policy?: ((policy: string) => void) | undefined;
		on_navigate: (href: string) => void;
	} = $props();

	type FilterKind = 'all' | 'custom' | 'public';
	let filter = $state<FilterKind>('all');
	let search = $state('');
	let baselineOpen = $state(false);

	const isPublicPolicy = (policy: PolicySummary): boolean =>
		policy.used_by.public_apps.length > 0 || policy.used_by.public_kiosks.length > 0;

	const counts = $derived({
		all: policies.length,
		custom: policies.filter((p) => p.has_custom_limits).length,
		public: policies.filter(isPublicPolicy).length
	});

	const filteredPolicies = $derived.by(() => {
		const needle = search.trim().toLowerCase();
		return policies.filter((p) => {
			if (filter === 'custom' && !p.has_custom_limits) return false;
			if (filter === 'public' && !isPublicPolicy(p)) return false;
			if (needle === '') return true;
			return (
				p.name.toLowerCase().includes(needle) || t(p.description).toLowerCase().includes(needle)
			);
		});
	});

	const usedBySummary = (policy: PolicySummary): string => {
		const parts: string[] = [];
		const u = policy.used_by;
		if (u.teams.length > 0)
			parts.push(
				u.teams.length === 1 ? t('1 team') : t('{n} teams').replace('{n}', String(u.teams.length))
			);
		if (u.envoys.length > 0)
			parts.push(
				u.envoys.length === 1
					? t('1 envoy')
					: t('{n} envoys').replace('{n}', String(u.envoys.length))
			);
		if (u.automations.length > 0)
			parts.push(
				u.automations.length === 1
					? t('1 automation')
					: t('{n} automations').replace('{n}', String(u.automations.length))
			);
		if (u.public_apps.length > 0)
			parts.push(t('Public: {names}').replace('{names}', u.public_apps.join(', ')));
		if (u.public_kiosks.length > 0)
			parts.push(t('Public kiosk: {names}').replace('{names}', u.public_kiosks.join(', ')));
		if (u.member_kiosks.length > 0)
			parts.push(t('Kiosk: {names}').replace('{names}', u.member_kiosks.join(', ')));
		if (u.mcp_servers.length > 0)
			parts.push(
				u.mcp_servers.length === 1
					? t('1 MCP server')
					: t('{n} MCP servers').replace('{n}', String(u.mcp_servers.length))
			);
		if (u.signup) parts.push(t('Self sign-up'));
		return parts.length === 0 ? '—' : parts.join(' · ');
	};

	const customLimitCount = (policy: PolicySummary): number =>
		policy.limits.filter((limit) => limit.source === 'workspace').length;

	const tableRows = $derived(
		filteredPolicies.map((policy) => ({
			id: policy.name,
			name: policy.name,
			audience: policy.audience,
			description: policy.description ? t(policy.description) : '—',
			used_by: usedBySummary(policy),
			rate_limits: policy.has_custom_limits
				? t('Custom ({n})').replace('{n}', String(customLimitCount(policy)))
				: t('Default'),
			has_custom_limits: policy.has_custom_limits
		}))
	);
	type PolicyRow = (typeof tableRows)[number];

	const activePolicy = $derived(
		selected === null ? null : (policies.find((p) => p.name === selected) ?? null)
	);

	const LIMIT_LABELS: Readonly<Record<string, string>> = {
		act: 'Record changes (act)',
		read: 'Page & data reads (read)',
		agent: 'Norbius turns (agent)',
		upload: 'File uploads (upload)',
		convert: 'Document conversions (convert)',
		register: 'Anonymous registrations (register)',
		start: 'Manual job starts (start)',
		'envoys.receive': 'Envoy inbound (envoys.receive)',
		'session.send_code': 'Sign-in codes',
		'session.verify_code': 'Code verifications',
		'session.ip': 'Auth requests',
		'signup.sms': 'Sign-up SMS (workspace)',
		'signup.sms.ip': 'Sign-up SMS (per IP)'
	};
	const limitLabel = (key: string): string =>
		LIMIT_LABELS[key] !== undefined ? t(LIMIT_LABELS[key]) : key;

	const PER_LABELS: Readonly<Record<PolicyLimitView['per'], string>> = {
		actor: 'per actor',
		ip: 'per IP',
		sender: 'per sender',
		subject: 'per subject',
		envoy: 'per envoy'
	};
	const SOURCE_LABELS: Readonly<Record<PolicyLimitView['source'], string>> = {
		workspace: 'Workspace policy',
		default: 'Engine default',
		platform: 'Platform'
	};

	const hasEnvoyReceiveRule = (policy: PolicySummary): boolean =>
		policy.limits.some((l) => l.key === 'envoys.receive');

	const writeGrantSummary = (
		grant: {
			readonly restricted_fields?: boolean;
			readonly conditional: boolean;
			readonly verdict: boolean;
		} | null,
		moves?: Readonly<Record<string, 'all' | readonly string[]>> | null
	): string => {
		if (grant === null) return t('No');
		const notes: string[] = [];
		if (grant.verdict) notes.push(t('Verdict check'));
		else if (grant.conditional) notes.push(t('Conditional'));
		if (grant.restricted_fields) notes.push(t('Selected fields'));
		if (moves != null) {
			const entries = Object.values(moves);
			const totalMoves = entries.reduce((acc, v) => acc + (v === 'all' ? 1 : v.length), 0);
			if (entries.some((v) => v === 'all')) notes.push(t('All state moves'));
			else if (totalMoves > 0)
				notes.push(
					totalMoves === 1
						? t('1 state move')
						: t('{n} state moves').replace('{n}', String(totalMoves))
				);
		}
		return notes.length === 0 ? t('Yes') : notes.join(' · ');
	};
</script>

{#snippet nameCell({ row }: { row: PolicyRow; value: unknown })}
	<Inline gap="xs" align="center">
		<code class="font-mono text-xs font-medium text-foreground">{row.name}</code>
		<Badge variant="outline" class="text-micro">{row.audience}</Badge>
	</Inline>
{/snippet}

{#snippet rateCell({ row }: { row: PolicyRow; value: unknown })}
	<Badge variant={row.has_custom_limits ? 'brand' : 'outline'} class="tabular-nums">
		{row.rate_limits}
	</Badge>
{/snippet}

{#snippet policiesHeader()}
	<div class="flex flex-col">
		<div
			class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-card px-2 py-1.5"
		>
			<div
				class="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-sm bg-surface-track p-0.5 text-xs"
				role="group"
				aria-label={t('Filter policies')}
			>
				{#each [{ id: 'all', label: t('All'), count: counts.all }, { id: 'custom', label: t('Custom limits'), count: counts.custom }, { id: 'public', label: t('Public'), count: counts.public }] as const as item (item.id)}
					<button
						type="button"
						aria-pressed={filter === item.id}
						data-policies-filter={item.id}
						onclick={() => (filter = item.id)}
						class="inline-flex h-full items-center rounded-[3px] px-2 font-medium tabular-nums transition-colors {filter ===
						item.id
							? 'bg-surface-active text-foreground inset-ring-1 inset-ring-border-active shadow-active'
							: 'text-content-secondary hover:text-foreground'}"
					>
						{item.label} ({item.count})
					</button>
				{/each}
			</div>

			<div
				class="flex h-8 min-w-36 flex-1 items-center gap-1.5 rounded-sm border border-border-control bg-surface-input px-2 focus-within:border-ring/70"
			>
				<Icon name="lucide:search" class="size-3.5 shrink-0 text-muted-foreground" />
				<input
					type="search"
					bind:value={search}
					placeholder={t('Search policies…')}
					aria-label={t('Search policies')}
					data-policies-search
					class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground [@media(pointer:coarse)]:text-base"
				/>
				{#if search !== ''}
					<button
						type="button"
						class="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
						aria-label={t('Clear')}
						onclick={() => (search = '')}
					>
						<Icon name="lucide:x" class="size-3" />
					</button>
				{/if}
			</div>

			<button
				type="button"
				aria-expanded={baselineOpen}
				onclick={() => (baselineOpen = !baselineOpen)}
				data-policies-baseline-toggle
				class="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
			>
				<Icon name="lucide:shield" class="size-3.5 shrink-0" />
				<span>{t('Baseline limits')}</span>
				<Icon
					name={baselineOpen ? 'lucide:chevron-up' : 'lucide:chevron-down'}
					class="size-3 shrink-0"
				/>
			</button>
		</div>

		{#if baselineOpen}
			<div
				class="shrink-0 border-b border-border bg-muted/20 px-3 py-2 text-xs"
				data-policies-baseline-strip
			>
				<div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
					<span class="font-medium text-foreground"
						>{t('Workspace baseline & platform security limits')}</span
					>
					<Badge variant="outline" class="h-5 text-micro font-normal"
						>{t('Read-only from source')}</Badge
					>
				</div>
				<dl class="divide-y divide-border/50">
					<div class="grid gap-1 py-1.5 sm:grid-cols-[11rem_1fr]">
						<dt class="font-medium text-foreground">{t('Member defaults')}</dt>
						<dd
							class="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-micro text-muted-foreground tabular-nums"
						>
							{#each MEMBER_RATE_DEFAULTS as rule (rule.key)}
								<span>{rule.key}: {rule.rate} ({t(PER_LABELS[rule.per])})</span>
							{/each}
						</dd>
					</div>
					<div class="grid gap-1 py-1.5 sm:grid-cols-[11rem_1fr]">
						<dt class="font-medium text-foreground">{t('Visitor defaults')}</dt>
						<dd
							class="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-micro text-muted-foreground tabular-nums"
						>
							{#each VISITOR_RATE_DEFAULTS as rule (rule.key)}
								<span>{rule.key}: {rule.rate} ({t(PER_LABELS[rule.per])})</span>
							{/each}
						</dd>
					</div>
					<div class="grid gap-1 py-1.5 sm:grid-cols-[11rem_1fr]">
						<dt class="font-medium text-foreground">{t('Platform security walls')}</dt>
						<dd
							class="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-micro text-muted-foreground tabular-nums"
						>
							{#each PLATFORM_SECURITY_LIMITS as rule (rule.key)}
								<span>{limitLabel(rule.key)}: {rule.rate} ({t(PER_LABELS[rule.per])})</span>
							{/each}
						</dd>
					</div>
				</dl>
			</div>
		{/if}
	</div>
{/snippet}

<div class="flex h-full min-h-0 flex-1 flex-col" data-policies-inspector>
	<Table
		{ctx}
		of={tableRows}
		key="organization_policies"
		chrome="integrated"
		toolbar={false}
		header={policiesHeader}
		controlled
		on_open={(row) =>
			on_navigate(`/workspace/organization/policies/${encodeURIComponent(row.name)}`)}
		columns={[
			{ field: 'name', label: t('Policy'), cell: nameCell },
			{ field: 'description', label: t('Description') },
			{ field: 'used_by', label: t('Used by') },
			{ field: 'rate_limits', label: t('Rate limits'), cell: rateCell }
		]}
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="shield"
				title={policies.length === 0 ? t('No policies declared') : t('No matching policies')}
				hint={policies.length === 0
					? t('Policies are declared in workspace source and assigned to teams or envoys.')
					: t('Try clearing the search or switching the filter.')}
			/>
		{/snippet}
	</Table>
</div>

<!-- Policy Detail Sheet -->
<Sheet
	open={activePolicy !== null}
	title={activePolicy?.name ?? t('Policy')}
	memory="organization-policy"
	class="[--sheet-w:44rem]"
	on_open_change={(open) => {
		if (!open && activePolicy !== null) on_navigate('/workspace/organization/policies');
	}}
>
	{#if activePolicy !== null}
		{@const policy = activePolicy}
		{@const u = policy.used_by}
		<Stack gap="lg" class="pb-6 text-sm" data-policy-detail={policy.name}>
			<!-- Header: description + Foundry link -->
			<div class="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
				<div class="min-w-0 flex-1">
					<Inline gap="xs" align="center" class="flex-wrap">
						<code class="font-mono text-sm font-medium text-foreground">{policy.name}</code>
						<Badge variant="outline" class="text-micro">{policy.audience}</Badge>
						<Badge variant="outline" class="text-micro">{t('Read-only from source')}</Badge>
					</Inline>
					{#if policy.extends.length > 0}
						<Inline gap="xs" align="center" class="mt-1.5 flex-wrap text-xs text-muted-foreground">
							<span>{t('Extends')}:</span>
							{#each policy.extends as parent (parent)}
								<button
									type="button"
									onclick={() =>
										on_navigate(`/workspace/organization/policies/${encodeURIComponent(parent)}`)}
									class="inline-flex items-center rounded-badge border border-border bg-card px-2 py-0.5 font-mono text-micro text-foreground hover:border-border-active hover:bg-surface-hover"
								>
									{parent}
								</button>
							{/each}
						</Inline>
					{/if}
					{#if policy.description !== ''}
						<p class="mt-1 text-meta">{t(policy.description)}</p>
					{/if}
				</div>
				<Inline gap="xs" class="shrink-0">
					{#if on_preview_policy !== undefined && policy.audience !== 'system'}
						<Button
							type="button"
							variant="outline"
							class="shrink-0"
							onclick={() => on_preview_policy(policy.name)}
							data-preview-policy={policy.name}
						>
							<Icon name="lucide:eye" class="size-3.5" />
							{t('Preview as policy')}
						</Button>
					{/if}
					{#if has_foundry}
						<Button
							type="button"
							variant="outline"
							class="shrink-0"
							onclick={() =>
								on_navigate(
									`/workspace/foundry/sandbox?file=${encodeURIComponent(`src/access_control/policy/+${policy.name}.policy.ts`)}`
								)}
							data-open-policy-foundry
						>
							{t('Open in Foundry')}
							<Icon name="lucide:arrow-up-right" class="size-3.5" />
						</Button>
					{/if}
				</Inline>
			</div>

			<!-- Used by -->
			<Stack gap="sm" data-policy-used-by>
				<h3 class="text-overline">{t('Used by')}</h3>
				{#if u.teams.length === 0 && u.envoys.length === 0 && u.automations.length === 0 && u.public_apps.length === 0 && u.public_kiosks.length === 0 && u.member_kiosks.length === 0 && u.mcp_servers.length === 0 && !u.signup}
					<p class="text-meta">
						{t('Not currently assigned to any team, envoy, automation, or surface.')}
					</p>
				{:else}
					<dl class="grid gap-2 text-xs">
						{#if u.teams.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Teams')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.teams as team (team.id)}
										<button
											type="button"
											onclick={() =>
												on_navigate(`/workspace/organization/teams/${encodeURIComponent(team.id)}`)}
											class="inline-flex items-center gap-1 rounded-badge border border-border bg-card px-2 py-0.5 text-foreground hover:border-border-active hover:bg-surface-hover"
										>
											{team.name}
										</button>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.envoys.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Envoys')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.envoys as envoy (envoy.id)}
										<button
											type="button"
											onclick={() =>
												on_navigate(`/workspace/connection/envoys/${encodeURIComponent(envoy.id)}`)}
											class="inline-flex items-center gap-1 rounded-badge border border-border bg-card px-2 py-0.5 text-foreground hover:border-border-active hover:bg-surface-hover"
										>
											{envoy.name}
										</button>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.automations.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Automations')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.automations as name (name)}
										<button
											type="button"
											onclick={() =>
												on_navigate(
													`/workspace/command-center/queue/automations/${encodeURIComponent(name)}`
												)}
											class="inline-flex items-center gap-1 rounded-badge border border-border bg-card px-2 py-0.5 font-mono text-foreground hover:border-border-active hover:bg-surface-hover"
										>
											{name}
										</button>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.mcp_servers.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('MCP servers')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.mcp_servers as server (server.id)}
										<button
											type="button"
											onclick={() =>
												on_navigate(`/workspace/connection/mcp/${encodeURIComponent(server.id)}`)}
											class="inline-flex items-center gap-1 rounded-badge border border-border bg-card px-2 py-0.5 text-foreground hover:border-border-active hover:bg-surface-hover"
										>
											{server.name}
										</button>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.public_apps.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Public apps')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.public_apps as app (app)}
										<Badge variant="outline" class="font-mono">{app}</Badge>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.public_kiosks.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Public kiosks')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.public_kiosks as kiosk (kiosk)}
										<Badge variant="outline" class="font-mono">{kiosk}</Badge>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.member_kiosks.length > 0}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Member kiosks')}</dt>
								<dd class="flex flex-wrap gap-1.5">
									{#each u.member_kiosks as kiosk (kiosk)}
										<Badge variant="outline" class="font-mono">{kiosk}</Badge>
									{/each}
								</dd>
							</div>
						{/if}
						{#if u.signup}
							<div class="flex flex-wrap items-center gap-1.5">
								<dt class="min-w-24 text-muted-foreground">{t('Admission')}</dt>
								<dd>
									<button
										type="button"
										onclick={() => on_navigate('/workspace/organization/access')}
										class="inline-flex items-center gap-1 rounded-badge border border-border bg-card px-2 py-0.5 text-foreground hover:border-border-active hover:bg-surface-hover"
									>
										{t('Self sign-up')}
									</button>
								</dd>
							</div>
						{/if}
					</dl>
				{/if}
			</Stack>

			<!-- Effective rate limits -->
			<Stack gap="sm" data-policy-limits>
				<h3 class="text-overline">{t('Effective rate limits')}</h3>
				<div class="overflow-x-auto rounded-md border border-border bg-card">
					<table class="w-full border-collapse text-left text-xs">
						<thead class="border-b border-border bg-muted/40 text-muted-foreground">
							<tr>
								<th class="px-3 py-2 font-medium">{t('Limit')}</th>
								<th class="px-3 py-2 font-medium">{t('Rate')}</th>
								<th class="px-3 py-2 font-medium">{t('Scope')}</th>
								<th class="px-3 py-2 font-medium">{t('Source')}</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-border/70">
							{#each policy.limits as rule, idx (`${rule.key}-${rule.per}-${idx}`)}
								<tr>
									<td class="px-3 py-2 font-medium text-foreground">{limitLabel(rule.key)}</td>
									<td class="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-foreground">
										{rule.rate}
									</td>
									<td class="whitespace-nowrap px-3 py-2 text-muted-foreground">
										{t(PER_LABELS[rule.per])}
									</td>
									<td class="whitespace-nowrap px-3 py-2">
										<Badge
											variant={rule.source === 'workspace' ? 'brand' : 'outline'}
											class="text-micro"
										>
											{t(SOURCE_LABELS[rule.source])}
										</Badge>
									</td>
								</tr>
							{/each}
							{#if u.envoys.length > 0 && !hasEnvoyReceiveRule(policy)}
								<tr>
									<td class="px-3 py-2 font-medium text-foreground">
										{t('Envoy inbound (envoys.receive)')}
									</td>
									<td class="px-3 py-2 text-muted-foreground" colspan="3">
										{t('Not limited (uses agent turn limit per envoy)')}
									</td>
								</tr>
							{/if}
						</tbody>
					</table>
				</div>
				<p class="text-meta">
					{t(
						'Holders of multiple policies are checked against each policy’s limits — the strictest matching rate applies.'
					)}
				</p>
			</Stack>

			<!-- Data access -->
			<Stack gap="sm" data-policy-grants>
				<h3 class="text-overline">
					{t('Data access ({n})').replace('{n}', String(policy.grants.length))}
				</h3>
				{#if policy.grants.length === 0}
					<p class="text-meta">{t('This policy grants no model reads or writes.')}</p>
				{:else}
					<div class="overflow-x-auto rounded-md border border-border bg-card">
						<table class="w-full border-collapse text-left text-xs">
							<thead class="border-b border-border bg-muted/40 text-muted-foreground">
								<tr>
									<th class="px-3 py-2 font-medium">{t('Model')}</th>
									<th class="px-3 py-2 font-medium">{t('Read')}</th>
									<th class="px-3 py-2 font-medium">{t('Create')}</th>
									<th class="px-3 py-2 font-medium">{t('Update')}</th>
									<th class="px-3 py-2 font-medium">{t('Delete')}</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-border/70">
								{#each policy.grants as grant (grant.model)}
									<tr>
										<td class="px-3 py-2 font-mono font-medium text-foreground">{grant.model}</td>
										<td class="px-3 py-2 text-muted-foreground">
											{#if grant.queries.length === 0}
												{t('No')}
											{:else}
												<div class="flex flex-wrap gap-1">
													{#each grant.queries as q (q.name)}
														<Badge variant="outline" class="font-mono text-micro">
															{q.name} ({q.scoped ? t('scoped') : t('all')}{q.history
																? ` + ${t('history')}`
																: ''})
														</Badge>
													{/each}
												</div>
											{/if}
										</td>
										<td class="px-3 py-2 text-muted-foreground">
											{writeGrantSummary(grant.create)}
										</td>
										<td class="px-3 py-2 text-muted-foreground">
											{writeGrantSummary(grant.update, grant.update?.moves)}
										</td>
										<td class="px-3 py-2 text-muted-foreground">
											{writeGrantSummary(grant.delete)}{grant.erase ? ` · ${t('Erase')}` : ''}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			</Stack>

			<!-- Capabilities -->
			<Stack gap="sm" data-policy-capabilities>
				<h3 class="text-overline">{t('Capabilities')}</h3>
				<dl class="grid gap-2 text-xs">
					<div class="flex flex-wrap items-center gap-1.5">
						<dt class="min-w-32 text-muted-foreground">{t('Apps')}</dt>
						<dd class="flex flex-wrap gap-1">
							{#if policy.capabilities.apps.length === 0}
								<span class="text-muted-foreground">—</span>
							{:else}
								{#each policy.capabilities.apps as app (app)}
									<Badge variant="outline" class="font-mono text-micro">{app}</Badge>
								{/each}
							{/if}
						</dd>
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						<dt class="min-w-32 text-muted-foreground">{t('Automations')}</dt>
						<dd class="flex flex-wrap gap-1">
							{#if policy.capabilities.automations.length === 0}
								<span class="text-muted-foreground">—</span>
							{:else}
								{#each policy.capabilities.automations as name (name)}
									<button
										type="button"
										onclick={() =>
											on_navigate(
												`/workspace/command-center/queue/automations/${encodeURIComponent(name)}`
											)}
										class="inline-flex items-center rounded-badge border border-border bg-card px-2 py-0.5 font-mono text-micro text-foreground hover:border-border-active hover:bg-surface-hover"
									>
										{name}
									</button>
								{/each}
							{/if}
						</dd>
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						<dt class="min-w-32 text-muted-foreground">{t('Syncs')}</dt>
						<dd class="flex flex-wrap gap-1">
							{#if policy.capabilities.syncs.length === 0}
								<span class="text-muted-foreground">—</span>
							{:else}
								{#each policy.capabilities.syncs as item (item)}
									<Badge variant="outline" class="font-mono text-micro">{item}</Badge>
								{/each}
							{/if}
						</dd>
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						<dt class="min-w-32 text-muted-foreground">{t('Tools')}</dt>
						<dd class="flex flex-wrap gap-1">
							{#if policy.capabilities.tools.length === 0}
								<span class="text-muted-foreground">—</span>
							{:else}
								{#each policy.capabilities.tools as item (item)}
									<Badge variant="outline" class="font-mono text-micro">{item}</Badge>
								{/each}
							{/if}
						</dd>
					</div>
					<div class="flex flex-wrap items-center gap-1.5">
						<dt class="min-w-32 text-muted-foreground">{t('Personal connections')}</dt>
						<dd class="flex flex-wrap gap-1">
							{#if policy.capabilities.personal_connections.length === 0}
								<span class="text-muted-foreground">—</span>
							{:else}
								{#each policy.capabilities.personal_connections as item (item)}
									<Badge variant="outline" class="font-mono text-micro">{item}</Badge>
								{/each}
							{/if}
						</dd>
					</div>
				</dl>
			</Stack>
		</Stack>
	{/if}
</Sheet>
