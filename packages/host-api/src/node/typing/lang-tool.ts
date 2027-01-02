// `workspace_lang`: the compiler's answers about a workspace's source, as Norbius asks for them on every host: hover,
// definition, references, outline, completions, signature, a file's errors, and a type expression over Fuselage's names.
// Positions are an editor's. Answers are filtered on the names in them, never on the program: who is no administrator
// sees no type, location or message that names a model they may not read.
import { Effect, Option, Order, Predicate, Record, Schema } from 'effect';
import type { Authority } from '../../authority.ts';
import type { HostTool } from '../../tools.ts';
import { model_input } from '../../tool-input.ts';
import type { Source, Types } from './client.ts';
import { packageText } from './packages.ts';
import { TypingError } from './process.ts';
import type { LangCompletion, LangDiagnostic, LangPosition, LangType } from './questions.ts';

/** The SDK's own types a question may name without importing them. */
const SDK_TYPES = [
	'CreateInput',
	'ImportInput',
	'InputOf',
	'Names',
	'OrderBy',
	'QueryAnswer',
	'QueryRead',
	'QueryRow',
	'Row',
	'StartInput',
	'StartOutput',
	'StoredRow',
	'UpdateInput',
	'ValueOf',
	'Where',
	'WriteInput',
	'WriteOutput'
] as const;
const IMPORTS = `import type { ${SDK_TYPES.join(', ')} } from '@norbital-ai/fuselage';`;

const OPS = [
	'hover',
	'definition',
	'references',
	'outline',
	'completions',
	'signature',
	'diagnostics',
	'type'
] as const;
const count = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }));
/** A page of completions: how many names to skip, and how many it holds. */
const page = {
	offset: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 }))
	),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })))
};
const path = Schema.NonEmptyString;
const diagnosticPaths = Schema.Array(path).check(Schema.isMinLength(1), Schema.isMaxLength(8));
/** Always a list: a model offered one expression or a list writes the list inside quotes, which is a type of its own. */
const expressions = Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1));
/**
 * Flat top-level object JSON Schema offered to LLM tool-calling providers (which require a root
 * `type: "object"` schema rather than a top-level `anyOf`). A call is decoded through the
 * strict discriminated `LangInput` union.
 */
const Offered = Schema.Struct({
	op: Schema.Literals(OPS),
	path: Schema.optionalKey(Schema.Union([path, diagnosticPaths])),
	line: Schema.optionalKey(count),
	column: Schema.optionalKey(count),
	type: Schema.optionalKey(expressions),
	prefix: Schema.optionalKey(Schema.String),
	...page
});
const place = { path, line: count, column: count };
const LangInput = Schema.Union([
	Schema.Struct({
		op: Schema.Literals(['hover', 'definition', 'references', 'signature']),
		...place
	}),
	Schema.Struct({
		op: Schema.Literal('completions'),
		...place,
		prefix: Schema.optionalKey(Schema.String),
		...page
	}),
	Schema.Struct({ op: Schema.Literal('outline'), path }),
	Schema.Struct({
		op: Schema.Literal('diagnostics'),
		path: Schema.Union([path, diagnosticPaths])
	}),
	Schema.Struct({
		op: Schema.Literal('type'),
		type: expressions
	})
]);
type LangInput = typeof LangInput.Type;
const operationOf = Schema.decodeUnknownOption(Schema.Struct({ op: Schema.Literals(OPS) }));
/** What an input that did not decode still needs, for the op it names. */
const invalidInput = (input: Schema.Json) => {
	const op = Option.getOrUndefined(operationOf(input))?.op;
	switch (op) {
		case undefined:
			return `op is one of ${OPS.join(', ')}`;
		case 'type':
			return 'type needs type: a list of type expressions';
		case 'outline':
			return 'outline needs path';
		case 'diagnostics':
			return 'diagnostics needs path: supply a filename or 1–8 filenames';
		case 'completions':
			return 'completions needs path, line and column (1-based); it may take prefix, offset (from 0) and limit (1 to 200)';
		default:
			return `${op} needs path, line and column (1-based)`;
	}
};
/** An answer's text stays in every later step's context: a long one is cut, and a narrower question answers the rest. */
const TEXT_LIMIT = 4_000;
/**
 * A diagnostic's text as the model reads it (`packageText`): whole up to `chars`, past that its head and its tail, since
 * a type error's chain names what failed first and ends in why.
 */
