// A template's toolchain names each first-party package once: a product follows the Fuselage release that lists it, a
// shared package is pinned at its own version, the one that Fuselage release depends on.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PRODUCT_PACKAGES } from '../../packages/host-api/src/first-party.ts';

const json = (path: string) =>
	JSON.parse(readFileSync(new URL(`../../packages/${path}`, import.meta.url), 'utf8'));
const toolchain = json('fuselage/toolchain.json');

const products: ReadonlyArray<string> = PRODUCT_PACKAGES;

it('pins first-party toolchain packages at their own versions', () => {
	expect(
		[...toolchain.firstParty.dependencies, ...toolchain.firstParty.devDependencies].every(
			(name: string) => products.includes(name)
		)
	).toBe(true);
	for (const [name, version] of Object.entries({
		...toolchain.dependencies,
		...toolchain.devDependencies
	}))
		if (name.startsWith('@norbital-ai/'))
			expect(version, name).toBe(
				json(`${name.slice('@norbital-ai/'.length)}/package.json`).version
			);
});
