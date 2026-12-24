// The performance advice: code that works and costs more than its screen needs, read from each `src/**` module's syntax
// like the source checks (`source.ts`). A page read past one screen of rows or every column of a wide output, a read
// waiting on another read, a table column whose labels arrive in a second read, a drawer, sheet or dialog in the
// screen's bundle, a projection recomputed by the minute clock, an `Intl` formatter built per call or render and an
// automation whose model calls wait for each other.
// Advice, never an error: each names the cheaper shape, and `fuselage-check:allow <rule>` keeps a considered exception.
import { posix } from 'node:path';
import { Result } from 'effect';
import { parse as parseSvelte, type AST } from 'svelte/compiler';
import { parseSync } from 'vite';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { SYSTEM } from '@norbital-ai/fuselage/tooling';
import { label_paths } from '@norbital-ai/store/label';
import type { Finding } from './rules.ts';
import {
	collectColumnArrays,
	findAttr,
	isRecord,
	isSuppressed,
	propName,
	readControlledColumns,
	scriptVariableBindings,
	scripts,
	staticAttr,
	unwrapExpr
} from './source.ts';

/** A list this long is no screen's: it is a page (`after`), an `aggregate` or a narrower `where`. */
const PAGE_ROWS = 1000;
/** A read without `fields` of an output this wide ships columns no screen shows. */
const WIDE = 12;
/** A read this short costs little whatever it selects. */
const FEW = 50;
const READ_OPTIONS = new Set([
	'output',
	'where',
	'fields',
	'order_by',
	'limit',
	'after',
	'search',
	'aggregate',
	'as_of'
]);
const OVERLAYS = new Set(['drawer', 'sheet', 'dialog', 'modal']);
const ITERATORS = new Set(['map', 'flatMap', 'filter', 'reduce', 'forEach', 'sort', 'toSorted']);
const LOOPS = new Set([
	'ForStatement',
	'ForInStatement',
	'ForOfStatement',
	'WhileStatement',
	'DoWhileStatement'
]);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

type Node = Record<string, unknown>;
type Span = { readonly start: number; readonly end: number };
type Emit = (rule: string, at: number, message: string) => void;
type FragmentNode = AST.Fragment['nodes'][number];

const SKIP = new Set(['type', 'start', 'end', 'loc', 'range', 'parent', 'metadata']);
/** Every node under `node`, depth first; `enter` answering `false` skips that node's children. */
const walk = (node: unknown, enter: (n: Node) => boolean | void): void => {
	if (Array.isArray(node)) {
		for (const item of node) walk(item, enter);
		return;
	}
	if (!isRecord(node)) return;
	if (typeof node.type === 'string' && enter(node) === false) return;
	for (const [k, v] of Object.entries(node)) if (!SKIP.has(k)) walk(v, enter);
};
const startOf = (n: unknown): number => (isRecord(n) && typeof n.start === 'number' ? n.start : 0);
const spanOf = (n: Node): Span => ({
	start: startOf(n),
	end: typeof n.end === 'number' ? n.end : startOf(n)
});
/** `a.b.c` for a plain member chain, `undefined` for anything computed. */
const dotted = (n: unknown): string | undefined => {
	if (!isRecord(n)) return undefined;
	if (n.type === 'Identifier' && typeof n.name === 'string') return n.name;
	if (n.type === 'ChainExpression' || n.type === 'ParenthesizedExpression')
		return dotted(n.expression);
	if (n.type !== 'MemberExpression' || n.computed === true || !isRecord(n.property))
		return undefined;
	const object = dotted(n.object);
	return object === undefined || typeof n.property.name !== 'string'
		? undefined
		: `${object}.${n.property.name}`;
};
const args = (n: Node): readonly unknown[] => (Array.isArray(n.arguments) ? n.arguments : []);
const literal = (n: unknown): unknown => {
	const v = unwrapExpr(n);
	return isRecord(v) && v.type === 'Literal' ? v.value : undefined;
};
/** An object literal's plain keys (values unwrapped), and whether a spread may add others. */
const objectLiteral = (n: unknown) => {
	const o = unwrapExpr(n);
	if (!isRecord(o) || o.type !== 'ObjectExpression' || !Array.isArray(o.properties))
		return undefined;
	const props = new Map<string, Node>();
	let spread = false;
	for (const p of o.properties) {
		if (!isRecord(p)) continue;
		if (p.type === 'SpreadElement') spread = true;
		const key = p.type === 'Property' ? propName(p.key, p.computed) : undefined;
		const value = unwrapExpr(p.value);
		if (key !== undefined && isRecord(value)) props.set(key, value);
	}
	return { props, spread };
};
/** The nodes evaluated when a reactive value recomputes: a `$derived.by` body, never another function's. */
const reactive = (node: unknown, visit: (n: Node) => void): void =>
	walk(node, (n) => {
		if (FUNCTIONS.has(String(n.type))) return false;
		if (n.type === 'CallExpression' && dotted(n.callee) === '$derived.by') {
			const body = args(n)[0];
			if (isRecord(body)) reactive(body.body, visit);
			return false;
		}
		visit(n);
	});
