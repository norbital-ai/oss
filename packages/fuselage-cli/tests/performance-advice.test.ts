// The performance advice (`check/page-read-*`, `minute-clock`, `intl-per-call`, `table-ref-label`, `eager-overlay`, `serial-ai`):
// each rule's tripping source beside the near miss it must leave alone.
import { describe, expect, it } from 'vitest';
import { performanceAdvice } from '../src/compiler/check/performance.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';

const wide = Object.fromEntries(
	Array.from({ length: 16 }, (_, i) => [`f${i}`, { kind: 'text' as const }])
);
const m: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		products: { description: 'Products', fields: wide },
		tags: { description: 'Tags', fields: { name: { kind: 'text' } } },
		orders: { description: 'Orders', fields: { number: { kind: 'text' } } },
		customers: {
			description: 'Customers',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		carriers: { description: 'Carriers', fields: { code: { kind: 'text' } } }
	},
	relationships: {
		'orders.owner': { to: 'sys_user' },
		'orders.customer': { to: 'customers' },
		'orders.agent': { to: 'customers' },
		'orders.carrier': { to: 'carriers' }
	},
	exposures: {
		products: { queries: { default: { products: { fields: 'all' } } } },
		tags: { queries: { default: { tags: { fields: 'all' } } } },
		orders: {
			queries: {
				default: { orders: { fields: 'all' }, 'orders.customer': { fields: ['name'] } }
			}
		}
	},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const advice = (
	rule: string,
	sources: Record<string, string>,
	automations: EngineManifest['automations'] = {}
) =>
	performanceAdvice({ ...m, automations }, new Map(Object.entries(sources)))
		.filter((f) => f.code === `check/${rule}`)
		.map((f) => `${f.path}:${f.line}`);
const page = (script: readonly string[], markup: readonly string[] = []) =>
	['<script lang="ts">', ...script.map((line) => `\t${line}`), '</script>', ...markup].join('\n');

