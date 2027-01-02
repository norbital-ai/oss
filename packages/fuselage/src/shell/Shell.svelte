<!--
	The workspace shell: boots the caller, routes the URL, and renders a page inside the sidebar shell, or
	a visitor page with no chrome, or the sign-in and invitation pages. The shell creates the page context from the boot
	before any page chunk loads.
-->
<script lang="ts" module>
	import { Schema } from 'effect';
	import { PersonalPreferences } from '../decl/preferences.ts';

	const decodePreviewRelease = Schema.decodeUnknownOption(
		Schema.Struct({
			type: Schema.Literal('norbital:preview-release'),
			id: Schema.optionalKey(Schema.Unknown)
		})
	);
	const decodePersonalPreferences = Schema.decodeUnknownOption(PersonalPreferences);
	const decodeNavState = Schema.decodeUnknownOption(Schema.Struct({ __navIdx: Schema.Number }));
	const decodeStateRecord = Schema.decodeUnknownOption(
		Schema.Record(Schema.String, Schema.Unknown)
	);
	const PersonalReadAnswer = Schema.Struct({
		sys_user: Schema.Struct({
			rows: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					revision: Schema.Number,
					name: Schema.String,
					preferences: PersonalPreferences
				})
			),
			next: Schema.NullOr(Schema.String),
			total: Schema.Number
		}),
		sys_workspace: Schema.Struct({
			rows: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) })),
			next: Schema.NullOr(Schema.String),
			total: Schema.Number
		})
	});
</script>

