// `ctx.web`, `ctx.browser`, `ctx.files`, `ctx.convert`, `ctx.geo` and `ctx.request` of a script: an automation's own calls,
// answered by the dispatcher its runs use, over the files the person may read. What one makes joins their conversation's files.
import { Effect } from 'effect';
import { FacilityFailure, Port, type PortFailure } from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { type CrossAnswer, facility_wall_ms } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import type { FacilityFiles } from '../../facilities.ts';
import { factsOf } from '../../facility-facts.ts';
import { instanceRequest, instancesOf, requestKind } from '../../integrations/instances.ts';
import { layered } from '../../manifest.ts';
import type { FacilityCall } from '../../services.ts';
import { browserProfile } from '../browser.ts';
import { isObj } from '../json.ts';
import { type Consent, memberId } from './consent.ts';
import { browserTool, convertTool, filesTool, geoTool, requestTool, viewPageTool, webTool } from './definitions.ts';
import { canRead, recordFile, storeFile } from './files.ts';
import { attach, err, type Handling, ok, reachesWeb, told } from './helpers.ts';
import { withFiles } from './host.ts';
import { type AddTool, CallBytes, type ToolContext } from './types.ts';

const PLANNING = 'Plan mode changes nothing: put it in the plan.';

/** A crossing's answer as the tool's, its bytes beside the call's. */
const answerOf = Effect.fnUntraced(function* (answer: CrossAnswer): Handling {
	if (answer.ok) {
		(yield* CallBytes)?.answered.push(...(answer.bins ?? []));
		return ok(answer.value);
	}
	const { error } = answer;
	return err(error.kind === 'unavailable' ? `${error.facility} is unavailable: ${error.reason}` : error.message);
});

/** A file kept, or why not as a facility says it. */
const filed = Effect.mapError((error: EngineError | PortFailure) =>
	error._tag === 'Unavailable' || error._tag === 'FacilityFailure'
		? error
		: new FacilityFailure({ kind: 'upstream', message: error.message })
);

/** The options of a call that keeps a file, whose owner an automation names: a person's joins their conversation's files. */
const owned = (options: Json = {}): Json => ({ ...(isObj(options) ? options : {}), for: 'sys_conversation.outputs' });

/** The profile of the browser the actor drives here; none where the host has none or no policy of theirs gives one. */
const profileOf = ({ audience, authority: a, conv, engine, mode }: ToolContext): string | undefined =>
	mode === 'agent' &&
	engine.browser?.off !== true &&
	a.preview === undefined &&
	(audience === 'system' || a.admin || a.capabilities.tools.includes('browser'))
		? browserProfile(a.actor, conv.id)
		: undefined;

/** `browses`: the person's scripts have the whole of `ctx.browser`, not its `download` alone. */
export function bindFacilities(x: ToolContext, add: AddTool, consent: Consent): { readonly browses: boolean } {
	const { convert, facilities, files, geo, web } = x.engine;
	if (facilities === undefined || files === undefined) return { browses: false };
	const theirs: FacilityFiles = {
		store: (bytes, file) => filed(storeFile(x, files, { ...file, bytes })),
		record: (blob) => filed(recordFile(x, blob))
	};
	const cross = function* (call: FacilityCall): Handling {
		const { reads, stores } = factsOf(call);
		if (stores && x.mode !== 'agent') return err(PLANNING);
		for (const id of reads) if (!(yield* canRead(x, id))) return err(`No file you can read has the id ${id}.`);
		return yield* answerOf(yield* facilities.dispatch(call, theirs));
	};

	const profile = profileOf(x),
		saves = x.mode === 'agent' && x.inApp && x.audience === 'staff' && !x.child;
	if (web?.off !== true && (profile !== undefined || reachesWeb(x)))
		add(webTool, ({ member, args }) => cross({ _tag: member, args }));
	if (profile !== undefined || saves)
		add(browserTool, function* ({ member, args }) {
			const [first = null] = args,
				download = member === 'browser.download';
			if (profile !== undefined)
				return yield* cross({ _tag: member, args: download ? [profile, first, owned()] : [profile, ...args] });
			if (!download) return err('Your policies give you no browser: read pages with ctx.web.read.');
			if (typeof first !== 'string') return err('browser.download takes a URL');
			const held = consent.hold(browserTool.name, { member, args }, 'download from the web');
			return held ?? ok(yield* recordFile(x, yield* files.download(first)));
		});
	add(filesTool, function* ({ member, args }) {
		const [first = null, options] = args;
		return yield* cross(
			member === 'files.put'
				? { _tag: member, args: [first, owned(options)], bins: (yield* CallBytes)?.given }
				: { _tag: member, args }
		);
	});
	if (convert !== undefined && (convert.targets.length > 0 || convert.ingest !== undefined))
		add(convertTool, ({ member, args }) => {
			const [first = null, options] = args;
			return cross({ _tag: member, args: member === 'convert.document' ? [first, owned(options)] : args });
		});
	if (geo?.off !== true) add(geoTool, ({ member, args }) => cross({ _tag: member, args }));
	if (profile !== undefined) bindViewPage(x, add, profile);
	return { browses: profile !== undefined };
}

