// The build checks tsc cannot carry: numeric
// ranges, `seq` patterns, labels naming an id, calendar days declared as instants, state names and reachability, search
// index widths, cron strings, event inputs, rates, IP limits, visitor grants and refs, layer maps and queries
// (a model's read and write layers, a policy's grant layers), syncs (their connection, parsers, cadence and instance), embedding
// origins, and an automation holding a policy scoped by `actor.*`. The source checks are `source.ts`'s. Each finding
// names the declaring file.
import { Array, Effect, Predicate, Result, Schema } from 'effect';
import {
	LIMITS,
	manifestAccess,
	resolvePolicyExtends,
	size_bytes,
	stateField,
	writeReach
} from '@norbital-ai/fuselage/engine';
import type { EngineManifest, GrantData } from '@norbital-ai/fuselage/engine';
import {
	FieldsSchema,
	is_zone,
	layer_models,
	parse_cron,
	parse_rate,
	parseGrainSeconds,
	parseOffset,
	parsePeriod,
	resolveAtField,
	resolveZoneSpec,
	DRIVERS,
	allows_personal,
	allows_workspace,
	driver_of,
	toPred,
	SYSTEM
} from '@norbital-ai/fuselage/tooling';
import { canonical } from '@norbital-ai/store';
import type { OutputKind } from '@norbital-ai/store/kind';
import { clock_default, duration_seconds } from '@norbital-ai/store/vars';
import { label_paths } from '@norbital-ai/store/label';
import { predicatesDisjoint } from './pred-dnf.kernel.ts';

export { predicatesDisjoint };

export const Finding = Schema.Struct({
	code: Schema.String,
	path: Schema.String,
	line: Schema.optionalKey(Schema.Number),
	message: Schema.String
});
export type Finding = typeof Finding.Type;
const isList = <T>(v: T | readonly T[]): v is readonly T[] => Array.isArray(v);
const list = <T>(v: T | readonly T[] | undefined): readonly T[] =>
	v === undefined ? [] : isList<T>(v) ? v : [v];
const OPS = ['create', 'update', 'delete'] as const;
const isOp = (v: string): v is (typeof OPS)[number] => OPS.some((op) => op === v);
const strings = (v: unknown): v is readonly string[] =>
	Array.isArray(v) && v.every(Predicate.isString);

const DATE_UNITS = ['year', 'month', 'week', 'day'];
const PRECISION: Readonly<Record<string, readonly string[]>> = {
	date: DATE_UNITS,
	instant: [...DATE_UNITS, 'hour', 'minute'],
	time: ['hour', 'minute']
};

const grantedQueries = (g: GrantData) => Object.entries(g.queries ?? {});
/** The layers query `query` of `c` declares (`undefined`: no such query). */
const queryLayers = (m: EngineManifest, c: string, query: string) => {
	const spec = m.exposures[c] ?? SYSTEM.exposures[c];
	return spec?.queries[query];
};
/** The root fields query `query` of `c` lists; `undefined`: every field (`'all'`) or no such query. */
const queryFields = (
	m: EngineManifest,
	c: string,
	query: string
): readonly string[] | undefined => {
	const fields = queryLayers(m, c, query)?.[c]?.fields;
	return fields === undefined || fields === 'all' ? undefined : fields;
};
/** A read grant whose root `where` scopes to the actor's own rows: `{ <sys_user ref>: { eq: { var: 'actor.id' } } }`. */
const ownRows = (
	m: EngineManifest,
	c: string,
	read: NonNullable<GrantData['queries']>[string]
): boolean => {
	const where = read.scopes?.[c];
	return (
		Predicate.isObject(where) &&
		Object.entries(where).some(
			([f, op]) =>
				list(m.relationships[`${c}.${f}`]?.to).includes('sys_user') &&
				Predicate.isObject(op) &&
				Predicate.isObject(op.eq) &&
				op.eq.var === 'actor.id'
		)
	);
};
/** The columns a create or update grant names on layer `path`; `undefined`: every declared one. */
const grantColumns = (g: GrantData['create'], path: string): readonly string[] | undefined =>
	g?.columns?.[path];
const SYSTEM_COLUMNS = ['id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by'];

type RuleContext = {
	m: EngineManifest;
	bodies: { automations: readonly string[] };
	at: (code: string, role: string, name: string, message: string) => void;
};

function workspaceRules({ m, bodies, at }: RuleContext): void {
	const landing = m.workspace.landing;
	if (landing && !m.apps[landing.app])
		at('workspace/landing', 'workspace', 'workspace', `landing names unknown app '${landing.app}'`);
	const visibility = m.workspace.navigation_visibility;
	if (visibility) {
		const issue = (message: string) =>
			at('workspace/navigation_visibility', 'workspace', 'workspace', message);
		const { model, query, field } = visibility;
		const kind = m.models[model]?.fields[field];
		const fields = queryFields(m, model, query);
		if (
			!queryLayers(m, model, query)?.[model] ||
			!kind ||
			!['text', 'enum'].includes(kind.kind) ||
			(fields && !fields.includes(field))
		)
			issue(`visibility source '${model}.${query}' must expose its text or enum field '${field}'`);
		const checkKeys = (keys: readonly string[]) => {
			if (
				!keys.length ||
				keys.some((key) => !key || (kind?.kind === 'enum' && !kind.values.includes(key)))
			)
				issue('each controlled route must list at least one valid visibility key');
		};
		for (const [app, keys] of Object.entries(visibility.apps ?? {})) {
			if (
				!m.apps[app] ||
				(m.apps[app]?.audience !== undefined && m.apps[app]?.audience !== 'members') ||
				m.apps[app]?.shell === 'kiosk'
			)
				issue(`visibility requires a member app, found '${app}'`);
			checkKeys(keys);
		}
		for (const [path, keys] of Object.entries(visibility.pages ?? {})) {
			const slash = path.lastIndexOf('/'),
				app = m.apps[path.slice(0, slash)];
			if (
				slash < 1 ||
				!app?.pages[path.slice(slash + 1)] ||
				(app.audience !== undefined && app.audience !== 'members') ||
				app.shell === 'kiosk'
			)
				issue(`visibility names unknown member page '${path}'`);
			checkKeys(keys);
		}
	}
	const binding = m.workspace.memberships;
	if (binding !== undefined) {
		const { model } = binding,
			fields = m.models[model]?.fields;
		const issue = (message: string) =>
			at('workspace/memberships', 'workspace', 'workspace', message);
		if (
			!fields ||
			model.startsWith('sys_') ||
			m.relationships[model + '.member']?.to !== 'sys_user' ||
			m.relationships[model + '.team']?.to !== 'sys_team' ||
			fields.until?.kind !== 'date' ||
			!fields.until.optional
		)
			issue(
				'memberships needs a workspace model with a member ref to sys_user, a team ref to sys_team, and an optional until date'
			);
		const protectedModels = [model];
		if (binding.bundles) {
			const { assignments, levels } = binding.bundles;
			const left = m.relationships[assignments + '.role']?.to,
				right = m.relationships[levels + '.role']?.to;
			const until = m.models[assignments]?.fields.until;
			if (
				assignments.startsWith('sys_') ||
				levels.startsWith('sys_') ||
				typeof left !== 'string' ||
				left !== right ||
				m.relationships[assignments + '.member']?.to !== 'sys_user' ||
				until?.kind !== 'date' ||
				!until.optional ||
				m.relationships[levels + '.team']?.to !== 'sys_team'
			)
				issue(
					'membership bundles need member, role and optional until on assignments and a matching role and a team ref to sys_team on levels'
				);
			protectedModels.push(assignments, levels);
		}
		if (
			new Set(protectedModels).size !== protectedModels.length ||
			Object.entries(m.relationships).some(
				([key, rel]) => protectedModels.includes(key.split('.')[0] ?? '') && rel.owned
			)
		)
			issue(
				'the membership model must be a separate root so a parent cannot create or remove grants'
			);
	}
	// self sign-up: the policies a newcomer holds exist, and the record that is them is matched on text fields
	const signup = m.workspace.signup;
	for (const p of signup?.policies ?? [])
		if (m.policies[p] === undefined)
			at('workspace/signup', 'workspace', 'workspace', `signup: there is no policy '${p}'`);
	if (signup?.party !== undefined) {
		const { model, match } = signup.party;
		const fields = m.models[model]?.fields;
		if (fields === undefined)
			at(
				'workspace/signup',
				'workspace',
				'workspace',
				`signup: party model '${model}' has no model`
			);
		else
			for (const f of [match.email, match.phone])
				if (f !== undefined && fields[f]?.kind !== 'text')
					at(
						'workspace/signup',
						'workspace',
						'workspace',
						`signup: party match '${model}.${f}' is not a text field`
					);
		if (match.email === undefined && match.phone === undefined)
			at(
				'workspace/signup',
				'workspace',
				'workspace',
				'signup: party matches on an email field, a phone field, or both'
			);
	}
}

/** Whether an inline value's shape holds a polymorphic ref at any depth. */
const nestedArc = (k: unknown): boolean => {
	if (typeof k !== 'object' || k === null) return false;
	if (Array.isArray(k)) return k.some(nestedArc);
	const o: { readonly [key: string]: unknown } = { ...k };
	if (o['kind'] === 'ref') return Array.isArray(o['to']);
	const values = (v: unknown): readonly unknown[] =>
		typeof v === 'object' && v !== null ? Object.values(v) : [];
	return (
		nestedArc(o['shape']) ||
		nestedArc(o['of']) ||
		nestedArc(o['rest']) ||
		values(o['fields']).some(nestedArc) ||
		values(o['arms']).some((arm) => values(arm).some(nestedArc))
	);
};

/** Collects plain text fields compared with `eq` or `in` against non-empty string literal(s) inside a predicate. */
const collectTextComparisons = (
	pred: unknown,
	fields: EngineManifest['models'][string]['fields'],
	found: Map<string, Set<string>>
): void => {
	if (!Predicate.isObject(pred)) return;
	for (const [key, value] of Object.entries(pred)) {
		if (key === 'and' || key === 'or') {
			if (Array.isArray(value))
				for (const branch of value) collectTextComparisons(branch, fields, found);
			continue;
		}
		if (key === 'not') {
			collectTextComparisons(value, fields, found);
			continue;
		}
		const spec = fields[key];
		if (
			spec === undefined ||
			spec.kind !== 'text' ||
			spec.format !== undefined ||
			spec.many === true
		)
			continue;
		const add = (lit: string) => {
			if (lit === '') return;
			const set = found.get(key) ?? new Set<string>();
			set.add(lit);
			found.set(key, set);
		};
		if (typeof value === 'string') {
			add(value);
		} else if (Array.isArray(value)) {
			for (const item of value) if (typeof item === 'string') add(item);
		} else if (Predicate.isObject(value)) {
			if (typeof value['eq'] === 'string') add(value['eq']);
			if (Array.isArray(value['in']))
				for (const item of value['in']) if (typeof item === 'string') add(item);
		}
	}
};

