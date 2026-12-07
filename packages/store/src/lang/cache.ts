/** A bounded least-recently-used map: hits refresh recency and inserts past `max` evict the oldest key. */
export class BoundedLru<K, V> {
	readonly #max: number;
	readonly #entries = new Map<K, V>();
	constructor(max: number) {
		this.#max = max;
	}
	get(key: K): V | undefined {
		const hit = this.#entries.get(key);
		if (hit === undefined) return undefined;
		this.#entries.delete(key);
		this.#entries.set(key, hit);
		return hit;
	}
	set(key: K, value: V): void {
		if (this.#entries.has(key)) this.#entries.delete(key);
		else if (this.#entries.size >= this.#max) {
			const oldest = this.#entries.keys().next();
			if (!oldest.done) this.#entries.delete(oldest.value);
		}
		this.#entries.set(key, value);
	}
}
