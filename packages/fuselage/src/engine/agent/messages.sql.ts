// The transcript's and the running jobs' statements (`messages.ts`), described by `messages.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import {
	cancel as cancelMessage,
	move,
	msg as messagePiece,
	post as postMessage,
	transcriptSql
} from '../conversations/store.ts';
import { sql } from '../db/sql.ts';
import { Chain } from '../write/sql.ts';
import type { MessageCommit } from './commit.sql.ts';
import { j } from './json.ts';
import type { InsertMessageRow } from './messages.ts';
import { storable, type As } from './schema.ts';
import type { JobLine } from './tools/jobs.ts';

/** SQL: the conversation a job's record belongs to is there. */
const SPOKEN = `EXISTS (SELECT 1 FROM sys_conversation c WHERE c.id = m.content->>'conversation')`;

/** A job's record becomes its conversation's input. */
const reportJobs = (chain: Chain, where: string, text: string, set = ''): MessageCommit => ({
	chain,
	source: move(
		chain,
		'report',
		`m.conversation IS NULL AND ${where}`,
		`conversation = m.content->>'conversation', content = jsonb_build_object('text', ${text})${set}`
	)
});

/** A plain statement over `sys_message` rows (`m`), as one captured piece. */
export const messageChange = (statement: Sql): MessageCommit => {
	const chain = new Chain();
	return { chain, source: messagePiece(chain, chain.embed(statement)) };
};

/** Cancels a conversation's waiting input. */
export const cancelQueuedCommit = (conversation: string): MessageCommit => {
	const chain = new Chain();
	return { chain, source: cancelMessage(chain, conversation, null) };
};

/** Deletes one message. */
export const discardSql = (message: string): Sql =>
	sql('DELETE FROM sys_message m WHERE id = $1', message);

/** A conversation's rows in order. */
export const wholeTranscriptSql = (id: string): Sql => sql(transcriptSql(), id);

/** A conversation's last `limit` rows before a sequence number, newest first. */
export const transcriptPageSql = (
	id: string,
	page: { readonly before: number; readonly limit: number }
): Sql =>
	sql(transcriptSql('AND m.seq < $2 ORDER BY m.seq DESC LIMIT $3'), id, page.before, page.limit);

const stored = (row: InsertMessageRow) => ({
	...row,
	content: storable(row.content),
	text: row.text == null ? null : storable(row.text),
	state: row.state ?? null,
	mode: row.mode ?? null,
	meta: row.meta == null ? null : storable(row.meta)
});

/** One new message. */
export const insertCommit = (row: InsertMessageRow): MessageCommit => {
	const chain = new Chain();
	return { chain, source: postMessage(chain, stored(row)) };
};

/** Records a job under no conversation: what it will say if its host dies, or the `runs` whose ends are told then. */
export const openJobSql = (
	conversation: string,
	as: As | null,
	job: string,
	label: string,
	runs: readonly string[]
): Sql =>
	sql(
		`INSERT INTO sys_message AS m (id, role, content, text, preview, state, mode, "as", meta)
			VALUES (uuidv7()::text, 'system', $1::jsonb, $2, $2, 'job', 'agent', $3::jsonb, '{"tag":"note"}'::jsonb) RETURNING id`,
		j(runs.length === 0 ? { conversation } : { conversation, runs }),
		`[job ${job} died] ${label}: its host stopped, so how it ended is not known`,
		j(as)
	);

const droppedJob = (record: string) =>
	`DELETE FROM sys_message m WHERE id = ${record} AND m.conversation IS NULL AND m.state = 'job'`;

/** Drops the record of a job whose end was told. */
export const dropJobSql = (record: string): Sql => sql(droppedJob('$1'), record);

/** A job's line joins the transcript as its record goes: none when a newer host told the job's end. */
export const tellJobCommit = (record: string, row: InsertMessageRow): MessageCommit => {
	const chain = new Chain(),
		dropped = chain.cte('told', `${droppedJob(chain.p(record))} RETURNING id`);
	return { chain, source: postMessage(chain, stored(row), `EXISTS (SELECT 1 FROM ${dropped})`) };
};

/** A job's record becomes input that says its `late` answer. */
export const lateJobCommit = (record: string, late: JobLine): MessageCommit => {
	const chain = new Chain(),
		text = `${chain.p(late.text)}::text`;
	return reportJobs(
		chain,
		`m.id = ${chain.p(record)}`,
		text,
		`, text = ${text}, preview = ${text}, meta = ${chain.p(storable(late.meta))}::jsonb`
	);
};

/** Every recorded job's words become its conversation's input; one that followed runs has those to tell (`runJobsSql`). */
export const diedJobsCommit = (): MessageCommit =>
	reportJobs(new Chain(), `NOT m.content ? 'runs' AND ${SPOKEN}`, 'm.text');

/** The recorded jobs that followed runs. */
export const runJobsSql = (): Sql =>
	sql(
		`SELECT m.id, m.content->'runs' AS runs FROM sys_message m WHERE m.conversation IS NULL AND m.state = 'job' AND m.content ? 'runs' ORDER BY m.seq`
	);

/** Deletes the job records whose conversation is gone. */
export const orphanedJobsSql = (): Sql =>
	sql(
		`DELETE FROM sys_message m WHERE m.conversation IS NULL AND m.state = 'job' AND NOT ${SPOKEN}`
	);
