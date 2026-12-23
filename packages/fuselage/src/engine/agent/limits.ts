// The agent's budget: engine constants, never authoring options.
export const AI_GAUGE_USD = 5;

export const AGENT_LIMITS = {
	/** Checkpoints in a row with no model step between them: compaction that frees nothing stops here. */
	compactions: 3,
	/** Steps a turn asks again after the provider went silent or dropped its stream, before it fails. */
	stalls: 3,
	/** Compact at 80% of the window, leaving room for the reply and a compaction that itself fits. */
	compactAt: 0.8,
	window: 200000,
	/** Sub-agents one conversation may have running at once; each is a full agent loop in this host. */
	subagents: 4,
	/** Model steps one turn may take: a turn making distinct successful calls stops here rather than at the spend cap. */
	steps: 150,
	sameFailure: 3,
	failingSteps: 4,
	/** The newest workspace events one step hears; older unheard ones are dropped. */
	eventsHeard: 10
} as const;

/**
 * A reply being written reaches its row at most this often: one UPDATE of the whole text so far per flush (a write is
 * one statement), each published live like any other write, so the panel's transcript grows patch by patch.
 */
export const STREAM_FLUSH_MS = 400;
/** The wait before a reply of `size` characters is written again: a longer one costs more a write, up to a second apart. */
export const streamFlushMs = (size: number): number =>
	Math.min(1_000, Math.max(STREAM_FLUSH_MS, size / 8));
/** A chat's typing presence lapses on its own (WhatsApp's after about 10 s): a working turn renews it this often. */
export const TYPING_REFRESH_MS = 10_000;
