// Populated-row proof for RFC 0005 Q6 (`sys_notification.link` legacy path rewrite) and legacy `mcp` `configuration.account`
// stripping: verifies every historical stored link path rewrites to a canonical RFC 0005/0006 route accepted by `route()`,
// non-legacy links and unrelated integrations stay untouched, and re-running the SQL is idempotent.
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Predicate, Schema } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { route } from '../src/shell/nav.ts';
import { manifest } from './catalogue-fixture.ts';

const NOW = '2026-12-28T00:00:00.000Z';

const REWRITE_LINKS_SQL = `
update "sys_notification"
set "link" = jsonb_set(
	"link",
	'{path}',
	to_jsonb(
		case
			when ("link" ->> 'path') ~ '^/inbox\\?(?:.*&)?request=([^&]+)'
				then '/personal/approvals/' || substring(("link" ->> 'path') from '^/inbox\\?(?:.*&)?request=([^&]+)')
			when ("link" ->> 'path') = '/inbox'
				then '/personal/approvals'
			when ("link" ->> 'path') ~ '^/inbox\\?'
				then '/personal/approvals' || substring(("link" ->> 'path') from '^/inbox(\\?.*)$')
			when ("link" ->> 'path') ~ '^/connections(/|\\?|$)'
				then '/personal/connection' || substring(("link" ->> 'path') from '^/connections(.*)$')
			when ("link" ->> 'path') ~ '^/settings/integrations(/|\\?|$)'
				then '/workspace/connection' || substring(("link" ->> 'path') from '^/settings/integrations(.*)$')
			when ("link" ->> 'path') = '/settings/organization'
				then '/workspace/organization/assistant'
			when ("link" ->> 'path') ~ '^/settings/organization(/|\\?)'
				then '/workspace/organization' || substring(("link" ->> 'path') from '^/settings/organization(.*)$')
			when ("link" ->> 'path') ~ '^/settings/secrets(/|\\?|$)'
				then '/workspace/secrets' || substring(("link" ->> 'path') from '^/settings/secrets(.*)$')
			when ("link" ->> 'path') = '/settings'
				then '/workspace/organization'
			when ("link" ->> 'path') ~ '^/command-center/automations\\?(?:.*&)?run=([^&]+)'
				then '/workspace/command-center/queue/runs/' || substring(("link" ->> 'path') from '^/command-center/automations\\?(?:.*&)?run=([^&]+)')
			when ("link" ->> 'path') ~ '^/command-center/automations(/|\\?|$)'
				then '/workspace/command-center/queue/runs' || substring(("link" ->> 'path') from '^/command-center/automations(.*)$')
			when ("link" ->> 'path') ~ '^/command-center(/|\\?|$)'
				then '/workspace/command-center' || substring(("link" ->> 'path') from '^/command-center(.*)$')
			when ("link" ->> 'path') ~ '^/improvements(/|\\?|$)'
				then '/workspace/bulletin' || substring(("link" ->> 'path') from '^/improvements(.*)$')
			when ("link" ->> 'path') ~ '^/studio/change/'
				then '/workspace/foundry/changes/' || substring(("link" ->> 'path') from '^/studio/change/(.*)$')
			when ("link" ->> 'path') ~ '^/studio/versions(/|\\?|$)'
				then '/workspace/foundry/live' || substring(("link" ->> 'path') from '^/studio/versions(.*)$')
			when ("link" ->> 'path') ~ '^/studio(/|\\?|$)'
				then '/workspace/foundry' || substring(("link" ->> 'path') from '^/studio(.*)$')
			else ("link" ->> 'path')
		end
	),
	false
)
where "link" is not null
	and jsonb_typeof("link") = 'object'
	and jsonb_typeof("link" -> 'path') = 'string'
	and ("link" ->> 'path') ~ '^/(inbox|connections|settings|command-center|improvements|studio)(/|\\?|$)'`;

const STRIP_MCP_ACCOUNT_SQL = `
update "sys_integration"
set "configuration" = "configuration" - 'account'
where "integration" = 'mcp'
	and jsonb_typeof("configuration") = 'object'
	and "configuration" ? 'account'`;

const NoticeLinkRow = Schema.Struct({
	id: Schema.String,
	link: Schema.NullOr(Schema.Json)
});

const IntegrationConfigRow = Schema.Struct({
	id: Schema.String,
	configuration: Schema.Json
});

