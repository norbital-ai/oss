// `ctx.query` where it runs: a model's read is made when the model is first named, in a guest, a page and the test kit alike.
/** An object of one read per model name. The host answers a name that is no model's, as it does an unknown field. */
export function by_model<Reads extends object = { readonly [model: string]: unknown }>(
	read: (model: string) => unknown
): Reads {
	const made = new Map<string, unknown>();
	return new Proxy<Reads>(Object.create(null), {
		get: (_none, name) => {
			// (`then` and `toJSON` are what awaiting or printing `ctx.query` itself would look for)
			if (typeof name !== 'string' || name === 'then' || name === 'toJSON') return undefined;
			const known = made.get(name);
			if (known !== undefined) return known;
			const one = read(name);
			made.set(name, one);
			return one;
		}
	});
}
