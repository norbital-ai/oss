// Pure zero-runtime-dep turn lifecycle state machine (`turn-state.ts` and `turn-machine.verify.tla.ts`).
import type { AiResponse, HostTool } from '@norbital-ai/host-api';
import type { Effect, Fiber } from 'effect';
import type { AgentQuestion } from '../../protocol/schema.ts';
import type { EngineError } from '../errors.ts';
import type { DrainOptions } from './config.ts';
import { AGENT_LIMITS } from './limits.ts';
import type { McpTool } from './mcp.ts';
import type { As, MessageRow, Receipt, Usage } from './schema.ts';
import type { ModelCarry } from './step.ts';
import type { Audience, ToolContext } from './tools/types.ts';
import { CallGuard } from './turn-guard.kernel.ts';

/** The step's reply as the model writes it (`makeStreamer`). */
export type Streamer = {
	delta(x: string): void;
	reasoning(x: string): void;
	end(flushFinal?: boolean): Effect.Effect<MessageRow | null, EngineError>;
};

/** A reply its provider cut: its row, the words and segments so far, and the closing note each continuation repeats. */
export type TurnCut = { readonly row: MessageRow; readonly note: string | undefined } & ModelCarry;

/**
 * Where a turn stands. A step starts `Open`, `Cut` (it continues that reply) or `Replied` (input landed as the turn
 * answered). It is `Writing` while the model answers, a call may leave it `Asking`, and `Ended` takes no more steps.
 */
export type TurnPhase =
	| { readonly _tag: 'Open' }
	| { readonly _tag: 'Writing'; readonly streamer: Streamer; readonly cut: TurnCut | null }
	| { readonly _tag: 'Cut'; readonly cut: TurnCut }
	| { readonly _tag: 'Asking'; readonly question: AgentQuestion }
	| { readonly _tag: 'Replied'; readonly row: MessageRow }
	| { readonly _tag: 'Ended'; readonly reply: MessageRow | null };

/** The linked chat's typing: `Due` from new input to the next model call, then `Showing` until the reply is written. */
export type Typing =
	| { readonly _tag: 'Off' }
	| { readonly _tag: 'Due' }
	| {
			readonly _tag: 'Showing';
			readonly shown: Fiber.Fiber<unknown>;
			readonly stop: Effect.Effect<void>;
	  };

/** Checkpoints since the last model step; after a `Failed` one the turn compacts by itself no more. */
export type Compaction = { readonly _tag: 'Available' | 'Failed'; readonly count: number };

/** Tools as their source last listed them, for one actor: read once a turn for each actor in a row. */
type Listed<T> = { readonly for: string; readonly tools: readonly T[] };

export class TurnState {
	#phase: TurnPhase = { _tag: 'Open' };
	/** The tokens the next call is to find cached, by the call before it. */
	#cached = 0;
	#stalls = { count: 0, coached: false };
	#asked = false;
	/** Whom the turn acts for: the newest input's sender. */
	as: As | null;
	mode: 'agent' | 'plan' | 'compact' = 'agent';
	/** The rows the newest claim took: a checkpoint keeps them. */
	inputs: readonly string[] = [];
	/** The inputs whose attachments were opened. */
	opened = this.inputs;
	/** The inputs whose needs were looked up. */
	lookedUp = this.inputs;
	/** Who the turn serves (`audienceOf`), once its first step resolved its sender. */
	audience: Audience | null = null;
	steps = 0;
	/** Whether the turn settled its conversation itself: one that lost it, to a stop or another turn, has no end to tell. */
	left: 'settled' | 'cut' = 'cut';
	typing: Typing = { _tag: 'Due' };
	compaction: Compaction = { _tag: 'Available', count: 0 };
	/** The tokens the last model call read; 0 after a checkpoint. */
	lastInput = 0;
	readonly usage: Usage = { input: 0, output: 0, calls: 0 };
	readonly guard = new CallGuard();
	readonly receipts: Receipt[];
	readonly files: ToolContext['files'];
	readonly looks: ToolContext['looks'] = new Map();
	mcpTools: Listed<McpTool> | null = null;
	hostTools: Listed<HostTool> | null = null;

	constructor(from: Pick<DrainOptions, 'receipts' | 'files'> & { readonly as?: As } = {}) {
		this.as = from.as ?? null;
		this.receipts = [...(from.receipts ?? [])];
		this.files = [...(from.files ?? [])];
	}

	/** False for a turn that found nothing to hear, or only shortened its transcript: it has no end to sum up or report. */
	get worked(): boolean {
		return this.steps > 0 || this.reply !== null;
	}

