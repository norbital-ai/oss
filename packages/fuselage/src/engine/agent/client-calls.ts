// `ctx` in a script (`ScriptCtx`): the page's own client. Its members cross with the client's own arguments, and each is
// answered by an entry of the step's table (`caller: 'client'`), where the caller's authority and a person's yes are asked.
import { Schema } from 'effect';
import { together } from '../../decl/runtime/writer.ts';
import type { Json } from '../../decl/values.ts';
import { isObj } from './json.ts';

/** `input` throws, in the script's own terms, what its arguments cannot mean. */
type Entry = { readonly entry: string; readonly input: (args: readonly Json[]) => Json };
const named = (options: Json | undefined) => (isObj(options) ? options : {});
/** The writes of one `ctx.create.<model>` or `ctx.transaction`, as `WRITES` sends them. */
const writeCalls = Schema.decodeUnknownSync(
	Schema.Array(
		Schema.Struct({
			callable: Schema.String,
			input: Schema.Json,
			options: Schema.optionalKey(Schema.Struct({ key: Schema.optionalKey(Schema.String) }))
		})
	)
);

export const CLIENT_CALLS: { readonly [member: string]: Entry } = {
	query: { entry: 'query', input: ([model = null, read = null]) => ({ model, read }) },
	history: {
		entry: 'record_history',
		input: ([model = null, id = null, options]) => ({ model, id, ...named(options) })
	},
	write: { entry: 'act', input: ([calls = null, options]) => ({ acts: together(writeCalls(calls)), ...named(options) }) },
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

/** How a script calls the table's `name`; a read and a write by the model its input names. */
export const scriptCall = (name: string, input?: Json): string => {
	const member = MEMBERS.get(name);
	if (member === 'write') {
		const [callable, ...more] = isObj(input) && isObj(input['acts']) ? Object.keys(input['acts']) : [];
		if (more.length > 0) return 'ctx.transaction';
		const [model, verb] = callable?.split('.') ?? ['<model>', 'create'];
		return `ctx.${verb}.${model}`;
	}
	const model = member === 'query' && isObj(input) && typeof input['model'] === 'string' ? `.${input['model']}` : '';
	return member === undefined ? `tools.${name}` : `ctx.${member}${model}`;
};

/** What `ctx` holds as values: the client's `clock()`, `actor` and `policies`. */
export type ClientFacts = {
	readonly clock: { readonly today: string; readonly now: string };
	readonly actor: Json;
	readonly policies: readonly string[];
};
/** The members that read: as a page's (`read_wire`), one refuses an `undefined`, which JSON would drop from what it asks. */
const READS = ['query', 'history', 'approvals.list', 'approvals.get'];
/** One call per model: `ctx.query.<model>(read)`, `ctx.create.<model>(rows)`. */
const BY_MODEL =
	"const by_model = (call) => new Proxy({}, { get: (_none, model) => typeof model !== 'string' || model === 'then' || model === 'toJSON' ? undefined : (...args) => call(model, ...args) });";
/**
 * The writes, as `Writer` has them: one is sent when it is awaited, or with the others of the `ctx.transaction` it is given to.
 * `all_sent` throws for one that was neither.
 */
const WRITES = [
	'const unsent = new Map(), made = new WeakMap();',
	"const send = (calls, options, output) => client('write', options === undefined ? [calls] : [calls, options]).then((outcome) => outcome.kind === 'committed' ? { ...outcome, output: output(outcome.output) } : outcome);",
	'const write = (verb) => by_model((model, input, options) => { const callable = `${model}.${verb}`; let sent; const run = () => { unsent.delete(one); return (sent ??= send([{ callable, input }], options, (of) => of[callable])); }; const one = { then: (...a) => run().then(...a), catch: (...a) => run().catch(...a), finally: (...a) => run().finally(...a) }; made.set(one, options === undefined ? { callable, input } : { callable, input, options }); unsent.set(one, `ctx.${verb}.${model}`); return one; });',
	"const transaction = async (writes, options) => { const calls = writes.map((one) => { const call = made.get(one); if (call === undefined) throw new Error('ctx.transaction([…]) takes writes without await: ctx.create.<model>([…])'); unsent.delete(one); return call; }); return send(calls, options, (of) => calls.map(({ callable }) => of[callable])); };",
	"const all_sent = () => { if (unsent.size > 0) throw new Error(`${[...unsent.values()].join(', ')} was never sent: await it, or give it to ctx.transaction([…]).`); };"
].join(' ');
const PLAIN =
	"const plain = (value) => value !== undefined && (value === null || typeof value !== 'object' || Object.values(value).every(plain));";
/** `ctx` as the script's own first line declares it. */
export const clientHead = ({ clock, actor, policies }: ClientFacts): string => {
	const members = (of: readonly (readonly [string, string])[]) =>
		of.map(([name, member]) => `${name}: (...args) => client('${member}', args)`).join(', ');
	const all = Object.keys(CLIENT_CALLS),
		below = 'approvals.';
	return `${PLAIN} const client = async (member, args) => { if (${JSON.stringify(READS)}.includes(member) && !plain(args)) throw new Error('A read takes plain JSON values: one of these is undefined.'); return globalThis[Symbol.for('norbital.fuselage.call')](member, args).catch((e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); }; ${BY_MODEL} ${WRITES} const ctx = { query: by_model((model, ...args) => client('query', [model, ...args])), create: write('create'), update: write('update'), delete: write('delete'), import: write('import'), erase: write('erase'), transaction, ${members(all.filter((name) => name !== 'query' && name !== 'write' && !name.includes('.')).map((name) => [name, name]))}, approvals: { ${members(all.filter((name) => name.startsWith(below)).map((name) => [name.slice(below.length), name]))} }, clock: () => (${JSON.stringify(clock)}), actor: ${JSON.stringify(actor)}, policies: ${JSON.stringify(policies)} }; `;
};