/** A call that reads: `ctx.query(…)`, or a helper given `ctx`. */
const readCall = (n: Node): boolean =>
	n.type === 'CallExpression' &&
	(dotted(n.callee) === 'ctx.query' ||
		args(n).some((a) => isRecord(a) && a.type === 'Identifier' && a.name === 'ctx'));
const hasReadCall = (node: unknown): boolean => {
	let found = false;
	reactive(node, (n) => {
		if (readCall(n)) found = true;
	});
	return found;
};
/**
 * Every identifier a node reads (member and key names aside), an over-approximation intersected with known bindings;
 * of a `?:` whose one arm reads (`readCall`), the other arm is a fallback value, not an input of that read.
 */
const references = (node: unknown, out = new Set<string>()): Set<string> => {
	walk(node, (n) => {
		if (n.type === 'Identifier' && typeof n.name === 'string') out.add(n.name);
		if (n.type === 'MemberExpression' && n.computed !== true) {
			references(n.object, out);
			return false;
		}
		if (n.type === 'Property' && n.computed !== true) {
			references(n.value, out);
			return false;
		}
		if (n.type === 'ConditionalExpression') {
			references(n.test, out);
			const consequent = hasReadCall(n.consequent),
				alternate = hasReadCall(n.alternate);
			if (consequent || !alternate) references(n.consequent, out);
			if (alternate || !consequent) references(n.alternate, out);
			return false;
		}
	});
	return out;
};
const isMinuteClock = (n: Node) =>
	n.type === 'CallExpression' &&
	dotted(n.callee) === 'ctx.clock' &&
	literal(args(n)[0]) === 'minute';
const iterates = (node: unknown): boolean => {
	let found = false;
	walk(node, (n) => {
		if (
			LOOPS.has(String(n.type)) ||
			(n.type === 'CallExpression' &&
				isRecord(n.callee) &&
				n.callee.type === 'MemberExpression' &&
				isRecord(n.callee.property) &&
				ITERATORS.has(String(n.callee.property.name)))
		)
			found = true;
		return !found;
	});
	return found;
};

/** The names a binding pattern declares. */
const patternNames = (pattern: unknown, out: string[] = []): string[] => {
	walk(pattern, (n) => {
		if (n.type === 'Identifier' && typeof n.name === 'string') out.push(n.name);
		if (n.type === 'Property') {
			patternNames(n.value, out);
			return false;
		}
		if (n.type === 'AssignmentPattern') {
			patternNames(n.left, out);
			return false;
		}
	});
	return out;
};
type Binding = {
	readonly name: string;
	/** The initializer, `$derived(x)` unwrapped to `x`. */
	readonly init: Node;
	readonly derived: boolean;
	readonly at: number;
};
const topBindings = (program: unknown): readonly Binding[] => {
	if (!isRecord(program) || !Array.isArray(program.body)) return [];
	return program.body.flatMap((statement: unknown) =>
		isRecord(statement) &&
		statement.type === 'VariableDeclaration' &&
		Array.isArray(statement.declarations)
			? statement.declarations.flatMap((d: unknown) => {
					if (!isRecord(d) || !isRecord(d.init)) return [];
					const callee = d.init.type === 'CallExpression' ? dotted(d.init.callee) : undefined;
					const init = unwrapExpr(d.init);
					if (!isRecord(init)) return [];
					const derived = callee === '$derived' || callee === '$derived.by';
					return patternNames(d.id).map((name) => ({ name, init, derived, at: startOf(d) }));
				})
			: []
	);
};

