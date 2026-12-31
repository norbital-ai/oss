// Statement cases of `memory.sql.ts`: each of the memory's statements, described against the reference schema.
import { MEMORY_UPKEEP_RUN } from './memory.ts';
import {
	datedNotesSql,
	editNoteSql,
	foundNotesSql,
	heldSql,
	insertNotesSql,
	knownNotesSql,
	ownerNotesSql,
	ownersSql,
	queueRunsSql,
	recordPassSql,
	removeNotesSql,
	restoreNoteSql,
	switchUpkeepSql,
	upkeepSql,
	withinLimitSql
} from './memory.sql.ts';

const NOW = '2026-09-25T10:00:00.000Z';
const NOTE = '0192e5b0-0000-7000-8000-000000000001';
const MEMBER = '0192e5b0-0000-7000-8000-000000000002';
const TZ = 'Asia/Singapore';
const DAYS = { from: '2026-09-01', to: '2026-09-25' };
const INSTANTS = { from: '2026-09-01T00:00:00.000Z', to: NOW };
const NOTES = [{ scope: 'personal', title: 'Terms', text: 'Net 30' }] as const;

export const cases = () => [
	{ name: 'the notes a member knows', statement: knownNotesSql(MEMBER) },
	{ name: 'the owners of notes', statement: ownersSql() },
	{ name: "a member's notes", statement: ownerNotesSql(MEMBER) },
	{ name: "the workspace's notes", statement: ownerNotesSql(null) },
	{ name: 'a lookup of every date', statement: datedNotesSql(MEMBER, {}, TZ) },
	{
		name: 'a lookup by days',
		statement: datedNotesSql(MEMBER, { created: DAYS, updated: DAYS }, TZ)
	},
	{
		name: 'a lookup by instants',
		statement: datedNotesSql(MEMBER, { created: INSTANTS, updated: INSTANTS }, TZ)
	},
	{ name: 'a question', statement: foundNotesSql(MEMBER, {}, TZ, 'payment terms', [0.1, 0.2]) },
	{
		name: 'a question by words alone',
		statement: foundNotesSql(MEMBER, {}, TZ, 'payment terms', null)
	},
	{
		name: 'a question by days',
		statement: foundNotesSql(MEMBER, { created: DAYS, updated: DAYS }, TZ, 'payment terms', null)
	},
	{
		name: 'a question by instants',
		statement: foundNotesSql(
			MEMBER,
			{ created: INSTANTS, updated: INSTANTS },
			TZ,
			'payment terms',
			null
		)
	},
	{ name: 'one note held', statement: heldSql(NOTE) },
	{ name: 'the limit of current notes', statement: withinLimitSql(MEMBER) },
	{
		name: 'platform runs queued',
		statement: queueRunsSql([{ automation: MEMORY_UPKEEP_RUN, due_at: NOW }])
	},
	{ name: 'new notes', statement: insertNotesSql(MEMBER, NOTES, false) },
	{ name: 'notes that replace', statement: insertNotesSql(MEMBER, NOTES, true) },
	{ name: 'an edit', statement: editNoteSql(NOTE, 1, 'Terms', 'Net 60', MEMBER) },
	{ name: 'a note restored', statement: restoreNoteSql(NOTE, 1) },
	{ name: 'notes removed', statement: removeNotesSql([NOTE]) },
	{ name: 'the upkeep switch read', statement: upkeepSql() },
	{ name: 'the upkeep switch set', statement: switchUpkeepSql(true) },
	{
		name: 'an upkeep pass recorded',
		statement: recordPassSql({ at: NOW, reviewed: 1, merged: 0, superseded: 0, obsolete: 0 })
	}
];
