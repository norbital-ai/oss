import { createHash } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import type { AiRequest } from '@norbital-ai/host-api';
import { SCRIPT_VALUES } from '../src/engine/agent/code-mode-scope.ts';
import { codeModeApi } from '../src/engine/agent/code-mode-sdk.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import { requestEvidence, sequenceRanges } from '../src/engine/agent/request.ts';

// Measured ceilings for the fixed model surface. Shrinking it should not require a snapshot update.
// Exercise source and delegation independently. Host tools and MCP are measured at the AI port.
it('bounds fixed operations and serialized context across audiences', () => {
	const names = new Set<string>();
	for (const [audience, parent, child] of [
		['staff', [11160, 11746, 13086, 13672], [6640, 6640, 8566, 8566]],
		['member', [6670, 7256, 6670, 7256], [5644, 5644, 5644, 5644]],
		['channel', [6625, 7211, 6625, 7211], [6017, 6017, 6017, 6017]],
		['system', [6409, 6995, 8335, 8921], [5801, 5801, 7727, 7727]]
	] as const) {
		for (const nested of [false, true]) {
			for (const [index, limit] of (nested ? child : parent).entries()) {
				const source = index >= 2;
				const delegation = index % 2 === 1;
				const list = fixedTools(audience, nested, { source, delegation });
				expect(new Set(list.map((t) => t.name)).size).toBe(list.length);
				const direct = list
					.filter((t) => t.caller === 'direct')
					.map(({ name, description, input }) => ({ name, description, input }));
				for (const { name } of direct) names.add(name);
				expect(
					Buffer.byteLength(JSON.stringify(direct)),
					JSON.stringify({ audience, nested, source, delegation })
				).toBeLessThanOrEqual(limit);
			}
		}
	}
	expect(names.size).toBeLessThanOrEqual(22);
	// the whole of `ctx`, for a step that holds every member of it
	const WRITES = ['write', 'run', 'sync_control', 'approvals.decide'];
	for (const [client, held, limit] of [
		['writes', () => true, 10500],
		['reads', (path: string) => !WRITES.includes(path), 8543]
	] as const)
		expect(Buffer.byteLength(codeModeApi(held)), client).toBeLessThanOrEqual(limit);
});

it('gives a script the workspace SDK and nothing beside it', () => {
	const api = codeModeApi(() => true);
	expect(api).toContain('declare const ctx: {');
	expect(api).not.toMatch(/\btools\b/);
	// its last line names every other value a script finds, so what is not there is plain
	expect(api.split('\n').at(-1)).toBe(
		`// Beside ctx a script has ${SCRIPT_VALUES.join(', ')} and ES2025: nothing else is there.`
	);
	expect(SCRIPT_VALUES).toEqual(
		expect.arrayContaining(['input', 'Instant', 'PlainDate', 'crypto', 'structuredClone'])
	);
	for (const { name, caller } of fixedTools('staff', false, { source: true, delegation: true }))
		if (caller === 'direct') expect(api, name).not.toMatch(new RegExp(`\\b${name}\\(input`));
});

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

it('fingerprints the complete port request while retaining only metadata', () => {
	const request: AiRequest = {
		model: 'default',
		purpose: 'chat',
		system: 'Private instructions 世界',
		messages: [{ role: 'user', content: 'Private message' }],
		tools: [{ name: 'read', description: 'Private description', input: { type: 'object' } }],
		output: { type: 'string' },
		reasoning_effort: 'low',
		files: [{ mime: 'image/png', bytes: new Uint8Array([0, 128, 255]), call: 'read-1' }],
		continuation: 'Private continuation'
	};
	const evidence = requestEvidence(request);
	expect(evidence.sha256).toBe(
		sha256(
			JSON.stringify({
				...request,
				files: [
					{
						mime: 'image/png',
						bytes: 3,
						sha256: sha256(new Uint8Array([0, 128, 255])),
						call: 'read-1'
					}
				]
			})
		)
	);
	expect(evidence.system).toEqual({
		sha256: sha256('Private instructions 世界'),
		characters: 'Private instructions 世界'.length,
		bytes: Buffer.byteLength('Private instructions 世界')
	});
	expect(evidence.effort).toBe('low');
	expect(evidence.tools?.items).toEqual([
		{ name: 'read', sha256: sha256(JSON.stringify(request.tools?.[0])) }
	]);
	expect(JSON.stringify(evidence)).not.toContain('Private');
	expect(JSON.stringify(evidence)).not.toContain('[0,128,255]');
	const changes: AiRequest[] = [
		{ ...request, model: 'other' },
		{ ...request, system: 'Changed' },
		{ ...request, messages: [{ role: 'user', content: 'Changed' }] },
		{ ...request, tools: [{ name: 'read', description: 'Changed', input: { type: 'object' } }] },
		{
			...request,
			tools: [{ name: 'read', description: 'Private description', input: { type: 'string' } }]
		},
		{
			...request,
			files: [{ mime: 'image/png', bytes: new Uint8Array([0, 128, 254]), call: 'read-1' }]
		},
		{ ...request, output: { type: 'number' } },
		{ ...request, reasoning_effort: 'none' },
		{ ...request, continuation: 'Changed' }
	];
	expect(
		new Set([evidence.sha256, ...changes.map((change) => requestEvidence(change).sha256)]).size
	).toBe(changes.length + 1);
});

it('preserves source sequence gaps and order in compact projection references', () => {
	expect(sequenceRanges([])).toEqual([]);
	expect(sequenceRanges([2, 3, 4, 8, 9, 1])).toEqual([
		[2, 4],
		[8, 9],
		[1, 1]
	]);
});