<script lang="ts">
	import { page_live_mode } from '../page/fuselage.ts';
	import { PolicyRevokedError } from '../page/policy-narrowing.ts';
	import { discard_stream } from '../page/preboot.ts';
	import { ReadFailed } from '../decl/errors.ts';
	import { view_client } from '../page/view-client.ts';
	import { attach, fork, run } from '@norbital-ai/ui/effect';
	import {
		Deferred,
		Effect,
		Exit,
		FiberHandle,
		Option,
		Queue,
		Scope,
		Stream,
		SubscriptionRef
	} from 'effect';
	import { updating } from '../protocol/client.ts';
	import type { NotificationLinkCode } from '../protocol/schema.ts';
	import { flushSync, onMount, setContext, tick, type Component } from 'svelte';
	import {
		bind_viewport,
		create_shortcuts,
		dissolve,
		PersistedState,
		register_shortcut_scope,
		uncover,
		watch
	} from '@norbital-ai/ui/behaviors';
	import { MediaQuery, SvelteMap } from 'svelte/reactivity';
	import {
		AppHeader,
		Bound,
		Center,
		Cluster,
		Cover,
		INSET_X_CLASS,
		Inline,
		Stack,
		Swap,
		set_app_identity_slot,
		type AppIdentity
	} from '@norbital-ai/ui/layout';
	import {
		Button,
		Drawer,
		Icon,
		Sheet,
		ShortcutHelp,
		Spinner,
		TAB_LEVEL,
		TabStrip,
		TableSkeleton,
		Toaster,
		toast,
		cn,
		open_record,
		provide_landmarks,
		provide_representations,
		set_ui_text,
		StudioSlot,
		type AgentSelection,
		type UiContext
	} from '@norbital-ai/ui';
	import { NorbiusStrip } from '@norbital-ai/ui/brand';
	import type { ShellMountConfig } from './mount.ts';
	import {
		base,
		based,
		command_center_tabs,
		is_open_route,
		logical,
		has_nav_page,
		nav_apps,
		navigation_paths,
		page_chunk_key,
		preview_route,
		record_sheet_key,
		records_of,
		route,
		with_records,
		type Route,
		type ShellBoot
	} from './nav.ts';
	import {
		chosenLocale,
		framework_text,
		storeLocale,
		ui_text_with_overrides,
		workspace_text
	} from './i18n.ts';
	import { selectedLanguage } from './locale.kernel.ts';
	import type { SyncStatus } from '../page/fuselage.ts';
	import {
		active_app,
		first_app,
		media,
		navigation_model,
		workspace_landing,
		NORBIUS
	} from './model.ts';
	import {
		applyTheme,
		applyWorkspaceTheme,
		readStoredThemeSync,
		storeTheme,
		subscribeWorkspaceThemeStorage,
		type Theme
	} from './theme.ts';
	import type { WorkspaceThemeDataType } from '../decl/theme.ts';
	import {
		agent_panel,
		challenge_queue,
		shell_api,
		shell_fuselage,
		type AgentRequest,
		type ShellFuselage,
		page_context,
		type ShellPageContext
	} from './runtime.ts';
	import { adopt_release, module_loaded } from './release-adoption.ts';
	import { confirm_member } from './membership.ts';
	import type { ShellError } from './api-types.ts';
	import Access from './auth/Access.svelte';
	import { AccessCard } from '@norbital-ai/ui/brand';
	import SignIn from './auth/SignIn.svelte';
	import Invite from './auth/Invite.svelte';
	import VerifyEmail from './auth/VerifyEmail.svelte';
	import InstallApp from './InstallApp.svelte';
	import { buildInstallUrl } from './install-device.kernel.ts';
	import Attention from './agent/Attention.svelte';
	import ShellVoice from './agent/ShellVoice.svelte';
	import type { VoiceSession } from './agent/voice.svelte.ts';
	import Awaiting from './agent/Awaiting.svelte';
	import Waiting from './inbox/Waiting.svelte';
	import { awaitingAfter, type Awaiting as AwaitingKind } from './agent/chime.ts';
	import { createSounds, SOUNDS, type SoundKind, type SoundStatus } from './sounds.ts';
	import { systemUiIntent } from '../protocol/system-ui.ts';
	import { hasSavedTour, type TourTarget } from './tour.ts';
	import { tourAnchor } from './tour-dom.ts';
	import Nav from './Nav.svelte';
	import Home from './Home.svelte';
	import Bell from './Bell.svelte';
	import { deviceAccess } from './device-access.ts';
	import { resolve_device } from '../page/device.ts';
	import { deviceSession, open_external } from './device-session.ts';
	import { INBOX_READ, InboxReadAnswer } from './api-types.ts';
	import { page_failures } from './page-failures.ts';
	import { page_views, route_pattern } from './page-views.ts';
	import { readPreference } from './preferences.ts';

	let {
		config,
		redraw
	}: {
		config: ShellMountConfig;
		/** Draws the shell again in the language the viewer now has chosen. */
		redraw: Effect.Effect<void>;
	} = $props();

	let billingPaused = $state(false);
	// svelte-ignore state_referenced_locally
	const api = shell_api(config.fetch, {
		billing_paused: () => {
			billingPaused = true;
		},
		after_mutation: () =>
			page_live_mode() === 'snapshot' && fuselage !== null ? fuselage.refresh() : Effect.void,
		locale: () => locale
	});
	const agent = agent_panel();
	// Studio's Take control: the person hands the preview back by steering this conversation, as themselves
	onMount(() => {
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== location.origin) return;
			const decoded = decodePreviewRelease(event.data);
			if (Option.isNone(decoded)) return;
			const data = decoded.value;
			const conversation = readPreference(agentMemory);
			if (conversation === null) return;
			fork(
				api.agent
					.post(
						conversation,
						`I took control of the Studio preview${typeof data.id === 'string' ? ` !${data.id}` : ''}. You no longer control it; open the preview with browser to take it back when I ask.`,
						true
					)
					.pipe(
						Effect.asVoid,
						Effect.catch((error) => Effect.logWarning(error))
					)
			);
		};
		window.addEventListener('message', onMessage);
		return () => window.removeEventListener('message', onMessage);
	});

	let challenge = $state<import('./runtime.ts').ChallengeQueue | null>(null);
	// a print (`?record=…&print`, `ctx.convert.record`) shows the record alone, in the workspace's locale
	const printing = new URL(location.href).searchParams.has('print');
	// the framework's own copy in the viewer's locale (stored choice, else browser language matching workspace languages, else workspace default)
	// svelte-ignore state_referenced_locally
	const locale = printing
		? config.manifest.workspace.locale
		: chosenLocale(config.manifest.workspace.locale, config.manifest.workspace.languages);
	// what a screen reader speaks and a browser offers to translate goes by the page's own language
	document.documentElement.lang = locale;
	const framework = framework_text(locale);
	// svelte-ignore state_referenced_locally
	const workspace_messages = workspace_text(config.messages, config.locales, locale);
	const t = (key: string) => workspace_messages[key] ?? framework[key] ?? key;
	const ui_text = ui_text_with_overrides(locale, workspace_messages);
	set_ui_text(ui_text);
	// the appearance: the document applied the stored choice before paint; a change of choice or of the system's follows
	let theme = $state<Theme>(readStoredThemeSync());
	let pendingAppearance: Theme | null = null;
	let appearanceSaveSeq = 0;
	const systemDark = new MediaQuery('prefers-color-scheme: dark');
	watch([() => theme, () => systemDark.current], ([x, dark]) => applyTheme(x, dark));
	const dark = $derived(theme === 'dark' || (theme === 'system' && systemDark.current));
	const chooseTheme = (x: Theme) => {
		theme = x;
		fork(storeTheme(x));
		if (boot?.actor?.kind !== 'member' || fuselage === null) return;
		const seq = ++appearanceSaveSeq;
		pendingAppearance = x;
		fork(
			savePreferences({ appearance: x }).pipe(
				Effect.catchTag('ActRefused', (error) =>
					Effect.logWarning('Appearance preference stayed local because update was refused', error)
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (appearanceSaveSeq === seq) pendingAppearance = null;
					})
				)
			),
			(error) => toast.error(t(error.message))
		);
	};
	const changeLocale = (value: string) =>
		storeLocale(value).pipe(Effect.andThen(value === locale ? Effect.void : redraw));
	// a language saving to the member's record shows once it is saved: its painted row must not redraw the page first
	let savingLocale = false;
	/** A language picked, the one already shown too: a member's is saved on their record, where it is not saved yet. */
	const chooseLocale = (value: string) => {
		if (value === locale && personal?.preferences?.locale === value) return;
		if (boot?.actor?.kind !== 'member' || fuselage === null) return fork(changeLocale(value));
		const picked = decodePersonalPreferences({ locale: value });
		if (Option.isNone(picked)) return;
		savingLocale = true;
		fork(
			savePreferences(picked.value).pipe(
				Effect.andThen(changeLocale(value)),
				Effect.ensuring(
					Effect.sync(() => {
						savingLocale = false;
					})
				)
			),
			(error) => toast.error(t(error.message))
		);
	};

	// Bind visualViewport metrics once at the shell root so `--keyboard-inset`, `--keyboard-height`
	// and `data-keyboard-open` stay live across every workspace route and portaled overlay.
	onMount(() => {
		const stop = bind_viewport((state) => {
			if (state.keyboard_height > 0) document.documentElement.dataset.keyboardOpen = 'true';
			else delete document.documentElement.dataset.keyboardOpen;
		})(document.documentElement);
		return () => {
			stop?.();
			delete document.documentElement.dataset.keyboardOpen;
		};
	});

	/** The page's URL as the workspace names it: without the base path the host serves it under. */
	const here = () => logical(location.href) ?? new URL(location.href);
	let url = $state(here());
	const readNavIndex = (state: unknown): number | null => {
		const decoded = decodeNavState(state);
		return Option.isSome(decoded) && Number.isFinite(decoded.value.__navIdx)
			? decoded.value.__navIdx
			: null;
	};
	let navIndex = $state(readNavIndex(history.state) ?? 0);
	let navTransitionGen = 0;
	type BootFailure = { readonly code: string; readonly message: string; readonly status: number };
	type BootLifecycle =
		| { readonly status: 'booting'; readonly guest: ShellBoot['workspace'] | null }
		/** Answered: nobody is signed in, or not as a member. The access surfaces stand on it. */
		| { readonly status: 'refused'; readonly guest: ShellBoot['workspace'] | null }
		| {
				readonly status: 'ready';
				readonly boot: ShellBoot;
				readonly fuselage: ShellFuselage;
				/** The public app or the kiosk it was asked for; neither: a member's own. */
				readonly app: string | undefined;
				readonly kiosk: string | null;
		  }
		| {
				readonly status: 'failed';
				readonly failure: BootFailure;
				readonly guest: ShellBoot['workspace'] | null;
		  };
	let bootState = $state.raw<BootLifecycle>({ status: 'booting', guest: null });
	const boot = $derived(bootState.status === 'ready' ? bootState.boot : null);
	const fuselage = $derived(bootState.status === 'ready' ? bootState.fuselage : null);
	const failure = $derived(bootState.status === 'failed' ? bootState.failure : null);
	/** What the boot leaves to go stale, read again (`refreshMeta`): the host's sidebar notice, theme and surfaces' counts. */
	let refreshed = $state<
		| (Pick<ShellBoot, 'notice' | 'host_surfaces'> & {
				readonly theme?: WorkspaceThemeDataType | null;
		  })
		| null
	>(null);
	const configuration = $derived(boot?.admin === true ? systemUiIntent(url) : null);
	const personalRead = $derived(
		fuselage === null || boot?.actor?.kind !== 'member'
			? null
			: fuselage.native_query(
					{
						m: 'view',
						a: [
							{
								sys_user: {
									query: 'personal',
									where: { id: { eq: boot.actor.id } },
									fields: ['name', 'preferences', 'revision'],
									limit: 1
								},
								sys_workspace: { fields: ['name'], limit: 1 }
							}
						]
					},
					PersonalReadAnswer
				)
	);
	/** Reactive branding override updated by Organization → General without a full page reload. */
	let logoOverride = $state<{ readonly value: string | null } | null>(null);
	/** Reactive workspace theme override updated by Organization → Appearance without a full page reload. */
	let themeOverride = $state<{ readonly value: WorkspaceThemeDataType | null } | null>(null);
	$effect(() => {
		const stopStorage = subscribeWorkspaceThemeStorage();
		const onThemeRefresh = () => {
			if (bootState.status === 'ready') fork(refreshMeta);
		};
		window.addEventListener('fuselage:theme-refresh', onThemeRefresh);
		return () => {
			stopStorage();
			window.removeEventListener('fuselage:theme-refresh', onThemeRefresh);
		};
	});
	const personal = $derived(personalRead?.current?.sys_user.rows[0]);
	const workspace = $derived.by(() => {
		if (bootState.status !== 'ready') return bootState.guest;
		const baseWorkspace = bootState.boot.workspace;
		const nextName = personalRead?.current?.sys_workspace.rows[0]?.name ?? baseWorkspace.name;
		const { logo: _omittedLogo, theme: _omittedTheme, ...baseRest } = baseWorkspace;
		const nextLogo = logoOverride === null ? baseWorkspace.logo : logoOverride.value;
		const nextTheme = themeOverride === null ? baseWorkspace.theme : themeOverride.value;
		return {
			...baseRest,
			name: nextName,
			...(nextLogo == null ? {} : { logo: nextLogo }),
			...(nextTheme == null ? {} : { theme: nextTheme })
		};
	});
	const languages = $derived(workspace?.languages ?? config.manifest.workspace.languages);
	const workspace_languages = $derived(
		languages !== undefined && languages.length > 0
			? languages
			: [workspace?.locale ?? config.manifest.workspace.locale]
	);
	/** What Norbius answers this person in on a call: by the rule their messages follow on the engine. */
	const selected_language = $derived(
		selectedLanguage([personal?.preferences?.locale, locale], workspace_languages)
	);
	const viewerBoot = $derived(
		boot === null
			? null
			: { ...boot, name: personal?.name ?? boot.name, workspace: workspace ?? boot.workspace }
	);
	const savePreferences = Effect.fn('Shell.savePreferences')(function* (
		change: typeof PersonalPreferences.Type
	) {
		const client = fuselage,
			query = personalRead;
		if (client === null || query === null) return;
		const writeOnce = (row: {
			readonly id: string;
			readonly revision: number;
			readonly preferences?: typeof PersonalPreferences.Type;
		}) =>
			client.native_act({
				'sys_user.update': [
					{
						target: { id: row.id, revision: row.revision },
						set: { preferences: { ...row.preferences, ...change } }
					}
				]
			});
		const row = query.current?.sys_user.rows[0] ?? (yield* query).sys_user.rows[0];
		if (row === undefined)
			return yield* new ReadFailed({
				code: 'not_found',
				message: 'Your personal settings could not be loaded.'
			});
		yield* writeOnce(row).pipe(
			Effect.catchTag('ActConflict', () =>
				client.refresh().pipe(
					Effect.andThen(query),
					Effect.flatMap((fresh) => {
						const latest = fresh.sys_user.rows[0];
						return latest === undefined ? Effect.void : writeOnce(latest);
					})
				)
			)
		);
	});
	watch(
		() => personal?.preferences,
		(preferences) => {
			if (preferences === undefined) return;
			if (
				preferences.appearance !== undefined &&
				(pendingAppearance === null || pendingAppearance === preferences.appearance)
			) {
				theme = preferences.appearance;
				fork(storeTheme(theme));
			}
			if (preferences.locale !== undefined && !savingLocale && preferences.locale !== locale) {
				fork(changeLocale(preferences.locale));
			}
			chimes = preferences.sounds ?? true;
			if (chimeStore !== null) chimeStore.current = chimes;
		}
	);
	/** Norbius's last opened conversation, kept per workspace and member so a shared browser never crosses accounts. */
	const agentMemory = $derived(
		boot?.actor?.kind === 'member'
			? `fuselage.agent.conversation:${boot.workspace.handle ?? boot.workspace.name}:${boot.actor.id}`
			: undefined
	);
	let chimes = $state(true);
	let notificationPrefs = $state<NonNullable<ShellBoot['notifications']> | null>(null);
	/** The channel whose switch is being saved. */
	let savingChannel = $state<string | null>(null);
	/** The code the member is sending to a connection to link their account there. */
	let channelLink = $state<(NotificationLinkCode & { readonly channel: string }) | null>(null);
	watch(
		() => boot?.notifications,
		(next) => {
			notificationPrefs = next === undefined ? null : { ...next };
		}
	);
	const toggleChannel = (channel: string, on: boolean) => {
		if (notificationPrefs === null || savingChannel !== null) return;
		savingChannel = channel;
		fork(
			api.workspace_settings.notifications({ channel, on }).pipe(
				Effect.tap((now) =>
					Effect.sync(() => {
						notificationPrefs = now;
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						savingChannel = null;
					})
				)
			),
			(error) => toast.error(t(error.message))
		);
	};
	const linkChannel = (channel: string) =>
		fork(
			api.link_channel(channel).pipe(
				Effect.tap((code) =>
					Effect.sync(() => {
						channelLink = { ...code, channel };
					})
				)
			),
			(error) => toast.error(t(error.message))
		);
	/** While a code waits to be sent: the account is linked once the channel has an address, and the code goes. */
	const refreshChannels = () =>
		fork(
			api.notification_channels().pipe(
				Effect.tap((now) =>
					Effect.sync(() => {
						notificationPrefs = now;
						const waiting = channelLink;
						if (waiting === null) return;
						const linked = now.channels.find((c) => c.channel === waiting.channel);
						if (linked?.address != null || Date.parse(waiting.expires_at) <= Date.now())
							channelLink = null;
					})
				)
			),
			(error) => {
				channelLink = null;
				toast.error(t(error.message));
			}
		);
	const feedbackSurface = $derived(
		(refreshed?.host_surfaces ?? boot?.host_surfaces)?.find((hs) => hs.feedback === true) ?? null
	);
	let feedbackOpen = $state(false);
	/** What the Feedback dialog opens with: a walkthrough's goal this workspace cannot reach yet. */
	let feedbackDraft = $state('');
	let installPhoneOpen = $state(false);
	const installUrl = $derived(
		typeof location === 'undefined'
			? buildInstallUrl('', base())
			: buildInstallUrl(location.origin, base())
	);
	let soundStatus = $state<SoundStatus>(
		typeof AudioContext === 'undefined' ? 'unavailable' : 'needs-gesture'
	);
	const chimeKey = $derived(
		boot?.actor?.kind === 'member' ? `fuselage.sounds:${boot.actor.id}` : null
	);
	const chimeStore = $derived(
		chimeKey === null
			? null
			: new PersistedState<boolean>(chimeKey, true, {
					serializer: {
						serialize: (v) => (v ? 'on' : 'off'),
						deserialize: (raw) => raw !== 'off'
					}
				})
	);
	watch(
		() => chimeStore,
		(store) => {
			chimes = store !== null ? store.current : false;
		}
	);
	const sounds = createSounds(
		() => chimes,
		(status) => {
			soundStatus = status;
		}
	);
	setContext(SOUNDS, sounds);
	const chooseChimes = (enabled: boolean) => {
		if (boot?.actor?.kind === 'member' && fuselage !== null) {
			fork(savePreferences({ sounds: enabled }), (error) => toast.error(t(error.message)));
			if (enabled) void sounds.test();
			return;
		}
		chimes = enabled;
		if (chimeStore !== null) chimeStore.current = enabled;
		if (enabled) void sounds.test();
	};
	onMount(() => {
		const unlock = () => {
			void sounds.unlock();
		};
		window.addEventListener('click', unlock, true);
		window.addEventListener('keydown', unlock, true);
		return () => {
			window.removeEventListener('click', unlock, true);
			window.removeEventListener('keydown', unlock, true);
			sounds.close();
		};
	});
	// Memoize the shell's view and page contexts against `fuselage`/`boot` so URL and `?record=` stack
	// updates never hand fresh object references to mounted pages or underlying record sheets.
	const sharedViewContext = $derived(
		bootState.status === 'ready'
			? view_client(bootState.fuselage, bootState.boot.read_catalog, bootState.boot.catalog)
			: null
	);
	const viewContext = () => {
		if (sharedViewContext === null) throw new Error('The workspace shell has not booted.');
		return sharedViewContext;
	};
	let agentRequest = $state<AgentRequest | null>(null);
	let liveVoice = $state<VoiceSession | null>(null);
	// Norbius is `?agent=<conversation>` (`new`: a new one) beside any `?record=` stack, as the record sheets are: opening
	// it pushes the param, closing removes it, a switch of conversation replaces it; a reload, back, forward or a shared
	// link reopens it on that conversation
	function setSearchParam(
		key: string,
		value: string | null,
		options: { replace?: boolean; pushUnchanged?: boolean } = {}
	): void {
		const next = here();
		if (value === null) next.searchParams.delete(key);
		else next.searchParams.set(key, value);
		if (options.pushUnchanged || next.href !== here().href) navigate(next.href, options.replace);
	}
	agent.subscribe((r) => {
		if (r === agentRequest) return; // the subscription's first call: the URL decides (below)
		agentRequest = r;
		const open = new URL(location.href).searchParams.get('agent');
		if (r === null && open !== null) setSearchParam('agent', null);
		else if (r !== null) {
			const target = r.conversation === undefined ? (open ?? 'new') : (r.conversation ?? 'new');
			if (open !== target) setSearchParam('agent', target, { replace: open !== null });
		}
	});
	/** What Norbius left for the person while its panel was closed: the dot on its icon, cleared on opening it. */
	let awaiting = $state<AwaitingKind | null>(null);
	const ended = (kind: SoundKind) => {
		if (agentRequest === null) awaiting = awaitingAfter(awaiting, kind);
	};
	watch(
		() => agentRequest !== null,
		(open) => {
			if (open) awaiting = null;
		}
	);
	const agentParam = $derived(url.searchParams.get('agent'));
	watch(
		() => agentParam,
		(p) => {
			if (p === null) return void (agentRequest !== null && agent.close());
			const conversation = p === 'new' ? null : p;
			// a panel that has not reported its conversation yet keeps the one it chose
			if (
				agentRequest === null ||
				(agentRequest.conversation !== undefined && agentRequest.conversation !== conversation)
			)
				agent.open({ ...agentRequest, conversation });
		}
	);
	/** The panel switched conversation: the URL follows without a history entry. */
	function agentConversation(id: string | null): void {
		if (agentRequest !== null) agentRequest = { ...agentRequest, conversation: id };
		setSearchParam('agent', id ?? 'new', { replace: true });
	}
	// the `ui` every page context carries (`pageContext()`, the one ctx the shell hands any view or authored component): the
	// view client, and the generated forms' and record views' kinds: the caller's exposure from the boot, pickers paging
	// through `fuselage.read`
	const ui: UiContext['ui'] = {
		landmarks: {
			get activeToolbar() {
				return tourPresentation?.toolbar ?? null;
			},
			anchor(key) {
				return tourAnchor(key ? 'page:' + url.pathname + '#' + key : undefined);
			}
		},
		get fuselage() {
			return fuselage === null || boot === null ? undefined : viewContext();
		},
		get ask_agent() {
			return boot?.surfaces.agent
				? (selection: AgentSelection) => agent.open({ selection })
				: undefined;
		},
		kinds: {
			get catalog() {
				return boot?.catalog;
			},
			get automations() {
				return boot?.automations;
			},
			get locale() {
				return locale;
			},
			get zone() {
				return boot?.workspace.tz;
			},
			// a money field without its own currency reads in the workspace's
			get currency() {
				return config.manifest.workspace.currency;
			},
			query: (request) => viewContext().query(request),
			// a generated form's file field: bytes to `<model>.<field>`, links to the stored file
			upload: (file, target) =>
				pageContext()
					.upload(file, target)
					.pipe(Effect.map((ref) => ({ id: ref.id, name: ref.name, mime: ref.mime }))),
			file_url: (ref, options) => pageContext().file_url(ref, options),
			get custom_fields() {
				return config.custom_fields;
			}
		}
	};
	const sharedPageContext = $derived(fuselage === null ? null : page_context(fuselage, ui));
	const pageContext = (): ShellPageContext => {
		if (sharedPageContext === null) throw new Error('The workspace shell has not booted.');
		return sharedPageContext;
	};
	// a page's AppShell publishes its actions here, and its identity for a page no app of the nav holds
	let pages = $state.raw<readonly AppIdentity[]>([]);
	const pageIdentity = $derived(pages.at(-1) ?? null);
	set_app_identity_slot({
		publish: (page) => {
			pages = [...pages, page];
			return () => {
				pages = pages.filter((other) => other !== page);
			};
		}
	});
	// the record views of every `RecordShell` under the shell, the `?record=` sheet's and a page's alike
	// svelte-ignore state_referenced_locally
	provide_representations(config.representations ?? {});
	provide_landmarks(ui.landmarks);

	// A preview contains application modules only, without workspace or account controls.
	const previewEnv = $derived(boot?.workspace.live !== undefined);
	/** Whether this staff member has a `/personal/connection` surface (personal channels, personal MCP, or skills). */
	const connects = $derived(
		!previewEnv &&
			boot?.actor?.kind === 'member' &&
			!boot.actor.external &&
			((boot.personal_connections?.length ?? 0) > 0 || boot.workspace.skills === true)
	);
	const defaultPersonalConnectionTab = $derived.by(() => {
		const list = boot?.personal_connections ?? [];
		if (list.some((name) => name !== 'personal_mcp')) return '/personal/connection/channels';
		if (list.includes('personal_mcp')) return '/personal/connection/mcp';
		return '/personal/connection/skills/system';
	});
	const current = $derived(
		preview_route(route(config.manifest, url, boot?.host_surfaces), previewEnv)
	);
	// a member's page views, for a host that takes them (never a preview's: they would read as the previewed member's)
	// svelte-ignore state_referenced_locally
	const views = page_views(config.fetch);
	onMount(() => views.close);
	watch(
		() =>
			boot?.workspace.usage && boot.actor?.kind === 'member' && boot.preview === null
				? route_pattern(current)
				: null,
		(pattern) => {
			if (pattern !== null) views.view(pattern);
		}
	);
	// what fails on a member's page (never a preview's: its error is the draft's)
	// svelte-ignore state_referenced_locally
	const failures = page_failures(
		() => (boot?.actor?.kind === 'member' && boot.preview === null && !previewEnv ? current : null),
		config.fetch
	);
	onMount(() => failures.close);
	const commandTabs = $derived(
		boot === null ? [] : command_center_tabs(boot.surfaces, boot.admin, previewEnv)
	);
	// the record-sheet stack: every `?record=`, the last on top
	const records = $derived(records_of(url));
	// a `portal: true` page or any kiosk page renders alone: no sidebar, banner, tabs, finder or agent; the way out is the URL bar
	// the device access the open app declares (`requires`); its pages wait behind the wall until it is granted
	const requires = $derived(
		current.kind === 'page' ? (config.manifest.apps[current.app]?.requires ?? []) : []
	);
	const device = $derived(fuselage?.device ?? resolve_device(config.device));
	const access = $derived(deviceAccess(device));
	const portal = $derived(
		current.kind === 'kiosk' ||
			(current.kind === 'page' &&
				config.manifest.apps[current.app]?.pages[current.page]?.portal === true)
	);
	// Colony's realm Command Center frames `/workspace/command-center?embed=command-center` in its side sheet:
	// hide the outer sidebar and duplicate top banner while keeping Norbius, record sheets and toasts active.
	const embeddedCommandCenter = $derived(
		current.kind === 'workspace' &&
			current.route.kind === 'command_center' &&
			url.searchParams.get('embed') === 'command-center'
	);
	const bareRootRedirect = $derived.by((): string | null => {
		if (boot === null) return null;
		if (current.kind === 'workspace') {
			const r = current.route;
			if (r.kind === 'organization' && r.sub === undefined && boot.surfaces.settings)
				return '/workspace/organization/general';
			if (
				r.kind === 'connection' &&
				r.sub.kind === 'skills' &&
				r.sub.at === undefined &&
				boot.surfaces.settings
			)
				return '/workspace/connection/skills/system';
			if (r.kind === 'command_center' && commandTabs.length > 0) {
				if (r.sub.kind === 'root') return `/workspace/command-center/${commandTabs[0]}`;
				if (r.sub.kind === 'queue' && r.sub.tab === undefined)
					return '/workspace/command-center/queue/runs';
				if (r.sub.kind === 'people' && r.sub.tab === undefined)
					return '/workspace/command-center/people/members';
				if (r.sub.kind === 'memory' && r.sub.owner === undefined)
					return '/workspace/command-center/memory/workspace';
			}
			return null;
		}
		if (current.kind === 'personal') {
			const r = current.route;
			if (r.kind === 'settings' && r.sub === undefined) return '/personal/settings/preferences';
			if (r.kind === 'approvals' && r.sub === undefined && boot.surfaces.inbox)
				return '/personal/approvals/ongoing';
			if (r.kind === 'connection' && connects) {
				if (r.sub.kind === 'root') return defaultPersonalConnectionTab;
				if (r.sub.kind === 'skills' && r.sub.at === undefined)
					return '/personal/connection/skills/system';
			}
			return null;
		}
		return null;
	});
	watch(
		() => bareRootRedirect,
		(target) => {
			if (target !== null) navigate(`${target}${url.search}${url.hash}`, true);
		}
	);
	const publicApp = $derived(
		current.kind === 'page' && is_open_route(config.manifest, current) ? current.app : undefined
	);
	let firstPageReady = $state(false);
	/** The opening page has asked its reads, or shows none: the client's first registration carries them (`first_batch`). */
	/** The sign-in card is the one that stays: its workspace and its ways to sign in are known. */
	let signInReady = $state(false);
	const pageOpened = Deferred.makeUnsafe<void>();
	const initialPageMounted = attach(() =>
		Effect.promise(tick).pipe(
			Effect.tap(() =>
				Effect.sync(() => {
					firstPageReady = true;
				})
			)
		)
	);
	watch(
		() =>
			failure !== null ||
			(current.kind === 'sign_in'
				? signInReady
				: current.kind === 'invite' || current.kind === 'verify_email' || current.kind === 'install'
					? bootState.status !== 'booting'
					: boot !== null &&
						(records.length === 0 || recordSheetComponent !== null || recordSheetError !== null) &&
						((current.kind !== 'page' && current.kind !== 'kiosk') ||
							firstPageReady ||
							pageKey === null ||
							config.pages[pageKey] === undefined)),
		(ready) => {
			if (!ready) return;
			Deferred.doneUnsafe(pageOpened, Effect.void);
			void (config.ready ?? Promise.resolve()).then(tick).then(() => {
				const opening = document.getElementById('fuselage-loading');
				const shell = document.getElementById('fuselage');
				if (opening !== null && shell !== null) uncover(opening, shell);
			});
		}
	);

	const normalizePath = (pathname: string): string =>
		pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
	const pathSegments = (pathname: string): string[] =>
		normalizePath(pathname)
			.split('/')
			.filter((segment) => segment.length > 0);
	const isPrefixSegments = (prefix: readonly string[], full: readonly string[]): boolean =>
		prefix.length < full.length && prefix.every((segment, index) => full[index] === segment);

	function parentRoutePath(r: Route): string | null {
		if (r.kind === 'workspace') {
			const w = r.route;
			switch (w.kind) {
				case 'organization':
					if (w.sub?.kind === 'teams' && w.sub.id !== undefined)
						return '/workspace/organization/teams';
					if (w.sub?.kind === 'policies' && w.sub.name !== undefined)
						return '/workspace/organization/policies';
					return null;
				case 'secrets':
					return w.name !== undefined ? '/workspace/secrets' : null;
				case 'connection': {
					const s = w.sub;
					if (s.kind === 'integrations')
						return s.item !== undefined ? '/workspace/connection/integrations' : null;
					if (s.kind === 'channels')
						return s.item !== undefined ? '/workspace/connection/channels' : null;
					if (s.kind === 'mcp') {
						if (s.item?.panel?.kind === 'tools' && s.item.panel.tool !== undefined)
							return `/workspace/connection/mcp/${encodeURIComponent(s.item.id)}/tools`;
						return s.item !== undefined ? '/workspace/connection/mcp' : null;
					}
					if (s.kind === 'envoys') {
						if (s.item?.panel?.kind === 'sessions' && s.item.panel.session !== undefined)
							return `/workspace/connection/envoys/${encodeURIComponent(s.item.id)}/sessions`;
						return s.item !== undefined ? '/workspace/connection/envoys' : null;
					}
					if (s.kind === 'skills')
						return s.at?.item !== undefined ? `/workspace/connection/skills/${s.at.tier}` : null;
					if (s.kind === 'api_keys')
						return s.id !== undefined ? '/workspace/connection/api-keys' : null;
					return null;
				}
				case 'command_center': {
					const s = w.sub;
					if (s.kind === 'audit')
						return s.id !== undefined ? '/workspace/command-center/audit' : null;
					if (s.kind === 'queue') {
						if (s.tab?.kind === 'runs' && s.tab.run !== undefined)
							return '/workspace/command-center/queue/runs';
						if (s.tab?.kind === 'automations' && s.tab.name !== undefined)
							return '/workspace/command-center/queue/automations';
						return null;
					}
					if (s.kind === 'people')
						return s.tab?.id !== undefined
							? `/workspace/command-center/people/${s.tab.kind}`
							: null;
					return null;
				}
				case 'bulletin':
					return w.path !== '' ? '/workspace/bulletin' : null;
				case 'host_surface': {
					if (w.path === '') return null;
					const hs = (refreshed?.host_surfaces ?? boot?.host_surfaces)?.find(
						(entry) => entry.key === w.surface
					);
					return hs === undefined ? null : `/${hs.segment}`;
				}
				case 'foundry':
					return null;
			}
		}
		if (r.kind === 'personal') {
			const p = r.route;
			switch (p.kind) {
				case 'connection': {
					const s = p.sub;
					if (s.kind === 'channels')
						return s.item !== undefined ? '/personal/connection/channels' : null;
					if (s.kind === 'mcp') {
						if (s.item?.panel?.kind === 'tools' && s.item.panel.tool !== undefined)
							return `/personal/connection/mcp/${encodeURIComponent(s.item.id)}/tools`;
						return s.item !== undefined ? '/personal/connection/mcp' : null;
					}
					if (s.kind === 'skills')
						return s.at?.item !== undefined ? `/personal/connection/skills/${s.at.tier}` : null;
					return null;
				}
				case 'settings':
					return p.sub?.kind === 'memory' && p.sub.id !== undefined
						? '/personal/settings/memory'
						: null;
				case 'approvals':
					return p.sub?.kind === 'request' ? '/personal/approvals/ongoing' : null;
			}
		}
		return null;
	}

	const backTarget = $derived(parentRoutePath(current));
	const canGoBack = $derived(backTarget !== null);

	function classifyNavDirection(
		fromUrl: URL,
		toUrl: URL,
		destination: Route,
		popDelta: number | null
	): 'back' | 'forward' | 'lateral' {
		if (popDelta !== null) {
			if (popDelta < 0) return 'back';
			if (popDelta > 0) return 'forward';
		}
		const fromRoute = current;
		const fromPath = normalizePath(fromUrl.pathname);
		const toPath = normalizePath(toUrl.pathname);
		const fromParent = parentRoutePath(fromRoute);
		if (fromParent !== null && normalizePath(fromParent) === toPath) return 'back';
		const toParent = parentRoutePath(destination);
		if (toParent !== null && normalizePath(toParent) === fromPath) return 'forward';
		if (
			fromRoute.kind === 'page' &&
			destination.kind === 'page' &&
			fromRoute.app === destination.app
		)
			return 'lateral';
		const fromSegs = pathSegments(fromPath);
		const toSegs = pathSegments(toPath);
		if (fromSegs.length > 0 && toSegs.length > 0) {
			if (isPrefixSegments(toSegs, fromSegs)) return 'back';
			if (isPrefixSegments(fromSegs, toSegs)) return 'forward';
		}
		return 'lateral';
	}

	function commitUrl(
		next: URL,
		destination: Route,
		options: { readonly popDelta: number | null; readonly animate: boolean }
	): void {
		const pathChanged = normalizePath(next.pathname) !== normalizePath(url.pathname);
		if (
			!options.animate ||
			!pathChanged ||
			typeof document.startViewTransition !== 'function' ||
			matchMedia('(prefers-reduced-motion: reduce)').matches
		) {
			url = next;
			return;
		}
		const direction = classifyNavDirection(url, next, destination, options.popDelta);
		const gen = ++navTransitionGen;
		document.documentElement.dataset.navDirection = direction;
		const clear = () => {
			if (navTransitionGen === gen) delete document.documentElement.dataset.navDirection;
		};
		try {
			const transition = document.startViewTransition(async () => {
				url = next;
				await tick();
			});
			void transition.ready.catch(() => {});
			void transition.finished.then(clear, clear);
		} catch {
			clear();
			url = next;
		}
	}

	/** `href` is a workspace URL (`/personal/approvals`); the history entry carries the base path. */
	function navigate(href: string, replace = false): void {
		const next = new URL(href, url);
		if (next.origin !== location.origin) return void fork(open_external(device, next.href));
		const destination = route(config.manifest, next, boot?.host_surfaces);
		const chunk = page_chunk_key(destination);
		const publicKey = chunk === null ? null : destination.kind === 'page' ? `app/${chunk}` : chunk;
		if (publicKey !== null && config.public_routes?.includes(publicKey)) {
			location.assign(`${based(next.pathname)}${next.search}${next.hash}`);
			return;
		}
		const nextIdx = replace ? navIndex : navIndex + 1;
		const prevState = Option.getOrElse(decodeStateRecord(history.state), () => ({}));
		history[replace ? 'replaceState' : 'pushState'](
			{ ...prevState, __navIdx: nextIdx },
			'',
			`${based(next.pathname)}${next.search}${next.hash}`
		);
		navIndex = nextIdx;
		commitUrl(next, destination, { popDelta: null, animate: !replace });
	}

	function handlePopstate(): void {
		const next = here();
		const targetIdx = readNavIndex(history.state) ?? 0;
		const delta = targetIdx - navIndex;
		navIndex = targetIdx;
		const destination = route(config.manifest, next, boot?.host_surfaces);
		commitUrl(next, destination, { popDelta: delta === 0 ? null : delta, animate: true });
	}

	function goBack(): void {
		const parent = backTarget;
		if (parent === null) return;
		if (navIndex > 0) {
			history.back();
			return;
		}
		navigate(parent);
	}
	/** The command center's open automation run is `/workspace/command-center/queue/runs/<id>`. */
	function openRun(id: string | null): void {
		const target =
			id === null
				? '/workspace/command-center/queue/runs'
				: `/workspace/command-center/queue/runs/${encodeURIComponent(id)}`;
		navigate(embeddedCommandCenter ? `${target}?embed=command-center` : target);
	}
	// in-app links are plain anchors; the shell keeps them in the page
	function intercept(event: MouseEvent): void {
		const a = event.target instanceof Element ? event.target.closest('a') : null;
		// a link out of the workspace opens through the shell, when it has a way
		if (
			a !== null &&
			a !== undefined &&
			!event.defaultPrevented &&
			event.button === 0 &&
			device.navigation !== undefined &&
			new URL(a.href, location.href).origin !== location.origin
		) {
			event.preventDefault();
			fork(open_external(device, a.href));
			return;
		}
		if (
			a === null ||
			a === undefined ||
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey ||
			a.target ||
			a.hasAttribute('download') ||
			a.hasAttribute('data-sveltekit-reload')
		)
			return;
		const next = logical(a.href);
		if (next === null || next.pathname.startsWith('/__fuselage/')) return;
		event.preventDefault();
		navigate(next.href);
	}

	/**
	 * The boot follows the audience, and a public page boots its visitor, so the audience changes as the reader moves. Boots
	 * overlap, so each carries a ticket: a boot a later change superseded must commit nothing, or its `fuselage` would replace —
	 * and close — the newer one, and its `boot` would describe a route the reader has left.
	 */
	let pageScope: Scope.Closeable | null = null;
	/** A signed-in staff member's device environment (notices, push, the shell's notice service). */
	let environment: { readonly sign_out: Effect.Effect<void> } | null = null;
	let requestLoad: ((app: string | undefined, kiosk: string | null) => void) | null = null;
	/**
	 * The client graph this document runs: the host names it as it serves the document (`fuselage-client`), else the
	 * first boot's selection does (a promote between serving and that boot can move past it); no later boot replaces it.
	 */
	let running: string | undefined =
		document.querySelector('meta[name="fuselage-client"]')?.getAttribute('content') ?? undefined;
	/** Asks the boot's release watcher to check again: the route's lazy module failed to load. */
	let recheckRelease: (() => void) | null = null;
	/** The member's page while their standing is asked again: hidden, never painted, until it is confirmed. */
	let concealed = $state(false);
	let requestDeny: ((error: ShellError) => void) | null = null;
	/** A notice arrived in the bell. */
	let noticeArrived: (() => void) | null = null;
	const lastGuest = () =>
		bootState.status === 'ready' ? bootState.boot.workspace : bootState.guest;
	/** A confirmed denial: the page, its client's rows and retained answers go, and the denial shows. */
	const deny = (error: ShellError) =>
		Effect.gen(function* () {
			const closing = pageScope;
			pageScope = null;
			concealed = false;
			bootState = {
				status: 'failed',
				failure: { code: error.code, message: error.message, status: error.status },
				guest: lastGuest()
			};
			if (closing !== null) yield* Scope.close(closing, Exit.void);
		});
	const load = (app: string | undefined, kiosk: string | null) =>
		Effect.gen(function* () {
			const result = yield* Effect.result(api.boot(app, kiosk ?? undefined));
			if (result._tag === 'Failure') {
				// no client follows a refused boot: the stream the document opened for one goes
				discard_stream();
				// a failure that names no workspace keeps the one the last boot named
				const nextGuest = result.failure.workspace ?? lastGuest();
				applyWorkspaceTheme(nextGuest?.theme ?? null);
				if (
					result.failure.status === 401 &&
					!printing &&
					!is_open_route(config.manifest, current)
				) {
					bootState = { status: 'refused', guest: nextGuest };
					navigate(`/sign-in?next=${encodeURIComponent(url.pathname + url.search)}`, true);
				} else if (!(
					(result.failure.status === 401 &&
						(current.kind === 'sign_in' ||
							current.kind === 'invite' ||
							current.kind === 'verify_email' ||
							current.kind === 'install')) ||
					((result.failure.status === 402 || result.failure.status === 403) &&
						current.kind === 'sign_in')
				)) {
					bootState = {
						status: 'failed',
						failure: {
							code: result.failure.code,
							message: result.failure.message,
							status: result.failure.status
						},
						guest: nextGuest
					};
				} else {
					bootState = { status: 'refused', guest: nextGuest };
				}
				return;
			}
			if (pageScope !== null) yield* Scope.close(pageScope, Exit.void);
			const scope = yield* Scope.make();
			pageScope = scope;
			const client = yield* shell_fuselage(result.success, {
				locale,
				messages: { ...framework, ...workspace_messages },
				...(config.integration_uis === undefined
					? {}
					: { integration_uis: config.integration_uis }),
				...(config.device === undefined ? {} : { device: config.device }),
				...(challenge === null ? {} : { challenge }),
				agent,
				kiosk: () => {
					const next = route(config.manifest, url, boot?.host_surfaces);
					return next.kind === 'kiosk' ? next.kiosk : null;
				},
				billing_paused: () => {
					billingPaused = true;
				},
				on_policy_revoked: () => {
					toast.info(t('Your permissions changed. Refreshing…'));
					requestLoad?.(publicApp, kioskRoute);
				},
				...(config.fetch === undefined ? {} : { fetch: config.fetch }),
				...(config.open_stream === undefined ? {} : { open_stream: config.open_stream }),
				first_batch: Deferred.await(pageOpened)
			}).pipe(Effect.provideService(Scope.Scope, scope));
			// a preview shows only in Studio's or Norbius's frame (Norbius's own browser marks its view `?frame`);
			// opened as a page of its own it goes to the live workspace's Studio, which frames it
			const live = result.success.workspace.live;
			if (live !== undefined && window.self === window.top && !url.searchParams.has('frame'))
				return void location.replace(`${live.replace(/\/$/, '')}/workspace/foundry`);
			running ??= result.success.client;
			refreshed = null;
			logoOverride = null;
			themeOverride = null;
			applyWorkspaceTheme(result.success.workspace.theme ?? null);
			bootState = { status: 'ready', boot: result.success, fuselage: client, app, kiosk };
			environment =
				result.success.surfaces.inbox && !embeddedCommandCenter
					? yield* deviceSession(client.device, {
							inbox: client.observe({ read: INBOX_READ }, InboxReadAnswer),
							vapid: result.success.push,
							navigate,
							store: (body) => api.push(body)
						}).pipe(Effect.provideService(Scope.Scope, scope))
					: null;
			yield* client.sync.pipe(
				Stream.runForEach((state) =>
					Effect.sync(() => {
						sync = state;
					})
				),
				Effect.forkIn(scope)
			);
			const wake = yield* Queue.sliding<void>(1);
			recheckRelease = () => void Queue.offerUnsafe(wake, undefined);
			yield* adopt_release({
				states: client.sync,
				wake: Stream.fromQueue(wake),
				selected: api.meta(),
				running,
				failed: () => (pageKey !== null && unloadable.has(pageKey) ? pageKey : null),
				reload: Effect.sync(() => location.reload())
			}).pipe(Effect.forkIn(scope));
			const member = result.success.actor;
			if (member?.kind === 'member')
				yield* confirm_member({
					states: client.sync,
					member: member.id,
					authority: api
						.boot(app, kiosk ?? undefined)
						.pipe(Effect.map((now) => (now.actor?.kind === 'member' ? now.actor.id : null))),
					conceal: (hidden) => {
						concealed = hidden;
						// before the page is frozen or painted again
						flushSync();
					},
					deny: (error) => Effect.sync(() => requestDeny?.(error))
				}).pipe(Effect.forkIn(scope));
		}).pipe(
			// a malformed host answer while booting is the same unexpected-response failure the shell API reports
			Effect.catchTag('ProtocolFailed', () =>
				Effect.sync(() => {
					bootState = {
						status: 'failed',
						failure: {
							code: 'protocol',
							message: 'The server returned an unexpected response. Reload the page and try again.',
							status: 200
						},
						guest: lastGuest()
					};
				})
			)
		);
	const mountLifecycle = attach(() =>
		Effect.gen(function* () {
			challenge = yield* challenge_queue();
			const submit = yield* FiberHandle.makeRuntime<never, never, void>();
			requestLoad = (app, kiosk) => {
				submit(load(app, kiosk));
			};
			requestDeny = (error) => {
				submit(deny(error));
			};
			requestLoad(publicApp, kioskRoute);
			const arrivals = yield* Queue.sliding<void>(1);
			noticeArrived = () => void Queue.offerUnsafe(arrivals, undefined);
			// the first of a burst refreshes at once, the rest together once it has passed
			yield* Queue.take(arrivals).pipe(
				Effect.andThen(refreshMeta),
				Effect.andThen(Effect.sleep('30 seconds')),
				Effect.forever,
				Effect.forkScoped
			);
			yield* SubscriptionRef.changes(updating).pipe(
				Stream.runForEach((n) =>
					Effect.sync(() => {
						waitingOutUpdate = n > 0;
					})
				),
				Effect.forkScoped
			);
			yield* Effect.addFinalizer(() =>
				Effect.gen(function* () {
					requestLoad = null;
					requestDeny = null;
					noticeArrived = null;
					if (pageScope !== null) yield* Scope.close(pageScope, Exit.void);
					pageScope = null;
				})
			);
			yield* Effect.never;
		})
	);
	// the boot follows the audience: a public page boots its visitor, a kiosk its kiosk, everything else the session
	const kioskRoute = $derived(current.kind === 'kiosk' ? current.kiosk : null);
	/** The client here is the open route's own. Until it is, nothing of a page mounts: its `ctx` stays one for as long as it stands. */
	const settled = $derived(
		bootState.status !== 'ready' || (bootState.app === publicApp && bootState.kiosk === kioskRoute)
	);
	// lazy: the mount's own load is the first; an eager run would boot twice, cancelling the first request
	watch(
		() => [publicApp, kioskRoute] as const,
		([app, kiosk]) => requestLoad?.(app, kiosk),
		{ lazy: true }
	);

	const refreshMeta = Effect.suspend(() => api.meta(boot?.host_surfaces !== undefined)).pipe(
		Effect.map((next) => {
			refreshed = next;
			if ('theme' in next) {
				themeOverride = { value: next.theme ?? null };
				applyWorkspaceTheme(next.theme ?? null);
			}
		}),
		Effect.catch((error) => Effect.logWarning('Failed to refresh the workspace metadata', error))
	);
	// what a person did on a host's surface may settle what waited there
	watch(
		() =>
			current.kind === 'workspace'
				? current.route.kind === 'foundry'
					? 'studio'
					: current.route.kind === 'host_surface'
						? current.route.surface
						: current.route.kind === 'bulletin'
							? 'bulletin'
							: null
				: null,
		(_, left) => {
			if (typeof left === 'string' && boot?.host_surfaces !== undefined) fork(refreshMeta);
		},
		{ lazy: true }
	);

	function pageOf(key: string): Promise<Component<{ ctx: ShellPageContext }>> | null {
		const chunk = config.pages[key];
		return chunk === undefined ? null : chunk().then((m) => m.default);
	}
	// keyed by a string: a query change (`?record=`) re-derives `current` but must not remount the page
	// a member's page outside their nav (another audience's app, or one no policy names) is no access, not rendered
	const pageKey = $derived(
		fuselage === null ||
			(current.kind === 'page' &&
				boot?.visitor === null &&
				!has_nav_page(viewerBoot?.nav ?? [], current.app, current.page))
			? null
			: page_chunk_key(current)
	);
	// a page chunk loads once: a page shows at once when it has loaded before
	const loaded = new SvelteMap<string, Component<{ ctx: ShellPageContext }>>();
	const unloadable = new SvelteMap<string, unknown>();
	const loading = new Set<string>();
	const loadPage = (key: string) => {
		const chunk = loaded.has(key) || unloadable.has(key) || loading.has(key) ? null : pageOf(key);
		if (chunk === null) return;
		loading.add(key);
		chunk.then(
			(component) => {
				loaded.set(key, component);
				module_loaded(running, key);
			},
			(cause: unknown) => {
				loading.delete(key);
				// loaded ahead, it is asked for again when the page is opened
				if (key !== pageKey) return;
				unloadable.set(key, cause);
				recheckRelease?.();
			}
		);
	};
	const canShowTour = (b: ShellBoot | null): boolean =>
		b !== null &&
		b.actor?.kind === 'member' &&
		!b.actor.external &&
		b.visitor === null &&
		b.preview === null &&
		b.workspace.live === undefined;
	watch(
		() => pageKey,
		(key) => {
			if (key === null) return;
			if (unloadable.has(key)) recheckRelease?.();
			else loadPage(key);
		}
	);
	// a link's page starts loading as the pointer or the focus reaches it: its code is here by the click
	function approach(event: Event): void {
		const a = event.target instanceof Element ? event.target.closest('a') : null;
		const next = a === null ? null : logical(a.href);
		const key =
			next === null ? null : page_chunk_key(route(config.manifest, next, boot?.host_surfaces));
		if (key !== null) loadPage(key);
	}
	// Start fetching the initial route chunk (plus RecordSheet and active representation when booting
	// straight onto a `?record=…` URL) in parallel with `/__fuselage/shell` boot so refreshes paint in one step.
	// svelte-ignore state_referenced_locally
	const initialChunk = page_chunk_key(route(config.manifest, url));
	if (initialChunk !== null) loadPage(initialChunk);
	// svelte-ignore state_referenced_locally
	const initialRecords = records_of(url);
	let initialRecordBoot = $state(initialRecords.length > 0);
	let recordSheetComponent = $state<typeof import('./RecordSheet.svelte').default | null>(null);
	let recordSheetError = $state<unknown>(null);
	let recordSheetPromise: Promise<typeof import('./RecordSheet.svelte')> | null = null;
	const loadRecordSheet = () => {
		if (recordSheetPromise === null) {
			recordSheetPromise = import('./RecordSheet.svelte');
			void recordSheetPromise.then(
				(mod) => {
					recordSheetComponent = mod.default;
				},
				(error: unknown) => {
					recordSheetError = error;
				}
			);
		}
		return recordSheetPromise;
	};
	if (initialRecords.length > 0) {
		void loadRecordSheet();
		const topInitial = initialRecords.at(-1);
		if (topInitial !== undefined) void config.representations?.[topInitial.model]?.();
	}
	watch(
		() => records.length,
		(count) => {
			if (count === 0 && initialRecordBoot) initialRecordBoot = false;
			else if (count > 0) void loadRecordSheet();
		}
	);
	const Page = $derived(pageKey === null ? undefined : loaded.get(pageKey));

	const sign_out = Effect.fn('Shell.sign_out')(function* () {
		if (environment !== null) yield* environment.sign_out;
		const r = yield* Effect.result(api.sign_out());
		if (r._tag === 'Failure') {
			toast.error(t(r.failure.message));
			return;
		}
		const apex = boot?.workspace.apex;
		const handle = boot?.workspace.handle;
		if (apex !== undefined) {
			const parsed = URL.parse(apex, location.href);
			if (parsed !== null && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
				const out = new URL('/__colony/auth', parsed.origin);
				if (handle !== undefined && handle !== '') out.searchParams.set('signed_out_ws', handle);
				location.assign(out.toString());
				return;
			}
		}
		location.assign(based('/sign-in?prompt=select_account'));
	});
	const endPreview = Effect.fn('Shell.endPreview')(function* () {
		const r = yield* Effect.result(api.preview(null));
		if (r._tag === 'Failure') {
			toast.error(t(r.failure.message));
			return;
		}
		location.reload();
	});
	// ⌘K (Ctrl+K) opens Norbius, or closes it when open; ⌘/ (Ctrl+/) opens the finder; ⌘B (Ctrl+B) folds the sidebar
	let finder = $state<'unmounted' | 'open' | 'closed'>('unmounted');
	watch(
		() => url.searchParams.get('find'),
		(scope) => {
			if (scope !== null) finder = 'open';
		}
	);
	create_shortcuts(() => [
		{
			keys: 'mod+/',
			allow_in_input: true,
			enabled: () => boot !== null && boot.visitor === null,
			handler: () => {
				finder = finder === 'open' ? 'closed' : 'open';
			}
		},
		{
			keys: 'mod+b',
			allow_in_input: true,
			enabled: () => boot !== null && boot.visitor === null && !narrow.current,
			handler: () => {
				expanded.current = !expanded.current;
			}
		},
		{
			keys: 'mod+k',
			allow_in_input: true,
			enabled: () => boot !== null && boot.visitor === null && boot.surfaces.agent,
			handler: () => {
				if (agentRequest === null) agent.open();
				else agent.close();
			}
		}
	]);
	register_shortcut_scope('shell', t('Workspace'), () =>
		boot === null || boot.visitor !== null
			? []
			: [
					{ keys: 'mod+/', label: t('Find') },
					...(!narrow.current ? [{ keys: 'mod+b', label: t('Toggle sidebar') }] : []),
					...(boot.surfaces.agent ? [{ keys: 'mod+k', label: t('Norbius') }] : []),
					{ keys: '?', label: t('Keyboard shortcuts') }
				]
	);
	// the live link's state; `closed` means a release closed it: it comes back, and another client is adopted once safe
	let sync = $state<SyncStatus>('idle');
	// a release cutover holds the host closed for seconds: requests wait it out, and one notice says why
	let waitingOutUpdate = $state(false);
	// the sidebar on wide screens; on narrow ones ui's Drawer, which closes once its user navigates (owner rule)
	const expanded = new PersistedState('workspace-shell.sidebar-expanded', true);
	let navOpen = $state(false);
	type TourPresentation = {
		readonly menu: {
			readonly open: 'more' | 'account' | null;
			readonly groups?: readonly string[];
		};
		readonly panel: { readonly panel: 'envoys' | 'connections' } | null;
		readonly scope: { readonly open: boolean };
		readonly nav: boolean;
		readonly toolbar: { readonly key: string | null };
	};
	let tourPresentation = $state<TourPresentation | null>(null);
	/** The lazily loaded walkthrough component and instance; zero bytes downloaded until a saved tour resumes or one opens. */
	let tourLoad = $state<
		| { readonly state: 'idle' | 'loading' | 'failed' }
		| { readonly state: 'ready'; readonly Tour: (typeof import('./Tour.svelte'))['default'] }
	>({ state: 'idle' });
	let tour = $state<{ start(initialGoal?: string): void } | null>(null);
	const tourAvailable = $derived(
		!billingPaused &&
			!embeddedCommandCenter &&
			canShowTour(viewerBoot) &&
			nav_apps(viewerBoot?.nav ?? []).length > 0 &&
			sync !== 'closed'
	);
	const tourStorageKey = $derived(
		boot?.actor?.kind === 'member' &&
			!boot.actor.external &&
			boot.preview === null &&
			boot.visitor === null
			? `fuselage.tour.state:${boot.workspace.handle ?? boot.workspace.name}:${boot.actor.id}`
			: undefined
	);
	/** Loads the walkthrough; `open` starts it once mounted. A failed load is reported, and opening it again retries. */
	const loadTour = (open?: { readonly goal: string | undefined }) => {
		if (tourLoad.state !== 'ready') tourLoad = { state: 'loading' };
		void import('./Tour.svelte').then(
			async (mod) => {
				tourLoad = { state: 'ready', Tour: mod.default };
				if (open === undefined) return;
				await tick();
				tour?.start(open.goal);
			},
			(error: unknown) => {
				tourLoad = { state: 'failed' };
				toast.error(
					`${t('The walkthrough could not be loaded.')} ${error instanceof Error ? error.message : String(error)}`
				);
			}
		);
	};
	watch([() => tourAvailable, () => tourStorageKey], ([available, key]) => {
		if (available && key !== undefined && tourLoad.state === 'idle' && hasSavedTour(key))
			loadTour();
	});
	const openTour = (initialGoal?: string) => {
		if (!tourAvailable) return;
		if (tour !== null) {
			tour.start(initialGoal);
			return;
		}
		loadTour({ goal: initialGoal });
	};
	function presentTour(target: TourTarget | null, finish = false, navigateTo?: string) {
		if (finish) {
			// Release controlled menus without closing the destination the user just learned.
			if (tourPresentation?.nav && !narrow.current) expanded.current = true;
			tourPresentation = null;
			return;
		}
		const nav =
			!!target &&
			!target.path &&
			(!!target.groups || !!target.menu || target.id === 'more' || target.id === 'account');
		if (narrow.current) navOpen = nav;
		tourPresentation = {
			nav,
			menu: { open: target?.menu ?? null, ...(target?.groups ? { groups: target.groups } : {}) },
			toolbar: { key: target?.toolbar ?? null },
			scope: { open: target?.scope === true },
			panel: target?.panel ? { panel: target.panel } : null
		};
		const destination = target?.path ?? navigateTo;
		if (destination && url.pathname + url.search + url.hash !== destination) navigate(destination);
	}
	/** What waits on the viewer, as the inbox's live view last counted it. */
	let waiting = $state<number | null>(null);
	const model = $derived(
		viewerBoot === null
			? null
			: navigation_model(
					refreshed?.host_surfaces === undefined
						? viewerBoot
						: { ...viewerBoot, host_surfaces: refreshed.host_surfaces },
					url.pathname,
					t,
					waiting
				)
	);
	const sessions = $derived(
		boot?.visitor === null
			? nav_apps(boot.nav).flatMap((name) =>
					config.sessions?.[name] === undefined ? [] : [{ name, component: config.sessions[name] }]
				)
			: []
	);
	const app = $derived(model === null ? null : active_app(model));
	// the open app's pages strip is tab level 1 (ui's `TAB_LEVEL` context): a page's own Tabs nest under it as level 2
	const strip = $derived(
		current.kind === 'page' && !portal && boot?.visitor === null ? (app?.pages ?? null) : null
	);
	const pageSections = $derived.by(() => {
		if (!strip?.some((page) => page.section !== undefined)) return [];
		const sections = new Map<string, { name: string; title: string; href: string }>();
		for (const page of strip) {
			const name = page.section ?? '';
			if (!sections.has(name))
				sections.set(name, { name, title: page.section ?? t('Pages'), href: based(page.href) });
		}
		return [...sections.values()];
	});
	const pageSection = $derived(strip?.find((page) => page.active)?.section ?? '');
	const pageStrip = $derived(
		pageSections.length === 0
			? strip
			: strip?.filter((page) => (page.section ?? '') === pageSection)
	);
	setContext(TAB_LEVEL, {
		get level() {
			return strip === null ? undefined : pageSections.length === 0 ? 1 : 2;
		},
		get shown() {
			return pageStrip?.map((p) => p.label) ?? [];
		}
	});
	const mobileTitle = $derived(
		current.kind === 'personal' && current.route.kind === 'connection'
			? t('My connections')
			: current.kind === 'personal' && current.route.kind === 'settings'
				? t('Personal settings')
				: current.kind === 'personal' && current.route.kind === 'approvals'
					? t('Approvals')
					: (app?.label ??
						[...(model?.sections.flatMap((s) => s.items) ?? []), ...(model?.utilities ?? [])].find(
							(i) => i.active
						)?.label ??
						boot?.workspace.name ??
						'')
	);
	const mobileDescription = $derived(app?.description ?? null);
	// the open app's own identity, the same on every page of it: the desktop hero, the phone's bar. A page adds its actions;
	// one that no app of the nav holds (a visitor's) names itself.
	const hero = $derived.by(() => {
		if ((current.kind !== 'page' && current.kind !== 'kiosk') || portal) return null;
		const actions = pageIdentity?.actions;
		if (app !== null && boot?.visitor === null)
			return {
				src: app.thumbnail ?? null,
				icon: app.icon,
				title: app.label,
				description: app.description ?? null,
				actions
			};
		if (pageIdentity === null) return null;
		const { banner, icon, title, description } = pageIdentity;
		return {
			src: banner == null ? null : media(banner),
			icon: icon ?? null,
			title: title ?? null,
			description: description ?? null,
			actions
		};
	});
	// home sends the member on to their landing page
	const landing = $derived(
		current.kind === 'home' &&
			model !== null &&
			viewerBoot?.actor?.kind === 'member' &&
			!viewerBoot.actor.external
			? workspace_landing(model, config.manifest.workspace.landing, viewerBoot.admin)
			: null
	);
	/** What the shell's body shows, by app or system screen: top-level switches cut immediately (`direction = 0`). */
	const resolvedRoute = $derived(
		landing === null ? current : route(config.manifest, new URL(landing, url), boot?.host_surfaces)
	);
	const place = $derived.by(() => {
		const at = resolvedRoute;
		if (at.kind === 'page') return `app/${at.app}`;
		if (at.kind === 'workspace') return `workspace/${at.route.kind}`;
		if (at.kind === 'personal') return `personal/${at.route.kind}`;
		return at.kind;
	});
	/** Root component key for the persistent record sheet's saved width and full-screen state. */
	const sheetMemory = $derived(record_sheet_key(resolvedRoute));
	/** Directional micro-slide when switching sibling pages inside one app; `0` across apps or on first render. */
	let lastPagePos: { place: string; key: string | null; index: number } | undefined;
	let pageDirection = $state<-1 | 0 | 1>(0);
	watch.pre(
		() => [place, pageKey, strip] as const,
		([nextPlace, nextKey, nextStrip]) => {
			const nextIndex =
				nextKey === null || nextStrip === null
					? -1
					: nextStrip.findIndex((entry) => entry.key === nextKey);
			if (
				lastPagePos !== undefined &&
				lastPagePos.place === nextPlace &&
				lastPagePos.key !== nextKey &&
				lastPagePos.index >= 0 &&
				nextIndex >= 0
			)
				pageDirection = nextIndex > lastPagePos.index ? 1 : -1;
			else pageDirection = 0;
			lastPagePos = { place: nextPlace, key: nextKey, index: nextIndex };
		}
	);
	// an administrator's team preview from the account menu: the teams Settings lists
	const teams = Effect.fn('Shell.teams')(function* () {
		const res = yield* api.settings();
		return res.teams.map((x) => ({ id: String(x['id']), name: String(x['name'] ?? x['id']) }));
	});
	const previewablePolicies = Effect.fn('Shell.previewablePolicies')(function* () {
		const res = yield* api.settings();
		return res.policy_catalogue
			.filter((policy) => policy.audience !== 'system')
			.map((policy) => ({ name: policy.name, audience: policy.audience }));
	});
	const previewTeam = Effect.fn('Shell.previewTeam')(function* (team: string) {
		const r = yield* Effect.result(api.preview({ team }));
		if (r._tag === 'Failure') {
			toast.error(t(r.failure.message));
			return;
		}
		location.reload();
	});
	const previewPolicy = Effect.fn('Shell.previewPolicy')(function* (policy: string) {
		const r = yield* Effect.result(api.preview({ policy }));
		if (r._tag === 'Failure') {
			toast.error(t(r.failure.message));
			return;
		}
		location.reload();
	});
	// the 48rem breakpoint base.css restates: below it the sidebar is a drawer
	const narrow = new MediaQuery('max-width: 47.999rem');
	const go = (href: string) => {
		if (href !== NORBIUS) return navigate(href);
		navOpen = false;
		agent.open();
	};
	// closing a sheet closes every sheet stacked on it
	const closeRecord = (depth: number) => navigate(with_records(url, depth).href);
