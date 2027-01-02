// The source checks: foot-guns whose types pass and whose runtime is wrong, read from each `src/**` module's syntax
// (a component's `<script>` blocks included) with the parser the bundle stage uses, plus static Svelte markup guards.
// A `try` around a `yield*`, a read in a write callback's loop, `set ?? before`, two writes one after another (separate
// commits) and UX/layout invariants on `.svelte` files.
import { posix } from 'node:path';
import { Schema } from 'effect';
import type { AST } from 'svelte/compiler';
import { Visitor, type ESTree } from 'vite';
import { resolvePolicyExtends, type EngineManifest } from '@norbital-ai/fuselage/engine';
import { driver_of, framework_keys, narrowerThan, SYSTEM } from '@norbital-ai/fuselage/tooling';
import { isVerifySpecPath } from '@norbital-ai/host-api';
import type { Discovered } from '../discover.ts';
import { ALLOWED_PURE_PACKAGES, lintPureKernel, scanImports } from '../../verify/spec-lint.ts';
import { FRESH, type Kept } from './kept.ts';
import { Finding } from './rules.ts';
import {
	dotted,
	isRecord,
	isSuppressed,
	resolveImport,
	syntaxOf,
	unwrap as unwrapExpr,
	walk as walkSyntax,
	type Sources,
	type Syntax
} from './syntax.ts';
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
const EXTERNAL_IO =
	/^ctx\.(?:request|send|web\.\w+|ai\.(?:sys_1|sys_2|embed)(?:\.\w+)?|browser\.\w+|geo\.\w+)$/;