function modelRules({ m, bodies, at }: RuleContext): void {
	for (const [model, spec] of Object.entries(m.models)) {
		const textLiterals = new Map<string, Set<string>>();
		for (const idx of spec.indexes ?? [])
			if (idx.where !== undefined) collectTextComparisons(idx.where, spec.fields, textLiterals);
		for (const pred of Object.values(spec.check ?? {}))
			collectTextComparisons(pred, spec.fields, textLiterals);
		for (const [f, vals] of textLiterals) {
			const values = [...vals];
			const listed = values.map((v) => `'${v}'`).join(', ');
			at(
				'schema/text-should-be-enum',
				'model',
				model,
				`${f}: text field compared against closed literal(s) (${listed}); declare it { kind: 'enum', values: [${listed}] }`
			);
		}
		const unique = new Set([
			...(spec.key ?? []),
			...(spec.unique ?? []).flatMap((u) => u.fields),
			...(spec.indexes ?? []).flatMap((index) =>
				index.unique === true ? index.on.map((on) => (typeof on === 'string' ? on : on.lower)) : []
			),
			...(spec.no_overlap ?? []).flatMap((rule) => rule.key)
		]);
		for (const [f, k] of Object.entries(spec.fields)) {
			const range = (message: string) => at('model/range', 'model', model, `${f}: ${message}`);
			// an arc's `{ model, id }` is stored as `{ collection, id }` only in its own columns: inside an inline value
			// the stored JSON and the API would disagree, so the declaration is refused
			if (nestedArc(k))
				at(
					'model/inline-ref',
					'model',
					model,
					`${f}: a ref to several models (to: [...]) cannot sit inside a json, list, object, record or union value; declare it as its own field`
				);
			if (
				k.kind === 'vector' &&
				!(Number.isInteger(k.dim) && Number(k.dim) >= 1 && Number(k.dim) <= 2000)
			)
				range('vector dim is 1 to 2,000');
			if (
				k.kind === 'text' &&
				k.max !== undefined &&
				!(Number.isInteger(k.max) && Number(k.max) > 0)
			)
				range('text max is a positive integer');
			if ('translate' in k) {
				const refused = (message: string) =>
					at('model/translate', 'model', model, `${f}: ${message}`);
				if ((m.workspace.languages ?? []).length < 2)
					refused(
						'the workspace has one language; declare another in +workspace.ts or remove translate'
					);
				if (unique.has(f))
					refused(
						'a unique text names one record in every language; remove translate or the constraint'
					);
			}
			if (k.kind === 'file' && !(size_bytes(String(k.max)) > 0))
				range('file max is a positive size');
			// a precision the kind cannot hold (a JS manifest or a cast: tsc refuses it in a declaration)
			const units = PRECISION[k.kind === 'period' ? String(k.of) : k.kind] ?? [];
			if ('precision' in k && k.precision !== undefined && !units.includes(String(k.precision)))
				at(
					'model/precision',
					'model',
					model,
					`${f}: a ${k.kind === 'period' ? `${String(k.of)} period` : k.kind} takes ${units.length === 0 ? 'no precision' : `precision ${units.join(', ')}`}`
				);
			if (
				'min' in k &&
				'max' in k &&
				k.min !== undefined &&
				k.max !== undefined &&
				typeof k.min === 'number' &&
				Number(k.min) > Number(k.max)
			)
				range('min is above max');
			if (k.kind === 'seq') {
				const tokens = [...String(k.pattern ?? '{0}').matchAll(/\{([^}]*)\}/g)].map((x) =>
					x[0].slice(1, -1)
				);
				if (
					tokens.filter((t) => /^0+$/.test(t)).length !== 1 ||
					tokens.some((t) => !/^(0+|yyyy|yy|mm)$/.test(t))
				)
					at(
						'model/seq',
						'model',
						model,
						`${f}: a seq pattern holds one {0…} counter and only {yyyy} {yy} {mm} besides`
					);
				for (const p of list(k.per))
					if (spec.fields[p] === undefined && m.relationships[`${model}.${p}`] === undefined)
						at('model/seq', 'model', model, `${f}: per '${p}' is not a field`);
				if (k.optional !== true && list(k.per).some((p) => spec.fields[p]?.optional === true))
					at(
						'model/seq',
						'model',
						model,
						`${f}: a seq per an optional field is optional (no draw while it is null)`
					);
				if (
					k.start !== undefined &&
					(k.pattern !== undefined ||
						list(k.per).length !== 1 ||
						Object.values(k.start).some((n) => !Number.isInteger(n) || n < 1))
				)
					at(
						'model/seq',
						'model',
						model,
						`${f}: a seq start is a floor of 1 or more per value of its one per field, without a pattern`
					);
			}
			if (k.kind === 'state') {
				const states = k.states;
				if (!Object.hasOwn(states, String(k.initial)))
					at(
						'model/state',
						'model',
						model,
						`${f}: initial '${String(k.initial)}' is not one of its states (${Object.keys(states).join(', ')})`
					);
				for (const [s, x] of Object.entries(states))
					for (const to of x.to ?? [])
						if (!Object.hasOwn(states, to))
							at(
								'model/state',
								'model',
								model,
								`${f}: '${s}' moves to '${to}', which is not a state`
							);
				for (const [state, rule] of Object.entries(states))
					if (
						rule.stamp !== undefined &&
						(spec.fields[rule.stamp]?.kind !== 'instant' || spec.fields[rule.stamp]?.many === true)
					)
						at(
							'model/state',
							'model',
							model,
							`${f}.${state}: stamp '${rule.stamp}' must name one stored instant field`
						);
				// every state is reachable from `initial` along `to` edges (an unreachable state's edges are dead)
				const seen = new Set([String(k.initial)]);
				for (const s of seen) for (const to of states[s]?.to ?? []) seen.add(to);
				for (const s of Object.keys(states))
					if (!seen.has(s))
						at(
							'model/state',
							'model',
							model,
							`${f}: '${s}' is unreachable from '${String(k.initial)}'`
						);
			}
			// a clock default is a `{ var }` the database evaluates per row (`today`, `now + hours(1)`); any other object would
			// be stored as one fixed value, the build day's
			const d = 'default' in k ? k.default : undefined;
			if (
				(k.kind === 'date' || k.kind === 'instant') &&
				Predicate.isObject(d) &&
				!(
					Object.keys(d).length === 1 &&
					typeof d['var'] === 'string' &&
					clock_default(d['var']) !== undefined
				)
			)
				at(
					'model/default',
					'model',
					model,
					`${f}: a ${k.kind} default is a literal or a clock { var: '${k.kind === 'date' ? 'today' : 'now'}' } (a shift like ' + days(1)'), not ${JSON.stringify(d)}`
				);
			// a calendar day named as one is a `date`: an instant shows a time and shifts a day across zones
			if (k.kind === 'instant' && /_(on|date)$/.test(f))
				at(
					'model/instant-date',
					'model',
					model,
					`${f}: a field named *_on or *_date is a calendar day; declare it { kind: 'date' }`
				);
		}
		// a label is what a person reads for the row: an id or a foreign key would show as a uuid
		const identifier = spec.record_label;
		const parsedLabel = label_paths(identifier);
		if (Result.isFailure(parsedLabel)) at('model/label', 'model', model, parsedLabel.failure);
		for (const l of Result.isSuccess(parsedLabel) ? parsedLabel.success : []) {
			const [field = l, ...tail] = l.split('.');
			const relation = m.relationships[`${model}.${field}`];
			if (relation === undefined) {
				if (
					spec.fields[field] === undefined &&
					spec.computed?.[field] === undefined &&
					field !== 'id'
				)
					at('model/label', 'model', model, `label reads unknown field '${l}'`);
				const kind = spec.fields[field];
				if (tail.length > 0 && kind?.kind === 'ref' && kind.many === true)
					at('model/label', 'model', model, `label '${l}' must follow a to-one relation`);
			} else if (tail.length > 0) {
				const targets = list(relation.to),
					target = targets[0],
					leaf = tail[0];
				if (targets.length !== 1 || target === undefined) {
					at(
						'model/label',
						'model',
						model,
						`label '${l}' must follow a single-target to-one relation`
					);
					continue;
				}
				const own = m.models[target] ?? SYSTEM.models[target];
				if (
					leaf === undefined ||
					(own?.fields[leaf] === undefined && own?.computed?.[leaf] === undefined && leaf !== 'id')
				)
					at('model/label', 'model', model, `label reads unknown field '${l}'`);
				if (
					leaf !== undefined &&
					tail.length > 1 &&
					(m.relationships[`${target}.${leaf}`] ?? SYSTEM.relationships[`${target}.${leaf}`]) !==
						undefined
				)
					at('model/label', 'model', model, `label '${l}' crosses more than one relation`);
			}
			if (l === 'id' || m.relationships[`${model}.${l}`] !== undefined)
				at(
					'model/label',
					'model',
					model,
					`label '${l}' is ${l === 'id' ? 'the row id' : 'a foreign key'}; label with the row's own text fields (a computed field may join them)`
				);
		}
		// a link in search.text searches the linked row's own search text, so the model it links to must declare one
		for (const f of spec.search?.text ?? []) {
			const rel = m.relationships[`${model}.${f}`];
			const silent = list(rel?.to ?? []).find((to) => {
				const target = m.models[to] ?? SYSTEM.models[to];
				return (
					target === undefined ||
					(target.record_label === undefined && !(target.search?.text.length ?? 0))
				);
			});
			if (silent !== undefined)
				at(
					'model/search',
					'model',
					model,
					`search.text '${f}' links to '${silent}', which declares no search.text to match`
				);
		}
		// the search reads each linked row's own search text, and through its links theirs: every link on the way is a
		// layer the model's read declares, read under its policies
		const read = m.exposures[model]?.queries.default;
		const undeclared = (at: string, of: string, seen: readonly string[]): string[] =>
			(m.models[of]?.search?.text ?? []).flatMap((f) => {
				const rel = m.relationships[`${of}.${f}`];
				if (rel === undefined) return [];
				const path = `${at}.${f}`;
				const deeper = list(rel.to).flatMap((to) =>
					seen.includes(to) ? [] : undeclared(path, to, [...seen, to])
				);
				return read?.[path] === undefined ? [path, ...deeper] : deeper;
			});
		if (read !== undefined)
			for (const path of undeclared(model, model, [model]))
				at(
					'model/search',
					'model',
					model,
					`search.text crosses '${path}', a link its read does not declare: add that layer to the read (with the linked model's search fields)`
				);
		// the embedding column's width, stated: a guess would have to match the host's model class, which it cannot know
		const sem = spec.search?.semantic;
		if (
			sem !== undefined &&
			!(Number.isInteger(sem.dim) && Number(sem.dim) >= 1 && Number(sem.dim) <= 2000)
		)
			at(
				'model/range',
				'model',
				model,
				`search.semantic: dim is 1 to 2,000 (the embedding column's width, and the width every probe asks the model for)`
			);
		// a custom index is a hidden vector column with an HNSW index: its width is pgvector's, its rerank page a small multiple
		for (const [index, x] of Object.entries(spec.search?.indexes ?? {})) {
			const range = (message: string) =>
				at('model/range', 'model', model, `search.indexes.${index}: ${message}`);
			if (index === 'semantic')
				range("'semantic' is the platform's meaning search; name the index");
			if (!(Number.isInteger(x.dim) && x.dim >= 1 && x.dim <= 2000)) range('dim is 1 to 2,000');
			if (
				x.candidates !== undefined &&
				!(Number.isInteger(x.candidates) && x.candidates >= 1 && x.candidates <= 16)
			)
				range('candidates is 1 to 16');
			if (x.field !== undefined) {
				const v = spec.fields[x.field];
				if (v?.kind !== 'vector' || v.dim !== x.dim)
					range(`vector '${x.field}' is a vector field of dim ${x.dim}`);
			}
		}
	}
}

