import { beforeEach, expect, it } from '@effect/vitest';
import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { page, userEvent } from 'vitest/browser';
import { mount, tick, unmount } from 'svelte';
import { alpha, contrast, painted_background } from './support/contrast.ts';
import { required } from './support/required.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { ShellError, type Invitation, type ShellApi } from '../src/shell/api-types.ts';
import type { SignInMethods } from '../src/shell/host.ts';
import AccessCard from './support/access-card.svelte';
import './support/shell.css';

beforeEach(() => {
	localStorage.removeItem('fuselage.signin.recent');
});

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
		await expect.element(page.getByLabelText('Email address')).toHaveFocus();
		await expect
			.element(page.getByLabelText('Email address'))
			.toHaveAttribute('aria-invalid', 'true');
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
			.element(page.getByRole('link', { name: 'Choose a workspace' }))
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
				await expect.element(input).toHaveFocus();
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
		for (const [width, height] of [
			[320, 568],
			[360, 740],
			[390, 844],
			[430, 932],
			[639, 600],
			[640, 600],
			[1064, 768]
		] as const) {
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

it('keeps sign-in text and actions at AA contrast in light and dark', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	try {
		for (const dark of [false, true]) {
			document.documentElement.classList.toggle('dark', dark);
			const view = mount(AccessCard, { target, props: { api } });
			try {
				const address = page.getByLabelText('Email address');
				await expect.element(address).toBeEnabled();
				await address.fill('ada@example.test');
				for (const animation of document.getAnimations()) animation.finish();
				await tick();
				const page_color = getComputedStyle(document.documentElement).backgroundColor;
				const canvas = alpha(page_color) === 255 ? page_color : dark ? 'black' : 'white';
				const check_visible_text = (step: string) => {
					const texts = [
						...target.querySelectorAll<HTMLElement>(
							'h1, h2, p, label, a, button, input, span, legend'
						)
					].filter(
						(element) =>
							element.checkVisibility() &&
							!element.matches(':disabled, [aria-disabled="true"]') &&
							(element instanceof HTMLInputElement
								? element.value !== ''
								: [...element.childNodes].some(
										(node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() !== ''
									))
					);
					expect(texts.length).toBeGreaterThanOrEqual(5);
					for (const element of texts) {
						const style = getComputedStyle(element);
						const background = painted_background(element, canvas);
						const size = parseFloat(style.fontSize);
						const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
						expect(
							contrast(style.color, background, canvas),
							`${dark ? 'dark' : 'light'} [${step}] <${element.localName}> ${element instanceof HTMLInputElement ? element.value : element.textContent?.trim().slice(0, 40)} (${style.color} on ${background})`
						).toBeGreaterThanOrEqual(large ? 3 : 4.5);
					}
				};
				check_visible_text('address');
				await page.getByRole('button', { name: 'Send sign-in code' }).click();
				await expect
					.element(page.getByRole('heading', { name: 'Enter your code' }))
					.toBeInTheDocument();
				for (const animation of document.getAnimations()) animation.finish();
				await tick();
				check_visible_text('code');
			} finally {
				await unmount(view);
			}
		}
	} finally {
		document.documentElement.classList.remove('dark');
		target.remove();
		await dispose();
	}
});

it('keeps the language choices usable with touch, a keyboard and large text', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const previous = {
		width: innerWidth,
		height: innerHeight,
		size: document.documentElement.style.fontSize
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, { target, props: { api } });
	try {
		await page.viewport(320, 568);
		document.documentElement.style.fontSize = '20px';
		const toggle = page.getByRole('button', { name: 'Switch language' });
		await toggle.click();
		await expect.element(page.getByRole('radiogroup')).toBeVisible();
		const options = document.querySelectorAll<HTMLElement>('[role=radio]');
		expect(options.length).toBeGreaterThan(1);
		for (const option of options) {
			const box = option.getBoundingClientRect();
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.left).toBeGreaterThanOrEqual(0);
			expect(box.right).toBeLessThanOrEqual(innerWidth);
		}
		await userEvent.keyboard('{Escape}');
		await expect.element(toggle).toHaveFocus();
		await expect.element(page.getByRole('radiogroup')).not.toBeInTheDocument();
	} finally {
		document.documentElement.style.fontSize = previous.size;
		await unmount(view);
		target.remove();
		await dispose();
		await page.viewport(previous.width, previous.height);
	}
});

it('links the code label to the field and returns to the saved address for correction', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const previous = { width: innerWidth, height: innerHeight };
	await page.viewport(320, 568);
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, { target, props: { api } });
	try {
		const address = page.getByLabelText('Email address');
		await address.fill('ada@x.test');
		await page.getByRole('button', { name: 'Send sign-in code' }).click();
		await expect
			.element(page.getByRole('heading', { name: 'Enter your code' }))
			.toBeInTheDocument();
		const code = required(
			target.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')
		);
		expect(code.labels?.[0]?.textContent?.trim()).toBe('Six-digit code');
		await expect.element(code).toHaveFocus();
		const panel = required(target.querySelector('.access-panel-body'));
		const cells = target.querySelectorAll('[data-pin-cell]');
		expect(cells).toHaveLength(6);
		expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth + 1);
		expect(required(cells[5]).getBoundingClientRect().right).toBeLessThanOrEqual(
			panel.getBoundingClientRect().right + 1
		);
		expect(code.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
		await page.getByRole('button', { name: 'Change email' }).click();
		await expect.element(address).toHaveValue('ada@x.test');
		await expect.element(address).toHaveFocus();
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
		await page.viewport(previous.width, previous.height);
	}
});