export const diagnosticText = (text: string, chars = 600): string => {
	const plain = packageText(text),
		head = chars / 3;
	return plain.length <= chars ? plain : `${plain.slice(0, head)} … ${plain.slice(head - chars)}`;
};
/** A position in an installed package is no file to read: its package and module. */
export const located = (p: LangPosition): Schema.Json => {
	const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(p.path);
	return m === null
		? p
		: {
				package: m[1] ?? '',
				module: m[2] ?? '',
				line: p.line
			};
};
const clip = (text: string) => {
	const plain = packageText(text);
	return plain.length > TEXT_LIMIT
		? `${plain.slice(0, TEXT_LIMIT)}… (${plain.length} chars)`
		: plain;
};

/** What to ask instead of a type expression that did not compile: read off what the compiler `said`, and the names `near`. */
const typeHint = (said: string, near: readonly string[]): string | undefined => {
	// a guessed subpath: name the ones the package has, or the next guess is another path
	const unresolved = /Cannot find module '((?:@[^/']+\/)?[^/']+)/.exec(said)?.[1];
	if (unresolved !== undefined && near.length > 0)
		return `No such module. ${unresolved} exports exactly: ${near.join(', ')}.`;
	const generic = /Generic type '([^']+)' requires (?:between )?(\d+)/.exec(said);
	if (generic !== null)
		return `${generic[1]} requires ${generic[2]} explicit type argument(s) (for example, Row<'model'>, Where<'model'>, WriteInput<'model.create'>).`;
	if (/refers to a value, but is being used as a type/i.test(said))
		return "That export is a value. Use typeof import('package').name for its type.";
	const missing = /has no exported member '([^']+)'/i.exec(said)?.[1],
		offered = near.map((name) => name.replace(/^typeof /, "typeof import('package').")).join(', ');
	if (missing !== undefined && near.length > 0)
		return `'${missing}' is not exported. Near it that module exports: ${offered}. A component's own type answers what it takes.`;
	if (missing !== undefined)
		return `'${missing}' is not exported. If it is a value export, use typeof import('package').${missing}. A name shown inside another answer may be internal: query the member that has it (X['member']) instead; a function's members list each call's parameters.`;
	const unnamed = /Cannot find name '(\w+)'/.exec(said)?.[1];
	if (unnamed !== undefined && near.length > 0)
		return `No type is called '${unnamed}' here. Near it import('@norbital-ai/fuselage') has: ${offered}.`;
	if (unnamed !== undefined || /not exported/i.test(said))
		return 'Only an exported type can be named. Complete the package exports or query a member of a value.';
	return undefined;
};

