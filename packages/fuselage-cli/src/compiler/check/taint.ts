// Field-sensitive forward taint analysis for untranslated static prose in multi-language workspaces.
// Mirrors the Lean 4 soundness proof (`AVal` lattice with weak-update spread and non-empty `joinList`):
// runtime DB/API values and `ctx.t(...)` / `msg(...)` outputs are `clean`, while static prose literals are `dirty`
// and propagate monotonically through expressions, objects, arrays, spreads, ternaries, `??`, template literals,
// local bindings, and helper calls until they reach a display sink.

export type DirtyWitness = {
	readonly preview: string;
	readonly start: number;
};

export type Taint =
	| { readonly kind: 'clean' }
	| { readonly kind: 'dirty'; readonly witness: DirtyWitness };

export const CLEAN_TAINT: Taint = { kind: 'clean' };
export const dirtyTaint = (preview: string, start: number): Taint => ({
	kind: 'dirty',
	witness: { preview, start }
});

export type AVal =
	| { readonly kind: 'scalar'; readonly taint: Taint }
	| {
			readonly kind: 'obj';
			readonly fields: ReadonlyMap<string, AVal>;
			readonly rest: Taint;
			/** Scalar taint from a union with a string discriminant (e.g. `'idle' | { error: string }`): included in `collapse()` but never leaked through `.field` lookups. */
			readonly self?: Taint;
	  }
	| { readonly kind: 'arr'; readonly elem: AVal; readonly objElem?: AVal };

export const CLEAN_VAL: AVal = { kind: 'scalar', taint: CLEAN_TAINT };
export const dirtyVal = (preview: string, start: number): AVal => ({
	kind: 'scalar',
	taint: dirtyTaint(preview, start)
});

export const joinTaint = (a: Taint, b: Taint): Taint => (a.kind === 'dirty' ? a : b);

export const collapse = (a: AVal): Taint => {
	if (a.kind === 'scalar') return a.taint;
	if (a.kind === 'arr') return collapse(a.elem);
	let acc = a.self === undefined ? a.rest : joinTaint(a.self, a.rest);
	for (const v of a.fields.values()) acc = joinTaint(acc, collapse(v));
	return acc;
};

export const lookupField = (
	fields: ReadonlyMap<string, AVal>,
	rest: Taint,
	key: string
): AVal => fields.get(key) ?? { kind: 'scalar', taint: rest };

export const joinAVal = (a: AVal, b: AVal): AVal => {
	if (a.kind === 'scalar' && b.kind === 'scalar')
		return { kind: 'scalar', taint: joinTaint(a.taint, b.taint) };
	// `scalar(clean)` is the bottom element ⊥ (e.g. `null`, `undefined`, or clean runtime objects),
	// so joining it with a structured `obj`/`arr` preserves field sensitivity without losing soundness.
	if (a.kind === 'scalar' && a.taint.kind === 'clean') return b;
	if (b.kind === 'scalar' && b.taint.kind === 'clean') return a;
	// Union of a string discriminant and an object (e.g. `'idle' | { error: string }`):
	// keep the object's field map intact while retaining scalar taint on `self` for direct rendering.
	if (a.kind === 'scalar' && b.kind === 'obj')
		return { ...b, self: b.self === undefined ? a.taint : joinTaint(a.taint, b.self) };
	if (a.kind === 'obj' && b.kind === 'scalar')
		return { ...a, self: a.self === undefined ? b.taint : joinTaint(a.self, b.taint) };
	if (a.kind === 'arr' && b.kind === 'arr') {
		const objElem =
			a.objElem === undefined
				? b.objElem
				: b.objElem === undefined
					? a.objElem
					: joinAVal(a.objElem, b.objElem);
		return objElem === undefined
			? { kind: 'arr', elem: joinAVal(a.elem, b.elem) }
			: { kind: 'arr', elem: joinAVal(a.elem, b.elem), objElem };
	}
	if (a.kind === 'obj' && b.kind === 'obj') {
		const fields = new Map<string, AVal>();
		for (const k of new Set([...a.fields.keys(), ...b.fields.keys()]))
			fields.set(k, joinAVal(lookupField(a.fields, a.rest, k), lookupField(b.fields, b.rest, k)));
		const self =
			a.self === undefined ? b.self : b.self === undefined ? a.self : joinTaint(a.self, b.self);
		return self === undefined
			? { kind: 'obj', fields, rest: joinTaint(a.rest, b.rest) }
			: { kind: 'obj', fields, rest: joinTaint(a.rest, b.rest), self };
	}
	return { kind: 'scalar', taint: joinTaint(collapse(a), collapse(b)) };
};

