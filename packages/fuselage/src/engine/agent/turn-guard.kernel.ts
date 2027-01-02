// What keeps a turn from repeating itself: the calls that keep failing, the checks that stay red, and the calls a dead
// process left without an answer.
import { isJsonObject } from '@norbital-ai/store/values-pure';
import type { Json } from '../../decl/values.ts';
import type { ScriptTraceEntry } from '../../protocol/schema.ts';
import { failedResult, stepKey } from './call-key.ts';
import { AGENT_LIMITS } from './limits.ts';
import { FIXED, NUDGE } from './replies.ts';

/** Clears repeated-failure counts for one tool when it succeeds, leaving other tools' failures intact. */
export const clearToolFailures = (failures: Map<string, number>, name: string): void => {
	const prefix = `${name}\u0000`;
	for (const key of failures.keys()) if (key.startsWith(prefix)) failures.delete(key);
};

/**
 * A check's red streak, by tool: a clean run clears it, a red one takes the host's `rounds` (new work that adds new
 * failures is progress, the same failures again are not), and one that could not run adds one.
 */
export const recordCheckProgress = (
	checks: Map<string, number>,
	tool: string,
	rounds: number | undefined
): void => {
	if (rounds === 0) checks.delete(tool);
	else checks.set(tool, rounds ?? (checks.get(tool) ?? 0) + 1);
};

/**
 * How long a check (`ToolBehavior.progress_check`) has stayed red: its `rounds` while it fails; 0 when it came back
 * clean; undefined when it could not run at all (an `error`) or did not say.
 */
export const checkRounds = (answer: Json): number | undefined => {
	if (!isJsonObject(answer)) return undefined;
	const { failing, rounds } = answer;
	if (typeof failing !== 'number') return failedResult(answer) ? undefined : 0;
	if (failing === 0) return 0;
	return typeof rounds === 'number' ? rounds : undefined;
};

export class CallGuard {
	/** Tool calls of this turn that failed, and what the last of them said. */
	failed = 0;
	lastError = '';
	/** Steps in a row whose every call failed. */
	#failing = 0;
	/** Failures by call (`callKey`), and the tools each failing script had called. */
	readonly #failures = new Map<string, number>();
	readonly #called = new Map<string, ReadonlySet<string>>();
	readonly #checks = new Map<string, number>();
	readonly #unanswered = new Set<string>();

	/** The process that made this call died before its answer was kept. */
	unanswered(name: string, args: string | undefined): void {
		this.#unanswered.add(stepKey(name, args));
	}
	/**
	 * Why a call is not run: a dead process made it and it may change something (not `pure`), or it already failed this
	 * often.
	 */
	refuses(key: string, name: string, args: string, pure: boolean): string | undefined {
		if (this.#unanswered.delete(stepKey(name, args)) && !pure) return NUDGE.replayed;
		return (this.#failures.get(key) ?? 0) >= AGENT_LIMITS.sameFailure
			? 'Not run: this call hit a limit or already failed several times this turn.'
			: undefined;
	}
	/** One call's answer. A `check` keeps its own streak (`checked`); a `skipped` one hides no earlier real failure. */
	settled(
		call: { readonly key: string; readonly name: string },
		result: Json,
		trace: readonly ScriptTraceEntry[],
		{ check, skipped }: { readonly check: boolean; readonly skipped: boolean }
	): void {
		const { key, name } = call,
			script = name === 'run_js';
		const error = failedResult(result)
			? String(result['error'])
			: // a script that caught the failure of every call it made got no further than one that threw
				script && trace.length > 0 && trace.every(({ ok }) => !ok)
				? JSON.stringify(result).slice(0, 500)
				: undefined;
		if (error !== undefined) {
			this.failed++;
			if (!skipped || this.lastError === '') this.lastError = error;
			if (script && isJsonObject(result) && typeof result['limit'] === 'string') {
				// another tool's success cannot make this same workload fit
				this.#failures.set(key, AGENT_LIMITS.sameFailure);
				this.#called.delete(key);
			} else if (!check) {
				this.#failures.set(key, (this.#failures.get(key) ?? 0) + 1);
				if (script && trace.length > 0)
					this.#called.set(key, new Set(trace.map(({ tool }) => tool)));
			}
		} else if (script) {
			const worked = new Set(trace.flatMap(({ ok, tool }) => (ok ? [tool] : [])));
			for (const [failing, tools] of this.#called)
				if ([...tools].some((tool) => worked.has(tool))) this.#clear(failing);
			this.#clear(key);
		} else clearToolFailures(this.#failures, name);
	}
	#clear(key: string): void {
		this.#failures.delete(key);
		this.#called.delete(key);
	}
	/** A check answered, or (`answer` undefined) could not run. */
	checked(tool: string, answer?: Json): void {
		const rounds = answer === undefined ? undefined : checkRounds(answer);
		recordCheckProgress(this.#checks, tool, rounds);
	}
	/** Why the turn stops after a step's `calls`, `failed` of them: nothing it tries works, or a check stays red. */
	stops(
		calls: number,
		failed: number
	): { readonly text: string; readonly code: string } | undefined {
		this.#failing = calls > 0 && failed === calls ? this.#failing + 1 : 0;
		if (this.#failing > AGENT_LIMITS.failingSteps)
			return { text: FIXED.stuck, code: 'toolFailures' };
		return [...this.#checks.values()].some((rounds) => rounds > AGENT_LIMITS.failingSteps)
			? { text: FIXED.red, code: 'redChecks' }
			: undefined;
	}
}
