/** Values a workspace's rows really hold, and the ones a layout forgets: long, unbroken, multi-line, wide, empty. */
export const HOSTILE: readonly string[] = [
	'CNY 18,000.00',
	'-1234567890123456789012345678901234567890.123456789',
	'A'.repeat(400),
	'word '.repeat(120),
	'https://example.com/' + 'path/'.repeat(60) + '?q=' + 'x'.repeat(200),
	'first line\nsecond line\nthird line\n\nfifth',
	'tab\tseparated\tvalue',
	'汉字'.repeat(150),
	'مرحبا بالعالم '.repeat(40),
	'👩‍👩‍👧‍👦🏳️‍🌈'.repeat(40),
	'é̂̃̄'.repeat(80),
	'zero​width​space'.repeat(40),
	'‮right-to-left override',
	'<script>alert(1)</script><img src=x onerror=alert(1)>',
	'   leading and trailing   ',
	'',
	'0'
];

/** The whole matrix (every value, width and seed) runs with `VITE_HOSTILE_FULL=1`; a normal run takes the values and widths that have found faults. */
export const FULL: boolean = import.meta.env['VITE_HOSTILE_FULL'] === '1';

const clipsX = (element: Element) => getComputedStyle(element).overflowX !== 'visible';

/**
 * What a hostile value did to the layout under `root`, one line per fault:
 * - `column`: text set one character to a line (a box squeezed to its narrowest, as a table cell that wrapped anywhere);
 * - `overflow`: a box drawn past `root`'s sides that nothing clips or scrolls;
 * - `markup`: a value that became an element.
 */
export const misrendered = (root: HTMLElement): string[] => {
	const faults: string[] = [],
		frame = root.getBoundingClientRect();
	const name = (element: Element) =>
		`${element.tagName.toLowerCase()}${[...element.attributes]
			.filter((attribute) => attribute.name.startsWith('data-'))
			.map((attribute) => `[${attribute.name}]`)
			.join('')} "${(element.textContent ?? '').trim().slice(0, 20)}"`;
	for (const element of root.querySelectorAll<HTMLElement>('*')) {
		const box = element.getBoundingClientRect();
		if (box.width === 0 && box.height === 0) continue;
		const style = getComputedStyle(element);
		if (style.visibility === 'hidden' || style.position === 'fixed') continue;
		const own = [...element.childNodes]
			.filter((node) => node.nodeType === Node.TEXT_NODE)
			.map((node) => node.textContent ?? '')
			.join('')
			.trim();
		const size = Number.parseFloat(style.fontSize) || 16;
		if (own.length >= 4 && box.width < size * 2 && box.height > size * 4)
			faults.push(`column: ${name(element)} is ${Math.round(box.width)}x${Math.round(box.height)}`);
		if (box.right > frame.right + 1 || box.left < frame.left - 1) {
			let clipped = false;
			for (
				let up = element.parentElement;
				up !== null && up !== root.parentElement;
				up = up.parentElement
			)
				if (clipsX(up)) {
					clipped = true;
					break;
				}
			if (!clipped)
				faults.push(
					`overflow: ${name(element)} spans ${Math.round(box.left - frame.left)}..${Math.round(box.right - frame.left)} of ${Math.round(frame.width)}`
				);
		}
	}
	if (root.querySelector('script, img[onerror]') !== null)
		faults.push('markup: a value became an element');
	return faults;
};
