# Jira workstream filter + window zoom — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each person narrow Jira sync to chosen workstreams (per machine, per document), and add whole-app zoom on ⌘+ / ⌘− / ⌘0 in the desktop app.

**Architecture:** The filter is `cfg.workstreams` (null = all). `JR.plan`, `JR.keysOf`, `JR.peopleOf` and `JR.fingerprint` honour it. One helper, `JR.cfgFor(state)`, builds cfg for every sync path (dialog, auto-sync, AI tool). The choice is kept in localStorage, keyed by document. Zoom uses Tauri 2's webview `setZoom`, with the level in localStorage. The Planning timeline zoom moves to ⌥⌘+ / ⌥⌘−.

**Tech Stack:** Plain ES5 browser JS (IIFE modules on `window`), Tauri 2, Node test scripts (`make test`), jsdom smoke test.

**Spec:** `docs/superpowers/specs/2026-12-14-jira-workstream-filter-and-window-zoom-design.md`

## Global Constraints

- ES5 style like the surrounding code (`var`, `function`, no arrow functions or modules) in `js/*.js`.
- The workstream filter is **never written into the document**. Only localStorage holds it.
- Unfiltered (All) sync behaves exactly as today, including the existing `JR.fingerprint(state)` value. Existing documents must not suddenly show "Changes since the last sync". Exception: Task 6 deliberately changes the fingerprint once (spec §4) so issues get re-pushed with formatting.
- Zoom steps: `[0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]`. Default 1.
- Keys: app zoom ⌘+ / ⌘− / ⌘0 (Ctrl on Windows/Linux; `=`/`+`/NumpadAdd, `-`/`_`/NumpadSubtract, `0`/Numpad0). Timeline zoom ⌥⌘+ / ⌥⌘−. All are inert while a dialog is open (`modalHost.hidden` false).
- In a plain browser (`!window.__TAURI__`), Headway does not handle ⌘+ / ⌘− / ⌘0, and the View menu has no app-zoom items.
- Other sessions may be editing this tree. Work in a worktree branch, never `git stash`, and commit only your own files.

## Review Focus

1. **Two people with different filters on one shared document.** Auto-sync must not ping-pong or go silent. Each filter keeps its own "synced" fingerprint, held locally. A teammate's sync of their slice must not make yours look clean, and vice versa. *(Task 2 test: `fingerprint` differs by scope; Task 3: filtered synced hash goes to localStorage, not `meta.jira.syncedHash`.)*
2. **A blocker outside the filter that has a Jira key.** The link is still created (apply resolves `blockerKey`). One without a key is skipped, and the preview shows a note. *(Task 2 tests.)*
3. **Items with no workstream.** They belong to the default workstream (`RM.defaultWsName(state)`), and ticking that name includes them. *(Task 2 test.)*
4. **Widening the filter in an open Sync dialog.** Discovery has to run again. Otherwise newly in-scope keyed items aren't in `info.remote` and get reported as "missing in Jira". *(Task 3: re-discover on change.)*
5. **Timeline drag accuracy at 150% zoom in the desktop build.** This is a manual check, because jsdom can't exercise it. *(Task 4 final step.)*

---

### Task 1: Set up a worktree

- [ ] **Step 1:** Use superpowers:using-git-worktrees to create branch `feat/jira-ws-filter-zoom` from `main`. The main tree has someone else's uncommitted edits in `js/app.js` and `tests/smoke.test.js`. Don't touch or carry them.
- [ ] **Step 2:** Run `make test` in the worktree. Expected: all four suites pass (the baseline).

### Task 2: Scope the sync plan to workstreams (`js/jira.js`, pure functions)

**Files:**
- Modify: `js/jira.js`: `JR.plan` (~266–409), `JR.keysOf` / `JR.peopleOf` (~412–435), apply link step (~781–790), `JR.fingerprint` (~939)
- Test: `tests/jira.test.js`