/** A page read's root: past one screen of rows (`limit` ≥ 1000 or none), or every field of a wide output. */
function readShape(
	m: EngineManifest,
	program: unknown,
	bindings: readonly Binding[],
	emit: Emit
): void {
	const requests = new Map(bindings.map((b) => [b.name, b.init]));
	const layers = (path: string, node: Node) => {
		const layer = objectLiteral(node);
		if (layer === undefined) return;
		const limit = layer.props.get('limit');
		const rows = literal(limit);
		if (typeof rows === 'number' && rows >= PAGE_ROWS)
			emit(
				'page-read-limit',
				startOf(limit),
				`${path}: reads up to ${rows} rows for each parent row; nest only what the screen shows, or aggregate the layer`
			);
		for (const [k, v] of layer.props) if (!READ_OPTIONS.has(k)) layers(`${path}.${k}`, v);
	};
	walk(program, (n) => {
		if (n.type !== 'CallExpression' || dotted(n.callee) !== 'ctx.query') return;
		const first = unwrapExpr(args(n)[0]);
		const request = objectLiteral(
			isRecord(first) && first.type === 'Identifier' && typeof first.name === 'string'
				? requests.get(first.name)
				: first
		);
		for (const [c, node] of request?.props ?? []) {
			const root = objectLiteral(node);
			if (root === undefined || root.props.has('aggregate') || root.props.has('search')) continue;
			const { props, spread } = root;
			for (const [k, v] of props) if (!READ_OPTIONS.has(k)) layers(`${c}.${k}`, v);
			const id = objectLiteral(objectLiteral(props.get('where'))?.props.get('id'));
			const limit = props.get('limit');
			const rows = literal(limit);
			if (typeof rows === 'number' && rows >= PAGE_ROWS)
				emit(
					'page-read-limit',
					startOf(limit),
					`${c}: reads up to ${rows} rows; a screen shows a page: set the limit to what it shows and page with after, aggregate the figure, or narrow the where`
				);
			else if (limit === undefined && !spread && id === undefined)
				emit(
					'page-read-limit',
					startOf(node),
					`${c}: reads up to 10,000 rows (no limit); set the limit to what the screen shows and page with after, aggregate the figure, or narrow the where`
				);
			if (
				props.has('fields') ||
				spread ||
				id?.props.has('eq') === true ||
				(typeof rows === 'number' && rows < FEW)
			)
				continue;
			const output = literal(props.get('output'));
			const exposure = m.exposures[c] ?? SYSTEM.exposures[c];
			const fields =
				exposure?.outputs[typeof output === 'string' ? output : 'default']?.[c]?.fields;
			const model = m.models[c] ?? SYSTEM.models[c];
			const width =
				fields === undefined || model === undefined
					? 0
					: fields === 'all'
						? Object.keys(model.fields).length + Object.keys(model.computed ?? {}).length
						: fields.length;
			if (width >= WIDE)
				emit(
					'page-read-fields',
					startOf(node),
					`${c}: reads all ${width} fields of its output for every row; name the fields the screen shows`
				);
		}
	});
}

/**
 * The component's reads, each where it starts: a binding whose value is a `ctx.query` call, or a helper given `ctx` whose
 * value the component reads as a query (`.current`, `.loading`, `.error`).
 */
const pageReads = (bindings: readonly Binding[], text: string): ReadonlyMap<string, number> => {
	const reads = new Map<string, number>();
	for (const b of bindings) {
		let at: number | undefined,
			helper = false;
		reactive(b.init, (n) => {
			if (n.type !== 'CallExpression') return;
			if (at === undefined && dotted(n.callee) === 'ctx.query') at = startOf(n);
			if (readCall(n)) helper = true;
		});
		if (at !== undefined) reads.set(b.name, at);
		else if (
			helper &&
			new RegExp(`(?<![\\w$])${b.name.replaceAll('$', '\\$')}\\??\\.(?:current|loading|error)\\b`).test(
				text
			)
		)
			reads.set(b.name, b.at);
	}
	return reads;
};
/**
 * A read that starts only once another read answers (read → read): through the bindings between them, a page read's
 * request names another page read's answer.
 */
