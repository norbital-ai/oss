// `ctx` in a script (`ScriptCtx`): the page's own client. Its members cross with the client's own arguments, and each is
// answered by an entry of the step's table (`caller: 'client'`), where the caller's authority and a person's yes are asked.
import { isJsonObject } from '@norbital-ai/store';
import { Schema } from 'effect';
import { together } from '../../decl/runtime/writer.ts';
import type { Json } from '../../decl/values.ts';
import type { FacilityMember } from '../../decl/runtime/facility-members.ts';
import { SETTINGS_OPS } from '../../protocol/workspace-client.ts';
import { VALUES } from './tools.generated.ts';

/** `input` throws, in the script's own terms, what its arguments cannot mean. */
type Entry = { readonly entry: string; readonly input: (args: readonly Json[]) => Json };
const named = (options: Json | undefined) => (isJsonObject(options) ? options : {});
/** The facilities a script has of an automation's (`tools/facilities.ts`). */
export const FACILITIES = [
	'web.read',
	'browser.navigate',
	'browser.snapshot',
	'browser.act',
	'browser.evaluate',
	'browser.download',
	'browser.close',
	'files.meta',
	'files.get',
	'files.url',
	'files.image',
	'files.put',
	'convert.document',
	'convert.ingest',
	'geo.search',
	'geo.reverse'
] as const satisfies readonly FacilityMember[];
/** The browser a person signed in to sites with by hand: a script's alone, no automation has it. */
export const SIGNED_IN = [
	'signed_in.sites',
	'signed_in.navigate',
	'signed_in.snapshot',
	'signed_in.act',
	'signed_in.download',
	'signed_in.close'
] as const;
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
	write: {
		entry: 'act',
		input: ([calls = null, options]) => ({ acts: together(writeCalls(calls)), ...named(options) })
	},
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
	'approvals.list': { entry: 'approvals', input: ([filter]) => named(filter) },
	'runs.list': { entry: 'runs', input: ([read]) => named(read) },
	'runs.stop': { entry: 'stop_run', input: ([id = null]) => ({ id }) },
	'logs.list': { entry: 'logs', input: ([read]) => named(read) },
	'audit.list': { entry: 'audit', input: ([read]) => named(read) },
	'audit.get': { entry: 'audit_event', input: ([id = null]) => ({ id }) },
	...Object.fromEntries(
		SETTINGS_OPS.map((op) => [
			`settings.${op}`,
			{
				entry: 'settings',
				input: ([input]: readonly Json[]) => ({ op, ...(input === undefined ? {} : { input }) })
			}
		])
	),
	request: { entry: 'request', input: ([to = null, op = null]) => ({ to, op }) },
	...Object.fromEntries(
		[...FACILITIES, ...SIGNED_IN].map((member) => [
			member,
			{
				entry: member.slice(0, member.indexOf('.')),
				input: (args: readonly Json[]) => ({ member, args })
			}
		])
	)
};
const MEMBERS = Map.groupBy(Object.keys(CLIENT_CALLS), (member) => CLIENT_CALLS[member]?.entry);

/**
 * How a script calls the table's `name`: the one call its input names (a read and a write by its model), else each
 * member of `ctx` that it answers; none where `ctx` has no such call.
 */
export const scriptCalls = (name: string, input?: Json): readonly string[] => {
	const given = isJsonObject(input) ? input : {},
		members = MEMBERS.get(name) ?? [];
	if (members.includes('query'))
		return [`ctx.query.${typeof given['model'] === 'string' ? given['model'] : '<model>'}`];
	if (members.includes('write')) {
		const [callable, ...more] = isJsonObject(given['acts']) ? Object.keys(given['acts']) : [];
		if (more.length > 0) return ['ctx.transaction'];
		const [model, verb] = callable?.split('.') ?? ['<model>', 'create'];
		return [`ctx.${verb}.${model}`];
	}
	const asked = typeof given['op'] === 'string' ? `settings.${given['op']}` : given['member'],
		named = members.filter((member) => member === asked);
	return (named.length > 0 ? named : members).map((member) => `ctx.${member}`);
};