**Interfaces (produces):**
- `cfg.workstreams`: `null` (all) or `string[]` of workstream names.
- `JR.wsOf(state, it) -> string`: `it.workstream || RM.defaultWsName(state)`.
- `JR.wsOptions(state) -> string[]`: the document's workstreams in display order (`state.wsOrder`, then any referenced name not in it, with the default workstream last). No duplicates.
- `JR.normWsFilter(state, list) -> string[] | null`: keeps only names in `JR.wsOptions(state)`. Returns `null` when `list` is null/not an array or nothing valid is left.
- `JR.inScope(state, cfg, it) -> boolean`: true when `cfg.workstreams` is null or contains `JR.wsOf(state, it)`.
- `JR.fingerprint(state, ws?)`: with `ws` (an array), hashes only in-scope items, plus `epicJira` as today. Without it, the result is identical to today's.
- Plan link entries gain an optional `blockerKey` (the out-of-scope blocker's existing Jira key).

- [ ] **Step 1: Write failing tests** in `tests/jira.test.js`. Build a state with workstreams `Data` (items a, d), `Web` (item e, `jiraKey: 'HW-40'`), `Web` (item f, no key) and one item g with no workstream. Item a depends on e and on f. Item g depends on nothing. Epic `Shared` is used by a and e.
  - `plan with workstreams ['Data']`: `features`+`updates` ids ⊆ {a, d}, and no entry for e/f/g.
  - `out-of-scope blocker with key links`: `plan.links` has `{ blockerId: e.id, blockedId: a.id, blockerKey: 'HW-40' }`.
  - `out-of-scope blocker without key is noted`: no link from f, and `plan.notes` includes a string containing `#<f.num>` and `not synced yet`.
  - `epic dates cover whole plan`: with `epicJira: { Shared: 'HW-2' }`, the `Shared` update's `duedate` equals `JR.epicSpan(state, 'Shared').end` (which includes e's dates).
  - `pulls only in scope`: a remote showing e as done yields no pull for e.
  - `default workstream`: `cfg.workstreams = [RM.defaultWsName(state)]` → only g in scope.
  - `normWsFilter`: `['Data', 'Gone']` → `['Data']`, `['Gone']` → `null`, `null` → `null`.
  - `keysOf / peopleOf scoped`: with `['Data']`, `JR.keysOf` excludes `'HW-40'`.
  - `fingerprint compat`: `JR.fingerprint(state)` equals `JR.fingerprint(state, null)`. A change to item e changes `JR.fingerprint(state)` but not `JR.fingerprint(state, ['Data'])`.
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/jira.test.js`. Expected: the new assertions fail (`JR.normWsFilter is not a function`, etc.).
- [ ] **Step 3: Implement.** In `JR.plan`, filter `work` with `JR.inScope` (milestones are handled as before). Item-level links: an in-scope `it` whose dep is outside `workId` is pushed with `blockerKey: dep.jiraKey` when the dep has a key and isn't a milestone. Otherwise, add the note `'#' + it.num + ' is blocked by #' + dep.num + ' (' + JR.wsOf(state, dep) + '), not synced yet — link skipped'`. Story links do the same using `ref.st.jiraKey`. In apply's link step, resolve the blocker as `keyOf[l.blockerId] || l.blockerKey`. `keysOf`/`peopleOf` skip out-of-scope items. The epic create/update logic already keys off `work` and uses whole-plan `JR.epicSpan`, so leave it.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit `js/jira.js tests/jira.test.js` with the message `feat(jira): scope sync plan to chosen workstreams`.

### Task 3: Per-person filter storage, wiring and UI

**Files:**
- Modify: `js/jira.js`: storage helpers near `JR.loadCreds` (~1012), `JR.status` (~972), `runSync` hash write (~1079), `autoDue`/`autoTick` (~1125–1150), `statusMenu` (~1203), `syncModal` (~1390)
- Modify: `js/ai.js:779-780` (use `JR.cfgFor`)
- Modify: `js/app.js`: capture docId in the bundle-open path (~1230; `res.headway.docId`), clear it where `bundleMarker` is cleared (~1333), expose `HeadwayApp.ai.docKey()` (~14481)
- Modify: `css/app.css`, for the ticked list only
- Test: `tests/jira.test.js` (storage with a stub `localStorage`), `tests/smoke.test.js` (the dialog list renders)

**Interfaces:**
- Consumes: everything Task 2 produces.
- Produces:
  - `HeadwayApp.ai.docKey() -> string`: `docId + '/' + activePlanId` for an open project, otherwise `'local'`.
  - `JR.WS_KEY = 'headway-jira-ws-v1'`. Its localStorage value is `{ [docKey]: { ws: string[]|null, synced: string|null } }`.
  - `JR.loadWsFilter(docKey) -> string[]|null`, `JR.saveWsFilter(docKey, list|null)`. Saving `null` removes the entry.
  - `JR.cfgFor(state) -> cfg` = `cfgOf(state, JR.credsFor(state))` with `workstreams = JR.normWsFilter(state, JR.loadWsFilter(docKey))`.
  - `JR.syncedHash(state, cfg) -> string|null`: `meta.jira.syncedHash` when `cfg.workstreams` is null, otherwise the local entry's `synced`.
  - `JR.markSynced(cfg, fp)`: when filtered, writes the local `synced`. When unfiltered, the caller keeps writing `meta.jira.syncedHash` as today.

- [ ] **Step 1: Write failing tests.** In `tests/jira.test.js`, set a stub `global.localStorage`. Test that `saveWsFilter('d/p', ['Data'])` then `loadWsFilter('d/p')` returns `['Data']`, while another docKey returns `null`. Test that a filtered `JR.syncedHash` reads the local entry and leaves `meta.jira.syncedHash` alone. In `tests/smoke.test.js`, open the Sync dialog in the state where the login is missing, and check that nothing throws. Also check that `HeadwayApp.ai.docKey()` returns `'local'` in the browser build.
- [ ] **Step 2:** Run `make test`. Expected: the new assertions fail.
- [ ] **Step 3: Implement storage and wiring.** Replace every `cfgOf(state, creds)` used for syncing (`autoTick`, `syncModal`, `ai.js syncJira`) with `JR.cfgFor(state)`. In `autoDue`, `JR.status` and both places that record a sync, compare and store with `JR.fingerprint(state, cfg.workstreams)` through `JR.syncedHash` / `JR.markSynced`. A filtered sync never writes `meta.jira.syncedHash`. It still writes `lastSync` / `lastErrors` / last result.
- [ ] **Step 4: Implement the UI.**
  - **Sync dialog:** a "Workstreams" block above the plan body. It has an "All workstreams" checkbox (checked when the filter is null) and one checkbox per `JR.wsOptions(state)` name, disabled while All is checked. Any change saves through `JR.saveWsFilter` and **re-runs discovery and planning** (the same code path as opening the dialog). Unticking everything means All.
  - **Plan summary hint:** prepend `'Syncing only: ' + names.join(', ') + '. '` when filtered.
  - **`statusMenu`:** add a disabled line `'Syncing: ' + names.join(', ')` under the detail line when filtered.
- [ ] **Step 5:** Run `make test`. Expected: all pass. Then manually check in the desktop or browser build that the dialog shows the list, toggling re-plans, and the filter is still there after a reload.
- [ ] **Step 6:** Commit `js/jira.js js/ai.js js/app.js css/app.css tests/jira.test.js tests/smoke.test.js` with the message `feat(jira): per-person workstream filter for sync`.

### Task 4: Whole-app window zoom

**Files:**
- Modify: `src-tauri/capabilities/default.json` (add `"core:webview:allow-set-webview-zoom"`)
- Modify: `js/desktop.js`: zoom helpers on `HeadwayDesktop`, applied at startup
- Modify: `js/app.js`: key routing (~14616–14621), View menu (~10516–10518)
- Modify: `README.md:88`, `CHANGELOG.md` (an Unreleased entry)
- Test: `tests/smoke.test.js`

**Interfaces (produces):**
- `HeadwayDesktop.ZOOM_STEPS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]`, `HeadwayDesktop.ZOOM_KEY = 'headway-zoom-v1'`.
- `HeadwayDesktop.zoomLevel() -> number`: the saved level (default 1; values not in the steps snap to the nearest step).
- `HeadwayDesktop.setZoom(level) -> Promise<number>`: snaps, calls `window.__TAURI__.webview.getCurrentWebview().setZoom(level)`, saves, and resolves with the applied level.
- `HeadwayDesktop.zoomStep(dir) -> Promise<number>`: `dir` ∈ {1, -1, 0}; 0 resets to 1. It clamps at both ends.

- [ ] **Step 1: Write failing smoke tests** in `tests/smoke.test.js`. Stub `window.HeadwayDesktop = { zoomStep: (d) => { calls.push(d); return Promise.resolve(1); }, zoomLevel: () => 1 }` and `window.__TAURI__ = {}` before boot. If boot can't take the stub, set the stub after boot and before dispatching. On Planning with no modal open:
  - `⌘=` → `calls` is `[1]` and the timeline's week width is unchanged (read it through the app's exposed UI state, or the rendered week header width).
  - `⌘-` → `-1`, `⌘0` → `0`.
  - `⌥⌘=` → the timeline week width grows and `calls` is unchanged.
  - With a dialog open, `⌘=` → no call.
  - The View menu has "Zoom In", "Zoom Out" and "Actual Size (100%)" items, and the timeline items show `⌥⌘+` / `⌥⌘−`.
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/smoke.test.js`. Expected: the new assertions fail.
- [ ] **Step 3: Implement.**
  - **`desktop.js`:** add the helpers above. At startup, call `setZoom(zoomLevel())` when the level isn't 1.
  - **`app.js`:** app zoom applies when `mod && !e.altKey && window.__TAURI__ && window.HeadwayDesktop && modalHost.hidden`, in any view. Timeline zoom becomes `mod && e.altKey && view === 'planning' && modalHost.hidden`. With ⌥ held, `e.key` may be a symbol, so match on `e.code` (`Equal`, `Minus`, `NumpadAdd`, `NumpadSubtract`).
  - **View menu (desktop only):** "Zoom In" `⌘+`, "Zoom Out" `⌘−`, "Actual Size (NN%)" `⌘0`, where NN is the current level. The timeline items are relabeled "Zoom timeline in/out" with `⌥⌘+` / `⌥⌘−`.
