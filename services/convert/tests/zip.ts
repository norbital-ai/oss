import { crc32, deflateRawSync } from 'node:zlib';

/** A zip of `files`, deflated or stored. */
export const zip = (files: Record<string, Uint8Array>, method: 0 | 8 = 8) => {
	const u16 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255]);
	const u32 = (n: number) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(n >>> 0);
		return b;
	};
	const locals: Buffer[] = [],
		central: Buffer[] = [];
	let at = 0;
	for (const [path, bytes] of Object.entries(files)) {
		const name = Buffer.from(path),
			packed = method === 0 ? bytes : deflateRawSync(bytes),
			crc = crc32(bytes);
		const common = [
			u16(method),
			u16(0),
			u16(0),
			u32(crc),
			u32(packed.length),
			u32(bytes.length),
			u16(name.length),
			u16(0)
		];
		const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0x800), ...common, name, packed]);
		central.push(
			Buffer.concat([
				u32(0x02014b50),
				u16(20),
				u16(20),
				u16(0x800),
				...common,
				u16(0),
				u16(0),
				u16(0),
				u32(0),
				u32(at),
				name
			])
		);
		locals.push(local);
		at += local.length;
	}
	const directory = Buffer.concat(central);
	const n = Object.keys(files).length;
	return new Uint8Array(
		Buffer.concat([
			...locals,
			directory,
			u32(0x06054b50),
			u16(0),
			u16(0),
			u16(n),
			u16(n),
			u32(directory.length),
			u32(at),
			u16(0)
		])
	);
};
