// Fuselage was Bolt. No Bolt spelling remains in maintained files: no package, route, cookie, header, global, SQL
// setting, stored name or variable keeps it. Only encoded data, English and a fixture item may spell the word.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@effect/vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALLOWED = [
	/[A-Za-z0-9+/=]{60,}/g, // encoded data, where letters fall as they may
	/\bbolted\b|\bbolts\b|"Bolt, M8"/g // English, and a fixture item
];
/** Generated, installed or binary: nothing a person maintains. */
const SKIPPED =
	/(^|\/)(node_modules|build|dist|migrations|\.git|\.turbo|\.svelte-kit|coverage|test-results)(\/|$)|(^|\/)bun\.lock$|^scripts\/tests\/product-name\.test\.ts$|\.(png|webp|ico|jpg|woff2?|tgz|zip|wasm)$/;
const maintained = (directory: string): string[] =>
	readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
		const file = path.posix.join(directory, entry.name);
		if (SKIPPED.test(file)) return [];
		return entry.isDirectory() ? maintained(file) : entry.isFile() ? [file] : [];
	});

it('names the product Fuselage everywhere', () => {
	const missed: string[] = [];
	for (const file of maintained('')) {
		let text = readFileSync(path.join(root, file), 'utf8');
		for (const allowed of ALLOWED) text = text.replace(allowed, '');
		text.split('\n').forEach((line, index) => {
			if (/bolt/i.test(line))
				missed.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
		});
	}
	expect(missed).toEqual([]);
});