/** The models a non-admin may not read, and the tests an answer's names fail. */
const hiddenOf = (authority: Authority, paths: readonly string[]) => {
	if (authority.admin) return { path: () => false, text: () => false };
	const hidden = [
		...new Set(paths.flatMap((path) => /^src\/data\/model\/([^/]+)\//.exec(path)?.[1] ?? []))
	].filter((m) => Object.keys(authority.models[m]?.read ?? {}).length === 0);
	return {
		path: (path: string) => hidden.some((m) => path.startsWith(`src/data/model/${m}/`)),
		text: (text: string) =>
			hidden.some((m) => [`"${m}"`, `'${m}'`, `"${m}.`, `'${m}.`].some((q) => text.includes(q)))
	};
};

const given = <T extends { readonly [field: string]: unknown }>(fields: T) =>
	Record.filter(fields, Predicate.isNotUndefined);
/** What the compiler says of a symbol or a type expression. */
type Described = Readonly<{
	name?: string;
	type?: string;
	docs: string;
	at?: LangPosition;
	members?: readonly string[];
}>;

type Hidden = ReturnType<typeof hiddenOf>;

const described = (hidden: Hidden, found: Described | null) => {
	if (
		found === null ||
		hidden.text(`${found.type ?? ''} ${found.docs}`) ||
		(found.at !== undefined && hidden.path(found.at.path))
	)
		return { error: 'No type you may see at that position.' };
	const { name, type, docs, at } = found,
		members = (found.members ?? []).filter((member) => !hidden.text(member));
	return {
		...given({ name, type: type && clip(type) }),
		docs: clip(docs),
		...given({ at: at && located(at) }),
		...(members.length === 0 ? {} : { members: members.map(packageText) })
	};
};

const diagnosed = (hidden: Hidden, found: readonly LangDiagnostic[]) =>
	found
		.filter((one) => !hidden.path(one.path) && !hidden.text(one.message))
		.map((one) => ({ ...one, message: diagnosticText(one.message, TEXT_LIMIT) }));

const evaluated = (hidden: Hidden, found: LangType | null) => {
	if (found === null) return described(hidden, null);
	if ('diagnostics' in found) {
		const said = found.diagnostics.map((one) => one.message).join(' ');
		return {
			code: 'invalid_type',
			error: 'The type query has compiler errors.',
			diagnostics: diagnosed(hidden, found.diagnostics),
			...given({
				hint: typeHint(
					said,
					(found.near ?? []).filter((name) => !hidden.text(`'${name.replace('typeof ', '')}'`))
				)
			})
		};
	}
	const shown = described(hidden, found);
	if ('error' in shown) return shown;
	if (found.type === 'never')
		return {
			...shown,
			hint: "never: no value has this type. Parameters<> and ReturnType<> erase an overloaded or generic function to it: query the function itself, whose members list each call's parameters."
		};
	// a large type keeps its comment and members: they are what a reader wants of it
	if (found.type.length > TEXT_LIMIT)
		return {
			...shown,
			code: 'type_too_large',
			characters: found.type.length,
			limit: TEXT_LIMIT,
			type: `${found.type.slice(0, TEXT_LIMIT)}…`
		};
	return shown;
};

const declared = (hidden: Hidden, at: LangPosition | null) =>
	at === null || hidden.path(at.path)
		? { error: 'No declaration you may see.' }
		: { at: located(at) };

const byName = Order.mapInput(Order.String, ({ name }: LangCompletion) => name);

const completed = (
	hidden: Hidden,
	{ prefix = '', offset = 0, limit = 50 }: Extract<LangInput, { op: 'completions' }>,
	items: readonly LangCompletion[]
) => {
	const end = offset + limit,
		visible = items
			.filter(
				({ name, detail = '' }) => !hidden.text(`"${name}" ${detail}`) && name.startsWith(prefix)
			)
			.toSorted(byName);
	return {
		completions: visible.slice(offset, end),
		total: visible.length,
		next: end < visible.length ? end : null
	};
};

/** One call's questions of one source, answering only what names nothing `hidden` from its asker. */
type Asking = { readonly types: Types; readonly source: Source; readonly hidden: Hidden };
/** An answer as `shape` puts it, or why there is none. */
const answer = <A>(question: Effect.Effect<A, TypingError>, shape: (answer: A) => object) =>
	question.pipe(
		Effect.map(shape),
		Effect.catch(({ message }) => Effect.succeed({ error: message }))
	);

const ofType = ({ types, source, hidden }: Asking, type: string) =>
	hidden.text(type)
		? Effect.succeed({ error: 'No type you may see.' })
		: answer(types.type(source, { imports: IMPORTS, type }), (found) => evaluated(hidden, found));

/** Any question but a type expression's, of one file. */
const ofFile = (
	{ types, source, hidden }: Asking,
	i:
		| Exclude<LangInput, { op: 'type' | 'diagnostics' }>
		| { readonly op: 'diagnostics'; readonly path: string }
) => {
	if (hidden.path(i.path)) return Effect.succeed({ error: `No file '${i.path}' you may see.` });
	if (i.op === 'outline') return answer(types.outline(source, i.path), (items) => ({ items }));
	if (i.op === 'diagnostics')
		return answer(types.diagnose(source, i.path), (found) => ({
			diagnostics: diagnosed(hidden, found)
		}));
	const at = { path: i.path, line: i.line, column: i.column };
	switch (i.op) {
		case 'hover':
			return answer(types.hover(source, at), (found) => described(hidden, found));
		case 'definition':
			return answer(types.definition(source, at), (found) => declared(hidden, found));
		case 'references':
			return answer(types.references(source, at), (found) => ({
				references: found.filter(({ path }) => !hidden.path(path)).map(located)
			}));
		case 'signature':
			return answer(types.signature(source, at), (found) => ({
				signatures: found.filter((one) => !hidden.text(one)).map(clip)
			}));
		case 'completions':
			return answer(types.completions(source, at), (items) => completed(hidden, i, items));
	}
};

const answerTo = (asking: Asking, input: LangInput): Effect.Effect<object> => {
	if (input.op === 'type')
		return Effect.map(
			Effect.forEach(input.type, (type) =>
				Effect.map(ofType(asking, type), (answer) => ({ type, answer }))
			),
			(answers) => ({ answers })
		);
	if (input.op !== 'diagnostics') return ofFile(asking, input);
	const { path } = input;
	if (typeof path === 'string') return ofFile(asking, { op: 'diagnostics', path });
	return Effect.map(
		Effect.forEach(new Set(path), (path) =>
			Effect.map(ofFile(asking, { op: 'diagnostics', path }), (answer) => ({ path, answer }))
		),
		(answers) => ({ answers })
	);
};

const jsonSchema = (schema: Schema.Constraint) =>
	Schema.decodeUnknownSync(Schema.Json)(
		Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' }).schema
	);
const decodeInput = Schema.decodeUnknownOption(LangInput);
const offered = jsonSchema(Offered),
	meant = model_input(offered);

/** `workspace_lang` over what `source` is as each call asks. */
export const lang_tool = (
	types: Types,
	source: Effect.Effect<Source, TypingError>,
	authority: Authority,
	run: <A>(
		effect: Effect.Effect<A>,
		options: { readonly signal: AbortSignal }
	) => Promise<A> = Effect.runPromise
): HostTool => ({
	name: 'workspace_lang',
	behavior: { pure: true, data: true },
	read_only: true,
	// it reads the workspace's own source, hiding the models this person may not read: every staff member's
	source: true,
	description:
		"The compiler: the source of truth for workspace source code and the SDK it imports, before writing it. For the input of a `ctx` call in `run_js` ask `describe_workspace { names }` instead. op type answers a list of type expressions (`Row<'model'>`, `Where<'model'>`, `CreateInput<'model'>`, `UpdateInput<'model'>`, `WriteInput<'model.create'>`, `QueryRow<'model', 'query name'>`, `StartInput<'automation'>`, `import('package').X` (a component answers its props), `typeof import('package').x`, `X['field']`) — with exact compiler-resolved shapes, doc comments and every member's type (zero `any`); `typeof import('package')` lists its exports. For Svelte components derive props with `import('svelte').ComponentProps<typeof import('package').Component>`. diagnostics takes one path or an array of 1–8 paths for related edits, all from the same saved tree; completions, hover, definition, references and signature take path, line and column (1-based); outline takes path.",
	input: offered,
	call: (given, _context, signal) => {
		const input = decodeInput(meant(given));
		if (Option.isNone(input)) return Promise.resolve({ error: invalidInput(given) });
		return run(
			Effect.gen(function* () {
				const now = yield* source;
				const { files } = yield* now.read;
				const hidden = hiddenOf(authority, [...files.keys(), ...now.changed.keys()]);
				return yield* answerTo({ types, source: now, hidden }, input.value);
			}).pipe(
				Effect.catch(({ message }) => Effect.succeed({ error: message })),
				Effect.map(Schema.decodeUnknownSync(Schema.Json))
			),
			{ signal }
		);
	}
});
