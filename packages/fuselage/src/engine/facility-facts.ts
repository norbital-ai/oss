// What a facility call reads and stores, for the two callers of `Facilities`: an automation's run and a person's script.
import { Option, Schema } from 'effect';
import { inferArgsOf } from './agent/infer-args.ts';
import { EmbedInputs, ImageOptions, Reference } from './facilities.ts';
import type { FacilityCall } from './services.ts';

/**
 * What a facility call is to its caller's gates, decoded once from its arguments with the shapes the dispatcher takes: the
 * stored files it reads (each must be the caller's to read), whether it stores a new one (then the caller's own),
 * and the host tools an inference names. Arguments of another shape gate nothing; the dispatcher refuses them.
 */
export type CallFacts = {
	readonly reads: readonly string[];
	readonly stores: boolean;
	readonly tools: readonly string[] | undefined;
};
const decodeIngestOptions = Schema.decodeUnknownOption(
	Schema.Struct({ for: Schema.optionalKey(Schema.String) })
);
const NO_FACTS: CallFacts = { reads: [], stores: false, tools: undefined };
// built lazily once on first call: `facilities.ts` reaches this module through the agent's tools, so its schemas are not there at load
const makeFactDecoders = () => ({
	referenceOf: Schema.decodeUnknownOption(Reference),
	imageOptionsOf: Schema.decodeUnknownOption(ImageOptions),
	documentOptionsOf: Schema.decodeUnknownOption(
		Schema.Struct({ reference: Schema.optionalKey(Reference) })
	),
	printedOf: Schema.decodeUnknownOption(Schema.Struct({ file: Reference })),
	embedInputsOf: Schema.decodeUnknownOption(EmbedInputs)
});
let factDecoders: ReturnType<typeof makeFactDecoders> | undefined;
export function factsOf(call: FacilityCall): CallFacts {
	factDecoders ??= makeFactDecoders();
	const [first, options] = call.args,
		{ referenceOf, imageOptionsOf, documentOptionsOf, printedOf, embedInputsOf } = factDecoders;
	const ids = (refs: readonly (string | { readonly id: string })[]) =>
		refs.flatMap((ref) => (typeof ref === 'string' ? [] : [ref.id]));
	switch (call._tag) {
		case 'files.put':
		case 'browser.download':
			return { ...NO_FACTS, stores: true };
		case 'files.image':
			return {
				...NO_FACTS,
				reads: ids(Option.toArray(referenceOf(first))),
				stores: Option.exists(imageOptionsOf(options ?? {}), (o) => o.jpeg !== undefined)
			};
		case 'files.meta':
		case 'files.get':
		case 'files.url':
			return { ...NO_FACTS, reads: ids(Option.toArray(referenceOf(first))) };
		case 'convert.ingest':
			return {
				...NO_FACTS,
				reads: ids(Option.toArray(referenceOf(first))),
				stores: Option.exists(decodeIngestOptions(options ?? {}), (o) => o.for !== undefined)
			};
		case 'convert.document':
			return {
				...NO_FACTS,
				reads: ids([
					...Option.toArray(printedOf(first)).map(({ file }) => file),
					...Option.toArray(documentOptionsOf(options)).flatMap((o) =>
						o.reference === undefined ? [] : [o.reference]
					)
				]),
				stores: true
			};
		case 'ai.embed':
			return {
				...NO_FACTS,
				reads: ids(Option.getOrElse(embedInputsOf(first), () => []))
			};
		case 'ai.sys_2.infer': {
			const a = Option.getOrUndefined(inferArgsOf(first ?? {}));
			return { ...NO_FACTS, reads: ids(a?.files ?? []), tools: a?.tools };
		}
		default:
			return NO_FACTS;
	}
}
