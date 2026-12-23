---
name: skill-authoring
agent: true
authoring: false
description: Protocol for deciding when to create a personal or workspace skill and how to structure, scope and write it.
---

1. Write a skill only for a repeatable procedure or decision protocol that recurs across turns. Standing workspace rules belong in `+agent.md` / `+agent.external.md`; deterministic writes, transactions and schedules belong in transforms, effects or automations; tunable rules and catalogues live in runtime records. Skills are procedure, never authority or secret storage.
2. Choose the narrowest authorized home. When offered, personal_skill saves one person's private procedure. An administrator's workspace_skills installs a published one for all staff. Version shared instructions in src/agent/skill/<name>/+skill.md. Check existing skills before adding one.
3. Describe inputs, expected outcome, decision points and handoff. Compose the current catalogue. Read live definitions, policies, versions and configuration before reuse. Never freeze a provider list, role, field value, example or routing rule into general guidance.
4. Make frontmatter `description:` a concrete trigger contract (when to load and what procedure it governs), since the catalogue shows only name and description before reading.
5. Keep protocols short, numbered and general: imperative steps, decision criteria, refusals and required verification evidence. Never turn one example into a universal rule or embed customer data, sample records, IDs or code blocks.
6. Split progressively: keep the entry file lean (< 4 KB) and put bulky checklists or lookup tables in `references/<topic>.md`, indexed by when to open each.
7. For private computation, save a .ts default function once. Run by file ID with exact dependency IDs. Keep those IDs, digest, usage and expected result in the procedure. Retrieve versions by name if needed. Never copy a module to rerun it. Private modules have no HTTP or tools. A skill path runs a self-contained command over /in and /out, with only bundled dependencies (≤ 10 MiB, no symlinks). Bound decoded size first.
8. Naming & format: personal skills use kebab-case (`^[a-z0-9][a-z0-9-]{0,62}$`) with `SKILL.md`; workspace skills use `src/agent/skill/<name>/+skill.md` with snake_case (`^[a-z][a-z0-9_]*$`). Both open with `---` frontmatter containing `description:`.
9. Exercise an ordinary case, a changed input and a refused operation. Recheck after dependencies change. Replace superseded steps and remove obsolete skills. A previous success grants no permission.
