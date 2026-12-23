// `/export`: a conversation's whole transcript as a Markdown file.
import { Effect } from 'effect';
import type { AgentRow } from '../../protocol/wire.ts';

const PAGE = 200;

type TranscriptPage = {
	readonly rows: readonly AgentRow[];
	readonly more: boolean;
	readonly first: number;
};

/** Every message of a conversation in order, each once: the loaded rows after the pages that lie before `before`. */
export const collectFullTranscript = <E>(
	conversation: string | null,
	loaded: readonly AgentRow[],
	before: number | null,
	older: (conversation: string, before: number, limit: number) => Effect.Effect<TranscriptPage, E>
): Effect.Effect<readonly AgentRow[], E> =>
	Effect.gen(function* () {
		const pages = [loaded];
		let cursor = before;
		while (conversation !== null && cursor !== null) {
			const page: TranscriptPage = yield* older(conversation, cursor, PAGE);
			pages.unshift(page.rows);
			cursor = page.more && page.rows.length > 0 && page.first < cursor ? page.first : null;
		}
		const seen = new Set<string>();
		return pages.flat().filter((row) => !seen.has(row.id) && seen.add(row.id));
	});

export const exportTranscriptMarkdown = (
	rows: readonly AgentRow[],
	title?: string | null
): string => {
	const body = rows
		.filter((r) => Boolean(r.text) && r.state !== 'cancelled' && r.state !== 'queued')
		.map((r) => `**${r.role}**: ${r.text}`)
		.join('\n\n');
	return title ? `# ${title}\n\n${body}\n` : body;
};
