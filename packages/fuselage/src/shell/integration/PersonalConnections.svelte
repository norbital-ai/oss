<!-- @component Built-in Fuselage Shell route `/connections`: the signed-in member's own accounts (personal integrations only). -->
<script lang="ts">
	import type { ShellPageContext } from '../runtime.ts';
	import Connections from '../../page/Connections.svelte';
	import SystemPage from '../SystemPage.svelte';
	import integrationsBanner from '../assets/banners/integrations.jpg';

	let {
		ctx,
		t
	}: {
		ctx: ShellPageContext;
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
	<Connections {ctx} scope="personal" translate={t} />
</SystemPage>
