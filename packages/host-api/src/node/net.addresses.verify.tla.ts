// Direct-import formal verification of production `net.kernel.ts`: which addresses are public, which are loopback and how
// an address is read. The tables are written from the address rules (the IANA special-purpose registries, RFC 4291's text
// forms), not from the kernel's answers. A refused range stands with its first and last address, and the addresses next
// to it stand among the allowed ones, so a range drawn too narrow or too wide fails.
import {
	isLoopbackIp,
	isPublicWebAddress,
	parseIpAddress,
	unwrapIpv4Mapped,
	type Ipv6Groups,
	type ParsedIp
} from './net.kernel.ts';

type Range =
	| 'this_network'
	| 'loopback'
	| 'private'
	| 'carrier_shared'
	| 'link_local'
	| 'metadata'
	| 'protocol_and_documentation'
	| 'benchmark'
	| 'multicast_reserved_broadcast'
	| 'ipv4_inside_ipv6'
	| 'unique_local'
	| 'outside_global_unicast'
	| 'not_an_address';

const REFUSED: Readonly<Record<Range, readonly string[]>> = {
	this_network: ['0.0.0.0', '0.0.0.1', '0.255.255.255', '::', '0:0:0:0:0:0:0:0'],
	loopback: ['127.0.0.0', '127.0.0.1', '127.255.255.255', '::1', '0:0:0:0:0:0:0:1'],
	private: [
		'10.0.0.0',
		'10.255.255.255',
		'172.16.0.0',
		'172.31.255.255',
		'192.168.0.0',
		'192.168.255.255'
	],
	carrier_shared: ['100.64.0.0', '100.127.255.255'],
	link_local: [
		'169.254.0.0',
		'169.254.255.255',
		'fe80::',
		'fe80::1',
		'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff'
	],
	// where clouds answer with a machine's credentials
	metadata: [
		'169.254.169.254',
		'169.254.170.2',
		'100.100.100.200',
		'192.0.0.192',
		'fd00:ec2::254',
		'fd20:ce::254',
		'::ffff:169.254.169.254',
		'::ffff:a9fe:a9fe'
	],
	protocol_and_documentation: [
		'192.0.0.0',
		'192.0.0.255',
		'192.0.2.0',
		'192.0.2.255',
		'198.51.100.0',
		'198.51.100.255',
		'203.0.113.0',
		'203.0.113.255',
		'2001:db8::',
		'2001:0DB8::1',
		'2001:db8:1::1',
		'2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
		'3fff::',
		'3fff::1',
		'3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'
	],
	benchmark: [
		'198.18.0.0',
		'198.19.255.255',
		'2001:2::',
		'2001:2::1',
		'2001:2:0:ffff:ffff:ffff:ffff:ffff'
	],
	multicast_reserved_broadcast: [
		'224.0.0.0',
		'239.255.255.255',
		'240.0.0.0',
		'255.255.255.254',
		'255.255.255.255',
		'ff00::',
		'ff02::1',
		'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'
	],
	// mapped, compatible, translated (NAT64), 6to4 and Teredo: each can carry a private IPv4 address past a check
	ipv4_inside_ipv6: [
		'::ffff:127.0.0.1',
		'::FFFF:7F00:1',
		'0:0:0:0:0:ffff:10.0.0.1',
		'::ffff:0:0',
		'::ffff:8.8.8.8',
		'::ffff:255.255.255.255',
		'::127.0.0.1',
		'::7f00:1',
		'64:ff9b::10.0.0.1',
		'64:ff9b::7f00:1',
		'64:ff9b:1::1',
		'2002::',
		'2002:7f00:1::',
		'2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
		'2001::',
		'2001::1',
		'2001:0:ffff:ffff:ffff:ffff:ffff:ffff'
	],
	unique_local: ['fc00::', 'fc00::1', 'fd00::1', 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'],
	// global unicast is 2000::/3 alone
	outside_global_unicast: [
		'100::1',
		'1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
		'4000::',
		'5f00::1',
		'8000::1',
		'fec0::1'
	],
	not_an_address: [
		'',
		'localhost',
		'example.com',
		// forms some resolvers read as 127.0.0.1 or as octal
		'127.1',
		'2130706433',
		'0x7f000001',
		'0x7f.0.0.1',
		'0177.0.0.1',
		'08.8.8.8',
		'8.8.8',
		'8.8.8.',
		'.8.8.8',
		'8.8.8.8.8',
		'256.8.8.8',
		'8.8.8.256',
		'8.8.8.1000',
		'8.8.8.-8',
		'8.8.8.8 ',
		'8.8.8.8:443',
		'2606:4700:4700:0:0:0:1111',
		'2606:4700:4700:0:0:0:0:0:1111',
		'2606:4700:4700::0:0:0:0:1111',
		'2606::4700::1111',
		'2606:4700:::1111',
		':2606:4700::1111',
		'2606:4700::1111:',
		'2606:47000::1111',
		'2606:470g::1111',
		'2606:4700::1.1.1.256',
		'2606:4700::1.1.1',
		'2606:1.1.1.1::1111',
		'2606:4700:1.1.1.1:0:0:0:1111',
		'[2606:4700:4700::1111]',
		'2606:4700:4700::1111%en0',
		' 2606:4700:4700::1111'
	]
};

const ALLOWED: Readonly<Record<'ipv4' | 'beside_ipv4_ranges' | 'ipv6', readonly string[]>> = {
	ipv4: ['1.1.1.1', '8.8.8.8', '9.9.9.9', '100.0.0.1', '172.0.0.1', '192.0.66.1', '198.0.0.1'],
	beside_ipv4_ranges: [
		'1.0.0.0',
		'9.255.255.255',
		'11.0.0.0',
		'100.63.255.255',
		'100.128.0.0',
		'126.255.255.255',
		'128.0.0.0',
		'169.253.255.255',
		'169.255.0.0',
		'172.15.255.255',
		'172.32.0.0',
		'191.255.255.255',
		'192.0.1.0',
		'192.0.1.255',
		'192.0.3.0',
		'192.167.255.255',
		'192.169.0.0',
		'198.17.255.255',
		'198.20.0.0',
		'198.51.99.255',
		'198.51.101.0',
		'203.0.112.255',
		'203.0.114.0',
		'223.255.255.255'
	],
	ipv6: [
		'2606:4700:4700::1111',
		'2606:4700:4700:0:0:0:0:1111',
		'2606:4700:4700::ABCD',
		'2606:4700::1.1.1.1',
		'2606:4700:4700:1:2:3:4::',
		// an odd first group, and the groups beside Teredo, benchmarking, documentation and 6to4
		'2001:4860:4860::8888',
		'2001:1:ffff:ffff:ffff:ffff:ffff:ffff',
		'2001:2:1::',
		'2001:3::',
		'2001:db7:ffff:ffff:ffff:ffff:ffff:ffff',
		'2001:db9::',
		'2003::1',
		'2602:db8::1',
		'2602:0:1::1',
		'2602:2::1',
		'3ffe::1',
		'3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
		'3fff:1000::',
		// the two ends of global unicast
		'2000::1',
		'3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
		// `ffff` before the last 32 bits maps an IPv4 address only after five groups of zero
		'2606::ffff:10.0.0.1',
		'2606:4700:0:0:0:ffff:7f00:1'
	]
};

const LOOPBACK: readonly string[] = [
	'127.0.0.0',
	'127.0.0.1',
	'127.8.8.8',
	'127.255.255.255',
	'::1',
	'0:0:0:0:0:0:0:1',
	'0000:0000:0000:0000:0000:0000:0000:0001',
	'::0.0.0.1'
];
const NOT_LOOPBACK: readonly string[] = [
	'126.255.255.255',
	'128.0.0.0',
	'10.0.0.1',
	'0.0.0.0',
	'1.1.1.1',
	'::',
	'::2',
	// one more bit than `::1`, in each other group
	'1::1',
	'0:1::1',
	'0:0:1::1',
	'0:0:0:1::1',
	'0:0:0:0:1:0:0:1',
	'0:0:0:0:0:1:0:1',
	'::1:1',
	'2001:db8::1',
	'::ffff:127.0.0.1',
	'localhost',
	''
];

const READ_IPV4: readonly (readonly [address: string, value: number])[] = [
	['0.0.0.0', 0],
	['1.2.3.4', 0x01020304],
	['127.0.0.1', 0x7f000001],
	['255.255.255.255', 0xffffffff]
];
const READ_IPV6: readonly (readonly [
	address: string,
	groups: Ipv6Groups,
	mapped: number | undefined
])[] = [
	['::', [0, 0, 0, 0, 0, 0, 0, 0], undefined],
	['1:2:3:4:5:6:7:8', [1, 2, 3, 4, 5, 6, 7, 8], undefined],
	['1:2:3:4:5:6:7::', [1, 2, 3, 4, 5, 6, 7, 0], undefined],
	['::2:3:4:5:6:7:8', [0, 2, 3, 4, 5, 6, 7, 8], undefined],
	['1:2::7:8', [1, 2, 0, 0, 0, 0, 7, 8], undefined],
	['ABCD:ef01::', [0xabcd, 0xef01, 0, 0, 0, 0, 0, 0], undefined],
	['1:2:3:4:5:6:1.2.3.4', [1, 2, 3, 4, 5, 6, 0x0102, 0x0304], undefined],
	['::ffff:1.2.3.4', [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304], 0x01020304],
	['::ffff:255.255.255.255', [0, 0, 0, 0, 0, 0xffff, 0xffff, 0xffff], 0xffffffff],
	['::ffff:0:0', [0, 0, 0, 0, 0, 0xffff, 0, 0], 0]
];
const NOT_MAPPED: readonly Ipv6Groups[] = [
	[1, 0, 0, 0, 0, 0xffff, 0x7f00, 1],
	[0, 1, 0, 0, 0, 0xffff, 0x7f00, 1],
	[0, 0, 1, 0, 0, 0xffff, 0x7f00, 1],
	[0, 0, 0, 1, 0, 0xffff, 0x7f00, 1],
	[0, 0, 0, 0, 1, 0xffff, 0x7f00, 1],
	[0, 0, 0, 0, 0, 0xfffe, 0x7f00, 1],
	[0, 0, 0, 0, 0, 0, 0x7f00, 1]
];

/** What a host named as its own addresses, and what that closes and leaves open. */
type Platform = 'none' | 'ipv4' | 'ipv6' | 'both' | 'mapped';
const PLATFORM: Readonly<
	Record<
		Platform,
		Readonly<{ own: readonly string[]; closed: readonly string[]; open: readonly string[] }>
	>
> = {
	none: { own: [], closed: [], open: ['9.9.9.9', '2620:fe::fe'] },
	ipv4: {
		own: ['9.9.9.9'],
		closed: ['9.9.9.9', '::ffff:9.9.9.9'],
		open: ['9.9.9.8', '9.9.9.10', '8.9.9.9', '2620:fe::fe']
	},
	ipv6: {
		own: ['2620:fe::fe', '2620:1:2:3:4:5:6:7'],
		closed: ['2620:fe::fe', '2620:00FE:0:0:0:0:0:FE', '2620:1:2:3:4:5:6:7'],
		// the address with one group changed, for each group
		open: [
			'2621:fe::fe',
			'2620:ff::fe',
			'2620:fe:1::fe',
			'2620:fe:0:1::fe',
			'2620:fe:0:0:1::fe',
			'2620:fe::1:0:fe',
			'2620:fe::1:fe',
			'2620:fe::ff',
			'2620:1:2:3:4:5:7:6',
			'9.9.9.9',
			'1.1.1.1'
		]
	},
	both: {
		own: ['9.9.9.9', '2620:fe::fe'],
		closed: ['9.9.9.9', '2620:fe::fe'],
		open: ['9.9.9.10', '2620:fe::ff']
	},
	mapped: {
		own: ['::ffff:9.9.9.9'],
		closed: ['9.9.9.9', '::ffff:9.9.9.9'],
		open: ['9.9.9.10', '2620:fe::fe']
	}
};

let range: Range = 'this_network';
let platform: Platform = 'none';

const sameGroups = (a: Ipv6Groups, b: Ipv6Groups): boolean =>
	a.length === b.length && a.every((group, at) => group === b[at]);

/** The platform's own addresses as `refuse_platform_addresses` reads them; an unreadable one leaves the list short. */
const ownAddresses = (): readonly ParsedIp[] =>
	PLATFORM[platform].own.flatMap((address) => {
		const parsed = parseIpAddress(address);
		return parsed === undefined ? [] : [parsed];
	});

export const lookInto = (next: Range) => {
	range = next;
};

export const runOn = (next: Platform) => {
	platform = next;
};

/** No address of a private, local, reserved or translated range is public, nor is text that is not an address. */
export const everyAddressOfTheRangeIsRefused = () =>
	REFUSED[range].every((address) => !isPublicWebAddress(address));

/** Public addresses are reachable, up to the very edge of each refused range. */
export const everyPublicAddressIsAllowed = () =>
	platform !== 'none' ||
	range !== 'this_network' ||
	(ALLOWED.ipv4.every((address) => isPublicWebAddress(address)) &&
		ALLOWED.beside_ipv4_ranges.every((address) => isPublicWebAddress(address)) &&
		ALLOWED.ipv6.every((address) => isPublicWebAddress(address)));

/** The platform's own addresses are closed in every spelling, and nothing beside them is. */
export const onlyThePlatformsOwnAddressesAreClosed = () => {
	if (range !== 'this_network') return true;
	const own = ownAddresses();
	return (
		own.length === PLATFORM[platform].own.length &&
		PLATFORM[platform].closed.every((address) => !isPublicWebAddress(address, own)) &&
		PLATFORM[platform].open.every((address) => isPublicWebAddress(address, own))
	);
};

/** Loopback is 127.0.0.0/8 and `::1`, and nothing else. */
export const loopbackIsThisMachineAlone = () =>
	range !== 'loopback' ||
	platform !== 'none' ||
	(LOOPBACK.every((address) => isLoopbackIp(address)) &&
		NOT_LOOPBACK.every((address) => !isLoopbackIp(address)));

/** An address is read to its exact value, and what is not an address is not read at all. */
export const addressesAreReadExactly = () => {
	if (range !== 'not_an_address' || platform !== 'none') return true;
	return (
		REFUSED.not_an_address.every((text) => parseIpAddress(text) === undefined) &&
		READ_IPV4.every(([address, value]) => {
			const parsed = parseIpAddress(address);
			return parsed !== undefined && parsed.family === 4 && parsed.ipv4 === value;
		}) &&
		READ_IPV6.every(([address, groups, mapped]) => {
			const parsed = parseIpAddress(address);
			return (
				parsed !== undefined &&
				parsed.family === 6 &&
				sameGroups(parsed.groups, groups) &&
				parsed.mappedIpv4 === mapped
			);
		})
	);
};

/** Only `::ffff:0:0/96` carries a mapped IPv4 address. */
export const onlyMappedAddressesUnwrap = () =>
	range !== 'ipv4_inside_ipv6' ||
	platform !== 'none' ||
	(NOT_MAPPED.every((groups) => unwrapIpv4Mapped(groups) === undefined) &&
		READ_IPV6.every(([, groups, mapped]) => unwrapIpv4Mapped(groups) === mapped));