const EXTERNAL_WALL_IO = /^ctx\.(?:request|send|notify|web\.\w+|browser\.\w+)$/;
const LOCAL_QUERY_IO = /^ctx\.query(?:\.\w+|\[.+\])$/;
const LOCAL_DATA_IO =
	/^(?:ctx\.(?:query|create|update|delete|import|erase)(?:\.\w+|\[.+\])|ctx\.transaction)$/;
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
const MARGIN_OR_SPACE_BAD =
	/(?:^|[\s:'"`])(-?(?:mt|mb|ml|mr|my|mx|ms|me|space-x|space-y)-(?:\d+(?:\.\d+)?|px|auto|\[[^\s'"`]+\]))(?=$|[\s'"`])/;
const VIEWPORT_UNIT_BAD =
	/(?:^|[\s:'"`])((?:min-|max-)?(?:h|w)-screen|(?:min-|max-)?(?:h|w)-\[[^\s'"`\]]*\d+(?:\.\d+)?v[hw][^\s'"`\]]*\])(?=$|[\s'"`])/;
const DARK_PREFIX_BAD = /(?:^|[\s'"`])(dark:[^\s'"`]+)/;
const MOTION_OR_WRAP_BAD = /(?:^|[\s:'"`])(transition-all|ease-in|scale-0|break-all)(?=$|[\s'"`])/;
const RESPONSIVE_LAYOUT_BAD =
	/(?:^|[\s'"`])((?:sm|md|lg|xl|2xl):(?:flex|inline-flex|flex-(?:row|col|wrap|nowrap|1|auto|initial|none)|grid|inline-grid|grid-cols-[^\s'"`]+|col-span-[^\s'"`]+|row-span-[^\s'"`]+|gap-[^\s'"`]+|p[xytrblse]?-[^\s'"`]+|w-[^\s'"`]+|min-w-[^\s'"`]+|max-w-[^\s'"`]+|h-[^\s'"`]+|min-h-[^\s'"`]+|max-h-[^\s'"`]+))(?=$|[\s'"`])/g;
const PRIMITIVE_LAYOUT_BAD =
	/(?:^|[\s:'"`])(flex|inline-flex|flex-col|flex-row|flex-1|grow|grid|inline-grid|grid-cols-[^\s'"`]+|gap-(?:[xy]-)?[^\s'"`]+|items-[^\s'"`]+|justify-[^\s'"`]+|self-[^\s'"`]+|place-[^\s'"`]+|divide-[^\s'"`]+|h-full|h-dvh|(?:h|w)-\[[^\s'"`]+\])(?=$|[\s'"`])/g;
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
const SELF_SIZED_CONTROLS = new Set([
	'Input',
	'Combobox',
	'TimeInput',
	'Bound',
	'Picker',
	'DateInput',
	'TimeRangeInput',
	'MoneyInput',
	'PhoneInput',
	'PointInput',
	'Textarea',
	'TagsInput'
]);
const RAW_INPUT_ALLOWED_TYPES = new Set(['hidden', 'file', 'color', 'range']);
const INTERACTIVE_FORM_CONTROLS = new Set([
	'Input',
	'Textarea',
	'Combobox',
	'Select',
	'TimeInput',
	'TimeRangeInput',
	'DateInput',
	'Picker',
	'Editor',
	'MoneyInput',
	'PhoneInput',
	'PointInput',
	'TagsInput',
	'Field',
	'FieldControl'
]);
const HOVER_REVEAL_OPACITY =
	/(?:^|[\s:'"`])(?:group-hover(?:\/[^\s:'"`]+)?:|hover:)opacity-100(?=$|[\s'"`])/;
const HOVER_REVEAL_HIDDEN =
	/(?:^|[\s:'"`])group-hover(?:\/[^\s:'"`]+)?:(?:flex|inline-flex|block|grid)(?=$|[\s'"`])/;
const CLASS_OPACITY_ZERO = /(?:^|[\s:'"`])opacity-0(?=$|[\s'"`])/;
const CLASS_HIDDEN = /(?:^|[\s:'"`])hidden(?=$|[\s'"`])/;
const CLASS_HOVER_NONE = /\(hover:\s*none\)|hover:none/;
const CLASS_TEXT_METRIC = /(?:^|[\s:'"`])text-metric(?=$|[\s'"`])/;
const CLASS_TRUNCATE = /(?:^|[\s:'"`])truncate(?=$|[\s'"`])/;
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
const TEXT_MARKETING_BAD =
	/(?:^|[\s:'"`])(text-(?:marketing-(?:display|title|section)|display|title|section))(?=$|[\s'"`])/;
const TEXT_ARBITRARY_BAD = /(?:^|[\s:'"`])(text-\[[^\s'"`]*)/;
const TEXT_ROLE_TOKEN =
	/(?:^|[\s:'"`])(text-(?:meta|overline|label|caption|heading|metric|subhead|body|eyebrow|lede|marketing-(?:display|title|section)))(?=$|[\s'"`])/;
const LEADING_TOKEN = /(?:^|[\s:'"`])(leading-[^\s'"`]+)/;
const RAW_UNICODE_ICON = /[▲▼ℹ⚠]/;
const SELF_SIZED_CLASS =
	/(?:^|[\s:'"`])((?:w|h)-(?:\d+(?:\.\d+)?|\[[^\s'"`]*)|min-(?:w|h)-(?:[1-9]\d*(?:\.\d+)?|\[[^\s'"`]*))(?=$|[\s'"`])/;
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
type StrChunk = { readonly value: string; readonly start: number };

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

const staticNumberAttr = (el: AnyElement, name: string): number | undefined => {
	const text = staticAttr(el, name);
	if (text !== undefined && text.trim() !== '') {
		const n = Number(text);
		return Number.isFinite(n) ? n : undefined;
	}
	const a = findAttr(el, name);
	if (a === undefined || a.value === true || Array.isArray(a.value)) return undefined;
	const expr: unknown = a.value.expression;
	if (isRecord(expr) && expr.type === 'Literal' && typeof expr.value === 'number')
		return expr.value;
	if (
		isRecord(expr) &&
		expr.type === 'UnaryExpression' &&
		expr.operator === '-' &&
		isRecord(expr.argument) &&
		expr.argument.type === 'Literal' &&
		typeof expr.argument.value === 'number'
	)
		return -expr.argument.value;
	return undefined;
};

const hasDescendantComponentIn = (
	nodes: readonly FragmentNode[],
	names: ReadonlySet<string>
): boolean => {
	for (const node of nodes) {
		if (node.type === 'SnippetBlock') continue;
		if (node.type === 'Component' && names.has(node.name)) return true;
		if (
			(node.type === 'Component' || node.type === 'RegularElement') &&
			hasDescendantComponentIn(node.fragment.nodes, names)
		)
			return true;
		if (node.type === 'IfBlock') {
			if (hasDescendantComponentIn(node.consequent.nodes, names)) return true;
			if (node.alternate !== null && hasDescendantComponentIn(node.alternate.nodes, names))
				return true;
		} else if (node.type === 'EachBlock') {
			if (hasDescendantComponentIn(node.body.nodes, names)) return true;
			if (node.fallback !== undefined && hasDescendantComponentIn(node.fallback.nodes, names))
				return true;
		} else if (node.type === 'KeyBlock') {
			if (hasDescendantComponentIn(node.fragment.nodes, names)) return true;
		}
	}
	return false;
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
		(PROSE_COMPONENTS.has(el.name) || el.name.endsWith('Markdown') || el.name.endsWith('Prose'))) ||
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
	return (
		sig.length === 1 &&
		only !== undefined &&
		only.type === 'Component' &&
		only.name === 'EmptyState'
	);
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
		if (
			a !== undefined &&
			(only.alternate === null || b !== undefined || isEmptyOrStateOnly(only.alternate.nodes))
		)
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
	if (prefix.length >= 2 && (prefix.includes('.') || prefix.endsWith('_') || prefix.endsWith('-')))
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
				if (
					fieldName === undefined ||
					autoSpec.input === undefined ||
					!Object.hasOwn(autoSpec.input, fieldName)
				)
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
			typeof val?.cooked === 'string' ? val.cooked : typeof val?.raw === 'string' ? val.raw : '';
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
		if (
			node.value.every(
				(part) => isRecord(part) && part.type === 'Text' && typeof part.data === 'string'
			)
		) {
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

const catalogKeyLines = ({ scripts: [script], lineOf }: Syntax): ReadonlyMap<string, number> => {
	const map = new Map<string, number>();
	if (script?.ok !== true) return map;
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
	}).visit(script.program);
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

export const readControlledColumns = (
	arrayNode: unknown,
	fallbackStart: number
): ControlledColumn[] => {
	if (
		!isRecord(arrayNode) ||
		arrayNode.type !== 'ArrayExpression' ||
		!Array.isArray(arrayNode.elements)
	)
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
	{ text, lines, lineOf, markup }: Syntax,
	out: Finding[],
	multiLanguage: boolean,
	m: EngineManifest,
	repModel: string | undefined,
	messageRefs: MessageRefs | undefined
): void {
	if (markup === undefined) return;
	if (messageRefs !== undefined) collectMarkupMessageRefs(markup.fragment, messageRefs);
	const modelFieldsCache = new Map<string, ReadonlySet<string>>();
	const fieldsFor = (model: string): ReadonlySet<string> => {
		const hit = modelFieldsCache.get(model);
		if (hit !== undefined) return hit;
		const computed = validFieldsForModel(m, model);
		modelFieldsCache.set(model, computed);
		return computed;
	};
	const scriptBindings = scriptVariableBindings(markup.instance);
	const rootTaintEnv = buildScriptEnv(
		isRecord(markup.instance?.content) ? markup.instance.content.body : undefined,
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
			} else if (
				node.type === 'RegularElement' ||
				node.type === 'SvelteElement' ||
				node.type === 'KeyBlock'
			) {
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
	walkDataViews(markup.fragment.nodes, undefined);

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
				if (
					multiLanguage &&
					isRecord(node.declaration) &&
					Array.isArray(node.declaration.declarations)
				) {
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
					nextVars.set(
						node.context.name,
						elemSummary(evalExpr(node.expression, curEnv, undefined, node.start))
					);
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
					if (
						a.type !== 'Attribute' ||
						a.value === true ||
						a.name === 'class' ||
						a.name.endsWith('_class')
					)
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
								if (
									multiLanguage &&
									!skipUntranslated &&
									isTranslatableAttr &&
									isUntranslatedRawText(part.data)
								) {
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
								if (!/^on[a-z_]/i.test(a.name))
									checkInlineQueries(part.expression, part.start, false);
								if (multiLanguage && !skipUntranslated && isTranslatableAttr)
									emitDirtyExpr(
										part.expression,
										part.start,
										`attribute ${a.name}`,
										elementLine,
										curEnv
									);
							}
						}
					} else {
						const strs: StrChunk[] = [];
						exprStrings(a.value.expression, strs, a.start, false);
						for (const s of strs) checkUnicode(s);
						if (!/^on[a-z_]/i.test(a.name)) checkInlineQueries(a.value.expression, a.start, false);
						if (multiLanguage && !skipUntranslated) {
							if (isTranslatableAttr)
								emitDirtyExpr(
									a.value.expression,
									a.start,
									`attribute ${a.name}`,
									elementLine,
									curEnv
								);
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
					if (CLASS_TEXT_METRIC.test(c.value) && CLASS_TRUNCATE.test(c.value))
						emit(
							'mobile-layout-collapse',
							c.start,
							'never truncate numeric text-metric figures; allow wrapping or single-column reflow instead',
							elementLine
						);
				}
				const combinedClasses = classes.map((c) => c.value).join(' ');
				if (
					combinedClasses !== '' &&
					!boolAttr(node, 'data-hover-reveal') &&
					!CLASS_HOVER_NONE.test(combinedClasses) &&
					((CLASS_OPACITY_ZERO.test(combinedClasses) &&
						HOVER_REVEAL_OPACITY.test(combinedClasses)) ||
						(CLASS_HIDDEN.test(combinedClasses) && HOVER_REVEAL_HIDDEN.test(combinedClasses)))
				)
					emit(
						'hover-only-affordance',
						classes[0]?.start ?? node.start,
						'hover-only reveal is unreachable on touch; add data-hover-reveal or keep a touch-visible affordance',
						elementLine
					);
				const dblClick = findAttr(node, 'ondblclick');
				if (dblClick !== undefined && findAttr(node, 'onclick') === undefined)
					emit(
						'hover-only-affordance',
						dblClick.start,
						'ondblclick alone is unreliable on touch; provide a tap (onclick) or button alternative',
						elementLine
					);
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
						emit(
							'raw-select',
							node.start,
							'use <Combobox>, or <SegmentedControl> for a few choices, instead of raw <select>'
						);
					if (node.name === 'textarea')
						emit(
							'raw-input',
							node.start,
							'use <Textarea> from @norbital-ai/ui instead of raw <textarea> so iOS 16px floor and touch sizing stay consistent'
						);
					if (node.name === 'input') {
						const inputType = staticAttr(node, 'type')?.toLowerCase();
						if (inputType === undefined || !RAW_INPUT_ALLOWED_TYPES.has(inputType))
							emit(
								'raw-input',
								node.start,
								'use <Input>, <Checkbox>, or <Editor> from @norbital-ai/ui instead of raw <input> so mobile keyboards and touch sizing stay consistent'
							);
					}
					if ((node.name === 'b' || node.name === 'strong') && !ctx.inProse)
						emit(
							'typography-tokens',
							node.start,
							`avoid <${node.name}> outside prose/markdown; use typography roles or font-medium`
						);
				} else if (node.type === 'Component') {
					if (node.name === 'Input') {
						const inputType = staticAttr(node, 'type')?.toLowerCase();
						const inputMode = staticAttr(node, 'inputmode')?.toLowerCase();
						if (inputType === 'number' && findAttr(node, 'inputmode') === undefined)
							emit(
								'input-ergonomics',
								node.start,
								'set inputmode ("decimal" or "numeric") on <Input type="number"> or use <Editor> / <MoneyInput> for proper mobile keypads',
								elementLine
							);
						if (inputType === 'search' && findAttr(node, 'enterkeyhint') === undefined)
							emit(
								'input-ergonomics',
								node.start,
								'set enterkeyhint="search" on <Input type="search"> so mobile keyboards label the action key',
								elementLine
							);
						if (
							(inputType === 'email' || inputType === 'url') &&
							findAttr(node, 'autocapitalize') === undefined
						)
							emit(
								'input-ergonomics',
								node.start,
								`set autocapitalize="none" on <Input type="${inputType}"> so mobile keyboards do not auto-capitalize`,
								elementLine
							);
						const minVal = staticNumberAttr(node, 'min');
						if (
							(inputMode === 'decimal' || inputMode === 'numeric') &&
							minVal !== undefined &&
							minVal < 0
						)
							emit(
								'input-ergonomics',
								node.start,
								'iOS decimal/numeric keypads omit "-"; use <Editor> / <MoneyInput> (built-in ± sign toggle) or signed text entry when min < 0',
								elementLine
							);
					}
					if (
						node.name === 'Columns' &&
						staticAttr(node, 'collapse') === 'none' &&
						(staticNumberAttr(node, 'count') ?? 0) >= 3 &&
						hasDescendantComponentIn(node.fragment.nodes, INTERACTIVE_FORM_CONTROLS)
					)
						emit(
							'mobile-layout-collapse',
							node.start,
							'avoid collapse="none" on 3+ column <Columns> with form controls (crushes inputs on phones); use collapse="compact" or <Grid minimum="compact">',
							elementLine
						);
					if (
						node.name === 'Grid' &&
						boolAttr(node, 'data-metrics') &&
						hasDescendantComponentIn(node.fragment.nodes, INTERACTIVE_FORM_CONTROLS)
					)
						emit(
							'mobile-layout-collapse',
							node.start,
							'do not put data-metrics on a <Grid> containing form controls; data-metrics shrinks tracks to 8rem on phones',
							elementLine
						);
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
					if (
						ctx.directUnderScroll &&
						(node.name === 'Tabs' || node.name === 'Form' || node.name === 'Board')
					)
						emit(
							'scroll-ownership',
							node.start,
							`<Scroll> must not directly wrap <${node.name}>`,
							ctx.scrollLine
						);
					if (
						ctx.scrollLine !== undefined &&
						node.name === 'Scroll' &&
						staticAttr(node, 'axis') !== 'x'
					)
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
						node.type === 'Component' && node.name === 'Scroll' && staticAttr(node, 'axis') !== 'x';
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
	walk(markup.fragment.nodes, { ...ROOT_CTX, formModel: repModel }, rootTaintEnv);
}

type Span = { readonly start: number; readonly end: number };
type FnSpan = Span & { readonly generator: boolean };
const within = (outer: Span, at: number) => outer.start <= at && at < outer.end;
/** The innermost span holding `at`. */
const innermost = <T extends Span>(spans: readonly T[], at: number) =>
	spans.reduce<T | undefined>(
		(best, s) =>
			within(s, at) && (best === undefined || s.end - s.start < best.end - best.start) ? s : best,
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
	return (
		inner.type === 'CallExpression' && WRITE_CALLEE.test(source(inner.callee).replace(/\s+/g, ''))
	);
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
	return inner.type === 'MemberExpression' &&
		!inner.computed &&
		inner.property.type === 'Identifier'
		? { object: inner.object, name: inner.property.name }
		: undefined;
};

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
	[
		{ kind: 'field', name: 'link' },
		{ kind: 'field', name: 'label' }
	]
];
const TOAST_OPTION_PATHS: readonly (readonly PathStep[])[] = [
	[{ kind: 'field', name: 'description' }],
	[
		{ kind: 'field', name: 'action' },
		{ kind: 'field', name: 'label' }
	]
];

/** One file's findings, and the declared message keys and key prefixes it names. */
const FileFindings = Schema.Struct({
	findings: Schema.Array(Finding),
	keys: Schema.Array(Schema.String),
	prefixes: Schema.Array(Schema.String)
});

/** Every source finding of `sources` (workspace-relative `src/**` path → text). */
export function sourceRules(
	m: EngineManifest,
	sources: Sources,
	files: readonly Discovered[],
	kept: Kept = FRESH
): Finding[] {
	const all: Finding[] = [];
	const multiLanguage = (m.workspace.languages ?? ['en']).length > 1;
	const declaredMessageKeys = new Set(Object.keys(m.messages ?? {}));
	const isUntranslatedNoticeText = (raw: string): boolean =>
		isUntranslatedRawText(raw) && !declaredMessageKeys.has(raw) && !FRAMEWORK_KEYS.has(raw);
	const hasMessages = m.messages !== undefined && Object.keys(m.messages).length > 0;
	const allRefs: MessageRefs | undefined = hasMessages
		? { strings: new Set<string>(), prefixes: new Set<string>() }
		: undefined;
	const catalogPaths = new Set<string>();
	if (allRefs !== undefined) {
		for (const [k, v] of Object.entries(m)) {
			if (k !== 'messages' && k !== 'locales') collectManifestStrings(v, allRefs.strings);
		}
		for (const f of files) {
			if (f.role === 'messages' || f.role === 'locale') catalogPaths.add(f.path);
		}
		for (const p of sources.keys()) {
			if (CATALOG_PATH.test(p)) catalogPaths.add(p);
		}
	}
	const inFile = (path: string, text: string, isCatalog: boolean): typeof FileFindings.Type => {
		const out: Finding[] = [];
		const messageRefs: MessageRefs = { strings: new Set(), prefixes: new Set() };
		const isServer = !path.endsWith('.svelte') && !path.startsWith('src/agent/skill/');
		const syntax = syntaxOf(sources, path),
			{ lines, lineOf } = syntax;
		for (const { ok, code, offset, program } of syntax.scripts) {
			if (!ok) continue; // the bundle and type stages name a syntax error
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
					if (!isCatalog && typeof n.value === 'string' && n.value !== '')
						messageRefs.strings.add(n.value);
				},
				TemplateLiteral: (n) => {
					if (isCatalog) return;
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
					const left = member(n.left),
						right = member(n.right);
					const set = left && member(left.object),
						before = right && member(right.object);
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
						const projection =
							n.value.type === 'CallExpression' ? member(n.value.callee) : undefined;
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
						const firstTaint = collapse(
							evalExpr(n.arguments[0], toastEnv, undefined, offset + n.start)
						);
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
						const req =
							arg !== undefined && arg.type !== 'SpreadElement' ? unwrapEstree(arg) : undefined;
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
								} else if (
									key === 'tools' ||
									key === 'initial' ||
									key === 'files' ||
									key === 'rules'
								) {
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
					if (WRITE_CALLEE.test(callee))
						writeCalls.push({ span: n, keyed: n.arguments.length >= 2 });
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
						? n.arguments.find(
								(arg) => arg.type === 'FunctionExpression' || arg.type === 'ArrowFunctionExpression'
							)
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
				branches.some(
					([x, y]) => (within(x, a) && within(y, b)) || (within(y, a) && within(x, b))
				) || exited.some((x) => within(x, a) && !within(x, b));
			for (const [i, a] of writes.entries()) {
				const b = writes[i + 1];
				if (b === undefined || innermost(functions, a) !== innermost(functions, b) || apart(a, b))
					continue;
				if (
					!yields.some((y) => y > a && y < b && innermost(functions, y) === innermost(functions, a))
				)
					at(
						'write-split',
						{ start: b, end: b + 1 },
						'these writes commit one after another, so the first can stand alone: give them to one ctx.transaction([…]) to commit together'
					);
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
					if (
						loops.some((l) => {
							if (!within(l, r.start) || innermost(functions, l.start) !== ownerFn) return false;
							const item = iterationValues.get(l);
							return !setLookups.some(
								({ span, value }) =>
									value === item &&
									within(r, span.start) &&
									innermost(functions, span.start) === ownerFn
							);
						})
					)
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
				syntax,
				out,
				multiLanguage,
				m,
				repModel,
				isCatalog ? undefined : messageRefs
			);
		}
		return {
			findings: out,
			keys: [...messageRefs.strings].filter((key) => declaredMessageKeys.has(key)),
			prefixes: [...messageRefs.prefixes]
		};
	};
	for (const [path, text] of sources) {
		if (isVerifySpecPath(path)) continue;
		const isCatalog = catalogPaths.has(path);
		const found = kept.answer(
			FileFindings,
			['source', path, syntaxOf(sources, path).digest, String(isCatalog)],
			() => inFile(path, text, isCatalog)
		);
		all.push(...found.findings);
		for (const key of found.keys) allRefs?.strings.add(key);
		for (const prefix of found.prefixes) allRefs?.prefixes.add(prefix);
	}
	checkSyncAndCronHygiene(m, sources, kept, all);
	checkFlatOptionalCustomFields(m, sources, files, all);
	checkVerifiedServices(sources, files, all);
	checkActorScopedVerdicts(m, sources, files, all);
	checkClosedPolicyGrants(m, sources, files, all);
	if (allRefs !== undefined && m.messages !== undefined) {
		const catalogPath =
			files.find((f) => f.role === 'messages')?.path ??
			[...sources.keys()].find((p) => /\/\+messages\.ts$/.test(p)) ??
			'src/i18n/+messages.ts';
		const catalogSyntax = syntaxOf(sources, catalogPath),
			catalogLines = catalogSyntax.lines;
		const keyLines = catalogKeyLines(catalogSyntax);
		const fileAllowed = isSuppressed(catalogLines, 'unused-message-key', 1);
		const prefixes = [...allRefs.prefixes];
		for (const key of Object.keys(m.messages)) {
			if (isConventionMessageKey(m, key)) continue;
			if (allRefs.strings.has(key)) continue;
			if (prefixes.some((prefix) => key.startsWith(prefix))) continue;
			const keyLine = keyLines.get(key);
			if (fileAllowed || isSuppressed(catalogLines, 'unused-message-key', keyLine)) continue;
			all.push({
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
	return all;
}

/** What the sync and cron rules ask of a module. */
const ModuleFacts = Schema.Struct({
	/** The modules it brings in as code. */
	links: Schema.Array(Schema.String),
	/** The line `sync(…)` or `automation(…)` is called on. */
	sync: Schema.Number,
	automation: Schema.Number,
	checksUnchanged: Schema.Boolean,
	queriesLocalDb: Schema.Boolean,
	usesLocalData: Schema.Boolean,
	usesExternalWallIo: Schema.Boolean
});
const moduleFacts = (sources: Sources, path: string): typeof ModuleFacts.Type => {
	const {
		scripts: [script],
		lineOf
	} = syntaxOf(sources, path);
	const facts = {
		links: new Array<string>(),
		sync: 1,
		automation: 1,
		checksUnchanged: false,
		queriesLocalDb: false,
		usesLocalData: false,
		usesExternalWallIo: false
	};
	if (script?.ok !== true) return facts;
	const { code, program } = script;
	for (const stmt of program.body)
		if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type')
			facts.links.push(stmt.source.value);
		else if (
			(stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') &&
			stmt.exportKind !== 'type' &&
			stmt.source !== null &&
			stmt.source !== undefined
		)
			facts.links.push(stmt.source.value);
	new Visitor({
		Identifier: (n) => {
			if (n.name === 'local_unchanged') facts.checksUnchanged = true;
		},
		Literal: (n) => {
			if (n.value === 'local_unchanged') facts.checksUnchanged = true;
		},
		CallExpression: (n) => {
			const callee = code.slice(n.callee.start, n.callee.end).replace(/\s+/g, '');
			if (LOCAL_QUERY_IO.test(callee)) facts.queriesLocalDb = true;
			if (LOCAL_DATA_IO.test(callee)) facts.usesLocalData = true;
			if (EXTERNAL_WALL_IO.test(callee)) facts.usesExternalWallIo = true;
		}
	}).visit(program);
	facts.sync = declarationLine(program, lineOf, 'sync');
	facts.automation = declarationLine(program, lineOf, 'automation');
	return facts;
};
/** A module and every one it brings in, itself first. */
const reached = (
	sources: Sources,
	kept: Kept,
	entry: string
): readonly [typeof ModuleFacts.Type, ...(typeof ModuleFacts.Type)[]] => {
	const factsOf = (path: string) =>
		kept.answer(ModuleFacts, ['module', path, syntaxOf(sources, path).digest], () =>
			moduleFacts(sources, path)
		);
	const first = factsOf(entry),
		found: [typeof ModuleFacts.Type, ...(typeof ModuleFacts.Type)[]] = [first],
		seen = new Set([entry]);
	const follow = (from: string, { links }: typeof ModuleFacts.Type): void => {
		for (const link of links) {
			const target = resolveImport(sources, from, link);
			if (target === undefined || seen.has(target)) continue;
			seen.add(target);
			const facts = factsOf(target);
			found.push(facts);
			follow(target, facts);
		}
	};
	follow(entry, first);
	return found;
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
			if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b))
				continue;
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

const declarationLine = (
	program: ESTree.Program,
	lineOf: Syntax['lineOf'],
	callee: string
): number => {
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
	sources: Sources,
	kept: Kept,
	out: Finding[]
): void {
	for (const path of sources.keys()) {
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
			if (
				spec !== undefined &&
				spec.with !== 'file' &&
				spec.read === true &&
				def !== undefined &&
				driver_of(def).read === 'cursor'
			) {
				const mods = reached(sources, kept, path),
					{ lines } = syntaxOf(sources, path),
					line = mods[0].sync;
				if (
					mods.some((mod) => mod.queriesLocalDb) &&
					!mods.some((mod) => mod.checksUnchanged) &&
					!isSuppressed(lines, 'sync-unchanged', line, 1)
				)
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
		const mods = reached(sources, kept, path),
			{ lines } = syntaxOf(sources, path),
			line = mods[0].automation;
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
			if (
				mods.some((mod) => mod.usesLocalData) &&
				!mods.some((mod) => mod.usesExternalWallIo) &&
				!isSuppressed(lines, 'cron-missing-rest', line, 1)
			)
				out.push({
					code: 'check/cron-missing-rest',
					path,
					line,
					message: `${path}:${line}: workspace-data cron '${name}' omits rest; declare rest (e.g. rest: '24h') so idle tenants stay asleep`
				});
		}
	}
}

const fieldPropertyLine = (
	{ scripts: [script], lineOf }: Syntax,
	fieldName: string
): number | undefined => {
	if (script?.ok !== true) return undefined;
	let found: number | undefined;
	new Visitor({
		Property: (n) => {
			if (found !== undefined) return;
			if (propName(n.key, n.computed) === fieldName) found = lineOf(n.start);
		}
	}).visit(script.program);
	return found;
};

function checkFlatOptionalCustomFields(
	m: EngineManifest,
	sources: Sources,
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
		const syntax = syntaxOf(sources, path),
			{ lines } = syntax;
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
			const line = fieldPropertyLine(syntax, f);
			if (
				isSuppressed(lines, 'flat-optional-custom-field', line, 1) ||
				isSuppressed(lines, 'schema/flat-optional-custom-field', line, 1)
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

const SERVER_DECL_ROLES = new Set([
	'model',
	'automation',
	'policy',
	'sync',
	'integration_definition',
	'custom_field'
]);

const collectValueImports = (sources: Sources, path: string): readonly string[] => {
	const out: string[] = [];
	const { scripts } = syntaxOf(sources, path);
	for (const script of scripts) {
		if (!script.ok) continue;
		for (const stmt of script.program.body) {
			if (stmt.type === 'ImportDeclaration') {
				if (stmt.importKind === 'type') continue;
				if (
					stmt.specifiers.length > 0 &&
					stmt.specifiers.every((s) => s.type === 'ImportSpecifier' && s.importKind === 'type')
				)
					continue;
				const target = resolveImport(sources, path, stmt.source.value);
				if (target !== undefined) out.push(target);
			} else if (
				(stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') &&
				stmt.exportKind !== 'type' &&
				stmt.source !== null &&
				stmt.source !== undefined
			) {
				const target = resolveImport(sources, path, stmt.source.value);
				if (target !== undefined) out.push(target);
			}
		}
	}
	return out;
};

const reachableValueModules = (sources: Sources, roots: readonly string[]): Set<string> => {
	const seen = new Set<string>();
	const queue = [...roots];
	while (queue.length > 0) {
		const cur = queue.shift();
		if (cur === undefined) continue;
		for (const next of collectValueImports(sources, cur)) {
			if (!seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return seen;
};

const WINDOW_DOM_PROPS = new Set([
	'addEventListener',
	'removeEventListener',
	'location',
	'localStorage',
	'sessionStorage',
	'matchMedia',
	'open',
	'print',
	'history',
	'requestAnimationFrame',
	'cancelAnimationFrame',
	'getComputedStyle',
	'innerWidth',
	'innerHeight',
	'devicePixelRatio',
	'navigator',
	'document',
	'scrollTo',
	'scrollBy',
	'dispatchEvent',
	'postMessage',
	'setTimeout',
	'clearTimeout',
	'setInterval',
	'clearInterval'
]);

const DOCUMENT_DOM_PROPS = new Set([
	'createElement',
	'createElementNS',
	'createTextNode',
	'querySelector',
	'querySelectorAll',
	'getElementById',
	'getElementsByClassName',
	'getElementsByTagName',
	'body',
	'head',
	'documentElement',
	'addEventListener',
	'removeEventListener',
	'cookie',
	'title',
	'activeElement',
	'visibilityState',
	'fonts',
	'execCommand',
	'styleSheets'
]);

const BROWSER_IDENTIFIERS = new Set([
	'navigator',
	'localStorage',
	'sessionStorage',
	'HTMLElement',
	'HTMLInputElement',
	'HTMLCanvasElement',
	'Element',
	'SVGElement',
	'CanvasRenderingContext2D',
	'WebGLRenderingContext',
	'WebGL2RenderingContext',
	'Worker',
	'SharedWorker',
	'FileReader',
	'Blob',
	'FormData',
	'ResizeObserver',
	'IntersectionObserver',
	'MutationObserver',
	'requestAnimationFrame',
	'cancelAnimationFrame',
	'matchMedia',
	'getComputedStyle',
	'CustomEvent',
	'AudioContext',
	'MediaRecorder',
	'BroadcastChannel',
	'indexedDB',
	'DOMParser',
	'Image',
	'Intl',
	'self'
]);

const isNonUiPackage = (specifier: string): boolean =>
	ALLOWED_PURE_PACKAGES.has(specifier) ||
	specifier === 'effect' ||
	specifier.startsWith('effect/') ||
	specifier === '@norbital-ai/fuselage' ||
	specifier === '@norbital-ai/fuselage/errors';

const inspectModule = (
	path: string,
	text: string
): {
	readonly hasRuntimeExport: boolean;
	readonly hasFunctionExport: boolean;
	readonly isDirectUiOrBrowser: boolean;
	readonly usesServerIo: boolean;
} => {
	const scanned = scanImports(path, text);
	const program = scanned.program;
	if (!isRecord(program) || !Array.isArray(program['body'])) {
		return {
			hasRuntimeExport: false,
			hasFunctionExport: false,
			isDirectUiOrBrowser: false,
			usesServerIo: false
		};
	}
	let hasRuntimeExport = false;
	let hasFunctionExport = false;
	for (const stmt of program['body']) {
		if (!isRecord(stmt)) continue;
		if (stmt['type'] === 'ExportDefaultDeclaration') {
			hasRuntimeExport = true;
			const d = stmt['declaration'];
			if (
				isRecord(d) &&
				(d['type'] === 'FunctionDeclaration' ||
					d['type'] === 'FunctionExpression' ||
					d['type'] === 'ArrowFunctionExpression')
			)
				hasFunctionExport = true;
		} else if (stmt['type'] === 'ExportNamedDeclaration' && stmt['exportKind'] !== 'type') {
			const d = stmt['declaration'];
			if (isRecord(d)) {
				if (d['type'] === 'FunctionDeclaration') {
					hasRuntimeExport = true;
					hasFunctionExport = true;
				} else if (d['type'] === 'VariableDeclaration' && Array.isArray(d['declarations'])) {
					hasRuntimeExport = true;
					for (const item of d['declarations']) {
						if (
							isRecord(item) &&
							isRecord(item['init']) &&
							(item['init']['type'] === 'ArrowFunctionExpression' ||
								item['init']['type'] === 'FunctionExpression' ||
								item['init']['type'] === 'CallExpression')
						)
							hasFunctionExport = true;
					}
				} else if (d['type'] === 'ClassDeclaration') {
					hasRuntimeExport = true;
				}
			} else if (
				Array.isArray(stmt['specifiers']) &&
				stmt['specifiers'].some((s) => isRecord(s) && s['exportKind'] !== 'type')
			) {
				hasRuntimeExport = true;
			}
		}
	}
	if (!hasRuntimeExport) {
		return {
			hasRuntimeExport: false,
			hasFunctionExport: false,
			isDirectUiOrBrowser: false,
			usesServerIo: false
		};
	}

	let isDirectUiOrBrowser =
		path.endsWith('.worker.ts') ||
		scanned.dynamicImports.length > 0 ||
		scanned.packageImports.some((imp) => !isNonUiPackage(imp.specifier)) ||
		scanned.relativeImports.some(
			(imp) =>
				imp.specifier.endsWith('.svelte') ||
				imp.specifier.endsWith('.svelte.ts') ||
				imp.specifier.endsWith('.svelte.js') ||
				imp.specifier.endsWith('.worker.ts') ||
				imp.specifier.endsWith('.worker.js') ||
				/(?:^|\/)\+messages\.(?:ts|js)$/.test(imp.specifier)
		);

	// Client-only UI type/i18n imports (`PageContext`, `@norbital-ai/ui`, `svelte`, `MessageKey`) also mark UI helpers
	if (!isDirectUiOrBrowser) {
		for (const stmt of program['body']) {
			if (!isRecord(stmt) || stmt['type'] !== 'ImportDeclaration') continue;
			const src = stmt['source'];
			if (!isRecord(src) || typeof src['value'] !== 'string') continue;
			const spec = src['value'];
			if (
				spec === '@norbital-ai/ui' ||
				spec.startsWith('@norbital-ai/ui/') ||
				spec === '@norbital-ai/fuselage/page' ||
				spec === 'svelte' ||
				spec.startsWith('svelte/') ||
				/(?:^|\/)\+messages\.(?:ts|js)$/.test(spec)
			) {
				isDirectUiOrBrowser = true;
				break;
			}
			if (spec === '@norbital-ai/fuselage' && Array.isArray(stmt['specifiers'])) {
				for (const item of stmt['specifiers']) {
					if (
						isRecord(item) &&
						isRecord(item['imported']) &&
						item['imported']['name'] === 'MessageKey'
					) {
						isDirectUiOrBrowser = true;
						break;
					}
				}
				if (isDirectUiOrBrowser) break;
			}
		}
	}

	let usesServerIo = scanned.packageImports.some(
		(imp) => !ALLOWED_PURE_PACKAGES.has(imp.specifier)
	);

	walkSyntax(program, (node) => {
		const type = node['type'];
		if (typeof type === 'string' && (type.startsWith('TS') || type === 'TSTypeAnnotation')) {
			return false;
		}
		if (type === 'MemberExpression') {
			const chain = dotted(node);
			if (chain !== undefined) {
				if (chain.startsWith('ctx.') || chain.startsWith('Effect.')) {
					usesServerIo = true;
					if (chain.startsWith('ctx.')) isDirectUiOrBrowser = true;
				}
				if (chain === 'URL.createObjectURL' || chain === 'URL.revokeObjectURL') {
					isDirectUiOrBrowser = true;
				}
				const dot = chain.indexOf('.');
				if (dot > 0) {
					const head = chain.slice(0, dot);
					const rest = chain.slice(dot + 1);
					const prop = rest.includes('.') ? rest.slice(0, rest.indexOf('.')) : rest;
					if (head === 'window' && WINDOW_DOM_PROPS.has(prop)) isDirectUiOrBrowser = true;
					else if (head === 'document' && DOCUMENT_DOM_PROPS.has(prop)) isDirectUiOrBrowser = true;
					else if (BROWSER_IDENTIFIERS.has(head)) isDirectUiOrBrowser = true;
				}
			}
		} else if (type === 'NewExpression' && isRecord(node['callee'])) {
			const callee = node['callee'];
			if (
				callee['type'] === 'Identifier' &&
				typeof callee['name'] === 'string' &&
				BROWSER_IDENTIFIERS.has(callee['name'])
			) {
				isDirectUiOrBrowser = true;
			} else if (callee['type'] === 'MemberExpression') {
				const chain = dotted(callee);
				if (chain !== undefined && chain.startsWith('Intl.')) isDirectUiOrBrowser = true;
			}
		} else if (type === 'CallExpression' && isRecord(node['callee'])) {
			const callee = node['callee'];
			if (
				callee['type'] === 'Identifier' &&
				typeof callee['name'] === 'string' &&
				(BROWSER_IDENTIFIERS.has(callee['name']) || callee['name'] === 'fetch')
			) {
				isDirectUiOrBrowser = true;
			}
		} else if (type === 'YieldExpression') {
			usesServerIo = true;
		}
	});

	return { hasRuntimeExport, hasFunctionExport, isDirectUiOrBrowser, usesServerIo };
};

function checkVerifiedServices(
	sources: Sources,
	files: readonly Discovered[],
	out: Finding[]
): void {
	// 1. Transitive zero-dep purity and determinism on every `service`-role module
	const resolveSource = (fromRel: string, specifier: string) => {
		const target = resolveImport(sources, fromRel, specifier);
		if (target === undefined) return undefined;
		const text = sources.get(target);
		return text === undefined ? undefined : { path: target, text };
	};
	for (const file of files) {
		if (file.role !== 'service') continue;
		const text = sources.get(file.path);
		if (text === undefined) continue;
		const { lines } = syntaxOf(sources, file.path);
		for (const diag of lintPureKernel(file.path, text, { resolveSource })) {
			const rule = diag.code.replace(/^check\//, '');
			if (isSuppressed(lines, rule, diag.line, 1)) continue;
			out.push({
				code: diag.code,
				path: diag.path,
				...(diag.line === undefined ? {} : { line: diag.line }),
				message: diag.message
			});
		}
	}

	// 2. Enforce strictly UI/client-only `src/lib/`: server declarations and services cannot import `src/lib/**`
	const serverRoots = files
		.filter((f) => SERVER_DECL_ROLES.has(f.role) || f.role === 'service')
		.map((f) => f.path);
	const reachedByServer = reachableValueModules(sources, serverRoots);
	const flaggedServerLib = new Set<string>();

	for (const path of reachedByServer) {
		if (!path.startsWith('src/lib/')) continue;
		const { lines } = syntaxOf(sources, path);
		if (isSuppressed(lines, 'server-imports-lib', 1)) continue;
		flaggedServerLib.add(path);
		out.push({
			code: 'check/server-imports-lib',
			path,
			line: 1,
			message: `${path}:1: src/lib/ is strictly UI/client-only and cannot be imported by server declarations or services; move pure domain logic to src/service/<domain>/+service.ts (+verify.tla.ts) or thin shared ctx I/O to src/service/<domain>/io.ts`
		});
	}

	// 3. Flag non-UI domain `.ts` modules left under `src/lib/` (including client-only pure domain engines)
	const libInfo = new Map<string, ReturnType<typeof inspectModule>>();
	const uiLibPaths = new Set<string>();
	for (const [path, text] of sources) {
		if (!path.startsWith('src/lib/')) continue;
		if (path.endsWith('.svelte') || path.endsWith('.svelte.ts') || path.endsWith('.worker.ts')) {
			uiLibPaths.add(path);
			continue;
		}
		if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue;
		const info = inspectModule(path, text);
		libInfo.set(path, info);
		if (info.isDirectUiOrBrowser) uiLibPaths.add(path);
	}
	// Propagate UI/browser status transitively across `src/lib/` value imports
	let propagated = true;
	while (propagated) {
		propagated = false;
		for (const path of libInfo.keys()) {
			if (uiLibPaths.has(path)) continue;
			if (collectValueImports(sources, path).some((target) => uiLibPaths.has(target))) {
				uiLibPaths.add(path);
				propagated = true;
			}
		}
	}
	for (const [path, info] of libInfo) {
		if (flaggedServerLib.has(path)) continue;
		if (!info.hasFunctionExport || uiLibPaths.has(path)) continue;
		const { lines } = syntaxOf(sources, path);
		if (isSuppressed(lines, 'shared-logic-outside-service', 1)) continue;
		out.push({
			code: 'check/shared-logic-outside-service',
			path,
			line: 1,
			message: `${path}:1: non-UI domain logic in src/lib/ must live in src/service/<domain>/+service.ts with a sibling +verify.tla.ts; src/lib/ is strictly for UI components, runes stores, and browser/Intl adapters`
		});
	}

	// 4. Flag orphaned pure non-ctx modules parked under `src/service/` outside `+service.ts`
	const serviceRoots = files.filter((f) => f.role === 'service').map((f) => f.path);
	const reachedByService = reachableValueModules(sources, serviceRoots);
	for (const [path, text] of sources) {
		if (
			!path.startsWith('src/service/') ||
			!path.endsWith('.ts') ||
			path.endsWith('.d.ts') ||
			isVerifySpecPath(path) ||
			path.endsWith('/+service.ts')
		)
			continue;
		if (reachedByService.has(path)) continue;
		const { lines } = syntaxOf(sources, path);
		if (isSuppressed(lines, 'shared-logic-outside-service', 1)) continue;
		const info = inspectModule(path, text);
		if (info.hasFunctionExport && !info.usesServerIo) {
			out.push({
				code: 'check/shared-logic-outside-service',
				path,
				line: 1,
				message: `${path}:1: pure non-ctx module under src/service/ is not imported by any +service.ts; move its exports into +service.ts with a sibling +verify.tla.ts`
			});
		}
	}
}

const isFunctionNode = (node: unknown): node is Record<string, unknown> =>
	isRecord(node) &&
	(node['type'] === 'FunctionExpression' ||
		node['type'] === 'ArrowFunctionExpression' ||
		node['type'] === 'FunctionDeclaration');

/**
 * `access/actor-scoped-verdict`: rejects `verdict` JS callbacks referencing `ctx.actor.*` on any policy
 * assigned to an automation, webhook, or sync (sync-only policies allow `ctx.actor.instance`).
 */
function checkActorScopedVerdicts(
	m: EngineManifest,
	sources: Sources,
	files: readonly Discovered[],
	out: Finding[]
): void {
	const systemPolicies = new Map<
		string,
		{ readonly allowInstance: boolean; readonly owners: string[] }
	>();
	const record = (policy: string, owner: string, allowInstance: boolean) => {
		const prev = systemPolicies.get(policy);
		if (prev === undefined) {
			systemPolicies.set(policy, { allowInstance, owners: [owner] });
		} else {
			systemPolicies.set(policy, {
				allowInstance: prev.allowInstance && allowInstance,
				owners: [...prev.owners, owner]
			});
		}
	};
	for (const [name, auto] of Object.entries(m.automations)) {
		for (const p of auto.policies) record(p, `automation '${name}'`, false);
	}
	for (const [name, intSpec] of Object.entries(m.integrations)) {
		if (intSpec.webhook?.handle !== true) continue;
		for (const p of intSpec.webhook.policies ?? []) record(p, `webhook '${name}'`, false);
	}
	for (const [model, exp] of Object.entries(m.exposures)) {
		for (const [syncName, sync] of Object.entries(exp.syncs ?? {})) {
			if (sync.with === 'file') continue;
			for (const p of sync.policies ?? []) record(p, `sync '${model}.${syncName}'`, true);
		}
	}

	for (const [policy, meta] of systemPolicies) {
		const path =
			files.find((f) => f.role === 'policy' && f.name === policy)?.path ??
			`src/access_control/policy/+${policy}.policy.ts`;
		if (!sources.has(path)) continue;
		const syntax = syntaxOf(sources, path);
		const [script] = syntax.scripts;
		if (script?.ok !== true) continue;
		walkSyntax(script.program, (node) => {
			if (node['type'] !== 'Property') return;
			if (propName(node['key'], node['computed']) !== 'verdict') return;
			const fn = unwrapExpr(node['value']);
			if (!isFunctionNode(fn)) return;
			walkSyntax(fn['body'], (inner) => {
				if (inner['type'] !== 'MemberExpression') return;
				const chain = dotted(inner);
				if (chain === undefined) return;
				if (!chain.startsWith('ctx.actor.') && chain !== 'ctx.actor') return;
				if (meta.allowInstance && chain === 'ctx.actor.instance') return false;
				const start = typeof inner['start'] === 'number' ? inner['start'] : 0;
				const line = syntax.lineOf(start);
				if (isSuppressed(syntax.lines, 'actor-scoped-verdict', line, 1)) return false;
				out.push({
					code: 'access/actor-scoped-verdict',
					path,
					line,
					message: `${path}:${line}: verdict references '${chain}', but policy '${policy}' is assigned to ${meta.owners[0] ?? 'a system runner'} where ctx.actor has no person identity`
				});
				return false;
			});
			return false;
		});
	}
}

type StaticCtxCall =
	| {
			readonly kind: 'query';
			readonly model: string;
			readonly queryName: string;
			readonly line: number;
			readonly path: string;
			readonly actorGuarded: boolean;
	  }
	| {
			readonly kind: 'create' | 'update' | 'delete' | 'import' | 'erase';
			readonly model: string;
			readonly line: number;
			readonly path: string;
			readonly actorGuarded: boolean;
	  }
	| {
			readonly kind: 'run';
			readonly automation: string;
			readonly line: number;
			readonly path: string;
			readonly actorGuarded: boolean;
	  };

const extractQueryNameArg = (arg: unknown): string | undefined => {
	if (arg === undefined) return 'default';
	const inner = unwrapExpr(arg);
	if (
		!isRecord(inner) ||
		inner['type'] !== 'ObjectExpression' ||
		!Array.isArray(inner['properties'])
	)
		return undefined;
	let hasSpread = false;
	let nameVal: string | undefined;
	for (const prop of inner['properties']) {
		if (!isRecord(prop)) continue;
		if (prop['type'] === 'SpreadElement') {
			hasSpread = true;
			continue;
		}
		if (prop['type'] !== 'Property') continue;
		if (propName(prop['key'], prop['computed']) === 'name') {
			const val = unwrapExpr(prop['value']);
			if (isRecord(val) && val['type'] === 'Literal' && typeof val['value'] === 'string') {
				nameVal = val['value'];
			} else {
				return undefined; // dynamic query name
			}
		}
	}
	if (nameVal !== undefined) return nameVal;
	return hasSpread ? undefined : 'default';
};

const exprMentionsActor = (root: unknown, actorVars: ReadonlySet<string>): boolean => {
	let found = false;
	walkSyntax(root, (node) => {
		if (found) return false;
		if (node['type'] === 'MemberExpression') {
			const chain = dotted(node);
			if (
				chain === 'ctx.actor' ||
				chain?.startsWith('ctx.actor.') === true ||
				chain === 'ctx.policies' ||
				chain?.startsWith('ctx.policies.') === true
			) {
				found = true;
				return false;
			}
		}
		if (
			node['type'] === 'Identifier' &&
			typeof node['name'] === 'string' &&
			actorVars.has(node['name'])
		) {
			found = true;
			return false;
		}
	});
	return found;
};

const statementAlwaysExits = (stmt: unknown): boolean => {
	if (!isRecord(stmt)) return false;
	if (stmt['type'] === 'ReturnStatement' || stmt['type'] === 'ThrowStatement') return true;
	if (stmt['type'] === 'BlockStatement' && Array.isArray(stmt['body'])) {
		return stmt['body'].some((s) => statementAlwaysExits(s));
	}
	return false;
};

const collectActorVars = (root: unknown): ReadonlySet<string> => {
	const vars = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		walkSyntax(root, (node) => {
			if (
				node['type'] === 'VariableDeclarator' &&
				isRecord(node['id']) &&
				node['id']['type'] === 'Identifier' &&
				typeof node['id']['name'] === 'string' &&
				!vars.has(node['id']['name']) &&
				exprMentionsActor(node['init'], vars)
			) {
				vars.add(node['id']['name']);
				changed = true;
			}
		});
	}
	return vars;
};

const CTX_WALK_SKIP = new Set(['type', 'start', 'end', 'loc', 'range', 'parent', 'metadata']);

const collectCtxCallsInRoot = (
	root: unknown,
	offset: number,
	path: string,
	syntax: Syntax,
	actorVars: ReadonlySet<string>,
	out: StaticCtxCall[]
): void => {
	const visit = (node: unknown, guarded: boolean): void => {
		if (Array.isArray(node)) {
			let blockGuarded = guarded;
			for (const item of node) {
				visit(item, blockGuarded);
				if (
					!blockGuarded &&
					isRecord(item) &&
					item['type'] === 'IfStatement' &&
					statementAlwaysExits(item['consequent']) &&
					exprMentionsActor(item['test'], actorVars)
				) {
					blockGuarded = true;
				}
			}
			return;
		}
		if (!isRecord(node)) return;
		const type = node['type'];
		if (type === 'IfStatement') {
			visit(node['test'], guarded);
			const branchGuarded = guarded || exprMentionsActor(node['test'], actorVars);
			visit(node['consequent'], branchGuarded);
			visit(node['alternate'], branchGuarded);
			return;
		}
		if (type === 'ConditionalExpression') {
			visit(node['test'], guarded);
			const branchGuarded = guarded || exprMentionsActor(node['test'], actorVars);
			visit(node['consequent'], branchGuarded);
			visit(node['alternate'], branchGuarded);
			return;
		}
		if (type === 'LogicalExpression') {
			visit(node['left'], guarded);
			const rhsGuarded = guarded || exprMentionsActor(node['left'], actorVars);
			visit(node['right'], rhsGuarded);
			return;
		}
		if (type === 'CallExpression') {
			const chain = dotted(node['callee']);
			if (chain !== undefined && chain.startsWith('ctx.')) {
				const parts = chain.split('.');
				const verb = parts[1];
				const target = parts[2];
				if (verb !== undefined && target !== undefined && parts.length === 3) {
					const start = typeof node['start'] === 'number' ? node['start'] : 0;
					const line = syntax.lineOf(offset + start);
					if (verb === 'query') {
						const args = Array.isArray(node['arguments']) ? node['arguments'] : [];
						const queryName = extractQueryNameArg(args[0]);
						if (queryName !== undefined)
							out.push({
								kind: 'query',
								model: target,
								queryName,
								line,
								path,
								actorGuarded: guarded
							});
					} else if (
						verb === 'create' ||
						verb === 'update' ||
						verb === 'delete' ||
						verb === 'import' ||
						verb === 'erase'
					) {
						out.push({ kind: verb, model: target, line, path, actorGuarded: guarded });
					} else if (verb === 'run') {
						out.push({ kind: 'run', automation: target, line, path, actorGuarded: guarded });
					}
				}
			}
		}
		for (const [k, v] of Object.entries(node)) {
			if (!CTX_WALK_SKIP.has(k)) visit(v, guarded);
		}
	};
	visit(root, false);
};

type ModuleSymbols = {
	readonly syntax: Syntax;
	readonly offset: number;
	readonly actorVars: ReadonlySet<string>;
	readonly bindings: ReadonlyMap<string, unknown>;
	readonly exports: ReadonlyMap<string, string>;
	readonly imports: ReadonlyMap<string, { readonly from: string; readonly imported: string }>;
};

const indexModuleSymbols = (sources: Sources, path: string): ModuleSymbols | undefined => {
	if (!sources.has(path)) return undefined;
	const syntax = syntaxOf(sources, path);
	const bindings = new Map<string, unknown>();
	const exportsMap = new Map<string, string>();
	const imports = new Map<string, { readonly from: string; readonly imported: string }>();
	const actorVars = new Set<string>();
	let primaryOffset = 0;
	for (const script of syntax.scripts) {
		if (!script.ok) continue;
		primaryOffset = script.offset;
		for (const v of collectActorVars(script.program)) actorVars.add(v);
		for (const stmt of script.program.body) {
			if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
				const target = resolveImport(sources, path, stmt.source.value);
				if (target === undefined) continue;
				for (const spec of stmt.specifiers) {
					if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
						const imp =
							spec.imported.type === 'Identifier'
								? spec.imported.name
								: String(spec.imported.value);
						imports.set(spec.local.name, { from: target, imported: imp });
					} else if (spec.type === 'ImportDefaultSpecifier') {
						imports.set(spec.local.name, { from: target, imported: 'default' });
					}
				}
			} else if (stmt.type === 'VariableDeclaration') {
				for (const decl of stmt.declarations) {
					if (decl.id.type === 'Identifier' && decl.init !== null)
						bindings.set(decl.id.name, decl.init);
				}
			} else if (stmt.type === 'FunctionDeclaration' && stmt.id !== null) {
				bindings.set(stmt.id.name, stmt);
			} else if (stmt.type === 'ExportNamedDeclaration') {
				if (stmt.declaration?.type === 'VariableDeclaration') {
					for (const decl of stmt.declaration.declarations) {
						if (decl.id.type === 'Identifier' && decl.init !== null) {
							bindings.set(decl.id.name, decl.init);
							exportsMap.set(decl.id.name, decl.id.name);
						}
					}
				} else if (
					stmt.declaration?.type === 'FunctionDeclaration' &&
					stmt.declaration.id !== null
				) {
					bindings.set(stmt.declaration.id.name, stmt.declaration);
					exportsMap.set(stmt.declaration.id.name, stmt.declaration.id.name);
				}
				for (const spec of stmt.specifiers) {
					if (spec.exportKind === 'type') continue;
					const exp =
						spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value);
					const loc = spec.local.type === 'Identifier' ? spec.local.name : String(spec.local.value);
					exportsMap.set(exp, loc);
				}
			} else if (stmt.type === 'ExportDefaultDeclaration') {
				bindings.set('default', stmt.declaration);
				exportsMap.set('default', 'default');
			}
		}
	}
	return { syntax, offset: primaryOffset, actorVars, bindings, exports: exportsMap, imports };
};

const referencedIdentifiers = (root: unknown): ReadonlySet<string> => {
	const names = new Set<string>();
	walkSyntax(root, (node) => {
		if (node['type'] === 'Identifier' && typeof node['name'] === 'string') names.add(node['name']);
	});
	return names;
};

/**
 * Collects static `ctx.*` calls directly in `entryPath` plus ONLY the specific imported symbols (and their
 * transitive local/imported callees) actually referenced from `entryPath`. Unrelated exports in shared
 * `src/lib/` utility modules are never blamed on a caller that does not invoke them.
 */
const collectTransitiveCtxCalls = (
	sources: Sources,
	entryPath: string
): readonly StaticCtxCall[] => {
	const calls: StaticCtxCall[] = [];
	const cache = new Map<string, ModuleSymbols | undefined>();
	const symOf = (p: string) => {
		if (!cache.has(p)) cache.set(p, indexModuleSymbols(sources, p));
		return cache.get(p);
	};
	const entry = symOf(entryPath);
	if (entry === undefined) return calls;

	const visited = new Set<string>();
	const queue: { readonly path: string; readonly localName: string }[] = [];
	const enqueueRefs = (modPath: string, mod: ModuleSymbols, root: unknown) => {
		for (const id of referencedIdentifiers(root)) {
			const imp = mod.imports.get(id);
			if (imp !== undefined) {
				const target = symOf(imp.from);
				const local = target?.exports.get(imp.imported);
				if (local !== undefined) queue.push({ path: imp.from, localName: local });
			} else if (mod.bindings.has(id)) {
				queue.push({ path: modPath, localName: id });
			}
		}
	};

	for (const script of entry.syntax.scripts) {
		if (!script.ok) continue;
		collectCtxCallsInRoot(
			script.program,
			script.offset,
			entryPath,
			entry.syntax,
			entry.actorVars,
			calls
		);
		// Enqueue only external imports referenced in the entry scripts
		for (const id of referencedIdentifiers(script.program)) {
			const imp = entry.imports.get(id);
			if (imp === undefined) continue;
			const target = symOf(imp.from);
			const local = target?.exports.get(imp.imported);
			if (local !== undefined) queue.push({ path: imp.from, localName: local });
		}
	}

	while (queue.length > 0) {
		const item = queue.shift();
		if (item === undefined) continue;
		const key = `${item.path}\0${item.localName}`;
		if (visited.has(key)) continue;
		visited.add(key);
		const mod = symOf(item.path);
		if (mod === undefined) continue;
		const node = mod.bindings.get(item.localName);
		if (node === undefined) continue;
		collectCtxCallsInRoot(node, mod.offset, item.path, mod.syntax, mod.actorVars, calls);
		enqueueRefs(item.path, mod, node);
	}
	return calls;
};

const policySetAllowsCall = (
	m: EngineManifest,
	policies: readonly string[],
	call: StaticCtxCall
): boolean => {
	if (call.kind === 'run') {
		const starters: readonly string[] = m.automations[call.automation]?.starters ?? [];
		return policies.some((p) => starters.includes(p));
	}
	const effective = resolvePolicyExtends(policies, m.policies);
	if (call.kind === 'query') {
		const lentBy = narrowerThan(m, call.model);
		return effective.some((p) => {
			const queries = m.policies[p]?.grants[call.model]?.queries;
			if (queries === undefined) return false;
			if (Object.hasOwn(queries, call.queryName)) return true;
			return Object.keys(queries).some((held) => (lentBy.get(held) ?? []).includes(call.queryName));
		});
	}
	if (call.kind === 'import') {
		return effective.some((p) => {
			const g = m.policies[p]?.grants[call.model];
			return g?.create !== undefined || g?.update !== undefined;
		});
	}
	const verb = call.kind;
	return effective.some((p) => m.policies[p]?.grants[call.model]?.[verb] !== undefined);
};

/**
 * `access/automation-missing-grant` & `access/public-missing-grant`: cross-checks static `ctx.query`,
 * `ctx.create|update|delete|import|erase`, and `ctx.run` calls against statically closed policy sets
 * (`automation.policies`, `app.audience.public`, and `kiosk.policies`).
 */
function checkClosedPolicyGrants(
	m: EngineManifest,
	sources: Sources,
	files: readonly Discovered[],
	out: Finding[]
): void {
	const checkCalls = (
		code: 'access/automation-missing-grant' | 'access/public-missing-grant',
		ownerLabel: string,
		policies: readonly string[],
		entryPath: string,
		skipSystemModels: boolean,
		skipActorGuarded: boolean
	) => {
		if (!sources.has(entryPath) || policies.length === 0) return;
		if (policies.some((p) => m.policies[p] === undefined)) return; // unknown policy already reported
		const ruleToken = code.replace(/^access\//, '');
		const seenFinding = new Set<string>();
		for (const call of collectTransitiveCtxCalls(sources, entryPath)) {
			if (skipActorGuarded && call.actorGuarded) continue;
			if (call.kind === 'run') {
				if (m.automations[call.automation] === undefined) continue;
			} else {
				const isWorkspaceModel = m.exposures[call.model] !== undefined;
				const isSystemModel = SYSTEM.exposures[call.model] !== undefined;
				if (!isWorkspaceModel && (!isSystemModel || skipSystemModels)) continue;
				if (call.kind === 'query') {
					const exp = m.exposures[call.model] ?? SYSTEM.exposures[call.model];
					if (exp?.queries[call.queryName] === undefined) continue;
				}
			}
			if (policySetAllowsCall(m, policies, call)) continue;
			const { lines } = syntaxOf(sources, call.path);
			if (isSuppressed(lines, ruleToken, call.line, 1)) continue;
			const dedupKey = `${call.path}:${call.line}:${call.kind}:${call.kind === 'run' ? call.automation : call.model}`;
			if (seenFinding.has(dedupKey)) continue;
			seenFinding.add(dedupKey);
			const targetDesc =
				call.kind === 'run'
					? `ctx.run.${call.automation}`
					: call.kind === 'query'
						? `ctx.query.${call.model}({ name: '${call.queryName}' })`
						: `ctx.${call.kind}.${call.model}`;
			out.push({
				code,
				path: call.path,
				line: call.line,
				message: `${call.path}:${call.line}: ${targetDesc} is not granted by any policy in ${ownerLabel} (${policies.join(', ')})`
			});
		}
	};

	// 1. Automations: statically closed by `automation.policies`
	for (const [name, auto] of Object.entries(m.automations)) {
		const path =
			files.find((f) => f.role === 'automation' && f.name === name)?.path ??
			`src/automation/+${name}.automation.ts`;
		checkCalls(
			'access/automation-missing-grant',
			`automation '${name}'`,
			auto.policies,
			path,
			false,
			false
		);
	}

	// 2. Public apps (`audience.public`) and kiosks (`shell: 'kiosk'`): statically closed policy sets
	for (const [appName, appSpec] of Object.entries(m.apps)) {
		const isPublic = typeof appSpec.audience === 'object' && Array.isArray(appSpec.audience.public);
		const isKiosk = appSpec.shell === 'kiosk';
		if (!isPublic && !isKiosk) continue;
		const policies = isPublic
			? typeof appSpec.audience === 'object'
				? appSpec.audience.public
				: []
			: (appSpec.policies ?? []);
		const ownerLabel = isKiosk ? `kiosk '${appName}'` : `public app '${appName}'`;
		// Member/external kiosks receive kernel self-reads for sys_*; visitors do not
		const skipSystem = isKiosk && !isPublic;
		// Public apps serve both unauthenticated visitors and signed-in actors, so actor-guarded calls run only when signed in
		const skipActorGuarded = isPublic;
		for (const page of files) {
			if (page.role !== 'page') continue;
			const slash = page.name.lastIndexOf('/');
			if (slash < 1 || page.name.slice(0, slash) !== appName) continue;
			checkCalls(
				'access/public-missing-grant',
				ownerLabel,
				policies,
				page.path,
				skipSystem,
				skipActorGuarded
			);
		}
	}
}

const SHELL_COMPLEXITY_THRESHOLD = 14;
const ARITH_OPS = new Set(['+', '-', '*', '/', '%']);
const LOGIC_OPS = new Set(['&&', '||']);

const ShellAdvice = Schema.Array(Finding);

const isStringLiteralLike = (node: unknown): boolean =>
	isRecord(node) &&
	((node['type'] === 'Literal' && typeof node['value'] === 'string') ||
		node['type'] === 'TemplateLiteral');

const scoreFunctionBody = (body: unknown): number => {
	let score = 0;
	walkSyntax(body, (inner) => {
		const t = inner['type'];
		if (t === 'IfStatement' || t === 'ConditionalExpression' || t === 'SwitchCase') {
			score += 2;
		} else if (
			t === 'LogicalExpression' &&
			typeof inner['operator'] === 'string' &&
			LOGIC_OPS.has(inner['operator'])
		) {
			score += 1;
		} else if (
			t === 'BinaryExpression' &&
			typeof inner['operator'] === 'string' &&
			ARITH_OPS.has(inner['operator'])
		) {
			if (
				inner['operator'] === '+' &&
				(isStringLiteralLike(inner['left']) || isStringLiteralLike(inner['right']))
			)
				return;
			score += 1;
		}
	});
	return score;
};

/**
 * Advisory source checks (`out.advice`; never fails `fuselage check`): flags heavy inline branching/arithmetic
 * inside `+model.ts` callbacks, `+*.automation.ts` bodies, and `src/service/` `io.ts` adapters (`check/shell-complexity`).
 */
export function sourceAdvice(
	sources: Sources,
	files: readonly Discovered[],
	kept: Kept = FRESH
): Finding[] {
	const out: Finding[] = [];
	const inspectFile = (path: string, roleLabel: string, generatorsOnly: boolean) => {
		const syntax = syntaxOf(sources, path);
		const found = kept.answer(
			ShellAdvice,
			['source-advice', path, roleLabel, generatorsOnly ? 'gen' : 'all', syntax.digest],
			() => {
				const advice: Finding[] = [];
				const [script] = syntax.scripts;
				if (script?.ok !== true) return advice;
				walkSyntax(script.program, (node) => {
					const type = node['type'];
					if (
						type !== 'FunctionExpression' &&
						type !== 'ArrowFunctionExpression' &&
						type !== 'FunctionDeclaration'
					)
						return;
					if (generatorsOnly && node['generator'] !== true) return;
					const score = scoreFunctionBody(node['body']);
					if (score >= SHELL_COMPLEXITY_THRESHOLD) {
						const start = typeof node['start'] === 'number' ? node['start'] : 0;
						const line = syntax.lineOf(start);
						if (!isSuppressed(syntax.lines, 'shell-complexity', line)) {
							advice.push({
								code: 'check/shell-complexity',
								path,
								line,
								message: `${path}:${line}: heavy inline branching/arithmetic (score ${score}) inside ${roleLabel}; consider extracting pure rules to src/service/<domain>/+service.ts`
							});
						}
					}
					return false;
				});
				return advice;
			}
		);
		out.push(...found);
	};

	for (const file of files) {
		if (file.role !== 'model' && file.role !== 'automation') continue;
		inspectFile(file.path, `${file.role} callback`, true);
	}

	const serviceRoots = files.filter((f) => f.role === 'service').map((f) => f.path);
	const reachedByService = reachableValueModules(sources, serviceRoots);
	for (const path of sources.keys()) {
		if (
			!path.startsWith('src/service/') ||
			!path.endsWith('.ts') ||
			path.endsWith('.d.ts') ||
			path.endsWith('/+service.ts') ||
			isVerifySpecPath(path) ||
			reachedByService.has(path)
		)
			continue;
		inspectFile(path, 'service I/O adapter', false);
	}
	return out;
}