export const joinList = (items: readonly AVal[]): AVal => {
	const first = items[0];
	if (first === undefined) return CLEAN_VAL;
	let acc = first;
	for (let i = 1; i < items.length; i++) {
		const item = items[i];
		if (item !== undefined) acc = joinAVal(acc, item);
	}
	return acc;
};

export const getField = (a: AVal, field: string): AVal => {
	if (a.kind === 'obj') return lookupField(a.fields, a.rest, field);
	if (a.kind === 'scalar') return a;
	return { kind: 'scalar', taint: collapse(a.elem) };
};

export const elemSummary = (a: AVal): AVal =>
	a.kind === 'arr' ? a.elem : { kind: 'scalar', taint: collapse(a) };

export type PathStep = { readonly kind: 'field'; readonly name: string } | { readonly kind: 'elem' };

export const extractPath = (a: AVal, path: readonly PathStep[]): Taint => {
	let cur = a;
	for (let i = 0; i < path.length; i++) {
		const step = path[i];
		if (step === undefined) break;
		if (step.kind === 'field') cur = getField(cur, step.name);
		else if (cur.kind === 'arr' && path[i + 1]?.kind === 'field')
			cur = cur.objElem ?? CLEAN_VAL;
		else cur = elemSummary(cur);
	}
	return collapse(cur);
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const propKey = (key: unknown, computed: unknown): string | undefined => {
	if (computed === true || !isRecord(key)) return undefined;
	if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
	if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
	return undefined;
};

const isTranslateCall = (callee: unknown): boolean => {
	if (!isRecord(callee)) return false;
	const inner = callee.type === 'ChainExpression' ? callee.expression : callee;
	if (!isRecord(inner)) return false;
	if (inner.type === 'Identifier' && (inner.name === 't' || inner.name === 'msg')) return true;
	return (
		inner.type === 'MemberExpression' &&
		inner.computed !== true &&
		isRecord(inner.property) &&
		inner.property.type === 'Identifier' &&
		isRecord(inner.object) &&
		inner.object.type === 'Identifier' &&
		inner.property.name === 't' &&
		(inner.object.name === 'ctx' || inner.object.name === 'fuselage' || inner.object.name === 'words')
	);
};

const isComparisonOp = (op: unknown): boolean =>
	op === '===' ||
	op === '!==' ||
	op === '==' ||
	op === '!=' ||
	op === '<' ||
	op === '>' ||
	op === '<=' ||
	op === '>=' ||
	op === 'in' ||
	op === 'instanceof';

export type HelperDef = {
	readonly params: readonly string[];
	readonly body: unknown;
};

export type EvalEnv = {
	readonly vars: ReadonlyMap<string, AVal>;
	readonly funcs: ReadonlyMap<string, HelperDef>;
	readonly isProse: (text: string) => boolean;
	readonly offset: number;
};

const MAX_CALL_DEPTH = 6;

const collectReturnExprs = (node: unknown, out: unknown[]): void => {
	if (Array.isArray(node)) {
		for (const item of node) collectReturnExprs(item, out);
		return;
	}
	if (!isRecord(node)) return;
	if (
		node.type === 'FunctionExpression' ||
		node.type === 'ArrowFunctionExpression' ||
		node.type === 'FunctionDeclaration'
	)
		return;
	if (node.type === 'ReturnStatement') {
		if (node.argument !== null && node.argument !== undefined) out.push(node.argument);
		return;
	}
	for (const [k, v] of Object.entries(node)) {
		if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
		collectReturnExprs(v, out);
	}
};

const evalFnBody = (
	body: unknown,
	env: EvalEnv,
	depth: number,
	fallbackStart: number
): AVal => {
	if (!isRecord(body)) return CLEAN_VAL;
	if (body.type !== 'BlockStatement') return evalExpr(body, env, depth, fallbackStart);
	const returns: unknown[] = [];
	collectReturnExprs(body.body, returns);
	if (returns.length === 0) return CLEAN_VAL;
	return joinList(returns.map((expr) => evalExpr(expr, env, depth, fallbackStart)));
};

export const evalExpr = (
	node: unknown,
	env: EvalEnv,
	depth = MAX_CALL_DEPTH,
	fallbackStart = 0
): AVal => {
	if (depth <= 0 || !isRecord(node)) return CLEAN_VAL;
	const start = typeof node.start === 'number' ? env.offset + node.start : fallbackStart;
	switch (node.type) {
		case 'TSAsExpression':
		case 'TSSatisfiesExpression':
		case 'TSNonNullExpression':
		case 'TSTypeAssertion':
		case 'ParenthesizedExpression':
		case 'ChainExpression':
			return evalExpr(node.expression, env, depth, start);
		case 'Literal': {
			if (typeof node.value === 'string' && env.isProse(node.value))
				return dirtyVal(node.value.trim().slice(0, 40), start);
			return CLEAN_VAL;
		}
		case 'TemplateLiteral': {
			let acc: Taint = CLEAN_TAINT;
			if (Array.isArray(node.quasis))
				for (const q of node.quasis) {
					if (!isRecord(q) || !isRecord(q.value)) continue;
					const raw =
						typeof q.value.cooked === 'string'
							? q.value.cooked
							: typeof q.value.raw === 'string'
								? q.value.raw
								: '';
					if (env.isProse(raw)) {
						const qStart = typeof q.start === 'number' ? env.offset + q.start : start;
						acc = joinTaint(acc, dirtyTaint(raw.trim().slice(0, 40), qStart));
					}
				}
			if (Array.isArray(node.expressions))
				for (const expr of node.expressions)
					acc = joinTaint(acc, collapse(evalExpr(expr, env, depth, start)));
			return { kind: 'scalar', taint: acc };
		}
		case 'Identifier': {
			if (typeof node.name !== 'string') return CLEAN_VAL;
			return env.vars.get(node.name) ?? CLEAN_VAL;
		}
		case 'BinaryExpression': {
			if (isComparisonOp(node.operator)) return CLEAN_VAL;
			if (node.operator === '+')
				return {
					kind: 'scalar',
					taint: joinTaint(
						collapse(evalExpr(node.left, env, depth, start)),
						collapse(evalExpr(node.right, env, depth, start))
					)
				};
			return CLEAN_VAL;
		}
		case 'LogicalExpression': {
			if (node.operator === '&&') return evalExpr(node.right, env, depth, start);
			if (node.operator === '||' || node.operator === '??')
				return joinAVal(
					evalExpr(node.left, env, depth, start),
					evalExpr(node.right, env, depth, start)
				);
			return CLEAN_VAL;
		}
		case 'ConditionalExpression':
			return joinAVal(
				evalExpr(node.consequent, env, depth, start),
				evalExpr(node.alternate, env, depth, start)
			);
		case 'ObjectExpression': {
			let cur: AVal = { kind: 'obj', fields: new Map(), rest: CLEAN_TAINT };
			if (!Array.isArray(node.properties)) return cur;
			for (const prop of node.properties) {
				if (!isRecord(prop)) continue;
				if (prop.type === 'SpreadElement') {
					cur = joinAVal(cur, evalExpr(prop.argument, env, depth, start));
					continue;
				}
				if (prop.type !== 'Property') continue;
				const k = propKey(prop.key, prop.computed);
				const v = evalExpr(prop.value, env, depth, start);
				if (k !== undefined && cur.kind === 'obj') {
					const next = new Map(cur.fields);
					const prev = next.get(k);
					next.set(k, prev === undefined ? v : joinAVal(prev, v));
					cur = { kind: 'obj', fields: next, rest: cur.rest };
				} else {
					cur = joinAVal(cur, { kind: 'scalar', taint: collapse(v) });
				}
			}
			return cur;
		}
		case 'ArrayExpression': {
			if (!Array.isArray(node.elements)) return { kind: 'arr', elem: CLEAN_VAL };
			const items: AVal[] = [];
			const objItems: AVal[] = [];
			for (const el of node.elements) {
				if (!isRecord(el)) continue;
				if (el.type === 'SpreadElement') {
					const spreadVal = evalExpr(el.argument, env, depth, start);
					items.push(elemSummary(spreadVal));
					if (spreadVal.kind === 'arr' && spreadVal.objElem !== undefined)
						objItems.push(spreadVal.objElem);
				} else {
					const itemVal = evalExpr(el, env, depth, start);
					items.push(itemVal);
					if (itemVal.kind === 'obj') objItems.push(itemVal);
				}
			}
			const objElem = objItems.length > 0 ? joinList(objItems) : undefined;
			return objElem === undefined
				? { kind: 'arr', elem: joinList(items) }
				: { kind: 'arr', elem: joinList(items), objElem };
		}
		case 'MemberExpression': {
			const obj = evalExpr(node.object, env, depth, start);
			if (
				node.computed !== true &&
				isRecord(node.property) &&
				node.property.type === 'Identifier' &&
				typeof node.property.name === 'string'
			)
				return getField(obj, node.property.name);
			if (
				node.computed === true &&
				isRecord(node.property) &&
				node.property.type === 'Literal' &&
				typeof node.property.value === 'string'
			)
				return getField(obj, node.property.value);
			if (obj.kind === 'obj')
				return joinList([...obj.fields.values(), { kind: 'scalar', taint: obj.rest }]);
			if (obj.kind === 'arr') return obj.elem;
			return { kind: 'scalar', taint: collapse(obj) };
		}
		case 'CallExpression': {
			const args = Array.isArray(node.arguments) ? node.arguments : [];
			if (isTranslateCall(node.callee)) {
				// key (arg 0) is validated by messages.ts; interpolation vars (arg 1+) must be clean of untranslated static prose
				let acc: Taint = CLEAN_TAINT;
				for (const arg of args.slice(1)) acc = joinTaint(acc, collapse(evalExpr(arg, env, depth, start)));
				return { kind: 'scalar', taint: acc };
			}
			const callee = node.callee;
			if (isRecord(callee) && callee.type === 'Identifier' && typeof callee.name === 'string') {
				if ((callee.name === '$derived' || callee.name === '$state' || callee.name === 'String') && args.length >= 1)
					return evalExpr(args[0], env, depth, start);
				const helper = env.funcs.get(callee.name);
				if (helper !== undefined) {
					const nextVars = new Map(env.vars);
					for (const [i, p] of helper.params.entries())
						nextVars.set(p, i < args.length ? evalExpr(args[i], env, depth - 1, start) : CLEAN_VAL);
					return evalFnBody(helper.body, { ...env, vars: nextVars }, depth - 1, start);
				}
				return CLEAN_VAL;
			}
			if (
				isRecord(callee) &&
				callee.type === 'MemberExpression' &&
				callee.computed !== true &&
				isRecord(callee.property) &&
				callee.property.type === 'Identifier' &&
				typeof callee.property.name === 'string'
			) {
				if (
					isRecord(callee.object) &&
					callee.object.type === 'Identifier' &&
					callee.object.name === '$derived' &&
					callee.property.name === 'by' &&
					args.length >= 1 &&
					isRecord(args[0]) &&
					(args[0].type === 'ArrowFunctionExpression' || args[0].type === 'FunctionExpression')
				)
					return evalFnBody(args[0].body, env, depth - 1, start);
				if (callee.property.name === 'join') {
					const recv = collapse(evalExpr(callee.object, env, depth, start));
					const sep = args.length >= 1 ? collapse(evalExpr(args[0], env, depth, start)) : CLEAN_TAINT;
					return { kind: 'scalar', taint: joinTaint(recv, sep) };
				}
				if (
					(callee.property.name === 'map' || callee.property.name === 'flatMap') &&
					args.length >= 1 &&
					isRecord(args[0]) &&
					(args[0].type === 'ArrowFunctionExpression' || args[0].type === 'FunctionExpression')
				) {
					const recv = evalExpr(callee.object, env, depth, start);
					const nextVars = new Map(env.vars);
					const params = Array.isArray(args[0].params) ? args[0].params : [];
					if (isRecord(params[0]) && params[0].type === 'Identifier' && typeof params[0].name === 'string')
						nextVars.set(params[0].name, elemSummary(recv));
					const rawMapped = evalFnBody(args[0].body, { ...env, vars: nextVars }, depth - 1, start);
					const mapped = callee.property.name === 'flatMap' ? elemSummary(rawMapped) : rawMapped;
					return mapped.kind === 'obj'
						? { kind: 'arr', elem: mapped, objElem: mapped }
						: { kind: 'arr', elem: mapped };
				}
				if (callee.property.name === 'filter' || callee.property.name === 'slice' || callee.property.name === 'sort' || callee.property.name === 'toSorted')
					return evalExpr(callee.object, env, depth, start);
				if (callee.property.name === 'trim' || callee.property.name === 'toLowerCase' || callee.property.name === 'toUpperCase' || callee.property.name === 'replace' || callee.property.name === 'replaceAll') {
					let acc = collapse(evalExpr(callee.object, env, depth, start));
					if ((callee.property.name === 'replace' || callee.property.name === 'replaceAll') && args.length >= 2)
						acc = joinTaint(acc, collapse(evalExpr(args[1], env, depth, start)));
					return { kind: 'scalar', taint: acc };
				}
			}
			return CLEAN_VAL;
		}
		default:
			return CLEAN_VAL;
	}
};

/** Builds a same-file environment of `const`/`let` bindings and helper functions from a parsed ESTree program body. */
export const buildScriptEnv = (
	body: unknown,
	isProse: (text: string) => boolean,
	offset = 0,
	includeNested = false
): EvalEnv => {
	const vars = new Map<string, AVal>();
	const funcs = new Map<string, HelperDef>();
	const env: EvalEnv = { vars, funcs, isProse, offset };
	if (!Array.isArray(body)) return env;
	const paramNames = (params: unknown): string[] =>
		Array.isArray(params)
			? params.flatMap((p) =>
					isRecord(p) && p.type === 'Identifier' && typeof p.name === 'string' ? [p.name] : []
				)
			: [];
	const visitDecls = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) visitDecls(item);
			return;
		}
		if (!isRecord(node)) return;
		if (node.type === 'FunctionDeclaration' && isRecord(node.id) && typeof node.id.name === 'string') {
			funcs.set(node.id.name, { params: paramNames(node.params), body: node.body });
		} else if (node.type === 'VariableDeclaration' && Array.isArray(node.declarations)) {
			for (const decl of node.declarations) {
				if (
					isRecord(decl) &&
					isRecord(decl.id) &&
					decl.id.type === 'Identifier' &&
					typeof decl.id.name === 'string' &&
					isRecord(decl.init) &&
					(decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression')
				) {
					funcs.set(decl.id.name, { params: paramNames(decl.init.params), body: decl.init.body });
				}
			}
		}
		if (includeNested) {
			for (const [k, v] of Object.entries(node)) {
				if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
				visitDecls(v);
			}
		}
	};
	// Pass 1: collect helper function declarations and arrow functions
	visitDecls(body);
	// Pass 2: evaluate variable initializers in source order
	const visitInits = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) visitInits(item);
			return;
		}
		if (!isRecord(node)) return;
		if (node.type === 'VariableDeclaration' && Array.isArray(node.declarations)) {
			for (const decl of node.declarations) {
				if (
					!isRecord(decl) ||
					!isRecord(decl.id) ||
					decl.id.type !== 'Identifier' ||
					typeof decl.id.name !== 'string' ||
					decl.init === null ||
					decl.init === undefined
				)
					continue;
				if (
					isRecord(decl.init) &&
					(decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression')
				)
					continue;
				const val = evalExpr(decl.init, env);
				const prev = vars.get(decl.id.name);
				vars.set(decl.id.name, prev === undefined ? val : joinAVal(prev, val));
			}
		}
		if (includeNested) {
			for (const [k, v] of Object.entries(node)) {
				if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
				visitInits(v);
			}
		}
	};
	visitInits(body);
	// Pass 3: join top-level / nested reassignments (`let label = ctx.t('ok'); if (bad) label = 'Failed'`)
	const scanAssigns = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const item of node) scanAssigns(item);
			return;
		}
		if (!isRecord(node)) return;
		if (
			node.type === 'AssignmentExpression' &&
			node.operator === '=' &&
			isRecord(node.left) &&
			node.left.type === 'Identifier' &&
			typeof node.left.name === 'string' &&
			vars.has(node.left.name)
		) {
			const val = evalExpr(node.right, env);
			const prev = vars.get(node.left.name);
			vars.set(node.left.name, prev === undefined ? val : joinAVal(prev, val));
		}
		for (const [k, v] of Object.entries(node)) {
			if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
			scanAssigns(v);
		}
	};
	scanAssigns(body);
	return env;
};

