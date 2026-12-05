export const currentSearchParams = (): URLSearchParams =>
	typeof location === 'undefined' || location.protocol === 'about:' || location.protocol === 'data:'
		? new URLSearchParams()
		: new URL(location.href).searchParams;

/** Whether `history.replaceState` / `pushState` is permitted in the current document origin. */
export const canMutateHistory = (): boolean =>
	typeof location !== 'undefined' &&
	typeof history !== 'undefined' &&
	location.origin !== 'null' &&
	location.protocol !== 'about:' &&
	location.protocol !== 'data:' &&
	location.protocol !== 'blob:';

/** Keep the current path, fragment and history state while replacing viewer parameters. */
export function replaceSearchParams(params: URLSearchParams): void {
	if (!canMutateHistory()) return;
	history.replaceState(
		history.state,
		'',
		`${location.pathname}${params.size > 0 ? `?${params}` : ''}${location.hash}`
	);
}

/** RFC 4122 v4 UUID that also works in non-secure / opaque-origin embedded frames where `crypto.randomUUID` is unavailable. */
export function randomId(): string {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}
	const bytes = new Uint8Array(16);
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
