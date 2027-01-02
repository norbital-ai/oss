// `ctx.web`, `ctx.browser`, `ctx.signed_in`, `ctx.files`, `ctx.convert`, `ctx.geo` and `ctx.request` of a script: an automation's own calls,
// answered by the dispatcher its runs use, over the files the person may read. What one makes joins their conversation's files.
import { isJsonObject } from '@norbital-ai/store';
import { Effect, Option, Result, Schema } from 'effect';
import {
	BrowserStepSchema,
	changes_page,
	FacilityFailure,
	Port,
	type PortFailure,
	signed_in_browser_profile
} from '@norbital-ai/host-api';
import type { Json } from '../../../decl/values.ts';
import { type CrossAnswer, facility_wall_ms } from '../../contracts.ts';
import type { EngineError } from '../../errors.ts';
import type { FacilityFiles } from '../../facilities.ts';
import { factsOf } from '../../facility-facts.ts';
import { instanceRequest, instancesOf, requestKind } from '../../integrations/instances.ts';
import { layered } from '../../manifest.ts';
import type { FacilityCall } from '../../services.ts';
import { browserProfile, signsIn } from '../browser.ts';
import { silence, toolAsked } from '../mcp.ts';
import { type Consent, memberId } from './consent.ts';
import {
	browserTool,
	convertTool,
	filesTool,
	geoTool,
	requestTool,
	signedInTool,
	viewPageTool,
	webTool
} from './definitions.ts';
import { canRead, recordFile, storeFile } from './files.ts';
import { attach, err, type Handling, ok, reachesWeb, told } from './helpers.ts';
import { changing, PLANNING, withFiles } from './host.ts';
import { useTool } from './mcp.ts';
import { type AddTool, CallBytes, type ToolContext } from './types.ts';

const BROWSER_WALL = facility_wall_ms('browser.navigate') ?? 0;

/** A crossing's answer as the tool's, its bytes beside the call's. */
const answerOf = Effect.fnUntraced(function* (answer: CrossAnswer): Handling {
	if (answer.ok) {
		(yield* CallBytes)?.answered.push(...(answer.bins ?? []));
		return ok(answer.value);
	}
	const { error } = answer;
	return err(
		error.kind === 'unavailable'
			? `${error.facility} is unavailable: ${error.reason}`
			: error.message
	);
});

/** A file kept, or why not as a facility says it. */
const filed = Effect.mapError((error: EngineError | PortFailure) =>
	error._tag === 'Unavailable' || error._tag === 'FacilityFailure'
		? error
		: new FacilityFailure({ kind: 'upstream', message: error.message })
);

/** The options of a call that keeps a file, whose owner an automation names: a person's joins their conversation's files. */
const owned = (options: Json = {}): Json => ({
	...(isJsonObject(options) ? options : {}),
	for: 'sys_conversation.outputs'
});

/** The profile of the browser the actor drives here; none where the host has none or no policy of theirs gives one. */
const profileOf = ({ audience, authority: a, conv, engine }: ToolContext): string | undefined =>
	engine.browser?.off !== true &&
	a.preview === undefined &&
	(audience === 'system' || a.admin || a.capabilities.tools.includes('browser'))
		? browserProfile(a.actor, conv.id)
		: undefined;

const stepsOf = Schema.decodeUnknownOption(Schema.Array(BrowserStepSchema));
const Said = Schema.String.check(Schema.isPattern(/\S/));
/** What the card of a change on a signed-in site says: where, and what in the person's words. */
const changeOf = Schema.decodeUnknownOption(Schema.Struct({ site: Said, what: Said }));

const notAllowed = (site: string, sites: readonly string[]) =>
	`${site} is no site the person allowed: ${sites.join(', ') || 'none is'}. They sign in and allow one in My connections.`;

