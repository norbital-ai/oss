// A source edit's files and compact diffs, for the panel's Changes tab. A step its tool declares a source edit
// (`ToolBehavior.source_edit`) reads them off its call, whose answer stays `{ path, diagnostics }` so a diff never
// enters the model's context.
import { Option, Schema } from 'effect';
import type { ToolBehavior } from '@norbital-ai/host-api';

type Change = { path: string; diff: string; change?: string };

const DIFF_CHARS = 8000;
const decodePatch = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ patchText: Schema.String }))
);
const decodeEdit = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			path: Schema.String,
			content: Schema.optionalKey(Schema.String),
			oldString: Schema.optionalKey(Schema.String),
			newString: Schema.optionalKey(Schema.String)
		})
	)
);

const CHANGE: { readonly [verb: string]: string } = {
	Add: 'added',
	Update: 'modified',
	Delete: 'deleted'
};
/** A patch's files as unified hunks: `@@` lines, then lines marked ` `, `-` or `+`; an added file is all `+`. */
function patchChanges(patch: string): Change[] {
	const files: Change[] = [];
	for (const line of patch.split('\n')) {
		const [, verb = '', path = ''] =
			/^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trimEnd()) ?? [];
		const change = CHANGE[verb],
			file = files.at(-1);
		if (change !== undefined) files.push({ path, diff: '', change });
		else if (file === undefined) continue;
		else if (line.startsWith('*** Move to: '))
			file.path = `${file.path} → ${line.slice('*** Move to: '.length).trim()}`;
		else if (!line.startsWith('***') && /^[-+ @]/.test(line))
			file.diff = file.diff === '' ? line : `${file.diff}\n${line}`;
	}
	return files.map((file) => ({ ...file, diff: file.diff.slice(0, DIFF_CHARS) }));
}

const marked = (mark: string, text: string) => mark + text.replaceAll('\n', `\n${mark}`);

export function changesOf(step: {
	readonly behavior?: ToolBehavior;
	readonly args?: string;
}): readonly Change[] | undefined {
	if (step.behavior?.source_edit !== true) return undefined;
	const patch = Option.getOrUndefined(decodePatch(step.args));
	if (patch !== undefined) return patchChanges(patch.patchText);
	const edit = Option.getOrUndefined(decodeEdit(step.args));
	if (edit === undefined) return undefined;
	const { path, content, oldString, newString } = edit;
	if (content !== undefined) return [{ path, diff: marked('+', content).slice(0, DIFF_CHARS) }];
	if (oldString === undefined || newString === undefined) return undefined;
	const diff = `${marked('-', oldString)}\n${marked('+', newString)}`;
	return [{ path, diff: diff.slice(0, DIFF_CHARS) }];
}
