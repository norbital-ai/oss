// `follow_run`: a run the person started tells them how it ended, wherever they are by then and once only.
import './dom.ts';
import assert from 'node:assert/strict';
import { afterEach, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime, Schema, Stream, SubscriptionRef } from 'effect';
import { flushSync, mount, unmount } from 'svelte';
import { mount_edge } from '../src/effect/index.ts';
import { jsonRecord, browser, required, viewFixture } from './view-fixture.ts';
import type { RunRow, UiContext } from '../src/client/contract.ts';

const { use_act } = await import('../src/actions/act.svelte.ts');
const { default: Form } = await import('../src/form/form.svelte');
const { default: RunStatus } = await import('../src/runs/RunStatus.svelte');
const { toasts } = await import('../src/toast/toast.svelte.ts');

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
	toasts.splice(0);
});
const shown = () => toasts.map(({ tone, text, description }) => ({ tone, text, description }));
const running = {
	tone: 'info',
	text: 'Still working: it continues in the background',
	description: undefined
};
/** Until what is under way (an admission, a live answer) has landed. */
const settle = browser(async () => {
	for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
	flushSync();
});
const idOf = Schema.decodeUnknownSync(Schema.Struct({ eq: Schema.String }));

/** A page whose runs end as the test says: `end(id, row)` changes the run ledger every live read follows. */
const page = Effect.gen(function* () {
	// another file's toasts may still show: test files share their modules
	toasts.splice(0);
	const ledger = yield* SubscriptionRef.make<readonly RunRow[]>([]);
	let minted = 0;
	const { fuselage } = yield* browser(() =>
		viewFixture({
			uuid: () => `run-${++minted}`,
			runs: {
				list: ({ automation, where }) =>
					SubscriptionRef.changes(ledger).pipe(
						Stream.map((rows) => ({
							rows: rows.filter(
								(row) =>
									row.automation === automation && row.id === idOf(jsonRecord(where ?? {})['id']).eq
							),
							next: null
						}))
					)
			}
		})
	);
	close = mount_edge(ManagedRuntime.make(Layer.empty));
	const ctx: UiContext = {
		ui: { fuselage, kinds: { automations: { close_deal: { input: {} } } } }
	};
	return {
		ctx,
		act: use_act(ctx),
		start: (runs = 1) => {
			const handle = fuselage.run(
				'close_deal',
				Array.from({ length: runs }, () => ({}))
			);
			assert.ok(handle.mode === 'job');
			return handle;
		},
		end: (id: string, end: Pick<RunRow, 'status' | 'error'>) =>
			Effect.andThen(
				SubscriptionRef.update(ledger, (rows) => [
					...rows.filter((row) => row.id !== id),
					{ id, automation: 'close_deal', ...end }
				]),
				settle
			)
	};
});

it.live('a job tells how it ended: done, or why it was refused', () =>
	Effect.gen(function* () {
		const { act, start, end } = yield* page;
		const done = start(),
			refused = start();
		act.run(done);
		yield* settle;
		assert.deepEqual(shown(), [running]);
		yield* end(done.id, { status: 'running' });
		assert.deepEqual(shown(), [running]);
		yield* end(done.id, { status: 'succeeded' });
		assert.deepEqual(shown().slice(1), [
			{ tone: 'success', text: 'Done', description: 'Close deal' }
		]);

		act.run(refused);
		yield* settle;
		yield* end(refused.id, {
			status: 'failed',
			error: { code: 'refused', message: 'The deal is still open.' }
		});
		assert.deepEqual(shown().at(-1), {
			tone: 'error',
			text: 'The deal is still open.',
			description: 'Close deal'
		});
	})
);

it.live('the runs of one start end in one summary', () =>
	Effect.gen(function* () {
		const { act, start, end } = yield* page;
		const bulk = start(3);
		act.run(bulk);
		yield* settle;
		const [first, second, third] = bulk.ids;
		yield* end(required(third), {
			status: 'failed',
			error: { code: 'refused', message: 'Too small' }
		});
		yield* end(required(first), { status: 'succeeded' });
		assert.deepEqual(shown(), [running]);
		yield* end(required(second), { status: 'succeeded' });
		assert.deepEqual(shown().slice(1), [
			{ tone: 'error', text: '2 of 3 done', description: 'Close deal: Too small' }
		]);
	})
);

it.live('a run whose status is on screen is told there alone', () =>
	Effect.gen(function* () {
		const { ctx, act, start, end } = yield* page;
		const seen = start(),
			left = start();
		act.run(seen);
		yield* settle;
		act.run(left);
		const target = document.body.appendChild(document.createElement('div'));
		// on screen from the start, before its first answer
		const status = mount(RunStatus, {
			target,
			props: { ctx, automation: 'close_deal', run: seen }
		});
		flushSync();
		assert.ok(target.querySelector(`[data-run="${seen.id}"]`));
		yield* settle;
		toasts.splice(0);
		yield* end(seen.id, { status: 'succeeded' });
		assert.ok(target.querySelector('[data-status="succeeded"]'));
		assert.deepEqual(shown(), []);
		yield* browser(() => unmount(status));
		yield* end(left.id, { status: 'succeeded' });
		assert.deepEqual(shown(), [{ tone: 'success', text: 'Done', description: 'Close deal' }]);
	})
);

it.live('a form that closed before its run was even queued still tells how the run ended', () =>
	Effect.gen(function* () {
		const { ctx, end } = yield* page;
		const target = document.body.appendChild(document.createElement('div'));
		const form = mount(Form, { target, props: { ctx, of: { automation: 'close_deal' } } });
		flushSync();
		required(target.querySelector('form')).dispatchEvent(
			new SubmitEvent('submit', { cancelable: true })
		);
		yield* browser(() => unmount(form));
		yield* settle;
		yield* end('run-1', {
			status: 'failed',
			error: { code: 'refused', message: 'The deal is still open.' }
		});
		assert.deepEqual(shown(), [
			{ tone: 'error', text: 'The deal is still open.', description: 'Close deal' }
		]);
	})
);
