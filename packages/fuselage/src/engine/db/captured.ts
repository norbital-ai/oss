import { Effect, Option, Schema } from 'effect';
import { FuselageError } from '../../protocol/errors.ts';
import type { LiveShape } from '../services.ts';
import type { Chain } from '../write/sql.ts';
import { decodeOne } from './rows.ts';
import { literal } from '@norbital-ai/store';
import type { RawDb, Sql } from '@norbital-ai/host-api';

/** The committed pre/post images shared by native writers and the live lane. */
export const Captured = Schema.Struct({
	model: Schema.String,
	id: Schema.String,
	op: Schema.Literals(['create', 'update', 'delete']),
	revision: Schema.Number,
	transaction: Schema.String.check(Schema.isPattern(/^\d+$/)),
	old: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
	new: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
	cause: Schema.Literals(['direct', 'cascade', 'derived', 'erased'])
});
export type Captured = typeof Captured.Type;
export const CapturedResult = Schema.Struct({ captured: Schema.Array(Captured) });
export type CommitPublication = LiveShape['publish'] | 'bootstrap';

type Image = (alias: string, side: 'old' | 'new') => string;
const columns = (model: string, before: string, after: string, image?: Image) => ({
	model: `${model}::text`,
	id: `coalesce(${after}.id, ${before}.id)::text`,
	op: `CASE WHEN ${before}.id IS NULL THEN 'create' WHEN ${after}.id IS NULL THEN 'delete' ELSE 'update' END::text`,
	revision: `coalesce((to_jsonb(${after})->>'revision')::bigint, (to_jsonb(${before})->>'revision')::bigint, 0)`,
	transaction: 'pg_current_xact_id()::text',
	old: `CASE WHEN ${before}.id IS NULL THEN NULL::jsonb ELSE ${image?.(before, 'old') ?? `to_jsonb(${before})`} END`,
	new: `CASE WHEN ${after}.id IS NULL THEN NULL::jsonb ELSE ${image?.(after, 'new') ?? `to_jsonb(${after})`} END`,
	cause: "'direct'::text"
});
/** A system-table mutation's RETURNING columns. `model` is a trusted SQL expression. */
export const capturedFields = (model: string): string =>
	Object.entries(columns(model, 'old', 'new'))
		.map(([name, expression]) => `${expression} AS "${name}"`)
		.join(', ');

/** A native DML piece keeps its own projection and registers its images with the same statement. */
export function capturePiece(
	c: Chain,
	name: string,
	model: string,
	statement: string,
	options: {
		readonly returning?: string | ((before: string, after: string) => string);
		readonly image?: Image;
	} = {}
): string {
	const before = '__fuselage_before',
		after = '__fuselage_after';
	const fields = Object.entries(columns(literal(model), before, after, options.image)).flatMap(
		([name, expression]) => [`'${name}'`, expression]
	);
	c.captures.push(name);
	const returning =
		typeof options.returning === 'function' ? options.returning(before, after) : options.returning;
	return c.cte(
		name,
		`${statement} RETURNING WITH (OLD AS ${before}, NEW AS ${after})
		${returning ?? `coalesce(${after}.id, ${before}.id) AS id`},
		jsonb_build_object(${fields.join(', ')}) AS __fuselage_capture`
	);
}
/** Every native row mutation registered by this statement, in piece order. */
export const captureRows = (c: Chain): string =>
	c.captures.length === 0
		? "'[]'::jsonb"
		: `(SELECT coalesce(jsonb_agg(x.__fuselage_capture ORDER BY x.piece), '[]'::jsonb)
		FROM (${c.captures.map((name, piece) => `SELECT ${piece} AS piece, __fuselage_capture FROM ${name}`).join(' UNION ALL ')}) x)`;

/** A commit as its builder leaves it: the pieces, and what the final select answers beside the captured images. */
export type Commit = { readonly chain: Chain; readonly select: string };
/** The one statement a commit of `c` sends: its pieces, `select`, and every image they captured. */
export const commitSql = (c: Chain, select = ''): Sql =>
	c.sql(`${select === '' ? '' : `${select}, `}${captureRows(c)} AS captured`);

/** Decode one native answer; active generations publish after commit, bootstrap has no subscriptions. */
export function nativeCommit<A extends typeof CapturedResult.Type>(
	write: RawDb['write'],
	publication: CommitPublication,
	c: Chain,
	schema: Schema.Decoder<A>,
	select = ''
) {
	return Effect.gen(function* () {
		const result = yield* decodeOne(schema, yield* write(commitSql(c, select)));
		if (Option.isNone(result))
			return yield* Effect.fail(
				FuselageError.make('corrupt', 'commit', 'a native statement returned no answer')
			);
		if (publication !== 'bootstrap') publication(result.value.captured);
		return result.value;
	}).pipe(Effect.withSpan('Fuselage.nativeCommit'));
}
/** `nativeCommit` over several statements of one transaction (a split batch): each answer decoded, in order. */
export function nativeCommits<A extends typeof CapturedResult.Type>(
	transaction: RawDb['transaction'],
	publication: LiveShape['publish'],
	chains: readonly Chain[],
	schema: Schema.Decoder<A>,
	select: (c: Chain) => string
) {
	return Effect.gen(function* () {
		const results = yield* transaction({
			statements: chains.map((c) => c.sql(`${select(c)}, ${captureRows(c)} AS captured`))
		});
		const answers = yield* Effect.forEach(results, (rows) =>
			Effect.flatMap(decodeOne(schema, rows), (answer) =>
				Option.isSome(answer)
					? Effect.succeed(answer.value)
					: Effect.fail(
							FuselageError.make('corrupt', 'commit', 'a native statement returned no answer')
						)
			)
		);
		publication(answers.flatMap((answer) => answer.captured));
		return answers;
	}).pipe(Effect.withSpan('Fuselage.nativeCommits'));
}
