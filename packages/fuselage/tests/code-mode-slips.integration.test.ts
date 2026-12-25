// What an assistant writes for a read, and how the check takes it: a slip with one meaning is read as that and said so,
// what JavaScript runs runs, and what would stop a script or answer wrongly is refused.
import { describe, expect, it } from '@effect/vitest';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { lintScript, scopeFor } from './support/script-lint.ts';
import { desk, shop } from './support/shop.ts';

const sampleTools = fixedTools('staff', false, { source: true, delegation: false });

it('answers any field and join of a joined record that its own read gives, at any depth', async () => {
	const spec = scopeFor(sampleTools, shop, { http: false, files: true }, 'cm-shop');
	const lint = (code: string) => lintScript(code, spec, { http: false });
	for (const code of [
		// a field the layer leaves out, beside one it has; a join of the record's own model; a link no layer joins
		"const r = await tools.read({ request: { orders: { fields: ['title'], lines: { fields: ['quantity'], product: { fields: ['code', 'name', 'spec'], maker: { fields: ['name'] } } } } } }); return r.orders.rows.flatMap((o) => o.lines.map((l) => `${l.product?.name.trim()} ${l.product?.maker?.name.trim()}`));",
		"const r = await tools.read({ request: { orders: { fields: ['title'], depot: { fields: ['name'] } } } }); return r.orders.rows.map((o) => o.depot?.name.trim());",
		"const r = await tools.read({ request: { products: { maker: { fields: ['country'] } } } }); return r.products.rows.map((p) => p.maker?.country.trim());",
		// a filter by what the link's own read gives
		"return await tools.read({ request: { orders: { where: { lines: { some: { product: { is: { name: { eq: 'a' } } } } } } } } });",
		// a filter by the rows that link to a record, which no layer lists, at any depth and beside its own fields
		"const r = await tools.read({ request: { products: { fields: ['name'], where: { code: { eq: 'a' }, lines: { none: {} } } } } }); return r.products.rows.map((p) => p.name.trim());",
		"return await tools.read({ request: { products: { where: { or: [{ lines: { some: { quantity: { gt: 1 }, order: { is: { net: { lt: 6 } } } } } }, { not: { lines: { count: { gte: 2 } } } }] } } } });",
		"const r = await tools.read({ request: { idle: { model: 'depots', aggregate: { count: true }, where: { orders: { every: { net: { lt: 6 } } } } } } }); return r.idle.count + 1;",
		"return await tools.read({ request: { makers: { fields: ['name'], products: { fields: ['code'], where: { lines: { none: {} } } } } } });",
		// the rows that link to a record, by their model's own name: a list, or their totals
		"const r = await tools.read({ request: { products: { fields: ['name'], lines: { fields: ['quantity'], order_by: { quantity: 'desc' }, limit: 3, order: { fields: ['title'] } } } } }); return r.products.rows.map((p) => [p.name, p.lines.length, p.lines.map((l) => l.quantity + 1), p.lines[0]?.order?.title.trim()]);",
		"const r = await tools.read({ request: { products: { fields: ['name'], lines: { aggregate: { count: true, sum: ['quantity'] } } } } }); return r.products.rows.map((p) => [p.name, p.lines.count + 1, p.lines.sum.quantity]);",
		"const r = await tools.read({ request: { depots: { orders: { aggregate: { count: true, by: ['title'] } } } } }); return r.depots.rows.map((d) => [d.name, d.orders.map((o) => [o.key.title, o.count])]);",
		"const r = await tools.read({ request: { lines: { product: { fields: ['name'], maker: { fields: ['name'], products: { fields: ['code'] } } } } } }); return r.lines.rows.map((l) => l.product?.maker?.products.map((p) => p.code));",
		// totals grouped by what a link leads to, joined or not, and further
		"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: ['depot.name'] } } } }); return r.orders.rows.map((o) => o.key['depot.name']?.trim());",
		"const r = await tools.read({ request: { lines: { aggregate: { count: true, sum: ['quantity'], by: ['quantity', 'product.maker.name'] } } } }); return r.lines.rows.map((l) => [l.key.quantity, l.key['product.maker.name']?.trim(), l.sum.quantity]);",
		// a ledger by what its rows hold, in the words of any other read
		"const r = await tools.read({ request: { $runs: { where: { status: { eq: 'failed' }, at: { gte: '2026-01-01' } }, order_by: { due: 'asc' }, fields: ['id', 'status'], limit: 5 } } }); return r.$runs.rows.map((run) => run.status);",
		// a name asked about, and a request keyed by a name the script holds
		'return typeof describe_workspace;',
		"const model = 'orders'; return await tools.read({ request: { [model]: { limit: 1 } } });",
		// a request built up in a loop pages by the `after` it is given there
		"const q = { orders: { where: { title: { eq: 'a' } }, order_by: { net: 'desc' }, fields: ['title'] } };\nlet after; do { if (after) q.orders.after = after; const r = await tools.read({ request: q }); after = r.orders.next; } while (after); return 1;",
		// a named output answers its model's other fields too
		"const r = await tools.read({ request: { orders: { output: 'brief', fields: ['title', 'net'] } } }); return r.orders.rows.map((o) => [o.title, o.net]);"
	]) {
		const res = await lint(code);
		expect(res.ok ? res.warnings : res, code).toEqual([]);
	}
	for (const [code, said] of [
		["const r = await tools.read({ request: { orders: { lines: { product: { fields: ['colour'] } } } } }); return r.orders.rows[0]?.lines[0]?.product?.colour;", /^'colour' is no field of orders\.lines\.product you may read/],
		["const r = await tools.read({ request: { orders: { lines: { product: { fields: ['name'] } } } } }); return r.orders.rows[0]?.lines[0]?.product?.colour;", /^The rows of this read do not have 'colour'/],
		["return await tools.read({ request: { orders: { depot: { fields: ['name'], where: { name: { eq: 'a' } } } } } });", /this link takes fields and the joins below it/],
		["return await tools.read({ request: { products: { lines: { fields: ['colour'] } } } });", /^'colour' is no field of lines you may read/],
		["return await tools.read({ request: { products: { vendors: { fields: ['name'] } } } });", /'vendors' is no relation of products/],
		["return await tools.read({ request: { products: { lines: { fields: ['quantity'], after: 'x' } } } });", /not assignable to type 'never'/],
		// a tool's bare name is read as the tool, and what it is given or where it stands is held to the same
		["return await read({ request: { orders: { fields: ['colour'] } } });", /^Cannot find name 'read'/],
		["for (const title of ['a', 'b']) await act({ acts: { 'orders.create': { rows: [{ title, net: 1 }], message: 'a', key: title } } });\nreturn 1;", /^Cannot find name 'act'/],
		["if (true) { return 1; }}\nconst a = 1; }", /./],
		["return await no_such_tool({ name: 'analysis' });", /^Cannot find name 'no_such_tool'/],
		// a filter by linked rows takes what links, and what those rows hold
		["return await tools.read({ request: { products: { where: { depots: { none: {} } } } } });", /not assignable to type 'never'/],
		["return await tools.read({ request: { products: { where: { lines: { some: { colour: { eq: 'a' } } } } } } });", /not assignable to type 'never'/],
		["return await tools.read({ request: { products: { where: { lines: { sum: { of: 'quantity', gt: 1 } } } } } });", /not assignable to type 'never'/],
		// a filter crosses to what either of them gives, and to nothing else
		["return await tools.read({ request: { orders: { where: { lines: { some: { product: { is: { colour: { eq: 'a' } } } } } } } } });", /./]
	] as const) {
		const res = await lint(code);
		expect(res.ok ? '' : res.diagnostics[0]?.message, code).toMatch(said);
	}
});