function waterfall(
	bindings: readonly Binding[],
	reads: ReadonlyMap<string, number>,
	emit: Emit
): void {
	const byName = new Map(bindings.map((b) => [b.name, b]));
	for (const [name, at] of reads) {
		const waits = new Set<string>(),
			seen = new Set<string>([name]);
		const follow = (refs: ReadonlySet<string>) => {
			for (const ref of refs) {
				if (seen.has(ref) || !byName.has(ref)) continue;
				seen.add(ref);
				if (reads.has(ref)) waits.add(ref);
				else follow(references(byName.get(ref)?.init));
			}
		};
		follow(references(byName.get(name)?.init));
		if (waits.size > 0)
			emit(
				'page-read-waterfall',
				at,
				`${name} starts only after ${[...waits].join(', ')} answers (read → read); ask in one request: nest the relation as a layer, filter through it in where, or aggregate in the database`
			);
	}
}

/**
 * Where the minute clock enters a read or a projection of rows: the read asks again every minute, the projection walks
 * its rows again. A projection walks rows (a loop, `map`, `filter`, `reduce`, `sort` …) or hands a call a read's answer
 * or rows (`x.current`, `….rows`, or a binding holding one); a value that does neither carries the minute on, and its
 * users are judged in its place.
 */
function minuteClock(
	bindings: readonly Binding[],
	reads: ReadonlyMap<string, number>,
	emit: Emit
): void {
	const byName = new Map(bindings.map((b) => [b.name, b]));
	/** An answer or its rows: `x.current`, `x.current?.orders.rows`, before any `??` fallback. */
	const rows = (n: unknown): boolean => {
		let v = unwrapExpr(n);
		while (isRecord(v) && (v.type === 'LogicalExpression' || v.type === 'ChainExpression'))
			v = unwrapExpr(v.type === 'LogicalExpression' ? v.left : v.expression);
		return (
			isRecord(v) &&
			v.type === 'MemberExpression' &&
			isRecord(v.property) &&
			(v.property.name === 'current' || v.property.name === 'rows')
		);
	};
	const handsRows = (n: unknown): boolean => {
		const v = unwrapExpr(n);
		return (
			rows(v) ||
			(isRecord(v) &&
				v.type === 'Identifier' &&
				typeof v.name === 'string' &&
				rows(byName.get(v.name)?.init))
		);
	};
	const minute = new Set(bindings.filter((b) => isMinuteClock(b.init)).map((b) => b.name));
	const judged = new Set<string>();
	for (let grew = true; grew;) {
		grew = false;
		for (const b of bindings) {
			if (minute.has(b.name) || judged.has(b.name) || !b.derived) continue;
			let inline = false;
			walk(b.init, (n) => {
				if (isMinuteClock(n)) inline = true;
			});
			if (!inline && ![...references(b.init)].some((ref) => minute.has(ref))) continue;
			judged.add(b.name);
			let projects = iterates(b.init);
			reactive(b.init, (n) => {
				if (n.type === 'CallExpression' && args(n).some(handsRows)) projects = true;
			});
			if (reads.has(b.name))
				emit(
					'minute-clock',
					b.at,
					`${b.name} reads again every minute: its request follows the minute clock; pass the day or hour clock, or a value that changes only when the answer would`
				);
			else if (projects)
				emit(
					'minute-clock',
					b.at,
					`${b.name} projects its rows again every minute: it follows the minute clock; derive the rows with the day clock and read the minute clock only where the time shows`
				);
			else {
				minute.add(b.name);
				grew = true;
			}
		}
	}
}

