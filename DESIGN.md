# DESIGN

The reference for everything a person sees or touches in Routerly's dashboard (`packages/dashboard`). It does not list cases to avoid. It gives the principles, a method to choose the best solution for any change, including ones nobody foresaw, and the checks that prove the choice was made. `ARCHITECTURE.md` is equally binding for service, API, CLI, shared code and data; care for the dashboard never replaces care for the rest.

## 1. Principles
1. **One product.** A user who learned one screen can use any other. The same job is done the same way everywhere: same component, same position, same behavior, same words.
2. **Integrate, do not add.** A feature extends what exists before anything new is created. New structure (page, menu entry, option, concept, component) needs a written reason why the existing structure cannot carry it, and removes what it makes redundant in the same change.
3. **One source of truth.** One place shows a given piece of data or offers a given action. Two views of the same thing diverge; merge them, or make one truly derive from the other: derived means the same data source and the same aggregation code, never a second page or menu entry that recomputes it. When views are merged, the information the other one had is brought into the surviving source and the duplicate screen and endpoint are removed.
4. **Show meaning, not mechanism.** The interface speaks in the user's concepts. Internal keys, raw data formats, generated identifiers and implementation words never reach the screen as content.
5. **Say what is known.** Unknown, inherited, automatic, empty and zero are different states and look different. A value shows where it comes from when that changes what the user should do.
6. **The control fits the value.** The shape of the data picks the control: a choice from a known set is chosen, never typed; several values with order are an ordered list; a value with three states has three visible states; an optional value can be cleared; absence is expressed by absence, never by a fake entry.
7. **Nothing the user cannot use.** Controls that cannot work for this user (permission, state, missing dependency) are not offered or are visibly read-only with the reason. No dead ends and no silent failures: every action reports its result, every error says what happened and what to do.
8. **The system is robust to its own data.** Screens are designed for empty, loading, error, huge, tiny, long, unusual and right-to-left content, in both themes, not for the demo data.
9. **Less is better.** Between two solutions that serve the same need, choose the one with fewer concepts, fewer controls, fewer new parts, and less code to maintain.
10. **Everyone can use it.** Anything done with a pointer can be done with the keyboard, controls have accessible names, and meaning never depends on color alone.
11. **When principles conflict**, this order decides: honesty, safety and access (5, 7, 10) first; then meaning and fit (4, 6, 8); then one product and one source of truth (1, 3); then integration and economy (2, 9). Say in the decision record which you chose and why.

## 2. How to choose (use for every change, including those no rule covers)
1. **Name the job** in the user's words and the data it touches.
2. **Find the neighbours**: every screen and component that does the same job, handles the same data, or sits in the same place in the structure. Read them. The closest neighbour is the "twin". **Before taking a neighbour as a reference, read `QUALITY-DEBT.md`**: a neighbour with a recorded defect is not a reference for the aspect that has the defect.
3. **List at least two options**, always including "extend or reuse the existing", and when relevant "remove something".
4. **Judge each option against the principles** in section 1, with the twin as the reference for behavior. Where the existing neighbours disagree with each other, prefer the one that is a shared component, is accessible and satisfies the principles, and unify towards it; if none does, build the shared one (step 6). Never add a third way, and never pick the nearest neighbour only because it is nearest.
5. **Choose, then write the decision** in two or three lines: the options, the principle that decided, what is reused, what is removed. The decision goes in the plan and is repeated in the handoff.
6. **If no component fits, or the good one does not exist yet**, build it in the shared catalogue, general enough for the next use, and use it in every place the change touches; list the other places that should adopt it in `QUALITY-DEBT.md`. A local re-implementation is not an acceptable shortcut.
7. **Size of the work.** A building block the change needs and that does not exist yet is part of the change, or a prerequisite item that blocks it; never a partial or local solution. Only improvements beyond what the change needs become visible, named follow-ups in `QUALITY-DEBT.md`.

## 3. Responsibilities
- **Planning**: does steps 1-5 and puts the decision in the plan, with the states the screen must handle and what is removed or migrated.
- **Development**: implements the decision, compares the result with the twin control by control (table in the handoff: control / twin / justified difference), looks at the real screen in both themes, at desktop and narrow widths, with realistic data, and attaches the screenshots. Fixes what it sees.
- **Test**: re-does the comparison independently on the test installation named in the handoff, tries unusual data and a read-only user, and runs the checks of section 5. The item fails when a check has no evidence or contrary evidence, even if every acceptance criterion passes. Other observations become entries in `QUALITY-DEBT.md`.
- Nobody leaves to the next phase what they could have seen themselves.

