// What the preview pane may show of a conversation's Studio work, and its caption.
import type { StudioView } from '@norbital-ai/host-api';
import type { AgentRow } from '../../protocol/wire.ts';

/** What a Studio result shows in one line, in a person's words: "Draft · Rename title · 390×844 · 23:05" (never an id). */
export function captionOf(
	about: { readonly [k: string]: string },
	zone?: string,
	t: (key: string) => string = (key) => key
): string {
	const commit = about['commit'],
		at = about['capturedAt'];
	const time =
		at === undefined || Number.isNaN(Date.parse(at))
			? undefined
			: new Date(at).toLocaleTimeString(undefined, {
					hour: '2-digit',
					minute: '2-digit',
					hourCycle: 'h23',
					...(zone === undefined ? {} : { timeZone: zone })
				});
	return [
		t(about['environment']?.toLowerCase() === 'live' ? 'Live' : 'Preview'),
		about['message'] ?? commit?.slice(0, 7),
		about['viewport'],
		time
	]
		.filter((x) => x !== undefined && x !== '')
		.join(' · ');
}

/** One page the preview pane may show; `key` is its bundle, so the same one never reloads the frame. */
export type Preview = {
	readonly url: string;
	readonly key: string;
	readonly about?: { readonly [k: string]: string };
};
/** Oldest first: each preview a host built or captured (the step of a `preview` or `view` role). */
export const previewsOf = (rows: readonly AgentRow[]): readonly Preview[] =>
	rows.flatMap(({ id, tool }) => {
		if (tool === undefined || tool.failed) return [];
		if (tool.studio !== 'preview' && tool.studio !== 'view') return [];
		const { about } = tool;
		const url =
			tool.preview ??
			(tool.studio === 'view' && about?.['commit'] !== undefined ? about['url'] : undefined);
		return url === undefined || !URL.canParse(url)
			? []
			: [{ url, key: about?.['release'] ?? id, ...(about === undefined ? {} : { about }) }];
	});

/** A merged change no longer has a preview environment; show the published workspace instead. */
export function currentPreview(
	preview: Preview,
	studio: Pick<StudioView, 'change_sets' | 'environments' | 'releases'>
): Preview {
	const commit = preview.about?.['commit'];
	const change = studio.change_sets?.find(
		(one) => commit !== undefined && (one.head === commit || one.preview?.commit === commit)
	);
	if (change?.state !== 'merged') return preview;
	const live = studio.environments?.find((one) => one.name === 'live');
	if (live?.url == null || live.release === '') return preview;
	const release = studio.releases.find((one) => one.current);
	return {
		url: live.url,
		key: live.release,
		about: {
			environment: 'live',
			...(release === undefined ? {} : { commit: release.commit, message: release.message })
		}
	};
}
