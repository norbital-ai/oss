// The API reference's JSON documents, one per namespace and per authoring skill plus `index.json`: what `docs.ts` writes to
// `build/docs/`, and the shapes its suites read them back by (`tests/support/docs.ts`).
import { Schema, Struct } from 'effect';

/** A property, prop or parameter field with its authoring guidance. */
const DocMemberSchema = Schema.Struct({
	name: Schema.String,
	type: Schema.String,
	optional: Schema.optionalKey(Schema.Literal(true)),
	summary: Schema.optionalKey(Schema.String),
	docs: Schema.optionalKey(Schema.String),
	examples: Schema.optionalKey(Schema.Array(Schema.String).pipe(Schema.mutable))
}).mapFields(Struct.map(Schema.mutableKey));
export type DocMember = typeof DocMemberSchema.Type;
/** An options parameter includes its field descriptions. */
const DocParamSchema = Schema.Struct({
	...DocMemberSchema.fields,
	fields: Schema.optionalKey(Schema.Array(DocMemberSchema).pipe(Schema.mutable))
}).mapFields(Struct.map(Schema.mutableKey));
export type DocParam = typeof DocParamSchema.Type;
/** The kind of an exported symbol. */
const DocKindSchema = Schema.Literals([
	'function',
	'component',
	'const',
	'class',
	'interface',
	'type',
	'enum',
	'namespace',
	'command'
]);
export type DocKind = typeof DocKindSchema.Type;
/** The exported symbol (or a `fuselage` command verb), its source location and its `group`: the source folder it lives in. */
const DocSymbolSchema = Schema.Struct({
	name: Schema.String,
	kind: DocKindSchema,
	signature: Schema.String,
	summary: Schema.String,
	docs: Schema.optionalKey(Schema.String),
	params: Schema.optionalKey(Schema.Array(DocParamSchema).pipe(Schema.mutable)),
	props: Schema.optionalKey(Schema.Array(DocParamSchema).pipe(Schema.mutable)),
	members: Schema.optionalKey(Schema.Array(DocMemberSchema).pipe(Schema.mutable)),
	examples: Schema.optionalKey(Schema.Array(Schema.String).pipe(Schema.mutable)),
	source: Schema.String,
	group: Schema.String
}).mapFields(Struct.map(Schema.mutableKey));
export type DocSymbol = typeof DocSymbolSchema.Type;
/** One package entry point and its complete exported symbol list. */
export const DocNamespaceSchema = Schema.Struct({
	namespace: Schema.String,
	module: Schema.String,
	summary: Schema.String,
	symbols: Schema.Array(DocSymbolSchema).pipe(Schema.mutable)
}).mapFields(Struct.map(Schema.mutableKey));
export type DocNamespace = typeof DocNamespaceSchema.Type;
/** An authoring skill and its source files. */
export const DocSkillSchema = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	files: Schema.Array(
		Schema.Struct({ path: Schema.String, text: Schema.String }).mapFields(
			Struct.map(Schema.mutableKey)
		)
	).pipe(Schema.mutable)
}).mapFields(Struct.map(Schema.mutableKey));
export type DocSkill = typeof DocSkillSchema.Type;
/** The release's namespaces, the symbols and component props without a doc comment, and the authoring skills. */
export const DocIndexSchema = Schema.Struct({
	namespaces: Schema.Array(
		Schema.Struct({
			namespace: Schema.String,
			module: Schema.String,
			summary: Schema.String,
			symbols: Schema.Number
		}).mapFields(Struct.map(Schema.mutableKey))
	).pipe(Schema.mutable),
	missing: Schema.Array(Schema.String).pipe(Schema.mutable),
	skills: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			description: Schema.String,
			files: Schema.Array(Schema.String).pipe(Schema.mutable)
		}).mapFields(Struct.map(Schema.mutableKey))
	).pipe(Schema.mutable)
}).mapFields(Struct.map(Schema.mutableKey));
export type DocIndex = typeof DocIndexSchema.Type;

/** The file a namespace is written to: `fuselage/page` → `fuselage.page.json`. */
export const doc_file = (namespace: string) => `${namespace.replaceAll('/', '.')}.json`;
/** The file a skill is written to: `formal-verification` → `skill.formal-verification.json`. */
export const skill_file = (name: string) => `skill.${name}.json`;
