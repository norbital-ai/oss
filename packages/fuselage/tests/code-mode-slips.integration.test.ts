// What an assistant writes for a read, and how the check takes it: a slip with one meaning is read as that and said so,
// what JavaScript runs runs, and what would stop a script or answer wrongly is refused.
import { describe, expect, it } from '@effect/vitest';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { lintScript, scopeFor } from './support/script-lint.ts';
import { shop } from './support/shop.ts';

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
		["return await tools.read({ request: { products: { makers: { fields: ['name'] } } } });", /'makers' is no relation of products/],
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
		[read('{ runs: { "$runs": { limit: 1 } } }', 'return r.$runs.rows;'), '{ request: { "$runs": { limit: 1 } } }', 'a ledger is read under its own name, "$runs"'],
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
		// (a record this read answers nothing of is grouped by its id)
		[
			read("{ orders: { aggregate: { count: true, by: ['depot.name'] } } }", "return r.orders.rows.map((o) => o.key['depot.name']);"),
			'by: ["depot"] } } } }); return r.orders.rows.map((o) => o.key["depot"])',
			"'depot.name' cannot be grouped by: depot is, an id"
		],
		[
			read("{ orders: { aggregate: { count: true, by: ['depot_id.name'] } } }", 'return r.orders.rows;'),
			'by: ["depot"]',
			"'depot_id.name' cannot be grouped by: depot is, an id"
		],
		// (typed as anything, its key is read by the name it has now all the same)
		[
			read("{ products: { aggregate: { count: true, by: ['maker_id.name', 'code'] } } }", "return (r.products.rows as any[]).map((o) => o.key['maker_id.name']);"),
			'o.key["maker.name"]',
			"'maker_id' is maker"
		],
		["return await describe_workspace({ names: ['orders'] });", "tools.describe_workspace({ names:", 'describe_workspace is called as tools.describe_workspace'],
		["return (await read({ request: { orders: { fields: ['title'] } } })).orders.rows;", 'await tools.read({ request:', 'read is called as tools.read'],
		[read('{ runs: { model: "$runs", limit: 1 } }'), 'runs: { ledger: "$runs", limit: 1 }', '$runs is a ledger: runs: { ledger: "$runs", … }'],
		[
			read("{ $runs: { where: { status: { eq: 'failed' }, at: { gte: '2026-01-01' } }, limit: 5 } }", 'return r.$runs.rows;'),
			'$runs: { status: "failed", since: "2026-01-01", limit: 5 }',
			"a ledger takes its filters without where: status: 'failed', since: '2026-01-01'"
		],
		[read("{ $runs: { limit: 5, order_by: { at: 'desc' } } }"), '$runs: { limit: 5 }', 'a ledger answers its newest first, without order_by'],
		[read("{ $runs: { fields: ['id', 'status'], limit: 5 } }"), '$runs: { limit: 5 }', 'a ledger answers whole rows, without fields'],
		[read("{ products: { where: { maker: { name: { eq: 'Kiln' } } } } }"), 'maker: { is: { name: { eq: "Kiln" } } }', 'a filter through a link is maker: { is: … }'],
		["return await tools.read_file({ path: 'src/+workspace.ts' });", 'tools.workspace_read({ path:', 'workspace_read reads a source file by path']
	] as const)('that has one meaning is read as that, and says so with the answer: %s', async (code, runs, said) => {
		const res = await lint(code);
		expect(res.ok ? res.js.replace(/\s+/g, ' ') : res, code).toContain(runs);
		expect(res.ok ? res.warnings.map(({ message }) => message) : [], code).toEqual([expect.stringContaining(said)]);
	});
	it.each([
		[read("{ orders: { order_by: { field: 'worth', dir: 'desc' } } }"), /field/],
		[read("{ orders: { fields: ['colour'] } }"), /^'colour' is no field of orders you may read/],
		[read("{ orders: { fields: ['title', 'colour'] } }", 'return r.orders.rows.map((o) => o.colour);'), /^'colour' is no field of orders you may read/],
		[read("{ orders: { aggregate: { count: true, by: ['colour'] } } }"), /^'colour' is no field of orders you may group by/],
		[read("{ lines: { aggregate: { count: true, by: ['quantity', 'product.maker.name'] } } }"), /^'product\.maker\.name' is two links away: by takes a field of lines or of a record it links/],
		// (what types nothing would read the old name as nothing)
		[
			read("{ orders: { aggregate: { count: true, by: ['depot_id'] } } }", 'return (r.orders.rows as any[]).map((o) => o.key).map((k) => k.depot_id);'),
			/^'depot_id' is no field of orders you may group by/
		],
		// (oldest first, or a filter a ledger does not take, is another question)
		[read("{ $runs: { order_by: { at: 'asc' } } }"), /^Ledger '\$runs' does not accept 'order_by'/],
		[read("{ $runs: { where: { colour: { eq: 'a' } } } }"), /^Ledger '\$runs' does not accept 'where'/],
		[read("{ orders: { filter: { net: { gt: 1 } } } }"), /'filter' is no relation of orders and no read option/],
		[read("{ products: { fields: ['maker'] } }", 'return r.products.rows.map((p) => [p.maker, p.maker?.name]);'), /A link listed in fields is its id/],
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
		["const r = await tools.read({ request: { products: { fields: ['name', 'maker': { fields: ['name'] }] } } }); return r.products.rows.map((p) => p.maker?.name);", 'fields: ["name"], "maker": { fields: ["name"] }', "the list ends before 'maker'"],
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
		[...sampleTools, { name: 'browser', description: 'Visits.', caller: 'script', behavior: { data: true }, input: { type: 'object', properties: { url: { type: 'string' }, steps: { type: 'array', items: { type: 'object', properties: { click: { type: 'string' } }, additionalProperties: false } } }, additionalProperties: false } }],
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
