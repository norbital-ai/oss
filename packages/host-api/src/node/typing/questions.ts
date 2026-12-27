// What the type service is asked, and what it answers: the one list both ends of its socket are made from.
import { Schema } from 'effect';
import { Rpc, RpcGroup } from 'effect/rpc';
import type { CheckDiagnostic } from '../../diagnostic.ts';
import { PackageSet } from './packages.ts';
import { TypingError } from './process.ts';

/** An editor's position: workspace-relative path, 1-based line and column. A dependency's path is `node_modules/…`. */
export const LangPosition = Schema.Struct({
	path: Schema.String,
	line: Schema.Number,
	column: Schema.Number
});
export type LangPosition = typeof LangPosition.Type;
/** A TypeScript or Svelte diagnostic at a workspace position; `code` 0 for a component that does not parse. */
export const LangDiagnostic = Schema.Struct({
	...LangPosition.fields,
	code: Schema.Number,
	category: Schema.Literals(['error', 'warning', 'suggestion', 'message']),
	message: Schema.String
});
export type LangDiagnostic = typeof LangDiagnostic.Type;
/** What stops a check of what was `found`, as a check says it. */
export const typeErrors = (found: readonly LangDiagnostic[]): readonly CheckDiagnostic[] =>
	found
		.filter(({ category }) => category === 'error' || category === 'warning')
		.map(({ code, path, line, column, message }) => ({
			code: code === 0 ? 'types/svelte' : `types/TS${code}`,
			path,
			line,
			message: `${path}:${line}:${column}: ${message}`
		}));
/** Hover result at a workspace position: symbol name, compiler-resolved type, docs and declaration site. */
export const LangHover = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	type: Schema.optionalKey(Schema.String),
	docs: Schema.String,
	/** Where the symbol (an import's target) is declared. */
	at: Schema.optionalKey(LangPosition)
});
export type LangHover = typeof LangHover.Type;
/** A type expression as the compiler resolves it, its top level expanded: its type, its docs and its members. */
export const LangTypeText = Schema.Struct({
	type: Schema.String,
	docs: Schema.String,
	members: Schema.optionalKey(Schema.Array(Schema.String))
});
export type LangTypeText = typeof LangTypeText.Type;
/** A type expression's answer, or the errors of asking it. */
export const LangType = Schema.Union([
	Schema.Struct({
		diagnostics: Schema.Array(LangDiagnostic),
		/** The names nearest the one a module was asked for and lacks, a value as `typeof <name>`. */
		near: Schema.optionalKey(Schema.Array(Schema.String))
	}),
	LangTypeText
]);
export type LangType = typeof LangType.Type;
/** One top-level declaration in a workspace file outline. */
export const LangOutline = Schema.Struct({
	kind: Schema.String,
	name: Schema.NullOr(Schema.String),
	line: Schema.Number
});
export type LangOutline = typeof LangOutline.Type;
/** One completion candidate returned at a workspace position. */
export const LangCompletion = Schema.Struct({
	name: Schema.String,
	kind: Schema.optionalKey(Schema.String),
	detail: Schema.optionalKey(Schema.String)
});
export type LangCompletion = typeof LangCompletion.Type;

/** A workspace's files as someone has them: those of a base the service may hold open, and what differs from it. */
const Copy = Schema.Struct({
	/** Whose turn a question waits for, and who pays for it. */
	id: Schema.String,
	/** What the base is called: a name that stands for its files and packages, never for others. */
	base: Schema.String,
	/** This copy's own files by workspace-relative path, `null` for one it does not have. */
	changed: Schema.ReadonlyMap(Schema.String, Schema.NullOr(Schema.String))
});
/** Files as a question carries them: `Source` without what it is read from. */
export type Copy = typeof Copy.Type;
/** What a base is opened from. */
export const Base = Schema.Struct({
	/** Every text file the compiler reads, by workspace-relative path. */
	files: Schema.ReadonlyMap(Schema.String, Schema.String),
	packages: PackageSet
});
export type Base = typeof Base.Type;
const ScriptWorkspace = Schema.Struct({
	id: Schema.String,
	/** Its release's Fuselage: the package's folder in the store. */
	fuselage: Schema.String,
	/** Its generated type files by workspace-relative path: `.norbital/names.ts` and what stands beside it. */
	types: Schema.ReadonlyMap(Schema.String, Schema.String)
});
/** A workspace as its scripts see it. */
export type ScriptWorkspace = typeof ScriptWorkspace.Type;

