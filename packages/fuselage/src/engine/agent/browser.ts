// The built-in `browser_*` tools: Fuselage's own, over the host's browsing facility (`Browser`). A host that supplies none
// still offers them; each call answers that the browser facility is missing.
import { Effect, Schema, Struct } from 'effect';
import { sha256_hex } from '@norbital-ai/store';
import type { EngineActor } from '../contracts.ts';
import type { Json } from '../../decl/values.ts';
import { Browser } from '../ports.ts';
import type { AgentHostConfig } from './index.ts';
import { attachmentMime } from '../../protocol/attachments.ts';
import {
	BROWSER_RUN_PROFILE,
	type BrowserSnapshot,
	BrowserStepSchema,
	type HostTool,
	type HostToolContext,
	media_type,
	model_schema,
	person_browser_profile,
	type PortFailure
} from '@norbital-ai/host-api';
import { CLOSED } from './tools.ts';

const decodeSteps = Schema.decodeUnknownEffect(Schema.Array(BrowserStepSchema));

const OptionalString = Schema.optionalKey(Schema.String),
	OptionalNumber = Schema.optionalKey(Schema.Finite);
const Type = Schema.Struct({
		ref: Schema.String,
		text: Schema.String,
		submit: Schema.optionalKey(Schema.Boolean)
	}),
	Select = Schema.Struct({ ref: Schema.String, value: Schema.String }),
	Scroll = Schema.Struct({ ref: OptionalString, y: OptionalNumber }),
	Wait = Schema.Struct({ text: OptionalString, ms: OptionalNumber });
/** The files one call may upload: a step reaches the page in one message, and the engine drops the line past 16 MiB of base64. */
const UPLOAD_BYTES = 10 * 1024 * 1024;
/** The same steps as the model is offered them: each sets one key; BrowserStepSchema decodes it. */
const Offered = Schema.Struct({
	click: OptionalString,
	type: Schema.optionalKey(Type),
	select: Schema.optionalKey(Select),
	upload: OptionalString,
	press: OptionalString,
	hover: OptionalString,
	scroll: Schema.optionalKey(Scroll),
	wait: Schema.optionalKey(Wait)
});
const isPath = (path: string): boolean => path.startsWith('/') && !path.startsWith('//');
const Workspace = Schema.Struct({
	environment: Schema.String.annotate({ description: 'live or a preview name' }),
	path: Schema.optionalKey(
		Schema.String.check(
			Schema.makeFilter(isPath)
		)
	),
	device: Schema.optionalKey(Schema.Literals(['desktop', 'tablet', 'phone']))
});
const Input = Schema.Struct({
	url: OptionalString,
	workspace: Schema.optionalKey(Workspace),
	go: Schema.optionalKey(Schema.Literals(['back', 'forward', 'reload'])),
	steps: Schema.optionalKey(
		Schema.Array(Offered).check(Schema.isMinLength(1), Schema.isMaxLength(20))
	),
	files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String }))),
	download: OptionalString,
	evaluate: OptionalString,
	screenshot: Schema.optionalKey(Schema.Boolean),
	find: OptionalString,
	from: OptionalNumber,
	close: Schema.optionalKey(Schema.Boolean)
});

/** An automation's browser identity: stable per automation (its sealed sign-ins), one tab per run. */
export const automationBrowserProfile = (automation: string, run: string): string =>
	`${BROWSER_RUN_PROFILE}${automation}\u0000${run}`;

type BrowserProfileActor =
	| EngineActor
	| Exclude<HostToolContext['actor'], { readonly kind: 'envoy' }>;
/** One browser identity per person; each conversation gets its own session (tab) inside it. */
export const browser_profile = (actor: BrowserProfileActor, conversation: string): string | undefined =>
	actor.kind === 'member'
		? person_browser_profile(actor.id, conversation)
		: actor.kind === 'system'
			? `${BROWSER_RUN_PROFILE}${conversation}`
			: actor.kind === 'envoy'
				? `envoy:${sha256_hex(JSON.stringify([actor.envoy, actor.instance, actor.sender]))}\u0000${conversation}`
				: undefined;
/** Host tools serve staff members and the system identity's runs; an envoy turn holds none. */
const profileOf = ({ actor, conversation }: HostToolContext): string | undefined =>
	actor.kind === 'envoy' ? undefined : browser_profile(actor, conversation);

/**
 * `browser`: one call runs a whole visit, in order: open, steps, download, evaluate, screenshot. It answers the page as
 * text with a ref on every control, or `evaluate`'s value alone; `close` ends the tab.
 */
