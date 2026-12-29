// An action's handle as a person reads it: `orders.update` is "Updated Orders", in the audit trail and in the log alike.
import { label } from '@norbital-ai/ui';

type T = (key: string) => string;
/** A write's verb, as an event reads it. */
export const VERBS: { readonly [verb: string]: string } = {
	create: 'Created',
	update: 'Updated',
	delete: 'Deleted',
	upsert: 'Saved',
	merge: 'Merged',
	decide: 'Decided',
	start: 'Started',
	finish: 'Finished',
	remove: 'Removed',
	restore: 'Restored',
	erase: 'Erased'
};
/** A handle's words. */
export const words = (value: string) =>
	value.replaceAll(/[._]/g, ' ').replaceAll(/\s+/g, ' ').trim();
const lead = (value: string) => value.replace(/^./, (character) => character.toUpperCase());
/** A verb alone (`Updated`), or the handle's words where it has no verb of its own. */
export const verbOf = (verb: string) => VERBS[verb] ?? lead(words(verb));
/** An automation's catalog label; a model's effect by the save it follows; else its handle in words. */
export const automation_name = (t: T, name: string): string => {
	const key = `automations.${name}.label`,
		known = t(key),
		effect = /^(\w+)\.effect\./.exec(name);
	if (known !== key) return known;
	return effect === null
		? t(lead(words(name)))
		: t('After saving {what}').replace('{what}', label({ t }, effect[1] ?? ''));
};
/** An action without a verb (an automation, a decision) keeps its words; a write names each of its writes. */
export const phrase = (t: T, action: string) =>
	action
		.split(', ')
		.map((one) => {
			const dot = one.lastIndexOf('.');
			const verb = VERBS[dot <= 0 ? one : one.slice(dot + 1)];
			if (verb === undefined) return lead(words(one));
			return dot <= 0
				? t(verb)
				: t(`${verb} {what}`).replace('{what}', label({ t }, one.slice(0, dot)));
		})
		.join(', ');
