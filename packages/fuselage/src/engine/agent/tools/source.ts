import { isJsonObject } from '@norbital-ai/store';
import { Effect } from 'effect';
import {
	Port,
	type PortFailure,
	type SearchAnswer,
	type WorkspacePort
} from '@norbital-ai/host-api';
import { FuselageError } from '../../../protocol/errors.ts';
import { readsAny } from '../../access/authority.ts';
import type { ToolAnswer } from '../ai.ts';
import { sourceLines } from '../ingest.ts';
import { given } from '../json.ts';
import { globSource, grepSource, listSource, readSource } from './definitions.ts';
import {
	directoryPage,
	err,
	filePage,
	globRegExp,
	grepAnswer,
	type Handling,
	type InputOf,
	ok,
	outsideSource,
	sourcePath,
	sourceTree,
	truncatedNote
} from './helpers.ts';
import { HIT_CHARS, type AddTool, type ToolContext } from './types.ts';

/** What the build writes under `migrations/`: never searched. */
const GENERATED = /^migrations\/(?:snapshot|migrations\.lock|physical)\.json$/;
/** The hits, or files, a search answers when the call gives no limit. */
const MOST = 100;

export function visibleSource(
	x: Pick<ToolContext, 'authority' | 'draft' | 'workspace'>
): WorkspacePort | undefined {
	const a = x.authority;
	const ws = x.draft ?? x.workspace;
	if (ws === undefined) return undefined;
	const unseen = (path: string) => {
		if (!a.admin && path.startsWith('src/access_control/')) return true;
		const model = /^src\/data\/model\/([^/]+)\//.exec(path)?.[1];
		return model !== undefined && !readsAny(a, model);
	};
	return {
		files: () => ws.files().then((files) => files.filter((f) => !unseen(f))),
		read: (path) => (unseen(path) ? Promise.resolve(null) : ws.read(path))
	};
}

/** The source as a call reads it: its files, and one file's text. */
type Tree = {
	readonly files: Effect.Effect<readonly string[], PortFailure>;
	readonly read: (path: string) => Effect.Effect<string | null, PortFailure>;
};

const treeOf = (source: WorkspacePort): Tree => ({
	files: Port.attempt('workspace.files', () => source.files()),
	read: (path) => Port.attempt('workspace.read', () => source.read(path))
});

function* readPath(tree: Tree, i: InputOf<typeof readSource>): Handling {
	const path = sourcePath(i.path),
		files = yield* tree.files;
	if (files.includes(path)) {
		const text = yield* tree.read(path);
		return text === null
			? err(`File not found: ${i.path}`)
			: ok(filePage(path, text, i.offset, i.limit));
	}
	const within = nearest(files, path);
	if (within === path) return ok(directoryPage(path, files, i.offset, i.limit));
	return err(
		outsideSource(i.path, path) ??
			`File not found: ${i.path}. The nearest folder there is:\n${directoryPage(within, files, 1, MOST)}`
	);
}

const isWithin = (file: string, path: string) =>
	path === '' || file === path || file.startsWith(`${path}/`);
/** A path as asked where there is something at it, else the nearest folder above it that there is. */
const nearest = (files: readonly string[], asked: string) => {
	let within = asked;
	while (within !== '' && !files.some((file) => isWithin(file, within)))
		within = within.slice(0, Math.max(0, within.lastIndexOf('/')));
	return within;
};

/** The files searched under a path, which is one of them or a folder. */
const searched = (tree: Tree, within: string) =>
	Effect.map(tree.files, (files) =>
		files.filter((file) => isWithin(file, within) && !GENERATED.test(file) && file !== 'bun.lock')
	);
/** Where a search looks: the path asked for, or the nearest folder there is above one that does not exist, which its answer says. */
const searchedIn = (tree: Tree, asked: string) =>
	Effect.map(tree.files, (files) => {
		const within = nearest(files, asked);
		const note = `${asked} does not exist: searched ${within === '' ? 'the whole source' : within}.`;
		const said = (answer: ToolAnswer): ToolAnswer => {
			if (within === asked || !('result' in answer)) return answer;
			if (typeof answer.result === 'string') return ok(`${note}\n${answer.result}`);
			return isJsonObject(answer.result) && !('error' in answer.result)
				? ok({ note, ...answer.result })
				: answer;
		};
		return { within, said };
	});

type GrepInput = InputOf<typeof grepSource>;

