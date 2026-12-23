// The files a call makes for the person: a document written in markdown or printed from an Office file, and a download
// from the web.
import { CONVERT_MIME, FacilityFailure, Port } from '@norbital-ai/host-api';
import { Effect } from 'effect';
import { RUN_JS } from '../run-js.ts';
import { type Consent, internal } from './consent.ts';
import { convertTool, downloadTool } from './definitions.ts';
import { canRead, recordFile, sourceFile, storeFile } from './files.ts';
import { err, ok } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

/** A stored Office file printed to PDF as its own program lays it out. */
const printed = Effect.fnUntraced(function* (x: ToolContext, id: string) {
	const file = yield* sourceFile(x, id),
		transform = x.engine.convert?.transform;
	if (transform === undefined)
		return yield* FacilityFailure.invalid('This host converts no stored files: give markdown.');
	if (file === undefined || !(yield* canRead(x, id)))
		return yield* FacilityFailure.invalid('No file you can read has this id.');
	const { name, mime, sha256, key } = file;
	const { files } = yield* transform([{ name, mime, sha256, key }], { to: 'pdf' }).pipe(
		Port.call('convert.transform', RUN_JS.wallMs)
	);
	const [pdf] = files;
	return pdf === undefined ? yield* FacilityFailure.invalid(`${name} printed to nothing.`) : pdf;
});

export function bindNewFiles(x: ToolContext, add: AddTool, consent: Consent): void {
	const { convert, files } = x.engine;
	if (x.mode !== 'agent' || files === undefined) return;
	if (convert !== undefined && convert.targets.length > 0)
		add(convertTool, function* (i) {
			if (!convert.targets.includes(i.to))
				return err(
					`This host converts to ${convert.targets.join(', ')}; choose one of those targets.`
				);
			if (i.id !== undefined && i.markdown !== undefined)
				return err('Give markdown or id, not both.');
			if (i.id !== undefined && i.to !== 'pdf')
				return err(
					'A stored file converts to pdf. For another format read it, and give its content as markdown.'
				);
			const mime = CONVERT_MIME[i.to];
			if (i.id !== undefined) {
				const { name, bytes } = yield* printed(x, i.id);
				return ok({ files: [yield* storeFile(x, files, { name: i.name ?? name, mime, bytes })] });
			}
			if (!i.markdown?.trim())
				return err('Write the document out in markdown, or give the id of a stored Office file.');
			if (!i.name?.trim()) return err('Give the document a name.');
			const bytes = yield* convert.convert({ markdown: i.markdown }, i.to, {
				...(i.page === undefined ? {} : { page: i.page }),
				...(i.landscape === undefined ? {} : { landscape: i.landscape })
			});
			return ok({ files: [yield* storeFile(x, files, { name: i.name, mime, bytes })] });
		});
	const hostDownloads = x.host_tools.some((tool) => tool.behavior.downloads === true);
	if (x.inApp && internal(x.authority) && !hostDownloads)
		add(downloadTool, function* (i) {
			const held = consent.hold(downloadTool.name, i, 'download from the web');
			if (held !== undefined) return held;
			const file = yield* files.download(i.url);
			return ok({
				saved: file.name,
				mime: file.mime,
				bytes: file.bytes,
				file: yield* recordFile(x, file)
			});
		});
}
