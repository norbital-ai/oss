<!--
@component
A bar, line, area or donut chart over a model (bucketed by `x`), an aggregate's buckets, a declared query's rows or rows,
live while shown: `x` names the category, `y` the numbers (`count`, `sum.amount`). It fills its parent, down to 16rem.
@example
<Chart {ctx} of="jobs" x="status" y="count" kind="bar" />
-->
<script lang="ts" module>
	import type { Json, UiContext } from '../client/contract.js';
	import type { ModelKey } from '../model/types.js';
	import type { ChartRow, ViewSource } from './series.js';
	/** Horizontal (`y`) or vertical (`x`) guide line drawn across a line chart. */
	export type ChartReferenceLine =
		| {
				readonly axis: 'y';
				readonly value: number;
				readonly label?: string;
				readonly tone?: 'muted' | 'danger' | 'brand';
				readonly dashed?: boolean;
		  }
		| {
				readonly axis: 'x';
				readonly value: string | number;
				readonly label?: string;
				readonly tone?: 'muted' | 'danger' | 'brand';
				readonly dashed?: boolean;
		  };
	/** Per-series label, semantic color and stroke style override (e.g. historical solid vs projected dashed). */
	export type ChartSeriesStyle = {
		readonly label?: string;
		readonly color?: string;
		readonly dashed?: boolean;
	};
	/** `of` is a model, an aggregate's page of buckets, a declared query's rows or page, or rows; `y` names numbers (`count`, `sum.amount`). */
	type ChartProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/**
		 * The data: a model (one aggregate bucketed by `x`, measuring each `y`), an aggregate's buckets, a declared query's
		 * rows or page, or rows; re-read live while shown.
		 */
		of: ModelKey | ViewSource;
		/** A model's scope: only its rows are measured. */
		where?: Json;
		/** The category field: one bar, point or slice per value. */
		x: string;
		/** The numeric field, or several as series in palette order; a donut plots only the first. */
		y: string | readonly string[];
		/** The chart type. Default `'bar'`. */
		kind?: 'bar' | 'line' | 'area' | 'donut' | 'scatter';
		/** Hold each value until the next x position. Applies to line charts. */
		interpolation?: 'linear' | 'step';
		/** Bar charts only: `'horizontal'` lays categories down the side. Default `'vertical'`. */
		orientation?: 'horizontal' | 'vertical';
		/** Bar and area charts: stack the `y` series instead of grouping (bars) or overlapping (areas). Default false. */
		stack?: boolean;
		/** A caption above the chart; also names the data in loading and error states. */
		title?: string;
		/** The viewer clicked a category or point: cross-filter by it. `row` holds the category's text and each `y` as a number. */
		on_select?: (bucket: { readonly x: string; readonly row: ChartRow }) => void;
		/** The selected category, highlighted. */
		selected?: string | null;
		/** With `on_select`, a button per category above the chart. Default `true`; `false` for a dense time series, whose plot is clicked. */
		bucket_buttons?: boolean;
		/** Labelled guide lines on a line chart, at a `y` or an `x`. */
		reference_lines?: readonly ChartReferenceLine[];
		/** Each series' label, colour and dash, by `y` field. */
		series_styles?: Readonly<Record<string, ChartSeriesStyle>>;
		/** Adds a Copy TSV control for the aggregate data. */
		copyable?: boolean;
	};
	/** A model chart's one aggregate: every bucket of `x`, a `count` and each `sum.f`/`avg.f`/`min.f`/`max.f` the series name. */
	const measures = (x: string, ys: readonly string[], where: Json | undefined) => {
		const by: Record<string, string[]> = {};
		for (const y of ys) {
			const dot = y.indexOf('.');
			if (dot > 0) (by[y.slice(0, dot)] ??= []).push(y.slice(dot + 1));
		}
		return { by: [x], count: true, ...by, all: true, ...(where === undefined ? {} : { where }) };
	};
</script>

