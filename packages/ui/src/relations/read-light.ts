// Pure non-CEL relation and list-read helpers shared with `@norbital-ai/ui/read` (shell/host chunks).
// Intentionally imports zero `@norbital-ai/store/label` or `@marcbachmann/cel-js` code.
import { Predicate } from 'effect';
import type { Value } from '@norbital-ai/store/kind';
import type { ModelExposure } from '../kinds/context.js';
import type { Row, Values } from '../model/types.js';
import { READ_LIMIT, request_json, type Layer, type Request } from '../read/request.js';

const HEAVY = new Set(['json', 'custom', 'file']);

/** Model exposure map indexed by model name, or `undefined` when unavailable. */
export type Catalog = { readonly [model: string]: ModelExposure } | undefined;

/** A relation cell's link: the target model and its label text; a many-relation also lists each record (`more`: past `MANY_SHOWN`). */
export type Ref = {
	of: string;
	text: string;
	items?: readonly { id: string; text: string }[];
	more?: true;
};

/** Resolved relation links keyed by relation field name (`row['$refs']`). */
export type Refs = { readonly [rel: string]: Ref };

/** A many-relation's child: the model whose one-relation names `rel` as its inverse onto `of`. */
export function manyTarget(cat: Catalog, of: string, rel: string): string | undefined {
	if (!(cat?.[of]?.many ?? []).includes(rel)) return undefined;
	return Object.keys(cat ?? {}).find((c) =>
		Object.values(cat?.[c]?.relations ?? {}).some(
			(r) => r.inverse === rel && r.targets.includes(of)
		)
	);
}

/**
 * The fields a relation's target is shown by (RecordShell's rule: the relation's `label`, else the target's declared
 * `label`), those the caller reads; none for an arc or a target outside the catalog. A many-relation shows its child's.
 */
export function refLabel(cat: Catalog, of: string, rel: string): readonly string[] {
	const one = cat?.[of]?.relations?.[rel];
	const target =
		one === undefined
			? manyTarget(cat, of, rel)
			: one.targets.length === 1
				? one.targets[0]
				: undefined;
	const t = target === undefined ? undefined : cat?.[target];
	if (t === undefined) return [];
	const fields = [one?.label ?? t.label].flat();
	return fields.length === 0
		? ['id']
		: fields.filter((l) => t.fields[l] !== undefined || t.relations?.[l] !== undefined);
}

/** A many-relation cell's labels read with the row: the first `MANY_SHOWN`, one more to know there are more. */
export const MANY_SHOWN = 20;

/**
 * A list read of `of` as one read request: the root's `root` options and its fields (`root.fields`, else visible light ones and the FKs,
 * plus any hidden, json, custom or file field `named`), and each relation
 * in `refs` its root declares as a read layer read with its target's label in the same statement (no read per row): a one-relation as a nested row, a named many-relation as its first `MANY_SHOWN + 1` rows, or every row when
 * `all` (an export).
 */
