/** Where everything matching `selector` stands, so a test can say nothing moved. */
export const positions = (target: HTMLElement, selector: string) =>
	[...target.querySelectorAll<HTMLElement>(selector)]
		.filter((node) => !node.classList.contains('sr-only'))
		.map((node, index) => {
			const { left, top, width, height } = node.getBoundingClientRect();
			const name = node.id || node.dataset['field'] || index;
			return `${node.tagName.toLowerCase()} ${name}: ${[left, top, width, height].map((n) => Math.round(n * 10) / 10).join(' ')}`;
		});

/** Fonts have loaded and two frames are painted: layout has settled. */
export const settled = async () => {
	await document.fonts.ready;
	await new Promise<void>((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
	);
};
