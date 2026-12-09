import { Predicate } from 'effect';
import type { Json } from '@norbital-ai/store';
import type { Value } from '@norbital-ai/store/kind';
import type { UiContext, ViewFuselage } from './contract.js';
import type { ModelExposure } from '../kinds/context.js';
const withOutput = (layer: Json, output: string | undefined): Json =>
	output !== undefined && Predicate.isObject(layer) && layer['output'] === undefined
		? { ...layer, output }
		: layer;
/**
 * A view's read request with each root that names no `output` reading the one the catalog gives the caller's views
 * (`ModelExposure.output`; absent: `default`).
 */
export const withOutputs = (
	request: { readonly [path: string]: Json },
	catalog: { readonly [model: string]: ModelExposure } | undefined
): { readonly [path: string]: Json } =>
	Object.fromEntries(
		Object.entries(request).map(([path, layer]) => {
			const output = path.includes('.') ? undefined : catalog?.[path]?.output;
			return [path, withOutput(layer, output)];
		})
	);
/** `ctx`'s view client, its reads in the caller's view outputs; controlled local views render without one. */
export const optional_fuselage_of = (ctx: UiContext): ViewFuselage | undefined => {
	const first = ctx.ui.fuselage;
	if (first === undefined) return undefined;
	// every member reads through the host's current client; its reads gain the views' outputs
	return new Proxy(first, {
		get: (_target, key) => {
			const target = ctx.ui.fuselage ?? first,
				catalog = ctx.ui.kinds.catalog;
			if (key === 'query')
				return (request: { readonly [path: string]: Json }) =>
					target.query(withOutputs(request, catalog));
			const judged = key === 'permitted_query' ? target.permitted_query : undefined;
			if (judged !== undefined)
				return (
					request: { readonly [path: string]: Json },
					permissions: Parameters<typeof judged>[1]
				) => judged.call(target, withOutputs(request, catalog), permissions);
			if (key === 'aggregate')
				return (model: string, args: Value) =>
					target.aggregate(model, withOutput(args, catalog?.[model]?.output));
			const value: unknown = Reflect.get(target, key);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
};
/** `ctx`'s words and locale: the view client's, else the ui's English (a host's local view without a tenant client). */
export const words_of = (ctx: UiContext): Pick<ViewFuselage, 't' | 'locale'> =>
	optional_fuselage_of(ctx) ?? { t: (key) => key, locale: ctx.ui.kinds.locale ?? 'en' };
/** `ctx`'s view client for native reads, actions and translated text. */
export function fuselage_of(ctx: UiContext): ViewFuselage {
	const fuselage = optional_fuselage_of(ctx);
	if (fuselage === undefined) throw new Error('A view needs the shell: pass the page ctx with its ui.fuselage.');
	return fuselage;
}