/** `new Intl.*(…)` inside a function: a formatter built on every call. */
function intlPerCall(program: unknown, emit: Emit): void {
	const functions: Span[] = [],
		kept: Span[] = [],
		built: Node[] = [],
		lookups: { readonly cache: string; readonly verb: 'get' | 'set'; readonly at: number }[] = [];
	walk(program, (n) => {
		if (FUNCTIONS.has(String(n.type))) functions.push(spanOf(n));
		if (n.type === 'CallExpression') {
			const callee = dotted(n.callee);
			// a `$derived.by` body runs when its inputs change; a cache's `set` keeps what it is given
			if (callee === '$derived.by' || callee?.endsWith('.set') === true)
				for (const a of args(n)) if (isRecord(a)) kept.push(spanOf(a));
			const verb = callee?.slice(callee.lastIndexOf('.') + 1);
			if (callee !== undefined && callee.includes('.') && (verb === 'get' || verb === 'set'))
				lookups.push({ cache: callee.slice(0, callee.lastIndexOf('.')), verb, at: startOf(n) });
		}
		// `held ??= new Intl…`: built once, then kept
		if (
			n.type === 'AssignmentExpression' &&
			(n.operator === '??=' || n.operator === '||=') &&
			isRecord(n.right)
		)
			kept.push(spanOf(n.right));
		if (n.type === 'NewExpression' && dotted(n.callee)?.startsWith('Intl.') === true) built.push(n);
	});
	// a function that looks a key up in a cache and stores into the same cache builds once per key
	const memoizes = (f: Span) => {
		const inside = lookups.filter((l) => f.start <= l.at && l.at < f.end);
		return inside.some(
			(l) => l.verb === 'get' && inside.some((o) => o.verb === 'set' && o.cache === l.cache)
		);
	};
	for (const n of built) {
		const at = startOf(n);
		const owner = functions
			.filter((f) => f.start <= at && at < f.end)
			.reduce<Span | undefined>(
				(best, f) => (best === undefined || f.start > best.start ? f : best),
				undefined
			);
		if (owner === undefined) continue;
		if (
			kept.some((k) => (k.start === owner.start && k.end === owner.end) || k.start === at) ||
			memoizes(owner)
		)
			continue;
		emit(
			'intl-per-call',
			at,
			`${dotted(n.callee)} is built on every call; build it once at module scope (one per locale and options) and reuse it`
		);
	}
}

/** The components a fragment renders by `name`, through every block. */
const components = (
	nodes: readonly FragmentNode[],
	name: string,
	out: AST.Component[] = []
): AST.Component[] => {
	for (const node of nodes) {
		if (node.type === 'Component' && node.name === name) out.push(node);
		if ('fragment' in node && node.fragment !== null) components(node.fragment.nodes, name, out);
		if (node.type === 'IfBlock') {
			components(node.consequent.nodes, name, out);
			if (node.alternate !== null) components(node.alternate.nodes, name, out);
		} else if (node.type === 'EachBlock') {
			components(node.body.nodes, name, out);
			if (node.fallback !== undefined) components(node.fallback.nodes, name, out);
		} else if (node.type === 'AwaitBlock') {
			for (const branch of [node.pending, node.then, node.catch])
				if (branch !== null) components(branch.nodes, name, out);
		} else if (node.type === 'SnippetBlock') components(node.body.nodes, name, out);
	}
	return out;
};

/**
 * A `<Table of="<model>">` column naming a one-relation its `default` output does not join as a layer: the table reads
 * the targets' labels in a second request after its page, and shows the page once they answer.
 */
function tableLabels(m: EngineManifest, root: AST.Root, emit: Emit): void {
	const bindings = scriptVariableBindings(root.instance);
	for (const table of components(root.fragment.nodes, 'Table')) {
		const of = staticAttr(table, 'of'),
			columns = findAttr(table, 'columns');
		if (
			of === undefined ||
			columns === undefined ||
			columns.value === true ||
			Array.isArray(columns.value)
		)
			continue;
		const output = (m.exposures[of] ?? SYSTEM.exposures[of])?.outputs.default;
		if (output === undefined) continue;
		const own = output[of]?.fields;
		const arrays: unknown[] = [];
		collectColumnArrays(columns.value.expression, bindings, arrays);
		for (const column of arrays.flatMap((a) => readControlledColumns(a, columns.start))) {
			const field = column.field;
			if (
				field === undefined ||
				column.hasCell ||
				field.includes('.') ||
				`${of}.${field}` in output
			)
				continue;
			if (own !== undefined && own !== 'all' && !own.includes(field)) continue;
			const to = m.relationships[`${of}.${field}`]?.to;
			const target = typeof to === 'string' ? to : to?.length === 1 ? to[0] : undefined;
			const label =
				target === undefined
					? undefined
					: (m.models[target] ?? SYSTEM.models[target])?.record_label;
			if (target === undefined || label === undefined) continue;
			const paths = label_paths(label);
			const fields = Result.isSuccess(paths)
				? [...new Set(paths.success.map((path) => path.split('.')[0] ?? path))]
				: [];
			emit(
				'table-ref-label',
				column.start,
				`<Table of="${of}"> column '${field}' shows ${target} labels its default output does not join, so the table reads them in a second request after its page; declare the layer '${of}.${field}': { fields: [${fields.map((f) => `'${f}'`).join(', ')}] } in that output`
			);
		}
	}
}

