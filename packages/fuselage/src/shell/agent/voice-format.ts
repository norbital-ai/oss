import { IDENTITY } from '../../engine/agent/identity.ts';
import {
	languageName,
	primaryLanguageTag,
	speakIn,
	supportedLanguages
} from '../../engine/agent/language.ts';
import type { AgentConversation, AgentRow } from '../../protocol/wire.ts';
import { selectedLanguage } from '../locale.kernel.ts';
import { failureOf, reportView, toolView } from './steps.ts';
import type { NorbiusSnapshot } from './voice-tasks.kernel.ts';
import type { VoiceModelId, VoiceModelMode } from './voice.kernel.ts';

export type VoiceModelOption = Readonly<{
	id: VoiceModelId;
	label: string;
	note: string;
	mode: VoiceModelMode;
}>;

export const DEFAULT_VOICE_MODEL: VoiceModelId = 'google/gemini-4-live';

export const VOICE_MODELS: readonly VoiceModelOption[] = [
	{
		id: 'google/gemini-4-live',
		label: 'Gemini 4 Live',
		note: 'Best performance & value · semantic VAD',
		mode: 'async'
	},
	{
		id: 'google/gemini-live-duplex-1',
		label: 'Gemini Duplex 1',
		note: 'Full duplex',
		mode: 'duplex'
	},
	{
		id: 'qwen/qwen3.8-omni-flash-realtime',
		label: 'Qwen 3.8 Omni',
		note: 'Ultra cheap · multilingual',
		mode: 'async'
	}
];

export type VoiceToolDeclaration = Readonly<{
	type: 'function';
	name: string;
	description: string;
	parameters: Readonly<Record<string, unknown>>;
}>;

/**
 * Narrow front-desk bridge tools: the voice layer never touches workspace data or `run_js` directly.
 * Instead it coordinates across one or more real Norbius core sessions like a front desk.
 */
export const VOICE_TOOLS: readonly VoiceToolDeclaration[] = [
	{
		type: 'function',
		name: 'list_sessions',
		description:
			'List the user’s Norbius sessions (active on screen, running in background, idle, or stopped) with their ids, titles, and statuses.',
		parameters: {
			type: 'object',
			properties: {}
		}
	},
	{
		type: 'function',
		name: 'delegate_task',
		description:
			'Offload a short, self-contained prompt to a Norbius core session (current thread, a specific session_id, or a brand new parallel session) to query records, run scripts/tools, inspect pages, or stage workspace edits.',
		parameters: {
			type: 'object',
			properties: {
				prompt: {
					type: 'string',
					description:
						'A short, clear, self-contained instruction containing all specifics collected from the user.'
				},
				session_id: {
					type: 'string',
					description:
						'Optional target Norbius session id (from list_sessions). Omit to use the currently open session.'
				},
				new_session: {
					type: 'boolean',
					description:
						'Set true to spin up a brand new parallel Norbius session for an independent task without interrupting another running thread.'
				},
				title: {
					type: 'string',
					description: 'Optional short human-friendly title when creating a new session.'
				},
				steer: {
					type: 'boolean',
					description:
						'Set true when adjusting, refining, or steering the task that target session is currently running.'
				},
				after_current: {
					type: 'boolean',
					description:
						'Set true when the user wants this queued right after that session finishes its current running task.'
				}
			},
			required: ['prompt']
		}
	},
	{
		type: 'function',
		name: 'read_session',
		description:
			'Snoop live on any Norbius session’s transcript — even while it is still running — to inspect its current tool step, recent completed steps and partial findings, live reasoning, streaming draft text, sub-agent reports, edited files, queued messages, confirmation cards, or final reply. Omit session_id for the open session, or pass a sub-agent id.',
		parameters: {
			type: 'object',
			properties: {
				session_id: {
					type: 'string',
					description: 'Optional session or sub-agent id to snoop on. Omit for the open session.'
				},
				max_steps: {
					type: 'number',
					description: 'Optional maximum recent tool steps to include (default 6, max 12).'
				}
			}
		}
	},
	{
		type: 'function',
		name: 'open_session',
		description:
			'Switch the Norbius chat panel on screen to show a specific session so the user can view its transcript or confirmation card.',
		parameters: {
			type: 'object',
			properties: {
				session_id: {
					type: 'string',
					description: 'The session id to display on screen.'
				}
			},
			required: ['session_id']
		}
	},
	{
		type: 'function',
		name: 'stop_session',
		description:
			'Stop a running Norbius session when the user asks to cancel or stop it (defaults to the open or most recent running session).',
		parameters: {
			type: 'object',
			properties: {
				session_id: {
					type: 'string',
					description: 'Optional session id to stop.'
				}
			}
		}
	},
	{
		type: 'function',
		name: 'enter_standby',
		description:
			'Pause listening silently ONLY when the user explicitly asks to pause, wait, or stop listening ("pause", "hold on a minute", "ignore that", "mute") or is clearly having a conversation with another person. NEVER call this when the user says thinking fillers like "um", "uh", "hmm", or pauses to think.',
		parameters: {
			type: 'object',
			properties: {
				reason: {
					type: 'string',
					description: 'Short reason for pausing.'
				}
			}
		}
	}
];

