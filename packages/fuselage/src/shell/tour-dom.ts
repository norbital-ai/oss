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
	tourAnchor(
		id,
		'[role="tablist"][data-tabs-variant="default"] > [role="tab"][aria-selected="true"]'
	);

const showing = (el: Element | null | undefined): el is HTMLElement =>
	el instanceof HTMLElement &&
	el.isConnected &&
	!el.closest(
		'[hidden],[inert],[aria-hidden="true"],[data-agent-hidden],[data-agent-secret],[data-agent-confirm],input[type=password]'
	) &&
	!el.matches(':disabled,[aria-disabled="true"]') &&
	el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
	el.getBoundingClientRect().width > 0 &&
	el.getBoundingClientRect().height > 0;

/**
 * The control that shows a hidden element again: the kit marks what it folds away (a phone's page scope, a closed
 * section, the other pane or tab) with the id of the control it folded into (`data-folded-into`).
 */
function foldOf(el: Element): HTMLElement | null {
	const into = el.closest('[data-folded-into]')?.getAttribute('data-folded-into');
	const control = into == null ? null : document.getElementById(into);
	return control === null || showing(control) ? control : foldOf(control);
}

/** The landmark's one element on screen; folded away, the control it folded into; `null` when neither shows. */
export function resolveLandmark(id: string): HTMLElement | null {
	const elements = Array.from(mounted.get(id) ?? []).flatMap(({ element, selector }) =>
		selector ? Array.from(element.querySelectorAll(selector)) : [element]
	);
	const shown = elements.filter(showing);
	const matches = shown.length > 0 ? shown : [...new Set(elements.map(foldOf).filter(showing))];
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