/** `new Intl.*(…)` in markup: a formatter built on every render, per row inside `{#each}`. */
function intlInMarkup(root: AST.Root, emit: Emit): void {
	walk(root.fragment, (n) => {
		if (n.type === 'NewExpression' && dotted(n.callee)?.startsWith('Intl.') === true)
			emit(
				'intl-per-call',
				startOf(n),
				`${dotted(n.callee)} is built on every render; build it once in <script> (or at module scope) and reuse it`
			);
	});
}

/** The source module a relative import names, or `undefined` for a package's. */
const resolveImport = (
	sources: ReadonlyMap<string, string>,
	from: string,
	spec: string
): string | undefined => {
	if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
	const base = posix.normalize(posix.join(posix.dirname(from), spec));
	return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`].find((p) =>
		sources.has(p)
	);
};
/** A module's top-level names: the declaration each is, or the name of another module it stands for. */
type Names = ReadonlyMap<string, Node | { readonly target: string; readonly name: string }>;
const moduleNames = (sources: ReadonlyMap<string, string>, path: string): Names => {
	const names = new Map<string, Node | { readonly target: string; readonly name: string }>();
	const { program, errors } = parseSync(`${path}.ts`, sources.get(path) ?? '');
	if (errors.length > 0) return names;
	const nameOf = (n: unknown) =>
		isRecord(n) ? String(n.type === 'Literal' ? n.value : n.name) : undefined;
	const declare = (statement: unknown): void => {
		if (!isRecord(statement)) return;
		if (statement.type === 'VariableDeclaration' && Array.isArray(statement.declarations))
			for (const d of statement.declarations) {
				if (isRecord(d) && isRecord(d.init))
					for (const name of patternNames(d.id)) names.set(name, d.init);
			}
		else {
			const name = nameOf(statement.id);
			if (name !== undefined) names.set(name, statement);
		}
	};
	const linked = (specifiers: unknown, source: unknown, own: string, theirs: string): void => {
		const target = isRecord(source) ? resolveImport(sources, path, String(source.value)) : path;
		if (target === undefined || !Array.isArray(specifiers)) return;
		for (const s of specifiers) {
			if (!isRecord(s)) continue;
			const name = nameOf(s[own]);
			if (name !== undefined) names.set(name, { target, name: nameOf(s[theirs]) ?? 'default' });
		}
	};
	const statements: readonly unknown[] = program.body;
	for (const s of statements) {
		if (!isRecord(s)) continue;
		if (s.type === 'ImportDeclaration') linked(s.specifiers, s.source, 'local', 'imported');
		else if (s.type === 'ExportDefaultDeclaration' && isRecord(s.declaration))
			names.set('default', s.declaration);
		else if (s.type === 'ExportNamedDeclaration') {
			if (isRecord(s.declaration)) declare(s.declaration);
			else linked(s.specifiers, s.source, 'exported', 'local');
		} else declare(s);
	}
	return names;
};
/**
 * A queued automation whose run reaches `ctx.ai` and that declares no `concurrency`: its runs go one at a time, each
 * waiting out the model calls of the one before it. What a run reaches is followed by name, through its own module's
 * declarations and the ones it imports by relative path.
 */
function serialAi(m: EngineManifest, sources: ReadonlyMap<string, string>, out: Finding[]): void {
	const modules = new Map<string, Names>();
	const reachesAi = (path: string, name: string, seen: Set<string>): boolean => {
		const key = `${path}\u0000${name}`;
		if (seen.has(key)) return false;
		seen.add(key);
		const names = modules.get(path) ?? moduleNames(sources, path);
		modules.set(path, names);
		const found = names.get(name);
		if (found === undefined) return false;
		if ('target' in found && typeof found.target === 'string')
			return reachesAi(found.target, String(found.name), seen);
		let calls = false;
		walk(found, (n) => {
			if (dotted(n) === 'ctx.ai') calls = true;
			return !calls;
		});
		return calls || [...references(found)].some((next) => reachesAi(path, next, seen));
	};
	for (const [path, text] of sources) {
		const name = /^src\/automation\/(?:.+\/)?\+([^/]+)\.automation\.ts$/.exec(path)?.[1];
		const spec = name === undefined ? undefined : m.automations[name];
		if (spec === undefined || spec.mode === 'call' || spec.concurrency !== undefined) continue;
		if (!reachesAi(path, 'default', new Set())) continue;
		const line = text.slice(0, startOf(modules.get(path)?.get('default'))).split('\n').length;
		if (!isSuppressed(text.split('\n'), 'serial-ai', line))
			out.push({
				code: 'check/serial-ai',
				path,
				line,
				message: `${path}:${line}: '${name}' calls the AI and declares no concurrency, so its runs go one at a time, each waiting for the one before it; 'concurrency: { max: 4 }' lets four go side by side, and { max: 1 } says one at a time is meant`
			});
	}
}

/** A file name naming a drawer, sheet, dialog or modal (`stock-forecast-drawer`, `FileActivitySheet`). */
const isOverlay = (path: string): boolean =>
	posix
		.basename(path, '.svelte')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.split(/[\s_.-]+/)
		.some((word) => OVERLAYS.has(word.toLowerCase()));

/**
 * A drawer, sheet or dialog component imported statically into a screen's bundle: from a `+*.svelte` entry (a page,
 * a representation, each loaded as its own chunk) through the modules it imports statically. It loads with the screen
 * whether or not it ever opens. The outermost import is named; one behind a dynamic import is not reached.
 */
function eagerOverlays(sources: ReadonlyMap<string, string>, out: Finding[]): void {
	const imports = (path: string) => {
		const text = sources.get(path) ?? '';
		return scripts(path, text).flatMap(({ code, offset }) => {
			const { program, errors } = parseSync(`${path}.ts`, code);
			if (errors.length > 0) return [];
			return program.body.flatMap((s) =>
				s.type === 'ImportDeclaration' &&
				s.importKind !== 'type' &&
				(s.specifiers.length === 0 ||
					s.specifiers.some((x) => x.type !== 'ImportSpecifier' || x.importKind !== 'type'))
					? [
							{
								spec: s.source.value,
								at: offset + s.start,
								target: resolveImport(sources, path, s.source.value)
							}
						]
					: []
			);
		});
	};
	const queue = [...sources.keys()].filter(
		(p) => p.endsWith('.svelte') && posix.basename(p).startsWith('+')
	);
	const seen = new Set(queue);
	for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
		const text = sources.get(path) ?? '';
		const lines = text.split('\n');
		for (const { spec, at, target } of imports(path)) {
			if (target === undefined) continue;
			if (target.endsWith('.svelte') && isOverlay(target)) {
				const line = text.slice(0, at).split('\n').length;
				if (!isSuppressed(lines, 'eager-overlay', line))
					out.push({
						code: 'check/eager-overlay',
						path,
						line,
						message: `${path}:${line}: '${spec}' is a drawer, sheet or dialog loaded with the screen; import it when it opens: an {#await import('${spec}')} inside the {#if} that shows it`
					});
			} else if (!seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
}

