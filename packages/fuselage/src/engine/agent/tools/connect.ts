// `connect`: opens one of the workspace's own forms, or pairs an account, on a card the person finishes.
import { Effect, Schema } from 'effect';
import { type SystemUiRequest, workspaceChoice } from '../../../protocol/system-ui.ts';
import { ConnectionState } from '../../../decl/runtime/connection.ts';
import type { Authority } from '../../contracts.ts';
import { integrationChoices } from '../../integrations/instances.ts';
import { layered } from '../../manifest.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { commitActs } from './act.ts';
import { connectionSql, envoyChannelSql, sharedConnectionNameSql } from './connect.sql.ts';
import { connectTool, pairTool } from './definitions.ts';
import { callablesFor, err, ok } from './helpers.ts';
import { setupBlock } from './describe.ts';
import type { AddTool, ToolContext } from './types.ts';

const ConnectionRow = Schema.Struct({
	id: Schema.String,
	integration: Schema.String,
	owner: Schema.NullOr(Schema.String),
	state: ConnectionState,
	error: Schema.NullOr(Schema.String)
});

/**
 * A pairing card can outlive the actor's grant or the account it named. Resolve both on each use.
 * An inaccessible account and an absent one have the same result.
 */
export const connectionFact = Effect.fnUntraced(function* (
	e: Pick<Engine, 'db' | 'manifest'>,
	a: Authority,
	id: string,
	integration?: string
) {
	if (a.actor.kind !== 'member') return;
	const [row] = yield* e.db.rows(
		ConnectionRow,
		connectionSql(
			id,
			a.actor.id,
			callablesFor(e.manifest, a).has('sys_integration.update'),
			integration
		)
	);
	if (!row) return;
	return {
		instance: row.id,
		integration: row.integration,
		owner: row.owner ?? 'workspace',
		state: row.state,
		...(row.state === 'error' && row.error !== null ? { error: row.error } : {})
	};
});

/** The record a form opens on, by the name the card shows; what to choose when there is none. */
const TARGETS = {
	'integration.manage': {
		statement: sharedConnectionNameSql,
		missing: 'Choose a shared connection.'
	}
} as const;

const openForm = Effect.fnUntraced(function* (
	{ engine: { db, manifest } }: ToolContext,
	form: SystemUiRequest
) {
	// The model uses the native form schema. Held cards retain their existing wire shape.
	const { capability, ...fields } = form,
		input = { setup: capability, ...fields };
	if ('integration' in form) {
		const offered = integrationChoices(manifest).some(
			(choice) => choice.integration === form.integration && workspaceChoice(choice)
		);
		if (!offered) return err('Choose a listed workspace provider.');
	}
	const blocked = setupBlock(manifest, capability, 'record' in form ? form.record : undefined);
	if (blocked) return err(blocked);
	if (form.capability !== 'integration.manage') return { confirm: true, input } as const;
	const { statement, missing } = TARGETS[form.capability];
	const [target] = yield* db.rows(Schema.Struct({ name: Schema.String }), statement(form.record));
	return target === undefined
		? err(missing)
		: ({ confirm: true, input: { ...input, target: target.name } } as const);
});

const pairing = (instance: string, integration: string) =>
	({ confirm: true, input: { instance, integration } }) as const;

/** The host pairs for internal members only: no other actor could finish a card. */
export function bindConnect(x: ToolContext, add: AddTool, member: string): void {
	const { engine: e, authority: a } = x;
	add(a.admin ? connectTool : pairTool, function* ({ request: i }, id) {
		if ('capability' in i) return yield* openForm(x, i);
		let existing = 'instance' in i ? i.instance : undefined;
		if (!('instance' in i) && i.envoy !== undefined) {
			const [channel] = yield* e.db.rows(
				Schema.Struct({ id: Schema.String }),
				envoyChannelSql(i.envoy, i.integration)
			);
			existing = channel?.id;
		}
		if (existing !== undefined) {
			const fact = yield* connectionFact(e, a, existing, i.integration);
			if (!fact) return err('Connection unavailable.');
			return fact.state === 'connected' ? ok(fact) : pairing(fact.instance, fact.integration);
		}
		if ('instance' in i || i.owner === undefined)
			return err('give integration and owner (me or workspace), or instance');
		if (i.envoy !== undefined)
			return err(
				'Create and connect the workspace channel first, then attach it to the envoy once connected.'
			);
		const definitions = layered(e.manifest).integrations;
		if (!Object.hasOwn(definitions, i.integration))
			return err(
				`No integration '${i.integration}'. Integrations: ${Object.keys(definitions).join(', ')}`
			);
		const { written } = yield* commitActs(
			x,
			{
				acts: {
					'sys_integration.create': [
						{
							integration: i.integration,
							name: i.name ?? i.integration,
							...(i.owner === 'me' ? { owner: member } : {}),
							...(i.configuration === undefined ? {} : { configuration: i.configuration })
						}
					]
				}
			},
			id
		);
		const made =
			written.kind === 'committed'
				? written.records.find((record) => record.model === 'sys_integration')
				: undefined;
		return made === undefined ? ok(written) : pairing(made.id, i.integration);
	});
}
