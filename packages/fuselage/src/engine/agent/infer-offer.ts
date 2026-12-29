// What an inference tells its model and offers it: the instructions for its mode and output, the tools it works with and
// the two that end it.
import type { TypingPort } from '@norbital-ai/host-api';
import type { Json } from '../../decl/values.ts';
import type { GuestIsolates } from '../ports.ts';
import type { InferTool } from './ai.ts';
import type { InferOutput } from './infer-output.ts';

/** What `run_js` runs a script with, over the inference's draft. */
export type DraftScripts = {
	readonly guest: GuestIsolates['Service'];
	readonly typeService: TypingPort | undefined;
	readonly scopeDts: string;
};
/** How an inference runs: one shot with no tools, or turns that call them, with `run_js` where there is a draft to work on. */
export type InferMode =
	| { readonly _tag: 'SingleInfer' }
	| { readonly _tag: 'MultiInfer'; readonly scripts: DraftScripts | undefined };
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
		'Run TypeScript over `input.draft`, the current draft (`initial` or prior file batches): check, total or change it. Omit code fences; no imports, network or timers.',
		'The JSON value it returns is the new draft, which `submit` sends.'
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
		case 'MultiInfer': {
			if (!structured)
				return `Use available tools if needed, or call \`${REFUSE}\` if the request cannot be fulfilled.`;
			const draft =
				mode.scripts === undefined
					? '(or return the JSON directly)'
					: `(omit \`value\` to submit the last JSON \`${RUN_JS}\` returned)`;
			return `Use available tools if needed, then call \`${SUBMIT}\` with \`{ value }\` ${draft}. If the request cannot be fulfilled, call \`${REFUSE}\` with a clear explanation.`;
		}
	}
};

export type InferOffer = {
	readonly system: string;
	/** The tools while the budget lasts, then the finishing ones alone. */
	readonly working: readonly Offered[];
	readonly finishing: readonly Offered[];
};
/** `system` is the caller's own. */
export function offerOf(
	mode: InferMode,
	output: InferOutput,
	tools: readonly InferTool[],
	system: string | undefined
): InferOffer {
	const scripted = mode._tag === 'MultiInfer' && mode.scripts !== undefined,
		structured = output._tag === 'Structured';
	const finishing =
		mode._tag === 'SingleInfer'
			? []
			: structured
				? [submitTool(output.shape, scripted), refuseTool]
				: [refuseTool];
	const rules =
		!structured || output.rules.length === 0
			? ''
			: `\n\nThe answer must also hold these rules (CEL over the top-level properties):\n${output.rules.map((r) => `- ${r.message}: ${r.expression}`).join('\n')}`;
	const schema = structured
		? `\n\nRequired JSON Schema:\n\`\`\`json\n${JSON.stringify(output.shape)}\n\`\`\`${rules}`
		: '';
	return {
		system: [system ?? '', `${instructions(mode, structured)}${schema}`.trim()]
			.filter((part) => part !== '')
			.join('\n\n'),
		working:
			mode._tag === 'SingleInfer' ? [] : [...tools, ...(scripted ? [runJsTool] : []), ...finishing],
		finishing
	};
}
