/// <reference types="node" />
// `fuselage check`'s type stage: the whole program's diagnosis over the
// workspace on disk, every package (the component shims' `svelte` included) from the workspace's own `node_modules`.
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect } from 'effect';
import { NAMES_INDEX } from '@norbital-ai/host-api';
import { types } from '../src/cli/check.ts';
import { discover } from '../src/compiler/discover.ts';
import { load } from '../src/compiler/load.ts';
import { namesIndex } from '../src/compiler/names.ts';

const NODE_MODULES = realpathSync(fileURLToPath(new URL('../../../node_modules', import.meta.url)));
const SVELTE = realpathSync(
	fileURLToPath(new URL('../../../node_modules/svelte', import.meta.url))
);
const CONFIG = {
	compilerOptions: {
		target: 'ES2022',
		module: 'ESNext',
		moduleResolution: 'bundler',
		strict: true,
		skipLibCheck: true,
		verbatimModuleSyntax: true,
		types: []
	},
	include: ['src/**/*.ts', 'src/**/*.svelte']
};

/** The names of a workspace that declares none. */
const NO_NAMES = 'export {};\n';
/** An empty workspace and how to write in it, gone when its test ends. */
const workspace = Effect.acquireRelease(
	Effect.sync(() => mkdtempSync(join(tmpdir(), 'norbital-types-'))),
	(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
).pipe(
	Effect.map((root) => ({
		root,
		write: (file: string, text: string) => {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), text);
		}
	}))
);

it.live('without the type errors, the names index is left for whoever asks for them', () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		mkdirSync(join(root, '.norbital'));
		write('tsconfig.json', JSON.stringify(CONFIG));
		expect(yield* types(root, NO_NAMES, { tsTypes: false })).toEqual({ errors: [], advice: [] });
		expect(readFileSync(join(root, NAMES_INDEX), 'utf8')).toBe(NO_NAMES);
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);

it.live('a workspace without a tsconfig.json is held to the generated options', () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(SVELTE, join(root, 'node_modules', 'svelte'));
		write('.norbital/tsconfig.json', JSON.stringify({ ...CONFIG, include: ['../src/**/*.ts'] }));
		write('src/main.ts', "const n: number = 'many';\nconst strict: string = null;\n");
		const { errors } = yield* types(root, NO_NAMES);
		expect(errors.map(({ code, path, line }) => `${path}:${line}:${code}`)).toEqual([
			'src/main.ts:1:types/TS2322',
			'src/main.ts:2:types/TS2322'
		]);
	}).pipe(Effect.provide(BunServices.layer))
);

it.live("checks .ts files and components against the workspace's own svelte, writing nothing", () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		// a second physical copy of svelte, the workspace's: the shims must type against it, not Fuselage's
		const svelte = join(root, 'node_modules', 'svelte');
		cpSync(SVELTE, svelte, {
			recursive: true,
			filter: (from) => !from.startsWith(join(SVELTE, 'node_modules'))
		});
		symlinkSync(join(SVELTE, 'node_modules'), join(svelte, 'node_modules'));
		const found = (kind: 'errors' | 'advice') =>
			types(root, NO_NAMES).pipe(
				Effect.map((all) => all[kind].map((d) => `${d.path}:${d.line}:${d.code}`))
			);
		const diagnostics = () => found('errors');

		write('tsconfig.json', JSON.stringify(CONFIG));
		write('src/value.ts', 'export const value = 1;\n');
		write('src/main.ts', "import { value } from './value';\nconst n: number = value;\n");
		write(
			'src/Card.svelte',
			'<script lang="ts">\n\timport type { Snippet } from \'svelte\';\n\tlet { children, footer }: { children: Snippet; footer?: Snippet } = $props();\n</script>\n\n{@render children()}\n{@render footer?.()}\n'
		);
		write(
			'src/Page.svelte',
			'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<Card>\n\t<p>body</p>\n\t{#snippet footer()}<p>end</p>{/snippet}\n</Card>\n'
		);
		expect(yield* diagnostics()).toEqual([]);
		expect(readdirSync(root).sort()).toEqual(['node_modules', 'src', 'tsconfig.json']);

		write('src/value.ts', "export const value = 'changed';\n");
		write(
			'src/Bad.svelte',
			'<script lang="ts">\n\tconst count: number = \'many\';\n</script>\n\n<p>{count}</p>\n'
		);
		const errors = yield* diagnostics();
		expect(errors).toEqual(['src/Bad.svelte:2:types/TS2322', 'src/main.ts:2:types/TS2322']);
		expect(yield* diagnostics()).toEqual(errors);

		write('src/Bad.svelte', '<p>fine</p>\n');
		write(
			'src/main.ts',
			"import { value } from './value';\nconst n: string = value;\nconst optional: string = null;\n"
		);
		expect(yield* diagnostics()).toEqual(['src/main.ts:3:types/TS2322']);
		write(
			'tsconfig.json',
			JSON.stringify({
				...CONFIG,
				compilerOptions: { ...CONFIG.compilerOptions, strictNullChecks: false }
			})
		);
		expect(yield* diagnostics()).toEqual([]);

		// the Svelte compiler's warnings are advice, but for one: a page's `ctx` is one object while it is mounted
		write(
			'src/Photo.svelte',
			'<script lang="ts">\n\tlet { ctx, name }: { ctx: { day: string }; name: string } = $props();\n\tconst day = ctx.day;\n\tconst first = name;\n</script>\n\n<img src="photo.png" />{day}{first}\n'
		);
		expect(yield* diagnostics()).toEqual([]);
		expect(yield* found('advice')).toEqual([
			'src/Photo.svelte:4:svelte/state_referenced_locally',
			'src/Photo.svelte:7:svelte/a11y_missing_attribute'
		]);
		write('src/Photo.svelte', '<p>fine</p>\n');

		// a component missing a required prop in markup fails on its tag, as a script error does
		write(
			'src/Missing.svelte',
			'<script lang="ts">\n\timport Card from \'./Card.svelte\';\n</script>\n\n<p>above</p>\n<Card />\n'
		);
		expect(yield* diagnostics()).toEqual([
			expect.stringMatching(/^src\/Missing\.svelte:6:types\/TS\d+$/)
		]);
	}).pipe(Effect.provide(BunServices.layer))
);

