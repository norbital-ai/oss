// Atomically bumps OSS product packages (and any named shared packages + their transitive workspace
// dependents), updates fuselage/toolchain.json, and refreshes oss/bun.lock so `bun pm pack` never
// resolves stale workspace versions or produces a half-published set.
// Usage: bun run bump <product-semver> [--shared=host-api,ui] [--shared=providers:0.0.2]
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const PRODUCT_DIRS = ['fuselage', 'fuselage-cli', 'fuselage-server'] as const;
const SHARED_DIRS = new Set(['app-shell', 'host-api', 'providers', 'store', 'ui']);

const PackageManifest = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const version = args.find((a) => !a.startsWith('-'));
if (version === undefined || !SEMVER.test(version)) {
	console.error('Usage: bun run bump <semver> [--shared=pkg[:semver],...]');
	process.exit(1);
}

const requested = new Map<string, string>();
for (const dir of PRODUCT_DIRS) requested.set(dir, version);
for (const arg of args.filter((a) => a.startsWith('--shared='))) {
	for (const entry of arg
		.slice('--shared='.length)
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean)) {
		const [dir, explicit] = entry.split(':');
		if (dir === undefined || !SHARED_DIRS.has(dir)) {
			console.error(
				`Unknown shared package "${dir}". Expected one of: ${[...SHARED_DIRS].join(', ')}`
			);
			process.exit(1);
		}
		const target = explicit ?? version;
		if (!SEMVER.test(target)) {
			console.error(`Invalid semver "${target}" for ${dir}`);
			process.exit(1);
		}
		requested.set(dir, target);
	}
}

const nextPatch = (v: string) => {
	const [maj, min, patch] = v.split('.').map((n) => Number.parseInt(n, 10));
	if (
		maj === undefined ||
		min === undefined ||
		patch === undefined ||
		Number.isNaN(maj) ||
		Number.isNaN(min) ||
		Number.isNaN(patch)
	)
		throw new Error(`Cannot patch-bump "${v}"`);
	return `${maj}.${min}.${patch + 1}`;
};

// Build workspace reverse-dependency map so bumping a shared package automatically bumps any
// shared package that depends on it (whose packed tarball bytes change when workspace:* resolves).
const manifests = new Map<string, { name: string; version: string; deps: string[] }>();
for (const dir of readdirSync(path.join(root, 'packages'))) {
	const file = path.join(root, 'packages', dir, 'package.json');
	if (!existsSync(file)) continue;
	const pkg = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest))(
		readFileSync(file, 'utf8')
	);
	const deps = Object.entries({ ...pkg.dependencies, ...pkg.peerDependencies })
		.filter(([k, v]) => k.startsWith('@norbital-ai/') && v.startsWith('workspace:'))
		.map(([k]) => k);
	manifests.set(dir, { name: pkg.name, version: pkg.version, deps });
}

const queue = [...requested.keys()];
while (queue.length > 0) {
	const movedDir = queue.shift();
	if (movedDir === undefined) continue;
	const moved = manifests.get(movedDir);
	if (moved === undefined) continue;
	for (const [depDir, info] of manifests) {
		if (!info.deps.includes(moved.name)) continue;
		if (!requested.has(depDir)) {
			const bumped = SHARED_DIRS.has(depDir) ? nextPatch(info.version) : version;
			requested.set(depDir, bumped);
			queue.push(depDir);
		}
	}
}

const setVersion = (file: string, next: string) => {
	const raw = readFileSync(file, 'utf8');
	const updated = raw.replace(/("version":\s*")[^"]+(")/, `$1${next}$2`);
	if (updated === raw) throw new Error(`Could not update version in ${file}`);
	writeFileSync(file, updated);
};

setVersion(path.join(root, 'package.json'), version);
for (const [dir, next] of requested) {
	setVersion(path.join(root, 'packages', dir, 'package.json'), next);
}

const uiVersion = requested.get('ui') ?? manifests.get('ui')?.version;
if (uiVersion !== undefined) {
	const tc = path.join(root, 'packages', 'fuselage', 'toolchain.json');
	const raw = readFileSync(tc, 'utf8');
	const next = raw.replace(/("@norbital-ai\/ui":\s*")[^"]+(")/, `$1${uiVersion}$2`);
	if (next !== raw) writeFileSync(tc, next);
}

// Keep oss/bun.lock workspace versions strictly synchronized with package.json.
execFileSync('bun', ['install', '--lockfile-only', '--ignore-scripts'], {
	cwd: root,
	stdio: 'inherit'
});
const summary = [...requested.entries()].map(([dir, v]) => `${dir}@${v}`).join(', ');
console.log(`Bumped ${summary} and refreshed oss/bun.lock.`);
