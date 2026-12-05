// OpenCode Code Mode input blocks (`packages/core/src/codemode/input-blocks.ts`), matched 1-1:
// `// @input: <name> <<'TAG'` ... `TAG` extracts raw multi-line text into `inputs.<name>` without escaping,
// replacing each block with empty lines so syntax and runtime diagnostics keep exact original line numbers.
// MIT License, Copyright (c) 2025 opencode.

// Lenient about spacing and the tag's quotes, as shell heredocs are: a near miss would otherwise run its text as code.
const OPENER = /^\s*\/\/\s*@input:\s*([A-Za-z_$][\w$]*)\s*<<\s*(['"]?)([A-Za-z_$][\w$]*)\2\s*$/;

export type InputBlockError = {
	readonly kind: 'ParseError';
	readonly line: number;
	readonly column: number;
	readonly message: string;
};

export type ParsedInputBlocks =
	| {
			readonly ok: true;
			readonly code: string;
			/** Absent without blocks, so a program without any sees no `inputs`. */
			readonly inputs: Record<string, string> | undefined;
			/** A program line equal to a block's tag: if the program fails to parse, that block may have ended there early. */
			readonly collision: { readonly line: number; readonly opener: number } | undefined;
	  }
	| { readonly ok: false; readonly error: InputBlockError };

const stripCR = (line: string): string => (line.endsWith('\r') ? line.slice(0, -1) : line);

const diagnostic = (line: number, message: string): InputBlockError => ({
	kind: 'ParseError',
	line,
	column: 1,
	message: `SyntaxError: ${message} (line ${line}:1)`
});

/**
 * Removes `// @input: <name> <<'TAG'` ... `TAG` blocks from a program and returns their text by name.
 * Each block is replaced by empty lines, so line numbers in errors still match the source.
 */
export function parseInputBlocks(source: string): ParsedInputBlocks {
	const lines = source.split('\n');
	const inputs = new Map<string, string>();
	const openers: Array<{ readonly tag: string; readonly index: number }> = [];
	const program: Array<string> = [];
	// Once program code has started, an opener without a closing line is a plain comment.
	let started = false;
	for (let index = 0; index < lines.length; index++) {
		const raw = lines[index];
		if (raw === undefined) continue;
		const match = OPENER.exec(stripCR(raw));
		const tag = match?.[3];
		const close =
			tag !== undefined
				? lines.findIndex((line, at) => at > index && stripCR(line) === tag)
				: -1;
		if (match === null || (close === -1 && started)) {
			if (raw.trim() !== '') started = true;
			program.push(raw);
			continue;
		}
		const name = match[1];
		if (name === undefined || tag === undefined) continue;
		if (inputs.has(name)) {
			return { ok: false, error: diagnostic(index + 1, `duplicate input block name "${name}"`) };
		}
		if (close === -1) {
			return {
				ok: false,
				error: diagnostic(index + 1, `input block "${name}" has no closing ${tag} line`)
			};
		}
		// The last body line's \r belongs to the line break before the closing tag.
		inputs.set(name, stripCR(lines.slice(index + 1, close).join('\n')));
		openers.push({ tag, index });
		for (let blank = index; blank <= close; blank++) program.push('');
		index = close;
	}
	let collision: { readonly line: number; readonly opener: number } | undefined;
	for (let index = 0; index < program.length; index++) {
		const line = program[index];
		if (line === undefined) continue;
		const stripped = stripCR(line);
		let found: { readonly tag: string; readonly index: number } | undefined;
		for (let i = openers.length - 1; i >= 0; i--) {
			const item = openers[i];
			if (item !== undefined && item.tag === stripped && item.index < index) {
				found = item;
				break;
			}
		}
		if (found !== undefined) {
			collision = { line: index + 1, opener: found.index + 1 };
			break;
		}
	}
	return {
		ok: true,
		code: program.join('\n'),
		inputs: inputs.size > 0 ? Object.fromEntries(inputs) : undefined,
		collision
	};
}

/** Appends OpenCode's collision hint to a parse error when an input block may have ended early. */
export function explainInputBlockCollision(
	parsed: Extract<ParsedInputBlocks, { readonly ok: true }>,
	message: string
): string {
	if (parsed.collision === undefined) return message;
	const suffix = message.endsWith('.') ? '' : '.';
	return `${message}${suffix} Line ${parsed.collision.line} equals the tag of the input block opened at line ${parsed.collision.opener}; if the block ended early before line ${parsed.collision.line}, pick a tag the text doesn't contain.`;
}
