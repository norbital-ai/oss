<!--
@component
One compact schema, value, editor and inline comparison. Record lists use the model Table itself;
leaf values retain the workspace's native kinds, custom renderers and inherited controls.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { item_kind } from '@norbital-ai/store/kind';
	import type { Value, Kind } from './kind.js';
	import type { KindsHost } from './context.js';
	import type { JsonSchema } from './json-schema.js';
	import type { ArrayKeys } from './structured-data.js';
	import type { Values } from '../model/types.js';
	import { Schema } from 'effect';
	import { input_schema } from '@norbital-ai/store/kind';
	/** A schema or native kind with current data, editing controls, or a prior value for comparison. */
	export type StructuredDataProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** A JSON Schema for the value; in `schema` mode, the schema itself shown (or edited with `on_change`). */
		schema?: JsonSchema;
		/** A native kind for the value; with neither `schema` nor `kind`, the structure is inferred from the value. */
		kind?: Kind;
		/** The current data. */
		value?: Value;
		/** The prior data compared against in `diff` mode. */
		before?: Value;
		/** `view`, `edit`, `schema` (the schema as a field table) or `diff`; defaults to `edit` with `on_change`, else `view`. */
		mode?: 'view' | 'edit' | 'schema' | 'diff';
		/** Called with the whole next value on any nested edit. */
		on_change?(next: Value): void;
		/** The field name; nested controls are named, and errors keyed, by dotted path under it. */
		name?: string;
		/** The id on the root control; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Renders every leaf read-only; inherited by nested controls. */
		readonly?: boolean;
		/** Renders every leaf muted and inert; inherited by nested controls. */
		disabled?: boolean;
		/** Problems by dotted path; defaults to the enclosing form's field errors. */
		errors?: ReadonlyMap<string, string>;
		/** The owning row, for money currency siblings and custom renderers. */
		row?: Values;
		/** Prior row context for native currency and related-value formatting. */
		before_row?: Values;
		/** Explicit row identities, indexed by JSON Pointer. Unkeyed lists compare by position. */
		array_keys?: ArrayKeys;
		/** In `diff` mode, hide unchanged fields and list items. */
		changes_only?: boolean;
		/** A new record: schema defaults fill as the editor opens; an edit offers them by control instead. */
		create?: boolean;
		/** Internal recursion context. */
		root?: JsonSchema;
		/** Internal: this node's JSON Pointer within `root`. */
		path?: string;
		/** Internal: nesting level; past 24 the value falls back to raw JSON. */
		depth?: number;
		/** A collapsible section title wrapped around the content. */
		heading?: string;
		/** `false`: one border only, the outer one: a first-level section lies flat inside it instead of being its own card. */
		frame?: boolean;
		/** Internal: raw property key from parent object, used to show compact code badge when distinct from title. */
		field_key?: string;
	};
	type DataRow = { readonly [key: string]: Value; readonly id: string; readonly at: number };
	type SchemaRow = {
		readonly [key: string]: Value;
		id: string;
		field: string;
		type: string;
		details: string;
		level: number;
		section: boolean;
		required: boolean;
	};
	const node = (schema: JsonSchema) => (typeof schema === 'boolean' ? {} : schema);
	const unitTitle = (label: string, schema: JsonSchema): string => {
		const unit = node(schema).unit;
		return unit?.trim() && !label.trim().endsWith(`(${unit})`) ? `${label} (${unit})` : label;
	};
	/** A JSON leaf fits a compact column unless it is a nested object or a list of objects. */
	const compactJson = (kind: Kind, value: Value | undefined): boolean => {
		if (kind.kind !== 'json') return !wideKind(kind);
		if (Array.isArray(value))
			return !value.some((item) => item !== null && typeof item === 'object');
		return value === null || value === undefined || typeof value !== 'object';
	};
	/** Nesting depth that starts open; deeper sections collapse by default to keep deep trees compact. */
	const DEEP = 4;
	const pointer = (path: string, key: string | number) =>
		`${path}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
	const shape = (kind: Kind | undefined, value: Value | undefined): Kind | undefined => {
		if (kind?.many === true) return kind;
		if (kind?.kind === 'json') {
			const inner = kind.shape ? shape(kind.shape, value) : undefined;
			return inner !== undefined && kind.optional === true ? { ...inner, optional: true } : inner;
		}
		if (kind?.kind === 'union' && 'arms' in kind) {
			const object = dataEntries(value);
			return {
				kind: 'object',
				...(kind.optional === true ? { optional: true } : {}),
				fields: {
					[kind.by]: { kind: 'enum', values: Object.keys(kind.arms) },
					...(kind.arms[String(object?.[kind.by])] ?? {})
				}
			};
		}
		if (kind?.kind === 'union' && 'of' in kind) {
			const inner = shape(
				kind.of.find((arm) => value !== undefined && Schema.is(input_schema(arm))(value)) ??
					kind.of[0],
				value
			);
			return inner !== undefined && kind.optional === true ? { ...inner, optional: true } : inner;
		}
		return kind;
	};
	const visible = (
		value: Value | undefined,
		kind: Kind | undefined,
		host: KindsHost,
		fallback = 'Details'
	): Value => {
		if (value === undefined) return null;
		const native = kind ? field_entry(kind, host) : undefined;
		if (native?.entry.renderer) return native.entry.label ?? kind?.label ?? fallback;
		const planned = shape(native?.entry.shape ?? kind, value);
		if (planned !== kind && planned?.kind === 'custom')
			return visible(value, planned, host, fallback);
		if (Array.isArray(value))
			return value.map((item) =>
				visible(item, planned?.many === true ? item_kind(planned) : undefined, host, fallback)
			);
		const entries = dataEntries(value);
		if (!entries) return value;
		const fields =
			planned?.kind === 'object'
				? Object.entries(planned.fields)
						.filter(([, kind]) => !kind.hidden)
						.map(([key]) => key)
				: Object.keys(entries);
		return Object.fromEntries(
			fields.map((key) => [
				key,
				visible(
					entries[key],
					planned?.kind === 'object'
						? planned.fields[key]
						: planned?.kind === 'record'
							? planned.of
							: undefined,
					host,
					fallback
				)
			])
		);
	};
</script>

<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import { watch } from '../behaviors/index.js';
	import Self from './structured-data.svelte';
	import Changed from './changed.svelte';
	import Editor from './lazy-editor.svelte';
	import Show from './show.svelte';
	import CodeEditor from '../editors/code-editor.svelte';
	import Checkbox from '../primitives/checkbox/checkbox.svelte';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import Button from '../primitives/button/button.svelte';
	import Sheet from '../primitives/sheet/sheet.svelte';
	import Table, { type Col } from '../table/Table.svelte';
	import Overflow from '../cell/Overflow.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { field_entry } from './builtin/index.js';
	import { armValue, format_value, inferKind, initial, wideKind } from './kind.js';
	import { FIELD_TYPES, json_schema_from_rows, json_schema_rows } from './json-schema-rows.js';
	import { code_height } from './classes.js';
	import {
		claimFieldControl,
		narrowViewport,
		provideControls,
		ui_text
	} from '../primitives/utils.js';
	import { fill, humanize } from '../text/messages.js';
	import {
		jsonSchemaGroups,
		jsonSchemaInitial,
		json_schema_kind,
		nullableJsonSchema
	} from './json-schema.js';
	import {
		active_schema_variant,
		data_changed,
		dataDefaults,
		dataEntries,
		data_equal,
		infer_json_schema,
		kind_json_schema,
		pair_data_rows,
		schema_field_initial,
		schema_variants,
		structuredSchema
	} from './structured-data.js';
	import { use_form } from '../form/form-state.svelte.js';
	import FieldControl, { useFieldPresentation } from '../form/field-control.svelte';
	import { optional_fuselage_of } from '../client/context.js';
	import { clearSectionHeading, useSectionTitle } from '../form/section.svelte';

	let {
		ctx,
		schema,
		kind: declaredKind,
		value,
		before,
		mode,
		on_change,
		name = '',
		id = claimFieldControl(),
		readonly,
		disabled,
		errors: ownErrors,
		row = {},
		before_row,
		array_keys,
		changes_only = false,
		create,
		root,
		path = '',
		depth = 0,
		heading,
		frame = true,
		field_key
	}: StructuredDataProps = $props();
	const uid = $props.id();
	const form = use_form();
	const fuselage = $derived(optional_fuselage_of(ctx));
	const presentation = useFieldPresentation();
	const errors = $derived(ownErrors ?? form?.field_errors);
	const errorFor = (name: string) => {
		const error = errors?.get(name);
		return error === undefined ? undefined : (fuselage?.t(error) ?? error);
	};
	const newRecord = $derived(create ?? form?.mode === 'create');
	const controlId = $derived(id ?? uid);
	const controls = provideControls(() => ({ readonly, disabled }));
	const host = $derived(ctx.ui.kinds);
	const t = ui_text();
	const currentMode = $derived(mode ?? (on_change ? 'edit' : 'view'));
	const editing = $derived(currentMode === 'edit' && !controls.readonly && !!on_change);
	const held = $derived(value === undefined ? before : value);
	const kind = $derived.by(() => {
		const next = shape(declaredKind, held),
			previous = shape(declaredKind, before);
		if (currentMode === 'diff' && next?.kind === 'object' && previous?.kind === 'object')
			return {
				...next,
				fields: Object.fromEntries(
					[...Object.entries(previous.fields), ...Object.entries(next.fields)].filter(
						([key]) => !previous.fields[key]?.hidden && !next.fields[key]?.hidden
					)
				)
			};
		return next;
	});
	const document = $derived(
		root ?? schema ?? (kind ? kind_json_schema(kind) : infer_json_schema(held))
	);
	const rawSchema = $derived(schema ?? (kind ? kind_json_schema(kind) : infer_json_schema(held)));
	const resolved = $derived(structuredSchema(rawSchema, document, held));
	const spec = $derived(node(resolved));
	const variants = $derived(
		declaredKind !== undefined || currentMode !== 'edit' ? [] : schema_variants(rawSchema, document)
	);
	const activeVariant = $derived(active_schema_variant(variants, value, document));
	const locked = $derived(!editing || spec.readOnly === true);
	const optionalEmpty = $derived(
		kind?.kind === 'object' && kind.optional === true && (value === null || value === undefined)
	);
	let seeded = false;
	watch(
		() => {
			if (
				currentMode !== 'edit' ||
				seeded ||
				!newRecord ||
				depth !== 0 ||
				on_change === undefined ||
				optionalEmpty
			)
				return null;
			return { next: dataDefaults(rawSchema, value, document), on_change };
		},
		(seed) => {
			if (seed === null) return;
			seeded = true;
			if (seed.next !== undefined) seed.on_change(seed.next);
		}
	);
	const plan = $derived(kind ?? json_schema_kind(resolved));
	const native = $derived(plan.kind === 'custom' ? field_entry(plan, host) : undefined);
	const childName = (key: string | number) => (name === '' ? String(key) : `${name}.${key}`);
	const title = (key: string, child: JsonSchema, childKind?: Kind) =>
		unitTitle(childKind?.label ?? node(child).title ?? humanize(key), child);
	/** One line for a complex cell; its fields open in the bounded editor popover. */
	const summaryOf = (held: Value | undefined): string => {
		if (held === undefined || held === null) return '—';
		if (Array.isArray(held))
			return held.length === 1 ? t('itemCountOne') : fill(t('itemCount'), { n: held.length });
		const entries = dataEntries(held);
		if (entries === undefined) return format_value(held, host.locale);
		const fields = Object.entries(entries);
		return (
			fields
				.slice(0, 2)
				.map(([key, item]) => `${humanize(key)}: ${format_value(item, host.locale)}`)
				.join(' · ') + (fields.length > 2 ? ' …' : '')
		);
	};
	function structure(
		s: JsonSchema,
		k: Kind | undefined,
		next: Value | undefined,
		previous?: Value
	): 'object' | 'array' | undefined {
		if (depth >= 24) return;
		const leaf = node(structuredSchema(s, document, next === undefined ? previous : next));
		if (currentMode === 'edit' && (leaf.const !== undefined || leaf.enum !== undefined)) return;
		// A variant switch is one replacement; each side keeps its own renderer and visibility rules.
		if (
			currentMode === 'diff' &&
			previous !== undefined &&
			next !== undefined &&
			(JSON.stringify(structuredSchema(s, document, previous)) !==
				JSON.stringify(structuredSchema(s, document, next)) ||
				JSON.stringify(shape(k, previous)) !== JSON.stringify(shape(k, next)))
		)
			return;
		const held = next === undefined ? previous : next;
		const entries = dataEntries(held);
		if (
			currentMode === 'diff' &&
			(next === undefined || previous === undefined) &&
			(Array.isArray(held)
				? held.length === 0
				: entries !== undefined && Object.keys(entries).length === 0)
		)
			return;
		const declared = shape(k, next === undefined ? previous : next);
		const planned =
			declared ??
			json_schema_kind(structuredSchema(s, document, next === undefined ? previous : next));
		if (planned.kind === 'custom' && field_entry(planned, host)) return;
		if (currentMode === 'diff' && previous !== undefined) {
			const previousKind =
				shape(k, previous) ?? json_schema_kind(structuredSchema(s, document, previous));
			if (
				previousKind.kind === 'custom'
					? !!field_entry(previousKind, host)
					: previousKind.many !== true &&
						!['object', 'record', 'json', 'union'].includes(previousKind.kind)
			)
				return;
		}
		const oldShape =
			previous === undefined
				? undefined
				: dataEntries(previous)
					? 'object'
					: Array.isArray(previous)
						? 'array'
						: 'scalar';
		const newShape =
			next === undefined
				? undefined
				: dataEntries(next)
					? 'object'
					: Array.isArray(next)
						? 'array'
						: 'scalar';
		if (
			currentMode === 'diff' &&
			oldShape !== undefined &&
			newShape !== undefined &&
			oldShape !== newShape
		)
			return;
		if (
			currentMode !== 'edit' &&
			(newShape === 'scalar' || (currentMode !== 'diff' && next === undefined))
		)
			return;
		if (planned.many === true) return newShape === 'object' ? undefined : 'array';
		if (planned.kind === 'object' || planned.kind === 'record')
			return newShape === 'array' ? undefined : 'object';
		if (!['json', 'custom', 'union'].includes(planned.kind)) return;
		const actual = newShape ?? oldShape;
		if (actual === 'object' || actual === 'array') return actual;
		const types = node(s).type;
		return types === 'object' ? 'object' : types === 'array' ? 'array' : undefined;
	}
	const layout = $derived(
		structure(rawSchema, declaredKind, value, currentMode === 'diff' ? before : undefined)
	);
	const object = $derived(dataEntries(value) ?? {});
	const previousObject = $derived(dataEntries(before) ?? {});
	const objectKind = $derived(kind?.kind === 'object' ? kind : undefined);
	const fieldKind = (key: string) =>
		objectKind?.fields[key] ?? (kind?.kind === 'record' ? kind.of : undefined);
	// the enclosing section's title, read once: a root object whose only field repeats it shows that field headless;
	// inner JSON fields own their own labels and never register with the enclosing form section
	// svelte-ignore state_referenced_locally -- a structure's depth is fixed for its life
	const sectionTitle = depth === 0 ? useSectionTitle() : undefined;
	clearSectionHeading();
	const repeatsSection = (heading: string) =>
		sectionTitle !== undefined &&
		fields.length === 1 &&
		heading.trim().toLowerCase() === sectionTitle.trim().toLowerCase();
	const fields = $derived.by(() => {
		const keys = objectKind
			? Object.keys(objectKind.fields).filter((key) => !objectKind.fields[key]?.hidden)
			: [
					...new Set([
						...Object.keys(spec.properties ?? {}),
						...Object.keys(previousObject),
						...Object.keys(object)
					])
				];
		return keys
			.map((key) => {
				const kind = fieldKind(key);
				return {
					key,
					schema: structuredSchema(
						spec.properties?.[key] ??
							(kind
								? kind_json_schema(kind)
								: infer_json_schema(object[key] === undefined ? previousObject[key] : object[key])),
						document
					),
					kind
				};
			})
			.filter(
				(field) =>
					!changes_only ||
					currentMode !== 'diff' ||
					data_changed(
						previousObject[field.key],
						object[field.key],
						array_keys,
						pointer(path, field.key)
					)
			);
	});
	// One level draws at most LIMIT fields, rows or chips until asked for the rest: a 200-property object or a 1,000-item
	// list is a screen of it and a count, never a page of rows. A refusal shows everything: its field may be past the cut.
	const LIMIT = 24,
		CHIPS = 8;
	let all = $state(false);
	const capped = $derived(!all && !errors?.size);
	const drawn = $derived(capped ? fields.slice(0, LIMIT) : fields);
	const groups = $derived(
		jsonSchemaGroups(
			{ ...spec, properties: Object.fromEntries(drawn.map((field) => [field.key, field.schema])) },
			document
		).map((group) => ({
			...group,
			fields: group.fields.flatMap((member) => {
				const field = drawn.find((field) => field.key === member.name);
				return field ? [field] : [];
			})
		}))
	);
	function assign(key: string, next: Value) {
		const tagged = declaredKind?.kind === 'json' ? declaredKind.shape : declaredKind;
		if (
			tagged?.kind === 'union' &&
			'arms' in tagged &&
			key === tagged.by &&
			typeof next === 'string'
		) {
			on_change?.(armValue(tagged, next));
			return;
		}
		const field = fields.find((f) => f.key === key);
		if (next === null && field && field.kind === undefined && !nullableJsonSchema(field.schema))
			on_change?.(Object.fromEntries(Object.entries(object).filter(([k]) => k !== key)));
		else on_change?.({ ...object, [key]: next });
	}
	const list = $derived<readonly Value[]>(Array.isArray(value) ? value : []);
	/** A list of plain values (numbers, text, flags): read, it is one line of chips, not a one-column table. */
	const scalarList = (value: Value | undefined): value is readonly Value[] =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((item) => item === null || typeof item !== 'object');
	const previousList = $derived<readonly Value[]>(Array.isArray(before) ? before : []);
	const itemKind = $derived(kind?.many === true ? item_kind(kind) : undefined);
	const itemSchema = $derived(
		spec.items ??
			(itemKind
				? kind_json_schema(itemKind)
				: (node(infer_json_schema([...previousList, ...list])).items ?? true))
	);
	const schemaAt = (index: number): JsonSchema => spec.prefixItems?.[index] ?? itemSchema;
	const pairs = $derived(
		currentMode === 'diff'
			? pair_data_rows(
					previousList,
					list,
					array_keys?.[path] ?? (kind?.many === true ? kind.key : undefined)
				)
			: list.map((item, index) => ({
					kind: 'added' as const,
					before: undefined,
					value: item,
					beforeIndex: undefined,
					index
				}))
	);
	const visiblePairs = $derived(
		pairs.filter(
			(pair) =>
				!changes_only ||
				currentMode !== 'diff' ||
				data_changed(
					pair.before,
					pair.value,
					array_keys,
					pointer(path, pair.index ?? pair.beforeIndex)
				)
		)
	);
	const recordList = $derived(
		(itemKind === undefined
			? !visiblePairs.some((pair) =>
					[pair.before, pair.value].some((value) => {
						if (value === undefined) return false;
						const plan = json_schema_kind(structuredSchema(itemSchema, document, value));
						return plan.kind === 'custom' && field_entry(plan, host) !== undefined;
					})
				)
			: itemKind.kind === 'object' ||
				(itemKind.kind === 'json' &&
					(itemKind.shape === undefined || itemKind.shape.kind === 'object'))) &&
			(visiblePairs.length > 0
				? visiblePairs.every((pair) =>
						[pair.before, pair.value]
							.filter((value) => value !== undefined)
							.every((value) => !!dataEntries(value))
					)
				: json_schema_kind(structuredSchema(itemSchema, document)).kind === 'object')
	);
	const itemSpec = $derived(node(structuredSchema(itemSchema, document)));
	// a JSON item shaped as an object is a record too: its fields are the list's columns
	const itemObjectKind = $derived(
		itemKind?.kind === 'object'
			? itemKind
			: itemKind?.kind === 'json' && itemKind.shape?.kind === 'object'
				? itemKind.shape
				: undefined
	);
	const listFields = $derived(
		recordList
			? itemObjectKind
				? Object.keys(itemObjectKind.fields).filter((key) => !itemObjectKind.fields[key]?.hidden)
				: [
						...new Set([
							...Object.keys(itemSpec.properties ?? {}),
							...visiblePairs.flatMap((pair) => [
								...Object.keys(dataEntries(pair.value) ?? {}),
								...Object.keys(dataEntries(pair.before) ?? {})
							])
						])
					]
			: ['value']
	);
	const tableRows = $derived<DataRow[]>(
		(capped ? visiblePairs.slice(0, LIMIT) : visiblePairs).map((_, at) => ({ id: String(at), at }))
	);
	const tableColumns = $derived<readonly Col<DataRow>[]>(
		listFields.map((field) => {
			const spec = structuredSchema(itemSpec.properties?.[field] ?? true, document);
			const colKind = itemObjectKind?.fields[field] ?? json_schema_kind(spec);
			const numeric =
				colKind.many !== true && ['int', 'number', 'decimal', 'money'].includes(colKind.kind);
			const colLabel = recordList
				? title(field, spec, itemObjectKind?.fields[field]) +
					(!locked && itemSpec.required?.includes(field) ? '*' : '')
				: t('schemaValue');
			const baseWidth =
				colKind.many !== true && colKind.kind === 'bool'
					? 96
					: numeric
						? 140
						: colKind.many !== true && ['date', 'time'].includes(colKind.kind)
							? 148
							: colKind.many !== true && colKind.kind === 'enum'
								? 160
								: 200;
			const labelMinWidth = Math.min(260, Math.ceil(colLabel.length * 7.5 + 32));
			return {
				field,
				label: colLabel,
				width: Math.max(baseWidth, labelMinWidth),
				...(numeric ? { align: 'end' as const } : {}),
				cell: dataCell
			};
		})
	);
	function listChange(at: number, field: string, next: Value) {
		const pair = visiblePairs[at];
		if (pair?.index === undefined) return;
		const item = dataEntries(pair.value) ?? {};
		const child = itemSpec.properties?.[field] ?? true;
		const updated = recordList
			? next === null && itemObjectKind?.fields[field] === undefined && !nullableJsonSchema(child)
				? Object.fromEntries(Object.entries(item).filter(([key]) => key !== field))
				: { ...item, [field]: next }
			: next;
		on_change?.(list.map((value, index) => (index === pair.index ? updated : value)));
	}
	const rowChange = (entry: DataRow) => {
		const pair = visiblePairs[entry.at];
		return !pair || currentMode !== 'diff'
			? undefined
			: pair.before === undefined
				? 'added'
				: pair.value === undefined
					? 'removed'
					: undefined;
	};
	const bounds = $derived({
		min: spec.minItems ?? (kind?.many === true ? (kind.min_items ?? 0) : 0),
		max: spec.maxItems ?? (kind?.many === true ? kind.max_items : undefined)
	});
	const changed = $derived(currentMode === 'diff' && !data_equal(before, value));
	const leafKind = $derived.by((): Kind => {
		if (
			plan.kind !== 'json' &&
			plan.kind !== 'object' &&
			plan.many !== true &&
			plan.kind !== 'record' &&
			plan.kind !== 'union' &&
			(plan.kind !== 'custom' || native !== undefined)
		)
			return plan;
		const inferred = inferKind(held ?? null);
		return inferred.many === true || ['object', 'record', 'union'].includes(inferred.kind)
			? { kind: 'json' }
			: inferred;
	});
	let extraKey = $state('');
	const extraErrors = $derived(
		[...(errors?.entries() ?? [])].filter(
			([key]) =>
				key !== name &&
				(name === '' || key.startsWith(name + '.')) &&
				!Object.keys(spec.properties ?? {}).some(
					(field) => key === childName(field) || key.startsWith(childName(field) + '.')
				)
		)
	);
	function schemaRows(
		input: JsonSchema,
		at = '',
		level = 0,
		required = false,
		seen = new Set<JsonSchema>()
	): SchemaRow[] {
		const resolved = structuredSchema(input, document),
			spec = node(resolved);
		const recursive = seen.has(resolved) || level > 24;
		const object = spec.type === 'object' || !!spec.properties;
		const array = spec.type === 'array' || spec.items !== undefined;
		const name = unitTitle(
			spec.title ?? (at ? humanize(at.split('/').at(-1) ?? '') : t('schemaValue')),
			resolved
		);
		const primitive = (typeof spec.type === 'string' ? [spec.type] : (spec.type ?? []))
			.filter((type) => !['object', 'array'].includes(type))
			.join(' | ');
		const details = [
			spec.format ?? '',
			spec.enum ? spec.enum.map((v) => JSON.stringify(v)).join(', ') : '',
			spec.minimum !== undefined ? `≥ ${spec.minimum}` : '',
			spec.maximum !== undefined ? `≤ ${spec.maximum}` : '',
			recursive ? '$ref' : ''
		]
			.filter(Boolean)
			.join(' · ');
		const own: SchemaRow = {
			id: at || '/',
			field: name,
			type: object || array ? '' : primitive || '—',
			details,
			level,
			section: object || array,
			required
		};
		if (recursive) return [own];
		const nextSeen = new Set([...seen, resolved]);
		if (object)
			return [
				...(at ? [own] : []),
				...Object.entries(spec.properties ?? {}).flatMap(([key, child]) =>
					schemaRows(
						child,
						pointer(at, key),
						level + (at ? 1 : 0),
						spec.required?.includes(key) ?? false,
						nextSeen
					)
				)
			];
		if (array && spec.prefixItems !== undefined)
			return [
				...(at ? [own] : []),
				...spec.prefixItems.flatMap((child, index) =>
					schemaRows(child, pointer(at, index), level + (at ? 1 : 0), false, nextSeen)
				)
			];
		if (array && spec.items !== undefined)
			return [
				...(at ? [own] : []),
				...schemaRows(spec.items, pointer(at, 'items'), level + (at ? 1 : 0), false, nextSeen)
			];
		const composition = spec.allOf ?? spec.oneOf ?? spec.anyOf;
		if (!spec.type && composition !== undefined)
			return composition.flatMap((child, index) =>
				schemaRows(child, pointer(at, index), level, required, nextSeen)
			);
		return [own];
	}
	const schemaFields = $derived(currentMode === 'schema' ? schemaRows(resolved) : []);
	const authorSchema = $derived<JsonSchema>({
		type: 'array',
		items: {
			type: 'object',
			additionalProperties: false,
			required: ['path', 'type'],
			properties: {
				path: { type: 'string', title: t('schemaKey') },
				type: { type: 'string', enum: [...FIELD_TYPES], title: t('schemaType') },
				label: { type: 'string', title: t('schemaLabel') },
				required: { type: 'boolean', title: t('required') },
				values: { type: 'string', title: t('schemaValues') },
				help: { type: 'string', title: t('schemaHelp') }
			}
		}
	});
	const schemaColumns = $derived<readonly Col<SchemaRow>[]>([
		{ field: 'field', label: t('schemaField'), width: 260, cell: schemaField },
		{ field: 'type', label: t('schemaType'), width: 140 },
		{ field: 'details', label: t('schemaValues'), width: 300 }
	]);
	const isSubObjectCollection = $derived.by(() => {
		if (layout !== 'object') return false;
		const props = Object.values(spec.properties ?? {});
		if (props.length === 0) return false;
		return props.every((p) => {
			const n = node(structuredSchema(p, document));
			return n.type === 'object' || n.properties !== undefined;
		});
	});
	const keyBadge = $derived(
		depth >= 2 &&
			field_key !== undefined &&
			heading !== undefined &&
			/^[A-Za-z0-9_-]{2,14}$/.test(field_key) &&
			humanize(field_key).toLowerCase() !== heading.trim().toLowerCase() &&
			field_key.toLowerCase() !== heading.trim().toLowerCase()
			? field_key
			: undefined
	);
	let editingRowAt = $state<number | null>(null);
	const editingPair = $derived(editingRowAt === null ? undefined : visiblePairs[editingRowAt]);
	const editingIndex = $derived(editingPair?.index);
	$effect(() => {
		if (
			editingRowAt !== null &&
			(editingPair === undefined || (!locked && editingIndex === undefined))
		) {
			editingRowAt = null;
		}
	});
	function appendListItem() {
		all = true;
		const nextAt = list.length;
		on_change?.([
			...list,
			itemKind ? initial(itemKind) : jsonSchemaInitial(schemaAt(list.length), document)
		]);
		if (narrowViewport.current && recordList && !locked) editingRowAt = nextAt;
	}
	let sectionOpen = $state<boolean | null>(null);
	const defaultSectionOpen = $derived(
		depth <= DEEP ||
			[...(errors?.keys() ?? [])].some((key) => key === name || key.startsWith(name + '.'))
	);
	const isSectionOpen = $derived(sectionOpen ?? defaultSectionOpen);
</script>

{#snippet rest(total: number, limit = LIMIT)}
	{#if capped && total > limit}
		{@const more = t('more').replace('{n}', String(total - limit))}
		{#if limit === CHIPS}<button
				type="button"
				class="text-muted-foreground hover:text-foreground rounded-sm px-1.5 text-sm"
				data-structured-more
				onclick={() => (all = true)}>{more}</button
			>
		{:else}<Button
				class="m-1 justify-self-start text-muted-foreground"
				variant="ghost"
				data-structured-more
				onclick={() => (all = true)}>{more}</Button
			>{/if}
	{/if}
{/snippet}

{#snippet schemaField({ row }: { row: SchemaRow })}
	<span
		class:font-medium={row.section}
		class="text-muted-foreground"
		style:padding-left={`${row.level * 24}px`}
		>{row.field}{#if row.required}<span class="ml-0.5 text-destructive" aria-label={t('required')}
				>*</span
			>{/if}</span
	>
{/snippet}

{#snippet dataSelf(
	entry: DataRow,
	field: string,
	next: Value | undefined,
	previous: Value | undefined,
	nativeKind: Kind | undefined,
	child: JsonSchema,
	index: number,
	row: Values,
	before_row: Values | undefined
)}
	<Self
		{ctx}
		schema={child}
		kind={nativeKind}
		value={next}
		before={previous}
		mode={currentMode}
		on_change={locked ? undefined : (next) => listChange(entry.at, field, next)}
		name={childName(recordList ? `${index}.${field}` : index)}
		id={`${controlId}-${entry.at}-${field}`}
		disabled={controls.disabled}
		readonly={locked}
		{errors}
		{row}
		{before_row}
		{array_keys}
		{changes_only}
		create={newRecord}
		root={document}
		path={recordList ? pointer(pointer(path, index), field) : pointer(path, index)}
		depth={depth + 1}
		{frame}
	/>
{/snippet}

{#snippet dataCell({
	row: entry,
	field
}: {
	row: DataRow;
	value: Value | undefined;
	field: string;
})}
	{@const pair = visiblePairs[entry.at]}
	{#if pair}
		{@const previous = recordList ? dataEntries(pair.before)?.[field] : pair.before}
		{@const next = recordList ? dataEntries(pair.value)?.[field] : pair.value}
		{@const nativeKind = recordList ? itemObjectKind?.fields[field] : itemKind}
		{@const index = pair.index ?? pair.beforeIndex}
		{@const indexed = node(
			structuredSchema(
				schemaAt(index),
				document,
				pair.value === undefined ? pair.before : pair.value
			)
		)}
		{@const child = recordList
			? (indexed.properties?.[field] ??
				(nativeKind
					? kind_json_schema(nativeKind)
					: infer_json_schema(next === undefined ? previous : next)))
			: schemaAt(index)}
		{@const held = dataEntries(pair.value) ?? row}
		{@const heldBefore = dataEntries(pair.before) ?? before_row}
		<!-- a value of a native kind (a period, a money, a point) keeps its own editor and renderer in the cell; only a
		     structure opens the popover -->
		{@const cellKind = nativeKind ?? json_schema_kind(child)}
		{@const numericCell =
			recordList &&
			cellKind.many !== true &&
			['int', 'number', 'decimal', 'money'].includes(cellKind.kind)}
		{@const complex =
			(cellKind.many === true ||
				['object', 'record', 'union', 'json'].includes(cellKind.kind) ||
				(cellKind.kind === 'custom' && !field_entry(cellKind, host))) &&
			(currentMode === 'edit' ||
				dataEntries(next) !== undefined ||
				(Array.isArray(next) && !(currentMode === 'view' && scalarList(next))))}
		{#snippet cellValue()}
			{@render dataSelf(entry, field, next, previous, nativeKind, child, index, held, heldBefore)}
		{/snippet}
		<div class="group/cell relative w-full min-w-0" class:structured-cell-end={numericCell}>
			{#if !complex}<label class="sr-only" for={`${controlId}-${entry.at}-${field}`}
					>{recordList ? title(field, child, nativeKind) : t('itemLabel')} {index + 1}</label
				>{/if}
			{#if complex}
				<Popover.Root>
					<Popover.Trigger
						class="border-border bg-secondary hover:bg-accent text-foreground inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm border px-2 py-0.5 text-left text-xs whitespace-nowrap"
						aria-label={`${t('expand')} ${recordList ? title(field, child, nativeKind) : field}`}
						data-structured-expand
					>
						<span class="truncate">{summaryOf(next)}</span>
						<Icon icon="lucide:arrow-up-right" class="size-3 shrink-0 text-muted-foreground" />
					</Popover.Trigger>
					<Popover.Content
						align="start"
						class="max-h-[min(32rem,var(--available-height,80dvh))] w-[min(44rem,calc(100vw-2rem))] overflow-auto p-3"
						data-structured-editor
					>
						<div class="border-border mb-2 flex items-center justify-between gap-2 border-b pb-2">
							<span class="text-foreground truncate text-xs font-medium">
								{recordList ? title(field, child, nativeKind) : `${t('schemaValue')} ${index + 1}`}
							</span>
						</div>
						{@render cellValue()}
					</Popover.Content>
				</Popover.Root>
			{:else if currentMode === 'view' && typeof next === 'string' && (nativeKind === undefined || (nativeKind.kind === 'text' && nativeKind.format === undefined))}
				<Overflow text={next}>
					{@render cellValue()}
				</Overflow>
			{:else if currentMode === 'view' && typeof next === 'string' && nativeKind?.kind === 'text'}
				<!-- an expression or formatted text previews as one line; the popover renders it whole -->
				<Overflow text={next}>
					<code class="font-mono">{next.replace(/\s+/g, ' ')}</code>
					{#snippet full()}
						{@render cellValue()}
					{/snippet}
				</Overflow>
			{:else if currentMode === 'view'}
				<!-- every row keeps one line's height: a taller value clamps and opens whole -->
				<Overflow>
					{@render cellValue()}
				</Overflow>
			{:else}
				{@render cellValue()}
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet trailing(entry: DataRow)}
	<div class="flex items-center">
		{#if !recordList}<Button
				size="icon"
				variant="ghost"
				title={t('moveUp')}
				aria-label={t('moveUp')}
				disabled={controls.disabled || entry.at === 0}
				onclick={() => {
					const index = visiblePairs[entry.at]?.index;
					if (index === undefined || index <= 0) return;
					const previous = list[index - 1],
						current = list[index];
					if (previous === undefined || current === undefined) return;
					on_change?.(
						list.map((item, at) => (at === index ? previous : at === index - 1 ? current : item))
					);
				}}><Icon icon="lucide:arrow-up" class="size-3.5" /></Button
			>{/if}
		<Button
			size="icon"
			variant="ghost"
			title={`${t('remove')} ${entry.at + 1}`}
			disabled={controls.disabled || list.length <= bounds.min}
			onclick={() => {
				const index = visiblePairs[entry.at]?.index;
				if (index !== undefined) on_change?.(list.filter((_, at) => at !== index));
			}}
			><Icon icon="lucide:x" class="size-3.5" /><span class="sr-only"
				>{t('remove')} {entry.at + 1}</span
			></Button
		>
	</div>
{/snippet}

{#snippet fieldSelf(field: (typeof fields)[number], heading: string | undefined)}
	<Self
		{ctx}
		schema={field.schema}
		kind={field.kind}
		value={object[field.key]}
		before={previousObject[field.key]}
		mode={currentMode}
		on_change={locked ? undefined : (next) => assign(field.key, next)}
		name={childName(field.key)}
		id={`${controlId}-${field.key}`}
		disabled={controls.disabled}
		readonly={locked}
		{errors}
		row={object}
		before_row={previousObject}
		{array_keys}
		{changes_only}
		create={newRecord}
		root={document}
		path={pointer(path, field.key)}
		depth={depth + 1}
		{frame}
		{heading}
		field_key={field.key}
	/>
{/snippet}

{#snippet fieldRows(members: typeof fields, rootHeader = false)}
	{@const isNestedField = (field: (typeof fields)[number]) =>
		Boolean(
			structure(
				field.schema,
				field.kind,
				object[field.key],
				currentMode === 'diff' ? previousObject[field.key] : undefined
			) && !(locked && currentMode === 'view' && scalarList(object[field.key]))
		)}
	{@const leafMembers = members.filter((field) => !isNestedField(field))}
	{@const compactLeaves = leafMembers.filter((field) =>
		compactJson(field.kind ?? json_schema_kind(field.schema), object[field.key])
	)}
	{@const wideLeaves = leafMembers.filter(
		(field) => !compactJson(field.kind ?? json_schema_kind(field.schema), object[field.key])
	)}
	{@const orderedLeaves = currentMode === 'diff' ? leafMembers : [...compactLeaves, ...wideLeaves]}
	{@const nestedMembers = members.filter((field) => isNestedField(field))}
	{#if orderedLeaves.length > 0}
		{#if depth === 0 && frame}
			<div class="structured-group-block">
				{#if rootHeader && !locked && objectKind?.optional === true && value !== null && value !== undefined}
					<div class="structured-block-header">
						<span></span>
						<span class="structured-summary-meta">
							<button
								type="button"
								class="structured-header-action"
								disabled={controls.disabled}
								onclick={() => on_change?.(null)}>{t('clear')}</button
							>
						</span>
					</div>
				{/if}
				<div class="structured-card">
					<div class="structured-fields" class:structured-fields-compact={currentMode !== 'diff'}>
						{#each orderedLeaves as field (field.key)}
							{@const child = node(field.schema)}
							<div
								class="structured-field"
								class:structured-field-wide={!compactJson(
									field.kind ?? json_schema_kind(field.schema),
									object[field.key]
								)}
								data-schema-field={childName(field.key)}
								title={title(field.key, field.schema, field.kind).length > 40
									? title(field.key, field.schema, field.kind)
									: undefined}
							>
								<FieldControl
									id={`${controlId}-${field.key}`}
									label={title(field.key, field.schema, field.kind)}
									help={field.kind?.help ?? child.description}
									error={errorFor(childName(field.key))}
									readonly={locked}
									required={spec.required?.includes(field.key)}
								>
									<div class="structured-field-value">
										{@render fieldSelf(field, undefined)}
										{#if !locked && !spec.required?.includes(field.key) && Object.hasOwn(object, field.key) && child.readOnly !== true}<button
												class="structured-remove-field hit-expand"
												type="button"
												aria-label={`${t('remove')} ${title(field.key, field.schema, field.kind)}`}
												disabled={controls.disabled}
												onclick={() =>
													on_change?.(
														Object.fromEntries(
															Object.entries(object).filter(([key]) => key !== field.key)
														)
													)}><Icon icon="lucide:x" class="size-3.5" /></button
											>{/if}
									</div>
								</FieldControl>
							</div>
						{/each}
					</div>
				</div>
			</div>
		{:else}
			<div class="structured-fields" class:structured-fields-compact={currentMode !== 'diff'}>
				{#each orderedLeaves as field (field.key)}
					{@const child = node(field.schema)}
					<div
						class="structured-field"
						class:structured-field-wide={!compactJson(
							field.kind ?? json_schema_kind(field.schema),
							object[field.key]
						)}
						data-schema-field={childName(field.key)}
						title={title(field.key, field.schema, field.kind).length > 40
							? title(field.key, field.schema, field.kind)
							: undefined}
					>
						<FieldControl
							id={`${controlId}-${field.key}`}
							label={title(field.key, field.schema, field.kind)}
							help={field.kind?.help ?? child.description}
							error={errorFor(childName(field.key))}
							readonly={locked}
							required={spec.required?.includes(field.key)}
						>
							<div class="structured-field-value">
								{@render fieldSelf(field, undefined)}
								{#if !locked && !spec.required?.includes(field.key) && Object.hasOwn(object, field.key) && child.readOnly !== true}<button
										class="structured-remove-field hit-expand"
										type="button"
										aria-label={`${t('remove')} ${title(field.key, field.schema, field.kind)}`}
										disabled={controls.disabled}
										onclick={() =>
											on_change?.(
												Object.fromEntries(
													Object.entries(object).filter(([key]) => key !== field.key)
												)
											)}><Icon icon="lucide:x" class="size-3.5" /></button
									>{/if}
							</div>
						</FieldControl>
					</div>
				{/each}
			</div>
		{/if}
	{/if}
	{#each nestedMembers as field (field.key)}
		{@render fieldSelf(
			field,
			repeatsSection(title(field.key, field.schema, field.kind))
				? undefined
				: title(field.key, field.schema, field.kind)
		)}
	{/each}
{/snippet}

{#snippet fieldsBody()}
	{@const hasRootLeaves =
		depth === 0 &&
		frame &&
		groups.length === 1 &&
		!groups[0]?.title &&
		!groups[0]?.advanced &&
		groups[0].fields.some(
			(field) =>
				!(
					structure(
						field.schema,
						field.kind,
						object[field.key],
						currentMode === 'diff' ? previousObject[field.key] : undefined
					) && !(locked && currentMode === 'view' && scalarList(object[field.key]))
				)
		)}
	{#if !heading && !hasRootLeaves && !locked && objectKind?.optional === true && value !== null && value !== undefined}
		<div class="structured-block-header">
			<span></span>
			<span class="structured-summary-meta">
				<button
					type="button"
					class="structured-header-action"
					disabled={controls.disabled}
					onclick={() => on_change?.(null)}>{t('clear')}</button
				>
			</span>
		</div>
	{/if}
	{#each groups as group, index (index)}
		{#if group.title || group.advanced}
			<details
				class="structured-section"
				class:structured-block={depth === 0 && frame}
				class:structured-sub-row={depth >= 1 || !frame}
				class:structured-deep={depth >= DEEP}
				open={!group.advanced ||
					group.fields.some((field) =>
						[...(errors?.keys() ?? [])].some(
							(key) => key === childName(field.key) || key.startsWith(childName(field.key) + '.')
						)
					)}
			>
				<summary
					><span class="structured-block-title">{group.title || t('advanced')}</span><Icon
						icon="lucide:chevron-right"
						class="structured-caret ml-auto size-3 shrink-0"
					/></summary
				>
				<div class="structured-section-body" class:structured-block-card={depth === 0 && frame}>
					{@render fieldRows(group.fields)}
				</div>
			</details>
		{:else}{@render fieldRows(group.fields, hasRootLeaves)}{/if}
	{/each}
	{@render rest(fields.length)}
	{#if !fields.length}<p
			class="structured-empty text-xs text-muted-foreground"
			class:structured-card={depth === 0 && frame}
		>
			{currentMode === 'diff' ? t('noChanges') : t('noValuesSet')}
		</p>{/if}
	{#if !locked && !objectKind && spec.additionalProperties !== false}
		<details
			class="structured-properties"
			open={extraErrors.length > 0}
			data-section={`${controlId}:properties`}
			data-open={extraErrors.length > 0}
		>
			<summary class="structured-properties-summary cursor-pointer text-xs text-muted-foreground"
				>{t(extraErrors.length ? 'additionalProperties' : 'addProperty')}</summary
			>
			<div class="structured-properties-row flex items-center gap-2 pb-2">
				<input
					class="border-input bg-background h-8 min-w-0 flex-1 rounded-sm border px-2 text-sm"
					aria-label={t('propertyName')}
					placeholder={t('propertyName')}
					autocapitalize="none"
					autocorrect="off"
					spellcheck={false}
					enterkeyhint="done"
					bind:value={extraKey}
					disabled={controls.disabled}
					onkeydown={(e) => {
						if (
							e.key === 'Enter' &&
							!controls.disabled &&
							extraKey.trim() &&
							!Object.hasOwn(object, extraKey.trim())
						) {
							e.preventDefault();
							on_change?.({
								...object,
								[extraKey.trim()]: kind?.kind === 'record' ? initial(kind.of) : ''
							});
							extraKey = '';
						}
					}}
				/><Button
					variant="ghost"
					disabled={controls.disabled || !extraKey.trim() || Object.hasOwn(object, extraKey.trim())}
					onclick={() => {
						on_change?.({
							...object,
							[extraKey.trim()]: kind?.kind === 'record' ? initial(kind.of) : ''
						});
						extraKey = '';
					}}>{t('add')}</Button
				>
			</div>
			{#each extraErrors as [key, message] (key)}<p
					class="structured-properties-row pb-2 text-sm text-destructive"
					role="alert"
				>
					{key}: {message}
				</p>{/each}
		</details>
	{/if}
{/snippet}

{#snippet listBody()}
	<div class:structured-group-block={depth === 0 && frame}>
		{#if !heading && !locked}
			<div class="structured-block-header">
				<span class="structured-block-title-wrap">
					<Icon icon="lucide:table-2" class="size-3.5 shrink-0 text-muted-foreground" />
					<span class="text-xs font-normal tabular-nums text-muted-foreground">{list.length}</span>
				</span>
				<button
					type="button"
					class="structured-header-action"
					disabled={controls.disabled || (bounds.max !== undefined && list.length >= bounds.max)}
					onclick={appendListItem}
					><Icon icon="lucide:plus" class="size-3" /><span>{t('add')}</span></button
				>
			</div>
		{/if}
		<div class:structured-card={depth === 0 && frame}>
			{#if tableRows.length && narrowViewport.current && recordList && currentMode !== 'diff'}
				<div class="divide-y divide-border" data-structured-cards>
					{#each tableRows as entry (entry.id)}
						{@const pair = visiblePairs[entry.at]}
						{@const item = dataEntries(pair?.value) ?? {}}
						{@const idx = pair?.index ?? entry.at}
						{@const rowPrefix = childName(idx)}
						{@const hasRowError = [...(errors?.keys() ?? [])].some(
							(k) => k === rowPrefix || k.startsWith(rowPrefix + '.')
						)}
						{@const previewFields = listFields.slice(0, 4)}
						{@const primaryField = previewFields[0]}
						{@const detailFields = previewFields.slice(1)}
						<div class="flex min-w-0 items-stretch gap-1" data-structured-card={idx}>
							<button
								type="button"
								class="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-muted/40 active:bg-muted/60"
								onclick={() => (editingRowAt = entry.at)}
							>
								<div class="flex min-w-0 items-center justify-between gap-2">
									<span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
										{primaryField !== undefined &&
										item[primaryField] !== undefined &&
										item[primaryField] !== null &&
										item[primaryField] !== ''
											? summaryOf(item[primaryField])
											: `${t('itemLabel')} ${idx + 1}`}
									</span>
									{#if hasRowError}
										<span
											class="size-2 shrink-0 rounded-full bg-destructive"
											aria-label={t('invalid')}
										></span>
									{/if}
									<Icon icon="lucide:chevron-right" class="size-4 shrink-0 text-muted-foreground" />
								</div>
								{#if detailFields.length > 0}
									<dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
										{#each detailFields as field (field)}
											{@const fieldSpec = structuredSchema(
												itemSpec.properties?.[field] ?? true,
												document
											)}
											<div class="min-w-0">
												<dt class="truncate text-muted-foreground">
													{title(field, fieldSpec, itemObjectKind?.fields[field])}
												</dt>
												<dd class="truncate font-medium text-foreground">
													{summaryOf(item[field])}
												</dd>
											</div>
										{/each}
									</dl>
								{/if}
								{#if listFields.length > 4}
									<span class="text-micro text-muted-foreground">
										{t('more').replace('{n}', String(listFields.length - 4))}
									</span>
								{/if}
							</button>
							{#if !locked}
								<div class="flex shrink-0 items-center pr-2">
									<Button
										size="icon"
										variant="ghost"
										class="hit-expand size-7"
										title={`${t('remove')} ${entry.at + 1}`}
										disabled={controls.disabled || list.length <= bounds.min}
										onclick={() => {
											const index = visiblePairs[entry.at]?.index;
											if (index !== undefined) on_change?.(list.filter((_, at) => at !== index));
										}}
									>
										<Icon icon="lucide:x" class="size-3.5" /><span class="sr-only"
											>{t('remove')} {entry.at + 1}</span
										>
									</Button>
								</div>
							{/if}
						</div>
					{/each}
				</div>
				{#if editingRowAt !== null && editingPair !== undefined}
					{@const sheetIdx = editingIndex ?? editingRowAt}
					{@const sheetRow = dataEntries(editingPair.value) ?? row}
					<Sheet
						open={editingRowAt !== null}
						on_open_change={(next) => {
							if (!next) editingRowAt = null;
						}}
						title={`${heading ?? t('itemLabel')} #${sheetIdx + 1}`}
						memory={`structured:${name || controlId}`}
					>
						<Self
							{ctx}
							schema={schemaAt(sheetIdx)}
							kind={itemKind}
							value={editingPair.value}
							mode={currentMode}
							on_change={locked
								? undefined
								: (next) => {
										if (editingIndex !== undefined)
											on_change?.(list.map((v, i) => (i === editingIndex ? next : v)));
									}}
							name={childName(sheetIdx)}
							id={`${controlId}-sheet-${sheetIdx}`}
							disabled={controls.disabled}
							readonly={locked}
							{errors}
							row={sheetRow}
							create={newRecord}
							root={document}
							path={pointer(path, sheetIdx)}
							depth={depth + 1}
							frame={false}
						/>
						{#snippet footer()}
							<div class="flex items-center gap-1">
								{#if tableRows.length > 1}
									<Button
										size="icon"
										variant="outline"
										aria-label={t('previous')}
										disabled={(editingRowAt ?? 0) <= 0}
										onclick={() => {
											if (editingRowAt !== null && editingRowAt > 0) editingRowAt -= 1;
										}}
									>
										<Icon icon="lucide:chevron-left" class="size-4" />
									</Button>
									<Button
										size="icon"
										variant="outline"
										aria-label={t('next')}
										disabled={(editingRowAt ?? 0) >= tableRows.length - 1}
										onclick={() => {
											if (editingRowAt !== null && editingRowAt < tableRows.length - 1)
												editingRowAt += 1;
										}}
									>
										<Icon icon="lucide:chevron-right" class="size-4" />
									</Button>
								{/if}
								{#if !locked && editingIndex !== undefined}
									<Button
										variant="ghost"
										class="text-destructive"
										disabled={controls.disabled || list.length <= bounds.min}
										onclick={() => {
											const removeIdx = editingIndex;
											editingRowAt = null;
											on_change?.(list.filter((_, at) => at !== removeIdx));
										}}
									>
										{t('remove')}
									</Button>
								{/if}
							</div>
							<Button variant="default" onclick={() => (editingRowAt = null)}>{t('close')}</Button>
						{/snippet}
					</Sheet>
				{/if}
			{:else if tableRows.length}<Table
					{ctx}
					of={tableRows}
					columns={tableColumns}
					controlled
					embedded
					layout="grid"
					toolbar={false}
					key={`structured:${name || controlId}`}
					row_change={rowChange}
					row_trailing={locked ? undefined : trailing}
				/>
			{:else}<p class="structured-empty text-xs text-muted-foreground">
					{currentMode === 'diff'
						? changes_only
							? t('noChanges')
							: t('emptyArray')
						: t('noItemsAdded')}
				</p>{/if}
			{@render rest(visiblePairs.length)}
		</div>
	</div>
{/snippet}

{#snippet earlier()}{@render shown(before, true)}{/snippet}
{#snippet current()}{@render shown(value)}{/snippet}
{#snippet shown(held: Value | undefined, previous = false)}
	{@const schema = structuredSchema(rawSchema, document, held)}
	{@const entries = dataEntries(held)}
	{@const declared = shape(declaredKind, held) ?? json_schema_kind(schema)}
	{@const field = field_entry(declared, host)}
	{@const context = previous ? (before_row ?? row) : row}
	{@const nativeKind = declared}
	{#if held === undefined}<span class="text-sm text-muted-foreground">{t('notSet')}</span>
	{:else if held === null}<span class="text-sm text-muted-foreground">{t('nullValue')}</span>
	{:else if field}<Show {ctx} kind={declared} value={held} {name} row={context} readonly />
	{:else if Array.isArray(held) && held.length === 0}<span class="text-sm text-muted-foreground"
			>{t('emptyArray')}</span
		>
	{:else if entries !== undefined && Object.keys(entries).length === 0}<span
			class="text-sm text-muted-foreground">{t('emptyObject')}</span
		>
	{:else if held === ''}<span class="text-sm text-muted-foreground">{t('emptyText')}</span>
	{:else if typeof held === 'boolean'}<span class="structured-boolean"
			><Checkbox
				checked={held}
				readonly={false}
				disabled
				aria-label={name || t('schemaValue')}
			/></span
		>
	{:else if (entries || Array.isArray(held)) && (declared.many === true || ['json', 'custom', 'object', 'record', 'union'].includes(declared.kind))}
		{#if depth >= 24}
			{@const source = JSON.stringify(
				visible(held, shape(declaredKind, held), host, t('details')),
				null,
				2
			)}
			<div style:height={code_height(source)} data-code-box>
				<CodeEditor
					language="json"
					readonly
					wrap
					size="fill"
					min_height="0"
					value={source}
					aria-label={name || t('nestedValue')}
				/>
			</div>
		{:else}
			<!-- already reading and no structure planned: the value is not what its schema says, so its own shape draws it -->
			{@const stray = currentMode === 'view' && layout === undefined}
			<Self
				{ctx}
				schema={stray ? undefined : rawSchema}
				kind={stray ? undefined : declaredKind}
				value={held}
				mode="view"
				{name}
				row={context}
				create={newRecord}
				root={stray ? undefined : document}
				depth={depth + 1}
				{frame}
			/>{/if}
	{:else}<Show
			{ctx}
			kind={nativeKind.many === true ||
			['json', 'custom', 'object', 'record', 'union'].includes(nativeKind.kind)
				? inferKind(held)
				: nativeKind}
			value={held}
			{name}
			row={context}
			readonly
		/>{/if}
{/snippet}

{#snippet variantSelect(ariaLabel: string)}
	<Combobox
		id={`${controlId}-variant`}
		aria-label={ariaLabel}
		options={variants.map((variant) => ({
			value: String(variant.index),
			label: variant.label
		}))}
		value={activeVariant >= 0 ? String(activeVariant) : null}
		disabled={controls.disabled}
		readonly={false}
		on_change={(next) => {
			const chosen = next === null ? undefined : variants[Number(next)];
			if (chosen !== undefined) on_change?.(schema_field_initial(chosen.schema, document));
		}}
	/>
{/snippet}

{#snippet leafEditor()}
	{#if spec.const !== undefined}
		{@render shown(value)}{#if !data_equal(spec.const, value)}<Button
				variant="ghost"
				disabled={controls.disabled}
				onclick={() => {
					const fixed = spec.const;
					if (fixed !== undefined) on_change?.(fixed);
				}}>{t('useFixedValue')}</Button
			>{/if}
	{:else if spec.enum !== undefined && leafKind.kind !== 'enum'}
		<Combobox
			id={controlId}
			options={spec.enum.map((option, index) => ({
				value: String(index),
				label: typeof option === 'string' ? option : JSON.stringify(option)
			}))}
			value={spec.enum.findIndex((option) => data_equal(option, value)) < 0
				? null
				: String(spec.enum.findIndex((option) => data_equal(option, value)))}
			disabled={controls.disabled}
			readonly={false}
			invalid={errors?.has(name)}
			on_change={(next) => {
				const option = next === null ? undefined : spec.enum?.[Number(next)];
				if (option !== undefined) on_change?.(option);
			}}
		/>
	{:else if leafKind.kind === 'bool'}
		<span class="structured-boolean"
			><Checkbox
				id={controlId}
				checked={value === true}
				indeterminate={value === undefined || value === null}
				readonly={false}
				disabled={controls.disabled}
				aria-label={name || t('schemaValue')}
				on_checked_change={(next) => on_change?.(next)}
			/></span
		>
	{:else}
		<Editor
			{ctx}
			kind={leafKind}
			value={value ?? null}
			{name}
			id={controlId}
			on_change={(next) => on_change?.(next)}
			disabled={controls.disabled}
			raw_json={leafKind.kind === 'json' || (leafKind.kind === 'custom' && native === undefined)}
			{errors}
			{row}
		/>
	{/if}
{/snippet}

<div
	class="structured-data"
	class:structured-root={depth === 0}
	class:structured-leaf={layout === undefined && currentMode !== 'schema'}
	data-structured-data={currentMode}
	title={layout === undefined && locked && typeof value === 'string' && value.length > 60
		? value
		: undefined}
>
	{#if currentMode === 'schema' && on_change && !controls.readonly}
		<Self
			{ctx}
			schema={authorSchema}
			value={json_schema_rows(schema ?? true)}
			mode="edit"
			on_change={(next) => on_change?.(json_schema_from_rows(next, schema))}
			{name}
			{id}
			disabled={controls.disabled}
			{errors}
			depth={depth + 1}
			{frame}
		/>
	{:else if currentMode === 'schema'}
		<div class="structured-card">
			<Table
				{ctx}
				of={schemaFields}
				columns={schemaColumns}
				controlled
				embedded
				layout="grid"
				toolbar={false}
				key={`schema:${name || controlId}`}
				row_class={(row) => (row.section ? 'structured-schema-section' : undefined)}
			/>
		</div>
	{:else if !locked && kind?.kind === 'object' && kind.optional && (value === null || value === undefined)}<Button
			variant="ghost"
			disabled={controls.disabled}
			onclick={() =>
				on_change?.(
					Object.fromEntries(
						Object.entries(kind.fields).map(([key, child]) => [key, initial(child)])
					)
				)}>{t('add')}{heading ? ` ${heading}` : ''}</Button
		>
	{:else if layout === 'array' && locked && currentMode === 'view' && scalarList(value)}
		<span class="flex min-w-0 flex-wrap gap-1" data-structured-chips>
			{#each capped ? list.slice(0, CHIPS) : list as item, index (index)}
				<span
					class="bg-muted inline-flex max-w-[min(100%,12rem)] min-w-0 items-center rounded-sm px-1.5 text-sm"
					title={typeof item === 'string' ? item : undefined}
					><Self
						{ctx}
						schema={schemaAt(index)}
						kind={itemKind}
						value={item}
						mode="view"
						name={childName(index)}
						id={`${controlId}-${index}`}
						readonly
						{row}
						root={document}
						path={pointer(path, index)}
						depth={depth + 1}
						{frame}
					/></span
				>
			{/each}
			{@render rest(list.length, CHIPS)}
		</span>
	{:else if layout}
		{#if heading}<details
				class="structured-section structured-nested"
				class:structured-block={depth === 1 && frame}
				class:structured-flat={depth === 1 && !frame}
				class:structured-sub-row={depth >= 2}
				class:structured-deep={depth > DEEP}
				data-structured-layout={layout}
				open={isSectionOpen}
				ontoggle={(e) => {
					sectionOpen = (e.currentTarget as HTMLDetailsElement).open;
				}}
			>
				<summary title={heading.length > 40 ? heading : undefined}>
					<span class="structured-block-title-wrap">
						{#if depth === 1 && layout === 'array'}
							<Icon icon="lucide:table-2" class="size-3.5 shrink-0 text-muted-foreground" />
						{:else if depth === 1 && isSubObjectCollection}
							<Icon icon="lucide:layers" class="size-3.5 shrink-0 text-muted-foreground" />
						{:else if depth === 1 && variants.length >= 2}
							<Icon
								icon="lucide:sliders-horizontal"
								class="size-3.5 shrink-0 text-muted-foreground"
							/>
						{/if}
						{#if keyBadge !== undefined}
							<span class="structured-key-badge">{keyBadge}</span>
						{/if}
						<span class="structured-block-title">{heading}</span>
						{#if layout === 'array'}
							<span class="structured-count-pill"
								>{value === undefined ? previousList.length : list.length}</span
							>
						{/if}
					</span>
					<span class="structured-summary-meta">
						{#if !locked && layout === 'array'}
							<button
								type="button"
								class="structured-header-action"
								disabled={controls.disabled ||
									(bounds.max !== undefined && list.length >= bounds.max)}
								onclick={(e) => {
									e.preventDefault();
									e.stopPropagation();
									sectionOpen = true;
									appendListItem();
								}}
							>
								<Icon icon="lucide:plus" class="size-3" /><span>{t('add')}</span>
							</button>
						{/if}
						<Icon icon="lucide:chevron-right" class="structured-caret size-3 shrink-0" />
					</span>
				</summary>
				<div class="structured-section-body" class:structured-block-card={depth === 1 && frame}>
					{#if !locked && variants.length >= 2}
						<div class="structured-variant-bar" data-structured-variant>
							<span class="text-label shrink-0">{t('variant')}</span>
							<div class="min-w-0 flex-1">{@render variantSelect(heading)}</div>
						</div>
					{/if}
					{#if layout === 'object'}{@render fieldsBody()}{:else}{@render listBody()}{/if}
				</div>
			</details>
		{:else}
			{#if !locked && variants.length >= 2}
				<div
					class="structured-variant-bar"
					class:structured-card={depth === 0 && frame}
					data-structured-variant
				>
					<span class="text-label shrink-0">{t('variant')}</span>
					<div class="min-w-0 flex-1">{@render variantSelect(t('variant'))}</div>
				</div>
			{/if}
			{#if layout === 'object'}{@render fieldsBody()}{:else}{@render listBody()}{/if}
		{/if}
	{:else if currentMode === 'diff' && changed}
		<Changed
			was={before === undefined ? undefined : earlier}
			now={value === undefined ? undefined : current}
		/>
	{:else if locked || currentMode === 'diff'}{@render shown(value)}
	{:else if variants.length >= 2 && activeVariant < 0}
		<div class="w-full min-w-0" data-structured-variant>
			{@render variantSelect(t('variant'))}
		</div>
	{:else if variants.length >= 2}
		<div class="structured-variant-inline" data-structured-variant>
			{@render variantSelect(t('variant'))}
			<div class="min-w-0">{@render leafEditor()}</div>
		</div>
	{:else}
		{@render leafEditor()}
	{/if}
	{#if !locked && nullableJsonSchema(resolved) && value !== null}<Button
			variant="ghost"
			size="icon"
			class="structured-trailing hit-expand size-6"
			hint={t('clearValue')}
			aria-label={t('clearValue')}
			disabled={controls.disabled}
			onclick={() => on_change?.(null)}><Icon icon="lucide:x" class="size-3.5" /></Button
		>{/if}
	{#if !locked && !newRecord && layout === undefined && spec.default !== undefined && (value === undefined || value === null)}
		<Button
			variant="ghost"
			size="icon"
			class="structured-trailing hit-expand size-6"
			hint={t('useDefault')}
			aria-label={t('useDefault')}
			disabled={controls.disabled}
			onclick={() => {
				const fallback = spec.default;
				if (fallback !== undefined) on_change?.(fallback);
			}}
		>
			<Icon icon="lucide:rotate-ccw" class="size-3.5" />
		</Button>
	{/if}
	{#if presentation?.id !== controlId && errorFor(name)}<p
			class="text-sm text-destructive"
			role="alert"
		>
			{errorFor(name)}
		</p>{/if}
</div>

<style>
	.structured-data {
		min-width: 0;
		font-size: var(--text-sm);
		line-height: var(--text-sm--line-height, 1.5);
	}
	/* a leaf gives its reset/clear action a dedicated auto trailing column so it never overlaps combobox chevrons,
	   date triggers, or right-aligned numbers on touch or hover; any error message spans a line below */
	.structured-leaf {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-items: center;
		row-gap: 4px;
		column-gap: 0.25rem;
	}
	.structured-leaf:has(> :global(.structured-trailing)) {
		grid-template-columns: minmax(0, 1fr) auto;
	}
	.structured-leaf > :global(:first-child) {
		grid-column: 1;
		grid-row: 1;
		min-width: 0;
	}
	.structured-leaf > :global(.structured-trailing) {
		grid-column: 2;
		grid-row: 1;
		justify-self: end;
		color: var(--color-muted-foreground);
	}
	.structured-leaf > :global([role='alert']) {
		grid-column: 1 / -1;
	}
	@media (hover: hover) and (pointer: fine) {
		.structured-leaf > :global(.structured-trailing) {
			opacity: 0;
		}
		.structured-leaf:hover > :global(.structured-trailing),
		.structured-leaf:focus-within > :global(.structured-trailing) {
			opacity: 1;
		}
	}
	/* Root is a borderless vertical stack of clearly separated Level-1 cards (scalars, tables, nested objects),
	   so hierarchy, data types, and interactive controls read immediately with zero card-in-card nesting. */
	.structured-root {
		--sd-inset: 0.875rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.structured-group-block {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.structured-card,
	.structured-block-card {
		overflow: clip;
		background: var(--color-card);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.structured-block-card {
		margin-top: 0.5rem;
	}
	/* Scalar fields pack into balanced intrinsic columns (1 col narrow, 2-4 cols desktop) with uniform outer
	   inset matching section headings and embedded tables — zero double-padded column gutters. */
	.structured-fields-compact {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
		gap: 0.875rem 1.25rem;
		padding: 0.75rem var(--sd-inset, 0.875rem);
	}
	.structured-sub-row > .structured-section-body > .structured-fields-compact {
		padding-top: 0.25rem;
		padding-bottom: 0.875rem;
	}
	.structured-fields-compact > .structured-field-wide {
		grid-column: 1 / -1;
	}
	.structured-fields-compact > .structured-field {
		padding: 0;
		border-bottom: 0;
		overflow-wrap: anywhere;
	}
	.structured-field {
		min-width: 0;
		padding-block: 0.5rem;
		padding-inline: var(--sd-inset, 0.875rem);
		border-bottom: 1px solid var(--color-border);
	}
	.structured-field:last-child {
		border-bottom: 0;
	}
	.structured-empty,
	.structured-properties-summary {
		padding-block: 0.625rem;
		padding-inline: var(--sd-inset, 0.875rem);
	}
	.structured-properties-row {
		padding-inline: var(--sd-inset, 0.875rem);
	}
	.structured-block-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		min-width: 0;
	}
	.structured-block-title-wrap {
		display: inline-flex;
		align-items: center;
		gap: 0.4375rem;
		min-width: 0;
		flex: 1 1 auto;
	}
	.structured-block-title {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--text-xs);
		line-height: var(--text-xs--line-height, 1.333);
		font-weight: var(--font-weight-medium, 510);
		color: var(--color-foreground);
	}
	.structured-key-badge {
		flex-shrink: 0;
		font-family: var(--font-mono);
		font-size: var(--text-micro, 11px);
		line-height: 1.125rem;
		font-weight: var(--font-weight-medium, 510);
		color: var(--color-foreground);
		background: var(--color-secondary);
		border-radius: var(--radius-badge, 4px);
		padding: 0 0.375rem;
	}
	.structured-count-pill {
		flex-shrink: 0;
		font-family: var(--font-mono);
		font-size: var(--text-micro, 11px);
		line-height: 1.125rem;
		font-variant-numeric: tabular-nums;
		color: var(--color-muted-foreground);
	}
	/* Real bordered action buttons so every interactive "+ Add" affordance is unmistakable at a glance. */
	.structured-header-action {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.1875rem 0.5rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		background: var(--color-card);
		font-size: var(--text-xs);
		line-height: 1.125rem;
		font-weight: var(--font-weight-medium, 510);
		color: var(--color-foreground);
		cursor: pointer;
	}
	@media (hover: hover) and (pointer: fine) {
		.structured-header-action:hover:not(:disabled) {
			background: var(--color-accent);
		}
	}
	.structured-header-action:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.structured-cell-end {
		text-align: end;
	}
	.structured-cell-end :global([data-readonly]) {
		justify-content: flex-end;
	}
	.structured-cell-end :global(input) {
		text-align: end;
	}
	.structured-variant-bar {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.5rem var(--sd-inset, 0.875rem);
		border-bottom: 1px solid var(--color-border);
		background: color-mix(in oklab, var(--color-muted) 35%, var(--color-card));
	}
	.structured-variant-inline {
		display: grid;
		grid-template-columns: minmax(5.5rem, auto) minmax(0, 1fr);
		align-items: center;
		gap: 0.375rem;
		width: 100%;
		min-width: 0;
	}
	.structured-field-value {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-items: center;
		gap: 0.25rem;
		min-width: 0;
	}
	.structured-field-value:has(> .structured-remove-field) {
		grid-template-columns: minmax(0, 1fr) auto;
	}
	.structured-field-value > :global(.structured-data) {
		width: 100%;
		min-width: 0;
	}
	.structured-section > summary {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		cursor: pointer;
		list-style: none;
	}
	/* Depth-1 block summary sits cleanly on the canvas ABOVE its card — zero gray bar glued onto tables. */
	.structured-block > summary {
		padding: 0;
		background: transparent;
		border: 0;
	}
	.structured-block > summary:hover .structured-block-title {
		color: var(--color-foreground);
	}
	/* Depth-2+ sub-row sits inside its Depth-1 card as a clean flat divided section (no extra border below its own header). */
	.structured-sub-row > summary {
		padding: 0.75rem var(--sd-inset, 0.875rem) 0.375rem;
		background: transparent;
		border-bottom: 0;
	}
	.structured-sub-row:not([open]) > summary {
		padding-bottom: 0.75rem;
	}
	@media (hover: hover) and (pointer: fine) {
		.structured-sub-row > summary:hover {
			background: color-mix(in oklab, var(--color-muted) 30%, var(--color-card));
		}
	}
	.structured-flat > summary {
		padding: 0.5rem var(--sd-inset, 0.875rem);
		background: color-mix(in oklab, var(--color-muted) 40%, var(--color-card));
		border-bottom: 1px solid var(--color-border);
	}
	.structured-flat:not([open]) > summary {
		border-bottom-color: transparent;
	}
	.structured-section > summary::-webkit-details-marker {
		display: none;
	}
	.structured-summary-meta {
		margin-inline-start: auto;
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		flex-shrink: 0;
		color: var(--color-muted-foreground);
	}
	.structured-section[open] > summary :global(.structured-caret) {
		transform: rotate(90deg);
	}
	/* Flat divide-y hairlines ONLY between sibling sub-rows inside a card (depth 2+), never on separated depth-1 blocks. */
	.structured-fields + :global(.structured-data > .structured-sub-row),
	:global(.structured-data) + :global(.structured-data > .structured-sub-row),
	.structured-sub-row + .structured-sub-row,
	.structured-fields + .structured-properties,
	:global(.structured-data) + .structured-properties,
	.structured-sub-row + .structured-properties {
		border-top: 1px solid var(--color-border);
	}
	/* Nested tables inside depth-2+ sub-rows stay cleanly separated from their sub-row header. */
	.structured-sub-row[data-structured-layout='array'] > summary {
		padding-bottom: 0.5rem;
		border-bottom: 1px solid var(--color-border);
	}
	.structured-sub-row[data-structured-layout='array']:not([open]) > summary {
		border-bottom-color: transparent;
	}
	.structured-data :global(input:not([type='checkbox'])),
	.structured-data :global(textarea),
	.structured-data :global([role='combobox']:not([data-phone-input] *)),
	.structured-data :global([data-date-input]) {
		width: 100%;
		min-width: 0;
		max-width: 100%;
	}
	/* One line for a name, three for a read value, one for a chip: the whole text is the element's title. */
	.structured-section > summary > span:first-of-type,
	.structured-field :global([id$='-label']) {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* the label line is as tall as the hint beside it, with or without one: an error's hint arriving moves nothing */
	.structured-field :global([id$='-label']) {
		line-height: 1.25rem;
	}
	.structured-data :global([data-readonly] > span:first-child) {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: var(--sd-lines, 3);
		line-clamp: var(--sd-lines, 3);
		overflow: hidden;
	}
	[data-structured-chips] {
		--sd-lines: 1;
	}
	/* a badge is as wide as its word, never the column; in a chip it is the chip */
	.structured-leaf > :global([data-enum-value]),
	.structured-leaf > :global([data-enum-list]) {
		justify-self: start;
	}
	[data-structured-chips] :global([data-enum-value]) {
		padding: 0;
		border: 0;
		background: transparent;
	}
	/* a chip and a list's cell are marks, not fields: no copy button to widen them or to scroll a clipped line to */
	[data-structured-chips] :global([data-readonly] button:not([data-copy-value])),
	.structured-data :global(td [data-readonly] button:not([data-copy-value])) {
		display: none;
	}
	.structured-boolean {
		display: flex;
		align-items: center;
		line-height: 0;
	}
	.structured-remove-field {
		display: inline-grid;
		place-items: center;
		width: 1.5rem;
		height: 1.5rem;
		border-radius: var(--radius-sm);
		color: var(--color-muted-foreground);
		background: transparent;
	}
	@media (hover: hover) and (pointer: fine) {
		.structured-remove-field {
			opacity: 0;
		}
		.structured-field:hover .structured-remove-field,
		.structured-field:focus-within .structured-remove-field {
			opacity: 1;
		}
	}
	.structured-data :global(.structured-schema-section > td) {
		background: var(--color-muted);
	}
	@media (max-width: 600px) {
		.structured-root {
			--sd-inset: 0.625rem;
		}
		.structured-field {
			padding-block: 0.4375rem;
		}
	}
	@media (hover: none), (pointer: coarse) {
		.structured-remove-field,
		.structured-leaf > :global(.structured-trailing) {
			opacity: 1;
		}
	}
</style>
