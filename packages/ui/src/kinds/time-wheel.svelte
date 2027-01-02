<!--
@component
A time of day on scrolling columns, the hour and (at minute precision) the minute: a column snaps an option to its
middle, a click picks one, and Up/Down, Page Up/Down, Home and End step it. An empty wheel rests on `rest`, unpicked.
-->
<script lang="ts" module>
	import { step_from_key } from '../behaviors/index.js';
	/**
	 * The value a key moves a column of `0..max` to, or `null` for a key the column leaves alone. Up is later, as in a
	 * typed segment; Page Up/Down move a quarter of the hour or six hours.
	 */
	export const wheelStep = (
		event: Pick<KeyboardEvent, 'key' | 'shiftKey'>,
		value: number,
		max: number
	): number | null =>
		event.key === 'ArrowLeft' || event.key === 'ArrowRight'
			? null
			: step_from_key(event, { value, min: 0, max, large_step: max === 23 ? 6 : 15 });
	const OPTIONS = {
		hour: Array.from({ length: 24 }, (_, i) => i),
		minute: Array.from({ length: 60 }, (_, i) => i)
	} as const;
</script>

<script lang="ts">
	import { Time } from '@internationalized/date';
	import { bind_scroll_picker } from '../behaviors/index.js';
	import Scroll from '../layout/scroll.svelte';
	import { cn, ui_text } from '../primitives/utils.js';

	let {
		value,
		rest,
		precision = 'minute',
		on_change,
		disabled = false,
		'aria-label': ariaLabel
	}: {
		/** The time picked, or `undefined` while none is. */
		value: Time | undefined;
		/** Where an empty wheel rests: shown, not picked. */
		rest: Time;
		precision?: 'hour' | 'minute';
		on_change(next: Time): void;
		disabled?: boolean;
		/** Names the wheel, such as the end of a range it picks. */
		'aria-label'?: string;
	} = $props();
	const t = ui_text();
	const shown = $derived(value ?? rest);
	const parts = $derived(
		precision === 'hour' ? (['hour'] as const) : (['hour', 'minute'] as const)
	);
	const pad = (n: number) => String(n).padStart(2, '0');
	const pick = (part: 'hour' | 'minute', n: number) =>
		on_change(
			part === 'hour'
				? new Time(n, precision === 'hour' ? 0 : shown.minute)
				: new Time(shown.hour, n)
		);
</script>

<div
	role="group"
	aria-label={ariaLabel}
	class={cn('flex gap-1', disabled && 'pointer-events-none opacity-50')}
	data-time-wheel
	data-empty={value === undefined ? '' : undefined}
>
	{#each parts as part (part)}
		{@const current = part === 'hour' ? shown.hour : shown.minute}
		{@const max = OPTIONS[part].length - 1}
		<div class="relative">
			<div
				aria-hidden="true"
				class={cn(
					'pointer-events-none absolute inset-x-0 top-1/2 h-8 -translate-y-1/2 rounded-control pointer-coarse:h-10',
					value === undefined ? 'bg-muted' : 'bg-accent'
				)}
			></div>
			<Scroll
				name={t(part)}
				role="spinbutton"
				tabindex={disabled ? -1 : 0}
				aria-valuemin={0}
				aria-valuemax={max}
				aria-valuenow={value === undefined ? undefined : current}
				aria-valuetext={value === undefined ? undefined : pad(current)}
				aria-disabled={disabled || undefined}
				class="relative h-40 w-12 snap-y snap-mandatory rounded-control py-16 pointer-coarse:h-[12.5rem] pointer-coarse:w-14 pointer-coarse:py-20 [&>*]:snap-center"
				data-wheel={part}
				onkeydown={(event: KeyboardEvent) => {
					const next = wheelStep(event, current, max);
					if (next === null) return;
					event.preventDefault();
					pick(part, next);
				}}
				onclick={(event: MouseEvent) => {
					const option =
						event.target instanceof Element
							? event.target.closest<HTMLElement>('[data-value]')
							: null;
					if (option !== null) pick(part, Number(option.dataset.value));
				}}
				{@attach bind_scroll_picker({
					selected: () => current,
					on_select: (index) => pick(part, index)
				})}
			>
				{#each OPTIONS[part] as n (n)}
					<div
						data-value={n}
						data-selected={value !== undefined && n === current ? '' : undefined}
						class="flex h-8 cursor-pointer items-center justify-center text-sm text-muted-foreground tabular-nums pointer-coarse:h-10 data-[selected]:font-medium data-[selected]:text-foreground"
					>
						{pad(n)}
					</div>
				{/each}
			</Scroll>
		</div>
	{/each}
</div>
