import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { store_media, type DownloadSink } from '../src/node/download.ts';

const MiB = 1024 * 1024;

describe('store_media multipart parts', () => {
	it.effect('every part but the last has one length, whatever the chunks arrive as', () =>
		Effect.gen(function* () {
			// a PDF arriving in uneven chunks, as a network stream does: about 18 MiB
			const sizes = [3 * MiB + 7, 2 * MiB + 1, 4 * MiB + 3, MiB, 3 * MiB + 5, 5 * MiB];
			const chunk = (i: number) => {
				const bytes = new Uint8Array(sizes[i] ?? 0).fill(i);
				if (i === 0) bytes.set(new TextEncoder().encode('%PDF-1.7\n'));
				return bytes;
			};
			let index = 0;
			const next = Effect.sync(() => (index < 6 ? chunk(index++) : undefined));
			const parts: number[] = [];
			const sink: DownloadSink<null> = {
				begin: () => Effect.succeed(null),
				part: (_upload, bytes) => Effect.sync(() => void parts.push(bytes.byteLength)),
				complete: () => Effect.succeed('key'),
				abort: () => Effect.void
			};
			yield* store_media('a.pdf', next, sink);
			const total = sizes.reduce((a, b) => a + b, 0);
			expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
			expect(new Set(parts.slice(0, -1)).size).toBe(1);
			expect(parts.at(-1)).toBeLessThanOrEqual(parts[0] ?? 0);
		})
	);
});

describe('store_media data files', () => {
	const once = (bytes: Uint8Array) => {
		let sent = false;
		return Effect.sync(() => {
			if (sent) return undefined;
			sent = true;
			return bytes;
		});
	};
	const sink: DownloadSink<null> = {
		begin: () => Effect.succeed(null),
		part: () => Effect.void,
		complete: () => Effect.succeed('key'),
		abort: () => Effect.void
	};
	const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
	it.effect(
		'keeps a spreadsheet, a zip and a csv as data; refuses unnamed text and an executable',
		() =>
			Effect.gen(function* () {
				const mime = (name: string, bytes: Uint8Array) =>
					store_media(name, once(bytes), sink).pipe(
						Effect.map((file) => file.mime),
						Effect.catch((failure) => Effect.succeed(`refused: ${failure.message}`))
					);
				expect(yield* mime('rates.xlsx', zip)).toBe(
					'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
				);
				expect(yield* mime('bundle.zip', zip)).toBe('application/zip');
				expect(yield* mime('rates.csv', new TextEncoder().encode('item,rate\nA,1\n'))).toBe(
					'text/csv'
				);
				expect(yield* mime('rates', new TextEncoder().encode('item,rate\nA,1\n'))).toMatch(
					/^refused: /
				);
				expect(yield* mime('tool.exe', new Uint8Array([0x4d, 0x5a, 0x90, 0x00]))).toMatch(
					/^refused: The file is neither media/
				);
			})
	);
});
