// The message checks: English is the workspace basis, every declared language carries a catalog mirroring every base
// key (and naming no unknown key), duplicate keys and incomplete enum/state interpolation templates are rejected,
// `{ partial: true }` catalogs are refused on release builds (`fuselage build`), and static `t('...')` / `ctx.t('...')`
// calls reference declared keys.
import { Schema } from 'effect';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { framework_keys, is_native_locale, SYSTEM } from '@norbital-ai/fuselage/tooling';
import type { Discovered } from '../discover.ts';
import { FRESH, type Kept } from './kept.ts';
import type { Finding } from './rules.ts';
import { isRecord, isSuppressed, syntaxOf, walk, type Sources } from './syntax.ts';

const FRAMEWORK_KEYS = new Set(framework_keys());
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const ALLOW_UNDECLARED =
	/(?:repository-health|fuselage-check):allow\s+[^\n]*\b(?:check\/)?messages-undeclared-key\b/;
const URL_RE = /^(?:https?:\/\/|mailto:|tel:)\S+$/i;
const ENGLISH_WORD_RE = /\b[A-Za-z]{2,}\b/g;

const placeholdersOf = (text: string): string =>
	[...new Set([...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1] ?? ''))].sort().join(',');

/** A native model caption: the base may omit it (the view humanizes the name); a locale may still translate it. */
const native = (key: string): boolean =>
	/^models\.[^.]+\.(label|singular)$/.test(key) ||
	/^models\.[^.]+\.fields\.[^.]+(\.[^.]+)?$/.test(key);

/** Whether a locale-only native key names a declared model, field, or one of its enum/state values. */
function declared(m: EngineManifest, key: string, includeSystem = false): boolean {
	const parts = key.split('.');
	if (parts[0] !== 'models') return false;
	const name = parts[1] ?? '';
	const model = m.models[name] ?? (includeSystem ? SYSTEM.models[name] : undefined);
	if (model === undefined) return false;
	if (parts.length === 3) return parts[2] === 'label' || parts[2] === 'singular';
	if (parts[2] !== 'fields') return false;
	const field = model.fields[parts[3] ?? ''];
	if (field === undefined) return false;
	if (parts.length === 4) return true;
	const value = parts[4] ?? '';
	return field.kind === 'enum'
		? (field.values ?? []).includes(value)
		: field.kind === 'state'
			? Object.hasOwn(field.states ?? {}, value)
			: false;
}

const isNode = (value: unknown): value is { readonly type: string } & Record<string, unknown> =>
	isRecord(value) && typeof value.type === 'string';

