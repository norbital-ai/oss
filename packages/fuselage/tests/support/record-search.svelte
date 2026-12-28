<script lang="ts">
	import {
		RichComposer,
		parseMarkdownMentions,
		type CommandItem,
		type CommandTrigger
	} from '@norbital-ai/ui';
	import type { Effect } from 'effect';
	let {
		mentions,
		commands,
		allow_slash_spaces,
		onkeydown
	}: {
		mentions(query: string): Effect.Effect<CommandItem[], Error>;
		commands?(query: string): Effect.Effect<CommandItem[], Error>;
		allow_slash_spaces?: (query: string) => boolean;
		onkeydown?(event: KeyboardEvent): void;
	} = $props();
	let text = $state('');
	const triggers = $derived<readonly CommandTrigger[]>([
		...(commands === undefined
			? []
			: [
					{
						char: '/',
						start: 'word' as const,
						spaces: allow_slash_spaces ?? true,
						items: commands
					}
				]),
		{
			char: '@',
			start: 'word' as const,
			spaces: false,
			items: mentions
		}
	]);
</script>

<RichComposer
	value={text}
	on_change={(value) => (text = value)}
	{triggers}
	parse_chips={parseMarkdownMentions}
	variant="boxed"
	menu_side="bottom"
	aria-label="Message"
	{onkeydown}
/>
