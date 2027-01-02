// The document's head starts what a member's page needs before any module has loaded: the caller's boot and the live
// stream (`preboot_script`, which `fuselage build` writes into the document). The shell takes each once: the boot by
// its URL (`take_boot`), the stream with the frames it heard meanwhile (`take_stream`). A stream no client takes (another
// tab leads, or the page boots a kiosk or a visitor) closes once the client hears its own hello (`discard_stream`).
import { Option, Predicate, Schema } from 'effect';
import { FUSELAGE, PATHS } from '../protocol/wire.ts';
import type { EventSourceLike } from './stream.ts';

const GLOBAL = 'fuselage_preboot';

/**
 * The inline script, for the document's head after `<meta name="fuselage-base">`. A kiosk page boots its kiosk and streams
 * as it, so it starts nothing; the access pages start no stream, and neither does a snapshot page or a browser without
 * `EventSource`. A stream that fails before a client takes it closes, and the client opens its own.
 */
export const preboot_script = (): string =>
	`(function(){var w=window,m=document.querySelector('meta[name="fuselage-base"]'),b=(m&&m.getAttribute('content'))||'',p=location.pathname.slice(b.length);` +
	`if(/^\\/kiosk(\\/|$)/.test(p))return;` +
	`var u=b+'${FUSELAGE}/shell',r=fetch(u,{credentials:'same-origin',cache:'no-cache'}),o={boot:{url:u,response:r}};r.catch(function(){});w.${GLOBAL}=o;` +
	`if(/^\\/(sign-in|invite|verify-email)(\\/|$)/.test(p)||w.fuselage_live_mode==='snapshot'||typeof EventSource!=='function')return;` +
	`var l=b+'${PATHS.live}',s=new EventSource(l,{withCredentials:true}),f=[],v={url:l,source:s,frames:f,failed:false};` +
	`s.onmessage=function(e){f.push(e.data)};s.onerror=function(){v.failed=true;s.close()};o.live=v})()`;

const Boot = Schema.Struct({
	url: Schema.String,
	response: Schema.declare((u: unknown): u is Promise<unknown> => Predicate.isPromise(u))
});
const Live = Schema.Struct({
	url: Schema.String,
	source: Schema.declare(
		(u: unknown): u is EventSource => typeof EventSource !== 'undefined' && u instanceof EventSource
	),
	frames: Schema.Array(Schema.String),
	failed: Schema.Boolean
});
const decodeBoot = Schema.decodeUnknownOption(Boot);
const decodeLive = Schema.decodeUnknownOption(Live);

/** What the script left on the document for `key`, which leaves it: each is taken once. */
const claim = <A>(
	key: 'boot' | 'live',
	decode: (u: unknown) => Option.Option<A>
): Option.Option<A> => {
	if (typeof window === 'undefined') return Option.none();
	const started: unknown = Reflect.get(window, GLOBAL);
	if (!Predicate.isObject(started)) return Option.none();
	const item: unknown = Reflect.get(started, key);
	Reflect.deleteProperty(started, key);
	return decode(item);
};
const same = (a: string, b: string) =>
	new URL(a, location.href).href === new URL(b, location.href).href;

/** The boot the document started, as the response to the shell's own first `GET` of that URL; none after it. */
export const take_boot = (
	input: RequestInfo | URL,
	init: RequestInit | undefined
): Promise<Response> | undefined => {
	if ((init?.method ?? 'GET') !== 'GET' || typeof window === 'undefined') return undefined;
	const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
	const started: unknown = Reflect.get(window, GLOBAL);
	if (!Predicate.isObject(started)) return undefined;
	const pending = Option.getOrUndefined(decodeBoot(Reflect.get(started, 'boot')));
	if (pending === undefined || !same(pending.url, url)) return undefined;
	Reflect.deleteProperty(started, 'boot');
	return pending.response.then((response) =>
		response instanceof Response
			? response
			: Promise.reject(new TypeError('The document started a boot that answered no response.'))
	);
};

/**
 * The stream the document opened to `url`, still open, as the client's own: the frames it heard first are delivered as
 * soon as the client listens, then each as it comes. None if it failed, went elsewhere or was taken.
 */
export const take_stream = (url: string): EventSourceLike | undefined => {
	const started = Option.getOrUndefined(claim('live', decodeLive));
	if (started === undefined) return undefined;
	const { source } = started;
	if (started.failed || source.readyState === EventSource.CLOSED || !same(started.url, url)) {
		source.close();
		return undefined;
	}
	const held = [...started.frames];
	let listener: EventSourceLike['onmessage'] = null;
	const adopted: EventSourceLike = {
		url: source.url,
		get onmessage() {
			return listener;
		},
		set onmessage(next) {
			listener = next;
			for (const data of held.splice(0)) next?.(new MessageEvent('message', { data }));
		},
		onerror: null,
		close: () => source.close()
	};
	source.onmessage = (event: MessageEvent<string>) => {
		if (listener === null) held.push(event.data);
		else listener(event);
	};
	source.onerror = (event) => adopted.onerror?.(event);
	return adopted;
};

/** Closes the stream the document opened if no client took it: called once a client has its own connection's hello. */
export const discard_stream = (): void => {
	Option.getOrUndefined(claim('live', decodeLive))?.source.close();
};
