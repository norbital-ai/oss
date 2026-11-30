import { describe, expect, it } from 'vitest';
import { install } from '../src/decl/runtime/guest.ts';
import { app, automation, group, integration, mcp, sync, workspace } from '../src/index.ts';
import { with_syncs } from '../src/decl/runtime/sync.ts';
import * as rt from './types/fixture/runtime.ts';
import * as models from './types/fixture/models.ts';
import './types/registry.ts';

install();
const original = (body: object | undefined): unknown =>
	body === undefined
		? undefined
		: Object.getOwnPropertyDescriptor(body, Symbol.for('norbital.fuselage.generator'))?.value;

describe('runtime declarations', () => {
	it('keeps body-free declarations as their authored data', () => {
		const ws = {
			tz: 'UTC',
			locale: 'en'
		} as const;
		expect(workspace(ws)).toBe(ws);
		const server = { description: 'Docs', url: 'MCP_URL' } as const;
		expect(mcp(server)).toBe(server);
	});

	it('keeps app and group literals and attaches automation bodies', () => {
		expect(
			app({
				title: 'Portal',
				description: 'Portal',
				icon: 'x',
				pages: { tickets: { title: 'Tickets' } }
			}).pages.tickets.title
		).toBe('Tickets');
		expect(group({ title: 'Ops', icon: 'x', default_child: 'sales' }).default_child).toBe('sales');
		const declared = automation(rt.nightly.spec);
		expect(declared.spec).toBe(rt.nightly.spec);
		expect(original(declared.body)).toBe(rt.nightly.spec.run);
		const submitted = automation(rt.orders_submit.spec);
		expect(submitted.spec.policies).toEqual(['sales_rep']);
		expect(original(submitted.body)).toBe(rt.orders_submit.spec.run);
	});

	it('wraps an integration pairing test from its inline literal', () => {
		const test = function* () {};
		const declared = integration('kingdee', { ...rt.kingdee.spec, test });
		expect(declared.name).toBe('kingdee');
		expect(declared.spec.driver).toBe('sqlserver');
		expect(original(declared.bodies.test)).toBe(test);
		expect(integration('support_mail', rt.support_mail.spec).bodies).toEqual({});
	});

	it('keeps sync bodies on their sync, merged into their model, and remote connection data on the integration', () => {
		const read = function* () {
			return { rows: [] };
		};
		const write = function* () {
			return [];
		};
		const sheet = sync('notice_notes', 'sheet', {
			with: 'file',
			parser: ['csv'],
			schema: { code: { kind: 'text' }, note: { kind: 'text' } },
			context: { notice: { kind: 'ref', to: 'notices' } },
			read,
			write
		});
		expect(original(sheet.bodies.read)).toBe(read);
		expect(original(sheet.bodies.write)).toBe(write);
		expect(sheet.bodies.parse).toEqual({});
		const merged = with_syncs(models.notice_notes, { sheet });
		expect(merged.spec.syncs['sheet']).toBe(sheet.spec);
		expect(merged.bodies.syncs['sheet']).toBe(sheet.bodies);
		expect(rt.kingdee.spec).not.toHaveProperty('syncs');
	});
});
