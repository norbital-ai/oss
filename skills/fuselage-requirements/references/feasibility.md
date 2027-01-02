# Feasibility

## Decide

Ask in order. The first yes decides. Between two verdicts pick the lower and say why. Name the construction behind every `native` claim, and report scale that nobody has stated as an open question.

1. Records, states, permissions, approvals: `native`.
2. Deterministic rules and money (eligibility, rates, accruals, statutory calculation): `native`.
3. Scheduled or event-driven work: `native`. Telemetry from outside: `mediated`.
4. Screens, dashboards, public sites, portals, kiosks: `native`.
5. AI judgement (classification, extraction, drafting, research): `native`.
6. Chat with people who have no account: `native`, through a public envoy on a connected channel.
7. Math, graphics and file parsing in the browser (3D, CAD, WASM): `native`, as client code.
8. A system of record outside: `mediated`, through a model sync, a webhook or a request.
9. Moving money, proving legal identity, legally certified output: `mediated` or `certified`. Report each jurisdiction's computation and its certification as separate rows.
10. Anything in the list below: not appropriate.

## Not appropriate

- **Server binaries, daemons, native addons, operating-system access:** client JS or WASM, or an outside service through an integration.
- **A database outside the workspace's own:** a mirror kept by a sync.
- **Hardware** (point of sale, sensors, biometrics, local files): an integration or manual entry. A page's location and camera, and push notices, are native.
- **Apps in an app store:** responsive web, a mobile shell or envoys.
- **Game-scale real-time play:** turn-based or shared-board work.
- **Runtime editors for source, schema or policies:** runtime configuration for supported variation, a source change for a new capability.
- **Taking payments through platform billing, legal identity or e-signature, certified filings:** a provider. Store the attestation, workflow, computation, files and audit trail.
