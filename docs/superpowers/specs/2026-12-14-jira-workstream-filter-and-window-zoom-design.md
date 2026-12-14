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
- **Auto-sync never changes issue types** (final-review ruling). A bulk move lets
  Jira infer status defaults, so an unattended run could reset statuses. The
  automatic run plans type changes but does not apply them, and they alone do not
  count as something to do. Its record keeps the type last sent, so the change
  stays planned. The status button then reads "Issue type changes waiting — sync
  to apply". That is exactly the retypes the last run held back, kept in the
  document (`meta.jira.retypesHeld: [KEY]`, each run rewriting its own scope's part;
  a manual run keeps only the retypes that failed), so every machine sees it.
  An automatic run writes it quietly (no undo step), and it rides across undo
  like the last-sent records; a key whose mapped type is back to the one last
  sent (the mapping edit undone) no longer counts as waiting. When Jira already has the
  type the mapping asks for (changed by hand), nothing is sent and the record
  catches up to Jira's type. A mapped type the project lacks resolves to a
  fallback, with a note, and is not a waiting change. A manual sync (the dialog, or the AI tool after its preview) applies them.
- A story retyped out of sub-task nesting loses its parent in the move, so it is
  tied back to its feature with a Relates link, as a new non-sub-task story is.

## 4. Addendum (2026-12-14): rich formatting in Jira fields

**Why.** Headway's rich text (paragraphs, bold "Includes" headings, bullet lists,
bold lead-ins like **User groups:**) arrives in Jira as flat, unformatted text:
`featureFields` / `storyFields` run `RM.htmlToText` and `JR.adf` only builds plain
paragraphs.

**Behaviour (controller rulings, reported to the user)**
- Rich fields go to Jira as real Atlassian Document Format: description, acceptance
  criteria, enables, out of scope, external dependencies, notes.
- Headway stores only `B I U S EM STRONG UL OL LI P DIV BR` (no attributes); these
  map to ADF paragraph, bulletList, orderedList (nested lists kept), listItem,
  hardBreak, and the marks strong / em / underline / strike. Any other tag is
  unwrapped (its text kept). HTML entities are decoded.
- URLs in text become ADF `link` marks, the way Headway shows them as links.
- Empty paragraphs/blocks (`<div><br></div>`, stray `<br>` at the end of a block)
  are dropped, so Jira shows no blank gaps.
