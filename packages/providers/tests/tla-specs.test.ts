// Exhaustive formal verification of colocated providers kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Providers',
	testFileUrl: import.meta.url,
	minSpecs: 1
});