export const browserTools = (browser: Browser['Service']): readonly HostTool[] => {
	const decode = Schema.decodeUnknownEffect(Input, CLOSED);
	const visit = Effect.fnUntraced(function* (
		i: typeof Input.Type,
		profile: string,
		context: HostToolContext
	): Effect.fn.Return<Json, PortFailure | Schema.SchemaError> {
		if (i.close === true) {
			if (Object.keys(i).length > 1)
				return { error: 'close cannot be combined with navigation or page operations' };
			yield* browser.close(profile);
			return { closed: true };
		}
		// (`workspace` with the page's path as its `url`)
		const inside = i.workspace !== undefined && i.workspace.path === undefined && i.url !== undefined && isPath(i.url) ? { ...i.workspace, path: i.url } : undefined;
		if (inside === undefined && Object.keys(Struct.pick(i, ['workspace', 'url', 'go'])).length > 1)
			return { error: 'specify at most one of workspace, url, or go' };
		const workspace = inside ?? i.workspace;
		let page: BrowserSnapshot | undefined;
		if (workspace !== undefined) {
			if (browser.openWorkspace === undefined)
				return { error: 'This host cannot open workspace pages.' };
			page = yield* browser.openWorkspace(
				profile,
				workspace,
				Struct.pick(context, ['actor', 'conversation', 'agent'])
			);
		} else if (i.url !== undefined) page = yield* browser.navigate(profile, { url: i.url }, i.find);
		else if (i.go !== undefined) page = yield* browser.navigate(profile, { go: i.go }, i.find);
		if (i.steps !== undefined) {
			const chosen = i.steps.some(({ upload }) => upload !== undefined) ? (context.files ?? []) : undefined;
			if (chosen?.length === 0)
				return { error: "name the files to upload in the call's files: [{ id }]" };
			if ((chosen ?? []).reduce((sum, [, bytes]) => sum + bytes.byteLength, 0) > UPLOAD_BYTES)
				return { error: `the browser takes ${UPLOAD_BYTES / 1024 / 1024} MiB of files in one call` };
			const files = (chosen ?? []).map(([name, bytes]) => ({
				name,
				mime: attachmentMime(media_type(bytes) ?? '', name) || 'application/octet-stream',
				data: Buffer.from(bytes).toString('base64')
			}));
			page = yield* browser.act(
				profile,
				yield* decodeSteps(
					i.steps.map((step) =>
						step.upload === undefined ? step : { ...step, upload: { ref: step.upload, files } }
					)
				)
			);
		}
		const answer: Record<string, Json> = {};
		if (i.download !== undefined) {
			if (context.keep === undefined)
				return { error: 'files are kept only in a conversation with a person' };
			const file = yield* browser.download(profile, i.download);
			context.keep(file);
			Object.assign(answer, { saved: file.name, mime: file.mime, bytes: file.bytes });
		}
		if (i.evaluate !== undefined) answer['value'] = yield* browser.evaluate(profile, i.evaluate);
		// a workspace page and an asked-for screenshot arrive as an image: the person sees it and the model reads it next step
		const shoot = Effect.map(browser.screenshot(profile), (bytes) =>
			context.attach({ mime: 'image/png', bytes })
		);
		if (i.screenshot === true) yield* shoot;
		else if (i.workspace !== undefined)
			yield* shoot.pipe(
				Effect.tapCause(Effect.logWarning),
				Effect.catch(() => Effect.void)
			);
		if (i.download !== undefined || i.evaluate !== undefined) return answer;
		const narrow = Struct.pick(i, ['find', 'from']);
		// steps answer the whole page: a narrowed view of it is read again
		return page !== undefined && (i.steps === undefined || Object.keys(narrow).length === 0)
			? page
			: yield* browser.snapshot(profile, narrow);
	});
	return [
		{
			name: 'browser',
			description:
				"Your own headless browser, which the person does not see, with its own sign-ins. Runs in order: url or workspace/preview page (or go), steps, download, evaluate JS, screenshot. upload puts files in that input. download saves a URL, with its sign-ins, as the person's file ({ saved, mime, bytes }). Answers text with [ref]s (narrowed by find or from) or evaluate JSON. close ends the tab.",
			input: model_schema(Input),
			// a browser visit is data a script composes (open, read, follow): it lives in the Code Mode API
			caller: 'script',
			behavior: { data: true, downloads: true },
			files: true,
			studio: 'view',
			/** Input refusals and facility failures are answers the model can act on, never thrown. */
			call: (input, context, signal) =>
				Effect.runPromise(
					Effect.gen(function* () {
						const profile = profileOf(context);
						if (profile === undefined)
							return { error: 'only a member, envoy or automation run can browse' };
						return yield* visit(yield* decode(input), profile, context);
					}).pipe(Effect.catch((failure) => Effect.succeed({ error: failure.message }))),
					{ signal }
				)
		}
	];
};

/** Fleet browsing has its own admission; workspace host tools remain web UI only. */
export const with_browser = Effect.fnUntraced(function* (agent: AgentHostConfig) {
	return {
		...agent,
		browser_tools: browserTools(yield* Browser)
	} satisfies AgentHostConfig;
});