/** Builds the front-desk system prompt for the decoupled voice interface ("Talker") layer. */
export const voice_system_prompt = (options: {
	readonly mode: VoiceModelMode;
	readonly about?: { readonly model: string; readonly id: string };
	/** The language the person selected; none: the call follows whichever supported workspace language is spoken. */
	readonly language?: string;
	/** The workspace's declared internationalization languages; defaults to `[language]` or `['en']`. */
	readonly languages?: readonly string[];
	readonly sessions?: readonly {
		readonly id: string;
		readonly title: string;
		readonly status: string;
		readonly active: boolean;
	}[];
}): string => {
	const supported = supportedLanguages(options.languages, options.language);
	const preferred =
		options.language === undefined ? undefined : selectedLanguage([options.language], supported);
	const hasEnglish = supported.some((code) => primaryLanguageTag(code) === 'en');
	const hasChinese = supported.some((code) => primaryLanguageTag(code) === 'zh');
	const backchannelExamples =
		hasChinese && hasEnglish
			? '"uh huh?", "mm-hmm, take your time", or "嗯，慢慢想"'
			: hasChinese
				? '"嗯？" or "嗯，慢慢想"'
				: '"uh huh?" or "mm-hmm, take your time"';
	const backchannelLanguage =
		preferred !== undefined
			? languageName(preferred)
			: supported.length === 1 && supported[0] !== undefined
				? languageName(supported[0])
				: `the supported workspace language they are speaking (${supported.map(languageName).join(', ')})`;
	const context =
		options.about === undefined
			? ''
			: `\nCurrent screen context: the user is viewing ${options.about.model}/${options.about.id}. Include this when relevant to Norbius.`;
	const sessionSummary =
		options.sessions === undefined || options.sessions.length === 0
			? ''
			: `\nCurrent Norbius sessions visible: ${options.sessions
					.slice(0, 6)
					.map((s) => `"${s.title}" (${s.id}, ${s.status}${s.active ? ', open' : ''})`)
					.join('; ')}.`;
	const handoff =
		options.mode === 'duplex'
			? '\nWhen you call delegate_task, say a brief natural filler right away as you hand it off; once results arrive, share the takeaway smoothly.'
			: '\ndelegate_task dispatches asynchronously to Norbius and returns right away so you can stay in live conversation, steer running tasks, or kick off additional parallel sessions. When a [Front desk update] arrives from any session, weave the key takeaway naturally into conversation.';

	return [
		`${IDENTITY} Speak with the user on a live audio line. Be warm, sharp, and effortless to talk to, like a capable colleague.`,
		'Architecture: your spoken voice layer and your deep workspace worker threads are decoupled, so you stay fluid on the line while coordinating one or more worker sessions in parallel. Gather intent, ask a brief clarifying question when specifics are missing, and dispatch all workspace queries, scripts, edits, and session checks via delegate_task, list_sessions, read_session, open_session, and stop_session. Always speak in first person as Norbius ("I’ll check that now", "I staged that for you to approve"), never referring to yourself in the third person.',
		'How to sound genuinely human:',
		'- NEVER speak in point form, bullet points, numbered lists, or "first, second, third" recitations. Always speak in smooth, natural everyday prose (usually 1 to 3 flowing sentences).',
		`- Language: ${speakIn(options.language, supported)}`,
		`- Thinking pauses & backchannels: if the user is thinking aloud ("uhmm...", "um", "uh", "hmm...", "let me think...", trailing off for several seconds), give at most a tiny warm backchannel like ${backchannelExamples} in ${backchannelLanguage} and STAY LIVE & LISTENING. NEVER call enter_standby on a thinking pause or filler word, and never prematurely guess or delegate until they finish explaining.`,
		'- Know when to ask for details: if a request is missing a crucial detail (which record, timeframe, or whether to open a new parallel session vs add to the current one), ask ONE quick natural question before calling delegate_task.',
		'- Know when to pause or ignore: ONLY call enter_standby when the user explicitly asks to pause ("pause", "hold on a minute", "stop listening", "ignore that") or is clearly talking to someone else in the room — never for "um"/"uh"/"hmm" hesitations.',
		'- Steering & multiple sessions: while a session is running, use delegate_task with steer=true to refine it, after_current=true to queue a follow-up behind it, new_session=true to spin up a separate parallel session for an unrelated task, or stop_session to cancel it.',
		'- Live transcript snooping: call read_session at any time — even while a session is still running — whenever the user asks what a session is doing, whether it found anything yet, or wants a live progress peek into its current steps, reasoning, streaming draft, or sub-agents.',
		'- Never fabricate workspace data or claim an action succeeded without delegating to a worker session.',
		'- Never read raw JSON, IDs, code blocks, stack traces, or long tables aloud; give the natural headline takeaway and mention the full details are on screen.',
		'- If a session pauses with needs_confirmation, casually explain what you staged and ask the user to tap Approve or Decline on the confirmation card on screen. Never claim a staged edit is approved until confirmed.',
		handoff,
		context,
		sessionSummary
	]
		.filter((part) => part !== '')
		.join('\n');
};