/**
 * Layer maps: each model's read and write paths resolve segment by segment (`layer_models`); a layer names
 * fields its model has, a write layer only writable columns and never the FK that ties its rows to the layer above
 * (the engine sets it); `filled` stays within `create`'s fields. A policy grants
 * queries its model declares and filters only their paths, and it grants a write verb only beside the model's own
 * (`erase` only on a model that opts into it).
 */
function layerRules({ m, at }: RuleContext): void {
	const relationships = { ...SYSTEM.relationships, ...m.relationships };
	const modelOf = (name: string) => m.models[name] ?? SYSTEM.models[name];
	const fieldsOf = (model: string): readonly string[] => {
		const spec = modelOf(model);
		return [
			...Object.keys(spec?.fields ?? {}),
			...Object.keys(spec?.computed ?? {}),
			...Object.keys(relationships)
				.filter((k) => k.startsWith(`${model}.`))
				.map((k) => k.slice(model.length + 1)),
			...SYSTEM_COLUMNS
		];
	};
	const writable = (model: string): readonly string[] => {
		const spec = modelOf(model);
		return [
			...Object.entries(spec?.fields ?? {})
				.filter(([, k]) => k.kind !== 'seq' && k.kind !== 'sum' && k.kind !== 'count')
				.map(([f]) => f),
			...Object.keys(relationships)
				.filter((k) => k.startsWith(`${model}.`))
				.map((k) => k.slice(model.length + 1))
		];
	};
	/** The FK on a child layer's model that runs back to the layer above. */
	const backFk = (above: string, rel: string): string | undefined => {
		const entry = Object.entries(relationships).find(([, r]) => {
			return (
				r.inverse === rel && (typeof r.to === 'string' ? r.to === above : r.to.includes(above))
			);
		});
		return entry?.[0].slice(entry[0].indexOf('.') + 1);
	};
	const resolved: { [model: string]: { readonly [path: string]: string } } = {};
	for (const [model, c] of Object.entries(m.exposures)) {
		const { models, errors } = layer_models(model, c, relationships);
		resolved[model] = models;
		for (const e of errors) at('model/layer', 'model', model, e);
		const unknown = (
			where: string,
			path: string,
			names: readonly string[],
			known: readonly string[]
		) => {
			for (const f of names)
				if (!known.includes(f))
					at(
						'model/layer',
						'model',
						model,
						`${where}: '${f}' is no ${where.startsWith('queries.') ? 'field' : 'writable column'} of ${path} (${models[path]})`
					);
		};
		for (const [query, read] of Object.entries(c.queries))
			for (const [path, layer] of Object.entries(read))
				if (models[path] !== undefined && layer.fields !== 'all')
					unknown(`queries.${query}`, path, layer.fields, fieldsOf(models[path]));
		for (const [verb, map] of [
			['create', c.create?.columns],
			['update', c.update?.columns]
		] as const)
			for (const [path, cols] of Object.entries(map ?? {})) {
				const target = models[path];
				if (target === undefined) continue;
				unknown(verb, path, cols, writable(target));
				const dot = path.lastIndexOf('.');
				const fk =
					dot < 0 ? undefined : backFk(models[path.slice(0, dot)] ?? '', path.slice(dot + 1));
				if (fk !== undefined && cols.includes(fk))
					at(
						'model/layer',
						'model',
						model,
						`${verb}: ${path} lists '${fk}', the key the engine sets from its parent row`
					);
			}
		for (const [path, cols] of Object.entries(c.create?.filled ?? {}))
			for (const f of cols)
				if (!(c.create?.columns[path] ?? []).includes(f))
					at(
						'model/layer',
						'model',
						model,
						`create.filled: '${f}' is not among create's fields of ${path}`
					);
	}
	for (const [p, spec] of Object.entries(m.policies))
		for (const [c, g] of Object.entries(spec.grants)) {
			const declared = m.exposures[c] ?? SYSTEM.exposures[c];
			if (declared === undefined) continue;
			const bad = (message: string) => at('access/layer', 'policy', p, `${c}: ${message}`);
			for (const [query, read] of grantedQueries(g)) {
				const layers = queryLayers(m, c, query);
				if (layers === undefined) {
					bad(`grants query '${query}', which ${c} does not declare`);
					continue;
				}
				for (const path of Object.keys(read.scopes ?? {}))
					if (layers[path] === undefined)
						bad(`queries.${query} names '${path}', which that query does not join`);
			}
			if (g.erase !== undefined && declared.erase === undefined)
				bad(
					`an erase grant, but ${c} declares no erase: only a model holding personal data a law may require erasing opts into it`
				);
			for (const verb of ['create', 'update', 'delete'] as const) {
				const arm = g[verb];
				if (arm === undefined) continue;
				if (declared[verb] === undefined) {
					bad(`${/^[aeiou]/.test(verb) ? 'an' : 'a'} ${verb} grant, but ${c} declares no ${verb}`);
					continue;
				}
				if (arm.where !== undefined) {
					const parsed = Effect.runSync(Effect.result(toPred(m, c, arm.where)));
					if (Result.isFailure(parsed))
						at('access/where', 'policy', p, `${c}: ${verb}.where: ${parsed.failure.message}`);
				}
				if (verb === 'delete') continue;
				for (const path of Object.keys(
					typeof g[verb] === 'object' ? (g[verb].columns ?? {}) : {}
				)) {
					const own = declared[verb]?.columns[path];
					if (own === undefined)
						bad(`${verb} names '${path}', which ${c}'s ${verb} does not declare`);
					else
						for (const col of grantColumns(g[verb], path) ?? [])
							if (!own.includes(col))
								bad(`${verb} ${path} admits '${col}', which ${c}'s ${verb} does not declare there`);
				}
			}
		}
}

/**
 * The scopes on `c` whose rows a holder of `policies` may change by `verb`, as the engine takes them (`writeReach`);
 * `undefined`: none of the policies, nor one they extend, grants it.
 */
const writeScopes = (
	m: EngineManifest,
	policies: readonly string[],
	c: string,
	verb: 'update' | 'delete' | 'erase'
): readonly unknown[] | undefined => {
	const held = resolvePolicyExtends(policies, m.policies).map((policy) => ({
		policy,
		grant: m.policies[policy]?.grants[c] ?? {}
	}));
	const writers = held
		.filter(({ grant }) => grant[verb] !== undefined)
		.map(({ policy }) => ({
			policy,
			inherits: resolvePolicyExtends([policy], m.policies).slice(1)
		}));
	if (writers.length === 0) return undefined;
	const reads = held.flatMap(({ policy, grant }) =>
		grantedQueries(grant).map(([query, read]) => ({ policy, query, where: read.scopes?.[c] }))
	);
	return writeReach(reads, writers).map(({ where }) => where);
};

/** The models a holder of `policies` may update, delete or erase but never reach: no policy that grants it reads them. */
const blindWrites = (m: EngineManifest, policies: readonly string[]): readonly string[] => {
	const out: string[] = [];
	const models = resolvePolicyExtends(policies, m.policies).flatMap((p) =>
		Object.keys(m.policies[p]?.grants ?? {})
	);
	for (const model of new Set(models))
		for (const verb of ['update', 'delete', 'erase'] as const)
			if (writeScopes(m, policies, model, verb)?.length === 0)
				out.push(
					`${verb} of ${model} is granted, but no policy that grants it reads ${model}; the write reaches no row`
				);
	return out;
};

const hasNonEmptyWhere = (where: unknown): boolean =>
	Predicate.isObject(where) && Object.keys(where).length > 0;

/** Whether `openQuery` exposes a strictly narrower set of root-model fields than `scopedQuery`. */
const narrowerRootThan = (
	m: EngineManifest,
	model: string,
	openQuery: string,
	scopedQuery: string
): boolean => {
	const openRoot = queryLayers(m, model, openQuery)?.[model];
	const scopedRoot = queryLayers(m, model, scopedQuery)?.[model];
	if (openRoot === undefined || scopedRoot === undefined) return false;
	if (openRoot.fields === 'all') return false;
	if (scopedRoot.fields === 'all') return true;
	return (
		openRoot.fields.length < scopedRoot.fields.length &&
		openRoot.fields.every((f) => scopedRoot.fields.includes(f))
	);
};

