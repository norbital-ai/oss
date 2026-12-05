import type { Value } from '@norbital-ai/store/kind';
import { label as title } from '@norbital-ai/store/label';

/** The model's shared record-label expression, evaluated against its visible fields. */
export function recordText(
	exposure: { record_label?: string } | undefined,
	row: { readonly [field: string]: Value }
): string {
	if (exposure === undefined) return typeof row['id'] === 'string' ? row['id'] : '';
	// Native live references (approval targets) carry the authorized target identifier, never a stored copy.
	if (typeof row['$label'] === 'string' && row['$label'].trim() !== '') return row['$label'];
	return title(row, exposure.record_label ?? []) ?? '';
}