/** `browses`: the person's scripts have the whole of `ctx.browser`, not its `download` alone. */
export function bindFacilities(
	x: ToolContext,
	add: AddTool,
	consent: Consent
): { readonly browses: boolean } {
	const { convert, facilities, files, geo, web } = x.engine;
	if (facilities === undefined || files === undefined) return { browses: false };
	const theirs: FacilityFiles = {
		store: (bytes, file) => filed(storeFile(x, files, { ...file, bytes })),
		record: (blob) => filed(recordFile(x, blob))
	};
	const cross = function* (call: FacilityCall): Handling {
		const { reads, stores } = factsOf(call);
		if (stores && x.mode !== 'agent') return err(PLANNING);
		for (const id of reads)
			if (!(yield* canRead(x, id))) return err(`No file you can read has the id ${id}.`);
		return yield* answerOf(yield* facilities.dispatch(call, theirs));
	};

	const change = changing(x, add),
		profile = profileOf(x),
		saves = x.inApp && x.audience === 'staff' && !x.child;
	if (web?.off !== true && (profile !== undefined || reachesWeb(x)))
		add(webTool, ({ member, args }) => cross({ _tag: member, args }));
	if (profile !== undefined || saves)
		change(browserTool, function* ({ member, args }) {
			const [first = null] = args,
				download = member === 'browser.download';
			if (profile !== undefined)
				return yield* cross({
					_tag: member,
					args: download ? [profile, first, owned()] : [profile, ...args]
				});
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
			return cross({
				_tag: member,
				args: member === 'convert.document' ? [first, owned(options)] : args
			});
		});
	if (geo?.off !== true) add(geoTool, ({ member, args }) => cross({ _tag: member, args }));
	const person = memberId(x.authority),
		signIns = x.engine.browser?.signIns,
		// a person in the app, as themselves: a card can reach them, and nobody else holds their sign-ins
		signedIn =
			signIns !== undefined &&
			person !== null &&
			x.audience === 'staff' &&
			consent.attendance === 'person' &&
			signsIn(x.authority)
				? {
						profile: signed_in_browser_profile(person, x.conv.id),
						sites: signIns(person).pipe(Port.call('browser', BROWSER_WALL))
					}
				: undefined;
	if (signedIn !== undefined)
		change(signedInTool, function* ({ member, args }) {
			const [first = null, options = null] = args;
			switch (member) {
				case 'signed_in.sites':
					return ok(yield* signedIn.sites);
				case 'signed_in.navigate':
					return yield* cross({ _tag: 'browser.navigate', args: [signedIn.profile, ...args] });
				case 'signed_in.snapshot':
					return yield* cross({ _tag: 'browser.snapshot', args: [signedIn.profile, ...args] });
				case 'signed_in.download':
					return yield* cross({
						_tag: 'browser.download',
						args: [signedIn.profile, first, owned()]
					});
				case 'signed_in.close':
					return yield* cross({ _tag: 'browser.close', args: [signedIn.profile] });
				case 'signed_in.act': {
					const steps = Option.getOrUndefined(stepsOf(first));
					if (steps === undefined) return err('signed_in.act takes steps');
					if (!steps.some(changes_page))
						return yield* cross({ _tag: 'browser.act', args: [signedIn.profile, first] });
					if (x.child)
						return err(
							'Subagents change nothing on a site: return what you found to the main agent.'
						);
					if (steps.some((step) => 'press' in step && typeof step.press === 'string'))
						return err('A press here names its control: { press: { ref, key } }.');
					const change = Option.getOrUndefined(changeOf(options));
					if (change === undefined)
						return err(
							'Steps that change a site take { site, what }: the site they are for, and what they do there, in words the person reads on the card.'
						);
					const { site } = change,
						sites = yield* signedIn.sites;
					if (!sites.includes(site)) return err(notAllowed(site, sites));
					return (
						consent.hold(signedInTool.name, { member, args }, 'change something on a site') ??
						(yield* cross({ _tag: 'browser.act', args: [signedIn.profile, first, { site }] }))
					);
				}
			}
		});
	if (profile !== undefined) bindViewPage(x, change, profile, signedIn?.profile);
	return { browses: profile !== undefined };
}