- [ ] **Step 4:** Update `README.md:88` (timeline zoom: `⌘scroll` or `⌥⌘+` / `⌥⌘−`). Add a CHANGELOG Unreleased entry for both features: the new zoom keys, and the timeline keys moving to ⌥⌘.
- [ ] **Step 5:** Run `make test`. Expected: all pass.
- [ ] **Step 6: Manual check in the desktop build** (`npm run dev`):
  - ⌘+ to 150%; text and bars scale.
  - Drag and resize a bar: it tracks the cursor exactly. Draw a dependency: it lands on the target.
  - Quit and relaunch: still 150%.
  - ⌘0 goes back to 100%.
  - ⌥⌘+ zooms only the timeline.
  - Export a PNG at 150%: same size as at 100%.
- [ ] **Step 7:** Commit `src-tauri/capabilities/default.json js/desktop.js js/app.js tests/smoke.test.js README.md CHANGELOG.md` with the message `feat(desktop): whole-app zoom on ⌘+/⌘−/⌘0; timeline zoom moves to ⌥⌘`.

### Task 5: Change issue types on resync (spec §3)

**Files:**
- Modify: `js/jira.js`: `JR.fetchRemote` (~493; add `issuetype` to fields, store `type: name`, `typeId`, `subtask`), `JR.resolveTypes` (~517; also keep each resolved type's `id`), `JR.plan` (feature + story update branches), `JR.apply` (a new step before "updates"), `JR.syncModal` preview + result summary
- Modify: `js/ai.js` `syncJira` preview (add `retype` list)
- Test: `tests/jira.test.js`

**Interfaces:**
- Consumes: Task 2's `JR.inScope` scoping (only in-scope work is retyped).
- Produces:
  - `info.remote[KEY]` gains `type` (name), `typeId`, `subtask` (boolean).
  - `info.types.byKey[key]` gains `id`.
  - `plan.retypes: [{ kind: 'feature'|'story', id, key, title, from, to, toId, toSubtask, fromSubtask, parentKey|null }]`; `plan.counts.retype`.
  - `result.retyped` (count) in apply's result. Failures are pushed to `result.errors` as `KEY + ' ' + title + ': could not change type ' + from + ' → ' + to + ': ' + errText(err)`.

- [ ] **Step 1: Write failing tests** in `tests/jira.test.js` with the fake client:
  - `retype planned`: the remote says HW-10 is type `Task` and the item's type resolves to `Story` → one `plan.retypes` entry `{ key: 'HW-10', from: 'Task', to: 'Story' }`, and `plan.counts.retype === 1`.
  - `same type, different case → no retype`.
  - `remote without type info (older fetch) → no retype`.
  - `out of filter → no retype` (with `cfg.workstreams` excluding the item).
  - `apply standard↔standard`: the fake client records `PUT /rest/api/3/issue/HW-10` with body `{ fields: { issuetype: { id: <toId> } } }` before any other PUT to HW-10, and `result.retyped === 1`.
  - `apply falls back to bulk move`: the fake PUT for the type rejects with 400 → the client gets `POST /rest/api/3/bulk/issues/move` whose `targetToSourcesMapping` has key `'HW,' + toId` (plus `',' + parentKey` when `toSubtask`) containing `issueIdsOrKeys: ['HW-10']`, then `GET /rest/api/3/bulk/queue/<taskId>` until `status: 'COMPLETE'`.
  - `sub-task boundary goes straight to bulk move`: `fromSubtask !== toSubtask` → no PUT with issuetype, only the bulk move.
  - `failed bulk move is an error line, sync continues`: other updates still run, and `result.errors` contains `could not change type`.
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/jira.test.js`. Expected: the new assertions fail.
- [ ] **Step 3: Implement.** The bulk-move body is `{ sendBulkNotification: false, targetToSourcesMapping: { '<PROJECT>,<typeId>[,<parentKey>]': { inferClassificationDefaults: true, inferFieldDefaults: true, inferStatusDefaults: true, inferSubtaskTypeDefault: true, issueIdsOrKeys: [key] } } }`. The response is `{ taskId }`. Poll the queue every 1s, for at most 60s, until `status` is `COMPLETE` (check `failedAccessibleIssues` / `invalidOrInaccessibleIssueCount` for per-issue failure) or `FAILED`/`DEAD`/`CANCELLED`. If you have web access, check the request shape against developer.atlassian.com ("Bulk move issues"); if it differs, follow the docs and note it in your report. `parentKey` for a story is its feature's Jira key (known after creates). Run retypes after creates and before updates, and report progress as `'Changing type ' + i + ' of ' + n + '…'`. In the preview, add `line(c.retype, 'issue type' + (c.retype === 1 ? '' : 's') + ' to change')` and `list('Issue types to change', plan.retypes.map(r => r.key + ' ' + r.title + ': ' + r.from + ' → ' + r.to))` (ES5). Add the retype count to the "nothing to sync" checks (`!c.retype`). In the summary line, report `N issue types changed`.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit `js/jira.js js/ai.js tests/jira.test.js` with the message `feat(jira): resync changes issue types when the type mapping changes`.

### Task 6: Rich formatting in Jira fields (spec §4)

**Files:**
- Modify: `js/jira.js`: `JR.adf` (~109), `section` / `joinSections` (~51–57), `JR.featureFields`, `JR.storyFields`, `JR.fingerprint`
- Test: `tests/jira.test.js`

**Interfaces:**
- Produces:
  - `JR.htmlToAdf(html) -> node[]`: ADF block nodes (no `doc` wrapper). Pure string parsing, with no DOM: it must run in Node tests.
  - `JR.adfDoc(blocks) -> { type: 'doc', version: 1, content: blocks }`.
  - `JR.adf(text)` stays (plain text → paragraphs) for any other caller.
- Consumes: `JR.fingerprint(state, ws)` from Task 2. Keep its signature and scoping and change only the per-item content it hashes.

- [ ] **Step 1: Write failing tests** in `tests/jira.test.js` (`eq` on exact ADF):
  - `<p>The team gets <b>a repo</b>.</p>` → `[{type:'paragraph',content:[{type:'text',text:'The team gets '},{type:'text',text:'a repo',marks:[{type:'strong'}]},{type:'text',text:'.'}]}]`.
  - `<div><b>Includes</b></div><ul><li>ECT repos (ADR-029)<div><br></div></li><li><b>User groups:</b> ECT engineers</li></ul>` → a paragraph with a strong "Includes", then a bulletList of 2 listItems. Each listItem has exactly one paragraph; the empty `<div><br></div>` is dropped. The second item has a strong "User groups:" then " ECT engineers".
  - Nested `<ul><li>a<ul><li>b</li></ul></li></ul>` → listItem content `[paragraph a, bulletList[listItem[paragraph b]]]`.
  - `<ol>` → `orderedList`. `<i>`/`<em>` → `em`, `<u>` → `underline`, `<s>` → `strike`. `<b><i>x</i></b>` → a single text node with both marks.
  - `line1<br>line2` inside a block → text, `hardBreak`, text. A trailing `<br>` at the end of a block is dropped.
  - `see https://x.io/a.` → text `see `, text `https://x.io/a` with `marks:[{type:'link',attrs:{href:'https://x.io/a'}}]`, text `.`.
  - `a &amp; b&nbsp;c` → text `a & b c`. Unknown tag `<span>t</span>` → text `t`. Plain text with no tags → one paragraph per blank-line-separated block (the same result `JR.adf` gives).
  - `''`, `null` and `<div><br></div>` → `[]`.
  - `featureFields` description: an item with rich `description` and `notes` → content starts with the description's blocks, then `{type:'heading',attrs:{level:3},content:[{type:'text',text:'Notes'}]}`, then the notes blocks. There is no "Notes:" text anywhere.
  - `storyFields`: an `ac` section gets an `Acceptance criteria` heading.
  - `fingerprint`: changing only `<b>` around a word in a description changes `JR.fingerprint(state)` and `JR.fingerprint(state, ['Data'])`.
  - Every ADF text node has non-empty `text` (walk all fixtures; Jira rejects empty text nodes).
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/jira.test.js`. Expected: the new assertions fail.
- [ ] **Step 3: Implement.** Use a small tag tokenizer (regex over `<\/?([a-z0-9]+)[^>]*>`) with a stack of open blocks and active marks. Inline text outside any block goes into an implicit paragraph. `P`/`DIV` close the current paragraph and open a new one. `LI` content's inline runs become the listItem's paragraphs. Change existing tests that asserted the old plain-text description shape to the new shape, and say which ones in your report. In `JR.fingerprint`, hash the raw HTML of the rich fields (description, enables, outOfScope, extDeps, notes, story description/ac) instead of `RM.htmlToText(...)`.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit `js/jira.js tests/jira.test.js` with the message `feat(jira): sync rich text to Jira as formatted ADF`.

### Task 7: Send only fields changed in Headway since the last sync (spec §5)

**Files:**
- Modify: `js/jira.js`: `JR.plan` (feature/story/epic update branches, `placeInSprint`, retypes from Task 5), apply (labels as update ops; return what was actually sent), `JR.applyToState` (~952; write `meta.jira.sent`), the FNV helper (factor `JR.hash(str) -> string` out of `JR.fingerprint`, keeping the fingerprint's output identical)
- Modify: `js/ai.js` `syncJira` (counts only)
- Test: `tests/jira.test.js`

**Interfaces:**
- Consumes: Task 5's `plan.retypes` and `info.remote[KEY].type`; Task 6's ADF fields (hash `JSON.stringify(value)`).
- Produces:
  - `meta.jira.sent: { [KEY]: { f: { [field]: hash }, labels: string[], type: string, sprint: number|null } }`.
  - Plan update entries carry `fields` (only changed fields, excluding labels), `labelOps: { add: [], remove: [] }`, and `record` (the full new record to store if the update succeeds).
  - `result.sent: { [KEY]: record }`: only for issues whose create/update fully succeeded. `JR.applyToState` merges it into `s.meta.jira.sent`. A partial failure keeps the old record for the fields that failed.

- [ ] **Step 1: Write failing tests** in `tests/jira.test.js`:
  - `no record → full update` (the C rule): a linked item with no `sent` entry → its update carries every field as today, and `labelOps.add` equals all labels.
  - `record matches → no update`: after `applyToState` records a sync, planning again with nothing changed → `plan.updates` has no entry for that key and `counts.update === 0`.
  - `only the changed field is sent`: changing the item's title only → the update's `fields` is exactly `{ summary: ... }`.
  - `Jira-only edits survive`: the remote has a different summary, Headway is unchanged since the record → no update.
  - `labels as ops`: last sent `['ws-data','size-m']`, Headway now `['ws-data','size-l']` → `labelOps` `{ add:['size-l'], remove:['size-m'] }`, and the apply PUT body has `update.labels` `[{add:'size-l'},{remove:'size-m'}]` with no `fields.labels`.
  - `sprint unchanged → no move; sprint changed → move`.
  - `retype only when the mapping changed`: recorded type `Story`, mapping still `Story`, Jira says `Task` → no retype. Mapping changed to `Bug` → retype.
  - `epic date update skipped when unchanged`.
  - `failed PUT not recorded`: a fake 400 on HW-10 → `result.sent['HW-10']` is absent, and the next plan still sends the change.
  - `creates are recorded`: a new feature → after apply and `applyToState`, `meta.jira.sent[newKey].f.summary` is set.
  - `fingerprint unchanged by sent`: writing `meta.jira.sent` doesn't change `JR.fingerprint(state)`.
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/jira.test.js`. Expected: the new assertions fail.
- [ ] **Step 3: Implement.** Hash each field as `JR.hash(JSON.stringify(value))`. Compare against `cfg`'s document state through `state.meta.jira.sent`. Skip the update entry when `fields` is empty, `labelOps` is empty and no retype is due. The preview's "linked issue(s) to update" count follows automatically. Update existing tests that assumed every linked issue is always updated, and list them in your report.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit `js/jira.js js/ai.js tests/jira.test.js` with the message `feat(jira): send only fields changed in Headway since the last sync`.

### Task 8: Jira status read-only + Jira columns (spec §6)

**Files:**
- Modify: `js/jira.js`: store statuses from `info.remote` in `JR.applyToState`; `JR.refreshStatuses(client, state) -> Promise<{ [KEY]: {n, c} }>`; `JR.statusPillHtml(statusObj, atIso) -> string`; call the refresh on the auto-sync tick
- Modify: `js/app.js`: a non-undo commit path for HeadwayApp (e.g. `HeadwayApp.ai.commitQuiet(label, mutate)`: saved, but no undo entry), detail panel pill next to the Jira key (feature and story), `PL_COL_DEFS`/`PL_KEYS`/`PL_DEFAULT_HIDDEN` gain `jkey` and `jstat`, Scoping fixed column `jiraStatus`
- Modify: `js/core.js`: `RM.SCOPE_FIXED_KEYS` / default order gain `jiraStatus` (hidden unless `meta.jira.project`)
- Modify: `css/app.css`: `.jira-pill` and its category variants (existing tokens only)
- Test: `tests/jira.test.js`, `tests/smoke.test.js`

**Interfaces:**
- Consumes: `info.remote[KEY].status` / `.done` from discovery (extend `fetchRemote` to also keep `cat: statusCategory.key`).
- Produces: `meta.jira.status`, `meta.jira.statusAt`, `JR.refreshStatuses`, `JR.statusPillHtml`, `HeadwayApp.ai.commitQuiet`.

- [ ] **Step 1: Write failing tests.**
  - **jira.test.js:**
    - `refreshStatuses` batches 250 keys into 3 POSTs to `/rest/api/3/search/jql` with `fields:['status']` and returns `{KEY:{n,c}}`.
    - `applyToState` writes `meta.jira.status` from the remote.
    - `fingerprint` is unchanged when statuses change.
    - `statusPillHtml({n:'In Review',c:'indeterminate'})` contains `In Review` and the in-progress class; `null` gives `''`; names are escaped.
  - **smoke.test.js:**
    - With `meta.jira.status` set for an item's key, the detail panel shows the pill next to the key.
    - Planning column menu offers "Key" and "Jira", both hidden by default; showing them renders the key text and the pill.
    - Scoping shows a Jira status column when `meta.jira.project` is set.
    - `commitQuiet` doesn't add an undo step (⌘Z after it doesn't revert the status).
