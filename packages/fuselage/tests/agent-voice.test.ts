import { describe, expect, it } from '@effect/vitest';
import type { AgentRow } from '../src/protocol/wire.ts';
import {
	bytes_to_base64,
	Pcm16StreamDecoder,
	pcm16_base64_to_float32,
	pcm16_to_wav_base64
} from '../src/shell/agent/voice-audio.ts';
import {
	distill_for_voice,
	snoop_session_transcript,
	summarize_norbius_state,
	VOICE_TOOLS,
	voice_system_prompt
} from '../src/shell/agent/voice-format.ts';
import { is_thinking_filler, match_wake_phrase } from '../src/shell/agent/voice-wake.ts';

const row = (seq: number, extra: Partial<AgentRow> = {}): AgentRow => ({
	id: `m${seq}`,
	seq,
	role: 'assistant',
	text: null,
	state: null,
	tag: null,
	...extra
});

describe('live voice formatting and decoupled Norbius state summary', () => {
	it('distills markdown, code blocks and bullet lists into natural flowing prose', () => {
		const raw = [
			'## Summary',
			'- Found **3 overdue invoices** totaling [$4,200](https://example.com/inv)',
			'- Top account is `Acme Corp`',
			'```sql\nSELECT * FROM invoice WHERE status = "overdue";\n```'
		].join('\n');
		const spoken = distill_for_voice(raw);
		expect(spoken).toContain('Found 3 overdue invoices totaling $4,200');
		expect(spoken).toContain('(code shown on screen)');
		expect(spoken).toContain('Top account is Acme Corp');
		expect(spoken).not.toContain('SELECT *');
		expect(spoken).not.toContain('\n- ');
	});

	it('detects confirmation cards, questions, replies and working state strictly after afterSeq', () => {
		const olderReply = row(1, { text: 'Old reply before voice dispatch.' });
		const workingTool = row(2, {
			state: 'running',
			call: { name: 'run_js', scope: 'workspace:query', input: {} }
		});
		expect(summarize_norbius_state('running', [olderReply, workingTool], 1)).toEqual({
			state: 'working',
			summary: 'Norbius is running run_js.',
			row_id: 'm2'
		});

		const confirmRow = row(3, {
			state: 'confirm',
			text: 'Update Acme Corp status to Won',
			call: { name: 'act', scope: 'record:update', input: {} }
		});
		expect(summarize_norbius_state('idle', [olderReply, confirmRow], 1)).toEqual({
			state: 'needs_confirmation',
			action: 'act',
			summary: 'Update Acme Corp status to Won',
			row_id: 'm3'
		});

		const questionRow = row(4, {
			question: {
				question: 'Which quarter should I check?',
				items: [{ kind: 'single', prompt: 'Which quarter?', options: ['Q3', 'Q4'] }]
			}
		});
		expect(summarize_norbius_state('idle', [olderReply, questionRow], 1)).toEqual({
			state: 'needs_answer',
			summary: 'Which quarter should I check?',
			row_id: 'm4'
		});

		const finalReply = row(5, { text: 'There are 3 overdue invoices totaling $4,200.' });
		expect(summarize_norbius_state('idle', [olderReply, finalReply], 1)).toEqual({
			state: 'replied',
			summary: 'There are 3 overdue invoices totaling $4,200.',
			row_id: 'm5'
		});
	});

	it('snoops live on an in-progress transcript before the session finishes', () => {
		const promptRow = row(1, {
			role: 'user',
			text: 'Audit overdue invoices and draft follow-ups.'
		});
		const doneStep = row(2, {
			role: 'tool',
			tool: {
				name: 'query',
				behavior: { data: true },
				failed: false,
				args: JSON.stringify({ model: 'invoice', read: { limit: 50 } }),
				result: 'Found 14 overdue invoices totaling $18,400 across 4 accounts.',
				ms: 120
			}
		});
		const subReport = row(3, {
			role: 'user',
			text: '<task id="sub_9" state="completed">\n<summary>Background task sub_9: Check Acme payment history</summary>\n<task_result>\nAcme paid 2 of 3 invoices last Friday.\n</task_result>\n</task>',
			report: { conversation: 'sub_9' }
		});
		const activeStep = row(4, {
			role: 'tool',
			reasoning: 'Next I should inspect the draft email template before preparing reminders.',
			tool: {
				name: 'workspace_read',
				behavior: {},
				failed: false,
				running: true,
				args: JSON.stringify({ path: 'src/automation/reminders/+automation.ts' })
			}
		});
		const streamingDraft = row(5, {
			role: 'assistant',
			state: 'streaming',
			text: 'So far I found **14 overdue invoices** totaling $18,400, and Acme already settled two.'
		});
		const queuedSteer = row(6, {
			role: 'user',
			state: 'queued',
			text: 'Focus only on Q4 accounts.'
		});

		const rows = [promptRow, doneStep, subReport, activeStep, streamingDraft, queuedSteer];
		const liveSummary = summarize_norbius_state('running', rows, 0);
		expect(liveSummary.state).toBe('working');
		expect(liveSummary.summary).toContain('Read source');
		expect(liveSummary.summary).toContain('src/automation/reminders/+automation.ts');

		const snooped = snoop_session_transcript('running', rows);
		expect(snooped.state).toBe('working');
		expect(snooped.in_progress).toBe(true);
		expect(snooped.current_step).toContain('Read source');
		expect(snooped.streaming_reply).toContain('14 overdue invoices');
		expect(snooped.latest_reasoning).toContain('inspect the draft email template');
		expect(snooped.total_steps).toBe(3);
		expect(snooped.recent_steps[0]).toMatchObject({
			status: 'done',
			detail: expect.stringContaining('14 overdue invoices')
		});
		expect(snooped.recent_steps[1]).toMatchObject({
			status: 'done',
			subagent_id: 'sub_9',
			detail: expect.stringContaining('Acme paid 2 of 3 invoices')
		});
		expect(snooped.recent_steps[2]).toMatchObject({
			status: 'running'
		});
		expect(snooped.queued_messages).toEqual(['Focus only on Q4 accounts.']);
	});

	it('builds front-desk natural-prose prompts with narrow multi-session bridge tools', () => {
		expect(VOICE_TOOLS.map((tool) => tool.name)).toEqual([
			'list_sessions',
			'delegate_task',
			'read_session',
			'open_session',
			'stop_session',
			'enter_standby'
		]);
		const asyncPrompt = voice_system_prompt({
			mode: 'async',
			about: { model: 'invoice', id: 'inv_1' },
			sessions: [{ id: 'c1', title: 'Overdue invoices', status: 'running', active: true }]
		});
		expect(asyncPrompt).toContain('[Front desk update]');
		expect(asyncPrompt).toContain('NEVER speak in point form');
		expect(asyncPrompt).toContain('uh huh?');
		expect(asyncPrompt).toContain('invoice/inv_1');
		expect(asyncPrompt).toContain('Overdue invoices');

		const duplexPrompt = voice_system_prompt({ mode: 'duplex' });
		expect(duplexPrompt).toContain('delegate_task');
	});

	it('round-trips PCM16 base64 encoding cleanly into Float32 audio samples', () => {
		const pcm = new Int16Array([0, 16384, -16384, 32767, -32768]);
		const encoded = bytes_to_base64(new Uint8Array(pcm.buffer));
		const decoded = pcm16_base64_to_float32(encoded);
		expect(decoded.length).toBe(5);
		expect(decoded[0]).toBe(0);
		expect(decoded[1]).toBeCloseTo(0.5, 4);
		expect(decoded[2]).toBeCloseTo(-0.5, 4);
		expect(decoded[3]).toBeCloseTo(1, 3);
		expect(decoded[4]).toBe(-1);
	});

	it('preserves sample alignment across odd-byte base64 chunks without byte-swapping noise', () => {
		// Reproduces provider delta frames like 4-char base64 (= 3 bytes) followed by 5-byte chunks.
		const pcm = new Int16Array([4096, -8192, 16384, -24576]);
		const raw = new Uint8Array(pcm.buffer); // 8 bytes total
		const chunk1 = bytes_to_base64(raw.subarray(0, 3)); // 3 bytes (odd!)
		const chunk2 = bytes_to_base64(raw.subarray(3, 8)); // 5 bytes (odd!)

		const decoder = new Pcm16StreamDecoder();
		const part1 = decoder.decode_base64(chunk1);
		const part2 = decoder.decode_base64(chunk2);
		const combined = new Float32Array([...part1, ...part2]);

		expect(combined.length).toBe(4);
		expect(combined[0]).toBeCloseTo(4096 / 32768, 4);
		expect(combined[1]).toBeCloseTo(-8192 / 32768, 4);
		expect(combined[2]).toBeCloseTo(16384 / 32768, 4);
		expect(combined[3]).toBeCloseTo(-24576 / 32768, 4);

		// Reset clears any leftover carry byte cleanly between utterances.
		decoder.decode_base64(bytes_to_base64(raw.subarray(0, 1)));
		decoder.reset();
		const fresh = decoder.decode_base64(bytes_to_base64(raw.subarray(0, 2)));
		expect(fresh.length).toBe(1);
		expect(fresh[0]).toBeCloseTo(4096 / 32768, 4);
	});

	it('matches hands-free wake phrases and guards standby against thinking fillers', () => {
		expect(match_wake_phrase('Hey Norbius')).toEqual({ matched: true, trailing: '' });
		expect(match_wake_phrase('hey norbisu, check overdue invoices')).toEqual({
			matched: true,
			trailing: 'check overdue invoices'
		});
		expect(match_wake_phrase('ok morbius what happened to the deal')).toEqual({
			matched: true,
			trailing: 'what happened to the deal'
		});
		expect(match_wake_phrase('小诺 查一下逾期发票')).toEqual({
			matched: true,
			trailing: '查一下逾期发票'
		});
		expect(match_wake_phrase('tell john I will call him after lunch')).toEqual({ matched: false });

		expect(is_thinking_filler('Um')).toBe(true);
		expect(is_thinking_filler('uhmm...')).toBe(true);
		expect(is_thinking_filler('嗯')).toBe(true);
		expect(is_thinking_filler('hold on a minute')).toBe(false);
		expect(is_thinking_filler('pause please')).toBe(false);
		expect(is_thinking_filler('', 'user is thinking')).toBe(true);

		const wavB64 = pcm16_to_wav_base64(new Uint8Array(new Int16Array([0, 1200, -1200]).buffer));
		const decoded = atob(wavB64);
		expect(decoded.slice(0, 4)).toBe('RIFF');
		expect(decoded.slice(8, 12)).toBe('WAVE');
		expect(decoded.length).toBe(44 + 6);
	});
});
