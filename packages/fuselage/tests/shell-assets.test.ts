// @vitest-environment happy-dom
import './setup-happy-dom.js';
import { afterEach, expect, it, vi } from '@effect/vitest';
import { initialize_shell_assets, INITIAL_MODULES_ID } from '../src/shell/mount.ts';

afterEach(() => {
	document.getElementById(INITIAL_MODULES_ID)?.remove();
	vi.restoreAllMocks();
});

const initial = (css = ['assets/readiness.css'], nativeModules: string[] = []) => {
	const inventory = document.createElement('script');
	inventory.id = INITIAL_MODULES_ID;
	inventory.type = 'application/json';
	inventory.textContent = JSON.stringify({ css, native_modules: nativeModules });
	document.head.append(inventory);
};
// Observe the link at the DOM boundary. Attaching it to happy-dom would start a real HTTP request.
const captureStylesheet = () => {
	const pending = Promise.withResolvers<HTMLLinkElement>();
	vi.spyOn(document.head, 'append').mockImplementation((node) => {
		if (node instanceof HTMLLinkElement && node.rel === 'stylesheet') pending.resolve(node);
	});
	return pending.promise;
};

it('keeps target asset readiness pending until the declared stylesheet loads', async () => {
	initial();
	const requested = captureStylesheet();
	let settled = false;
	const ready = initialize_shell_assets('http://localhost/release/assets/shell.js').then(() => {
		settled = true;
	});
	const link = await requested;
	expect(link.href).toBe('http://localhost/release/assets/readiness.css');
	expect(settled).toBe(false);
	link.dispatchEvent(new Event('load'));
	await ready;
	expect(settled).toBe(true);
});

it('rejects target asset readiness on a stylesheet failure instead of exposing a partial workspace', async () => {
	initial();
	const requested = captureStylesheet();
	const ready = initialize_shell_assets('http://localhost/release/assets/shell.js');
	const refused = expect(ready).rejects.toThrow('Workspace stylesheet failed to load');
	const link = await requested;
	expect(link.href).toBe('http://localhost/release/assets/readiness.css');
	link.dispatchEvent(new Event('error'));
	await refused;
});

it('warms the optional module inventory only in the native mobile app', async () => {
	initial([], ['../outside-release.js']);
	const entry = 'http://localhost/release/assets/shell.js';
	await expect(initialize_shell_assets(entry)).resolves.toBeUndefined();
	Object.defineProperty(window, 'fuselage_device', {
		configurable: true,
		value: { platform: 'ios' }
	});
	try {
		await expect(initialize_shell_assets(entry)).rejects.toHaveProperty(
			'cause.message',
			'Initial workspace asset is outside this release.'
		);
	} finally {
		Reflect.deleteProperty(window, 'fuselage_device');
	}
});
