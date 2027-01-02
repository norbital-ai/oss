// A model request: the messages that fit one, and what its log line says of it.
import { sha256_hex } from '@norbital-ai/store';
import type { AiRequest } from '@norbital-ai/host-api';

/** The newest of `list` within `budget` characters, always the last. */
export const fit = <M extends { content: unknown }>(list: readonly M[], budget: number): M[] => {
	let used = 0;
	const kept: M[] = [];
	for (const message of list.toReversed()) {
		const { content } = message;
		used += (typeof content === 'string' ? content : JSON.stringify(content)).length;
		if (kept.length > 0 && used > budget) break;
		kept.push(message);
	}
	return kept.reverse();
};

/** This process's memory in MiB. */
export const memoryOf = (): {
	rssMiB?: number;
	heapUsedMiB?: number;
	heapTotalMiB?: number;
	externalMiB?: number;
} => {
	const usage = globalThis.process?.memoryUsage?.();
	if (usage === undefined) return {};
	const mib = (bytes: number) => Math.round((bytes / 1_048_576) * 10) / 10;
	return {
		rssMiB: mib(usage.rss),
		heapUsedMiB: mib(usage.heapUsed),
		heapTotalMiB: mib(usage.heapTotal),
		externalMiB: mib(usage.external)
	};
};

const encoder = new TextEncoder();
const part = (text: string) => {
	const bytes = encoder.encode(text);
	return { sha256: sha256_hex(bytes), characters: text.length, bytes: bytes.byteLength };
};

export type RequestEvidence = ReturnType<typeof requestEvidence>;
/** Fingerprint the AI-port request; retain no prompt text, credentials or attachment bytes in logs. */
export function requestEvidence(request: AiRequest) {
	const files = request.files?.map(({ mime, bytes, call }) => ({
		mime,
		bytes: bytes.byteLength,
		sha256: sha256_hex(bytes),
		...(call === undefined ? {} : { call })
	}));
	// the transcript and the tools are most of a request: each is written out once, for its own hash and the whole's
	const messages = JSON.stringify(request.messages);
	const items = request.tools?.map((tool) => ({ name: tool.name, json: JSON.stringify(tool) }));
	const tools = items === undefined ? undefined : `[${items.map(({ json }) => json).join(',')}]`;
	const whole = Object.entries({ ...request, ...(files === undefined ? {} : { files }) })
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => {
			const json = key === 'messages' ? messages : key === 'tools' ? tools : JSON.stringify(value);
			return `${JSON.stringify(key)}:${json}`;
		});
	return {
		format: 1,
		boundary: 'ai.port',
		sha256: sha256_hex(`{${whole.join(',')}}`),
		model: request.model,
		purpose: request.purpose ?? null,
		effort: request.reasoning_effort ?? null,
		system: request.system === undefined ? null : part(request.system),
		messages: { ...part(messages), count: request.messages.length },
		tools:
			items === undefined || tools === undefined
				? null
				: {
						...part(tools),
						items: items.map(({ name, json }) => ({ name, sha256: sha256_hex(json) }))
					},
		files: files ?? null,
		output: request.output === undefined ? null : part(JSON.stringify(request.output)),
		continuation: request.continuation === undefined ? null : part(request.continuation)
	};
}

/** Preserve projected row order and gaps without repeating every message ID on every request. */
export function sequenceRanges(sequences: readonly number[]): number[][] {
	const ranges: number[][] = [];
	for (const sequence of sequences) {
		const last = ranges.at(-1);
		if (last !== undefined && last[1] === sequence - 1) last[1] = sequence;
		else ranges.push([sequence, sequence]);
	}
	return ranges;
}
