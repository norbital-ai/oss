<!--
@component
	One metric's trend over time as an inline SVG line chart: the first line is the use, dashed lines are what bounds it
	(a capacity, a machine's total). Hovering reads every line at that time.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { UI_TEXT, ui_text_for } from '../i18n.js';
	type UsageChartLine = Readonly<{
		/** The legend name. */
		label: string;
		/** A bound (capacity, total) drawn dashed and faded, rather than the use. */
		bound: boolean;
		/** Samples in time order (`at` in epoch milliseconds); a null value is a gap. */
		points: ReadonlyArray<Readonly<{ at: number; value: number | null }>>;
	}>;

	export type UsageChartProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The metric's name above the chart; also its accessible label. */
		title: string;
		/** Short plain-language explanation of what the chart measures. */
		description?: string;
		/** How the headline readout summarizes the primary line (`peak` default, `sum` for counters, `latest` for storage). */
		aggregation?: 'peak' | 'sum' | 'latest';
		/** How values read: `bytes`, `MiB`, `micro-SGD`, `seconds`, `load per core`, else a suffix. */
		unit: string;
		/** The series: the first is the use; the x axis follows its sample times. */
		lines: ReadonlyArray<UsageChartLine>;
		/** Peak use as a fraction of capacity (0–1), shown as a percentage beside the title; null hides it. */
		utilization?: number | null;
	};

	const peakValue = (values: ReadonlyArray<number | null>): number | null => {
		const known = values.filter((value) => value !== null);
		return known.length === 0 ? null : Math.max(...known);
	};
	const sumValue = (values: ReadonlyArray<number | null>): number | null => {
		let total = 0,
			seen = false;
		for (const value of values) {
			if (value === null) continue;
			total += value;
			seen = true;
		}
		return seen ? total : null;
	};
	const latestValue = (values: ReadonlyArray<number | null>): number | null => {
		for (let i = values.length - 1; i >= 0; i--) {
			const value = values[i];
			if (value !== null && value !== undefined) return value;
		}
		return null;
	};
	const BYTES = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	const SINGULAR_UNIT: Readonly<Record<string, string>> = {
		jobs: 'job',
		members: 'member',
		connections: 'connection',
		lines: 'line',
		slots: 'slot',
		statements: 'statement'
	};
	/** A reading in its unit, for people. */
	export function format_metric_value(
		unit: string,
		value: number | null,
		locale?: string,
		unavailable?: string
	): string {
		if (value === null)
			return (
				unavailable ??
				(locale !== undefined ? ui_text_for(locale).unavailable : undefined) ??
				UI_TEXT.unavailable
			);
		if (unit === 'bytes' || unit === 'MiB') {
			let scaled = unit === 'MiB' ? value * 1024 * 1024 : value,
				step = 0;
			while (scaled >= 1024 && step < BYTES.length - 1) {
				scaled /= 1024;
				step++;
			}
			return `${scaled.toLocaleString(locale, { maximumFractionDigits: 1 })} ${BYTES[step]}`;
		}
		if (unit === 'micro-SGD')
			return new Intl.NumberFormat(locale ?? 'en-SG', {
				style: 'currency',
				currency: 'SGD',
				maximumFractionDigits: value > 0 && value < 10_000 ? 6 : 2
			}).format(value / 1_000_000);
		if (unit === 'seconds')
			return value >= 3600
				? `${(value / 3600).toLocaleString(locale, { maximumFractionDigits: 1 })} h`
				: `${value.toLocaleString(locale, { maximumFractionDigits: 1 })} s`;
		if (unit === 'load per core') return `${Math.round(value * 100)}%`;
		const label = value === 1 ? (SINGULAR_UNIT[unit] ?? unit) : unit;
		return `${value.toLocaleString(locale, { maximumFractionDigits: 1 })} ${label}`;
	}
</script>

<script lang="ts">
	import { create_slider } from '../behaviors/index.js';
	import { ui_text } from '../primitives/utils.js';

	let {
		ctx,
		title,
		description,
		aggregation = 'peak',
		unit,
		lines,
		utilization = null
	}: UsageChartProps = $props();
	const host = $derived(ctx.ui.kinds);
	const t = ui_text();
	const metric = (value: number | null) =>
		value === null ? t('unavailable') : format_metric_value(unit, value, host.locale);
	const W = 600,
		H = 160;
	// the use is the brand line; its bounds and category series take the chart palette after it
	const COLORS = [
		'var(--brand)',
		'var(--chart-2)',
		'var(--chart-3)',
		'var(--chart-4)',
		'var(--chart-5)',
		'var(--muted-foreground)'
	];
	const length = $derived(Math.max(0, ...lines.map((line) => line.points.length)));
	const maximum = $derived(peakValue(lines.flatMap((line) => line.points.map((p) => p.value))));
	const primaryValues = $derived(lines[0]?.points.map((p) => p.value) ?? []);
	const primaryPeak = $derived(peakValue(primaryValues));
	const primaryTotal = $derived(sumValue(primaryValues));
	const primaryLatest = $derived(latestValue(primaryValues));
	const lineSummary = (line: UsageChartLine): number | null => {
		const values = line.points.map((p) => p.value);
		if (line.bound) return latestValue(values);
		if (aggregation === 'sum') return sumValue(values);
		if (aggregation === 'latest') return latestValue(values);
		return peakValue(values);
	};
	const top = $derived((maximum ?? 0) * 1.1 || 1);
	const x = (i: number) => (length <= 1 ? 0 : (i / (length - 1)) * W);
	const y = (value: number) => H - (value / top) * H;
	const path = (line: UsageChartLine) =>
		line.points
			.map((p, i) =>
				p.value === null
					? ''
					: `${i === 0 || line.points[i - 1]?.value === null ? 'M' : 'L'}${x(i)},${y(p.value)}`
			)
			.join(' ');
	const first = $derived(lines[0]?.points[0]?.at),
		last = $derived(lines[0]?.points.at(-1)?.at);
	let hover = $state<number | null>(null);
	const at = $derived(hover === null ? null : lines[0]?.points[hover]?.at);
	const hoverFraction = $derived(hover === null || length <= 1 ? 0 : hover / (length - 1));
	const scrubber = create_slider({
		min: 0,
		max: () => Math.max(0, length - 1),
		step: 1,
		value: () => hover ?? 0,
		on_change: (index) => {
			if (length > 0) hover = index;
		}
	});
	function hoverAt(event: PointerEvent & { currentTarget: HTMLElement }) {
		if (length === 0) return;
		const box = event.currentTarget.getBoundingClientRect();
		if (box.width <= 0) return;
		hover = Math.min(
			Math.max(0, length - 1),
			Math.max(0, Math.round(((event.clientX - box.left) / box.width) * Math.max(0, length - 1)))
		);
	}
	const when = (millis: number) =>
		new Date(millis).toLocaleString(host.locale, { dateStyle: 'short', timeStyle: 'short' });