describe('a slip', () => {
	const spec = scopeFor(
		[...sampleTools, ...fixedTools('staff', false, { source: true, delegation: true }).filter(({ caller }) => caller === 'any')],
		shop,
		{ http: false, files: true },
		'cm-slips'
	);
	const lint = (code: string) => lintScript(code, spec, { http: false });
	const read = (request: string, then = 'return r;') =>
		`const r = await tools.read({ request: ${request} });\n${then}`;
	it.each([
		[read("{ orders: { fields: ['title', 'lines'] } }"), '"lines": {}', 'lines is a relation: beside fields, lines: {}'],
		[read("{ orders: { order_by: [{ field: 'net', dir: 'desc' }] } }"), '{ "net": "desc" }', 'order_by is { <field>: "asc" | "desc" }'],
		[read("{ orders: { order_by: { field: 'net', direction: 'DESC' } } }"), '{ "net": "desc" }', 'order_by is'],
		[read("{ products: { where: { 'maker.name': { eq: 'Kiln' } } } }"), '"maker": { is: { "name": { eq: "Kiln" } } }', 'a filter through a link is'],
		[read("{ orders: { where: { due_on: { lt: { eq: '2026-01-31' } } } } }"), 'lt: "2026-01-31"', 'lt takes the value itself'],
		[read("{ order: { fields: ['title'] } }", 'return r.order.rows[0]?.title;'), 'model: "orders"', 'order read as order: { model: "orders", … }'],
		[read("{ products: { select: { name: true, maker: { name: true } } } }"), 'fields: ["name"], "maker": { fields: ["name"] }', 'fields is a list of names'],
		[read("{ products: { select: ['name'] } }"), 'fields: ["name"]', 'fields is a list of names'],
		[read("{ orders: { fields: ['title'] } }", 'return r.orders.rows.map((o) => o.net);'), '["net", "title"]', 'the script reads net, so fields lists it too'],
		[read("{ products: { fields: ['name', 'maker'] } }", 'return r.products.rows.map((p) => p.maker?.name);'), '"maker": { fields: ["name"] }', 'maker is an id in fields'],
		[read("{ products: { fields: ['name', 'maker_id'] } }", 'return r.products.rows.map((p) => p.maker_id);'), 'p.maker)', "'maker_id' is maker"],
		// (the script's own data keeps the name it came with)
		[
			read(
				"{ products: { fields: ['name', 'maker_id'] } }",
				`const given = JSON.parse('[{"maker_id":"a"}]'); return r.products.rows.filter((p) => p.maker_id === given[0].maker_id);`
			),
			'p.maker === given[0].maker_id',
			"'maker_id' is maker"
		],
		[read("{ products: { fields: ['name', '$sync'] } }"), '["name", "id"]', "products has no '$sync': left out"],
		[read('{ runs: { "$runs": { limit: 1 } } }'), 'runs: { ledger: "$runs", limit: 1 }', 'runs read as runs: { ledger: "$runs", … }'],
		[read('{ runs: { "$runs": { limit: 1 } } }', 'return r.$runs.rows;'), '{ request: { "$runs": { limit: 1 } } }', '$runs is read under its own name'],
		[read("{ orders: { aggregate: { count: true }, by: ['title'] } }", 'return r.orders.rows;'), 'aggregate: { by: ["title"], count: true }', 'by goes inside aggregate'],
		[read("{ orders: { fields: ['title'], aggregate: { count: true, by: ['title'] } } }"), 'orders: { aggregate: {', 'aggregate answers totals, without fields'],
		[read("{ orders: { aggregate: { sum: ['net'], by: ['title'] }, limit: 3, order_by: [{ net: 'desc' }] } }"), 'by: ["title"] } } } });', 'aggregate answers every group, unsorted'],
		[read("{ orders: { aggregate: { count: true, by: ['title'] } } }", 'return r.orders.total;'), 'r.orders.rows.length', 'an aggregate has no total'],
		[read("{ products: { fields: ['makers'], maker: { fields: ['name'] } } }", 'return r.products.rows.map((p) => p.maker?.name);'), 'fields: ["id"], maker', "products has no 'makers': left out"],
		[read("{ products: { fields: ['name', 'maker'] } }", 'return r.products.rows.map((p) => [p.maker?.id ?? p.maker, p.maker?.name]);'), '"maker": { fields: ["id", "name"] }', 'maker is an id in fields'],
		["const r = await tools.read({ request: { orders: { fields: ['title'] } } });\nreturn { rows: r.orders.rows };}", 'return { rows: r.orders.rows };', 'one closing bracket too many at the end'],
		// (the id stands where a name is missing)
		[
			read("{ products: { fields: ['name', 'maker'] } }", 'return r.products.rows.map((p) => [p.maker?.name ?? p.maker, p.maker?.country]);'),
			'[p.maker?.name ?? p.maker?.id, p.maker?.country]',
			'maker is an id in fields'
		],
		[
			read("{ orders: { aggregate: { count: true, by: ['depot_id'] } } }", 'return r.orders.rows.map((o) => o.key.depot_id);'),
			'by: ["depot"] } } } }); return r.orders.rows.map((o) => o.key.depot)',
			"'depot_id' is depot"
		],
		[read("{ orders: { aggregate: { count: true, by: 'depot_id' } } }", 'return r.orders.rows;'), 'by: "depot" } } } }', "'depot_id' is depot"],
		[read("{ orders: { aggregate: { count: true, by: ['depot_id.name'] } } }", 'return r.orders.rows;'), 'by: ["depot.name"]', "'depot_id' is depot"],
		// (typed as anything, its key is read by the name it has now all the same)
		[
			read("{ products: { aggregate: { count: true, by: ['maker_id.name', 'code'] } } }", "return (r.products.rows as any[]).map((o) => o.key['maker_id.name']);"),
			'o.key["maker.name"]',
			"'maker_id' is maker"
		],
		["return await describe_workspace({ names: ['orders'] });", "tools.describe_workspace({ names:", 'describe_workspace is called as tools.describe_workspace'],
		["return (await read({ request: { orders: { fields: ['title'] } } })).orders.rows;", 'await tools.read({ request:', 'read is called as tools.read'],
		[read('{ runs: { model: "$runs", limit: 1 } }'), 'runs: { ledger: "$runs", limit: 1 }', '$runs is a ledger: runs: { ledger: "$runs", … }'],
		[read("{ $runs: { state: 'failed' } }"), '$runs: { status: "failed" }', 'state is asked as status'],
		// a read's options under other names, or where others have them
		["return await tools.read({ request: { model: 'orders', limit: 1 } });", '{ request: { "orders": { limit: 1 } } }', ['a request names its models: orders: { … }', 'limit goes inside each model']],
		[read("{ products: { $similar: 'bowl', limit: 5 } }"), 'products: { search: "bowl", limit: 5 }', '$similar is asked as search'],
		[read("{ products: { where: { search: 'bowl' } } }"), 'where: { $search: "bowl" }', 'a search within where is $search'],
		[read("{ orders: { fields: ['title', '$history'] } }", 'return r.orders.rows.map((o) => o.$history?.length);'), 'history: true', '$history is asked beside fields, history: true'],
		["return await tools.describe({ names: ['orders'] });", 'tools.describe_workspace({ names:', 'tools.describe is tools.describe_workspace'],
		// (of all the rows, or of many, the order is lost and nothing else)
		[read("{ orders: { order_by: { worth: 'desc' }, fields: ['title'] } }"), 'orders: { fields: ["title"] }', "these rows cannot be ordered by { worth: 'desc' }: they come in their own order"],
		[read("{ orders: { order_by: { worth: 'desc' }, limit: 200 } }"), 'orders: { limit: 200 }', 'these rows cannot be ordered by'],
		// a filter through two links, each without its `is`
		[read("{ lines: { where: { order: { depot: { name: { like: 'N%' } } } } } }"), 'order: { is: { "depot": { is: { "name": { like: "N%" } } } } }', 'a filter through links is'],
		// acts by their model, and an act under `input`
		["return await tools.act({ acts: { orders: { create: [{ title: 'a', net: 1 }] } } });", '"orders.create": [{ title: "a", net: 1 }]', 'orders: { create } is written "orders.create"'],
		["return await tools.act({ input: { acts: { 'orders.create': [{ title: 'a', net: 1 }] } } });", 'tools.act({ acts: {', 'act takes acts itself, not under input'],
		[read("{ products: { where: { maker: { name: { eq: 'Kiln' } } } } }"), 'maker: { is: { name: { eq: "Kiln" } } }', 'a filter through a link is maker: { is: … }'],
		["return await tools.read_file({ path: 'src/+workspace.ts' });", 'tools.workspace_read({ path:', 'workspace_read reads a source file by path'],
		// who wrote a row, joined as if it were a link: its history names them, oldest first
		// (who wrote a record is a person, joined as any link: by the names it has elsewhere too)
		[
			read("{ orders: { fields: ['title'], modified_by: { fields: ['name'] } } }", 'return r.orders.rows.map((o) => [o.title, o.modified_by?.name]);'),
			'o.$history.at(-1)?.by',
			'modified_by is no link: read as who wrote the last revision ($history)'
		],
		// a measure read of totals that never asked for it
		[
			read(
				"{ orders: { aggregate: { count: true, sum: ['net'], by: ['title'] } }, all: { model: 'orders', aggregate: { count: true } } }",
				'const by = new Map<string, any>(); for (const o of r.orders.rows) by.set(o.key.title, { avg: Number(o.avg.net) }); return [[...by.values()].map((v) => v.avg.toFixed(0)), r.all.count];'
			),
			'orders: { aggregate: { avg: ["net"], count: true, sum: ["net"], by: ["title"] } }, all: { model: "orders", aggregate: { count: true } }',
			'the script reads avg of net, so the aggregate asks for it too'
		],
		[
			read("{ orders: { aggregate: { count: true, sum: ['net'], by: ['title'] } }, late: { model: 'orders', aggregate: { count: true, by: ['title'] } } }", 'return [r.orders.rows.map((o) => o.avg.net), r.late.rows];'),
			'orders: { aggregate: { avg: ["net"], count: true, sum: ["net"], by: ["title"] } }',
			'the script reads avg of net, so the aggregate asks for it too'
		],
		[read("{ orders: { aggregate: { min: ['net'], by: ['title'] } } }", "return r.orders.rows.map((o) => [o.min.net, o.min.due_on]);"), 'min: ["due_on", "net"]', 'the script reads min of due_on'],
		[read("{ orders: { aggregate: { sum: ['net'] } } }", 'return [r.orders.sum.net, r.orders.count];'), 'aggregate: { count: true, sum: ["net"] }', 'the script reads count, so the aggregate asks for it too'],
		// a ledger's own names, and a day held to a period
		[read('{ $runs: { limit: 5 } }', 'return r.$runs.rows.map((run) => [run.created_at, run.status]);'), 'run.due, run.status', "a ledger's row has no created_at: read as due"],
		[read('{ $logs: { limit: 5 } }', 'return r.$logs.total;'), 'r.$logs.rows.length', 'a page of $logs or $audit has no total: read as how many rows this page holds'],
		[read("{ $runs: { status: 'failed' } }", 'return r.$runs.count;'), 'r.$runs.total', 'a page says how many rows match as total'],
		[read('{ $logs: { limit: 5 } }', 'return r.$logs.rows.map((line) => line.timestamp);'), 'line.at)', "a ledger's row has no timestamp: read as at"],
		[
			read("{ orders: { where: { due_on: { starts_within: { start: '2026-10-01', end: '2027-01-01' } } } } }"),
			'due_on: { gte: "2026-10-01", lt: "2027-01-01" }',
			"due_on: { starts_within } read as { gte: '2026-10-01', lt: '2027-01-01' }"
		],
		[
			read("{ lines: { where: { order: { is: { due_on: { overlaps: { from: '2026-10-01', to: null } } } } } } }"),
			'due_on: { gte: "2026-10-01" }',
			"due_on: { overlaps } read as { gte: '2026-10-01' }"
		]
	] as const)('that has one meaning is read as that, and says so with the answer: %s', async (code, runs, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
	});
	it.each([
		// (the first few by an order the rows do not have are not any few)
		[read("{ orders: { order_by: { worth: 'desc' }, limit: 5 } }"), /worth/],
		[read("{ orders: { fields: ['colour'] } }"), /^'colour' is no field of orders you may read/],
		[read("{ orders: { fields: ['title', 'colour'] } }", 'return r.orders.rows.map((o) => o.colour);'), /^'colour' is no field of orders you may read/],
		[read("{ orders: { aggregate: { count: true, by: ['colour'] } } }"), /^'colour' is no field of orders you may group by/],
		[read("{ lines: { aggregate: { count: true, by: ['quantity', 'product.maker.colour'] } } }"), /^'product\.maker\.colour' is no field of lines you may group by/],
		// (what types nothing would read the old name as nothing)
		[
			read("{ orders: { aggregate: { count: true, by: ['depot_id'] } } }", 'return (r.orders.rows as any[]).map((o) => o.key).map((k) => k.depot_id);'),
			/^'depot_id' is no field of orders you may group by/
		],
		// (a measure of what holds none, and a name no row of a ledger has a word for)
		[read("{ orders: { aggregate: { count: true, by: ['title'] } } }", 'return r.orders.rows.map((o) => o.avg.title);'), /^Property 'avg' does not exist/],
		[read('{ $runs: { limit: 5 } }', 'return r.$runs.rows.map((run) => run.colour);'), /^Property 'colour' does not exist/],
		[read("{ orders: { filter: { net: { gt: 1 } } } }"), /'filter' is no relation of orders and no read option/],
	] as const)('that has no such meaning is refused as it was written: %s', async (code, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js : res.diagnostics[0]?.message, code).toMatch(said);
	});
});

