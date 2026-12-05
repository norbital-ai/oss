import './dom.ts';
import { afterEach, expect, it, vi } from '@effect/vitest';
import { begin_workspace_navigation } from '../src/utilities/workspace-navigation.ts';

const disposers: (() => void)[] = [];
const initialUrl = location.href;
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	document.body.replaceChildren();
	history.replaceState(null, '', initialUrl);
	vi.unstubAllGlobals();
});
const cover = () => document.querySelector('.workspace-opening');

it('reports a workspace handoff without replacing its current screen or moving focus', () => {
	const button = document.createElement('button');
	document.body.append(button);
	button.focus();
	const stop = begin_workspace_navigation('Opening workspace…');
	disposers.push(stop);
	expect(cover()?.textContent).toContain('Opening workspace…');
	expect(cover()?.getAttribute('role')).toBe('status');
	expect(cover()?.getAttribute('aria-busy')).toBe('true');
	expect(document.activeElement).toBe(button);
	stop();
	expect(cover()).toBeNull();
	expect(document.activeElement).toBe(button);
});

it('clears a failed or aborted navigation without disturbing keyboard focus', () => {
	const navigation = new EventTarget();
	vi.stubGlobal('navigation', navigation);
	const button = document.createElement('button');
	document.body.append(button);
	button.focus();
	disposers.push(begin_workspace_navigation('Opening workspace…'));
	expect(document.activeElement).toBe(button);
	navigation.dispatchEvent(new Event('navigateerror'));
	expect(cover()).toBeNull();
	expect(document.activeElement).toBe(button);
	disposers.push(begin_workspace_navigation('Opening workspace…'));
	const controller = new AbortController();
	const event = new Event('navigate');
	Object.defineProperty(event, 'signal', { value: controller.signal });
	navigation.dispatchEvent(event);
	controller.abort();
	expect(cover()).toBeNull();
});

it('does not cache a stale cover on Back or retain one after a cancelled unload or Escape', async () => {
	for (const type of ['pagehide', 'pageshow', 'popstate']) {
		disposers.push(begin_workspace_navigation('Opening workspace…'));
		window.dispatchEvent(new Event(type));
		expect(cover()).toBeNull();
	}
	disposers.push(begin_workspace_navigation('Opening workspace…'));
	const leaving = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(leaving);
	leaving.preventDefault();
	await Promise.resolve();
	expect(cover()).toBeNull();
	disposers.push(begin_workspace_navigation('Opening workspace…'));
	window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
	expect(cover()).toBeNull();
});