it('renders Gmail-style saved accounts on sign-in, supports 1-tap code send and account pill switching', async () => {
	localStorage.setItem(
		'fuselage.signin.recent',
		JSON.stringify(['dion@norbital.ai', 'alt@norbital.ai'])
	);
	const sent: string[] = [];
	const localApi: ShellApi = {
		...api,
		send_code: (target) =>
			Effect.sync(() => {
				sent.push(target);
			})
	};
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, { target, props: { api: localApi } });
	try {
		await expect.element(page.getByRole('heading', { name: 'Choose an account' })).toBeVisible();
		await expect.element(page.getByText('Last used')).toBeVisible();
		await page.getByRole('button', { name: /dion@norbital\.ai.*Last used/ }).click();
		expect(sent).toEqual(['dion@norbital.ai']);
		await expect.element(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
		const pill = page.getByRole('button', { name: 'dion@norbital.ai: Switch account' });
		await expect.element(pill).toBeVisible();
		await pill.click();
		await page.getByRole('button', { name: 'alt@norbital.ai' }).click();
		expect(sent).toEqual(['dion@norbital.ai', 'alt@norbital.ai']);
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
		localStorage.clear();
	}
});

it('an email sign-in is the host’s, and only a mobile number is asked for here', async () => {
	const handed: string[] = [];
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const { default: SignIn } = await import('../src/shell/auth/SignIn.svelte');
	const before = location.href;
	history.replaceState(null, '', '?by=phone&prompt=select_account');
	const view = mount(SignIn, {
		target,
		props: {
			api: {
				...api,
				methods: () =>
					Effect.succeed({ email: true, phone: true, whatsapp: false, signup: [], locale: 'en' })
			},
			t: (key: string) => key,
			next: '/',
			workspace: 'Acme',
			sso: 'https://colony.example/__colony/auth?from=acme',
			on_sso: (href: string) => handed.push(href),
			locale: 'zh-CN'
		}
	});
	try {
		await expect.element(page.getByLabelText('Mobile number')).toBeInTheDocument();
		expect(handed).toEqual([]);
		await page.getByRole('button', { name: 'Use email instead' }).click();
		await expect
			.poll(() => handed)
			.toEqual([
				'https://colony.example/__colony/auth?from=acme&lang=zh&prompt=select_account&phone=1'
			]);
		await expect.element(page.getByLabelText('Email address')).not.toBeInTheDocument();
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
		history.replaceState(null, '', before);
	}
});

it('RFC 0004: saved phone account renders a phone icon instead of "+" as its avatar initial', async () => {
	localStorage.clear();
	localStorage.setItem('fuselage.signin.recent', JSON.stringify(['+6591234567']));
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(AccessCard, {
		target,
		props: {
			api: {
				...api,
				methods: () =>
					Effect.succeed({ email: false, phone: true, whatsapp: false, signup: [], locale: 'en' })
			}
		}
	});
	try {
		await expect.element(page.getByRole('heading', { name: 'Choose an account' })).toBeVisible();
		const btn = page.getByRole('button', { name: /^\+6591234567/ });
		await expect.element(btn).toBeVisible();
		// Avatar tile must NOT render "+" text for E.164 phone numbers
		const avatarSpan = target.querySelector('button span.rounded-full');
		expect(avatarSpan?.textContent?.trim()).toBe('');
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
		localStorage.clear();
	}
});

it('RFC 0004: sidebar workspace switcher is a top-level platform link with zero embedded iframes', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const { default: Nav } = await import('../src/shell/Nav.svelte');
	const switcherHref = 'https://colony.example/__colony/auth?view=workspaces&from=acme';
	const view = mount(Nav, {
		target,
		props: {
			model: {
				workspace: {
					handle: 'acme',
					name: 'Acme',
					logo: null,
					switch: switcherHref
				},
				sections: [],
				utilities: [],
				user: { name: 'Ada', email: 'ada@acme.test', role: 'Admin' }
			},
			t: (key: string) => key,
			on_navigate: () => undefined,
			on_sign_out: () => undefined,
			on_toggle: () => undefined
		}
	});
	try {
		const switcher = page.getByTestId('workspace-switcher');
		await expect.element(switcher).toBeVisible();
		await expect.element(switcher).toHaveAttribute('href', switcherHref);
		expect(target.querySelectorAll('iframe')).toHaveLength(0);
		// Must not look like an in-app combobox; renders a navigation indicator instead of chevrons-up-down.
		expect(switcher.element().innerHTML).not.toContain('chevrons-up-down');
	} finally {
		await unmount(view);
		target.remove();
		await dispose();
	}
});
