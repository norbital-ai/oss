import { createHash } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import type { AiRequest } from '@norbital-ai/host-api';
import { codeModeApi } from '../src/engine/agent/code-mode-lint.ts';
import { fixedTools } from '../src/engine/agent/tools/definitions.ts';
import { requestEvidence, sequenceRanges } from '../src/engine/agent/request.ts';

// Measured ceilings for the fixed model surface. Shrinking it should not require a snapshot update.
// Exercise source and delegation independently. Host tools and MCP are measured at the AI port.
it('bounds fixed operations and serialized context across audiences', () => {
	const names = new Set<string>();
	for (const [audience, parent, child] of [
		['staff', [13491, 14250, 15539, 16298], [9553, 9553, 11601, 11601]],
		['member', [12197, 12956, 12197, 12956], [9235, 9235, 9235, 9235]],
		['channel', [11353, 12112, 11353, 12112], [9553, 9553, 9553, 9553]],
		['system', [9724, 10483, 11772, 12531], [7682, 7682, 9730, 9730]]
	] as const) {
		for (const nested of [false, true]) {
			for (const [index, limit] of (nested ? child : parent).entries()) {
				const source = index >= 2;
				const delegation = index % 2 === 1;
				const list = fixedTools(audience, nested, { source, delegation });
				for (const tool of list) names.add(tool.name);
				expect(new Set(list.map((t) => t.name)).size).toBe(list.length);
				const direct = list
					.filter((t) => t.caller === 'direct')
					.map(({ name, description, input }) => ({ name, description, input }));
				const api = codeModeApi(
					list.filter((t) => t.caller === 'script'),
					{ http: false }
				);
				expect(
					Buffer.byteLength(JSON.stringify(direct) + api),
					JSON.stringify({ audience, nested, source, delegation })
				).toBeLessThanOrEqual(limit);
			}
		}
	}
	expect(names.size).toBeLessThanOrEqual(27);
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
