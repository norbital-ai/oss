// All ffmpeg may open of a file somebody sent. ffmpeg otherwise picks among some 500 decoders by the file's own word and
// decodes a picture merely to describe it, and Ubuntu's build carries many decoders nothing here needs.
type Opens = { readonly containers: readonly string[]; readonly codecs: readonly string[] };

/** The containers and sounds recorders, phones and meetings write. A picture is never decoded. */
export const HEARD: Opens = {
	containers: ['mov', 'matroska', 'webm', 'ogg', 'wav', 'mp3', 'aac', 'flac', 'amr', 'aiff', 'caf'],
	codecs: [
		...[
			'aac',
			'mp3float',
			'mp2float',
			'opus',
			'libopus',
			'vorbis',
			'flac',
			'alac',
			'amrnb',
			'amrwb',
			'ac3'
		],
		...[
			'pcm_u8',
			'pcm_s16le',
			'pcm_s24le',
			'pcm_s32le',
			'pcm_f32le',
			'pcm_s16be',
			'pcm_s24be',
			'pcm_s32be'
		],
		...['pcm_alaw', 'pcm_mulaw', 'adpcm_ima_wav', 'adpcm_ms']
	]
};
/** Those, and the pictures and video cameras, phones, screens and the web write. */
export const SEEN: Opens = {
	containers: [
		...HEARD.containers,
		...['avi', 'mpegts', 'mpeg', 'gif', 'apng'],
		...['jpeg_pipe', 'png_pipe', 'webp_pipe', 'bmp_pipe', 'tiff_pipe']
	],
	codecs: [
		...HEARD.codecs,
		...['h264', 'hevc', 'vp8', 'vp9', 'libdav1d', 'mpeg4', 'mpeg2video', 'h263', 'prores'],
		...['mjpeg', 'png', 'apng', 'gif', 'webp', 'bmp', 'tiff']
	]
};
/** The options that hold the next `-i` to them. */
export const opens = ({ containers, codecs }: Opens): readonly string[] => [
	...['-protocol_whitelist', 'file'],
	...['-format_whitelist', containers.join(',')],
	...['-codec_whitelist', codecs.join(',')]
];
