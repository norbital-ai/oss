/// <reference types="node" />
// The starters (`fuselage/scripts/starters/*.md`) are the first example an author copies for each role. Each fenced block
// stands here at the path its first line names, all of them in one workspace with the little they assume beside them, and
// `fuselage check` and `fuselage verify` must find nothing wrong. A workspace without `migrations/` has no history to
// replay, so neither opens a database.
import { randomUUID } from 'node:crypto';
import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect } from 'effect';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { types } from '../src/cli/check.ts';
import { verifyWorkspace } from '../src/cli/verify.ts';
import { check } from '../src/compiler/check/index.ts';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const STARTERS = at('../../fuselage/scripts/starters');
const FENCED = /^```.*\n([\s\S]*?)^```$/gm;

/** What each placeholder stands for. One the table does not name stays as it is, which is fine in a text and an error in code. */
const VALUES: Readonly<Record<string, string>> = {
	// the model starter's own model, and the one every other starter is about
	name: 'jobs',
	model: 'tasks',
	child: 'entries',
	field: 'title',
	editable: 'title',
	value: "'Draft'",
	other: 'task',
	relation: 'jobs',
	lines: 'lines',
	child_field: 'label',
	parent: 'task',
	owner: 'owner',
	state: 'status',
	from: 'open',
	to: 'done',
	date_field: 'due_on',
	instant_field: 'starts_at',
	policy: 'staff',
	system_policy: 'background',
	automation: 'nightly',
	reminder: 'due_soon',
	digest: 'morning',
	app: 'work',
	page: 'list',
	icon: 'list',
	domain: 'stock',
	component: 'widget'
};
const filled = (text: string) =>
	text.replace(/<(\w+)>/g, (placeholder, name: string) => VALUES[name] ?? placeholder);

const catalogue = `import { messages } from '@norbital-ai/fuselage';
export default messages({
	'app.<app>.title': 'Work',
	'app.<app>.description': 'The work to do.',
	'app.<app>.tab_<page>': 'List',
	'automations.<automation>.description': 'Sweeps the work.',
	'automations.<reminder>.description': 'Tells of work that is due.',
	'automations.<digest>.description': 'Sends the morning message.',
	'errors.<digest>_account': 'Connect one account.',
	'models.<name>.description': 'A job.',
	'models.<model>.description': 'A task.',
	'models.<child>.description': 'An entry.',
	'notifications.<reminder>.title': '{count} due',
	'section.details': 'Details',
	'section.lines': 'Lines'
});
`;
/** What the starters assume: a workspace in two languages, the model they are about, its child rows, a system policy. */
const ASSUMED = {
	'src/+workspace.ts': `import { workspace } from '@norbital-ai/fuselage';
export default workspace({ tz: 'UTC', locale: 'en', languages: ['en', 'zh'] });
`,
	'src/i18n/+messages.ts': catalogue,
	'src/i18n/+zh.messages.ts': catalogue,
	'src/data/model/<model>/+model.ts': `import { model } from '@norbital-ai/fuselage';
export default model('<model>', {
	description: 'models.<model>.description',
	record_label: 'record.<field>',
	fields: {
		<field>: { kind: 'text' },
		<owner>: { kind: 'ref', to: 'sys_user', default: { var: 'actor.id' } },
		<state>: { kind: 'state', initial: '<from>', states: { <from>: { to: ['<to>'] }, <to>: {} } },
		<date_field>: { kind: 'date', optional: true },
		<instant_field>: { kind: 'instant', optional: true }
	},
	queries: { default: { fields: 'all' } },
	create: { fields: ['<field>', '<owner>'] },
	update: { fields: ['<field>', '<state>'] }
});
`,
	'src/data/model/<child>/+model.ts': `import { model } from '@norbital-ai/fuselage';
export default model('<child>', {
	description: 'models.<child>.description',
	record_label: 'record.<child_field>',
	fields: {
		<child_field>: { kind: 'text' },
		<parent>: { kind: 'ref', to: '<model>', optional: true },
		whole: { kind: 'ref', to: '<name>', inverse: '<lines>', owned: true }
	},
	queries: { default: { fields: 'all' } }
});
`,
	'src/access_control/policy/+<system_policy>.policy.ts': `import { policy } from '@norbital-ai/fuselage';
export default policy({
	audience: 'system',
	description: 'The automations.',
	grants: {
		sys_user: { queries: { default: {} } },
		sys_integration: { queries: { default: {} } },
		<model>: { queries: { default: {} }, create: {}, update: {} }
	}
});
`
};

it.live('every starter passes the workspace check and its proof', () =>
	Effect.gen(function* () {
		const root = yield* Effect.acquireRelease(scratchPath(`starters-${randomUUID()}`), (dir) =>
			Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
		);
		const write = (path: string, text: string) => {
			const target = join(root, filled(path));
			mkdirSync(dirname(target), { recursive: true });
			// (two blocks at one path would leave the first unchecked)
			writeFileSync(target, filled(text), { flag: 'wx' });
		};
		for (const [path, text] of Object.entries(ASSUMED)) write(path, text);
		for (const file of readdirSync(STARTERS))
			for (const [, text = ''] of readFileSync(join(STARTERS, file), 'utf8').matchAll(FENCED)) {
				const path = /^(?:\/\/|<!--) (src\/\S+)/.exec(text)?.[1];
				if (path === undefined) expect.fail(`${file}: a block's first line names its path`);
				write(path, text);
			}
		write('tsconfig.json', '{ "extends": "./.norbital/tsconfig.json" }');
		symlinkSync(at('../../../node_modules'), join(root, 'node_modules'));

		const checked = yield* check(root, { timing: false });
		const typed = yield* types(root, checked.names ?? '');
		const proved = yield* verifyWorkspace(root);
		expect([...checked.errors, ...typed.errors, ...proved.errors]).toEqual([]);

		// a filter that selects no spec has verified nothing, and one spec's path runs it with its service's coverage
		const codes = (specFilter: string) =>
			Effect.map(verifyWorkspace(root, { specFilter }), ({ ok, specs, errors }) => ({
				ok,
				specs: specs.map(({ spec }) => spec),
				codes: errors.map(({ code }) => code)
			}));
		const spec = filled('src/service/<domain>/+verify.tla.ts');
		expect(yield* codes('workspace')).toEqual({
			ok: false,
			specs: [],
			codes: ['verify/no-such-spec']
		});
		expect(yield* codes(spec)).toEqual({ ok: true, specs: [spec], codes: [] });
		appendFileSync(
			join(root, filled('src/service/<domain>/+service.ts')),
			'\nexport const unproved = (n: number): number => n;\n'
		);
		expect(yield* codes(spec)).toMatchObject({
			ok: false,
			codes: ['verify/unverified-service-export']
		});
	}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);