it.live(
	'seals pages with CheckPage and representations with CheckRepresentation through names.fuselage',
	() =>
		Effect.gen(function* () {
			const { root, write } = yield* workspace;
			symlinkSync(NODE_MODULES, join(root, 'node_modules'));
			write(
				'tsconfig.json',
				JSON.stringify({
					...CONFIG,
					include: ['src/**/*.ts', 'src/**/*.svelte', NAMES_INDEX]
				})
			);
			write(
				'src/+workspace.ts',
				"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
			);
			write(
				'src/data/model/orders/+model.ts',
				`import { model } from '@norbital-ai/fuselage';
export default model('orders', {
	description: 'Orders',
	record_label: 'record.code',
	fields: { code: { kind: 'text' } },
	queries: { default: { fields: 'all' } },
	create: { fields: ['code'] }
});
`
			);
			const validRep = `<script lang="ts">
	import type { ModelPageContext, ModelRecordView } from '@norbital-ai/fuselage/page';
	let { ctx, view }: { ctx: ModelPageContext<'orders'>; view: ModelRecordView<'orders'> } = $props();
</script>
<p>{view.mode === 'create' ? (view.values.code ?? ctx.tz) : view.record.code}</p>
`;
			write('src/data/model/orders/+representation.svelte', validRep);
			write(
				'src/access_control/policy/+staff.policy.ts',
				`import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'member',
	description: 'Staff',
	grants: { orders: { queries: { default: {} } } }
});
`
			);
			write(
				'src/access_control/policy/+manager.policy.ts',
				`import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'member',
	extends: ['staff'],
	description: 'Manager',
	grants: { orders: { create: {} } }
});
`
			);
			write(
				'src/app/sales/+app.ts',
				`import { app } from '@norbital-ai/fuselage';
export default app({
	title: 'Sales',
	description: 'Sales',
	icon: 'lucide:box',
	policies: ['staff', 'manager'],
	pages: {
		home: { title: 'Home' },
		manage: { title: 'Manage', policies: ['manager'] },
		admin_panel: { title: 'Admin', policies: 'admin' }
	}
});
`
			);
			const validHome = `<script lang="ts">
	import type { AppPageContext } from '@norbital-ai/fuselage/page';
	let { ctx }: { ctx: AppPageContext<'sales', 'home'> } = $props();
	const orders = ctx.query.orders({ name: 'default' });
</script>
<p>{orders.current?.rows.length ?? 0}</p>
`;
			write('src/app/sales/+home.page.svelte', validHome);
			write(
				'src/app/sales/+manage.page.svelte',
				`<script lang="ts">
	import type { AppPageContext } from '@norbital-ai/fuselage/page';
	let { ctx }: { ctx: AppPageContext<'sales', 'manage'> } = $props();
	const orders = ctx.query.orders({ name: 'default' });
	const createOrder = () => ctx.create.orders([{ code: 'ORD-1' }]);
</script>
<button onclick={createOrder}>{orders.current?.rows.length ?? 0}</button>
`
			);
			write(
				'src/app/sales/+admin_panel.page.svelte',
				`<script lang="ts">
	import type { AdminPageContext } from '@norbital-ai/fuselage/page';
	let { ctx }: { ctx: AdminPageContext } = $props();
	const orders = ctx.query.orders({ name: 'default' });
</script>
<p>{orders.current?.rows.length ?? 0}</p>
`
			);

			const found = yield* discover(root);
			expect(found.errors).toEqual([]);
			const loaded = yield* load(root, found.files);
			expect(loaded.errors).toEqual([]);
			const index = namesIndex(found.files, loaded.manifest);

			// Clean workspace passes Check<Verify>, CheckPage, and CheckRepresentation seals
			expect((yield* types(root, index)).errors).toEqual([]);

			// Over-claiming page context (claims only 'manager' when page admits 'staff' | 'manager') fails CheckPage seal
			write(
				'src/app/sales/+home.page.svelte',
				`<script lang="ts">
	import type { PageContext } from '@norbital-ai/fuselage/page';
	let { ctx }: { ctx: PageContext<'manager'> } = $props();
	const orders = ctx.query.orders({ name: 'default' });
</script>
<p>{orders.current?.rows.length ?? 0}</p>
`
			);
			const overclaimed = (yield* types(root, index)).errors;
			expect(
				overclaimed.some((e) => e.path === NAMES_INDEX && e.message.includes('sales/home'))
			).toBe(true);

			// Bare `PageContext` holds zero data grants (`ctx.query.orders` is rejected)
			write(
				'src/app/sales/+home.page.svelte',
				`<script lang="ts">
	import type { PageContext } from '@norbital-ai/fuselage/page';
	let { ctx }: { ctx: PageContext } = $props();
	const orders = ctx.query.orders({ name: 'default' });
</script>
<p>{orders.current?.rows.length ?? 0}</p>
`
			);
			const bareCtx = (yield* types(root, index)).errors;
			expect(bareCtx.some((e) => e.path === 'src/app/sales/+home.page.svelte')).toBe(true);

			// Restoring home and narrowing representation ctx below ModelPageContext<'orders'> fails CheckRepresentation seal
			write('src/app/sales/+home.page.svelte', validHome);
			write(
				'src/data/model/orders/+representation.svelte',
				`<script lang="ts">
	import type { ModelRecordView, PageContext } from '@norbital-ai/fuselage/page';
	let { ctx, view }: { ctx: PageContext<'manager'>; view: ModelRecordView<'orders'> } = $props();
</script>
<p>{view.mode === 'create' ? (view.values.code ?? ctx.tz) : view.record.code}</p>
`
			);
			const badRep = (yield* types(root, index)).errors;
			expect(badRep.some((e) => e.path === NAMES_INDEX && e.message.includes('orders'))).toBe(true);

			// Restoring valid representation returns to zero errors
			write('src/data/model/orders/+representation.svelte', validRep);
			expect((yield* types(root, index)).errors).toEqual([]);
		}).pipe(Effect.provide(BunServices.layer))
);

