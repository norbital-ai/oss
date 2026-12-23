// What a finished script answers the model: its value, warnings and logs, or its failure.
import type { Json } from '../../decl/values.ts';
import { isList, isObj } from './json.ts';

type Printed = { readonly logs?: readonly string[]; readonly dropped?: number };
const logsOf = ({ logs = [], dropped = 0 }: Printed): string | undefined => {
	const lines = dropped > 0 ? [...logs, `[+${dropped} more log lines dropped]`] : logs;
	return lines.length > 0 ? `Logs:\n${lines.join('\n')}` : undefined;
};

/** Formats a Code Mode success result 1-1 with OpenCode `CodeModeTool.formatResult`. */
export function formatCodeModeSuccess(
	input: {
		readonly value: Json;
		readonly warnings?: readonly { readonly code: string; readonly message: string }[];
		readonly refused?: readonly Json[];
	} & Printed
): string {
	const valueText =
		typeof input.value === 'string'
			? input.value
			: (JSON.stringify(input.value) ?? String(input.value));
	const warningItems = [
		...(input.warnings ?? []).map((item) => `- [${item.code}] ${item.message}`),
		...(input.refused ?? []).map((item) => `- [RefusedFile] ${JSON.stringify(item)}`)
	];
	const warnings = warningItems.length > 0 ? `Warnings:\n${warningItems.join('\n')}` : undefined;
	const logs = logsOf(input);
	const value =
		input.value === null && (warnings !== undefined || logs !== undefined) ? undefined : valueText;
	return [value, warnings, logs].filter((part) => part !== undefined && part !== '').join('\n\n');
}

/** Formats a Code Mode failure message 1-1 with OpenCode `CodeModeTool.formatResult` + `failedCall`. */
export function formatCodeModeFailure(
	input: {
		readonly error: string;
		readonly trace?: readonly {
			readonly tool: string;
			readonly args?: string;
			readonly ok: boolean;
		}[];
	} & Printed
): string {
	const trace = input.trace ?? [];
	const failed = trace.filter((call) => !call.ok);
	const [call] = failed,
		completed = trace.length - failed.length;
	const which =
		call === undefined || failed.length > 1 || completed === 0
			? []
			: [
					'',
					`Failed call: ${call.tool}(${call.args ?? '{}'})`,
					`Other calls completed: ${completed}. A failed script doesn't undo them.`
				];
	const message = [input.error, ...which].join('\n').trim();
	const logs = logsOf(input);
	return [message, logs].filter((part) => part !== undefined && part !== '').join('\n\n');
}

/** What is wrong with a value a script returned: a number that is not one, or an error it caught and passed on. */
type ResultWarning = { readonly code: string; readonly path: string; readonly message: string };

/** The warnings on a returned value; its size is the transcript's `bound`. */
export function resultWarnings(value: Json): readonly ResultWarning[] {
	const found: ResultWarning[] = [];
	const walk = (node: Json, path: string, depth: number): void => {
		if (depth > 8) return;
		if (node === 'NaN' || node === 'Infinity' || node === '-Infinity')
			found.push({ code: 'result/non-finite-number', path, message: `'${node}' is not a number.` });
		else if (isList(node)) node.forEach((item, at) => walk(item, `${path}[${at}]`, depth + 1));
		else if (isObj(node)) {
			const error = node['error'];
			if (
				depth > 0 &&
				typeof error === 'string' &&
				!path.endsWith('errors') &&
				!path.includes('.errors[')
			)
				found.push({ code: 'result/nested-error', path, message: `Nested error: ${error}` });
			for (const [key, item] of Object.entries(node))
				walk(item, path === '' ? key : `${path}.${key}`, depth + 1);
		}
	};
	walk(value, '', 0);
	return found;
}
