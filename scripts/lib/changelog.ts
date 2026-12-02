// The product changelog: one `changelog/<version>.md` per Fuselage release, a `breaking: true|false` header and what
// changed for a workspace author (for a breaking release, what their source must change). No imports beyond node: the
// publication check reads it here and the realm CLI reads this file as source to announce a release to a host.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type ChangelogEntry = {
	readonly version: string;
	readonly breaking: boolean;
	readonly notes: string;
};

const ENTRY = /^---\nbreaking: (true|false)\n---\n([\s\S]*)$/;
const FILE = /^(\d+)\.(\d+)\.(\d+)\.md$/;

export const parseChangelogEntry = (version: string, text: string): ChangelogEntry => {
	const match = ENTRY.exec(text),
		notes = match?.[2]?.trim() ?? '';
	if (match === null || notes === '')
		throw new Error(
			`changelog/${version}.md must open with "---\\nbreaking: true|false\\n---" and say what changed.`
		);
	return { version, breaking: match[1] === 'true', notes };
};

/** Every entry of `<root>/changelog`, oldest release first. */
export const readChangelog = (root: string): ReadonlyArray<ChangelogEntry> => {
	const directory = path.join(root, 'changelog');
	return readdirSync(directory)
		.flatMap((name) => {
			const match = FILE.exec(name);
			return match === null ? [] : [{ name, order: match.slice(1, 4).map(Number) }];
		})
		.sort(
			(left, right) =>
				left.order.map((part, at) => part - (right.order[at] ?? 0)).find((diff) => diff !== 0) ?? 0
		)
		.map(({ name }) =>
			parseChangelogEntry(name.slice(0, -3), readFileSync(path.join(directory, name), 'utf8'))
		);
};