/** The static keys, duplicate keys, literal string values and `{ partial }` option of a `messages({ … }, options?)` call. */
function catalog(
	sources: Sources,
	path: string
): {
	keys: string[];
	duplicates: { readonly key: string; readonly start: number }[];
	entries: Map<string, { readonly value: string; readonly start: number }>;
	computed: number[];
	partial: boolean;
	partialStart: number | undefined;
} {
	const [script] = syntaxOf(sources, path).scripts;
	const out: string[] = [],
		seen = new Set<string>(),
		duplicates: { readonly key: string; readonly start: number }[] = [],
		entries = new Map<string, { readonly value: string; readonly start: number }>(),
		computed: number[] = [];
	let partial = false;
	let partialStart: number | undefined;
	walk(script?.program, (value) => {
		if (value.type !== 'CallExpression') return;
		const callee = value.callee,
			args = value.arguments;
		if (
			isNode(callee) &&
			callee.type === 'Identifier' &&
			callee.name === 'messages' &&
			Array.isArray(args) &&
			args.length >= 1 &&
			args.length <= 2
		) {
			const object = args[0];
			if (isNode(object) && object.type === 'ObjectExpression' && Array.isArray(object.properties))
				for (const property of object.properties) {
					if (!isNode(property) || property.type !== 'Property') continue;
					const key = property.key;
					let name: string | undefined;
					if (isNode(key) && key.type === 'Literal' && typeof key.value === 'string')
						name = key.value;
					else if (isNode(key) && key.type === 'Identifier' && typeof key.name === 'string')
						name = key.name;
					else if (typeof property.start === 'number') computed.push(property.start);
					if (name !== undefined) {
						if (seen.has(name) && typeof property.start === 'number')
							duplicates.push({ key: name, start: property.start });
						seen.add(name);
						out.push(name);
						const val = property.value;
						if (
							isNode(val) &&
							val.type === 'Literal' &&
							typeof val.value === 'string' &&
							typeof val.start === 'number'
						)
							entries.set(name, { value: val.value, start: val.start });
					}
				}
			const options = args[1];
			if (
				isNode(options) &&
				options.type === 'ObjectExpression' &&
				Array.isArray(options.properties)
			)
				for (const property of options.properties) {
					if (!isNode(property) || property.type !== 'Property') continue;
					const key = property.key;
					const isPartial =
						(isNode(key) && key.type === 'Identifier' && key.name === 'partial') ||
						(isNode(key) && key.type === 'Literal' && key.value === 'partial');
					if (
						isPartial &&
						isNode(property.value) &&
						property.value.type === 'Literal' &&
						property.value.value === true
					) {
						partial = true;
						if (typeof property.start === 'number') partialStart = property.start;
					}
				}
		}
	});
	return { keys: out, duplicates, entries, computed, partial, partialStart };
}

const isTranslateCallee = (callee: unknown): boolean => {
	if (!isNode(callee)) return false;
	const inner = callee.type === 'ChainExpression' ? callee.expression : callee;
	if (!isNode(inner)) return false;
	if (inner.type === 'Identifier' && (inner.name === 't' || inner.name === 'msg')) return true;
	return (
		inner.type === 'MemberExpression' &&
		inner.computed !== true &&
		isNode(inner.property) &&
		inner.property.type === 'Identifier' &&
		isNode(inner.object) &&
		inner.object.type === 'Identifier' &&
		((inner.property.name === 't' &&
			(inner.object.name === 'ctx' || inner.object.name === 'fuselage')) ||
			(inner.property.name === 'refuse' && inner.object.name === 'ctx'))
	);
};

const literalKeys = (arg: unknown, offset: number, out: { key: string; start: number }[]): void => {
	if (!isNode(arg)) return;
	if (arg.type === 'Literal' && typeof arg.value === 'string' && typeof arg.start === 'number') {
		out.push({ key: arg.value, start: offset + arg.start });
		return;
	}
	if (arg.type === 'ConditionalExpression') {
		literalKeys(arg.consequent, offset, out);
		literalKeys(arg.alternate, offset, out);
	}
};

const leafFieldOf = (expr: unknown): string | undefined => {
	if (!isNode(expr)) return undefined;
	if (expr.type === 'ChainExpression' || expr.type === 'ParenthesizedExpression')
		return leafFieldOf(expr.expression);
	if (expr.type === 'Identifier' && typeof expr.name === 'string') return expr.name;
	if (
		expr.type === 'MemberExpression' &&
		expr.computed !== true &&
		isNode(expr.property) &&
		expr.property.type === 'Identifier' &&
		typeof expr.property.name === 'string'
	)
		return expr.property.name;
	return undefined;
};