/** Whether a lock holds of every row in `stateValue`: no row in that state is outside its `where`. */
const lockHoldsInState = (lockWhere: unknown, stateName: string, stateValue: string): boolean =>
	!hasNonEmptyWhere(lockWhere) ||
	predicatesDisjoint({ [stateName]: { eq: stateValue } }, { not: lockWhere });

/**
 * A grant that cannot work: undeclared moves, disjoint write/read scopes, unreachable moves, locked write fields,
 * unsatisfiable create predicates, mixed query scopes, and missing required fields on root or owned child creates.
 */
function grantRules({ m, at }: RuleContext): void {
	const relationships = { ...SYSTEM.relationships, ...m.relationships };
	const backFk = (above: string, rel: string): string | undefined => {
		const entry = Object.entries(relationships).find(
			([, r]) =>
				r.inverse === rel && (typeof r.to === 'string' ? r.to === above : r.to.includes(above))
		);
		return entry?.[0].slice(entry[0].indexOf('.') + 1);
	};
	for (const [p, spec] of Object.entries(m.policies))
		for (const [c, g] of Object.entries(spec.grants)) {
			const declared = m.exposures[c] ?? SYSTEM.exposures[c];
			if (declared === undefined) continue;
			const modelSpec = m.models[c] ?? SYSTEM.models[c];
			const moves = g.update?.moves;
			const state = stateField(m, c);
			if (moves !== undefined && moves !== 'all')
				for (const [field, edges] of Object.entries(moves)) {
					if (state?.name !== field) {
						at(
							'access/move',
							'policy',
							p,
							`${c}: moves names '${field}', which is not ${c}'s state field`
						);
						continue;
					}
					for (const edge of edges) {
						const [from = '', to = ''] = edge.split('->');
						if (!(state.spec.states[from]?.to ?? []).includes(to)) {
							at(
								'access/move',
								'policy',
								p,
								`${c}: moves.${field} lists '${edge}', which ${c} does not declare`
							);
							continue;
						}
						if (
							hasNonEmptyWhere(g.update?.where) &&
							predicatesDisjoint({ [field]: { eq: from } }, g.update?.where)
						) {
							at(
								'access/unreachable-move',
								'policy',
								p,
								`${c}: update.moves '${edge}' starts from '${from}', which update.where excludes`
							);
						}
					}
				}
			const effectivePolicies = resolvePolicyExtends([p], m.policies);
			const queries = [
				...grantedQueries(g),
				...effectivePolicies
					.filter((parent) => parent !== p)
					.flatMap((parent) => {
						const parentGrant = m.policies[parent]?.grants[c];
						return parentGrant !== undefined ? grantedQueries(parentGrant) : [];
					})
			];
			if (
				(g.update !== undefined || g.delete !== undefined || g.erase !== undefined) &&
				queries.length === 0
			)
				at(
					'access/blind-write-policy',
					'policy',
					p,
					`${c}: grants update/delete/erase without any query of ${c}; add queries so the write can reach rows`
				);

			// access/disjoint-write-scope: every scope the write reaches is statically disjoint from update.where / delete.where
			for (const verb of ['update', 'delete'] as const) {
				const writeWhere = g[verb]?.where;
				if (!hasNonEmptyWhere(writeWhere)) continue;
				const scopes = writeScopes(m, [p], c, verb) ?? [];
				if (
					scopes.length > 0 &&
					scopes.every((scope) => hasNonEmptyWhere(scope) && predicatesDisjoint(scope, writeWhere))
				)
					at(
						'access/disjoint-write-scope',
						'policy',
						p,
						`${c}: ${verb}.where is statically disjoint from every query scope this ${verb} reaches on ${c} ('default', its own or extended; its other queries only where it has no 'default')`
					);
			}

			// access/mixed-query-scope: a policy restricts default or an actor-scoped query while another unscoped
			// query on the same model is not strictly narrower on root fields (never fires when `default` itself is unscoped).
			if (queries.length > 1) {
				const defaultUnscoped = queries.some(
					([name, read]) => name === 'default' && !hasNonEmptyWhere(read.scopes?.[c])
				);
				if (!defaultUnscoped) {
					const scoped = queries.filter(
						([name, read]) =>
							hasNonEmptyWhere(read.scopes?.[c]) &&
							(name === 'default' || namesActor(read.scopes?.[c]))
					);
					const unscoped = queries.filter(([, read]) => !hasNonEmptyWhere(read.scopes?.[c]));
					if (scoped.length > 0 && unscoped.length > 0) {
						for (const [openName] of unscoped) {
							const narrower = scoped.every(([scopedName]) =>
								narrowerRootThan(m, c, openName, scopedName)
							);
							if (!narrower) {
								at(
									'access/mixed-query-scope',
									'policy',
									p,
									`${c}: unscoped query '${openName}' is not strictly narrower than scoped query (${scoped.map(([n]) => `'${n}'`).join(', ')})`
								);
							}
						}
					}
				}
			}

			// access/locked-write-field: update.fields are locked in every state permitted by update.where
			if (g.update !== undefined && modelSpec?.locks !== undefined && state !== undefined) {
				const locks = Object.values(modelSpec.locks);
				const updateCols = grantColumns(g.update, c) ?? declared.update?.columns[c] ?? [];
				const nonStateCols = updateCols.filter((col) => col !== state.name);
				if (locks.length > 0 && nonStateCols.length > 0) {
					const allStates = Object.keys(state.spec.states);
					const permitted = hasNonEmptyWhere(g.update.where)
						? allStates.filter(
								(s) => !predicatesDisjoint({ [state.name]: { eq: s } }, g.update?.where)
							)
						: allStates;
					if (
						permitted.length > 0 &&
						permitted.every((s) =>
							locks.some(
								(lock) =>
									lockHoldsInState(lock.where, state.name, s) &&
									nonStateCols.every((col) => !(lock.except ?? []).includes(col))
							)
						)
					) {
						at(
							'access/locked-write-field',
							'policy',
							p,
							`${c}: update admits fields (${nonStateCols.join(', ')}) that model locks forbid in every state permitted by update.where`
						);
					}
				}
			}

			// access/unsatisfiable-create: create.where rejects initial state or non-writable field defaults without filled
			if (g.create !== undefined && hasNonEmptyWhere(g.create.where) && modelSpec !== undefined) {
				if (
					state !== undefined &&
					predicatesDisjoint({ [state.name]: { eq: state.spec.initial } }, g.create.where)
				) {
					at(
						'access/unsatisfiable-create',
						'policy',
						p,
						`${c}: create.where forbids initial state '${state.spec.initial}' of '${state.name}'`
					);
				}
				const effectiveCreateCols = new Set(
					grantColumns(g.create, c) ?? declared.create?.columns[c] ?? []
				);
				const filledCols = new Set(declared.create?.filled?.[c] ?? []);
				for (const [f, field] of Object.entries(modelSpec.fields)) {
					if (
						effectiveCreateCols.has(f) ||
						filledCols.has(f) ||
						field.kind === 'state' ||
						field.kind === 'seq' ||
						field.kind === 'sum' ||
						field.kind === 'count'
					)
						continue;
					const defVal = 'default' in field ? field.default : undefined;
					if (
						typeof defVal === 'string' ||
						typeof defVal === 'number' ||
						typeof defVal === 'boolean'
					) {
						if (predicatesDisjoint({ [f]: { eq: defVal } }, g.create.where)) {
							at(
								'access/unsatisfiable-create',
								'policy',
								p,
								`${c}: create.where contradicts non-writable field '${f}' default (${JSON.stringify(defVal)}) without create.filled`
							);
						}
					} else if (defVal === undefined && field.optional === true) {
						if (predicatesDisjoint({ [f]: { is_null: true } }, g.create.where)) {
							at(
								'access/unsatisfiable-create',
								'policy',
								p,
								`${c}: create.where forbids null on non-writable optional field '${f}' without default or create.filled`
							);
						}
					}
				}
			}

			// access/create-required (root) and access/child-create-required (owned child write layers)
			if (g.create?.columns !== undefined) {
				const resolved = layer_models(c, declared, relationships).models;
				for (const [layerPath, admitted] of Object.entries(g.create.columns)) {
					const layerModel = resolved[layerPath];
					if (layerModel === undefined) continue;
					const isRoot = layerPath === c;
					const dot = layerPath.lastIndexOf('.');
					const fk = isRoot
						? undefined
						: backFk(resolved[layerPath.slice(0, dot)] ?? '', layerPath.slice(dot + 1));
					const filled = declared.create?.filled?.[layerPath] ?? [];
					for (const col of declared.create?.columns[layerPath] ?? []) {
						if (col === fk || admitted.includes(col) || filled.includes(col)) continue;
						const field = (m.models[layerModel] ?? SYSTEM.models[layerModel])?.fields[col];
						const rel = relationships[`${layerModel}.${col}`];
						const required =
							rel !== undefined
								? rel.optional !== true && rel.default === undefined
								: field !== undefined &&
									field.kind !== 'state' &&
									field.optional !== true &&
									field.default === undefined;
						if (required)
							at(
								isRoot ? 'access/create-required' : 'access/child-create-required',
								'policy',
								p,
								`${layerPath}: create leaves out '${col}', which ${layerModel} requires; every create would be refused`
							);
					}
				}
			}
		}
	for (const [name, a] of Object.entries(m.automations))
		for (const message of blindWrites(m, a.policies))
			at('access/blind-write', 'automation', name, message);
}

/** A rate admits at least one request per window. */
const validRate = (rate: string): boolean => {
	const parsed = Result.try(() => {
		const r = parse_rate(rate);
		return Number.isInteger(r.limit) && r.limit > 0 && r.windowMs > 0;
	});
	return Result.isSuccess(parsed) && parsed.success;
};

/** Whether a grant tree holds a `{ var: 'actor.…' }` operand other than `except` at any depth. */
const namesActor = (v: unknown, except?: string): boolean =>
	Predicate.isObject(v) &&
	((typeof v['var'] === 'string' && v['var'].startsWith('actor.') && v['var'] !== except) ||
		Object.values(v).some((x) => namesActor(x, except)));

