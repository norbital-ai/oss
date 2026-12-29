import { expect, it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, tick, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import ComposerFixture from './support/bulletin-composer.svelte';
import './support/shell.css';

const mentions = {
	people: [
		{ id: 'u-alice', name: 'ALICE MEI LIN', email: 'alice@example.com' },
		{ id: 'u-bob', name: 'Bob Lim', email: 'bob@example.com' }
	],
	tickets: [
		{ id: 't-1', number: 1, title: 'Quarterly invoice summary calculation', status: 'merged' },
		{ id: 't-2', number: 2, title: 'Invite warehouse coordinators', status: 'blocked' }
	]
} as const;

it('inserts removable WYSIWYG @person and #ticket badges, dismisses immediately on pick or Space, and drops removed mentions on submit', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const sent: { text: string; mentionedIds: readonly string[] }[] = [];
	const target = document.createElement('div');
	target.style.padding = '240px 24px 24px';
	document.body.replaceChildren(target);
	const view = mount(ComposerFixture, {
		target,
		props: {
			mentions,
			onSend: (text: string, mentionedIds: readonly string[]) => {
				sent.push({ text, mentionedIds });
			}
		}
	});
	try {
		const editor = page.getByRole('textbox', { name: 'Comments' });
		await expect.element(editor).toBeVisible();
		await editor.click();

		// 1. Typing @ opens the menu and clicking a person inserts an atomic WYSIWYG badge + immediately dismisses the dropdown.
		await userEvent.keyboard('@mei');
		await expect.element(page.getByRole('option', { name: /ALICE MEI LIN/ })).toBeVisible();
		await page.getByRole('option', { name: /ALICE MEI LIN/ }).click();
		await tick();

		expect(document.querySelector('[data-command-menu]')).toBeNull();
		const personChip = target.querySelector<HTMLElement>(
			'[data-composer-chip="mention"][data-chip-id="u-alice"]'
		);
		expect(personChip).not.toBeNull();
		expect(personChip?.contentEditable).toBe('false');
		expect(personChip?.textContent).toContain('@ALICE MEI LIN');

		// 2. Typing another @query then pressing Space immediately dismisses the dropdown without inserting a badge.
		await userEvent.keyboard('@bob ');
		await tick();
		expect(document.querySelector('[data-command-menu]')).toBeNull();

		// 3. Typing # opens ticket suggestions and selecting inserts a WYSIWYG #ticket badge matching CommentText.
		await userEvent.keyboard('#1');
		await expect
			.element(page.getByRole('option', { name: /#1 Quarterly invoice summary/ }))
			.toBeVisible();
		await page.getByRole('option', { name: /#1 Quarterly invoice summary/ }).click();
		await tick();

		expect(document.querySelector('[data-command-menu]')).toBeNull();
		const ticketChip = target.querySelector<HTMLElement>(
			'[data-composer-chip="ticket"][data-chip-label="#1"]'
		);
		expect(ticketChip).not.toBeNull();
		expect(ticketChip?.textContent).toContain('#1');

		await userEvent.keyboard('please check');
		await tick();

		// 4. Clicking the × button on a person chip removes both the badge and its ID from submission.
		const removePerson = personChip?.querySelector<HTMLButtonElement>('[data-chip-remove]');
		expect(removePerson).not.toBeNull();
		removePerson?.click();
		await tick();
		expect(
			target.querySelector('[data-composer-chip="mention"][data-chip-id="u-alice"]')
		).toBeNull();

		// Re-add Alice via space-collapsed search + Enter, then submit and verify serialized payload + editor reset.
		await userEvent.keyboard(' @meilin');
		await expect.element(page.getByRole('option', { name: /ALICE MEI LIN/ })).toBeVisible();
		await userEvent.keyboard('{Enter}');
		await tick();
		expect(document.querySelector('[data-command-menu]')).toBeNull();
		expect(
			target.querySelector('[data-composer-chip="mention"][data-chip-id="u-alice"]')
		).not.toBeNull();

		await page.getByRole('button', { name: 'Add comment' }).click();
		await tick();

		expect(sent).toHaveLength(1);
		expect(sent[0]?.mentionedIds).toEqual(['u-alice']);
		expect(sent[0]?.text).toContain('#1');
		expect(sent[0]?.text).toContain('@ALICE MEI LIN');
		expect(sent[0]?.text).toContain('please check');
		// After submit, the composer resets cleanly.
		expect(target.querySelector('[data-composer-chip]')).toBeNull();
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});

it('removes an inline mention badge atomically on Backspace', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const sent: { text: string; mentionedIds: readonly string[] }[] = [];
	const target = document.createElement('div');
	target.style.padding = '240px 24px 24px';
	document.body.replaceChildren(target);
	const view = mount(ComposerFixture, {
		target,
		props: {
			mentions,
			onSend: (text: string, mentionedIds: readonly string[]) => {
				sent.push({ text, mentionedIds });
			}
		}
	});
	try {
		const editor = page.getByRole('textbox', { name: 'Comments' });
		await editor.click();
		await userEvent.keyboard('@bob');
		await expect.element(page.getByRole('option', { name: /Bob Lim/ })).toBeVisible();
		await userEvent.keyboard('{Enter}');
		await tick();

		expect(
			target.querySelector('[data-composer-chip="mention"][data-chip-id="u-bob"]')
		).not.toBeNull();
		// First Backspace removes trailing auto-space; second Backspace removes the badge atomically.
		await userEvent.keyboard('{Backspace}{Backspace}');
		await tick();
		expect(target.querySelector('[data-composer-chip="mention"][data-chip-id="u-bob"]')).toBeNull();
		await expect.element(page.getByRole('button', { name: 'Add comment' })).toBeDisabled();
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});