- [ ] **Step 2:** Run the focused tests. Expected: they fail.
- [ ] **Step 3: Implement** per spec §6. Write a status change only when `JSON.stringify` of the map changed.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit with the message `feat(jira): show Jira status read-only; Jira key/status columns`.

### Task 9: Remove presence chips from Planning rows (spec §7)

**Files:** `js/app.js` (the `presenceSlot(it.id)` in the Planning row render, ~5631; `renderPresence`'s row patching if nothing else uses it), `css/app.css` (`.r-presence` rules if unused), `tests/smoke.test.js` (update any presence-chip assertion).

- [ ] **Step 1:** Write a failing smoke test: with a peer editing an item, the Planning row has no `.r-presence` / `.avatar.presence`.
- [ ] **Step 2:** Remove the chips and any dead code and CSS only they used. Keep the heartbeat (`sendPresence`/`presenceTouch`) and the flush nudge.
- [ ] **Step 3:** Run `make test`. Expected: all pass.
- [ ] **Step 4:** Commit with the message `fix(planning): drop presence chips from rows (they shifted columns)`.

### Task 10: Drag stories between features on the timeline (spec §8)

**Files:** `js/app.js`: `startStoryBarDrag` / `stBarDragMove` / `stBarDragEnd` (~9808-9850), the drag dispatch (~9579, ~9651), `strowMove` / `strowEnd` (~9939-9990); `css/app.css` (only if the feature-row drop highlight needs a rule; existing tokens only). Test: `tests/smoke.test.js`.

**Interfaces:**
- Reuse the `strow` reorder machinery (indicator, target computation, commit) rather than duplicating it. Factor `storyDropTarget(clientY) -> { toItemId, beforeStId|null, y } | null` and `commitStoryMove(fromItemId, stId, toItemId, beforeStId)`, used by both the row drag and the bar drag.
- `drag.kind === 'stbar'` gains `axis: null|'x'|'y'`, decided once past 5 px. `'y'` switches to reorder behaviour: no time change, the bar is not moved horizontally, and an indicator is shown.

- [ ] **Step 1: Write failing smoke tests** (pointer events on `[data-stbar]`):
  - Vertical drag from story S (feature A) to between two stories of expanded feature B → S is in B at that position, `startDay`/`durDays` unchanged, and one undo restores it to A.
  - Vertical drag onto collapsed feature C's row → S is C's last story.
  - Horizontal drag → `startDay` changes and the parent is unchanged (today's behaviour).
  - A mostly-diagonal drag with `|dx| > |dy|` at the threshold → time move.
  - Resize handle drag vertically → still a resize, no reparent.
  - Left-pane story-row drag onto collapsed feature C → appended to C.
  - Escape during a vertical drag → nothing changes.
- [ ] **Step 2:** Run `NODE_PATH=./node_modules node tests/smoke.test.js`. Expected: the new tests fail.
- [ ] **Step 3:** Implement per spec §8.
- [ ] **Step 4:** Run `make test`. Expected: all pass.
- [ ] **Step 5:** Commit with the message `feat(planning): drag story bars vertically to move them between features`.
