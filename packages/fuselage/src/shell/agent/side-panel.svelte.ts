import { create_dismiss, motion_duration, snappy_spring } from '@norbital-ai/ui/behaviors';
import { tick } from 'svelte';
import { fly } from 'svelte/transition';
import type { Chat } from './chat.svelte.ts';
import { StudioFeed } from './studio-feed.svelte.ts';

/** The one panel beside the chat. In the session, `agent` is the sub-agent open there, and `stepped` that its reader came from another view inside it. */
type Shown =
	| { readonly kind: 'closed' }
	| { readonly kind: 'session'; readonly agent: string | null; readonly stepped: boolean }
	| { readonly kind: 'preview' };

/** Below these widths of the panel, in rem, the session or the preview covers the chat instead of sitting beside it. */
const BESIDE = { session: 64, preview: 88 } as const;
const NARROW = 32;

export class SidePanel {
	readonly #chat: Chat;
	readonly studio: StudioFeed;
	#shown = $state.raw<Shown>({ kind: 'closed' });
	/** The panel's width in rem: the host is usually a 40rem sheet. */
	#width = $state(0);
	/** The open panel's element, and the header buttons a closing one gives the focus back to. */
	element = $state<HTMLElement | null>(null);
	session_toggle = $state<HTMLElement | null>(null);
	preview_toggle = $state<HTMLElement | null>(null);

	constructor(chat: Chat) {
		this.#chat = chat;
		this.studio = new StudioFeed(chat, () => this.#shown.kind === 'preview');
		create_dismiss({
			open: () => this.session !== null || this.studio.showing,
			escape: true,
			outside: false,
			on_dismiss: () => this.close()
		});
	}

	get session(): Extract<Shown, { kind: 'session' }> | null {
		return this.#shown.kind === 'session' ? this.#shown : null;
	}
	get narrow(): boolean {
		return this.#width < NARROW;
	}
	/** The chat lies under the open panel, out of reach. */
	get covers(): boolean {
		return (
			(this.session !== null && this.#width < BESIDE.session) ||
			(this.studio.showing && this.#width < BESIDE.preview)
		);
	}

	async #open(shown: Shown, focus: string): Promise<void> {
		this.#shown = shown;
		await tick();
		this.element?.querySelector<HTMLElement>(focus)?.focus({ preventScroll: true });
	}
	readonly open_session = () =>
		this.#open({ kind: 'session', agent: null, stepped: false }, '[data-rail-close]');
	readonly open_preview = () => this.#open({ kind: 'preview' }, '[data-preview-close]');
	/** From the transcript, or (`stepped`) from the session's own list. */
	open_agent(agent: string, stepped = false): Promise<void> {
		return this.#open({ kind: 'session', agent, stepped }, '[data-rail-back]');
	}
	readonly back_to_agents = () =>
		this.#open(
			{ kind: 'session', agent: null, stepped: true },
			`[data-subagent="${CSS.escape(this.session?.agent ?? '')}"] button`
		);
	readonly close = (): void => {
		const toggle = this.#shown.kind === 'preview' ? this.preview_toggle : this.session_toggle;
		this.#shown = { kind: 'closed' };
		toggle?.focus({ preventScroll: true });
	};
	/** Starts a message that asks for a file, in the chat if the panel covers it. */
	readonly create_file = async (): Promise<void> => {
		const { draft, props } = this.#chat;
		if (draft.value.text.trim() === '') draft.edit({ text: `${props.t('Create a file')}: ` });
		if (this.covers) this.#shown = { kind: 'closed' };
		await tick();
		const { editor } = this.#chat;
		if (editor !== null) {
			editor.focus();
			const sel = window.getSelection();
			if (sel !== null) {
				const range = document.createRange();
				range.selectNodeContents(editor);
				range.collapse(false);
				sel.removeAllRanges();
				sel.addRange(range);
			}
		}
	};

	readonly measure = (node: HTMLElement): (() => void) => {
		const root = node.ownerDocument.documentElement;
		const update = () => {
			this.#width =
				node.getBoundingClientRect().width / parseFloat(getComputedStyle(root).fontSize);
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(node);
		return () => observer.disconnect();
	};
}

/** How a side panel, or a view inside one, comes in. */
export const slide = (node: HTMLElement, { x, duration }: { x: number; duration: number }) =>
	fly(node, { x, duration: motion_duration(duration), easing: snappy_spring });
