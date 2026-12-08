// The built-in `browser_*` tools: Fuselage's own, over the host's browsing facility (`Browser`). A host that supplies none
// still offers them; each call answers that the browser facility is missing.
import { Effect, Schema, type SchemaAST } from 'effect';
import { sha256_hex } from '@norbital-ai/store';
import type { Json } from '../../decl/values.ts';
import type { EngineActor } from '../contracts.ts';
import { Browser } from '../ports.ts';
import type { AgentHostConfig } from './index.ts';
import {
	BROWSER_RUN_PROFILE,
	type BrowserSnapshot,
	BrowserStepSchema,
	type HostTool,
	type HostToolContext,
	model_schema,
	person_browser_profile,
	type StudioRole
} from '@norbital-ai/host-api';
import { CLOSED } from './tools.ts';

const decodeBrowserSteps = Schema.decodeUnknownEffect(Schema.Array(BrowserStepSchema));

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
/** The same steps as the model is offered them: each sets one key; BrowserStepSchema decodes it. */
const Offered = Schema.Struct({
	click: OptionalString,
	type: Schema.optionalKey(Type),
	select: Schema.optionalKey(Select),
	press: OptionalString,
	hover: OptionalString,
	scroll: Schema.optionalKey(Scroll),
	wait: Schema.optionalKey(Wait)
});
const Workspace = Schema.Struct({
	environment: Schema.String.annotate({ description: 'live or a preview name' }),
	path: Schema.optionalKey(
		Schema.String.check(
			Schema.makeFilter((path: string) => path.startsWith('/') && !path.startsWith('//'))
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
	download: OptionalString,
	evaluate: OptionalString,
	screenshot: Schema.optionalKey(Schema.Boolean),
	find: OptionalString,
	from: OptionalNumber,
	close: Schema.optionalKey(Schema.Boolean)
});

type BrowserNav =
	| { readonly kind: 'none' }
	| { readonly kind: 'workspace'; readonly workspace: typeof Workspace.Type }
	| { readonly kind: 'url'; readonly url: string }
	| { readonly kind: 'go'; readonly go: 'back' | 'forward' | 'reload' };
type BrowserOperation =
	| { readonly kind: 'close' }
	| {
			readonly kind: 'visit';
			readonly nav: BrowserNav;
			readonly steps: typeof Input.Type['steps'];
			readonly download: string | undefined;
			readonly evaluate: string | undefined;
			readonly screenshot: boolean | undefined;
			readonly find: string | undefined;
			readonly from: number | undefined;
	  };

const parseOperation = (
	i: typeof Input.Type
): BrowserOperation | { readonly error: string } => {
	if (i.close === true) {
		if (
			i.workspace !== undefined ||
			i.url !== undefined ||
			i.go !== undefined ||
			i.steps !== undefined ||
			i.download !== undefined ||
			i.evaluate !== undefined ||
			i.screenshot !== undefined ||
			i.find !== undefined ||
			i.from !== undefined
		)
			return { error: 'close cannot be combined with navigation or page operations' };
		return { kind: 'close' };
	}
	const navs: BrowserNav[] = [];
	if (i.workspace !== undefined) navs.push({ kind: 'workspace', workspace: i.workspace });
	if (i.url !== undefined) navs.push({ kind: 'url', url: i.url });
	if (i.go !== undefined) navs.push({ kind: 'go', go: i.go });
	if (navs.length > 1) return { error: 'specify at most one of workspace, url, or go' };
	return {
		kind: 'visit',
		nav: navs[0] ?? { kind: 'none' },
		steps: i.steps,
		download: i.download,
		evaluate: i.evaluate,
		screenshot: i.screenshot,
		find: i.find,
		from: i.from
	};
};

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

/** Input refusals and facility failures are answers the model can act on, never thrown. */
const tool = <A, I>(
	options: Readonly<{
		name: string;
		description: string;
		input: Schema.Codec<A, I>;
		parseOptions?: SchemaAST.ParseOptions;
		read_only?: boolean;
		studio?: StudioRole;
		behavior: HostTool['behavior'];
		confirm?: HostTool['confirm'];
		call: (
			input: A,
			profile: string,
			context: HostToolContext
		) => Effect.Effect<Json, { message: string }>;
	}>
): HostTool => {
	const decodeInput = Schema.decodeUnknownEffect(options.input, options.parseOptions);
	return {
		name: options.name,
		description: options.description,
		input: model_schema(options.input),
		// a browser visit is data a script composes (open, read, follow): it lives in the Code Mode API
		caller: 'script',
		behavior: options.behavior,
		...(options.read_only === undefined ? {} : { read_only: options.read_only }),
		...(options.studio === undefined ? {} : { studio: options.studio }),
		...(options.confirm === undefined ? {} : { confirm: options.confirm }),
		call: (input, context, signal) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const profile = profileOf(context);
					if (profile === undefined)
						return { error: 'only a member, envoy or automation run can browse' };
					const decoded = yield* decodeInput(input);
					return yield* options.call(decoded, profile, context);
				}).pipe(Effect.catch((failure) => Effect.succeed({ error: failure.message }))),
				{ signal }
			)
	};
};