describe('RFC 0005 Q6 notification link rewrite & legacy mcp account strip', () => {
	it.live(
		'rewrites every legacy notification link path canonically, preserves non-legacy links, strips mcp account, and is idempotent',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const context = yield* Layer.build(TestWorkspace.layer({ manifest, now: NOW }));
					const t = Context.get(context, TestWorkspace);

					const cases: readonly (readonly [string, unknown, unknown, boolean])[] = [
						[
							'n-inbox-req',
							{ path: '/inbox?request=req-42', label: 'Review approval' },
							{ path: '/personal/approvals/req-42', label: 'Review approval' },
							true
						],
						[
							'n-inbox-bare',
							{ path: '/inbox', label: 'Open inbox' },
							{ path: '/personal/approvals', label: 'Open inbox' },
							true
						],
						[
							'n-inbox-record',
							{ path: '/inbox?record=orders/7', label: 'Open order' },
							{ path: '/personal/approvals?record=orders/7', label: 'Open order' },
							true
						],
						[
							'n-connections',
							{ path: '/connections', label: 'My connections' },
							{ path: '/personal/connection', label: 'My connections' },
							true
						],
						[
							'n-settings-int',
							{ path: '/settings/integrations', label: 'Open integrations' },
							{ path: '/workspace/connection', label: 'Open integrations' },
							true
						],
						[
							'n-settings-org',
							{ path: '/settings/organization', label: 'Review the limit' },
							{ path: '/workspace/organization/assistant', label: 'Review the limit' },
							true
						],
						[
							'n-settings-org-billing',
							{ path: '/settings/organization/billing', label: 'Billing' },
							{ path: '/workspace/organization/billing', label: 'Billing' },
							true
						],
						[
							'n-settings-secrets',
							{ path: '/settings/secrets', label: 'Secrets' },
							{ path: '/workspace/secrets', label: 'Secrets' },
							true
						],
						[
							'n-settings-root',
							{ path: '/settings', label: 'Settings' },
							{ path: '/workspace/organization', label: 'Settings' },
							true
						],
						[
							'n-cc-run',
							{ path: '/command-center/automations?run=run-99', label: 'Open the run' },
							{ path: '/workspace/command-center/queue/runs/run-99', label: 'Open the run' },
							true
						],
						[
							'n-cc-auto',
							{ path: '/command-center/automations', label: 'Queue' },
							{ path: '/workspace/command-center/queue/runs', label: 'Queue' },
							true
						],
						[
							'n-cc-logs',
							{ path: '/command-center/logs', label: 'Logs' },
							{ path: '/workspace/command-center/logs', label: 'Logs' },
							true
						],
						[
							'n-improvements-root',
							{ path: '/improvements', label: 'Open the Bulletin' },
							{ path: '/workspace/bulletin', label: 'Open the Bulletin' },
							true
						],
						[
							'n-improvements-card',
							{ path: '/improvements/card-12', label: 'Open ticket' },
							{ path: '/workspace/bulletin/card-12', label: 'Open ticket' },
							true
						],
						[
							'n-studio-change',
							{ path: '/studio/change/chg-5', label: 'Open in Foundry' },
							{ path: '/workspace/foundry/changes/chg-5', label: 'Open in Foundry' },
							true
						],
						[
							'n-studio-versions',
							{ path: '/studio/versions', label: 'Live versions' },
							{ path: '/workspace/foundry/live', label: 'Live versions' },
							true
						],
						[
							'n-studio-root',
							{ path: '/studio', label: 'Foundry' },
							{ path: '/workspace/foundry', label: 'Foundry' },
							true
						],
						[
							'n-canonical-stay',
							{ path: '/workspace/organization/retention', label: 'Retention' },
							{ path: '/workspace/organization/retention', label: 'Retention' },
							true
						],
						[
							'n-model-link',
							{ model: 'tasks', id: 't-1', label: 'Task' },
							{ model: 'tasks', id: 't-1', label: 'Task' },
							false
						],
						[
							'n-external-url',
							{ url: 'https://example.test/doc', label: 'External' },
							{ url: 'https://example.test/doc', label: 'External' },
							false
						],
						['n-null', null, null, false]
					];

					for (const [id, link] of cases) {
						yield* t.db.write({
							text: `INSERT INTO sys_notification (id, recipient, title, link, member, at)
							VALUES ($1, '{}'::jsonb, 'Notice', $2::jsonb, 'u1', $3::timestamptz)`,
							params: [id, link === null ? null : JSON.stringify(link), NOW]
						});
					}
					yield* t.db.write({
						text: `INSERT INTO sys_integration (id, name, integration, owner, active, configuration) VALUES
						('mcp-1', 'Docs MCP', 'mcp', NULL, true, '{"url":"https://mcp.test","account":"workspace","policies":["ops"],"tools":{}}'::jsonb),
						('other-1', 'Mail', 'email', NULL, true, '{"account":"keep-me"}'::jsonb)`,
						params: []
					});

					// Pass 1
					yield* t.db.write({ text: REWRITE_LINKS_SQL, params: [] });
					yield* t.db.write({ text: STRIP_MCP_ACCOUNT_SQL, params: [] });

					const readLinks = () =>
						t.db.rows(NoticeLinkRow, {
							text: 'SELECT id, link FROM sys_notification ORDER BY id',
							params: []
						});
					const readConfigs = () =>
						t.db.rows(IntegrationConfigRow, {
							text: 'SELECT id, configuration FROM sys_integration ORDER BY id',
							params: []
						});

					const firstLinks = yield* readLinks();
					const firstConfigs = yield* readConfigs();

					const byId = new Map(firstLinks.map((row) => [row.id, row.link]));
					for (const [id, , expected, checkRoute] of cases) {
						expect(byId.get(id)).toEqual(expected);
						if (
							checkRoute &&
							Predicate.isObject(expected) &&
							Predicate.isString(expected['path'])
						) {
							const path = expected['path'];
							const parsed = route(manifest, new URL(path, 'https://ws.test'));
							expect(parsed.kind, `expected canonical route for ${path}`).not.toBe('not_found');
						}
					}
					expect(firstConfigs).toEqual([
						{
							id: 'mcp-1',
							configuration: { url: 'https://mcp.test', policies: ['ops'], tools: {} }
						},
						{ id: 'other-1', configuration: { account: 'keep-me' } }
					]);

					// Pass 2 — strictly idempotent
					yield* t.db.write({ text: REWRITE_LINKS_SQL, params: [] });
					yield* t.db.write({ text: STRIP_MCP_ACCOUNT_SQL, params: [] });
					expect(yield* readLinks()).toEqual(firstLinks);
					expect(yield* readConfigs()).toEqual(firstConfigs);
				})
			)
	);
});
