// An upload's statement (`upload.ts`), built whole from its inputs and described against the schema by
// `upload.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import type { RateCharge } from '../write/commit.ts';
import { answer, Chain, gate, GATED, rate } from '../write/sql.ts';

/** Records an uploaded file under its request's key, once, and answers its reference or what the key answered before. */
export const uploadSql = ({
	key,
	digest,
	now,
	file,
	by,
	charges
}: {
	readonly key: string;
	readonly digest: string;
	readonly now: string;
	readonly file: {
		readonly id: string;
		readonly name: string;
		readonly mime: string;
		readonly size: number;
		readonly key: string;
		readonly sha256: string;
		readonly field: string;
	};
	readonly by: string | null;
	readonly charges: readonly RateCharge[];
}): Sql => {
	const c = new Chain();
	gate(c, key, digest, now);
	c.cte(
		'uploaded',
		`INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at, created_by)
	SELECT ${c.p(file.id)}, ${c.p(file.name)}, ${c.p(file.mime)}, ${c.p(file.size)}, ${c.p(file.key)}, ${c.p(file.sha256)}, ${c.p(file.field)},
		${c.p(now)}::timestamptz, ${c.p(by)} WHERE ${GATED}
	ON CONFLICT (id) DO UPDATE SET id = excluded.id RETURNING id, name, mime, size, sha256`
	);
	rate(c, charges);
	return c.sql(
		answer(
			c,
			key,
			digest,
			`(SELECT jsonb_build_object('kind', 'committed', 'records', '[]'::jsonb,
			'output', jsonb_build_object('id', id, 'name', name, 'mime', mime, 'bytes', size, 'sha256', sha256)) FROM uploaded)`
		)
	);
};
