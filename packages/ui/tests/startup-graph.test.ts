// A page's startup loads the kit's whole static import graph (the shell imports its barrel). The code editor, its
// language packs, the QR encoder and the Markdown parser load on first use instead, and the kit zips nothing: none of
// them may be reachable by a static import.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
const LAZY = [/^@codemirror\//, /^@lezer\//, /^qrcode$/, /^marked$/, /^fflate$/];
// a static `import … from` or `export … from`, not `import type`, `export type` or a dynamic `import(…)`
const STATIC = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/g;

const file = (specifier: string, from: string): string | undefined => {
	if (!specifier.startsWith('.')) return undefined;
	const path = resolve(dirname(from), specifier);
	return path.endsWith('.js') ? path.replace(/\.js$/, '.ts') : path;
};

/** Every kit module `entry` reaches by a static import, and each package specifier it imports. */
const staticGraph = (entry: string) => {
	const seen = new Set<string>(),
		packages: string[] = [];
	const pending = [resolve(SOURCE, entry)];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		if (seen.has(next)) continue;
		seen.add(next);
		const text = readFileSync(next, 'utf8');
		const code = next.endsWith('.svelte')
			? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n')
			: text;
		for (const [, specifier] of code.matchAll(STATIC)) {
			if (specifier === undefined) continue;
			const local = file(specifier, next);
			if (local === undefined) packages.push(`${next}: ${specifier}`);
			else pending.push(local);
		}
	}
	return { seen, packages };
};

it('the kit barrel reaches no code editor, language pack, QR encoder, Markdown parser or zip by a static import', () => {
	const { seen, packages } = staticGraph('index.ts');
	expect(seen.size).toBeGreaterThan(100);
	expect(
		packages.filter((line) => LAZY.some((pattern) => pattern.test(line.split(': ').at(-1) ?? '')))
	).toEqual([]);
});

it('a read-only Table reaches no value editor by a static import: it loads with the first cell edit', () => {
	const { seen } = staticGraph('table/Table.svelte');
	expect(seen.has(resolve(SOURCE, 'kinds/lazy-editor.svelte'))).toBe(true);
	expect(
		[...seen].filter((path) =>
			[
				'kinds/editor.svelte',
				'kinds/time-input.svelte',
				'kinds/date-input.svelte',
				'primitives/textarea/textarea.svelte'
			]
				.map((leaf) => resolve(SOURCE, leaf))
				.includes(path)
		)
	).toEqual([]);
});

it('a read-only Table reaches no filter panel by a static import: it loads with the filter popover', () => {
	const { seen } = staticGraph('table/Table.svelte');
	expect(seen.has(resolve(SOURCE, 'filter/ViewPopover.svelte'))).toBe(true);
	expect(
		seen.has(resolve(SOURCE, 'filter/FilterSummary.svelte')),
		'the chips stay with the page'
	).toBe(true);
	expect(
		[...seen].filter((path) =>
			[
				'filter/FilterPanel.svelte',
				'filter/FilterNode.svelte',
				'filter/FieldPicker.svelte',
				'filter/AddFilter.svelte',
				'filter/edit.ts'
			]
				.map((leaf) => resolve(SOURCE, leaf))
				.includes(path)
		)
	).toEqual([]);
});
