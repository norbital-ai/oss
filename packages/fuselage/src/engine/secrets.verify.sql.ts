// Statement cases of `secrets.sql.ts`, described against the reference schema.
import type { EngineManifest } from './manifest.ts';
import { clearSecretSql, saveSecretSql, sealedKeysSql, sealedSql } from './secrets.sql.ts';

export const cases = (_m: EngineManifest) => [
	{ name: 'sealed values', statement: sealedSql('secret:workspace:') },
	{ name: 'secrets set', statement: sealedKeysSql('secret:workspace:') },
	{ name: 'a secret saved', statement: saveSecretSql('secret:workspace:token', 'sealed') },
	{ name: 'a secret cleared', statement: clearSecretSql('secret:workspace:token') }
];
