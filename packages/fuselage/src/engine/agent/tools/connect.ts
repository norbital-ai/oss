// `connect`: opens one of the workspace's own forms, or pairs an account, on a card the person finishes.
import { Effect, Schema } from 'effect';
import { type SystemUiRequest, workspaceChoice } from '../../../protocol/system-ui.ts';
import type { Authority } from '../../contracts.ts';
import { integrationChoices } from '../../integrations/instances.ts';
import { layered } from '../../manifest.ts';
import type { AgentEngine as Engine } from '../index.ts';
import { commitActs } from './act.ts';
import { connectTool, pairTool } from './definitions.ts';
import { callablesFor, err, ok, requestId } from './helpers.ts';
import { setupBlock } from './describe.ts';
import type { AddTool, ToolContext } from './types.ts';

const ConnectionRow = Schema.Struct({
	id: Schema.String,
	integration: Schema.String,
	owner: Schema.NullOr(Schema.String),
	active: Schema.Boolean,
	state: Schema.NullOr(Schema.String),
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
	const [row] = yield* e.db.rows(ConnectionRow, {
		text: `SELECT id, integration, owner, active, status->>'state' AS state, status->>'error' AS error
			FROM sys_integration WHERE id = $1 AND (owner = $2 OR (owner IS NULL AND $3))
			AND ($4::text IS NULL OR integration = $4)`,
		params: [
			id,
			a.actor.id,
			callablesFor(e.manifest, a).has('sys_integration.update'),
			integration ?? null
		]
	});
	if (!row) return;
	return {
		instance: row.id,
		integration: row.integration,
		owner: row.owner ?? 'workspace',
		state: !row.active ? 'paused' : (row.state ?? 'unpaired'),
		...(row.active && row.state === 'error' && row.error !== null ? { error: row.error } : {})
	};
});

/** The record a form opens on, by the name the card shows; what to choose when there is none. */
const TARGETS = {
	'integration.manage': {
		text: 'SELECT name FROM sys_integration WHERE owner IS NULL AND id::text = $1',
		missing: 'Choose a shared connection.'
	},
	'channel.create': {
		text: 'SELECT name FROM sys_envoy WHERE id::text = $1',
		missing: 'Choose an existing envoy.'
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
	if (form.capability !== 'integration.manage' && form.capability !== 'channel.create')
		return { confirm: true, input } as const;
	const { text, missing } = TARGETS[form.capability];
	const [target] = yield* db.rows(Schema.Struct({ name: Schema.String }), {
		text,
		params: [form.record]
	});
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
			const [channel] = yield* e.db.rows(Schema.Struct({ id: Schema.String }), {
				text: 'SELECT i.id FROM sys_envoy_channel ec JOIN sys_integration i ON i.id = ec.integration WHERE ec.envoy::text = $1 AND i.integration = $2 AND ec.active ORDER BY i.id LIMIT 1',
				params: [i.envoy, i.integration]
			});
			existing = channel?.id;
		}
		if (existing !== undefined) {
			const fact = yield* connectionFact(e, a, existing, i.integration);
			if (!fact) return err('Connection unavailable.');
			return fact.state === 'connected' || fact.state === 'reconnecting'
				? ok(fact)
				: pairing(fact.instance, fact.integration);
		}
		if ('instance' in i || i.owner === undefined)
			return err('give integration and owner (me or workspace), or instance');
		const definitions = layered(e.manifest).integrations;
		if (!Object.hasOwn(definitions, i.integration))
			return err(
				`No integration '${i.integration}'. Integrations: ${Object.keys(definitions).join(', ')}`
			);
		// Keep the same identity on replay. A failed binding must not strand an installation.
		const instance = i.envoy === undefined ? undefined : requestId(x, `${id}:instance`);
		const { written } = yield* commitActs(
			x,
			{
				acts: {
					'sys_integration.create': [
						{
							...(instance === undefined ? {} : { id: instance }),
							integration: i.integration,
							name: i.name ?? i.integration,
							...(i.owner === 'me' ? { owner: member } : {}),
							...(i.configuration === undefined ? {} : { configuration: i.configuration })
						}
					],
					...(instance === undefined || i.envoy === undefined
						? {}
						: { 'sys_envoy_channel.create': [{ envoy: i.envoy, integration: instance }] })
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