/** The page the person's browser shows, brought into view: a picture cannot reach a script's caller by its value. */
function bindViewPage(x: ToolContext, add: AddTool, profile: string): void {
	const { browser } = x.engine,
		{ authority: a, conv } = x;
	if (browser === undefined) return;
	const { openWorkspace } = browser,
		wall = facility_wall_ms('browser.navigate') ?? 0;
	add(
		viewPageTool,
		function* ({ workspace }) {
			if (workspace !== undefined && openWorkspace === undefined) return err('This host cannot open workspace pages.');
			if (a.actor.kind === 'envoy') return err('An envoy opens no page.');
			const page =
				workspace === undefined || openWorkspace === undefined
					? {}
					: yield* openWorkspace(profile, workspace, {
							actor: a.actor,
							conversation: conv.id,
							...(a.agent === undefined ? {} : { agent: a.agent })
						}).pipe(Port.call('browser', wall));
			const picture = { mime: 'image/png', bytes: yield* browser.screenshot(profile).pipe(Port.call('browser', wall)) },
				attached = told(picture.bytes, attach(x.files, picture));
			return ok(yield* withFiles(x, { shown: [{ name: 'page.png', ...picture }], kept: [] }, { ...page, attached }));
		},
		{ studio: 'view' }
	);
}

/** The operations that only read: an HTTP GET, and a database's values, rows and changes. */
const READS: ReadonlySet<Json | undefined> = new Set([
	'GET',
	'values',
	'read',
	'cdc_captures',
	'cdc_identity',
	'cdc_clock',
	'cdc_age',
	'cdc_page'
]);
const UNKNOWN = 'The outcome is unknown. Check the destination for this request before retrying.';

/** `ctx.request`: a live request through a connection of the person's own, or a workspace one that they administer or are lent. */
export function bindRequest(x: ToolContext, add: AddTool, consent: Consent): void {
	const { db, drivers, manifest } = x.engine,
		{ authority: a } = x;
	if (drivers?.available !== true || !reachesWeb(x)) return;
	if (!Object.values(layered(manifest).integrations).some((one) => requestKind(one) !== undefined)) return;
	add(requestTool, function* ({ to, op }) {
		const reads = isObj(op) && READS.has(op['method'] ?? op['op']);
		if (!reads) {
			if (x.mode !== 'agent') return err(PLANNING);
			if (x.child) return err('Subagents send nothing: return what you found to the main agent.');
			const held = consent.hold(requestTool.name, { to, op }, 'send a request through a connection');
			if (held !== undefined) return held;
		}
		const theirs = instancesOf(manifest, db, { ids: [to] }).pipe(
			Effect.map(([one]) => {
				if (one === undefined) return undefined;
				const may = one.owner === null ? a.admin || one.definition.http?.lend === true : one.owner === memberId(a);
				return may ? one : undefined;
			})
		);
		const answer = yield* instanceRequest({ manifest, db, links: drivers }, to, op, theirs);
		return !reads && !answer.ok && (answer.error.kind === 'upstream' || answer.error.kind === 'timeout')
			? err(`${UNKNOWN} ${answer.error.message}`)
			: yield* answerOf(answer);
	});
}