function automationRules({ m, bodies, at }: RuleContext): void {
	const relationships = { ...SYSTEM.relationships, ...m.relationships };
	for (const [name, a] of Object.entries(m.automations)) {
		// a run holds exactly its declared policies: at least one, each declared
		const policies: readonly unknown[] = Array.isArray(a.policies) ? a.policies : [];
		if (policies.length === 0)
			at(
				'automation/policies',
				'automation',
				name,
				'policies: name at least one policy the run holds'
			);
		for (const p of policies)
			if (typeof p !== 'string' || m.policies[p] === undefined)
				at(
					'automation/policies',
					'automation',
					name,
					`policies: there is no policy '${String(p)}'`
				);
		// a run holds its policies and what they extend
		const held = resolvePolicyExtends(
			policies.filter((p): p is string => typeof p === 'string'),
			m.policies
		);
		for (const p of held)
			if (namesActor(m.policies[p]?.grants))
				at(
					'check/actor-scoped-automation',
					'automation',
					name,
					`policies: '${p}' scopes by actor.*; an automation runs as the system identity; actor.* matches nothing`
				);
		for (const [field, kind] of Object.entries(a.input ?? {})) {
			if (a.on?.length && !kind.optional && (kind.kind === 'rows' || kind.default === undefined))
				at(
					'automation/input',
					'automation',
					name,
					`input.${field} needs a default or optional: true for automatic starts`
				);
			if (kind.kind !== 'rows') continue;
			const model = m.exposures[kind.of] ?? SYSTEM.exposures[kind.of];
			if (kind.of === 'sys_run' || model === undefined)
				at(
					'automation/rows',
					'automation',
					name,
					`input.${field}: '${kind.of}' is no readable model`
				);
			else if (
				!held.some(
					(policy) => m.policies[policy]?.grants[kind.of]?.queries?.['default'] !== undefined
				)
			)
				at(
					'automation/rows',
					'automation',
					name,
					`input.${field}: the automation's policies must grant ${kind.of}'s default query`
				);
		}
		if (!bodies.automations.includes(name))
			at(
				'automation/no-body',
				'automation',
				name,
				'declare its run body inline: automation({ …, run: function* (input, ctx) { … } })'
			);
		const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
		const hasRelOrActorInWhere = (model: string, pred: unknown): string | undefined => {
			if (!Predicate.isObject(pred)) return undefined;
			const spec = m.models[model] ?? SYSTEM.models[model];
			for (const [k, v] of Object.entries(pred)) {
				if (k === 'and' || k === 'or') {
					if (Array.isArray(v)) {
						for (const item of v) {
							const bad = hasRelOrActorInWhere(model, item);
							if (bad !== undefined) return bad;
						}
					}
					continue;
				}
				if (k === 'not') {
					const bad = hasRelOrActorInWhere(model, v);
					if (bad !== undefined) return bad;
					continue;
				}
				if (k === 'var' && typeof v === 'string') {
					return `where cannot reference variable '${v}'; only static local stored fields are allowed`;
				}
				if (Predicate.isObject(v) && typeof v['var'] === 'string') {
					return `where cannot reference variable '${v['var']}'; only static local stored fields are allowed`;
				}
				if (
					spec !== undefined &&
					spec.fields[k] === undefined &&
					spec.computed?.[k] === undefined &&
					relationships[`${model}.${k}`] === undefined &&
					!SYSTEM_COLUMNS.includes(k)
				) {
					return `where names '${k}', which is not a local stored field of '${model}'`;
				}
				if (Predicate.isObject(v)) {
					for (const subVal of Object.values(v)) {
						if (Predicate.isObject(subVal) && typeof subVal['var'] === 'string') {
							return `where cannot reference variable '${subVal['var']}'; only static local stored fields are allowed`;
						}
					}
				}
			}
			return undefined;
		};
		let hasWriteTrigger = false;
		for (const on of a.on ?? []) {
			if ('cron' in on) {
				if (on.zone === undefined) {
					const parsed = parse_cron(on.cron, m.workspace.tz);
					if (Result.isFailure(parsed))
						at('automation/cron', 'automation', name, `'${on.cron}': ${parsed.failure.message}`);
				} else if (typeof on.zone === 'string') {
					if (!is_zone(on.zone))
						at(
							'automation/cron',
							'automation',
							name,
							`cron zone '${on.zone}' is not a valid IANA time zone`
						);
					else {
						const parsed = parse_cron(on.cron, on.zone);
						if (Result.isFailure(parsed))
							at('automation/cron', 'automation', name, `'${on.cron}': ${parsed.failure.message}`);
					}
				} else {
					const target = m.models[on.zone.model] ?? SYSTEM.models[on.zone.model];
					const field = target?.fields[on.zone.field];
					if (target === undefined)
						at(
							'automation/cron',
							'automation',
							name,
							`cron zone model '${on.zone.model}' does not exist`
						);
					else if (field === undefined || field.kind !== 'text' || field.format !== 'zone')
						at(
							'automation/cron',
							'automation',
							name,
							`cron zone '${on.zone.model}.${on.zone.field}' must be a text field with format: 'zone'`
						);
					const parsed = parse_cron(on.cron, m.workspace.tz);
					if (Result.isFailure(parsed))
						at('automation/cron', 'automation', name, `'${on.cron}': ${parsed.failure.message}`);
				}
				if (on.rest !== undefined) {
					const secs = duration_seconds(on.rest, true);
					if (secs === undefined || secs <= 0)
						at(
							'automation/cron',
							'automation',
							name,
							`cron rest '${on.rest}' must be a positive duration`
						);
				}
				continue;
			}
			if ('at' in on) {
				const modelSpec = m.models[on.model] ?? SYSTEM.models[on.model];
				if (modelSpec === undefined) {
					at('automation/time', 'automation', name, `on: there is no model '${on.model}'`);
					continue;
				}
				const resolved = resolveAtField(m, on.model, on.at);
				if (resolved === undefined) {
					at(
						'automation/time',
						'automation',
						name,
						`on.at: '${on.model}.${on.at}' must be a date, instant, or period bound (.from/.to/.start/.end)`
					);
					continue;
				}
				const isDate =
					resolved.atKind === 'date' ||
					resolved.atKind === 'date_from' ||
					resolved.atKind === 'date_to';
				const rawOffsets: readonly string[] =
					on.offset === undefined ? [] : typeof on.offset === 'string' ? [on.offset] : on.offset;
				for (const raw of rawOffsets) {
					if (raw !== '0' && parseOffset(raw, isDate) === undefined) {
						at(
							'automation/time',
							'automation',
							name,
							`on.offset '${raw}' is not valid for ${isDate ? 'date (d/w/mo/y)' : 'instant (s/min/h/d)'} field '${on.model}.${on.at}'`
						);
					}
				}
				if (!isDate) {
					if (on.time !== undefined)
						at(
							'automation/time',
							'automation',
							name,
							`on.time is only allowed on date triggers, not instant '${on.model}.${on.at}'`
						);
					if (on.zone !== undefined)
						at(
							'automation/time',
							'automation',
							name,
							`on.zone is only allowed on date triggers, not instant '${on.model}.${on.at}'`
						);
					if (on.every !== undefined)
						at(
							'automation/time',
							'automation',
							name,
							`on.every is only allowed on date triggers, not instant '${on.model}.${on.at}'`
						);
				} else {
					if (on.time !== undefined && !TIME_RE.test(on.time))
						at(
							'automation/time',
							'automation',
							name,
							`on.time '${on.time}' must be HH:MM (00:00..23:59)`
						);
					if (on.zone !== undefined && resolveZoneSpec(m, on.model, on.zone) === undefined)
						at(
							'automation/time',
							'automation',
							name,
							`on.zone '${on.zone}' must be an IANA zone or a path (<=2 refs) to a format:'zone' field`
						);
					if (on.every !== undefined && parsePeriod(on.every) === undefined)
						at(
							'automation/time',
							'automation',
							name,
							`on.every '${on.every}' must be 1..999 d|w|mo|y`
						);
				}
				if (on.grain !== undefined && parseGrainSeconds(on.grain) === undefined)
					at(
						'automation/time',
						'automation',
						name,
						`on.grain '${on.grain}' must be 1..999 s|min|h`
					);
				if (on.where !== undefined) {
					const localErr = hasRelOrActorInWhere(on.model, on.where);
					if (localErr !== undefined) at('automation/time', 'automation', name, localErr);
					else {
						const parsed = Effect.runSync(Effect.result(toPred(m, on.model, on.where)));
						if (Result.isFailure(parsed))
							at('automation/time', 'automation', name, `on.where: ${parsed.failure.message}`);
					}
				}
				continue;
			}
			// Write trigger
			hasWriteTrigger = true;
			const modelSpec = m.models[on.model] ?? SYSTEM.models[on.model];
			if (modelSpec === undefined) {
				at('automation/write', 'automation', name, `on: there is no model '${on.model}'`);
				continue;
			}
			if (on.changed !== undefined) {
				for (const f of on.changed) {
					if (modelSpec.fields[f] === undefined && relationships[`${on.model}.${f}`] === undefined)
						at(
							'automation/write',
							'automation',
							name,
							`on.changed: '${f}' is not a field of '${on.model}'`
						);
				}
			}
			if (on.enters === true && on.where === undefined)
				at('automation/write', 'automation', name, `on.enters requires on.where`);
			if (on.where !== undefined) {
				const localErr = hasRelOrActorInWhere(on.model, on.where);
				if (localErr !== undefined) at('automation/write', 'automation', name, localErr);
				else {
					const parsed = Effect.runSync(Effect.result(toPred(m, on.model, on.where)));
					if (Result.isFailure(parsed))
						at('automation/write', 'automation', name, `on.where: ${parsed.failure.message}`);
				}
			}
		}
		if (a.mode !== 'call' && a.batch !== undefined) {
			const seconds = duration_seconds(a.batch, true);
			if (seconds === undefined || seconds < 0)
				at(
					'automation/write',
					'automation',
					name,
					`batch: '${a.batch}' must be a non-negative duration`
				);
			if (!hasWriteTrigger)
				at(
					'automation/write',
					'automation',
					name,
					`batch: requires at least one write trigger in on`
				);
		}
	}
}

