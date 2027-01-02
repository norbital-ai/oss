/// <reference types="@vitest/browser-playwright" />
// Command center → Alerts: the three things administrators are told of, saved together.
import { expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { mount, unmount } from 'svelte';
import { page } from 'vitest/browser';
import type { Json } from '../src/decl/values.ts';
import Alerts from '../src/shell/command-center/Alerts.svelte';
import { WorkspaceAlerts } from '../src/protocol/shell-schemas.ts';
import './support/shell.css';

it('shows what is told and saves the administrator’s choices', async () => {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	let settings: WorkspaceAlerts = {
		automation_failed: true,
		integration_failed: false,
		ai_spend_threshold_pct: 80,
		storage_nearly_full: true,
		maintenance: true,
		deployments: true,
		bulletin_admin: true
	};
	const view = mount(Alerts, {
		target,
		props: {
			api: {
				alerts: () => Effect.sync(() => ({ settings, ai_monthly_cap: 50, ai_monthly_spent: 12.5 })),
				settings_op: (op: string, input: Json) =>
					Effect.sync(() => {
						expect(op).toBe('set_alerts');
						settings = Schema.decodeUnknownSync(WorkspaceAlerts)(input);
						return input;
					})
			},
			t: (key: string) => key,
			locale: 'en'
		}
	});
	try {
		const automations = page.getByRole('checkbox', { name: /Automation failures/ });
		await expect.element(automations).toBeChecked();
		await expect.element(page.getByRole('checkbox', { name: /Integration/ })).not.toBeChecked();
		await expect.element(page.getByRole('checkbox', { name: /Maintenance notices/ })).toBeChecked();
		await expect.element(page.getByText(/\$12\.50 \/ \$50\.00 \(25%\)/)).toBeVisible();
		await automations.click();
		await page.getByRole('checkbox', { name: /Deployments/ }).click();
		await page.getByRole('spinbutton').fill('60');
		await page.getByRole('button', { name: 'Save alert settings' }).click();
		await expect
			.poll(() => settings)
			.toEqual({
				automation_failed: false,
				integration_failed: false,
				ai_spend_threshold_pct: 60,
				storage_nearly_full: true,
				maintenance: true,
				deployments: false,
				bulletin_admin: true
			});
		await page.getByRole('checkbox', { name: /AI budget/ }).click();
		await page.getByRole('button', { name: 'Save alert settings' }).click();
		await expect.poll(() => settings.ai_spend_threshold_pct).toBe(null);
		await expect.element(automations).not.toBeChecked();
	} finally {
		await unmount(view);
		await dispose();
		target.remove();
	}
});
