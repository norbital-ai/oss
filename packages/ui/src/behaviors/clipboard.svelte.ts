// Composable clipboard behavior with async Clipboard API and auto-resetting `copied` state.
// Used directly by `CopyText` and exported for tenant copy buttons.
import { onDestroy } from 'svelte';

/** Options for `create_clipboard`. */
export type ClipboardOptions = {
	/** Text to copy (reactive getter or static string). */
	text: string | (() => string);
	/** How long `copied` stays `true` in ms (default `1500`). */
	timeout_ms?: number;
	/** Optional callback after a copy attempt completes. */
	on_copy?: (ok: boolean, value: string) => void;
};

/** Return value of `create_clipboard`. */
export type Clipboard = ReturnType<typeof create_clipboard>;

function fallbackCopy(value: string): boolean {
	if (typeof document === 'undefined' || document.body === null) return false;
	const ta = document.createElement('textarea');
	ta.value = value;
	ta.setAttribute('readonly', '');
	ta.style.position = 'fixed';
	ta.style.top = '0';
	ta.style.left = '-9999px';
	ta.style.opacity = '0';
	const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	document.body.appendChild(ta);
	try {
		ta.focus({ preventScroll: true });
		ta.select();
		ta.setSelectionRange(0, value.length);
		return typeof document.execCommand === 'function' && document.execCommand('copy');
	} catch {
		return false;
	} finally {
		ta.remove();
		prevFocus?.focus({ preventScroll: true });
	}
}

/**
 * Headless clipboard copy behavior with transient `copied` indicator and `execCommand` fallback
 * for non-HTTPS contexts.
 */
export function create_clipboard(options: ClipboardOptions) {
	let copied = $state(false);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	onDestroy(() => {
		disposed = true;
		if (timer !== undefined) clearTimeout(timer);
	});

	async function copy(override?: string): Promise<boolean> {
		const value = override ?? (typeof options.text === 'function' ? options.text() : options.text);
		let ok = false;
		if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
			try {
				await navigator.clipboard.writeText(value);
				ok = true;
			} catch (error) {
				console.warn('[ui] Clipboard write failed', error);
			}
		}
		if (!ok) {
			ok = fallbackCopy(value);
		}
		if (disposed) return ok;
		if (timer !== undefined) clearTimeout(timer);
		copied = ok;
		timer = undefined;
		if (ok) {
			timer = setTimeout(() => {
				copied = false;
				timer = undefined;
			}, options.timeout_ms ?? 1500);
		}
		options.on_copy?.(ok, value);
		return ok;
	}

	return {
		get copied() {
			return copied;
		},
		copy,
		reset() {
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			copied = false;
		}
	};
}
