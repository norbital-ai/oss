// How a background job's end reaches the agent, once (`jobs.ts`, `jobs.verify.tla.ts`): whether an end is told, and where
// its line goes, whichever of a waiter, the next step and the turn's close is there first. A job's durable record stands
// until its end was told, so a host that dies meanwhile loses none: the next one tells what it finds.

/** A turn's jobs, and the lines of those that ended which nothing took yet, in the order they ended. */
export type Board<J, L> = {
	state: 'open' | 'closed';
	readonly all: Map<string, J>;
	readonly lines: Map<string, L>;
};

/**
 * Whether a job's end is told here: its first one, for a job cut short once it `finished` has ended (a failure is a result
 * too). That it was cut is not said of one whose end is told `elsewhere`: a run's, one its host reports, and one that
 * only its host's close cuts, which its record tells the next host.
 */
export const tells = (
	job: 'running' | 'ended',
	end: 'finished' | 'cut',
	elsewhere: boolean
): boolean => job === 'running' && (end === 'finished' || !elsewhere);

/** Where an ended job's `line` goes: on the board of an open turn, and to the conversation of a closed one, which no step takes it from. */
export const lineGoes = <L>(
	board: Board<unknown, L>,
	id: string,
	line: L
): 'board' | 'conversation' => {
	if (board.state === 'closed') return 'conversation';
	board.lines.set(id, line);
	return 'board';
};

/** A waiter collects an ended job with its result: its line is not told again. None: another collected it. */
export const collected = <J>({ all, lines }: Board<J, unknown>, id: string): J | undefined => {
	const job = all.get(id);
	all.delete(id);
	lines.delete(id);
	return job;
};
/** The waiting lines, each once, and their jobs collected with them. */
export const takeLines = <L>({ all, lines }: Board<unknown, L>): readonly L[] => {
	const waiting = [...lines.values()];
	for (const id of lines.keys()) all.delete(id);
	lines.clear();
	return waiting;
};
/** The turn closes: what it left untaken is the conversation's, as is every later line. */
export const closed = <L>(board: Board<unknown, L>): readonly L[] => {
	board.state = 'closed';
	return takeLines(board);
};