/** The shop, whose orders are also delivered in a slot of time and hold for a term of days. */
const booked: EngineManifest = {
	...shop,
	models: {
		...shop.models,
		orders: {
			...shop.models.orders,
			fields: {
				...shop.models.orders.fields,
				slot: { kind: 'period', of: 'instant' },
				term: { kind: 'period', of: 'date' },
				status: { kind: 'enum', values: ['open', 'closed'] },
				price: { kind: 'decimal', scale: 2 },
				cost: { kind: 'decimal', scale: 2 }
			}
		}
	}
};

it('runs what JavaScript runs, and refuses what would stop it or answer wrongly', async () => {
	const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-plain');
	const lint = (code: string) => lintScript(code, spec, { http: false });
	const rows = "const r = await tools.read({ request: { orders: { fields: ['title', 'net', 'slot', 'due_on'] } } });\n";
	for (const [what, code] of [
		['a time between two dates', `${rows}const asof = new Date('2026-01-31T00:00:00Z'); return r.orders.rows.map((o) => Math.floor((asof - new Date(o.due_on + 'T00:00:00Z')) / 86400000));`],
		['minutes added up from two ends', `${rows}const m = {}; for (const o of r.orders.rows) { const x = (m[o.title] ??= { minutes: 0 }); x.minutes += (new Date(o.slot.start) - new Date('2026-01-01')) / 60000; } return m;`],
		['sums over amounts', "const r = await tools.read({ request: { orders: { fields: ['price', 'cost'] } } }); return r.orders.rows.map((o) => [o.price * 1.09, (o.price - o.cost) / o.price, o.price > 100, o.cost === '' ? 0 : -o.cost]);"],
		['totals over amounts', "const r = await tools.read({ request: { orders: { aggregate: { sum: ['price', 'cost'], by: ['title'] } } } }); return r.orders.rows.map((o) => [o.key.title, o.sum.price - o.sum.cost, o.sum.price / o.count]).sort((a, b) => b[1] - a[1]);"],
		['one ledger read twice', "const r = await tools.read({ request: { failed: { ledger: '$runs', limit: 1 }, last: { ledger: '$runs', limit: 2 } } }); return [r.failed, r.last];"],
		['a period counted by the month it starts in', "const r = await tools.read({ request: { orders: { aggregate: { count: true, by: [{ month: 'slot' }] } } } }); return r.orders.rows.map((o) => [o.key.slot, o.count]);"],
		['the ends of periods among totals', "const r = await tools.read({ request: { orders: { aggregate: { count: true, min: ['slot.start'], max: ['term.to'] } } } }); return [r.orders.min?.['slot.start']?.slice(0, 10), r.orders.max?.['term.to']];"],
		['an order by a period, which is by its start', "const r = await tools.read({ request: { orders: { fields: ['title', 'slot'], order_by: [{ slot: 'desc' }, 'title'], limit: 9 } } }); return r.orders.rows;"],
		['a date before a number', `${rows}return r.orders.rows.filter((o) => new Date(o.slot.start) < Date.now()).length;`],
		['a name written twice in an answer', `${rows}return { latest: r.orders.rows.length, total: r.orders.total, latest: r.orders.rows.slice(0, 5) };`],
		['a fallback for what is never empty', `${rows}return r.orders.rows.map((o) => (o.net + 1) ?? 0);`],
		['a type the script never declared', `${rows}const label = (o: OrderRow): string => o.title; return r.orders.rows.map(label);`],
		['a function given less than it takes', `${rows}const money = (v, unit) => v + (unit ?? ''); return r.orders.rows.map((o) => money(o.net));`],
		['ids gathered in a set, and what was read by them', `${rows}const seen = new Set(); for (const o of r.orders.rows) seen.add(o.id); const l = await tools.read({ request: { l: { model: 'lines', where: { order: { in: [...seen] } }, fields: ['quantity'], product: { fields: ['name'] } } } }); return l.l.rows.map((x) => [x.quantity, x.product?.name]);`],
		['a request a function of its own writes', "const net = (from, to) => ({ where: { due_on: { gte: from, lte: to } }, aggregate: { count: true, sum: ['net'], by: ['title'] } }); const r = await tools.read({ request: { now: { model: 'orders', ...net('2026-01-01', '2026-03-31') }, then: { model: 'orders', ...net('2025-01-01', '2025-03-31') } } }); return [r.now.rows.length, r.then.rows.length];"],
		['one a declared function writes', "function late(day) { return { where: { due_on: { lt: day } }, fields: ['title'], order_by: { due_on: 'asc' } }; } return (await tools.read({ request: { orders: late('2026-01-31') } })).orders.rows;"]
	] as const) {
		const res = await lint(code);
		expect(res.ok ? res.warnings : res, what).toEqual([]);
	}
	for (const [what, code, said] of [
		['a name nothing declares', `${rows}return r.orders.rows.map((o) => titel(o));`, /Cannot find name 'titel'/],
		['a value called as a function', `${rows}return r.orders.total();`, /not callable/],
		['a date added to a number', `${rows}return r.orders.rows.map((o) => new Date(o.slot.start) + 86400000);`, /Operator '\+' cannot be applied/],
		['a text taken from a text', `${rows}return r.orders.rows.map((o) => o.due_on - o.title);`, /arithmetic operation/],
		['a wait where none is allowed', `${rows}return r.orders.rows.map((o) => await tools.read({ request: { lines: { limit: 1 } } }));`, /'await' expressions are only allowed/],
		['a constant set again', `${rows}const n = 0; for (const o of r.orders.rows) n = o.net; return n;`, /constant/],
		['a comparison never true', `${rows}return r.orders.rows.filter((o) => o.net === 'none');`, /no overlap/],
		['what a tool does not take', `${rows}return await tools.read({ request: { orders: { limit: 'all' } } });`, /not assignable/]
	] as const) {
		const res = await lint(code);
		expect(res.ok ? res.js : res.diagnostics.map(({ message }) => message).join('\n'), what).toMatch(said);
	}
	const sorted = await lint(`${rows}return r.orders.rows.map((o) => o.title).sort((a, b) => a - b);`);
	expect(sorted.ok ? sorted.warnings.map(({ message }) => message) : sorted).toEqual([expect.stringContaining('a.localeCompare(b)')]);
	// an amount is text to + and <: it is read as the number it is, and the answer says so
	const prices = "const r = await tools.read({ request: { orders: { fields: ['title', 'price', 'cost'] } } });\n";
	for (const [code, runs] of [
		['let sum = 0; for (const o of r.orders.rows) sum += o.price; return sum;', 'sum += Number(o.price)'],
		['return r.orders.rows.reduce((s, o) => s + o.price, 0);', 's + Number(o.price)'],
		['const m = {}; for (const o of r.orders.rows) m[o.title] = (m[o.title] ?? 0) + o.price; return m;', '+ Number(o.price)'],
		['return r.orders.rows.map((o) => o.price + (o.cost + 1));', 'Number(o.price) + (Number(o.cost) + 1)'],
		['return r.orders.rows.sort((a, b) => (a.price < b.price ? 1 : -1));', 'Number(a.price) < Number(b.price)'],
		['return r.orders.rows.map((o) => o.price.toFixed(1));', 'Number(o.price).toFixed(1)']
	] as const) {
		const res = await lint(`${prices}${code}`);
		expect(res.ok ? res.js : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining('an amount is exact text')]);
	}
	const unsure = await lint(`${prices}const m = {}; for (const o of r.orders.rows) (m[o.title] ??= { sum: 0 }).sum += o.price; return m;`);
	expect(unsure.ok ? unsure.warnings.map(({ message }) => message) : unsure).toEqual([expect.stringContaining('Number(x) first')]);
	// (a number written as text is one to - and *, and a text to +)
	const drawn = await lint('const y = 3.14159; return [y.toFixed(1) - 8, y.toFixed(1) * 2, y.toFixed(1) + 8];');
	expect(drawn).toMatchObject({ ok: true, warnings: [] });
	const words = await lint(`${prices}return r.orders.rows.map((o) => o.title + ': ' + o.price + (o.price > 100 ? '!' : ''));`);
	expect(words.ok ? words.warnings : words).toEqual([]);
	// an end that is still open is no time: it runs, and the answer says so
	const open = await lint(`${rows}return r.orders.rows.map((o) => (new Date(o.slot.end) - new Date(o.slot.start)) / 60000);`);
	expect(open.ok ? open.warnings.map(({ message }) => message) : open).toEqual([expect.stringContaining('new Date(null) is 1 January 1970')]);
});

