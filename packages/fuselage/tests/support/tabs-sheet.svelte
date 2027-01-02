<script lang="ts">
	import { Button, Sheet, Tabs, TabStrip } from '@norbital-ai/ui';

	let { strip = false, on_connect }: { strip?: boolean; on_connect: () => void } = $props();
	const NAMES = ['Integrations', 'Channels', 'MCP', 'Skills', 'Envoys', 'API keys'];
	const tabs = NAMES.map((title) => ({ name: title, title, icon: 'lucide:plug' }));
</script>

{#snippet sheet()}
	<Sheet open title="DeepWiki"><Button onclick={on_connect}>Connect</Button></Sheet>
{/snippet}
<!-- the page beside a sidebar, as the shell has it -->
<div style="height:100dvh;padding-left:280px">
	{#if strip}
		<TabStrip label="Connections" value="MCP" items={tabs} />
		<div class="isolate">{@render sheet()}</div>
	{:else}
		<Tabs value="MCP" tabs={tabs.map((tab) => ({ ...tab, body: sheet }))} />
	{/if}
</div>