- Section titles ("Acceptance criteria", "Enables", "Out of scope", "External
  dependencies", "Notes", and "Stories" for the checklist) become ADF level-3
  headings instead of "Title:" text lines.
- The story checklist (when stories aren't pushed) stays a bullet list with
  "☑ " / "☐ " prefixes.
- **One-time resync.** Formatting-only edits should count as changes, so the sync
  fingerprint hashes the rich HTML rather than plain text. This changes every
  document's fingerprint once: each synced document shows "Changes since the last
  sync" one time, and the next sync re-pushes descriptions with formatting. This
  is wanted (it reformats existing issues) and **supersedes** §1's "fingerprint
  unchanged" constraint for this one change. The filter-scoped fingerprints keep
  the same rule.
- Out of scope: the Export → Jira CSV file (its import format is wiki markup).
  Possible follow-up.

## 5. Addendum (2026-12-14): Jira is the source of truth once synced

**Why.** People edit issues in Jira after the first sync, and today every sync
re-sends every field of every linked issue, overwriting those edits. The user's
rule: once an issue is synced, Jira owns it. Headway sends only what changed in
Headway since the last sync, and reads back nothing except Done (as today).

**Behaviour (decided with the user; details are controller rulings)**
- **Last-sent record:** for each Jira key, the document keeps a record of what
  Headway last sent, in `meta.jira.sent[KEY] = { f: { field: hash }, labels: [..],
  type: 'Story', sprint: <num> }`. It is in the document, not on the machine,
  so a teammate's sync sees it too. Hashes are short (FNV, as the fingerprint uses).
- **Update:** a field goes to Jira only when its Headway value's hash differs
  from the recorded one. An issue with no changed fields is not updated at all
  and doesn't count in the preview.
- **Labels** go as `update.labels: [{add: x}, {remove: y}]`, the difference
  between Headway's current labels and the last-sent labels. Labels added only
  in Jira are never removed.
- **Sprint:** an issue is moved only when its Headway sprint number differs from
  the recorded one.
  A story is placed only by its own dates (sub-tasks follow their parent); one
  without them is unscheduled, not in its feature's sprint. An issue whose record
  says Headway placed it in a sprint and which is now unscheduled moves to the
  backlog (`POST /rest/agile/1.0/backlog/issue`, batches of 50; a refused batch
  retries each key once; the record says no sprint only after success), but only
  while Jira still has it there. Discovery reads each issue's Sprint field (the
  site's gh-sprint custom field), and the move needs the issue not done and the
  recorded sprint among its open sprints. Moved by hand, done or already in the
  backlog: no move, and the record catches up (record only). No Sprint field
  found: left alone. No record, or a record with no sprint: left where Jira has
  it. Auto-sync makes these moves too.
- **Issue type (Task 5):** an issue is re-typed only when the resolved type
  differs from the recorded `type`. A type changed by hand in Jira survives. With
  no record, use Task 5's rule (compare to Jira's actual type).
- **Epic date updates** follow the same rule, keyed by the epic's Jira key.
- **No record yet** (existing issues, first sync after this ships): send
  everything, as today, then record it. The **user chose this** (option C).
  It also delivers Task 6's formatted descriptions to existing issues once.
- **Creates** record everything they sent. A failed PUT, retype or sprint move
  is **not** recorded, so the next sync retries it.
- Done keeps its current two-way behaviour. Auto-sync triggering (the fingerprint)
  is unchanged.
- **Out of scope:** reading other fields back from Jira into Headway.

## 6. Addendum (2026-12-14): Jira status read-only in Headway, Jira columns

**Why.** Jira is the source of truth once synced. The user wants to see each
linked issue's Jira status in Headway (read-only), and the Jira key as a column
on Planning.

**What the user asked for**
- A status pill next to the Jira key (detail panel, for features and stories).
- A "Jira status" column in Scoping.
- Optional (hidden by default) "Jira status" and "Jira key" columns in Planning.

**Controller rulings**
- **Storage (final-review ruling):** its own top-level key,
  `state.jiraStatus = { status: { KEY: { n: <status name>, c: 'new'|'indeterminate'|'done' } }, at: <ISO time> }`
  (`c` is Jira's statusCategory key). It is one of `RMBundle.META_KEYS`, so in a shared
  bundle it is a field of the meta shard with its own stamp: a status write never
  restamps `meta`, and an idle machine's 5-minute refresh cannot wipe a colleague's
  meta edits or `meta.jira.sent` records. Loading a document that still has
  `meta.jira.status` / `statusAt` moves them into `jiraStatus` (`RM.normalizeState`).
  It is in the document, so teammates without a Jira login see it. It is written only
  when something changed, and **never** as an undo step (undo/redo carry it, and
  `meta.jira.sent`, across the snapshot swap). The quiet write waits while a drag runs
  or a field is being edited, and the next refresh tries again. The sync fingerprint ignores it.
- **Refresh:** every sync (discovery already reads status), plus a status-only
  refresh on the auto-sync tick (every 5 min while auto-sync is on and Jira is
  set up), even when there is nothing to push. It uses `POST /rest/api/3/search/jql`
  with `key in (...)` batches of 100, `fields: ['status']`. It covers **all**
  linked issues in the document, not just the workstream filter (reading is harmless).
  A failed refresh is silent apart from a console line, and the old values stay.
- **Pill:** shows the status name, colored by category: To Do = neutral gray,
  In Progress = blue, Done = green, using existing design tokens. Tooltip:
  "Jira status (read-only) · updated <ago>". No pill when the item has no key or
  no known status. Never editable.
- **Scoping "Jira status" column:** a fixed column key `jiraStatus`. It is shown
  by default when the document has a Jira project set, and otherwise available
  but hidden.
- **Planning:** new optional columns `jkey` ("Key", Jira key text) and `jstat`
  ("Jira", the pill), both in `PL_DEFAULT_HIDDEN`.
- **Not included:** editing the status from Headway, and status history.

## 7. Addendum (2026-12-14): no presence chips on Planning rows

The user asked to remove the "<name> is here" presence avatars from Planning
rows, because they push the columns over. Remove the row chips (the
`presenceSlot` on Planning rows and the CSS only they use). The presence
heartbeat and its other uses stay.

## 8. Addendum (2026-12-14): drag stories between features on the timeline

**Why.** Dragging a story bar on the Planning timeline is always a sideways move
in time. The user wants to reorder stories and move them to other features by
dragging, easily.

**Behaviour (approved by the user)**
- **Direction lock** on a story bar's body drag: once the pointer moves past a
  small threshold (about 5 px), the dominant axis picks the mode for the rest of
  the drag. Mostly vertical means reorder: move the story to another feature or
  position, with a drop indicator line, and keep its dates. Mostly horizontal
  means move in time, as today. Edge resize handles stay time-only.
- Reorder targets: between story rows of any expanded feature, and **onto a
  collapsed (or story-less) feature's row**, which appends the story as that
  feature's last story. The same collapsed-feature target is added to the
  existing left-pane story-row drag (`strow`).
- A moved story keeps its dates and follows its new feature's workstream and epic,
  the same as the existing row drag. It is one undo step ("move story").
- Escape cancels, as other drags do.
