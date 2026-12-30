// A write listener's trigger lists what was written, each change typed by the model and verbs its listener declares,
// so the body queries a model's changes as typed ids; a `where` on a system model mixes field filters with `or` as on
// any model.
import { expectTypeOf } from '@effect/vitest';
import { automation } from '../../src/index.ts';
import type { Id, Written } from '../../src/index.ts';
import type { Where } from '../../src/decl/where.ts';
import './registry.ts';

automation({
	description: 'Hears members and invitations',
	policies: ['worker'],
	on: [
		{ model: 'sys_user', verbs: ['create', 'update'] },
		{ model: 'sys_invitation', verbs: ['create'] }
	],
	run: function* (_, ctx) {
		const t = ctx.trigger;
		if (t.kind === 'system' && t.cause === 'write') {
			expectTypeOf(t.changes).toEqualTypeOf<
				readonly (Written<'sys_user', 'create' | 'update'> | Written<'sys_invitation', 'create'>)[]
			>();
			expectTypeOf(t.overflow).toEqualTypeOf<true | undefined>();
			const users = t.changes.filter((change) => change.model === 'sys_user');
			expectTypeOf(users).toEqualTypeOf<Written<'sys_user', 'create' | 'update'>[]>();
			yield* ctx.query.sys_user({
				name: 'default',
				where: { id: { in: users.map(({ id }) => id) } }
			});
			const invited = t.changes.flatMap((change) =>
				change.model === 'sys_invitation' ? [change.id] : []
			);
			expectTypeOf(invited).toEqualTypeOf<Id<'sys_invitation'>[]>();
			const sys_invitation = yield* ctx.query.sys_invitation({
				name: 'default',
				where: {
					id: { in: invited },
					accepted_at: { is_null: true },
					revoked_at: { is_null: true },
					expires_at: { gt: ctx.now },
					team: { is_null: false },
					or: [{ email: { eq: 'a@b.example' } }, { phone: { eq: '+6581234567' } }]
				}
			});
			expectTypeOf(sys_invitation.rows[0]?.id).toEqualTypeOf<Id<'sys_invitation'> | undefined>();
			yield* ctx.query.sys_invitation({
				name: 'default',
				// @ts-expect-error a change of one model is no id of another
				where: { id: { in: users.map(({ id }) => id) } }
			});
		}
	}
});

automation({
	description: 'A cron run hears no write',
	policies: ['worker'],
	on: [{ cron: '@daily' }],
	run: function* (_, ctx) {
		const t = ctx.trigger;
		// @ts-expect-error no listener declared: no write trigger
		if (t.kind === 'system' && t.cause === 'write') void t.changes;
	}
});

const open: Where<'sys_invitation'> = {
	accepted_at: { is_null: true },
	revoked_at: { is_null: true },
	or: [{ email: { eq: 'a@b.example' } }, { phone: { eq: '+6581234567' } }]
};
void open;
