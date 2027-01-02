// AST-backed static guardrails for formal verification specs (`src/service/**/+verify.tla.ts`,
// `src/service/**/+*.verify.tla.ts`, `src/service/+*.verify.tla.ts`, and platform `*.verify.tla.ts`)
// and pure zero-dep domain services (`+service.ts`, `*.kernel.ts`):
//   1. Rejects unbounded action parameter types (`number`, `string`, `any`, `unknown`).
//   2. Enforces zero runtime package imports (including dynamic `import()` and transitive relative imports);
//      allowlists only `tla-ts`, `tla-ts:io`, `@norbital-ai/fuselage/pure`, and `@norbital-ai/store/values-pure`.
//   3. Enforces sibling service direct-import (`verify/must-import-sibling-service`) and rejects 0-import
//      shadow specs (`verify/shadow-spec`).
//   4. Enforces that the union of sibling specs imports and invokes every exported value function of `./+service.ts`
//      (`verify/unverified-service-export`).
//   5. Rejects constant-only exported invariants (`verify/constant-invariant`) that read zero mutable state variables.
//   6. Enforces determinism (`Date.now`, 0-arg `new Date()`, `Math.random`, `Intl`, `localeCompare`) on pure kernels.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { isServicePath, isVerifySpecPath, type CheckDiagnostic } from '@norbital-ai/host-api';
import {
	dotted,
	isRecord as isAstNode,
	lineOf,
	read as readSyntax,
	walk as walkAst,
	type AstNode as AstRecord
} from '../compiler/check/syntax.ts';

/** Zero-dependency runtime packages allowed inside pure verified services and kernels. */
export const ALLOWED_PURE_PACKAGES: ReadonlySet<string> = new Set([
	'@norbital-ai/fuselage/pure',
	'@norbital-ai/store/values-pure'
]);

const ALLOWED_SPEC_PACKAGES: ReadonlySet<string> = new Set([
	'tla-ts',
	'tla-ts:io',
	...ALLOWED_PURE_PACKAGES
]);

const UNBOUNDED_TS_TYPES: Readonly<Record<string, string>> = {
	TSNumberKeyword: 'number',
	TSStringKeyword: 'string',
	TSAnyKeyword: 'any',
	TSUnknownKeyword: 'unknown'
};

const normalizeRel = (p: string): string => p.replaceAll('\\', '/');

const resolveNormalizedPosix = (fromRel: string, specifier: string): string => {
	const joined = posix.normalize(posix.join(posix.dirname(normalizeRel(fromRel)), specifier));
	if (joined.endsWith('.ts') || joined.endsWith('.mts')) return joined;
	if (joined.endsWith('.js')) return `${joined.slice(0, -3)}.ts`;
	if (joined.endsWith('.mjs')) return `${joined.slice(0, -4)}.mts`;
	return `${joined}.ts`;
};

const paramNameOf = (param: AstRecord): string => {
	if (param['type'] === 'Identifier' && typeof param['name'] === 'string') return param['name'];
	if (param['type'] === 'AssignmentPattern' && isAstNode(param['left']))
		return paramNameOf(param['left']);
	if (param['type'] === 'RestElement' && isAstNode(param['argument']))
		return paramNameOf(param['argument']);
	return 'param';
};

const paramTypeAnnotation = (param: AstRecord): AstRecord | undefined => {
	const target =
		param['type'] === 'AssignmentPattern' && isAstNode(param['left']) ? param['left'] : param;
	const ann = target['typeAnnotation'];
	if (!isAstNode(ann)) return undefined;
	return isAstNode(ann['typeAnnotation']) ? ann['typeAnnotation'] : undefined;
};

