// Approval and sync-refusal notices carry localization payloads so non-English readers see them in their own language,
// and approval requests for relation-labelled models capture who/what each request is for.
import { randomUUID } from 'node:crypto';
import { expect, layer } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import type { Json } from '../src/decl/values.ts';
import type { EngineActor } from '../src/engine/contracts.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { compile_authority } from '../src/engine/access/authority.ts';
import { renderNoticeForLocale } from '../src/engine/notifications/i18n.ts';
import { Approvals, Callables } from '../src/engine/services.ts';
import { NoticeI18n, NoticeLink } from '../src/protocol/schema.ts';
import { inbox } from '../src/shell/inbox/data.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { manifest as base } from './write-fixture.ts';
import { one_act } from './support/act-one.ts';
import { teams_sql } from './support/teams.ts';

const requesterId = '0199c100-0000-7000-8000-000000000001';
const leadId = '0199c100-0000-7000-8000-000000000002';

const manifest: EngineManifest = {
	...base,
	messages: {
		'models.roster_days.label': 'Person-days',
		'models.roster_days.singular': 'Person-day',
		'approvals.lead_review': 'Lead review'
	},
	locales: {
		zh: {
			'models.roster_days.label': '人员日程',
			'models.roster_days.singular': '人员日程',
			'approvals.lead_review': '主管审批'
		}
	},
	models: {
		people: {
			description: 'Staff members',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		stints: {
			description: 'Employments',
			record_label:
				"(has(record.person_id.name) ? record.person_id.name + ' · ' : '') + record.code",
			fields: { code: { kind: 'text' } }
		},
		roster_days: {
			description: 'Planned days',
			record_label:
				"(has(record.stint_id.code) ? record.stint_id.code + ' · ' : '') + string(record.work_date)",
			key: ['stint_id', 'work_date'],
			unique: [{ fields: ['stint_id', 'work_date'], name: 'one_day', import_key: true }],
			fields: { work_date: { kind: 'date' } }
		}
	},
	relationships: {
		'stints.person_id': { to: 'people' },
		'roster_days.stint_id': { to: 'stints' }
	},
	exposures: {
		people: {
			queries: { default: { people: { fields: 'all' } } },
			create: { columns: { people: ['name'] } }
		},
		stints: {
			queries: { default: { stints: { fields: 'all' }, 'stints.person_id': { fields: ['name'] } } },
			create: { columns: { stints: ['person_id', 'code'] } }
		},
		roster_days: {
			queries: {
				default: {
					roster_days: { fields: 'all' },
					'roster_days.stint_id': { fields: ['person_id', 'code'] },
					'roster_days.stint_id.person_id': { fields: ['name'] }
				}
			},
			create: { columns: { roster_days: ['stint_id', 'work_date'] } },
			update: { columns: { roster_days: ['work_date'] } }
		}
	},
	policies: {
		rostering: {
			audience: 'member',
			description: 'Creates and imports roster days for lead review',
			grants: {
				people: { queries: { default: {} } },
				stints: { queries: { default: {} } },
				roster_days: {
					queries: { default: {} },
					create: { verdict: true },
					update: { verdict: true }
				}
			}
		},
		lead: {
			audience: 'member',
			description: 'Approves roster days',
			grants: {
				people: { queries: { default: {} } },
				stints: { queries: { default: {} } },
				roster_days: { queries: { default: {} } },
				approval_request: { queries: { default: {} } }
			}
		}
	}
};

const source = `export default {
	policy: {
		rostering: {
			grants: {
				roster_days: {
					create: { verdict: function* (_changes, ctx) { return ctx.approve({ steps: [{ name: 'approvals.lead_review', teams: ['leads'] }] }); } },
					update: { verdict: function* (_changes, ctx) { return ctx.approve({ steps: [{ name: 'approvals.lead_review', teams: ['leads'] }] }); } }
				}
			}
		}
	}
};`;

const member = (id: string, team: string): Extract<EngineActor, { kind: 'member' }> => ({
	kind: 'member',
	id,
	email: null,
	phone: null,
	external: false,
	teams: [team],
	team_path: [team],
	admin: false,
	party: null
});

const workspace = Layer.unwrap(
	program(source).pipe(
		Effect.map((guest) => TestWorkspace.layer({ manifest, guest, now: '2026-12-11T08:00:00.000Z' }))
	)
);

const StoredNotice = Schema.Struct({
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	link: Schema.NullOr(NoticeLink),
	i18n: Schema.NullOr(NoticeI18n)
});

const fixture = Effect.gen(function* () {
	const t = yield* TestWorkspace;
	const writes = yield* Callables;
	const approvals = yield* Approvals;
	yield* t.db.write({
		text: teams_sql({ leads: { policies: ['lead'] }, planners: { policies: ['rostering'] } }),
		params: []
	});
	yield* t.db.write({
		text: `INSERT INTO sys_user (id, name, email, kind, team) VALUES ($1, 'Planner', 'planner@example.test', 'staff', 'planners'), ($2, 'Lead', 'lead@example.test', 'staff', 'leads')
			ON CONFLICT (id) DO NOTHING`,
		params: [requesterId, leadId]
	});
	const p1 = randomUUID(),
		p2 = randomUUID(),
		p3 = randomUUID();
	const s1 = randomUUID(),
		s2 = randomUUID(),
		s3 = randomUUID();
	yield* t.db.write({
		text: `INSERT INTO people (id, name, created_at, updated_at) VALUES ($1, 'Ahmad', now(), now()), ($2, 'Siti', now(), now()), ($3, 'Kumar', now(), now())`,
		params: [p1, p2, p3]
	});
	yield* t.db.write({
		text: `INSERT INTO stints (id, person_id, code, created_at, updated_at) VALUES ($1, $4, 'EMP-001', now(), now()), ($2, $5, 'EMP-002', now(), now()), ($3, $6, 'EMP-003', now(), now())`,
		params: [s1, s2, s3, p1, p2, p3]
	});
	const requester = yield* compile_authority(
		manifest,
		{ actor: member(requesterId, 'planners'), policies: ['rostering'], admin: false },
		requesterId
	);
	const lead = yield* compile_authority(
		manifest,
		{ actor: member(leadId, 'leads'), policies: ['lead'], admin: false },
		leadId
	);
	const act = (verb: 'create' | 'import', input: Json) => {
		const key = randomUUID();
		const now = t.clock.now();
		return writes
			.acts(
				one_act({
					model: 'roster_days',
					verb,
					input,
					key,
					invocationId: key,
					authority: requester,
					issuedAt: now,
					bindings: { now, today: now.slice(0, 10), tz: 'UTC' }
				})
			)
			.pipe(Effect.map((answer) => answer.outcome));
	};
	const memberNotices = (userId: string) =>
		t.db.rows(StoredNotice, {
			text: `SELECT title, body, link, recipient->'i18n' AS i18n FROM sys_notification WHERE member = $1 ORDER BY at ASC, id ASC`,
			params: [userId]
		});
	return { t, approvals, requester, lead, act, memberNotices, stints: [s1, s2, s3] as const };
});

layer(workspace)('localized approval notices and relation-based approval labels', (it) => {
	it.effect(
		'single and bulk relation-labelled requests carry the person name and localize approval notices for zh',
		() =>
			Effect.gen(function* () {
				const { t, approvals, lead, act, memberNotices, stints } = yield* fixture;

				// 1. Single create: label resolves relation + target person name (Ahmad · EMP-001 · 2026-12-12) and approver notice localizes to zh
				const single = yield* act('create', [{ stint_id: stints[0], work_date: '2026-12-12' }]);
				if (single.kind !== 'pending_approval') throw new Error(JSON.stringify(single));
				const boxSingle = yield* inbox(t.db, lead);
				expect(boxSingle.requests[0]).toMatchObject({
					id: single.request_id,
					label: 'Ahmad · EMP-001 · 2026-12-12'
				});

				const leadNotes = yield* memberNotices(leadId);
				expect(leadNotes).toHaveLength(1);
				const firstLead = leadNotes[0];
				if (firstLead === undefined) throw new Error('expected approver notice');
				const alertZh = renderNoticeForLocale(
					manifest,
					'zh',
					{ title: firstLead.title, body: firstLead.body, label: firstLead.link?.label },
					firstLead.i18n
				);
				expect(alertZh.title).toBe('待审批 · Ahmad · EMP-001 · 2026-12-12');
				expect(alertZh.body).toBe('主管审批：Ahmad · EMP-001 · 2026-12-12 的创建操作等待您审批。');
				expect(alertZh.label).toBe('查看审批');

				// 2. Approving sends requester a localized decision notice
				const approved = yield* approvals.decide({
					request_id: single.request_id,
					decision: 'approve',
					authority: lead,
					now: t.clock.now()
				});
				expect(approved).toMatchObject({ kind: 'decided', status: 'Approved' });
				const reqNotes = yield* memberNotices(requesterId);
				expect(reqNotes).toHaveLength(1);
				const firstReq = reqNotes[0];
				if (firstReq === undefined) throw new Error('expected requester notice');
				const decidedZh = renderNoticeForLocale(
					manifest,
					'zh',
					{ title: firstReq.title, body: firstReq.body },
					firstReq.i18n
				);
				expect(decidedZh.title).toBe('已批准 · Ahmad · EMP-001 · 2026-12-12');

				// 3. Multi-row import for 3 people summarizes who the import is for and localizes the bulk alert
				const bulk = yield* act('import', {
					rows: [
						{ stint_id: stints[0], work_date: '2026-12-13' },
						{ stint_id: stints[1], work_date: '2026-12-13' },
						{ stint_id: stints[2], work_date: '2026-12-13' }
					],
					on_conflict: 'update'
				});
				if (bulk.kind !== 'pending_approval') throw new Error(JSON.stringify(bulk));
				const boxBulk = yield* inbox(t.db, lead);
				const bulkReq = boxBulk.requests.find((r) => r.id === bulk.request_id);
				expect(bulkReq?.summary).toBe('Ahmad, Kumar +1');

				const leadNotesAfter = yield* memberNotices(leadId);
				const bulkNote = leadNotesAfter.find((n) => n.title.includes('Import'));
				if (bulkNote === undefined) throw new Error('expected bulk approver notice');
				const bulkZh = renderNoticeForLocale(
					manifest,
					'zh',
					{ title: bulkNote.title, body: bulkNote.body, label: bulkNote.link?.label },
					bulkNote.i18n
				);
				expect(bulkZh.title).toBe('待审批 · 导入 · 3 条人员日程');
				expect(bulkZh.body).toBe('主管审批：导入 · 3 条人员日程 等待您审批。');
				expect(bulkZh.label).toBe('查看审批');
			})
	);
});
