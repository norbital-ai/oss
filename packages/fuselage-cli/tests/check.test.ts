/// <reference types="node" />
// `fuselage check`'s build rules over a manifest: model/label, model/instant-date, model/default, model/range,
// sync/*, kiosk/embed, app/embed, automation/cron, automation/write, and the source rules check/*. The full compile pipeline is not run
// here: templates' `fuselage check` gate runs it.
import { Effect, Result } from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
import { describe, expect } from 'vitest';
import { it } from '@effect/vitest';
import { checkAdvice, checkRules } from '../src/compiler/check/rules.ts';
import { sourceRules } from '../src/compiler/check/source.ts';
import { messageRules } from '../src/compiler/check/messages.ts';
import { migrationFileRules } from '../src/compiler/migrations.ts';
import type { Discovered } from '../src/compiler/discover.ts';
import { parse_cron } from '@norbital-ai/fuselage/tooling';
import { evaluationCpuMs } from '../src/compiler/check/index.ts';
import { workspaceEntry } from '../src/compiler/artifact/client-boundary.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';
import { decode_projected_manifest } from '../../fuselage/src/engine/manifest.ts';
const emptyManifest: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
describe('fuselage check', () => {
	it('validates staff membership sources, expiry fields and protected roots', () => {
		const base: EngineManifest = {
			...emptyManifest,
			models: {
				grants: { description: 'Entitlements', fields: { until: { kind: 'date', optional: true } } }
			},
			relationships: { 'grants.member': { to: 'sys_user' }, 'grants.team': { to: 'sys_team' } },
			workspace: { ...emptyManifest.workspace, memberships: { model: 'grants' } }
		};
		const findings = (m: EngineManifest) =>
			checkRules(m, { automations: [] }, (_role, name) => name).filter(
				(f) => f.code === 'workspace/memberships'
			);
		expect(findings(base)).toEqual([]);
		expect(findings({ ...base, relationships: {} })).toHaveLength(1);
		expect(
			findings({ ...base, relationships: { 'grants.member': { to: 'sys_user' } } })
		).toHaveLength(1);
		expect(
			findings({
				...base,
				relationships: { ...base.relationships, 'grants.member': { to: 'sys_user', owned: true } }
			})
		).toHaveLength(1);
	});

	it('every locale carries every base message and nothing else', () => {
		const basePath = 'src/i18n/+messages.ts',
			zhPath = 'src/i18n/+zh.messages.ts';
		const files: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath }
		];
		const base = `export default messages({ 'a': 'A', 'b': 'B' });`;
		const withOrders: EngineManifest = {
			...emptyManifest,
			models: { orders: { description: '', fields: { title: { kind: 'text' } } } }
		};
		const findings = (zh: string, m: EngineManifest = emptyManifest) =>
			messageRules(
				files,
				new Map([
					[basePath, base],
					[zhPath, zh]
				]),
				m
			);
		expect(findings(`export default messages({ 'a': '甲', 'b': '乙' });`)).toEqual([]);
		expect(findings(`export default messages({ 'a': '甲' });`).map((f) => f.code)).toEqual([
			'check/messages-missing'
		]);
		expect(
			findings(`export default messages({ 'a': '甲', 'b': '乙', 'c': '丙' });`).map((f) => f.code)
		).toEqual(['check/messages-extra']);
		// a native model caption may live only in the locale: the base humanizes it
		expect(
			findings(
				`export default messages({ 'a': '甲', 'b': '乙', 'models.orders.fields.title': '标题' });`,
				withOrders
			)
		).toEqual([]);
		// a locale-only native key must still name a declared model field
		expect(
			findings(
				`export default messages({ 'a': '甲', 'b': '乙', 'models.orders.fields.missing': '缺失' });`,
				withOrders
			).map((f) => f.code)
		).toEqual(['check/messages-extra']);
	});

	it('requires English as the workspace basis and catalogs for every declared language (check/messages-base-en, check/messages-locale-missing)', () => {
		const basePath = 'src/i18n/+messages.ts',
			zhPath = 'src/i18n/+zh.messages.ts';
		const files: Discovered[] = [
			{ role: 'workspace', name: '', path: 'src/+workspace.ts' },
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath }
		];
		const sources = new Map([
			[basePath, `export default messages({ 'app.title': 'App' });`],
			[zhPath, `export default messages({ 'app.title': '应用' });`]
		]);

		// Missing 'en' in declared languages -> check/messages-base-en
		expect(
			messageRules(files, sources, {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'zh', languages: ['zh'] }
			}).map((f) => f.code)
		).toEqual(['check/messages-base-en']);

		// Declaring ['en', 'zh', 'ja'] without +ja.messages.ts -> check/messages-locale-missing
		expect(
			messageRules(files, sources, {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh', 'ja'] }
			})
		).toEqual([
			expect.objectContaining({
				code: 'check/messages-locale-missing',
				path: 'src/i18n/+ja.messages.ts'
			})
		]);

		// Declaring ['en', 'zh'] with no +messages.ts and no +zh.messages.ts -> both reported
		expect(
			messageRules([{ role: 'workspace', name: '', path: 'src/+workspace.ts' }], new Map(), {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh'] }
			}).map((f) => `${f.code} ${f.path}`)
		).toEqual([
			'check/messages-locale-missing src/i18n/+messages.ts',
			'check/messages-locale-missing src/i18n/+zh.messages.ts'
		]);

		// English-only workspace without any i18n catalogs is valid
		expect(
			messageRules([{ role: 'workspace', name: '', path: 'src/+workspace.ts' }], new Map(), {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'en', languages: ['en'] }
			})
		).toEqual([]);
	});

	it('flags static t()/ctx.t() calls referencing undeclared message keys (check/messages-undeclared-key)', () => {
		const basePath = 'src/i18n/+messages.ts';
		const files: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'page', name: 'sales/home', path: 'src/app/sales/+home.page.svelte' }
		];
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				orders: {
					description: 'Orders',
					fields: { status: { kind: 'enum', values: ['open', 'closed'] } }
				}
			}
		};
		const sources = new Map([
			[basePath, `export default messages({ 'app.title': 'Sales', 'btn.go': 'Go' });`],
			[
				'src/app/sales/+home.page.svelte',
				[
					'<script lang="ts">',
					"\tconst ok = ctx.t('app.title');",
					"\tconst bad = ctx.t('missing.script_key');",
					"\tconst nativeOk = ctx.t('models.orders.fields.status.open');",
					"\tconst shellOk = ctx.t('Save');",
					'</script>',
					"<h1>{t('btn.go')}</h1>",
					"<p>{t('missing.markup_key')}</p>",
					'<!-- fuselage-check:allow messages-undeclared-key -->',
					"<p>{t('missing.suppressed')}</p>"
				].join('\n')
			],
			[
				'src/lib/helper.ts',
				[
					"export const label = (t: (k: string) => string) => t('missing.lib_key');",
					"export const okLabel = (t: (k: string) => string) => t('app.title');",
					"export const refuseBad = (ctx: { refuse: (k: string) => void }) => ctx.refuse('Raw English refusal');"
				].join('\n')
			]
		]);
		expect(messageRules(files, sources, m).map((f) => `${f.code} ${f.path}:${f.line}`)).toEqual([
			'check/messages-undeclared-key src/app/sales/+home.page.svelte:3',
			'check/messages-undeclared-key src/app/sales/+home.page.svelte:8',
			'check/messages-undeclared-key src/lib/helper.ts:1',
			'check/messages-undeclared-key src/lib/helper.ts:3'
		]);
	});

	it('flags literal app titles, descriptions and page titles in multi-language workspaces', () => {
		const basePath = 'src/i18n/+messages.ts';
		const zhPath = 'src/i18n/+zh.messages.ts';
		const appPath = 'src/app/ops/+app.ts';
		const files: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath },
			{ role: 'app', name: 'ops', path: appPath }
		];
		const sources = new Map<string, string>([
			[
				basePath,
				"export default messages({ 'app.ops.title': 'Ops', 'app.ops.tab_home': 'Home' });"
			],
			[zhPath, "export default messages({ 'app.ops.title': '运营', 'app.ops.tab_home': '首页' });"],
			[
				appPath,
				"export default app({ title: 'app.ops.title', description: 'Raw English', icon: 'lucide:box', policies: 'admin', pages: { home: { title: 'app.ops.tab_home' }, bad: { title: 'Work Orders' } } });"
			]
		]);
		const multi: EngineManifest = {
			...emptyManifest,
			workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh'] },
			apps: {
				ops: {
					title: 'app.ops.title',
					description: 'Raw English',
					icon: 'lucide:box',
					policies: 'admin',
					pages: { home: { title: 'app.ops.tab_home' }, bad: { title: 'Work Orders' } }
				}
			}
		};
		expect(messageRules(files, sources, multi).map((f) => f.message)).toEqual([
			`${appPath}: description 'Raw English' must be a declared message key in ${basePath} (multi-language workspace)`,
			`${appPath}: pages.bad.title 'Work Orders' must be a declared message key in ${basePath} (multi-language workspace)`
		]);
	});

	it('enforces placeholder parity, non-empty values, framework overrides and non-native locale completeness', () => {
		const basePath = 'src/i18n/+messages.ts';
		const zhPath = 'src/i18n/+zh.messages.ts';
		const jaPath = 'src/i18n/+ja.messages.ts';
		const files: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath },
			{ role: 'locale', name: 'ja', path: jaPath }
		];
		const m: EngineManifest = {
			...emptyManifest,
			workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh', 'ja'] }
		};
		const sources = new Map([
			[basePath, `export default messages({ 'a.greeting': 'Hello {name}', 'a.empty': '   ' });`],
			[
				zhPath,
				// Allows framework overrides ('Save', 'ui.save'), catches mismatched placeholder and empty value
				`export default messages({ 'a.greeting': '你好 {user}', 'a.empty': '', 'Save': '存储', 'ui.save': '存储' });`
			],
			[
				jaPath,
				// Non-native locale missing Fuselage/UI framework keys -> check/messages-framework-missing
				`export default messages({ 'a.greeting': 'こんにちは {name}', 'a.empty': '空' });`
			]
		]);
		expect(messageRules(files, sources, m).map((f) => `${f.code} ${f.path}`)).toEqual([
			'check/messages-empty src/i18n/+messages.ts',
			'check/messages-placeholders src/i18n/+zh.messages.ts',
			'check/messages-empty src/i18n/+zh.messages.ts',
			'check/messages-framework-missing src/i18n/+ja.messages.ts'
		]);
	});

	it('checks CEL label syntax and record field references', () => {
		const inspect = (record_label?: string) =>
			checkRules(
				{
					...emptyManifest,
					models: {
						orders: {
							description: 'Orders',
							...(record_label === undefined ? {} : { record_label }),
							fields: { code: { kind: 'text' }, name: { kind: 'text', optional: true } }
						}
					}
				},
				{ automations: [] },
				(_role, name) => name
			).filter((finding) => finding.code === 'model/label');
		expect(
			inspect("record.code + ' · ' + (record.name != null ? record.name : 'Unnamed')")
		).toEqual([]);
		expect(inspect('record.missing')).toEqual([
			expect.objectContaining({ message: expect.stringContaining('unknown field') })
		]);
		expect(inspect('record.code +')).not.toEqual([]);
		expect(inspect()).toEqual([]);
	});
	it('rejects invalid automation input metadata before it can break shell boot', () => {
		const valid = {
			description: 'Read a document',
			policies: ['treasury'],
			input: { document: { kind: 'ref', to: 'documents' } }
		};
		const decode = (input: unknown) =>
			decode_projected_manifest({
				...Object.fromEntries(Object.entries(emptyManifest).filter(([key]) => key !== 'needs')),
				policies: { treasury: { audience: 'system', description: 'Treasury', grants: {} } },
				automations: { read_advice: { ...valid, input } }
			});
		// the manifest decoder itself refuses the malformed input, so no artifact carrying it reaches a shell
		const invalid = decode({ document: { kind: 'ref' } });
		if (Result.isSuccess(invalid)) throw new Error('A ref input without its target decoded.');
		expect(invalid.failure.issues.join('\n')).toContain(
			'["automations"]["read_advice"]["input"]["document"]["to"]'
		);
		expect(
			checkRules(
				Result.getOrThrow(decode(valid.input)),
				{ automations: ['read_advice'] },
				(_role, name) => name
			).filter((finding) => finding.code === 'automation/input')
		).toEqual([]);
	});
	it('a write listener names a template or system model (automation/write)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			policies: { staff: { audience: 'system', description: 'Staff', grants: {} } },
			automations: {
				greet: {
					description: 'Greets members',
					policies: ['staff'],
					on: [
						{ model: 'sys_user', verbs: ['create', 'update'] },
						{ model: 'sys_invitation', verbs: ['create'] },
						// a computed field and a link are stored, so a write is judged by them too
						{
							model: 'sys_integration',
							where: { state: { eq: 'error' }, owner: { is_null: true } },
							enters: true
						}
					]
				},
				lost: {
					description: 'Listens to nothing',
					policies: ['staff'],
					on: [{ model: 'nowhere', verbs: ['create'] }]
				}
			}
		};
		expect(
			checkRules(m, { automations: ['greet', 'lost'] }, (_r, n) => n)
				.filter((f) => f.code === 'automation/write')
				.map((f) => f.message)
		).toEqual(["lost: on: there is no model 'nowhere'"]);
	});
	it.live(
		'refuses a label naming an id or a foreign key, and an instant named as a calendar day (model/label, model/instant-date)',
		() =>
			Effect.gen(function* () {
				const m: EngineManifest = {
					...emptyManifest,
					workspace: emptyManifest.workspace,
					models: {
						lines: {
							description: 'lines',
							record_label:
								"[record.order != null ? string(record.order) : '', record.title != null ? string(record.title) : ''].filter(part, part != '').join(' · ')",
							fields: {
								title: { kind: 'text' },
								shipped_on: { kind: 'instant' },
								due_date: { kind: 'instant' },
								paid_at: { kind: 'instant' },
								born_on: { kind: 'date' }
							}
						},
						orders: { description: 'orders', record_label: 'record.id', fields: {} },
						notes: {
							description: 'notes',
							record_label: 'record.code',
							fields: {},
							computed: { code: { kind: 'text', expr: { field: 'id' } } }
						}
					},
					relationships: { 'lines.order': { to: 'orders' } },
					automations: {},
					apps: {},
					policies: {},
					exposures: {},
					integrations: {}
				};
				const found = checkRules(m, { automations: [] }, (_r, n) => n).map(
					(f) => `${f.code} ${f.message}`
				);
				expect(found).toEqual([
					"model/instant-date lines: shipped_on: a field named *_on or *_date is a calendar day; declare it { kind: 'date' }",
					"model/instant-date lines: due_date: a field named *_on or *_date is a calendar day; declare it { kind: 'date' }",
					expect.stringContaining("model/label lines: label 'order' is a foreign key"),
					expect.stringContaining("model/label orders: label 'id' is the row id")
				]);
			}).pipe(Effect.provide(BunServices.layer))
	);
	it('refuses a date or instant default that is neither a literal nor a clock { var } (model/default)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				tasks: {
					description: 'tasks',
					record_label: 'record.title',
					fields: {
						title: { kind: 'text' },
						due_on: { kind: 'date', default: { today: '' } },
						starts_at: { kind: 'instant', default: { var: 'tomorrow' } },
						opened_on: { kind: 'date', default: { var: 'today + days(1)' } },
						seen_at: { kind: 'instant', default: { var: 'now' } },
						fixed_on: { kind: 'date', default: '2026-01-01' }
					}
				}
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n)
				.filter((f) => f.code === 'model/default')
				.map((f) => f.message.split(':')[1]?.trim())
		).toEqual(['due_on', 'starts_at']);
	});
	it('refuses a translated text that is unique, or in a workspace of one language (model/translate)', () => {
		const text = { kind: 'text', translate: true } as const;
		const m: EngineManifest = {
			...emptyManifest,
			workspace: { ...emptyManifest.workspace, languages: ['en', 'zh'] },
			models: {
				jobs: {
					description: 'jobs',
					record_label: 'record.title',
					unique: [{ fields: ['code'] }],
					fields: { title: text, code: text }
				}
			}
		};
		const refused = (m: EngineManifest) =>
			checkRules(m, { automations: [] }, (_r, n) => n)
				.filter((f) => f.code === 'model/translate')
				.map((f) => f.message.split(';')[0]);
		expect(refused(m)).toEqual(['jobs: code: a unique text names one record in every language']);
		expect(refused({ ...m, workspace: emptyManifest.workspace })).toEqual(
			expect.arrayContaining(['jobs: title: the workspace has one language'])
		);
	});
	it('checks a custom search index: its width, its rerank page, its name and its vector field (model/range)', () => {
		const index = { description: 'x', input: {}, metric: 'l2' as const };
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				trials: {
					description: 'trials',
					record_label: 'record.name',
					fields: { name: { kind: 'text' }, lab: { kind: 'vector', dim: 3, metric: 'l2' } },
					search: {
						text: ['name'],
						indexes: {
							colour: { ...index, dim: 3, candidates: 4 },
							stored: { ...index, dim: 3, field: 'lab' },
							wide: { ...index, dim: 2001 },
							semantic: { ...index, dim: 3 },
							mismatched: { ...index, dim: 4, field: 'lab' },
							paged: { ...index, dim: 3, candidates: 1 }
						}
					}
				}
			}
		};
		expect(checkRules(m, { automations: [] }, (_r, n) => n).map((f) => f.message)).toEqual([
			'trials: search.indexes.wide: dim is 1 to 2,000',
			"trials: search.indexes.semantic: 'semantic' is the platform's meaning search; name the index",
			"trials: search.indexes.mismatched: vector 'lab' is a vector field of dim 4"
		]);
	});
	it("checks a sync: its definition, a file's parsers, a remote's cadence, partitions and policies, and runtime account fanout (sync/*)", () => {
		const scoped = (v: string) => ({
			audience: 'system' as const,
			description: 'Scoped customers',
			grants: {
				customers: { queries: { default: { scopes: { customers: { name: { eq: { var: v } } } } } } }
			}
		});
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				customers: {
					description: 'c',
					record_label: 'record.name',
					fields: { name: { kind: 'text' } }
				},
				events: {
					description: 'e',
					record_label: 'record.title',
					fields: { title: { kind: 'text' } }
				}
			},
			relationships: {
				'events.calendar': {
					to: 'sys_integration',
					where: { integration: { eq: 'calendar' } }
				}
			},
			integrations: {
				crm: { description: 'CRM', driver: 'http' },
				calendar: {
					description: 'Calendars',
					driver: 'calendar',
					configuration: { calendars: { kind: 'text', many: true } }
				}
			},
			policies: {
				sync: {
					audience: 'system',
					description: 'Sync',
					grants: { customers: { queries: { default: {} } } }
				},
				instance: scoped('actor.instance'),
				own: scoped('actor.id')
			},
			exposures: {
				customers: {
					queries: { default: { customers: { fields: 'all' } } },
					syncs: {
						sheet: { with: 'file', parser: ['xlsx', 'csv'] },
						ofx: {
							with: 'file',
							parser: ['numbers', { type: 'application/vnd.intu.qfx', extensions: ['ofx'] }],
							partitions: 'books'
						},
						crm: { with: 'crm', policies: ['sync'], read: true, write: true },
						mirror: { with: 'crm', policies: ['sync', 'instance'], read: true },
						erp: { with: 'erp', policies: ['sync'], read: true },
						upload: { with: 'file', parser: ['csv'], policies: ['sync'] },
						bare: { with: 'crm', read: true },
						ghost: { with: 'crm', policies: ['ghost'], read: true },
						mine: { with: 'crm', policies: ['own'], read: true }
					}
				},
				events: {
					queries: { default: { events: { fields: 'all' } } },
					syncs: {
						calendar: {
							with: 'calendar',
							policies: ['sync'],
							partitions: 'calendars',
							read: true,
							write: true
						},
						typo: { with: 'calendar', policies: ['sync'], partitions: 'calendar', read: true }
					}
				}
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n).map((f) => `${f.code} ${f.message}`)
		).toEqual([
			'sync/file customers.ofx: a file sync runs on upload and export; partitions, report_observation and batch are remote options',
			"sync/parser customers.ofx: 'numbers' is no built-in parser (xlsx, csv, tsv, json, ics, txt)",
			"sync/parser customers.ofx: a custom parser lists its file extensions ('.ofx')",
			"sync/with customers.erp: with 'erp' is 'file' or an integration definition",
			"sync/file customers.upload: a file's rows enter as the member importing; policies are a remote sync's",
			'sync/policies customers.bare: policies: name at least one policy its pages are written as',
			"sync/policies customers.ghost: policies: there is no policy 'ghost'",
			"sync/policies customers.mine: policies: 'own' scopes by actor.*; a sync's pages are written as the system identity; only actor.instance matches",
			"sync/partitions events.typo: 'calendar' is no configuration field of 'calendar'"
		]);
	});
	it('a declared driver holds together and a webhook handler holds declared policies (integration/*)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			policies: { inbound: { audience: 'system', description: 'i', grants: {} } },
			integrations: {
				line: {
					description: 'LINE',
					driver: {
						name: 'line',
						read: 'deliveries',
						conversation: { kind: 'chat', handle: null, address: '{}' }
					}
				},
				shadow: { description: 's', driver: { name: 'http', read: 'cursor', request: 'http' } },
				twice: {
					description: 't',
					driver: {
						name: 'whatsapp',
						read: 'deliveries',
						conversation: { kind: 'chat', handle: null }
					}
				},
				loose: {
					description: 'l',
					driver: {
						name: 'loose',
						read: 'cursor',
						credential: true,
						conversation: { kind: 'chat', handle: null, address: '@' }
					}
				},
				hook: {
					description: 'h',
					driver: 'http',
					webhook: {
						verify: { scheme: 'standard', secret: 's' },
						policies: ['inbound', 'missing'],
						handle: true
					}
				},
				bare: {
					description: 'b',
					driver: 'http',
					webhook: { verify: { scheme: 'standard', secret: 's' }, handle: true }
				},
				often: { description: 'o', driver: 'http', every: 'often' },
				hasty: { description: 'h', driver: 'http', every: '1min' },
				steady: { description: 's', driver: 'http', every: '5min' }
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n).map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"integration/driver shadow: driver: 'http' is one of Fuselage's kinds; name it as a string or declare another name",
			"integration/driver twice: driver: 'whatsapp' is declared with another contract elsewhere; one name, one contract",
			"integration/driver loose: driver: a conversation is read as 'deliveries', and only a conversation is",
			'integration/driver loose: driver: a credential is sealed for requests; declare request or drop credential',
			"integration/driver loose: driver: a conversation's address names the handle as {}",
			"integration/webhook hook: webhook.policies: there is no policy 'missing'",
			'integration/webhook bare: webhook.handle holds declared policies: name them in webhook.policies',
			"integration/every often: every: 'often' is not a duration ('15min', '1h')",
			"integration/every hasty: every: '1min' is below the minimum cadence ('5min')"
		]);
	});
	it('an embedding origin is https://host[:port], for an app or kiosk (app/embed)', () => {
		const page = { title: 'P' };
		const m: EngineManifest = {
			...emptyManifest,
			policies: { lobby: { audience: 'kiosk', description: 'l', grants: {} } },
			apps: {
				lobby: {
					title: 'L',
					description: 'L',
					icon: 'x',
					shell: 'kiosk',
					policies: ['lobby'],
					pages: { home: page },
					embed: ['https://partner.example', 'https://partner.example:8443/path', 'https://a b']
				},
				shop: {
					title: 'S',
					description: 'S',
					icon: 'x',
					policies: 'admin',
					embed: ['https://*.example', 'https://partner.example'],
					pages: { home: page, open: page }
				}
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n).map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"app/embed lobby: embed: 'https://partner.example:8443/path' is an origin, https://host[:port] (no path, no wildcard)",
			"app/embed lobby: embed: 'https://a b' is an origin, https://host[:port] (no path, no wildcard)",
			"app/embed shop: embed: 'https://*.example' is an origin, https://host[:port] (no path, no wildcard)"
		]);
	});
	it('a visitor or kiosk reads only queries that list their fields and the label; a run names declared policies (access/visitor-grant, access/kiosk-grant, automation/policies)', () => {
		const page = { title: 'P' };
		const shop = { title: 'S', description: 'S', icon: 'x', pages: { home: page } };
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				items: {
					description: 'items',
					record_label: 'record.name',
					fields: { name: { kind: 'text' }, cost: { kind: 'int' } }
				}
			},
			exposures: {
				items: {
					queries: {
						default: { items: { fields: 'all' } },
						public: { items: { fields: ['name'] } },
						unlabelled: { items: { fields: ['cost'] } }
					},
					create: { columns: { items: ['name', 'cost'] } },
					delete: {}
				}
			},
			policies: {
				anyone: {
					audience: 'visitor',
					description: 'a',
					grants: { items: { queries: { public: {} } } }
				},
				wide: {
					audience: 'visitor',
					description: 'w',
					grants: { items: { queries: { default: {}, unlabelled: {} } } }
				},
				desk: {
					audience: 'kiosk',
					description: 'd',
					grants: { items: { queries: { public: {} }, create: {}, delete: {} } }
				}
			},
			apps: {
				shop: { ...shop, audience: { public: ['anyone', 'wide'] } },
				lobby: {
					title: 'L',
					description: 'L',
					icon: 'x',
					shell: 'kiosk',
					policies: ['desk'],
					pages: { home: page }
				}
			},
			automations: {
				orphan: { description: 'o', policies: ['nobody'] }
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n)
				.filter((f) => /^(access\/(visitor|kiosk)-grant|automation\/policies)$/.test(f.code))
				.map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"automation/policies orphan: policies: there is no policy 'nobody'",
			"access/visitor-grant wide: public in app 'shop': items: query 'default' reads every field; a visitor reads one that lists its fields",
			"access/visitor-grant wide: public in app 'shop': items: query 'unlabelled' lists the label (name)",
			"access/kiosk-grant desk: kiosk 'lobby': items.create lists its fields explicitly; a kiosk takes no open grant",
			"access/kiosk-grant desk: kiosk 'lobby': items: a kiosk never deletes"
		]);
	});
	it("a kiosk's page declares no policies of its own (kiosk/page-policy)", () => {
		const app = { title: 'K', description: 'K', icon: 'x' };
		const home = { title: 'Home' };
		const m: EngineManifest = {
			...emptyManifest,
			policies: {
				staff: { audience: 'member', description: 's', grants: {} },
				desk: { audience: 'kiosk', description: 'd', grants: {} },
				anyone: { audience: 'visitor', description: 'a', grants: {} }
			},
			apps: {
				floor: {
					...app,
					shell: 'kiosk',
					policies: ['desk'],
					pages: {
						home,
						setup: { title: 'Setup', policies: 'admin' },
						count: { title: 'Count', policies: ['desk'] }
					}
				},
				lobby: {
					...app,
					shell: 'kiosk',
					audience: { public: ['anyone'] },
					pages: { home: { ...home, policies: ['anyone'] } }
				},
				plain: { ...app, shell: 'kiosk', policies: ['desk'], pages: { home } },
				office: {
					...app,
					policies: ['staff'],
					pages: {
						home: { ...home, policies: ['staff'] },
						setup: { title: 'S', policies: 'admin' }
					}
				}
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n).map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"kiosk/page-policy floor: page 'setup' declares policies; a kiosk's pages open to the kiosk's own policies",
			"kiosk/page-policy floor: page 'count' declares policies; a kiosk's pages open to the kiosk's own policies",
			"kiosk/page-policy lobby: page 'home' declares policies; a kiosk's pages open to the kiosk's own policies"
		]);
	});
	it('a public policy starts nothing but calls whose output lists its fields, and holds no tools (access/visitor-grant, access/kiosk-grant)', () => {
		const app = { title: 'S', description: 'S', icon: 'x', pages: { home: { title: 'P' } } };
		const m: EngineManifest = {
			...emptyManifest,
			models: { deliveries: { description: 'd', fields: { number: { kind: 'text' } } } },
			policies: {
				runs: { audience: 'system', description: 'r', grants: {} },
				tracking: {
					audience: 'visitor',
					description: 't',
					grants: {}
				},
				desk: {
					audience: 'visitor',
					description: 'd',
					grants: {},
					tools: ['web_search']
				}
			},
			automations: {
				track: {
					mode: 'call',
					description: 't',
					output: { kind: 'object', fields: { number: { kind: 'text' } } },
					policies: ['runs'],
					starters: ['tracking', 'desk']
				},
				dump: {
					mode: 'call',
					description: 'd',
					output: { kind: 'object', fields: { delivery: { kind: 'row', of: 'deliveries' } } },
					policies: ['runs'],
					starters: ['tracking']
				},
				resync: { description: 'r', policies: ['runs'], starters: ['tracking'] }
			},
			apps: {
				shop: { ...app, audience: { public: ['tracking'] } },
				lobby: { ...app, shell: 'kiosk', audience: { public: ['desk'] } }
			}
		};
		expect(
			checkRules(m, { automations: [] }, (_r, n) => n)
				.filter((f) => f.code.startsWith('access/'))
				.map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"access/policy-tools desk: tools is only allowed on 'member' or 'system' policies (not 'visitor')",
			"access/automation resync: visitor policy 'tracking' may only start mode: 'call' automations",
			"access/visitor-grant tracking: public in app 'shop': automations: 'dump' answers a whole row; a visitor reads an output that lists its fields",
			"access/visitor-grant tracking: public in app 'shop': automations: 'resync' is a job; a visitor only calls a mode: 'call' automation",
			"access/kiosk-grant desk: kiosk 'lobby' (public audience): tools: a public kiosk policy holds no tools"
		]);
	});
	it.live('parses cron strings at build', () =>
		Effect.gen(function* () {
			for (const ok of [
				'0 2 * * *',
				'*/15 * * * *',
				'0 9-17 * * 1-5',
				'5,35 0 1 1,6 0',
				' @daily '
			])
				expect(Result.isSuccess(parse_cron(ok))).toBe(true);
			for (const bad of [
				'61 * * * *',
				'* * * *',
				'0 0 0 * *',
				'*/0 * * * *',
				'0 0 * 13 *',
				'5-1 * * * *',
				'*/60 * * * *',
				'@often'
			])
				expect(Result.isSuccess(parse_cron(bad))).toBe(false);
		}).pipe(Effect.provide(BunServices.layer))
	);
	it('refuses an automation holding a policy scoped by actor.* (check/actor-scoped-automation)', () => {
		const scoped = (v: string) => ({
			audience: 'system' as const,
			description: 'Own notes',
			grants: {
				notes: { queries: { default: { scopes: { notes: { owner: { eq: { var: v } } } } } } }
			}
		});
		const m: EngineManifest = {
			...emptyManifest,
			policies: { own: scoped('actor.id'), all: scoped('today') },
			automations: {
				mine: { description: 'Scoped', policies: ['own'] },
				every: { description: 'Unscoped', policies: ['all'] }
			}
		};
		expect(
			checkRules(m, { automations: ['mine', 'every'] }, (_r, n) => n)
				.filter((f) => f.code === 'check/actor-scoped-automation')
				.map((f) => f.message)
		).toEqual([
			"mine: policies: 'own' scopes by actor.*; an automation runs as the system identity; actor.* matches nothing"
		]);
	});
	describe('source rules', () => {
		const codes = (
			sources: Record<string, string>,
			m: EngineManifest = emptyManifest,
			files: Parameters<typeof sourceRules>[2] = []
		) =>
			sourceRules(m, new Map(Object.entries(sources)), files).map(
				(f) => `${f.code} ${f.path}:${f.line}`
			);
		it('a try around a yield* (check/try-yield)', () => {
			expect(
				codes({
					'src/lib/bad.ts':
						'export const f = function* (ctx) {\n\ttry {\n\t\tyield* ctx.query.o({});\n\t} catch {}\n};',
					'src/lib/good.ts':
						'export const f = function* (ctx) {\n\tyield* ctx.query.o({}).pipe(Effect.catch(() => Effect.void));\n\ttry { JSON.parse(s); } catch {}\n\ttry { run(function* () { yield* x; }); } catch {}\n};'
				})
			).toEqual(['check/try-yield src/lib/bad.ts:2']);
		});
		it('a read inside a row loop of any server module (check/read-in-loop)', () => {
			const loop =
				'export default model("o", { update: function* (changes, ctx) {\n\tfor (const c of changes) yield* ctx.query.o({});\n\tchanges.map(function* () { yield* ctx\n\t\t.query.o({}); });\n} });';
			const once =
				'export default model("o", { update: function* (changes, ctx) {\n\tconst all = yield* ctx.query.o({});\n\tfor (const c of yield* ctx.query.o({})) c;\n} });';
			expect(
				codes({
					'src/data/model/o/+model.ts': loop,
					'src/data/model/p/+model.ts': once,
					'src/lib/helper.ts': loop
				})
			).toEqual([
				'check/read-in-loop src/data/model/o/+model.ts:2',
				'check/read-in-loop src/data/model/o/+model.ts:3',
				'check/read-in-loop src/lib/helper.ts:2',
				'check/read-in-loop src/lib/helper.ts:3'
			]);
		});
		it('a write inside a loop without keyed external I/O (check/write-in-loop) and nested batched query (check/nested-batch-query)', () => {
			expect(
				codes({
					'src/automation/+bad.automation.ts':
						'export default automation({ body: function* (_, ctx) {\n\tfor (const x of xs) yield* ctx.update.o([x]);\n\tfor (const x of xs) { yield* ctx.request("x", {}); yield* ctx.update.o([x], { key: x.id }); }\n\tyield* ctx.query.o({ name: "default" }, function* (rows) {\n\t\tyield* ctx.query.p({ name: "default" }, function* (inner) { void inner; });\n\t});\n} });'
				})
			).toEqual([
				'check/nested-batch-query src/automation/+bad.automation.ts:5',
				'check/write-in-loop src/automation/+bad.automation.ts:2'
			]);
		});
		it('spots repeated Effect reads and commits and allows one bulk lookup and commit', () => {
			expect(
				codes({
					'src/lib/rates.ts': [
						'export function* apply(rows, ctx) {',
						'  yield* Effect.forEach(rows, row => ctx.query.rates({ name: "default", where: { id: row.id } }));',
						'  yield* Effect.forEach(rows, row => ctx.update.o([row]));',
						'  const rates = yield* ctx.query.rates({ name: "default", where: { id: { in: rows.map(r => r.id) } } });',
						'  yield* Effect.forEach(rows, row => ctx.transaction([ctx.update.o([row]), ctx.update.p([row])]));',
						'  return yield* ctx.transaction(rows.map(row => ctx.update.o([row])));',
						'}'
					].join('\n')
				})
			).toEqual([
				'check/read-in-loop src/lib/rates.ts:2',
				'check/write-in-loop src/lib/rates.ts:3',
				'check/write-in-loop src/lib/rates.ts:5'
			]);
		});
		it('distinguishes a single Effect value from iteration in a pipeline', () => {
			expect(
				codes({
					'src/lib/effects.ts': [
						'export function* apply(rows, ctx) {',
						'  yield* ctx.query.rates({ name: "default" }).pipe(Effect.flatMap(result => ctx.update.o(result.rows)));',
						'  yield* rows.pipe(Effect.forEach(row => ctx.update.o([row]), { concurrency: 2 }));',
						'  yield* Effect.reduce(rows, 0, (total, row) => ctx.query.rates({ name: "default", where: { id: row.id } }));',
						'}'
					].join('\n')
				})
			).toEqual([
				'check/read-in-loop src/lib/effects.ts:4',
				'check/write-in-loop src/lib/effects.ts:3'
			]);
		});
		it('distinguishes groups of keys from a point lookup disguised as a list', () => {
			expect(
				codes({
					'src/lib/groups.ts': [
						'export function* apply(groups, ctx) {',
						'  yield* Effect.forEach(groups, ids => ctx.query.rows({ name: "default", where: { id: { in: ids } } }));',
						'  yield* Effect.forEach(groups, items => ctx.query.rows({ name: "default", where: { id: { in: items.map(x => x.id) } } }));',
						'  yield* Effect.forEach(groups, row => ctx.query.rows({ name: "default", where: { id: { in: [row.id] } } }));',
						'  yield* Effect.forEach(groups, items => ctx.query.rows({ name: "default", where: { or: items.map(x => ({id: x.id})) } }));',
						'}'
					].join('\n')
				})
			).toEqual(['check/read-in-loop src/lib/groups.ts:4']);
		});
		it('set ?? before (check/set-before)', () => {
			expect(
				codes({
					'src/lib/bad.ts': 'const x = c.set.total ?? c.before.total;',
					'src/lib/good.ts':
						'const x = c.after.total; const y = c.set.total ?? d.before.total; const z = c.set.a ?? c.before.b;'
				})
			).toEqual(['check/set-before src/lib/bad.ts:1']);
		});
		it('two writes with nothing yielded between them, not two arms of one if or ?: nor after an exiting branch (check/write-split)', () => {
			expect(
				codes({
					'src/lib/bad.ts':
						'export const f = function* (ctx) {\n\tif (a) yield* ctx.update.x([]);\n\tif (b) yield* ctx.update.y([]);\n};',
					'src/lib/good.ts':
						'export const f = function* (ctx) {\n\tyield* ctx.transaction([ctx.update.x([]), ctx.update.y([])]);\n\tyield* ctx.query.o({});\n\tif (a) yield* ctx.update.x([]);\n\telse yield* ctx.update.y([]);\n\tyield* ctx.query.o({});\n\tyield* ctx.update.z([]);\n};',
					'src/lib/either.ts':
						'export const f = function* (ctx) {\n\tconst r = a ? yield* ctx.update.x([]) : yield* ctx.update.y([]);\n};',
					'src/lib/early.ts':
						'export const f = function* (ctx) {\n\tif (a) {\n\t\tyield* ctx.update.x([]);\n\t\treturn;\n\t}\n\tyield* ctx.update.y([]);\n};'
				})
			).toEqual(['check/write-split src/lib/bad.ts:3']);
		});
		it('validates time trigger and write trigger manifest rules', () => {
			const m: EngineManifest = {
				...emptyManifest,
				policies: { p: { audience: 'system', description: 'P', grants: {} } },
				models: {
					tasks: {
						description: 'Tasks',
						fields: {
							due_on: { kind: 'date' },
							status: { kind: 'enum', values: ['open', 'done'] }
						}
					}
				},
				automations: {
					bad_batch: {
						description: 'Batch without write trigger',
						policies: ['p'],
						on: [{ model: 'tasks', at: 'due_on' }],
						batch: '2s'
					},
					bad_enters: {
						description: 'Enters without where',
						policies: ['p'],
						on: [{ model: 'tasks', changed: ['status'], enters: true }]
					},
					bad_time: {
						description: 'Bad time field and offset',
						policies: ['p'],
						on: [{ model: 'tasks', at: 'due_on', time: '25:00', grain: '0s' }]
					}
				}
			};
			expect(
				checkRules(m, { automations: ['bad_batch', 'bad_enters', 'bad_time'] }, (_, name) => name)
					.map((f) => `${f.code}:${f.path}`)
					.sort()
			).toEqual([
				'automation/time:bad_time',
				'automation/time:bad_time',
				'automation/write:bad_batch',
				'automation/write:bad_enters'
			]);
		});
		it('catches invalid <Chart of="model"> measures and bare-string order_by arrays', () => {
			const m: EngineManifest = {
				...emptyManifest,
				models: {
					invoices: {
						description: 'Invoices',
						fields: { amount: { kind: 'decimal', scale: 2 }, status: { kind: 'text' } }
					}
				}
			};
			expect(
				codes(
					{
						'src/app/finance/+dash.page.svelte':
							'<script lang="ts">\n\tconst q = { order_by: ["created_at"] };\n\tconst ok = { order_by: [{ created_at: "desc" }] };\n</script>\n<Chart {ctx} of="invoices" x="status" y="amount" />\n<Chart {ctx} of="invoices" x="status" y="sum.amount" />\n<Chart {ctx} of="invoices" x="status" y={["count", "bad"]} />'
					},
					m
				)
			).toEqual([
				'check/order-by-shape src/app/finance/+dash.page.svelte:2',
				'check/chart-measure src/app/finance/+dash.page.svelte:5',
				'check/chart-measure src/app/finance/+dash.page.svelte:7'
			]);
		});
		it('flags multiple simultaneous tables/boards in one region while allowing branches, snippets and overlays (check/single-data-view)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': [
						'<Stack>',
						'\t<Table of="a" />',
						'\t<Table of="b" />',
						'</Stack>'
					].join('\n'),
					'src/app/a/+split.page.svelte': [
						'<Split>',
						'\t<Table of="a" />',
						'\t<Board of="b" />',
						'</Split>'
					].join('\n'),
					'src/app/a/+seq-if.page.svelte': [
						'{#if showA}<Table of="a" />{/if}',
						'{#if showB}<Board of="b" />{/if}'
					].join('\n'),
					'src/app/a/+both-branches.page.svelte': [
						'{#if locked}',
						'\t<Table of="a" />',
						'\t<Table of="b" />',
						'{:else}',
						'\t<Table of="c" />',
						'\t<Board of="d" />',
						'{/if}'
					].join('\n'),
					'src/app/a/+good-branches.page.svelte': [
						'{#if locked}',
						'\t<Table of="snapshot" />',
						'{:else if boardMode}',
						'\t<Board of="live" />',
						'{:else}',
						'\t<Table of="live" />',
						'{/if}'
					].join('\n'),
					'src/app/a/+good-tabs.page.svelte': [
						'{#snippet first()}<Table of="a" />{/snippet}',
						'{#snippet second()}<Board of="b" />{/snippet}',
						'<Tabs items={[{ id: "a", content: first }, { id: "b", content: second }]} />'
					].join('\n'),
					'src/app/a/+good-overlay.page.svelte': [
						'<Table of="a">{#snippet row_detail()}<Table of="lines" />{/snippet}</Table>',
						'<Sheet open><Table of="picker" /></Sheet>',
						'<Dialog open><Board of="mini" /></Dialog>'
					].join('\n'),
					'src/app/a/+suppressed.page.svelte': [
						'<Table of="a" />',
						'<!-- repository-health:allow check/single-data-view -- intentional split comparison -->',
						'<Table of="b" />'
					].join('\n')
				})
			).toEqual([
				'check/single-data-view src/app/a/+bad.page.svelte:3',
				'check/single-data-view src/app/a/+split.page.svelte:3',
				'check/single-data-view src/app/a/+seq-if.page.svelte:2',
				'check/single-data-view src/app/a/+both-branches.page.svelte:3',
				'check/single-data-view src/app/a/+both-branches.page.svelte:6'
			]);
		});
		it('flags <Chart> inside <Bound size="viewport"> (check/chart-viewport)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': [
						'<Bound size="viewport">',
						'\t<Chart of="x" x="a" y="count" />',
						'</Bound>',
						'<Bound size="viewport">',
						'\t<Stack><Chart of="y" x="a" y="count" /></Stack>',
						'</Bound>'
					].join('\n'),
					'src/app/a/+good.page.svelte': [
						'<Bound size="fill"><Chart of="x" x="a" y="count" /></Bound>',
						'<Bound><Chart of="x" x="a" y="count" /></Bound>',
						'<Chart of="x" x="a" y="count" />',
						'<Bound size="viewport"><Sheet open><Chart of="x" x="a" y="count" /></Sheet></Bound>',
						'<!-- repository-health:allow check/chart-viewport -- full-bleed chart view -->',
						'<Bound size="viewport"><Chart of="x" x="a" y="count" /></Bound>'
					].join('\n')
				})
			).toEqual([
				'check/chart-viewport src/app/a/+bad.page.svelte:2',
				'check/chart-viewport src/app/a/+bad.page.svelte:5'
			]);
		});
		it('flags raw typography classes, bold tags outside prose, arbitrary sizes and role+leading pairs (check/typography-tokens)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': [
						'<p class="font-semibold">A</p>',
						'<p class="font-bold">B</p>',
						'<p>Total: <b>$100</b></p>',
						'<p>Note: <strong>Important</strong></p>',
						'<h2 class="text-lg">C</h2>',
						'<h2 class="text-2xl">D</h2>',
						'<span class="text-[13px]">E</span>',
						'<span class="text-meta leading-tight">F</span>',
						'<span class="leading-none text-heading">G</span>',
						'<span class:font-bold={active}>H</span>',
						'<span class={cn("text-xl", active && "text-foreground")}>I</span>',
						'<span class={{ "text-3xl": big }}>J</span>',
						'<h1 class="text-marketing-title">K</h1>',
						'<h2 class="text-title">L</h2>',
						'<p class="text-section">M</p>',
						'<h1 class="text-display">N</h1>'
					].join('\n'),
					'src/app/a/+good.page.svelte': [
						'<p class="text-sm font-medium">A</p>',
						'<span class="text-meta text-muted-foreground">B</span>',
						'<span class="text-sm leading-5">C</span>',
						'<h2 class="text-heading">D</h2>',
						'<p class="text-metric">42</p>',
						'<div class="prose"><p>Read <b>this</b> and <strong>that</strong>.</p></div>',
						'<Markdown><strong>Bold in markdown</strong></Markdown>',
						'<ReadonlyMarkdown><b>Bold in markdown</b></ReadonlyMarkdown>',
						'<!-- repository-health:allow typography-tokens -- intentional emphasis -->',
						'<p class="font-bold">Allowed</p>'
					].join('\n')
				})
			).toEqual([
				'check/typography-tokens src/app/a/+bad.page.svelte:1',
				'check/typography-tokens src/app/a/+bad.page.svelte:2',
				'check/typography-tokens src/app/a/+bad.page.svelte:3',
				'check/typography-tokens src/app/a/+bad.page.svelte:4',
				'check/typography-tokens src/app/a/+bad.page.svelte:5',
				'check/typography-tokens src/app/a/+bad.page.svelte:6',
				'check/typography-tokens src/app/a/+bad.page.svelte:7',
				'check/typography-tokens src/app/a/+bad.page.svelte:8',
				'check/typography-tokens src/app/a/+bad.page.svelte:9',
				'check/typography-tokens src/app/a/+bad.page.svelte:10',
				'check/typography-tokens src/app/a/+bad.page.svelte:11',
				'check/typography-tokens src/app/a/+bad.page.svelte:12',
				'check/typography-tokens src/app/a/+bad.page.svelte:13',
				'check/typography-tokens src/app/a/+bad.page.svelte:14',
				'check/typography-tokens src/app/a/+bad.page.svelte:15',
				'check/typography-tokens src/app/a/+bad.page.svelte:16'
			]);
		});
		it('flags raw indicator unicode glyphs in markup (check/raw-unicode-icons)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': [
						'<span>▲ 4.2%</span>',
						'<span>{up ? "▲" : "▼"}</span>',
						'<Badge label="⚠ Overdue" />',
						'<p>ℹ Info</p>'
					].join('\n'),
					'src/app/a/+good.page.svelte': [
						'<script lang="ts">// ▲ ▼ ℹ ⚠ in script comment</script>',
						'<!-- ▲ ▼ ℹ ⚠ in html comment -->',
						'<Icon icon="lucide:triangle-alert" />',
						'<!-- repository-health:allow check/raw-unicode-icons -- literal symbol legend -->',
						'<span>▲</span>'
					].join('\n')
				})
			).toEqual([
				'check/raw-unicode-icons src/app/a/+bad.page.svelte:1',
				'check/raw-unicode-icons src/app/a/+bad.page.svelte:2',
				'check/raw-unicode-icons src/app/a/+bad.page.svelte:2',
				'check/raw-unicode-icons src/app/a/+bad.page.svelte:3',
				'check/raw-unicode-icons src/app/a/+bad.page.svelte:4'
			]);
		});
		it('flags raw <select> elements in workspace markup (check/raw-select)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': '<select><option>A</option></select>',
					'src/app/a/+good.page.svelte': [
						'<!-- <select> -->',
						'<Select options={[]} />',
						'<Combobox options={[]} />',
						'<!-- repository-health:allow check/raw-select -- native file picker fallback -->',
						'<select><option>B</option></select>'
					].join('\n')
				})
			).toEqual(['check/raw-select src/app/a/+bad.page.svelte:1']);
		});
		it('flags fixed self-sizing classes on Input, Combobox, TimeInput and Bound (check/self-sized-control)', () => {
			expect(
				codes({
					'src/app/a/+bad.page.svelte': [
						'<Input class="w-40" />',
						'<Combobox class="min-w-48" />',
						'<TimeInput class="h-10" />',
						'<Bound class="h-[42rem]" />',
						'<Bound class="min-h-96 max-h-[80dvh]" />',
						'<Input class="w-[240px]" />',
						'<Input class="sm:w-32" />'
					].join('\n'),
					'src/app/a/+good.page.svelte': [
						'<Input class="min-w-0 w-full" />',
						'<Combobox class="max-w-96" />',
						'<Bound size="fill" clip class="relative rounded-md border" />',
						'<div class="w-40 h-10"><Icon class="h-4 w-4" /></div>',
						'<!-- repository-health:allow check/self-sized-control -- fixed pin box -->',
						'<Input class="w-24" />'
					].join('\n')
				})
			).toEqual([
				'check/self-sized-control src/app/a/+bad.page.svelte:1',
				'check/self-sized-control src/app/a/+bad.page.svelte:2',
				'check/self-sized-control src/app/a/+bad.page.svelte:3',
				'check/self-sized-control src/app/a/+bad.page.svelte:4',
				'check/self-sized-control src/app/a/+bad.page.svelte:5',
				'check/self-sized-control src/app/a/+bad.page.svelte:6',
				'check/self-sized-control src/app/a/+bad.page.svelte:7'
			]);
		});
		it('enforces scroll ownership and inset under AppShell variant="full" (check/scroll-ownership)', () => {
			expect(
				codes({
					'src/app/a/+wrap-tabs.page.svelte': [
						'<Scroll name="x" size="fill" inset>',
						'\t<Tabs items={[]} />',
						'</Scroll>'
					].join('\n'),
					'src/app/a/+wrap-form.page.svelte': [
						'<Scroll name="x" size="fill" inset>',
						'\t{#if ready}<Form of="a" />{/if}',
						'</Scroll>'
					].join('\n'),
					'src/app/a/+wrap-table.page.svelte': [
						'<Scroll name="x" size="fill" inset>',
						'\t<Stack><Table of="a" /></Stack>',
						'</Scroll>'
					].join('\n'),
					'src/app/a/+no-inset.page.svelte': [
						'<AppShell variant="full">',
						'\t{#snippet actions()}<Combobox />{/snippet}',
						'\t<Scroll name="x" size="fill"><Stack /></Scroll>',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+good-embedded.page.svelte': [
						'<AppShell variant="full">',
						'\t<Scroll name="x" size="fill" inset>',
						'\t\t<Stack>',
						'\t\t\t<Table of={rows} embedded />',
						'\t\t\t<Sheet open><Table of="b" /></Sheet>',
						'\t\t</Stack>',
						'\t</Scroll>',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+good-viewport.page.svelte': [
						'<AppShell variant="full">',
						'\t<Scroll name="x" size="fill" inset>',
						'\t\t<Stack>',
						'\t\t\t<Bound size="viewport"><Table of="a" /></Bound>',
						'\t\t</Stack>',
						'\t</Scroll>',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+good-axis-x.page.svelte': [
						'<Scroll name="wide" axis="x"><table></table></Scroll>',
						'<AppShell><Scroll name="y" size="fill"><Stack /></Scroll></AppShell>'
					].join('\n'),
					'src/app/a/+suppressed.page.svelte': [
						'<AppShell variant="full">',
						'\t<!-- repository-health:allow check/scroll-ownership -- edge-to-edge canvas -->',
						'\t<Scroll name="x" size="fill"><Stack /></Scroll>',
						'</AppShell>'
					].join('\n')
				})
			).toEqual([
				'check/scroll-ownership src/app/a/+wrap-tabs.page.svelte:2',
				'check/scroll-ownership src/app/a/+wrap-form.page.svelte:2',
				'check/scroll-ownership src/app/a/+wrap-table.page.svelte:2',
				'check/scroll-ownership src/app/a/+no-inset.page.svelte:3'
			]);
		});
		it('flags <AppShell variant="full"> wrapping a single <Table> body (check/app-shell-inset)', () => {
			expect(
				codes({
					'src/app/a/+bad-direct.page.svelte': [
						'<AppShell variant="full">',
						'\t{#snippet actions()}<Combobox />{/snippet}',
						'\t<Table of="orders" />',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+bad-if.page.svelte': [
						'<AppShell variant="full">',
						'\t{#if empty}<EmptyState />{:else}<Table of="orders" />{/if}',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+bad-key.page.svelte': [
						'<AppShell variant="full">',
						'\t{#key scope}<Table of="orders" />{/key}',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+good-default.page.svelte': '<AppShell><Table of="orders" /></AppShell>',
					'src/app/a/+good-page.page.svelte':
						'<AppShell variant="page"><Table of="orders" /></AppShell>',
					'src/app/a/+good-bound.page.svelte':
						'<AppShell variant="full"><Bound size="fill" inset><Table of="orders" /></Bound></AppShell>',
					'src/app/a/+good-tabs.page.svelte': [
						'<AppShell variant="full">',
						'\t{#snippet list()}<Table of="orders" />{/snippet}',
						'\t<Tabs items={[{ id: "list", content: list }]} />',
						'</AppShell>'
					].join('\n'),
					'src/app/a/+good-suppressed.page.svelte': [
						'<!-- repository-health:allow check/app-shell-inset -- custom full-bleed matrix -->',
						'<AppShell variant="full"><Table of="matrix" /></AppShell>'
					].join('\n')
				})
			).toEqual([
				'check/app-shell-inset src/app/a/+bad-direct.page.svelte:1',
				'check/app-shell-inset src/app/a/+bad-if.page.svelte:1',
				'check/app-shell-inset src/app/a/+bad-key.page.svelte:1'
			]);
		});
		it('flags raw untranslated text nodes and visible string props in multi-language workspaces (check/untranslated-text)', () => {
			const multi: EngineManifest = {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh'] }
			};
			const enOnly: EngineManifest = {
				...emptyManifest,
				workspace: { tz: 'UTC', locale: 'en', languages: ['en'] }
			};
			const page = {
				'src/app/a/+bad.page.svelte': [
					'<Section name="fx-overview" icon="lucide:globe" title="Raw English">',
					'\t<p>Visible raw text</p>',
					'\t<Input placeholder="Search orders" aria-label="Filter input" />',
					'\t<p>{ctx.t("orders.title")}</p>',
					'\t<p>USD / SGD · 100%</p>',
					'\t<p>42.5 ha · 400 nm · 12 ms</p>',
					'\t<Map label="name" rows={[]} />',
					'\t<code>Raw code example</code>',
					'\t<pre>Preformatted text</pre>',
					'\t<svg><text>SVG Label</text></svg>',
					'\t<span aria-hidden="true">Hidden label</span>',
					'\t<!-- fuselage-check:allow untranslated-text -->',
					'\t<p>Allowed Brand Name</p>',
					'\t<Button variant="full" size="fill" type="button" href="/app/sales" />',
					'</Section>'
				].join('\n')
			};
			expect(codes(page, multi)).toEqual([
				'check/untranslated-text src/app/a/+bad.page.svelte:1',
				'check/untranslated-text src/app/a/+bad.page.svelte:2',
				'check/untranslated-text src/app/a/+bad.page.svelte:3',
				'check/untranslated-text src/app/a/+bad.page.svelte:3'
			]);
			// English-only workspaces are not flagged
			expect(codes(page, enOnly)).toEqual([]);
		});
		it('flags unformatted numeric/date columns and adjacent currency+amount pairs on controlled <Table> (check/controlled-table-kinds)', () => {
			expect(
				codes({
					'src/app/a/+bad-pair.page.svelte': [
						'<Table',
						'\tof={rows}',
						'\tcolumns={[',
						"\t\t{ field: 'currency', label: 'Currency' },",
						"\t\t{ field: 'amount', label: 'Amount', align: 'end' }",
						'\t]}',
						'/>'
					].join('\n'),
					'src/app/a/+bad-bare.page.svelte': [
						'<Table',
						'\tof={rows}',
						"\tcolumns={['name', 'amount', { field: 'due_date', label: 'Due' }, { field: 'rate', label: 'Rate' }]}",
						'/>'
					].join('\n'),
					'src/app/a/+bad-script.page.svelte': [
						'<script lang="ts">',
						"\tconst cols = $derived([{ field: 'currency', label: 'Ccy' }, { field: 'balance', label: 'Balance' }, { field: 'created_at', label: 'Created' }]);",
						'</script>',
						'<Table of={rows} columns={cols} />'
					].join('\n'),
					'src/app/a/+good-model.page.svelte':
						"<Table of=\"invoices\" columns={['currency', 'amount', 'due_date']} />",
					'src/app/a/+good-typed.page.svelte': [
						'<Table',
						'\tof={rows}',
						'\tcolumns={[',
						"\t\t{ field: 'name', label: 'Name' },",
						"\t\t{ field: 'amount', label: 'Amount', kind: { kind: 'money', currency: 'USD' } },",
						"\t\t{ field: 'due_date', label: 'Due', kind: { kind: 'date' } },",
						"\t\t{ field: 'rate', label: 'Rate', cell: rateCell },",
						"\t\t{ field: 'total', label: 'Total', align: 'end' }",
						'\t]}',
						'/>'
					].join('\n'),
					'src/app/a/+good-suppressed.page.svelte': [
						'<!-- fuselage-check:allow controlled-table-kinds -->',
						"<Table of={rows} columns={['currency', 'amount', 'date']} />"
					].join('\n')
				})
			).toEqual([
				'check/controlled-table-kinds src/app/a/+bad-pair.page.svelte:5',
				'check/controlled-table-kinds src/app/a/+bad-bare.page.svelte:3',
				'check/controlled-table-kinds src/app/a/+bad-bare.page.svelte:3',
				'check/controlled-table-kinds src/app/a/+bad-bare.page.svelte:3',
				'check/controlled-table-kinds src/app/a/+bad-script.page.svelte:2',
				'check/controlled-table-kinds src/app/a/+bad-script.page.svelte:2'
			]);
		});
		it('a host-only @norbital-ai/fuselage entry does not resolve for workspace code', () => {
			expect(() => workspaceEntry('@norbital-ai/fuselage/engine')).toThrow(/no workspace entry/);
			expect(() => workspaceEntry('@norbital-ai/fuselage/protocol')).toThrow(/no workspace entry/);
			for (const id of [
				'@norbital-ai/fuselage',
				'@norbital-ai/fuselage/errors',
				'@norbital-ai/fuselage/page',
				'@norbital-ai/fuselage/pure'
			])
				expect(() => workspaceEntry(id)).not.toThrow();
		});
	});
	it('validates integration/scope and access/personal-connection rules', () => {
		const valid: EngineManifest = {
			...emptyManifest,
			workspace: {
				...emptyManifest.workspace,
				personal_connections: [
					{ type: 'personal_whatsapp', policies: ['sales'] },
					{ type: 'personal_email', policies: ['sales'] }
				]
			},
			integrations: {
				gcal: {
					description: 'Personal calendar',
					driver: 'calendar',
					scope: 'personal',
					policies: ['sales']
				},
				desk_mail: { description: 'Shared desk mailbox', driver: 'email' },
				erp: { description: 'ERP', driver: 'http' }
			},
			policies: {
				sales: { audience: 'member', description: 'Sales', grants: {} },
				guest: { audience: 'external', description: 'External', grants: {} }
			}
		};
		const run = (m: EngineManifest) =>
			checkRules(m, { automations: [] }, (role, name) => name || role).filter(
				(f) => f.code === 'integration/scope' || f.code === 'access/personal-connection'
			);
		expect(run(valid)).toEqual([]);
		expect(
			run({
				...valid,
				integrations: {
					...valid.integrations,
					erp: { description: 'ERP', driver: 'http', scope: 'personal' }
				}
			}).map((f) => f.code)
		).toEqual(['integration/scope']);
		expect(
			run({
				...valid,
				integrations: {
					...valid.integrations,
					gcal: {
						description: 'Personal calendar',
						driver: 'calendar',
						scope: 'personal',
						policies: ['guest', 'missing']
					}
				},
				workspace: {
					...valid.workspace,
					// a workspace integration is never a member's own: the built-in shared channels included
					personal_connections: [
						{ type: 'desk_mail', policies: ['sales'] },
						{ type: 'telegram', policies: ['sales'] },
						{ type: 'whatsapp', policies: ['sales'] },
						{ type: 'email', policies: ['sales'] },
						{ type: 'ghost', policies: ['guest', 'missing'] }
					]
				}
			}).map((f) => f.message)
		).toEqual([
			"gcal: personal integration policy 'guest' must have audience 'member'",
			"gcal: policies names unknown policy 'missing'",
			"workspace: 'desk_mail' is not a personal integration",
			"workspace: 'telegram' is not a personal integration",
			"workspace: 'whatsapp' is not a personal integration",
			"workspace: 'email' is not a personal integration",
			"workspace: 'ghost' is not a personal integration",
			"workspace: personal_connections 'ghost' policy 'guest' must have audience 'member'",
			"workspace: personal_connections 'ghost' names unknown policy 'missing'"
		]);
	});

	it('enforces explicit non-empty title, description, valid type, and uniqueness on workspace.connections', () => {
		const valid: EngineManifest = {
			...emptyManifest,
			workspace: {
				...emptyManifest.workspace,
				connections: [
					{
						type: 'email',
						title: 'Supplier Inbox',
						description: 'Receives supplier change notices.'
					}
				]
			}
		};
		const run = (m: EngineManifest) =>
			checkRules(m, { automations: [] }, (role, name) => name || role).filter(
				(f) => f.code === 'access/workspace-connection'
			);
		expect(run(valid)).toEqual([]);
		expect(
			run({
				...valid,
				workspace: {
					...valid.workspace,
					connections: [
						{ type: 'email', title: '   ', description: 'Valid desc' },
						{ type: 'email', title: 'Dup', description: '' },
						{ type: 'ghost', title: 'Ghost', description: 'Unknown' },
						{ type: 'personal_email', title: 'My mail', description: 'A member’s own mailbox' }
					]
				}
			}).map((f) => f.message)
		).toEqual([
			"workspace: connection 'email' must declare a non-empty title",
			"workspace: connection 'email' is declared more than once",
			"workspace: connection 'email' must declare a non-empty description",
			"workspace: 'ghost' is not a workspace integration (a personal one belongs in workspace.personal_connections)",
			"workspace: 'personal_email' is not a workspace integration (a personal one belongs in workspace.personal_connections)"
		]);
	});

	it('grades evaluation CPU at reference speed: a thread slowed by load is not over budget', () => {
		// unloaded: the reference ran at speed, the module's CPU stands
		expect(evaluationCpuMs(80, 7)).toBe(80);
		expect(evaluationCpuMs(120, 7)).toBe(120);
		// a busy machine ran the same thread 2.5× slower: the same module still measures 80 ms
		expect(evaluationCpuMs(200, 17.5)).toBe(80);
		// a faster thread than the reference is never graded up
		expect(evaluationCpuMs(80, 3)).toBe(80);
	});

	it('flags ctx.query() and ctx.history() called inline in Svelte markup or awaited in $derived (check/inline-query)', () => {
		const check = (source: string) =>
			sourceRules(emptyManifest, new Map([['src/lib/View.svelte', source]]), []).filter(
				(f) => f.code === 'check/inline-query'
			);

		// inline {#await ctx.query(...)} and {#await ctx.history(...)}
		expect(
			check(`
				<script lang="ts">let { ctx, id } = $props();</script>
				{#await ctx.query.items({ name: 'default', where: { id: { eq: id } } })}<p>...</p>{:then r}{r.items.rows.length}{/await}
				{#await ctx.history('items', id)}<p>...</p>{:then h}{h.length}{/await}
			`)
		).toHaveLength(2);

		// direct markup expressions and {@const}
		expect(
			check(`
				<script lang="ts">let { ctx, items } = $props();</script>
				<p>{ctx.query.items({ name: 'default' }).current?.items.rows.length}</p>
				{#each items as item (item.id)}
					{@const row = ctx.query.items({ name: 'default', where: { id: { eq: item.id } } })}
					<span>{row.current?.items.rows[0]?.id}</span>
				{/each}
			`)
		).toHaveLength(2);

		// inline await inside $derived
		expect(
			check(`
				<script lang="ts">
					let { ctx, id } = $props();
					const data = $derived(await ctx.query.items({ name: 'default', where: { id: { eq: id } } }));
				</script>
				<p>{data.items.rows.length}</p>
			`)
		).toHaveLength(1);

		// allowed: bound in <script> ($derived or top-level), or one-shot await inside event handler
		expect(
			check(`
				<script lang="ts">
					let { ctx, id } = $props();
					const items = $derived(ctx.query.items({ name: 'default', where: { id: { eq: id } } }));
					const history = $derived(ctx.history('items', id));
					async function loadOnce() { return await ctx.query.items({ name: 'default', limit: 1 }); }
				</script>
				<p>{items.current?.items.rows.length ?? 0} / {history.current?.length ?? 0}</p>
				<button onclick={async () => { await ctx.query.items({ name: 'default', limit: 1 }); }}>Check</button>
			`)
		).toEqual([]);
	});

	it('flags plain text fields compared against closed literals in index/check predicates (schema/text-should-be-enum)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				orders: {
					description: 'Orders',
					fields: {
						status_text: { kind: 'text' },
						tier_text: { kind: 'text' },
						real_enum: { kind: 'enum', values: ['open', 'closed'] },
						email_text: { kind: 'text', format: 'email' },
						policy_text: { kind: 'text', format: 'policy' },
						body_md: { kind: 'text', format: 'markdown' },
						empty_only: { kind: 'text' },
						nullable_text: { kind: 'text', optional: true },
						other_text: { kind: 'text' }
					},
					indexes: [
						{ on: ['status_text'], where: { status_text: { eq: 'open' } } },
						{ on: ['real_enum'], where: { real_enum: { eq: 'open' } } },
						{ on: ['email_text'], where: { email_text: { eq: 'ops@example.com' } } },
						{ on: ['policy_text'], where: { policy_text: { eq: 'sales_rep' } } },
						{ on: ['body_md'], where: { body_md: { eq: '# Heading' } } },
						{ on: ['empty_only'], where: { empty_only: { eq: '' } } },
						{ on: ['nullable_text'], where: { nullable_text: { is_null: false } } }
					],
					check: {
						valid_tier: {
							or: [
								{ tier_text: { in: ['gold', 'silver'] } },
								{ other_text: { eq: { field: 'email_text' } } }
							]
						}
					}
				}
			}
		};
		const found = checkRules(m, { automations: [] }, (_r, n) => n).filter(
			(f) => f.code === 'schema/text-should-be-enum'
		);
		expect(found.map((f) => f.message)).toEqual([
			"orders: status_text: text field compared against closed literal(s) ('open'); declare it { kind: 'enum', values: ['open'] }",
			"orders: tier_text: text field compared against closed literal(s) ('gold', 'silver'); declare it { kind: 'enum', values: ['gold', 'silver'] }"
		]);
	});

	it('flags >= 6 all-optional object/custom fields beside a sibling enum (schema/flat-optional-custom-field)', () => {
		const sixOptional = {
			a: { kind: 'text', optional: true },
			b: { kind: 'text', optional: true },
			c: { kind: 'int', optional: true },
			d: { kind: 'bool', optional: true },
			e: { kind: 'date', optional: true },
			f: { kind: 'text', optional: true }
		} as const;
		const m: EngineManifest = {
			...emptyManifest,
			custom_fields: {
				flat_bag: {
					description: 'Flat optional bag',
					shape: { kind: 'object', fields: sixOptional }
				},
				mixed_bag: {
					description: 'Has one required inner field',
					shape: {
						kind: 'object',
						fields: { ...sixOptional, req: { kind: 'text' } }
					}
				}
			},
			models: {
				bad_direct: {
					description: 'Direct flat object beside enum',
					fields: {
						kind: { kind: 'enum', values: ['a', 'b'] },
						details: { kind: 'object', fields: sixOptional }
					}
				},
				bad_custom: {
					description: 'Custom flat object beside enum',
					fields: {
						log_kind: { kind: 'enum', values: ['fuel', 'service'] },
						payload: { kind: 'custom', of: 'flat_bag' }
					}
				},
				ok_no_enum: {
					description: 'No sibling enum',
					fields: {
						details: { kind: 'object', fields: sixOptional }
					}
				},
				ok_five_fields: {
					description: 'Fewer than 6 optional fields',
					fields: {
						kind: { kind: 'enum', values: ['a', 'b'] },
						details: {
							kind: 'object',
							fields: {
								a: { kind: 'text', optional: true },
								b: { kind: 'text', optional: true },
								c: { kind: 'text', optional: true },
								d: { kind: 'text', optional: true },
								e: { kind: 'text', optional: true }
							}
						}
					}
				},
				ok_required_inner: {
					description: 'Not all optional',
					fields: {
						kind: { kind: 'enum', values: ['a', 'b'] },
						payload: { kind: 'custom', of: 'mixed_bag' }
					}
				},
				ok_union: {
					description: 'Discriminated union',
					fields: {
						kind: { kind: 'enum', values: ['a', 'b'] },
						details: {
							kind: 'union',
							by: 'kind',
							arms: { a: { x: { kind: 'text' } }, b: { y: { kind: 'int' } } }
						}
					}
				},
				allowed_address: {
					description: 'Allowed optional address beside enum',
					fields: {
						status: { kind: 'enum', values: ['active', 'inactive'] },
						address: { kind: 'object', fields: sixOptional }
					}
				}
			}
		};
		const found = sourceRules(
			m,
			new Map([
				[
					'src/data/model/bad_direct/+model.ts',
					"export default model('bad_direct', { fields: { kind: { kind: 'enum', values: ['a', 'b'] }, details: { kind: 'object', fields: {} } } });"
				],
				[
					'src/data/model/bad_custom/+model.ts',
					"export default model('bad_custom', { fields: { log_kind: { kind: 'enum', values: ['fuel', 'service'] }, payload: { kind: 'custom', of: 'flat_bag' } } });"
				],
				[
					'src/data/model/allowed_address/+model.ts',
					"// fuselage-check:allow flat-optional-custom-field -- optional postal address\nexport default model('allowed_address', { fields: { status: { kind: 'enum', values: ['active', 'inactive'] }, address: { kind: 'object', fields: {} } } });"
				]
			]),
			[]
		).filter((f) => f.code === 'schema/flat-optional-custom-field');
		expect(found.map((f) => f.path)).toEqual([
			'src/data/model/bad_direct/+model.ts',
			'src/data/model/bad_custom/+model.ts'
		]);
		expect(found[0]?.message).toContain("kind: 'union'");
		expect(found[1]?.message).toContain("by: 'log_kind'");
	});

	it('flags unknown static <Field name="..."> in +representation.svelte (check/unknown-field-name)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				orders: {
					description: 'Orders',
					fields: { title: { kind: 'text' } },
					computed: { display_code: { kind: 'text', expr: { field: 'title' } } }
				},
				order_lines: {
					description: 'Order lines',
					fields: { qty: { kind: 'int' } }
				},
				customers: {
					description: 'Customers',
					fields: { name: { kind: 'text' } }
				}
			},
			relationships: {
				'orders.customer': { to: 'customers' },
				'order_lines.order': { to: 'orders', inverse: 'lines', owned: true }
			}
		};
		const found = sourceRules(
			m,
			new Map([
				[
					'src/data/model/orders/+representation.svelte',
					[
						'<Field {ctx} name="title" />',
						'<Field {ctx} name="display_code" />',
						'<Field {ctx} name="customer" />',
						'<Field {ctx} name="lines" />',
						'<Field {ctx} name="order_lines" />',
						'<Field {ctx} name="created_at" />',
						'<Field {ctx} name={dynamicName} />',
						'<Field {ctx} name="ghost_field" />',
						'<!-- fuselage-check:allow unknown-field-name -->',
						'<Field {ctx} name="suppressed_field" />',
						'<Form {ctx} of={{ automation: "close_order" }}><Field {ctx} name="reason" /></Form>'
					].join('\n')
				],
				[
					'src/data/model/orders/order_lines/+representation.svelte',
					['<Field {ctx} name="qty" />', '<Field {ctx} name="missing_col" />'].join('\n')
				]
			]),
			[]
		).filter((f) => f.code === 'check/unknown-field-name');
		expect(found.map((f) => `${f.path}:${f.line}`)).toEqual([
			'src/data/model/orders/+representation.svelte:8',
			'src/data/model/orders/order_lines/+representation.svelte:2'
		]);
	});

	it('flags throw statements directly inside generator bodies in server files (check/throw-in-body)', () => {
		const found = sourceRules(
			emptyManifest,
			new Map([
				[
					'src/data/model/orders/+model.ts',
					[
						'function plainHelper(x: number) { if (x < 0) throw new Error("ok in plain fn"); }',
						'export default model("orders", {',
						'\tcreate: function* (rows, ctx) {',
						'\t\tconst mapped = rows.map((r) => { if (!r) throw new Error("ok in arrow callback"); return r; });',
						'\t\tif (mapped.length === 0) throw new Error("bad in generator");',
						'\t\t// fuselage-check:allow throw-in-body',
						'\t\tthrow new Error("suppressed");',
						'\t}',
						'});'
					].join('\n')
				],
				[
					'src/automation/+sync.automation.ts',
					[
						'export default automation({',
						'\trun: function* (_, ctx) {',
						'\t\tconst runInner = Effect.gen(function* () {',
						'\t\t\tthrow new Error("bad in Effect.gen");',
						'\t\t});',
						'\t\treturn yield* runInner;',
						'\t}',
						'});'
					].join('\n')
				],
				[
					'src/data/model/orders/+erp.sync.ts',
					[
						'export default sync("orders", "erp", {',
						'\tread: function* () {',
						'\t\tthrow new Error("bad in sync generator");',
						'\t}',
						'});'
					].join('\n')
				]
			]),
			[]
		).filter((f) => f.code === 'check/throw-in-body');
		expect(found.map((f) => `${f.path}:${f.line}`)).toEqual([
			'src/data/model/orders/+model.ts:5',
			'src/automation/+sync.automation.ts:4',
			'src/data/model/orders/+erp.sync.ts:3'
		]);
	});

	it('flags discarded yield*/await write outcomes in Svelte files (check/write-outcome-ignored)', () => {
		const found = sourceRules(
			emptyManifest,
			new Map([
				[
					'src/app/sales/+orders.page.svelte',
					[
						'<script lang="ts">',
						'\tfunction save() {',
						'\t\treturn Effect.gen(function* () {',
						'\t\t\tyield* ctx.update.orders([]);',
						'\t\t\tconst outcome = yield* ctx.update.orders([]);',
						'\t\t\tyield* ctx.update.orders([]).pipe(Effect.tap(() => Effect.void));',
						'\t\t\t// fuselage-check:allow write-outcome-ignored',
						'\t\t\tyield* ctx.delete.orders([]);',
						'\t\t\treturn yield* ctx.create.orders([]);',
						'\t\t});',
						'\t}',
						'\tasync function saveAsync() {',
						'\t\tawait ctx.update.orders([]);',
						'\t\tconst res = await ctx.update.orders([]);',
						'\t\thandle(await ctx.update.orders([]));',
						'\t}',
						'</script>'
					].join('\n')
				],
				[
					'src/data/model/orders/+representation.svelte',
					[
						'<script lang="ts">',
						'\tconst run = function* () {',
						'\t\tif (ready) yield* ctx.update.orders([]);',
						'\t};',
						'</script>'
					].join('\n')
				],
				[
					'src/automation/+job.automation.ts',
					'export default automation({ run: function* (_, ctx) { yield* ctx.update.orders([]); } });'
				]
			]),
			[]
		).filter((f) => f.code === 'check/write-outcome-ignored');
		expect(found.map((f) => `${f.path}:${f.line}`)).toEqual([
			'src/app/sales/+orders.page.svelte:4',
			'src/app/sales/+orders.page.svelte:13',
			'src/data/model/orders/+representation.svelte:3'
		]);
	});

	it('flags unreferenced message keys while respecting literals, template prefixes, manifest, conventions and suppression (check/unused-message-key)', () => {
		const m: EngineManifest = {
			...emptyManifest,
			models: {
				orders: {
					description: 'Orders',
					fields: { title: { kind: 'text' } },
					messages: { unique_code: 'errors.duplicate_code' }
				}
			},
			apps: {
				sales: {
					title: 'app.sales.title',
					description: 'Sales',
					icon: 'lucide:box',
					policies: 'admin',
					pages: { home: { title: 'app.sales.home' } }
				}
			},
			messages: {
				'app.sales.title': 'Sales',
				'app.sales.home': 'Home',
				'models.orders.label': 'Orders',
				'models.orders.fields.title': 'Title',
				Save: 'Save',
				'errors.duplicate_code': 'Duplicate code',
				'errors.not_found': 'Not found',
				'btn.submit': 'Submit',
				'markup.heading': 'Heading',
				'orphan.suppressed': 'Suppressed',
				'orphan.unused': 'Never referenced',
				'models.orders.fields.removed_field': 'Stale field',
				'apps.sales.stale_tab': 'Stale app key'
			}
		};
		const catalog = [
			"import { messages } from '@norbital-ai/fuselage';",
			'export default messages({',
			"\t'app.sales.title': 'Sales',",
			"\t'app.sales.home': 'Home',",
			"\t'models.orders.label': 'Orders',",
			"\t'models.orders.fields.title': 'Title',",
			"\t'Save': 'Save',",
			"\t'errors.duplicate_code': 'Duplicate code',",
			"\t'errors.not_found': 'Not found',",
			"\t'btn.submit': 'Submit',",
			"\t'markup.heading': 'Heading',",
			'\t// fuselage-check:allow unused-message-key',
			"\t'orphan.suppressed': 'Suppressed',",
			"\t'orphan.unused': 'Never referenced',",
			"\t'models.orders.fields.removed_field': 'Stale field',",
			"\t'apps.sales.stale_tab': 'Stale app key'",
			'});'
		].join('\n');
		const found = sourceRules(
			m,
			new Map([
				['src/i18n/+messages.ts', catalog],
				[
					'src/app/sales/+home.page.svelte',
					[
						'<script lang="ts">',
						"\tconst label = ctx.t('btn.submit');",
						'\tconst err = (code: string) => ctx.t(`errors.${code}`);',
						'</script>',
						"<h1>{ctx.t('markup.heading')}</h1>"
					].join('\n')
				]
			]),
			[{ role: 'messages', name: '', path: 'src/i18n/+messages.ts' }]
		).filter((f) => f.code === 'check/unused-message-key');
		expect(found.map((f) => `${f.path}:${f.line} ${f.message}`)).toEqual([
			"src/i18n/+messages.ts:14 src/i18n/+messages.ts:14: message key 'orphan.unused' is never referenced in workspace sources",
			"src/i18n/+messages.ts:15 src/i18n/+messages.ts:15: message key 'models.orders.fields.removed_field' is never referenced in workspace sources",
			"src/i18n/+messages.ts:16 src/i18n/+messages.ts:16: message key 'apps.sales.stale_tab' is never referenced in workspace sources"
		]);
		// When m.messages is absent, no check/unused-message-key findings are emitted
		expect(
			sourceRules(emptyManifest, new Map([['src/lib/a.ts', 'export const x = 1;']]), []).filter(
				(f) => f.code === 'check/unused-message-key'
			)
		).toEqual([]);
	});

	it("a sync's label is a convention key of the model that declares the sync (check/unused-message-key)", () => {
		const m: EngineManifest = {
			...emptyManifest,
			models: { orders: { description: 'Orders', fields: { title: { kind: 'text' } } } },
			exposures: {
				orders: {
					queries: { default: { orders: { fields: 'all' } } },
					syncs: { sheet: { with: 'file' } }
				}
			},
			messages: {
				'models.orders.syncs.sheet.label': 'Order sheet',
				'models.orders.syncs.gone.label': 'No such sync'
			}
		};
		const catalog = [
			"import { messages } from '@norbital-ai/fuselage';",
			'export default messages({',
			"\t'models.orders.syncs.sheet.label': 'Order sheet',",
			"\t'models.orders.syncs.gone.label': 'No such sync'",
			'});'
		].join('\n');
		expect(
			sourceRules(m, new Map([['src/i18n/+messages.ts', catalog]]), [
				{ role: 'messages', name: '', path: 'src/i18n/+messages.ts' }
			])
				.filter((f) => f.code === 'check/unused-message-key')
				.map((f) => f.message)
		).toEqual([
			"src/i18n/+messages.ts:4: message key 'models.orders.syncs.gone.label' is never referenced in workspace sources"
		]);
	});

	it('flags untranslated declaration slots and undeclared msg() keys in multi-language workspaces', () => {
		const basePath = 'src/i18n/+messages.ts';
		const zhPath = 'src/i18n/+zh.messages.ts';
		const files: Discovered[] = [
			{ role: 'workspace', name: '', path: 'src/+workspace.ts' },
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath },
			{ role: 'model', name: 'products', path: 'src/data/model/products/+model.ts' },
			{ role: 'automation', name: 'sync', path: 'src/automation/+sync.automation.ts' },
			{ role: 'integration_definition', name: 'erp', path: 'src/integration/erp/+integration.ts' },
			{ role: 'group', name: 'ops', path: 'src/app/ops/+group.ts' },
			{ role: 'custom_field', name: 'sku', path: 'src/data/custom_field/sku/+custom_field.ts' },
			{ role: 'app', name: 'ops', path: 'src/app/ops/+app.ts' }
		];
		const sources = new Map<string, string>([
			[basePath, `export default messages({ 'ok.key': 'OK', 'notice.ready': 'Ready {name}' });`],
			[zhPath, `export default messages({ 'ok.key': '正常', 'notice.ready': '就绪 {name}' });`],
			[
				'src/automation/+sync.automation.ts',
				`const n = msg('notice.ready', { name: 'A' }); const bad = msg('notice.missing');`
			]
		]);
		const multi: EngineManifest = {
			...emptyManifest,
			workspace: {
				tz: 'UTC',
				locale: 'en',
				languages: ['en', 'zh'],
				connections: [{ type: 'email', title: 'Raw Conn', description: 'Raw Conn Desc' }],
				secrets: { api_key: { label: 'Raw Secret Label', description: 'Raw Secret' } }
			},
			models: {
				products: {
					description: 'Raw Model Desc',
					fields: { name: { kind: 'text' } },
					search: {
						text: ['name'],
						indexes: {
							by_name: {
								description: 'Raw Index Desc',
								dim: 3,
								metric: 'cosine',
								input: { q: { kind: 'text' } }
							}
						}
					}
				}
			},
			automations: {
				sync: { description: 'Raw Auto Desc', policies: ['admin'] }
			},
			integrations: {
				erp: { description: 'Raw Int Desc', driver: 'http' }
			},
			groups: {
				ops: {
					title: 'Raw Group Title',
					description: 'Raw Group Desc',
					icon: 'lucide:box',
					default_child: 'ops'
				}
			},
			custom_fields: {
				sku: { description: 'sku', label: 'Raw CF Label', shape: { kind: 'text' } }
			},
			apps: {
				ops: {
					title: 'ok.key',
					description: 'ok.key',
					icon: 'lucide:box',
					policies: 'admin',
					pages: { home: { title: 'ok.key', section: 'Raw Section' } }
				}
			}
		};
		const found = messageRules(files, sources, multi).map((f) => f.message);
		expect(found).toEqual(
			expect.arrayContaining([
				expect.stringContaining("message key 'notice.missing'"),
				expect.stringContaining("description 'Raw Model Desc'"),
				expect.stringContaining("indexes.by_name.description 'Raw Index Desc'"),
				expect.stringContaining("description 'Raw Auto Desc'"),
				expect.stringContaining("description 'Raw Int Desc'"),
				expect.stringContaining("title 'Raw Group Title'"),
				expect.stringContaining("description 'Raw Group Desc'"),
				expect.stringContaining("connections[0].title 'Raw Conn'"),
				expect.stringContaining("connections[0].description 'Raw Conn Desc'"),
				expect.stringContaining("api_key.label 'Raw Secret Label'"),
				expect.stringContaining("api_key.description 'Raw Secret'"),
				expect.stringContaining("label 'Raw CF Label'"),
				expect.stringContaining("pages.home.section 'Raw Section'")
			])
		);
		expect(found).toHaveLength(13);
	});

	it('catches untranslated expressions, structured props, spreads, helpers, toast and ctx.notify while allowing runtime values', () => {
		const multi: EngineManifest = {
			...emptyManifest,
			workspace: { tz: 'UTC', locale: 'en', languages: ['en', 'zh'] },
			messages: {
				'ui.ok': 'OK',
				'ui.unit': 'Unit',
				'ui.hello': 'Hello {who}',
				'notice.title': 'Sync alert',
				'notice.desc': 'Failed for {name}',
				'notice.open': 'Open'
			}
		};
		const page = [
			'<script lang="ts">',
			'\tlet { ctx, row, items, cond, count, failure } = $props();',
			"\tconst rawVar = 'Untranslated var';",
			"\tlet reassigned = ctx.t('ui.ok');",
			"\treassigned = 'Reassigned prose';",
			"\tconst helper = (x: string) => x ? ctx.t('ui.ok') : 'Helper fallback';",
			"\tconst baseToolbar = { description: 'Hidden spread desc' };",
			'\tconst mergedToolbar = { ...baseToolbar, ...(cond ? { description: ctx.t("ui.ok") } : {}) };',
			"\tconst badToast = () => toast.error('Saved failed');",
			"\tconst okToast = () => { toast.error(failure.message); toast.success(ctx.t('ui.ok')); };",
			"\tconst banner = $derived.by(() => (cond ? { tone: 'danger', title: ctx.t('ui.ok') } : null));",
			"\tconst colsByTab = { open: ['external_code', 'unit'], closed: ['external_code'] } as const;",
			"\tlet loadState = $state<'idle' | { error: string }>('idle');",
			'\tloadState = { error: failure.message };',
			'</script>',
			"<p>{'Literal expr'}</p>",
			"<p>{row.name ?? 'Unnamed'}</p>",
			'<p>{`${row.name} (inactive)`}</p>',
			"<p>{cond ? ctx.t('ui.ok') : 'Bad branch'}</p>",
			'<p>{rawVar}</p>',
			'<p>{reassigned}</p>',
			'<p>{helper(row.name)}</p>',
			"<p>{ctx.t('ui.hello', { who: 'Static param' })}</p>",
			"<Table of=\"products\" columns={['external_code', { field: 'unit', label: 'Raw Col' }]} toolbar={mergedToolbar} />",
			'{#each items as item}',
			"\t{@const tag = item.label ?? 'No tag'}",
			'\t<span>{tag}</span>',
			'{/each}',
			'<!-- Clean runtime values, separators, technical props and ctx.t -->',
			'<p>{banner?.title}</p>',
			'<p>{row.name}</p>',
			'<p>{failure.message}</p>',
			"<p>{row.code ?? '—'}</p>",
			"<p>{`${ctx.t('ui.ok')} (${count})`}</p>",
			'<p>{`${row.code} · ${row.name}`}</p>',
			'<Table of="products" icon="lucide:box" class="text-sm" columns={[\'external_code\', { field: \'unit\', label: ctx.t(\'ui.unit\') }]} />',
			'<Table of="products" columns={colsByTab[cond ? "open" : "closed"]} />',
			"<Picker {ctx} of=\"sys_user\" label={['name', 'email']} />",
			'<p>{typeof loadState === "object" ? loadState.error : ""}</p>'
		].join('\n');
		const auto = [
			'export default automation({',
			'\tbody: function* (input, ctx) {',
			"\t\tyield* ctx.notify({ title: 'Raw notice title', description: 'Raw notice body', link: { label: 'Open now', href: '/' }, to: [] });",
			"\t\tyield* ctx.notify({ title: 'notice.title', description: msg('notice.desc', { name: input.code }), link: { label: 'notice.open', href: '/' }, to: [] });",
			'\t}',
			'});'
		].join('\n');
		const found = sourceRules(
			multi,
			new Map([
				['src/app/ops/+home.page.svelte', page],
				['src/automation/+alert.automation.ts', auto]
			]),
			[]
		).filter((f) => f.code === 'check/untranslated-text');
		expect(found.map((f) => `${f.path}:${f.line}`)).toEqual([
			'src/app/ops/+home.page.svelte:9',
			'src/app/ops/+home.page.svelte:16',
			'src/app/ops/+home.page.svelte:17',
			'src/app/ops/+home.page.svelte:18',
			'src/app/ops/+home.page.svelte:19',
			'src/app/ops/+home.page.svelte:3',
			'src/app/ops/+home.page.svelte:5',
			'src/app/ops/+home.page.svelte:6',
			'src/app/ops/+home.page.svelte:23',
			'src/app/ops/+home.page.svelte:24',
			'src/app/ops/+home.page.svelte:7',
			'src/app/ops/+home.page.svelte:26',
			'src/automation/+alert.automation.ts:3',
			'src/automation/+alert.automation.ts:3',
			'src/automation/+alert.automation.ts:3'
		]);
		// Single-language workspace stays silent
		expect(
			sourceRules(
				{ ...multi, workspace: { tz: 'UTC', locale: 'en', languages: ['en'] } },
				new Map([
					['src/app/ops/+home.page.svelte', page],
					['src/automation/+alert.automation.ts', auto]
				]),
				[]
			).filter((f) => f.code === 'check/untranslated-text')
		).toEqual([]);
	});

	it('flags banned layout, margin, viewport, dark:, motion and primitive classes (check/banned-layout-class)', () => {
		const page = [
			'<div class="mt-2 space-y-4">A</div>',
			'<div class="h-screen dark:bg-black">B</div>',
			'<div class="transition-all ease-in scale-0 break-all">C</div>',
			'<div class="md:grid-cols-2 sm:flex">D</div>',
			'<Stack class="flex gap-2">E</Stack>',
			'<Grid class="grid-cols-3">F</Grid>',
			'<Bound class="w-[20rem] flex">G</Bound>',
			'<!-- fuselage-check:allow banned-layout-class -- legacy canvas -->',
			'<div class="mt-4 h-screen">Allowed</div>',
			'<div class="overflow-hidden transition-colors ease-in-out scale-95">Clean</div>',
			'<Stack gap="sm" class="bg-card border">Clean primitive</Stack>',
			'<Frame ratio="square" class="shrink-0 overflow-hidden absolute">Clean frame</Frame>'
		].join('\n');
		const found = sourceRules(
			emptyManifest,
			new Map([['src/app/ops/+home.page.svelte', page]]),
			[]
		).filter((f) => f.code === 'check/banned-layout-class');
		expect(found.map((f) => f.line)).toEqual([1, 2, 2, 3, 4, 5, 6, 7]);
	});

	it('flags form-structure anti-patterns and Scroll wrapping Board or Scroll (check/form-structure, check/scroll-ownership)', () => {
		const page = [
			'<Stack><Label>Name</Label><Input /></Stack>',
			'<Inline><TimeInput /><TimeInput /></Inline>',
			'<Inline><FieldControl label="A"><TimeInput /></FieldControl><FieldControl label="B"><TimeInput /></FieldControl></Inline>',
			'<Form><Grid><Field name="a" /></Grid></Form>',
			'<Form><Grid minimum="card"><Surface><FieldControl label="A"><Input /></FieldControl></Surface></Grid></Form>',
			'<Form><Grid minimum="compact"><Field name="a" /></Grid></Form>',
			'<Form><Grid tracks={2}><Field name="a" /></Grid></Form>',
			'<Split><Form><Grid><Field name="a" /></Grid></Form></Split>',
			'<Stack><Label>Options</Label><Checkbox /><Checkbox /></Stack>',
			'<Stack><TimeInput /><TimeInput /></Stack>',
			'{#if a}<Inline><TimeInput /></Inline>{:else}<Inline><TimeInput /></Inline>{/if}',
			'<!-- fuselage-check:allow form-structure -- bespoke picker -->',
			'<Stack><Label>Allowed</Label><Input /></Stack>',
			'<Scroll name="a"><Board {ctx} of="orders" /></Scroll>',
			'<Scroll name="outer"><Scroll name="inner"><div /></Scroll></Scroll>',
			'<Scroll name="outer"><Scroll name="strip" axis="x"><div /></Scroll></Scroll>',
			'<Scroll name="outer"><Popover.Content><Scroll name="menu"><div /></Scroll></Popover.Content></Scroll>'
		].join('\n');
		const findings = sourceRules(
			emptyManifest,
			new Map([['src/app/ops/+home.page.svelte', page]]),
			[]
		);
		expect(findings.filter((f) => f.code === 'check/form-structure').map((f) => f.line)).toEqual([
			1, 2, 3, 4
		]);
		expect(findings.filter((f) => f.code === 'check/scroll-ownership').map((f) => f.line)).toEqual([
			14, 15
		]);
	});

	it('statically enforces mobile input ergonomics, raw input/textarea avoidance, touch-safe hover reveals, and collapse guards', () => {
		const page = [
			'<input type="text" />',
			'<textarea></textarea>',
			'<input type="hidden" value="ok" />',
			'<input type="file" accept=".csv" />',
			'<Input type="number" />',
			'<Input type="search" />',
			'<Input type="email" />',
			'<Input type="number" inputmode="decimal" min={-10} />',
			'<Input type="number" inputmode="decimal" min={0} />',
			'<Input type="search" enterkeyhint="search" />',
			'<Input type="email" autocapitalize="none" />',
			'<button class="opacity-0 group-hover:opacity-100">X</button>',
			'<button data-hover-reveal class="opacity-0 group-hover:opacity-100">X</button>',
			'<div ondblclick={() => {}}>row</div>',
			'<div onclick={() => {}} ondblclick={() => {}}>row</div>',
			'<Columns count={3} collapse="none"><Field name="a" /></Columns>',
			'<Columns count={3} collapse="compact"><Field name="a" /></Columns>',
			'<Grid minimum="compact" data-metrics><Combobox /></Grid>',
			'<span class="text-metric truncate">123</span>',
			'<Picker class="w-64" />'
		].join('\n');
		const findings = sourceRules(
			emptyManifest,
			new Map([['src/app/ops/+mobile.page.svelte', page]]),
			[]
		);
		expect(findings.filter((f) => f.code === 'check/raw-input').map((f) => f.line)).toEqual([1, 2]);
		expect(findings.filter((f) => f.code === 'check/input-ergonomics').map((f) => f.line)).toEqual([
			5, 6, 7, 8
		]);
		expect(
			findings.filter((f) => f.code === 'check/hover-only-affordance').map((f) => f.line)
		).toEqual([12, 14]);
		expect(
			findings.filter((f) => f.code === 'check/mobile-layout-collapse').map((f) => f.line)
		).toEqual([16, 18, 19]);
		expect(
			findings.filter((f) => f.code === 'check/self-sized-control').map((f) => f.line)
		).toEqual([20]);
	});

	it('flags empty newly generated migration data steps while preserving legacy history and comment edge cases (check/empty-migration-data-step)', () => {
		const found = migrationFileRules([
			{
				name: '0002_schema.sql',
				sql: [
					'-- step data:orders.payload (data)',
					'-- action-required: write an idempotent UPDATE transform over orders here',
					'/* TODO backfill */',
					'-- step check:orders.payload (validating)',
					'do $$ begin end $$;',
					'-- step data:orders.comment_trap (data)',
					'-- action-required: write an idempotent UPDATE transform over orders here',
					'-- note /* not a block comment start',
					'update "orders" set "filled" = \'{}\'::jsonb where "filled" is null;',
					'-- closing */ marker',
					'-- step data:orders.noop (data)',
					'-- action-required: write an idempotent UPDATE transform over orders here',
					'-- accept: data:orders.noop',
					'-- step data:orders.legacy (data)',
					'-- Transform them here (an UPDATE over orders)'
				].join('\n')
			}
		]);
		expect(found.map((f) => `${f.code} ${f.path}:${f.line}`)).toEqual([
			'check/empty-migration-data-step migrations/0002_schema.sql:1'
		]);
	});

	it('flags sync-unchanged, cron-polling, cron-missing-rest and wasteful ai-infer-mode with zero false positives on non-cursor, DB-free, windowed, dynamic-zone, annual or notify jobs', () => {
		const m: EngineManifest = {
			...emptyManifest,
			integrations: {
				erp: { description: 'ERP', driver: 'http' },
				crm: { description: 'CRM', driver: 'http' },
				rates: { description: 'Rates', driver: 'http' },
				cal: { description: 'Calendar', driver: 'calendar' },
				mail: { description: 'Mail', driver: 'email' }
			},
			exposures: {
				orders: {
					queries: { default: { orders: { fields: 'all' } } },
					syncs: {
						erp: { with: 'erp', read: true, policies: ['sync'] },
						crm: { with: 'crm', read: true, policies: ['sync'] },
						rates: { with: 'rates', read: true, policies: ['sync'] },
						cal: { with: 'cal', read: true, policies: ['sync'] },
						mail: { with: 'mail', read: true, policies: ['sync'] },
						csv: { with: 'file', read: true }
					}
				}
			},
			automations: {
				poll: {
					description: 'Poll',
					policies: ['desk'],
					on: [{ cron: '*/5 * * * *', rest: '24h' }]
				},
				windowed: {
					description: 'Windowed',
					policies: ['desk'],
					on: [{ cron: '*/10 9 * * 1', rest: '24h' }]
				},
				sweep: { description: 'Sweep', policies: ['desk'], on: [{ cron: '0 2 * * *' }] },
				sweep_rest: {
					description: 'Rest',
					policies: ['desk'],
					on: [{ cron: '0 2 * * *', rest: '24h' }]
				},
				annual: { description: 'Annual', policies: ['desk'], on: [{ cron: '0 0 1 1 *' }] },
				dynamic_zone: {
					description: 'Zone',
					policies: ['desk'],
					on: [{ cron: '0 2 * * *', zone: { model: 'sites', field: 'tz' } }]
				},
				notify_alert: { description: 'Alert', policies: ['desk'], on: [{ cron: '0 8 * * *' }] },
				digest: { description: 'Digest', policies: ['desk'], on: [{ cron: '0 9 * * *' }] },
				suppressed: { description: 'Suppressed', policies: ['desk'], on: [{ cron: '*/5 * * * *' }] }
			}
		};
		const sources = new Map<string, string>([
			[
				'src/data/model/orders/+erp.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nexport default sync('orders', 'erp', { with: 'erp', read: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); return { rows: [] }; } });"
			],
			[
				'src/data/model/orders/+crm.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nimport { pull } from './barrel.ts';\nexport default sync('orders', 'crm', { with: 'crm', read: pull });"
			],
			['src/data/model/orders/barrel.ts', "export { pull } from './helper.ts';"],
			[
				'src/data/model/orders/helper.ts',
				"export function* pull(input, ctx) { if (input.local_unchanged) return { rows: [] }; yield* ctx.query.orders({ name: 'default' }); return { rows: [] }; }"
			],
			[
				'src/data/model/orders/+rates.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nexport default sync('orders', 'rates', { with: 'rates', read: function* () { return { rows: [] }; } });"
			],
			[
				'src/data/model/orders/+cal.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nexport default sync('orders', 'cal', { with: 'cal', read: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); return { rows: [] }; } });"
			],
			[
				'src/data/model/orders/+mail.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nexport default sync('orders', 'mail', { with: 'mail', read: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); return { rows: [] }; } });"
			],
			[
				'src/data/model/orders/+csv.sync.ts',
				"import { sync } from '@norbital-ai/fuselage';\nexport default sync('orders', 'csv', { with: 'file', read: function* () { return { rows: [] }; } });"
			],
			[
				'src/automation/+poll.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '*/5 * * * *', rest: '24h' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			],
			[
				'src/automation/+windowed.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '*/10 9 * * 1', rest: '24h' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			],
			[
				'src/automation/+sweep.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 2 * * *' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'hi', output: { kind: 'text' } }); yield* ctx.ai.sys_2.infer({ mode: 'single', prompt: 'hi', output: { kind: 'text' } }); yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'hi', tools: ['read'] }); yield* ctx.ai.sys_2.infer({ mode: 'multi', prompt: 'hi', files: [] }); } });"
			],
			[
				'src/automation/+sweep_rest.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 2 * * *', rest: '24h' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			],
			[
				'src/automation/+annual.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 0 1 1 *' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			],
			[
				'src/automation/+dynamic_zone.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 2 * * *', zone: { model: 'sites', field: 'tz' } }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			],
			[
				'src/automation/+notify_alert.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 8 * * *' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); yield* ctx.notify({ title: 'alert', to: [] }); } });"
			],
			[
				'src/automation/+digest.automation.ts',
				"import { automation } from '@norbital-ai/fuselage';\nexport default automation({ on: [{ cron: '0 9 * * *' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); yield* ctx.send('wa', { to: 'x', text: 'hi' }); } });"
			],
			[
				'src/automation/+suppressed.automation.ts',
				"// Comment mentioning automation (foo) does not shift declaration line\nimport { automation } from '@norbital-ai/fuselage';\n// fuselage-check:allow cron-polling cron-missing-rest -- intentional heartbeat\nexport default automation({ on: [{ cron: '*/5 * * * *' }], policies: ['desk'], run: function* (_i, ctx) { yield* ctx.query.orders({ name: 'default' }); } });"
			]
		]);
		const found = sourceRules(m, sources, []).filter((f) =>
			[
				'check/sync-unchanged',
				'check/cron-polling',
				'check/cron-missing-rest',
				'check/ai-infer-mode'
			].includes(f.code)
		);
		expect(found.map((f) => `${f.code} ${f.path}:${f.line}`).toSorted()).toEqual([
			'check/ai-infer-mode src/automation/+sweep.automation.ts:2',
			'check/cron-missing-rest src/automation/+sweep.automation.ts:2',
			'check/cron-polling src/automation/+poll.automation.ts:2',
			'check/sync-unchanged src/data/model/orders/+erp.sync.ts:2'
		]);
	});

	it('validates RFC 0002 policy audience, reserved names, tools, extends DAG, and surface-owned admission', () => {
		const page = { title: 'Home' };
		const baseApp = { title: 'App', description: 'App', icon: 'lucide:box', pages: { home: page } };
		const valid: EngineManifest = {
			...emptyManifest,
			workspace: {
				tz: 'UTC',
				locale: 'en',
				signup: { via: ['email'], policies: ['customer'] },
				limits: {
					lead: { read: '100/min', act: '50/min' }
				}
			},
			models: {
				orders: {
					description: 'Orders',
					record_label: 'record.code',
					fields: { code: { kind: 'text' } }
				}
			},
			exposures: {
				orders: {
					queries: {
						default: { orders: { fields: 'all' } },
						public_list: { orders: { fields: ['code'] } }
					},
					create: { columns: { orders: ['code'] } },
					syncs: {
						erp: { with: 'erp', read: true, policies: ['sys_sync'], starters: ['staff'] }
					}
				}
			},
			integrations: {
				erp: { description: 'ERP', driver: 'http' }
			},
			policies: {
				staff: {
					audience: 'member',
					description: 'Staff',
					grants: { orders: { queries: { default: {} }, create: {} } },
					tools: ['web_search']
				},
				lead: {
					audience: 'member',
					extends: ['staff'],
					description: 'Lead',
					grants: {}
				},
				customer: { audience: 'external', description: 'Customer', grants: {} },
				anon: {
					audience: 'visitor',
					description: 'Visitor',
					grants: { orders: { queries: { public_list: {} } } }
				},
				terminal: {
					audience: 'kiosk',
					description: 'Kiosk',
					grants: { orders: { queries: { public_list: {} } } }
				},
				sys_sync: {
					audience: 'system',
					description: 'System',
					grants: { orders: { queries: { default: {} } } },
					tools: ['http']
				}
			},
			apps: {
				ops: {
					...baseApp,
					policies: ['staff', 'lead'],
					pages: {
						home: { title: 'Home', policies: ['lead'] },
						admin_only: { title: 'Admin', policies: 'admin' }
					}
				},
				admin_app: { ...baseApp, policies: 'admin' },
				portal: { ...baseApp, audience: 'external', policies: ['customer'] },
				site: { ...baseApp, audience: { public: ['anon'], external: ['customer'] } },
				counter: { ...baseApp, shell: 'kiosk', policies: ['terminal'], launchers: ['staff'] }
			},
			automations: {
				lookup: {
					mode: 'call',
					description: 'Lookup',
					output: { kind: 'object', fields: { ok: { kind: 'bool' } } },
					policies: ['sys_sync'],
					starters: ['anon', 'staff', 'customer', 'terminal']
				},
				nightly: {
					description: 'Nightly',
					policies: ['sys_sync'],
					starters: ['staff', 'customer', 'terminal']
				}
			}
		};
		expect(
			checkRules(valid, { automations: ['lookup', 'nightly'] }, (r, n) => `${r}:${n}`)
		).toEqual([]);
		// `lead` inherits read + create from `staff` via `extends`, so `limits.lead.read` and `limits.lead.act` are reachable!
		expect(
			checkAdvice(valid, (r, n) => `${r}:${n}`).filter((f) => f.code === 'limits/unused-target')
		).toEqual([]);

		// Schema-level rejections: missing/invalid audience and missing/empty app policies fail decode_projected_manifest
		const baseProjected = Object.fromEntries(
			Object.entries(valid).filter(([key]) => key !== 'needs')
		);
		expect(
			Result.isFailure(
				decode_projected_manifest({
					...baseProjected,
					policies: {
						...valid.policies,
						bad_aud: { audience: 'bogus', description: 'Bad audience', grants: {} }
					}
				})
			)
		).toBe(true);
		expect(
			Result.isFailure(
				decode_projected_manifest({
					...baseProjected,
					apps: { no_policies: baseApp }
				})
			)
		).toBe(true);
		expect(
			Result.isFailure(
				decode_projected_manifest({
					...baseProjected,
					apps: { empty_policies: { ...baseApp, policies: [] } }
				})
			)
		).toBe(true);

		// Semantic checkRules rejections covering reserved names, tools audience, extends errors/cycles, and surface admission
		const ordersExposure = valid.exposures['orders'];
		if (ordersExposure === undefined) throw new Error('missing orders exposure');
		const invalid: EngineManifest = {
			...valid,
			workspace: {
				...valid.workspace,
				signup: { via: ['email'], policies: ['staff'] }
			},
			exposures: {
				orders: {
					...ordersExposure,
					syncs: {
						file_starters: { with: 'file', starters: ['staff'] },
						write_only: {
							with: 'erp',
							write: true,
							policies: ['sys_sync'],
							starters: ['customer', 'ghost']
						}
					}
				}
			},
			policies: {
				...valid.policies,
				admin: { audience: 'member', description: 'Reserved', grants: {} },
				$hidden: { audience: 'member', description: 'Reserved', grants: {} },
				ext_tools: {
					audience: 'external',
					description: 'Ext tools',
					grants: {},
					tools: ['web_search']
				},
				kiosk_tools: {
					audience: 'kiosk',
					description: 'Kiosk tools',
					grants: {},
					tools: ['web_search']
				},
				bad_ext_unknown: {
					audience: 'member',
					extends: ['missing'],
					description: 'Unknown parent',
					grants: {}
				},
				bad_ext_cross: {
					audience: 'member',
					extends: ['sys_sync'],
					description: 'Cross audience',
					grants: {}
				},
				files_for_staff: {
					audience: 'system',
					extends: ['staff'],
					description: 'System over member',
					grants: {}
				},
				cycle_a: { audience: 'member', extends: ['cycle_b'], description: 'Cycle A', grants: {} },
				cycle_b: { audience: 'member', extends: ['cycle_a'], description: 'Cycle B', grants: {} }
			},
			apps: {
				wrong_member_aud: { ...baseApp, policies: ['customer', 'missing'] },
				wrong_ext_aud: { ...baseApp, audience: 'external', policies: ['staff'] },
				bad_public: {
					...baseApp,
					audience: { public: ['staff'], external: ['staff', 'missing'] }
				},
				bad_pages: {
					...baseApp,
					policies: ['staff'],
					pages: {
						unknown: { title: 'Unknown', policies: ['missing'] },
						not_admitted: { title: 'Outside', policies: ['lead'] }
					}
				},
				bad_kiosk: {
					...baseApp,
					shell: 'kiosk',
					policies: ['sys_sync'],
					launchers: ['customer', 'missing']
				}
			},
			automations: {
				bad_auto: {
					description: 'Bad automation',
					policies: ['staff'],
					starters: ['sys_sync', 'anon', 'missing']
				}
			}
		};

		const findings = checkRules(invalid, { automations: ['bad_auto'] }, (r, n) => `${r}:${n}`).map(
			(f) => `${f.code} ${f.path}`
		);
		expect(findings).toEqual(
			expect.arrayContaining([
				'access/policy-reserved policy:admin',
				'access/policy-reserved policy:$hidden',
				'access/policy-tools policy:ext_tools',
				'access/policy-tools policy:kiosk_tools',
				'access/policy-extends policy:bad_ext_unknown',
				'access/policy-extends policy:bad_ext_cross',
				'access/policy-extends policy:cycle_a',
				'access/policy-extends policy:cycle_b',
				'app/policy app:wrong_member_aud',
				'app/policy app:wrong_ext_aud',
				'app/public-policy app:bad_public',
				'app/policy app:bad_public',
				'app/page-policy app:bad_pages',
				'kiosk/launcher app:bad_kiosk',
				'access/kiosk-grant policy:sys_sync',
				'access/automation-policy automation:bad_auto',
				'access/automation automation:bad_auto',
				'access/sync sync:orders.file_starters',
				'access/sync sync:orders.write_only',
				'access/signup workspace:'
			])
		);
		expect(findings).not.toContain('access/policy-extends policy:files_for_staff');
	});
});
