// Pure zero-runtime-dep remote version ordering kernel (`version.ts` and `version.verify.tla.ts`).
const NUMBER = '^-?[0-9]+([.][0-9]+)?$';
const INSTANT = '^[0-9]{4}-[0-9]{2}-[0-9]{2}';
const numberRe = new RegExp(NUMBER);
const instantRe = new RegExp(INSTANT);

/** Exact arbitrary-precision decimal string comparison (returns -1, 0, or 1). */
const compareDecimals = (a: string, b: string): -1 | 0 | 1 => {
	const parse = (s: string) => {
		const neg = s.startsWith('-');
		const body = neg ? s.slice(1) : s;
		const dot = body.indexOf('.');
		const intPart = (dot < 0 ? body : body.slice(0, dot)).replace(/^0+(?=\d)/, '');
		const fracPart = dot < 0 ? '' : body.slice(dot + 1).replace(/0+$/, '');
		const isZero = intPart === '0' && fracPart === '';
		return { neg: isZero ? false : neg, intPart, fracPart };
	};
	const pa = parse(a);
	const pb = parse(b);
	if (pa.neg !== pb.neg) return pa.neg ? -1 : 1;
	const sign: 1 | -1 = pa.neg ? -1 : 1;
	if (pa.intPart.length !== pb.intPart.length) {
		return pa.intPart.length > pb.intPart.length ? sign : sign === 1 ? -1 : 1;
	}
	if (pa.intPart !== pb.intPart) {
		return pa.intPart > pb.intPart ? sign : sign === 1 ? -1 : 1;
	}
	if (pa.fracPart !== pb.fracPart) {
		return pa.fracPart > pb.fracPart ? sign : sign === 1 ? -1 : 1;
	}
	return 0;
};

/** Numeric and ISO versions compare by value; other changed tokens have no ordering. */
export const remoteVersionNewer = (a: string, b: string): boolean => {
	if (a === b) return false;
	if (numberRe.test(a) && numberRe.test(b)) return compareDecimals(a, b) > 0;
	const [x, y] = [Date.parse(a), Date.parse(b)];
	return instantRe.test(a) && instantRe.test(b) && Number.isFinite(x) && Number.isFinite(y)
		? x > y
		: true;
};
