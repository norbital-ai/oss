import { expect, it, vi } from '@effect/vitest';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import VoiceNote from '../src/shell/agent/VoiceNote.svelte';
import './support/shell.css';

const button = (name: string) => page.getByRole('button', { name, exact: true });

it('records only on request and releases a late microphone grant when Back cancels the dialog', async () => {
	const audio = new AudioContext();
	const stream = audio.createMediaStreamDestination().stream;
	const pending = Promise.withResolvers<MediaStream>();
	const media = vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockReturnValue(pending.promise);
	const files: File[] = [];
	const component = mount(VoiceNote, {
		target: document.body,
		props: {
			t: (key: string) => key,
			disabled: false,
			on_attach: (notes: readonly File[]) => files.push(...notes)
		}
	});
	try {
		expect(media).not.toHaveBeenCalled();
		await button('Record voice note').click();
		await expect.element(button('Cancel')).toBeVisible();
		const back = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
		expect((document.activeElement ?? document).dispatchEvent(back)).toBe(false);
		await expect.element(button('Cancel')).not.toBeInTheDocument();
		pending.resolve(stream);
		await expect.poll(() => stream.active).toBe(false);
		expect(files).toEqual([]);
	} finally {
		media.mockRestore();
		await unmount(component);
		await audio.close();
	}
});

it('keeps denied microphone access recoverable without attaching a file', async () => {
	const media = vi
		.spyOn(navigator.mediaDevices, 'getUserMedia')
		.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
	const on_attach = vi.fn();
	const component = mount(VoiceNote, {
		target: document.body,
		props: { t: (key: string) => key, disabled: false, on_attach }
	});
	try {
		await button('Record voice note').click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent('Allow microphone access in Settings and try again.');
		await button('Cancel').click();
		await expect.element(button('Record voice note')).toBeVisible();
		expect(on_attach).not.toHaveBeenCalled();
	} finally {
		media.mockRestore();
		await unmount(component);
	}
});
