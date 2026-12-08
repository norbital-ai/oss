# Structured data

`StructuredData` renders a JSON Schema, its values, an editable draft, or an inline comparison through one component. It uses the existing `Table` for repeated values and `Editor`/`Show` for native leaf datatypes. Workspace custom renderers retain precedence.

```svelte
<script lang="ts">
	import { StructuredData, type JsonSchema, type Value } from '@norbital-ai/ui';
	let value: Value = $state({ name: 'A. Tan', active: false, dependants: [] });
	const schema: JsonSchema = {
		type: 'object',
		additionalProperties: false,
		required: ['name'],
		properties: {
			name: { type: 'string', title: 'Employee name' },
			active: { type: 'boolean' },
			dependants: {
				type: 'array',
				items: {
					type: 'object',
					properties: { name: { type: 'string' }, birth_date: { type: 'string', format: 'date' } }
				}
			}
		}
	};
</script>

<StructuredData
	{schema}
	{value}
	mode="edit"
	on_change={(next) => (value = next)}
	name="employee_input"
/>
<StructuredData {schema} {value} mode="view" />
<StructuredData {schema} mode="schema" />
```

Without an explicit mode, an `on_change` callback selects editing; otherwise the component shows values. Within a `Field editor` snippet, pass `value`, `on_change`, `name`, `id`, `disabled`, and the owning form's validation errors. The form retains submit, dirty state, authorization, and server validation.

## Inputs and modes

| Prop                                            | Meaning                                                                                                                             |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `schema?: JsonSchema`                           | Schema describing the value. In schema mode, this is the document being shown or authored.                                          |
| `kind?: Kind`                                   | Declared native shape and leaf kinds. Pass it when native precision, periods, custom datatypes, labels, or hidden fields are known. |
| `value?: Value`                                 | Current data. Missing, null, false, zero, and empty values retain their distinct meanings.                                          |
| `before?: Value`                                | Previous data for diff mode.                                                                                                        |
| `mode?: 'view' \| 'edit' \| 'schema' \| 'diff'` | Read values, edit values, inspect/author the schema, or compare values.                                                             |
| `on_change?(next: Value)`                        | Replaces the draft; in schema mode, receives the authored schema document.                                                          |
| `name?`, `id?`                                  | Dotted error-path prefix and control identity.                                                                                      |
| `readonly?`, `disabled?`                        | Inherited controls. Read-only shows values; disabled keeps editors inert.                                                           |
| `errors?: ReadonlyMap<string, string>`          | Validation errors keyed by dotted path, such as `employee_input.dependants.0.birth_date`.                                           |
| `row?`, `before_row?`                            | Current/prior native leaf context, including sibling currency fields.                                                               |
| `array_keys?`                                    | Explicit list identities by JSON Pointer. A string names one key; a string tuple names a composite key.                             |
| `changes_only?: boolean`                         | Restricts diff mode to changed fields and rows.                                                                                     |

Objects render as a borderless vertical stack of separated Level-1 `bg-card` blocks with external headers above each block (root scalars, nested objects, embedded tables) and flat `divide-y` depth-2+ rows inside their owning card — zero card-in-card nesting and zero double header bars. Compact scalar fields pack first into balanced intrinsic columns (1–4 columns by container width), followed by wide leaves and nested blocks. Keep JSON Schema `title` concise (2–4 words, without repeated parent prefixes or prose) and place legal citations, figures, and guidance in `description` (shown behind the `(i)` icon). All declared JSON Schema properties render directly (capped at 24 per level with `+N more` on huge objects), with JSON Schema `required` marking which fields must be filled. Discriminated `oneOf`/`anyOf` compositions expose a labeled `Variant` selector in edit mode. Record lists use kind-aware columns (right-aligned numbers, compact booleans, bordered `[N items ↗]` chips opening titled popovers for nested cells, header `+ Add` in edit mode, and hover/focus row-overlay `×` removal); other lists use a value column. Badges appear only for declared `enum` kinds/schemas; boolean values use checkboxes.

Schema mode shows primitive types beside fields, with structural rows grouping objects and arrays. Supplying `on_change` edits the schema's property rows through the same component. `json_schema_rows` and `json_schema_from_rows` preserve schema keywords that those rows do not edit.

## Diffs

Diff mode preserves the normal form and table structure. Replaced values appear together: previous values are red and struck through; current values are green. Added and removed record rows use the same columns. Unchanged values keep their normal rendering.

```svelte
<StructuredData
	{schema}
	before={previous}
	value={current}
	mode="diff"
	array_keys={{ '/leave_catalog': 'code', '/rule_set': ['family', 'code'] }}
/>
```

Explicit keys must be present and unique in both versions. With valid identities, reordering alone is not a data change; without them, lists compare by position. Callers project out system metadata before comparison and supply only data the viewer may read. Rendering does not grant access or fetch another version.

## Native datatypes and fallback

`Editor` and `Show` read the page's `ctx.ui.kinds` registry and built-in controls for dates, date-times, periods, numbers, enums, files, money, points, and custom datatypes. A schema's `x-norbital.datatype` names a registered custom field. Preserve a declared `Kind` when its semantics are richer than JSON Schema; schema inference does not guess a date, currency, period, or tenant datatype from a string or object.

When no schema or native shape is supplied, `infer_json_schema` describes the observed data. Every list item contributes to the inferred shape; mixed values remain mixed. Inference does not invent required fields, defaults, enums, or formats. Unknown properties survive edits. Native hidden fields and masked values stay hidden.

Generic JSON and custom-datatype fallbacks use this renderer too. Dense model cells show a compact summary and open the same structured view. An authored custom renderer, relation link, or file control keeps its existing behavior.

Source text remains an explicit editor use case. `Editor raw_json` selects the raw JSON editor and retains invalid text drafts until parsing succeeds; it is an escape hatch for JSON authoring, not a second data renderer.

## Validation boundary

Decode a stored schema once with `is_json_schema` at the page boundary. Local references resolve against the original document; remote schemas are not fetched. The rendering plan is conservative, and rendering depth is bounded. Unsupported shapes retain their values through the raw editor rather than inventing datatype semantics.

This component does not validate JSON Schema admission. The caller's authoritative validator must enforce required fields, patterns, compositions, dependencies, uniqueness, and numeric/string constraints, then return errors to the owning form. Native editing behavior, schema metadata, and inference do not replace server validation or authorization.
