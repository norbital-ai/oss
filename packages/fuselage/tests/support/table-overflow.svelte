<script lang="ts">
	import { Table, type UiContext } from '@norbital-ai/ui';

	const ctx: UiContext = { ui: { kinds: {} } };
	const row = (id: string) => ({ id, a: 'x', b: 'x', c: 'x', d: 'x', e: 'x', f: 'x' });
	const run = () => {};
</script>

<!-- wider than its box, its rows selectable and with a menu of actions -->
<div style="width:700px;height:400px;display:flex;flex-direction:column">
	<Table
		{ctx}
		of={[row('one'), row('two')]}
		columns={[
			{ field: 'a', width: 180 },
			{ field: 'b', width: 180 },
			{ field: 'c', width: 180 },
			{ field: 'd', width: 180 },
			{ field: 'e', width: 180 },
			{ field: 'f', width: 180 }
		]}
		toolbar={{ select: true }}
		actions={[
			{ label: 'Open', run },
			{ label: 'Archive', run }
		]}
	/>
</div>