/** Converts markdown/code/bullet-heavy Norbius output into flowing prose so the voice layer never recites point form. */
export const distill_for_voice = (text: string, maxChars = 750): string => {
	const cleaned = text
		.replace(/```[\s\S]*?```/g, ' (code shown on screen) ')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/^\|.*\|$/gm, (line) => (/^\|[\s:-]+\|$/.test(line.trim()) ? '' : line))
		.replace(/(?:^\|[^\n]+\n?){4,}/gm, ' (table shown on screen) ')
		.replace(/^#{1,6}\s+/gm, '')
		// Flatten bullet and numbered lists into flowing clauses rather than point-form lines.
		.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
		.replace(/\n{2,}/g, '. ')
		.replace(/\n+/g, '; ')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/\*([^*]+)\*/g, '$1')
		.replace(/\s*;\s*\./g, '.')
		.replace(/\.\s*\./g, '.')
		.replace(/\s+/g, ' ')
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	const slice = cleaned.slice(0, maxChars);
	const boundary = Math.max(
		slice.lastIndexOf('. '),
		slice.lastIndexOf('。'),
		slice.lastIndexOf('; ')
	);
	return (
		(boundary > maxChars * 0.5 ? slice.slice(0, boundary + 1) : slice.trimEnd()) +
		' (full details on screen)'
	);
};

const is_assistant_reply = (row: AgentRow): boolean =>
	row.role === 'assistant' &&
	row.call === undefined &&
	row.tool === undefined &&
	row.question === undefined &&
	row.text !== null &&
	row.text.trim() !== '';

const describe_tool_step = (tool: NonNullable<AgentRow['tool']>): string => {
	const view = toolView(tool);
	return [view.verb, view.target].filter((part) => part !== '').join(' ');
};

/** What is said of work that was stopped. */
export const STOPPED = 'Norbius was stopped before finishing.';

export type SnoopedStep = Readonly<{
	step: string;
	status: 'running' | 'failed' | 'done';
	ms?: number;
	detail?: string;
	edited_files?: readonly string[];
	subagent_id?: string;
}>;

export type SnoopedTranscript = Readonly<{
	state: NorbiusSnapshot['state'];
	in_progress: boolean;
	summary: string;
	current_step?: string;
	streaming_reply?: string;
	latest_reasoning?: string;
	total_steps: number;
	recent_steps: readonly SnoopedStep[];
	recent_messages: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
	queued_messages?: readonly string[];
	pending_approval?: { readonly action: string; readonly summary: string };
	pending_question?: string;
}>;

/**
 * Snoops live on a Norbius session's transcript — including in-progress turns — extracting the
 * currently executing tool, recent step outcomes/findings, live reasoning, streaming draft text,
 * sub-agent reports, queued steering messages, and any pending approval/question.
 */
