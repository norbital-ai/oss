// The kit draws lucide icons; populate Iconify's cache so no file waits on (or leaves) a CDN request for them.
import { afterAll } from '@effect/vitest';
import { icons as lucide } from '@iconify-json/lucide/index.js';
import { addCollection } from '@iconify/svelte/dist/functions';
addCollection(lucide);

// A desktop, whatever the host reports: a fine pointer that hovers. A Linux runner's headless Chromium reports
// `hover: none`, which neither a launch flag nor media emulation overrides, and the kit then opens hints by tap rather
// than by hover or focus. Until a test emulates touch (`Emulation.setTouchEmulationEnabled`), the hover and pointer
// queries answer as a desktop; every other query, and these under touch, are the browser's.
const DESKTOP: { readonly [query: string]: boolean } = {
	'(hover:none)': false,
	'(hover:hover)': true,
	'(any-hover:none)': false,
	'(any-hover:hover)': true,
	'(pointer:coarse)': false,
	'(pointer:fine)': true,
	'(any-pointer:coarse)': false,
	'(any-pointer:fine)': true
};
// The browser project shares a page. Wrapping the last file's media queries doubles
// the change relays at every setup, so a later touch switch can freeze Chromium.
const original = window.matchMedia;
const host = original.bind(window);
const listeners = new AbortController();
const touch = host('(pointer: coarse)');
class Desktop extends EventTarget implements MediaQueryList {
	onchange: MediaQueryList['onchange'] = null;
	private readonly real: MediaQueryList;
	private readonly desktop: boolean;
	constructor(real: MediaQueryList, desktop: boolean) {
		super();
		this.real = real;
		this.desktop = desktop;
		const relay = () => this.dispatchEvent(new Event('change'));
		real.addEventListener('change', relay, { signal: listeners.signal });
		touch.addEventListener('change', relay, { signal: listeners.signal });
	}
	get media() {
		return this.real.media;
	}
	get matches() {
		return navigator.maxTouchPoints > 0 ? this.real.matches : this.desktop;
	}
	addListener() {}
	removeListener() {}
}
window.matchMedia = (query) => {
	const desktop = DESKTOP[query.replace(/\s/g, '')];
	return desktop === undefined ? host(query) : new Desktop(host(query), desktop);
};
afterAll(() => {
	listeners.abort();
	window.matchMedia = original;
});
