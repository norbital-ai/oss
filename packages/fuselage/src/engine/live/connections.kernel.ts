// Which live connections a generation serves: at most so many, and one being served is never ended to make room for
// another. Ending one sends its browser straight back, to end the next, and past the limit that never settles: so the
// newest is refused instead, and told when to ask again. (`hub.ts`, `connections.verify.tla.ts`.)

/** How long a refused page waits before it asks again, in seconds (`Retry-After`). */
export const REFUSED_WAIT_SECONDS = 30;

/** Whether one more may be served beside `serving`. */
export const hasRoom = (serving: ReadonlyMap<string, unknown>, most: number): boolean =>
	serving.size < most;

/**
 * Serves `connection` where there is room, and every one served before it still is. `false`: it is refused, and nothing
 * changed. Asked as the connection begins, since others may have begun after its request was answered.
 */
export function serve<C>(
	serving: Map<string, C>,
	id: string,
	connection: C,
	most: number
): boolean {
	if (!hasRoom(serving, most)) return false;
	serving.set(id, connection);
	return true;
}
