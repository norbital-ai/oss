import type { ModelExposure, UiContext } from '@norbital-ai/ui';
import type { ShellApi } from '../api-types.ts';
import type { ManifestItem } from '../finder/manifest.ts';
import type { FinderRead } from '../finder/model.ts';
import type { NavNode } from '../nav.ts';
import type { AgentRequest, ShellFuselage } from '../runtime.ts';
import type { VoiceSession } from './voice.svelte.ts';

/** What the shell gives the agent panel. */
export type AgentProps = {
	ctx: UiContext;
	api: ShellApi;
	fuselage: Pick<ShellFuselage, 'observe' | 'file_url'> &
		Partial<Pick<ShellFuselage, 'integration_ui' | 'locale'>>;
	/** The finder's record search read (mentions and commands). */
	read: FinderRead;
	t: (key: string) => string;
	request: AgentRequest;
	/** Shell-owned persistent live voice session so voice survives closing the side sheet. */
	voice?: VoiceSession;
	/** The language the person selected, if any: what a call the panel opens itself answers in. */
	language?: string | undefined;
	/** The languages declared in this workspace's internationalization (`workspace.languages`). */
	languages?: readonly string[] | undefined;
	/** The host binds no AI provider: say so plainly (a send still fails with the fixed reply and an `agent.failed` event). */
	unconfigured?: boolean;
	/** The viewer is an administrator: each triaged batch shows its `decision.made` events (the log refuses anyone else). */
	admin?: boolean;
	/** The same authorized apps offered by Find. */
	nav?: readonly NavNode[];
	entries?: readonly ManifestItem[];
	catalog?: Readonly<Record<string, ModelExposure>>;
	zone?: string;
	/** Each envoy's display name (`ShellBoot.envoys`), for the picker's groups. */
	envoys: { readonly [envoy: string]: string };
	/** The open conversation changed (`null`: a new one), for the shell's `?agent=`. */
	on_conversation?: (id: string | null) => void;
	/** Opens the shell's Show me around card pre-filled with a goal when Norbius starts a walkthrough in chat. */
	on_walkthrough?: ((goal: string) => void) | null;
	/** The `localStorage` key of the last opened conversation, one per workspace and member; none: nothing is remembered. */
	storage_key?: string | undefined;
};
