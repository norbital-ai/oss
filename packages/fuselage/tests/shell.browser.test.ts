import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page } from 'vitest/browser';
import { mount, tick, unmount } from 'svelte';
import { required } from './support/required.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { ShellError, type Invitation } from '../src/shell/api-types.ts';
import type { SignInMethods } from '../src/shell/host.ts';
import AccessCard from './support/access-card.svelte';
import './support/shell.css';

const api = shell_api(async (url) =>
	Response.json({
		value: String(url).endsWith('/methods')
			? { email: true, phone: false, whatsapp: false, signup: [], locale: 'en' }
			: String(url).endsWith('/verify')
				? { user: 'u1' }
				: null
	})
);

it('keeps an unknown email on the address step and accepts a corrected email', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, {
		target,
		props: {
			api: {
				...api,
				send_code: (address: string) =>
					address === 'stranger@x.test'
						? Effect.fail(
								new ShellError({
									code: 'notMember',
									message: 'This address has no invitation to this workspace.',
									status: 403
								})
							)
						: Effect.void
			}
		}
	});
	try {
		await page.getByLabelText('Email address').fill('stranger@x.test');
		await page.getByRole('button', { name: 'Send sign-in code' }).click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('This address has no invitation to this workspace.');
		await expect.element(page.getByLabelText('Email address')).toBeEnabled();
		await expect
			.element(page.getByRole('heading', { name: 'Enter your code' }))
			.not.toBeInTheDocument();
		await page.getByLabelText('Email address').fill('ada@x.test');
		await page.getByRole('button', { name: 'Send sign-in code' }).click();
		await expect
			.element(page.getByRole('heading', { name: 'Enter your code' }))
			.toBeInTheDocument();
		await expect.element(page.getByRole('alert')).toHaveTextContent('');
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});

it.each(['ready', 'failed'] as const)(
	'sign-in enables its form and recovers from a send failure while methods are %s',
	async (result) => {
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const methods = Deferred.makeUnsafe<SignInMethods, ShellError>();
		const send = Deferred.makeUnsafe<void, ShellError>();
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(AccessCard, {
			target,
			props: {
				api: {
					...api,
					methods: () => Deferred.await(methods),
					send_code: () => Deferred.await(send)
				}
			}
		});
		try {
			await expect.element(page.getByLabelText('Email address')).toBeDisabled();
			await expect.element(page.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
			const input = target.querySelector('#fuselage-email');
			const action = target.querySelector('button[type="submit"]');
			await Effect.runPromise(
				result === 'ready'
					? Deferred.succeed(methods, {
							email: true,
							phone: false,
							whatsapp: false,
							signup: [],
							locale: 'en'
						})
					: Deferred.fail(
							methods,
							new ShellError({ code: 'Unavailable', message: 'Unavailable', status: 503 })
						)
			);
			await expect.element(page.getByLabelText('Email address')).toBeEnabled();
			expect(target.querySelector('#fuselage-email')).toBe(input);
			await page.getByLabelText('Email address').fill('ada@x.test');
			await page.getByRole('button', { name: 'Send sign-in code' }).click();
			await expect.element(page.getByLabelText('Email address')).toBeDisabled();
			expect(target.querySelector('button[type="submit"]')).toBe(action);
			await Effect.runPromise(
				Deferred.fail(
					send,
					new ShellError({ code: 'Unavailable', message: 'Try again.', status: 503 })
				)
			);
			await expect.element(page.getByRole('alert')).toHaveTextContent('Try again.');
			await expect.element(page.getByLabelText('Email address')).toBeEnabled();
			expect(target.querySelector('#fuselage-email')).toBe(input);
		} finally {
			await unmount(view);
			await dispose();
			target.remove();
		}
	}
);

it('invitation loading disables admission and presents a read failure', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const invitation = Deferred.makeUnsafe<Invitation, ShellError>();
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, {
		target,
		props: {
			api: { ...api, invitation: () => Deferred.await(invitation) },
			invitation: { id: 'invite', signedIn: true }
		}
	});
	try {
		await expect.element(page.getByText('Acme')).toBeInTheDocument();
		await expect
			.element(page.getByRole('button', { name: 'Accept the invitation' }))
			.toBeDisabled();
		await Effect.runPromise(
			Deferred.fail(
				invitation,
				new ShellError({ code: 'Unavailable', message: 'Try again.', status: 503 })
			)
		);
		await expect.element(page.getByText('Try again.')).toBeInTheDocument();
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});

