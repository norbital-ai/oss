// Exhaustive formal verification of colocated convert-service kernel specifications (`src/**/*.verify.tla.ts`).
import { describe, expect, it } from '@effect/vitest';
import { describePlatformTlaSpecs } from '../../../packages/fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Convert service',
	testFileUrl: import.meta.url,
	minSpecs: 2,
	suite: { describe, expect, it }
});