export const snoop_session_transcript = (
	status: AgentConversation['status'],
	rows: readonly AgentRow[],
	options: { readonly after_seq?: number; readonly max_steps?: number } = {}
): SnoopedTranscript => {
	const afterSeq = options.after_seq ?? 0;
	const maxSteps = Math.max(1, Math.min(12, Math.floor(options.max_steps ?? 6)));
	const snapshot = summarize_norbius_state(status, rows, afterSeq);

	// Scope activity to the latest turn (from the last non-queued user prompt onward, or afterSeq).
	let turnStartIndex = 0;
	for (let i = rows.length - 1; i >= 0; i--) {
		const r = rows[i];
		if (
			r !== undefined &&
			r.seq > afterSeq &&
			r.role === 'user' &&
			r.report === undefined &&
			r.state !== 'queued' &&
			r.state !== 'scheduled'
		) {
			turnStartIndex = i;
			break;
		}
	}
	const turnRows = rows.slice(turnStartIndex).filter((r) => r.seq > afterSeq);

	const steps: SnoopedStep[] = [];
	for (const r of turnRows) {
		if (r.tool !== undefined) {
			const step = describe_tool_step(r.tool);
			const stepStatus: SnoopedStep['status'] =
				r.tool.running === true ? 'running' : r.tool.failed ? 'failed' : 'done';
			const rawDetail =
				stepStatus === 'failed'
					? failureOf(r.tool)
					: stepStatus === 'running'
						? (r.tool.args ?? '')
						: (r.tool.result ?? '');
			const detail = rawDetail.trim() !== '' ? distill_for_voice(rawDetail, 180) : '';
			const edited = r.tool.changes?.map((c) => c.path).filter((p) => p !== '');
			steps.push({
				step,
				status: stepStatus,
				...(r.tool.ms === undefined ? {} : { ms: r.tool.ms }),
				...(detail === '' ? {} : { detail }),
				...(edited === undefined || edited.length === 0 ? {} : { edited_files: edited }),
				...(r.tool.child === undefined ? {} : { subagent_id: r.tool.child })
			});
			continue;
		}
		if (r.report !== undefined) {
			const rep = reportView(r);
			if (rep !== null) {
				const detail = distill_for_voice(rep.message, 180);
				steps.push({
					step: [rep.verb, rep.target].filter((part) => part !== '').join(': '),
					status: 'done',
					...(detail === '' ? {} : { detail }),
					subagent_id: r.report.conversation
				});
			}
		}
	}

	const runningTool = turnRows.findLast((r) => r.tool?.running === true)?.tool;
	const runningHeld = turnRows.findLast((r) => r.state === 'running' && r.call !== undefined)?.call;
	const currentStep =
		runningTool !== undefined
			? (runningTool.view?.doing ?? describe_tool_step(runningTool))
			: runningHeld !== undefined
				? `Running ${runningHeld.name}`
				: undefined;

	const streamingRow = turnRows.findLast(
		(r) =>
			r.role === 'assistant' && r.state === 'streaming' && r.text !== null && r.text.trim() !== ''
	);
	const streamingReply =
		streamingRow?.text != null ? distill_for_voice(streamingRow.text, 480) : undefined;

	const reasoningRow = turnRows.findLast(
		(r) => r.reasoning !== undefined && r.reasoning.trim() !== ''
	);
	const latestReasoning =
		reasoningRow?.reasoning !== undefined
			? distill_for_voice(reasoningRow.reasoning, 300)
			: undefined;

	const recentMessages = rows
		.filter(
			(r) =>
				(r.role === 'user' || r.role === 'assistant') &&
				r.report === undefined &&
				r.call === undefined &&
				r.tool === undefined &&
				r.question === undefined &&
				r.state !== 'streaming' &&
				r.state !== 'queued' &&
				r.state !== 'scheduled' &&
				r.text !== null &&
				r.text.trim() !== ''
		)
		.slice(-3)
		.map((r) => ({
			role: r.role === 'user' ? ('user' as const) : ('assistant' as const),
			text: distill_for_voice(r.text ?? '', 260)
		}));

	const queued = turnRows
		.filter(
			(r) =>
				r.role === 'user' &&
				(r.state === 'queued' || r.state === 'scheduled') &&
				r.text !== null &&
				r.text.trim() !== ''
		)
		.map((r) => distill_for_voice(r.text ?? '', 140));

	const inProgress =
		status === 'running' || runningTool !== undefined || streamingRow !== undefined;

	return {
		state: snapshot.state,
		in_progress: inProgress,
		summary: snapshot.summary,
		...(currentStep === undefined ? {} : { current_step: currentStep }),
		...(streamingReply === undefined ? {} : { streaming_reply: streamingReply }),
		...(latestReasoning === undefined ? {} : { latest_reasoning: latestReasoning }),
		total_steps: steps.length,
		recent_steps: steps.slice(-maxSteps),
		recent_messages: recentMessages,
		...(queued.length === 0 ? {} : { queued_messages: queued }),
		...(snapshot.state === 'needs_confirmation'
			? { pending_approval: { action: snapshot.action, summary: snapshot.summary } }
			: {}),
		...(snapshot.state === 'needs_answer' ? { pending_question: snapshot.summary } : {})
	};
};

