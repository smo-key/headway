# Jira conflict guard and sync history — design

Date: 2026-12-14. Builds on `2026-12-14-jira-workstream-filter-and-window-zoom-design.md` §5 (Jira is the source of truth once synced; Headway sends only what changed in Headway since its last sync) and on the Story→Epic parent change (`feat/story-epic-parent`), which lands first.

## Intent

The user's words: "Worried about changes that I make in Jira being overwritten by changes made in Headway." They first asked for "an Undo button to undo the last sync" and, with automatic sync on, to "save the last 50 changes".

Today a field changed on **both** sides since the last sync is overwritten by Headway's value. Several other paths override hand edits in Jira:
- a Headway date change re-places an issue in another sprint;
- Done in Headway re-transitions an issue someone reopened in Jira;
- a retype or a parent change.

Automatic sync runs unattended every few minutes, so this happens without anyone looking.

**Goal.** Headway never overwrites an edit someone made in Jira. Headway shows where the two sides disagree. Any sync can be rolled back from a history of the last 50.

**Anti-goals:**
- **Silent Headway changes.** Jira's value never replaces Headway's without the user choosing it. The user chose option B over A (copy into Headway) and C (ask per conflict).
- **A blind undo** that overwrites newer Jira edits.
- **Deleting issues someone has worked on.**

**Non-goals:**
- General two-way sync of fields.
- Undoing syncs made on other machines.
- Merging text.

## Approaches considered

1. **Jira changelog as the conflict signal (chosen).** Before changing an issue, read its change history since Headway last wrote to it. A field someone changed there is left alone.
   - Reliable: compares field *names and times*, not values.
   - Robust to Jira normalising values (ADF, user ids, dates).
   - Costs a read only for issues the sync is about to change, and only when Jira's `updated` is newer than Headway's last write.
2. **Compare Jira's current value to a hash of what Headway sent.** Rejected: Jira rewrites values it stores, which causes false conflicts:
   - ADF gains `attrs` and `localId`;
   - users become accountIds;
   - number formats change.
3. **Lock fields after the first sync.** Rejected: Headway edits would stop reaching Jira, which breaks §5.

For undo:
- **A local journal of before-values (chosen).**
- **Replaying Jira's changelog.** Rejected: description history is plain text, so formatting would be lost.

## 1. Conflict guard

**Signal.**
- Every issue Headway writes gets `meta.jira.sent[KEY].jiraAt`, Jira's own `updated` timestamp read *after* Headway's writes. The post-sync status refresh already reads each issue: add `updated` to it.
  - Jira's own clock is used, so local clock skew doesn't matter.
  - Headway's own writes don't count as conflicts.
- Discovery (`fetchRemote`) already reads each linked issue; add `updated`.
- An issue with a planned change, whose `updated` is later than `jiraAt`, has its changelog read: `POST /rest/api/3/changelog/bulkfetch` with the keys and the field ids Headway syncs, falling back to `GET /rest/api/3/issue/{key}/changelog`.
  - Entries created after `jiraAt` mark their fields as **changed in Jira**.
  - The account is ignored: the user's own hand edits use the same account Headway syncs with.
- No `jiraAt` yet (records from earlier versions): use the record's write time if there is one. Otherwise treat the issue as having no Jira-side changes, as §5's first sync does today, and set `jiraAt` after this sync.

