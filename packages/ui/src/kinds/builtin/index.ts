// The built-in custom fields (`money`, `file`, `point`, `phone`): registered exactly as a tenant's
// `src/data/custom_field/<f>/` is (`{ shape, label, renderer }`, the renderer taking `{ view: KindView }`), under
// the name a stored kind renders as (`field_name`). Fuselage declares the same four with `custom_field()`, so a model may also
// reference one as `{ kind: 'custom', of: 'phone' }`. A host's entry of the same name wins (a tenant's name never clashes:
// `fuselage check` refuses it).
import { bundled_renderer, type CustomFieldEntry, type KindsHost } from '../context.js';
import { field_name, type Kind } from '../kind.js';
import FileField from './file.svelte';
import MoneyField from './money.svelte';
import PhoneField from './phone.svelte';
import PointField from './point.svelte';

/** The host's built-in custom fields (money, file, point, phone), rendered like a tenant's own; a tenant field of the same name wins. */
export const BUILTIN_FIELDS: { readonly [name: string]: CustomFieldEntry } = {
	money: { shape: { kind: 'money' }, label: 'Money', renderer: bundled_renderer(MoneyField) },
	file: {
		shape: { kind: 'file', accept: ['*/*'], max: '20MiB' },
		label: 'File',
		renderer: bundled_renderer(FileField)
	},
	point: { shape: { kind: 'point' }, label: 'Location', renderer: bundled_renderer(PointField) },
	phone: {
		shape: { kind: 'text', format: 'phone' },
		label: 'Phone',
		renderer: bundled_renderer(PhoneField)
	}
};

/** The custom field a kind renders through (the host's, else a built-in), and the kind its renderer reads: a custom reference's shape, else the field's own literal. */
export function field_entry(
	kind: Kind,
	host: KindsHost
): { entry: CustomFieldEntry; kind: Kind } | undefined {
	const name = field_name(kind);
	const entry =
		name === undefined ? undefined : (host.custom_fields?.[name] ?? BUILTIN_FIELDS[name]);
	return entry === undefined
		? undefined
		: { entry, kind: kind.kind === 'custom' ? entry.shape : kind };
}
