// Use the SDK's shared storage shim and offline icon cache before shell components load.
import '../../fuselage-cli/src/test/dom.ts';
import { icons as vscodeIcons } from '@iconify-json/vscode-icons/index.js';
import { addCollection } from '@iconify/svelte/dist/functions';

// Restore native AbortController/AbortSignal so Bun node:fs calls inside Effect NodeFileSystem accept signals under happy-dom.
const nativeAbort: unknown = Reflect.get(process, Symbol.for('norbital.test.nativeAbort'));
if (
	typeof nativeAbort === 'object' &&
	nativeAbort !== null &&
	'AbortController' in nativeAbort &&
	'AbortSignal' in nativeAbort
) {
	Object.defineProperty(globalThis, 'AbortController', {
		value: nativeAbort.AbortController,
		configurable: true,
		writable: true
	});
	Object.defineProperty(globalThis, 'AbortSignal', {
		value: nativeAbort.AbortSignal,
		configurable: true,
		writable: true
	});
}

// Studio's source tree uses this icon family in addition to the shared Lucide cache.
addCollection(vscodeIcons);

if (!('ResizeObserver' in globalThis)) {
	globalThis.ResizeObserver = class implements ResizeObserver {
		constructor(_callback: ResizeObserverCallback) {}
		observe(_target: Element, _options?: ResizeObserverOptions): void {}
		unobserve(_target: Element): void {}
		disconnect(): void {}
	};
}

if (!document.fonts) {
	Object.defineProperty(document, 'fonts', {
		value: { ready: Promise.resolve() },
		configurable: true
	});
}