describe('performance advice', () => {
	it('a page read past one screen of rows (check/page-read-limit)', () => {
		const reads = page([
			'const a = ctx.query.tags({ name: "default", limit: 1000 });',
			'const b = ctx.query.tags({ name: "default", limit: 50 });',
			"const c = ctx.query.tags({ name: 'default' });",
			'const d = ctx.query.tags({ name: "default", where: { id: { in: ids } } });',
			'const e = ctx.query.tags({ name: "default", aggregate: { count: true } });',
			'const f = ctx.query.tags({ name: "default", ...scope });',
			'const g = ctx.query.orders({ name: "default", limit: 20 });',
			'const request = { name: "default", limit: 10_000 };',
			'const h = $derived(ctx.query.tags(request));',
			'// fuselage-check:allow page-read-limit',
			'const i = ctx.query.tags({ name: "default", limit: 2000 });'
		]);
		expect(
			advice('page-read-limit', {
				'src/app/ops/+home.page.svelte': reads,
				'src/automation/+sweep.automation.ts':
					'const all = yield* ctx.query.tags({ name: "default", limit: 5000 });'
			})
		).toEqual([
			'src/app/ops/+home.page.svelte:2',
			'src/app/ops/+home.page.svelte:4',
			'src/app/ops/+home.page.svelte:9'
		]);
	});

	it('every field of a wide query for a list (check/page-read-fields)', () => {
		expect(
			advice('page-read-fields', {
				'src/app/ops/+home.page.svelte': page([
					'const a = ctx.query.products({ name: "default", limit: 100 });',
					'const b = ctx.query.products({ name: "default", omit: ["notes"], limit: 100 });',
					'const c = ctx.query.products({ name: "default", limit: 10 });',
					'const d = ctx.query.products({ name: "default", where: { id: { eq: id } } });',
					'const e = ctx.query.tags({ name: "default", limit: 100 });'
				])
			})
		).toEqual(['src/app/ops/+home.page.svelte:2']);
	});

	it('a read that starts once another answers (check/page-read-waterfall)', () => {
		const source = page(
			[
				'const first = $derived(ctx.query.orders({ name: "default", limit: 20 }));',
				'const ids = $derived(first.current?.orders.rows.map((r) => r.id) ?? []);',
				'const second = $derived(ctx.query.tags({ name: "default", where: { id: { in: ids } }, limit: 20 }));',
				'const apart = $derived(ctx.query.tags({ name: "default", limit: 20 }));',
				'const either = $derived(wide ? ctx.query.tags({ name: "default", limit: 5 }) : first);',
				'const loaded = $derived(groups(ctx, ids));'
			],
			['{loaded.current}']
		);
		expect(advice('page-read-waterfall', { 'src/app/ops/+home.page.svelte': source })).toEqual([
			'src/app/ops/+home.page.svelte:4',
			'src/app/ops/+home.page.svelte:7'
		]);
	});

	it('a read or a projection of rows following the minute clock (check/minute-clock)', () => {
		const source = page([
			"const clock = ctx.clock('minute');",
			"const day = ctx.clock('day');",
			'const list = $derived(ctx.query.tags({ name: "default", limit: 20 }));',
			'const due = $derived(list.current?.tags.rows.filter((r) => r.at < clock.now) ?? []);',
			'const time = $derived(clock.now.slice(11, 16));',
			'const now = $derived(Date.parse(clock.now));',
			'const late = $derived(items.filter((i) => i.at < now));',
			'const kept = $derived(list.current?.tags.rows.filter((r) => r.on < day.today) ?? []);',
			'const recent = $derived(ctx.query.tags({ name: "default", where: { at: { lt: clock.now } }, limit: 5 }));',
			'const shaped = $derived(availability(list.current, { now: clock.now }));'
		]);
		expect(advice('minute-clock', { 'src/app/ops/+home.page.svelte': source })).toEqual([
			'src/app/ops/+home.page.svelte:5',
			'src/app/ops/+home.page.svelte:8',
			'src/app/ops/+home.page.svelte:10',
			'src/app/ops/+home.page.svelte:11'
		]);
	});

	it('an Intl formatter built per call or per render (check/intl-per-call)', () => {
		expect(
			advice('intl-per-call', {
				'src/lib/format.ts': [
					"const money = new Intl.NumberFormat('en');",
					"export const percent = (n: number) => new Intl.NumberFormat('en', { style: 'percent' }).format(n);",
					'const cache = new Map<string, Intl.NumberFormat>();',
					'export const of = (l: string) => cache.get(l) ?? cache.set(l, new Intl.NumberFormat(l)).get(l);',
					'const digits = new Map<string, number>();',
					'export const digitsOf = (c: string) => {',
					'\tconst held = digits.get(c);',
					'\tif (held !== undefined) return held;',
					"\tconst made = new Intl.NumberFormat('en', { style: 'currency', currency: c }).resolvedOptions().maximumFractionDigits ?? 2;",
					'\tdigits.set(c, made);',
					'\treturn made;',
					'};',
					'let once: Intl.Collator | undefined;',
					"export const collator = () => (once ??= new Intl.Collator('en'));",
					'export const sorter = (rows: Map<string, number>) => {',
					"\tconst c = new Intl.Collator('en');",
					"\treturn rows.get('a');",
					'};'
				].join('\n'),
				'src/app/ops/+home.page.svelte': page(
					[
						'const a = $derived(new Intl.NumberFormat(ctx.locale));',
						'const b = $derived.by(() => new Intl.DateTimeFormat(ctx.locale));'
					],
					['{new Intl.NumberFormat(ctx.locale).format(n)}', '{a.format(n)}']
				)
			})
		).toEqual(['src/lib/format.ts:2', 'src/lib/format.ts:16', 'src/app/ops/+home.page.svelte:5']);
	});

	it('a Table column whose labels the query leaves to a second read (check/table-ref-label)', () => {
		const source = page(
			["const cols = ['number', 'owner', 'customer', 'carrier', 'agent'];"],
			[
				'<Table {ctx} of="orders" columns={cols} />',
				"<Table {ctx} of=\"orders\" columns={[{ field: 'owner', cell: ownerCell }, 'customer']} />",
				'<Table {ctx} of={rows} columns={cols} />'
			]
		);
		const found = performanceAdvice(m, new Map([['src/app/ops/+home.page.svelte', source]])).filter(
			(f) => f.code === 'check/table-ref-label'
		);
		expect(found.map((f) => f.line)).toEqual([2, 2]);
		expect(found[0]?.message).toContain("'orders.owner': { fields: ['name'] }");
		expect(found[1]?.message).toContain("'orders.agent': { fields: ['name'] }");
	});

	it('a drawer, sheet or dialog in a screen bundle (check/eager-overlay)', () => {
		const imports = (...specs: readonly string[]) => page(specs.map((spec) => `import ${spec};`));
		expect(
			advice('eager-overlay', {
				'src/app/ops/+home.page.svelte': imports(
					"OrderDialog from './order-dialog.svelte'",
					"OrderSheet from './OrderSheet.svelte'",
					"Grid from './spreadsheet-view.svelte'",
					"type { Shape } from './shape-drawer.svelte'",
					"Panel from './panel.svelte'"
				),
				'src/app/ops/order-dialog.svelte': imports("Nested from './nested-modal.svelte'"),
				'src/app/ops/OrderSheet.svelte': '',
				'src/app/ops/spreadsheet-view.svelte': '',
				'src/app/ops/shape-drawer.svelte': '',
				'src/app/ops/nested-modal.svelte': '',
				'src/app/ops/panel.svelte': imports("Detail from './detail-drawer.svelte'"),
				'src/app/ops/detail-drawer.svelte': '',
				'src/app/ops/+lazy.page.svelte':
					"{#await import('./lazy-drawer.svelte') then { default: Lazy }}<Lazy />{/await}",
				'src/app/ops/lazy-drawer.svelte': imports("Inner from './inner-dialog.svelte'"),
				'src/app/ops/inner-dialog.svelte': '',
				'src/lib/unused.svelte': imports("Y from './y-modal.svelte'"),
				'src/lib/y-modal.svelte': ''
			})
		).toEqual([
			'src/app/ops/+home.page.svelte:2',
			'src/app/ops/+home.page.svelte:3',
			'src/app/ops/panel.svelte:2'
		]);
	});

	it('a queued automation that reaches the AI and declares no concurrency (check/serial-ai)', () => {
		const spec = { description: 'Reads one document', policies: ['desk'] } as const;
		const asks = ["\tconst read = yield* ctx.ai.sys_2.infer({ prompt: 'Read it.' });"];
		const automation = (body: readonly string[], ...before: readonly string[]) =>
			[
				"import { automation } from '@norbital-ai/fuselage';",
				...before,
				'export default automation(function* (input, ctx) {',
				...body,
				'});'
			].join('\n');
		const reading = ["import { reading } from '../lib/reading.ts';"];
		expect(
			advice(
				'serial-ai',
				{
					'src/automation/+direct.automation.ts': automation(asks),
					'src/automation/+helped.automation.ts': automation(
						['\tyield* reading(ctx);'],
						...reading
					),
					'src/lib/reading.ts': [
						"const ask = function* (ctx) { return yield* ctx.ai.sys_2.infer({ prompt: 'Read it.' }); };",
						'export const reading = function* (ctx) { return yield* ask(ctx); };',
						'export const label = (name) => name.trim();'
					].join('\n'),
					// the helper it takes from that module asks nothing
					'src/automation/+labels.automation.ts': automation(
						["\tyield* ctx.create.tags([{ name: label(input.name) }]);"],
						"import { label } from '../lib/reading.ts';"
					),
					'src/automation/+wide.automation.ts': automation(asks),
					'src/automation/+one.automation.ts': automation(asks),
					'src/automation/+page_call.automation.ts': automation(asks),
					'src/automation/+kept.automation.ts': automation(
						asks,
						'// fuselage-check:allow serial-ai -- the readings build on each other'
					)
				},
				{
					direct: spec,
					helped: spec,
					labels: spec,
					wide: { ...spec, concurrency: { max: 4 } },
					one: { ...spec, concurrency: { max: 1 } },
					page_call: { ...spec, mode: 'call' },
					kept: spec
				}
			).toSorted()
		).toEqual(['src/automation/+direct.automation.ts:2', 'src/automation/+helped.automation.ts:3']);
	});
});
