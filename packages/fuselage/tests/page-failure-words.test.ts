// Whatever a page's `.error.message` can print, from `ctx.query`, `ctx.run` or a write, is a sentence for its reader in
// their language: what happened and what to do next, with no id, class name, path or code in it.
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from '@effect/vitest';
import * as uiZh from '@norbital-ai/ui/i18n-zh';
import { create_fuselage } from '../src/page/fuselage.ts';
import { framework_text, use_framework_zh } from '../src/shell/i18n.ts';
import * as shellZh from '../src/shell/i18n-zh.ts';

use_framework_zh(shellZh, uiZh);

const KEY = '01a2a682-c879-7382-93f5-4c96829274bc';
const wire = (status: number, code: string, message: string) => () =>
	Response.json({ error: { code, message } }, { status });
const outcome = (answer: unknown) => () => Response.json({ outcome: answer, v: 0 });
const refused = (code: string, message: string, more = {}) =>
	outcome({ kind: 'refused', code, message, ...more });
const lost = (): Response => {
	throw new TypeError('offline');
};
/** A gateway's page in place of the host's answer. */
const gateway = () => new Response('<html>Bad gateway</html>', { status: 502 });

/** What a page prints when `verb` is answered so, and the failure it printed it from. */
const printed = (
	verb: 'query' | 'run' | 'act',
	locale: string,
	answer: () => Response,
	told: string[] = []
) =>
	Effect.gen(function* () {
		const page = yield* create_fuselage({
			operation_outputs: { automations: { price: { mode: 'call', output: { kind: 'void' } } } },
			actor: null,
			policies: [],
			catalog: { lines: { label: [], fields: {}, relations: { order: { targets: ['orders'] } } } },
			read_catalog: {
				models: { orders: { fields: { id: { kind: 'text' } }, always: [], heavy: [] } },
				queries: { orders: { default: { orders: { model: 'orders', fields: 'all' } } } }
			},
			locale,
			messages: {
				...framework_text(locale),
				...(locale === 'zh'
					? {
							'errors.closed': '{shop} 已关闭。',
							'models.orders.fields.total': '总额',
							'models.lines.fields.unit_id': '单位',
							'automations.price.input.fields.day': '日期'
						}
					: { 'errors.closed': '{shop} is closed.' })
			},
			base: 'https://workspace.test',
			fetch: async () => answer(),
			uuid: () => KEY,
			on_warning: (message) => told.push(message)
		});
		const failing = yield* (
			verb === 'query'
				? Effect.flip(page.query.orders({ name: 'default', limit: 1 }))
				: verb === 'run'
					? Effect.flip(page.run('price', {}))
					: Effect.flip(page.native_act({ 'orders.create': [{}] }))
		).pipe(Effect.forkScoped);
		// a read the network lost is asked again on a backoff first
		yield* TestClock.adjust('5 seconds');
		return yield* Fiber.join(failing);
	});

const FAULT = [
	'Something went wrong on our side. Try again; if it keeps happening, tell an administrator.',
	'系统出现问题，请重试。如果问题持续出现，请告知管理员。'
];
const LOST = [
	'The connection was lost. Check your network and try again.',
	'连接已断开。请检查网络后重试。'
];
const UNFINISHED = [
	'Something went wrong on our side before this finished. Part of it may be saved: check before you try again.',
	'系统出现问题，此操作未能完成，部分内容可能已保存。请先核对，再重试。'
];
const UNKNOWN = [
	'We could not confirm that this went through. Check before you try again.',
	'无法确认此操作是否已完成。请先核对，再重试。'
];
const FORBIDDEN = [
	'You do not have permission to do this. Ask an administrator if you need it.',
	'您没有权限执行此操作。如有需要，请联系管理员。'
];
const INVALID = [
	'Something here is not valid. Check what you entered or attached, and try again.',
	'有内容不符合要求。请检查您填写或上传的内容后重试。'
];
const GONE = [
	'This no longer exists, or you do not have access to it. Reload to see the latest.',
	'此内容已不存在，或您无权访问。请重新加载以查看最新内容。'
];

