/// <reference types="node" />
// A seed's rows as they travel to a host: a request body is bounded (the host's proxy cuts a longer one off), so the
// rows go ahead in packs, each kept by the host as a `seed.asset` under the sha256 of its bytes, and the `seed`
// operation names the packs in order. `fuselage seed` and the realm's `deploy restore` both send them so.
import { createHash } from 'node:crypto';

/** A pack's most bytes: with base64's third more, a `seed.asset` body stays far under a host's 64 MiB. */
export const SEED_PACK_BYTES = 16 * 1024 * 1024;

/** One pack: the JSON of `model → rows`, and its digest. */
export type SeedPack = { readonly sha256: string; readonly bytes: Uint8Array };

/**
 * `rows` split into packs of at most `bound` bytes, filled in model order; a model's rows keep their order across
 * consecutive packs, so the packs' rows joined in order per model are `rows` again. A model without rows is left out,
 * and a row longer than `bound` travels alone.
 */
export const seedPacks = (
	rows: { readonly [model: string]: ReadonlyArray<unknown> },
	bound: number = SEED_PACK_BYTES
): ReadonlyArray<SeedPack> => {
	const packs: SeedPack[] = [];
	let pack: (readonly [key: string, rows: string[]])[] = [],
		size = '{}'.length;
	const close = () => {
		const bytes = Buffer.from(
			`{${pack.map(([key, list]) => `${key}:[${list.join(',')}]`).join(',')}}`
		);
		packs.push({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes });
		pack = [];
		size = '{}'.length;
	};
	for (const [model, list] of Object.entries(rows)) {
		// `"model":[]`, and the comma before it when the pack holds a model already
		const key = JSON.stringify(model),
			head = Buffer.byteLength(key) + ':[]'.length;
		let section: string[] | undefined;
		for (const row of list) {
			const text = JSON.stringify(row),
				bytes = Buffer.byteLength(text);
			let grows = section === undefined ? (pack.length > 0 ? 1 : 0) + head + bytes : 1 + bytes;
			if (pack.length > 0 && size + grows > bound) {
				close();
				section = undefined;
				grows = head + bytes;
			}
			if (section === undefined) pack.push([key, (section = [])]);
			section.push(text);
			size += grows;
		}
	}
	if (pack.length > 0) close();
	return packs;
};
