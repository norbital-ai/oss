// Node's resolution over a file run's tree ("Running a file"): extensions, `index` files,
// `package.json` `exports`, `module` and `main`, and the tree's own `node_modules`, inside `/app` only. It runs in the
// bundler process beside rolldown, over the bytes the kernel sent: nothing on disk is consulted, so a link, a host path
// or a path out of the tree never resolves. Self-contained: the confined process may read nothing but its own code.
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';

/** The tree's mount: every id the bundler sees is a path under it. */
export const APP = '/app';
/** The built-ins a run provides (the guest's virtual Node); every other one fails by name. */
export const BUILTINS: ReadonlySet<string> = new Set([
	'fs',
	'fs/promises',
	'path',
	'buffer',
	'process',
	'util'
]);

export type Resolved =
	{ readonly builtin: string } | { readonly path: string } | { readonly error: string };
type Mode = 'import' | 'require';
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
// package manifests and rolldown's errors arrive as anything: the bundler process's guards (it loads no Effect)
export const array = (value: unknown): value is readonly unknown[] => Array.isArray(value);
export const record = (value: unknown): value is { readonly [key: string]: unknown } =>
	typeof value === 'object' && value !== null && !array(value);

/** `exports`' target for `mode`: a string, the first of an array that has one, or the first matching condition. */
const target = (value: unknown, mode: Mode): string | undefined => {
	if (typeof value === 'string') return value;
	if (array(value)) {
		for (const each of value) {
			const found = target(each, mode);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	if (!record(value)) return undefined;
	for (const condition of [mode, 'node', 'default'])
		if (condition in value) {
			const found = target(value[condition], mode);
			if (found !== undefined) return found;
		}
	return undefined;
};

/** A resolver over `files` (mount path → bytes): `(specifier, importer, mode)` → a built-in, a path, or why not. */
export function resolver(files: ReadonlyMap<string, Uint8Array>) {
	const has = (p: string) => files.has(p);
	const extensions = ['.js', '.mjs', '.cjs', '.json', '.ts'];
	const asFile = (p: string) =>
		[p, ...extensions.map((ext) => p + ext), p + '.node'].find(has);
	const asIndex = (p: string) => extensions.map((ext) => p + '/index' + ext).find(has);
	type ManifestResult =
		| { readonly kind: 'ok'; readonly json: { readonly [key: string]: unknown } }
		| { readonly kind: 'missing' }
		| { readonly kind: 'error'; readonly message: string };
	const manifest = (dir: string): ManifestResult => {
		const path = `${dir}/package.json`;
		const bytes = files.get(path);
		if (bytes === undefined) return { kind: 'missing' };
		try {
			const parsed: unknown = JSON.parse(decode(bytes));
			return record(parsed)
				? { kind: 'ok', json: parsed }
				: { kind: 'error', message: `Invalid package.json at '${path}': expected a JSON object` };
		} catch (cause) {
			return {
				kind: 'error',
				message: `Invalid package.json at '${path}': ${cause instanceof Error ? cause.message : String(cause)}`
			};
		}
	};
	const at = (dir: string, entry: string) =>
		asFile(posix.join(dir, entry)) ?? asIndex(posix.join(dir, entry));
	/** A package's `sub` path (`''` for its root): `exports` first, then `module` (for import) and `main`. */
	const asPackage = (
		dir: string,
		sub: string,
		mode: Mode
	): string | { readonly error: string } | undefined => {
		const found = manifest(dir);
		if (found.kind === 'error') return { error: found.message };
		const json = found.kind === 'ok' ? found.json : undefined;
		const exports = json?.['exports'];
		if (exports !== undefined && exports !== null) {
			const keyed = record(exports) && Object.keys(exports).some((k) => k.startsWith('.'));
			const entry = keyed
				? target(exports[sub === '' ? '.' : `./${sub}`], mode)
				: sub === ''
					? target(exports, mode)
					: undefined;
			if (entry !== undefined) return at(dir, entry);
			if (keyed || sub === '') return undefined;
		}
		if (sub !== '')
			return asFile(posix.join(dir, sub)) ?? asPackage(posix.join(dir, sub), '', mode);
		const main =
			(mode === 'import' && typeof json?.['module'] === 'string' ? json['module'] : undefined) ??
			(typeof json?.['main'] === 'string' ? json['main'] : undefined);
		return (main === undefined ? undefined : at(dir, main)) ?? asIndex(dir);
	};
	return (specifier: string, importer: string, mode: Mode): Resolved => {
		const name = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
		if (BUILTINS.has(name)) return { builtin: name };
		if (specifier.startsWith('node:') || isBuiltin(name))
			return { error: `'${specifier}' is not available in run_js` };
		let path: string | { readonly error: string } | undefined;
		if (/^\.{0,2}\//.test(specifier)) {
			const resolved = posix.resolve(posix.dirname(importer), specifier);
			if (resolved !== APP && !resolved.startsWith(`${APP}/`))
				return { error: `'${specifier}' is outside the file's tree` };
			path = asFile(resolved) ?? asPackage(resolved, '', mode);
		} else {
			const parts = specifier.split('/'),
				scoped = specifier.startsWith('@'),
				pkg = parts.slice(0, scoped ? 2 : 1).join('/'),
				sub = parts.slice(scoped ? 2 : 1).join('/');
			for (let dir = posix.dirname(importer); ; dir = posix.dirname(dir)) {
				const base = `${dir}/node_modules/${pkg}`;
				if (has(`${base}/package.json`)) {
					path = asPackage(base, sub, mode);
					break;
				}
				if (dir === APP || dir === '/') break;
			}
		}
		if (path === undefined) return { error: `Cannot find module '${specifier}'` };
		if (typeof path === 'object') return path;
		if (path.endsWith('.node'))
			return { error: `'${specifier}' is a native addon; not available in run_js` };
		return { path };
	};
}
