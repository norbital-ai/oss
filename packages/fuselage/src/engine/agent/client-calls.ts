// `ctx` in a script (`ScriptCtx`): the page's own client. Its members cross with the client's own arguments, and each is
// answered by an entry of the step's table (`caller: 'client'`), where the caller's authority and a person's yes are asked.
import type { Json } from '../../decl/values.ts';
import { isObj } from './json.ts';

type Entry = { readonly entry: string; readonly input: (args: readonly Json[]) => Json };
const named = (options: Json | undefined) => (isObj(options) ? options : {});

export const CLIENT_CALLS: { readonly [member: string]: Entry } = {
	query: { entry: 'query', input: ([request = null, options]) => ({ request, ...named(options) }) },
	history: {
		entry: 'record_history',
		input: ([model = null, id = null, options]) => ({ model, id, ...named(options) })
	},
	act: { entry: 'act', input: ([acts = null, options]) => ({ acts, ...named(options) }) },
	run: { entry: 'run', input: ([automation = null, input = {}]) => ({ automation, input }) },
	sync_control: {
		entry: 'sync',
		input: ([model = null, sync = null, input = {}]) => ({ model, sync, input })
	},
	'approvals.decide': {
		entry: 'decide',
		input: ([id = null, decision]) => ({ request_id: id, ...named(decision) })
	},
	'approvals.get': { entry: 'approval', input: ([id = null]) => ({ id }) },
	'approvals.list': { entry: 'approvals', input: ([filter]) => named(filter) }
};
const MEMBERS = new Map(Object.entries(CLIENT_CALLS).map(([member, { entry }]) => [entry, member]));

/** How a script calls the table's `name`. */
export const scriptCall = (name: string): string => {
	const member = MEMBERS.get(name);
	return member === undefined ? `tools.${name}` : `ctx.${member}`;
};

/** What `ctx` holds as values: the client's `clock()`, `actor` and `policies`. */
export type ClientFacts = {
	readonly clock: { readonly today: string; readonly now: string };
	readonly actor: Json;
	readonly policies: readonly string[];
};
/** The members that read: as a page's (`read_wire`), one refuses an `undefined`, which JSON would drop from what it asks. */
const READS = ['query', 'history', 'approvals.list', 'approvals.get'];
const PLAIN =
	"const plain = (value) => value !== undefined && (value === null || typeof value !== 'object' || Object.values(value).every(plain));";
/** `ctx` as the script's own first line declares it. */
export const clientHead = ({ clock, actor, policies }: ClientFacts): string => {
	const members = (of: readonly (readonly [string, string])[]) =>
		of.map(([name, member]) => `${name}: (...args) => client('${member}', args)`).join(', ');
	const all = Object.keys(CLIENT_CALLS),
		below = 'approvals.';
	return `${PLAIN} const client = async (member, args) => { if (${JSON.stringify(READS)}.includes(member) && !plain(args)) throw new Error('A read takes plain JSON values: one of these is undefined.'); return globalThis[Symbol.for('norbital.fuselage.call')](member, args).catch((e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); }; const ctx = { ${members(all.filter((name) => !name.includes('.')).map((name) => [name, name]))}, approvals: { ${members(all.filter((name) => name.startsWith(below)).map((name) => [name.slice(below.length), name]))} }, clock: () => (${JSON.stringify(clock)}), actor: ${JSON.stringify(actor)}, policies: ${JSON.stringify(policies)} }; `;
};
