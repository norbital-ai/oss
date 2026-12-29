/// <reference types="node" />
// Guest module rewriter (`rolldown/utils` `parseSync`) plus re-exports of the zero-parser guest membrane (`guest-membrane.ts`).
// Build tools (`fuselage build`) and ad-hoc `run_js` runners import from here; compiled guest workers import
// `@norbital-ai/host-api/node/guest-membrane` directly so `rolldown` never loads on compiled workspace invocations.
import type vm from 'node:vm';
import { parseSync } from 'rolldown/utils';
import { compile_guest_script } from './guest-membrane.ts';

export * from './guest-membrane.ts';

type Statement = ReturnType<typeof parseSync>['program']['body'][number];
/** An `import` statement of the parsed guest module, as `module_script` hands it to its `imports` rewriter. */
export type ImportDeclaration = Extract<Statement, { type: 'ImportDeclaration' }>;
type ExportName = Extract<
	Statement,
	{ type: 'ExportNamedDeclaration' }
>['specifiers'][number]['local'];
const nameOf = (name: ExportName) => (name.type === 'Literal' ? name.value : name.name);

const findDynamicImport = (root: unknown): number | undefined => {
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (node === null || typeof node !== 'object') continue;
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) stack.push(node[i]);
			continue;
		}
		if ('type' in node && node.type === 'ImportExpression') {
			return 'start' in node && typeof node.start === 'number' ? node.start : 0;
		}
		for (const value of Object.values(node)) {
			if (value !== null && typeof value === 'object') stack.push(value);
		}
	}
	return undefined;
};

/**
 * `guest.mjs` as a classic script whose completion value is its namespace, for a runner that evaluates scripts only.
 * An import becomes `imports`' statement, `import.meta` an empty object; exports stay live bindings. Replacements keep
 * their spans' columns, and the wrapper is a line of its own (`lineOffset: -1`).
 */
export const module_script = (
	source: string,
	imports: (node: ImportDeclaration) => string
): string => {
	const { program, module, errors } = parseSync('guest.mjs', source);
	const error = errors[0];
	if (error !== undefined) {
		// V8's shape, which a script's failure maps back to the author's line (`run_js`): the token named, the position last
		const start = error.labels[0]?.start ?? 0;
		const before = source.slice(0, start);
		const line = before.split('\n').length;
		const column = start - before.lastIndexOf('\n');
		const token = source.slice(start, error.labels[0]?.end ?? start);
		const named = error.message === 'Unexpected token' && token !== '' ? ` '${token}'` : '';
		throw new SyntaxError(`${error.message}${named} [guest.mjs:${line}:${column}]`);
	}
	const dynamicStart = findDynamicImport(program);
	if (dynamicStart !== undefined) {
		const before = source.slice(0, dynamicStart);
		const line = before.split('\n').length;
		const column = dynamicStart - before.lastIndexOf('\n');
		throw new SyntaxError(
			`guest.mjs is one module; dynamic import() is not allowed [guest.mjs:${line}:${column}]`
		);
	}
	const edits: [start: number, end: number, text: string][] = [],
		exported: [name: string, local: string][] = [];
	for (const node of program.body)
		if (node.type === 'ImportDeclaration') edits.push([node.start, node.end, imports(node)]);
		else if (node.type === 'ExportAllDeclaration')
			throw new SyntaxError('guest.mjs is one module; it re-exports another');
		else if (node.type === 'ExportDefaultDeclaration') {
			const d = node.declaration;
			if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id !== null) {
				edits.push([node.start, d.start, '']);
				exported.push(['default', d.id.name]);
			} else {
				edits.push([node.start, d.start, 'var __fuselage_default='], [node.end, node.end, ';']);
				exported.push(['default', '__fuselage_default']);
			}
		} else if (node.type === 'ExportNamedDeclaration') {
			if (node.source !== null)
				throw new SyntaxError('guest.mjs is one module; it re-exports another');
			const d = node.declaration;
			if (d === null) {
				edits.push([node.start, node.end, '']);
				for (const s of node.specifiers) exported.push([nameOf(s.exported), nameOf(s.local)]);
				continue;
			}
			edits.push([node.start, d.start, '']);
			if (d.type === 'VariableDeclaration')
				for (const { id } of d.declarations) {
					if (id.type !== 'Identifier')
						throw new SyntaxError('guest.mjs exports a destructured binding');
					exported.push([id.name, id.name]);
				}
			else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id !== null)
				exported.push([d.id.name, d.id.name]);
		}
	for (const meta of module.importMetas) edits.push([meta.start, meta.end, '({})']);
	let body = source;
	for (const [start, end, text] of edits.sort(([a], [b]) => b - a)) {
		const blank = source.slice(start, end).replace(/[^\n]/g, ' ');
		body = body.slice(0, start) + text + blank.slice(text.length) + body.slice(end);
	}
	const namespace = exported
		.map(([name, local]) => `get ${JSON.stringify(name)}() { return ${local}; }`)
		.join(', ');
	return `(function () { 'use strict';\n${body}\nreturn Object.freeze({ __proto__: null, ${namespace} });\n})()`;
};

const refuseImport = (node: ImportDeclaration): string => {
	throw new Error(`guest.mjs is one module; it imports '${node.source.value}'`);
};

/** Lowers a standalone compiled guest module (`guest.mjs` or `server/<route>.mjs`) into a classic script at build time. */
export const lower_guest_module = (source: string): string => module_script(source, refuseImport);

/** Compiles a guest module (`guest.mjs`) into a classic script with dynamic-import refusal. */
export const compile_module_script = (
	source: string,
	onImport: (node: ImportDeclaration) => string
): vm.Script => compile_guest_script('guest.mjs', module_script(source, onImport));