/** Structured display-sink prop paths for `@norbital-ai/ui` & HTML props. */
export const STRUCTURED_DISPLAY_PATHS: Readonly<Record<string, readonly (readonly PathStep[])[]>> = {
	toolbar: [
		[{ kind: 'field', name: 'title' }],
		[{ kind: 'field', name: 'description' }],
		[{ kind: 'field', name: 'actions' }, { kind: 'elem' }, { kind: 'field', name: 'name' }],
		[{ kind: 'field', name: 'actions' }, { kind: 'elem' }, { kind: 'field', name: 'description' }]
	],
	columns: [[{ kind: 'elem' }, { kind: 'field', name: 'label' }]],
	tabs: [[{ kind: 'elem' }, { kind: 'field', name: 'title' }]],
	actions: [
		[{ kind: 'elem' }, { kind: 'field', name: 'name' }],
		[{ kind: 'elem' }, { kind: 'field', name: 'label' }],
		[{ kind: 'elem' }, { kind: 'field', name: 'description' }]
	],
	acts: [[{ kind: 'elem' }, { kind: 'field', name: 'label' }]],
	options: [
		[{ kind: 'elem' }, { kind: 'field', name: 'label' }],
		[{ kind: 'elem' }, { kind: 'field', name: 'description' }]
	]
};