	get phase(): TurnPhase {
		return this.#phase;
	}
	/** The reply the next model call continues. */
	get cut(): TurnCut | null {
		return this.#phase._tag === 'Cut' ? this.#phase.cut : null;
	}
	/** The turn's last word, while nothing was written after it. */
	get reply(): MessageRow | null {
		if (this.#phase._tag === 'Ended') return this.#phase.reply;
		return this.#phase._tag === 'Replied' ? this.#phase.row : null;
	}
	/** Whether the turn may still shorten its transcript by itself. */
	get compacts(): boolean {
		return this.compaction._tag === 'Available' && this.compaction.count < AGENT_LIMITS.compactions;
	}

	/** One sender's claimed inputs, oldest first; none answers false. While a plan is drafted, only `execute_plan` acts. */
	hear(claimed: readonly MessageRow[], drafting: boolean): boolean {
		const newest = claimed.at(-1);
		if (newest === undefined) return false;
		const mode = newest.mode ?? 'agent';
		this.as = claimed.findLast((row) => row.as !== null)?.as ?? this.as;
		this.mode = mode === 'agent' && drafting ? 'plan' : mode;
		this.inputs = claimed.map((row) => row.id);
		if (this.typing._tag === 'Off') this.typing = { _tag: 'Due' };
		return true;
	}
	/** The model starts writing, on the cut reply if there is one. */
	write(streamer: Streamer): void {
		this.#phase = { _tag: 'Writing', streamer, cut: this.cut };
	}
	/** The model stopped writing: a reply it continued stays cut until its continuation is kept. */
	stopWriting(): void {
		if (this.#phase._tag !== 'Writing') return;
		const { cut } = this.#phase;
		this.#phase = cut === null ? { _tag: 'Open' } : { _tag: 'Cut', cut };
	}
	/** The model answered, which is progress: compaction may run again as often as a long turn needs. */
	answered(input: number): void {
		this.#phase = { _tag: 'Open' };
		this.compaction = { ...this.compaction, count: 0 };
		this.lastInput = input;
	}
	cutShort(cut: TurnCut): void {
		this.#phase = { _tag: 'Cut', cut };
	}
	/** A call asks the person; false when the step asks already. */
	ask(question: AgentQuestion): boolean {
		if (this.#phase._tag === 'Asking') return false;
		this.#phase = { _tag: 'Asking', question };
		return true;
	}
	replied(row: MessageRow): void {
		this.#phase = { _tag: 'Replied', row };
	}
	end(): void {
		this.#phase = { _tag: 'Ended', reply: this.reply };
	}

	/** A checkpoint is asked for: the next step no longer reads what the last one did. */
	compacting(): void {
		this.compaction = { ...this.compaction, count: this.compaction.count + 1 };
		this.lastInput = 0;
	}
	/** The transcript after a checkpoint is a new prefix: its first step reads little from the cache. */
	compacted(written: boolean): void {
		if (written) {
			this.#cached = 0;
			this.files.length = 0;
		} else this.compaction = { ...this.compaction, _tag: 'Failed' };
	}
	/** The model thought and wrote no answer: it is asked for one, once a turn. */
	silent(): 'ask' | 'fail' {
		const next = this.#asked ? 'fail' : 'ask';
		this.#asked = true;
		return next;
	}
	/** The provider went silent or dropped its stream: ask again a few times, once for smaller calls if it was writing one. */
	stall(writingCall: boolean): 'fail' | 'again' | 'smaller' {
		const { count, coached } = this.#stalls;
		if (count >= AGENT_LIMITS.stalls) return 'fail';
		this.#stalls = { count: count + 1, coached: coached || writingCall };
		return writingCall && !coached ? 'smaller' : 'again';
	}
	/** The conversation's last call, an earlier turn's, read `tokens`: this turn's first finds them cached. */
	follows(tokens: number): void {
		if (this.usage.calls === 0) this.#cached = tokens;
	}
	/**
	 * Adds one call's usage. Answers whether its cache read fell under half of what the conversation's last call left: the
	 * prefix is append-only, so that is a rewrite to find (or a provider switch, or a cache that ran out).
	 */
	spend(used: AiResponse['usage']): boolean {
		const { usage } = this;
		usage.calls++;
		for (const key of ['input', 'output', 'cost', 'cached', 'reasoning'] as const) {
			const spent = used[key];
			if (spent !== undefined) usage[key] = (usage[key] ?? 0) + spent;
		}
		if (used.provider !== undefined)
			usage.providers = [...new Set([...(usage.providers ?? []), used.provider])];
		const dropped = used.cached !== undefined && used.cached < this.#cached / 2;
		this.#cached = used.cached ?? this.#cached;
		return dropped;
	}
}
