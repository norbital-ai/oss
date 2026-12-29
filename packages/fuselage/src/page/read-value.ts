import { Result, Schema } from 'effect';
import { ReadFailed } from '../decl/errors.ts';
import type { Json } from '@norbital-ai/store';
import { translation } from '@norbital-ai/ui/i18n';
import { query_answer, read_wire, type ReadCatalog } from '../protocol/read-answer.ts';
import { HistoryRevisionSchema } from '../protocol/record-contracts.ts';
import { by_model } from '../decl/runtime/by-model.ts';
import type { PermissionScope } from '../protocol/record-contracts.ts';
import type { PageFuselage, PermittedQuery, Query } from './page-fuselage.ts';

type ReadSource = <A>(
	method: 'query' | 'history',
	args: readonly Json[],
	schema: () => Schema.Decoder<A>,
	scope?: PermissionScope
) => PermittedQuery<A>;

/** Browser reads and server-rendered reads share the same input-linked result types and actual decoders. */
export const page_reads = (catalog: ReadCatalog | undefined, source: ReadSource) => {
	const metadata = () => {
		if (catalog === undefined)
			throw new ReadFailed({
				code: 'protocol',
				message: 'This client has no read answer catalog.'
			});
		return catalog;
	};
	const memo = <A>(build: () => Schema.Decoder<A>): (() => Schema.Decoder<A>) => {
		let cached: Schema.Decoder<A> | undefined;
		return () => (cached ??= build());
	};
	return {
		query: by_model<PageFuselage['query']>(
			(model) =>
				(read: unknown, options: { readonly permissions?: PermissionScope } = {}) =>
					source(
						'query',
						[model, read_wire(read)],
						memo(() => query_answer(metadata(), model, read)),
						options.permissions
					)
		),
		history: (
			model: string,
			id: string,
			options: { at?: Json; name?: string } = {}
		): Query<readonly (typeof HistoryRevisionSchema.Type)[]> =>
			source(
				'history',
				[model, id, options],
				memo(() => Schema.Array(HistoryRevisionSchema))
			)
	};
};

/** `ctx.text` for a reader of `locale`. */
export const row_text =
	(locale: string): PageFuselage['text'] =>
	(row, field) =>
		translation(row.$i18n, field, locale) ?? row[field];

/** Reads cross only through their request-linked or native answer decoder, including initial and patched images. */
export function readValue<A>(
	schema: () => Schema.Decoder<A>,
	value: unknown
): Result.Result<A, ReadFailed> {
	try {
		return Result.mapError(
			Schema.decodeUnknownResult(schema(), { onExcessProperty: 'error' })(value),
			(error) =>
				new ReadFailed({
					code: 'protocol',
					message: `The host returned an invalid read answer: ${error.message}`
				})
		);
	} catch (error) {
		return Result.fail(
			error instanceof ReadFailed
				? error
				: new ReadFailed({ code: 'protocol', message: 'The read answer schema is invalid.' })
		);
	}
}

/** Per-decoder WeakMap cache so multiple subscribers or validation + observation decode an immutable view image once. */
export function memoReadValue<A>(
	schema: () => Schema.Decoder<A>
): (value: unknown) => Result.Result<A, ReadFailed> {
	const cache = new WeakMap<object, Result.Result<A, ReadFailed>>();
	return (value) => {
		if (typeof value !== 'object' || value === null) return readValue(schema, value);
		const hit = cache.get(value);
		if (hit !== undefined) return hit;
		const decoded = readValue(schema, value);
		cache.set(value, decoded);
		return decoded;
	};
}
