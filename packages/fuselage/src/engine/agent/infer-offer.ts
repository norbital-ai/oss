// What an inference tells its model and offers it: the instructions for its mode and output, the tools it works with and
// the two that end it.
import type { TypingPort } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { GuestIsolates } from '../ports.ts';
import type { InferTool } from './ai.ts';
import { codeModeApi } from './code-mode-sdk.ts';
import type { InferOutput } from './infer-output.ts';

/** How an inference runs: one shot with no tools, its tools called directly, or called by scripts in `run_js`. */
export type InferMode =
	| { readonly _tag: 'SingleInfer' }
	| { readonly _tag: 'DirectInfer' }
	| {
			readonly _tag: 'CodeModeInfer';
			readonly guest: GuestIsolates['Service'];
			readonly typeService: TypingPort | undefined;
			readonly scopeDts: string;
	  };
type Offered = Pick<InferTool, 'name' | 'description' | 'input' | 'behavior'>;
export const RUN_JS = 'run_js',
	SUBMIT = 'submit',
	REFUSE = 'refuse';

const object = (properties: { [name: string]: Json }, required: readonly string[] = []): Json => ({
	type: 'object',
	additionalProperties: false,
	required: [...required],
	properties
});
const refuseTool: Offered = {
	name: REFUSE,
	behavior: {},
	description:
		'Refuse the request and pass a clear error message back to the caller when the request cannot be fulfilled as asked. Do not guess or fabricate an answer.',
	input: object({ message: { type: 'string' } }, ['message'])
};
const runJsTool: Offered = {
	name: RUN_JS,
	behavior: { data: true },
	description: [
		'Run read-only TypeScript to query tools, aggregate or transform `input.draft`.',
		'Omit code fences. Use an explicit `return` with compact JSON.',
		'Available tools are read-only and called via `await tools.<name>(input)`. No mutations, no network/HTTP, no timers, no imports.',
		'The current draft (including `initial` or prior file batches) is available as `input.draft`. Returning a JSON value updates the draft for `submit`.'
	].join('\n'),
	input: object({ code: { type: 'string' } }, ['code'])
};
const submitTool = (shape: Json, scripted: boolean): Offered => ({
	name: SUBMIT,
	behavior: {},
	description: scripted
		? 'Submit the final answer. Pass `{ value }` explicitly, or omit `value` to submit the latest JSON value returned by `run_js`.'
		: 'Submit the complete structured answer matching the required JSON Schema.',
	input: object({ value: shape }, scripted ? [] : ['value'])
});

const instructions = (mode: InferMode, structured: boolean): string => {
	switch (mode._tag) {
		case 'SingleInfer':
			return structured ? 'Return ONLY a JSON value matching the required schema.' : '';
		case 'CodeModeInfer':
			return structured
				? `Use \`${RUN_JS}\` to query read-only tools, compute, or transform \`input.draft\`, then call \`${SUBMIT}\` (with \`{ value }\` or omitting \`value\` to submit the last JSON returned by \`${RUN_JS}\`). Call \`${REFUSE}\` if the request cannot be fulfilled.`
				: `Use \`${RUN_JS}\` to call read-only tools.`;
		case 'DirectInfer':
			return structured
				? `Use available tools if needed, then call \`${SUBMIT}\` with \`{ value }\` (or return the JSON directly). If the request cannot be fulfilled, call \`${REFUSE}\` with a clear explanation.`
				: `Use available tools if needed, or call \`${REFUSE}\` if the request cannot be fulfilled.`;
	}
};

export type InferOffer = {
	readonly system: string;
	/** The tools while the budget lasts, then the finishing ones alone. */
	readonly working: readonly Offered[];
	readonly finishing: readonly Offered[];
};
/** `system` is the caller's own; a script's tools are the admitted read-only ones alone, with no HTTP and no files. */
export function offerOf(
	mode: InferMode,
	output: InferOutput,
	tools: readonly InferTool[],
	system: string | undefined
): InferOffer {
	const scripted = mode._tag === 'CodeModeInfer',
		structured = output._tag === 'Structured';
	const finishing =
		mode._tag === 'SingleInfer'
			? []
			: structured
				? [submitTool(output.shape, scripted), refuseTool]
				: [refuseTool];
	const api =
		scripted && tools.length > 0
			? `\n\n[Code Mode — Read-Only Tools]\n\`\`\`ts\n${codeModeApi(tools, { http: false, ledgers: [] })}\n\`\`\``
			: '';
	const rules =
		!structured || output.rules.length === 0
			? ''
			: `\n\nThe answer must also hold these rules (CEL over the top-level properties):\n${output.rules.map((r) => `- ${r.message}: ${r.expression}`).join('\n')}`;
	const schema = structured
		? `\n\nRequired JSON Schema:\n\`\`\`json\n${JSON.stringify(output.shape)}\n\`\`\`${rules}`
		: '';
	return {
		system: [system ?? '', `${instructions(mode, structured)}${api}${schema}`.trim()]
			.filter((part) => part !== '')
			.join('\n\n'),
		working: mode._tag === 'SingleInfer' ? [] : [...(scripted ? [runJsTool] : tools), ...finishing],
		finishing
	};
}