<script lang="ts">
	import { curveStepAfter } from 'd3-shape';
	import { fuselage_of } from '../client/context.js';
	import { format } from '../kinds/kind.js';
	import { humanize, msg } from '../text/messages.js';
	import { axisInset, axisText, isDay, series, sourceState, type SourceRows } from './series.js';
	import ReadGate from '../read/ReadGate.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { coarsePointer } from '../primitives/utils.js';
	import { toast } from '../toast/toast.svelte.js';
	import type { ReadState } from '../read/state.js';

	let {
		ctx,
		of,
		where,
		x,
		y,
		kind = 'bar',
		interpolation = 'linear',
		orientation = 'vertical',
		stack = false,
		title,
		on_select,
		selected = null,
		bucket_buttons = true,
		reference_lines,
		series_styles,
		copyable = false
	}: ChartProps = $props();
	function copyChartTsv(rows: readonly ChartRow[]) {
		if (rows.length === 0) return;
		const cols = [x, ...ys];
		const header = cols.join('\t');
		const body = rows.map((r) =>
			cols.map((c) => String(r[c] ?? '').replaceAll('\t', ' ')).join('\t')
		);
		const tsv = [header, ...body].join('\n');
		const write = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
		if (typeof write === 'function') {
			void write.call(navigator.clipboard, tsv).then(
				() =>
					toast.success(
						rows.length === 1
							? msg(fuselage, 'table.copiedOne')
							: msg(fuselage, 'table.copied', { n: rows.length })
					),
				() => toast.error(msg(fuselage, 'table.copyFailed'))
			);
			return;
		}
		toast.error(msg(fuselage, 'table.copyFailed'));
	}
	const fuselage = $derived(fuselage_of(ctx));
	// Bottom holds the x tick labels (32) and the legend beneath them (32); each side only what its own labels take.
	const plotPadding = (inset: { readonly left: number; readonly right: number }) => ({
		top: 12,
		bottom: 64,
		...inset
	});
	// Explicit SVG font-family keeps axis labels in Geist on engines (e.g. Moli's usvg) that do not inherit body CSS fonts into SVG.
	const chartFont = "'Geist Variable', 'Geist', 'Noto Sans', ui-sans-serif, system-ui, sans-serif";
	const svgProps = { 'font-family': chartFont };
	// Band/point x scales show every category by default; thin them to one label per 80px like layerchart's continuous axes.
	const axis = {
		stroke: 'var(--border)',
		fill: 'var(--muted-foreground)',
		tickLabelProps: { stroke: 'none', strokeWidth: 0, 'font-family': chartFont }
	};
	const spaced = { ...axis, tickSpacing: 80 };
	// a day reads as every other day on the page does
	const tooltip = $derived({
		header: {
			format: (value: unknown) =>
				typeof value === 'string' && isDay(value)
					? format({ kind: 'date' }, value, { locale: fuselage.locale })
					: String(value)
		}
	});
	const touchTooltipContext = $derived(
		coarsePointer.current
			? {
					touchEvents: 'pan-y' as const,
					hideDelay: 1200
				}
			: undefined
	);
	type PlotMeasure =
		| { readonly status: 'pending' }
		| { readonly status: 'measured'; readonly width: number; readonly height: number }
		| { readonly status: 'settled_empty' };
	let plotEl = $state<HTMLDivElement | null>(null);
	let plotMeasure = $state.raw<PlotMeasure>({ status: 'pending' });
	$effect(() => {
		const el = plotEl;
		if (el === null) return;
		let cancelled = false;
		let frame = 0;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			const width = Math.round(rect.width || el.clientWidth);
			const height = Math.round(rect.height || el.clientHeight);
			if (width > 0 && height > 0) {
				plotMeasure = { status: 'measured', width, height };
				return true;
			}
			return false;
		};
		const observer =
			typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure());
		observer?.observe(el);
		// Some layout engines (e.g. Moli) leave newly mounted flex subtrees at 0×0 until fonts settle and
		// do not re-fire ResizeObserver afterwards: wait for `document.fonts.ready` then re-measure across
		// a bounded number of frames so print readiness waits for real plot dimensions without deadlocking.
		const retry = (remaining: number) => {
			if (cancelled || measure()) return;
			if (remaining <= 0) {
				if (plotMeasure.status === 'pending') plotMeasure = { status: 'settled_empty' };
				return;
			}
			frame = requestAnimationFrame(() => retry(remaining - 1));
		};
		if (!measure()) {
			frame = requestAnimationFrame(() => {
				if (cancelled || measure()) return;
				const fontsReady = typeof document !== 'undefined' ? document.fonts?.ready : undefined;
				if (fontsReady) {
					void fontsReady.then(() => retry(8));
				} else {
					retry(4);
				}
			});
		}
		return () => {
			cancelled = true;
			cancelAnimationFrame(frame);
			observer?.disconnect();
		};
	});
	const chartSize = $derived(
		plotMeasure.status === 'measured'
			? { width: plotMeasure.width, height: plotMeasure.height }
			: {}
	);
	const plotBusy = $derived(plotMeasure.status === 'pending');
	const ys = $derived(typeof y === 'string' ? [y] : [...y]);
	// a model chart's `y` names a measure the aggregate answers, never a bare field
	const unmeasured = $derived(
		typeof of === 'string'
			? ys.find((k) => k !== 'count' && !/^(sum|avg|min|max)\.\w+$/.test(k))
			: undefined
	);
	const read: ReadState<SourceRows> = $derived(
		unmeasured !== undefined
			? {
					kind: 'error',
					code: 'invalid',
					message: `Chart of a model: y '${unmeasured}' names a measure, 'count' or '<sum|avg|min|max>.<field>' (e.g. 'sum.amount')`
				}
			: sourceState(typeof of === 'string' ? fuselage.aggregate(of, measures(x, ys, where)) : of)
	);
	const loadPlots = () => import('./plots.js');
	const COLORS = [
		'var(--chart-1, #2563eb)',
		'var(--chart-2, #60a5fa)',
		'var(--chart-3, #0f766e)',
		'var(--chart-4, #84cc16)',
		'var(--chart-5, #f59e0b)'
	];
	const lines = $derived(
		ys.map((key, i) => {
			const style = series_styles?.[key];
			const color = style?.color ?? COLORS[i % COLORS.length];
			if (color === undefined) throw new Error('The chart series has no palette color.');
			// a measure is named `sum.amount`: read that exact key, never a dotted path (layerchart walks a string accessor)
			return {
				key,
				label: style?.label ?? humanize(key),
				value: (d: ChartRow) => d[key],
				color
			};
		})
	);
	const ruleStroke = (tone: ChartReferenceLine['tone']) =>
		tone === 'danger'
			? 'var(--destructive)'
			: tone === 'brand'
				? 'var(--brand)'
				: 'var(--muted-foreground)';
	const useCustomLineMarks = $derived(
		Boolean(
			reference_lines?.length ||
			(series_styles && Object.values(series_styles).some((s) => s.dashed === true))
		)
	);