/** The keys and interpolated enum/state prefix templates a file names in translate calls. */
const Calls = Schema.Struct({
	literals: Schema.Array(Schema.Struct({ key: Schema.String, line: Schema.Number })),
	templates: Schema.Array(
		Schema.Struct({ prefix: Schema.String, field: Schema.String, line: Schema.Number })
	)
});
function staticTranslateCalls(sources: Sources, path: string): typeof Calls.Type {
	const found: { key: string; start: number }[] = [];
	const templates: { prefix: string; field: string; start: number }[] = [];
	const syntax = syntaxOf(sources, path);
	const scan = (root: unknown, offset: number) =>
		walk(root, (value) => {
			if (
				value.type === 'CallExpression' &&
				isTranslateCallee(value.callee) &&
				Array.isArray(value.arguments) &&
				value.arguments.length >= 1
			) {
				const arg0 = value.arguments[0];
				literalKeys(arg0, offset, found);
				if (
					isNode(arg0) &&
					arg0.type === 'TemplateLiteral' &&
					Array.isArray(arg0.quasis) &&
					Array.isArray(arg0.expressions) &&
					arg0.expressions.length === 1 &&
					arg0.quasis.length === 2
				) {
					const q0 = arg0.quasis[0];
					const q1 = arg0.quasis[1];
					const head =
						isNode(q0) && isRecord(q0.value)
							? typeof q0.value.cooked === 'string'
								? q0.value.cooked
								: typeof q0.value.raw === 'string'
									? q0.value.raw
									: ''
							: '';
					const tail =
						isNode(q1) && isRecord(q1.value)
							? typeof q1.value.cooked === 'string'
								? q1.value.cooked
								: typeof q1.value.raw === 'string'
									? q1.value.raw
									: ''
							: '';
					const field = leafFieldOf(arg0.expressions[0]);
					if (
						tail === '' &&
						field !== undefined &&
						head.length >= 2 &&
						(head.endsWith('.') || head.endsWith('_') || head.endsWith('-')) &&
						typeof arg0.start === 'number'
					) {
						templates.push({ prefix: head, field, start: offset + arg0.start });
					}
				}
			}
		});
	for (const script of syntax.scripts) {
		if (script.ok) scan(script.program, script.offset);
	}
	if (path.endsWith('.svelte') && syntax.markup?.fragment !== undefined) {
		scan(syntax.markup.fragment, 0);
	}
	const { lineOf } = syntax;
	return {
		literals: found
			.sort((a, b) => a.start - b.start)
			.map(({ key, start }) => ({ key, line: lineOf(start) })),
		templates: templates
			.sort((a, b) => a.start - b.start)
			.map(({ prefix, field, start }) => ({ prefix, field, line: lineOf(start) }))
	};
}

const enumOrStateVariants = (
	m: EngineManifest
): ReadonlyMap<
	string,
	readonly { readonly model: string; readonly values: readonly string[] }[]
> => {
	const map = new Map<string, { readonly model: string; readonly values: readonly string[] }[]>();
	for (const [modelName, modelSpec] of Object.entries(m.models)) {
		for (const [fieldName, fieldSpec] of Object.entries(modelSpec.fields)) {
			const values =
				fieldSpec.kind === 'enum'
					? (fieldSpec.values ?? [])
					: fieldSpec.kind === 'state'
						? Object.keys(fieldSpec.states ?? {})
						: undefined;
			if (values === undefined || values.length === 0) continue;
			const list = map.get(fieldName) ?? [];
			list.push({ model: modelName, values });
			map.set(fieldName, list);
		}
	}
	return map;
};

/** Rejects `messages(..., { partial: true })` catalogs on release builds (`fuselage build`). */
export function partialLocaleReleaseRules(
	files: readonly Discovered[],
	sources: Sources
): Finding[] {
	const out: Finding[] = [];
	for (const file of files) {
		if (file.role !== 'locale') continue;
		if (!sources.has(file.path)) continue;
		const parsed = catalog(sources, file.path);
		if (!parsed.partial) continue;
		const line =
			parsed.partialStart === undefined
				? 1
				: syntaxOf(sources, file.path).lineOf(parsed.partialStart);
		out.push({
			code: 'check/messages-partial-release',
			path: file.path,
			line,
			message: `${file.path}:${line}: partial locale catalog ({ partial: true }) cannot ship in a release build; complete all translations and remove { partial: true }`
		});
	}
	return out;
}

