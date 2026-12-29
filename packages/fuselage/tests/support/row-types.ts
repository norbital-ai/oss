// Whether the type checker takes each row the catalogue writes out for exactly the row the SDK types.
import { typing_port, type Types } from '@norbital-ai/host-api/node';
import { Effect } from 'effect';
import type { Authority } from '../../src/engine/contracts.ts';
import type { EngineManifest } from '../../src/engine/manifest.ts';
import { buildCodeModeScopeDts } from '../../src/engine/agent/code-mode-scope.ts';
import { toldQueries } from '../../src/engine/agent/tools/catalogue.ts';
import {
	callablesFor,
	readPaths,
	syncsFor,
	workspaceScope
} from '../../src/engine/agent/tools/helpers.ts';
import { rowKey, rowTexts } from '../../src/engine/agent/tools/rows.ts';
import { scriptWorkspace } from './script-checker.ts';

/** Where the script type file declares each type a row's text names. */
const DECLARED = {
	'@norbital-ai/store/build/values-pure': ['PlainTime', 'DatePeriod', 'InstantPeriod', 'Vector'],
	'@norbital-ai/host-api/build/facilities': ['Point'],
	'@norbital-ai/fuselage/build/decl/zones': ['ZoneValue'],
	'@norbital-ai/fuselage/build/decl/values': ['CurrencyCode'],
	'@norbital-ai/fuselage/build/decl/names': ['InstanceId<D extends string>', 'IntegrationName'],
	'@norbital-ai/fuselage/build/decl/runtime/connection': ['ConnectionStatus'],
	'@norbital-ai/fuselage/build/decl/runtime/integration': ['StoredConfigurationOf<D>'],
	'@norbital-ai/fuselage': ['Id<M extends string>', 'PlainDate', 'Instant', 'FileRef', 'Json']
} as const;

/** `a, b: T` as TypeScript writes it: `a: T; b: T`. A type ends where its member does, at the same depth. */
const spelled = (text: string): string => {
	const names = /([{;] )((?:(?:[$\w]+|"[^"]*")\??, )+)((?:[$\w]+|"[^"]*")\??): /.exec(text);
	if (names === null) return text;
	const [whole, lead = '', before = '', last = ''] = names,
		start = names.index + whole.length;
	let depth = 0,
		end = start;
	for (; end < text.length; end++) {
		const at = text[end] ?? '';
		if (depth === 0 && (at === ';' || text.startsWith(' }', end))) break;
		if ('{(['.includes(at)) depth++;
		else if ('})]'.includes(at)) depth--;
	}
	const type = text.slice(start, end),
		members = [...before.split(', ').filter((name) => name !== ''), last]
			.map((name) => `${name}: ${type}`)
			.join('; ');
	return spelled(`${text.slice(0, names.index)}${lead}${members}${text.slice(end)}`);
};

/** What the checker says of every row `authority` is told of; empty where each text is its row's type. */
export const rowsUnlike = Effect.fnUntraced(function* (
	checker: Types,
	m: EngineManifest,
	a: Authority
) {
	const reads = readPaths(m, a)
			.filter((path) => !path.includes('.'))
			.flatMap((model) => toldQueries(m, a, model).map((query) => ({ model, query }))),
		{ rows, shared } = rowTexts(m, reads),
		told = reads.map((read) => ({ ...read, text: rows.get(rowKey(read.model, read.query)) ?? '' }));
	const code = [
		...Object.entries(DECLARED).flatMap(([file, names]) =>
			names.map((name) => {
				const [, own = '', takes = ''] = /^(\w+)(.*)$/.exec(name) ?? [];
				return `type ${name}${takes === '' ? '' : ' '}= import('${file}').${own}${takes.replaceAll(' extends string', '')};`;
			})
		),
		'type Decimal = string;',
		'type Kept = { created_at: Instant; updated_at: Instant; created_by: Id<"sys_user"> | null; updated_by: Id<"sys_user"> | null };',
		'type Configured = { [D in IntegrationName]: { integration: D; configuration: StoredConfigurationOf<D> } }[IntegrationName];',
		...[...shared].map(([name, text]) => `type ${name} = ${spelled(text)};`),
		// every row has `id` and `revision`, which the heading says once, and may carry its approval and syncs under `$` names
		"type Said<T> = T extends { readonly id: unknown; readonly revision: unknown } ? 'id' | 'revision' : never;",
		'type Told<T> = T extends string | number | boolean | null ? T : T extends FileRef ? FileRef : T extends readonly (infer E)[] ? Told<E>[] : { [K in keyof T as Exclude<K, Said<T> | `$${string}`>]: Told<T[K]> };',
		'type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? ([keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : false) : false) : false) : false;',
		...told.map(
			({ model, query, text }, at) =>
				`const _${at}: Same<Told<${spelled(text)}>, Told<QueryRow<${JSON.stringify(model)}, ${JSON.stringify(query)}>>> = true; // ${model}.${query}`
		),
		'return 0;'
	].join('\n');
	const scope = workspaceScope(m, a, callablesFor(m, a), a.automations, syncsFor(m, a));
	const answer = yield* Effect.promise(() =>
		typing_port(checker, scriptWorkspace('rows')).check_script({
			code,
			scopeDts: buildCodeModeScopeDts({ manifest: m, authority: a, scope }, { files: false })
		})
	);
	return {
		told,
		shared: [...shared],
		wrong: answer.ok
			? []
			: answer.diagnostics.map(
					({ line, message }) =>
						`${code
							.split('\n')
							[(line ?? 1) - 1]?.replace(/^.*= true; \/\/ /, '')
							.slice(0, 200)}: ${message.slice(0, 200)}`
				)
	};
});
