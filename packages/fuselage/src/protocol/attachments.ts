// The panel, upload handler and reader agree on media types. A file the panel can store need not have a converter.
const OOXML = 'application/vnd.openxmlformats-officedocument.';
const books = {
	xls: 'application/vnd.ms-excel',
	xlsx: OOXML + 'spreadsheetml.sheet',
	ods: 'application/vnd.oasis.opendocument.spreadsheet'
};
const archives = {
	zip: 'application/zip',
	tar: 'application/x-tar',
	tgz: 'application/gzip',
	gz: 'application/gzip'
};
const documents = {
	...books,
	...archives,
	pdf: 'application/pdf',
	docx: OOXML + 'wordprocessingml.document',
	pptx: OOXML + 'presentationml.presentation',
	doc: 'application/msword',
	ppt: 'application/vnd.ms-powerpoint',
	odt: 'application/vnd.oasis.opendocument.text',
	odp: 'application/vnd.oasis.opendocument.presentation',
	rtf: 'application/rtf',
	html: 'text/html',
	htm: 'text/html',
	csv: 'text/csv',
	tsv: 'text/tab-separated-values',
	json: 'application/json'
};
const models = { glb: 'model/gltf-binary', gltf: 'model/gltf+json' };
const types = new Map(
	Object.entries({
		...documents,
		...models,
		heic: 'image/heic',
		heif: 'image/heif',
		mp3: 'audio/mpeg',
		m4a: 'audio/mp4',
		wav: 'audio/wav',
		ogg: 'audio/ogg',
		mp4: 'video/mp4',
		mov: 'video/quicktime',
		webm: 'video/webm',
		xml: 'application/xml',
		txt: 'text/plain',
		md: 'text/markdown',
		log: 'text/plain',
		yaml: 'text/plain',
		yml: 'text/plain'
	})
);

/** A drawing written as text: a browser shows it as a picture, and Norbius reads and writes it as text. */
export const SVG = 'image/svg+xml';

/** Keep a supplied type. An untyped file uses the final extension, including an archive member's own name. */
export const attachmentMime = (mime: string, name: string): string => {
	if (mime !== '' && mime !== 'application/octet-stream') return mime;
	const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1];
	return ext === undefined ? mime : (types.get(ext.toLowerCase()) ?? mime);
};
/** Native mobile pickers use types and desktop browsers may need explicit extensions. */
export const attachmentAccept = [
	'image/*',
	'audio/*',
	'video/*',
	'text/*',
	'application/pdf',
	'application/json',
	'application/xml',
	...Object.values(models),
	...Array.from(types.keys(), (ext) => '.' + ext)
].join(',');
export const acceptsAttachment = (mime: string) =>
	/^(image|text|audio|video|application)\/[\w.+-]+$/.test(mime) ||
	mime === models.glb ||
	mime === models.gltf;

const archiveTypes = new Set([
	...Object.values(archives),
	'application/x-zip-compressed',
	'application/x-gzip',
	'application/x-gtar',
	'application/x-compressed-tar'
]);
const workbookTypes = new Set(Object.values(books));
export const convertedTypes: ReadonlySet<string> = new Set([
	...Object.values(documents),
	...archiveTypes,
	'text/rtf'
]);
export const isArchive = (mime: string, name: string) =>
	archiveTypes.has(mime) || archiveTypes.has(attachmentMime('', name));
export const isWorkbook = (mime: string, name: string) =>
	workbookTypes.has(mime) || workbookTypes.has(attachmentMime('', name));