const isMultiWordEnglish = (text: string): boolean => {
	const stripped = text.replace(PLACEHOLDER_RE, '').trim();
	if (stripped === '' || URL_RE.test(stripped)) return false;
	const words = stripped.match(ENGLISH_WORD_RE);
	return words !== null && words.length >= 2;
};

/** Advisory i18n checks (`out.advice`; never fails check): flags non-`en` entries copying multi-word English verbatim. */
export function messageAdvice(files: readonly Discovered[], sources: Sources): Finding[] {
	const out: Finding[] = [];
	const base = files.find((f) => f.role === 'messages');
	if (base === undefined || !sources.has(base.path)) return out;
	const baseParsed = catalog(sources, base.path);
	for (const file of files) {
		if (file.role !== 'locale' || file.name.toLowerCase() === 'en' || !sources.has(file.path))
			continue;
		const parsed = catalog(sources, file.path);
		const { lineOf, lines } = syntaxOf(sources, file.path);
		for (const [key, entry] of parsed.entries) {
			const en = baseParsed.entries.get(key)?.value.trim();
			const localized = entry.value.trim();
			if (en === undefined || localized !== en || !isMultiWordEnglish(en)) continue;
			const ln = lineOf(entry.start);
			if (isSuppressed(lines, 'messages-untranslated-copy', ln, 1)) continue;
			out.push({
				code: 'check/messages-untranslated-copy',
				path: file.path,
				line: ln,
				message: `${file.path}:${ln}: '${key}' copies multi-word English text verbatim in '${file.name}' catalog`
			});
		}
	}
	return out;
}

