// Compiler SQL & Policy `EXPLAIN` proof pass: runs on the single scratch PGlite instance that `prepare_migrations`
// already booted (zero extra DB boot). Proves every declared `ctx.query.<model>({ name })` and every policy's
// compiled read/write `where` predicate plans cleanly against the physical PostgreSQL schema.
import { Effect, Result } from 'effect';
import {
	compile as compileRead,
	grant_sql,
	StoreError,
	type Catalog,
	type Operand
} from '@norbital-ai/store';
import { compile_var, evaluate_var, type ActorVars } from '@norbital-ai/store/vars';
import type { EngineManifest, TenantDbShape } from '@norbital-ai/fuselage/engine';
import { catalog_of, layer_models, named_read, toPred } from '@norbital-ai/fuselage/tooling';
import type { CheckDiagnostic, Sql } from '@norbital-ai/host-api';

const PROOF_UUID = '00000000-0000-0000-0000-000000000001';
const PROOF_ACTOR: ActorVars = {
	id: PROOF_UUID,
	email: 'proof@example.invalid',
	phone: '+10000000000',
	party: PROOF_UUID,
	visitor: 'proof-visitor',
	instance: PROOF_UUID,
	teams: [PROOF_UUID],
	team_tree: [PROOF_UUID]
};
const PROOF_VARS = {
	today: '2026-01-01',
	now: '2026-01-01T00:00:00.000Z',
	actor: PROOF_ACTOR
};
const COMPILE_OPTS = {
	resolve: (o: Operand) => {
		if (o._tag === 'Field') {
			return Effect.fail(
				StoreError.of('invalid', 'decode', 'a field operand has no value of its own')
			);
		}
		const compiled = compile_var(o.text);
		if ('error' in compiled) {
			return Effect.fail(StoreError.of('invalid', 'decode', compiled.error));
		}
		return Effect.try({
			try: () => evaluate_var(compiled, PROOF_VARS),
			catch: (cause) => StoreError.of('invalid', 'decode', String(cause))
		});
	},
	tz: 'UTC'
} as const;

const explainSql = (
	db: TenantDbShape,
	sql: Sql,
	diagnostic: Readonly<{ readonly code: string; readonly path: string; readonly label: string }>,
	errors: CheckDiagnostic[]
) =>
	Effect.gen(function* () {
		const planCheck = yield* Effect.result(
			db.read([{ text: `EXPLAIN ${sql.text}`, params: sql.params }])
		);
		if (Result.isFailure(planCheck)) {
			errors.push({
				code: diagnostic.code,
				path: diagnostic.path,
				message: `${diagnostic.label} failed PostgreSQL EXPLAIN: ${planCheck.failure.message}`
			});
		}
	});

const proveModelQueries = (
	db: TenantDbShape,
	catalog: Catalog,
	modelName: string,
	exposure: EngineManifest['exposures'][string],
	errors: CheckDiagnostic[]
) =>
	Effect.gen(function* () {
		const path = `src/data/model/${modelName}/+model.ts`;
		for (const queryName of Object.keys(exposure.queries)) {
			const label = `Query '${modelName}.${queryName}'`;
			const irResult = yield* Effect.result(named_read(catalog, modelName, { name: queryName }));
			if (Result.isFailure(irResult)) {
				errors.push({
					code: 'proof/sql',
					path,
					message: `${label} failed IR lowering: ${irResult.failure.message}`
				});
				continue;
			}
			const ir = irResult.success;
			if (ir.kind !== 'request') continue;
			for (const root of ir.roots) {
				if (!('read' in root)) continue;
				const readIr = root.read;
				if (
					readIr.kind !== 'read' &&
					readIr.kind !== 'get' &&
					readIr.kind !== 'aggregate' &&
					readIr.kind !== 'similar'
				)
					continue;
				const compiled = yield* Effect.result(compileRead(catalog, readIr, COMPILE_OPTS));
				if (Result.isFailure(compiled)) {
					errors.push({
						code: 'proof/sql',
						path,
						message: `${label} failed SQL compilation: ${compiled.failure.message}`
					});
					continue;
				}
				yield* explainSql(db, compiled.success.sql, { code: 'proof/sql', path, label }, errors);
			}
		}
	});

const provePolicyPredicates = (
	db: TenantDbShape,
	manifest: EngineManifest,
	catalog: Catalog,
	modelName: string,
	exposure: EngineManifest['exposures'][string],
	errors: CheckDiagnostic[]
) =>
	Effect.gen(function* () {
		const pathModels = layer_models(modelName, exposure, manifest.relationships).models;
		for (const [policyName, policy] of Object.entries(manifest.policies)) {
			const grant = policy.grants[modelName];
			if (grant === undefined) continue;
			const path = `src/access_control/policy/+${policyName}.policy.ts`;
			const predicates: {
				readonly label: string;
				readonly targetModel: string;
				readonly where: Parameters<typeof toPred>[2];
				readonly readGrant: boolean;
			}[] = [];
			for (const verb of ['create', 'update', 'delete'] as const) {
				const where = grant[verb]?.where;
				if (where !== undefined) {
					predicates.push({
						label: `${verb}.where`,
						targetModel: modelName,
						where,
						readGrant: false
					});
				}
			}
			for (const [qName, qGrant] of Object.entries(grant.queries ?? {})) {
				for (const [scopePath, scopeWhere] of Object.entries(qGrant.scopes ?? {})) {
					predicates.push({
						label: `queries.${qName}.${scopePath}`,
						targetModel: pathModels[scopePath] ?? modelName,
						where: scopeWhere,
						readGrant: true
					});
				}
			}
			for (const { label: suffix, targetModel, where, readGrant } of predicates) {
				const label = `Policy '${policyName}' ${modelName}.${suffix}`;
				const predResult = yield* Effect.result(toPred(manifest, targetModel, where, readGrant));
				if (Result.isFailure(predResult)) {
					errors.push({
						code: 'proof/policy-sql',
						path,
						message: `${label} failed predicate decode: ${predResult.failure.message}`
					});
					continue;
				}
				const sqlResult = yield* Effect.result(
					grant_sql(catalog, targetModel, predResult.success, COMPILE_OPTS)
				);
				if (Result.isFailure(sqlResult)) {
					errors.push({
						code: 'proof/policy-sql',
						path,
						message: `${label} failed SQL compilation: ${sqlResult.failure.message}`
					});
					continue;
				}
				yield* explainSql(db, sqlResult.success, { code: 'proof/policy-sql', path, label }, errors);
			}
		}
	});

/**
 * Runs PostgreSQL `EXPLAIN` over every declared query (`exposures[m].queries`) and every policy's read/write
 * `where` predicates on the already-replayed scratch PGlite database. Returns crisp `proof/sql` and
 * `proof/policy-sql` diagnostics on any invalid SQL plan.
 */
export const proveCompiledQueries = Effect.fn('fuselage.proveCompiledQueries')(function* (
	db: TenantDbShape,
	manifest: EngineManifest
) {
	const errors: CheckDiagnostic[] = [];
	const catalog: Catalog = catalog_of(manifest);

	for (const [modelName, exposure] of Object.entries(manifest.exposures)) {
		if (modelName.startsWith('sys_') || modelName.startsWith('fus_')) continue;
		if (manifest.models[modelName] === undefined) continue;
		yield* proveModelQueries(db, catalog, modelName, exposure, errors);
		yield* provePolicyPredicates(db, manifest, catalog, modelName, exposure, errors);
	}

	return errors;
});
