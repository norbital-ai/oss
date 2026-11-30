/** Only shell-owned attachments register landmarks. Captions, page text and selectors from the model never enter lookup. */
type Landmark = { element: Element; selector?: string };
const mounted = new Map<string, Set<Landmark>>();
export function tourAnchor(id?: string, selector?: string) {
	return (element: Element) => {
		if (!id) return;
		const entries = mounted.get(id) ?? new Set<Landmark>();
		const entry = selector ? { element, selector } : { element };
		entries.add(entry);
		mounted.set(id, entries);
		return () => {
			entries.delete(entry);
			if (!entries.size) mounted.delete(id);
		};
	};
}
/** Follow the selected primary tab. Panels may mount secondary tab lists before the highlight is measured. */
export const primaryTabAnchor = (id: string) =>
	tourAnchor(id, '[role="tablist"][data-tabs-variant="default"] > [role="tab"][aria-selected="true"]');

export function resolveLandmark(id: string): HTMLElement | null {
	const matches = Array.from(mounted.get(id) ?? [])
		.flatMap(({ element, selector }) =>
			selector ? Array.from(element.querySelectorAll(selector)) : [element]
		)
		.filter(
			(el): el is HTMLElement =>
				el instanceof HTMLElement &&
				el.isConnected &&
				!el.closest(
					'[hidden],[inert],[aria-hidden="true"],[data-agent-hidden],[data-agent-secret],[data-agent-confirm],input[type=password]'
				) &&
				!el.matches(':disabled,[aria-disabled="true"]') &&
				el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
				el.getBoundingClientRect().width > 0 &&
				el.getBoundingClientRect().height > 0
		);
	return matches.length === 1 ? (matches[0] ?? null) : null;
}
export function uncovered(el: HTMLElement) {
	const r = el.getBoundingClientRect(),
		x = r.left + r.width / 2,
		y = r.top + r.height / 2;
	if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
	const top = document.elementsFromPoint(x, y).find((n) => !n.closest('[data-tour-overlay]'));
	return !!top && (el === top || el.contains(top));
}
