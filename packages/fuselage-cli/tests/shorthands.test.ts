// Phase 4A compiler checks: declarative write/delete `where` validation in `checkRules`
// and opt-in sparse locale overrides `messages(entries, { partial: true })` in `messageRules`.
import { describe, expect, it } from 'vitest';
import { checkRules } from '../src/compiler/check/rules.ts';
import { messageRules } from '../src/compiler/check/messages.ts';
import type { Discovered } from '../src/compiler/discover.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';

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

describe('Phase 4A compiler rules', () => {
	it('validates create/update/delete policy where predicates with store field/relation checks', () => {
		const base: EngineManifest = {
			...emptyManifest,
			models: {
				projects: { description: 'Projects', fields: { name: { kind: 'text' } } },
				tickets: {
					description: 'Tickets',
					fields: {
						title: { kind: 'text' },
						status: { kind: 'enum', values: ['draft', 'published'] }
					}
				}
			},
			relationships: {
				'projects.owner': { to: 'sys_user' },
				'tickets.owner': { to: 'sys_user' },
				'tickets.project': { to: 'projects', inverse: 'tickets', optional: true }
			},
			exposures: {
				projects: { queries: { default: { projects: { fields: 'all' } } } },
				tickets: {
					queries: { default: { tickets: { fields: 'all' } } },
					create: { columns: { tickets: ['title', 'status', 'owner', 'project'] } },
					update: { columns: { tickets: ['title', 'status'] } },
					delete: {}
				}
			}
		};

		const valid: EngineManifest = {
			...base,
			policies: {
				owner: {
					audience: 'member',
					description: 'Valid write where predicates',
					grants: {
						tickets: {
							queries: { default: {} },
							create: { where: { project: { is: { owner: { eq: { var: 'actor.id' } } } } } },
							update: { where: { owner: { eq: { var: 'actor.id' } } }, refuse: 'not_owner' },
							delete: { where: { status: { eq: 'draft' } }, refuse: 'only_draft' }
						}
					}
				}
			}
		};
		expect(
			checkRules(valid, { automations: [] }, (_r, name) => name).filter(
				(f) => f.code === 'access/where'
			)
		).toEqual([]);

		const invalid: EngineManifest = {
			...base,
			policies: {
				bad: {
					audience: 'member',
					description: 'Invalid write where predicates',
					grants: {
						tickets: {
							queries: { default: {} },
							create: { where: { nonexistent: { eq: 'x' } } },
							update: { where: { project: { is: { unknown_field: { eq: 'x' } } } } },
							delete: { where: { status: { eq: 'not_an_enum_value' } } }
						}
					}
				}
			}
		};
		const findings = checkRules(invalid, { automations: [] }, (_r, name) => name).filter(
			(f) => f.code === 'access/where'
		);
		expect(findings).toHaveLength(3);
		expect(findings.map((f) => f.message)).toEqual([
			expect.stringContaining('create.where'),
			expect.stringContaining('update.where'),
			expect.stringContaining('delete.where')
		]);
	});

	it('skips check/messages-missing only when messages(entries, { partial: true }) is declared, while still flagging unknown keys', () => {
		const basePath = 'src/i18n/+messages.ts';
		const zhPath = 'src/i18n/+zh.messages.ts';
		const frPath = 'src/i18n/+fr.messages.ts';
		const base = `export default messages({ 'a': 'A', 'b': 'Hello {name}' });`;

		const zhFiles: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'zh', path: zhPath }
		];
		const checkZh = (zh: string) =>
			messageRules(
				zhFiles,
				new Map([
					[basePath, base],
					[zhPath, zh]
				]),
				emptyManifest
			).map((f) => f.code);

		// Default (strict): missing key fails
		expect(checkZh(`export default messages({ 'a': '甲' });`)).toEqual(['check/messages-missing']);
		// Explicit partial: false still enforces strict completeness
		expect(checkZh(`export default messages({ 'a': '甲' }, { partial: false });`)).toEqual([
			'check/messages-missing'
		]);
		// Opt-in partial: true skips missing-key check
		expect(checkZh(`export default messages({ 'a': '甲' }, { partial: true });`)).toEqual([]);
		// Unknown key STILL fails even with partial: true
		expect(
			checkZh(`export default messages({ 'a': '甲', 'ghost': '幽灵' }, { partial: true });`)
		).toEqual(['check/messages-extra']);
		// Mismatched placeholder STILL fails even with partial: true
		expect(checkZh(`export default messages({ 'b': '你好 {wrong}' }, { partial: true });`)).toEqual(
			['check/messages-placeholders']
		);

		// Non-native locale with partial: true skips both missing base and missing framework keys, still flags unknown keys
		const frFiles: Discovered[] = [
			{ role: 'messages', name: '', path: basePath },
			{ role: 'locale', name: 'fr', path: frPath }
		];
		expect(
			messageRules(
				frFiles,
				new Map([
					[basePath, base],
					[frPath, `export default messages({ 'a': 'Alpha' }, { partial: true });`]
				]),
				emptyManifest
			)
		).toEqual([]);
		expect(
			messageRules(
				frFiles,
				new Map([
					[basePath, base],
					[frPath, `export default messages({ 'a': 'Alpha', 'bogus': 'X' }, { partial: true });`]
				]),
				emptyManifest
			).map((f) => f.code)
		).toEqual(['check/messages-extra']);
	});
});
