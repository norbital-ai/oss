// MapLibre at its loader boundary (module, styles and worker): happy-dom has no WebGL. Projection is linear (10px a degree) so marks land
// predictably. One fake for every file: files share a worker's module cache, so a second fake of the same module would
// leave its file reading state the map never wrote to.
type Style = {
	layers: readonly { id: string; paint?: { readonly [property: string]: unknown } }[];
};
type Bounds = readonly [readonly [number, number], readonly [number, number]];

const lands: unknown[] = [],
	fits: unknown[] = [],
	eased: unknown[] = [];
const live: { zoom: number; fire: (event: string, payload?: unknown) => void }[] = [];
const dragPanCalls: ('enable' | 'disable')[] = [];
/** What the fake maps were asked, and what they answer: a file sets `zoom` and `inView` before it mounts. */
export const gl = {
	maps: 0,
	removed: 0,
	zoom: 3,
	inView: false,
	lands,
	fits,
	eased,
	live,
	dragPanCalls
};
export const reset = () => {
	gl.maps = gl.removed = 0;
	gl.zoom = 3;
	gl.inView = false;
	live.splice(0);
	dragPanCalls.splice(0);
	for (const list of [lands, fits, eased]) list.splice(0);
};

const land = (style: Style) => style.layers[0]?.paint?.['background-color'];
export class Map {
	zoom = gl.zoom;
	handlers: { [event: string]: ((payload?: unknown) => void)[] } = {};
	touchZoomRotate = { disableRotation: () => {} };
	dragPan = {
		disable: () => {
			dragPanCalls.push('disable');
		},
		enable: () => {
			dragPanCalls.push('enable');
		}
	};
	constructor(options: { style: Style }) {
		gl.maps++;
		lands.push(land(options.style));
		live.push(this);
	}
	on(event: string, handler: (payload?: unknown) => void) {
		(this.handlers[event] ??= []).push(handler);
		return this;
	}
	once(event: string, handler: (payload?: unknown) => void) {
		return this.on(event, handler);
	}
	fire(event: string, payload?: unknown) {
		for (const handler of this.handlers[event] ?? []) handler(payload);
	}
	getZoom = () => this.zoom;
	getCenter = () => ({ lng: 0, lat: 0 });
	getBounds = () => ({ contains: () => gl.inView });
	project = ([lng, lat]: [number, number]) => ({ x: lng * 10, y: lat * 10 });
	unproject = ([x, y]: [number, number]) => ({ lng: x / 10, lat: y / 10 });
	fitBounds = (bounds: Bounds) => {
		fits.push(bounds);
	};
	easeTo = (options: unknown) => {
		eased.push(options);
	};
	setStyle = (style: Style) => {
		lands.push(land(style));
	};
	addControl = () => {};
	remove = () => {
		gl.removed++;
	};
}
export class NavigationControl {}

export const load_maplibre = () => Promise.resolve({ Map, NavigationControl });