function policyRules({ m, at }: RuleContext): void {
	const VALID_AUDIENCES = new Set(['member', 'external', 'visitor', 'kiosk', 'system']);
	const publicOf = new Map<string, string[]>(); // policy → apps naming it in audience.public
	for (const [app, spec] of Object.entries(m.apps)) {
		const aud = spec.audience;
		if (Predicate.isObject(aud) && Array.isArray(aud.public))
			for (const p of aud.public) publicOf.set(p, [...(publicOf.get(p) ?? []), app]);
	}
	for (const [p, spec] of Object.entries(m.policies)) {
		if (p === 'admin' || p.startsWith('$'))
			at(
				'access/policy-reserved',
				'policy',
				p,
				`policy name '${p}' is reserved ('admin' and '$*' cannot be declared as policies)`
			);
		if (!VALID_AUDIENCES.has(spec.audience))
			at(
				'access/policy-audience',
				'policy',
				p,
				`audience must be one of 'member', 'external', 'visitor', 'kiosk', or 'system'`
			);
		if (spec.tools !== undefined && spec.audience !== 'member' && spec.audience !== 'system')
			at(
				'access/policy-tools',
				'policy',
				p,
				`tools is only allowed on 'member' or 'system' policies (not '${spec.audience}')`
			);
		for (const parent of spec.extends ?? []) {
			const parentSpec = m.policies[parent];
			if (parentSpec === undefined)
				at('access/policy-extends', 'policy', p, `extends names unknown policy '${parent}'`);
			else if (
				parentSpec.audience !== spec.audience &&
				!(spec.audience === 'system' && parentSpec.audience === 'member')
			)
				at(
					'access/policy-extends',
					'policy',
					p,
					`extends '${parent}' has audience '${parentSpec.audience}', expected '${spec.audience}'`
				);
		}
		// Cycle check on extends DAG
		const seen = new Set<string>([p]);
		const stack = [...(spec.extends ?? [])];
		while (stack.length > 0) {
			const cur = stack.pop();
			if (cur === undefined) continue;
			if (cur === p) {
				at('access/policy-extends', 'policy', p, `cyclic extends graph involving '${p}'`);
				break;
			}
			if (seen.has(cur)) continue;
			seen.add(cur);
			for (const next of m.policies[cur]?.extends ?? []) stack.push(next);
		}
		for (const [key, v] of Object.entries(m.workspace.limits?.[p] ?? {})) {
			// a rate admits at least one request per window
			for (const x of list(v)) {
				const rate = String(Predicate.isObject(x) ? x.rate : x);
				if (!validRate(rate))
					at(
						'access/limit',
						'policy',
						p,
						`limit '${key}': '${rate}' is not a positive count per window`
					);
			}
			if (list(v).some((x) => Predicate.isObject(x) && x.per === 'ip') && !publicOf.has(p))
				at(
					'access/ip-limit',
					'policy',
					p,
					`limit '${key}' counts per ip, which only a policy an app names in audience.public may do`
				);
		}
	}
	// Surface-owned app admission checks
	for (const [appName, appSpec] of Object.entries(m.apps)) {
		if (appSpec.shell === 'kiosk') {
			for (const launcher of appSpec.launchers ?? []) {
				const ls = m.policies[launcher];
				if (ls === undefined)
					at('kiosk/launcher', 'app', appName, `launchers names unknown policy '${launcher}'`);
				else if (ls.audience !== 'member')
					at(
						'kiosk/launcher',
						'app',
						appName,
						`launchers policy '${launcher}' must have audience 'member' (got '${ls.audience}')`
					);
			}
			continue;
		}
		const aud = appSpec.audience;
		const admitted = new Set<string>();
		if (Predicate.isObject(aud) && Array.isArray(aud.public)) {
			for (const p of aud.public) {
				admitted.add(p);
				const ps = m.policies[p];
				if (ps !== undefined && ps.audience !== 'visitor')
					at(
						'app/public-policy',
						'app',
						appName,
						`audience.public policy '${p}' must have audience 'visitor' (got '${ps.audience}')`
					);
			}
			if (Array.isArray(aud.external)) {
				for (const p of aud.external) {
					admitted.add(p);
					const ps = m.policies[p];
					if (ps === undefined)
						at('app/policy', 'app', appName, `audience.external names unknown policy '${p}'`);
					else if (ps.audience !== 'external')
						at(
							'app/policy',
							'app',
							appName,
							`audience.external policy '${p}' must have audience 'external' (got '${ps.audience}')`
						);
				}
			}
		} else {
			const expectedAudience = aud === 'external' ? 'external' : 'member';
			if (appSpec.policies === undefined) {
				at(
					'app/policy',
					'app',
					appName,
					`app '${appName}' must declare policies ('admin' or a non-empty list of '${expectedAudience}' policies)`
				);
			} else if (appSpec.policies !== 'admin') {
				if (appSpec.policies.length === 0)
					at('app/policy', 'app', appName, `app '${appName}' policies list must not be empty`);
				for (const p of appSpec.policies) {
					admitted.add(p);
					const ps = m.policies[p];
					if (ps === undefined)
						at('app/policy', 'app', appName, `policies names unknown policy '${p}'`);
					else if (ps.audience !== expectedAudience)
						at(
							'app/policy',
							'app',
							appName,
							`policy '${p}' has audience '${ps.audience}', expected '${expectedAudience}'`
						);
				}
			}
		}
		for (const [pageName, pageSpec] of Object.entries(appSpec.pages)) {
			if (pageSpec.policies === undefined || pageSpec.policies === 'admin') continue;
			if (pageSpec.policies.length === 0)
				at('app/page-policy', 'app', appName, `page '${pageName}' policies list must not be empty`);
			for (const p of pageSpec.policies) {
				if (m.policies[p] === undefined)
					at('app/page-policy', 'app', appName, `page '${pageName}' names unknown policy '${p}'`);
				else if (appSpec.policies !== 'admin' && !admitted.has(p))
					at(
						'app/page-policy',
						'app',
						appName,
						`page '${pageName}' policy '${p}' must be a subset of the app's admitted policies`
					);
			}
		}
	}
	// Surface-owned automation policy & starter checks
	for (const [autoName, autoSpec] of Object.entries(m.automations)) {
		for (const p of autoSpec.policies) {
			const ps = m.policies[p];
			if (ps !== undefined && ps.audience !== 'system')
				at(
					'access/automation-policy',
					'automation',
					autoName,
					`policies entry '${p}' must have audience 'system' (got '${ps.audience}')`
				);
		}
		for (const starter of autoSpec.starters ?? []) {
			const ps = m.policies[starter];
			if (ps === undefined) {
				at(
					'access/automation',
					'automation',
					autoName,
					`starters names unknown policy '${starter}'`
				);
				continue;
			}
			if (ps.audience === 'system')
				at(
					'access/automation',
					'automation',
					autoName,
					`starters cannot include system policy '${starter}' (system automations use ctx.schedule)`
				);
			else if (ps.audience === 'visitor' && autoSpec.mode !== 'call')
				at(
					'access/automation',
					'automation',
					autoName,
					`visitor policy '${starter}' may only start mode: 'call' automations`
				);
		}
	}
	// Surface-owned remote read sync starters
	for (const [modelName, exp] of Object.entries(m.exposures)) {
		for (const [syncName, syncSpec] of Object.entries(exp.syncs ?? {})) {
			if (syncSpec.starters === undefined) continue;
			if (syncSpec.with === 'file' || syncSpec.read !== true)
				at(
					'access/sync',
					'sync',
					`${modelName}.${syncName}`,
					`starters is only allowed on remote read syncs`
				);
			for (const p of syncSpec.starters) {
				const ps = m.policies[p];
				if (ps === undefined)
					at(
						'access/sync',
						'sync',
						`${modelName}.${syncName}`,
						`starters names unknown policy '${p}'`
					);
				else if (ps.audience !== 'member')
					at(
						'access/sync',
						'sync',
						`${modelName}.${syncName}`,
						`sync starter '${p}' must have audience 'member' (got '${ps.audience}')`
					);
			}
		}
	}
	// Personal integration policies & workspace personal_connections
	for (const [intName, intSpec] of Object.entries(m.integrations)) {
		for (const p of intSpec.policies ?? []) {
			const ps = m.policies[p];
			if (ps === undefined)
				at(
					'access/personal-connection',
					'integration_definition',
					intName,
					`policies names unknown policy '${p}'`
				);
			else if (ps.audience !== 'member')
				at(
					'access/personal-connection',
					'integration_definition',
					intName,
					`personal integration policy '${p}' must have audience 'member'`
				);
		}
	}
	for (const entry of m.workspace.personal_connections ?? []) {
		const def = definition(m, entry.type);
		if (def === undefined || !allows_personal(def))
			at(
				'access/personal-connection',
				'workspace',
				'',
				`'${entry.type}' is not a personal integration`
			);
		for (const p of entry.policies) {
			const ps = m.policies[p];
			if (ps === undefined)
				at(
					'access/personal-connection',
					'workspace',
					'',
					`personal_connections '${entry.type}' names unknown policy '${p}'`
				);
			else if (ps.audience !== 'member')
				at(
					'access/personal-connection',
					'workspace',
					'',
					`personal_connections '${entry.type}' policy '${p}' must have audience 'member'`
				);
		}
	}
	for (const p of m.workspace.signup?.policies ?? []) {
		const ps = m.policies[p];
		if (ps !== undefined && ps.audience !== 'external')
			at(
				'access/signup',
				'workspace',
				'',
				`signup policy '${p}' must have audience 'external' (got '${ps.audience}')`
			);
	}
	for (const p of Object.keys(m.workspace.limits ?? {}))
		if (m.policies[p] === undefined)
			at('access/limit', 'workspace', '', `limits names '${p}', which is not a policy`);
	const seenConnections = new Set<string>();
	for (const entry of m.workspace.connections ?? []) {
		const def = definition(m, entry.type);
		if (def === undefined || !allows_workspace(def))
			at(
				'access/workspace-connection',
				'workspace',
				'',
				`'${entry.type}' is not a workspace integration (a personal one belongs in workspace.personal_connections)`
			);
		if (seenConnections.has(entry.type))
			at(
				'access/workspace-connection',
				'workspace',
				'',
				`connection '${entry.type}' is declared more than once`
			);
		seenConnections.add(entry.type);
		if (entry.title.trim() === '')
			at(
				'access/workspace-connection',
				'workspace',
				'',
				`connection '${entry.type}' must declare a non-empty title`
			);
		if (entry.description.trim() === '')
			at(
				'access/workspace-connection',
				'workspace',
				'',
				`connection '${entry.type}' must declare a non-empty description`
			);
	}
}

