const turns = async (rounds: number, timers: boolean) => {
	const { flushSync, tick } = await import('svelte');
	for (let i = 0; i < rounds; i++) {
		flushSync();
		await tick();
		if (timers) await new Promise((resolve) => setTimeout(resolve, 0));
	}
	flushSync();
};

/** Svelte has flushed and the timers a change set off have run: six turns of flush, tick and a 0 ms timer. */
export const settle = (): Promise<void> => turns(6, true);

/** As `settle` with no timer turn: for a test on fake timers, or one where no timer may fire. */
export const flush = (): Promise<void> => turns(3, false);
