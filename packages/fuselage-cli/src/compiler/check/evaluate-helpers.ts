// Typed evaluation helpers imported directly by `evaluate-worker.ts` (replacing string-interpolated JS blobs).
// Uses pure ECMAScript only so it works after Node globals are stripped in the evaluation worker.

export const FROZEN = Date.UTC(2000, 0, 1);

const GENERATOR_SYMBOL = Symbol.for('norbital.fuselage.generator');

/** Installs a frozen clock and deterministic seeded `Math.random` (mulberry32) before guest declarations run. */
export function freezeContext(frozenMs: number = FROZEN): void {
	const OriginalDate = Date;
	class FrozenDate extends OriginalDate {
		constructor(
			value?: number | string | Date,
			monthIndex?: number,
			date?: number,
			hours?: number,
			minutes?: number,
			seconds?: number,
			ms?: number
		) {
			if (arguments.length === 0) super(frozenMs);
			else if (arguments.length === 1) super(value ?? frozenMs);
			else
				super(
					Number(value),
					monthIndex ?? 0,
					date ?? 1,
					hours ?? 0,
					minutes ?? 0,
					seconds ?? 0,
					ms ?? 0
				);
		}
		static override now(): number {
			return frozenMs;
		}
	}
	Reflect.set(globalThis, 'Date', FrozenDate);
	let s = 0x2545f491;
	Math.random = () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;

const assertGenerator = (body: unknown): void => {
	if (typeof body !== 'function') return;
	const tagged = Reflect.get(body, GENERATOR_SYMBOL);
	const original = tagged !== undefined ? tagged : body;
	if (Object.prototype.toString.call(original) !== '[object GeneratorFunction]')
		throw new Error(
			`a ctx-bearing body must be a generator function, function* (…): ${String(original).slice(0, 120)}`
		);
};

const markFunctions = (target: unknown): void => {
	if (!isRecord(target)) return;
	for (const [k, v] of Object.entries(target)) {
		if (typeof v === 'function') target[k] = true;
		else if (isRecord(v)) markFunctions(v);
	}
};

const hasBody = (value: unknown): boolean =>
	typeof value === 'function' || (isRecord(value) && Object.values(value).some(hasBody));

/**
 * Serializes evaluated workspace declarations (`roles`) and records which models, transforms, and automations
 * declare runtime bodies. Validates that every ctx-bearing body is a generator function.
 */
export function serializeDeclarations(namespace: unknown): string {
	const d = isRecord(namespace) && isRecord(namespace['default']) ? namespace['default'] : undefined;
	if (d === undefined) throw new Error('guest bundle did not export a default declarations map');
	const bodies: { transforms: string[]; automations: string[]; models: string[] } = {
		transforms: [],
		automations: [],
		models: []
	};

	const models = isRecord(d['model']) ? d['model'] : undefined;
	if (models !== undefined) {
		for (const [n, rawModel] of Object.entries(models)) {
			const m = isRecord(rawModel) ? rawModel : undefined;
			const spec = m !== undefined && isRecord(m['spec']) ? m['spec'] : undefined;
			if (spec !== undefined && Object.hasOwn(spec, 'actions'))
				throw new Error(`model ${JSON.stringify(n)} cannot declare named actions`);
			const b = m !== undefined && isRecord(m['bodies']) ? m['bodies'] : {};
			if (hasBody(b)) bodies.models.push(n);
			if (spec !== undefined && Object.hasOwn(spec, 'queries'))
				throw new Error(
					`model ${JSON.stringify(n)} cannot declare queries: read layers, then transform them in src/lib`
				);
			const effects = isRecord(b['effect']) ? Object.values(b['effect']) : [];
			for (const body of [b['create'], b['update'], b['delete'], ...effects]) assertGenerator(body);
			const syncs = isRecord(b['syncs']) ? Object.values(b['syncs']) : [];
			for (const rawSync of syncs) {
				if (!isRecord(rawSync)) continue;
				assertGenerator(rawSync['read']);
				assertGenerator(rawSync['write']);
				if (isRecord(rawSync['parse']))
					for (const parser of Object.values(rawSync['parse'])) assertGenerator(parser);
			}
			for (const verb of ['create', 'update', 'delete'])
				if (typeof b[verb] === 'function') bodies.transforms.push(`${n}.${verb}`);
			markFunctions(spec);
			models[n] = { name: m?.['name'], spec };
		}
	}

	const syncMap = isRecord(d['sync']) ? d['sync'] : undefined;
	if (syncMap !== undefined) {
		for (const [n, rawSync] of Object.entries(syncMap)) {
			const s = isRecord(rawSync) ? rawSync : undefined;
			syncMap[n] = { model: s?.['model'], name: s?.['name'] };
		}
	}

	const automations = isRecord(d['automation']) ? d['automation'] : undefined;
	if (automations !== undefined) {
		for (const [n, rawAuto] of Object.entries(automations)) {
			const a = isRecord(rawAuto) ? rawAuto : undefined;
			assertGenerator(a?.['body']);
			if (typeof a?.['body'] === 'function') bodies.automations.push(n);
		}
	}

	const integrations = isRecord(d['integration_definition']) ? d['integration_definition'] : undefined;
	if (integrations !== undefined) {
		for (const rawInt of Object.values(integrations)) {
			if (!isRecord(rawInt)) continue;
			const bodiesObj = isRecord(rawInt['bodies']) ? rawInt['bodies'] : undefined;
			assertGenerator(bodiesObj?.['test']);
			assertGenerator(bodiesObj?.['check']);
			const specObj = isRecord(rawInt['spec']) ? rawInt['spec'] : undefined;
			for (const body of ['test', 'check'])
				if (typeof specObj?.[body] === 'function') specObj[body] = true;
		}
	}

	const customFields = isRecord(d['custom_field']) ? d['custom_field'] : undefined;
	if (customFields !== undefined) {
		for (const rawField of Object.values(customFields)) {
			if (!isRecord(rawField)) continue;
			if (typeof rawField['check'] === 'function' && isRecord(rawField['spec']))
				rawField['spec']['check'] = true; // the write path calls the guest's validate
		}
	}

	const policies = isRecord(d['policy']) ? d['policy'] : undefined;
	if (policies !== undefined) {
		for (const rawPolicy of Object.values(policies)) {
			if (!isRecord(rawPolicy) || !isRecord(rawPolicy['grants'])) continue;
			for (const rawGrant of Object.values(rawPolicy['grants'])) {
				if (!isRecord(rawGrant)) continue;
				for (const op of ['create', 'update', 'delete']) {
					const opObj = isRecord(rawGrant[op]) ? rawGrant[op] : undefined;
					if (opObj !== undefined && typeof opObj['verdict'] === 'function') {
						assertGenerator(opObj['verdict']);
						opObj['verdict'] = true;
					}
				}
			}
		}
	}

	return JSON.stringify({ roles: d, bodies });
}
