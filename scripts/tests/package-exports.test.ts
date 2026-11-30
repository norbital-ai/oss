import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from '@effect/vitest';
import { Schema } from 'effect';
import { unexportedSpecifiers } from '../lib/package-archive.ts';
import { Manifest } from '../lib/package-release.ts';
it('flags a specifier naming an entry its package does not export (L-FUSELAGE-1002)', () => {
	const manifests = new Map<string, Pick<Manifest, 'exports'>>([
		['@norbital-ai/fuselage-server', { exports: { '.': { default: './build/index.js' } } }],
		['@norbital-ai/ui', { exports: { '.': {}, './layout': {}, './assets/*': './assets/*' } }]
	]);
	const sources: Array<[string, string]> = [
		['a.ts', `createRequire(x).resolve('@norbital-ai/fuselage-server/next')`],
		[
			'b.ts',
			`import { Stack } from '@norbital-ai/ui/layout'; import logo from "@norbital-ai/ui/assets/logo.svg";`
		],
		[
			'c.ts',
			`id.startsWith('@norbital-ai/ui/'); import('@norbital-ai/ui/' + x); import '@norbital-ai/other/deep';`
		],
		['d.ts', `import '@norbital-ai/ui/page-header';`]
	];
	assert.deepEqual(unexportedSpecifiers(sources, manifests), [
		'a.ts: @norbital-ai/fuselage-server/next',
		'd.ts: @norbital-ai/ui/page-header'
	]);
});
it('ignores service IDs and other data while retaining literal module import checks', () => {
	const manifests = new Map<string, Pick<Manifest, 'exports'>>([
		['@norbital-ai/fuselage', { exports: { '.': {}, './declarations': {} } }]
	]);
	const sources: Array<[string, string]> = [
		[
			'identities.ts',
			`
			class TestWorkspace extends Context.Service<TestWorkspace, {}>()('@norbital-ai/fuselage/test/TestWorkspace') {}
			const ShellConfiguration = Context.Reference('@norbital-ai/fuselage/ShellConfiguration', {});
			const text = '@norbital-ai/fuselage/plain-data';
			object.resolve('@norbital-ai/fuselage/data-resolution');
			// import '@norbital-ai/fuselage/comment';
			import '@norbital-ai/fuselage/declarations';
		`
		],
		[
			'imports.ts',
			`
			import '@norbital-ai/fuselage/static';
			export { x } from '@norbital-ai/fuselage/export';
			import old = require('@norbital-ai/fuselage/import-equals');
			type T = import('@norbital-ai/fuselage/import-type').T;
			import('@norbital-ai/fuselage/dynamic', { with: { type: 'json' } });
			require('@norbital-ai/fuselage/require');
			require.resolve('@norbital-ai/fuselage/resolve');
			createRequire(import.meta.url)('@norbital-ai/fuselage/direct-require');
			const local = createRequire(import.meta.url);
			local('@norbital-ai/fuselage/local-require');
			local.resolve('@norbital-ai/fuselage/local-resolve');
			const { resolve: find } = createRequire(import.meta.url);
			find('@norbital-ai/fuselage/destructured-resolve');
		`
		],
		[
			'component.svelte',
			`
			<script lang="ts">import '@norbital-ai/fuselage/svelte-script';</script>
			<p>@norbital-ai/fuselage/markup-data</p>
		`
		]
	];
	assert.deepEqual(unexportedSpecifiers(sources, manifests), [
		'imports.ts: @norbital-ai/fuselage/static',
		'imports.ts: @norbital-ai/fuselage/export',
		'imports.ts: @norbital-ai/fuselage/import-equals',
		'imports.ts: @norbital-ai/fuselage/import-type',
		'imports.ts: @norbital-ai/fuselage/dynamic',
		'imports.ts: @norbital-ai/fuselage/require',
		'imports.ts: @norbital-ai/fuselage/resolve',
		'imports.ts: @norbital-ai/fuselage/direct-require',
		'imports.ts: @norbital-ai/fuselage/local-require',
		'imports.ts: @norbital-ai/fuselage/local-resolve',
		'imports.ts: @norbital-ai/fuselage/destructured-resolve',
		'component.svelte: @norbital-ai/fuselage/svelte-script'
	]);
});

it('keeps declarations and the CLI test kit on their current entries and refuses retired Fuselage entries', () => {
	const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest));
	const manifests = new Map<string, Pick<Manifest, 'exports'>>([
		['@norbital-ai/fuselage', decode(readFileSync(new URL('../../packages/fuselage/package.json', import.meta.url), 'utf8'))],
		['@norbital-ai/fuselage-cli', decode(readFileSync(new URL('../../packages/fuselage-cli/package.json', import.meta.url), 'utf8'))]
	]);
	const sources: Array<[string, string]> = [
		['current.ts', `
			import { model } from '@norbital-ai/fuselage';
			import { TestWorkspace } from '@norbital-ai/fuselage-cli/test';
			import { read_artifact } from '@norbital-ai/fuselage/artifact';
		`],
		['retired.ts', `
			import '@norbital-ai/fuselage/test';
			import '@norbital-ai/fuselage/cell';
			import '@norbital-ai/fuselage/protocol/cursor';
			import '@norbital-ai/fuselage/isolate-globals';
			import '@norbital-ai/fuselage/declarations';
		`]
	];
	assert.deepEqual(unexportedSpecifiers(sources, manifests), [
		'retired.ts: @norbital-ai/fuselage/test',
		'retired.ts: @norbital-ai/fuselage/cell',
		'retired.ts: @norbital-ai/fuselage/protocol/cursor',
		'retired.ts: @norbital-ai/fuselage/isolate-globals',
		'retired.ts: @norbital-ai/fuselage/declarations'
	]);
});
