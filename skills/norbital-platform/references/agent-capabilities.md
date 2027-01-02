# Agent authority

- The live catalogue says which operations this actor holds. They can differ by host, role and conversation. A skill describes a procedure and grants nothing.
- In the app Norbius works with the signed-in member's access, and a write waits for the member's confirmation. An envoy works with its own policies and its channel's context. An automation and its system agents work with the automation's grants.
- A plan changes nothing. A write held for approval is pending, not committed: report the two apart.
- Changes that depend on one another go in one atomic write, in dependency order. Independent decisions stay separate.
