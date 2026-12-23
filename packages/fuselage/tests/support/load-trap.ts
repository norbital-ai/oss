/// <reference types="node" />
// A worker that loads one module with every source of randomness, time, timers and handles trapped, and posts what
// loading it touched. A worker, so the module graph is evaluated afresh whatever the suite loaded before it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import workers from 'node:worker_threads';

const touched: string[] = [];
const note = (name: string) => {
	const from = (new Error().stack ?? '')
		.split('\n')
		.find((line, i) => i > 2 && !line.includes('node:internal'));
	touched.push(`${name} ${(from ?? '').trim()}`.trim());
};
const trapped =
	<A extends unknown[], R>(name: string, f: (...args: A) => R) =>
	(...args: A): R => {
		note(name);
		return f(...args);
	};

Object.assign(Math, { random: trapped('Math.random', Math.random) });
globalThis.Date = new Proxy(Date, {
	construct(target, args, self) {
		if (args.length === 0) note('new Date');
		return Reflect.construct(target, args, self);
	},
	get: (target, key) => (key === 'now' ? trapped('Date.now', target.now) : Reflect.get(target, key))
});
Object.assign(performance, { now: trapped('performance.now', performance.now.bind(performance)) });
Object.assign(process, {
	hrtime: Object.assign(trapped('process.hrtime', process.hrtime), {
		bigint: trapped('process.hrtime.bigint', process.hrtime.bigint)
	})
});
Object.assign(globalThis, {
	setTimeout: trapped('setTimeout', setTimeout),
	setInterval: trapped('setInterval', setInterval),
	setImmediate: trapped('setImmediate', setImmediate)
});
const web = globalThis.crypto;
Object.assign(web, {
	getRandomValues: trapped('crypto.getRandomValues', web.getRandomValues.bind(web)),
	randomUUID: trapped('crypto.randomUUID', web.randomUUID.bind(web))
});
Object.assign(crypto, {
	randomBytes: trapped('randomBytes', crypto.randomBytes),
	randomFillSync: trapped('randomFillSync', crypto.randomFillSync),
	randomInt: trapped('randomInt', crypto.randomInt),
	randomUUID: trapped('randomUUID', crypto.randomUUID),
	generateKeyPairSync: trapped('generateKeyPairSync', crypto.generateKeyPairSync),
	generateKeySync: trapped('generateKeySync', crypto.generateKeySync)
});
Object.assign(net, {
	createServer: trapped('net.createServer', net.createServer),
	connect: trapped('net.connect', net.connect),
	createConnection: trapped('net.createConnection', net.createConnection)
});
// a file read whole at load holds nothing open; a watch, a stream and a descriptor do
Object.assign(fs, {
	open: trapped('fs.open', fs.open),
	watch: trapped('fs.watch', fs.watch),
	createReadStream: trapped('fs.createReadStream', fs.createReadStream),
	createWriteStream: trapped('fs.createWriteStream', fs.createWriteStream)
});
const { parentPort, workerData } = workers;
Object.assign(workers, {
	Worker: new Proxy(workers.Worker, {
		construct(target, args, self) {
			note('new Worker');
			return Reflect.construct(target, args, self);
		}
	})
});
syncBuiltinESMExports();

await import(String(workerData));
parentPort?.postMessage(touched);