</script>

<svelte:head>
	{#if workspace !== null}<title>{pageIdentity?.title ?? workspace.name}</title>{/if}
</svelte:head>

{#if fuselage !== null}
	{#key fuselage}
		{#each sessions as session (session.name)}
			{@const Session = session.component}
			<Session ctx={pageContext()} />
		{/each}
	{/key}
{/if}

<span hidden {@attach mountLifecycle}></span>
{#if waitingOutUpdate}
	<Inline
		role="status"
		gap="sm"
		class="fixed inset-x-0 bottom-4 z-50 mx-auto w-fit rounded-full border bg-background px-3 py-1.5 text-xs shadow-sm"
	>
		<Spinner class="size-3.5" />{t('Updating to a new version…')}
	</Inline>
{/if}

<svelte:window onpopstate={handlePopstate} />

{#snippet openingFeature()}
	<div
		class="skeleton-in flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-6"
		role="status"
		aria-busy="true"
		aria-label={t('Loading…')}
		out:dissolve
	>
		<div class="flex items-center gap-3">
			<div
				class="bg-muted size-9 shrink-0 animate-pulse rounded-md motion-reduce:animate-none"
			></div>
			<div class="flex flex-1 flex-col gap-1.5">
				<div class="bg-muted h-4 w-40 animate-pulse rounded motion-reduce:animate-none"></div>
				<div
					class="bg-muted h-3 w-72 max-w-full animate-pulse rounded motion-reduce:animate-none"
				></div>
			</div>
		</div>
		<TableSkeleton />
	</div>
{/snippet}

{#snippet failedFeature(error?: unknown)}
	<Center>
		<p role="alert">
			{t('The page could not be rendered.')}
			{#if error !== undefined}
				{error instanceof Error ? error.message : String(error)}
			{/if}
		</p>
	</Center>
{/snippet}

{#snippet openingPage()}
	<div
		class="skeleton-in min-h-0 flex-1 overflow-y-auto p-4 sm:p-6"
		role="status"
		aria-busy="true"
		aria-label={t('Loading…')}
		out:dissolve
	>
		<TableSkeleton />
	</div>
{/snippet}

{#snippet openPage()}
	{#if !settled}
		{@render openingPage()}
	{:else if pageKey === null || config.pages[pageKey] === undefined}
		<Center><p>{t('Not found or no access')}</p></Center>
	{:else if unloadable.has(pageKey)}
		{@const cause = unloadable.get(pageKey)}
		<span hidden {@attach initialPageMounted}></span>
		<!-- a page chunk that fails to load says which page and why -->
		<Center>
			<p role="alert">
				{t('The page {page} could not be loaded:').replace('{page}', pageKey)}
				{cause instanceof Error ? cause.message : String(cause)}
			</p>
		</Center>
	{:else if Page === undefined}
		{@render openingPage()}
	{:else}
		<span hidden {@attach initialPageMounted}></span>
		<!-- a page sits inset from the sidebar; a page's own AppShell inset finds this owner and stays flush -->
		<svelte:boundary onerror={failures.failed}>
			{#if requires.length === 0}
				<Bound size="fill" inset
					>{#key fuselage}<Page ctx={pageContext()} />{/key}</Bound
				>
			{:else}
				{#await import('./DeviceWall.svelte')}
					{@render openingFeature()}
				{:then { default: DeviceWall }}
					<DeviceWall {requires} {access} native={device.geolocation?.source === 'native'} {t}>
						<Bound size="fill" inset
							>{#key fuselage}<Page ctx={pageContext()} />{/key}</Bound
						>
					</DeviceWall>
				{:catch error}
					{@render failedFeature(error)}
				{/await}
			{/if}
			{#snippet failed(error)}
				<span hidden {@attach initialPageMounted}></span>
				<Center>
					{#if error instanceof PolicyRevokedError}
						<Stack gap="sm" align="center">
							<p role="alert">{t('Your permissions changed and this page is no longer open.')}</p>
							<Button variant="outline" onclick={() => location.reload()}>{t('Reload')}</Button>
						</Stack>
					{:else}
						<p role="alert">
							{t('The page could not be rendered.')}
							{error instanceof Error ? error.message : String(error)}
						</p>
					{/if}
				</Center>
			{/snippet}
		</svelte:boundary>
	{/if}
{/snippet}

{#snippet content()}
	{#if current.kind === 'home' && model !== null}
		{#if landing !== null}
			<span hidden {@attach () => navigate(landing + url.search + url.hash, true)}></span>
		{:else}
			<Home
				{model}
				{t}
				on_navigate={navigate}
				start={first_app(viewerBoot)}
				on_ask={(prompt) => agent.open({ conversation: null, prompt })}
				on_tour={tourAvailable ? () => openTour() : null}
			/>
		{/if}
	{:else if current.kind === 'page' || current.kind === 'kiosk'}
		<!-- the open app's banner and its pages as tabs; on a phone the shell's top bar carries the banner, except a visitor's -->
		{#if hero !== null && (!narrow.current || boot?.visitor !== null)}
			<div class="contents" {@attach tourAnchor('page:' + url.pathname, 'h1')}>
				<AppHeader {...hero} compact={narrow.current} actions_label={t('Page scope')} />
			</div>
		{/if}
		{#if strip !== null}
			<div class={cn(INSET_X_CLASS, 'flex shrink-0 flex-col gap-1 pt-3')}>
				{#if pageSections.length > 0}
					<TabStrip label={t('Sections')} level={1} value={pageSection} items={pageSections} />
				{/if}
				<TabStrip
					label={t('Pages')}
					level={pageSections.length === 0 ? 1 : 2}
					value={strip.find((p) => p.active)?.key}
					items={(pageStrip ?? []).map((p) => ({
						name: p.key,
						title: p.label,
						href: based(p.href),
						...(p.icon ? { icon: p.icon } : {})
					}))}
				/>
			</div>
		{/if}
		<Swap view={pageKey ?? 'none'} direction={pageDirection}>{@render openPage()}</Swap>
	{:else if current.kind === 'personal' && current.route.kind === 'approvals' && boot?.surfaces.inbox && fuselage}
		{#await import('./inbox/Inbox.svelte')}
			{@render openingFeature()}
		{:then { default: Inbox }}
			<Inbox
				ctx={pageContext()}
				{fuselage}
				{t}
				sub={current.route.sub ?? { kind: 'ongoing' }}
				on_navigate={navigate}
				on_count={(n) => (waiting = n)}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'personal' && current.route.kind === 'connection' && connects && fuselage && boot !== null}
		{#await import('./integration/PersonalConnections.svelte')}
			{@render openingFeature()}
		{:then { default: PersonalConnections }}
			<PersonalConnections
				ctx={pageContext()}
				{api}
				{fuselage}
				workspace={boot.workspace}
				sub={current.route.sub}
				on_navigate={navigate}
				integration_uis={config.integration_uis}
				{t}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'personal' && current.route.kind === 'settings' && boot !== null}
		{#await import('./settings/PersonalSettings.svelte')}
			{@render openingFeature()}
		{:then { default: PersonalSettings }}
			<PersonalSettings
				ctx={pageContext()}
				{api}
				sub={current.route.sub ?? { kind: 'preferences' }}
				on_navigate={navigate}
				{locale}
				{languages}
				on_locale={chooseLocale}
				{theme}
				on_theme={chooseTheme}
				{chimes}
				sound_status={soundStatus}
				on_chimes={chooseChimes}
				on_test_sound={() => {
					void sounds.test();
				}}
				notifications={previewEnv || notificationPrefs === null
					? undefined
					: {
							...notificationPrefs,
							busy: savingChannel,
							link: channelLink,
							on_toggle: toggleChannel,
							on_link: linkChannel,
							on_refresh: refreshChannels
						}}
				has_memory={boot.actor?.kind === 'member' &&
					!boot.actor.external &&
					boot.surfaces.agent &&
					!previewEnv}
				browser={previewEnv ? undefined : boot.browser_sign_ins}
				{t}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'workspace' && (current.route.kind === 'organization' || current.route.kind === 'connection' || current.route.kind === 'secrets') && boot?.surfaces.settings && fuselage}
		{#await import('./settings/Settings.svelte')}
			{@render openingFeature()}
		{:then { default: Settings }}
			<Settings
				tourPanel={tourPresentation?.panel ?? null}
				ctx={pageContext()}
				{configuration}
				{api}
				{fuselage}
				{t}
				route={current.route}
				on_navigate={navigate}
				workspace={workspace ?? boot.workspace}
				manifest_workspace={config.manifest.workspace}
				has_foundry={boot.surfaces.studio}
				on_preview_policy={(policy) => fork(previewPolicy(policy))}
				on_logo_change={(logo) => {
					logoOverride = { value: logo };
				}}
				on_theme_change={(next) => {
					themeOverride = { value: next };
					applyWorkspaceTheme(next);
				}}
				read_catalog={boot.read_catalog}
				integration_uis={config.integration_uis}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'workspace' && current.route.kind === 'command_center' && commandTabs.length > 0 && boot !== null && fuselage}
		{#await import('./command-center/CommandCenter.svelte')}
			{@render openingFeature()}
		{:then { default: CommandCenter }}
			<CommandCenter
				ctx={pageContext()}
				{configuration}
				{api}
				{fuselage}
				{t}
				tabs={commandTabs}
				sub={current.route.sub}
				on_navigate={navigate}
				embedded={embeddedCommandCenter}
				admin={boot.admin}
				startable={boot.startable}
				on_run={openRun}
				on_conversation={boot.surfaces.agent
					? (conversation) => agent.open({ conversation })
					: null}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'workspace' && current.route.kind === 'bulletin' && boot?.surfaces.inbox && boot.preview === null}
		{#await import('./bulletin/Bulletin.svelte')}
			<TableSkeleton />
		{:then { default: Bulletin }}
			<Bulletin
				ctx={fuselage === null ? undefined : pageContext()}
				{t}
				path={current.route.path}
				admin={boot.admin}
				hosted={feedbackSurface?.segment === 'workspace/bulletin'}
				fetcher={config.fetch}
				onNavigate={(href) => navigate(href)}
				onConversation={boot.surfaces.agent ? (conversation) => agent.open({ conversation }) : null}
			/>
		{:catch error}
			{@render failedFeature(error)}
		{/await}
	{:else if current.kind === 'workspace' && (current.route.kind === 'foundry' || current.route.kind === 'host_surface') && boot?.surfaces.studio}
		<div class="contents" {@attach tourAnchor('studio', '[role="tab"][id$="-tab-sandbox"]')}>
			<StudioSlot
				bundle={boot.studio_bundle === undefined
					? undefined
					: new URL(based(boot.studio_bundle), location.origin).href}
				props={{
					t,
					locale,
					ui_text,
					file: url.searchParams.get('file'),
					on_file: (path) => {
						const next = new URL(url);
						next.pathname = '/workspace/foundry/sandbox';
						next.searchParams.set('file', path);
						navigate(next.href);
					},
					admin: boot.admin,
					surface: current.route.kind === 'foundry' ? 'studio' : current.route.surface,
					path: current.route.path,
					on_navigate: (href) => navigate(href),
					on_ask: boot.surfaces.agent
						? (prompt) => agent.open({ conversation: null, prompt, send: crypto.randomUUID() })
						: null,
					on_conversation: boot.surfaces.agent
						? (conversation) => agent.open({ conversation })
						: null
				}}
			/>
		</div>
	{:else}
		<Center><p>{t('Not found or no access')}</p></Center>
	{/if}
{/snippet}

<!-- the open app or system screen, then the records open over it -->
{#snippet stage()}
	<div
		class="flex h-full min-h-0 min-w-0 flex-[1_1_0%] flex-col bg-background"
		style="view-transition-name: shell-page"
	>
		<Swap view={place}>{@render content()}</Swap>
	</div>
	{#if fuselage !== null && settled && records.length > 0}
		{#if recordSheetComponent !== null}
			{@const RecordSheet = recordSheetComponent}
			{#key fuselage}<RecordSheet
					ctx={pageContext()}
					{records}
					memory={sheetMemory}
					instant={initialRecordBoot}
					on_close={closeRecord}
				/>{/key}
		{:else if recordSheetError !== null}
			{@render failedFeature(recordSheetError)}
		{:else}
			{#await loadRecordSheet() then { default: RecordSheet }}
				{#key fuselage}<RecordSheet
						ctx={pageContext()}
						{records}
						memory={sheetMemory}
						instant={initialRecordBoot}
						on_close={closeRecord}
					/>{/key}
			{:catch error}
				{@render failedFeature(error)}
			{/await}
		{/if}
	{/if}
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<!-- the sidebar's width, the left bound of a maximised or widened right sheet (0 where no sidebar shows) -->
<div
	class="contents"
	class:invisible={concealed}
	inert={concealed}
	onclick={intercept}
	onpointerover={approach}
	onfocusin={approach}
	style="--shell-sidebar-width: {boot !== null &&
	boot.visitor === null &&
	!portal &&
	!embeddedCommandCenter &&
	!narrow.current &&
	failure === null
		? expanded.current
			? '16rem'
			: '3rem'
		: '0px'}"
>
	{#if printing}
		{@const printed = records.at(-1)}
		{#if failure !== null || printed === undefined}
			<span
				hidden
				{@attach () => void (document.documentElement.dataset['fuselagePrint'] = 'failed')}
			></span>
		{:else if boot !== null && fuselage !== null}
			{#await import('./RecordPrint.svelte') then { default: RecordPrint }}
				<RecordPrint ctx={pageContext()} model={printed.model} id={printed.id} />
			{:catch error}
				<span
					hidden
					{@attach () => {
						console.error('Failed to load RecordPrint:', error);
						document.documentElement.dataset['fuselagePrint'] = 'failed';
					}}
				></span>
			{/await}
		{/if}
	{:else if failure !== null}
		<Access
			{t}
			environment={workspace?.environment}
			{languages}
			{locale}
			on_locale={chooseLocale}
			apex={device.pinned ? undefined : workspace?.apex}
			recovery={workspace?.recovery}
			{dark}
			on_theme={() => chooseTheme(dark ? 'light' : 'dark')}
		>
			<AccessCard
				eyebrow={t('Opening')}
				name={workspace?.name ?? config.workspace_name}
				title={billingPaused
					? locale.toLowerCase().startsWith('zh')
						? '工作区因账单问题已暂停'
						: 'Workspace paused for billing'
					: t('Unable to open the workspace')}
				description={t(failure.message)}
				hint={`${failure.status === 0 ? t('Connection error') : `HTTP ${failure.status}`} · ${failure.code}`}
			>
				<span class="sr-only" role="alert">{t(failure.message)}</span>
				<Button class="access-action w-full" onclick={() => location.reload()}>
					{billingPaused
						? locale.toLowerCase().startsWith('zh')
							? '查看恢复步骤'
							: 'View recovery steps'
						: t('Try again')}
				</Button>
			</AccessCard>
		</Access>
	{:else if current.kind === 'sign_in' || current.kind === 'invite' || current.kind === 'verify_email' || current.kind === 'install'}
		<Access
			{t}
			environment={workspace?.environment}
			{languages}
			{locale}
			on_locale={chooseLocale}
			apex={device.pinned ? undefined : workspace?.apex}
			{dark}
			on_theme={() => chooseTheme(dark ? 'light' : 'dark')}
		>
			{#if current.kind === 'sign_in'}
				<SignIn
					{api}
					{t}
					next={current.next ?? '/'}
					workspace={workspace?.name ?? config.workspace_name}
					handle={workspace?.handle}
					sso={device.pinned ? undefined : workspace?.sso}
					{locale}
					booted={bootState.status !== 'booting'}
					on_ready={() => (signInReady = true)}
				/>
			{:else if current.kind === 'invite'}
				<Invite
					{api}
					{t}
					id={current.id}
					signed_in={boot?.actor?.kind === 'member'}
					workspace={workspace?.name ?? config.workspace_name}
				/>
			{:else if current.kind === 'install'}
				<InstallApp
					{t}
					workspace={workspace?.name ?? config.workspace_name}
					logo={workspace?.logo}
					signed_in={boot?.actor?.kind === 'member'}
				/>
			{:else}
				<VerifyEmail
					{api}
					{t}
					token={current.token}
					signed_in={boot?.actor?.kind === 'member'}
					workspace={workspace?.name ?? config.workspace_name}
				/>
			{/if}
		</Access>
	{:else if boot === null}
		<div
			class="grid min-h-dvh place-items-center bg-background p-6"
			role="status"
			aria-busy="true"
			aria-label={t('Loading…')}
		>
			<Inline gap="sm" class="text-sm text-muted-foreground">
				<Spinner class="size-4" /><span>{t('Loading…')}</span>
			</Inline>
		</div>
	{:else if boot.visitor !== null}
		<!-- a visitor page: only its own app, no switcher, inbox, agent, settings or runs -->
		<Cover as="main" class="min-h-dvh pb-[var(--safe-bottom,env(safe-area-inset-bottom,0px))]">
			{@render stage()}
			{#if boot.visitor.site_key !== undefined && challenge !== null}
				{@const siteKey = boot.visitor.site_key}
				{#await import('./auth/Turnstile.svelte') then { default: Turnstile }}
					<Turnstile site_key={siteKey} queue={challenge} />
				{:catch error}
					<p class="p-4 text-center text-sm text-destructive" role="alert">
						{t('The security check could not be loaded.')}
						{error instanceof Error ? error.message : String(error)}
					</p>
				{/await}
			{/if}
		</Cover>
	{:else if portal}
		<Toaster />
		<div
			class="relative h-dvh min-h-0 overflow-clip pt-[env(safe-area-inset-top,0px)] pb-[var(--safe-bottom,env(safe-area-inset-bottom,0px))]"
		>
			{@render stage()}
		</div>
	{:else}
		{#snippet navigation(open: boolean)}
			{#if model !== null}
				<Nav
					tourMenu={tourPresentation?.menu ?? null}
					pinned={device.pinned === true || previewEnv}
					app_only={previewEnv}
					{model}
					expanded={open}
					mobile={narrow.current}
					{t}
					environment={boot?.workspace.environment ?? null}
					{languages}
					{locale}
					on_locale={chooseLocale}
					{theme}
					on_theme={chooseTheme}
					{awaiting}
					{...connects
						? {
								on_connections: () => {
									navOpen = false;
									navigate('/personal/connection');
								}
							}
						: {}}
					on_settings={() => {
						navOpen = false;
						navigate('/personal/settings');
					}}
					on_install_phone={() => {
						navOpen = false;
						installPhoneOpen = true;
					}}
					{...boot?.actor?.kind === 'member' &&
					boot.surfaces.inbox &&
					boot.preview === null &&
					boot.workspace.feedback &&
					(feedbackSurface === null || feedbackSurface.segment === 'workspace/bulletin')
						? {
								on_feedback: () => {
									navOpen = false;
									feedbackDraft = '';
									feedbackOpen = true;
								}
							}
						: {}}
					{sync}
					previewing={boot?.preview !== null}
					on_end_preview={() => fork(endPreview())}
					{...boot?.admin && boot.surfaces.settings && boot.preview === null && !previewEnv
						? {
								load_teams: () => run(teams()),
								load_policies: () => run(previewablePolicies()),
								on_preview_team: (team: string) => fork(previewTeam(team)),
								on_preview_policy: (policy: string) => fork(previewPolicy(policy))
							}
						: {}}
					on_search={() => {
						navOpen = false;
						finder = 'open';
					}}
					on_navigate={go}
					on_sign_out={sign_out}
					notice={(refreshed ?? boot)?.notice}
					member={boot?.actor?.kind === 'member' ? boot.actor.id : undefined}
					{...narrow.current ? {} : { on_toggle: () => (expanded.current = !expanded.current) }}
				>
					{#snippet bell(wide)}{@render tourLauncher(
							false
						)}{#if fuselage !== null && !narrow.current && boot?.surfaces.inbox}<Bell
								{api}
								{fuselage}
								{t}
								expanded={wide}
								on_arrival={() => noticeArrived?.()}
								on_navigate={(href) => {
									navOpen = false;
									navigate(href);
								}}
							/>{/if}{/snippet}
				</Nav>
			{/if}
		{/snippet}
		<Toaster />
		<ShortcutHelp
			title={t('Keyboard shortcuts')}
			description={t('Press ? anywhere to toggle this list.')}
			empty={t('No keyboard shortcuts on this view.')}
		/>
		<!-- the walkthrough's launcher: always in navigation, also in the top bar when space permits -->
		{#snippet tourLauncher(header: boolean)}{#if tourAvailable}<button
					type="button"
					title={t('Show me around')}
					aria-label={t('Show me around')}
					data-tour-launcher
					onclick={() => openTour()}
					class={cn(
						'grid size-8 place-items-center rounded-md p-0 hover:bg-accent',
						header && 'hidden size-11 min-[480px]:grid'
					)}
				>
					<Icon name="lucide:compass" class="size-3.5 shrink-0" />
				</button>{/if}{/snippet}
		<!-- relative: an out-of-flow descendant without a positioned ancestor (an sr-only label deep in a scroll port) is
		     clipped here instead of growing the document past the viewport -->
		<div class="relative flex h-dvh min-h-0 overflow-clip">
			{#if !narrow.current && !embeddedCommandCenter}
				<!-- Sidebar: 16rem, or a 3rem icon rail; the rail on its edge toggles it (⌘B) -->
				<aside
					class="group relative shrink-0 border-r transition-[width] duration-200 ease-linear"
					data-state={expanded.current || tourPresentation?.nav ? 'expanded' : 'collapsed'}
					style="width: {expanded.current || tourPresentation?.nav ? '16rem' : '3rem'}"
				>
					{@render navigation(expanded.current || tourPresentation?.nav === true)}
					<button
						type="button"
						tabindex={-1}
						aria-label={t('Toggle sidebar')}
						title={t('Toggle sidebar')}
						onclick={() => (expanded.current = !expanded.current)}
						class={cn(
							'absolute inset-y-0 -right-2 z-20 w-4 [--hit-target:0px] after:absolute after:inset-y-0 after:left-[calc(50%-1px)] after:w-[2px] hover:after:bg-sidebar-border',
							expanded.current ? 'cursor-w-resize' : 'cursor-e-resize'
						)}
					></button>
				</aside>
			{/if}
			<main class="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-background">
				{#if narrow.current && !embeddedCommandCenter}
					<!-- Pinned solid top navigation bar anchored at top:0 so iOS 26+ standalone PWA keeps status bar and icons sharp. -->
					<div
						class="fixed inset-x-0 top-0 z-30 bg-background"
						style="view-transition-name: shell-header"
						{@attach tourAnchor(current.kind === 'page' ? 'page:' + url.pathname : undefined, 'h1')}
					>
						<AppHeader
							scope_reveal={tourPresentation?.scope ?? null}
							compact
							icon={hero?.icon ?? null}
							title={mobileTitle}
							description={mobileDescription}
							actions={hero?.actions}
							actions_label={t('Page scope')}
						>
							{#snippet leading()}
								{#if canGoBack}
									<Button
										variant="ghost"
										size="icon"
										class="size-11"
										aria-label={t('Back')}
										data-shell-back
										onclick={goBack}
									>
										<Icon name="lucide:chevron-left" class="size-5" />
									</Button>
								{:else}
									<Button
										variant="ghost"
										size="icon"
										class="size-11"
										aria-label={t('Open navigation')}
										onclick={() => (navOpen = true)}
									>
										<Icon name="lucide:menu" class="size-4" />
									</Button>
								{/if}
							{/snippet}
							{#snippet trailing()}
								{@render tourLauncher(true)}
								{#if fuselage !== null && boot?.surfaces.inbox}<Bell
										{api}
										{fuselage}
										{t}
										expanded={false}
										header
										on_arrival={() => noticeArrived?.()}
										on_navigate={navigate}
									/>{/if}
								{#if boot?.surfaces.agent}
									<Button
										variant="ghost"
										size="icon"
										class="relative size-11"
										aria-label={t('Norbius')}
										aria-haspopup="dialog"
										onclick={() => agent.open()}
									>
										<NorbiusStrip size={20} />
										<Awaiting kind={awaiting} {t} />
									</Button>
								{/if}
							{/snippet}
						</AppHeader>
					</div>
					<div
						aria-hidden="true"
						class="h-[calc(3rem+env(safe-area-inset-top,0px))] shrink-0"
					></div>
				{/if}
				{#if billingPaused}
					<div
						role="alert"
						class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted px-4 py-2 text-sm"
					>
						<span>
							{locale.toLowerCase().startsWith('zh')
								? '工作区因账单问题已暂停。'
								: 'Workspace access is paused for billing.'}
						</span>
						<Button variant="outline" onclick={() => location.reload()}>
							{locale.toLowerCase().startsWith('zh') ? '查看恢复步骤' : 'View recovery steps'}
						</Button>
					</div>
				{/if}
				{#if tourAvailable && tourLoad.state === 'ready'}
					{@const Tour = tourLoad.Tour}
					<Tour
						bind:this={tour}
						{api}
						{locale}
						{t}
						path={url.pathname + url.search + url.hash}
						{sync}
						present={presentTour}
						on_open={() => agent.close()}
						planner={boot.surfaces.agent && !boot.ai_unconfigured}
						admin={boot.admin}
						storageKey={tourStorageKey}
						on_build={boot.admin && boot.surfaces.studio && boot.surfaces.agent
							? (goal) =>
									agent.open({
										conversation: null,
										prompt: locale.toLowerCase().startsWith('zh')
											? `在工作区中构建：${goal}`
											: `Build this into the workspace: ${goal}`
									})
							: null}
						on_feedback={boot.actor?.kind === 'member' &&
						boot.surfaces.inbox &&
						boot.preview === null &&
						(boot.workspace.feedback || feedbackSurface !== null)
							? (draft) => {
									if (
										feedbackSurface !== null &&
										feedbackSurface.segment !== 'workspace/bulletin'
									) {
										const params = new URLSearchParams({ new: '1' });
										if (draft.trim() !== '') params.set('draft', draft);
										navigate(`/${feedbackSurface.segment}?${params.toString()}`);
										return;
									}
									feedbackDraft = draft;
									feedbackOpen = true;
								}
							: null}
					/>
				{/if}
				<Stack gap="none" size="fill">
					{#if sync === 'closed'}
						<Cluster
							role="alert"
							justify="between"
							gap="sm"
							class="bg-warning/15 px-4 py-2 text-xs"
						>
							<span class="min-w-0 flex-1">
								{t('This workspace was updated. Reload to continue with the new version.')}
							</span>
							<Button variant="outline" class="shrink-0" onclick={() => location.reload()}
								>{t('Reload')}</Button
							>
						</Cluster>
					{/if}
					{#if boot.preview !== null}
						<Cluster
							role="status"
							justify="between"
							gap="sm"
							class="bg-warning/15 px-4 py-2 text-xs"
						>
							<span class="min-w-0 flex-1">
								{'policy' in boot.preview
									? t(
											'Previewing as the {policy} policy. Admin authority is disabled; only this policy’s views and grants apply.'
										).replace('{policy}', boot.preview.policy)
									: 'team' in boot.preview
										? t(
												'Previewing as the {team} team. Its grants apply; you are recorded as the previewer.'
											).replace('{team}', boot.preview.name)
										: boot.preview.impersonate
											? t('Acting as {member}. Your admin identity is recorded.').replace(
													'{member}',
													boot.name ?? ''
												)
											: t(
													'Previewing as another member. Their grants apply; you are recorded as the previewer.'
												)}
							</span>
							<Button variant="outline" class="shrink-0" onclick={() => fork(endPreview())}>
								{t(
									'user' in boot.preview && boot.preview.impersonate
										? 'Return to my account'
										: 'End preview'
								)}
							</Button>
						</Cluster>
					{/if}
					{@render stage()}
				</Stack>
			</main>
			{#if narrow.current && !embeddedCommandCenter}
				<Drawer bind:open={navOpen} path={url.pathname + url.search} title={boot.workspace.name}>
					{@render navigation(true)}
				</Drawer>
			{/if}
		</div>
		{#if fuselage !== null && !previewEnv && finder !== 'unmounted'}
			{#await import('./finder/Finder.svelte') then { default: Finder }}
				<Finder
					bind:open={() => finder === 'open', (open) => (finder = open ? 'open' : 'closed')}
					entries={boot.search}
					initial_scope={url.searchParams.get('find')}
					on_close={() => {
						if (url.searchParams.has('find')) {
							const next = new URL(url);
							next.searchParams.delete('find');
							navigate(next.href);
						}
					}}
					nav={boot.nav}
					catalog={boot.catalog}
					read={(request) => viewContext().query(request)}
					{t}
					on_navigate={navigate}
					on_open_record={(c, id) => open_record(c, id)}
					on_ask={boot.surfaces.agent
						? (prompt) => agent.open({ conversation: null, prompt })
						: null}
				/>
			{:catch error}
				<span
					hidden
					{@attach () => {
						toast.error(
							`${t('The page could not be rendered.')} ${error instanceof Error ? error.message : String(error)}`
						);
						finder = 'closed';
					}}
				></span>
			{/await}
		{/if}
		{#if boot.surfaces.inbox && fuselage !== null}
			<Waiting {fuselage} on_count={(n) => (waiting = n)} />
		{/if}
		{#if boot.surfaces.agent && fuselage !== null}
			<Attention {fuselage} active={agentRequest?.conversation ?? null} on_ended={ended} />
			<ShellVoice
				{fuselage}
				{api}
				{t}
				about={agentRequest?.about}
				language={selected_language}
				languages={workspace_languages}
				sheet_open={agentRequest !== null}
				storage_key={agentMemory}
				on_ready={(voice) => (liveVoice = voice)}
				on_open_voice={() => agent.open({})}
				on_open_session={(id) => agent.open({ conversation: id })}
			/>
			<!-- non-modal, as every side sheet: the page stays usable; only Esc or × closes it -->
			<Sheet
				open={agentRequest !== null}
				class="[--sheet-w:68rem]"
				title={t('Norbius')}
				memory="norbius"
				on_open_change={(open) => {
					if (!open) agent.close();
				}}
			>
				{#if agentRequest !== null && config.agent !== undefined}
					{@const Agent = config.agent}
					<Agent {fuselage} request={agentRequest} on_close={() => agent.close()} />
				{:else if agentRequest !== null}
					{#await import('./agent/Agent.svelte')}
						{@render openingFeature()}
					{:then { default: AgentPanel }}
						<AgentPanel
							ctx={pageContext()}
							{api}
							{fuselage}
							read={(request) => viewContext().query(request)}
							{t}
							catalog={fuselage.catalog}
							zone={fuselage.tz}
							nav={boot.nav}
							entries={boot.search}
							request={agentRequest}
							unconfigured={boot.ai_unconfigured === true}
							admin={boot.admin}
							envoys={boot.envoys}
							on_conversation={agentConversation}
							on_walkthrough={tourAvailable ? openTour : null}
							storage_key={agentMemory}
							language={selected_language}
							languages={workspace_languages}
							{...liveVoice === null ? {} : { voice: liveVoice }}
						/>
					{:catch error}
						{@render failedFeature(error)}
					{/await}
				{/if}
			</Sheet>
		{/if}
		{#if feedbackOpen}
			{#await import('./Feedback.svelte') then { default: Feedback }}
				<Feedback
					{api}
					{t}
					route={route_pattern(current)}
					draft={feedbackDraft}
					on_close={() => (feedbackOpen = false)}
				/>
			{:catch error}
				<span
					hidden
					{@attach () => {
						toast.error(
							`${t('The page could not be rendered.')} ${error instanceof Error ? error.message : String(error)}`
						);
						feedbackOpen = false;
					}}
				></span>
			{/await}
		{/if}
		{#if installPhoneOpen}
			{#await import('./InstallPhoneDialog.svelte') then { default: InstallPhoneDialog }}
				<InstallPhoneDialog
					workspace={workspace?.name ?? config.workspace_name ?? ''}
					install_url={installUrl}
					on_open_guide={() => {
						installPhoneOpen = false;
						navigate('/install');
					}}
					on_close={() => (installPhoneOpen = false)}
					{t}
				/>
			{:catch error}
				<span
					hidden
					{@attach () => {
						toast.error(
							`${t('The page could not be rendered.')} ${error instanceof Error ? error.message : String(error)}`
						);
						installPhoneOpen = false;
					}}
				></span>
			{/await}
		{/if}
	{/if}
</div>