describe('another form with one meaning', () => {
	const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-forms');
	const lint = (code: string) => lintScript(code, spec, { http: false });
	const orders = (where: string) => `return (await tools.read({ request: { orders: { fields: ['title'], where: ${where} } } })).orders.rows;`;
	const lines = (aggregate: string, then: string) => `const r = await tools.read({ request: { all: { model: 'lines', ${aggregate} } } }); return ${then};`;
	it.each([
		[orders("{ depot: { eq: null }, due_on: { ne: null } }"), 'where: { depot: { is_null: true }, due_on: { is_null: false } }', ['depot: { eq } read as', 'due_on: { ne } read as']],
		[orders('{ due_on: null }'), 'where: { due_on: { is_null: true } }', 'due_on: null read as'],
		[orders('{ due_on: { not: { is_null: true } } }'), 'where: { not: { "due_on": { is_null: true } } }', 'not stands before the field'],
		[orders("{ title: { not: 'x' } }"), 'where: { "title": { ne: "x" } }', 'not stands before the field'],
		[`const q = 'a'; ${orders('{ title: { contains: q } }')}`, 'where: { title: { like: `%${q}%` } }', 'title: { contains } read as'],
		[orders("{ title: { startsWith: 'a' }, net: { between: [1, 5] } }"), 'where: { title: { like: "a%" }, net: { gte: 1, lte: 5 } }', ['title: { startsWith } read as', 'net: { between } read as']],
		[orders("{ slot: { gte: '2026-01-01T00:00:00.000Z', lt: '2026-02-01T00:00:00.000Z' } }"), 'starts_within: { start: "2026-01-01T00:00:00.000Z", end: "2026-02-01T00:00:00.000Z" }', 'slot'],
		[`const month = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' }; ${orders('{ slot: { starts_within: month } }')}`, 'starts_within: { start: month.from, end: month.to }', 'slot is { start, end }'],
		["return (await tools.read({ request: { orders: { fields: ['title'], order_by: ['-net', 'title asc'] } } })).orders.rows;", 'order_by: [{ "net": "desc" }, { "title": "asc" }]', 'order_by is'],
		["const r = await tools.read({ request: { products: { fields: ['name', 'maker': { fields: ['name'] }] } } }); return r.products.rows.map((p) => p.maker?.name);", 'fields: ["name"], "maker": { fields: ["name"] }', "the list ends before 'maker', a join beside it"],
		[lines("aggregate: { count: true, sum: ['quantity'], where: { quantity: { gt: 1 } } }", 'r.all.sum.quantity'), 'aggregate: { count: true, sum: ["quantity"] }, where: { quantity: { gt: 1 } }', 'where goes beside aggregate'],
		[lines("aggregate: { count: true, by: ['quantity'], limit: 5 }", 'r.all.rows'), 'by: ["quantity"] }, limit: 5', 'limit goes beside aggregate'],
		[lines("aggregate: { count: true, by: ['quantity'], limit: 5, order_by: { quantity: 'desc' } }", 'r.all.rows'), 'aggregate: { count: true, by: ["quantity"] } }', 'aggregate answers every group, unsorted'],
		[`const where = { quantity: { gt: 1 } }; ${lines("aggregate: { count: true }, by: ['quantity'], where, limit: 9", 'r.all.rows.map((g) => g.key.quantity)')}`, 'aggregate: { by: ["quantity"], count: true }, where, limit: 9', 'by goes inside aggregate'],
		[lines("aggregate: { sum: ['quantity'] }", 'r.all.rows.map((g) => g.sum.quantity)'), '[r.all].map((g) => g.sum.quantity)', 'answers one row of totals'],
		[lines("aggregate: { count: true, by: ['quantity'] }", 'r.all.count'), 'r.all.rows.reduce((all, group) => all + group.count, 0)', 'grouped totals have no count of their own'],
		["const r = await tools.read({ request: { products: { aggregate: { count: true, by: ['maker.name'] } } } }); return r.products.rows.map((g) => g.key.maker.name);", 'g.key["maker.name"]', 'maker.name'],
		["const r = await tools.read({ request: { products: { fields: ['name'], join: { maker: { fields: ['name'] } } } } }); return r.products.rows.map((p) => p.maker?.name);", 'fields: ["name"], maker: { fields: ["name"] }', 'joined by its own name beside fields'],
		["const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['label'] } } } }); return r;", 'products: { fields: ["name"], maker: {} }', "has no 'label': its own fields are given"],
		["const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true, by: ['title'], where: { net: { gt: 1 } } } } }); return r;", 'aggregate: { count: true, by: ["title"] }, where: { net: { gt: 1 } }', ['a closing bracket is missing at the end', 'where goes beside aggregate']],
		// (what is moved may hold a slip of its own)
		["const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true } } }, l: { model: 'lines', fields: ['quantity'], where: { product: { name: { eq: 'a' } } } } }); return r;", 'where: { product: { is: { name: { eq: "a" } } } } }', ['every read goes inside request', 'a filter through a link is']],
		["const r = await tools.read({ request: { orders: { fields: ['title'], lines: { fields: ['quantity'] } } } }); return r.orders.rows.map((o) => o.lines.rows.length);", 'o.lines.length', 'a list of its own, without rows'],
		["const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const last = {}; for (const p of r.products.rows) { const id = p.maker?.id ?? p.maker; if (id) last[id] = p.name; } return last;", 'p.maker?.id ?? null', 'a joined record always has its id']
	] as const)('is read as what it means: %s', async (code, runs, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
	});
	// what a read is asked only on a condition answers only then, and a script reads back the names it set itself
	it.each([
		['a read asked on a condition', "const r = await tools.read({ request: { orders: { fields: ['title'] }, l: input.id ? { model: 'lines', where: { quantity: { gt: 1 } }, fields: ['quantity'] } : undefined } }); return [r.orders.rows, r.l?.rows.map((x) => x.quantity)];"],
		['a join asked on a condition', "const r = await tools.read({ request: { products: { fields: ['name'], maker: input.id ? { fields: ['name'] } : undefined } } }); return r.products.rows.map((p) => p.maker?.name);"],
		['the least of a list, from nothing', "const r = await tools.read({ request: { orders: { fields: ['slot'] } } }); return r.orders.rows.reduce((least, o) => !least || o.slot.start < least ? o.slot.start : least, null);"],
		['a name the script set on its own value', "const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); const sums = {}; for (const o of r.orders.rows) { const one = (sums[o.title] ??= { net: 0 }); one.net += o.net; one.most = Math.max(one.most ?? 0, o.net); } return Object.values(sums).map((one) => one.most);"],
		['ids gathered from a joined record or itself', "const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const ids = r.products.rows.map((p) => ({ id: p.maker?.id ?? p.maker })).map((p) => p.id); return (await tools.read({ request: { makers: { where: { id: { in: ids } } } } })).makers.rows;"],
		['the least of periods, by their start', "const r = await tools.read({ request: { orders: { aggregate: { count: true, min: ['slot'], max: ['term'] } } } }); return [r.orders.min.slot?.slice(0, 10), r.orders.max.term?.slice(0, 10)];"],
		['one of several asked in turn', "const r = await tools.read({ request: { orders: { fields: ['net'] } } }); return r.orders.rows.filter((o) => o.net === 2 || String(o.net) === '2' || o.net === 'two');"]
	] as const)('is no slip: %s', async (what, code) => {
		const res = await lint(code);
		expect(res.ok ? res.warnings : res, what).toEqual([]);
	});
	// a page is opened by `url`, whatever a visit or its first step calls it
	const visits = scopeFor(
		[...sampleTools, { name: 'browser', description: 'Visits.', caller: 'script', behavior: { data: true }, input: { type: 'object', properties: { url: { type: 'string' }, evaluate: { type: 'string' }, screenshot: { type: 'boolean' }, steps: { type: 'array', items: { type: 'object', properties: { click: { type: 'string' } }, additionalProperties: false } } }, additionalProperties: false } }],
		booked,
		{ http: false, files: true },
		'cm-visits'
	);
	it.each([
		["{ open: 'https://a.test' }", '{ url: "https://a.test" }'],
		["{ steps: [{ open: 'https://a.test' }, { click: 'e1' }] }", '{ url: "https://a.test", steps: [{ click: "e1" }] }']
	] as const)('opens a page by its url: %s', async (given, runs) => {
		const res = await lintScript(`return await tools.browser(${given});`, visits, { http: false });
		expect(res.ok ? [res.js.replace(/\s+/g, ' ').replaceAll("'", '"'), res.warnings.map(({ message }) => message)] : res, given).toEqual([
			expect.stringContaining(runs),
			['a page is opened by url, before the steps']
		]);
	});
	// what a visit does once its steps are done, written as the last of them
	it.each([
		["{ url: 'https://a.test', steps: [{ evaluate: 'document.title' }] }", '{ url: "https://a.test", evaluate: "document.title" }'],
		["{ steps: [{ click: 'e1' }, { screenshot: true }] }", '{ steps: [{ click: "e1" }], screenshot: true }']
	] as const)('does what is no step after the steps: %s', async (given, runs) => {
		const res = await lintScript(`return await tools.browser(${given});`, visits, { http: false });
		expect(res.ok ? [res.js.replace(/\s+/g, ' ').replaceAll("'", '"'), res.warnings.map(({ message }) => message)] : res, given).toEqual([
			expect.stringContaining(runs),
			[expect.stringContaining('is no step: it goes beside steps, and is done after them')]
		]);
	});
	it('refuses what is no step where another step follows it', async () => {
		const res = await lintScript("return await tools.browser({ steps: [{ evaluate: 'document.title' }, { click: 'e1' }] });", visits, { http: false });
		expect(res.ok ? res.js : res.diagnostics[0]?.message).toMatch(/evaluate/);
		expect(res.ok).toBe(false);
	});
	// what a match finds may be nothing: it is taken apart as an empty list, and the answer says so
	it('takes what a match finds apart as an empty list', async () => {
		const apart = await lint("const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return r.orders.rows.map((o) => { const m = /(a)(b)/.exec(o.title); const [, a, b] = m; return [a, b]; });");
		expect(apart.ok ? [apart.js.includes('m ?? []'), apart.warnings.map(({ message }) => message)] : apart).toEqual([true, [expect.stringContaining('nothing was read of it: m')]]);
	});
	// what no reading settles is refused as it was written
	it.each([
		[orders("{ title: { regex: 'a' } }"), /regex/],
		[orders("{ net: { contains: 'a' } }"), /contains/],
		[orders('{ net: { between: [1, 5, 9] } }'), /between/],
		[orders("{ colour: { eq: null } }"), /colour/],
		[lines("aggregate: { count: true, colour: ['quantity'] }", 'r.all'), /colour/]
	] as const)('is refused as it was written where no reading settles it: %s', async (code, said) => {
		const res = await lint(code);
		expect(JSON.stringify(res.ok ? res.warnings : res.diagnostics), code).toMatch(said);
		expect(res.ok, code).toBe(false);
	});
});

