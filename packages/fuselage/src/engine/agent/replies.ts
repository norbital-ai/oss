// The engine's fixed words, to a person (`FIXED`, `ANSWERED`) and to the model (`NUDGE`).

/** What a resumed turn is told: its open request, and that a call made before the restart is not run again. */
export const NUDGE = {
	/** A request with no words (files only) is named, not quoted as `""`. */
	resumed: (request: string) => {
		const said = request.trim();
		return said === ''
			? "Your turn was interrupted and has resumed. The person's request is still open: their last message above."
			: `Your turn was interrupted and has resumed. The person's request is still open: "${said.length > 2000 ? `${said.slice(0, 2000)}…` : said}".`;
	},
	silent: 'You ended without a word to the person. Write the answer now, from what you have read.',
	replayed:
		'Not run: the same call was made before the turn resumed and may have taken effect. Check whether it did; if not, call it again.',
	cutTool:
		'Your last reply was cut off while you were still writing a tool call. Make smaller calls: write or edit a large file in several parts.'
} as const;

/**
 * What the model reads of a card that closed with no answer. The changes the card's call and its script then never made
 * stand beside it by name (`undone`).
 */
export const CLOSED = {
	unanswered:
		'This card closed unanswered when the next message came: nothing in it, or after it in its script, was saved or sent. It no longer waits. Only a new call asks again.',
	stopped:
		'This card closed unanswered when the turn was stopped: nothing in it, or after it in its script, was saved or sent. It no longer waits. Only a new call asks again.'
} as const;

/** Fixed replies; internal error text never reaches a sender. */
export const FIXED = {
	failed:
		'I could not finish this request because a service it needs did not answer. Please try again later.',
	broke:
		'Sorry, I could not finish that: something went wrong on my side. Please send it again in a moment.',
	unavailable: 'The assistant is not available to you here.',
	stale: 'I could not act for this message: its sender no longer has access.',
	red: 'I stopped here: the checks kept failing after several attempts, so the change is not finished. Tell me what to try next.',
	stuck:
		'I stopped here: the data this needs kept failing to load, so I have no answer. Try rephrasing, or ask me what data is available.',
	empty: 'I could not put an answer together for this request. Please try again or rephrase it.',
	limit:
		'I stopped here: the assistant reached its spending limit for this month. An administrator can raise it in Settings.',
	unreported:
		'Work was interrupted. Some changes may have gone through. Check what was saved before retrying.',
	overflow:
		'This conversation is too long for the model and could not be compacted further. Start a fresh conversation (or run /compact), then ask again: the work already done stays in the workspace.'
} as const;

/** A confirmation card's second answer (a repeat press, another tab): refused, so its call never runs twice. */
export const ANSWERED = 'This was already answered.';
