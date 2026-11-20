# ARCHITECTURE

The reference for how Routerly is built and changed: service, API, CLI, shared package, data and docs. It gives principles, a method to choose the best solution for any change, including unforeseen ones, and the checks that prove the choice was made. `DESIGN.md` covers the dashboard and is equally binding; neither replaces the other.

## 1. Principles
1. **One concept, one name, one place.** A concept has one name across service, shared types, API, CLI, dashboard and docs, and lives in one module that owns it. Others use it; they do not reimplement it.
2. **Extend before adding; remove what you replace.** A second mechanism for what already exists is a defect. A change that makes something redundant removes it, with its data and docs, in the same change.
3. **Parity across surfaces.** Every capability a person can use exists on API, CLI and dashboard, unless the decision record and the docs state why a surface is excluded, with the same names, fields, semantics and permission. The service is the source of truth; surfaces do not compute what the service should.
4. **Identity is intrinsic.** Identifiers are derived from stable, intrinsic attributes, are fixed at creation and never recomputed from names, labels or other presentation. Names are for people; ids are for the system. When constraints conflict the order is: unique and stable, then intrinsic, then readable; a readable form is a display name computed when shown. The identity of an instance is the pair of what it belongs to and what it is (for example account and upstream entity): a second instance of the same pair is a duplicate, not a new entity, and an automatic process never creates one. Deliberate variants of the same upstream entity (different price, limits or capabilities) are legitimate: they are distinct instances that carry a variant discriminator in the id, fixed at creation, and differ in a declared way; the form of the discriminator and the fate of the existing clone feature are decided in the identifier work item, before code.
5. **State is honest.** Unknown, absent, zero and empty are different. A value that was not measured is not turned into zero; aggregates over unknown values are unknown, or say how much is excluded. Nothing is counted twice, and the same entity does not exist twice.
6. **Data changes are migrations.** A change to a stored shape ships an idempotent, ordered migration that keeps a way back (a backup made before modifying; if no mechanism exists yet, the first migration that needs one builds it, in a general way), is tested on realistic data including data produced by earlier versions, and defines defaults explicitly. Behavior never changes silently.
7. **Authority is explicit.** Every operation checks a permission, with one convention per family of permissions; no surface offers what the user cannot do; users see only what they may. Secrets never reach logs, traces, tests, evidence, screenshots or docs.
8. **Errors are a contract.** Callers get a stable machine-readable code, a human message and the offending field, with the status that matches the cause, in one shape for the whole management API. Protocol-compatible endpoints keep their protocol's format. Input is validated at the boundary with the shared schema. The shape is the one in section 4; a shape that differs is converted when the route is touched.
9. **Everything is testable and tested at the right level**: logic by unit tests, behavior by integration tests, the end-to-end claim by a real run, including negative, permission and (where applicable) streaming and non-streaming cases.
10. **Generated values are verified on real data.** Anything produced automatically (ids, labels, defaults, aggregates, migrations) is checked on realistic, migrated data, not only on fixtures.
11. **Less is better.** Between two solutions that serve the same need, choose the one with fewer concepts, fewer moving parts and less to maintain.
12. **All visible text is translatable**, wherever it is defined, including constants in `shared`.
13. **Surfaces survive absence.** A disabled module or a missing permission removes its routes and its controls on every surface, without errors.
14. **When principles conflict**, this order decides: security, data safety and honesty (5, 6, 7) first; then identity and contracts (4, 8); then parity and one place (1, 2, 3); then verification, text and absence (9, 10, 12, 13); then economy (11). Say in the decision record which you chose and why. The same spirit applies to `DESIGN.md`: access and meaning outrank economy there too.

## 2. How to choose (use for every change, including those no rule covers)
1. **State the need** and the data and behavior it touches, in the product's words.
2. **Find what exists**: modules, routes, CLI commands, stores, tests, docs and screens that handle the same concept or data, and who else reads or writes it. Read `QUALITY-DEBT.md`: an existing implementation with a recorded defect is not a reference for the aspect that has it.
3. **List at least two options**, always including "extend the existing" and, when relevant, "remove or merge something".
4. **Judge each against the principles**, covering data and migration, permissions, errors, parity, tests, compatibility and cost of maintenance. Where existing code disagrees with itself, choose the best on the principles and unify towards it, or record the divergence as a follow-up; never add one more way.
5. **Choose and write the decision** in two or three lines: options, deciding principle, what is reused, what is removed, what is migrated.
6. **Size of the work.** A building block the change needs and that does not exist yet (a shared helper, a record, a migration step, a data copy) is part of the change, or a prerequisite item that blocks it; never a partial or one-off solution. Only improvements beyond what the change needs become visible follow-ups in `QUALITY-DEBT.md`.

## 3. Responsibilities
- **Planning**: steps 1-5, with the decision in the plan; names the surfaces, permissions, data and migrations involved and what is removed.
- **Development**: implements the decision in the owning module; keeps all surfaces and docs in parity; writes tests at the right level; verifies every acceptance criterion one by one in the handoff, saying how; runs the checks of section 5.
- **Test**: verifies independently on the test installation, or on a copy of its data with credentials removed, through every surface, including negative and permission cases, and runs the checks of section 5. The item fails when a check has no evidence or contrary evidence, even if the criteria pass. Other observations become entries in `QUALITY-DEBT.md`.