</script>

<figure class="group/chart flex h-full min-h-64 min-w-0 flex-1 flex-col gap-2" data-view="chart">
	<ReadGate {ctx} state={read} what={title ?? msg(fuselage, 'chart.data')}>
		{#snippet children(value)}
			{@const data = series(
				value,
				x,
				ys,
				typeof of === 'string' ? { t: (key: string) => fuselage.t(key), model: of, field: x } : {}
			)}
			{@const first_y = ys[0]}
			{@const xAxis = { ...spaced, format: axisText(data, x, fuselage.locale) }}
			{#if title || (copyable && data.length > 0)}
				<div class="flex items-center justify-between gap-2">
					{#if title}<span class="truncate text-sm font-semibold">{title}</span>{:else}<span
						></span>{/if}
					{#if copyable && data.length > 0}
						<button
							type="button"
							data-chart-copy
							class="hit-expand border-border text-muted-foreground hover:text-foreground active:bg-accent inline-flex h-6 items-center gap-1 rounded border px-1.5 text-micro opacity-0 transition-opacity group-hover/chart:opacity-100 focus-visible:opacity-100"
							onclick={() => copyChartTsv(data)}
						>
							<Glyph name="copy" class="size-3" />
							<span>{msg(fuselage, 'chart.copyTsv')}</span>
						</button>
					{/if}
				</div>
			{/if}
			{#if on_select && bucket_buttons && data.length > 0}
				<div
					class="flex flex-wrap items-center gap-1"
					role="group"
					aria-label={msg(fuselage, 'chart.filterBuckets')}
					data-chart-buckets
				>
					{#each data as row (String(row[x]))}
						{@const key = String(row[x])}
						{@const active = selected === key}
						<button
							type="button"
							data-chart-bucket={key}
							aria-pressed={active}
							onclick={() => on_select({ x: key, row })}
							class={[
								'hit-expand rounded-full border px-2 py-0.5 text-micro transition-colors active:scale-[0.98]',
								active
									? 'border-brand bg-brand/15 text-brand-text font-medium'
									: 'border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground'
							]}
						>
							{key}
						</button>
					{/each}
				</div>
			{/if}
			{#if data.length === 0}
				<p
					class="text-muted-foreground flex min-h-0 flex-1 items-center justify-center rounded-md border border-dashed p-4 text-center text-sm"
					data-read="empty"
				>
					{msg(fuselage, 'chart.empty')}
				</p>
			{:else}
				{#await loadPlots()}
					<div class="min-h-0 flex-1" aria-busy="true"></div>
				{:then { AreaChart, BarChart, LineChart, PieChart, Rule, scalePoint, ScatterChart, Spline, Text }}
					{#if kind === 'donut'}
						<div
							class="relative min-h-52 min-w-0 flex-1 overflow-clip"
							aria-busy={plotBusy ? 'true' : undefined}
							bind:this={plotEl}
						>
							<PieChart
								{...chartSize}
								data={data.map((d) => ({
									key: String(d[x]),
									value: first_y === undefined ? 0 : Number(d[first_y] ?? 0)
								}))}
								key="key"
								value="value"
								label="key"
								innerRadius={0.68}
								tooltipContext={touchTooltipContext}
								onArcClick={on_select
									? (_event, details) => {
											const clicked = details.data as { key?: string } | undefined;
											const row = data.find((r) => String(r[x]) === String(clicked?.key ?? ''));
											if (row) on_select({ x: String(row[x]), row });
										}
									: undefined}
								props={{ svg: svgProps, tooltip }}
							/>
						</div>
					{:else}
						<!-- clip, never scroll: the plot fills this box, and a scrollbar for its sub-pixel overflow resizes the plot every frame -->
						<div
							class="relative min-h-52 min-w-0 flex-1 overflow-clip"
							aria-busy={plotBusy ? 'true' : undefined}
							bind:this={plotEl}
						>
							{#if kind === 'scatter'}<ScatterChart
									{...chartSize}
									{data}
									{x}
									padding={plotPadding(
										axisInset(data, x, ys, { flush: false, stack: false, locale: fuselage.locale })
									)}
									series={lines}
									tooltipContext={touchTooltipContext}
									props={{ svg: svgProps, xAxis, yAxis: axis, tooltip }}
									legend
								/>
							{:else if kind === 'bar'}<BarChart
									{...chartSize}
									{data}
									x={orientation === 'horizontal' ? undefined : x}
									y={orientation === 'horizontal' ? x : undefined}
									{orientation}
									padding={orientation === 'horizontal'
										? {
												bottom: 64,
												top: 12,
												right: 28,
												left: Math.min(
													320,
													(plotMeasure.status === 'measured' ? plotMeasure.width : Infinity) * 0.4,
													Math.max(80, ...data.map((row) => String(row[x] ?? '').length * 7 + 16))
												)
											}
										: plotPadding(
												axisInset(data, x, ys, { flush: false, stack, locale: fuselage.locale })
											)}
									series={lines}
									seriesLayout={stack ? 'stack' : 'group'}
									tooltipContext={touchTooltipContext}
									onBarClick={on_select
										? (_event, details) => {
												const clicked = details.data as ChartRow | undefined;
												const row = data.find((r) => String(r[x]) === String(clicked?.[x] ?? ''));
												if (row) on_select({ x: String(row[x]), row });
											}
										: undefined}
									props={{
										svg: svgProps,
										xAxis: orientation === 'horizontal' ? spaced : xAxis,
										yAxis: axis,
										tooltip,
										bars: { strokeWidth: 0 }
									}}
									legend
								/>
							{:else if kind === 'line'}<LineChart
									{...chartSize}
									{data}
									{x}
									xScale={scalePoint()}
									padding={plotPadding(
										axisInset(data, x, ys, { flush: true, stack: false, locale: fuselage.locale })
									)}
									series={lines}
									tooltipContext={touchTooltipContext}
									onPointClick={on_select
										? (_event, details) => {
												const clicked: ChartRow | undefined = details.data;
												const row = data.find((r) => String(r[x]) === String(clicked?.[x] ?? ''));
												if (row) on_select({ x: String(row[x]), row });
											}
										: undefined}
									props={{
										svg: svgProps,
										xAxis,
										yAxis: axis,
										tooltip,
										spline: { curve: interpolation === 'step' ? curveStepAfter : undefined }
									}}
									legend
								>
									{#snippet marks({ context })}
										{#if useCustomLineMarks}
											{#each reference_lines ?? [] as rule, idx (`${rule.axis}:${String(rule.value)}:${idx}`)}
												<Rule
													{...rule.axis === 'y' ? { y: rule.value } : { x: rule.value }}
													stroke={ruleStroke(rule.tone)}
													stroke-width={1}
													stroke-opacity={0.8}
													dashArray={rule.dashed === false ? undefined : '4 4'}
												/>
												{#if rule.label && (rule.axis === 'y' || context.xDomain.includes(rule.value))}
													<Text
														value={rule.label}
														x={rule.axis === 'y' ? context.xRange[1] : context.xScale(rule.value)}
														y={rule.axis === 'y' ? context.yScale(rule.value) : context.yRange[1]}
														dx={rule.axis === 'y' ? -4 : 0}
														dy={-2}
														textAnchor={rule.axis === 'y' ? 'end' : 'middle'}
														verticalAnchor="end"
														fill={ruleStroke(rule.tone)}
														class="text-micro"
													/>
												{/if}
											{/each}
										{/if}
										{#each context.series.visibleSeries as s (s.key)}
											{@const style = series_styles?.[s.key]}
											<Spline
												seriesKey={s.key}
												curve={interpolation === 'step' ? curveStepAfter : undefined}
												stroke-dasharray={style?.dashed ? '6 4' : undefined}
											/>
										{/each}
									{/snippet}
								</LineChart>
							{:else}<AreaChart
									{...chartSize}
									{data}
									{x}
									xScale={scalePoint()}
									padding={plotPadding(
										axisInset(data, x, ys, { flush: true, stack, locale: fuselage.locale })
									)}
									series={lines}
									seriesLayout={stack ? 'stack' : 'overlap'}
									tooltipContext={touchTooltipContext}
									props={{ svg: svgProps, xAxis, yAxis: axis, tooltip }}
									legend
								/>{/if}
						</div>
					{/if}
				{:catch}
					<p
						class="text-muted-foreground flex min-h-0 flex-1 items-center justify-center rounded-md border border-dashed p-4 text-center text-sm"
						role="alert"
					>
						{msg(fuselage, 'chart.unavailable')}
					</p>
				{/await}
			{/if}
		{/snippet}
	</ReadGate>
</figure>
