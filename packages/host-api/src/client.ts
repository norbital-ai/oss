// A release's pages as every host serves them: the artifact's client build, its own `assets/**` at `/assets/*`, then
// the document. The document's `content-security-policy` is the release's own answer (`HostApi.frame_policy`); a host
// adds it and its own wrapping (a base path, a bundle digest).
import { Effect, FileSystem, Path, Result } from 'effect';

/** Fuselage's own routes: never a client file. */
const FUSELAGE = '/__fuselage';

/** The content type of each file kind a client build and a workspace's assets carry; anything else is `application/octet-stream`. */
export const MIME: { readonly [ext: string]: string } = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.css': 'text/css',
	'.json': 'application/json',
	'.map': 'application/json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.avif': 'image/avif',
	'.webp': 'image/webp',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.wasm': 'application/wasm',
	'.onnx': 'application/octet-stream',
	'.mp3': 'audio/mpeg',
	'.txt': 'text/plain; charset=utf-8',
	'.webmanifest': 'application/manifest+json'
};

/** What a host answers at a path of a workspace's pages: the file to send and its headers. */
export type ClientPage = {
	readonly file: string;
	readonly document: boolean;
	readonly headers: { readonly [name: string]: string };
};

const decoded = (path: string): string | undefined =>
	Result.getOrUndefined(Result.try(() => decodeURIComponent(path)));
/**
 * Whether a file, or a folder on the way to it, is named with a leading dot. Tools keep settings and keys there (`.env`,
 * `.npmrc`, `.git/config`) and no page asks for one: none is served, and a build copies none of `assets/`.
 */
const hidden = (path: string): boolean => /(?:^|\/)\./.test(path);

/**
 * The file at the request `path` under `root`, never outside it: the joined path is normalized, so a `..` that leaves
 * `root` shows in its prefix. A path that does not decode, or holds a backslash, a NUL or a trailing `/`, names none.
 */
const under = Effect.fn('HostApi.clientPath')(function* (root: string, path: string) {
	const rel = decoded(path);
	const { join, sep } = yield* Path.Path;
	const file =
		rel === undefined || /[\\\0]/.test(rel) || rel.endsWith('/') ? undefined : join(root, rel);
	if (file === undefined || !file.startsWith(`${root}${sep}`)) return undefined;
	const fs = yield* FileSystem.FileSystem;
	if (!(yield* fs.exists(file)) || (yield* fs.stat(file)).type !== 'File') return undefined;
	const realRoot = yield* fs.realPath(root);
	const realFile = yield* fs.realPath(file);
	if (!realFile.startsWith(`${realRoot}${sep}`)) return undefined;
	const canonicalRel = realFile.slice(realRoot.length + sep.length).replaceAll(sep, '/');
	return hidden(canonicalRel) ? undefined : file;
});
/**
 * `path` of the pages of the artifact at `dir`: a file of its client build, else (under `/assets/`) of its workspace
 * assets, else the document; `undefined`, a host's 404, when the artifact carries no client pages and for any name with a
 * leading dot, there or not. `/assets/*` is cached for good; everything else, the document first, revalidates.
 */
export const client_page = Effect.fn('HostApi.client_page')(function* (dir: string, path: string) {
	if (path === FUSELAGE || path.startsWith(`${FUSELAGE}/`)) return undefined;
	if (hidden(decoded(path) ?? '')) return undefined;
	const fs = yield* FileSystem.FileSystem;
	const { extname, join } = yield* Path.Path;
	const client = join(dir, 'client'),
		index = join(client, 'index.html');
	const assets = path.startsWith('/assets/');
	const file =
		(yield* under(client, path)) ??
		(assets ? yield* under(join(dir, 'assets'), path.slice('/assets'.length)) : undefined);
	if (file !== undefined && file !== index) {
		const page: ClientPage = {
			file,
			document: false,
			headers: {
				'content-type': MIME[extname(file)] ?? 'application/octet-stream',
				'cache-control': assets ? 'public, max-age=31536000, immutable' : 'no-cache'
			}
		};
		return page;
	}
	if (yield* fs.exists(index)) {
		const page: ClientPage = {
			file: index,
			document: true,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-cache'
			}
		};
		return page;
	}
	return undefined;
});
