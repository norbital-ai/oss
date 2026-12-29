import { Result } from 'effect';

const basename = (name: string, fallback: string) => {
	const value = name.replaceAll('\\', '/').split('/').at(-1) ?? '';
	return value === '' || value === '.' || value === '..' ? fallback : value;
};

/** Options for `download_blob`. */
export type DownloadBlobOptions = {
	/** Filename suggested to the browser for the saved file. */
	readonly name: string;
	/** Optional MIME type for the downloaded blob (defaults to `data.type` for a `Blob` or `'application/octet-stream'`). */
	readonly mime?: string;
};

const toBlobPart = (data: Uint8Array | BlobPart): BlobPart =>
	data instanceof Uint8Array
		? data.buffer instanceof ArrayBuffer
			? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
			: new Uint8Array(data)
		: data;

/**
 * Triggers a browser file download for binary bytes or any `BlobPart`, creating a temporary object URL
 * and revoking it cleanly after the anchor click.
 */
export function download_blob(data: Uint8Array | BlobPart, options: DownloadBlobOptions): void {
	const type =
		options.mime ??
		(data instanceof Blob && data.type !== '' ? data.type : 'application/octet-stream');
	const blob =
		data instanceof Blob && options.mime === undefined
			? data
			: new Blob([toBlobPart(data)], { type });
	const href = URL.createObjectURL(blob);
	const link = Object.assign(document.createElement('a'), {
		href,
		download: basename(options.name, 'download')
	});
	document.body.append(link);
	const clicked = Result.try(() => link.click());
	link.remove();
	setTimeout(() => URL.revokeObjectURL(href), 1000);
	Result.getOrThrow(clicked);
}

/** Downloads one text file. */
export function download_text_file(file: { name: string; content: string }): void {
	download_blob(file.content, {
		name: basename(file.name, 'document.txt'),
		mime: file.name.endsWith('.csv') ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8'
	});
}