it.live('a write outside its own read is sound where a policy it extends shows those rows', () =>
	Effect.gen(function* () {
		const { root, write } = yield* workspace;
		symlinkSync(NODE_MODULES, join(root, 'node_modules'));
		write('tsconfig.json', JSON.stringify({ ...CONFIG, include: ['src/**/*.ts', NAMES_INDEX] }));
		write(
			'src/+workspace.ts',
			"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
		);
		write(
			'src/data/model/orders/+model.ts',
			`import { model } from '@norbital-ai/fuselage';
export default model('orders', {
	description: 'Orders',
	record_label: 'record.code',
	fields: { code: { kind: 'text' }, region: { kind: 'enum', values: ['north', 'south'] } },
	queries: { default: { fields: 'all' } },
	update: { fields: ['code'] }
});
`
		);
		const policyFile = (name: string) => `src/access_control/policy/+${name}.policy.ts`;
		write(
			policyFile('reader'),
			`import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'member',
	description: 'Reads every order.',
	grants: { orders: { read: true } }
});
`
		);
		/** The type errors of a desk that reads the north and writes the south, with `parents` declared. */
		const desk = Effect.fnUntraced(function* (parents: string) {
			write(
				policyFile('desk'),
				`import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'member',${parents}
	description: 'Works on the southern orders.',
	grants: {
		orders: {
			read: { where: { region: { eq: 'north' } } },
			update: { where: { region: { eq: 'south' } } }
		}
	}
});
`
			);
			const found = yield* discover(root),
				loaded = yield* load(root, found.files);
			expect(loaded.errors).toEqual([]);
			const { errors } = yield* types(root, namesIndex(found.files, loaded.manifest));
			return errors.flatMap(({ path }) => (path === policyFile('desk') ? [path] : []));
		});
		expect(yield* desk('')).toEqual([policyFile('desk')]);
		expect(yield* desk("\n\textends: ['reader'],")).toEqual([]);
	}).pipe(Effect.provide(BunServices.layer))
);
