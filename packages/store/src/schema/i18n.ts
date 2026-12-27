// The translations a database keeps of a table's `translate` fields: one hidden column, cleared per field by the
// database itself whenever the text it was made from changes, however that text is written.
import { I18N_COLUMN } from '../catalog.ts';
import { literal, q } from '../sql.ts';

const I18N = q(I18N_COLUMN);

/** The rows with a text no translation is kept for: the condition of their partial index, and of every look for work. */
export const untranslated = (fields: readonly string[]): string =>
	`(${fields.map((f) => `(btrim(${q(f)}) <> '' and not coalesce(${I18N} ? ${literal(f)}, false))`).join(' or ')})`;

/** The body of the trigger that removes a field's translations when its text changes. */
export const i18n_trigger = (name: string, fields: readonly string[]): string =>
	`create or replace function ${name}() returns trigger language plpgsql as $store_i18n$ begin ${fields.map((f) => `if new.${q(f)} is distinct from old.${q(f)} then new.${I18N} := new.${I18N} - ${literal(f)}; end if;`).join(' ')} return new; end $store_i18n$`;

/** One field's translations as one text for the search document: a generated column needs it immutable. */
export const I18N_TEXT =
	"create or replace function store_i18n_text(i18n jsonb, field text) returns text language sql immutable parallel safe return (select string_agg(value, ' ' order by key) from jsonb_each_text(i18n -> field) where key <> 'of')";
