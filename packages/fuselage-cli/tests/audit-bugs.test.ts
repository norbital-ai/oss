// `fuselage check` judges a cron with the engine's own parser.
import { describe, expect, it } from 'vitest';
import { Result } from 'effect';
import { parse_cron } from '@norbital-ai/fuselage/tooling';
import { checkRules } from '../src/compiler/check/rules.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';

const withCron = (cron: string, zone?: string): EngineManifest => ({
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {},
	relationships: {},
	exposures: {},
	integrations: {},
	policies: { ops: { audience: 'system', description: 'Ops', grants: {} } },
	automations: {
		tick: {
			description: 'Ticks',
			on: [{ cron, ...(zone === undefined ? {} : { zone }) }],
			policies: ['ops']
		}
	},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
});

describe('bug 27: one cron grammar for the build and the host', () => {
	it('flags exactly the crons the engine cannot schedule', () => {
		// '*/60' passes a field-by-field check but no minute ever matches it; ' @daily ' is a macro with spacing
		for (const cron of ['*/60 * * * *', '0 0 * 13 *', ' @daily ', '*/15 * * * *']) {
			const flagged = checkRules(withCron(cron), { automations: ['tick'] }, (_r, n) => n).some(
				(f) => f.code === 'automation/cron'
			);
			expect([cron, flagged]).toEqual([cron, Result.isFailure(parse_cron(cron))]);
		}
	});
	it('takes a renamed zone by either name and refuses what is none', () => {
		const findings = (zone: string) =>
			checkRules(withCron('0 9 * * *', zone), { automations: ['tick'] }, (_r, n) => n).map(
				(f) => f.message
			);
		for (const zone of ['Asia/Kolkata', 'Asia/Calcutta', 'Europe/Kyiv', 'Europe/Kiev'])
			expect(findings(zone), zone).toEqual([]);
		for (const zone of ['Asia/Nowhere', '+08:00'])
			expect(findings(zone)).toEqual([`tick: cron zone '${zone}' is not a valid IANA time zone`]);
	});
});