/**
 * `browser`: one call runs a whole visit, in order: open, steps, download, evaluate, screenshot. It answers the page as
 * text with a ref on every control, or `evaluate`'s value alone; `close` ends the tab.
 */
export const browserTools = (browser: Browser['Service']): readonly HostTool[] => [
	tool({
		name: 'browser',
		behavior: { data: true, downloads: true, resume: { argument: 'from' } },
		studio: 'view',
		description:
			"Headless browser fleet, separate from and invisible to the person's tab, with its own sign-ins. Runs in order: open a url or workspace/preview page (or go), steps, download, evaluate JS, screenshot. download saves a URL, with its sign-ins, as the person's file ({ saved, mime, bytes }). Answers text with [ref]s (narrowed by find or from) or evaluate JSON. close ends the tab.",
		input: Input,
		parseOptions: CLOSED,
		call: (i, profile, context) =>
			Effect.gen(function* () {
				const op = parseOperation(i);
				if ('error' in op) return op;
				if (op.kind === 'close') {
					yield* browser.close(profile);
					return { closed: true };
				}
				let page: BrowserSnapshot | undefined;
				if (op.nav.kind === 'workspace') {
					if (browser.openWorkspace === undefined)
						return { error: 'This host cannot open workspace pages.' };
					page = yield* browser.openWorkspace(profile, op.nav.workspace, {
						actor: context.actor,
						conversation: context.conversation,
						...(context.agent === undefined ? {} : { agent: context.agent })
					});
				} else if (op.nav.kind === 'url')
					page = yield* browser.navigate(profile, { url: op.nav.url }, op.find);
				else if (op.nav.kind === 'go')
					page = yield* browser.navigate(profile, { go: op.nav.go }, op.find);
				if (op.steps !== undefined) {
					page = yield* browser.act(profile, yield* decodeBrowserSteps(op.steps));
				}
				if (op.download !== undefined && context.keep === undefined)
					return { error: 'files are kept only in a conversation with a person' };
				const saved =
					op.download === undefined
						? undefined
						: yield* browser.download(profile, op.download).pipe(
								Effect.map((file) => {
									context.keep?.(file);
									return { saved: file.name, mime: file.mime, bytes: file.bytes };
								})
							);
				const value =
					op.evaluate === undefined
						? undefined
						: { value: yield* browser.evaluate(profile, op.evaluate) };
				// a workspace page and an asked-for screenshot arrive as an image: the person sees it and the model reads it next step
				if (op.screenshot === true) {
					const bytes = yield* browser.screenshot(profile);
					context.attach({ mime: 'image/png', bytes });
				} else if (op.nav.kind === 'workspace') {
					yield* browser.screenshot(profile).pipe(
						Effect.tap((bytes) => Effect.sync(() => context.attach({ mime: 'image/png', bytes }))),
						Effect.tapCause(Effect.logWarning),
						Effect.catch(() => Effect.void)
					);
				}
				if (value !== undefined || saved !== undefined) return { ...saved, ...value };
				const narrowed = op.find !== undefined || op.from !== undefined;
				return page !== undefined && !(narrowed && op.steps !== undefined)
					? page
					: yield* browser.snapshot(profile, {
							...(op.find === undefined ? {} : { find: op.find }),
							...(op.from === undefined ? {} : { from: op.from })
						});
			})
	})
];

/** Fleet browsing has its own admission; workspace host tools remain web UI only. */
export const with_browser = Effect.fnUntraced(function* (agent: AgentHostConfig) {
	return {
		...agent,
		browser_tools: browserTools(yield* Browser)
	} satisfies AgentHostConfig;
});