/** Every source finding about `src/i18n/**` and translation usage (`sources` is the workspace-relative text map). */
export function messageRules(
	files: readonly Discovered[],
	sources: Sources,
	m: EngineManifest,
	kept: Kept = FRESH,
	options: { readonly release?: boolean } = {}
): Finding[] {
	const out: Finding[] = [];
	const rawLanguages = m.workspace.languages;
	const declaredLanguages = (rawLanguages ?? ['en'])
		.map((l) => l.trim().toLowerCase())
		.filter((l) => l !== '');
	const workspacePath = files.find((f) => f.role === 'workspace')?.path ?? 'src/+workspace.ts';
	if (rawLanguages !== undefined && !declaredLanguages.includes('en')) {
		out.push({
			code: 'check/messages-base-en',
			path: workspacePath,
			message: `${workspacePath}: workspace languages must include 'en' (English is always the workspace basis)`
		});
	}

	const base = files.find((f) => f.role === 'messages');
	const localeFiles = files.filter((f) => f.role === 'locale');
	const nonEn = [...new Set(declaredLanguages.filter((l) => l !== 'en'))];
	if (nonEn.length > 0) {
		if (base === undefined)
			out.push({
				code: 'check/messages-locale-missing',
				path: 'src/i18n/+messages.ts',
				message: `src/i18n/+messages.ts: base English message catalog is missing (workspace declares languages: ${nonEn.join(', ')})`
			});
		const discoveredLocales = new Set(localeFiles.map((f) => f.name.toLowerCase()));
		for (const lang of nonEn)
			if (!discoveredLocales.has(lang))
				out.push({
					code: 'check/messages-locale-missing',
					path: `src/i18n/+${lang}.messages.ts`,
					message: `src/i18n/+${lang}.messages.ts: workspace declares language '${lang}' without a translation catalog`
				});
	}

	if (options.release === true) out.push(...partialLocaleReleaseRules(files, sources));

	if (base === undefined) return out;
	if (!sources.has(base.path)) return out;
	const baseParsed = catalog(sources, base.path);
	const baseKeys = new Set(baseParsed.keys);
	const baseLine = syntaxOf(sources, base.path).lineOf;
	for (const dup of baseParsed.duplicates) {
		const ln = baseLine(dup.start);
		out.push({
			code: 'check/messages-duplicate-key',
			path: base.path,
			line: ln,
			message: `${base.path}:${ln}: duplicate message key '${dup.key}'`
		});
	}
	for (const [key, entry] of baseParsed.entries)
		if (entry.value.trim() === '') {
			const ln = baseLine(entry.start);
			out.push({
				code: 'check/messages-empty',
				path: base.path,
				line: ln,
				message: `${base.path}:${ln}: '${key}' has an empty translation value`
			});
		}
	for (const file of localeFiles) {
		const text = sources.get(file.path);
		if (text === undefined) continue;
		const parsed = catalog(sources, file.path);
		const local = new Set(parsed.keys);
		const missing = [...baseKeys].filter((k) => !local.has(k));
		const extra = parsed.keys.filter(
			(k) => !baseKeys.has(k) && !FRAMEWORK_KEYS.has(k) && (!native(k) || !declared(m, k))
		);
		const line = syntaxOf(sources, file.path).lineOf;
		for (const dup of parsed.duplicates) {
			const ln = line(dup.start);
			out.push({
				code: 'check/messages-duplicate-key',
				path: file.path,
				line: ln,
				message: `${file.path}:${ln}: duplicate message key '${dup.key}'`
			});
		}
		if (missing.length > 0 && !parsed.partial)
			out.push({
				code: 'check/messages-missing',
				path: file.path,
				message: `${file.path}: ${missing.length} base key(s) have no ${file.name} text: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ', …' : ''}`
			});
		if (!is_native_locale(file.name) && !parsed.partial) {
			const missingFramework = [...FRAMEWORK_KEYS].filter((k) => !local.has(k));
			if (missingFramework.length > 0)
				out.push({
					code: 'check/messages-framework-missing',
					path: file.path,
					message: `${file.path}: '${file.name}' is not a built-in framework locale; supply all ${missingFramework.length} missing Fuselage/UI framework key(s): ${missingFramework.slice(0, 10).join(', ')}${missingFramework.length > 10 ? ', …' : ''}`
				});
		}
		for (const key of new Set(extra)) {
			const at = text.indexOf(`'${key}'`);
			out.push({
				code: 'check/messages-extra',
				path: file.path,
				...(at < 0 ? {} : { line: line(at) }),
				message: `${file.path}: '${key}' is not a base key; add it to +messages.ts or translate an existing key`
			});
		}
		for (const [key, entry] of parsed.entries) {
			if (entry.value.trim() === '') {
				const ln = line(entry.start);
				out.push({
					code: 'check/messages-empty',
					path: file.path,
					line: ln,
					message: `${file.path}:${ln}: '${key}' has an empty translation value`
				});
			}
			const baseEntry = baseParsed.entries.get(key);
			if (baseEntry !== undefined) {
				const expectedPh = placeholdersOf(baseEntry.value);
				const actualPh = placeholdersOf(entry.value);
				if (expectedPh !== actualPh) {
					const ln = line(entry.start);
					out.push({
						code: 'check/messages-placeholders',
						path: file.path,
						line: ln,
						message: `${file.path}:${ln}: '${key}' placeholders {${actualPh}} do not match base {${expectedPh}}`
					});
				}
			}
		}
		for (const at of parsed.computed)
			out.push({
				code: 'check/messages-computed',
				path: file.path,
				line: line(at),
				message: `${file.path}:${line(at)}: a computed key cannot be translated; write the key out`
			});
	}

	const catalogPaths = new Set([base.path, ...localeFiles.map((f) => f.path)]);
	const isDeclaredKey = (key: string): boolean =>
		baseKeys.has(key) || FRAMEWORK_KEYS.has(key) || (native(key) && declared(m, key, true));
	if (nonEn.length > 0) {
		const checkManifestMsg = (file: string, label: string, value: string | undefined) => {
			if (value === undefined || value.trim() === '' || isDeclaredKey(value)) return;
			out.push({
				code: 'check/messages-undeclared-key',
				path: file,
				message: `${file}: ${label} '${value}' must be a declared message key in ${base.path} (multi-language workspace)`
			});
		};
		for (const [appName, appSpec] of Object.entries(m.apps)) {
			const appFile =
				files.find((f) => f.role === 'app' && f.name === appName)?.path ??
				`src/app/${appName}/+app.ts`;
			checkManifestMsg(appFile, 'title', appSpec.title);
			checkManifestMsg(appFile, 'description', appSpec.description);
			for (const [pageName, pageSpec] of Object.entries(appSpec.pages)) {
				checkManifestMsg(appFile, `pages.${pageName}.title`, pageSpec.title);
				checkManifestMsg(appFile, `pages.${pageName}.section`, pageSpec.section);
			}
		}
		for (const [groupName, groupSpec] of Object.entries(m.groups ?? {})) {
			const groupFile =
				files.find((f) => f.role === 'group' && f.name === groupName)?.path ??
				`src/app/${groupName}/+group.ts`;
			checkManifestMsg(groupFile, 'title', groupSpec.title);
			checkManifestMsg(groupFile, 'description', groupSpec.description);
		}
		for (const [modelName, modelSpec] of Object.entries(m.models)) {
			const modelFile =
				files.find((f) => f.role === 'model' && f.name === modelName)?.path ??
				`src/data/model/${modelName}/+model.ts`;
			checkManifestMsg(modelFile, 'description', modelSpec.description);
			for (const [indexName, indexSpec] of Object.entries(modelSpec.search?.indexes ?? {}))
				checkManifestMsg(modelFile, `indexes.${indexName}.description`, indexSpec.description);
			for (const [constraintName, constraintMsg] of Object.entries(modelSpec.messages ?? {}))
				checkManifestMsg(modelFile, `constraints.${constraintName}.message`, constraintMsg);
		}
		for (const [policyName, policySpec] of Object.entries(m.policies)) {
			const policyFile =
				files.find((f) => f.role === 'policy' && f.name === policyName)?.path ??
				`src/access_control/policy/+${policyName}.policy.ts`;
			for (const [modelName, grant] of Object.entries(policySpec.grants)) {
				for (const verb of ['create', 'update', 'delete'] as const) {
					checkManifestMsg(policyFile, `grants.${modelName}.${verb}.refuse`, grant[verb]?.refuse);
				}
			}
		}
		for (const [autoName, autoSpec] of Object.entries(m.automations)) {
			const autoFile =
				files.find((f) => f.role === 'automation' && f.name === autoName)?.path ??
				`src/automation/+${autoName}.automation.ts`;
			checkManifestMsg(autoFile, 'description', autoSpec.description);
		}
		for (const [intName, intSpec] of Object.entries(m.integrations)) {
			const intFile =
				files.find((f) => f.role === 'integration_definition' && f.name === intName)?.path ??
				`src/integration/${intName}/+integration.ts`;
			checkManifestMsg(intFile, 'description', intSpec.description);
		}
		for (const [idx, conn] of (m.workspace.connections ?? []).entries()) {
			checkManifestMsg(workspacePath, `connections[${idx}].title`, conn.title);
			checkManifestMsg(workspacePath, `connections[${idx}].description`, conn.description);
		}
		const secretsFile = files.find((f) => f.role === 'secrets')?.path ?? 'src/+secrets.ts';
		for (const [secretName, secretSpec] of Object.entries(m.workspace.secrets ?? {})) {
			checkManifestMsg(secretsFile, `${secretName}.label`, secretSpec.label);
			checkManifestMsg(secretsFile, `${secretName}.description`, secretSpec.description);
		}
		for (const [cfName, cfSpec] of Object.entries(m.custom_fields)) {
			const cfFile =
				files.find((f) => f.role === 'custom_field' && f.name === cfName)?.path ??
				`src/data/custom_field/${cfName}/+custom_field.ts`;
			checkManifestMsg(cfFile, 'label', cfSpec.label);
		}
	}

	const variantsByField = enumOrStateVariants(m);
	for (const path of sources.keys()) {
		if (catalogPaths.has(path)) continue;
		if (!path.endsWith('.ts') && !path.endsWith('.svelte')) continue;
		const { digest, lines } = syntaxOf(sources, path);
		const scanned = kept.answer(Calls, ['messages-v2', path, digest], () =>
			staticTranslateCalls(sources, path)
		);
		for (const call of scanned.literals) {
			if (isDeclaredKey(call.key)) continue;
			const { line } = call;
			if (
				ALLOW_UNDECLARED.test(lines[line - 1] ?? '') ||
				(line >= 2 && ALLOW_UNDECLARED.test(lines[line - 2] ?? ''))
			)
				continue;
			out.push({
				code: 'check/messages-undeclared-key',
				path,
				line,
				message: `${path}:${line}: message key '${call.key}' is not declared in ${base.path}`
			});
		}
		for (const tpl of scanned.templates) {
			if (isSuppressed(lines, 'messages-incomplete-enum', tpl.line)) continue;
			// Native model prefix `models.<model>.fields.<field>.`
			const nativeMatch = /^models\.([^.]+)\.fields\.([^.]+)\.$/.exec(tpl.prefix);
			if (nativeMatch !== null) {
				const modelName = nativeMatch[1] ?? '';
				const fieldName = nativeMatch[2] ?? '';
				const fieldSpec = m.models[modelName]?.fields[fieldName];
				if (fieldSpec === undefined) continue;
				const values =
					fieldSpec.kind === 'enum'
						? (fieldSpec.values ?? [])
						: fieldSpec.kind === 'state'
							? Object.keys(fieldSpec.states ?? {})
							: undefined;
				if (values === undefined || values.length === 0) continue;
				const declaredHere = values.filter((v) => baseKeys.has(`${tpl.prefix}${v}`));
				if (declaredHere.length > 0 && declaredHere.length < values.length) {
					const missing = values.filter((v) => !baseKeys.has(`${tpl.prefix}${v}`));
					out.push({
						code: 'check/messages-incomplete-enum',
						path,
						line: tpl.line,
						message: `${path}:${tpl.line}: template '${tpl.prefix}\${${tpl.field}}' is missing ${missing.length} variant key(s) in ${base.path}: ${missing.map((v) => `${tpl.prefix}${v}`).join(', ')}`
					});
				}
				continue;
			}
			const candidates = variantsByField.get(tpl.field);
			if (candidates === undefined || candidates.length === 0) continue;
			const declaredSuffixes = [...baseKeys]
				.filter((k) => k.startsWith(tpl.prefix))
				.map((k) => k.slice(tpl.prefix.length))
				.filter((s) => s !== '' && !s.includes('.'));
			let matched: readonly string[] | undefined;
			if (declaredSuffixes.length > 0) {
				const matching = candidates.filter((c) =>
					declaredSuffixes.every((s) => c.values.includes(s))
				);
				if (matching.length === 1) {
					matched = matching[0]?.values;
				} else if (matching.length > 1) {
					const byModel = matching.find((c) => tpl.prefix.includes(c.model));
					if (byModel !== undefined) matched = byModel.values;
					else {
						const sigs = new Set(matching.map((c) => [...c.values].sort().join(',')));
						if (sigs.size === 1) matched = matching[0]?.values;
					}
				}
			} else if (candidates.length === 1) {
				matched = candidates[0]?.values;
			}
			if (matched === undefined) continue;
			const missing = matched.filter((v) => !baseKeys.has(`${tpl.prefix}${v}`));
			if (missing.length > 0) {
				out.push({
					code: 'check/messages-incomplete-enum',
					path,
					line: tpl.line,
					message: `${path}:${tpl.line}: template '${tpl.prefix}\${${tpl.field}}' is missing ${missing.length} variant key(s) in ${base.path}: ${missing.map((v) => `${tpl.prefix}${v}`).join(', ')}`
				});
			}
		}
	}
	return out;
}
