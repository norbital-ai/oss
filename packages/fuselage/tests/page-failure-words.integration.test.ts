// What the engine refuses with reaches a page's reader as the form words it: captions, a file field's own terms.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Schema } from 'effect';
import * as uiZh from '@norbital-ai/ui/i18n-zh';
import { split_model } from '../src/decl/model-data.ts';
import type { EngineManifest } from '../src/engine/manifest.ts';
import { create_fuselage } from '../src/page/fuselage.ts';
import { framework_text, use_framework_zh } from '../src/shell/i18n.ts';
import * as shellZh from '../src/shell/i18n-zh.ts';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { route_fixture } from './support/route-fixture.ts';

use_framework_zh(shellZh, uiZh);

const orders = split_model('orders', {
	description: 'Orders',
	record_label: 'record.number',
	fields: {
		number: { kind: 'text' },
		placed_on: { kind: 'date' },
		quantity: { kind: 'int' },
		scan: { kind: 'file', accept: ['application/pdf', 'image/*'], max: '1KiB', optional: true }
	},
	constraints: {
		one_number: { unique: ['number', 'placed_on'] },
		some: { check: { quantity: { gt: 0 } } }
	},
	queries: { default: { fields: 'all' } },
	create: { fields: ['number', 'placed_on', 'quantity', 'scan'] }
});
const manifest: EngineManifest = {
	workspace: { tz: 'UTC', locale: 'en' },
	needs: [],
	models: { orders: orders.model },
	relationships: {},
	exposures: orders.exposure === undefined ? {} : { orders: orders.exposure },
	policies: {},
	agent: { skills: {} },
	integrations: {},
	automations: {},
	apps: {},
	custom_fields: {}
};
const CAPTIONS = {
	en: {
		'models.orders.fields.number': 'Order no.',
		'models.orders.fields.placed_on': 'Order date'
	},
	zh: {
		'models.orders.fields.number': '订单编号',
		'models.orders.fields.placed_on': '下单日期',
		'models.orders.fields.quantity': '数量'
	}
};

it.live(
	'a refused act and upload name what the person sees; a read that broke is told to the workspace',
	() =>
		Effect.scoped(
			Effect.gen(function* () {
				const context = yield* Layer.build(TestWorkspace.layer({ manifest }));
				const t = Context.get(context, TestWorkspace),
					{ authority } = yield* t.as(t.member([], { admin: true })),
					route = yield* route_fixture(context);
				const page = (locale: 'en' | 'zh') =>
					create_fuselage({
						operation_outputs: { automations: {} },
						actor: null,
						policies: [],
						locale,
						messages: { ...framework_text(locale), ...CAPTIONS[locale] },
						base: 'http://cell',
						now: t.clock.now,
						fetch: (url, init) => Effect.runPromise(route.handle(authority, new Request(url, init)))
					});
				const order = { number: 'A-1', placed_on: '2026-11-12', quantity: 1 };
				const said: string[] = [];
				for (const locale of ['en', 'zh'] as const) {
					const ctx = yield* page(locale);
					const refusal = (row: object) =>
						Effect.map(
							Effect.flip(ctx.native_act({ 'orders.create': [{ ...order, ...row }] })),
							({ message }) => said.push(message)
						);
					if (locale === 'en') yield* ctx.native_act({ 'orders.create': [order] });
					yield* refusal({});
					yield* refusal({ number: 'A-2', quantity: 0 });
					yield* refusal({ number: 'A-3', quantity: 'many' });
					yield* refusal({ number: 'A-4', quantity: undefined });
					for (const file of [
						new File(['x'], 'run.exe', { type: 'application/x-msdownload' }),
						new File(['x'.repeat(2000)], 'scan.pdf', { type: 'application/pdf' })
					])
						said.push((yield* Effect.flip(ctx.upload(file, 'orders.scan'))).message);
				}
				expect(said).toEqual([
					'Another record already has this Order no. and Order date. Change it and try again.',
					'What you entered for Quantity is not valid. Change it and try again.',
					'What you entered for Quantity is not valid. Change it and try again.',
					'Quantity is missing. Fill it in and try again.',
					'This file is not accepted here: PDF or image, up to 1 KB.',
					'This file is not accepted here: PDF or image, up to 1 KB.',
					'已有另一条记录使用此“订单编号和下单日期”。请修改后重试。',
					'您填写的“数量”不符合要求。请修改后重试。',
					'您填写的“数量”不符合要求。请修改后重试。',
					'缺少“数量”。请填写后重试。',
					'此处不接受该文件：仅限PDF或图片，最大 1 KB。',
					'此处不接受该文件：仅限PDF或图片，最大 1 KB。'
				]);

				t.fakes.logs.splice(0);
				yield* t.db.returning(Schema.Unknown, {
					text: 'ALTER TABLE orders RENAME TO gone',
					params: []
				});
				const ctx = yield* page('en');
				const read = { m: 'view', a: [{ orders: { limit: 1 } }] } as const;
				expect(yield* Effect.flip(ctx.native_query(read, Schema.Json))).toMatchObject({
					message:
						'Something went wrong on our side. Try again; if it keeps happening, tell an administrator.'
				});
				expect(t.fakes.logs).toMatchObject([
					{
						event: 'read.failed',
						severity: 'error',
						attributes: {
							by: 'person',
							model: 'orders',
							message: expect.stringContaining('orders')
						}
					}
				]);
			})
		)
);
