/** WCAG contrast of `foreground` painted over `background`, itself over `canvasColor`: any color the browser paints. */
export const contrast = (foreground: string, background: string, canvasColor: string) => {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 1;
	const context = canvas.getContext('2d');
	if (context === null) throw new Error('Canvas color conversion is unavailable');
	const luminance = (color: string, underlay?: string) => {
		context.clearRect(0, 0, 1, 1);
		context.fillStyle = canvasColor;
		context.fillRect(0, 0, 1, 1);
		if (underlay !== undefined) {
			context.fillStyle = underlay;
			context.fillRect(0, 0, 1, 1);
		}
		context.fillStyle = color;
		context.fillRect(0, 0, 1, 1);
		const rgb = context.getImageData(0, 0, 1, 1).data;
		return [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
			const channel = (rgb[index] ?? 0) / 255;
			return (
				sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
			);
		}, 0);
	};
	const fg = luminance(foreground, background);
	const bg = luminance(background);
	return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
};

/** How opaque the browser paints a CSS color, 0 to 255. */
export const alpha = (color: string) => {
	const canvas = document.createElement('canvas');
	canvas.width = canvas.height = 1;
	const context = canvas.getContext('2d');
	if (context === null) throw new Error('Canvas color conversion is unavailable');
	context.fillStyle = color;
	context.fillRect(0, 0, 1, 1);
	return context.getImageData(0, 0, 1, 1).data[3] ?? 0;
};

/** Effective opaque background painted behind `element`, compositing translucent ancestor layers over `canvas`. */
export const painted_background = (element: Element, canvas: string) => {
	const layers: string[] = [];
	for (let at: Element | null = element; at !== null; at = at.parentElement) {
		const color = getComputedStyle(at).backgroundColor;
		if (alpha(color) === 0) continue;
		layers.push(color);
		if (alpha(color) === 255) break;
	}
	const out = document.createElement('canvas');
	out.width = out.height = 1;
	const context = out.getContext('2d');
	if (context === null) throw new Error('Canvas color conversion is unavailable');
	context.fillStyle = canvas;
	context.fillRect(0, 0, 1, 1);
	for (const color of layers.reverse()) {
		context.fillStyle = color;
		context.fillRect(0, 0, 1, 1);
	}
	const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
	return `rgb(${r}, ${g}, ${b})`;
};
