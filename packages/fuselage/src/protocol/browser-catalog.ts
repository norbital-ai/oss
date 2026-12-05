// Pure-kind browser catalog schema: imports only `@norbital-ai/store/kind`, never `@norbital-ai/store`, `system/index.ts`, or `cel-js`.
import { Schema } from 'effect';
import { KindSchema } from '@norbital-ai/store/kind';

/**
 * What the browser knows of the caller's models (the shell boot's `catalog`): readable fields as declared, the
 * one-relations it may use (with their inverse names) and the many-relations it exposes.
 */
export const BrowserCatalog = Schema.Record(
	Schema.String,
	Schema.Struct({
		fields: Schema.Record(Schema.String, KindSchema),
		relations: Schema.optionalKey(
			Schema.Record(
				Schema.String,
				Schema.Struct({
					targets: Schema.Array(Schema.String),
					inverse: Schema.optionalKey(Schema.String)
				})
			)
		),
		many: Schema.optionalKey(Schema.Array(Schema.String)),
		search: Schema.optionalKey(Schema.Array(Schema.String)),
		record_label: Schema.optionalKey(Schema.String),
		semantic: Schema.optionalKey(Schema.Literal(true))
	})
);
export type BrowserCatalog = typeof BrowserCatalog.Type;