/** The changes a call held for the person would make, each as a script writes it; a tool of the model's own is its name. */
export const changesOf = ({
	name,
	input
}: {
	readonly name: string;
	readonly input: Json;
}): readonly string[] => {
	const acts = isJsonObject(input) ? input['acts'] : undefined;
	if (isJsonObject(acts))
		return Object.keys(acts).flatMap((callable) => scriptCalls(name, { acts: { [callable]: [] } }));
	const [call = name] = scriptCalls(name, input);
	return [call];
};
const CHANGES =
	/\bctx\.(?:(?:create|update|delete|import|erase|settings)\.\w+|approvals\.decide|request|run)\b/g;
/** The other changes `code` writes after those `held`: what a script that stopped at them never reached. */
export const changesAfter = (code: string, held: readonly string[]): readonly string[] => {
	const written = [...code.matchAll(CHANGES)].map(([call]) => call),
		at = written.findIndex((call) => held.includes(call));
	return at < 0 ? [] : [...new Set(written.slice(at))].filter((call) => !held.includes(call));
};

/** Why a call of a tool that is not on offer does not run, and what to call in its place. */
export const notOffered = (
	name: string,
	input: Json,
	offered: readonly { readonly name: string }[]
): string => {
	const calls = scriptCalls(name, input);
	return calls.length === 0
		? `No tool '${name}'. Yours are ${offered.map((tool) => tool.name).join(', ')}.`
		: `'${name}' runs inside run_js: await ${calls.map((call) => `${call}(…)`).join(', ')}.`;
};

/** What a call left beside its answer (`ToolAnswer.more`), under the call as a script writes it. */
export const leftBy = (
	name: string,
	input: Json,
	more: { readonly [left: string]: Json } = {}
): readonly Json[] =>
	Object.keys(more).length === 0 ? [] : [{ call: scriptCalls(name, input)[0] ?? name, ...more }];

/** What `ctx` holds as values: the client's `clock()`, `actor` and `policies`. */
export type ClientFacts = {
	readonly clock: { readonly today: string; readonly now: string };
	readonly actor: Json;
	readonly policies: readonly string[];
};
/** The members that read: as a page's (`read_wire`), one refuses an `undefined`, which JSON would drop from what it asks. */
const READS = ['query', 'history', 'approvals.list', 'approvals.get', 'runs.list'];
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
	const call = (member: string) => `(...args) => client('${member}', args)`,
		groups = new Map<string, string[]>(),
		plain: string[] = [];
	for (const member of Object.keys(CLIENT_CALLS)) {
		const [group = member, name] = member.split('.');
		if (name !== undefined)
			groups.set(group, [...(groups.get(group) ?? []), `${name}: ${call(member)}`]);
		else if (member !== 'query' && member !== 'write') plain.push(member);
	}
	const members = [
		...plain.map((name) => `${name}: ${call(name)}`),
		...[...groups].map(([name, of]) => `${name}: { ${of.join(', ')} }`)
	].join(', ');
	return `${VALUES} ${PLAIN} const client = async (member, args) => { if (${JSON.stringify(READS)}.includes(member) && !plain(args)) throw new Error('A read takes plain JSON values: one of these is undefined.'); return globalThis[Symbol.for('norbital.fuselage.call')](member, args).catch((e) => { throw Object.assign(new Error(e.message), { kind: e.kind }); }); }; ${BY_MODEL} ${WRITES} const ctx = { query: by_model((model, ...args) => client('query', [model, ...args])), create: write('create'), update: write('update'), delete: write('delete'), import: write('import'), erase: write('erase'), transaction, ${members}, clock: () => (${JSON.stringify(clock)}), actor: ${JSON.stringify(actor)}, policies: ${JSON.stringify(policies)} }; `;
};
