// The source checks: foot-guns whose types pass and whose runtime is wrong, read from each `src/**` module's syntax
// (a component's `<script>` blocks included) with the parser the bundle stage uses, plus static Svelte markup guards.
// A `try` around a `yield*`, a read in a write callback's loop, `set ?? before`, two writes one after another (separate
// commits) and UX/layout invariants on `.svelte` files.
import { posix } from 'node:path';
import { Result } from 'effect';
import { parse as parseSvelte, type AST } from 'svelte/compiler';
import { parseSync, Visitor, type ESTree } from 'vite';
import type { EngineManifest } from '@norbital-ai/fuselage/engine';
import { driver_of, framework_keys, SYSTEM } from '@norbital-ai/fuselage/tooling';
import type { Discovered } from '../discover.ts';
import type { Finding } from './rules.ts';
import {
	buildScriptEnv,
	collapse,
	elemSummary,
	evalExpr,
	extractPath,
	getField,
	STRUCTURED_DISPLAY_PATHS,
	type EvalEnv,
	type PathStep
} from './taint.ts';

const FRAMEWORK_KEYS = new Set(framework_keys());
const SYSTEM_FIELDS = [
	'id',
	'revision',
	'created_at',
	'updated_at',
	'created_by',
	'updated_by'
] as const;
const REP_PATH = /^src\/data\/model\/(?:.+\/)?([^/]+)\/\+representation\.svelte$/;
const SYNC_PATH = /^src\/data\/model\/(?:.+\/)?([^/]+)\/\+([^/]+)\.sync\.ts$/;
const AUTOMATION_PATH = /^src\/automation\/(?:.+\/)?\+([^/]+)\.automation\.ts$/;
const CATALOG_PATH = /\/\+([^/]+\.)?messages\.ts$/;

