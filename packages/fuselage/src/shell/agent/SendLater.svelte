<!-- The time a message waits for, picked by the person's own clock. -->
<script lang="ts">
	import { Button, Icon, Input, Popover } from '@norbital-ai/ui';

	let { on_pick, t }: { on_pick: (instant: string) => void; t: (key: string) => string } = $props();
	let open = $state(false),
		at = $state('');
	/** An instant as a `datetime-local` value. */
	const local_minute = (instant: number) =>
		new Date(instant - new Date(instant).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
</script>

<Popover.Root bind:open>
	<Popover.Trigger
		type="button"
		class="grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
		aria-label={t('Schedule message')}
		title={t('Schedule message')}
		data-agent-schedule
	>
		<Icon name="lucide:timer" class="size-4" />
	</Popover.Trigger>
	<Popover.Content side="top" align="end" class="grid w-64 gap-2 p-2">
		<Input
			type="datetime-local"
			min={local_minute(Date.now())}
			bind:value={at}
			aria-label={t('Send at')}
		/>
		<Button
			class="w-full"
			disabled={at === '' || Date.parse(at) <= Date.now()}
			onclick={() => {
				const instant = new Date(at).toISOString();
				open = false;
				at = '';
				on_pick(instant);
			}}
			data-schedule-at
		>
			{t('Schedule')}
		</Button>
	</Popover.Content>
</Popover.Root>
