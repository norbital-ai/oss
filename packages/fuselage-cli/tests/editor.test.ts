/// <reference types="node" />
// What an editor is told of a workspace that holds no names file: the names as its models are saved, and its components.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it } from '@effect/vitest';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Deferred, Effect, Schema } from 'effect';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { editor } from '../src/cli/editor.ts';

const MODEL = 'src/data/model/notes/+model.ts';
const model = (name: string, field = 'title') =>
	`import { model } from '@norbital-ai/fuselage';\nexport default model('${name}', { description: 'Notes', record_label: 'record.${field}', fields: { ${field}: { kind: 'text' } }, queries: { default: { fields: 'all' } } });\n`;
const Answer = Schema.fromJsonString(
	Schema.Struct({
		id: Schema.Number,
		result: Schema.optionalKey(Schema.Unknown),
		error: Schema.optionalKey(Schema.Struct({ message: Schema.String }))
	})
);
const Opened = Schema.Struct({
	configIdentity: Schema.String,
	watchedFiles: Schema.Array(Schema.String)
});
const Read = Schema.Struct({ text: Schema.String, extension: Schema.String });

it.live(
	'an editor has the names of the models as they were last saved whole, and every component',
	() =>
		Effect.gen(function* () {
			const root = yield* Effect.acquireRelease(scratchPath(`editor-${randomUUID()}`), (dir) =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
			);
			const write = (path: string, text: string) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), text);
			};
			write(
				'src/+workspace.ts',
				"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n"
			);
			write(MODEL, model('notes'));
			mkdirSync(join(root, 'node_modules'));

			const from = new PassThrough(),
				to = new PassThrough();
			yield* Effect.forkScoped(editor(from, to));
			const waiting = new Map<number, Deferred.Deferred<typeof Answer.Type>>();
			// each answer is written whole
			to.setEncoding('utf8').on('data', (text: string) => {
				const answer = Schema.decodeUnknownSync(Answer)(text.slice(text.indexOf('\r\n\r\n') + 4));
				const asked = waiting.get(answer.id);
				if (asked !== undefined) Deferred.doneUnsafe(asked, Effect.succeed(answer));
			});
			const ask = Effect.fnUntraced(function* (method: string, params: object) {
				const id = waiting.size,
					answer = yield* Deferred.make<typeof Answer.Type>();
				waiting.set(id, answer);
				const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
				// in two pieces, as a pipe may deliver it
				from.write(`Content-Length: ${body.length}\r\n\r\n`);
				from.write(body.subarray(0, 9));
				from.write(body.subarray(9));
				return yield* Deferred.await(answer);
			});
			const open = Effect.gen(function* () {
				const { result } = yield* ask('openProject', {
					configFileName: join(root, 'tsconfig.json'),
					projectHandle: 'p',
					compilerOptions: {}
				});
				return yield* Schema.decodeUnknownEffect(Opened)(result);
			});
			const read = (fileName: string, content = '') =>
				ask('transform', { fileName: join(root, fileName), content, projectHandle: 'p' });
			const names = Effect.flatMap(read('.norbital/names.fuselage'), ({ result }) =>
				Schema.decodeUnknownEffect(Read)(result)
			);

			const first = yield* open;
			expect(first.watchedFiles).toContain(join(root, MODEL));
			const { text, extension } = yield* names;
			expect(extension).toBe('.ts');
			expect(text).toContain('"title"');
			expect(yield* open).toEqual(first);

			write(MODEL, model('notes', 'subject'));
			const second = yield* open;
			expect(second.configIdentity).not.toBe(first.configIdentity);
			expect((yield* names).text).toContain('"subject"');

			// half written: the last names stay
			write(MODEL, model('notes', 'body').slice(0, 120));
			expect(yield* open).toEqual(second);
			expect((yield* names).text).toContain('"subject"');

			write('src/data/model/tasks/+model.ts', model('tasks'));
			write(MODEL, model('notes'));
			yield* open;
			expect((yield* names).text).toMatch(/"notes"[^]*"tasks"/);

			const component = yield* Schema.decodeUnknownEffect(Read)(
				(yield* read(
					'src/lib/Total.svelte',
					'<script lang="ts">\n\tlet { total }: { total: number } = $props();\n</script>\n<p>{total}</p>\n'
				)).result
			);
			expect(component.text).toContain('total: number');
			expect((yield* ask('nothing', {})).error?.message).toContain('nothing');
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
