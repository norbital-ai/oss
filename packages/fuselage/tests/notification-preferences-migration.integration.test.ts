// Before 0.0.159 the preference table held one row per member: one channel and three switches by kind. The engine's
// objects are asserted again at every apply, and that turns it into one row per switched-on channel, keeping each
// member's channel unless they had switched every kind off. A connection's rows go with the connection.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import { engineObjects } from '../src/engine/schema/engine.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { manifest } from './write-fixture.ts';

const Columns = Schema.Struct({ columns: Schema.String });
const COLUMNS = {
	text: `SELECT string_agg(column_name, ',' ORDER BY column_name) AS columns FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = 'fus_notification_preferences'`,
	params: []
};
/** The table a new database has: an older one holds the same columns once turned, and no other. */
const CURRENT = [{ columns: 'channel,connection,member' }];

it.live('a preference table from before alerts and tickets had a switch is turned the same way', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const context = yield* Layer.build(
				TestWorkspace.layer({ manifest, now: '2026-12-31T00:00:00.000Z' })
			);
			const t = Context.get(context, TestWorkspace);
			const run = (text: string) => t.db.write({ text, params: [] });
			expect(yield* t.db.rows(Columns, COLUMNS)).toEqual(CURRENT);
			yield* run(
				`INSERT INTO sys_user (id, email, name) VALUES ('a', 'a@acme.co', 'A'), ('b', 'b@acme.co', 'B')`
			);
			yield* run('DROP TABLE fus_notification_preferences');
			yield* run(
				`create table fus_notification_preferences (member text primary key references sys_user(id) on delete cascade, channel text not null default 'email' check (channel in ('email', 'sms')), approvals boolean not null default true, updated_at timestamptz not null default now())`
			);
			// A kept SMS for approvals, B switched off the one kind there was
			yield* run(
				`INSERT INTO fus_notification_preferences (member, channel, approvals) VALUES ('a', 'sms', true), ('b', 'email', false)`
			);
			const object = engineObjects().find(({ id }) => id === 'engine:fus_notification_preferences');
			expect(object).toBeDefined();
			for (let apply = 0; apply < 2; apply++)
				for (const statement of object?.create ?? []) yield* run(statement);
			expect(
				yield* t.db.rows(Schema.Struct({ member: Schema.String, channel: Schema.String }), {
					text: 'SELECT member, channel FROM fus_notification_preferences ORDER BY member, channel',
					params: []
				})
			).toEqual([{ member: 'a', channel: 'sms' }]);
			expect(yield* t.db.rows(Columns, COLUMNS)).toEqual(CURRENT);
		})
	)
);

it.live(
	'an older preference table becomes one row per switched-on channel, and stays so when applied again',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(
					TestWorkspace.layer({ manifest, now: '2026-12-31T00:00:00.000Z' })
				);
				const t = Context.get(context, TestWorkspace);
				const run = (text: string) => t.db.write({ text, params: [] });
				const stored = t.db.rows(
					Schema.Struct({
						member: Schema.String,
						channel: Schema.String,
						connection: Schema.NullOr(Schema.String)
					}),
					{
						text: 'SELECT member, channel, connection FROM fus_notification_preferences ORDER BY member, channel',
						params: []
					}
				);
				yield* run(
					`INSERT INTO sys_user (id, email, name) VALUES ('a', 'a@acme.co', 'A'), ('b', 'b@acme.co', 'B'), ('c', 'c@acme.co', 'C')`
				);
				yield* run('DROP TABLE fus_notification_preferences');
				yield* run(
					`create table fus_notification_preferences (member text primary key references sys_user(id) on delete cascade, channel text not null default 'email' check (channel in ('email', 'sms')), approvals boolean not null default true, alerts boolean not null default true, bulletin boolean not null default true, updated_at timestamptz not null default now())`
				);
				// A kept email with one kind off, B chose SMS, C switched every kind off
				yield* run(
					`INSERT INTO fus_notification_preferences (member, channel, approvals, alerts, bulletin) VALUES ('a', 'email', true, false, true), ('b', 'sms', true, true, true), ('c', 'email', false, false, false)`
				);
				const object = engineObjects().find(
					({ id }) => id === 'engine:fus_notification_preferences'
				);
				expect(object).toBeDefined();
				for (let apply = 0; apply < 2; apply++)
					for (const statement of object?.create ?? []) yield* run(statement);
				expect(yield* stored).toEqual([
					{ member: 'a', channel: 'email', connection: null },
					{ member: 'b', channel: 'sms', connection: null }
				]);
				expect(yield* t.db.rows(Columns, COLUMNS)).toEqual(CURRENT);
				// a member may now have several channels on, and a connection's rows go when it is deleted
				yield* run(
					`INSERT INTO sys_integration (id, integration, name, notifies) VALUES ('wa', 'whatsapp', 'Desk', true)`
				);
				yield* run(
					`INSERT INTO fus_notification_preferences (member, channel) VALUES ('a', 'wa'), ('a', 'sms')`
				);
				expect(yield* stored).toEqual([
					{ member: 'a', channel: 'email', connection: null },
					{ member: 'a', channel: 'sms', connection: null },
					{ member: 'a', channel: 'wa', connection: 'wa' },
					{ member: 'b', channel: 'sms', connection: null }
				]);
				yield* run(`DELETE FROM sys_integration WHERE id = 'wa'`);
				expect((yield* stored).map(({ member, channel }) => `${member}:${channel}`)).toEqual([
					'a:email',
					'a:sms',
					'b:sms'
				]);
			})
		)
);
