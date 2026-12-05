/** Report a normal workspace handoff without replacing its current screen or moving focus. */
export function begin_workspace_navigation(message: string): () => void {
	const cover = document.createElement('div');
	cover.className = 'workspace-opening access-loading-track';
	cover.setAttribute('role', 'status');
	cover.setAttribute('aria-live', 'polite');
	cover.setAttribute('aria-busy', 'true');
	const status = document.createElement('p');
	status.textContent = message;
	cover.append(status);
	document.body.append(cover);
	const navigation = window.navigation;
	let signal: AbortSignal | undefined;
	const stop = () => {
		cover.remove();
		window.removeEventListener('pagehide', stop);
		window.removeEventListener('pageshow', stop);
		window.removeEventListener('popstate', stop);
		window.removeEventListener('keydown', escape);
		window.removeEventListener('beforeunload', leaving);
		navigation?.removeEventListener('navigateerror', stop);
		navigation?.removeEventListener('navigate', navigating);
		signal?.removeEventListener('abort', stop);
	};
	const escape = (event: KeyboardEvent) => {
		if (event.key === 'Escape') stop();
	};
	const leaving = (event: BeforeUnloadEvent) => {
		// A refused unload leaves the current form usable, including browsers without Navigation API.
		queueMicrotask(() => {
			if (event.defaultPrevented) stop();
		});
	};
	const navigating = (event: Event) => {
		if ('signal' in event && event.signal instanceof AbortSignal) {
			signal?.removeEventListener('abort', stop);
			signal = event.signal;
			signal.addEventListener('abort', stop, { once: true });
		}
	};
	window.addEventListener('pagehide', stop);
	window.addEventListener('pageshow', stop);
	window.addEventListener('popstate', stop);
	window.addEventListener('keydown', escape);
	window.addEventListener('beforeunload', leaving);
	navigation?.addEventListener('navigateerror', stop);
	navigation?.addEventListener('navigate', navigating);
	return stop;
}