/** Every performance finding of `sources` (workspace-relative `src/**` path → text): advice, never an error. */
export function performanceAdvice(
	m: EngineManifest,
	sources: ReadonlyMap<string, string>
): Finding[] {
	const out: Finding[] = [];
	for (const [path, text] of sources) {
		const lines = text.split('\n');
		const page = path.endsWith('.svelte');
		const at =
			(offset: number): Emit =>
			(rule, position, message) => {
				const line = text.slice(0, offset + position).split('\n').length;
				if (!isSuppressed(lines, rule, line))
					out.push({ code: `check/${rule}`, path, line, message: `${path}:${line}: ${message}` });
			};
		for (const { code, offset } of scripts(path, text)) {
			const { program, errors } = parseSync(`${path}.ts`, code);
			if (errors.length > 0) continue; // the source checks and the bundle name a syntax error
			intlPerCall(program, at(offset));
			if (!page) continue;
			const bindings = topBindings(program),
				reads = pageReads(bindings, text);
			readShape(m, program, bindings, at(offset));
			waterfall(bindings, reads, at(offset));
			minuteClock(bindings, reads, at(offset));
		}
		if (!page) continue;
		const parsed = Result.try(() => parseSvelte(text, { modern: true }));
		if (Result.isFailure(parsed)) continue;
		tableLabels(m, parsed.success, at(0));
		intlInMarkup(parsed.success, at(0));
	}
	eagerOverlays(sources, out);
	serialAi(m, sources, out);
	return out;
}
