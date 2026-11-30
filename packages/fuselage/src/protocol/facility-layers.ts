// The facilities' Promise ABI adapters as engine services: every host (HOST_API, the test engine) composes the same.
import { Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { audit_from_abi } from '../engine/audit.ts';
import { Ai, Files, Http, Keys, Logs, Transport } from '../engine/ports.ts';
import { type Facilities, is_off, off } from '@norbital-ai/host-api';
import { Turnstile } from '../shell/host.ts';

/** The facilities' engine services, each member across its Promise ABI adapter. */
export const facility_layers = (f: Facilities) =>
	Layer.mergeAll(
		audit_from_abi(f.logs.audit).pipe(Layer.provide(SecureRandom.layerWebCrypto)),
		Logs.fromAbi(f.logs.runtime),
		Files.fromAbi(f.storage.files),
		Ai.fromAbi(f.intelligence),
		Keys.fromAbi(f.keys),
		Http.fromAbi(is_off(f.ports.outbound) ? off : f.ports.outbound.http),
		Turnstile.fromAbi(f.transactional.challenge),
		Transport.fromAbi({
			Mail: f.transactional.mail,
			Sms: f.transactional.sms,
			Push: is_off(f.transactional.push) ? off : f.transactional.push(f.storage.database)
		})
	);
