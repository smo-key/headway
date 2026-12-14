# Jira workstream filter + window zoom — design

Date: 2026-12-14 · Size: two small, independent changes

## 1. Jira sync filtered to workstreams

**Why.** Several teams share one plan, and each team syncs only its own slice
to Jira. A team can own more than one workstream.

**Goals**
- Each person picks which workstreams their Jira sync covers. "All workstreams"
  is the default, which is how sync works today.
- The choice belongs to the person, not to the plan: it is never written into
  the document, so teammates' choices never collide.
- Manual sync and the 5-minute auto-sync both respect it.

**Non-goals**
- No change to what a sync writes for an in-scope item.
- No per-epic or per-assignee filters.

**Anti-goals**
- A narrowed sync that's invisible: the user must always be able to see their
  sync is filtered.
- One team's sync rewriting a shared epic's dates to fit only that team's slice.

**Behaviour (agreed)**
- **Storage:** in localStorage on this machine, next to the Jira login
  (`JR.LOCAL_KEY`), kept separately for each document. Workstreams belong to a
  document. *Builder's call:* which document identity the key uses; reuse
  whatever per-document local prefs already use.
- **UI:** a ticked list in the Sync dialog. "All workstreams" is ticked by
  default, and unticking it lets you pick any combination. The options are
  the document's workstreams in display order, with the default workstream
  listed like any other. The Jira status button/menu shows the filter when
  it is narrowed (e.g. "Syncing: Platform, Data").
- **Scope:** `JR.plan` takes the workstream set and only counts items in those
  workstreams as work: they get created/updated and have done flags read back.
  Milestones stay out of sync, as today.
- **Epics:** an epic is created if any in-scope item uses it. Its rolled-up
  dates still cover the **whole plan** (it is one shared Jira epic).
- **Cross-workstream dependencies:** a "Blocked by" link to an out-of-scope
  item is made if that item already has a Jira key. If it doesn't, the link
  is skipped and the preview shows a note ("blocked by X, not synced yet").
  The same applies to story-level links.
- **Stale filter:** a saved workstream that no longer exists in the document
  is ignored. If nothing valid is left, the filter falls back to All.
- `JR.keysOf` / `JR.peopleOf` (remote fetch, assignee lookup) are scoped the
  same way, so a filtered sync doesn't fetch or resolve things it won't touch.

**Approaches considered**
- Filter inside `JR.plan` (picked): every path that syncs (the dialog,
  auto-sync, background job) goes through it.
- Filter only in the Sync dialog: auto-sync would ignore it. Rejected.
- Store the filter in the document's `meta.jira`: it would be one choice
  shared by everyone. Rejected, because the user wants it to be per person.

**Tests:** `tests/jira.test.js` should cover plan scoping, the epic-date rule,
cross-workstream links (with and without a key), and the stale-filter
fallback.

## 2. Whole-app window zoom

**Why.** Text and graphics are too small on large monitors. This is a
set-once comfort setting.

**Goals**
- ⌘+ / ⌘− / ⌘0 (Ctrl elsewhere; numpad too) zoom the whole window in / out /
  back to 100%.
- Remembered **per machine**: the same across launches and documents.
- View menu items: Zoom In, Zoom Out, Actual Size, showing the current
  percentage.

**Non-goals:** per-monitor zoom; per-document zoom.

**Anti-goals:** anything that breaks pointer math (timeline drag/resize,
dependency drawing) or changes how PNG/PPTX exports come out.

**Behaviour (agreed)**
- Steps run from 80% to 200%. *Builder's call:* the exact step list (e.g.
  80, 90, 100, 110, 125, 150, 175, 200).
- The **Planning timeline zoom moves** from ⌘+ / ⌘− to **⌥⌘+ / ⌥⌘−**. It
  keeps ⌘-scroll and its View menu items, whose shown shortcuts are updated.
- The keys work in every view. They do nothing while a dialog is open, the
  same rule timeline zoom follows today.

**Approach (picked): native webview zoom.** In the desktop app, use Tauri 2's
webview `setZoom` (add the `core:webview:allow-set-webview-zoom` permission
to `src-tauri/capabilities`). Apply the saved level at startup, before first
paint if possible. In a plain browser, Headway does not handle ⌘+ / ⌘− /
⌘0, so the browser's own zoom (already remembered per site) does the job.
The View menu items are hidden or inert there.

**Rejected:** CSS `zoom` on the page (WebKit reports mouse and element
positions inconsistently under it, and Headway's timeline interactions
depend on those; exports could come out scaled); scaling a root font size
(most sizes are fixed pixels, so bars, icons and spacing wouldn't scale).

**Tests:** smoke test for the key routing (⌘+ → app zoom, ⌥⌘+ → timeline
zoom) and the persisted level; manual check in the desktop build that
dragging on the timeline stays accurate at 150%.

**Also update:** CHANGELOG/README shortcut lists wherever ⌘+ / ⌘− are
documented as timeline zoom.

## 3. Addendum (2026-12-14): issue-type changes on resync

**Why.** The user asked that when they change the Jira type mapping for features
or stories (Setup → item types → Jira name), a resync moves the already-linked
Jira issues to the new type. Today, updates strip `issuetype` and old issues keep
their original type forever.

**Behaviour (controller rulings, made mid-execution; reported to the user)**
- Discovery also reads each linked issue's current type (`fields=summary,status,issuetype`).
- The plan lists a type change when a linked feature/story's resolved Jira type
  (`typeName`) differs from the issue's current type. It ignores case. Epics and
  milestones are never retyped.
- **Standard ↔ standard type** (neither one is a sub-task): first try the plain
  edit (`PUT /rest/api/3/issue/{key}` with `fields.issuetype: { id }`). Jira
  allows it when both types share a workflow and field configuration.
- **When that is rejected, or the change crosses the sub-task boundary**
  (Story → Sub-task or back): use Jira Cloud's bulk move API
  (`POST /rest/api/3/bulk/issues/move`, async; poll `GET /rest/api/3/bulk/queue/{taskId}`).
  Let Jira infer field and status defaults, and give the parent key when the
  target is a sub-task. This needs the Jira "Make bulk changes" global permission.
- **A failed type change** is an error line in the sync result ("HW-12: could
  not change type Story → Task: …"). It never aborts the rest of the sync.
- **The preview** shows the count ("N issue types to change") and lists each
  change (`KEY title: Old → New`).
- The workstream filter applies: only in-scope issues are retyped.
- Type changes run before field updates, so the update uses fields valid for
  the new type.