export function listRequest(
	cat: Catalog,
	of: string,
	root: Layer,
	named: readonly string[],
	refs = named,
	all = false
): Request {
	const declared = cat?.[of]?.layers ?? [];
	const many = (f: string) => manyTarget(cat, of, f) !== undefined;
	const nested = new Map<string, string[]>();
	for (const path of named) {
		const [head, ...rest] = path.split('.');
		if (head === undefined || rest.length === 0) continue;
		const fields = nested.get(head) ?? [];
		fields.push(rest.join('.'));
		nested.set(head, fields);
	}
	const nestedRefLayers = refs.flatMap((fk): readonly (readonly [string, Layer])[] => {
		if (!declared.includes(fk) || many(fk)) return [];
		const one = cat?.[of]?.relations?.[fk];
		const target = one?.targets.length === 1 ? one.targets[0] : undefined;
		const targetPaths = target === undefined ? undefined : cat?.[target]?.label_paths;
		if (target === undefined || targetPaths === undefined) return [];
		const bySub = new Map<string, string[]>();
		for (const p of targetPaths) {
			const [sub, ...subRest] = p.split('.');
			if (sub === undefined || subRest.length === 0) continue;
			if (!declared.includes(`${fk}.${sub}`)) continue;
			if (cat?.[target]?.relations?.[sub] === undefined) continue;
			const list = bySub.get(sub) ?? [];
			list.push(subRest.join('.'));
			bySub.set(sub, list);
		}
		return [...bySub].map(([sub, subFields]) => [`${of}.${fk}.${sub}`, { fields: [...new Set(subFields)] }]);
	});
	const layers: { [path: string]: Layer } = Object.fromEntries([
		...refs.flatMap((fk) => {
			const l = refLabel(cat, of, fk);
			return l.length > 0 && !many(fk) && declared.includes(fk)
				? [[`${of}.${fk}`, { fields: l }]]
				: [];
		}),
		...nestedRefLayers,
		...[...nested].flatMap(([fk, fields]) =>
			declared.includes(fk) && !many(fk)
				? [[`${of}.${fk}`, { fields: [...new Set([...fields, ...refLabel(cat, of, fk)])] }]]
				: []
		),
		...named
			.filter((f) => many(f) && declared.includes(f))
			.map((m) => [
				`${of}.${m}`,
				{ fields: refLabel(cat, of, m), limit: all ? READ_LIMIT : MANY_SHOWN + 1 }
			])
	]);
	const own = named.filter((f) => !f.includes('.') && !many(f));
	const x = cat?.[of];
	const readable = (field: string) => x?.write_only?.includes(field) !== true;
	// A caller with no custom row consumer can project its fields; callbacks retain the full light row.
	const fields =
		x === undefined
			? undefined
			: [
					...new Set([
						...(root.fields ??
							Object.keys(x.fields).filter(
								(field) =>
									readable(field) &&
									!field.includes('.') &&
									x.fields[field]?.hidden !== true &&
									!HEAVY.has(x.fields[field]?.kind ?? '')
							)),
						...(root.fields === undefined ? Object.keys(x.relations ?? {}).filter(readable) : []),
						...own
					])
				];
	return { [of]: { ...root, ...(fields === undefined ? {} : { fields }) }, ...layers };
}

/** Read only the optional record label's own-field dependencies; missing labels read no extra fields. */
export function label_read(cat: Catalog, of: string, options: Layer & { output?: string } = {}) {
	const fields = cat?.[of]?.label_paths ?? cat?.[of]?.label ?? [];
	const request = listRequest(cat, of, options, fields);
	// a nested path is a relation layer or a JSON member; the root reads its first segment
	const roots = [
		...new Set([...(options.fields ?? []), ...fields.map((path) => path.split('.')[0] ?? path)])
	];
	return request_json({ ...request, [of]: { ...options, fields: roots } });
}

/** Reads a resolved relation link from a row's `$refs` map when well-formed. */
export function refOf(row: Values, relation: string): Ref | undefined {
	const value = Predicate.isObject(row['$refs']) ? row['$refs'][relation] : undefined;
	if (
		!Predicate.isObject(value) ||
		typeof value['of'] !== 'string' ||
		typeof value['text'] !== 'string'
	)
		return undefined;
	const items = Array.isArray(value['items'])
		? value['items'].flatMap((item) =>
				Predicate.isObject(item) &&
				typeof item['id'] === 'string' &&
				typeof item['text'] === 'string'
					? [{ id: item['id'], text: item['text'] }]
					: []
			)
		: undefined;
	return {
		of: value['of'],
		text: value['text'],
		...(items === undefined ? {} : { items }),
		...(value['more'] === true ? { more: true } : {})
	};
}

/**
 * Lightweight non-CEL record label resolver: returns `row['$label']` when non-empty, else resolves
 * plain/dotted paths from `exposure?.label` joined with `' · '`, else the first non-empty string
 * among `name`, `title`, `code`, and `id`.
 */