describe('a period, a limit, and a name no row has', () => {
	const spec = scopeFor(sampleTools, booked, { http: false, files: true }, 'cm-ends');
	const lint = (code: string) => lintScript(code, spec, { http: false });
	it.each([
		// a period held to a whole period
		[
			"return (await tools.read({ request: { orders: { where: { slot: { gte: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-08T00:00:00.000Z' } } } } } })).orders.rows;",
			'slot: { overlaps: { "start": "2026-01-01T00:00:00.000Z", "end": "2026-01-08T00:00:00.000Z" } }',
			['slot: { gte } read as { overlaps: ', 'slot is { start, end }']
		],
		[
			"return (await tools.read({ request: { orders: { where: { slot: { overlaps: { from: '2026-01-01T00:00:00.000Z', to: null } } } } } })).orders.rows;",
			'{ "start": "2026-01-01T00:00:00.000Z", "end": null }',
			'slot is { start, end }'
		],
		[
			"return (await tools.read({ request: { orders: { where: { term: { contained_by: { start: '2026-01-01', end: '2026-01-31' } } } } } })).orders.rows;",
			'{ "from": "2026-01-01", "to": "2026-01-31" }',
			'term is { from, to }'
		],
		[
			"const from = '2026-01-01T00:00:00.000Z', to = null;\nreturn (await tools.read({ request: { orders: { where: { slot: { overlaps: { from, to } } } } } })).orders.rows;",
			'{ "start": from, "end": to }',
			'slot is { start, end }'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title'] }, lines: { fields: ['quantity'], limit: 5 }, limit: 200 } }); return [r.orders.rows, r.lines.rows];",
			'orders: { limit: 200, fields: ["title"] }, lines: { fields: ["quantity"], limit: 5 } }',
			'limit goes inside each model'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['due_on'] } } }); const [first] = r.orders.rows; return await tools.read({ request: { orders: { where: { due_on: { gte: first?.due_on ?? null } } } } });",
			'gte: first?.due_on ?? null }',
			'first?.due_on ?? null may be null, which a filter takes as is_null: true alone: leave out the rows where it is'
		],
		// (declared apart, the null stands far below what the compiler points at)
		[
			"const r = await tools.read({ request: { orders: { fields: ['title', 'due_on'] } } }); const either = r.orders.rows.map((o) => ({ and: [{ title: { eq: o.title } }, { due_on: { eq: o.due_on } }] })); return await tools.read({ request: { orders: { where: { or: either } } } });",
			'due_on: { eq: o.due_on }',
			'o.due_on may be null, which a filter takes as is_null: true alone: leave out the rows where it is'
		],
		["const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return { count: r.orders.total.count };", 'count: r.orders.total }', 'r.orders.total is the count'],
		[
			"return (await tools.read({ request: { orders: { where: { depot: { is: {} } } } } })).orders.rows;",
			'where: { depot: { is_null: false } }',
			'is: {} names no record: read as is_null: false, linked to any'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); const by = new Map(); for (const o of r.orders.rows) by.set(o.title, o.net); return Object.entries(by).map(([title]) => title);",
			'[...by.entries()].map',
			'Object.entries of a Map or a Set is always empty: read as [...by.entries()]'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['slot'] } } }); return r.orders.rows.map((o) => (o.slot && o.slot.from) || '');",
			'o.slot && o.slot.start',
			'o.slot is { start, end }'
		],
		[
			"const r = await tools.read({ request: { lines: { fields: ['quantity'] }, orders: { fields: ['title'], depot: { fields: ['name'] } }, order_by: ['title'], limit: 9 } }); return r;",
			'depot: { fields: ["name"] }, order_by: ["title"], limit: 9 }',
			'what says how to read goes inside the model it follows'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title'] }, limit: 200 } as any }); return r.orders.rows;",
			'orders: { limit: 200, fields: ["title"] }',
			'limit goes inside each model'
		],
		[
			"const r = await tools.read({ request: { prods: { fields: ['code', 'spec'], limit: 9 } } }); return r.prods.rows.map((p) => p.spec);",
			'prods: { model: "products", fields: ["code", "spec"], limit: 9 }',
			'prods read as prods: { model: "products", … }'
		],
		[
			"const r = await tools.read({ request: { prods2026: { fields: ['code', 'spec'], limit: 9 } } }); return r.prods2026.rows.map((p) => p.spec);",
			'prods2026: { model: "products", fields: ["code", "spec"], limit: 9 }',
			'prods2026 read as prods2026: { model: "products", … }'
		],
		[
			"const r = await tools.read({ request: { all: { model: 'products', aggregate: { count: true } }, px: { fields: ['code', 'spec'], limit: 9 } } }); return [r.all, r.px.rows.map((p) => p.spec)];",
			'px: { model: "products", fields: ["code", "spec"], limit: 9 }',
			'px read as px: { model: "products", … }'
		],
		[
			"const r = await tools.read({ request: { orders: { order_by: { 'slot.start': 'desc' }, limit: 9 }, products: { order_by: [{ field: 'name' }] } } }); return r;",
			'orders: { order_by: { slot: "desc" }, limit: 9 }, products: { order_by: [{ "name": "asc" }] }',
			'order_by is'
		],
		[
			"const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } }, makers: { fields: ['name'] } } }); return r.makers.rows.filter((m) => r.products.rows.some((p) => p.maker === m.id));",
			'p.maker?.id === m.id',
			'p.maker is a joined record'
		],
		[
			"const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } }); const n = {}; for (const p of r.products.rows) n[p.maker] = (n[p.maker] ?? 0) + 1; return n;",
			'n[p.maker?.id] = (n[p.maker?.id] ?? 0) + 1',
			'p.maker is a joined record'
		],
		[
			"const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true } } } , products: { model: 'products', fields: ['name'] } } }); return [r.n, r.products.rows];",
			'request: { products: { model: "products", fields: ["name"] }, n: { model: "orders", aggregate: { count: true } } }',
			['one closing bracket too many', 'every read goes inside request']
		],
		[
			"const r = await tools.read({ request: { n: { model: 'orders', aggregate: { count: true }, names: { model: 'products', fields: ['name'] } } }); return [r.n, r.names.rows];",
			'n: { model: "orders", aggregate: { count: true } }, names: { model: "products", fields: ["name"] }',
			'a closing bracket is missing before names'
		],
		[
			"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: ['title', { year: 'due_on' }] } } } }); return r.orders.rows.filter((x) => x.key.year >= 2025);",
			'Number(x.key["due_on"]?.slice(0, 4)) >= 2025',
			'a group by { year: "due_on" } is keyed "due_on"'
		],
		[
			"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: { month: 'due_on' } } } } }); return r.orders.rows.map((x) => [x.key.month, x.count]);",
			'[x.key["due_on"], x.count]',
			'the first day of its month'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return r.orders.map((o) => o.title);",
			'r.orders.rows.map((o) => o.title)',
			'a read answers a page'
		],
		[
			"const r = await tools.read({ request: { rows: { model: 'orders', fields: ['title'] } } }); const out = []; for (const o of r.rows) out.push(o.title); return out;",
			'for (const o of r.rows.rows)',
			'a read answers a page'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title'], limit: 1 } } }); return [r.orders[0].title, ...r.orders];",
			'[r.orders.rows[0].title, ...r.orders.rows]',
			'a read answers a page'
		],
		[
			"const r = await tools.read({ request: { products: { total: { model: 'products', aggregate: { count: true } } } } }); return r.products.count;",
			'products: { model: "products", aggregate: { count: true } }',
			'products read as the one read it holds'
		],
		// (one said of two models: the first tried lacks the fields)
		[
			"const r = await tools.read({ request: { lines2: { fields: ['quantity'] }, n: { model: 'lines', aggregate: { count: true } }, all: { model: 'products', aggregate: { count: true } }, px: { fields: ['code', 'spec'] } } }); return [r.lines2, r.n, r.all, r.px.rows.map((p) => p.spec)];",
			'px: { model: "products", fields: ["code", "spec"] }',
			['lines2 read as lines2: { model: "lines", … }', 'px read as px: { model: "products", … }']
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); return r.orders.rows.sort((a, b) => b.net.localeCompare(a.net));",
			'sort((a, b) => b.net - a.net)',
			'numbers have no localeCompare'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title', 'net'] } } }); return r.orders.rows.map((o) => ({ number: o.number, title: o.title, net: o.net }));",
			'({ number: null, title: o.title, net: o.net })',
			"no 'number'"
		]
	] as const)('are read as what they mean: %s', async (code, runs, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
	});
	// what may be missing is read past, not a stop
	const products = "const r = await tools.read({ request: { products: { fields: ['name'], maker: { fields: ['name'] } } } });",
		slots = "const r = await tools.read({ request: { orders: { fields: ['slot'] } } });";
	it.each([
		[`${products} return r.products.rows.map((p) => p.maker.name);`, 'p.maker?.name', 'p.maker'],
		[`${products} return r.products.rows.map((p) => p.maker["name"].length);`, 'p.maker?.["name"].length', 'p.maker'],
		[`${products} return r.products.rows.sort((a, b) => a.maker.name.localeCompare(b.name));`, '(a.maker?.name ?? "").localeCompare(b.name)', 'a.maker'],
		[`${slots} return r.orders.rows.map((o) => o.slot.end.slice(0, 4) + o.slot.end.length);`, 'o.slot.end?.slice(0, 4) + o.slot.end?.length', 'o.slot.end'],
		[`${slots} return r.orders.rows.sort((a, b) => a.slot.end.localeCompare(b.slot.end));`, '(a.slot.end ?? "").localeCompare(b.slot.end)', 'a.slot.end'],
		[`${products} r.products.rows.find((p) => p.name === "x").name`, 'return r.products.rows.find((p) => p.name === "x")?.name;', 'r.products.rows.find'],
		[`${products} const list = r.products.rows.length > 1 ? r.products.rows : null; for (const p of list) p.name; return 1;`, 'for (const p of list ?? [])', 'list']
	] as const)('are read past where they may be missing: %s', async (code, runs, missing) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining(`nothing was read of it: ${missing}`)]);
	});
	// (what the script was given is its own to know: nothing is said to be missing of it)
	it.each([
		'return input.rows.map((row) => row.name);',
		'const rows = input.rows; for (const row of rows) row.name; return rows[0].name;',
		'const [first, ...rest] = input.rows; return [...rest, ...input.more, first].length;',
		'const { party } = input; return Object.keys(party).concat(party.lines.flatMap((line) => [...line.tags]));',
		'const seen = new Set(input.ids); return input.rows.filter((row) => seen.has(row.id)).sort((a, b) => a.on.localeCompare(b.on));'
	])('are its own to know where the script was given them: %s', async (given) => {
		const res = await lint(given);
		expect(res.ok ? [res.js.includes('?.'), res.js.includes('??'), res.warnings] : res, given).toEqual([false, false, []]);
	});
	it('are set on a row the script found', async () => {
		const kept = await lint(`${products} const p = r.products.rows.find((one) => one.name === 'x'); p.name = 'y'; return p;`);
		expect(kept.ok ? [kept.js.includes('p.name ='), kept.warnings] : kept).toEqual([true, []]);
	});
	// a text worked out may be any: the run tells whether it is one a field takes. One written wrong is refused
	it.each([
		['r.orders.rows[0].title.split("|")[0]', true],
		['"shut"', false]
	] as const)('are left to the run where worked out: %s', async (given, ok) => {
		const res = await lint(`const r = await tools.read({ request: { orders: { fields: ['title'] } } }); const state = ${given}; return (await tools.read({ request: { orders: { where: { status: { eq: state } } } } })).orders.rows;`);
		expect(res.ok, given).toBe(ok);
	});
	// before a whole period, or up to it, is another question than what shares a moment with it
	it.each(['lt', 'gt', 'lte'])('hold no period to a whole period by %s', async (key) => {
		const res = await lint(`return (await tools.read({ request: { orders: { where: { slot: { ${key}: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-08T00:00:00.000Z' } } } } } })).orders.rows;`);
		expect(res.ok, res.ok ? res.js : key).toBe(false);
	});
	// an answer said to be anything is still held to what it is
	it('are held to what they are in an answer said to be anything', async () => {
		const page = await lint("const r: any = await tools.read({ request: { rows: { model: 'orders', fields: ['title'] } } }); const out = []; for (const o of r.rows) out.push(o.title); return out;");
		expect(page.ok ? page.js : page).toContain('of r.rows.rows');
		const own = await lint("const m = {}; m.a = { n: 1 }; const out = []; for (const [, v] of Object.entries(m)) out.push(await tools.read({ request: { orders: { where: { title: { eq: v } }, fields: ['title'] } } })); return out;");
		expect(own.ok ? true : own).toBe(true);
	});
	// a cast says nothing where what it covers fits, and one that covers a mistake no reading settles still runs as written
	it.each([
		"const r = await tools.read({ request: { orders: { fields: ['title'] } } as any }); return r.orders.rows;",
		"const r = await tools.read({ request: { orders: { fields: ['colour'] } } as any }); return r.orders.rows;"
	])('are held to nothing under a cast: %s', async (code) => {
		expect(await lint(code), code).toMatchObject({ ok: true, warnings: [] });
	});
});

