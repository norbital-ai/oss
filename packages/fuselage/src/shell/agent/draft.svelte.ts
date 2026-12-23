import { watch } from '@norbital-ai/ui/behaviors';
import { acceptsAttachment, attachmentMime } from '../../protocol/attachments.ts';
import { ATTACHMENT_BYTES } from '../../protocol/wire.ts';
import type { PanelActs } from './acts.svelte.ts';
import { agent_drafts, type AgentDraft, type AgentDrafts } from './drafts.ts';
import type { AgentProps } from './props.ts';
import { Uploads } from './uploads.ts';

const MOST_FILES = 8;
export const BLANK: AgentDraft = {
	text: '',
	selection: null,
	files: [],
	stored_files: [],
	mode: null
};

/** The message being written in the open conversation. Each conversation keeps its own, and every edit is kept at once. */
export class MessageDraft {
	readonly uploads: Uploads;
	readonly #props: AgentProps;
	readonly #acts: PanelActs;
	readonly #kept: AgentDrafts;
	#conversation = $state<string | null>(null);
	/** `mode` is the composer's `/plan` or `/compact`: `/compact` lasts one send, plan mode until it is removed or its plan executes. */
	value = $state.raw<AgentDraft>(BLANK);

	constructor(props: AgentProps, acts: PanelActs, conversation: string | null) {
		this.#props = props;
		this.#acts = acts;
		this.uploads = new Uploads(props, acts);
		this.#kept = agent_drafts(props.fuselage, props.storage_key);
		this.#conversation = conversation;
		const { prompt = '', selection } = props.request;
		this.edit({
			text: prompt,
			...this.#kept.get(conversation),
			...(selection === undefined ? {} : { selection })
		});
		watch(
			() => props.request.selection,
			(selection) => {
				if (selection !== undefined) this.edit({ selection });
			},
			{ lazy: true }
		);
	}

	/** Nothing to send. */
	get empty(): boolean {
		return this.value.text.trim() === '' && this.#files === 0;
	}
	get full(): boolean {
		return this.#files >= MOST_FILES;
	}
	get #files(): number {
		return this.value.files.length + this.value.stored_files.length;
	}
	/** There is more to show than its text and mode: files, records, or a draft set aside. */
	get carries(): boolean {
		const { selection } = this.value;
		return (
			this.aside.length > 0 || this.#files > 0 || (selection !== null && selection.ids.length > 0)
		);
	}
	/** Holds nothing but, perhaps, a mode. */
	get untouched(): boolean {
		return this.value.text === '' && this.#files === 0 && this.value.selection === null;
	}
	get #blank(): boolean {
		return this.untouched && this.value.mode === null;
	}

	edit(change: Partial<AgentDraft>): void {
		this.value = { ...this.value, ...change };
		if (this.#blank) this.#kept.delete(this.#conversation);
		else this.#kept.set(this.#conversation, this.value);
	}
	open(conversation: string | null): void {
		this.#conversation = conversation;
		this.value = this.#kept.get(conversation) ?? BLANK;
	}
	/** The new conversation this message was written in now has its id. */
	started(conversation: string): void {
		this.#kept.delete(null);
		this.#conversation = conversation;
		this.edit({});
	}

	attach(files: readonly File[]): void {
		const { t } = this.#props;
		const typed = files.map((file) => {
			const type = attachmentMime(file.type, file.name);
			return type === file.type
				? file
				: new File([file], file.name, { type, lastModified: file.lastModified });
		});
		this.#acts.problem = typed.some((file) => !acceptsAttachment(file.type) || file.size === 0)
			? t('Attach a nonempty document, image, recording, video, archive, 3D model or text file.')
			: this.#files + typed.length > MOST_FILES
				? t('Attach at most 8 files.')
				: typed.some((file) => file.size > ATTACHMENT_BYTES)
					? t('A file is at most {size} MiB.').replace(
							'{size}',
							String(ATTACHMENT_BYTES / 1024 / 1024)
						)
					: null;
		if (this.#acts.problem !== null) return;
		this.edit({ files: [...this.value.files, ...typed] });
		for (const file of typed) this.uploads.start(file);
	}

	/** Messages whose send failed after another was begun: each waits to be restored or discarded. */
	get aside(): readonly AgentDraft[] {
		return this.#kept.saved.get(this.#conversation) ?? [];
	}
	set_aside(conversation: string | null, draft: AgentDraft): void {
		this.#kept.saved.set(conversation, [...(this.#kept.saved.get(conversation) ?? []), draft]);
	}
	recover(draft: AgentDraft, action: 'restore' | 'discard'): void {
		const rest = this.aside.filter((one) => one !== draft);
		if (action === 'restore') {
			if (!this.#blank) rest.push(this.value);
			this.edit(draft);
		}
		if (rest.length > 0) this.#kept.saved.set(this.#conversation, rest);
		else this.#kept.saved.delete(this.#conversation);
		this.#acts.problem = null;
	}
}
