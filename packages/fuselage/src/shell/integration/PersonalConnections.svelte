<!-- @component Built-in Fuselage Shell route `/connections`: the signed-in member's own accounts (personal integrations only), and the sites they let Norbius read. -->
<script lang="ts">
	import { Button, Icon, Surface } from '@norbital-ai/ui';
	import { Stack } from '@norbital-ai/ui/layout';
	import type { ShellPageContext } from '../runtime.ts';
	import Connections from '../../page/Connections.svelte';
	import { based } from '../nav.ts';
	import SystemPage from '../SystemPage.svelte';
	import integrationsBanner from '../assets/banners/integrations.jpg';

	let {
		ctx,
		browser,
		t
	}: {
		ctx: ShellPageContext;
		/** The host's page where they sign in to sites by hand (`ShellBoot.browser_sign_ins`). */
		browser: string | undefined;
		t: (key: string) => string;
	} = $props();
</script>

<SystemPage
	name="connections"
	title={t('My connections')}
	icon="concept:integrations"
	banner={integrationsBanner}
	description={t('Your own accounts: you connect them, and they sync for you alone. They never send messages on your behalf.')}
>
	<Stack gap="md">
		{#if browser !== undefined}
			<Surface as="section" tone="card" padding="none" radius="overlay" class="min-w-0" data-browser-sign-ins>
				<div class="flex min-w-0 items-start gap-3 p-4">
					<span class="grid size-9 shrink-0 place-items-center rounded-control border border-border bg-background">
						<Icon name="lucide:globe" class="size-5" />
					</span>
					<Stack gap="xs" class="min-w-0 flex-1">
						<p class="text-sm font-medium text-foreground">{t('Sites Norbius can read as you')}</p>
						<p class="text-meta">
							{t('Sign in to a site by hand and allow it. Norbius asks you before it changes anything there.')}
						</p>
					</Stack>
					<Button variant="outline" href={`${based(browser)}?lang=${ctx.locale}`} data-sveltekit-reload>{t('Open')}</Button>
				</div>
			</Surface>
		{/if}
		{#if ctx.personal_connections.length > 0}
			<Connections {ctx} scope="personal" translate={t} />
		{/if}
	</Stack>
</SystemPage>
