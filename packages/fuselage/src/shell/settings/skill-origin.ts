import { Equal } from 'effect';
import type { SkillOrigin, SkillReview } from '@norbital-ai/host-api';

const place = (repository: string, commit: string) =>
	`${repository.replace('https://', '')} @ ${commit.slice(0, 7)}`;
/** Where skills came from, in one line: the repository (the one that keeps them, when a marketplace sent there), its short commit and folder, or the zip's name. */
export const originText = (origin: SkillOrigin): string => {
	if (origin.sent_to !== undefined) return place(origin.sent_to.repository, origin.sent_to.commit);
	if (origin.kind === 'zip') return origin.name;
	const at = place(origin.repository, origin.commit);
	return origin.folder === undefined ? at : `${at} · ${origin.folder}`;
};
const commits = (origin: SkillOrigin) => [
	origin.kind === 'git' ? origin.commit : null,
	origin.sent_to?.commit ?? null
];
/** Whether a review of `installed`'s own source brings nothing new: the same commit, or another one with the same files and only servers already `connected`. */
export const upToDate = (
	review: Extract<SkillReview, { kind: 'skills' }>,
	installed: SkillOrigin,
	connected: ReadonlySet<string>
): boolean =>
	Equal.equals(commits(review.origin), commits(installed)) ||
	(review.removes.length === 0 &&
		review.servers.every(({ url }) => connected.has(url)) &&
		review.skills.every(
			({ replaces }) =>
				replaces !== null &&
				replaces.added.length + replaces.changed.length + replaces.removed.length === 0
		));
