/** A deep `$state` proxy for a test outside a component: assigning to it re-renders what reads it. */
export function reactive<T extends object>(value: T): T {
	const s = $state(value);
	return s;
}
/** Everything `read` answers as its sources change, from now until `stop`. */
export function watched<T>(read: () => T): {
	readonly seen: readonly T[];
	readonly stop: () => void;
} {
	const seen: T[] = [];
	const stop = $effect.root(() => {
		$effect(() => {
			seen.push(read());
		});
	});
	return { seen, stop };
}
