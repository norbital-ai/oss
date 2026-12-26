// The files a call makes for the person: a document written in markdown or printed from an Office file, and a download
// from the web.
import { CONVERT_MIME } from '@norbital-ai/host-api';
import { madeDocument } from '../../facilities.ts';
import { type Consent, internal } from './consent.ts';
import { convertTool, downloadTool } from './definitions.ts';
import { canRead, recordFile, storeFile } from './files.ts';
import { err, ok } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindNewFiles(x: ToolContext, add: AddTool, consent: Consent): void {
	const { convert, files } = x.engine;
	if (x.mode !== 'agent' || files === undefined) return;
	if (convert !== undefined && convert.targets.length > 0)
		add(convertTool, function* ({ source, ...request }) {
			for (const { id } of [...('file' in source ? [source.file] : []), ...(request.reference === undefined ? [] : [request.reference])])
				if (!(yield* canRead(x, id))) return err(`No file you can read has the id ${id}.`);
			const bytes = yield* madeDocument({ db: x.engine.db, files, convert })(source, request);
			return ok(yield* storeFile(x, files, { name: request.name, mime: CONVERT_MIME[request.to], bytes }));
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