const CASES: readonly (readonly [
	what: string,
	verb: 'query' | 'run' | 'act',
	answer: () => Response,
	tag: string,
	words: readonly string[]
])[] = [
	[
		'a fault in a call’s body',
		'run',
		wire(500, 'guest_error', 'Expected JSON value\n at ["catalog_code"]'),
		'ActUnknown',
		UNFINISHED
	],
	[
		'a fault behind a write',
		'act',
		wire(500, 'internal', 'The request failed.'),
		'ActUnknown',
		UNFINISHED
	],
	['a write the network lost', 'act', lost, 'ActUnknown', UNKNOWN],
	['a call the network lost', 'run', lost, 'ActUnknown', UNKNOWN],
	[
		'a write the engine cannot confirm',
		'act',
		outcome({ kind: 'unknown', invocation: KEY }),
		'ActUnknown',
		UNKNOWN
	],
	['a gateway’s page for a write', 'act', gateway, 'ProtocolFailed', UNFINISHED],
	[
		'a committed answer of another shape',
		'act',
		outcome({ kind: 'committed', output: 7, records: [] }),
		'ProtocolFailed',
		[
			'This was saved, but the page could not show the result. Reload to see it.',
			'已保存，但页面无法显示结果。请重新加载页面查看。'
		]
	],
	[
		'a conflict',
		'act',
		outcome({ kind: 'conflict', records: [{ model: 'orders', id: KEY }] }),
		'ActConflict',
		[
			'Someone else changed this in the meantime. Reload and try again.',
			'其他人刚刚修改了此内容。请重新加载后重试。'
		]
	],
	[
		'an authored refusal',
		'run',
		refused('refused', 'North is closed.', { key: 'errors.closed', values: { shop: 'North' } }),
		'ActRefused',
		['North is closed.', 'North 已关闭。']
	],
	[
		'an authored refusal no catalogue holds',
		'act',
		refused('refused', 'North is closed.', { key: 'errors.gone' }),
		'ActRefused',
		['North is closed.', 'North is closed.']
	],
	[
		'a policy that names no reason',
		'act',
		refused('forbidden', 'forbidden', { key: 'forbidden', rule: 'ops.orders.create' }),
		'ActRefused',
		FORBIDDEN
	],
	[
		'no grant',
		'act',
		refused('forbidden', "'orders.total' is not a field you may write."),
		'ActRefused',
		FORBIDDEN
	],
	[
		'no grant to start',
		'run',
		refused('forbidden', "You may not start 'price'."),
		'ActRefused',
		FORBIDDEN
	],
	[
		'a signed-out session',
		'act',
		wire(401, 'unauthenticated', 'Sign in first.'),
		'ActRefused',
		['You are signed out. Sign in and try again.', '您已退出登录。请登录后重试。']
	],
	[
		'a request the page built wrong',
		'run',
		wire(400, 'invalid', 'SchemaError: Expected string, got 1\n  at ["input"]'),
		'ActRefused',
		FAULT
	],
	[
		'a busy host',
		'act',
		wire(503, 'busy', 'This workspace is busy. Please try again shortly.'),
		'ActRefused',
		['This workspace is busy. Please try again shortly.', '工作区繁忙，请稍后重试。']
	],
	[
		'too many requests',
		'act',
		refused('rate_limited', 'Too many requests. Wait a moment and try again.'),
		'ActRefused',
		['Too many requests. Wait a moment and try again.', '请求过多，请稍后重试。']
	],
	[
		'a new release',
		'act',
		refused('release_changed', 'The workspace was updated; reload the page.'),
		'ActRefused',
		[
			'This workspace was updated. Reload to continue with the new version.',
			'此工作区已更新。请重新加载以使用新版本。'
		]
	],
	[
		'a value the kind refuses',
		'act',
		refused('invalid_input', '0.set.total: expected a decimal', { field: 'total' }),
		'ActRefused',
		[
			'What you entered for Total is not valid. Change it and try again.',
			'您填写的“总额”不符合要求。请修改后重试。'
		]
	],
	[
		'a custom field’s own sentence',
		'act',
		refused('invalid_input', 'A postcode has six digits.', { field: 'postcode' }),
		'ActRefused',
		['A postcode has six digits.', 'A postcode has six digits.']
	],
	[
		'a member’s details',
		'act',
		refused('check', 'Enter a valid email address.', { field: 'email' }),
		'ActRefused',
		['Enter a valid email address.', '请输入有效的邮箱地址。']
	],
	[
		'a rule with no message',
		'act',
		refused('check', "the record breaks the rule 'bounded'"),
		'ActRefused',
		INVALID
	],
	[
		'a missing value',
		'act',
		refused('required', 'total is required.', { field: 'total' }),
		'ActRefused',
		['Total is missing. Fill it in and try again.', '缺少“总额”。请填写后重试。']
	],
	[
		'a missing value of a row under the record',
		'act',
		refused('required', 'unit_id is required.', { field: 'unit_id' }),
		'ActRefused',
		['Unit is missing. Fill it in and try again.', '缺少“单位”。请填写后重试。']
	],
	[
		'a missing input of a call',
		'run',
		refused('invalid_input', 'day: is required', { field: 'day' }),
		'ActRefused',
		[
			'What you entered for Day is not valid. Change it and try again.',
			'您填写的“日期”不符合要求。请修改后重试。'
		]
	],
	[
		'a missing value nothing names',
		'act',
		refused('required', 'a field is required'),
		'ActRefused',
		['Something needed is missing. Fill it in and try again.', '缺少必填内容。请填写后重试。']
	],
	[
		'a taken value',
		'act',
		refused('unique', 'another record already has this orders: number'),
		'ActRefused',
		[
			'Another record already has this value. Change it and try again.',
			'已有另一条记录使用此值。请修改后重试。'
		]
	],
	[
		'a record in use',
		'act',
		refused('restricted', 'other records still refer to this one (lines: job)'),
		'ActRefused',
		[
			'Other records still use this one. Change or remove those first.',
			'其他记录仍在使用此记录。请先修改或删除那些记录。'
		]
	],
	['a record gone', 'act', refused('not_found', 'No orders has this id.'), 'ActRefused', GONE],
	[
		'a record waiting for two teams',
		'act',
		refused(
			'locked',
			'Under approval: nobody may change it until it is decided. Finance or Legal may request changes.',
			{ data: { request_id: KEY }, values: { approvers: 'Finance\nLegal' } }
		),
		'ActRefused',
		[
			'This record is waiting for approval and cannot be changed until that is decided. Finance or Legal can request changes.',
			'此记录正在等待审批，审批完成前无法修改。Finance或Legal可以要求修改。'
		]
	],
	[
		'a record sent back to who asked',
		'act',
		refused('locked', 'Under approval: changes were requested, and only Ada may make them.', {
			data: { request_id: KEY },
			values: { who: 'Ada' }
		}),
		'ActRefused',
		[
			'Changes were requested on this record. Only Ada can make them.',
			'此记录已被要求修改，只有Ada可以修改。'
		]
	],
	[
		'a record waiting for approval',
		'act',
		refused(
			'locked',
			'Under approval: nobody may change it until it is decided. Its approvers may request changes.',
			{ data: { request_id: KEY } }
		),
		'ActRefused',
		[
			'This record is waiting for approval and cannot be changed until that is decided.',
			'此记录正在等待审批，审批完成前无法修改。'
		]
	],
	[
		'code behind a write that threw',
		'act',
		refused('internal', "Cannot read properties of undefined (reading 'x')"),
		'ActRefused',
		FAULT
	],
	[
		'a read with no grant',
		'query',
		wire(403, 'forbidden', "query 'default' of 'orders' is not granted; the caller holds none"),
		'ReadFailed',
		FORBIDDEN
	],
	[
		'a fault behind a read',
		'query',
		wire(500, 'bug', 'unexpected database error 42P01'),
		'ReadFailed',
		FAULT
	],
	[
		'a read of too much',
		'query',
		wire(413, 'too_large', 'orders answers over 8 MiB'),
		'ReadFailed',
		['This is too much at once. Try a smaller part.', '一次处理的内容过多。请减少内容后重试。']
	],
	['a read the network lost', 'query', lost, 'TransportFailed', LOST],
	[
		'a read answered in another shape',
		'query',
		() => Response.json({ answers: [{ orders: 7 }] }),
		'ReadFailed',
		FAULT
	],
	['a gateway’s page for a read', 'query', gateway, 'ReadFailed', FAULT]
];

describe('what a page prints of a failure', () => {
	for (const [what, verb, answer, tag, words] of CASES)
		it.effect(`${what} (${verb})`, () =>
			Effect.gen(function* () {
				for (const [index, locale] of ['en', 'zh'].entries()) {
					const error = yield* printed(verb, locale, answer);
					expect({ tag: error._tag, message: error.message }).toEqual({
						tag,
						message: words[index]
					});
				}
			})
		);

	it.effect(
		'an unconfirmed write keeps its id on the failure, and its author reads the platform’s own words',
		() =>
			Effect.gen(function* () {
				const told: string[] = [];
				expect(yield* printed('act', 'en', lost, told)).toMatchObject({ invocation: KEY });
				expect(
					yield* printed(
						'act',
						'en',
						refused('unique', 'another record already has this orders: number'),
						told
					)
				).toMatchObject({ code: 'unique' });
				expect(told).toEqual([
					`ActUnknown: the outcome of ${KEY} could not be confirmed`,
					'ActRefused: another record already has this orders: number'
				]);
			})
	);
});