## 4. Reference inventory (living; update it in the change that alters it)
- Packages: `shared` (types, contracts, catalog), `service` (gateway and management API; features as modules under `src/modules`, cross-cutting code in `core`, startup in `bootstrap`, utilities and paths in `lib`), `cli` (one file per area under `src/commands`), `dashboard`.
- Modules can be disabled and then register no routes (principle 13; not every surface handles it yet: see `QUALITY-DEBT.md`).
- State is files under the Routerly home (`config/`, `data/`; paths in `service/src/lib/paths.ts`); modules declare `migrate()` and the kernel runs them in dependency order. `backupConfigFile()` (`modules/config/backup.ts`) copies a config file to `<file>.bak-<label>-<timestamp>` before a migration rewrites it; first used by the passthrough exception id migration.
- Decision models: provider protocol `decision`, flag `capabilities.decision` derived from the provider and read only through `isDecisionModel` (shared); the `decision` service module offers `decide`, `decideSafe` (never throws) and `decisionTraceEntry`. CLI: `routerly model test`.
- PII: `PiiPolicy.mode` (`redact` default, `reversible`); the reversible core is `modules/pii/reversible.ts` (per-request `PlaceholderMap` on `ctx.piiMap`, `maskMessages`, `restoreBody`, `wrapWithStreamingRestorer`); `pii.restore` is the last `response.postprocess` wrapper (weight 100). Lanes that forward verbatim fail closed (422).
- Provider quota: `ProviderConnection.quota` (shared `ConnectionQuota`); `modules/budget/provider-quota.ts` owns the per-connection header store and `resolveQuota` (header > declared > measured, expiry, `stale`); `snapshotLimits` consumes it. Catalog: `docs/reference/quota-sources.md`.
- Permissions are `area:action` strings in `shared`; default roles map them.
- **Error contract** (management API = everything under `/api` except the protocol-compatible gateway endpoints and their reverse-proxy routes, authentication routes included): `{ "error": "<snake_case_code>", "message": "<human text>", "fields": [{ "path": "…", "message": "…" }] }` (`fields` only for validation); 400 malformed or schema violation, 401, 403, 404, 409 conflict, 422 valid request that breaks a business rule. Codes already used by clients (for example `mfa_required`) are kept. The list of codes lives in `shared` (`API_ERROR_CODES`, `types/api-errors.ts`; first codes: passthrough exceptions).
- **Identifiers**: a model id is `<connection slug>/<upstream model id>` (plus a variant discriminator, defined in the identifier work item), fixed when created. A connection slug is validated `[a-z0-9-]`, is immutable after creation (the display label is separate and editable), is not derived from a model, and is the discriminator when several accounts of one provider exist. An account is a connection: connections with the same provider, endpoint and credentials are one account and are merged. Dedicated per-model connections, if kept, are marked by an explicit field, and catalog sync never adds instances to them. Ids are percent-encoded in URL paths.
- **Derived router fields**: `effectiveRouting` in router responses (`describeEffectiveRouting` in `routing/profiles/store.ts`) is what the routing really applies (profiles, policies, source); read-only, never stored, needs only `router:read`. Clients show it and never recompute it.
- Docs: `docs/api`, `docs/cli`, `docs/dashboard`, `docs/concepts`, `docs/guides`, `docs/reference`, `docs/service`, `docs/contributing`. Changes update docs and `CHANGELOG.md`; commits follow the conventional format.
- Whenever a decision adds, changes or removes a module, route, command, stored shape, permission or convention, this inventory changes in the same item.

## 5. Checks (each answered with evidence: command output, test names)
1. Is there a decision record naming the options, the deciding principle and what is removed or migrated?
2. What else reads or writes this data or offers this action? Is this a second mechanism?
3. Is everything made redundant removed, with data migrated and docs updated?
4. Same concept, same name, same semantics and permission on API, CLI, dashboard and docs? Parity record updated?
5. Are identifiers and generated values intrinsic, stable and readable, verified on a realistic migrated copy of the data?
6. Are unknown values kept unknown in storage, aggregates and every display?
7. Does the migration keep a way back, run twice safely and pass on realistic data?
8. Permission test with a restricted user: no forbidden action offered, no failing request, no data of other routers?
9. Errors follow the one contract; protocol endpoints unchanged?
10. Tests at the right level including negative and permission paths; type check, lint and touched-package tests pass; no secret anywhere in the change or its evidence?

## 6. Judgment over procedure
The principles guide the choice; the verdict at Test rests on the evidence of the checks. These principles are not a checklist to tick. They describe what a careful, experienced engineer would care about. When a situation is new, reason from the principles, read what exists, and choose what you would defend in front of the owner of the product. When two principles pull in different directions, say so in the decision record and say which you chose and why. When you see a defect or inconsistency nearby that the change did not cause, report it as a follow-up with evidence; do not ignore it and do not silently widen the change.

## 7. When a check cannot be answered yet
If the evidence a check needs does not exist yet (see `QUALITY-DEBT.md`: missing tools, records, data copies), answer "not available" and link the register entry, do the check by hand as far as you can, and say what you did. "Not available" is neither a pass nor a fail, and it cannot be used for something the change itself needs: that piece is built as part of the change. The first change that needs the missing piece builds it, in a general way, or a prerequisite item does.