function visitorRules({ m, at }: RuleContext): void {
	for (const [app, spec] of Object.entries(m.apps)) {
		if (spec.shell === 'kiosk') continue;
		const aud = spec.audience;
		const publicPolicies: unknown = typeof aud === 'object' ? aud.public : undefined;
		if (!strings(publicPolicies)) continue;
		for (const p of publicPolicies)
			if (m.policies[p] === undefined)
				at('app/public-policy', 'app', app, `audience.public: there is no policy '${p}'`);
		const policies = publicPolicies.flatMap((p) =>
			m.policies[p] === undefined ? [] : [[p, m.policies[p]] as const]
		);
		visitorShape(m, policies, {
			bad: (p, message) =>
				at('access/visitor-grant', 'policy', p, `public in app '${app}': ${message}`),
			ref: (p, message) => at('access/visitor-ref', 'policy', p, message),
			title: 'visitor',
			forbidden: 'visitor policy',
			creates: 'a public policy of the app',
			missing: (c, col, to) =>
				`${c}.${col}: no public policy of app '${app}' reads ${to}, so every submission would be refused`
		});
	}
}

function kioskRules({ m, bodies, at }: RuleContext): void {
	for (const [kiosk, s] of Object.entries(m.apps)) {
		if (s.shell !== 'kiosk') continue;
		const isPublic = typeof s.audience === 'object';
		const declared = isPublic ? s.audience.public : s.policies;
		const policies = strings(declared) ? declared : [];
		if (policies.length === 0)
			at('kiosk/policy', 'app', kiosk, 'a kiosk declares the policies it runs under');
		for (const p of policies)
			if (m.policies[p] === undefined)
				at('kiosk/policy', 'app', kiosk, `policies: there is no policy '${p}'`);
		if (Object.keys(s.pages ?? {}).length === 0)
			at('kiosk/pages', 'app', kiosk, 'a kiosk has at least one page');
		for (const [page, { policies }] of Object.entries(s.pages))
			if (policies !== undefined)
				at(
					'kiosk/page-policy',
					'app',
					kiosk,
					`page '${page}' declares policies; a kiosk's pages open to the kiosk's own policies`
				);
		// A kiosk's authority is fixed and always on: its policies admit no open-ended grant. Every query it reads
		// lists its fields (a narrow one; its history shows the same), every create and update lists its
		// fields, and nothing deletes.
		for (const p of policies) {
			const held = m.policies[p];
			if (held === undefined) continue;
			const narrow = (message: string) =>
				at('access/kiosk-grant', 'policy', p, `kiosk '${kiosk}': ${message}`);
			for (const [c, g] of Object.entries(held.grants)) {
				if (c.startsWith('sys_')) continue;
				for (const [query] of grantedQueries(g))
					if (queryFields(m, c, query) === undefined)
						narrow(
							`${c}: query '${query}' reads every field; a kiosk reads one that lists its fields`
						);
				for (const op of ['create', 'update'] as const)
					if (g[op] !== undefined && (grantColumns(g[op], c)?.length ?? 0) === 0)
						narrow(`${c}.${op} lists its fields explicitly; a kiosk takes no open grant`);
				if (g.delete !== undefined) narrow(`${c}: a kiosk never deletes`);
			}
		}
		// Kiosk policy audience check: public kiosks take 'visitor', member/device kiosks take 'kiosk' (or 'external' on external kiosks)
		if (!isPublic) {
			const allowedAudiences = s.audience === 'external' ? ['external'] : ['kiosk', 'member'];
			for (const p of policies) {
				const ps = m.policies[p];
				if (ps !== undefined && !allowedAudiences.includes(ps.audience))
					at(
						'access/kiosk-grant',
						'policy',
						p,
						`kiosk '${kiosk}': policy '${p}' has audience '${ps.audience}', expected ${allowedAudiences.join(' or ')}`
					);
			}
		}
		// A public kiosk is open with no requestor policy, so its assigned policies run
		// envoy-style inside — they hold the same visitor shape as a public app's policies.
		if (isPublic) {
			const held = policies.flatMap((p: string) =>
				m.policies[p] === undefined ? [] : [[p, m.policies[p]] as const]
			);
			visitorShape(m, held, {
				bad: (p, message) =>
					at('access/kiosk-grant', 'policy', p, `kiosk '${kiosk}' (public audience): ${message}`),
				ref: (p, message) => at('access/kiosk-ref', 'policy', p, message),
				title: 'public kiosk',
				forbidden: 'public kiosk policy',
				creates: 'a policy of the kiosk',
				missing: (c, col, to) =>
					`${c}.${col}: no policy of kiosk '${kiosk}' reads ${to}, so every submission would be refused`
			});
		}
	}
}

type IntegrationSpec = EngineManifest['integrations'][string];
/** A definition by name: the workspace's, or one of fuselage's conversation definitions. */
const definition = (m: EngineManifest, name: string): IntegrationSpec | undefined =>
	m.integrations[name] ?? SYSTEM.integrations[name];
const conversational = (d: IntegrationSpec | undefined): boolean =>
	d !== undefined && driver_of(d).conversation !== undefined;
/**
 * A declared driver's contract holds together and keeps one meaning per name across definitions (fuselage's included); a
 * webhook handler holds declared policies that do not scope by `actor.*`.
 */
function integrationRules({ m, at }: RuleContext): void {
	const declared = new Map<string, Set<string>>();
	for (const d of Object.values({ ...SYSTEM.integrations, ...m.integrations }))
		if (typeof d.driver !== 'string')
			declared.set(
				d.driver.name,
				(declared.get(d.driver.name) ?? new Set()).add(canonical(driver_of(d)))
			);
	for (const [name, d] of Object.entries(m.integrations)) {
		const bad = (code: string, message: string) =>
			at(`integration/${code}`, 'integration_definition', name, message);
		if (d.scope === 'personal' && driver_of(d).personal !== true)
			bad('scope', "scope: 'personal' requires a driver that supports personal accounts");
		if (typeof d.driver !== 'string') {
			const { name: driver, ...contract } = d.driver;
			if (Object.hasOwn(DRIVERS, driver))
				bad(
					'driver',
					`driver: '${driver}' is one of Fuselage's kinds; name it as a string or declare another name`
				);
			else if ((declared.get(driver)?.size ?? 0) > 1)
				bad(
					'driver',
					`driver: '${driver}' is declared with another contract elsewhere; one name, one contract`
				);
			if ((contract.conversation !== undefined) !== (contract.read === 'deliveries'))
				bad('driver', "driver: a conversation is read as 'deliveries', and only a conversation is");
			if ((contract.items !== undefined) !== (contract.read === 'items'))
				bad('driver', "driver: pushed items are read as 'items', and only they are");
			if (contract.credential === true && contract.request === undefined)
				bad(
					'driver',
					'driver: a credential is sealed for requests; declare request or drop credential'
				);
			if (
				contract.conversation?.address !== undefined &&
				!contract.conversation.address.includes('{}')
			)
				bad('driver', "driver: a conversation's address names the handle as {}");
		}
		if (d.every !== undefined) {
			const match = /^([1-9]\d*)(s|min|h|d)$/.exec(d.every);
			if (match === null) bad('every', `every: '${d.every}' is not a duration ('15min', '1h')`);
			else {
				const n = Number(match[1]),
					unit = match[2];
				const ms =
					unit === 's'
						? n * 1_000
						: unit === 'min'
							? n * 60_000
							: unit === 'h'
								? n * 3_600_000
								: n * 86_400_000;
				if (ms < 5 * 60_000)
					bad('every', `every: '${d.every}' is below the minimum cadence ('5min')`);
			}
		}
		const webhook = d.webhook;
		if (webhook?.handle !== true) {
			if (webhook?.policies !== undefined)
				bad('webhook', "webhook: policies are a handler's; declare handle or drop them");
			continue;
		}
		for (const p of webhook.policies ?? [])
			if (m.policies[p] === undefined)
				bad('webhook', `webhook.policies: there is no policy '${p}'`);
			else if (namesActor(m.policies[p].grants))
				bad(
					'webhook',
					`webhook.policies: '${p}' scopes by actor.*; a handler runs as the system identity; actor.* matches nothing`
				);
		if (webhook.policies === undefined)
			bad('webhook', 'webhook.handle holds declared policies: name them in webhook.policies');
	}
}
const BUILTIN_PARSERS = ['xlsx', 'csv', 'tsv', 'json', 'ics', 'txt'];
const MEDIA_TOPS = [
	'application',
	'audio',
	'font',
	'haptics',
	'image',
	'message',
	'model',
	'multipart',
	'text',
	'video'
];
function syncRules({ m, at }: RuleContext): void {
	for (const [model, c] of Object.entries(m.exposures))
		for (const [name, sync] of Object.entries(c.syncs ?? {})) {
			const bad = (code: string, message: string) =>
				at(`sync/${code}`, 'sync', `${model}.${name}`, message);
			if (sync.with === 'file') {
				if (sync.policies !== undefined)
					bad('file', "a file's rows enter as the member importing; policies are a remote sync's");
				if (sync.initialize !== undefined)
					bad('initialize', 'Only a remote sync can initialize replicas.');
				if (
					sync.partitions !== undefined ||
					sync.report_observation !== undefined ||
					sync.batch !== undefined
				)
					bad(
						'file',
						'a file sync runs on upload and export; partitions, report_observation and batch are remote options'
					);
				for (const p of sync.parser ?? [])
					if (typeof p === 'string') {
						if (!BUILTIN_PARSERS.includes(p))
							bad('parser', `'${p}' is no built-in parser (${BUILTIN_PARSERS.join(', ')})`);
					} else {
						const [top = '', sub] = p.type.split('/');
						if (!MEDIA_TOPS.includes(top) || sub === undefined || !/^[\w.+-]+$/.test(sub))
							bad('parser', `'${p.type}' is no registered media type (type/subtype)`);
						if (p.extensions.length === 0 || p.extensions.some((e) => !/^\.[a-z0-9]+$/i.test(e)))
							bad('parser', `a custom parser lists its file extensions ('.ofx')`);
					}
				continue;
			}
			// its pages are written as the system identity holding exactly these: at least one, each declared, none
			// scoped by an actor operand it lacks (it carries only `actor.instance`)
			const policies = sync.policies ?? [];
			if (policies.length === 0)
				bad('policies', 'policies: name at least one policy its pages are written as');
			for (const p of policies)
				if (m.policies[p] === undefined) bad('policies', `policies: there is no policy '${p}'`);
				else if (namesActor(m.policies[p].grants, 'actor.instance'))
					bad(
						'policies',
						`policies: '${p}' scopes by actor.*; a sync's pages are written as the system identity; only actor.instance matches`
					);
			const d = definition(m, sync.with);
			if (d === undefined) {
				bad('with', `with '${sync.with}' is 'file' or an integration definition`);
				continue;
			}
			if (sync.parser !== undefined || sync.schema !== undefined || sync.context !== undefined)
				bad(
					'file',
					"parser, schema and context are a file sync's; a remote read returns rows itself"
				);
			if (sync.initialize !== undefined && !sync.write)
				bad('initialize', 'Only a sync with a write can initialize replicas.');
			if (sync.report_observation && !sync.read)
				bad('report_observation', 'Only a sync with a read can report a successful observation.');
			if (sync.partitions !== undefined && d.configuration?.[sync.partitions] === undefined)
				bad('partitions', `'${sync.partitions}' is no configuration field of '${sync.with}'`);
			if (
				sync.batch !== undefined &&
				(!Number.isInteger(sync.batch) || sync.batch < 1 || sync.batch > 500)
			)
				bad('batch', 'batch must be an integer between 1 and 500');
		}
}