export function lightRowLabel(exposure: ModelExposure | undefined, row: Values): string {
	const explicit = row['$label'];
	if (typeof explicit === 'string' && explicit.trim() !== '') return explicit;
	const paths = exposure?.label_paths ?? exposure?.label ?? [];
	if (paths.length > 0) {
		const parts: string[] = [];
		for (const path of paths) {
			let cur: unknown = row;
			for (const seg of path.split('.')) {
				if (!Predicate.isObject(cur) || Array.isArray(cur)) {
					cur = undefined;
					break;
				}
				cur = cur[seg];
			}
			if (typeof cur === 'string') {
				const trimmed = cur.trim();
				if (trimmed !== '') parts.push(trimmed);
			} else if (typeof cur === 'number' || typeof cur === 'boolean') {
				parts.push(String(cur));
			} else if (
				Predicate.isObject(cur) &&
				!Array.isArray(cur) &&
				typeof cur['label'] === 'string'
			) {
				const trimmed = cur['label'].trim();
				if (trimmed !== '') parts.push(trimmed);
			}
		}
		if (parts.length > 0) return parts.join(' · ');
	}
	for (const key of ['name', 'title', 'code', 'id'] as const) {
		const value = row[key];
		if (typeof value === 'string' && value.trim() !== '') return value;
	}
	return '';
}

/**
 * Turns nested relation rows read by `listRequest` back into FK ids (a many-relation to its ids,
 * its first `MANY_SHOWN` unless `all`), recording each target's label resolved via `labelOf` in `$refs`.
 */
export function unrefWith(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Row[],
	labelOf: (exposure: ModelExposure | undefined, row: Values) => string,
	all?: boolean
): readonly Row[];
export function unrefWith(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Values[],
	labelOf: (exposure: ModelExposure | undefined, row: Values) => string,
	all?: boolean
): readonly Values[];
export function unrefWith(
	cat: Catalog,
	of: string,
	refs: readonly string[],
	rows: readonly Values[],
	labelOf: (exposure: ModelExposure | undefined, row: Values) => string,
	all = false
): readonly Values[] {
	const rels = refs.filter(
		(r) => refLabel(cat, of, r).length > 0 || manyTarget(cat, of, r) !== undefined
	);
	if (rels.length === 0) return rows;
	const text = (rel: string, t: Values) => {
		const target = cat?.[of]?.relations?.[rel]?.targets[0] ?? manyTarget(cat, of, rel);
		const exposure = target === undefined ? undefined : cat?.[target];
		return labelOf(exposure, t) || '—';
	};
	return rows.map((r) => {
		const nextRefs: { [rel: string]: Ref } = {};
		if (Predicate.isObject(r['$refs']))
			for (const rel of Object.keys(r['$refs'])) {
				const known = refOf(r, rel);
				if (known !== undefined) nextRefs[rel] = known;
			}
		const out: { [f: string]: Value } = { ...r };
		for (const rel of rels) {
			const t = r[rel],
				child = manyTarget(cat, of, rel);
			if (child !== undefined) {
				const list = (Array.isArray(t) ? t : []).filter(
					(x): x is Row => Predicate.isObject(x) && typeof x['id'] === 'string'
				);
				const items = (all ? list : list.slice(0, MANY_SHOWN)).map((x) => ({
					id: x.id,
					text: text(rel, x)
				}));
				out[rel] = items.map((i) => i.id);
				nextRefs[rel] = {
					of: child,
					text: items.map((i) => i.text).join(', '),
					items,
					...(!all && list.length > MANY_SHOWN ? { more: true as const } : {})
				};
				continue;
			}
			// a relation its root reads as no layer keeps its FK id, unlabelled
			if (typeof t === 'string') continue;
			if (!Predicate.isObject(t) || typeof t['id'] !== 'string') {
				out[rel] = null;
				continue;
			} // ponytail: an unreadable target reads as null, so its FK id is lost
			out[rel] = t['id'];
			const target = cat?.[of]?.relations?.[rel]?.targets[0];
			if (target !== undefined) nextRefs[rel] = { of: target, text: text(rel, t) };
		}
		return { ...out, $refs: nextRefs };
	});
}
