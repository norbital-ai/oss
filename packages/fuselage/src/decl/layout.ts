// The source layout: the file roles discovery reads, and the help text that prints them. Discovery and the
// agent's prompt both read this table, so the layout a model is told is the layout the compiler enforces.
/** The workspace file roles. `dir` is under `src/`: `*` is one name segment, `**` one or more; `*` in `file` is the name. */
export const ROLES = [
	{
		role: 'workspace',
		dir: '',
		file: '+workspace.ts',
		note: 'zone, locale, capabilities'
	},
	{ role: 'secrets', dir: '', file: '+secrets.ts', note: '' },
	{
		role: 'model',
		dir: 'data/model/**',
		file: '+model.ts',
		note: 'fields, state, reads, writes'
	},
	{
		role: 'representation',
		dir: 'data/model/**',
		file: '+representation.svelte',
		note: 'record view'
	},
	{
		role: 'sync',
		dir: 'data/model/**',
		file: '+*.sync.ts',
		note: "the model's file or remote sync"
	},
	{
		role: 'custom_field',
		dir: 'data/custom_field/*',
		file: '+custom_field.ts',
		note: 'custom field type'
	},
	{
		role: 'renderer',
		dir: 'data/custom_field/*',
		file: '+renderer.svelte',
		note: 'field renderer'
	},
	{
		role: 'integration_definition',
		dir: 'integration/*',
		file: '+integration.ts',
		note: ''
	},
	{
		role: 'integration_setup',
		dir: 'integration/*',
		file: '+integration.svelte',
		note: 'its own pairing steps'
	},
	{
		role: 'integration_settings',
		dir: 'integration/*',
		file: '+settings.svelte',
		note: 'its own settings, in place of the generated fields'
	},
	{
		role: 'integration_view',
		dir: 'integration/*',
		file: '+*.view.svelte',
		note: 'a tab of its own on the connection'
	},
	{
		role: 'policy',
		dir: 'access_control/policy',
		file: '+*.policy.ts',
		note: 'what holders may do'
	},
	{ role: 'agent', dir: 'agent', file: '+agent.md', note: 'agent brief for staff' },
	{
		role: 'agent_external',
		dir: 'agent',
		file: '+agent.external.md',
		note: 'agent brief for external members'
	},
	{
		role: 'skill',
		dir: 'agent/skill/*',
		file: '+skill.md',
		note: 'agent skill'
	},
	{
		role: 'automation',
		dir: 'automation',
		file: '+*.automation.ts',
		note: 'job or call with its own policies'
	},
	{ role: 'app', dir: 'app/**', file: '+app.ts', note: 'app label and pages' },
	{
		role: 'session',
		dir: 'app/**',
		file: '+session.svelte',
		note: 'device work for the whole session'
	},
	{ role: 'page', dir: 'app/**', file: '+*.page.svelte', note: '' },
	{ role: 'messages', dir: 'i18n', file: '+messages.ts', note: 'base text' },
	{ role: 'locale', dir: 'i18n', file: '+*.messages.ts', note: 'translation' },
	{ role: 'group', dir: 'app/**', file: '+group.ts', note: 'app group' },
	{
		role: 'service',
		dir: 'service/**',
		file: '+service.ts',
		note: 'pure zero-dep isomorphic service'
	},
	{
		role: 'verify',
		dir: 'service/**',
		file: '+verify.tla.ts',
		note: 'colocated formal verification spec'
	},
	{
		role: 'verify',
		dir: 'service/**',
		file: '+*.verify.tla.ts',
		note: 'additional colocated verification spec'
	},
	{
		role: 'verify',
		dir: 'service',
		file: '+*.verify.tla.ts',
		note: 'cross-service formal verification spec'
	}
] as const;
export type Role = (typeof ROLES)[number]['role'];
export const ROLE_NAMES: readonly Role[] = [...new Set(ROLES.map((r) => r.role))];
/** Roles whose `.ts` files are not evaluated as manifest declarations (`service` and `verify`). */
export const NON_MANIFEST_ROLES: ReadonlySet<Role> = new Set(['service', 'verify']);

const escape = (s: string) => s.replace(/[.+]/g, '\\$&');
const fileReCache = new Map<string, RegExp>();
export const file_re = (file: string): RegExp => {
	let cached = fileReCache.get(file);
	if (cached === undefined) {
		cached = new RegExp(`^${escape(file).replace('*', '([^.]+)')}$`);
		fileReCache.set(file, cached);
	}
	return cached;
};
/** Matches a dir pattern; returns the folder name (`''` when the pattern has none) or undefined. */
export function match_dir(pattern: string, segs: string[]): string | undefined {
	const p = pattern === '' ? [] : pattern.split('/');
	if (p.at(-1) === '**') {
		const fixed = p.slice(0, -1);
		return segs.length > fixed.length && fixed.every((s, i) => s === segs[i])
			? segs.slice(fixed.length).join('/')
			: undefined;
	}
	if (p.length !== segs.length) return undefined;
	let name = '';
	for (const [i, segment] of segs.entries()) {
		if (p[i] === '*') name = segment;
		else if (p[i] !== segment) return undefined;
	}
	return name;
}
/** The role a workspace-relative path holds, if any. */
export function role_at(path: string) {
	const segs = path.split('/').slice(1),
		base = segs.pop() ?? '';
	if (!path.startsWith('src/') || !base.startsWith('+')) return undefined;
	return ROLES.find((r) => file_re(r.file).test(base) && match_dir(r.dir, segs) !== undefined);
}
/** What a folder holds, where its name does not say. */
export const FOLDER_NOTES: { readonly [dir: string]: string } = {
	'src/': 'compiled source: + files are compiler roles, the rest ordinary modules',
	'src/data/model/': 'one folder per model; a child model is a folder inside its owner',
	'src/service/':
		'pure zero-dep isomorphic services (+service.ts) beside formal verification specs (+verify.tla.ts)',
	'migrations/': 'generated SQL history'
};

export const NAME = /^[a-z][a-z0-9_]*$/;
/** A folder pattern as the author reads it: an app's folder names it, any other folder names its thing. */
const placeholders = (dir: string) =>
	dir
		.split('/')
		.map((seg, i, all) =>
			seg === '**' && all[i - 1] === 'app' ? `<${all[i - 1]}>` : seg.includes('*') ? '<name>' : seg
		)
		.join('/');
/** The help text of every layout error prints the file-role table. */
export const LAYOUT_HELP = `A + file is a compiler role; files without + are ordinary modules and may sit anywhere.
If the folder names the thing the file is +<role>.<ext>, otherwise +<name>.<role>.<ext>. Folder names are singular;
names match ${NAME.source}. Model folders may nest under models or plain grouping folders; only the leaf folder names
the model, uniquely across the workspace. A representation and each sync sit beside their model. The roles:
${ROLES.map((r) => `  src/${placeholders(r.dir)}${r.dir ? '/' : ''}${r.file.replace('*', '<name>')}`).join('\n')}`;
