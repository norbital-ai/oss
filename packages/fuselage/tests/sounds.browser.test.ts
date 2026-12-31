import { addIcon, getIcon } from '@iconify/svelte/dist/functions';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import Sounds from './support/sounds.svelte';
import ChannelList from '../src/shell/notifications/ChannelList.svelte';
import { driverIcon } from '../src/shell/integration/setup.ts';
import type { NoticeChannel } from '../src/decl/workspace-client.ts';
import { required } from './support/required.ts';
import './support/filter-editor.css';

for (const driver of ['whatsapp', 'wechat'])
	addIcon(driverIcon(driver), required(getIcon('lucide:message-square')));

it('enables native browser audio from Test sound and keeps the settings usable on desktop and mobile', async () => {
	const oscillator = vi.spyOn(AudioContext.prototype, 'createOscillator');
	try {
		for (const width of [1200, 390]) {
			await page.viewport(width, 900);
			const target = document.createElement('div');
			document.body.append(target);
			const app = mount(Sounds, { target });
			try {
				await expect.element(page.getByRole('switch', { name: 'Play sounds' })).toBeVisible();
				const before = oscillator.mock.calls.length;
				await page.getByRole('button', { name: 'Test sound' }).click();
				await expect
					.element(page.getByRole('status'))
					.toHaveTextContent(
						'Browser audio is ready. If you hear nothing, check the tab’s mute setting and your device volume.'
					);
				expect(oscillator.mock.calls.length).toBe(before + 2);
				await page.getByRole('button', { name: 'Test sound' }).click();
				await expect.poll(() => oscillator.mock.calls.length).toBe(before + 4);
				await page.getByRole('switch', { name: 'Play sounds' }).click();
				await expect
					.element(page.getByRole('switch', { name: 'Play sounds' }))
					.toHaveAttribute('aria-checked', 'false');
				await expect.element(page.getByRole('button', { name: 'Test sound' })).toBeDisabled();
				await expect.element(page.getByRole('status')).toHaveTextContent('Sounds are off.');
				await page.getByRole('switch', { name: 'Play sounds' }).click();
				await expect.poll(() => oscillator.mock.calls.length).toBe(before + 6);
				expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
				await page.screenshot({ path: `../../../.vitest/sounds-${width}.png` });
			} finally {
				await unmount(app);
				target.remove();
			}
		}
	} finally {
		oscillator.mockRestore();
		await page.viewport(1200, 900);
	}
});

it('lists a member\'s notification channels: one switch each, none where they have no address, and a code to link a chat account', async () => {
	// a waiting code reads the channels again on the edge's runtime
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	try {
		for (const width of [1200, 390]) {
			await page.viewport(width, 900);
			const target = document.createElement('div');
			document.body.append(target);
			const toggled: Array<[string, boolean]> = [],
				linked: string[] = [];
			const off = { on: false, address: null, linkable: false, offered: true };
			const channels: readonly NoticeChannel[] = [
				{ ...off, channel: 'email', kind: 'email', address: 'ada@acme.io', on: true },
				{ ...off, channel: 'sms', kind: 'sms' },
				{
					...off,
					channel: 'wa',
					kind: 'connection',
					integration: 'whatsapp',
					name: 'Field',
					address: '6591234567@s.whatsapp.net'
				},
				{
					...off,
					channel: 'wx',
					kind: 'connection',
					integration: 'wechat',
					name: 'Official account with a very long name that must not push the switch away',
					linkable: true
				}
			];
			const app = mount(ChannelList, {
				target,
				props: {
					channels,
					intro: 'Every notification arrives in the app. Switch on where else it should reach you.',
					on_toggle: (id: string, on: boolean) => toggled.push([id, on]),
					on_link: (id: string) => linked.push(id),
					link: { channel: 'wx', code: 'ABCDEFGHJKLM', expires_at: '2026-12-31T00:10:00.000Z' },
					t: (key: string) => key
				}
			});
			try {
				await expect.element(page.getByText('ada@acme.io')).toBeVisible();
				await expect
					.element(page.getByRole('switch', { name: 'Notify on Email' }))
					.toHaveAttribute('aria-checked', 'true');
				// no mobile number: SMS says so and cannot be switched on
				await expect.element(page.getByText('No mobile number')).toBeVisible();
				await expect.element(page.getByRole('switch', { name: 'Notify on SMS' })).toBeDisabled();
				await page.getByRole('switch', { name: 'Notify on Email' }).click();
				await page.getByRole('switch', { name: 'Notify on WhatsApp · Field' }).click();
				expect(toggled).toEqual([
					['email', false],
					['wa', true]
				]);
				// a chat account with no address yet is linked by the member, with the code shown under its row
				await expect.element(page.getByText('Not linked yet')).toBeVisible();
				await expect.element(page.getByText('ABCDEFGHJKLM')).toBeVisible();
				await page.getByRole('button', { name: 'Link account' }).click();
				expect(linked).toEqual(['wx']);
				expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
				await page.screenshot({ path: `../../../.vitest/notification-channels-${width}.png` });
			} finally {
				await unmount(app);
				target.remove();
			}
		}
	} finally {
		await dispose();
		await page.viewport(1200, 900);
	}
});