**Guarded.** Every kind of change a sync makes to an existing issue:
- every pushed field: summary, description and the other ADF text fields, dates, assignee, priority, story points, any custom field;
- labels (per label: a label removed in Jira is not re-added, and a label added in Jira was already kept);
- issue type, parent, sprint placement and backlog moves;
- the Done transition (reopened in Jira after Headway's last write → not re-closed);
- epic dates.

Creates and links are not guarded: they create new things.

**When something is guarded (option B):**
- The change is not sent. The record takes Headway's current value as settled for that field, so it isn't retried: the record's hash for that field becomes the current Headway hash.
- A later Headway edit to that field is a new change and is sent, again subject to the guard.
- The item gets a conflict entry: `meta.jira.conflicts[KEY] = { field: { jira: <display value>, at: <Jira change time>, by: <display name> } }`, shared in the document like `sent`.
- The entry clears when:
  - Headway's value for that field changes (the user edited it);
  - the user picks **Use Jira's value**;
  - the user picks **Keep Headway's value**, which dismisses it without sending.
- **Use Jira's value** writes Jira's value into Headway with no Jira write:
  - text fields via ADF → Headway HTML (a new `JR.adfToHtml`, the inverse of `JR.htmlToAdf`);
  - dates, assignee (matched by Jira user to the team's Jira mapping) and the others mapped back;
  - a field that cannot be mapped back offers only Keep.
- **Shown:**
  - a marker on the item in the detail panel, next to the Jira status pill: "Jira has a different ‹field›", with Jira's value, who changed it and when, plus the two buttons;
  - a count in the Jira menu ("3 items differ from Jira");
  - the sync result and the AI sync result list "Kept your Jira edit: HW-12 summary".
- Automatic sync behaves the same: nothing is ever overwritten.
- This replaces the earlier ruling that a Headway date change into another sprint overrides a hand move in Jira.

## 2. Sync history with Undo

**Journal.**
- Every sync that changes Jira appends one entry to a per-machine journal: localStorage `headway-jira-journal-v1`, keyed by document like the workstream filter. It is capped at 50 entries; the oldest drop off.
- Entry fields: `{ at, auto: bool, scope: workstreams|all, project, counts, created: [{key, kind, id}], links: [{id}], ops: [...] }`.
- Each op records the issue key, what Headway changed and its **before** value, read just before the write:
  - fields and type;
  - parent;
  - sprint (from the Sprint field);
  - status (name, for the transition back);
  - label adds and removes.
- `jiraAt` is recorded after the write.
- Before-values come from one extra `GET issue?fields=<the fields about to change>` per updated issue, batched through the JQL search.
- Size: descriptions can be large. Cap each entry at about 500 KB; beyond that, keep keys only, so undo can still delete creates and revert small fields, and the preview says so.

**UI.**
- Jira menu → **Sync history**: one row per entry with time, "automatic" or "manual", scope, and counts.
- **Undo** opens a preview listing exactly what it would do.
- **Undo applies, per op:**
  - **Revert the change**, if Jira's `updated` and changelog show nobody changed that field since `jiraAt`.
  - **Skip it and list it** ("changed in Jira since") otherwise.
- **Created issues:**
  - Deleted (`DELETE /rest/api/3/issue/{key}?deleteSubtasks=true`), only if Jira's `updated` is still the creation-time `jiraAt`: nobody touched it.
  - The preview has a checkbox, on by default, "Delete the N issues this sync created".
  - Issues that were touched, or a refused delete (no Delete permission), are unlinked in Headway and labelled `headway-undone` in Jira, and listed.
  - Undo is the user's own click, so this is not a silent deletion. Issues the sync created and someone touched are never deleted.
- **Links** created by the sync are deleted by id.
- **Headway side:**
  - Undo makes one commit: records go back to their before-state so the next sync doesn't redo the change, and the keys of deleted issues are cleared.
  - The Headway data itself (titles, dates) is not changed: Headway still holds its values, and the next sync would send them again.
  - So after an undo, the reverted fields are **marked settled**, like a guarded conflict. The next sync does not re-send them until someone edits them in Headway again.
- **Order:**
  - Only the most recent entry, or a chain of the most recent entries, can be undone. Older ones are view-only, because undoing out of order would fight later syncs.
  - The preview says "undo the 3 most recent syncs" when an older row is chosen.
- Undo itself is journaled, so it can be undone too.

## Constraints

- ES5, existing design tokens, Tauri desktop only for network calls.
- Tests use the existing Jira test fakes.
- Jira Cloud REST v3:
  - changelog bulk fetch needs only browse permission;
  - delete needs Delete Issues; a missing permission shows as a per-issue "kept, labelled" outcome.
- The guard adds no Jira writes, and its reads are bounded:
  - at most one changelog bulk call per 1000 issues;
  - only for issues with planned changes and a newer `updated`.

## Left to the builder

- Exact field-id mapping for the changelog (`fieldId`s for custom fields: the sync already discovers start date, story points and sprint).
- `adfToHtml` coverage, mirroring what `htmlToAdf` emits.
- Journal storage details within the 500 KB cap.
- Where in the detail panel the marker sits, within DESIGN.md.

## Status: paused (user, 2026-12-14) until the release after Story→Epic parenting and field mapping

### Builder check findings to resolve when resumed
**Questions for the user**
1. Should "Keep Headway's value" push Headway's value to Jira on purpose? Today it only dismisses.
2. A teammate's Headway sync looks like a Jira edit until their `sent` record arrives. Accept those false conflicts, or tell them apart (changelog `to` value vs the recorded hash)?
3. Existing records carry no write time. Is `meta.jira.lastSync` (local clock) acceptable as the first cutoff?

**Corrections to the design**
- `jiraAt` must be per field, not per issue. Otherwise a sync that changes another field moves the cutoff past an unprotected Jira edit, and a later Headway edit overwrites it.
- Record every changelog hit as a pending Jira-side change, even for fields with no planned change.
- Capture `jiraAt` inside `apply` with `GET /issue`, not the post-sync JQL refresh. JQL search is eventually consistent, skips epics, and its commitQuiet path bails.
- **Changelog bulkfetch:** check the `fieldIds` limit (possibly 10 per call) and paging. Parent's fieldId differs by project type.
- **False conflicts and races:** Jira Automation reacting to our writes causes false conflicts. Async bulk moves can change `updated` later. A hand edit between our write and the `updated` read is missed.
- "Use Jira's value" needs a fresh GET (the changelog `toString` is plain text).
- The journal cannot use localStorage at 50 × 500 KB. Use a total cap or Tauri file storage.
- Settled hashes live in shared `meta.jira.sent`, but the journal is per machine. Explain this to teammates. Undo must not restore `sent` records a teammate has since changed.
- Done is still read back from Jira silently. Keep it, as §5 says.
- Labels: diff the from/to lists per label.
- Status undo: if no transition back exists, list the issue as skipped.
