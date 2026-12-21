import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { node_guests } from '../src/node/guests.ts';

/** Runs the module's `run()` and answers its JSON. */
const PRELUDE = `
	let final = null;
	return {
		start() {
			final = ['ok', JSON.stringify(globalThis.__fuselageGuest.run())];
		},
		take() {
			return [final, [], [], false];
		},
		give() {}
	};
`;
const signal = new AbortController().signal;
const guests = node_guests();
const open = (source: string) =>
	guests.open({ source }, { prelude: PRELUDE, seed: 'realms', memory_mib: 32 }, signal);
const run = async (source: string) => {
	const id = await open(source);
	try {
		const turn = await guests.start(
			id,
			{ kind: 'test', path: ['run'], input: '{}', ctx: '{}', invocation: 'realm' },
			signal
		);
		expect(turn.taken[0]?.[0]).toBe('ok');
		return JSON.parse(turn.taken[0]?.[1] ?? 'null');
	} finally {
		await guests.close(id);
	}
};
const cpuMs = async (work: () => Promise<unknown> | unknown) => {
	const from = process.threadCpuUsage();
	await work();
	const used = process.threadCpuUsage(from);
	return (used.user + used.system) / 1000;
};

describe('node_guests realms', () => {
	it('opens every session in a fresh realm: no global, builtin patch or module state of a run reaches the next', async () => {
		const source = `
			let runs = 0;
			export function run() {
				const seen = { runs: runs++, global: globalThis.leaked ?? null, patched: Array.prototype.leaked ?? null };
				globalThis.leaked = 'global';
				Array.prototype.leaked = 'patched';
				return seen;
			}
		`;
		const fresh = { runs: 0, global: null, patched: null };
		expect(await run(source)).toEqual(fresh);
		expect(await run(source)).toEqual(fresh);
	});

	it("gives a guest its realm's own ordinary global, which freezes like any realm's", async () => {
		const frozen = await run(`
			export function run() {
				try {
					Object.freeze(globalThis);
					return Object.isFrozen(globalThis);
				} catch (error) {
					return String(error);
				}
			}
		`);
		expect(frozen).toBe(true);
	});

	it('opens a program it compiled before without hashing or parsing its source again', async () => {
		const source = `export function run() { return 1; }\n/*${'x'.repeat(16 * 1024 * 1024)}*/\n`;
		const opened = async () => guests.close(await open(source));
		await opened();
		const again = Math.min(await cpuMs(opened), await cpuMs(opened), await cpuMs(opened));
		const hashing = await cpuMs(() => createHash('sha256').update(source).digest('hex'));
		expect(again).toBeLessThan(hashing / 4);
	});
});