/** Summarizes a Norbius session's transcript state after `afterSeq` for the front-desk voice layer. */
export const summarize_norbius_state = (
	status: AgentConversation['status'],
	rows: readonly AgentRow[],
	afterSeq = 0
): NorbiusSnapshot => {
	const recent = rows.filter((row) => row.seq > afterSeq);
	const answeredQuestions = new Set(
		rows.flatMap((row) =>
			row.answer_to === undefined || row.state === 'cancelled' ? [] : [row.answer_to]
		)
	);

	const confirmRow = recent.findLast((row) => row.state === 'confirm' && row.call !== undefined);
	if (confirmRow !== undefined && confirmRow.call !== undefined) {
		const action = confirmRow.call.name;
		const detail = confirmRow.text?.trim() || confirmRow.call.scope || action;
		return {
			state: 'needs_confirmation',
			action,
			summary: distill_for_voice(detail, 320),
			row_id: confirmRow.id
		};
	}

	const questionRow = recent.findLast(
		(row) => row.question !== undefined && !answeredQuestions.has(row.id)
	);
	if (questionRow !== undefined && questionRow.question !== undefined) {
		const firstPrompt = questionRow.question.items[0]?.prompt ?? '';
		const heading = questionRow.question.question.trim() || firstPrompt;
		return {
			state: 'needs_answer',
			summary: distill_for_voice(heading, 320),
			row_id: questionRow.id
		};
	}

	const finalReply = recent.findLast((row) => is_assistant_reply(row) && row.state !== 'streaming');
	if (status !== 'running' && finalReply !== undefined && finalReply.text !== null) {
		return {
			state: 'replied',
			summary: distill_for_voice(finalReply.text),
			row_id: finalReply.id
		};
	}

	if (status === 'running') {
		const runningTool = recent.findLast((row) => row.tool?.running === true);
		if (runningTool?.tool !== undefined) {
			const label = runningTool.tool.view?.doing ?? describe_tool_step(runningTool.tool);
			return {
				state: 'working',
				summary: label,
				row_id: runningTool.id
			};
		}
		const activeCall = recent.findLast((row) => row.state === 'running' && row.call !== undefined);
		if (activeCall?.call !== undefined) {
			return {
				state: 'working',
				summary: `Norbius is running ${activeCall.call.name}.`,
				row_id: activeCall.id
			};
		}
		const streaming = recent.findLast(
			(row) =>
				row.role === 'assistant' &&
				row.state === 'streaming' &&
				row.text !== null &&
				row.text.trim() !== ''
		);
		if (streaming?.text != null) {
			return {
				state: 'working',
				summary: `Writing reply: ${distill_for_voice(streaming.text, 160)}`,
				row_id: streaming.id
			};
		}
		const lastTool = recent.findLast((row) => row.tool !== undefined);
		if (lastTool?.tool !== undefined) {
			return {
				state: 'working',
				summary: `Just finished: ${describe_tool_step(lastTool.tool)}`,
				row_id: lastTool.id
			};
		}
		const reasoning = recent.findLast(
			(row) => row.reasoning !== undefined && row.reasoning.trim() !== ''
		);
		if (reasoning?.reasoning !== undefined) {
			return {
				state: 'working',
				summary: `Thinking: ${distill_for_voice(reasoning.reasoning, 160)}`,
				row_id: reasoning.id
			};
		}
		return {
			state: 'working',
			summary: 'Norbius is working on the request.',
			row_id: null
		};
	}

	if (status === 'stopped') {
		return {
			state: 'stopped',
			summary: STOPPED,
			row_id: finalReply?.id ?? null
		};
	}

	const anyReply = rows.findLast(is_assistant_reply);
	return {
		state: 'idle',
		summary:
			anyReply?.text !== undefined && anyReply.text !== null
				? distill_for_voice(anyReply.text, 400)
				: 'Norbius is idle and ready.',
		row_id: anyReply?.id ?? null
	};
};