## 4. Reference inventory (living; keep it true, update it in the change that alters it)
- **Tokens** in `src/index.css`: theme variables for dark (default), light and automatic light, for backgrounds, text, borders, accent, status colors and info/warning surfaces, radii, shadows and the mono font. Components use variables, never literal colors, radii or font stacks.
- **Shared classes** in `index.css`: layout (`app-shell`, `sidebar`, `main-content`, `page-header`, `page-body`, `toolbar`), surfaces (`card`, `stat-card`, `modal`, `empty-state`, `table-wrap`), forms (`form-group`, `form-row`, `form-section`, `form-label`, `form-input`, `form-error`), buttons (`btn`, `btn-primary|secondary|danger`, `btn-sm`, `btn-icon`), badges, notices (`notice-info`, with `notice-detail` for a secondary raw technical line), text helpers. Recurring visual structure is a class or a component; inline style is only for computed runtime values.
- **Components** (`src/components`, `src/hooks`): `SearchableSelect` (choose one; `clearable` for an optional value, clearing calls `onChange('')`), `MultiSelect` (choose several, unordered), `SortableList` (shared ordered list: drag handle plus per-row up/down buttons for keyboard and assistive technology; first adopter: passthrough exceptions), `modelOptions()` (readable model label with the id as description, for model selectors), ordered editors with drag and drop (routing policies, optimizer steps), `ConfirmDialog`, `CopyBlock`, `EffectivePolicies`/`EffectiveProfiles` (routing policies and profiles in force for a router: list chips, router header, Routing tab), `DateRangePicker`, `ProfileDraftControls`/`useProfileDraft`, `useUnsavedChanges`, charts, trace components, `DecisionEgressNotice`, and others in the folder. Model selectors take chat or decision options from `modelsOfKind`/`modelOptions` in `src/utils/models.ts`. Look in the folder, not only here.
- **Structure**: a flat sidebar list; entity pages with tabs, mostly as nested routes (some pages use other mechanisms: those are recorded debt, not references); Usage has two tabs, Calls and Timeline, filters shared (ROUT-778); Settings and Profile areas with tabs; creation and edit pages per entity. Each new screen is recorded in `docs/dashboard` with its twin and permissions by Planning.
- **Value shape to control** (stable mapping; build the missing components first): one value from a known set = clearable searchable select; several unordered values = multi-select; several ordered values = the shared sortable list, with drag and keyboard alternative; a primary choice plus ordered alternatives (a model with fallbacks) = one ordered list whose first entry is the primary; one boolean = toggle; three states (yes / no / not declared or inherited) = a three-position control showing the effective value and its source; free text only when no valid set is known.
- Whenever a decision creates, changes or removes a component, class, tab or screen, this inventory changes in the same item.

## 5. Checks (each answered with evidence: a screenshot in dark and light and, where relevant, a command output)
1. Is there a decision record, and does it name the twin, the options and what is removed?
2. Does another place already show this data or offer this action? Is this one a second source of truth?
3. Does everything this change makes redundant disappear, with its data migrated?
4. Same job, same component, same behavior and wording as the twin, or a difference that a reviewer who knows the twin would accept?
5. Does the control fit the value (principle 6) and does each state look different (principle 5)?
6. Does any raw key, JSON, internal id or generated name reach the screen?
7. Is any control offered that this user cannot use? Tested with a read-only user, with no failing request in the network log.
8. Are empty, loading, error, long, unusual and right-to-left content handled, in both themes and at narrow width?
9. Are all texts translated and consistent with the CLI, the API and the docs? Docs and CHANGELOG updated?
10. Has someone other than the author looked at the real screen, in both themes, and recorded what they saw and any doubt? The author does the same first and fixes what they see.

## 6. Judgment over procedure
The principles guide the choice; the verdict at Test rests on the evidence of the checks. These principles are not a checklist to tick. They describe what a careful, experienced designer and engineer would care about. When a situation is new, reason from the principles, look at what exists, and choose what you would defend in front of the owner of the product. When two principles pull in different directions, say so in the decision record and say which you chose and why. When you see a defect or inconsistency nearby that the change did not cause, report it as a follow-up with evidence; do not ignore it and do not silently widen the change.

## 7. When a check cannot be answered yet
If the evidence a check needs does not exist yet (see `QUALITY-DEBT.md`: missing tools, records, data copies), answer "not available" and link the register entry, do the check by hand as far as you can, and say what you did. "Not available" is neither a pass nor a fail, and it cannot be used for something the change itself needs: that piece is built as part of the change. The first change that needs the missing piece builds it, in a general way, or a prerequisite item does.