/** The page the person's browser shows, brought into view: a picture cannot reach a script's caller by its value. */
function bindViewPage(
	x: ToolContext,
	add: AddTool,
	own: string,
	signedIn: string | undefined
): void {
	const { browser } = x.engine,
		{ authority: a, conv } = x;
	if (browser === undefined) return;
	const { openWorkspace } = browser;
	add(
		viewPageTool,
		function* ({ workspace, signed_in = false }) {
			const profile = signed_in ? signedIn : own;
			if (profile === undefined) return err('There is no ctx.signed_in here.');
			// the signed-in profile opens no page of the workspace: `workspace` belongs to the other use
			const opened = signed_in ? undefined : workspace;
			if (opened !== undefined && openWorkspace === undefined)
				return err('This host cannot open workspace pages.');
			if (a.actor.kind === 'envoy') return err('An envoy opens no page.');
			const looked = yield* Effect.result(
				Effect.gen(function* () {
					const page =
						opened === undefined || openWorkspace === undefined
							? {}
							: yield* openWorkspace(profile, opened, {
									actor: a.actor,
									conversation: conv.id,
									...(a.agent === undefined ? {} : { agent: a.agent })
								}).pipe(Port.call('browser', BROWSER_WALL));
					return {
						page,
						bytes: yield* browser.screenshot(profile).pipe(Port.call('browser', BROWSER_WALL))
					};
				})
			);
			if (Result.isFailure(looked))
				return err(
					`The page was not seen: ${looked.failure.message.replace(/\.$/, '')}. Look again. If it still cannot be seen, tell the person so before you offer to merge it, and never call it checked.`
				);
			const { page, bytes } = looked.success,
				picture = { mime: 'image/png', bytes },
				attached = told(picture.bytes, attach(x.files, picture));
			return ok(
				yield* withFiles(
					x,
					{ shown: [{ name: 'page.png', ...picture }], kept: [] },
					{ ...page, attached }
				)
			);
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
	const tools = x.child ? [] : x.mcpTools;
	if (
		tools.length === 0 &&
		!Object.values(layered(manifest).integrations).some((one) => requestKind(one) !== undefined)
	)
		return;
	add(requestTool, function* ({ to, op }) {
		const held = tools.filter((tool) => tool.instance === to),
			[first] = held;
		if (first !== undefined) {
			if (x.mode !== 'agent') return err(PLANNING);
			if (first._tag === 'Silent') return err(silence(first.server));
			const asked = toolAsked(held, op);
			return typeof asked === 'string'
				? err(asked)
				: yield* useTool(x, asked.tool, asked.input, () =>
						consent.hold(requestTool.name, { to, op }, 'call an MCP tool that asks first')
					);
		}
		const [one] = yield* instancesOf(manifest, db, { ids: [to] }),
			may =
				one?.owner === null
					? a.admin || one.definition.http?.lend === true
					: one?.owner === memberId(a),
			theirs = may ? one : undefined;
		const reads = isJsonObject(op) && READS.has(op['method'] ?? op['op']);
		if (!reads) {
			if (x.mode !== 'agent') return err(PLANNING);
			if (x.child) return err('Subagents send nothing: return what you found to the main agent.');
			// what cannot be sent is refused below, and nobody is asked
			const held =
				theirs === undefined || requestKind(theirs.definition) === undefined
					? undefined
					: consent.hold(requestTool.name, { to, op }, 'send a request through a connection');
			if (held !== undefined) return held;
		}
		const answer = yield* instanceRequest(
			{ manifest, db, links: drivers },
			to,
			op,
			Effect.succeed(theirs)
		);
		return !reads &&
			!answer.ok &&
			(answer.error.kind === 'upstream' || answer.error.kind === 'timeout')
			? err(`${UNKNOWN} ${answer.error.message}`)
			: yield* answerOf(answer);
	});
}
