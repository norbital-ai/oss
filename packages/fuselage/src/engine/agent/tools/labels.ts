// What a record is called in an agent's answers: the fields its model's label is made of, as this caller reads them.
import { label_paths } from '@norbital-ai/store/label';
import { Result } from 'effect';
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import type { Authority } from '../../contracts.ts';
import { layered, type EngineManifest } from '../../manifest.ts';
import { readOutputs } from './helpers.ts';

export type Labelled = {
	readonly model: string;
	readonly output: string;
	readonly fields: readonly string[];
};

/** How to read what `model` calls its rows; none where the caller reads no part of its label. */
export const labelledBy = (
	m: EngineManifest,
	a: Authority,
	model: string
): Labelled | undefined => {
	const [output] = readOutputs(m, a, model);
	if (output === undefined) return undefined;
	const readable = exposed(m, model, model, model, output),
		paths = label_paths(layered(m).models[model]?.record_label),
		fields = Result.getOrElse(paths, () => []).filter((path) => readable.includes(path));
	return fields.length === 0 ? undefined : { model, output, fields };
};

export const labelOf = (
	{ fields }: Labelled,
	row: { readonly [field: string]: Json | undefined }
): string =>
	fields
		.map((field) => row[field])
		.filter(Boolean)
		.join(' ');
