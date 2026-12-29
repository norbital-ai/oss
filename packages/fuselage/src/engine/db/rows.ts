// Typed reads: a statement's rows decode once, at the database boundary, by the Schema its select list names (a
// system table's from `system/rows.ts`). A row that does not decode is an engine fault, `FuselageError('internal')` naming
// the Schema's table; tenant rows a caller only relays stay `Rows`.
import { Effect, Option, Result, Schema, SchemaAST } from 'effect';
import type { Rows } from '@norbital-ai/host-api';
import type { RowData } from '../contracts.ts';
import type { Catalog } from '@norbital-ai/store';
import { FuselageError } from '../../protocol/errors.ts';
import { storedRow } from './stored.ts';

const malformed = (schema: Schema.Top, issue: string): FuselageError =>
	FuselageError.make(
		'internal',
		'decode',
		`a ${SchemaAST.resolveIdentifier(schema.ast) ?? 'database'} row is malformed: ${issue}`
	);

const StoredRow = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
	Schema.Record(Schema.String, Schema.Json)
]);
/** Decode composed stored rows at the database boundary, including scalar and list timestamp normalization. */
export const storedRows = Effect.fn('Fuselage.storedRows')(function* (
	cat: Catalog,
	table: string,
	result: Rows | undefined
) {
	if (result === undefined)
		return yield* Effect.fail(
			FuselageError.make('internal', 'decode', `the database did not answer the ${table} read`)
		);
	const schema = Schema.Struct({ j: StoredRow }).annotate({ identifier: table });
	const decoded = yield* decodeRows(schema, result);
	return decoded.map(({ j }): RowData & { readonly id: string } => ({
		...storedRow(cat, table, j),
		id: j.id
	}));
});

/** Every row of `r`, decoded. */
export function decodeRows<A>(
	schema: Schema.Decoder<A>,
	r: Rows
): Effect.Effect<readonly A[], FuselageError> {
	const decode = Schema.decodeUnknownResult(schema),
		out: A[] = [];
	for (const row of r.rows) {
		const decoded = decode(row);
		if (Result.isFailure(decoded)) return Effect.fail(malformed(schema, decoded.failure.message));
		out.push(decoded.success);
	}
	return Effect.succeed(out);
}
/** The row of a statement that answers at most one. */
export const decodeOne = <A>(
	schema: Schema.Decoder<A>,
	r: Rows
): Effect.Effect<Option.Option<A>, FuselageError> =>
	r.rows.length > 1
		? Effect.fail(malformed(schema, `${r.rows.length} rows where at most one was expected`))
		: Effect.map(decodeRows(schema, r), (rows) => Option.fromNullishOr(rows[0]));
/** The one column of the one row a statement answers (`select count(*) …`). */
export function decodeValue<A>(
	schema: Schema.Decoder<A>,
	r: Rows
): Effect.Effect<A, FuselageError> {
	const cells = r.rows.length === 1 ? Object.values(r.rows[0] ?? {}) : [];
	if (cells.length !== 1)
		return Effect.fail(malformed(schema, 'one row of one column was expected'));
	return Result.match(Schema.decodeUnknownResult(schema)(cells[0]), {
		onFailure: (e) => Effect.fail(malformed(schema, e.message)),
		onSuccess: (a) => Effect.succeed(a)
	});
}
