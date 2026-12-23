// A picture as the model sees it: whole and, where it holds more than a model keeps of one image, in enlarged parts too.
import { pixelSize } from '@norbital-ai/host-api';
import { Effect } from 'effect';
import { image_jpeg, imageCrop } from '../../files/image.ts';
import { Images } from '../../ports.ts';
import { attach, told } from './helpers.ts';
import type { OpenedFile, ToolContext } from './types.ts';

/** About as many pixels as a model keeps of an image, whatever its size: small print and handwriting past them are lost. */
const KEPT_PIXELS = 1_200_000;
/** A phone photo longer than this is halved first: its parts still hold more than a model keeps of them. */
const WORKING_EDGE = 2400;
/** The parts, along the longer side: each overlaps the next, so no line is cut in both. */
const PARTS = [
	[0, 0.37],
	[0.315, 0.685],
	[0.63, 1]
] as const;

type Picture = Pick<OpenedFile, 'mime' | 'bytes'> & { readonly name: string; readonly id: string };

const longest = ({ width, height }: { readonly width: number; readonly height: number }) =>
	Math.max(width, height);

const enlarge = Effect.fnUntraced(function* (picture: Picture, long: number) {
	const whole =
		long > WORKING_EDGE
			? { ...picture, mime: 'image/jpeg', bytes: yield* image_jpeg(picture.bytes, WORKING_EDGE) }
			: picture;
	const { width = 0, height = 0 } = pixelSize(whole.bytes) ?? {};
	const parts = yield* Effect.forEach(
		PARTS,
		([from, to]) =>
			imageCrop(whole.bytes, {
				...(width > height
					? { left: from, right: to, top: 0, bottom: 1 }
					: { left: 0, right: 1, top: from, bottom: to }),
				min_edge: 1024,
				jpeg: true
			}),
		{ concurrency: 'unbounded' }
	);
	return { whole, parts };
});

/** Puts a picture in the turn's view; answers what the model is told of it. */
export const showPicture = Effect.fn('AgentTool.showPicture')(function* (
	x: ToolContext,
	picture: Picture
) {
	const { images } = x.engine,
		size = pixelSize(picture.bytes),
		partOf = (n: number) => `${picture.id}#part-${n}`;
	const inParts = () => x.files.some(({ id }) => id === partOf(1));
	if (inParts()) return told(picture.bytes, 'enlarged');
	if (images === undefined || size === undefined || size.width * size.height <= KEPT_PIXELS)
		return told(picture.bytes, attach(x.files, picture));
	const { whole, parts } = yield* enlarge(picture, longest(size)).pipe(
		Effect.provideService(Images, images),
		// a picture the host cannot decode is shown as it is stored
		Effect.tapError(Effect.logWarning),
		Effect.orElseSucceed(() => ({ whole: picture, parts: [] }))
	);
	const seen = attach(x.files, whole);
	for (const [n, bytes] of parts.entries())
		attach(x.files, {
			mime: 'image/jpeg',
			bytes,
			name: `${picture.name}, part ${n + 1} of ${parts.length} enlarged`,
			id: partOf(n + 1),
			part: true
		});
	return told(picture.bytes, inParts() ? 'enlarged' : seen);
});