const ITERATORS = new Set(['map', 'flatMap', 'forEach', 'filter', 'reduce', 'some', 'every']);
const EXTERNAL_IO = /^ctx\.(?:request|send|web\.\w+|ai\.(?:sys_1|sys_2|embed)(?:\.\w+)?|browser\.\w+|geo\.\w+)$/;
const EXTERNAL_WALL_IO = /^ctx\.(?:request|send|notify|web\.\w+|browser\.\w+)$/;
const LOCAL_QUERY_IO = /^ctx\.query(?:\.\w+|\[.+\])$/;
const LOCAL_DATA_IO = /^(?:ctx\.(?:query|create|update|delete|import|erase)(?:\.\w+|\[.+\])|ctx\.transaction)$/;
const LAYOUT_PRIMITIVES = new Set([
	'Stack',
	'Inline',
	'Cluster',
	'Center',
	'Cover',
	'Bound',
	'Grid',
	'Columns',
	'Column',
	'Split',
	'Scroll',
	'Imposter'
]);
const TIME_PAIR_CONTAINERS = new Set(['Inline', 'Cluster', 'Grid']);
const FORM_CONTROLS = new Set([
	'Input',
	'Textarea',
	'Combobox',
	'Select',
	'TimeInput',
	'TimeRangeInput',
	'DateInput',
	'Picker',
	'Editor',
	'Bound'
]);
const FORM_FIELDS = new Set(['Field', 'FieldControl']);
const MARGIN_OR_SPACE_BAD = /(?:^|[\s:'"`])(-?(?:mt|mb|ml|mr|my|mx|ms|me|space-x|space-y)-(?:\d+(?:\.\d+)?|px|auto|\[[^\s'"`]+\]))(?=$|[\s'"`])/;
const VIEWPORT_UNIT_BAD = /(?:^|[\s:'"`])((?:min-|max-)?(?:h|w)-screen|(?:min-|max-)?(?:h|w)-\[[^\s'"`\]]*\d+(?:\.\d+)?v[hw][^\s'"`\]]*\])(?=$|[\s'"`])/;
const DARK_PREFIX_BAD = /(?:^|[\s'"`])(dark:[^\s'"`]+)/;
const MOTION_OR_WRAP_BAD = /(?:^|[\s:'"`])(transition-all|ease-in|scale-0|break-all)(?=$|[\s'"`])/;
const RESPONSIVE_LAYOUT_BAD = /(?:^|[\s'"`])((?:sm|md|lg|xl|2xl):(?:flex|inline-flex|flex-(?:row|col|wrap|nowrap|1|auto|initial|none)|grid|inline-grid|grid-cols-[^\s'"`]+|col-span-[^\s'"`]+|row-span-[^\s'"`]+|gap-[^\s'"`]+|p[xytrblse]?-[^\s'"`]+|w-[^\s'"`]+|min-w-[^\s'"`]+|max-w-[^\s'"`]+|h-[^\s'"`]+|min-h-[^\s'"`]+|max-h-[^\s'"`]+))(?=$|[\s'"`])/g;
const PRIMITIVE_LAYOUT_BAD = /(?:^|[\s:'"`])(flex|inline-flex|flex-col|flex-row|flex-1|grow|grid|inline-grid|grid-cols-[^\s'"`]+|gap-(?:[xy]-)?[^\s'"`]+|items-[^\s'"`]+|justify-[^\s'"`]+|self-[^\s'"`]+|place-[^\s'"`]+|divide-[^\s'"`]+|h-full|h-dvh|(?:h|w)-\[[^\s'"`]+\])(?=$|[\s'"`])/g;
const SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
const CHART_TAG = /<Chart\b([^>]*?)\/?>/g;
const CHART_MEASURE = /^(?:count|(?:sum|avg|min|max)\.\w+)$/;

const DATA_VIEWS = new Set(['Table', 'Board']);
const REGION_BOUNDARIES = new Set([
	'Sheet',
	'Dialog',
	'Drawer',
	'Modal',
	'AlertDialog',
	'Popover',
	'Tooltip',
	'Sheet.Content',
	'Dialog.Content',
	'Drawer.Content',
	'AlertDialog.Content',
	'Popover.Root',
	'Popover.Content',
	'Tooltip.Content',
	'Tabs.Content'
]);
const SELF_SIZED_CONTROLS = new Set(['Input', 'Combobox', 'TimeInput', 'Bound']);
const CURRENCY_COLUMN_FIELD = 'currency';
const MONEY_PAIR_COLUMN_FIELDS = new Set(['amount', 'value', 'total', 'balance', 'limit']);
const TYPED_COLUMN_FIELDS = new Set([
	'amount',
	'total',
	'balance',
	'cost',
	'price',
	'rate',
	'limit',
	'date',
	'due_date',
	'created_at'
]);
const PROSE_COMPONENTS = new Set(['Markdown', 'Prose', 'RichText']);
const PROSE_CLASS = /(?:^|[\s:'"`])prose(?:$|[\s-'"`])/;
const FONT_WEIGHT_BAD = /(?:^|[\s:'"`])(font-(?:semibold|bold))(?=$|[\s'"`])/;
const TEXT_SIZE_BAD = /(?:^|[\s:'"`])(text-(?:lg|xl|[2-9]xl))(?=$|[\s'"`])/;
const TEXT_MARKETING_BAD = /(?:^|[\s:'"`])(text-(?:marketing-(?:display|title|section)|display|title|section))(?=$|[\s'"`])/;
const TEXT_ARBITRARY_BAD = /(?:^|[\s:'"`])(text-\[[^\s'"`]*)/;
const TEXT_ROLE_TOKEN = /(?:^|[\s:'"`])(text-(?:meta|overline|label|caption|heading|metric|subhead|body|eyebrow|lede|marketing-(?:display|title|section)))(?=$|[\s'"`])/;
const LEADING_TOKEN = /(?:^|[\s:'"`])(leading-[^\s'"`]+)/;
const RAW_UNICODE_ICON = /[▲▼ℹ⚠]/;
const SELF_SIZED_CLASS = /(?:^|[\s:'"`])((?:w|h)-(?:\d+(?:\.\d+)?|\[[^\s'"`]*)|min-(?:w|h)-(?:[1-9]\d*(?:\.\d+)?|\[[^\s'"`]*))(?=$|[\s'"`])/;
const TRANSLATABLE_ATTRS = new Set([
	'title',
	'description',
	'label',
	'placeholder',
	'hint',
	'aria-label',
	'alt',
	'submit'
]);
const NON_TRANSLATABLE_ELEMENTS = new Set(['code', 'pre', 'svg', 'kbd', 'samp']);
const CURRENCY_CODES = new Set(Intl.supportedValuesOf('currency'));
const UNIT_TOKENS = new Set([
	'ha',
	'nm',
	'mm',
	'cm',
	'km',
	'kg',
	'mg',
	'ml',
	'ms',
	'px',
	'bps',
	'kb',
	'mb',
	'gb',
	'tb',
	'hz',
	'khz',
	'mhz'
]);
const URL_OR_EMAIL = /^(?:https?:\/\/|mailto:|tel:)\S+$/i;
const ALPHA_WORDS = /\p{L}+/gu;
const isUntranslatedRawText = (raw: string): boolean => {
	const trimmed = raw.trim();
	if (trimmed === '' || URL_OR_EMAIL.test(trimmed)) return false;
	const words = trimmed.match(ALPHA_WORDS);
	if (words === null) return false;
	const letterCount = words
		.filter((word) => !CURRENCY_CODES.has(word) && !UNIT_TOKENS.has(word.toLowerCase()))
		.reduce((sum, word) => sum + word.length, 0);
	return letterCount >= 2;
};
const ALLOW_COMMENT = /(?:repository-health|fuselage-check):allow\s+([^\n]*)/;
const COMMENT_LINE = /^(?:<!--|\/\/|\/\*|\*)|(?:-->|\*\/)$/;

const lineAllows = (lineText: string, rule: string): boolean => {
	const m = ALLOW_COMMENT.exec(lineText);
	if (m === null) return false;
	const head = (m[1] ?? '').split(/--|-->|\*\//)[0] ?? '';
	const tokens = head.trim().split(/[\s,]+/);
	return tokens.includes(rule) || tokens.includes(`check/${rule}`);
};

export const isSuppressed = (
	lines: readonly string[],
	rule: string,
	...atLines: readonly (number | undefined)[]
): boolean => {
	for (const line of atLines) {
		if (line === undefined || line < 1 || line > lines.length) continue;
		if (lineAllows(lines[line - 1] ?? '', rule)) return true;
		let inHtmlComment = false;
		for (let i = line - 2; i >= 0; i--) {
			const trimmed = (lines[i] ?? '').trim();
			if (inHtmlComment) {
				if (lineAllows(trimmed, rule)) return true;
				if (trimmed.includes('<!--')) inHtmlComment = false;
				continue;
			}
			if (trimmed === '') break;
			if (trimmed.endsWith('-->') && !trimmed.includes('<!--')) {
				if (lineAllows(trimmed, rule)) return true;
				inHtmlComment = true;
				continue;
			}
			if (!COMMENT_LINE.test(trimmed)) break;
			if (lineAllows(trimmed, rule)) return true;
		}
	}
	return false;
};

type StrChunk = { readonly value: string; readonly start: number };
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const exprStrings = (
	node: unknown,
	out: StrChunk[],
	fallbackStart: number,
	includeObjectKeys = false
): void => {
	if (Array.isArray(node)) {
		for (const item of node) exprStrings(item, out, fallbackStart, includeObjectKeys);
		return;
	}
	if (!isRecord(node)) return;
	const type = node.type;
	const start = typeof node.start === 'number' ? node.start : fallbackStart;
	if (type === 'Literal' && typeof node.value === 'string') {
		out.push({ value: node.value, start });
		return;
	}
	if (type === 'TemplateElement' && isRecord(node.value) && typeof node.value.raw === 'string') {
		out.push({ value: node.value.raw, start });
		return;
	}
	if (type === 'Property' && includeObjectKeys) {
		if (!node.computed && isRecord(node.key)) {
			const keyStart = typeof node.key.start === 'number' ? node.key.start : start;
			if (node.key.type === 'Literal' && typeof node.key.value === 'string')
				out.push({ value: node.key.value, start: keyStart });
			else if (node.key.type === 'Identifier' && typeof node.key.name === 'string')
				out.push({ value: node.key.name, start: keyStart });
		}
		exprStrings(node.value, out, start, includeObjectKeys);
		return;
	}
	for (const [k, v] of Object.entries(node)) {
		if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
		if (type === 'Property' && k === 'key' && !includeObjectKeys) continue;
		exprStrings(v, out, start, includeObjectKeys);
	}
};

type AnyElement = AST.Component | AST.RegularElement | AST.SvelteElement;
type FragmentNode = AST.Fragment['nodes'][number];

export const findAttr = (el: AnyElement, name: string): AST.Attribute | undefined => {
	for (const a of el.attributes) if (a.type === 'Attribute' && a.name === name) return a;
	return undefined;
};

export const staticAttr = (el: AnyElement, name: string): string | undefined => {
	const a = findAttr(el, name);
	if (a === undefined || a.value === true) return undefined;
	if (Array.isArray(a.value)) {
		if (a.value.every((part): part is AST.Text => part.type === 'Text'))
			return a.value.map((part) => part.data).join('');
		return undefined;
	}
	const expr: unknown = a.value.expression;
	return isRecord(expr) && expr.type === 'Literal' && typeof expr.value === 'string'
		? expr.value
		: undefined;
};

const boolAttr = (el: AnyElement, name: string): boolean => {
	const a = findAttr(el, name);
	if (a === undefined) return false;
	if (a.value === true || Array.isArray(a.value)) return true;
	const expr: unknown = a.value.expression;
	return !(isRecord(expr) && expr.type === 'Literal' && expr.value === false);
};

const classStrings = (el: AnyElement, text: string): StrChunk[] => {
	const chunks: StrChunk[] = [];
	for (const a of el.attributes) {
		if (a.type === 'Attribute' && (a.name === 'class' || a.name.endsWith('_class'))) {
			if (Array.isArray(a.value)) {
				const staticParts: string[] = [];
				for (const part of a.value) {
					if (part.type === 'Text') staticParts.push(part.data);
					else exprStrings(part.expression, chunks, part.start, true);
				}
				const joined = staticParts.join(' ');
				if (joined.trim() !== '') chunks.push({ value: joined, start: a.start });
			} else if (a.value !== true) {
				exprStrings(a.value.expression, chunks, a.start, true);
			}
		} else if (a.type === 'ClassDirective') {
			const m = /^class:([^\s=/>]+)/.exec(text.slice(a.start, a.end));
			if (m?.[1] !== undefined) chunks.push({ value: m[1], start: a.start });
		}
	}
	return chunks;
};

const isProseContainer = (el: AnyElement, classes: readonly StrChunk[]): boolean =>
	(el.type === 'Component' &&
		(PROSE_COMPONENTS.has(el.name) ||
			el.name.endsWith('Markdown') ||
			el.name.endsWith('Prose'))) ||
	classes.some((c) => PROSE_CLASS.test(c.value));

const isSignificantBodyNode = (node: FragmentNode): boolean => {
	if (node.type === 'Comment' || node.type === 'SnippetBlock') return false;
	if (node.type === 'Text' && node.data.trim() === '') return false;
	if (node.type === 'Component' && REGION_BOUNDARIES.has(node.name)) return false;
	return true;
};

const isEmptyOrStateOnly = (nodes: readonly FragmentNode[]): boolean => {
	const sig = nodes.filter(isSignificantBodyNode);
	if (sig.length === 0) return true;
	const only = sig[0];
	return sig.length === 1 && only !== undefined && only.type === 'Component' && only.name === 'EmptyState';
};

/** Returns the sole `<Table>` if `nodes` renders a single `<Table>` as its body (including behind `#key` or an `#if`/`EmptyState` gate). */
const singleTableBody = (nodes: readonly FragmentNode[]): AST.Component | undefined => {
	const sig = nodes.filter(isSignificantBodyNode);
	if (sig.length !== 1) return undefined;
	const only = sig[0];
	if (only === undefined) return undefined;
	if (only.type === 'Component' && only.name === 'Table') return only;
	if (only.type === 'KeyBlock') return singleTableBody(only.fragment.nodes);
	if (only.type === 'IfBlock') {
		const a = singleTableBody(only.consequent.nodes);
		const b = only.alternate === null ? undefined : singleTableBody(only.alternate.nodes);
		if (a !== undefined && (only.alternate === null || b !== undefined || isEmptyOrStateOnly(only.alternate.nodes)))
			return a;
		if (b !== undefined && isEmptyOrStateOnly(only.consequent.nodes)) return b;
	}
	return undefined;
};

/** Direct `<Scroll>` body children of an element, unwrapping control-flow blocks and skipping snippets. */
const directBodyScrolls = (nodes: readonly FragmentNode[], out: AST.Component[]): void => {
	for (const node of nodes) {
		if (node.type === 'SnippetBlock') continue;
		if (node.type === 'Component' && node.name === 'Scroll') {
			out.push(node);
		} else if (node.type === 'IfBlock') {
			directBodyScrolls(node.consequent.nodes, out);
			if (node.alternate !== null) directBodyScrolls(node.alternate.nodes, out);
		} else if (node.type === 'KeyBlock') {
			directBodyScrolls(node.fragment.nodes, out);
		} else if (node.type === 'EachBlock') {
			directBodyScrolls(node.body.nodes, out);
			if (node.fallback !== undefined) directBodyScrolls(node.fallback.nodes, out);
		} else if (node.type === 'AwaitBlock') {
			if (node.pending !== null) directBodyScrolls(node.pending.nodes, out);
			if (node.then !== null) directBodyScrolls(node.then.nodes, out);
			if (node.catch !== null) directBodyScrolls(node.catch.nodes, out);
		}
	}
};

const directChildComponents = (
	nodes: readonly FragmentNode[],
	name: string,
	out: AST.Component[] = []
): AST.Component[] => {
	for (const node of nodes) {
		if (node.type === 'SnippetBlock') continue;
		if (node.type === 'Component' && node.name === name) {
			out.push(node);
		} else if (node.type === 'IfBlock') {
			directChildComponents(node.consequent.nodes, name, out);
			if (node.alternate !== null) directChildComponents(node.alternate.nodes, name, out);
		} else if (node.type === 'KeyBlock') {
			directChildComponents(node.fragment.nodes, name, out);
		} else if (node.type === 'EachBlock') {
			directChildComponents(node.body.nodes, name, out);
			if (node.fallback !== undefined) directChildComponents(node.fallback.nodes, name, out);
		} else if (node.type === 'AwaitBlock') {
			if (node.pending !== null) directChildComponents(node.pending.nodes, name, out);
			if (node.then !== null) directChildComponents(node.then.nodes, name, out);
			if (node.catch !== null) directChildComponents(node.catch.nodes, name, out);
		}
	}
	return out;
};

const branchTimeInputs = (nodes: readonly FragmentNode[]): AST.Component[] => {
	const found: AST.Component[] = [];
	for (const node of nodes) {
		if (node.type === 'SnippetBlock') continue;
		if (node.type === 'Component' && node.name === 'TimeInput') {
			found.push(node);
		} else if (node.type === 'Component' && node.name === 'FieldControl') {
			const nested = directChildComponents(node.fragment.nodes, 'TimeInput');
			if (nested.length === 1 && nested[0] !== undefined) found.push(nested[0]);
		} else if (node.type === 'IfBlock') {
			const a = branchTimeInputs(node.consequent.nodes);
			const b = node.alternate === null ? [] : branchTimeInputs(node.alternate.nodes);
			found.push(...(a.length >= b.length ? a : b));
		} else if (node.type === 'KeyBlock') {
			found.push(...branchTimeInputs(node.fragment.nodes));
		}
	}
	return found;
};

const directChildComponentsIn = (
	nodes: readonly FragmentNode[],
	names: ReadonlySet<string>,
	out: AST.Component[] = []
): AST.Component[] => {
	for (const node of nodes) {
		if (node.type === 'SnippetBlock') continue;
		if (node.type === 'Component' && names.has(node.name)) {
			out.push(node);
		} else if (node.type === 'IfBlock') {
			directChildComponentsIn(node.consequent.nodes, names, out);
			if (node.alternate !== null) directChildComponentsIn(node.alternate.nodes, names, out);
		} else if (node.type === 'KeyBlock') {
			directChildComponentsIn(node.fragment.nodes, names, out);
		} else if (node.type === 'EachBlock') {
			directChildComponentsIn(node.body.nodes, names, out);
			if (node.fallback !== undefined) directChildComponentsIn(node.fallback.nodes, names, out);
		} else if (node.type === 'AwaitBlock') {
			if (node.pending !== null) directChildComponentsIn(node.pending.nodes, names, out);
			if (node.then !== null) directChildComponentsIn(node.then.nodes, names, out);
			if (node.catch !== null) directChildComponentsIn(node.catch.nodes, names, out);
		}
	}
	return out;
};

type WalkCtx = {
	readonly inProse: boolean;
	readonly skipUntranslated: boolean;
	readonly viewportBoundLine: number | undefined;
	readonly scrollLine: number | undefined;
	readonly directUnderScroll: boolean;
	readonly inScrollViewportBound: boolean;
	readonly formModel: string | undefined;
	readonly inForm: boolean;
	readonly inSplit: boolean;
};

const ROOT_CTX: WalkCtx = {
	inProse: false,
	skipUntranslated: false,
	viewportBoundLine: undefined,
	scrollLine: undefined,
	directUnderScroll: false,
	inScrollViewportBound: false,
	formModel: undefined,
	inForm: false,
	inSplit: false
};

const validFieldsForModel = (m: EngineManifest, model: string): ReadonlySet<string> => {
	const spec = m.models[model];
	const names = new Set<string>(SYSTEM_FIELDS);
	if (spec !== undefined) {
		for (const f of Object.keys(spec.fields)) names.add(f);
		for (const f of Object.keys(spec.computed ?? {})) names.add(f);
	}
	for (const [key, rel] of Object.entries(m.relationships)) {
		const dot = key.indexOf('.');
		if (dot < 1) continue;
		const from = key.slice(0, dot);
		const fk = key.slice(dot + 1);
		if (from === model) names.add(fk);
		const targets = typeof rel.to === 'string' ? [rel.to] : rel.to;
		if (targets.includes(model)) {
			if (rel.inverse !== undefined) names.add(rel.inverse);
			if (rel.owned === true) names.add(from);
		}
	}
	return names;
};

type MessageRefs = {
	readonly strings: Set<string>;
	readonly prefixes: Set<string>;
};

const addMessagePrefix = (prefix: string, out: Set<string>): void => {
	if (
		prefix.length >= 2 &&
		(prefix.includes('.') || prefix.endsWith('_') || prefix.endsWith('-'))
	)
		out.add(prefix);
};

const collectManifestStrings = (value: unknown, out: Set<string>): void => {
	if (typeof value === 'string') {
		if (value !== '') out.add(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectManifestStrings(item, out);
		return;
	}
	if (isRecord(value)) {
		for (const v of Object.values(value)) collectManifestStrings(v, out);
	}
};

const isConventionMessageKey = (m: EngineManifest, key: string): boolean => {
	if (FRAMEWORK_KEYS.has(key)) return true;
	const parts = key.split('.');
	const ns = parts[0];
	const entity = parts[1];
	if (ns === undefined || entity === undefined || entity === '') return false;
	switch (ns) {
		case 'models': {
			const modelSpec = m.models[entity] ?? SYSTEM.models[entity];
			if (modelSpec === undefined) return false;
			if (parts.length === 3) return parts[2] === 'label' || parts[2] === 'singular';
			if (parts[2] === 'fields' || parts[2] === 'help') {
				const fieldName = parts[3];
				if (fieldName === undefined || fieldName === '') return false;
				if (parts.length === 4) {
					if (validFieldsForModel(m, entity).has(fieldName)) return true;
					return Object.hasOwn(modelSpec.fields, fieldName);
				}
				if (parts.length === 5 && parts[2] === 'fields') {
					const fieldSpec = modelSpec.fields[fieldName];
					const val = parts[4];
					if (fieldSpec === undefined || val === undefined) return false;
					if (fieldSpec.kind === 'enum') return (fieldSpec.values ?? []).includes(val);
					if (fieldSpec.kind === 'state') return Object.hasOwn(fieldSpec.states ?? {}, val);
					return false;
				}
				return false;
			}
			// a sync's name in the view toolbar, where a model has two of one kind
			if (parts[2] === 'syncs' && parts.length === 5 && parts[4] === 'label')
				return m.exposures[entity]?.syncs?.[parts[3] ?? ''] !== undefined;
			if (parts[2] === 'syncs' && parts[4] === 'schema' && parts[5] === 'fields') {
				const syncName = parts[3];
				const fieldName = parts[6];
				if (syncName === undefined || fieldName === undefined) return false;
				const syncSchema = m.exposures[entity]?.syncs?.[syncName]?.schema;
				if (syncSchema === undefined || !Object.hasOwn(syncSchema, fieldName)) return false;
				if (parts.length === 7) return true;
				if (parts.length === 8) {
					const fSpec = syncSchema[fieldName];
					return (
						fSpec !== undefined &&
						fSpec.kind === 'enum' &&
						parts[7] !== undefined &&
						(fSpec.values ?? []).includes(parts[7])
					);
				}
				return false;
			}
			return false;
		}
		case 'automations': {
			const autoSpec = m.automations[entity];
			if (autoSpec === undefined) return false;
			if (parts.length === 3) return parts[2] === 'label';
			if (parts[2] === 'input' && (parts[3] === 'fields' || parts[3] === 'help')) {
				const fieldName = parts[4];
				if (fieldName === undefined || autoSpec.input === undefined || !Object.hasOwn(autoSpec.input, fieldName))
					return false;
				if (parts.length === 5) return true;
				if (parts.length === 6 && parts[3] === 'fields') {
					const fSpec = autoSpec.input[fieldName];
					return (
						fSpec !== undefined &&
						fSpec.kind === 'enum' &&
						parts[5] !== undefined &&
						(fSpec.values ?? []).includes(parts[5])
					);
				}
				return false;
			}
			return false;
		}
		case 'integrations': {
			const intSpec = m.integrations[entity] ?? SYSTEM.integrations[entity];
			if (intSpec === undefined) return false;
			if (parts[2] === 'configuration' && (parts[3] === 'fields' || parts[3] === 'help')) {
				const fieldName = parts[4];
				if (
					fieldName === undefined ||
					intSpec.configuration === undefined ||
					!Object.hasOwn(intSpec.configuration, fieldName)
				)
					return false;
				if (parts.length === 5) return true;
				if (parts.length === 6 && parts[3] === 'fields') {
					const fSpec = intSpec.configuration[fieldName];
					return (
						fSpec !== undefined &&
						fSpec.kind === 'enum' &&
						parts[5] !== undefined &&
						(fSpec.values ?? []).includes(parts[5])
					);
				}
				return false;
			}
			return false;
		}
		default:
			return false;
	}
};

const collectMarkupMessageRefs = (node: unknown, refs: MessageRefs): void => {
	if (Array.isArray(node)) {
		for (const item of node) collectMarkupMessageRefs(item, refs);
		return;
	}
	if (!isRecord(node)) return;
	const type = node.type;
	if (type === 'Literal' && typeof node.value === 'string') {
		if (node.value !== '') refs.strings.add(node.value);
		return;
	}
	if (type === 'TemplateLiteral' && Array.isArray(node.quasis) && Array.isArray(node.expressions)) {
		const first = node.quasis[0];
		const val = isRecord(first) && isRecord(first.value) ? first.value : undefined;
		const head =
			typeof val?.cooked === 'string'
				? val.cooked
				: typeof val?.raw === 'string'
					? val.raw
					: '';
		if (node.expressions.length === 0) {
			if (head !== '') refs.strings.add(head);
		} else {
			addMessagePrefix(head, refs.prefixes);
			for (const expr of node.expressions) collectMarkupMessageRefs(expr, refs);
		}
		return;
	}
	if (
		type === 'BinaryExpression' &&
		node.operator === '+' &&
		isRecord(node.left) &&
		node.left.type === 'Literal' &&
		typeof node.left.value === 'string'
	) {
		addMessagePrefix(node.left.value, refs.prefixes);
	}
	if (type === 'Attribute' && Array.isArray(node.value)) {
		if (node.value.every((part) => isRecord(part) && part.type === 'Text' && typeof part.data === 'string')) {
			const joined = node.value
				.map((part) => (isRecord(part) && typeof part.data === 'string' ? part.data : ''))
				.join('');
			if (joined !== '') refs.strings.add(joined);
			return;
		}
	}
	for (const [k, v] of Object.entries(node)) {
		if (k === 'loc' || k === 'start' || k === 'end' || k === 'type' || k === 'raw') continue;
		collectMarkupMessageRefs(v, refs);
	}
};

const catalogKeyLines = (path: string, text: string): ReadonlyMap<string, number> => {
	const map = new Map<string, number>();
	const { program, errors } = parseSync(`${path}.ts`, text);
	if (errors.length > 0) return map;
	const lineOf = (at: number) => text.slice(0, at).split('\n').length;
	new Visitor({
		CallExpression: (n) => {
			if (
				n.callee.type !== 'Identifier' ||
				n.callee.name !== 'messages' ||
				n.arguments.length !== 1
			)
				return;
			const arg = n.arguments[0];
			if (arg?.type !== 'ObjectExpression') return;
			for (const prop of arg.properties) {
				if (prop.type !== 'Property' || prop.computed) continue;
				const key =
					prop.key.type === 'Literal' && typeof prop.key.value === 'string'
						? prop.key.value
						: prop.key.type === 'Identifier'
							? prop.key.name
							: undefined;
				if (key !== undefined && !map.has(key)) map.set(key, lineOf(prop.start));
			}
		}
	}).visit(program);
	return map;
};

type ControlledColumn = {
	readonly field: string | undefined;
	readonly hasKind: boolean;
	readonly hasCell: boolean;
	readonly hasAlign: boolean;
	readonly hasSpread: boolean;
	readonly start: number;
};

export const unwrapExpr = (node: unknown): unknown => {
	let cur = node;
	while (isRecord(cur)) {
		if (
			(cur.type === 'TSAsExpression' ||
				cur.type === 'TSSatisfiesExpression' ||
				cur.type === 'TSNonNullExpression' ||
				cur.type === 'TSTypeAssertion' ||
				cur.type === 'ParenthesizedExpression') &&
			'expression' in cur
		) {
			cur = cur.expression;
			continue;
		}
		if (
			cur.type === 'CallExpression' &&
			isRecord(cur.callee) &&
			cur.callee.type === 'Identifier' &&
			cur.callee.name === '$derived' &&
			Array.isArray(cur.arguments) &&
			cur.arguments.length === 1
		) {
			cur = cur.arguments[0];
			continue;
		}
		break;
	}
	return cur;
};

export const propName = (key: unknown, computed: unknown): string | undefined => {
	if (computed === true || !isRecord(key)) return undefined;
	if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
	if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
	return undefined;
};

export const collectColumnArrays = (
	expr: unknown,
	bindings: ReadonlyMap<string, unknown>,
	out: unknown[],
	seen = new Set<string>()
): void => {
	const cur = unwrapExpr(expr);
	if (!isRecord(cur)) return;
	if (cur.type === 'ArrayExpression') {
		out.push(cur);
		return;
	}
	if (cur.type === 'ConditionalExpression') {
		collectColumnArrays(cur.consequent, bindings, out, seen);
		collectColumnArrays(cur.alternate, bindings, out, seen);
		return;
	}
	if (cur.type === 'Identifier' && typeof cur.name === 'string' && !seen.has(cur.name)) {
		const bound = bindings.get(cur.name);
		if (bound !== undefined) {
			seen.add(cur.name);
			collectColumnArrays(bound, bindings, out, seen);
		}
	}
};

export const readControlledColumns = (arrayNode: unknown, fallbackStart: number): ControlledColumn[] => {
	if (!isRecord(arrayNode) || arrayNode.type !== 'ArrayExpression' || !Array.isArray(arrayNode.elements))
		return [];
	const cols: ControlledColumn[] = [];
	for (const raw of arrayNode.elements) {
		const el = unwrapExpr(raw);
		if (!isRecord(el)) {
			cols.push({
				field: undefined,
				hasKind: false,
				hasCell: false,
				hasAlign: false,
				hasSpread: true,
				start: fallbackStart
			});
			continue;
		}
		const start = typeof el.start === 'number' ? el.start : fallbackStart;
		if (el.type === 'Literal' && typeof el.value === 'string') {
			cols.push({
				field: el.value,
				hasKind: false,
				hasCell: false,
				hasAlign: false,
				hasSpread: false,
				start
			});
		} else if (el.type === 'ObjectExpression' && Array.isArray(el.properties)) {
			let field: string | undefined;
			let hasKind = false;
			let hasCell = false;
			let hasAlign = false;
			let hasSpread = false;
			for (const prop of el.properties) {
				if (!isRecord(prop)) continue;
				if (prop.type === 'SpreadElement') {
					hasSpread = true;
					continue;
				}
				if (prop.type !== 'Property') continue;
				const key = propName(prop.key, prop.computed);
				if (key === 'field') {
					const val = unwrapExpr(prop.value);
					if (isRecord(val) && val.type === 'Literal' && typeof val.value === 'string')
						field = val.value;
				} else if (key === 'kind') hasKind = true;
				else if (key === 'cell') hasCell = true;
				else if (key === 'align') hasAlign = true;
			}
			cols.push({ field, hasKind, hasCell, hasAlign, hasSpread, start });
		} else {
			cols.push({
				field: undefined,
				hasKind: false,
				hasCell: false,
				hasAlign: false,
				hasSpread: true,
				start
			});
		}
	}
	return cols;
};

export const scriptVariableBindings = (script: AST.Script | null): Map<string, unknown> => {
	const map = new Map<string, unknown>();
	const content: unknown = script?.content;
	if (!isRecord(content) || !Array.isArray(content.body)) return map;
	for (const stmt of content.body) {
		if (!isRecord(stmt) || stmt.type !== 'VariableDeclaration' || !Array.isArray(stmt.declarations))
			continue;
		for (const decl of stmt.declarations) {
			if (
				isRecord(decl) &&
				isRecord(decl.id) &&
				decl.id.type === 'Identifier' &&
				typeof decl.id.name === 'string' &&
				decl.init !== null &&
				decl.init !== undefined
			) {
				map.set(decl.id.name, decl.init);
			}
		}
	}
	return map;
};

type InlineQueryCall = { readonly start: number; readonly method: 'query' | 'history' };

/** The member of `ctx` a node names: `query` of `ctx.query`. */
const ofCtx = (node: unknown): string | undefined =>
	isRecord(node) &&
	node.type === 'MemberExpression' &&
	!node.computed &&
	isRecord(node.object) &&
	node.object.type === 'Identifier' &&
	node.object.name === 'ctx' &&
	isRecord(node.property) &&
	typeof node.property.name === 'string'
		? node.property.name
		: undefined;
/** A read by its callee: `ctx.query.<model>` or `ctx.query[model]`, and `ctx.history`. */
const isCtxQueryCall = (node: unknown): 'query' | 'history' | undefined => {
	if (!isRecord(node) || node.type !== 'CallExpression') return undefined;
	const callee =
		isRecord(node.callee) && node.callee.type === 'ChainExpression'
			? node.callee.expression
			: node.callee;
	if (ofCtx(callee) === 'history') return 'history';
	return isRecord(callee) && callee.type === 'MemberExpression' && ofCtx(callee.object) === 'query'
		? 'query'
		: undefined;
};

/** Finds `ctx.query.<model>(...)` / `ctx.history(...)` calls executed directly during markup evaluation, skipping function bodies. */
const findInlineQueryCalls = (
	node: unknown,
	out: InlineQueryCall[],
	fallbackStart: number
): void => {
	if (Array.isArray(node)) {
		for (const item of node) findInlineQueryCalls(item, out, fallbackStart);
		return;
	}
	if (!isRecord(node)) return;
	if (
		node.type === 'FunctionExpression' ||
		node.type === 'ArrowFunctionExpression' ||
		node.type === 'FunctionDeclaration'
	)
		return;
	const start = typeof node.start === 'number' ? node.start : fallbackStart;
	const method = isCtxQueryCall(node);
	if (method !== undefined) out.push({ start, method });
	for (const [k, v] of Object.entries(node)) {
		if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
		findInlineQueryCalls(v, out, start);
	}
};

function checkSvelteMarkup(
	path: string,
	text: string,
	lineOf: (at: number) => number,
	lines: readonly string[],
	out: Finding[],
	multiLanguage: boolean,
	m: EngineManifest,
	repModel: string | undefined,
	messageRefs: MessageRefs | undefined
): void {
	const parsed = Result.try(() => parseSvelte(text, { modern: true }));
	if (Result.isFailure(parsed)) return;
	if (messageRefs !== undefined) collectMarkupMessageRefs(parsed.success.fragment, messageRefs);
	const modelFieldsCache = new Map<string, ReadonlySet<string>>();
	const fieldsFor = (model: string): ReadonlySet<string> => {
		const hit = modelFieldsCache.get(model);
		if (hit !== undefined) return hit;
		const computed = validFieldsForModel(m, model);
		modelFieldsCache.set(model, computed);
		return computed;
	};
	const scriptBindings = scriptVariableBindings(parsed.success.instance);
	const rootTaintEnv = buildScriptEnv(
		isRecord(parsed.success.instance?.content) ? parsed.success.instance.content.body : undefined,
		isUntranslatedRawText,
		0
	);
	const emit = (rule: string, at: number, message: string, extraLine?: number) => {
		const line = lineOf(at);
		if (isSuppressed(lines, rule, line, extraLine)) return;
		out.push({ code: `check/${rule}`, path, line, message: `${path}:${line}: ${message}` });
	};
	const emitDirtyExpr = (
		expr: unknown,
		fallbackStart: number,
		where: string,
		extraLine: number | undefined,
		env: EvalEnv
	) => {
		const taint = collapse(evalExpr(expr, env, undefined, fallbackStart));
		if (taint.kind === 'dirty') {
			emit(
				'untranslated-text',
				taint.witness.start,
				`${where} contains untranslated static text '${taint.witness.preview}'; use ctx.t(...) instead`,
				extraLine
			);
		}
	};
	const checkStructuredProp = (
		attrName: string,
		expr: unknown,
		fallbackStart: number,
		elementLine: number,
		env: EvalEnv
	) => {
		const paths = STRUCTURED_DISPLAY_PATHS[attrName];
		if (paths === undefined) return;
		const val = evalExpr(expr, env, undefined, fallbackStart);
		for (const p of paths) {
			const taint = extractPath(val, p);
			if (taint.kind === 'dirty') {
				emit(
					'untranslated-text',
					taint.witness.start,
					`attribute ${attrName} contains untranslated static text '${taint.witness.preview}'; use ctx.t(...) instead`,
					elementLine
				);
			}
		}
	};

	const walkDataViews = (
		nodes: readonly FragmentNode[],
		prior: AST.Component | undefined
	): AST.Component | undefined => {
		let seen = prior;
		for (const node of nodes) {
			if (node.type === 'SnippetBlock') {
				walkDataViews(node.body.nodes, undefined);
			} else if (node.type === 'Component') {
				if (REGION_BOUNDARIES.has(node.name)) {
					walkDataViews(node.fragment.nodes, undefined);
				} else if (DATA_VIEWS.has(node.name)) {
					if (seen !== undefined)
						emit(
							'single-data-view',
							node.start,
							`at most one <Table> or <Board> may render simultaneously in the same view (already rendered <${seen.name}> on line ${lineOf(seen.start)}); separate distinct lists into tabs`
						);
					else seen = node;
					for (const inner of node.fragment.nodes)
						if (inner.type === 'SnippetBlock') walkDataViews(inner.body.nodes, undefined);
				} else {
					seen = walkDataViews(node.fragment.nodes, seen);
				}
			} else if (node.type === 'RegularElement' || node.type === 'SvelteElement' || node.type === 'KeyBlock') {
				seen = walkDataViews(node.fragment.nodes, seen);
			} else if (node.type === 'IfBlock') {
				const a = walkDataViews(node.consequent.nodes, seen);
				const b = node.alternate === null ? seen : walkDataViews(node.alternate.nodes, seen);
				seen = a ?? b;
			} else if (node.type === 'AwaitBlock') {
				const a = node.pending === null ? seen : walkDataViews(node.pending.nodes, seen);
				const b = node.then === null ? seen : walkDataViews(node.then.nodes, seen);
				const c = node.catch === null ? seen : walkDataViews(node.catch.nodes, seen);
				seen = a ?? b ?? c;
			} else if (node.type === 'EachBlock') {
				const a = walkDataViews(node.body.nodes, seen);
				const b = node.fallback === undefined ? seen : walkDataViews(node.fallback.nodes, seen);
				seen = a ?? b;
			}
		}
		return seen;
	};
	walkDataViews(parsed.success.fragment.nodes, undefined);

	const checkUnicode = (chunk: StrChunk) => {
		const m = RAW_UNICODE_ICON.exec(chunk.value);
		if (m !== null)
			emit(
				'raw-unicode-icons',
				chunk.start + m.index,
				`use a Lucide <Icon> instead of raw glyph '${m[0]}'`
			);
	};

	const checkInlineQueries = (expr: unknown, fallbackStart: number, inAwait: boolean) => {
		const calls: InlineQueryCall[] = [];
		findInlineQueryCalls(expr, calls, fallbackStart);
		for (const call of calls)
			emit(
				'inline-query',
				call.start,
				inAwait
					? `do not call ctx.${call.method}() inside {#await ...}; bind it once in <script> (const q = $derived(ctx.${call.method}(...))) and read q.current, q.loading and q.error`
					: `do not call ctx.${call.method}() directly in markup; bind it once in <script> (const q = $derived(ctx.${call.method}(...))) and read q.current, q.loading and q.error`
			);
	};

	const walk = (nodes: readonly FragmentNode[], ctx: WalkCtx, env: EvalEnv): void => {
		let curEnv = env;
		for (const node of nodes) {
			if (node.type === 'Text') {
				checkUnicode({ value: node.data, start: node.start });
				if (multiLanguage && !ctx.skipUntranslated && isUntranslatedRawText(node.data)) {
					const leading = node.data.length - node.data.trimStart().length;
					const preview = node.data.trim().slice(0, 40);
					emit(
						'untranslated-text',
						node.start + leading,
						`raw text '${preview}' should use ctx.t(...) instead of a literal string`
					);
				}
			} else if (node.type === 'ExpressionTag') {
				checkInlineQueries(node.expression, node.start, false);
				const strs: StrChunk[] = [];
				exprStrings(node.expression, strs, node.start, false);
				for (const s of strs) checkUnicode(s);
				if (multiLanguage && !ctx.skipUntranslated)
					emitDirtyExpr(node.expression, node.start, 'expression', undefined, curEnv);
			} else if (node.type === 'ConstTag') {
				checkInlineQueries(node.declaration, node.start, false);
				if (multiLanguage && isRecord(node.declaration) && Array.isArray(node.declaration.declarations)) {
					const nextVars = new Map(curEnv.vars);
					for (const d of node.declaration.declarations) {
						if (
							isRecord(d) &&
							isRecord(d.id) &&
							d.id.type === 'Identifier' &&
							typeof d.id.name === 'string' &&
							d.init !== null &&
							d.init !== undefined
						)
							nextVars.set(d.id.name, evalExpr(d.init, curEnv, undefined, node.start));
					}
					curEnv = { ...curEnv, vars: nextVars };
				}
			} else if (node.type === 'SnippetBlock') {
				walk(
					node.body.nodes,
					{
						...ROOT_CTX,
						skipUntranslated: ctx.skipUntranslated,
						formModel: ctx.formModel
					},
					curEnv
				);
			} else if (node.type === 'IfBlock') {
				checkInlineQueries(node.test, node.start, false);
				walk(node.consequent.nodes, ctx, curEnv);
				if (node.alternate !== null) walk(node.alternate.nodes, ctx, curEnv);
			} else if (node.type === 'EachBlock') {
				checkInlineQueries(node.expression, node.start, false);
				let bodyEnv = curEnv;
				if (
					multiLanguage &&
					isRecord(node.context) &&
					node.context.type === 'Identifier' &&
					typeof node.context.name === 'string'
				) {
					const nextVars = new Map(curEnv.vars);
					nextVars.set(node.context.name, elemSummary(evalExpr(node.expression, curEnv, undefined, node.start)));
					bodyEnv = { ...curEnv, vars: nextVars };
				}
				walk(node.body.nodes, ctx, bodyEnv);
				if (node.fallback !== undefined) walk(node.fallback.nodes, ctx, curEnv);
			} else if (node.type === 'AwaitBlock') {
				checkInlineQueries(node.expression, node.start, true);
				if (node.pending !== null) walk(node.pending.nodes, ctx, curEnv);
				if (node.then !== null) walk(node.then.nodes, ctx, curEnv);
				if (node.catch !== null) walk(node.catch.nodes, ctx, curEnv);
			} else if (node.type === 'KeyBlock') {
				checkInlineQueries(node.expression, node.start, false);
				walk(node.fragment.nodes, ctx, curEnv);
			} else if (
				node.type === 'Component' ||
				node.type === 'RegularElement' ||
				node.type === 'SvelteElement'
			) {
				const elementLine = lineOf(node.start);
				const skipUntranslated =
					ctx.skipUntranslated ||
					(node.type === 'RegularElement' && NON_TRANSLATABLE_ELEMENTS.has(node.name)) ||
					staticAttr(node, 'aria-hidden') === 'true' ||
					isSuppressed(lines, 'untranslated-text', elementLine);
				const classes = classStrings(node, text);
				for (const a of node.attributes) {
					if (a.type === 'SpreadAttribute') {
						if (multiLanguage && !skipUntranslated) {
							const spreadVal = evalExpr(a.expression, curEnv, undefined, a.start);
							if (spreadVal.kind === 'obj') {
								for (const [k, v] of spreadVal.fields) {
									if (
										TRANSLATABLE_ATTRS.has(k) &&
										!(
											node.type === 'Component' &&
											(node.name === 'Map' || node.name === 'Picker') &&
											k === 'label'
										)
									) {
										const taint = collapse(v);
										if (taint.kind === 'dirty')
											emit(
												'untranslated-text',
												taint.witness.start,
												`spread attribute ${k} contains untranslated static text '${taint.witness.preview}'; use ctx.t(...) instead`,
												elementLine
											);
									}
									const paths = STRUCTURED_DISPLAY_PATHS[k];
									if (paths !== undefined) {
										for (const p of paths) {
											const taint = extractPath(v, p);
											if (taint.kind === 'dirty')
												emit(
													'untranslated-text',
													taint.witness.start,
													`spread attribute ${k} contains untranslated static text '${taint.witness.preview}'; use ctx.t(...) instead`,
													elementLine
												);
										}
									}
								}
							}
						}
						continue;
					}
					if (a.type !== 'Attribute' || a.value === true || a.name === 'class' || a.name.endsWith('_class'))
						continue;
					const isTranslatableAttr =
						TRANSLATABLE_ATTRS.has(a.name) &&
						!(
							node.type === 'Component' &&
							(node.name === 'Map' || node.name === 'Picker') &&
							a.name === 'label'
						);
					if (Array.isArray(a.value)) {
						for (const part of a.value) {
							if (part.type === 'Text') {
								checkUnicode({ value: part.data, start: part.start });
								if (multiLanguage && !skipUntranslated && isTranslatableAttr && isUntranslatedRawText(part.data)) {
									const preview = part.data.trim().slice(0, 40);
									emit(
										'untranslated-text',
										part.start,
										`attribute ${a.name}='${preview}' should use ctx.t(...) instead of a literal string`,
										elementLine
									);
								}
							} else {
								const strs: StrChunk[] = [];
								exprStrings(part.expression, strs, part.start, false);
								for (const s of strs) checkUnicode(s);
								if (!/^on[a-z_]/i.test(a.name)) checkInlineQueries(part.expression, part.start, false);
								if (multiLanguage && !skipUntranslated && isTranslatableAttr)
									emitDirtyExpr(part.expression, part.start, `attribute ${a.name}`, elementLine, curEnv);
							}
						}
					} else {
						const strs: StrChunk[] = [];
						exprStrings(a.value.expression, strs, a.start, false);
						for (const s of strs) checkUnicode(s);
						if (!/^on[a-z_]/i.test(a.name)) checkInlineQueries(a.value.expression, a.start, false);
						if (multiLanguage && !skipUntranslated) {
							if (isTranslatableAttr)
								emitDirtyExpr(a.value.expression, a.start, `attribute ${a.name}`, elementLine, curEnv);
							else if (a.name in STRUCTURED_DISPLAY_PATHS)
								checkStructuredProp(a.name, a.value.expression, a.start, elementLine, curEnv);
						}
					}
				}
				for (const c of classes) {
					const weight = FONT_WEIGHT_BAD.exec(c.value);
					if (weight !== null)
						emit(
							'typography-tokens',
							c.start,
							`avoid '${weight[1]}'; use typography roles or font-medium`
						);
					const size = TEXT_SIZE_BAD.exec(c.value);
					if (size !== null)
						emit(
							'typography-tokens',
							c.start,
							`avoid '${size[1]}'; use product typography tokens (text-heading, text-metric, text-subhead, text-base, text-sm)`
						);
					const marketing = TEXT_MARKETING_BAD.exec(c.value);
					if (marketing !== null)
						emit(
							'typography-tokens',
							c.start,
							`avoid '${marketing[1]}' in workspace UI; marketing display tokens are reserved for the website — use product tokens (text-heading, text-metric, text-subhead)`
						);
					const arbitrary = TEXT_ARBITRARY_BAD.exec(c.value);
					if (arbitrary !== null)
						emit(
							'typography-tokens',
							c.start,
							`avoid arbitrary text token '${arbitrary[1]}'; use typography roles and semantic colour tokens`
						);
					const role = TEXT_ROLE_TOKEN.exec(c.value);
					const leading = role === null ? null : LEADING_TOKEN.exec(c.value);
					if (role !== null && leading !== null)
						emit(
							'typography-tokens',
							c.start,
							`do not pair '${role[1]}' with '${leading[1]}'; typography roles set their own leading`
						);
					const margin = MARGIN_OR_SPACE_BAD.exec(c.value);
					if (margin !== null)
						emit(
							'banned-layout-class',
							c.start,
							`avoid '${margin[1]}'; space siblings with parent gap props (<Stack>, <Inline>, <Cluster>) or <Center>`,
							elementLine
						);
					const viewport = VIEWPORT_UNIT_BAD.exec(c.value);
					if (viewport !== null)
						emit(
							'banned-layout-class',
							c.start,
							`avoid legacy viewport class '${viewport[1]}'; use layout size="fill", <Bound size="viewport">, or dvh/svh`,
							elementLine
						);
					const dark = DARK_PREFIX_BAD.exec(c.value);
					if (dark !== null)
						emit(
							'banned-layout-class',
							c.start,
							`avoid '${dark[1]}'; use semantic theme tokens instead of dark: overrides`,
							elementLine
						);
					const motion = MOTION_OR_WRAP_BAD.exec(c.value);
					if (motion !== null)
						emit(
							'banned-layout-class',
							c.start,
							`avoid '${motion[1]}'; list exact transition properties, use ease-out or subtle opacity/scale, and prefer break-words over break-all`,
							elementLine
						);
					const isSelfSized = node.type === 'Component' && SELF_SIZED_CONTROLS.has(node.name);
					for (const responsive of c.value.matchAll(RESPONSIVE_LAYOUT_BAD)) {
						const token = responsive[1] ?? '';
						if (isSelfSized && SELF_SIZED_CLASS.test(token)) continue;
						emit(
							'banned-layout-class',
							c.start,
							`avoid viewport breakpoint layout class '${token}'; use container-driven layout primitives (<Grid minimum>, <Split>, <Cluster>, <Bound inset>)`,
							elementLine
						);
						break;
					}
					if (node.type === 'Component' && LAYOUT_PRIMITIVES.has(node.name)) {
						for (const prim of c.value.matchAll(PRIMITIVE_LAYOUT_BAD)) {
							const token = prim[1] ?? '';
							if (isSelfSized && SELF_SIZED_CLASS.test(token)) continue;
							emit(
								'banned-layout-class',
								c.start,
								`avoid raw layout class '${token}' on <${node.name}>; pass layout props instead`,
								elementLine
							);
							break;
						}
					}
				}
				if (node.type === 'Component' && TIME_PAIR_CONTAINERS.has(node.name)) {
					const pairedTimes = branchTimeInputs(node.fragment.nodes);
					if (pairedTimes.length >= 2 && pairedTimes[1] !== undefined)
						emit(
							'form-structure',
							pairedTimes[1].start,
							'use <TimeRangeInput> instead of paired <TimeInput> controls',
							elementLine
						);
				}
				if (node.type === 'RegularElement') {
					if (node.name === 'select')
						emit('raw-select', node.start, 'use <Combobox> or <Select> instead of raw <select>');
					if ((node.name === 'b' || node.name === 'strong') && !ctx.inProse)
						emit(
							'typography-tokens',
							node.start,
							`avoid <${node.name}> outside prose/markdown; use typography roles or font-medium`
						);
				} else if (node.type === 'Component') {
					if (node.name === 'Stack') {
						const labels = directChildComponents(node.fragment.nodes, 'Label');
						const controls = directChildComponentsIn(node.fragment.nodes, FORM_CONTROLS);
						if (labels.length === 1 && controls.length === 1 && labels[0] !== undefined)
							emit(
								'form-structure',
								labels[0].start,
								'use <FieldControl label={...}> instead of <Stack><Label>',
								elementLine
							);
					}
					if (node.name === 'Grid' && ctx.inForm && !ctx.inSplit) {
						if (
							findAttr(node, 'tracks') === undefined &&
							findAttr(node, 'minimum') === undefined &&
							directChildComponentsIn(node.fragment.nodes, FORM_FIELDS).length > 0
						)
							emit(
								'form-structure',
								node.start,
								'<Grid> holding form fields defaults to minimum="card"; set minimum="compact" (or tracks) for compact multi-column forms',
								elementLine
							);
					}
					if (SELF_SIZED_CONTROLS.has(node.name)) {
						for (const c of classes) {
							const fixed = SELF_SIZED_CLASS.exec(c.value);
							if (fixed !== null)
								emit(
									'self-sized-control',
									c.start,
									`avoid fixed self-sizing class '${fixed[1]}' on <${node.name}>; size controls from their parent layout`
								);
						}
					}
					if (node.name === 'Chart' && ctx.viewportBoundLine !== undefined)
						emit(
							'chart-viewport',
							node.start,
							'do not wrap <Chart> in <Bound size="viewport">; give charts a bounded panel height (~16–20rem)',
							ctx.viewportBoundLine
						);
					if (ctx.directUnderScroll && (node.name === 'Tabs' || node.name === 'Form' || node.name === 'Board'))
						emit(
							'scroll-ownership',
							node.start,
							`<Scroll> must not directly wrap <${node.name}>`,
							ctx.scrollLine
						);
					if (ctx.scrollLine !== undefined && node.name === 'Scroll' && staticAttr(node, 'axis') !== 'x')
						emit(
							'scroll-ownership',
							node.start,
							'nested vertical <Scroll> inside <Scroll>; keep one scroll owner per axis',
							ctx.scrollLine
						);
					if (
						ctx.scrollLine !== undefined &&
						node.name === 'Table' &&
						!boolAttr(node, 'embedded') &&
						!ctx.inScrollViewportBound
					)
						emit(
							'scroll-ownership',
							node.start,
							'non-embedded <Table> inside <Scroll> must be wrapped in <Bound size="viewport"> or moved outside <Scroll>',
							ctx.scrollLine
						);
					if (node.name === 'Table') {
						const ofAttr = findAttr(node, 'of');
						const colsAttr = findAttr(node, 'columns');
						if (
							ofAttr !== undefined &&
							ofAttr.value !== true &&
							staticAttr(node, 'of') === undefined &&
							colsAttr !== undefined &&
							colsAttr.value !== true &&
							!Array.isArray(colsAttr.value)
						) {
							const arrays: unknown[] = [];
							collectColumnArrays(colsAttr.value.expression, scriptBindings, arrays);
							for (const arrayNode of arrays) {
								const cols = readControlledColumns(arrayNode, colsAttr.start);
								const mergedFlagged = new Set<number>();
								for (let i = 1; i < cols.length; i++) {
									const prev = cols[i - 1];
									const curr = cols[i];
									if (prev?.field === undefined || curr?.field === undefined) continue;
									const pair =
										(prev.field === CURRENCY_COLUMN_FIELD &&
											MONEY_PAIR_COLUMN_FIELDS.has(curr.field)) ||
										(curr.field === CURRENCY_COLUMN_FIELD &&
											MONEY_PAIR_COLUMN_FIELDS.has(prev.field));
									if (pair) {
										const moneyField =
											prev.field === CURRENCY_COLUMN_FIELD ? curr.field : prev.field;
										mergedFlagged.add(prev.field === CURRENCY_COLUMN_FIELD ? i : i - 1);
										emit(
											'controlled-table-kinds',
											curr.start,
											`controlled <Table> declares adjacent '${prev.field}' and '${curr.field}' columns; merge into one '${moneyField}' column with kind: { kind: 'money', currency: '...' }`,
											elementLine
										);
									}
								}
								for (const [i, col] of cols.entries()) {
									if (mergedFlagged.has(i)) continue;
									if (
										col.field !== undefined &&
										TYPED_COLUMN_FIELDS.has(col.field) &&
										!col.hasKind &&
										!col.hasCell &&
										!col.hasAlign &&
										!col.hasSpread
									) {
										emit(
											'controlled-table-kinds',
											col.start,
											`controlled <Table> column '${col.field}' omits kind, cell and align; declare kind (e.g. money, decimal, date), a cell snippet, or align`,
											elementLine
										);
									}
								}
							}
						}
					}
					if (node.name === 'Field' && ctx.formModel !== undefined) {
						const nameAttr = findAttr(node, 'name');
						const fieldName = staticAttr(node, 'name');
						if (
							nameAttr !== undefined &&
							fieldName !== undefined &&
							!fieldsFor(ctx.formModel).has(fieldName)
						)
							emit(
								'unknown-field-name',
								nameAttr.start,
								`<Field name="${fieldName}"> references unknown field '${fieldName}' on model '${ctx.formModel}'`,
								elementLine
							);
					}
					if (node.name === 'AppShell' && staticAttr(node, 'variant') === 'full') {
						const shellLine = lineOf(node.start);
						const scrolls: AST.Component[] = [];
						directBodyScrolls(node.fragment.nodes, scrolls);
						for (const scroll of scrolls)
							if (staticAttr(scroll, 'axis') !== 'x' && !boolAttr(scroll, 'inset'))
								emit(
									'scroll-ownership',
									scroll.start,
									'<Scroll> directly under <AppShell variant="full"> must set inset',
									shellLine
								);
						const table = singleTableBody(node.fragment.nodes);
						if (table !== undefined)
							emit(
								'app-shell-inset',
								node.start,
								'<AppShell variant="full"> wrapping a single <Table> drops page inset; omit variant="full" or wrap in <Bound size="fill" inset>',
								lineOf(table.start)
							);
					}
				}
				const prose = isProseContainer(node, classes);
				let nextFormModel = ctx.formModel;
				if (node.type === 'Component' && node.name === 'Form' && repModel !== undefined) {
					const ofAttr = findAttr(node, 'of');
					if (ofAttr !== undefined) {
						const staticOf = staticAttr(node, 'of');
						nextFormModel = staticOf !== undefined && staticOf in m.models ? staticOf : undefined;
					}
				}
				if (node.type === 'Component' && REGION_BOUNDARIES.has(node.name)) {
					walk(
						node.fragment.nodes,
						{
							...ROOT_CTX,
							inProse: prose,
							skipUntranslated,
							formModel: nextFormModel
						},
						curEnv
					);
				} else {
					const isViewportBound =
						node.type === 'Component' &&
						node.name === 'Bound' &&
						staticAttr(node, 'size') === 'viewport';
					const isVerticalScroll =
						node.type === 'Component' &&
						node.name === 'Scroll' &&
						staticAttr(node, 'axis') !== 'x';
					walk(
						node.fragment.nodes,
						{
							inProse: ctx.inProse || prose,
							skipUntranslated,
							viewportBoundLine: isViewportBound ? lineOf(node.start) : ctx.viewportBoundLine,
							scrollLine: isVerticalScroll ? lineOf(node.start) : ctx.scrollLine,
							directUnderScroll: isVerticalScroll,
							inScrollViewportBound: isVerticalScroll
								? false
								: ctx.inScrollViewportBound || (ctx.scrollLine !== undefined && isViewportBound),
							formModel: nextFormModel,
							inForm: ctx.inForm || (node.type === 'Component' && node.name === 'Form'),
							inSplit: ctx.inSplit || (node.type === 'Component' && node.name === 'Split')
						},
						curEnv
					);
				}
			}
		}
	};
	walk(parsed.success.fragment.nodes, { ...ROOT_CTX, formModel: repModel }, rootTaintEnv);
}

type Span = { readonly start: number; readonly end: number };
type FnSpan = Span & { readonly generator: boolean };
const within = (outer: Span, at: number) => outer.start <= at && at < outer.end;
/** The innermost span holding `at`. */
const innermost = <T extends Span>(spans: readonly T[], at: number) =>
	spans.reduce<T | undefined>(
		(best, s) => (within(s, at) && (best === undefined || s.end - s.start < best.end - best.start) ? s : best),
		undefined
	);
const unwrapEstree = (e: ESTree.Expression): ESTree.Expression => {
	let cur = e;
	while (
		cur.type === 'ParenthesizedExpression' ||
		cur.type === 'ChainExpression' ||
		cur.type === 'TSAsExpression' ||
		cur.type === 'TSTypeAssertion' ||
		cur.type === 'TSNonNullExpression' ||
		cur.type === 'TSSatisfiesExpression'
	) {
		cur = cur.expression;
	}
	return cur;
};
/** `ctx.create.orders`, `ctx.update[model]`, `ctx.transaction`: a write as it is called. */
const WRITE_CALLEE = /^ctx\.(?:transaction|(?:create|update|delete|import|erase)(?:\.\w+|\[.+\]))$/;
const isWriteCall = (e: ESTree.Expression, source: (n: Span) => string): boolean => {
	const inner = unwrapEstree(e);
	return inner.type === 'CallExpression' && WRITE_CALLEE.test(source(inner.callee).replace(/\s+/g, ''));
};
/** A statement that never falls through to the next one: it returns, throws, breaks or continues last. */
const exits = (s: ESTree.Statement): boolean =>
	s.type === 'ReturnStatement' ||
	s.type === 'ThrowStatement' ||
	s.type === 'BreakStatement' ||
	s.type === 'ContinueStatement' ||
	(s.type === 'BlockStatement' && s.body.slice(-1).some(exits));
/** A plain member expression's object and property name (`a.b?.c` → `a.b`, `c`). */
const member = (e: ESTree.Expression) => {
	const inner = e.type === 'ChainExpression' ? e.expression : e;
	return inner.type === 'MemberExpression' && !inner.computed && inner.property.type === 'Identifier'
		? { object: inner.object, name: inner.property.name }
		: undefined;
};

/** One module's code and where it starts in its file (a component's script block sits inside markup). */
type Script = { readonly code: string; readonly offset: number };
export const scripts = (path: string, text: string): readonly Script[] =>
	path.endsWith('.svelte')
		? [...text.matchAll(SCRIPT)].map((m) => ({
				code: m[1] ?? '',
				offset: m.index + m[0].indexOf('>') + 1
			}))
		: [{ code: text, offset: 0 }];

const TOAST_CALLEES = new Set([
	'toast',
	'toast.error',
	'toast.success',
	'toast.info',
	'toast.warning',
	'toast.message'
]);
const NOTICE_PATHS: readonly (readonly PathStep[])[] = [
	[{ kind: 'field', name: 'title' }],
	[{ kind: 'field', name: 'description' }],
	[{ kind: 'field', name: 'link' }, { kind: 'field', name: 'label' }]
];
const TOAST_OPTION_PATHS: readonly (readonly PathStep[])[] = [
	[{ kind: 'field', name: 'description' }],
	[{ kind: 'field', name: 'action' }, { kind: 'field', name: 'label' }]
];

/** Every source finding of `sources` (workspace-relative `src/**` path → text). */
export function sourceRules(
	m: EngineManifest,
	sources: ReadonlyMap<string, string>,
	files: readonly Discovered[]
): Finding[] {
	const out: Finding[] = [];
	const multiLanguage = (m.workspace.languages ?? ['en']).length > 1;
	const declaredMessageKeys = new Set(Object.keys(m.messages ?? {}));
	const isUntranslatedNoticeText = (raw: string): boolean =>
		isUntranslatedRawText(raw) && !declaredMessageKeys.has(raw) && !FRAMEWORK_KEYS.has(raw);
	const hasMessages = m.messages !== undefined && Object.keys(m.messages).length > 0;
	const messageRefs: MessageRefs | undefined = hasMessages
		? { strings: new Set<string>(), prefixes: new Set<string>() }
		: undefined;
	const catalogPaths = new Set<string>();
	if (messageRefs !== undefined) {
		for (const [k, v] of Object.entries(m)) {
			if (k !== 'messages' && k !== 'locales') collectManifestStrings(v, messageRefs.strings);
		}
		for (const f of files) {
			if (f.role === 'messages' || f.role === 'locale') catalogPaths.add(f.path);
		}
		for (const p of sources.keys()) {
			if (CATALOG_PATH.test(p)) catalogPaths.add(p);
		}
	}
	for (const [path, text] of sources) {
		const isCatalog = catalogPaths.has(path);
		const isServer = !path.endsWith('.svelte') && !path.startsWith('src/agent/skill/');
		const lines = text.split('\n');
		const lineOf = (at: number) => text.slice(0, at).split('\n').length;
		for (const { code, offset } of scripts(path, text)) {
			const { program, errors } = parseSync(`${path}.ts`, code);
			if (errors.length > 0) continue; // the bundle and type stages name a syntax error
			const at = (rule: string, node: Span, message: string) => {
				const line = lineOf(offset + node.start);
				if (isSuppressed(lines, rule, line)) return;
				out.push({ code: `check/${rule}`, path, line, message: `${path}:${line}: ${message}` });
			};
			const atFilePos = (rule: string, fileOffset: number, message: string, extraLine?: number) => {
				const line = lineOf(fileOffset);
				if (isSuppressed(lines, rule, line, extraLine)) return;
				out.push({ code: `check/${rule}`, path, line, message: `${path}:${line}: ${message}` });
			};
			const toastEnv =
				multiLanguage && !isCatalog
					? buildScriptEnv(program.body, isUntranslatedRawText, offset, true)
					: undefined;
			const notifyEnv =
				multiLanguage && !isCatalog && isServer
					? buildScriptEnv(program.body, isUntranslatedNoticeText, offset, true)
					: undefined;
			const source = (n: Span) => code.slice(n.start, n.end);
			const functions: FnSpan[] = [],
				tries: Span[] = [],
				throws: Span[] = [],
				loops: Span[] = [],
				iterationValues = new Map<Span, string>(),
				setLookups: { span: Span; value: string }[] = [],
				yields: number[] = [],
				writes: number[] = [],
				branches: (readonly [Span, Span])[] = [],
				exited: Span[] = [],
				reads: Span[] = [],
				batchCallbacks: Span[] = [],
				batchQueries: Span[] = [],
				writeCalls: { readonly span: Span; readonly keyed: boolean }[] = [],
				transactions: Span[] = [],
				externalIo: number[] = [];
			const fn = (n: Span & { readonly generator: boolean }) =>
				void functions.push({ start: n.start, end: n.end, generator: n.generator });
			const loop = (n: { readonly body: Span }) => void loops.push(n.body);
			new Visitor({
				FunctionDeclaration: fn,
				FunctionExpression: fn,
				ArrowFunctionExpression: fn,
				TryStatement: (n) => {
					if (n.handler !== null) tries.push(n.block);
				},
				ThrowStatement: (n) => void throws.push(n),
				ExpressionStatement: (n) => {
					if (!path.endsWith('.svelte')) return;
					const inner = unwrapEstree(n.expression);
					if (
						(inner.type === 'YieldExpression' &&
							inner.delegate &&
							inner.argument !== null &&
							inner.argument !== undefined &&
							isWriteCall(inner.argument, source)) ||
						(inner.type === 'AwaitExpression' && isWriteCall(inner.argument, source))
					)
						at(
							'write-outcome-ignored',
							n,
							'a write answers an outcome that may be held for approval (pending); assign, return, or inspect the outcome instead of discarding it'
						);
				},
				Literal: (n) => {
					if (messageRefs !== undefined && !isCatalog && typeof n.value === 'string' && n.value !== '')
						messageRefs.strings.add(n.value);
				},
				TemplateLiteral: (n) => {
					if (messageRefs === undefined || isCatalog) return;
					const first = n.quasis[0];
					const head = first?.value.cooked ?? first?.value.raw ?? '';
					if (n.expressions.length === 0) {
						if (head !== '') messageRefs.strings.add(head);
					} else {
						addMessagePrefix(head, messageRefs.prefixes);
					}
				},
				BinaryExpression: (n) => {
					if (
						messageRefs !== undefined &&
						!isCatalog &&
						n.operator === '+' &&
						n.left.type === 'Literal' &&
						typeof n.left.value === 'string'
					)
						addMessagePrefix(n.left.value, messageRefs.prefixes);
				},
				YieldExpression: (n) => {
					if (!n.delegate) return;
					yields.push(n.start);
					const call = n.argument;
					if (call?.type === 'CallExpression' && isWriteCall(call, source)) writes.push(n.start);
				},
				IfStatement: (n) => {
					if (n.alternate !== null) branches.push([n.consequent, n.alternate]);
					else if (exits(n.consequent)) exited.push(n.consequent);
				},
				ConditionalExpression: (n) => void branches.push([n.consequent, n.alternate]),
				ForStatement: loop,
				ForInStatement: loop,
				ForOfStatement: loop,
				WhileStatement: loop,
				DoWhileStatement: loop,
				LogicalExpression: (n) => {
					const left = member(n.left), right = member(n.right);
					const set = left && member(left.object), before = right && member(right.object);
					if (
						n.operator === '??' &&
						left?.name === right?.name &&
						set?.name === 'set' &&
						before?.name === 'before' &&
						source(set.object) === source(before.object)
					)
						at('set-before', n, `${source(n)}: read ${source(set.object)}.after.${left?.name}`);
				},
				Property: (n) => {
					const key =
						!n.computed && n.key.type === 'Identifier'
							? n.key.name
							: n.key.type === 'Literal' && typeof n.key.value === 'string'
								? n.key.value
								: undefined;
					if (key === 'in' || key === 'or') {
						// Querying once per group of keys is already a batched read.
						const projection = n.value.type === 'CallExpression' ? member(n.value.callee) : undefined;
						const keys = projection?.name === 'map' ? projection.object : n.value;
						if (keys.type === 'Identifier') setLookups.push({ span: n, value: keys.name });
					}
					if (key !== 'order_by' || n.value.type !== 'ArrayExpression') return;
					const bare = n.value.elements.find(
						(el) => el?.type === 'Literal' && typeof el.value === 'string'
					);
					if (bare !== undefined)
						at(
							'order-by-shape',
							n.value,
							"order_by takes { <field>: 'asc' | 'desc' } entries (e.g. [{ created_at: 'desc' }]), not bare field strings"
						);
				},
				CallExpression: (n) => {
					const callee = source(n.callee).replace(/\s+/g, '');
					if (isCtxQueryCall(n) === 'query') {
						reads.push(n);
						if (n.arguments.length >= 2) {
							batchQueries.push(n);
							const cb = n.arguments[1];
							if (cb?.type === 'FunctionExpression' || cb?.type === 'ArrowFunctionExpression')
								batchCallbacks.push(cb);
						}
					}
					if (EXTERNAL_IO.test(callee)) externalIo.push(n.start);
					if (toastEnv !== undefined && TOAST_CALLEES.has(callee) && n.arguments.length >= 1) {
						const callLine = lineOf(offset + n.start);
						const firstTaint = collapse(evalExpr(n.arguments[0], toastEnv, undefined, offset + n.start));
						if (firstTaint.kind === 'dirty')
							atFilePos(
								'untranslated-text',
								firstTaint.witness.start,
								`${callee}(...) contains untranslated static text '${firstTaint.witness.preview}'; use ctx.t(...) instead`,
								callLine
							);
						if (n.arguments.length >= 2) {
							const optsVal = evalExpr(n.arguments[1], toastEnv, undefined, offset + n.start);
							for (const p of TOAST_OPTION_PATHS) {
								const taint = extractPath(optsVal, p);
								if (taint.kind === 'dirty')
									atFilePos(
										'untranslated-text',
										taint.witness.start,
										`${callee}(...) options contain untranslated static text '${taint.witness.preview}'; use ctx.t(...) instead`,
										callLine
									);
							}
						}
					}
					if (notifyEnv !== undefined && callee === 'ctx.notify' && n.arguments.length >= 1) {
						const callLine = lineOf(offset + n.start);
						const argVal = evalExpr(n.arguments[0], notifyEnv, undefined, offset + n.start);
						const itemVal = argVal.kind === 'arr' ? (argVal.objElem ?? argVal.elem) : argVal;
						for (const p of NOTICE_PATHS) {
							const taint = extractPath(itemVal, p);
							if (taint.kind === 'dirty')
								atFilePos(
									'untranslated-text',
									taint.witness.start,
									`ctx.notify(...) contains untranslated static text '${taint.witness.preview}'; use a declared message key or msg(key, values)`,
									callLine
								);
						}
					}
					if (callee === 'ctx.ai.sys_2.infer' && n.arguments.length >= 1) {
						const arg = n.arguments[0];
						const req = arg !== undefined && arg.type !== 'SpreadElement' ? unwrapEstree(arg) : undefined;
						if (req?.type === 'ObjectExpression') {
							let hasSpread = false;
							let mode: string | undefined;
							let needsMulti = false;
							for (const prop of req.properties) {
								if (prop.type === 'SpreadElement') {
									hasSpread = true;
									break;
								}
								const key = propName(prop.key, prop.computed);
								if (key === 'mode') {
									const val = unwrapEstree(prop.value);
									if (val.type === 'Literal' && typeof val.value === 'string') mode = val.value;
								} else if (key === 'tools' || key === 'initial' || key === 'files' || key === 'rules') {
									needsMulti = true;
								}
							}
							if (!hasSpread && mode === 'multi' && !needsMulti)
								at(
									'ai-infer-mode',
									n,
									"ctx.ai.sys_2.infer uses mode: 'multi' without tools, initial, files or rules; use mode: 'single' for single-shot structured output"
								);
						}
					}
					if (callee === 'ctx.transaction') transactions.push(n);
					if (WRITE_CALLEE.test(callee)) writeCalls.push({ span: n, keyed: n.arguments.length >= 2 });
					if (path.endsWith('.svelte') && callee === '$derived' && n.arguments.length === 1) {
						const arg = n.arguments[0];
						if (arg?.type === 'AwaitExpression') {
							const method = isCtxQueryCall(arg.argument);
							if (method !== undefined)
								at(
									'inline-query',
									arg,
									`do not await a ctx.${method} read inline inside $derived(...); bind the read itself, const q = $derived(<the read>), and read q.current, q.loading and q.error`
								);
						}
					}
					const name = member(n.callee)?.name;
					// Effect.map and Effect.flatMap consume a single value. Only the collection
					// operators repeat. forEach accepts both data-first and piped forms.
					const effectIterator = callee === 'Effect.forEach' || callee === 'Effect.reduce';
					const body = effectIterator
						? n.arguments.find((arg) => arg.type === 'FunctionExpression' || arg.type === 'ArrowFunctionExpression')
						: n.arguments[0];
					if (
						name !== undefined &&
						ITERATORS.has(name) &&
						(!callee.startsWith('Effect.') || effectIterator) &&
						(body?.type === 'FunctionExpression' || body?.type === 'ArrowFunctionExpression')
					) {
						loops.push(body);
						const value = body.params[callee === 'Effect.reduce' ? 1 : 0];
						if (value?.type === 'Identifier') iterationValues.set(body, value.name);
					}
				}
			}).visit(program);
			// two writes with nothing yielded between them (not the two arms of one if or ?:, nor after a branch that exits) commit apart: a transaction commits together
			const apart = (a: number, b: number) =>
				branches.some(([x, y]) => (within(x, a) && within(y, b)) || (within(y, a) && within(x, b))) ||
				exited.some((x) => within(x, a) && !within(x, b));
			for (const [i, a] of writes.entries()) {
				const b = writes[i + 1];
				if (b === undefined || innermost(functions, a) !== innermost(functions, b) || apart(a, b)) continue;
				if (!yields.some((y) => y > a && y < b && innermost(functions, y) === innermost(functions, a)))
					at('write-split', { start: b, end: b + 1 }, 'these writes commit one after another, so the first can stand alone: give them to one ctx.transaction([…]) to commit together');
			}
			for (const t of tries) {
				const owner = innermost(functions, t.start);
				if (yields.some((y) => within(t, y) && innermost(functions, y) === owner))
					at(
						'try-yield',
						t,
						'a failed yield* ends the body; try/catch never sees it: recover with Effect.catch/catchTag on the yielded Effect'
					);
			}
			if (isServer) {
				for (const r of reads) {
					const ownerFn = innermost(functions, r.start);
					if (loops.some((l) => {
						if (!within(l, r.start) || innermost(functions, l.start) !== ownerFn) return false;
						const item = iterationValues.get(l);
						return !setLookups.some(({span, value}) => value === item && within(r, span.start) && innermost(functions, span.start) === ownerFn);
					}))
						at(
							'read-in-loop',
							r,
							'avoid ctx.query.<model> inside a loop (N+1); read the batch once with `in` or use 2-arg batched ctx.query.<model>(read, onBatch)'
						);
				}
				for (const bq of batchQueries) {
					if (batchCallbacks.some((cb) => within(cb, bq.start)))
						at(
							'nested-batch-query',
							bq,
							'nested 2-arg batched ctx.query.<model>(read, onBatch) is not allowed; use a 1-arg batch lookup (`in`) inside onBatch'
						);
				}
				for (const { span, keyed } of writeCalls) {
					// (the writes given to a transaction commit with it: the transaction itself is what may be in a loop)
					if (transactions.some((t) => t.start < span.start && within(t, span.start))) continue;
					const ownerFn = innermost(functions, span.start);
					const enclosingLoop = loops.find(
						(l) => within(l, span.start) && innermost(functions, l.start) === ownerFn
					);
					if (enclosingLoop === undefined) continue;
					const hasKeyedExternalIo =
						keyed &&
						externalIo.some(
							(pos) => within(enclosingLoop, pos) && innermost(functions, pos) === ownerFn
						);
					if (!hasKeyedExternalIo)
						at(
							'write-in-loop',
							span,
							'avoid a write inside a loop (O(N) commits); collect the rows and write them in one batch, or process batches in 2-arg ctx.query.<model>(read, onBatch)'
						);
				}
				for (const th of throws) {
					const ownerFn = innermost(functions, th.start);
					if (ownerFn?.generator === true)
						at(
							'throw-in-body',
							th,
							'do not throw inside a generator body; fail with yield* ctx.refuse(...) or yield* Effect.fail(...)'
						);
				}
			}
		}
		if (path.endsWith('.svelte')) {
			for (const match of text.matchAll(CHART_TAG)) {
				const attrs = match[1] ?? '';
				const ofMatch = /\bof\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(attrs);
				const modelName = ofMatch?.[1] ?? ofMatch?.[2];
				if (modelName === undefined || !(modelName in m.models)) continue;
				const ySingle = /\by\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(attrs);
				const yList = /\by\s*=\s*\{\s*\[([^\]]+)\]\s*\}/.exec(attrs);
				const measures =
					ySingle !== null
						? [ySingle[1] ?? ySingle[2] ?? '']
						: yList !== null
							? [...(yList[1] ?? '').matchAll(/["']([^"']+)["']/g)].map((k) => k[1] ?? '')
							: [];
				const bad = measures.find((measure) => measure !== '' && !CHART_MEASURE.test(measure));
				if (bad !== undefined) {
					const line = lineOf(match.index);
					if (!isSuppressed(lines, 'chart-measure', line))
						out.push({
							code: 'check/chart-measure',
							path,
							line,
							message: `${path}:${line}: <Chart of="${modelName}"> expects y to be 'count' or '<sum|avg|min|max>.<field>' (got '${bad}')`
						});
				}
			}
			const repMatch = REP_PATH.exec(path);
			const repModel =
				repMatch?.[1] !== undefined && repMatch[1] in m.models ? repMatch[1] : undefined;
			checkSvelteMarkup(
				path,
				text,
				lineOf,
				lines,
				out,
				multiLanguage,
				m,
				repModel,
				isCatalog ? undefined : messageRefs
			);
		}
	}
	checkSyncAndCronHygiene(m, sources, out);
	checkFlatOptionalCustomFields(m, sources, files, out);
	if (messageRefs !== undefined && m.messages !== undefined) {
		const catalogPath =
			files.find((f) => f.role === 'messages')?.path ??
			[...sources.keys()].find((p) => /\/\+messages\.ts$/.test(p)) ??
			'src/i18n/+messages.ts';
		const catalogText = sources.get(catalogPath);
		const catalogLines = catalogText === undefined ? [] : catalogText.split('\n');
		const keyLines =
			catalogText === undefined ? new Map<string, number>() : catalogKeyLines(catalogPath, catalogText);
		const fileAllowed =
			catalogLines.length > 0 && lineAllows(catalogLines[0] ?? '', 'unused-message-key');
		const prefixes = [...messageRefs.prefixes];
		for (const key of Object.keys(m.messages)) {
			if (isConventionMessageKey(m, key)) continue;
			if (messageRefs.strings.has(key)) continue;
			if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
			const keyLine = keyLines.get(key);
			if (fileAllowed || isSuppressed(catalogLines, 'unused-message-key', keyLine)) continue;
			out.push({
				code: 'check/unused-message-key',
				path: catalogPath,
				...(keyLine === undefined ? {} : { line: keyLine }),
				message:
					keyLine === undefined
						? `${catalogPath}: message key '${key}' is never referenced in workspace sources`
						: `${catalogPath}:${keyLine}: message key '${key}' is never referenced in workspace sources`
			});
		}
	}
	return out;
}

const resolveRelativeTs = (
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

const reachableModules = (
	sources: ReadonlyMap<string, string>,
	entry: string
): readonly { readonly path: string; readonly code: string; readonly program: ESTree.Program }[] => {
	const out: { readonly path: string; readonly code: string; readonly program: ESTree.Program }[] = [];
	const seen = new Set<string>([entry]);
	const queue = [entry];
	for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
		const code = sources.get(current);
		if (code === undefined) continue;
		const { program, errors } = parseSync(`${current}.ts`, code);
		if (errors.length > 0) continue;
		out.push({ path: current, code, program });
		for (const stmt of program.body) {
			if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
				const target = resolveRelativeTs(sources, current, stmt.source.value);
				if (target !== undefined && !seen.has(target)) {
					seen.add(target);
					queue.push(target);
				}
			} else if (
				(stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') &&
				stmt.exportKind !== 'type' &&
				stmt.source !== null &&
				stmt.source !== undefined
			) {
				const target = resolveRelativeTs(sources, current, stmt.source.value);
				if (target !== undefined && !seen.has(target)) {
					seen.add(target);
					queue.push(target);
				}
			}
		}
	}
	return out;
};

const expandCronField = (field: string, min: number, max: number): Set<number> => {
	const values = new Set<number>();
	for (const part of field.split(',')) {
		const [rawRange = '', rawStep] = part.split('/');
		const step = rawStep === undefined ? 1 : Number(rawStep);
		if (!Number.isInteger(step) || step < 1) continue;
		let start: number;
		let end: number;
		if (rawRange === '*') {
			start = min;
			end = max;
		} else if (rawRange.includes('-')) {
			const [a, b] = rawRange.split('-').map(Number);
			if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b)) continue;
			start = a;
			end = b;
		} else {
			const single = Number(rawRange);
			if (!Number.isInteger(single)) continue;
			start = single;
			end = rawStep === undefined ? single : max;
		}
		for (let v = Math.max(min, start); v <= Math.min(max, end); v += step) values.add(v);
	}
	return values;
};

const isPollingCron = (cron: string): boolean => {
	const fields = cron.trim().split(/\s+/);
	const [minuteField = '', hourField = '', dayField = '', monthField = ''] = fields;
	if (fields.length < 5 || dayField !== '*' || monthField !== '*') return false;
	const minutes = expandCronField(minuteField, 0, 59);
	const hours = expandCronField(hourField, 0, 23);
	return minutes.size >= 4 && hours.size >= 4;
};

const isDailyOrFasterCron = (cron: string): boolean => {
	const fields = cron.trim().split(/\s+/);
	return fields.length >= 5 && fields[2] === '*' && fields[3] === '*';
};

const declarationLine = (program: ESTree.Program, text: string, callee: string): number => {
	const lineOf = (at: number) => text.slice(0, at).split('\n').length;
	for (const stmt of program.body) {
		if (stmt.type === 'ExportDefaultDeclaration') {
			const decl = stmt.declaration;
			if (
				decl.type === 'CallExpression' &&
				decl.callee.type === 'Identifier' &&
				decl.callee.name === callee
			)
				return lineOf(stmt.start);
		}
	}
	let found: number | undefined;
	new Visitor({
		CallExpression: (n) => {
			if (found === undefined && n.callee.type === 'Identifier' && n.callee.name === callee)
				found = lineOf(n.start);
		}
	}).visit(program);
	return found ?? 1;
};

function checkSyncAndCronHygiene(
	m: EngineManifest,
	sources: ReadonlyMap<string, string>,
	out: Finding[]
): void {
	for (const [path, text] of sources) {
		const lines = text.split('\n');
		const syncMatch = SYNC_PATH.exec(path);
		if (syncMatch !== null) {
			const model = syncMatch[1];
			const syncName = syncMatch[2];
			const spec =
				model !== undefined && syncName !== undefined
					? m.exposures[model]?.syncs?.[syncName]
					: undefined;
			const def =
				spec !== undefined && spec.with !== 'file'
					? (m.integrations[spec.with] ?? SYSTEM.integrations[spec.with])
					: undefined;
			if (spec !== undefined && spec.with !== 'file' && spec.read === true && def !== undefined && driver_of(def).read === 'cursor') {
				const mods = reachableModules(sources, path);
				let checksUnchanged = false;
				let queriesLocalDb = false;
				for (const mod of mods) {
					const source = (n: Span) => mod.code.slice(n.start, n.end);
					new Visitor({
						Identifier: (n) => {
							if (n.name === 'local_unchanged') checksUnchanged = true;
						},
						Literal: (n) => {
							if (n.value === 'local_unchanged') checksUnchanged = true;
						},
						CallExpression: (n) => {
							const callee = source(n.callee).replace(/\s+/g, '');
							if (LOCAL_QUERY_IO.test(callee)) queriesLocalDb = true;
						}
					}).visit(mod.program);
				}
				const entryProgram = mods[0]?.program;
				const line = entryProgram === undefined ? 1 : declarationLine(entryProgram, text, 'sync');
				if (queriesLocalDb && !checksUnchanged && !isSuppressed(lines, 'sync-unchanged', line, 1))
					out.push({
						code: 'check/sync-unchanged',
						path,
						line,
						message: `${path}:${line}: remote read sync '${model}.${syncName}' queries local records without checking local_unchanged; skip workspace reads when local_unchanged is true and upstream is quiet`
					});
			}
			continue;
		}
		const autoMatch = AUTOMATION_PATH.exec(path);
		if (autoMatch === null) continue;
		const name = autoMatch[1];
		const spec = name === undefined ? undefined : m.automations[name];
		if (spec === undefined) continue;
		const crons = (spec.on ?? []).filter(
			(on): on is Extract<NonNullable<typeof spec.on>[number], { readonly cron: string }> =>
				'cron' in on
		);
		if (crons.length === 0) continue;
		const mods = reachableModules(sources, path);
		const entryProgram = mods[0]?.program;
		const line = entryProgram === undefined ? 1 : declarationLine(entryProgram, text, 'automation');
		for (const trigger of crons) {
			if (isPollingCron(trigger.cron) && !isSuppressed(lines, 'cron-polling', line, 1))
				out.push({
					code: 'check/cron-polling',
					path,
					line,
					message: `${path}:${line}: cron '${trigger.cron}' wakes every <=15m; use a declarative time trigger, filtered write trigger, ctx.schedule, or +<sync>.sync.ts instead`
				});
		}
		if (
			crons.some(
				(trigger) =>
					trigger.rest === undefined &&
					typeof trigger.zone !== 'object' &&
					isDailyOrFasterCron(trigger.cron)
			)
		) {
			let usesLocalData = false;
			let usesExternalWallIo = false;
			for (const mod of mods) {
				const source = (n: Span) => mod.code.slice(n.start, n.end);
				new Visitor({
					CallExpression: (n) => {
						const callee = source(n.callee).replace(/\s+/g, '');
						if (EXTERNAL_WALL_IO.test(callee)) usesExternalWallIo = true;
						if (LOCAL_DATA_IO.test(callee)) usesLocalData = true;
					}
				}).visit(mod.program);
			}
			if (usesLocalData && !usesExternalWallIo && !isSuppressed(lines, 'cron-missing-rest', line, 1))
				out.push({
					code: 'check/cron-missing-rest',
					path,
					line,
					message: `${path}:${line}: workspace-data cron '${name}' omits rest; declare rest (e.g. rest: '24h') so idle tenants stay asleep`
				});
		}
	}
}

const fieldPropertyLine = (path: string, text: string, fieldName: string): number | undefined => {
	const { program, errors } = parseSync(`${path}.ts`, text);
	if (errors.length > 0) return undefined;
	let found: number | undefined;
	new Visitor({
		Property: (n) => {
			if (found !== undefined) return;
			if (propName(n.key, n.computed) === fieldName) found = text.slice(0, n.start).split('\n').length;
		}
	}).visit(program);
	return found;
};

function checkFlatOptionalCustomFields(
	m: EngineManifest,
	sources: ReadonlyMap<string, string>,
	files: readonly Discovered[],
	out: Finding[]
): void {
	const modelPathOf = (model: string) =>
		files.find((f) => f.role === 'model' && f.name === model)?.path ??
		[...sources.keys()].find((p) => p.endsWith(`/${model}/+model.ts`)) ??
		`src/data/model/${model}/+model.ts`;
	for (const [model, spec] of Object.entries(m.models)) {
		const enumSiblings = Object.entries(spec.fields)
			.filter(([, field]) => field.kind === 'enum')
			.map(([fieldName]) => fieldName);
		if (enumSiblings.length === 0) continue;
		const path = modelPathOf(model);
		const text = sources.get(path);
		const lines = text === undefined ? [] : text.split('\n');
		for (const [f, k] of Object.entries(spec.fields)) {
			const resolved = k.kind === 'custom' ? m.custom_fields[k.of]?.shape : k;
			const objectShape =
				resolved?.kind === 'object'
					? resolved
					: resolved?.kind === 'json' && resolved.shape?.kind === 'object'
						? resolved.shape
						: undefined;
			if (objectShape === undefined) continue;
			const inner = Object.values(objectShape.fields);
			if (inner.length < 6 || !inner.every((sub) => sub.optional === true)) continue;
			const line = text === undefined ? undefined : fieldPropertyLine(path, text, f);
			if (
				lines.length > 0 &&
				(isSuppressed(lines, 'flat-optional-custom-field', line, 1) ||
					isSuppressed(lines, 'schema/flat-optional-custom-field', line, 1))
			)
				continue;
			const by = enumSiblings[0] ?? 'kind';
			out.push({
				code: 'schema/flat-optional-custom-field',
				path,
				...(line === undefined ? {} : { line }),
				message:
					line === undefined
						? `${path}: ${f}: object field has ${inner.length} all-optional inner fields beside sibling enum '${by}'; declare a discriminated { kind: 'union', by: '${by}', arms: { ... } } shape`
						: `${path}:${line}: ${f}: object field has ${inner.length} all-optional inner fields beside sibling enum '${by}'; declare a discriminated { kind: 'union', by: '${by}', arms: { ... } } shape`
			});
		}
	}
}