</script>

<figure class="flex h-full min-w-0 flex-col gap-2 rounded-md border border-border p-3 text-xs">
	<figcaption class="flex flex-col gap-0.5">
		<div class="flex items-baseline justify-between gap-2">
			<span class="min-w-0 truncate text-xs font-medium text-foreground">{title}</span>
			<span class="text-meta shrink-0 tabular-nums">
				{#if utilization !== null}{t('peakCapacity').replace(
						'{n}',
						String(Math.round(utilization * 100))
					)} · {metric(primaryPeak)}{:else if aggregation === 'sum'}{t('total')}
					{metric(primaryTotal)}{:else if aggregation === 'latest'}{t('latest')}
					{metric(primaryLatest)}{:else}{t('peak')} {metric(primaryPeak)}{/if}
			</span>
		</div>
		{#if description}<span class="text-meta leading-snug">{description}</span>{/if}
	</figcaption>
	<div
		class="relative min-h-32 w-full flex-1 touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-ring"
		{@attach scrubber.track}
		{...scrubber.thumb_attrs()}
		aria-label={`${title} ${t('overTime')}`}
		aria-valuetext={at === undefined || at === null ? undefined : when(at)}
		onpointermove={hoverAt}
		onpointerleave={() => (hover = null)}
		onblur={() => (hover = null)}
	>
		{#if hover !== null && length > 0}
			<!-- Beside the sample under the pointer, over the plot: reading a point never moves the chart. -->
			<div
				class="pointer-events-none absolute top-0 z-10 flex flex-col gap-0.5 rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs tabular-nums"
				data-usage-chart-readout
				style:left={hoverFraction <= 0.5 ? `calc(${hoverFraction * 100}% + 10px)` : undefined}
				style:right={hoverFraction > 0.5 ? `calc(${(1 - hoverFraction) * 100}% + 10px)` : undefined}
				style:max-width={`min(16rem, calc(${(hoverFraction <= 0.5 ? 1 - hoverFraction : hoverFraction) * 100}% - 12px))`}
			>
				{#if at != null}<span class="text-meta">{when(at)}</span>{/if}
				{#each lines as line, i (line.label)}
					<span class="flex items-center justify-between gap-3">
						<span class="flex min-w-0 items-center gap-1.5">
							<span
								class="inline-block h-0.5 w-3 shrink-0"
								style:background={COLORS[i % COLORS.length]}
								style:opacity={line.bound ? 0.6 : 1}
							></span>
							<span class="truncate text-muted-foreground">{line.label}</span>
						</span>
						<span class="shrink-0 font-medium text-foreground">
							{metric(line.points[hover]?.value ?? null)}
						</span>
					</span>
				{/each}
			</div>
		{/if}
		<svg
			viewBox={`0 0 ${W} ${H}`}
			preserveAspectRatio="none"
			class="block h-full min-h-32 w-full"
			aria-hidden="true"
		>
			<line x1="0" x2={W} y1={H} y2={H} class="stroke-border" vector-effect="non-scaling-stroke" />
			{#each lines as line, i (line.label)}
				<path
					d={path(line)}
					fill="none"
					stroke={COLORS[i % COLORS.length]}
					stroke-width="1.5"
					stroke-dasharray={line.bound ? '4 3' : undefined}
					vector-effect="non-scaling-stroke"
				/>
			{/each}
			{#if hover !== null}
				<line
					x1={x(hover)}
					x2={x(hover)}
					y1="0"
					y2={H}
					class="stroke-muted-foreground"
					vector-effect="non-scaling-stroke"
				/>
			{/if}
		</svg>
	</div>
	<div class="text-meta flex flex-wrap justify-between gap-x-3 gap-y-1 tabular-nums">
		<span>{first === undefined ? '' : when(first)}</span>
		<span>
			{#if aggregation === 'sum'}{t('peakPerStep')} {metric(primaryPeak)}{:else}{t('maximum')}
				{metric(maximum)}{/if}
		</span>
		<span>{last === undefined ? '' : when(last)}</span>
	</div>
	<ul class="flex flex-wrap gap-x-4 gap-y-1 text-xs">
		{#each lines as line, i (line.label)}
			<li class="flex items-center gap-1.5">
				<span
					class="inline-block h-0.5 w-4 shrink-0"
					style:background={COLORS[i % COLORS.length]}
					style:opacity={line.bound ? 0.6 : 1}
				></span>
				<span>{line.label}</span>{#if lines.length > 1}<span class="text-meta tabular-nums">
						{metric(lineSummary(line))}
					</span>{/if}
			</li>
		{/each}
	</ul>
</figure>