describe('what is wrong and stops nothing', () => {
	const lint = (code: string) => lintScript(code, scopeFor(sampleTools, shop, { http: false, files: true }, 'cm-borne'), { http: false });
	const titles = "const r = await tools.read({ request: { orders: { fields: ['title'] } } });";
	it.each([
		// a refusal the script is ready for
		["let said; try { said = await tools.read({ request: { ghost: {} } }); } catch (e) { said = e.message; } return said;", []],
		["return await tools.read({ request: { ghost: {} } }).catch((e) => e.message);", []],
		// one read among others, and what works on its rows
		["const r = await tools.read({ request: { orders: { fields: ['title'] }, ghost: { fields: ['id'] } } }); return [r.orders.rows, r.ghost.rows.map((g) => g.id)];", []],
		["const r = await tools.read({ request: { orders: { fields: ['title', 'worth', 'shade'] }, lines: {} } }); return r;", ["orders has no 'worth': left out", "orders has no 'shade': left out"]],
		// a name only shown, or one of several tried
		[`${titles} return r.orders.rows.map((o) => ({ title: o.title, state: o.colour ?? o.shade }));`, ['the answer leaves them undefined (which says nothing of the data): o.colour, o.shade']],
		[`${titles} return r.orders.rows.filter((o) => o.colour || o.title === 'a').length;`, ['leaves them undefined']],
		["try { await tools.read({ request: { orders: {} } }); } catch {} return 1;", ['Empty catch block']]
	] as const)('runs, and says so: %s', async (code, said) => {
		const res = await lint(code);
		expect(res.ok ? res.warnings.map(({ message }) => message) : res, code).toEqual(said.map((one) => expect.stringContaining(one)));
	});
	it.each([
		// what decides something, or is all that was asked
		[`${titles} return r.orders.rows.filter((o) => o.colour === 'red');`, /do not have 'colour'/],
		[`${titles} const all = r.orders.rows.map((o) => ({ title: o.title, worth: o.worth })); return all.reduce((sum, o) => sum + o.worth, 0);`, /do not have 'worth'/],
		["return await tools.read({ request: { orders: { fields: ['colour'] } } });", /'colour' is no field/],
		["return await tools.read({ request: { ghost: {} } });", /'ghost' is no model/],
		// a script that writes goes by all it read
		["const r = await tools.read({ request: { orders: { fields: ['title'] }, ghost: { fields: ['id'] } } }); return await tools.act({ acts: { 'orders.create': [{ title: r.orders.rows[0]?.title ?? 'a', net: 1 }] } });", /'ghost' is no model/],
		["try { return await tools.act({ acts: { 'ghosts.create': [{ title: 'a' }] } }); } catch (e) { return e.message; }", /ghosts/]
	] as const)('is refused where it would answer wrongly: %s', async (code, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js : res.diagnostics.map(({ message }) => message).join(' '), code).toMatch(said);
	});
});

