// Exhaustive formal verification of colocated fuselage-server kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Fuselage-Server',
	testFileUrl: import.meta.url,
	minSpecs: 4
});