const ORIGIN = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/i;
function embedRules({ m, at }: RuleContext): void {
	for (const [app, spec] of Object.entries(m.apps))
		for (const origin of spec.embed ?? [])
			if (!ORIGIN.test(origin))
				at(
					'app/embed',
					'app',
					app,
					`embed: '${origin}' is an origin, https://host[:port] (no path, no wildcard)`
				);
}

const RULES = [
	workspaceRules,
	modelRules,
	layerRules,
	grantRules,
	automationRules,
	policyRules,
	visitorRules,
	kioskRules,
	syncRules,
	integrationRules,
	embedRules
] as const;

/**
 * What a workspace may want to know and need not fix: a field a policy lets its holders write that none of its queries
 * shows them, and a model no policy reads.
 */
export function checkAdvice(
	m: EngineManifest,
	path: (role: string, name: string) => string
): Finding[] {
	const out: Finding[] = [];
	const at = (code: string, role: string, name: string, message: string) =>
		out.push({ code, path: path(role, name), message: `${path(role, name)}: ${message}` });
	const read = new Set<string>();
	for (const [p, spec] of Object.entries(m.policies))
		for (const [c, g] of Object.entries(spec.grants)) {
			const queries = grantedQueries(g);
			if (queries.length > 0) read.add(c);
			const shown = queries.map(([query]) => queryFields(m, c, query));
			// a query that shows every field shows every written one
			if (queries.length === 0 || shown.some((fields) => fields === undefined)) continue;
			for (const verb of ['create', 'update'] as const)
				for (const col of grantColumns(g[verb], c) ?? [])
					if (!shown.some((fields) => fields?.includes(col)))
						at(
							'access/unseen-field',
							'policy',
							p,
							`${c}: ${verb} admits '${col}', which no query this policy grants shows`
						);
		}
	// a model another's query joins is read through that model
	const layered = new Set(
		Object.entries(m.exposures).flatMap(([c, e]) =>
			Object.values(e.queries).flatMap((layers) =>
				Object.keys(layers)
					.filter((layer) => layer !== c)
					.map((layer) => layer_models(c, e, m.relationships).models[layer])
			)
		)
	);
	for (const c of Object.keys(m.exposures))
		if (!read.has(c) && !layered.has(c))
			at(
				'access/unread',
				'model',
				c,
				'no policy reads this model; only an administrator sees its rows'
			);

	// limits/unused-target: flag workspace.limits.<policy> keys unreachable by that policy's declared surface
	const publicPolicies = new Set<string>();
	for (const spec of Object.values(m.apps)) {
		if (Predicate.isObject(spec.audience) && Array.isArray(spec.audience.public)) {
			for (const p of spec.audience.public) publicPolicies.add(p);
		}
	}
	const hasConversationalIntegration =
		(m.workspace.connections ?? []).some((conn) => conversational(definition(m, conn.type))) ||
		Object.values(m.integrations).some((d) => conversational(d));
	const access = manifestAccess(m);
	for (const [p, targets] of Object.entries(m.workspace.limits ?? {})) {
		const spec = m.policies[p];
		if (spec === undefined) continue;
		const effectiveNames = resolvePolicyExtends([p], m.policies);
		const grants = effectiveNames.flatMap((name) => Object.entries(m.policies[name]?.grants ?? {}));
		const summary = access.policies[p];
		const canRead = grants.some(([, g]) => grantedQueries(g).length > 0);
		const canWrite =
			grants.some(
				([, g]) =>
					g.create !== undefined ||
					g.update !== undefined ||
					g.delete !== undefined ||
					g.erase !== undefined
			) ||
			(summary?.automations.length ?? 0) > 0 ||
			(summary?.syncs.length ?? 0) > 0;
		const canUpload =
			grants.some(([modelName, g]) => {
				if (g.create === undefined && g.update === undefined) return false;
				if (modelName === 'sys_file') return true;
				const model = m.models[modelName];
				if (model === undefined) return false;
				return Object.values(model.fields).some((f) => f.kind === 'file');
			}) ||
			grants.some(([modelName]) =>
				Object.values(m.exposures[modelName]?.syncs ?? {}).some((s) => s.with === 'file')
			);
		const canRegister =
			m.workspace.signup !== undefined &&
			(publicPolicies.has(p) || (m.workspace.signup.policies ?? []).includes(p));
		const canConvert = m.workspace.convert !== undefined;
		for (const key of Object.keys(targets)) {
			let reachable = false;
			switch (key) {
				case 'read':
					reachable = canRead;
					break;
				case 'act':
					reachable = canWrite;
					break;
				case 'upload':
					reachable = canUpload;
					break;
				case 'register':
					reachable = canRegister;
					break;
				case 'convert':
					reachable = canConvert;
					break;
				case 'agent':
					reachable = !publicPolicies.has(p);
					break;
				case 'envoys.receive':
					reachable = hasConversationalIntegration;
					break;
				default:
					reachable = false;
			}
			if (!reachable) {
				at(
					'limits/unused-target',
					'workspace',
					'',
					`limits.${p}.${key} is unreachable by policy '${p}' and workspace declarations`
				);
			}
		}
	}
	return out;
}

export function checkRules(
	m: EngineManifest,
	bodies: { automations: readonly string[] },
	path: (role: string, name: string) => string
): Finding[] {
	const out: Finding[] = [];
	const at: RuleContext['at'] = (code, role, name, message) =>
		out.push({ code, path: path(role, name), message: `${path(role, name)}: ${message}` });
	for (const rule of RULES) rule({ m, bodies, at });
	return out;
}

/** Whether an output names a whole row (`kind: 'row'`) at any depth: every field of that model. */
const answersRow = (o: OutputKind): boolean =>
	o.kind === 'row' ||
	(o.kind === 'object' &&
		[...Object.values(o.fields), ...(o.rest === undefined ? [] : [o.rest])].some(answersRow)) ||
	(o.kind === 'record' && answersRow(o.of)) ||
	(o.kind === 'union' &&
		'arms' in o &&
		Object.values(o.arms).some((arm) => Object.values(arm).some(answersRow)));

function visitorShape(
	m: EngineManifest,
	policies: readonly (readonly [string, EngineManifest['policies'][string]])[],
	options: {
		bad: (policy: string, message: string) => void;
		ref: (policy: string, message: string) => void;
		title: string;
		forbidden: string;
		creates: string;
		missing: (model: string, column: string, target: string) => string;
	}
): void {
	const creates = new Set(
		policies.flatMap(([, s]) =>
			Object.entries(s.grants)
				.filter(([, g]) => g.create !== undefined)
				.map(([c]) => c)
		)
	);
	const reads = new Set(
		policies.flatMap(([, s]) =>
			Object.entries(s.grants)
				.filter(([, g]) => grantedQueries(g).length > 0)
				.map(([c]) => c)
		)
	);
	for (const [p, s] of policies) {
		const bad = (message: string) => options.bad(p, message);
		// a visitor starts nothing but the calls its pages make, holds no tools, and reads of each model only listed fields
		if (s.tools !== undefined && s.tools.length > 0)
			bad(`tools: a ${options.forbidden} holds no tools`);
		for (const [name, spec] of Object.entries(m.automations)) {
			const starters: readonly string[] = spec.starters ?? [];
			if (!starters.includes(p)) continue;
			if (spec.mode !== 'call')
				bad(
					`automations: '${name}' is a job; a ${options.title} only calls a mode: 'call' automation`
				);
			else if (spec.output !== undefined && answersRow(spec.output))
				bad(
					`automations: '${name}' answers a whole row; a ${options.title} reads an output that lists its fields`
				);
		}
		for (const [c, g] of Object.entries(s.grants)) {
			if (c.startsWith('sys_')) {
				bad(`no grant on ${c}`);
				continue;
			}
			for (const k of Object.keys(g))
				if (k !== 'queries' && k !== 'create')
					bad(`${c}: a ${options.title} may only read or create, never ${k}`);
			for (const [query, read] of grantedQueries(g)) {
				const fields = queryFields(m, c, query);
				const parsedLabel = label_paths(m.models[c]?.record_label);
				const label = Result.isSuccess(parsedLabel)
					? parsedLabel.success.map((path) => path.split('.')[0] ?? path)
					: [];
				if (fields === undefined)
					bad(
						`${c}: query '${query}' reads every field; a ${options.title} reads one that lists its fields`
					);
				else if (Result.isFailure(parsedLabel))
					bad(`${c}: invalid record_label: ${parsedLabel.failure}`);
				else if (label.some((l) => !fields.includes(l)))
					bad(`${c}: query '${query}' lists the label (${label.join(', ')})`);
				// an anonymous visitor reads back only what it owns: a `sys_user` ref holding `actor.id`
				if (creates.has(c) && !ownRows(m, c, read))
					bad(
						`${c}: a ${options.title} reads a model ${options.creates} creates only where a sys_user ref eq actor.id`
					);
			}
			if (g.create !== undefined)
				for (const col of m.exposures[c]?.create?.columns[c] ?? []) {
					const rel = m.relationships[`${c}.${col}`];
					if (rel === undefined || rel.default !== undefined) continue;
					for (const to of list(rel.to))
						if (!reads.has(to)) options.ref(p, options.missing(c, col, to));
				}
		}
	}
}
