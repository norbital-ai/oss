/// <reference types="node" />
// A seed's rows split into packs for the `seed` operation: every row once, in order per model, each pack within its
// bound and named by the digest of its bytes.
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { seedPacks } from '../src/cli/seed-packs.ts';

const rows = {
	sys_team: [{ id: 't1', name: 'Ops' }],
	ledger_entry: Array.from({ length: 40 }, (_, n) => ({
		id: `l${n}`,
		amount: n * 1.5,
		memo: 'é'.repeat(n % 7)
	})),
	empty: [],
	notes: Array.from({ length: 9 }, (_, n) => ({ id: `n${n}`, body: { text: 'x'.repeat(n * 10) } }))
};

it('keeps every row exactly once, in order per model, and no pack over its bound', () => {
	const bound = 400;
	const packs = seedPacks(rows, bound);
	expect(packs.length).toBeGreaterThan(5);
	const joined: Record<string, unknown[]> = {};
	for (const pack of packs) {
		expect(pack.bytes.byteLength).toBeLessThanOrEqual(bound);
		expect(createHash('sha256').update(pack.bytes).digest('hex')).toBe(pack.sha256);
		const parsed: Record<string, unknown[]> = JSON.parse(Buffer.from(pack.bytes).toString('utf8'));
		for (const [model, list] of Object.entries(parsed)) {
			expect(list.length).toBeGreaterThan(0);
			joined[model] = [...(joined[model] ?? []), ...list];
		}
	}
	const { empty: _, ...held } = rows;
	expect(joined).toEqual(held);
	expect(Object.keys(joined)).toEqual(['sys_team', 'ledger_entry', 'notes']);
});

it('sends rows that fit one bound as one pack, and a row longer than the bound alone', () => {
	expect(seedPacks(rows)).toHaveLength(1);
	expect(seedPacks({})).toEqual([]);
	const long = { id: 'big', body: 'x'.repeat(100) };
	const packs = seedPacks({ notes: [{ id: 'a' }, long, { id: 'b' }] }, 50);
	expect(packs.map((pack) => JSON.parse(Buffer.from(pack.bytes).toString('utf8')))).toEqual([
		{ notes: [{ id: 'a' }] },
		{ notes: [long] },
		{ notes: [{ id: 'b' }] }
	]);
});