describe('a request made otherwise', () => {
	const spec = scopeFor(sampleTools, desk, { http: false, files: true, ledgers: ['$runs', '$approvals', '$logs', '$audit'] }, 'cm-desk');
	const lint = (code: string) => lintScript(code, spec, { http: false });
	const read = (request: string, then = 'return r;') => `const r = await tools.read({ request: ${request} });\n${then}`;
	const set = (values: string) => `return await tools.act({ acts: { 'orders.update': [{ target: { id: '0198b2f0-0000-7000-8000-000000000001', revision: 1 }, set: ${values} }] } });`;
	it.each([
		// a name no row has, in the answer alone, where another's is read by the same name
		[
			read("{ orders: { fields: ['title'], depot: { fields: ['name'] } } }", 'return r.orders.rows.map((o) => ({ title: o.title, name: o.name, depot: o.depot?.name }));'),
			'name: null, depot: o.depot?.name',
			"the rows of this read have no 'name': null in the answer"
		],
		// an order written as its field and its way, a group by a name of its own, and an output there is none of
		[read("{ orders: { fields: ['title'], order_by: ['net', 'desc'] } }"), 'order_by: { "net": "desc" }', 'order_by is'],
		[read("{ orders: { aggregate: { count: true, by: { name: 'title' } } } }", 'return r.orders.rows;'), 'by: "title"', 'by takes'],
		[read("{ orders: { output: 'full', fields: ['title'] } }", 'return r.orders.rows;'), 'orders: { fields: ["title"] }', "there is no output 'full': read as its default"],
		// a link to one of several, by the id alone
		[read("{ notes: { where: { about: { eq: '0198b2f0-0000-7000-8000-000000000001' } } } }"), 'or: [', 'about'],
		// one moment of a period
		[read("{ orders: { where: { slot: { from: '2026-01-01T00:00:00.000Z' } } } }"), 'overlaps', 'slot'],
		// what only the record a read is of has
		[read("{ orders: { fields: ['title'], depot: { fields: ['name'], history: true } } }"), 'depot: { fields: ["name"] }', 'history is of the records a read is of'],
		// a request under a name, its wrong part mended in it
		["const req = { orders: { fields: ['title'], order_by: { worth: 'desc' } } };\nreturn (await tools.read({ request: req })).orders.rows;", 'request: { orders: { fields: ["title"] } }', ['req is read as it is written', 'these rows cannot be ordered by']],
		// a ledger under a name that is an option's too
		[read("{ orders: { fields: ['title'] }, approvals: { model: '$approvals', limit: 5 } }"), 'approvals: { ledger: "$approvals", limit: 5 }', '$approvals is a ledger'],
		// a ledger's row by the names other logs have
		[read('{ $approvals: { limit: 5 } }', 'return r.$approvals.rows.map((one) => one.requested_at);'), 'one.at', 'requested_at'],
		[read('{ $audit: { limit: 5 } }', 'return r.$audit.rows.map((one) => ({ at: one.at, error: one.error }));'), 'error: null', "no 'error'"],
		// brackets, names and waits JavaScript would not take
		["return await tools.act({ acts: { 'orders.create': [{ title: 'a', net: 1 }] } }, key: 'one');", '"orders.create": [{ title: "a", net: 1 }] }, key: "one"', 'a call takes one input'],
		["const days = { 15th: 1, 16: 2 }; return days;", '{ "15th": 1, 16: 2 }', 'a name that starts with a digit is written "15th"'],
		["await new Promise((done) => setTimeout(done, 0));\nreturn 1;", 'await Promise.resolve();', 'a script has no timers'],
		// a field of a link under its id's name, a time without its ending, a number that asks nothing, an output that lacks what is asked
		[read("{ orders: { fields: ['title', 'depot_id', 'depot_id.name'] } }", 'return r.orders.rows.map((o) => [o.title, o.depot_id?.name]);'), '"depot": { fields: ["name"] }', ["'depot_id' is depot", "'depot_id.name' is depot.name", 'depot is joined beside fields', 'depot is an id in fields']],
		[read("{ orders: { fields: ['title', 'updated_at'] } }", 'return r.orders.rows.map((o) => o.updated.slice(0, 10));'), 'o.updated_at.slice', "'updated' is updated_at"],
		[read("{ orders: { fields: ['title'] }, _x: 0 }", 'return r.orders.rows;'), 'request: { orders: { fields: ["title"] } }', '_x names no read: left out'],
		[read("{ orders: { fields: ['title', 'net'], where: { net: { gt: 1 } }, output: 'brief' } }", 'return r.orders.rows;'), 'where: { net: { gt: 1 } }', 'the output brief lacks what this read names'],
		// a link's fields by dots, an id's own id, a join of what is not linked, and a list of those that are
		[read("{ orders: { fields: ['title', 'depot.name'] } }", 'return r.orders.rows;'), '"depot": { fields: ["name"] }', 'depot is joined beside fields'],
		[read("{ orders: { fields: ['title', 'depot'] } }", 'return Object.fromEntries(r.orders.rows.map((o) => [o.depot?.id, o.depot]));'), '[o.depot, o.depot]', 'depot is the id itself'],
		[read("{ orders: { fields: ['title'], owner: {} } }", 'return r.orders.rows;'), 'orders: { fields: ["title"] }', "orders joins no 'owner': left out. It links depot"],
		[read("{ orders: { fields: ['title'], include: ['depot'], depot: { fields: ['name'] } } }", 'return r.orders.rows;'), 'fields: ["title"], depot:', 'include is no option: what it names is joined already'],
		// a file held to a text: its name is
		[read("{ notes: { fields: ['body'], where: { paper: { like: '%0351%' } } } }", 'return r.notes.rows;'), 'paper: { name: { like: "%0351%" } }', 'a file is found by its name'],
		// ledgers by their names alone, or said twice
		[read("{ audit: { limit: 5 }, $runs: { ledger: '$runs', limit: 5 } }"), 'ledger: "$audit", limit: 5', ['audit read as the ledger $audit', '$runs is the ledger itself']],
		// words held to a field there is none of, a total by its model's name, and a name read for nothing
		[read("{ orders: { fields: ['title'], where: { text: { like: '%late%' } } } }", 'return r.orders.rows;'), '"$search": "late"', 'there is no field text'],
		[read("{ all: { model: 'orders', aggregate: { count: true } } }", 'return r.all.orders;'), 'r.all.count', 'the total of orders is its count'],
		[read("{ orders: { fields: ['title'] } }", 'return r.orders.rows;\nr.people;'), 'return r.orders.rows;', 'r.people is read for nothing'],
		// a bracket left out before a cast, and a default among an object's values
		["const r = await tools.read({ request: { orders: { fields: ['title'] } } as any);\nreturn r.orders.rows;", 'orders: { fields: ["title"] } } })', 'a closing bracket is missing'],
		[read("{ orders: { fields: ['title'] }, p = undefined }", 'return r.orders.rows;'), 'orders: { fields: ["title"] }', "an object's value follows a colon"],
		// a link listed as an id, read as the record it is and as the id by turns, in the rows of the read itself
		[read("{ products: { fields: ['maker'] } }", 'return r.products.rows.map((p) => [p.maker, p.maker?.name]);'), '[p.maker?.id, p.maker?.name]', 'maker is an id in fields'],
		[read("{ lines: { fields: ['quantity', 'product'] } }", "return r.lines.rows.map((l) => { const maker = l.product?.maker; return maker?.name ?? 'none'; });"), '"product": { fields: ["id"], "maker": { fields: ["name"] } }', ['product is an id in fields', 'maker is an id in fields']],
		["const req = { a: { model: 'lines', fields: ['quantity', 'product'] } };\nconst r = await tools.read({ request: req });\nreturn r.a.rows.map((l) => l.product?.name);", '"product": { fields: ["name"] }', 'product is an id in fields'],
		// an answer read without its model, of one read and of several at once
		[read("{ orders: { fields: ['title'] } }", 'return { total: r.total, rows: r.rows };'), 'total: r.orders.total, rows: r.orders.rows', ['r.total is r.orders.total', 'r.rows is r.orders.rows']],
		["const [a, b] = await Promise.all([tools.read({ request: { orders: { fields: ['title'] } } }), tools.read({ request: { products: { fields: ['name'] } } })]);\nreturn [a.rows, b.rows];", '[a.orders.rows, b.products.rows]', ['a.rows is a.orders.rows', 'b.rows is b.products.rows']],
		// what a join, a total and a filter say otherwise
		[read("{ orders: { fields: ['title'], depot: { model: 'depots', fields: ['name'] } } }"), 'depot: { fields: ["name"] }', 'its model goes without saying'],
		[read("{ orders: { aggregate: { count: true, max: ['due_on'], max2: ['created_at'], min_date: ['due_on'] } } }", 'return r.orders;'), 'max: ["due_on", "created_at"], min: ["due_on"]', 'in the one list of its measure'],
		[read("{ notes: { fields: ['body'], where: { about: { is: { eq: '0198b2f0-0000-7000-8000-000000000001' } } } } }"), '{ about: { "orders": { eq:', ['a link is compared by its id itself', 'about may be any of']],
		[read("{ notes: { fields: ['body'], where: { about: { is: { id: { eq: '0198b2f0-0000-7000-8000-000000000001' } } } } } }"), '{ about: { "orders": { eq:', ['a link is compared by its id itself', 'about may be any of']],
		[read("{ orders: { fields: ['title'], or: [{ title: { eq: 'a' } }, { title: { eq: 'b' } }] } }"), 'where: { or: [{ title:', ['or is what the rows are held to: in where']],
		[read("{ orders: { fields: ['title'], where: { title: { ne: 'c' } }, or: [{ title: { eq: 'a' } }] } }"), 'where: { or: [{ title: { eq: "a" } }], title: { ne: "c" } }', ['or is what the rows are held to: in where']],
		[read('{ $audit: { limit: 5, all: true } }'), '$audit: { limit: 5 }', 'all are read where nothing is filtered'],
		[read("{ orders: { fields: ['title'], title: { eq: 'a' }, where: { net: { gt: 1 } } } }"), 'where: { title: { eq: "a" }, net: { gt: 1 } }', 'title is what the rows are held to'],
		[read("{ $logs: { limit: 1 } }", 'const c = r.$logs.rows[0].conversation;\nreturn await tools.read({ request: { $logs: { conversation: c, limit: 5 } } });'), 'conversation: { eq: c }', 'conversation is filtered by'],
		// a file where its id is taken, a bracket after the last, and a row whose cast hid what it lacks
		[read("{ notes: { fields: ['paper'] } }", 'const p = r.notes.rows[0];\nif (p?.paper) return await tools.read_file({ id: p.paper });\nreturn 1;'), 'id: p.paper.id', 'p.paper is the file'],
		[read("{ orders: { fields: ['title'] } }", 'return { rows: r.orders.rows }; };'), 'return { rows: r.orders.rows };', 'one closing bracket too many at the end'],
		[read("{ orders: { fields: ['title'] } }", "const row: any = (r.orders as any).rows[0];\nreturn await tools.act({ acts: { 'orders.update': [{ target: { id: row.id, revision: row.revision }, set: { title: 'b' } }] } });"), 'fields: ["revision", "title"]', 'the script reads revision'],
		// a link read by its name, beside a list of the script's own that has that name too
		[
			read("{ orders: { fields: ['title', 'depot'] } }", "const late = [];\nfor (const o of r.orders.rows) { const from = o.depot?.name ?? 'none'; late.push({ title: o.title, depot: from }); }\nconst by = {};\nfor (const one of late) by[one.depot] = (by[one.depot] || 0) + 1;\nreturn by;"),
			'"depot": { fields: ["name"] }',
			'depot is an id in fields'
		],
		// a write by a column's other name, and a time its state's move fills
		["return await tools.act({ acts: { 'orders.create': [{ title: 'a', net: 1, depot_id: '0198b2f0-0000-7000-8000-000000000001' }] } });", 'depot: "0198b2f0', 'orders has depot, not depot_id'],
		[set("{ standing: 'closed', closed_at: '2026-01-01T00:00:00.000Z' }"), 'set: { standing: "closed" }', 'closed_at is filled when the state moves'],
		[set("{ slot: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' } }"), 'slot: { "start": "2026-01-01T00:00:00.000Z", "end": "2026-01-02T00:00:00.000Z" }', 'slot is'],
		// the words other query languages have for a filter
		[
			read("{ orders: { fields: ['title'], where: { AND: [{ net: { ge: 1 } }, { title: { isNull: false } }] } } }"),
			'where: { and: [{ net: { gte: 1 } }, { title: { is_null: false } }] }',
			['AND is and', 'net: { ge } read as { gte: 1 }', 'title: { isNull } read as { is_null: false }']
		],
		[
			read("{ orders: { fields: ['title'], where: { $or: [{ net: { $gte: 1 } }, { title: { $eq: 'a' } }] } } }"),
			'where: { or: [{ net: { gte: 1 } }, { title: { eq: "a" } }] }',
			['$or is or', 'net: { $gte } read as { gte: 1 }', "title: { $eq } read as { eq: 'a' }"]
		],
		[read("{ orders: { fields: ['title'], where: { depot: { is_not_null: true } } } }"), 'depot: { is_null: false }', 'depot: { is_not_null } read as { is_null: false }'],
		// a join by the one of its many, an order through a link, and rows asked with how many there are
		[read("{ products: { fields: ['name'], line: { fields: ['quantity'] } } }", 'return r.products.rows.map((p) => p.lines.length);'), '"lines": { fields: ["quantity"] }', "'line' is lines"],
		[read("{ lines: { fields: ['quantity'], order: { fields: ['title'] }, order_by: { 'order.title': 'desc' } } }", 'return r.lines.rows;'), 'order: { fields: ["title"] } } }', ['an order through a link', 'they come in their own order']],
		[read("{ orders: { fields: ['title'], aggregate: { count: true } } }", 'return r.orders.rows.map((o) => o.title);'), 'orders: { fields: ["title"] }', 'rows are answered with their total: aggregate left out'],
		// an answer by the name it was given and its model's again, by that name alone, and a row's own key by another spelling
		[read("{ linked: { model: 'orders', fields: ['title'] } }", 'return r.linked.orders.rows;'), 'r.linked.rows', "without 'orders' again"],
		[read("{ dd: { model: 'orders', fields: ['title'] } }", 'return { dd };'), 'return { dd: r.dd }', 'dd is r.dd'],
		[
			read("{ orders: { fields: ['title', 'due_on'] } }", 'const rows = r.orders.rows.map((o) => ({ title: o.title, due_on: o.due_on }));\nreturn rows.map((o) => o.dueOn);'),
			'rows.map((o) => o.due_on)',
			"'dueOn' is due_on"
		],
		// one slip in two reads, in what each asks and in what is read of its rows
		[
			"const [a, b] = await Promise.all([tools.read({ request: { products: { fields: ['name', 'maker_id'], maker_id: { fields: ['name'] } } } }), tools.read({ request: { orders: { fields: ['title', 'depot_id'], depot_id: { fields: ['name'] } } } })]);\nreturn { a: a.products.rows.map((x) => x.maker_id?.name), b: b.orders.rows.map((x) => x.depot_id?.name) };",
			'x.maker?.name), b: b.orders.rows.map((x) => x.depot?.name)',
			["'maker_id' is maker", "'depot_id' is depot"]
		],
		// a bracket short in two of four models, and one model held in another whose bracket came too late
		[
			"const r = await tools.read({ request: {\n products: { fields: ['name'], where: { or: [{ name: { like: '%a%' } }] },\n other: { model: 'products', fields: ['name'], limit: 5 },\n makers: { fields: ['name'], where: { or: [{ name: { like: '%a%' } }] },\n orders: { fields: ['title'], limit: 5 }\n} });\nreturn { p: r.products.rows, x: r.other.rows, m: r.makers.rows, o: r.orders.rows };",
			'makers: { fields: ["name"], where: { or: [{ name: { like: "%a%" } }] } }, orders: { fields: ["title"], limit: 5 }',
			['a closing bracket is missing before other', 'a closing bracket is missing before orders']
		],
		[
			"const r = await tools.read({ request: { depots: { fields: ['name'], limit: 5 }, products: { fields: ['name'], limit: 5, lines: { fields: ['quantity'], limit: 5 } } } });\nreturn { d: r.depots.rows, l: r.lines.rows };",
			'products: { fields: ["name"], limit: 5 }, lines: { fields: ["quantity"], limit: 5 }',
			'lines is read on its own'
		],
		// two models closed before their limit, and a call never closed
		[
			"const r = await tools.read({ request: {\n products: { fields: ['name'], maker: { fields: ['name'] } }, limit: 100 },\n orders: { fields: ['title'], depot: { fields: ['name'] } }, limit: 100 },\n depots: { fields: ['name'] },\n}});\nreturn { p: r.products.rows, o: r.orders.rows, d: r.depots.rows };",
			'orders: { fields: ["title"], depot: { fields: ["name"] }, limit: 100 }, depots: { fields: ["name"] }',
			'what says how to read goes inside the model it follows'
		],
		["const r = await tools.read({ request: { orders: { fields: ['title'], depot: { fields: ['name'] } } } };\nreturn r.orders;", 'depot: { fields: ["name"] } } } });', 'a closing bracket is missing at the end of a call'],
		// the writes under another name, a relation of a record it links, and what a cast hides of a read
		[
			"return await tools.act({ input: { orders: { update: [{ target: { id: '0198c0a8-0000-7000-8000-000000000001', revision: 1 }, set: { title: 'done' } }] } } });",
			'acts: { "orders.update": [',
			['the writes stand under acts, not input', 'orders: { update } is written']
		],
		[
			"const r = await tools.read({ request: { lines: { fields: ['quantity'], maker: { fields: ['name'] } } } });\nreturn r.lines.rows.map((x) => x.maker?.name);",
			'x.product?.maker?.name',
			'maker is joined through product'
		],
		[
			"const r = await tools.read({ request: { orders: { fields: ['title'], limit: 1 } } });\nconst rows = (r as any).orders.rows;\nreturn rows.map((x: any) => [x.title, x.revision]);",
			'fields: ["revision", "title"]',
			'the script reads revision, so fields lists it too'
		],
		["return await tools.memory({ search: 'what a depot is', limit: 5 });", 'tools.memory({ search: "what a depot is" })', 'memory takes no limit'],
		// a list in braces, and a field of the row held in what is asked of its link
		[read("{ orders: { fields: ['title'], where: { title: { in: {['a', 'b']} } } } }"), 'title: { in: ["a", "b"] }', 'a list stands without braces around it'],
		[
			read("{ orders: { fields: ['title'], where: { depot: { is: { name: { eq: 'a' } }, title: { eq: 'b' }, net: { gt: 1 } } } } }"),
			'where: { depot: { is: { name: { eq: "a" } } }, title: { eq: "b" }, net: { gt: 1 } }',
			['title is asked of the row itself', 'net is asked of the row itself']
		],
		['const f = inputs.files;\nreturn f.map((x) => x.name);', 'const f = input.files;', 'inputs.files is input.files'],
		// a bracket left out in each of two calls, and one too many
		[
			"const a = await tools.read({ request: { orders: { fields: ['title'] } });\nconst b = await tools.read({ request: { products: { fields: ['name'] } });\nreturn [a.orders.rows, b.products.rows];",
			'request: { products: { fields: ["name"] } } })',
			'a closing bracket is missing at the end of the call: added'
		],
		["const a = await tools.read({ request: { orders: { fields: ['title'] } } }));\nreturn a.orders.rows;", '{ fields: ["title"] } } });', 'one closing bracket too many: left out']
	] as const)('is read as what it means: %s', async (code, runs, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ').replaceAll("'", '"') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([said].flat().map((one) => expect.stringContaining(one)));
	});
	it.each([
		// what is put together as it goes, tried in turn, or decides nothing
		"let found = { rows: [] }; const ids = ['a'];\nif (ids.length > 0) found = await tools.read({ request: { orders: { fields: ['title'] } } });\nreturn found.orders?.rows;",
		"const r = await tools.read({ request: { orders: { fields: ['title'] } } }); return r?.answer ?? r;",
		"const r = await tools.read({ request: { notes: { fields: ['body', 'about'] } } }); return r.notes.rows.map((n) => n.about?.id ?? n.about);",
		"const page = async (model, where) => (await tools.read({ request: { rows: { model, where, limit: 5 } } })).rows.rows;\nreturn [await page('orders', { title: { eq: 'a' } }), await page('products', undefined)];",
		// a link compared as a text, a joined list in the order of its own fields, and a write inside a condition
		"const r = await tools.read({ request: { orders: { fields: ['title', 'depot'] }, depots: { fields: ['name'] } } }); return r.orders.rows.map((o) => [o.title, r.depots.rows.find((d) => d.id === String(o.depot))?.name]);",
		"const r = await tools.read({ request: { depots: { fields: ['name'], orders: { fields: ['title'], order_by: { net: 'desc' }, limit: 1 } } } }); return r.depots.rows;",
		"const p = { title: 'a', net: 1 };\nif (p.net > 0) { return await tools.act({ acts: { 'orders.create': [{ ...p, due_on: '2026-01-01' }] } }); }\nreturn 1;",
		// who wrote a record, joined
		"const r = await tools.read({ request: { orders: { fields: ['title', 'updated_at'], history: true, created_by: { fields: ['name'] }, updated_by: { fields: ['name'] } } } }); return r.orders.rows.map((o) => [o.title, o.created_by?.name, o.updated_by?.name, o.$history.length]);",
		// a link to one of several, written by its id alone
		"return await tools.act({ acts: { 'notes.create': [{ body: 'a', about: '0198b2f0-0000-7000-8000-000000000001' }] } });",
		// a ledger counted, and grouped by who made a record
		"const r = await tools.read({ request: { $logs: { where: { level: { eq: 'error' } }, aggregate: { count: true, by: ['source'] } } } }); return r.$logs.rows.map((one) => [one.key.source, one.count]);",
		"const r = await tools.read({ request: { orders: { aggregate: { count: true, by: ['created_by.name'] } } } }); return r.orders.rows.map((one) => one.key['created_by.name']);",
		"const r = await tools.read({ request: { runs: { ledger: '$runs', limit: 1 }, logs: { ledger: '$logs', limit: 1 } } }); return [r.runs.rows[0]?.automation, r.logs.rows[0]?.event];",
		// reads a function of the script makes
		"const q = (model, fields) => ({ [model]: { fields: ['created_at', ...fields], limit: 9 } }); return await tools.read({ request: { a: { model: 'orders', fields: ['title'] }, products: q('products', ['name']) } });",
		// rows by the hour, and a branch for what is no list
		"const r = await tools.read({ request: { $logs: { aggregate: { count: true, by: [{ hour: 'at' }] } } } }); return r.$logs.rows;",
		"const r = await tools.read({ request: { orders: { fields: ['title'] } } }); const p = r.orders.rows; return Array.isArray(p) ? p : p.rows;"
	])('runs as it is written: %s', async (code) => {
		const res = await lint(code);
		expect(res.ok ? res.warnings : res, code).toEqual([]);
	});
	it.each([
		// a row put in a list whole keeps its link an id, which a record in its place would not count as
		[read("{ orders: { fields: ['title', 'depot'] } }", "const late = [];\nfor (const o of r.orders.rows) if (o.depot?.name !== 'a') late.push(o);\nconst by = {};\nfor (const one of late) by[one.depot] = 1;\nreturn by;"), /its id/],
		// a link's record kept or put away whole, which counts as another each time where its id would not
		[read("{ products: { fields: ['maker'] } }", 'const seen = new Set();\nreturn r.products.rows.map((p) => { const m = p.maker; seen.add(m); return m?.name; });'), /its id/],
		[read("{ products: { fields: ['name', 'maker'] } }", 'const by = {};\nfor (const p of r.products.rows) by[p.name] = { maker: p.maker?.name };\nreturn Object.values(by).map((b) => b.maker);'), /its id/],
		// a field no record the link leads to has
		[read("{ orders: { fields: ['title', 'depot'] } }", 'return r.orders.rows.map((o) => o.depot?.colour.length);'), /^depot is an id, and what it leads to has no 'colour'\. Join it to read what it has, depots: .*\bname\b/],
		// a write says what it lacks, and takes nothing it does not know
		["return await tools.act({ acts: { 'orders.create': [{ title: 'a' }] } });", /^orders\.create needs net, which is not given here\.$/],
		["return await tools.act({ acts: { 'orders.create': [{ due_on: '2026-01-01' }] } });", /^orders\.create needs net, title, which is not given here\.$/],
		["return await tools.act({ acts: { 'orders.create': [{ title: 'a', net: 1, colour: 'red' }] } });", /colour/],
		[set("{ closed_at: '2026-01-01T00:00:00.000Z' }"), /closed_at/],
		// everything that is wrong with it at once
		["return await tools.act({ acts: { 'orders.create': [{ title: 'a', colour: 'red', size: 4 }] } });", /colour[\s\S]*size[\s\S]*orders\.create needs net, which is not given here/],
		["return await tools.act({ acts: { orders: { create: [{ title: 'a', net: 1, colour: 'red' }] } } });", /colour/]
	] as const)('is refused where it writes what is not so: %s', async (code, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js : res.diagnostics.map(({ message }) => message).join('\n'), code).toMatch(said);
	});
});