const ScriptDiagnostic = Schema.Struct({
	code: Schema.String,
	severity: Schema.Literals(['error', 'warning']),
	line: Schema.Number,
	column: Schema.Number,
	message: Schema.String
});

/** An answer, and the CPU its asker owes for it and for what they did not stay for. */
const metered = <S extends Schema.Top>(answer: S) =>
	Schema.Struct({ answer, cpuMs: Schema.Number });
const asked = <const Tag extends string, S extends Schema.Top>(tag: Tag, answer: S) =>
	Rpc.make(tag, {
		payload: { copy: Copy, at: LangPosition },
		success: metered(answer),
		error: TypingError
	});

export const Questions = RpcGroup.make(
	Rpc.make('open', {
		payload: { id: Schema.String, name: Schema.String, base: Base },
		success: metered(Schema.Null),
		error: TypingError
	}),
	asked('hover', Schema.NullOr(LangHover)),
	asked('definition', Schema.NullOr(LangPosition)),
	asked('references', Schema.Array(LangPosition)),
	asked('completions', Schema.Array(LangCompletion)),
	/** The complete callable type, retaining constraints, optional and rest parameters and overloads. */
	asked('signature', Schema.Array(Schema.String)),
	Rpc.make('outline', {
		payload: { copy: Copy, path: Schema.String },
		success: metered(Schema.Array(LangOutline)),
		error: TypingError
	}),
	/** A type expression over the copy's program, after `imports`. */
	Rpc.make('type', {
		payload: { copy: Copy, imports: Schema.String, type: Schema.String },
		success: metered(Schema.NullOr(LangType)),
		error: TypingError
	}),
	/** One file's errors. */
	Rpc.make('diagnose', {
		payload: { copy: Copy, path: Schema.String },
		success: metered(Schema.Array(LangDiagnostic)),
		error: TypingError
	}),
	/** The whole copy's errors; with `every`, no file is answered from an earlier check of the workspace. */
	Rpc.make('errors', {
		payload: { copy: Copy, every: Schema.Boolean },
		success: metered(Schema.Array(LangDiagnostic)),
		error: TypingError
	}),
	/** Checks an inline script (types and safety rules, answering its JavaScript) or a private `.ts` module graph. */
	Rpc.make('check', {
		payload: {
			workspace: ScriptWorkspace,
			input: Schema.Struct({
				code: Schema.String,
				scopeDts: Schema.String,
				inputNames: Schema.optionalKey(Schema.Array(Schema.String)),
				inputType: Schema.optionalKey(Schema.String),
				moduleFiles: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
				fallbackNames: Schema.optionalKey(Schema.String)
			})
		},
		success: metered(
			Schema.Union([
				Schema.Struct({
					ok: Schema.Literal(true),
					js: Schema.String,
					warnings: Schema.Array(ScriptDiagnostic)
				}),
				Schema.Struct({ ok: Schema.Literal(false), diagnostics: Schema.Array(ScriptDiagnostic) })
			])
		),
		error: TypingError
	}),
	/** Resolves type expressions under one preamble. */
	Rpc.make('describe', {
		payload: {
			workspace: ScriptWorkspace,
			input: Schema.Struct({
				preamble: Schema.String,
				expressions: Schema.Array(Schema.String),
				fallbackNames: Schema.optionalKey(Schema.String)
			})
		},
		success: metered(
			Schema.Array(
				Schema.Union([
					Schema.Struct({ ok: Schema.Literal(true), type: Schema.String, docs: Schema.String }),
					Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })
				])
			)
		),
		error: TypingError
	})
);