const collectUnboundedParams = (
	relPath: string,
	source: string,
	actionName: string,
	params: unknown,
	out: CheckDiagnostic[]
): void => {
	if (!Array.isArray(params)) return;
	for (const raw of params) {
		if (!isAstNode(raw)) continue;
		const typeNode = paramTypeAnnotation(raw);
		if (typeNode === undefined || typeof typeNode['type'] !== 'string') continue;
		const badName = UNBOUNDED_TS_TYPES[typeNode['type']];
		if (badName === undefined) continue;
		const paramName = paramNameOf(raw);
		const start = typeof raw['start'] === 'number' ? raw['start'] : 0;
		const line = lineOf(source, start);
		out.push({
			code: 'verify/unbounded-param',
			path: relPath,
			line,
			message: `${relPath}:${line}: action '${actionName}' parameter '${paramName}' uses unbounded type '${badName}'`,
			help: `Bind '${paramName}' to a finite literal union (e.g. 'Draft' | 'Open' or 0 | 1 | 2) so model checking stays bounded.`
		});
	}
};

export const resolveRelativeTs = (fromAbsPath: string, specifier: string): string | undefined => {
	const baseDir = dirname(fromAbsPath);
	const raw = resolve(baseDir, specifier);
	const candidates = [
		raw,
		raw.replace(/\.js$/, '.ts'),
		raw.replace(/\.mjs$/, '.mts'),
		`${raw}.ts`,
		resolve(raw, 'index.ts')
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
};

export const scanImports = (
	filename: string,
	source: string
): {
	readonly relativeImports: readonly { readonly specifier: string; readonly line: number }[];
	readonly packageImports: readonly { readonly specifier: string; readonly line: number }[];
	readonly dynamicImports: readonly {
		readonly specifier: string | undefined;
		readonly line: number;
	}[];
	readonly program: unknown;
} => {
	const [script] = readSyntax(filename, source).scripts;
	const parsedProgram = script?.program;
	const relativeImports: { specifier: string; line: number }[] = [];
	const packageImports: { specifier: string; line: number }[] = [];
	const dynamicImports: { specifier: string | undefined; line: number }[] = [];

	walkAst(parsedProgram, (node) => {
		const type = node['type'];
		const start = typeof node['start'] === 'number' ? node['start'] : 0;
		if (type === 'ImportDeclaration') {
			if (node['importKind'] === 'type') return;
			const specifiers = node['specifiers'];
			if (
				Array.isArray(specifiers) &&
				specifiers.length > 0 &&
				specifiers.every((s) => isAstNode(s) && s['importKind'] === 'type')
			)
				return;
			const src = node['source'];
			if (!isAstNode(src) || typeof src['value'] !== 'string') return;
			const specifier = src['value'];
			const line = lineOf(source, start);
			if (specifier.startsWith('./') || specifier.startsWith('../')) {
				relativeImports.push({ specifier, line });
			} else {
				packageImports.push({ specifier, line });
			}
			return;
		}
		if (
			(type === 'ExportNamedDeclaration' || type === 'ExportAllDeclaration') &&
			node['exportKind'] !== 'type'
		) {
			const src = node['source'];
			if (!isAstNode(src) || typeof src['value'] !== 'string') return;
			const specifier = src['value'];
			const line = lineOf(source, start);
			if (specifier.startsWith('./') || specifier.startsWith('../')) {
				relativeImports.push({ specifier, line });
			} else {
				packageImports.push({ specifier, line });
			}
			return;
		}
		if (type === 'ImportExpression') {
			const src = node['source'];
			const specifier =
				isAstNode(src) && typeof src['value'] === 'string' ? src['value'] : undefined;
			dynamicImports.push({ specifier, line: lineOf(source, start) });
		}
	});

	return { relativeImports, packageImports, dynamicImports, program: parsedProgram };
};

/** Checks a module's AST for non-deterministic APIs forbidden in pure services/kernels (`Date.now`, 0-arg `new Date()`, `Math.random`, `Intl`, `localeCompare`). */
export function scanNondeterminism(
	relPath: string,
	source: string,
	program: unknown,
	code: string = 'check/service-nondeterministic'
): readonly CheckDiagnostic[] {
	const out: CheckDiagnostic[] = [];
	const push = (node: AstRecord, detail: string) => {
		const start = typeof node['start'] === 'number' ? node['start'] : 0;
		const line = lineOf(source, start);
		out.push({
			code,
			path: relPath,
			line,
			message: `${relPath}:${line}: ${detail} is non-deterministic and forbidden in pure verified services`,
			help: 'Pass timestamps/seeds as explicit parameters and use lexicographic `<` / `>` comparisons instead of locale-sensitive APIs.'
		});
	};
	walkAst(program, (node) => {
		const type = node['type'];
		// Skip type annotations (e.g. `Intl.DateTimeFormatOptions` types are fine; runtime Intl expressions are not)
		if (typeof type === 'string' && (type.startsWith('TS') || type === 'TSTypeAnnotation')) {
			return false;
		}
		if (type === 'MemberExpression') {
			const chain = dotted(node);
			if (chain === 'Date.now' || chain === 'Math.random') {
				push(node, chain);
				return false;
			}
			if (chain !== undefined && (chain === 'Intl' || chain.startsWith('Intl.'))) {
				push(node, chain);
				return false;
			}
			if (
				node['computed'] !== true &&
				isAstNode(node['property']) &&
				node['property']['type'] === 'Identifier' &&
				node['property']['name'] === 'localeCompare'
			) {
				push(node, 'localeCompare');
			}
			return;
		}
		if (type === 'NewExpression') {
			const callee = node['callee'];
			const args = node['arguments'];
			if (
				isAstNode(callee) &&
				callee['type'] === 'Identifier' &&
				callee['name'] === 'Date' &&
				Array.isArray(args) &&
				args.length === 0
			) {
				push(node, 'new Date()');
			}
		}
	});
	return out;
}

/** Validates a pure kernel module (`+service.ts` or `*.kernel.ts`) for transitive zero-dep imports and determinism. */
export function lintPureKernel(
	relPath: string,
	source: string,
	options: {
		readonly absPath?: string | undefined;
		readonly resolveSource?:
			| ((
					fromRel: string,
					specifier: string
			  ) => { readonly path: string; readonly text: string } | undefined)
			| undefined;
		readonly impureCode?: string | undefined;
		readonly nondetCode?: string | undefined;
	} = {}
): readonly CheckDiagnostic[] {
	const impureCode = options.impureCode ?? 'check/service-impure-import';
	const nondetCode = options.nondetCode ?? 'check/service-nondeterministic';
	const errors: CheckDiagnostic[] = [];
	const seen = new Set<string>();

	const visitModule = (
		modPath: string,
		modText: string,
		modAbs: string | undefined,
		isEntry: boolean
	) => {
		const key = modAbs ?? modPath;
		if (seen.has(key)) return;
		seen.add(key);
		const scanned = scanImports(modPath, modText);
		for (const imp of scanned.packageImports) {
			if (ALLOWED_PURE_PACKAGES.has(imp.specifier)) continue;
			errors.push({
				code: impureCode,
				path: relPath,
				line: isEntry ? imp.line : 1,
				message: isEntry
					? `${relPath}:${imp.line}: pure service cannot import runtime package '${imp.specifier}'`
					: `${relPath}: transitively imports runtime package '${imp.specifier}' via ${modPath}:${imp.line}`,
				help: 'Pure services allow only `import type`, `@norbital-ai/fuselage/pure`, `@norbital-ai/store/values-pure`, and pure relative modules.'
			});
		}
		for (const dyn of scanned.dynamicImports) {
			errors.push({
				code: impureCode,
				path: relPath,
				line: isEntry ? dyn.line : 1,
				message: isEntry
					? `${relPath}:${dyn.line}: dynamic import() is not allowed in pure services`
					: `${relPath}: transitively uses dynamic import() via ${modPath}:${dyn.line}`,
				help: 'Remove dynamic import() from pure verified services.'
			});
		}
		for (const diag of scanNondeterminism(modPath, modText, scanned.program, nondetCode)) {
			errors.push(
				isEntry
					? diag
					: {
							...diag,
							path: relPath,
							message: `${relPath}: transitively uses non-deterministic code via ${diag.message}`
						}
			);
		}
		for (const rel of scanned.relativeImports) {
			if (options.resolveSource !== undefined) {
				const resolved = options.resolveSource(modPath, rel.specifier);
				if (resolved !== undefined) visitModule(resolved.path, resolved.text, undefined, false);
			} else if (modAbs !== undefined) {
				const targetAbs = resolveRelativeTs(modAbs, rel.specifier);
				if (targetAbs !== undefined) {
					visitModule(targetAbs, readFileSync(targetAbs, 'utf8'), targetAbs, false);
				}
			}
		}
	};

	visitModule(
		relPath,
		source,
		options.absPath === undefined ? undefined : resolve(options.absPath),
		true
	);
	return errors;
}

const collectConstantInvariantErrors = (
	relPath: string,
	source: string,
	program: unknown,
	out: CheckDiagnostic[]
): void => {
	if (!isAstNode(program) || !Array.isArray(program['body'])) return;

	const mutableStateNames = new Set<string>();
	const helperRefsState = new Map<string, boolean>();
	const topFns = new Map<string, AstRecord>();

	for (const stmt of program['body']) {
		if (!isAstNode(stmt)) continue;
		const decl = stmt['type'] === 'ExportNamedDeclaration' ? stmt['declaration'] : stmt;
		if (!isAstNode(decl)) continue;
		if (
			decl['type'] === 'VariableDeclaration' &&
			decl['kind'] === 'let' &&
			Array.isArray(decl['declarations'])
		) {
			for (const d of decl['declarations']) {
				if (isAstNode(d) && isAstNode(d['id']) && typeof d['id']['name'] === 'string') {
					mutableStateNames.add(d['id']['name']);
				}
			}
		}
		if (
			decl['type'] === 'FunctionDeclaration' &&
			isAstNode(decl['id']) &&
			typeof decl['id']['name'] === 'string'
		) {
			topFns.set(decl['id']['name'], decl);
		} else if (decl['type'] === 'VariableDeclaration' && Array.isArray(decl['declarations'])) {
			for (const d of decl['declarations']) {
				if (
					isAstNode(d) &&
					isAstNode(d['id']) &&
					typeof d['id']['name'] === 'string' &&
					isAstNode(d['init']) &&
					(d['init']['type'] === 'ArrowFunctionExpression' ||
						d['init']['type'] === 'FunctionExpression')
				) {
					topFns.set(d['id']['name'], d['init']);
				}
			}
		}
	}

	if (mutableStateNames.size === 0) return;

	const referencesState = (fnName: string, seen: Set<string>): boolean => {
		const cached = helperRefsState.get(fnName);
		if (cached !== undefined) return cached;
		if (seen.has(fnName)) return false;
		seen.add(fnName);
		const node = topFns.get(fnName);
		if (node === undefined) return false;
		let found = false;
		walkAst(node['body'], (child) => {
			if (found) return false;
			if (child['type'] === 'Identifier' && typeof child['name'] === 'string') {
				if (mutableStateNames.has(child['name'])) {
					found = true;
					return false;
				} else if (topFns.has(child['name']) && referencesState(child['name'], seen)) {
					found = true;
					return false;
				}
			}
		});
		helperRefsState.set(fnName, found);
		return found;
	};

	for (const stmt of program['body']) {
		if (!isAstNode(stmt) || stmt['type'] !== 'ExportNamedDeclaration') continue;
		const decl = stmt['declaration'];
		if (!isAstNode(decl)) continue;
		const candidates: {
			readonly name: string;
			readonly params: unknown;
			readonly start: number;
		}[] = [];
		if (
			decl['type'] === 'FunctionDeclaration' &&
			isAstNode(decl['id']) &&
			typeof decl['id']['name'] === 'string'
		) {
			candidates.push({
				name: decl['id']['name'],
				params: decl['params'],
				start: typeof decl['start'] === 'number' ? decl['start'] : 0
			});
		} else if (decl['type'] === 'VariableDeclaration' && Array.isArray(decl['declarations'])) {
			for (const d of decl['declarations']) {
				if (
					isAstNode(d) &&
					isAstNode(d['id']) &&
					typeof d['id']['name'] === 'string' &&
					isAstNode(d['init']) &&
					(d['init']['type'] === 'ArrowFunctionExpression' ||
						d['init']['type'] === 'FunctionExpression')
				) {
					candidates.push({
						name: d['id']['name'],
						params: d['init']['params'],
						start: typeof decl['start'] === 'number' ? decl['start'] : 0
					});
				}
			}
		}
		for (const item of candidates) {
			if (Array.isArray(item.params) && item.params.length === 0) {
				if (!referencesState(item.name, new Set())) {
					const line = lineOf(source, item.start);
					out.push({
						code: 'verify/constant-invariant',
						path: relPath,
						line,
						message: `${relPath}:${line}: invariant '${item.name}' references no state variable and re-runs the same constant check in every state`,
						help: "Tie the invariant to the spec's mutable state variables so TLC checks it over real reachable transitions."
					});
				}
			}
		}
	}
};

/** Options for `lintVerifySpec`. */
export type LintVerifySpecOptions = Readonly<{
	/** Absolute path of the spec file to enable transitive zero-dep import checking over relative imports. */
	readonly absPath?: string | undefined;
	/** Permit specs with no relative workspace imports (for standalone unit tests of the verifier itself). */
	readonly allowShadow?: boolean | undefined;
}>;

/** Lint a verification spec via AST before invoking the model checker so Norbius gets instant, actionable feedback. */
export function lintVerifySpec(
	relPath: string,
	source: string,
	options: LintVerifySpecOptions = {}
): readonly CheckDiagnostic[] {
	const normalizedRel = normalizeRel(relPath);
	const errors: CheckDiagnostic[] = [];
	const { relativeImports, packageImports, dynamicImports, program } = scanImports(
		normalizedRel,
		source
	);

	// 1. Disallow unbounded primitive parameter types on exported actions
	if (isAstNode(program) && Array.isArray(program['body'])) {
		for (const stmt of program['body']) {
			if (!isAstNode(stmt) || stmt['type'] !== 'ExportNamedDeclaration') continue;
			const decl = stmt['declaration'];
			if (!isAstNode(decl)) continue;
			if (decl['type'] === 'FunctionDeclaration') {
				const id = decl['id'];
				const name = isAstNode(id) && typeof id['name'] === 'string' ? id['name'] : 'action';
				collectUnboundedParams(normalizedRel, source, name, decl['params'], errors);
			} else if (decl['type'] === 'VariableDeclaration' && Array.isArray(decl['declarations'])) {
				for (const item of decl['declarations']) {
					if (!isAstNode(item)) continue;
					const init = item['init'];
					if (
						!isAstNode(init) ||
						(init['type'] !== 'ArrowFunctionExpression' && init['type'] !== 'FunctionExpression')
					)
						continue;
					const id = item['id'];
					const name = isAstNode(id) && typeof id['name'] === 'string' ? id['name'] : 'action';
					collectUnboundedParams(normalizedRel, source, name, init['params'], errors);
				}
			}
		}
	}

	// 2. Disallow runtime package imports (except allowlisted zero-dep subpaths) & dynamic import()
	for (const imp of packageImports) {
		if (ALLOWED_SPEC_PACKAGES.has(imp.specifier)) continue;
		errors.push({
			code: 'verify/impure-runtime-import',
			path: normalizedRel,
			line: imp.line,
			message: `${normalizedRel}:${imp.line}: runtime import of package '${imp.specifier}' is not allowed in formal verification specs`,
			help: `Use \`import type { ... } from '${imp.specifier}'\` for types, \`@norbital-ai/fuselage/pure\` for pure values/math/CAS, and keep verifiable domain logic in pure zero-runtime-dep \`src/service/<domain>/+service.ts\` modules.`
		});
	}
	for (const dyn of dynamicImports) {
		errors.push({
			code: 'verify/impure-runtime-import',
			path: normalizedRel,
			line: dyn.line,
			message: `${normalizedRel}:${dyn.line}: dynamic import(${dyn.specifier === undefined ? '' : `'${dyn.specifier}'`}) is not allowed in formal verification specs`,
			help: 'Use static relative imports of pure zero-runtime-dep service modules or `@norbital-ai/fuselage/pure`.'
		});
	}

	// 3. Enforce sibling service direct-import on colocated verify specs, or direct-import coverage otherwise
	if (options.allowShadow !== true) {
		if (isVerifySpecPath(normalizedRel)) {
			const dir = posix.dirname(normalizedRel);
			const resolvedTargets = relativeImports.map((imp) =>
				resolveNormalizedPosix(normalizedRel, imp.specifier)
			);
			if (dir === 'src/service') {
				if (!resolvedTargets.some((target) => isServicePath(target))) {
					errors.push({
						code: 'verify/must-import-sibling-service',
						path: normalizedRel,
						line: 1,
						message: `${normalizedRel}: cross-service verification spec must directly import at least one src/service/<domain>/+service.ts module`,
						help: "Import real production service functions (e.g. `import { ... } from './<domain>/+service.ts'`) so TLC verifies production logic."
					});
				}
			} else {
				const siblingService = `${dir}/+service.ts`;
				if (!resolvedTargets.includes(siblingService)) {
					errors.push({
						code: 'verify/must-import-sibling-service',
						path: normalizedRel,
						line: 1,
						message: `${normalizedRel}: verification spec must directly import its sibling service './+service.ts'`,
						help: "Add `import { ... } from './+service.ts'` and invoke the sibling service's exported functions in actions and invariants."
					});
				}
			}
		} else if (relativeImports.length === 0) {
			errors.push({
				code: 'verify/shadow-spec',
				path: normalizedRel,
				line: 1,
				message: `${normalizedRel}: spec imports no production kernel; shadow models can drift from production code`,
				help: "Import pure zero-runtime-dep service/kernel functions directly (e.g. `import { ... } from './+service.ts'` or `./<domain>.kernel.ts`) so the model checker verifies real production logic."
			});
		}
	}

	// 4. Reject constant-only exported invariants (hard error)
	collectConstantInvariantErrors(normalizedRel, source, program, errors);

	// 5. Transitive purity check over all relative imports when absPath is available
	if (options.absPath !== undefined) {
		const visited = new Set<string>([resolve(options.absPath)]);
		const queue: string[] = [];
		for (const rel of relativeImports) {
			const target = resolveRelativeTs(options.absPath, rel.specifier);
			if (target !== undefined && !visited.has(target)) {
				visited.add(target);
				queue.push(target);
			}
		}
		while (queue.length > 0) {
			const nextAbs = queue.shift();
			if (nextAbs === undefined) continue;
			const text = readFileSync(nextAbs, 'utf8');
			const scanned = scanImports(nextAbs, text);
			for (const imp of scanned.packageImports) {
				if (ALLOWED_SPEC_PACKAGES.has(imp.specifier)) continue;
				errors.push({
					code: 'verify/impure-runtime-import',
					path: normalizedRel,
					line: imp.line,
					message: `${normalizedRel}: transitively imports impure runtime package '${imp.specifier}' via ${nextAbs}:${imp.line}`,
					help: `Extract pure logic into a zero-dep service importing only \`@norbital-ai/fuselage/pure\` or \`import type\`, keeping \`${imp.specifier}\` inside the thin Effect/Fuselage shell.`
				});
			}
			for (const dyn of scanned.dynamicImports) {
				errors.push({
					code: 'verify/impure-runtime-import',
					path: normalizedRel,
					line: dyn.line,
					message: `${normalizedRel}: transitively uses dynamic import() via ${nextAbs}:${dyn.line}`,
					help: 'Remove dynamic import() from verifiable pure services.'
				});
			}
			for (const rel of scanned.relativeImports) {
				const target = resolveRelativeTs(nextAbs, rel.specifier);
				if (target !== undefined && !visited.has(target)) {
					visited.add(target);
					queue.push(target);
				}
			}
		}
	}

	return errors;
}

/** The functions a module exports by name, each with its line. */
export const exportedFunctionNames = (
	filename: string,
	source: string
): readonly { readonly name: string; readonly line: number }[] => {
	const [script] = readSyntax(filename, source).scripts;
	const program: unknown = script?.program;
	if (!isAstNode(program) || !Array.isArray(program['body'])) return [];

	const localFns = new Set<string>();
	for (const stmt of program['body']) {
		if (!isAstNode(stmt)) continue;
		const decl = stmt['type'] === 'ExportNamedDeclaration' ? stmt['declaration'] : stmt;
		if (!isAstNode(decl)) continue;
		if (
			decl['type'] === 'FunctionDeclaration' &&
			isAstNode(decl['id']) &&
			typeof decl['id']['name'] === 'string'
		) {
			localFns.add(decl['id']['name']);
		} else if (decl['type'] === 'VariableDeclaration' && Array.isArray(decl['declarations'])) {
			for (const d of decl['declarations']) {
				if (
					isAstNode(d) &&
					isAstNode(d['id']) &&
					typeof d['id']['name'] === 'string' &&
					isAstNode(d['init']) &&
					(d['init']['type'] === 'ArrowFunctionExpression' ||
						d['init']['type'] === 'FunctionExpression')
				) {
					localFns.add(d['id']['name']);
				}
			}
		}
	}

	const exported = new Map<string, number>();
	for (const stmt of program['body']) {
		if (!isAstNode(stmt) || stmt['type'] !== 'ExportNamedDeclaration') continue;
		if (stmt['exportKind'] === 'type') continue;
		const decl = stmt['declaration'];
		if (isAstNode(decl)) {
			if (
				decl['type'] === 'FunctionDeclaration' &&
				isAstNode(decl['id']) &&
				typeof decl['id']['name'] === 'string'
			) {
				const start = typeof decl['start'] === 'number' ? decl['start'] : 0;
				exported.set(decl['id']['name'], lineOf(source, start));
			} else if (decl['type'] === 'VariableDeclaration' && Array.isArray(decl['declarations'])) {
				for (const d of decl['declarations']) {
					if (
						isAstNode(d) &&
						isAstNode(d['id']) &&
						typeof d['id']['name'] === 'string' &&
						isAstNode(d['init']) &&
						(d['init']['type'] === 'ArrowFunctionExpression' ||
							d['init']['type'] === 'FunctionExpression')
					) {
						const start = typeof d['start'] === 'number' ? d['start'] : 0;
						exported.set(d['id']['name'], lineOf(source, start));
					}
				}
			}
		} else if (stmt['source'] === null && Array.isArray(stmt['specifiers'])) {
			for (const spec of stmt['specifiers']) {
				if (!isAstNode(spec) || spec['exportKind'] === 'type') continue;
				const local = spec['local'];
				const ext = spec['exported'];
				const localName =
					isAstNode(local) && typeof local['name'] === 'string' ? local['name'] : undefined;
				const extName =
					isAstNode(ext) && typeof ext['name'] === 'string'
						? ext['name']
						: isAstNode(ext) && ext['type'] === 'Literal' && typeof ext['value'] === 'string'
							? ext['value']
							: undefined;
				if (localName !== undefined && extName !== undefined && localFns.has(localName)) {
					const start = typeof spec['start'] === 'number' ? spec['start'] : 0;
					exported.set(extName, lineOf(source, start));
				}
			}
		}
	}
	return [...exported.entries()].map(([name, line]) => ({ name, line }));
};

/**
 * Verifies that the union of sibling verification specs imports and invokes every exported value function of
 * `./+service.ts` (`verify/unverified-service-export`).
 */
export function lintServiceVerifyCoverage(
	serviceRelPath: string,
	serviceSource: string,
	siblingSpecs: readonly { readonly relPath: string; readonly source: string }[]
): readonly CheckDiagnostic[] {
	const normalizedService = normalizeRel(serviceRelPath);
	const exports = exportedFunctionNames(normalizedService, serviceSource);
	if (exports.length === 0) return [];

	const invoked = new Set<string>();
	for (const spec of siblingSpecs) {
		const normalizedSpec = normalizeRel(spec.relPath);
		const [script] = readSyntax(normalizedSpec, spec.source).scripts;
		const program: unknown = script?.program;
		if (!isAstNode(program) || !Array.isArray(program['body'])) continue;

		const namedImports = new Map<string, string>(); // local -> exported
		const namespaceImports = new Set<string>();

		for (const stmt of program['body']) {
			if (!isAstNode(stmt) || stmt['type'] !== 'ImportDeclaration' || stmt['importKind'] === 'type')
				continue;
			const src = stmt['source'];
			if (!isAstNode(src) || typeof src['value'] !== 'string') continue;
			const specifier = src['value'];
			if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
			if (resolveNormalizedPosix(normalizedSpec, specifier) !== normalizedService) continue;
			const specifiers = stmt['specifiers'];
			if (!Array.isArray(specifiers)) continue;
			for (const s of specifiers) {
				if (!isAstNode(s) || s['importKind'] === 'type') continue;
				const local = s['local'];
				const localName =
					isAstNode(local) && typeof local['name'] === 'string' ? local['name'] : undefined;
				if (localName === undefined) continue;
				if (s['type'] === 'ImportNamespaceSpecifier') {
					namespaceImports.add(localName);
				} else if (s['type'] === 'ImportSpecifier') {
					const imported = s['imported'];
					const importedName =
						isAstNode(imported) && typeof imported['name'] === 'string'
							? imported['name']
							: isAstNode(imported) &&
								  imported['type'] === 'Literal' &&
								  typeof imported['value'] === 'string'
								? imported['value']
								: undefined;
					if (importedName !== undefined) namedImports.set(localName, importedName);
				}
			}
		}

		if (namedImports.size === 0 && namespaceImports.size === 0) continue;

		const markRef = (node: unknown): void => {
			if (!isAstNode(node)) return;
			if (node['type'] === 'Identifier' && typeof node['name'] === 'string') {
				const target = namedImports.get(node['name']);
				if (target !== undefined) invoked.add(target);
				return;
			}
			if (
				node['type'] === 'MemberExpression' &&
				node['computed'] !== true &&
				isAstNode(node['object']) &&
				node['object']['type'] === 'Identifier' &&
				typeof node['object']['name'] === 'string' &&
				namespaceImports.has(node['object']['name']) &&
				isAstNode(node['property']) &&
				node['property']['type'] === 'Identifier' &&
				typeof node['property']['name'] === 'string'
			) {
				invoked.add(node['property']['name']);
			}
		};

		walkAst(program, (node) => {
			if (node['type'] === 'ImportDeclaration') return false;
			if (node['type'] === 'UnaryExpression' && node['operator'] === 'void') return false;
			if (node['type'] === 'CallExpression') {
				markRef(node['callee']);
				if (Array.isArray(node['arguments'])) {
					for (const arg of node['arguments']) markRef(arg);
				}
			}
		});
	}

	const errors: CheckDiagnostic[] = [];
	for (const fn of exports) {
		if (!invoked.has(fn.name)) {
			errors.push({
				code: 'verify/unverified-service-export',
				path: normalizedService,
				line: fn.line,
				message: `${normalizedService}:${fn.line}: exported service function '${fn.name}' is not imported and invoked by any sibling verification spec`,
				help: `Import and exercise '${fn.name}' in a sibling +verify.tla.ts or +<name>.verify.tla.ts spec, or remove 'export' if it is an internal helper.`
			});
		}
	}
	return errors;
}
