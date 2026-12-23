import { Effect } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { linePage } from './helpers.ts';

/** A page of a document's numbered lines under `heading`, ending with where the next one starts. `id` names it in a refusal. */
export const pageOf = (
	{
		heading,
		id,
		text,
		format
	}: {
		readonly heading: string;
		readonly id: string;
		readonly text: string;
		readonly format: 'html' | 'text';
	},
	i: { readonly offset?: number | undefined; readonly limit?: number | undefined }
): Effect.Effect<readonly string[], FacilityFailure> => {
	const page = linePage(text, i.offset, i.limit, format);
	if ('error' in page) return Effect.fail(FacilityFailure.invalid(`${page.error} in ${id}`));
	const { from, to, total, lines } = page.window;
	return Effect.succeed([
		`${heading}, lines ${from}-${to} of ${total}`,
		...lines,
		...(to === total ? [] : [`[Output truncated. Continue reading with offset: ${to + 1}]`])
	]);
};