it('links the host recovery below the card in place of changing workspace', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, { target, props: { api, recovery: '/acme/recovery' } });
	try {
		await expect
			.element(page.getByRole('link', { name: 'Open workspace recovery' }))
			.toHaveAttribute('href', '/acme/recovery');
		await expect
			.element(page.getByRole('link', { name: 'Change workspace' }))
			.not.toBeInTheDocument();
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});

it.each(['failure', 'success'] as const)(
	'OTP auto-submit and manual submit share one request through %s',
	async (result) => {
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const pending = Deferred.makeUnsafe<void, ShellError>();
		let calls = 0;
		let digits = '';
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(AccessCard, {
			target,
			props: {
				api: {
					...api,
					send_code: () => Effect.void,
					verify: (_address: string, code: string) => {
						calls++;
						digits = code;
						return Deferred.await(pending);
					}
				},
				next: `${location.pathname}${location.search}#verified`
			}
		});
		try {
			await page.getByLabelText('Email address').fill('ada@x.test');
			await page.getByRole('button', { name: 'Send sign-in code' }).click();
			await expect
				.element(page.getByRole('heading', { name: 'Enter your code' }))
				.toBeInTheDocument();
			const form = required(target.querySelector('form'));
			const input = required(
				target.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')
			);
			input.value = '123456';
			input.dispatchEvent(
				new InputEvent('input', { bubbles: true, data: '123456', inputType: 'insertText' })
			);
			form.requestSubmit();
			form.requestSubmit();
			await expect.poll(() => calls).toBe(1);
			expect(digits).toBe('123456');
			await expect
				.element(page.getByRole('button', { name: 'Verify and continue' }))
				.toBeDisabled();
			if (result === 'failure') {
				await Effect.runPromise(
					Deferred.fail(
						pending,
						new ShellError({ code: 'invalidCode', message: 'Retry code', status: 400 })
					)
				);
				await expect.element(page.getByRole('alert')).toHaveTextContent('Retry code');
				await expect.element(input).toBeEnabled();
				await tick();
				expect(calls).toBe(1);
				form.requestSubmit();
				await expect.poll(() => calls).toBe(2);
			} else {
				await Effect.runPromise(Deferred.succeed(pending, undefined));
				await expect.poll(() => location.hash).toBe('#verified');
				await tick();
				form.requestSubmit();
				await tick();
				expect(calls).toBe(1);
			}
		} finally {
			history.replaceState(null, '', `${location.pathname}${location.search}`);
			await unmount(view);
			await dispose();
			target.remove();
		}
	}
);

it('keeps the address, primary action and workspace switch readable and reachable as space changes', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const previous = { width: innerWidth, height: innerHeight };
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, { target, props: { api } });
	try {
		await expect.element(page.getByLabelText('Email address')).toBeEnabled();
		const input = required(target.querySelector('input'));
		const send = required(target.querySelector('button[type=submit]'));
		const change = required(target.querySelector('.access-switch a'));
		for (const [width, height] of [[320, 568], [390, 844], [639, 600], [640, 600], [1064, 768]] as const) {
			await page.viewport(width, height);
			await tick();
			expect(innerWidth).toBe(width);
			for (const control of [input, send, change]) {
				const box = control.getBoundingClientRect();
				expect(box.left).toBeGreaterThanOrEqual(0);
				expect(box.right).toBeLessThanOrEqual(width);
				expect(box.height).toBeGreaterThanOrEqual(44);
				expect(box.bottom).toBeLessThanOrEqual(height);
				expect(parseFloat(getComputedStyle(control).fontSize)).toBeGreaterThanOrEqual(14);
			}
			const gap = send.getBoundingClientRect().top - input.getBoundingClientRect().bottom;
			expect(gap).toBeGreaterThanOrEqual(0);
			expect(gap).toBeLessThanOrEqual(24);
		}
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
		await page.viewport(previous.width, previous.height);
	}
});
