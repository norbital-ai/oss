// The texts a workspace keeps in each of its languages (`translate: true`), and what queues the run that writes them
// (`fuselage.translate`, integrations/translate.ts): a commit that changes one, a load of seed rows, a release that marks
// other fields or speaks other languages, and the retention pass, which goes on with what a month's limit left.
import { literal, q, untranslated } from '@norbital-ai/store';
import { catalog_of } from '../access/pred.ts';
import type { EngineManifest } from '../manifest.ts';
import type { Chain } from '../write/sql.ts';
import { enqueueDrain } from './queue.ts';

export const TRANSLATE = 'fuselage.translate';
/** The marks and languages each model's kept translations were made for (`marksOf`), in `sys_config`. */
export const MARKS_KEY = 'translate.marks';

export const languagesOf = (m: EngineManifest): readonly string[] =>
	m.workspace.languages ?? ['en'];
/** Each model with `translate` fields, and those fields. */
export const translatedModels = (m: EngineManifest): ReadonlyMap<string, readonly string[]> =>
	new Map(
		[...catalog_of(m).models.values()].flatMap(({ name, translated }) =>
			translated.length === 0 ? [] : [[name, translated] as const]
		)
	);
export const marksOf = (m: EngineManifest): Readonly<Record<string, string>> =>
	Object.fromEntries(
		[...translatedModels(m)].map(([model, fields]) => [
			model,
			`${fields.toSorted().join()} ${languagesOf(m).toSorted().join()}`
		])
	);

/** SQL: a marked text waits for its translations, or a model's were made for other marks. */
export const translationDue = (m: EngineManifest, c: Chain): string => {
	const models = translatedModels(m);
	if (models.size === 0) return 'false';
	return `((SELECT value::jsonb FROM sys_config WHERE key = '${MARKS_KEY}') IS DISTINCT FROM ${c.p(marksOf(m))}::jsonb
		OR ${[...models].map(([model, fields]) => `EXISTS (SELECT 1 FROM ${q(model)} WHERE ${untranslated(fields)})`).join(' OR ')})`;
};
/** Queues the run where there is work for it. */
export const queueTranslations = (m: EngineManifest, c: Chain, now: string): void => {
	if (translatedModels(m).size > 0)
		enqueueDrain(c, TRANSLATE, c.shared('now', now), translationDue(m, c));
};
/** Queues the run for a commit's own rows (`allp`) whose marked texts it changed. */
export const queueWrittenTexts = (
	m: EngineManifest,
	c: Chain,
	now: string,
	written: ReadonlySet<string>
): void => {
	const changed = [...translatedModels(m)]
		.filter(([model]) => written.has(model))
		.map(
			([model, fields]) =>
				`(x.c = ${literal(model)} AND (${fields.map((f) => `x.o ->> ${literal(f)} IS DISTINCT FROM x.n ->> ${literal(f)}`).join(' OR ')}))`
		);
	if (changed.length > 0)
		enqueueDrain(
			c,
			TRANSLATE,
			c.shared('now', now),
			`EXISTS (SELECT 1 FROM allp x WHERE x.op <> 'delete' AND (${changed.join(' OR ')}))`
		);
};
