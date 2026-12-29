<!--
	@component How the workspace's connections of one integration stand, live, for a page that shows what comes through
	them: `Kingdee · Connected`, `Kingdee · Sync failing · 2 hours ago`. It opens each connection's details. Reads the
	`default` query of `sys_integration`: a viewer whose policies grant none of it sees nothing.
	@example
	{#snippet actions()}<ConnectionBadge {ctx} of="kingdee" {note} />{/snippet}
-->
<script lang="ts">
	import { Stack } from '@norbital-ai/ui/layout';
	import type { IntegrationName } from '../decl/names.ts';
	import { shell_zh, time_ago } from '../shell/i18n.ts';
	import { connectionLabel } from '../shell/integration/setup.ts';
	import ConnectionMark from './ConnectionMark.svelte';
	import HealthFacts from './HealthFacts.svelte';
	import { connectionsStanding } from './connection-fsm.kernel.ts';
	import type { PageContext } from './index.ts';

	let {
		ctx,
		of,
		name,
		note
	}: {
		/** The page's own `ctx`. */
		ctx: Pick<PageContext, 'query' | 'catalog' | 'locale'>;
		/** The integration, by its declared name. */
		of: IntegrationName;
		/** What the badge calls it, in the viewer's language; the integration's own name by default. */
		name?: string | undefined;
		/** What the page then shows instead, said in the details while a connection is not well. */
		note?: string | undefined;
	} = $props();

	const t = $derived((key: string) =>
		ctx.locale.toLowerCase().startsWith('zh') ? (shell_zh()[key] ?? key) : key
	);
	const title = $derived(name ?? connectionLabel(of, undefined, t));
	const read = $derived(
		ctx.catalog?.['sys_integration'] === undefined
			? null
			: ctx.query.sys_integration({
					name: 'default',
					where: { integration: { eq: of }, owner: { is_null: true } }
				})
	);
	const standing = $derived(
		read?.current === undefined
			? null
			: connectionsStanding(read.current.rows, t, (at) => time_ago(at, ctx.locale))
	);
</script>

{#if standing !== null}
	{@const { each, label, tone } = standing}
	{#snippet details()}
		<Stack gap="md">
			{#each each as one (one.id)}
				<Stack gap="xs">
					<p class="text-sm font-medium">{one.name}{each.length > 1 ? ` · ${one.label}` : ''}</p>
					<HealthFacts facts={one.facts} {t} locale={ctx.locale} />
				</Stack>
			{/each}
			{#if note !== undefined && tone !== 'success'}<p class="text-sm">{note}</p>{/if}
		</Stack>
	{/snippet}
	<ConnectionMark
		{tone}
		label={`${title} · ${label}`}
		hint={t('Health details')}
		align="end"
		data-connection-badge={of}
		children={each.length > 0 || note !== undefined ? details : undefined}
	/>
{:else if read?.error !== undefined}
	<ConnectionMark
		tone="destructive"
		label={`${title} · ${t('Unavailable')}`}
		data-connection-badge={of}
	/>
{:else if read !== null}
	<span class="h-6 w-32 animate-pulse rounded-badge bg-muted" aria-hidden="true"></span>
{/if}
