// The files a call makes for the person: a document written in markdown, and a download from the web.
import { CONVERT_MIME } from '@norbital-ai/host-api';
import { type Consent, internal } from './consent.ts';
import { documentTool, downloadTool } from './definitions.ts';
import { recordFile, storeFile } from './files.ts';
import { err, ok } from './helpers.ts';
import type { AddTool, ToolContext } from './types.ts';

export function bindNewFiles(x: ToolContext, add: AddTool, consent: Consent): void {
	const { convert, files } = x.engine;
	if (x.mode !== 'agent' || files === undefined) return;
	if (convert !== undefined && convert.targets.length > 0)
		add(documentTool, function* (i) {
			if (!convert.targets.includes(i.to))
				return err(
					`This host converts to ${convert.targets.join(', ')}; choose one of those targets.`
				);
			if (i.markdown.trim() === '') return err('Write the document out in markdown.');
			const bytes = yield* convert.convert({ markdown: i.markdown }, i.to, {
				...(i.page === undefined ? {} : { page: i.page }),
				...(i.landscape === undefined ? {} : { landscape: i.landscape })
			});
			return ok({
				files: [yield* storeFile(x, files, { name: i.name, mime: CONVERT_MIME[i.to], bytes })]
			});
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