/** Whether a line holds the pattern: literal text, else a regular expression. */
const matcherOf = ({ pattern, literal, caseSensitive = true }: GrepInput) => {
	if (literal === true) {
		const folded = (text: string) => (caseSensitive ? text : text.toLowerCase()),
			wanted = folded(pattern);
		return Effect.succeed((line: string) => folded(line).includes(wanted));
	}
	return Effect.try({
		try: () => {
			// without its flag `\p{…}` is a letter, and finds nothing
			const unicode = /\\p\{/i.test(pattern) ? 'u' : '';
			const regex = new RegExp(pattern, `${caseSensitive ? '' : 'i'}${unicode}`);
			return (line: string) => regex.test(line);
		},
		catch: (cause) =>
			FuselageError.make(
				'invalid_input',
				'decode',
				`Invalid regex pattern: ${cause instanceof Error ? cause.message : String(cause)}`
			)
	});
};

const excerpt = (line: string) =>
	line.length <= HIT_CHARS
		? line
		: `${line.slice(0, HIT_CHARS)}… [the first ${HIT_CHARS} of ${line.length} characters; workspace_read reads the line]`;

/** The tool's own search, a file at a time in path order: it reads no further than the hits it shows, unless it counts. */
const scan = Effect.fnUntraced(function* (tree: Tree, i: GrepInput, within: string) {
	const matches = yield* matcherOf(i),
		included = globRegExp(i.include ?? '**'),
		limit = i.limit ?? MOST;
	const paths = (yield* searched(tree, within)).filter((path) => included.test(path));
	const hitsIn = (path: string) =>
		Effect.map(tree.read(path), (text) =>
			sourceLines(text ?? '').flatMap((value, n) =>
				matches(value) ? [{ path, line: n + 1, text: excerpt(value) }] : []
			)
		);
	if (i.count) {
		const counts = yield* Effect.forEach(paths, (path) =>
			Effect.map(hitsIn(path), (hits) => hits.length)
		);
		return ok({
			matchingLines: counts.reduce((sum, count) => sum + count, 0),
			matchingFiles: counts.filter((count) => count > 0).length
		});
	}
	const hits: { path: string; line: number; text: string }[] = [];
	for (const path of paths) {
		hits.push(...(yield* hitsIn(path)).slice(0, limit + 1 - hits.length));
		if (hits.length > limit) return ok(grepAnswer(hits.slice(0, limit), true));
	}
	return ok(grepAnswer(hits, false));
});

/** The host's answer to a search; `undefined` when it counted nothing for a call that asked for counts. */
const hostAnswer = (found: SearchAnswer, count: boolean | undefined): ToolAnswer | undefined => {
	if ('error' in found) return err(found.error);
	if (!count)
		return ok(
			grepAnswer(
				found.hits.filter((hit) => !GENERATED.test(hit.path)),
				found.truncated
			)
		);
	return (
		found.counts && ok({ matchingLines: found.counts.lines, matchingFiles: found.counts.files })
	);
};

function* grepTree(
	{ authority, search }: Pick<ToolContext, 'authority' | 'search'>,
	tree: Tree,
	i: GrepInput
): Handling {
	const asked = sourcePath(i.path ?? ''),
		outside = outsideSource(i.path ?? '', asked);
	if (outside !== undefined) return err(outside);
	const { within, said } = yield* searchedIn(tree, asked);
	if (!authority.admin || search === undefined) return said(yield* scan(tree, i, within));
	const path = within || undefined,
		{ pattern, include, literal, caseSensitive: case_sensitive, limit } = i,
		count = i.count || undefined;
	const found = yield* Port.attempt('workspace.search', () =>
		search({ pattern, ...given({ path, include, literal, count, case_sensitive, limit }) })
	);
	const answer = found && hostAnswer(found, count);
	return said(answer ?? (yield* scan(tree, i, within)));
}

function* globTree(tree: Tree, i: InputOf<typeof globSource>): Handling {
	const asked = sourcePath(i.path ?? ''),
		outside = outsideSource(i.path ?? '', asked) ?? outsideSource(i.pattern, i.pattern);
	if (outside !== undefined) return err(outside);
	const { within, said } = yield* searchedIn(tree, asked),
		files = yield* searched(tree, within);
	if (files.includes(within)) return err(`Search path is not a directory: ${i.path}`);
	const pattern = globRegExp(i.pattern),
		limit = i.limit ?? MOST,
		start = within === '' ? 0 : within.length + 1;
	const found = files.filter((file) => {
		const rest = file.slice(start);
		return pattern.test(rest) && (i.hidden === true || !/(?:^|\/)\./.test(rest));
	});
	if (found.length === 0) return said(ok('No files found'));
	const cut = found.length > limit ? ['', truncatedNote(limit)] : [];
	return said(ok([...found.slice(0, limit), ...cut].join('\n')));
}

function* listTree(tree: Tree, i: InputOf<typeof listSource>): Handling {
	const under = sourcePath(i.path ?? ''),
		outside = outsideSource(i.path ?? '', under);
	if (outside !== undefined) return err(outside);
	const shown = (yield* tree.files).filter((file) => under === '' || file.startsWith(`${under}/`));
	return shown.length === 0
		? err(`${i.path}: no such directory: workspace_list_dir with path "." shows the source.`)
		: ok(sourceTree(shown));
}

export function bindSourceTools(
	x: Pick<ToolContext, 'authority' | 'search'>,
	source: WorkspacePort | undefined,
	add: AddTool
): void {
	const { actor } = x.authority;
	if (source === undefined || (actor.kind === 'member' && actor.external)) return;
	const tree = treeOf(source);
	add(readSource, (i) => readPath(tree, i));
	add(grepSource, (i) => grepTree(x, tree, i));
	add(globSource, (i) => globTree(tree, i));
	add(listSource, (i) => listTree(tree, i));
}
