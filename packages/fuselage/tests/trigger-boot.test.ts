// A declared trigger that cannot run fails the boot, and is never dropped: without its `where` it would fire on every row.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit, Layer } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/effect.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { boot_triggers, triggers_of } from '../src/engine/runs/queue.ts';
import { compileTimers, nextCronSlot } from '../src/engine/runs/timers.ts';

type Job = Extract<EngineManifest['automations'][string], { readonly mode?: 'job' }>;
const declaring = (on: NonNullable<Job['on']>, batch?: Job['batch']): EngineManifest => ({
	needs: [],
	workspace: { tz: 'Asia/Singapore', locale: 'en' },
	models: {
		tasks: {
			description: 'A task',
			record_label: 'record.title',
			fields: {
				title: { kind: 'text' },
				status: { kind: 'enum', values: ['open', 'done'], default: 'open' },
				due_on: { kind: 'date', optional: true },
				zone: { kind: 'text', format: 'zone', optional: true }
			}
		}
	},
	relationships: {},
	exposures: { tasks: { queries: { default: { tasks: { fields: 'all' } } } } },
	integrations: {},
	policies: { ops: { audience: 'member', description: '', grants: {} } },
	automations: {
		remind: {
			description: 'Remind',
			policies: ['ops'],
			on,
			...(batch === undefined ? {} : { batch })
		}
	},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
});

describe('declared triggers', () => {
	it.effect('rejects trigger inputs a system start cannot supply', () =>
		Effect.gen(function* () {
			const m = declaring([{ model: 'tasks' }]);
			const job: Job = { description: 'Test', policies: ['ops'], on: [{ model: 'tasks' }] };
			const boot = (input: NonNullable<Job['input']>) =>
				boot_triggers({
					...m,
					automations: { remind: { ...job, input } }
				});
			expect((yield* Effect.flip(boot({ id: { kind: 'text' } }))).message).toContain('input.id');
			yield* boot({ id: { kind: 'text', default: 'all' } });
		})
	);

	it.effect.each([
		[
			'an unknown field in a write where',
			{ model: 'tasks', where: { stauts: { eq: 'open' } } },
			'on.where'
		],
		[
			'a time-trigger where that reaches a variable',
			{ model: 'tasks', at: 'due_on', where: { title: { eq: { var: 'actor.id' } } } },
			'on.where'
		],
		['enters with no where', { model: 'tasks', enters: true }, 'on.enters'],
		['an unknown changed field', { model: 'tasks', changed: ['stauts'] }, 'on.changed'],
		['an unknown model', { model: 'taskss' }, 'on.model'],
		['an unknown instant', { model: 'tasks', at: 'due_at' }, 'on.at'],
		['a path that is no zone', { model: 'tasks', at: 'due_on', zone: 'title' }, 'on.zone'],
		['an offset no date takes', { model: 'tasks', at: 'due_on', offset: '5min' }, 'on.offset'],
		['a recurrence out of range', { model: 'tasks', at: 'due_on', every: '0d' }, 'on.every'],
		['a grain out of range', { model: 'tasks', at: 'due_on', grain: '0s' }, 'on.grain'],
		['a cron that does not parse', { cron: '61 * * * *' }, 'on.cron'],
		[
			'a cron zone that is no field',
			{ cron: '0 9 * * *', zone: { model: 'tasks', field: 'tz' } },
			'on.zone'
		]
	] satisfies [string, NonNullable<Job['on']>[number], string][])(
		'%s fails the boot',
		([, trigger, names]) =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(boot_triggers(declaring([trigger])));
				expect(error).toMatchObject({ _tag: 'FuselageError', code: 'invalid' });
				expect(error.message).toContain("automation 'remind'");
				expect(error.message).toContain(names);
			})
	);

	it.effect('compiles what it declares once, its where bound by value', () =>
		Effect.gen(function* () {
			const m = declaring(
				[
					{
						model: 'tasks',
						verbs: ['update'],
						changed: ['status'],
						where: { status: { eq: 'done' } },
						enters: true
					},
					{ model: 'tasks', at: 'due_on', where: { status: { eq: 'open' } } },
					{ cron: '0 9 * * *', rest: '1h' },
					{ cron: '0 9 * * *', zone: { model: 'tasks', field: 'zone' } }
				],
				'2s'
			);
			expect(() => triggers_of(m)).toThrow('boot_triggers');
			yield* boot_triggers(m);
			const { crons, rests, writes } = triggers_of(m);
			expect(writes).toMatchObject([
				{
					model: 'tasks',
					verbs: ['update'],
					changed: ['status'],
					enters: true,
					batch: 2_000,
					where: { values: ['done'] }
				}
			]);
			expect(crons).toEqual([{ id: 'remind', cron: '0 9 * * *', zone: 'Asia/Singapore' }]);
			expect(rests.get('remind')).toBe(3_600_000);
			expect(compileTimers(m).time).toMatchObject([
				{ model: 'tasks', at: 'due_on', where: { values: ['open'] } }
			]);
			expect(compileTimers(m).dynamicCrons).toMatchObject([{ model: 'tasks', field: 'zone' }]);
			yield* boot_triggers(m);
			expect(triggers_of(m).writes).toBe(writes);
		})
	);

	it.effect('a workspace with one does not start', () =>
		Effect.scoped(
			Effect.gen(function* () {
				const started = yield* Effect.exit(
					Layer.build(
						TestWorkspace.layer({
							manifest: declaring([{ model: 'tasks', where: { stauts: { eq: 'open' } } }])
						})
					)
				);
				expect(Exit.isFailure(started)).toBe(true);
			})
		)
	);
});

it('a cron’s next slot is the same whatever was asked before it', () => {
	const ask = (at: string) => nextCronSlot('0 9 1 1 *', 'Asia/Singapore', Date.parse(at));
	const first = '2027-01-01T01:00:00.000Z',
		second = '2028-01-01T01:00:00.000Z';
	const at = [
		['2026-12-25T00:00:00Z', first],
		['2027-01-01T00:59:59Z', first],
		// strictly after: at the slot itself it is the year after
		[first, second],
		['2026-03-01T00:00:00Z', first],
		['2027-06-01T00:00:00Z', second]
	] as const;
	for (const [asked, slot] of at) expect(ask(asked)).toBe(slot);
});
