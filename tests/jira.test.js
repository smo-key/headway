/* Jira sync: discover, plan and apply against a fake client. Run: node tests/jira.test.js */
'use strict';
var RM = require('../js/core.js');
var JR = require('../js/jira.js');

var passed = 0, failed = 0;
function ok(cond, name) {
  if (cond) passed++;
  else { failed++; console.error('  ✗ ' + name); }
}
function eq(a, b, name) {
  if (JSON.stringify(a) === JSON.stringify(b)) passed++;
  else { failed++; console.error('  ✗ ' + name + '\n      got:  ' + JSON.stringify(a) + '\n      want: ' + JSON.stringify(b)); }
}

var state = RM.normalizeState({
  meta: { title: 'T', timelineStart: '2026-07-27', numWeeks: 20, weeksPerSprint: 2, sprintAnchor: '2026-07-27', sprintAnchorNum: 1,
    // a project saved with the older type set (Bug and Subtask at the story level)
    itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Story' },
      { key: 'bug', label: 'Bug', icon: 'bug', jira: 'Bug' }, { key: 'task', label: 'Task', icon: 'check-square', jira: 'Task' },
      { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Sub-task' }, { key: 'subtask', label: 'Subtask', icon: 'corner-down-right', jira: 'Sub-task' }],
    hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature', 'task'] }, { key: 'story', types: ['story', 'subtask', 'bug'] }] },
    priorityScheme: 'levels', jira: { project: 'HW', pushStories: true } },
  phases: [{ id: 'p1', name: 'Pilot Phase' }],
  team: [{ id: 'm1', name: 'Alice Rivera' }, { id: 'm2', name: 'Bob Stone' }],
  epicJira: { 'Known Epic': 'HW-1' },
  items: [
    { id: 'a', num: 1, phaseId: 'p1', feature: 'Alpha', epic: 'Known Epic', workstream: 'Data', size: 'M', priority: 'H', type: 'bug',
      startDay: 0, durDays: 5, assignees: ['m1'], description: '<p>First</p><p>Second line</p>',
      stories: [{ id: 's1', title: 'Story one', num: 10, done: false, assignees: ['m2'], type: 'subtask' }, { id: 's2', title: 'Story two', num: 11, jiraKey: 'HW-20', done: false, type: 'bug' }] },
    { id: 'b', num: 2, phaseId: 'p1', feature: 'Beta', epic: 'New Epic', jiraKey: 'HW-10', deps: [1], deadline: '2026-09-01',
      startDay: 12, durDays: 5, done: false, stories: [] },
    { id: 'c', num: 3, phaseId: 'p1', feature: 'Gamma', jiraKey: 'HW-99', stories: [] },
    { id: 'd', num: 5, phaseId: 'p1', feature: 'Delta', jiraKey: 'HW-30', done: true, startDay: 5, durDays: 5, epic: 'Known Epic',
      stories: [{ id: 's3', title: 'Story three', num: 12, deps: [11], done: true }] },
    { id: 'm', num: 4, phaseId: 'p1', feature: 'Launch', milestone: true, startDay: 15, durDays: 0, deps: [1], jiraKey: 'HW-77', stories: [] }
  ]
});
var cfg = JR.cfgOf(state, { site: 'x.atlassian.net', email: 'e', token: 't' });
var S = RM.slotsOf(state.meta);

console.log('— adf');
var doc = JR.adf('First\nsecond\n\nThird');
eq(doc.content.length, 2, 'blank lines split paragraphs');
eq(doc.content[0].content.map(function (n) { return n.type; }), ['text', 'hardBreak', 'text'], 'single newlines become hard breaks');
eq(JR.adf('').content, [], 'empty text is an empty doc');

console.log('— resolveTypes');
var projTypes = [{ name: 'Epic', hierarchyLevel: 1 }, { name: 'Story' }, { name: 'Bug' }, { name: 'Sub-task', subtask: true }];
var rt = JR.resolveTypes(projTypes, state);
eq(rt.byKey.epic.name, 'Epic', 'epic resolves by name');
eq(rt.byKey.bug.name, 'Bug', 'bug resolves by name');
eq(rt.byKey.story, { name: 'Sub-task', subtask: true }, 'story type resolves to Sub-task and is flagged subtask');
eq(rt.byKey.task.name, 'Story', 'a missing feature-level type falls back to Story');
ok(rt.notes.some(function (n) { return /Task.*not in the project.*Story/.test(n); }), 'fallback is noted');
var rt2 = JR.resolveTypes([{ name: 'Epic', hierarchyLevel: 1 }, { name: 'Task' }], state);
eq(rt2.byKey.subtask, { name: 'Task', subtask: false }, 'no subtask type in the project: story-level types fall back to Task');
eq(JR.resolveTypes([], state).known, false, 'empty project type list is unknown');

console.log('— discovery helpers');
var sf = JR.findStartField([
  { id: 'duedate', name: 'Due date', schema: { type: 'date' } },
  { id: 'customfield_10015', name: 'Start date', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker', schema: { type: 'date' } }
], '');
eq(sf, { id: 'customfield_10015', name: 'Start date' }, 'Start date is found by name');
eq(JR.findStartField([], 'customfield_1'), { id: 'customfield_1', name: 'customfield_1' }, 'a configured field id wins');
eq(JR.findStartField([{ id: 'x', name: 'Other', schema: { type: 'date' } }], ''), null, 'no Start date field reads as null');
eq(JR.pickUser([{ accountId: 'u1', displayName: 'Alice Rivera' }, { accountId: 'u2', displayName: 'Alice River' }], 'alice rivera').accountId, 'u1', 'exact display-name match wins');
eq(JR.pickUser([{ accountId: 'u3', displayName: 'Bobby Stone' }], 'Bob Stone').accountId, 'u3', 'a sole candidate is accepted');
eq(JR.pickUser([{ accountId: 'u4', displayName: 'A' }, { accountId: 'u5', displayName: 'B' }], 'Zed'), null, 'ambiguous results resolve to nobody');
eq(JR.pickUser([{ accountId: 'u6', displayName: 'Rivera, Alice (Contractor)' }, { accountId: 'u7', displayName: 'Alice Park' }], 'Alice Rivera').accountId, 'u6', 'every word of the name present in one candidate wins');
eq(JR.pickUser([{ accountId: 'u8', displayName: 'A. Rivera', emailAddress: 'alice.rivera@x.com' }, { accountId: 'u9', displayName: 'Bo' }], 'alice.rivera@x.com').accountId, 'u8', 'an email matches too');
eq(JR.peopleOf(state, cfg), ['Alice Rivera', 'Bob Stone'], 'people are the assignees of features and stories, milestones excluded');

console.log('— sprints');
eq(JR.sprintOfDay(state.meta, 0), 1, 'day 0 is in sprint 1');
eq(JR.sprintOfDay(state.meta, 12), 2, 'day 12 (week 3 of 5-day weeks) is in sprint 2');
eq(JR.sprintSpan(state.meta, 2), { num: 2, name: 'Sprint 2', start: '2026-08-10', end: '2026-08-23' }, 'a sprint spans two calendar weeks');

console.log('— fields');
var info = { remote: {}, types: rt, startField: 'customfield_10015',
  accounts: { 'Alice Rivera': 'acc-alice' }, board: { id: 7, name: 'HW board', sprints: [{ id: 501, name: 'Sprint 1', startDate: '2026-07-27T09:00:00.000Z', endDate: '2026-08-09T17:00:00.000Z', state: 'active' }] }, notes: [] };
var fa = JR.featureFields(state, RM.itemById(state, 'a'), cfg, 'HW-1', info);
eq(fa.project, { key: 'HW' }, 'project key from the document mapping');
eq(fa.issuetype, { name: 'Bug' }, 'a Bug item resolves to the Bug issue type');
eq(fa.parent, { key: 'HW-1' }, 'parent is the epic key');
eq(fa.priority, { name: 'High' }, 'levels priority maps to Jira names');
ok(fa.labels.indexOf('ws-data') !== -1 && fa.labels.indexOf('phase-pilot-phase') !== -1 && fa.labels.indexOf('size-m') !== -1, 'labels carry workstream, phase and size');
eq(fa.customfield_10015, '2026-07-27', 'start date lands in the discovered Start date field');
eq(fa.duedate, '2026-07-31', 'end of the bar is the due date');
eq(fa.assignee, { accountId: 'acc-alice' }, 'the first assignee becomes the Jira assignee');
ok(!fa.description.content.some(function (p) { return p.content.some(function (n) { return /Stories:/.test(n.text); }); }),
  'story checklist stays out of the description when stories sync on their own');
var fb = JR.featureFields(state, RM.itemById(state, 'b'), cfg, null, info);
eq(fb.issuetype, { name: 'Story' }, 'a default-type feature resolves to Story');
eq(fb.duedate, '2026-09-01', 'a deadline wins as the due date');
ok(!fb.parent, 'no epic key, no parent');
ok(!fb.assignee, 'no assignee, no Jira assignee');
// tags become plain slugged labels on both levels
{
  var tSt = RM.clone(state);
  RM.setTags(tSt, RM.itemById(tSt, 'a'), ['Tech Debt', 'q3']);
  RM.setTags(tSt, RM.itemById(tSt, 'a').stories[0], ['Story Tag']);
  var tf = JR.featureFields(tSt, RM.itemById(tSt, 'a'), cfg, 'HW-1', info);
  ok(tf.labels.indexOf('tech-debt') !== -1 && tf.labels.indexOf('q3') !== -1, 'feature tags push as slugged labels');
  var ts = JR.storyFields(tSt, RM.itemById(tSt, 'a'), RM.itemById(tSt, 'a').stories[0], cfg, 'HW-5', info);
  ok(ts.labels.indexOf('story-tag') !== -1, 'story tags push as slugged labels');
}
var fs1 = JR.storyFields(state, RM.itemById(state, 'a'), RM.itemById(state, 'a').stories[0], cfg, 'HW-5', info);
eq(fs1.issuetype, { name: 'Sub-task' }, 'a Subtask story resolves to Sub-task');
eq(fs1.customfield_10015, '2026-07-27', 'a story without its own timeline takes the feature’s start');
eq(fs1.duedate, '2026-07-31', '…and the feature’s end');
ok(!fs1.assignee, 'a story assignee with no Jira match stays unassigned');
var fs2 = JR.storyFields(state, RM.itemById(state, 'a'), RM.itemById(state, 'a').stories[1], cfg, 'HW-5', info);
eq(fs2.issuetype, { name: 'Bug' }, 'a Bug story resolves to Bug');
eq(fs2.assignee, { accountId: 'acc-alice' }, 'a story with no assignee of its own inherits the feature’s');

console.log('— plan');
info.remote = { 'HW-10': { summary: 'Beta', done: true, status: 'Done' }, 'HW-20': { summary: 'Story two', done: false, status: 'To Do' }, 'HW-99': null,
  'HW-30': { summary: 'Delta', done: false, status: 'In Progress' } };
eq(JR.epicSpan(state, 'Known Epic'), { start: '2026-07-27', end: '2026-08-07' }, 'an epic spans its features’ first start to last end');
eq(JR.epicSpan(state, 'Nope'), null, 'an epic with nothing scheduled has no span');
var fe = JR.epicFields('Known Epic', cfg, info, state);
eq([fe.customfield_10015, fe.duedate], ['2026-07-27', '2026-08-07'], 'epic fields carry the rolled-up dates');
var plan = JR.plan(state, cfg, info);
eq(plan.epics.map(function (e) { return e.name; }), ['New Epic'], 'only epics without a key are created');
eq(plan.features.map(function (f) { return f.id; }), ['a'], 'features without a key are created; the milestone is not');
eq(plan.milestones.map(function (m) { return m.num + ':' + m.key; }), ['4:HW-77'], 'milestones are listed, never synced');
eq(plan.stories.map(function (s) { return s.id; }), ['s1', 's3'], 'stories without a key are created');
eq(plan.updates.map(function (u) { return u.key; }).sort(), ['HW-1', 'HW-10', 'HW-20', 'HW-30'], 'keyed items, stories and epics are updated; the milestone’s key is left alone');
var epicUpd = plan.updates.filter(function (u) { return u.kind === 'epic'; })[0];
eq([epicUpd.key, epicUpd.fields.duedate], ['HW-1', '2026-08-07'], 'a known epic gets its rolled-up dates refreshed');
eq(plan.transitions.map(function (t) { return t.kind + ':' + (t.key || t.id); }), ['feature:HW-30', 'story:s3'],
  'Headway-done issues Jira still shows open are transitioned; a new done story is too');
ok(!plan.updates[0].fields.project && !plan.updates[0].fields.issuetype, 'updates drop project and issue type');
eq(plan.pulls.map(function (p) { return p.key + ':' + p.done; }), ['HW-10:true'], 'a Done status in Jira pulls back as done');
eq(plan.missing.map(function (m) { return m.key; }), ['HW-99'], 'keys Jira does not know are reported, not updated');
eq(plan.links.filter(function (l) { return !l.story; }).length, 1, 'one feature dependency link planned (the milestone’s dependency is dropped)');
ok(plan.links.some(function (l) { return l.story && l.blockerId === 's2' && l.blockedId === 's3'; }),
  'a story dependency is planned as a link between the two stories');
eq(plan.people, { total: 2, unresolved: ['Bob Stone'] }, 'people summary names who did not match');
eq(plan.sprints.create, [{ num: 2, name: 'Sprint 2', start: '2026-08-10', end: '2026-08-23' }], 'a Headway sprint with no Jira sprint is created');
eq(plan.sprints.assign.map(function (a) { return a.ref.kind + ':' + a.ref.id + '→' + a.num + (a.sprintId ? '#' + a.sprintId : ''); }),
  ['feature:a→1#501', 'feature:b→2', 'feature:d→1#501'],
  'scheduled features are placed; sub-task stories follow their parent; the date-less Bug story (not a subtask) is unscheduled, not in its feature’s sprint; the milestone is skipped');
eq(plan.counts, { create: 4, update: 4, link: 2, pull: 1, missing: 1, done: 2, retype: 0, sprintsCreate: 1, sprintAssign: 3, sprintBacklog: 0, catchUp: 0 }, 'counts summarise the plan');
eq(plan.sprints.backlog, [], 'no record of a sprint placement: nothing goes to the backlog');
eq(JR.keysOf(state, cfg), ['HW-20', 'HW-10', 'HW-99', 'HW-30'], 'keysOf lists every linked key except milestones');
var planNoBoard = JR.plan(state, cfg, { remote: info.remote, types: info.types, startField: null, accounts: {}, board: null });
eq(planNoBoard.sprints, null, 'no board, no sprint work');
ok(!planNoBoard.features[0].fields.customfield_10015, 'no Start date field, no start date');

var pa = plan.features.filter(function (f) { return f.id === 'a'; })[0];
eq(pa.fields.issuetype.name, 'Bug', 'a Bug feature is created as Bug');
var ps1 = plan.stories.filter(function (s) { return s.id === 's1'; })[0];
eq(ps1.fields.issuetype.name, 'Sub-task', 'a Subtask story is created as Sub-task');
ok(ps1.nest === true, 'subtask stories nest');

console.log('— workstream filter');
var wsState = RM.normalizeState({
  meta: { title: 'W', timelineStart: '2026-07-27', numWeeks: 20, jira: { project: 'HW', pushStories: true } },
  phases: [{ id: 'p1', name: 'P' }],
  epicJira: { Shared: 'HW-2' },
  items: [
    { id: 'a', num: 1, phaseId: 'p1', feature: 'A', workstream: 'Data', epic: 'Shared', deps: ['e', 'f'], startDay: 0, durDays: 5,
      stories: [{ id: 'sa', num: 11, title: 'sa', deps: [14, 15] }] },
    { id: 'd', num: 2, phaseId: 'p1', feature: 'D', workstream: 'Data', jiraKey: 'HW-31', startDay: 5, durDays: 5, stories: [] },
    { id: 'e', num: 3, phaseId: 'p1', feature: 'E', workstream: 'Web', epic: 'Shared', jiraKey: 'HW-40', startDay: 20, durDays: 10,
      stories: [{ id: 'se', num: 14, title: 'se', jiraKey: 'HW-41' }] },
    { id: 'f', num: 4, phaseId: 'p1', feature: 'F', workstream: 'Web', stories: [{ id: 'sf', num: 15, title: 'sf' }] },
    { id: 'g', num: 6, phaseId: 'p1', feature: 'G', stories: [] }
  ]
});
var wsCfg = JR.cfgOf(wsState, {});
wsCfg.workstreams = ['Data'];
var wsRemote = { 'HW-31': { summary: 'D', done: false }, 'HW-40': { summary: 'E', done: true, status: 'Done' }, 'HW-41': { summary: 'se', done: false } };
var wsPlan = JR.plan(wsState, wsCfg, { remote: wsRemote });
var wsIds = wsPlan.features.concat(wsPlan.updates).filter(function (x) { return x.kind === 'feature'; }).map(function (x) { return x.id; }).sort();
eq(wsIds, ['a', 'd'], 'plan with workstreams [Data]: only Data features are created or updated');
ok(!wsPlan.features.concat(wsPlan.updates, wsPlan.stories, wsPlan.pulls, wsPlan.transitions, wsPlan.missing).some(function (x) {
  return ['e', 'f', 'g', 'se', 'sf'].indexOf(x.id) !== -1 || ['e', 'f', 'g'].indexOf(x.itemId) !== -1;
}), 'no plan entry for out-of-scope items or their stories');
ok(wsPlan.links.some(function (l) { return !l.story && l.blockerId === 'e' && l.blockedId === 'a' && l.blockerKey === 'HW-40'; }),
  'out-of-scope blocker with key links');
ok(!wsPlan.links.some(function (l) { return l.blockerId === 'f'; }), 'out-of-scope blocker without key is not linked');
ok(wsPlan.notes.some(function (n) { return n.indexOf('#4') !== -1 && n.indexOf('not synced yet') !== -1; }), 'out-of-scope blocker without key is noted');
ok(wsPlan.links.some(function (l) { return l.story && l.blockerId === 'se' && l.blockedId === 'sa' && l.blockerKey === 'HW-41'; }),
  'an out-of-scope story blocker with a key links');
ok(!wsPlan.links.some(function (l) { return l.blockerId === 'sf'; }) &&
  wsPlan.notes.some(function (n) { return n.indexOf('#15') !== -1 && n.indexOf('not synced yet') !== -1; }), 'an out-of-scope story blocker without a key is noted');
var sharedUpd = wsPlan.updates.filter(function (u) { return u.kind === 'epic' && u.title === 'Shared'; })[0];
ok(JR.epicSpan(wsState, 'Shared').end > RM.fmtISO(RM.spanEndDate(wsState.meta, 0, 5)), 'setup: e extends the Shared epic past a');
eq(sharedUpd && sharedUpd.fields.duedate, JR.epicSpan(wsState, 'Shared').end, 'epic dates cover whole plan');
ok(!wsPlan.pulls.some(function (p) { return p.id === 'e'; }), 'pulls only in scope');
var dfCfg = JR.cfgOf(wsState, {}); dfCfg.workstreams = [RM.defaultWsName(wsState)];
eq(wsState.items.filter(function (it) { return JR.inScope(wsState, dfCfg, it); }).map(function (it) { return it.id; }), ['g'], 'default workstream: only g in scope');
eq(JR.plan(wsState, dfCfg, { remote: wsRemote }).features.map(function (x) { return x.id; }), ['g'], 'default workstream: the plan creates only g');
eq(JR.wsOf(wsState, wsState.items[4]), RM.defaultWsName(wsState), 'wsOf an item without a workstream is the default');
eq(JR.wsOptions(wsState), ['Data', 'Web', RM.defaultWsName(wsState)], 'wsOptions lists workstreams in order, the default last');
eq(JR.normWsFilter(wsState, ['Data', 'Gone']), ['Data'], 'normWsFilter drops names no longer in the document');
eq(JR.normWsFilter(wsState, ['Gone']), null, 'normWsFilter falls back to all when nothing valid is left');
eq(JR.normWsFilter(wsState, null), null, 'normWsFilter of null is all');

// per-person filter storage (a stub localStorage; no HeadwayApp, so the docKey is 'local')
var lsData = {};
global.localStorage = {
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(lsData, k) ? lsData[k] : null; },
  setItem: function (k, v) { lsData[k] = String(v); },
  removeItem: function (k) { delete lsData[k]; }
};
eq(JR.WS_KEY, 'headway-jira-ws-v1', 'the filter storage key');
JR.saveWsFilter('d/p', ['Data']);
eq(JR.loadWsFilter('d/p'), ['Data'], 'a saved filter loads back for its docKey');
eq(JR.loadWsFilter('d/q'), null, 'another docKey has no filter');
eq(JSON.parse(lsData[JR.WS_KEY])['d/p'].ws, ['Data'], 'stored as { docKey: { ws } }');
JR.saveWsFilter('d/p', null);
ok(!('d/p' in JSON.parse(lsData[JR.WS_KEY])), 'saving null removes the entry');
eq(JR.cfgFor(wsState).workstreams, null, 'cfgFor without a saved filter syncs all workstreams');
JR.saveWsFilter('local', ['Gone']);
eq(JR.cfgFor(wsState).workstreams, null, 'cfgFor normalises a stale filter to all');
JR.saveWsFilter('local', ['Web', 'Data']);
var fCfg = JR.cfgFor(wsState);
eq(fCfg.workstreams, ['Web', 'Data'], 'cfgFor reads the filter for the open document');
var shState = RM.clone(wsState);
shState.meta.jira.syncedHash = 'doc-hash';
eq(JR.syncedHash(shState, fCfg), null, 'a filtered syncedHash reads the local entry, not the document');
var fFp = JR.fingerprint(shState, fCfg.workstreams);
JR.markSynced(fCfg, fFp);
eq(JR.syncedHash(shState, fCfg), fFp, 'markSynced records the filtered fingerprint locally');
eq(shState.meta.jira.syncedHash, 'doc-hash', 'a filtered sync leaves meta.jira.syncedHash alone');
eq(JR.loadWsFilter('local'), ['Web', 'Data'], 'markSynced keeps the saved filter');
eq(JR.syncedHash(shState, JR.cfgOf(shState, {})), 'doc-hash', 'an unfiltered syncedHash reads the document');
// a filter cleared or changed while a filtered sync ran is not brought back
JR.saveWsFilter('local', null);
JR.markSynced(fCfg, 'late-fp', shState);
eq(JR.loadWsFilter('local'), null, 'markSynced does not bring back a filter cleared mid-sync');
JR.saveWsFilter('local', ['Web']);
JR.markSynced(fCfg, 'late-fp', shState);
eq(JSON.parse(lsData[JR.WS_KEY]).local, { ws: ['Web'], synced: null }, '…nor records against a filter changed mid-sync');
JR.saveWsFilter('local', ['Data', 'Web', 'Gone']);
JR.markSynced(fCfg, 'same-fp', shState);
eq(JSON.parse(lsData[JR.WS_KEY]).local, { ws: ['Data', 'Web', 'Gone'], synced: 'same-fp' }, 'the same filter (order and stale names aside) records');
JR.saveWsFilter('local', ['Web', 'Data']);
JR.saveWsFilter('local', null);
eq(JR.cfgFor(wsState).workstreams, null, 'clearing the filter syncs all again');

// the Sync dialog's ticked list
var wsAll = JR.wsFilterHtml(wsState, null);
ok(/data-jr-ws-all[^>]*checked/.test(wsAll), 'list null: All workstreams is checked');
var wsBoxes = wsAll.match(/<input[^>]*data-jr-ws="[^"]*"[^>]*>/g) || [];
eq(wsBoxes.length, 3, 'one box per workstream (the default is used by g)');
ok(wsBoxes.every(function (b) { return / disabled/.test(b); }), 'list null: the per-workstream boxes are disabled');
var wsSome = JR.wsFilterHtml(wsState, ['Web']);
ok(!/data-jr-ws-all[^>]*checked/.test(wsSome), 'a list: All is unchecked');
var someBoxes = wsSome.match(/<input[^>]*data-jr-ws="[^"]*"[^>]*>/g) || [];
ok(someBoxes.every(function (b) { return !/ disabled/.test(b); }), 'a list: the boxes are enabled');
eq(someBoxes.filter(function (b) { return / checked/.test(b); }).map(function (b) { return b.match(/data-jr-ws="([^"]*)"/)[1]; }), ['Web'],
  'a list: exactly its workstreams are checked');
var noDf = RM.clone(wsState);
noDf.items = noDf.items.filter(function (it) { return it.workstream; });
ok((JR.wsFilterHtml(noDf, null).match(/data-jr-ws="/g) || []).length === 2, 'the unused default workstream is not listed');
ok(JR.wsFilterHtml(noDf, [RM.defaultWsName(noDf)]).indexOf('data-jr-ws="' + RM.defaultWsName(noDf) + '"') !== -1,
  'the default workstream is listed while the filter names it');
ok(JR.wsFilterHtml(RM.normalizeState({ meta: { title: 'x' }, items: [{ id: 'z', num: 1, feature: '<b>', workstream: 'A&B' }] }), null)
  .indexOf('A&amp;B') !== -1, 'workstream names are escaped');
ok(JR.keysOf(wsState, wsCfg).indexOf('HW-40') === -1 && JR.keysOf(wsState, wsCfg).indexOf('HW-31') !== -1, 'keysOf is scoped to the filter');
ok(JR.keysOf(wsState, JR.cfgOf(wsState, {})).indexOf('HW-40') !== -1, 'keysOf without a filter keeps every key');
var pplState = RM.clone(wsState);
pplState.team = [{ id: 'm1', name: 'Ann' }, { id: 'm2', name: 'Ben' }];
pplState.items[0].assignees = ['m1']; pplState.items[2].assignees = ['m2'];
eq(JR.peopleOf(pplState, wsCfg), ['Ann'], 'peopleOf is scoped to the filter');
eq(JR.fingerprint(wsState), JR.fingerprint(wsState, null), 'fingerprint compat: no scope equals null scope');
var wsE = RM.clone(wsState); wsE.items[2].feature = 'E renamed';
ok(JR.fingerprint(wsE) !== JR.fingerprint(wsState), 'a change to e changes the unscoped fingerprint');
eq(JR.fingerprint(wsE, ['Data']), JR.fingerprint(wsState, ['Data']), '…but not the [Data] fingerprint');
var wsA = RM.clone(wsState); wsA.items[0].feature = 'A renamed';
ok(JR.fingerprint(wsA, ['Data']) !== JR.fingerprint(wsState, ['Data']), 'a change to a changes the [Data] fingerprint');

console.log('— apply');
var calls = [];
var nextKey = 100;
var client = {
  get: function (p) {
    calls.push(['GET', p]);
    if (/\/transitions$/.test(p)) return Promise.resolve({ transitions: [{ id: '11', to: { statusCategory: { key: 'indeterminate' } } }, { id: '31', to: { statusCategory: { key: 'done' } } }] });
    return Promise.resolve({});
  },
  post: function (p, b) {
    calls.push(['POST', p, b]);
    if (p === '/rest/api/3/issue/bulk') {
      return Promise.resolve({ issues: b.issueUpdates.map(function () { return { key: 'HW-' + (nextKey++) }; }), errors: [] });
    }
    if (p === '/rest/agile/1.0/sprint') return Promise.resolve({ id: 777, name: b.name });
    return Promise.resolve({});
  },
  put: function (p, b) { calls.push(['PUT', p, b]); return Promise.resolve(null); }
};
JR.apply(plan, client, null).then(function (result) {
  eq(result.epicKeys, { 'New Epic': 'HW-100' }, 'epic created first');
  eq(result.itemKeys, { a: 'HW-101' }, 'feature keyed');
  eq(result.storyKeys, { s1: 'HW-102', s3: 'HW-103' }, 'stories keyed');
  var creates = calls.filter(function (c) { return c[1] === '/rest/api/3/issue/bulk'; });
  eq(creates.length, 3, 'three bulk-create rounds: epics, features, stories');
  eq(creates[2][2].issueUpdates[0].fields.parent, { key: 'HW-101' }, 'the new story parents to the freshly created feature');
  var upd = calls.filter(function (c) { return c[0] === 'PUT'; });
  eq(upd.map(function (c) { return c[1]; }).sort(), ['/rest/api/3/issue/HW-1', '/rest/api/3/issue/HW-10', '/rest/api/3/issue/HW-20', '/rest/api/3/issue/HW-30'], 'linked issues and the epic are updated in place');
  var trans = calls.filter(function (c) { return c[0] === 'POST' && /\/transitions$/.test(c[1]); }).map(function (c) { return c[1].replace(/.*issue\//, '') + '=' + c[2].transition.id; }).sort();
  eq(trans, ['HW-103/transitions=31', 'HW-30/transitions=31'], 'done issues take the transition that leads to the Done category');
  eq(result.transitioned, 2, 'transition count');
  var updB = upd.filter(function (c) { return c[1] === '/rest/api/3/issue/HW-10'; })[0];
  eq(updB[2].fields.parent, { key: 'HW-100' }, 'an updated feature gets its newly created epic as parent');
  var links = calls.filter(function (c) { return c[1] === '/rest/api/3/issueLink'; });
  eq(links.length, 2, 'the feature dependency and the story dependency each became a link');
  eq(links[0][2].outwardIssue, { key: 'HW-101' }, 'the dependency (blocker) is the outward issue');
  eq(links[0][2].inwardIssue, { key: 'HW-10' }, 'the dependent is the inward issue');
  ok(links.some(function (c) { return JSON.stringify(c[2].outwardIssue) === '{"key":"HW-20"}' && JSON.stringify(c[2].inwardIssue) === '{"key":"HW-103"}'; }),
    'the story link resolves the keyed blocker and the freshly created dependent');
  var sprintCreate = calls.filter(function (c) { return c[1] === '/rest/agile/1.0/sprint'; });
  eq(sprintCreate.length, 1, 'one sprint created');
  eq(sprintCreate[0][2].originBoardId, 7, 'on the project’s board');
  ok(/^2026-08-10T/.test(sprintCreate[0][2].startDate) && /^2026-08-23T/.test(sprintCreate[0][2].endDate), 'with Headway’s sprint dates');
  var moves = calls.filter(function (c) { return /\/rest\/agile\/1.0\/sprint\/\d+\/issue$/.test(c[1]); }).map(function (c) { return c[1].replace(/.*sprint\//, '') + ':' + c[2].issues.join(','); }).sort();
  eq(moves, ['501/issue:HW-101,HW-30', '777/issue:HW-10'], 'issues land in the matching existing sprint and the newly created one');
  eq(result.sprintsCreated, 1, 'sprint created count');
  eq(result.sprintAssigned, 3, 'sprint placement count');
  eq(result.created, 4, 'created count');
  eq(result.updated, 4, 'updated count');
  eq(result.errors, [], 'no errors');

  var s2 = RM.clone(state);
  JR.applyToState(s2, plan, result, info);
  eq(RM.itemById(s2, 'a').jiraKey, 'HW-101', 'feature key lands on the item');
  eq(RM.itemById(s2, 'a').stories[0].jiraKey, 'HW-102', 'story key lands on the story');
  eq(s2.epicJira['New Epic'], 'HW-100', 'epic key lands in epicJira');
  eq(RM.itemById(s2, 'b').done, true, 'done pulled from Jira');
  eq(s2.meta.jira.accounts, { 'Alice Rivera': 'acc-alice' }, 'matched accounts are remembered in the document');
  var s6 = RM.clone(state); s6.meta.jira.accounts = { 'Bob Stone': 'acc-bob' };
  eq(JR.plan(s6, cfg, { remote: {}, types: info.types, startField: null, accounts: { 'Bob Stone': 'acc-bob', 'Alice Rivera': null }, board: null }).stories[0].fields.assignee,
    { accountId: 'acc-bob' }, 'a hand-picked account from Setup is used as the assignee');

  // a field Jira refuses is dropped and the batch retried once
  var calls3 = [];
  var client3 = {
    post: function (p, b) {
      calls3.push([p, b]);
      if (p === '/rest/api/3/issue/bulk') {
        var bad = b.issueUpdates.some(function (u) { return u.fields.customfield_10015; });
        if (bad) {
          return Promise.resolve({ issues: [], errors: b.issueUpdates.map(function (u, i) {
            return { failedElementNumber: i, elementErrors: { errorMessages: [], errors: { customfield_10015: "Field 'customfield_10015' cannot be set. It is not on the appropriate screen, or unknown." } } };
          }) });
        }
        return Promise.resolve({ issues: b.issueUpdates.map(function (x, i) { return { key: 'Y-' + i }; }), errors: [] });
      }
      return Promise.resolve({ id: 1 });
    },
    put: function () { return Promise.resolve(null); },
    get: function (p) { return Promise.resolve(/transitions$/.test(p) ? { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] } : {}); }
  };
  var plan3 = JR.plan(state, cfg, info);
  return JR.apply(plan3, client3, null).then(function (r3) {
    eq(r3.droppedFields, ['customfield_10015'], 'the refused field is reported');
    eq(r3.itemKeys, { a: 'Y-0' }, 'the feature is created on the retry without it');
    ok(r3.errors.length === 0, 'a dropped field is not an error by itself');
    var bulk = calls3.filter(function (c) { return c[0] === '/rest/api/3/issue/bulk'; });
    ok(bulk.length === 4, 'epics, features (twice: refused, then retried), stories');
    ok(!bulk[3][1].issueUpdates[0].fields.customfield_10015, 'later rounds skip the refused field too');
  }).then(function () {
    // a failed element in a bulk response is reported and skipped
    var client2 = {
      post: function (p, b) {
        if (p === '/rest/api/3/issue/bulk') {
          if (b.issueUpdates[0].fields.issuetype.name === 'Epic') {
            return Promise.resolve({ issues: [], errors: [{ failedElementNumber: 0, elementErrors: { errorMessages: ['nope'], errors: {} } }] });
          }
          return Promise.resolve({ issues: b.issueUpdates.map(function (x, i) { return { key: 'X-' + i }; }), errors: [] });
        }
        return Promise.resolve({ id: 2 });
      },
      put: function () { return Promise.resolve(null); }, get: function () { return Promise.resolve({}); }
    };
    var plan2 = JR.plan(state, cfg, info);
    return JR.apply(plan2, client2, null).then(function (r2) {
      ok(r2.errors.some(function (e) { return /New Epic: nope/.test(e); }), 'bulk element errors name the failed entry');
      eq(r2.epicKeys, {}, 'the failed epic gets no key');
      eq(r2.itemKeys, { a: 'X-0' }, 'later rounds still create');
    });
  });
}).then(function () {
  console.log('— discover');
  var seen = [];
  var dclient = {
    get: function (p) {
      seen.push(p);
      if (/^\/rest\/api\/3\/project\//.test(p)) return Promise.resolve({ issueTypes: [{ name: 'Epic', hierarchyLevel: 1 }, { name: 'Story' }, { name: 'Bug' }, { name: 'Sub-task', subtask: true }] });
      if (p === '/rest/api/3/field') return Promise.resolve([{ id: 'customfield_10015', name: 'Start date', custom: 'x', schema: { type: 'date' } }]);
      if (/user\/assignable/.test(p)) return Promise.resolve(/Alice/.test(decodeURIComponent(p)) ? [{ accountId: 'acc-alice', displayName: 'Alice Rivera' }] : []);
      if (/\/rest\/agile\/1.0\/board\?/.test(p)) return Promise.resolve({ values: [{ id: 7, name: 'HW board' }] });
      if (/\/board\/7\/sprint/.test(p)) return Promise.resolve({ values: [{ id: 501, name: 'Sprint 1', startDate: '2026-07-27T00:00:00Z', endDate: '2026-08-09T00:00:00Z' }], isLast: true });
      if (/\/rest\/api\/3\/issue\/HW-99/.test(p)) { var e = new Error('nf'); e.status = 404; return Promise.reject(e); }
      if (/\/rest\/api\/3\/issue\//.test(p)) return Promise.resolve({ fields: { summary: 's', status: { name: 'Done', statusCategory: { key: 'done' } } } });
      return Promise.resolve({});
    }
  };
  return JR.discover(dclient, state, cfg, null).then(function (inf) {
    eq(inf.types.byKey.story.name, 'Sub-task', 'types come from the project');
    eq(inf.startField, 'customfield_10015', 'the Start date field is found');
    eq(inf.accounts, { 'Alice Rivera': 'acc-alice', 'Bob Stone': null }, 'people are looked up per name');
    eq(inf.accountNames['Alice Rivera'], 'Alice Rivera', 'the matched display name is kept for the settings page');
    eq(inf.board.id, 7, 'the Scrum board is found');
    eq(inf.board.sprints.length, 1, 'its sprints are listed');
    eq(inf.remote['HW-99'], null, 'a missing key reads as null');
    eq(inf.remote['HW-10'].done, true, 'a linked issue’s done state is read');
    ok(!seen.some(function (p) { return /HW-77/.test(p); }), 'the milestone’s key is never fetched');
  });
}).then(function () {
  console.log('— client');
  eq(JR.siteUrl('x.atlassian.net/'), 'https://x.atlassian.net', 'site url gets a scheme and loses the slash');
  var seen = [];
  JR.fetchImpl = function (url, opts) {
    seen.push([url, opts]);
    return Promise.resolve({ ok: false, status: 400, text: function () { return Promise.resolve('{"errorMessages":["bad"],"errors":{"summary":"required"}}'); } });
  };
  return JR.client({ site: 'x.atlassian.net', email: 'e', token: 't' }).post('/rest/api/3/issue', { a: 1 }).then(function () {
    ok(false, 'a 400 rejects');
  }, function (err) {
    eq(err.message, 'bad; summary: required', 'error messages come from the Jira body');
    eq(err.fields, ['summary'], 'the failing fields are named');
    eq(seen[0][0], 'https://x.atlassian.net/rest/api/3/issue', 'request goes to the site');
    ok(/^Basic /.test(seen[0][1].headers.Authorization), 'basic auth header');
  });
}).then(function () {
  console.log('— stories without a sub-task type');
  var flat = { remote: info.remote, types: { byKey: { epic: { name: 'Epic', subtask: false }, feature: { name: 'Story', subtask: false }, bug: { name: 'Bug', subtask: false }, task: { name: 'Task', subtask: false }, story: { name: 'Story', subtask: false }, subtask: { name: 'Story', subtask: false } }, known: true, notes: [] }, startField: null, accounts: {}, board: null, notes: [] };
  var pf = JR.plan(state, cfg, flat);
  ok(pf.stories.every(function (st) { return !st.fields.parent && st.nest === false; }), 'stories beside their feature carry no parent');
  eq(pf.storyLinks.length, 3, 'every unnested story (new or already keyed) is noted for a link to its feature');
  ok(pf.notes.some(function (n) { return /not a sub-task/.test(n); }), 'the preview explains why');

  console.log('— mixed nesting');
  var mixed = { remote: info.remote, types: rt, startField: null, accounts: {}, board: null, notes: [] };
  var pm = JR.plan(state, cfg, mixed);
  var bugStory = pm.updates.filter(function (u) { return u.id === 's2'; })[0];
  ok(bugStory && bugStory.kind === 'story', 'the Bug story (non-subtask) is planned');
  ok(pm.storyLinks.some(function (l) { return l.storyId === 's2'; }), 'a non-subtask story gets a feature link instead of a parent');
  ok(!pm.storyLinks.some(function (l) { return l.storyId === 's1'; }), 'a subtask story does not');

  var callsF = [];
  var nkF = 700;
  var clientF = {
    get: function (p) { return Promise.resolve(/transitions$/.test(p) ? { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] } : {}); },
    post: function (p, b) {
      callsF.push([p, b]);
      if (p === '/rest/api/3/issue/bulk') return Promise.resolve({ issues: b.issueUpdates.map(function () { return { key: 'F-' + (nkF++) }; }), errors: [] });
      return Promise.resolve({ id: 1 });
    },
    put: function () { return Promise.resolve(null); }
  };
  return JR.apply(pf, clientF, null).then(function (rf) {
    ok(Object.keys(rf.storyKeys).length === 2, 'both stories are created without a parent');
    var rel = callsF.filter(function (c) { return c[0] === '/rest/api/3/issueLink' && c[1].type.name === 'Relates'; });
    eq(rel.length, 2, 'each story is linked to its feature with Relates');
    eq(rf.storyLinked, 2, 'story link count');
    ok(!rf.errors.length, 'no errors');
  }).then(function () {
    // Jira refusing the parent at create time: retried without it, then linked
    var callsR = [];
    var nkR = 800;
    var clientR = {
      get: function (p) { return Promise.resolve(/transitions$/.test(p) ? { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] } : {}); },
      post: function (p, b) {
        callsR.push([p, b]);
        if (p === '/rest/api/3/issue/bulk') {
          var issues = [], errors = [];
          b.issueUpdates.forEach(function (x, i) {
            if (x.fields.parent && x.fields.issuetype.name === 'Sub-task') errors.push({ status: 400, failedElementNumber: i, elementErrors: { errorMessages: [], errors: { parent: 'Please select valid parent issue.', parentId: 'Please select valid parent issue.' } } });
            else issues.push({ key: 'R-' + (nkR++) });
          });
          return Promise.resolve({ issues: issues, errors: errors });
        }
        return Promise.resolve({ id: 1 });
      },
      put: function () { return Promise.resolve(null); }
    };
    var pr = JR.plan(state, cfg, info);
    return JR.apply(pr, clientR, null).then(function (rr) {
      ok(Object.keys(rr.storyKeys).length === 2, 'stories Jira would not nest are created on a second try without the parent');
      var rel = callsR.filter(function (c) { return c[0] === '/rest/api/3/issueLink' && c[1].type.name === 'Relates'; });
      eq(rel.length, 2, 'and linked to their features');
      ok(rr.errors.length === 1 && /could not nest/.test(rr.errors[0]), 'one summary problem explains the fallback');
      ok(!rr.errors.some(function (e) { return /Please select valid parent/.test(e); }), 'the raw parent errors are not repeated per story');
    });
  });
}).then(function () {
  console.log('— error text');
  eq(JR.errText({ a: 1 }), '{"a":1}', 'an object error is shown as JSON, never [object Object]');
  eq(JR.errText('plain'), 'plain', 'a string error passes through');
  eq(JR.errText(new Error('boom')), 'boom', 'an Error shows its message');
  eq(JR.bodyMessages({ errorMessages: [], errors: [{ status: 400, failedElementNumber: 0, elementErrors: { errorMessages: [], errors: { customfield_10015: 'Field cannot be set' } } }] }),
    ['item 1: customfield_10015: Field cannot be set'], 'a bulk 400 body lists each element’s errors');
  eq(JR.bodyMessages({ errors: { summary: { nested: true } } }), ['summary: {"nested":true}'], 'object-valued errors are still readable');
  // a transport that rejects with a bare string (the Tauri plugin does) becomes an Error
  JR.fetchImpl = function () { return Promise.reject('url not allowed on the configured scope: https://x'); };
  return JR.client({ site: 'x.atlassian.net', email: 'e', token: 't' }).get('/rest/api/3/myself').then(function () {
    ok(false, 'a transport rejection rejects');
  }, function (err) {
    ok(err instanceof Error && /not allowed/.test(err.message), 'transport strings become Errors with their text');
  }).then(function () {
    // a bulk create where every element fails comes back as a 400 with the
    // errors[] body: the refused field is dropped and the batch retried
    var seenBulk = 0;
    JR.fetchImpl = function (url, opts) {
      if (/issue\/bulk$/.test(url)) {
        seenBulk += 1;
        var b = JSON.parse(opts.body);
        var bad = b.issueUpdates.some(function (x) { return x.fields.customfield_10015; });
        if (bad) {
          return Promise.resolve({ ok: false, status: 400, text: function () { return Promise.resolve(JSON.stringify({ issues: [], errors: b.issueUpdates.map(function (x, i) {
            return { status: 400, failedElementNumber: i, elementErrors: { errorMessages: [], errors: { customfield_10015: "Field 'customfield_10015' cannot be set. It is not on the appropriate screen, or unknown." } } };
          }) })); } });
        }
        return Promise.resolve({ ok: true, status: 201, text: function () { return Promise.resolve(JSON.stringify({ issues: b.issueUpdates.map(function (x, i) { return { key: 'Z-' + i }; }), errors: [] })); } });
      }
      if (/\/transitions$/.test(url) && opts.method === 'GET') return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve('{"transitions":[{"id":"31","to":{"statusCategory":{"key":"done"}}}]}'); } });
      return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve('{"id":5}'); } });
    };
    var c = JR.client({ site: 'x.atlassian.net', email: 'e', token: 't' });
    var p4 = JR.plan(state, cfg, info);
    return JR.apply(p4, c, null).then(function (r4) {
      eq(r4.droppedFields, ['customfield_10015'], 'a 400-with-elements bulk failure still drops the refused field');
      ok(r4.itemKeys.a === 'Z-0', 'and the retry creates the feature');
      ok(!r4.errors.some(function (e) { return /object Object/.test(e); }), 'no [object Object] anywhere in the problems');
      ok(seenBulk >= 3, 'epics, features (refused then retried), stories');
      JR.fetchImpl = null;
    });
  });
}).then(function () {
  console.log('— status');
  var f1 = JR.fingerprint(state);
  eq(JR.fingerprint(RM.clone(state)), f1, 'fingerprint is deterministic');
  var s3 = RM.clone(state); s3.items[0].feature = 'Alpha renamed';
  ok(JR.fingerprint(s3) !== f1, 'a title change alters the fingerprint');
  var s5 = RM.clone(state); s5.items[4].feature = 'Launch moved';
  eq(JR.fingerprint(s5), f1, 'milestone edits do not count as sync changes');
  var s4 = RM.clone(state); s4.meta.jira.lastSync = '2026-09-07T00:00:00Z';
  eq(JR.fingerprint(s4), f1, 'sync bookkeeping in meta.jira does not alter the fingerprint');
  // deps are stored by id now, but the fingerprint hashes their NUMBERS (the
  // display form) exactly as v1.0.13 did: a doc synced with v1.0.13 still
  // reads clean after its deps migrate to ids (ac098f73:117 = v1.0.13's own
  // JR.fingerprint over this document, recorded from c3e8da5).
  // The value moved deliberately with the ADF description format (spec §4:
  // every document resyncs once): 7a60a53b:122 is that same v1.0.13 string
  // plus the "\nadf1" format token (117 + 5), so deps still hash by number.
  // It moved once more in the same release (Task 7) so a type change retypes:
  // 82ac68d6:201 adds each item's and story's type (3 × "feature"+sep,
  // "story"+sep: +30) and the type mapping line
  // "\nepic=Epic,feature=Story,story=Sub-task,task=Task" (+49).
  // And once more with field mapping (fm1): 0ab8876c:285 is that string plus
  // "\nfm1", one line per item (num, AC, custom values, story sizes), the
  // scope columns, the size scales, the field map and the refused fields —
  // every document resyncs once so text moves to its matched Jira field.
  var v113 = RM.normalizeState({ meta: { title: 'T', timelineStart: '2026-07-27', numWeeks: 20 }, phases: [{ id: 'p1', name: 'P' }],
    items: [{ id: 'a', num: 1, phaseId: 'p1', feature: 'Alpha', jiraKey: 'HW-1', startDay: 0, durDays: 5 },
      { id: 'b', num: 2, phaseId: 'p1', feature: 'Beta', jiraKey: 'HW-2', deps: [1], stories: [{ id: 's1', num: 3, title: 'one', jiraKey: 'HW-3' }] },
      { id: 'c', num: 4, phaseId: 'p1', feature: 'Gamma', deps: [2, 1] }] });
  eq(v113.items[2].deps, ['b', 'a'], 'setup: the v1.0.13 deps migrated to ids');
  eq(JR.fingerprint(v113), '0ab8876c:285', 'a v1.0.13-shaped doc hashes its deps by number after the migration (plus the adf1 token, types, type mapping and the fm1 field-mapping lines)');
  eq(JR.status(state).kind, 'off', 'no credentials on this machine reads as off');
  JR.hasCreds = function () { return true; };
  eq(JR.status(state).kind, 'never', 'credentials + project but no sync yet');
  s4.meta.jira.syncedHash = f1;
  eq(JR.status(s4).kind, 'clean', 'matching fingerprint reads as clean');
  s4.items[0].done = true;
  eq(JR.status(s4).kind, 'dirty', 'an edit after the sync reads as dirty');
  s4.meta.jira.lastErrors = 2;
  eq(JR.status(s4).kind, 'error', 'problems in the last sync read as error');
  eq(JR.status(s4).linked, 3, 'linked feature count excludes the milestone');
}).then(function () {
  console.log('— jira csv story deps');
  var JX = require('../js/export-jira.js');
  var xrows = JX.rows(state, { features: true, stories: true });
  var xs3 = xrows.filter(function (r) { return r['Summary'] === 'Story three'; })[0];
  eq(xs3['Blocked By'], 'HW-20', 'a story row lists the Jira keys of its story dependencies');
  var xs1 = xrows.filter(function (r) { return r['Summary'] === 'Story one'; })[0];
  eq(xs1['Blocked By'], '', 'a story with no dependencies leaves Blocked By blank');
}).then(function () {
  console.log('— auto-sync');
  var base = RM.clone(state);
  base.meta.jira = { project: 'HW', pushStories: true, site: 'https://x.atlassian.net' };
  JR.hasCreds = function () { return true; };
  var unlinked = RM.clone(base);
  unlinked.epicJira = {};
  unlinked.items.forEach(function (it) { it.jiraKey = null; it.stories.forEach(function (st) { st.jiraKey = null; }); });
  eq(JR.autoDue(unlinked), null, 'nothing linked to Jira yet: nothing is due');
  ok(!!JR.autoDue(base), 'one linked item is enough, even without a completed sync');
  base.meta.jira.lastSync = '2026-09-07T00:00:00Z';
  base.meta.jira.syncedHash = JR.fingerprint(base);
  eq(JR.autoDue(base), null, 'in sync: nothing is due');
  base.items[0].feature = 'Alpha v2';
  var due = JR.autoDue(base);
  ok(due && due === JR.fingerprint(base), 'a change after a successful sync is due');
  base.meta.jira.auto = false;
  eq(JR.autoDue(base), null, 'the toggle turns it off');
  base.meta.jira.auto = true;
  JR.autoFailedHash = due;
  eq(JR.autoDue(base), null, 'a failed automatic run waits for the next change');
  JR.autoFailedHash = null;
  JR.job = { progress: 'x' };
  eq(JR.autoDue(base), null, 'nothing is due while a sync runs');
  JR.job = null;

  // a whole automatic run through a fake app + fake Jira
  var doc = base, labels = [], toasts = [];
  globalThis.HeadwayApp = { ai: { hasDoc: function () { return true; }, state: function () { return RM.clone(doc); },
    commit: function (label, fn) { labels.push(label); var s = RM.clone(doc); fn(s); doc = s; } },
    toast: function (m) { toasts.push(m); } };
  JR.loadCreds = function () { return { site: 'https://x.atlassian.net', email: 'e', token: 't' }; };
  var nk = 300;
  JR.fetchImpl = function (url, opts) {
    var path = url.replace('https://x.atlassian.net', '');
    function reply(status, body) { return Promise.resolve({ ok: status < 300, status: status, text: function () { return Promise.resolve(body == null ? '' : JSON.stringify(body)); } }); }
    if (/^\/rest\/api\/3\/project\//.test(path)) return reply(200, { issueTypes: [{ name: 'Epic', hierarchyLevel: 1 }, { name: 'Story' }, { name: 'Bug' }, { name: 'Sub-task', subtask: true }] });
    if (path === '/rest/api/3/field') return reply(200, [{ id: 'customfield_10015', name: 'Start date', schema: { type: 'date' } }]);
    if (/user\/assignable/.test(path)) return reply(200, []);
    if (/\/rest\/agile\/1.0\/board\?/.test(path)) return reply(200, { values: [] });
    if (/\/rest\/api\/3\/issue\/HW-99/.test(path)) return reply(404, { errorMessages: ['nope'] });
    if (/\/transitions$/.test(path) && opts.method === 'GET') return reply(200, { transitions: [{ id: '31', to: { statusCategory: { key: 'done' } } }] });
    if (opts.method === 'GET' && /\/rest\/api\/3\/issue\//.test(path)) return reply(200, { fields: { summary: 's', status: { name: 'To Do', statusCategory: { key: 'new' } } } });
    if (/issue\/bulk$/.test(path)) { var b = JSON.parse(opts.body); return reply(201, { issues: b.issueUpdates.map(function () { return { key: 'HW-' + (nk++) }; }), errors: [] }); }
    if (opts.method === 'PUT') return reply(204, null);
    return reply(201, null);
  };
  var goodFetch = JR.fetchImpl;
  return JR.autoTick().then(function (ran) {
    ok(ran === true, 'the tick ran a sync');
    ok(labels[labels.length - 1] === 'jira sync', 'the result was committed');
    ok(RM.itemById(doc, 'a').jiraKey, 'the unlinked feature got its key');
    eq(doc.meta.jira.syncedHash, JR.fingerprint(doc), 'the document is in sync afterwards');
    eq(toasts.length, 0, 'a clean automatic run says nothing');
    eq(JR.autoDue(doc), null, 'nothing more is due');
    return JR.autoTick();
  }).then(function (ran2) {
    ok(ran2 === false, 'the next tick does nothing');
    JR.fetchImpl = function () { return Promise.reject('network down'); };
    doc.items[0].feature = 'Alpha v3';
    return JR.autoTick();
  }).then(function (ran3) {
    ok(ran3 === false && /auto-sync failed: network down/.test(toasts[toasts.length - 1] || ''), 'a failed automatic run reports the real error');
    eq(JR.autoDue(doc), null, '…and does not retry until the next change');
    doc.items[0].feature = 'Alpha v4';
    ok(!!JR.autoDue(doc), 'a new change makes it due again');
    // a filtered run: scoped fingerprint, recorded on this machine only
    JR.fetchImpl = goodFetch;
    JR.autoFailedHash = null;
    JR.saveWsFilter('local', ['Data']);
    eq(JR.autoDue(doc), JR.fingerprint(doc, ['Data']), 'a filtered auto-sync is due on the scoped fingerprint');
    var docHash = doc.meta.jira.syncedHash;
    return JR.autoTick().then(function (ran4) {
      ok(ran4 === true, 'the filtered tick ran');
      eq(doc.meta.jira.syncedHash, docHash, 'a filtered sync never writes meta.jira.syncedHash');
      eq(JR.syncedHash(doc, JR.cfgFor(doc)), JR.fingerprint(doc, ['Data']), 'it records the scoped fingerprint locally');
      eq(JR.status(doc).kind, 'clean', 'the status reads the filtered scope as clean');
      eq(JR.status(doc).ws, ['Data'], 'the status carries the filter');
      eq(JR.autoDue(doc), null, 'nothing more is due in scope');
      RM.itemById(doc, 'b').feature = 'Beta elsewhere';
      eq(JR.autoDue(doc), null, 'a change outside the filter is not due');
      JR.saveWsFilter('local', null);
      ok(!!JR.autoDue(doc), 'with the filter cleared the document hash applies again');
      JR.fetchImpl = null;
      delete globalThis.HeadwayApp;
    });
  });
}).then(function () {
  console.log('— apply: out-of-scope blocker key');
  var lcalls = [];
  var lclient = {
    get: function () { return Promise.resolve({}); },
    post: function (p, b) {
      lcalls.push([p, b]);
      if (p === '/rest/api/3/issue/bulk') return Promise.resolve({ issues: b.issueUpdates.map(function (u, i) { return { key: 'NEW-' + i }; }), errors: [] });
      return Promise.resolve({});
    },
    put: function () { return Promise.resolve(null); }
  };
  return JR.apply(JR.plan(wsState, wsCfg, { remote: wsRemote }), lclient, null).then(function () {
    var outs = lcalls.filter(function (c) { return c[0] === '/rest/api/3/issueLink'; }).map(function (c) { return c[1].outwardIssue.key; });
    ok(outs.indexOf('HW-40') !== -1 && outs.indexOf('HW-41') !== -1, 'apply links to an out-of-scope blocker by its existing key');
  });
}).then(function () {
  console.log('— retype on resync');
  var rtState = RM.normalizeState({
    meta: { title: 'R', timelineStart: '2026-07-27', numWeeks: 20,
      itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Story' },
        { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Sub-task' }],
      hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story'] }] },
      jira: { project: 'HW', pushStories: true } },
    phases: [{ id: 'p1', name: 'P' }],
    items: [{ id: 'b', num: 1, phaseId: 'p1', feature: 'Beta', workstream: 'Data', type: 'feature', jiraKey: 'HW-10',
      stories: [{ id: 'x', num: 2, title: 'Ex', type: 'story', jiraKey: 'HW-11' }] }]
  });
  var rtCfg = JR.cfgOf(rtState, {});
  var rtTypes = JR.resolveTypes([{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' },
    { id: '12', name: 'Sub-task', subtask: true }], rtState);
  eq(rtTypes.byKey.feature.id, '10', 'resolveTypes keeps the resolved type id');
  function rtInfo(r10, r11) {
    return { remote: { 'HW-10': r10, 'HW-11': r11 || { summary: 'Ex', done: false, type: 'Sub-task', typeId: '12', subtask: true } },
      types: rtTypes, startField: null, accounts: {}, board: null, notes: [] };
  }
  var asTask = { summary: 'Beta', done: false, type: 'Task', typeId: '11', subtask: false };
  var rp = JR.plan(rtState, rtCfg, rtInfo(asTask));
  eq(rp.retypes.map(function (r) { return { key: r.key, from: r.from, to: r.to }; }), [{ key: 'HW-10', from: 'Task', to: 'Story' }], 'retype planned when the mapped type differs');
  eq(rp.retypes[0] && [rp.retypes[0].kind, rp.retypes[0].toId, rp.retypes[0].toSubtask, rp.retypes[0].fromSubtask, rp.retypes[0].parentKey], ['feature', '10', false, false, null], 'retype carries ids and sub-task flags');
  eq(rp.counts.retype, 1, 'counts.retype');
  eq(JR.plan(rtState, rtCfg, rtInfo({ summary: 'Beta', done: false, type: 'story', typeId: '10', subtask: false })).retypes, [], 'same type, different case → no retype');
  eq(JR.plan(rtState, rtCfg, rtInfo({ summary: 'Beta', done: false }, { summary: 'Ex', done: false })).retypes, [], 'remote without type info (older fetch) → no retype');
  var outCfg = JR.cfgOf(rtState, {}); outCfg.workstreams = ['Web'];
  eq(JR.plan(rtState, outCfg, rtInfo(asTask)).retypes, [], 'out of filter → no retype');

  JR.MOVE_POLL_MS = 0;
  function rtClient(opts) {
    var calls = [], polls = 0;
    return { calls: calls,
      get: function (p) {
        calls.push(['GET', p]);
        if (p.indexOf('/rest/api/3/bulk/queue/') === 0) { polls += 1; return Promise.resolve(polls < 2 ? { status: 'RUNNING' } : (opts.queue || { status: 'COMPLETE' })); }
        return Promise.resolve({});
      },
      post: function (p, b) {
        calls.push(['POST', p, b]);
        if (p === '/rest/api/3/bulk/issues/move') return Promise.resolve({ taskId: 'T1' });
        return Promise.resolve({});
      },
      put: function (p, b) {
        calls.push(['PUT', p, b]);
        if (opts.rejectTypePut && b.fields.issuetype) { var e = new Error('cannot change type'); e.status = 400; return Promise.reject(e); }
        return Promise.resolve(null);
      } };
  }
  var fetched = [];
  var fclient = { get: function (p) {
    fetched.push(p);
    return Promise.resolve({ fields: { summary: 'Beta', status: { name: 'To Do', statusCategory: { key: 'new' } }, issuetype: { id: '11', name: 'Task', subtask: false } } });
  } };
  var c1 = rtClient({});
  return JR.fetchRemote(fclient, ['HW-10']).then(function (remote) {
    ok(/fields=summary,status,issuetype,parent$/.test(fetched[0]), 'fetchRemote asks for the issue type');
    eq([remote['HW-10'].type, remote['HW-10'].typeId, remote['HW-10'].subtask], ['Task', '11', false], 'fetchRemote stores type, typeId, subtask');
    return JR.apply(JR.plan(rtState, rtCfg, rtInfo(asTask)), c1, null);
  }).then(function (res) {
    var puts = c1.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-10'; });
    eq(puts[0] && puts[0][2], { fields: { issuetype: { id: '10' } } }, 'apply standard↔standard: the type PUT goes first');
    ok(puts.length === 2 && !puts[1][2].fields.issuetype, '…then the field update');
    eq(res.retyped, 1, 'result.retyped');
    ok(!c1.calls.some(function (c) { return c[1] === '/rest/api/3/bulk/issues/move'; }), 'no bulk move when the edit works');
    var c2 = rtClient({ rejectTypePut: true });
    return JR.apply(JR.plan(rtState, rtCfg, rtInfo(asTask)), c2, null).then(function (res2) {
      var mv = c2.calls.filter(function (c) { return c[1] === '/rest/api/3/bulk/issues/move'; });
      eq(mv.length, 1, 'apply falls back to bulk move');
      eq(mv[0] && mv[0][2], { sendBulkNotification: false, targetToSourcesMapping: { 'HW,10': { inferClassificationDefaults: true, inferFieldDefaults: true,
        inferStatusDefaults: true, inferSubtaskTypeDefault: true, issueIdsOrKeys: ['HW-10'] } } }, 'bulk move body');
      eq(c2.calls.filter(function (c) { return c[1] === '/rest/api/3/bulk/queue/T1'; }).length, 2, 'queue polled until COMPLETE');
      eq(res2.retyped, 1, 'bulk move counts as retyped');
      eq(res2.errors, [], 'no errors on a completed move');
      var c3 = rtClient({});
      var flatStory = { summary: 'Ex', done: false, type: 'Story', typeId: '10', subtask: false };
      return JR.apply(JR.plan(rtState, rtCfg, rtInfo({ summary: 'Beta', done: false, type: 'Story', typeId: '10', subtask: false }, flatStory)), c3, null).then(function (res3) {
        ok(!c3.calls.some(function (c) { return c[0] === 'PUT' && c[2].fields.issuetype; }), 'sub-task boundary: no type PUT');
        var mv3 = c3.calls.filter(function (c) { return c[1] === '/rest/api/3/bulk/issues/move'; });
        eq(mv3.length === 1 && Object.keys(mv3[0][2].targetToSourcesMapping), ['HW,12,HW-10'], 'sub-task boundary goes straight to bulk move, with the parent key');
        eq(mv3.length === 1 && mv3[0][2].targetToSourcesMapping['HW,12,HW-10'].issueIdsOrKeys, ['HW-11'], '…moving the story');
        eq(res3.retyped, 1, 'sub-task move counted');
        var c4 = rtClient({ rejectTypePut: true, queue: { status: 'COMPLETE', failedAccessibleIssues: { '10010': ['Not allowed'] }, invalidOrInaccessibleIssueCount: 0 } });
        return JR.apply(JR.plan(rtState, rtCfg, rtInfo(asTask)), c4, null).then(function (res4) {
          eq(res4.retyped, 0, 'failed bulk move is not counted');
          ok(res4.errors.some(function (e) { return e.indexOf('HW-10 Beta: could not change type Task → Story: ') === 0 && /Not allowed/.test(e); }), 'failed bulk move is an error line');
          ok(c4.calls.some(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-10' && !c[2].fields.issuetype; }) && res4.updated === 2, 'sync continues with the updates');
          var c5 = rtClient({ rejectTypePut: true, queue: { status: 'FAILED' } });
          return JR.apply(JR.plan(rtState, rtCfg, rtInfo(asTask)), c5, null).then(function (res5) {
            ok(res5.errors.some(function (e) { return /could not change type Task → Story: .*FAILED/.test(e); }), 'a FAILED task is an error line');
            ok(res5.errors.some(function (e) { return /could not change type Task → Story: cannot change type; the bulk move also failed: .*FAILED/.test(e); }),
              'edit refused and bulk move failed: the error line carries both reasons');
            // a story retyped out of sub-task nesting loses its parent in the
            // move: it is tied back to its feature with a Relates link
            var flatTypes = RM.clone(rtState);
            RM.itemTypes(flatTypes).forEach(function (t) { if (t.key === 'story') t.jira = 'Task'; });
            var ftInfo = rtInfo({ summary: 'Beta', done: false, type: 'Story', typeId: '10', subtask: false });
            ftInfo.types = JR.resolveTypes([{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' },
              { id: '12', name: 'Sub-task', subtask: true }], flatTypes);
            var ftPlan = JR.plan(flatTypes, JR.cfgOf(flatTypes, {}), ftInfo);
            eq(ftPlan.retypes.map(function (r) { return [r.key, r.fromSubtask, r.toSubtask]; }), [['HW-11', true, false]], 'setup: the story leaves sub-task nesting');
            var c6 = rtClient({});
            return JR.apply(ftPlan, c6, null).then(function (res6) {
              eq(res6.retyped, 1, 'setup: the move went through');
              var rel = c6.calls.filter(function (c) { return c[1] === '/rest/api/3/issueLink' && c[2].type.name === 'Relates'; });
              eq(rel.map(function (c) { return [c[2].outwardIssue.key, c[2].inwardIssue.key]; }), [['HW-10', 'HW-11']], 'a story retyped out of sub-task nesting is linked to its feature');
              eq(res6.storyLinked, 1, '…and counted');
              var c7 = rtClient({ queue: { status: 'FAILED' } });
              return JR.apply(JR.plan(flatTypes, JR.cfgOf(flatTypes, {}), ftInfo), c7, null).then(function () {
                ok(!c7.calls.some(function (c) { return c[1] === '/rest/api/3/issueLink'; }), 'a failed move links nothing');
              });
            }).then(function () { JR.MOVE_POLL_MS = 1000; });
          });
        });
      });
    });
  });
}).then(function () {
  console.log('— rich text to ADF');
  function T(text, marks) { var n = { type: 'text', text: text }; if (marks) n.marks = marks; return n; }
  function P() { return { type: 'paragraph', content: Array.prototype.slice.call(arguments) }; }
  var B = [{ type: 'strong' }];
  var fixtures = [];
  function conv(html) { var r = JR.htmlToAdf(html); fixtures.push(r); return r; }
  eq(conv('<p>The team gets <b>a repo</b>.</p>'), [P(T('The team gets '), T('a repo', B), T('.'))], 'bold inside a paragraph becomes a strong mark');
  eq(conv('<div><b>Includes</b></div><ul><li>ECT repos (ADR-029)<div><br></div></li><li><b>User groups:</b> ECT engineers</li></ul>'), [
    P(T('Includes', B)),
    { type: 'bulletList', content: [
      { type: 'listItem', content: [P(T('ECT repos (ADR-029)'))] },
      { type: 'listItem', content: [P(T('User groups:', B), T(' ECT engineers'))] }] }
  ], 'heading line + bullet list with bold lead-ins; the empty div is dropped');
  eq(conv('<ul><li>a<ul><li>b</li></ul></li></ul>'), [{ type: 'bulletList', content: [{ type: 'listItem', content: [
    P(T('a')), { type: 'bulletList', content: [{ type: 'listItem', content: [P(T('b'))] }] }] }] }], 'nested lists stay nested');
  eq(conv('<ul><li>a</li><ul><li>b</li></ul></ul>'), [{ type: 'bulletList', content: [{ type: 'listItem', content: [
    P(T('a')), { type: 'bulletList', content: [{ type: 'listItem', content: [P(T('b'))] }] }] }] }], 'a list directly inside a list nests under the previous item');
  eq(conv('<ul><ul><li>b</li></ul></ul>'), [{ type: 'bulletList', content: [{ type: 'listItem', content: [
    { type: 'paragraph', content: [] }, { type: 'bulletList', content: [{ type: 'listItem', content: [P(T('b'))] }] }] }] }],
    'a list directly inside a list with no item gets an item with an empty lead paragraph');
  eq(conv('<p><b>x</p><p>y</p>'), [P(T('x', B)), P(T('y'))], 'an unclosed mark ends at the block boundary');
  eq(conv('<ol><li>one</li></ol>'), [{ type: 'orderedList', content: [{ type: 'listItem', content: [P(T('one'))] }] }], 'ol becomes orderedList');
  eq(conv('<i>a</i> <em>b</em><u>c</u><s>d</s>'), [P(T('a', [{ type: 'em' }]), T(' '), T('b', [{ type: 'em' }]), T('c', [{ type: 'underline' }]), T('d', [{ type: 'strike' }]))],
    'i/em, u and s become em, underline and strike');
  eq(conv('<i>a</i><em>b</em>'), [P(T('ab', [{ type: 'em' }]))], 'neighbouring runs with the same marks merge');
  eq(conv('<b><i>x</i></b>'), [P(T('x', [{ type: 'strong' }, { type: 'em' }]))], 'nested marks combine on one text node');
  eq(conv('<p>line1<br>line2<br></p>'), [P(T('line1'), { type: 'hardBreak' }, T('line2'))], 'br is a hard break; a trailing br is dropped');
  eq(conv('see https://x.io/a.'), [P(T('see '), T('https://x.io/a', [{ type: 'link', attrs: { href: 'https://x.io/a' } }]), T('.'))], 'URLs become link marks');
  eq(conv('a &amp; b&nbsp;c'), [P(T('a & b c'))], 'entities are decoded');
  eq(conv('<span>t</span>'), [P(T('t'))], 'unknown tags are unwrapped');
  eq(conv('First\nsecond\n\nThird'), JR.adf('First\nsecond\n\nThird').content, 'plain text converts like JR.adf');
  eq(conv(''), [], 'empty string converts to nothing');
  eq(conv(null), [], 'null converts to nothing');
  eq(conv('<div><br></div>'), [], 'an empty block converts to nothing');
  eq(JR.adfDoc([P(T('x'))]), { type: 'doc', version: 1, content: [P(T('x'))] }, 'adfDoc wraps blocks in a doc');

  var rs = RM.clone(state);
  var ra = RM.itemById(rs, 'a');
  ra.description = '<p>Desc <b>bold</b></p>';
  ra.notes = '<ul><li>note one</li></ul>';
  var rf = JR.featureFields(rs, ra, cfg, null, info).description;
  fixtures.push(rf.content);
  eq(rf.content, [P(T('Desc '), T('bold', B)), { type: 'heading', attrs: { level: 3 }, content: [T('Notes')] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [P(T('note one'))] }] }], 'feature description: description blocks, then a Notes heading and the notes');
  ok(JSON.stringify(rf).indexOf('Notes:') === -1, 'no "Notes:" text line anywhere');
  var rst = ra.stories[0];
  rst.description = 'Story desc';
  rst.ac = '<p>Given <i>x</i></p>';
  var sfd = JR.storyFields(rs, ra, rst, cfg, null, info).description;
  fixtures.push(sfd.content);
  eq(sfd.content, [P(T('Story desc')), { type: 'heading', attrs: { level: 3 }, content: [T('Acceptance criteria')] },
    P(T('Given '), T('x', [{ type: 'em' }]))], 'story description: the ac section gets an Acceptance criteria heading');
  var cfgNo = JR.cfgOf(rs, {}); cfgNo.pushStories = false;
  ra.stories[1].done = true;
  var ck = JR.featureFields(rs, ra, cfgNo, null, info).description.content;
  fixtures.push(ck);
  eq(ck.slice(1, 3), [{ type: 'heading', attrs: { level: 3 }, content: [T('Stories')] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [P(T('☐ Story one'))] }, { type: 'listItem', content: [P(T('☑ Story two'))] }] }],
    'the story checklist is a Stories heading over a ☐/☑ bullet list');

  var fp0 = RM.clone(state); RM.itemById(fp0, 'a').description = '<p>make it work</p>';
  var fp1 = RM.clone(state); RM.itemById(fp1, 'a').description = '<p>make it <b>work</b></p>';
  ok(JR.fingerprint(fp0) !== JR.fingerprint(fp1), 'a formatting-only change alters the fingerprint');
  ok(JR.fingerprint(fp0, ['Data']) !== JR.fingerprint(fp1, ['Data']), '…and the workstream-scoped fingerprint');
  var empties = 0;
  (function walk(n) {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!n || typeof n !== 'object') return;
    if (n.type === 'text' && !n.text) empties++;
    if (n.content) walk(n.content);
  })(fixtures);
  eq(empties, 0, 'no ADF text node is empty');
}).then(function () {
  console.log('— last-sent record (spec §5)');
  var lsState = RM.normalizeState({
    meta: { title: 'L', timelineStart: '2026-07-27', numWeeks: 20, weeksPerSprint: 2, sprintAnchor: '2026-07-27', sprintAnchorNum: 1,
      jira: { project: 'HW', pushStories: true, site: 'https://x.atlassian.net' } },
    phases: [{ id: 'p1', name: 'P' }],
    epicJira: { Ep: 'HW-1' },
    items: [{ id: 'b', num: 1, phaseId: 'p1', feature: 'Beta', workstream: 'Data', size: 'M', epic: 'Ep', jiraKey: 'HW-10',
      startDay: 0, durDays: 5, stories: [] }]
  });
  var lsCfg = JR.cfgOf(lsState, {});
  var lsProj = [{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' }, { id: '13', name: 'Bug' },
    { id: '12', name: 'Sub-task', subtask: true }];
  function lsInfo(st, remote10) {
    return { remote: { 'HW-1': { summary: 'Ep', done: false, type: 'Epic', typeId: '1', subtask: false },
      'HW-10': remote10 || { summary: 'Beta', done: false, type: 'Story', typeId: '10', subtask: false } },
      types: JR.resolveTypes(lsProj, st), startField: 'customfield_10015', accounts: {}, notes: [],
      board: { id: 7, name: 'B', sprints: [{ id: 501, name: 'Sprint 1', startDate: '2026-07-27T09:00:00.000Z', endDate: '2026-08-09T17:00:00.000Z' },
        { id: 502, name: 'Sprint 2', startDate: '2026-08-10T09:00:00.000Z', endDate: '2026-08-23T17:00:00.000Z' }] } };
  }
  function lsClient(opts) {
    opts = opts || {};
    var calls = [], nk = 900;
    return { calls: calls,
      get: function (p) { calls.push(['GET', p]); return Promise.resolve({}); },
      post: function (p, b) {
        calls.push(['POST', p, b]);
        if (p === '/rest/api/3/issue/bulk') return Promise.resolve({ issues: b.issueUpdates.map(function () { return { key: 'HW-' + (nk++) }; }), errors: [] });
        if (opts.failSprint && /\/sprint\/\d+\/issue$/.test(p)) { var se = new Error('sprint refused'); se.status = 400; return Promise.reject(se); }
        return Promise.resolve({});
      },
      put: function (p, b) {
        calls.push(['PUT', p, b]);
        if (opts.failPut && p === '/rest/api/3/issue/' + opts.failPut && !b.fields.issuetype) { var e = new Error('bad request'); e.status = 400; return Promise.reject(e); }
        if (opts.failType && b.fields.issuetype) { var te = new Error('no'); te.status = 400; return Promise.reject(te); }
        return Promise.resolve(null);
      } };
  }
  function upd(p, key) { return p.updates.filter(function (u) { return u.key === key; })[0]; }
  function synced(st, plan, result) { var s = RM.clone(st); JR.applyToState(s, plan, result, null); return s; }

  eq(JR.hash('abc'), JR.hash('abc'), 'JR.hash is deterministic');
  ok(/^[0-9a-f]{8}$/.test(JR.hash('abc')) && JR.hash('abc') !== JR.hash('abd'), 'JR.hash is 8 hex digits and sensitive to its input');

  var p0 = JR.plan(lsState, lsCfg, lsInfo(lsState));
  var u0 = upd(p0, 'HW-10');
  ok(u0 && u0.fields.summary === 'Beta' && u0.fields.description && u0.fields.duedate && u0.fields.customfield_10015 && u0.fields.parent,
    'no record → full update (every field, as today)');
  ok(u0 && !('labels' in u0.fields), 'labels never travel as a field on an update');
  eq(u0 && u0.labelOps, { add: ['ws-data', 'phase-p', 'size-m'], remove: [] }, 'no record → labelOps.add is every label');
  eq(u0 && [u0.record.type, u0.record.sprint, u0.record.f.summary], ['Story', 1, JR.hash(JSON.stringify('Beta'))], 'the update carries the record to store');
  ok(!!upd(p0, 'HW-1'), 'no record → the epic dates are sent');
  var c0 = lsClient();
  return JR.apply(p0, c0, null).then(function (r0) {
    var put10 = c0.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-10'; })[0];
    eq(put10 && put10[2].update, { labels: [{ add: 'ws-data' }, { add: 'phase-p' }, { add: 'size-m' }] }, 'labels go as update ops');
    ok(r0.sent && r0.sent['HW-10'] && r0.sent['HW-1'], 'result.sent holds every issue that was fully updated');
    eq(r0.sent['HW-10'], u0.record, 'the stored record is the planned one when everything succeeded');
    var s1 = synced(lsState, p0, r0);
    eq(s1.meta.jira.sent['HW-10'].labels, ['ws-data', 'phase-p', 'size-m'], 'applyToState writes meta.jira.sent');
    eq(JR.fingerprint(s1), JR.fingerprint(lsState), 'fingerprint unchanged by meta.jira.sent');

    var p1 = JR.plan(s1, lsCfg, lsInfo(s1));
    ok(!upd(p1, 'HW-10'), 'record matches → no update entry');
    ok(!upd(p1, 'HW-1'), 'epic date update skipped when unchanged');
    eq([p1.counts.update, p1.counts.retype, p1.counts.sprintAssign], [0, 0, 0], 'record matches → nothing counted');

    var s2 = RM.clone(s1); RM.itemById(s2, 'b').feature = 'Beta 2';
    var u2 = upd(JR.plan(s2, lsCfg, lsInfo(s2)), 'HW-10');
    eq(u2 && u2.fields, { summary: 'Beta 2' }, 'only the changed field is sent');
    eq(u2 && u2.labelOps, { add: [], remove: [] }, '…and no label ops');

    var p3 = JR.plan(s1, lsCfg, lsInfo(s1, { summary: 'Edited in Jira', done: false, type: 'Story', typeId: '10', subtask: false }));
    ok(!upd(p3, 'HW-10'), 'Jira-only edits survive: no update when Headway is unchanged');

    var s4 = RM.clone(s1); RM.itemById(s4, 'b').size = 'L';
    var p4 = JR.plan(s4, lsCfg, lsInfo(s4));
    var u4 = upd(p4, 'HW-10');
    eq(u4 && [u4.fields, u4.labelOps], [{}, { add: ['size-l'], remove: ['size-m'] }], 'labels as ops: the difference from the last-sent labels');
    var c4 = lsClient();
    return JR.apply(p4, c4, null).then(function (r4) {
      var put = c4.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-10'; })[0];
      eq(put && put[2].update, { labels: [{ add: 'size-l' }, { remove: 'size-m' }] }, 'the PUT body carries update.labels');
      ok(put && !('labels' in put[2].fields), '…and no fields.labels');
      eq(r4.sent['HW-10'].labels, ['ws-data', 'phase-p', 'size-l'], 'the new label set is recorded');

      ok(!p1.sprints.assign.some(function (a) { return a.ref.id === 'b'; }), 'sprint unchanged → no move');
      var s5 = RM.clone(s1); RM.itemById(s5, 'b').startDay = 12;
      var p5 = JR.plan(s5, lsCfg, lsInfo(s5));
      eq(p5.sprints.assign.filter(function (a) { return a.ref.id === 'b'; }).map(function (a) { return a.num + '#' + a.sprintId; }), ['2#502'], 'sprint changed → move');
      ok(!!upd(p5, 'HW-1'), 'epic dates changed → the epic is updated');
      return JR.apply(p5, lsClient({ failSprint: true }), null).then(function (r5) {
        ok(r5.sent['HW-10'] && r5.sent['HW-10'].sprint === 1, 'a failed sprint move keeps the recorded sprint');
        ok(r5.sent['HW-10'].f.duedate === upd(p5, 'HW-10').record.f.duedate, '…while the fields that went through are recorded');
        return JR.apply(JR.plan(s5, lsCfg, lsInfo(s5)), lsClient(), null);
      }).then(function (r5b) {
        eq(r5b.sent['HW-10'].sprint, 2, 'a successful move records the new sprint');
      });
    }).then(function () {
      var jiraTask = { summary: 'Beta', done: false, type: 'Task', typeId: '11', subtask: false };
      eq(JR.plan(s1, lsCfg, lsInfo(s1, jiraTask)).retypes, [], 'retype only when the mapping changed: a type changed by hand in Jira survives');
      var s6 = RM.clone(s1);
      RM.itemTypes(s6).forEach(function (t) { if (t.key === 'feature') t.jira = 'Bug'; });
      ok(JR.fingerprint(s6) !== JR.fingerprint(s1), 'a type-mapping change alters the fingerprint');
      var s6b = RM.clone(s1); RM.itemById(s6b, 'b').type = 'task';
      ok(JR.fingerprint(s6b) !== JR.fingerprint(s1), 'an item type change alters the fingerprint');
      var p6 = JR.plan(s6, lsCfg, lsInfo(s6, jiraTask));
      eq(p6.retypes.map(function (r) { return r.key + ':' + r.from + '→' + r.to; }), ['HW-10:Task→Bug'], 'mapping changed → retype');
      eq(p6.counts.update, 0, 'a retype alone is not a field update');
      ok(!!upd(p6, 'HW-10'), '…but the issue keeps an entry so the new type is recorded');
      var c6 = lsClient();
      return JR.apply(p6, c6, null).then(function (r6) {
        eq(c6.calls.filter(function (c) { return c[0] === 'PUT'; }).map(function (c) { return c[2]; }), [{ fields: { issuetype: { id: '13' } } }],
          'only the type PUT goes out (no empty field update)');
        eq(r6.sent['HW-10'].type, 'Bug', 'the new type is recorded');
        eq(r6.updated, 0, 'nothing counted as updated');
        return JR.apply(JR.plan(s6, lsCfg, lsInfo(s6, jiraTask)), lsClient({ failType: true }), null);
      }).then(function (r6b) {
        eq(r6b.sent['HW-10'] && r6b.sent['HW-10'].type, 'Story', 'a failed retype keeps the recorded type');
      });
    }).then(function () {
      var s7 = RM.clone(s1); RM.itemById(s7, 'b').feature = 'Beta 7';
      var p7 = JR.plan(s7, lsCfg, lsInfo(s7));
      return JR.apply(p7, lsClient({ failPut: 'HW-10' }), null).then(function (r7) {
        ok(!('HW-10' in r7.sent), 'failed PUT not recorded');
        ok(r7.errors.some(function (e) { return /^HW-10 /.test(e); }), '…and reported');
        var s7b = synced(s7, p7, r7);
        eq(s7b.meta.jira.sent['HW-10'], s1.meta.jira.sent['HW-10'], 'the old record stays');
        eq(upd(JR.plan(s7b, lsCfg, lsInfo(s7b)), 'HW-10').fields, { summary: 'Beta 7' }, 'the next plan still sends the change');
      });
    }).then(function () {
      var s8 = RM.clone(s1);
      s8.items.push({ id: 'n', num: 2, phaseId: 'p1', feature: 'New one', workstream: 'Data', epic: 'Ep', startDay: 0, durDays: 5, stories: [], deps: ['b'] });
      s8 = RM.normalizeState(s8);
      var p8 = JR.plan(s8, lsCfg, lsInfo(s8));
      ok(!upd(p8, 'HW-10'), 'setup: the unchanged blocker has no update entry');
      var c8 = lsClient();
      return JR.apply(p8, c8, null).then(function (r8) {
        var nkey = r8.itemKeys.n;
        ok(!!nkey, 'setup: the new feature was created');
        ok(c8.calls.some(function (c) { return c[1] === '/rest/api/3/issueLink' && c[2].outwardIssue.key === 'HW-10' && c[2].inwardIssue.key === nkey; }),
          'a linked issue with nothing to update still resolves as a link end');
        var s8b = synced(s8, p8, r8);
        var rec = s8b.meta.jira.sent[nkey];
        eq(rec && rec.f.summary, JR.hash(JSON.stringify('New one')), 'creates are recorded');
        ok(rec && !('project' in rec.f) && !('issuetype' in rec.f) && !('labels' in rec.f), '…without project, type or labels among the fields');
        eq(rec && [rec.type, rec.sprint, rec.labels], ['Story', 1, ['ws-data', 'phase-p']], '…with the type, sprint and labels sent');
        var p8b = JR.plan(s8b, lsCfg, lsInfo(s8b));
        ok(!upd(p8b, nkey) && !p8b.sprints.assign.length, 'a created issue is not updated or moved on the next sync');
      });
    }).then(function () {
      // a field refused by one issue stays recorded for the issues that took it
      var refusal = { customfield_10015: "Field 'customfield_10015' cannot be set. It is not on the appropriate screen, or unknown." };
      function withItems(extra) {
        var st = RM.clone(lsState);
        extra.forEach(function (x) { st.items.push(Object.assign({ phaseId: 'p1', workstream: 'Data', startDay: 0, durDays: 5, stories: [], deps: [] }, x)); });
        return RM.normalizeState(st);
      }
      function info10(st) { var inf = lsInfo(st); inf.remote['HW-11'] = { summary: 'Gamma', done: false, type: 'Story', typeId: '10', subtask: false }; return inf; }
      var nk10 = 950;
      var c10 = { get: function () { return Promise.resolve({}); },
        post: function (p, b) {
          if (p !== '/rest/api/3/issue/bulk') return Promise.resolve({});
          // New B's screen has no Start date
          var issues = [], errors = [];
          b.issueUpdates.forEach(function (x, i) {
            if (x.fields.summary === 'New B' && x.fields.customfield_10015) errors.push({ failedElementNumber: i, elementErrors: { errorMessages: [], errors: refusal } });
            else issues.push({ key: 'HW-' + (nk10++) });
          });
          return Promise.resolve({ issues: issues, errors: errors });
        },
        // HW-11's screen has no Start date
        put: function (p, b) {
          if (p === '/rest/api/3/issue/HW-11' && b.fields.customfield_10015) { var e = new Error('refused'); e.status = 400; e.data = { errors: refusal }; return Promise.reject(e); }
          return Promise.resolve(null);
        } };
      var s10 = withItems([{ id: 'c', num: 2, feature: 'Gamma', jiraKey: 'HW-11' }]);
      var p10 = JR.plan(s10, lsCfg, info10(s10));
      var start = upd(p10, 'HW-10').record.f.customfield_10015, startVal = upd(p10, 'HW-10').fields.customfield_10015;
      return JR.apply(p10, c10, null).then(function (r10) {
        eq(r10.sent['HW-10'].f.customfield_10015, start, 'an update that took a field keeps its hash when a later issue refuses it');
        ok(r10.sent['HW-11'] && !('customfield_10015' in r10.sent['HW-11'].f), '…the issue that refused it does not record it');
        var s10b = synced(s10, p10, r10);
        var p10b = JR.plan(s10b, lsCfg, info10(s10b));
        ok(!upd(p10b, 'HW-10'), 'the next sync leaves the issue that took the field alone');
        eq(upd(p10b, 'HW-11') && upd(p10b, 'HW-11').fields, { customfield_10015: startVal }, '…and retries it only where it was refused');
        var s13 = withItems([{ id: 'n1', num: 3, feature: 'New A' }, { id: 'n2', num: 4, feature: 'New B' }]);
        var p13 = JR.plan(s13, lsCfg, info10(s13));
        return JR.apply(p13, c10, null).then(function (r13) {
          var kA = r13.itemKeys.n1, kB = r13.itemKeys.n2;
          ok(kA && kB, 'setup: both new features were created');
          eq(r13.sent[kA] && r13.sent[kA].f.customfield_10015, start, 'a create that took a field keeps its hash when another create refuses it');
          ok(r13.sent[kB] && !('customfield_10015' in r13.sent[kB].f), '…the refused create does not record it');
          eq(r13.sent[kA] && r13.sent[kA].owner, 'feature:n1', 'a create records its owner');
        });
      });
    }).then(function () {
      // a run that could not compute a field (no Start date field found) keeps its recorded hash
      var s11 = RM.clone(s1); RM.itemById(s11, 'b').feature = 'Beta 11';
      var inf11 = lsInfo(s11); inf11.startField = null;
      var p11 = JR.plan(s11, lsCfg, inf11);
      eq(upd(p11, 'HW-10').fields, { summary: 'Beta 11' }, 'setup: only the title goes');
      return JR.apply(p11, lsClient(), null).then(function (r11) {
        eq(r11.sent['HW-10'].f.customfield_10015, s1.meta.jira.sent['HW-10'].f.customfield_10015, 'a field absent from this run keeps its recorded hash');
        var s11b = synced(s11, p11, r11);
        ok(!upd(JR.plan(s11b, lsCfg, lsInfo(s11b)), 'HW-10'), 'the next normal sync sends nothing');
      });
    }).then(function () {
      // a record belongs to the item that made it
      eq(s1.meta.jira.sent['HW-10'].owner, 'feature:b', 'the record names its owner');
      eq(s1.meta.jira.sent['HW-1'].owner, 'epic:Ep', '…an epic too');
      var s12 = RM.clone(s1);
      RM.itemById(s12, 'b').jiraKey = null;
      s12.items.push({ id: 'z', num: 2, phaseId: 'p1', feature: 'Zed', workstream: 'Web', size: 'S', jiraKey: 'HW-10', stories: [], deps: [] });
      s12 = RM.normalizeState(s12);
      var u12 = upd(JR.plan(s12, lsCfg, lsInfo(s12)), 'HW-10');
      ok(u12 && u12.fields.summary === 'Zed' && u12.fields.description, 'a key relinked to another item is sent in full');
      eq(u12 && u12.labelOps, { add: ['ws-web', 'phase-p', 'size-s'], remove: [] }, '…and never removes the other item’s labels');
    }).then(function () {
      // auto-sync never changes issue types (spec §3): a retype alone is
      // nothing to do for an automatic run; a manual sync applies it
      var s9 = RM.clone(s1);
      s9.meta.jira.lastSync = '2026-12-01T00:00:00Z';
      s9.meta.jira.syncedHash = JR.fingerprint(s9);
      RM.itemTypes(s9).forEach(function (t) { if (t.key === 'feature') t.jira = 'Bug'; });
      var doc = s9, puts = [], writes = [], searches = 0, commits = [], quiets = [];
      globalThis.HeadwayApp = { ai: { hasDoc: function () { return true; }, state: function () { return RM.clone(doc); },
        commit: function (label, fn) { commits.push(label); var s = RM.clone(doc); fn(s); doc = s; },
        commitQuiet: function (label, fn) { quiets.push(label); var s = RM.clone(doc); fn(s); doc = s; return true; } }, toast: function () {} };
      JR.fetchImpl = function (url, opts) {
        var path = url.replace('https://x.atlassian.net', '');
        function reply(status, body) { return Promise.resolve({ ok: status < 300, status: status, text: function () { return Promise.resolve(body == null ? '' : JSON.stringify(body)); } }); }
        if (opts.method !== 'GET' && !/search\/jql$/.test(path)) writes.push(path);
        if (/search\/jql$/.test(path)) {
          searches += 1;
          return reply(200, { issues: JSON.parse(opts.body).jql.match(/HW-\d+/g).map(function (k) {
            return { key: k, fields: { status: { name: 'In Review', statusCategory: { key: 'indeterminate' } } } };
          }) });
        }
        if (/^\/rest\/api\/3\/project\//.test(path)) return reply(200, { issueTypes: lsProj });
        if (path === '/rest/api/3/field') return reply(200, [{ id: 'customfield_10015', name: 'Start date', schema: { type: 'date' } }]);
        if (/\/rest\/agile\/1.0\/board\?/.test(path)) return reply(200, { values: [] });
        if (opts.method === 'GET' && /\/issue\/HW-10\?/.test(path)) return reply(200, { fields: { summary: 'Beta', status: { name: 'To Do', statusCategory: { key: 'new' } }, issuetype: { id: '10', name: 'Story' } } });
        if (opts.method === 'GET' && /\/issue\/HW-1\?/.test(path)) return reply(200, { fields: { summary: 'Ep', status: { name: 'To Do', statusCategory: { key: 'new' } }, issuetype: { id: '1', name: 'Epic' } } });
        if (opts.method === 'PUT') { puts.push([path, JSON.parse(opts.body)]); return reply(204, null); }
        return reply(200, {});
      };
      ok(!!JR.autoDue(doc), 'setup: the mapping change makes auto-sync due');
      return JR.autoTick().then(function (ran) {
        ok(ran === true, 'the tick ran');
        eq(puts, [], 'auto-sync applies no type change');
        eq(writes, [], '…and sends nothing else: a retype alone is nothing to do');
        eq(doc.meta.jira.sent['HW-10'].type, 'Story', 'the recorded type is unchanged');
        eq(JR.autoDue(doc), null, 'the tick does not come back for it');
        eq([JR.status(doc).kind, JR.status(doc).label], ['dirty', 'Issue type changes waiting — sync to apply'], 'the status says type changes wait for a sync');
        // another machine (or this one after a restart) sees it from the document alone
        var elsewhere = JSON.parse(JSON.stringify(doc));
        eq(JR.status(elsewhere).label, 'Issue type changes waiting — sync to apply', 'a fresh status on the same document still says type changes wait');
        eq(JR.typesWaiting(elsewhere, JR.cfgOf(elsewhere, {})), 1, 'typesWaiting counts the one held issue');
        eq(elsewhere.meta.jira.retypesHeld, ['HW-10'], '…recorded in the document as the plan held it');
        eq(commits, [], '…through no undoable commit, so Ctrl-Z after the mapping edit undoes the edit (Round 3)');
        ok(quiets.indexOf('jira sync') !== -1, '…but the quiet one');
        // the mapping edit undone (the held list rides across undo): nothing waits
        var undone = JSON.parse(JSON.stringify(doc));
        RM.itemTypes(undone).forEach(function (t) { if (t.key === 'feature') t.jira = 'Story'; });
        eq(JR.typesWaiting(undone, JR.cfgOf(undone, {})), 0, 'mapping edit undone: the kept held list counts nothing (the type matches the record)');
        // a field change alongside: that is sent, the type still waits
        RM.itemById(doc, 'b').feature = 'Beta 9';
        return JR.autoTick();
      }).then(function () {
        ok(puts.length === 1 && !puts[0][1].fields.issuetype && puts[0][1].fields.summary === 'Beta 9', 'an automatic run sends the field change without the type');
        eq(doc.meta.jira.sent['HW-10'].type, 'Story', '…and still records the old type');
        eq(JR.status(doc).label, 'Issue type changes waiting — sync to apply', '…and the type change still waits');
        // a manual sync applies it — with auto-sync off, statuses are still
        // read once after it committed
        puts = [];
        searches = 0;
        doc.meta.jira.auto = false;
        var mcfg = JR.cfgFor(doc);
        return JR.discover(JR.client(JR.credsFor(doc)), doc, mcfg).then(function (info) {
          return JR.runSync(JR.plan(doc, mcfg, info), JR.client(JR.credsFor(doc)), info, { cfg: mcfg });
        });
      }).then(function () {
        eq(puts, [['/rest/api/3/issue/HW-10', { fields: { issuetype: { id: '13' } } }]], 'a manual sync applies the type change');
        eq(doc.meta.jira.sent['HW-10'].type, 'Bug', 'the retype is recorded');
        ok(JR.status(doc).kind === 'clean', 'nothing waits afterwards');
        eq(JR.typesWaiting(JSON.parse(JSON.stringify(doc)), JR.cfgOf(doc, {})), 0, '…on any machine');
        ok(!doc.meta.jira.retypesHeld, 'the manual sync cleared the held list');
        eq(searches, 1, 'a manual sync reads the statuses once after it committed');
        eq(doc.jiraStatus.status && doc.jiraStatus.status['HW-10'], { n: 'In Review', c: 'indeterminate' }, '…so the pill is current');
        eq(doc.meta.jira.lastCounts.retyped, 1, 'lastCounts keeps the retype count');
        ok(/1 issue type changed/.test(JR.status(doc).last), 'the "Last sync" summary names it: ' + JR.status(doc).last);
        var rb = {};
        JR.renderStatus(rb, doc);
        ok(!/ only\)/.test(rb.title), 'unfiltered: the tooltip names no workstreams');
        JR.saveWsFilter('local', ['Data']);
        JR.renderStatus(rb, doc);
        ok(/^[^·]+ \(Data only\) · /.test(rb.title), 'filtered: the tooltip names the workstreams: ' + rb.title);
        // a filtered automatic run with nothing else to do: the held list is
        // written quietly too (Round 3)
        RM.itemTypes(doc).forEach(function (t) { if (t.key === 'feature') t.jira = 'Task'; });
        doc.meta.jira.auto = true;
        commits = [];
        puts = [];
        ok(!!JR.autoDue(doc), 'filtered: due');
        return JR.autoTick();
      }).then(function () {
        eq(puts, [], 'filtered: the automatic run sends nothing');
        eq(doc.meta.jira.retypesHeld, ['HW-10'], 'filtered: the held retype is recorded');
        eq(commits, [], '…through no undoable commit');
        eq(JR.autoDue(doc), null, '…and the filtered scope is marked synced');
        JR.saveWsFilter('local', null);
        // a manual run whose retype fails keeps the key waiting (Round 3)
        doc.meta.jira.auto = false;
        delete doc.meta.jira.retypesHeld;
        var base = JR.fetchImpl;
        JR.fetchImpl = function (url, opts) {
          var refuse = (opts.method === 'PUT' && /issuetype/.test(opts.body || '')) || /bulk\/issues\/move/.test(url);
          if (refuse) return Promise.resolve({ ok: false, status: 400, text: function () { return Promise.resolve(JSON.stringify({ errorMessages: ['Not allowed'] })); } });
          return base(url, opts);
        };
        var mcfg = JR.cfgFor(doc), fcl = JR.client(JR.credsFor(doc));
        return JR.discover(fcl, doc, mcfg).then(function (info) {
          var plan = JR.plan(doc, mcfg, info);
          eq(plan.retypes.map(function (r) { return r.key; }), ['HW-10'], 'setup: the manual plan retypes HW-10');
          return JR.runSync(plan, fcl, info, { cfg: mcfg });
        });
      }).then(function (res) {
        ok(res && res.errors.some(function (e) { return /HW-10 .*could not change type/.test(e); }), 'the retype failed: ' + JSON.stringify(res && res.errors));
        eq(doc.meta.jira.retypesHeld, ['HW-10'], 'a failed retype stays in the held list');
        eq(JR.typesWaiting(JSON.parse(JSON.stringify(doc)), JR.cfgOf(doc, {})), 1, '…so it still counts as waiting');
        eq(JR.status(doc).label, 'Last sync had 1 problem', '…the status names the failure first');
        JR.fetchImpl = null;
        delete globalThis.HeadwayApp;
      });
    });
  });
}).then(function () {
  console.log('— Jira status (read-only)');
  // refreshStatuses: every linked key, 100 per POST to the JQL search
  var stState = RM.normalizeState({ meta: { title: 'S', jira: { project: 'HW' } }, phases: [{ id: 'p1', name: 'P' }], items: [] });
  for (var n = 1; n <= 250; n++) {
    stState.items.push({ id: 'i' + n, num: n, phaseId: 'p1', feature: 'F' + n, jiraKey: n <= 240 ? 'HW-' + n : null,
      stories: n > 240 ? [{ id: 'st' + n, title: 'S' + n, num: 1000 + n, jiraKey: 'HW-' + n }] : [] });
  }
  stState = RM.normalizeState(stState);
  var CATS = ['new', 'indeterminate', 'done'];
  var posts = [];
  var sclient = { post: function (p, b) {
    posts.push([p, b]);
    var keys = (b.jql.match(/HW-\d+/g) || []);
    return Promise.resolve({ issues: keys.map(function (k) {
      var i = parseInt(k.slice(3), 10) % 3;
      return { key: k, fields: { status: { name: 'S' + i, statusCategory: { key: CATS[i] } } } };
    }) });
  } };
  return JR.refreshStatuses(sclient, stState).then(function (map) {
    eq(posts.length, 3, '250 linked keys → 3 POSTs');
    ok(posts.every(function (c) { return c[0] === '/rest/api/3/search/jql'; }), 'each POST goes to /rest/api/3/search/jql');
    eq(posts[0][1].fields, ['status'], 'only the status field is asked for');
    eq(posts.map(function (c) { return c[1].jql.match(/HW-\d+/g).length; }), [100, 100, 50], 'batches of 100');
    ok(/^key in \(/.test(posts[0][1].jql), 'the JQL is key in (…)');
    eq(Object.keys(map).length, 250, 'every key comes back');
    eq(map['HW-4'], { n: 'S1', c: 'indeterminate' }, '{ n, c } per key');
    eq(map['HW-245'], { n: 'S2', c: 'done' }, 'story keys are covered too');
  }).then(function () {
    // a missing issue makes Jira refuse the whole JQL (400): that batch falls back to one GET per key
    var bclient = {
      post: function () { var e = new Error('An issue with key HW-9 does not exist'); e.status = 400; return Promise.reject(e); },
      get: function (p) {
        if (/HW-99/.test(p)) { var e = new Error('nope'); e.status = 404; return Promise.reject(e); }
        return Promise.resolve({ fields: { summary: 'x', status: { name: 'In Review', statusCategory: { key: 'indeterminate' } } } });
      } };
    return JR.refreshStatuses(bclient, state).then(function (map) {
      eq(map['HW-10'], { n: 'In Review', c: 'indeterminate' }, 'a refused batch falls back to per-key reads');
      eq(map['HW-99'], null, '…and a missing issue reads as null');
    });
  }).then(function () {
    // fetchRemote keeps the status category
    return JR.fetchRemote({ get: function () {
      return Promise.resolve({ fields: { summary: 'x', status: { name: 'In Review', statusCategory: { key: 'indeterminate' } } } });
    } }, ['HW-10']).then(function (remote) {
      eq(remote['HW-10'].cat, 'indeterminate', 'fetchRemote keeps the status category');
    });
  }).then(function () {
    // applyToState stores the statuses discovery read
    var s = RM.clone(state);
    var none = { epicKeys: {}, itemKeys: {}, storyKeys: {} };
    var info = { remote: { 'HW-10': { summary: 'Beta', status: 'In Review', cat: 'indeterminate', done: false }, 'HW-99': null,
      'HW-20': { summary: 'x', status: 'Done', cat: 'done', done: true } } };
    JR.applyToState(s, { pulls: [] }, none, info);
    eq(s.jiraStatus.status, { 'HW-10': { n: 'In Review', c: 'indeterminate' }, 'HW-20': { n: 'Done', c: 'done' } }, 'applyToState writes state.jiraStatus from the remote');
    ok(typeof s.jiraStatus.at === 'string' && !isNaN(Date.parse(s.jiraStatus.at)), '…and stamps jiraStatus.at');
    s.jiraStatus.at = 'old';
    JR.applyToState(s, { pulls: [] }, none, info);
    eq(s.jiraStatus.at, 'old', 'nothing changed → nothing written');
    JR.applyToState(s, { pulls: [] }, none, { remote: { 'HW-10': { status: 'Done', cat: 'done', done: true } } });
    eq(s.jiraStatus.status, { 'HW-10': { n: 'Done', c: 'done' }, 'HW-20': { n: 'Done', c: 'done' } }, 'a partial read updates its keys and keeps the rest');
    ok(s.jiraStatus.at !== 'old', 'a change restamps jiraStatus.at');
    // the fingerprint ignores statuses
    var fp = JR.fingerprint(state);
    var s2 = RM.clone(state);
    s2.jiraStatus = { status: { 'HW-10': { n: 'Done', c: 'done' } }, at: '2026-12-14T00:00:00Z' };
    eq(JR.fingerprint(s2), fp, 'fingerprint is unchanged when statuses change');
    // the pill
    var pill = JR.statusPillHtml({ n: 'In Review', c: 'indeterminate' }, new Date().toISOString());
    ok(pill.indexOf('In Review') !== -1 && /class="jira-pill jp-prog"/.test(pill), 'the pill shows the name with the in-progress class');
    ok(/title="Jira status \(read-only\) · updated just now"/.test(pill), 'the pill tooltip says read-only and when');
    ok(/jp-todo/.test(JR.statusPillHtml({ n: 'To Do', c: 'new' })) && /jp-done/.test(JR.statusPillHtml({ n: 'Done', c: 'done' })), 'To Do and Done classes');
    eq(JR.statusPillHtml(null), '', 'no status, no pill');
    ok(JR.statusPillHtml({ n: '<b>&', c: 'new' }).indexOf('&lt;b&gt;&amp;') !== -1, 'names are escaped');
  }).then(function () {
    // the auto-sync tick refreshes statuses even when nothing is due to push
    var doc = RM.clone(state), labels = [], quiet = [], searched = 0;
    doc.meta.jira = { project: 'HW', site: 'https://x.atlassian.net', lastSync: '2026-12-01T00:00:00Z' };
    doc.meta.jira.syncedHash = JR.fingerprint(doc);
    globalThis.HeadwayApp = { ai: { hasDoc: function () { return true; }, state: function () { return RM.clone(doc); },
      commit: function (label, fn) { labels.push(label); var s = RM.clone(doc); fn(s); doc = s; },
      commitQuiet: function (label, fn) { quiet.push(label); var s = RM.clone(doc); fn(s); doc = s; return true; } },
      toast: function () {} };
    JR.hasCreds = function () { return true; };
    JR.loadCreds = function () { return { site: 'https://x.atlassian.net', email: 'e', token: 't' }; };
    JR.fetchImpl = function (url, opts) {
      if (opts.method === 'POST' && /\/rest\/api\/3\/search\/jql$/.test(url)) {
        searched++;
        var keys = JSON.parse(opts.body).jql.match(/HW-\d+/g);
        var body = { issues: keys.map(function (k) { return { key: k, fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }; }) };
        return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve(JSON.stringify(body)); } });
      }
      return Promise.reject(new Error('unexpected ' + url));
    };
    eq(JR.autoDue(doc), null, 'in sync: no push is due');
    return JR.autoTick().then(function (ran) {
      ok(ran === false, 'the tick did not sync');
      eq(searched, 1, '…but read the statuses');
      eq(doc.jiraStatus.status && doc.jiraStatus.status['HW-10'], { n: 'In Progress', c: 'indeterminate' }, 'statuses land in the document');
      eq(labels, [], 'never through an undoable commit');
      eq(quiet.length, 1, 'through the quiet commit');
      return JR.autoTick();
    }).then(function () {
      eq(searched, 2, 'the next tick reads again');
      eq(quiet.length, 1, '…and writes nothing when nothing changed');
      JR.job = { progress: 'x' };
      return JR.autoTick();
    }).then(function () {
      JR.job = null;
      eq(searched, 2, 'no status read while a sync runs');
      JR.hasCreds = function () { return false; };
      return JR.autoTick();
    }).then(function () {
      eq(searched, 2, 'no status read without a Jira login');
      JR.hasCreds = function () { return true; };
      doc.meta.jira.auto = false;
      return JR.autoTick();
    }).then(function () {
      eq(searched, 2, 'no status read with auto-sync off');
      doc.meta.jira.auto = true;
      JR.fetchImpl = function () { return Promise.reject(new Error('network down')); };
      var warn = console.warn, warned = [];
      console.warn = function () { warned.push([].slice.call(arguments).join(' ')); };
      var before = JSON.stringify(doc.jiraStatus.status);
      return JR.autoTick().then(function () {
        console.warn = warn;
        ok(warned.length === 1 && /Jira status refresh failed/.test(warned[0]), 'a failed refresh is one console line');
        eq(JSON.stringify(doc.jiraStatus.status), before, '…and the old values stay');
        JR.fetchImpl = null;
        delete globalThis.HeadwayApp;
      });
    });
  });
}).then(function () {
  console.log('— "types waiting" means exactly what the plan would retype (R2b)');
  // one linked feature (and story); remote types and project types per case
  function caseDoc(featJira, storyJira, recFeat, recStory) {
    var st = RM.normalizeState({
      meta: { title: 'W', timelineStart: '2026-07-27', numWeeks: 20,
        itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: featJira },
          { key: 'story', label: 'Story', icon: 'bookmark', jira: storyJira }],
        hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story'] }] },
        jira: { project: 'HW', pushStories: true, site: 'https://x.atlassian.net', lastSync: '2026-12-01T00:00:00Z', syncedHash: 'old' } },
      phases: [{ id: 'p1', name: 'P' }],
      items: [{ id: 'b', num: 1, phaseId: 'p1', feature: 'Beta', type: 'feature', jiraKey: 'HW-10',
        stories: [{ id: 'x', num: 2, title: 'Ex', type: 'story', jiraKey: 'HW-11' }] }]
    });
    st.meta.jira.sent = { 'HW-10': { owner: 'feature:b', f: {}, labels: [], type: recFeat, sprint: null },
      'HW-11': { owner: 'story:x', f: {}, labels: [], type: recStory, sprint: null } };
    return st;
  }
  // settle: one manual sync first, so the field records match and the
  // automatic run has nothing else to do (an older document: no typeNames)
  function runCase(name, doc, projTypes, remoteTypes, settle) {
    var puts = [], moves = 0, afterAuto = null;
    globalThis.HeadwayApp = { ai: { hasDoc: function () { return true; }, state: function () { return RM.clone(doc); },
      commit: function (label, fn) { var s = RM.clone(doc); fn(s); doc = s; },
      commitQuiet: function (label, fn) { var s = RM.clone(doc); fn(s); doc = s; return true; } }, toast: function () {} };
    JR.fetchImpl = function (url, opts) {
      var path = url.replace('https://x.atlassian.net', '');
      function reply(status, body) { return Promise.resolve({ ok: status < 300, status: status, text: function () { return Promise.resolve(body == null ? '' : JSON.stringify(body)); } }); }
      if (/^\/rest\/api\/3\/project\//.test(path)) return reply(200, { issueTypes: projTypes });
      if (path === '/rest/api/3/field') return reply(200, []);
      if (/search\/jql$/.test(path)) return reply(200, { issues: [] });
      var m = /\/issue\/(HW-\d+)\?/.exec(path);
      if (opts.method === 'GET' && m) { var t = remoteTypes[m[1]]; return reply(200, { fields: { summary: 's', status: { name: 'To Do', statusCategory: { key: 'new' } }, issuetype: t } }); }
      if (/bulk\/issues\/move/.test(path)) { moves++; return reply(200, { taskId: 'T' }); }
      if (opts.method === 'PUT') { puts.push([path, JSON.parse(opts.body)]); return reply(204, null); }
      return reply(200, {});
    };
    JR.saveWsFilter('local', null);
    var first = !settle ? Promise.resolve() : (function () {
      var c0 = JR.cfgFor(doc), cl0 = JR.client(JR.credsFor(doc));
      return JR.discover(cl0, doc, c0).then(function (info0) { return JR.runSync(JR.plan(doc, c0, info0), cl0, info0, { cfg: c0 }); }).then(function () {
        delete doc.meta.jira.typeNames;
        doc.meta.jira.syncedHash = 'old';
        puts = [];
      });
    })();
    return first.then(function () { return JR.autoTick(); }).then(function () {
      ok(JR.typesWaiting(doc, JR.cfgOf(doc, {})) === 0 && JR.status(JSON.parse(JSON.stringify(doc))).label !== 'Issue type changes waiting — sync to apply',
        name + ': no types waiting after an automatic sync (' + JR.status(doc).label + ')');
      afterAuto = RM.clone(doc);
      var mcfg = JR.cfgFor(doc), client = JR.client(JR.credsFor(doc));
      return JR.discover(client, doc, mcfg).then(function (info) {
        var plan = JR.plan(doc, mcfg, info);
        eq(plan.retypes.length, 0, name + ': the plan retypes nothing');
        return JR.runSync(plan, client, info, { cfg: mcfg }).then(function () { return plan; });
      });
    }).then(function (plan) {
      ok(JR.typesWaiting(doc, JR.cfgOf(doc, {})) === 0 && JR.status(JSON.parse(JSON.stringify(doc))).label !== 'Issue type changes waiting — sync to apply',
        name + ': none after a manual sync either');
      ok(!puts.some(function (p) { return p[1].fields && p[1].fields.issuetype; }) && moves === 0, name + ': no type change was sent');
      return { doc: doc, plan: plan, afterAuto: afterAuto };
    });
  }
  JR.loadCreds = function () { return { email: 'e', token: 't', site: 'https://x.atlassian.net' }; };
  JR.hasCreds = function () { return true; };
  var std = [{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' }, { id: '13', name: 'Bug' }];
  // (1) an older document: the mapping says "Sub-task", the team-managed project calls it "Subtask"
  return runCase('(1) Sub-task resolved to Subtask', caseDoc('Story', 'Sub-task', 'Story', 'Subtask'),
    std.concat([{ id: '12', name: 'Subtask', subtask: true }]),
    { 'HW-10': { id: '10', name: 'Story' }, 'HW-11': { id: '12', name: 'Subtask', subtask: true } }, true).then(function () {
    // (2) mapping changed in Headway, but Jira already has the new type (changed by hand)
    return runCase('(2) Jira already has the target type', caseDoc('Bug', 'Task', 'Story', 'Task'), std,
      { 'HW-10': { id: '13', name: 'Bug' }, 'HW-11': { id: '11', name: 'Task' } }).then(function (r) {
      eq(r.afterAuto.meta.jira.sent['HW-10'].type, 'Bug', '(2): the automatic run catches the record up to Jira’s type (nothing sent)');
      eq(r.doc.meta.jira.sent['HW-10'].type, 'Bug', '(2): …and it stays so after the manual sync');
      eq(r.plan.counts.catchUp, 0, '(2): the automatic run already caught the record up, so the manual plan has nothing left');
    });
  }).then(function () {
    // (3) the mapping names a type the project does not have: it resolves to a fallback
    return runCase('(3) mapped type not in the project', caseDoc('Widget', 'Task', 'Story', 'Task'), std,
      { 'HW-10': { id: '10', name: 'Story' }, 'HW-11': { id: '11', name: 'Task' } }, true).then(function (r) {
      ok(r.plan.notes.some(function (n) { return /Widget/.test(n); }), '(3): the plan notes the missing type');
    });
  }).then(function () {
    JR.fetchImpl = null;
    delete globalThis.HeadwayApp;
  });
}).then(function () {
  console.log('— unscheduled issues and the backlog (R3)');
  var bState = RM.normalizeState({
    meta: { title: 'B', timelineStart: '2026-07-27', numWeeks: 20, weeksPerSprint: 2, sprintAnchor: '2026-07-27', sprintAnchorNum: 1,
      itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Story' },
        { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Task' }],
      hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story'] }] },
      jira: { project: 'HW', pushStories: true, sprints: true } },
    phases: [{ id: 'p1', name: 'P' }],
    items: [{ id: 'f', num: 1, phaseId: 'p1', feature: 'Feat', jiraKey: 'HW-1', startDay: 0, durDays: 10,
      stories: [{ id: 'x', num: 2, title: 'No dates', type: 'story', jiraKey: 'HW-2' },
        { id: 'y', num: 3, title: 'Never placed', type: 'story', jiraKey: 'HW-3' }] },
      { id: 'g', num: 4, phaseId: 'p1', feature: 'Unscheduled feature', jiraKey: 'HW-4', stories: [] }]
  });
  var bTypes = JR.resolveTypes([{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' }], bState);
  var SP3 = { id: 503, name: 'Sprint 3', state: 'active', startDate: '2026-08-24T00:00:00.000Z', endDate: '2026-09-06T23:59:00.000Z' };
  var SP9 = { id: 509, name: 'Hand sprint', state: 'future', startDate: '2026-11-02T00:00:00.000Z', endDate: '2026-11-15T23:59:00.000Z' };
  // where Jira has each issue now (default: still in Headway's sprint 3)
  function bInfo(where) {
    var remote = {};
    ['HW-1', 'HW-2', 'HW-3', 'HW-4'].forEach(function (k) {
      var w = (where && where[k]) || {};
      remote[k] = { summary: k, done: !!w.done, sprintKnown: true, sprints: w.sprints || [SP3] };
    });
    return { remote: remote, types: bTypes, startField: null, accounts: {}, notes: [],
      board: { id: 9, name: 'B', sprints: [{ id: 501, name: 'Sprint 1', startDate: '2026-07-27T00:00:00.000Z', endDate: '2026-08-09T23:59:00.000Z' }] } };
  }
  var bCfg = JR.cfgOf(bState, {});
  bCfg.sprints = true;
  var p0 = JR.plan(bState, bCfg, bInfo());
  eq(p0.sprints.assign.map(function (a) { return a.ref.kind + ':' + a.ref.id; }), ['feature:f'], 'a date-less story under a scheduled feature plans no sprint placement');
  eq(p0.sprints.backlog, [], 'with no record, nothing goes to the backlog (Jira keeps where it was put by hand)');
  // records from an earlier sync: HW-2 and HW-4 were placed in sprint 3 by Headway
  var s1 = RM.clone(bState);
  function rec(owner, sprint) { return { owner: owner, f: {}, labels: [], type: owner.indexOf('story') === 0 ? 'Task' : 'Story', sprint: sprint }; }
  s1.meta.jira.sent = { 'HW-1': rec('feature:f', 1), 'HW-2': rec('story:x', 3), 'HW-3': rec('story:y', null), 'HW-4': rec('feature:g', 3) };
  var p1 = JR.plan(s1, bCfg, bInfo());
  eq(p1.sprints.backlog.map(function (b) { return b.key; }), ['HW-2', 'HW-4'], 'a story and a feature Headway placed in a sprint, still there, now unscheduled, move to the backlog');
  eq(p1.counts.sprintBacklog, 2, 'counted');
  ok(p1.updates.some(function (u) { return u.key === 'HW-2'; }) && p1.updates.some(function (u) { return u.key === 'HW-4'; }), 'each has an update entry for its record');
  function bClient(fail) {
    var calls = [];
    return { calls: calls,
      get: function () { return Promise.resolve({}); },
      put: function () { return Promise.resolve(null); },
      post: function (path, body) {
        calls.push([path, body]);
        if (path === '/rest/agile/1.0/backlog/issue' && fail) { var e = new Error('backlog refused'); e.status = 400; return Promise.reject(e); }
        return Promise.resolve({});
      } };
  }
  var c1 = bClient(false);
  return JR.apply(p1, c1, null).then(function (r1) {
    var bl = c1.calls.filter(function (c) { return c[0] === '/rest/agile/1.0/backlog/issue'; });
    eq(bl.map(function (c) { return c[1]; }), [{ issues: ['HW-2', 'HW-4'] }], 'one POST to /rest/agile/1.0/backlog/issue with the keys');
    eq(r1.backlogged, 2, 'result.backlogged');
    eq([r1.sent['HW-2'].sprint, r1.sent['HW-4'].sprint], [null, null], 'after success the records say no sprint');
    var s2 = RM.clone(s1); JR.applyToState(s2, p1, r1, null);
    eq(JR.plan(s2, bCfg, bInfo()).sprints.backlog, [], 'the next sync moves nothing');
    var c2 = bClient(true);
    return JR.apply(JR.plan(s1, bCfg, bInfo()), c2, null).then(function (r2) {
      eq([r2.sent['HW-2'] && r2.sent['HW-2'].sprint, r2.sent['HW-4'] && r2.sent['HW-4'].sprint], [3, 3], 'a refused move keeps the recorded sprint (retried next sync)');
      ok(r2.errors.some(function (e) { return /Backlog HW-\d: backlog refused/.test(e); }), '…and is an error line');
    }).then(function () {
      // batches of 50
      var many = RM.clone(s1);
      many.items[1].stories = [];
      for (var i = 0; i < 60; i++) {
        many.items[0].stories.push({ id: 'z' + i, num: 100 + i, title: 'Z' + i, type: 'story', jiraKey: 'HW-' + (100 + i) });
        many.meta.jira.sent['HW-' + (100 + i)] = rec('story:z' + i, 2);
      }
      many = RM.normalizeState(many);
      var info = bInfo();
      many.items[0].stories.forEach(function (st) { if (/^z/.test(st.id)) info.remote[st.jiraKey] = { summary: st.jiraKey, done: false, sprintKnown: true, sprints: [{ id: 502, name: 'Sprint 2', state: 'active', startDate: '2026-08-10T00:00:00.000Z', endDate: '2026-08-23T23:59:00.000Z' }] }; });
      var c3 = bClient(false);
      return JR.apply(JR.plan(many, bCfg, info), c3, null).then(function () {
        eq(c3.calls.filter(function (c) { return c[0] === '/rest/agile/1.0/backlog/issue'; }).map(function (c) { return c[1].issues.length; }), [50, 12], 'backlog moves go in batches of 50');
      });
    }).then(function () {
      // R3b: only where Jira still has it where Headway put it
      function moved(where) { return JR.plan(s1, bCfg, bInfo(where)).sprints.backlog.map(function (b) { return b.key; }); }
      eq(moved({ 'HW-2': { sprints: [SP9] } }), ['HW-4'], 'moved by hand to another sprint: no backlog move');
      eq(moved({ 'HW-2': { done: true } }), ['HW-4'], 'done in Jira (still in the active sprint): no move');
      eq(moved({ 'HW-2': { sprints: [] } }), ['HW-4'], 'already in the backlog: no move');
      eq(moved({ 'HW-2': { sprints: [Object.assign({}, SP3, { state: 'closed' })] } }), ['HW-4'], 'only a closed sprint: no move');
      var ph = JR.plan(s1, bCfg, bInfo({ 'HW-2': { sprints: [SP9] } }));
      eq(ph.catchUps, ['HW-2'], 'the record of a hand-moved issue is caught up instead');
      eq(ph.counts.catchUp, 1, '…counted as a catch-up');
      var noField = bInfo(); noField.remote['HW-2'] = { summary: 'x', done: false };
      ok(JR.plan(s1, bCfg, noField).sprints.backlog.every(function (b) { return b.key !== 'HW-2'; }), 'where Jira has it unknown (no Sprint field): left alone');
      var c4 = bClient(false);
      return JR.apply(ph, c4, null).then(function (r4) {
        eq(c4.calls.filter(function (c) { return c[0] === '/rest/agile/1.0/backlog/issue'; }).map(function (c) { return c[1].issues; }), [['HW-4']], 'only the issue still in Headway’s sprint moves');
        eq(r4.sent['HW-2'] && r4.sent['HW-2'].sprint, null, 'the hand-moved issue’s record now says no sprint (record only)');
        var s5 = RM.clone(s1); JR.applyToState(s5, ph, r4, null);
        eq(JR.plan(s5, bCfg, bInfo({ 'HW-2': { sprints: [SP9] } })).catchUps, [], '…so it does not recur');
      });
    }).then(function () {
      // Minor 6: a refused batch retries its keys one by one
      var calls = [];
      var c5 = { get: function () { return Promise.resolve({}); }, put: function () { return Promise.resolve(null); },
        post: function (path, body) {
          if (path !== '/rest/agile/1.0/backlog/issue') return Promise.resolve({});
          calls.push(body.issues.slice());
          if (body.issues.indexOf('HW-2') !== -1) return Promise.reject(new Error('HW-2 is bad'));
          return Promise.resolve({});
        } };
      return JR.apply(JR.plan(s1, bCfg, bInfo()), c5, null).then(function (r5) {
        eq(calls, [['HW-2', 'HW-4'], ['HW-2'], ['HW-4']], 'a refused batch retries each key once');
        eq([r5.backlogged, r5.sent['HW-4'].sprint, r5.sent['HW-2'].sprint], [1, null, 3], 'the good key moves; the bad one keeps its record');
        ok(r5.errors.some(function (e) { return /^Backlog HW-2: HW-2 is bad/.test(e); }), '…and is named in the error line');
      });
    });
  });
}).then(function () {
  console.log('— adfToText (Jira rich text → plain text for the assistant)');
  function t(text, marks) { var n = { type: 'text', text: text }; if (marks) n.marks = marks; return n; }
  function p() { return { type: 'paragraph', content: [].slice.call(arguments) }; }
  function doc() { return { type: 'doc', version: 1, content: [].slice.call(arguments) }; }
  function li() { return { type: 'listItem', content: [].slice.call(arguments) }; }
  eq(JR.adfToText(null), '', 'nothing → empty');
  eq(JR.adfToText('plain v2 text'), 'plain v2 text', 'a string passes through');
  eq(JR.adfToText(doc({ type: 'heading', attrs: { level: 2 }, content: [t('Goal')] }, p(t('One')), p(t('Two')))),
    '## Goal\n\nOne\n\nTwo', 'headings and paragraphs, blank line between blocks');
  eq(JR.adfToText(doc({ type: 'bulletList', content: [
    li(p(t('a')), { type: 'orderedList', attrs: { order: 3 }, content: [li(p(t('x'))), li(p(t('y')))] }),
    li(p(t('b')))] })),
  '- a\n  3. x\n  4. y\n- b', 'nested bullet / numbered lists indent and number from attrs.order');
  eq(JR.adfToText(doc({ type: 'taskList', attrs: { localId: 'l' }, content: [
    { type: 'taskItem', attrs: { state: 'DONE' }, content: [t('shipped')] },
    { type: 'taskItem', attrs: { state: 'TODO' }, content: [t('pending')] },
    { type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'TODO' }, content: [t('sub')] }] }] })),
  '☑ shipped\n☐ pending\n  ☐ sub', 'task lists tick ☑ / ☐, nested ones indent');
  eq(JR.adfToText(doc(p(t('see '), t('the spec', [{ type: 'link', attrs: { href: 'https://x.io/s' } }]), t(' and '),
    t('https://x.io/a', [{ type: 'link', attrs: { href: 'https://x.io/a' } }])))),
  'see the spec (https://x.io/s) and https://x.io/a', 'links read "text (url)", a bare url once');
  eq(JR.adfToText(doc(p({ type: 'mention', attrs: { id: 'acc1', text: '@Ada Lovelace' } }, t(' and '), { type: 'mention', attrs: { id: 'acc2', text: 'Bob' } },
    { type: 'hardBreak' }, t('next')))), '@Ada Lovelace and @Bob\nnext', 'mentions read @name; hard breaks are newlines');
  eq(JR.adfToText(doc(p(t('run '), t('make test', [{ type: 'code' }])), { type: 'codeBlock', attrs: { language: 'js' }, content: [t('var a = 1;\nvar b = 2;')] })),
    'run `make test`\n\n```js\nvar a = 1;\nvar b = 2;\n```', 'inline code and code blocks');
  eq(JR.adfToText(doc({ type: 'table', content: [
    { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('Name'))] }, { type: 'tableHeader', content: [p(t('State'))] }] },
    { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('A|B'))] }, { type: 'tableCell', content: [p(t('done'))] }] }] })),
  '| Name | State |\n| --- | --- |\n| A\\|B | done |', 'tables are pipe rows (header separator, pipes escaped)');
  eq(JR.adfToText(doc({ type: 'blockquote', content: [p(t('quoted'))] }, { type: 'rule' }, p({ type: 'status', attrs: { text: 'BLOCKED' } }, t(' '), { type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } }))),
    '> quoted\n\n---\n\n[BLOCKED] 😄', 'quotes, rules, status lozenges and emoji');
  // robustness: null children, runaway nesting, expand titles
  eq(JR.adfToText(doc(null, p(t('a'), null), { type: 'bulletList', content: [null, li(null, p(t('b'))), { type: 'listItem' }] },
    { type: 'table', content: [null, { type: 'tableRow', content: [null, { type: 'tableCell', content: [null, p(t('c'))] }] }] })),
  'a\n\n- b\n-\n\n| c |', 'null nodes anywhere are skipped');
  var deep = p(t('bottom'));
  for (var d = 0; d < 400; d++) deep = { type: 'blockquote', content: [deep] };
  var flat = JR.adfToText(doc(deep));
  ok(/bottom/.test(flat) && flat.split('>').length < 70, 'runaway nesting stops recursing and keeps the text');
  var deepList = { type: 'bulletList', content: [li(p(t('leaf')))] };
  for (var d2 = 0; d2 < 400; d2++) deepList = { type: 'bulletList', content: [li(p(t('n' + d2)), deepList)] };
  var flatL = JR.adfToText(doc(deepList));
  ok(/leaf/.test(flatL) && /n0/.test(flatL), 'deep lists keep every item\'s text');
  eq(JR.adfToText(doc({ type: 'expand', attrs: { title: 'Details' }, content: [p(t('inside'))] })), '**Details**\n\ninside', 'an expand keeps its title');

  console.log('— credentials only go to the login\'s site');
  var keepLoad = JR.loadCreds, keepSave = JR.saveCreds, keepHas = JR.hasCreds;
  JR.hasCreds = function () { var c = JR.loadCreds(); return !!(c.email && c.token); };
  function docOn(site) { return { meta: { jira: site ? { site: site } : {} } }; }
  JR.loadCreds = function () { return { site: 'https://x.atlassian.net', email: 'e', token: 't' }; };
  eq(JR.credsFor(docOn('X.atlassian.net/')), { site: 'https://x.atlassian.net', email: 'e', token: 't' }, 'same host (case, scheme, slash aside) → the login');
  eq(JR.credsFor(docOn('')).site, 'https://x.atlassian.net', 'no document site → the login\'s site');
  var bad = JR.credsFor(docOn('https://evil.example.com'));
  eq([bad.site, bad.email, bad.token], ['', '', ''], 'another site gets no email, token or site');
  eq(bad.error, 'This project points at evil.example.com but your Jira login is for x.atlassian.net — choose “Use my Jira login with evil.example.com” (Jira menu, Sync dialog or Setup → Jira) to switch it',
    '…and says why, naming the one-click fix');
  eq(JR.loginProblem(docOn('https://evil.example.com')), bad.error, 'loginProblem is that message');
  eq(JR.loginProblem(docOn('https://x.atlassian.net')), null, 'loginProblem is null when the sites agree');
  eq(JR.bindHost(docOn('https://evil.example.com/path')), 'evil.example.com', 'bindHost names the document\'s host');
  ok(JR.credsFor(docOn('https://x.atlassian.net.evil.com')).error, 'a lookalike host is another site');
  JR.loadCreds = function () { return { email: 'e', token: 't' }; };
  var unbound = JR.credsFor(docOn('https://x.atlassian.net'));
  ok(!unbound.token && !unbound.site && /not tied to a Jira site/.test(unbound.error) && /Use my Jira login with x\.atlassian\.net/.test(unbound.error), 'a login saved without a site sends nothing and names the fix');
  ok(/not tied to a Jira site/.test(JR.loginProblem(docOn(''))) && JR.bindHost(docOn('')) === '', 'no site anywhere: a problem, nothing to bind to');
  JR.loadCreds = function () { return {}; };
  ok(!JR.credsFor(docOn('https://x.atlassian.net')).error, 'no login, no error (callers say "not connected")');
  eq(JR.loginProblem(docOn('https://x.atlassian.net')), null, '…and no login problem');

  // binding: only on an explicit call, to the normalised https host
  var store = { site: 'https://x.atlassian.net', email: 'e', token: 't' };
  JR.loadCreds = function () { return JSON.parse(JSON.stringify(store)); };
  JR.saveCreds = function (c) { store = JSON.parse(JSON.stringify(c)); };
  var evilDoc = { meta: { title: 'E', jira: { site: 'http://Evil.example.com/x', project: 'HW', lastSync: '2026-12-01T00:00:00Z', auto: true } }, items: [{ id: 'q', num: 1, feature: 'Q', jiraKey: 'HW-1' }] };
  eq(store.site, 'https://x.atlassian.net', 'reading never rebinds');
  var st0 = JR.status(evilDoc);
  eq([st0.kind, st0.label], ['error', 'Jira login needs attention'], 'the status shows the login problem');
  ok(/evil\.example\.com/.test(st0.problem), '…with the full message');
  var calls12 = 0, toasts12 = [];
  JR.fetchImpl = function () { calls12++; return Promise.resolve({ ok: true, status: 200, text: function () { return Promise.resolve('{}'); } }); };
  globalThis.HeadwayApp = { ai: { hasDoc: function () { return true; }, state: function () { return JSON.parse(JSON.stringify(evilDoc)); },
    commit: function () {}, commitQuiet: function () { return true; } }, toast: function (m, k) { toasts12.push(m); } };
  JR.loginToasted = {};
  return JR.autoTick().then(function () {
    return JR.autoTick();
  }).then(function () {
    return JR.autoStatus();
  }).then(function () {
    eq(calls12, 0, 'auto-sync and status refresh send nothing to the other site');
    eq(toasts12.length, 1, 'the problem is toasted once per session, not every tick');
    ok(/Use my Jira login with evil\.example\.com/.test(toasts12[0] || ''), '…and names the fix');
    eq(JR.bindLogin(evilDoc), null, 'bindLogin without the host the button showed binds nothing');
    eq(JR.bindLogin(evilDoc, 'third.example.com'), null, 'the site changed after the button was drawn: nothing bound');
    eq(store.site, 'https://x.atlassian.net', '…the login keeps its site');
    eq(JR.bindLogin(evilDoc, 'evil.example.com'), 'https://evil.example.com', 'bindLogin ties the login to the host the button showed, https');
    eq(store, { site: 'https://evil.example.com', email: 'e', token: 't' }, '…keeping email and token');
    eq(JR.loginProblem(evilDoc), null, '…and the problem is gone');
    eq(JR.bindLogin(docOn(''), ''), null, 'nothing to bind to without a document site');

    // strict host validation
    var good = { 'x.atlassian.net': 'x.atlassian.net', 'X.Atlassian.NET': 'x.atlassian.net', 'https://x.atlassian.net./': 'x.atlassian.net',
      'https://me@x.atlassian.net/': 'x.atlassian.net', 'https://x.atlassian.net#frag': 'x.atlassian.net', 'https://x.atlassian.net/%2Fevil': 'x.atlassian.net',
      'https://x.atlassian.net:443': 'x.atlassian.net', 'jira.corp.example:8443': 'jira.corp.example:8443', ' x.atlassian.net ': 'x.atlassian.net' };
    Object.keys(good).forEach(function (k) { eq(JR.siteHost(k), good[k], 'siteHost ' + JSON.stringify(k)); });
    ['https://evil.com\\@x.atlassian.net', 'x.atlassian.net\tevil.com', 'evil.com x.atlassian.net', 'x.atlassian.net%2Fevil', 'localhost', 'https://', 'a..b', 'x.atlassian.net:44x']
      .forEach(function (k) { eq(JR.siteHost(k), '', 'siteHost refuses ' + JSON.stringify(k)); });
    var badDoc = { meta: { jira: { site: 'evil.com x.atlassian.net', project: 'HW' } }, items: [] };
    var bc = JR.credsFor(badDoc);
    eq([bc.site, bc.email, bc.token], ['', '', ''], 'an invalid project site gets no login');
    eq(bc.error, 'The project\'s Jira site isn\'t a valid address: "evil.com x.atlassian.net"', '…and says so');
    eq(JR.bindHost(badDoc), '', '…with nothing to bind to');
    eq(JR.bindLogin(badDoc, ''), null, '…and bindLogin refuses');
    var bs = JR.status(badDoc);
    ok(bs.kind === 'error' && !bs.bindHost && /isn't a valid address/.test(bs.problem), 'the status shows it, with no bind action');
    delete globalThis.HeadwayApp;
    JR.fetchImpl = null;
    JR.loadCreds = keepLoad; JR.saveCreds = keepSave; JR.hasCreds = keepHas;
  }).then(function () {
  console.log('— read_jira result budget');
  var bigText = new Array(3901).join('d');
  function bigIssue(n, opts) {
    opts = opts || {};
    var body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: bigText }] }] };
    var links = [];
    for (var k = 0; k < (opts.links || 0); k++) links.push({ type: { name: 'Relates', outward: 'relates to', inward: 'relates to' }, outwardIssue: { key: 'OT-' + k, fields: { summary: 'A linked issue with a fairly long summary ' + k, status: { name: 'To Do' } } } });
    return { key: 'HW-' + n, fields: { summary: opts.summary || 'S' + n, description: body, customfield_1: new Array(9001).join('x'), issuelinks: links,
      comment: { total: 5, comments: [1, 2, 3, 4, 5].map(function () { return { author: { displayName: 'A' }, body: body }; }) } } };
  }
  function fakeClient(issues) {
    return { get: function (path) { return path === '/rest/api/3/field' ? Promise.resolve([]) : Promise.resolve(issues[0]); },
      post: function () { return Promise.resolve({ issues: issues, nextPageToken: 'n2' }); } };
  }
  function many(n, opts) { var o = []; for (var b = 1; b <= n; b++) o.push(bigIssue(b, opts)); return o; }
  var fifty = many(50);
  return JR.readJira(fakeClient(fifty.slice(0, 1)), { issue: 'HW-1', fields: ['customfield_1'] }, { site: 'budget-a' }).then(function (one) {
    eq(one.fields.customfield_1.length < 4100 && /truncated/.test(one.fields.customfield_1), true, 'extra field values are clipped like descriptions');
    ok(one.comments.length === 5, 'a single issue under budget keeps its comments');
    ok(!one.note, 'nothing dropped, no note');
    var ids = []; for (var f = 0; f < 21; f++) ids.push('customfield_' + f);
    return JR.readJira(fakeClient(fifty), { jql: 'x', fields: ids }, { site: 'budget-a' }).then(function () { ok(false, '21 fields rejected'); },
      function (e) { ok(/at most 20 extra fields/.test(e.message), 'at most 20 extra field ids'); });
  }).then(function () {
    return JR.readJira(fakeClient(fifty.slice(0, 12)), { jql: 'x', comments: true }, { site: 'budget-a' });
  }).then(function (mid) {
    var size = JSON.stringify(mid).length;
    ok(size <= JR.READ_BUDGET, 'result fits the budget (' + size + ')');
    eq(mid.issues.length, 12, 'every issue still there');
    ok(mid.issues.every(function (i) { return !i.comments; }), 'comments are dropped first');
    ok(mid.issues[0].description.length === 3900, 'descriptions untouched when dropping comments was enough');
    ok(/comments/.test(mid.note || '') && !/description|fields|links|left out/.test(mid.note), 'the note names only what changed (' + mid.note + ')');
    ok(!mid.truncated, 'not truncated');
    return JR.readJira(fakeClient(fifty.slice(0, 30)), { jql: 'x', comments: true }, { site: 'budget-a' });
  }).then(function (more) {
    ok(JSON.stringify(more).length <= JR.READ_BUDGET, 'fits after shortening descriptions');
    eq(more.issues.length, 30, '…with every issue');
    ok(more.issues[0].description.length < 1000, 'descriptions shortened second');
    return JR.readJira(fakeClient(fifty), { jql: 'x', fields: ['customfield_1'], maxResults: 50 }, { site: 'budget-a' });
  }).then(function (flds) {
    ok(JSON.stringify(flds).length <= JR.READ_BUDGET, 'fits after dropping extra fields');
    eq(flds.issues.length, 50, '…with every issue');
    ok(flds.issues.every(function (i) { return !i.fields; }), 'extra fields dropped third');
    ok(/extra fields/.test(flds.note) && !/links|left out/.test(flds.note), 'the note says so, and only so far');
    return JR.readJira(fakeClient(many(30, { links: 60 })), { jql: 'x' }, { site: 'budget-a' });
  }).then(function (lk) {
    ok(JSON.stringify(lk).length <= JR.READ_BUDGET, 'fits after trimming links');
    eq(lk.issues.length, 30, '…with every issue');
    ok(lk.issues[0].links.length === 10 && lk.issues[0].linkCount === 60, 'links trimmed to 10, with the full count');
    ok(/links/.test(lk.note) && !/left out/.test(lk.note), 'the note names the link trim');
    return JR.readJira(fakeClient(many(50, { summary: new Array(3001).join('s') })), { jql: 'x', maxResults: 50 }, { site: 'budget-a' });
  }).then(function (all) {
    ok(JSON.stringify(all).length <= JR.READ_BUDGET, 'fits after dropping issues');
    ok(all.truncated === true && all.issues.length < 50 && all.issues.length > 0, 'issues stop being added, truncated: true');
    eq(all.omitted.length + all.issues.length, 50, 'the left-out keys are listed');
    ok(/narrow the JQL|maxResults/.test(all.note), 'the note says to narrow the JQL or page smaller');
  });
  });
}).then(function () {
  console.log('— stories parented to an Epic-level feature');
  function epState(extra) {
    var s = RM.normalizeState({
      meta: { title: 'E', timelineStart: '2026-07-27', numWeeks: 20, weeksPerSprint: 2, sprintAnchor: '2026-07-27', sprintAnchorNum: 1,
        itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Epic' },
          { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Story' }, { key: 'subtask', label: 'Subtask', icon: 'corner-down-right', jira: 'Subtask' }],
        hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story', 'subtask'] }] },
        jira: { project: 'HW', pushStories: true, pushEpics: true, sprints: true } },
      phases: [{ id: 'p1', name: 'P' }],
      epicJira: { 'Known Epic': 'HW-1' },
      items: [{ id: 'f', num: 1, phaseId: 'p1', feature: 'Feat', epic: 'New Epic', workstream: 'Data', startDay: 0, durDays: 10, type: 'feature',
        stories: [{ id: 'x', num: 2, title: 'Child', type: 'story', startDay: 0, durDays: 5 },
          { id: 'z', num: 3, title: 'Sub', type: 'subtask' }] },
      { id: 'g', num: 4, phaseId: 'p1', feature: 'Other', epic: 'Known Epic', workstream: 'Data', jiraKey: 'HW-50', startDay: 0, durDays: 10, type: 'feature', stories: [] }]
    });
    if (extra) extra(s);
    return s;
  }
  var epTypes = JR.resolveTypes([{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story', hierarchyLevel: 0 },
    { id: '11', name: 'Task', hierarchyLevel: 0 }, { id: '12', name: 'Subtask', subtask: true, hierarchyLevel: -1 }], epState());
  eq(epTypes.byKey.feature.hierarchyLevel, 1, 'resolveTypes keeps the hierarchy level');
  var SPA = { id: 601, name: 'Sprint 1', state: 'active', startDate: '2026-07-27T00:00:00.000Z', endDate: '2026-08-09T23:59:00.000Z' };
  function epInfo(remote) {
    return { remote: remote || {}, types: epTypes, startField: null, accounts: {}, notes: [], board: { id: 9, name: 'B', sprints: [SPA] } };
  }
  function epClient(opts) {
    opts = opts || {};
    var c = { calls: [], next: 100 };
    c.get = function (p) { c.calls.push(['GET', p]); if (/\/transitions$/.test(p)) return Promise.resolve({ transitions: [] }); return Promise.resolve({}); };
    c.post = function (p, b) {
      c.calls.push(['POST', p, b]);
      if (p === '/rest/api/3/issue/bulk') return Promise.resolve({ issues: b.issueUpdates.map(function () { return { key: 'HW-' + (c.next++) }; }), errors: [] });
      if (p === '/rest/agile/1.0/sprint') return Promise.resolve({ id: 777 });
      return Promise.resolve({});
    };
    c.put = function (p, b) {
      c.calls.push(['PUT', p, b]);
      if (opts.rejectTypePut && b.fields && b.fields.issuetype) return Promise.reject(new Error('no'));
      return Promise.resolve(null);
    };
    return c;
  }
  var es = epState(), ecfg = JR.cfgOf(es, {});
  ecfg.sprints = true;
  var ep = JR.plan(es, ecfg, epInfo());
  eq(ep.epics.map(function (e) { return e.name; }), [], 'no Jira epic is created for a Headway epic whose features are Epics in Jira');
  ok(!ep.features[0].fields.parent, 'an Epic-level feature carries no parent');
  var epx = ep.stories.filter(function (s) { return s.id === 'x'; })[0];
  ok(epx && epx.labels === undefined && epx.fields.labels.indexOf('feature-feat') === -1, 'no feature-… label on a story parented to its Epic-level feature');
  ok(!ep.storyLinks.some(function (l) { return l.storyId === 'x'; }), 'no Relates link planned for it');
  ok(!ep.notes.some(function (n) { return /beside their/.test(n); }), 'the “created beside” note does not appear for parented stories');
  ok(ep.notes.some(function (n) { return /Features are Epics in Jira; their stories get the feature as their Parent/.test(n); }), 'the preview says stories get their feature as Parent');
  ok(JR.featuresAreEpics(es, null) && JR.featuresAreEpics(es, epTypes), 'Setup hint: the feature type maps to an Epic');
  ok(!JR.featuresAreEpics(state, null), '…not when it maps to a Story');
  eq(ep.sprints.assign.map(function (a) { return a.ref.kind + ':' + a.ref.id; }), ['story:x'], 'Epic-level features are not placed in sprints; the story follows its own dates');
  var gUpd = ep.updates.filter(function (u) { return u.key === 'HW-50'; })[0];
  ok(!gUpd || !gUpd.fields.parent, 'a linked Epic-level feature under a known Headway epic gets no parent');
  var ec = epClient();
  return JR.apply(ep, ec, null).then(function (res) {
    var bulks = ec.calls.filter(function (c) { return c[1] === '/rest/api/3/issue/bulk'; });
    eq(bulks.length, 2, 'features then stories are created');
    eq(bulks[0][2].issueUpdates[0].fields.summary, 'Feat', 'the feature first');
    var child = bulks[1][2].issueUpdates.filter(function (u) { return u.fields.summary === 'Child'; })[0];
    eq(child && child.fields.parent, { key: 'HW-100' }, 'the story is created with the feature created this run as its parent');
    ok(!ec.calls.some(function (c) { return c[1] === '/rest/api/3/issueLink'; }), 'no Relates link posted');
    var sent = res.sent[res.storyKeys.x];
    ok(sent && sent.f.parent, 'the parent is in the story’s last-sent record');
    // resync: Jira has what was sent
    var s2 = RM.clone(es);
    JR.applyToState(s2, ep, res, null);
    var r2 = {};
    r2[res.itemKeys.f] = { summary: 'Feat', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] };
    r2[res.storyKeys.x] = { summary: 'Child', type: 'Story', typeId: '10', parent: res.itemKeys.f, sprintKnown: true, sprints: [SPA] };
    r2[res.storyKeys.z] = { summary: 'Sub', type: 'Subtask', typeId: '12', subtask: true, parent: res.itemKeys.f, sprintKnown: true, sprints: [] };
    r2['HW-50'] = { summary: 'Other', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] };
    var p2 = JR.plan(s2, ecfg, epInfo(r2));
    ok(!p2.updates.some(function (u) { return u.key === res.storyKeys.x && u.changed; }), 'resync with the parent in place: no update');
    // a parent changed by hand in Jira after Headway sent it: Jira wins
    var r2b = JSON.parse(JSON.stringify(r2)); r2b[res.storyKeys.x].parent = 'HW-999';
    ok(!JR.plan(s2, ecfg, epInfo(r2b)).updates.some(function (u) { return u.key === res.storyKeys.x && u.changed; }), 'a hand-changed parent is not fought');
    // story dragged to the other feature
    var s3 = RM.clone(s2);
    var st = s3.items[0].stories.splice(0, 1)[0];
    s3.items[1].stories.push(st);
    var p3 = JR.plan(s3, ecfg, epInfo(r2));
    var mv = p3.updates.filter(function (u) { return u.key === res.storyKeys.x; })[0];
    eq(mv && mv.fields.parent, { key: 'HW-50' }, 'a story moved to another feature is re-parented');
    var c3 = epClient();
    return JR.apply(p3, c3, null).then(function () {
      var put = c3.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/' + res.storyKeys.x; })[0];
      eq(put && put[2].fields.parent, { key: 'HW-50' }, '…with a parent PUT');
    });
  }).then(function () {
    // an existing story synced flat before the switch (feature- label, no parent)
    var s4 = epState(function (s) {
      s.items[0].jiraKey = 'HW-5'; s.items[0].stories[0].jiraKey = 'HW-6';
      s.meta.jira.sent = { 'HW-6': { owner: 'story:x', f: {}, labels: ['feature-feat', 'ws-data'], type: 'Story', sprint: 1 } };
    });
    var r4 = { 'HW-5': { summary: 'Feat', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] },
      'HW-6': { summary: 'Child', type: 'Story', typeId: '10', parent: null, sprintKnown: true, sprints: [SPA] },
      'HW-50': { summary: 'Other', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] } };
    var p4 = JR.plan(s4, ecfg, epInfo(r4));
    var u4 = p4.updates.filter(function (u) { return u.key === 'HW-6'; })[0];
    eq(u4 && u4.fields.parent, { key: 'HW-5' }, 'a story synced flat before gets its feature as parent');
    eq(u4 && u4.labelOps.remove, ['feature-feat'], '…and its feature-… label removed');
    // Jira already has that parent (set by hand): the record catches up, nothing sent
    r4['HW-6'].parent = 'HW-5';
    var p4b = JR.plan(s4, ecfg, epInfo(r4));
    var u4b = p4b.updates.filter(function (u) { return u.key === 'HW-6'; })[0];
    ok(u4b && !u4b.fields.parent, 'a parent Jira already has is not sent again');
    var c4 = epClient();
    return JR.apply(p4b, c4, null).then(function (res4) {
      ok(res4.sent['HW-6'] && res4.sent['HW-6'].f.parent === JR.hash(JSON.stringify({ key: 'HW-5' })), '…but recorded as in place');
    });
  }).then(function () {
    // a linked Epic-level feature that had an epic parent sent before
    var s5 = epState(function (s) {
      s.meta.jira.sent = { 'HW-50': { owner: 'feature:g', f: { parent: JR.hash(JSON.stringify({ key: 'HW-1' })) }, labels: [], type: 'Epic', sprint: 1 } };
    });
    var p5 = JR.plan(s5, ecfg, epInfo({ 'HW-50': { summary: 'Other', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [SPA] } }));
    var u5 = p5.updates.filter(function (u) { return u.key === 'HW-50'; })[0];
    ok(!u5 || !u5.fields.parent, 'no parent is sent for an Epic-level feature, even with one recorded');
    eq(p5.sprints.backlog, [], 'an Epic-level feature is not moved to the backlog either');
    // a feature retyped to Epic in this run: its story's parent waits for the retype
    var s6 = epState(function (s) { s.items[0].jiraKey = 'HW-5'; s.items[0].stories[0].jiraKey = 'HW-6'; s.items[0].stories[1].jiraKey = 'HW-7';
      s.meta.jira.sent = { 'HW-5': { owner: 'feature:f', f: {}, labels: [], type: 'Story', sprint: null },
        'HW-6': { owner: 'story:x', f: {}, labels: ['feature-feat', 'ws-data'], type: 'Story', sprint: null } }; });
    var r6 = { 'HW-5': { summary: 'Feat', type: 'Story', typeId: '10', sprintKnown: true, sprints: [] },
      'HW-6': { summary: 'Child', type: 'Story', typeId: '10', parent: null, sprintKnown: true, sprints: [] },
      'HW-7': { summary: 'Sub', type: 'Subtask', typeId: '12', subtask: true, parent: 'HW-5', sprintKnown: true, sprints: [] },
      'HW-50': { summary: 'Other', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] } };
    var p6 = JR.plan(s6, ecfg, epInfo(r6));
    ok(p6.retypes.some(function (r) { return r.key === 'HW-5'; }), 'the feature retype to Epic is planned');
    var bad = epClient({ rejectTypePut: true });
    bad.post = (function (orig) { return function (p, b) { if (p === '/rest/api/3/bulk/issues/move') { bad.calls.push(['POST', p, b]); return Promise.reject(new Error('no move')); } return orig(p, b); }; })(bad.post);
    return JR.apply(p6, bad, null).then(function (res6) {
      var sp6 = bad.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-6'; })[0];
      ok(sp6 && !sp6[2].fields.parent && !(sp6[2].update && sp6[2].update.labels.some(function (o) { return o.remove; })),
        'retype failed: the story’s other fields go, without the parent or the feature-… label removal');
      ok(res6.sent['HW-6'] && !res6.sent['HW-6'].f.parent && res6.sent['HW-6'].labels.indexOf('feature-feat') !== -1, '…and the record keeps neither, so the next sync tries again');
      var good = epClient();
      return JR.apply(JR.plan(s6, ecfg, epInfo(r6)), good, null).then(function () {
        var idx = function (pred) { for (var i = 0; i < good.calls.length; i++) if (pred(good.calls[i])) return i; return -1; };
        var ti = idx(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-5' && c[2].fields.issuetype; });
        var si = idx(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-6'; });
        ok(ti !== -1 && si > ti, 'retype succeeded: the story parent PUT follows it');
        eq(si !== -1 && good.calls[si][2].fields.parent, { key: 'HW-5' }, '…carrying the parent');
        eq(si !== -1 && good.calls[si][2].update, { labels: [{ remove: 'feature-feat' }] }, '…and the feature-… label removal');
      });
    });
  }).then(function () {
    // a story that was a Sub-task under the feature, now mapped to Story
    var s7 = epState(function (s) { s.items[0].jiraKey = 'HW-5'; s.items[0].stories[0].jiraKey = 'HW-6';
      s.meta.jira.sent = { 'HW-6': { owner: 'story:x', f: { parent: JR.hash(JSON.stringify({ key: 'HW-5' })) }, labels: ['feature-feat', 'ws-data'], type: 'Subtask', sprint: null } }; });
    var r7 = { 'HW-5': { summary: 'Feat', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] },
      'HW-6': { summary: 'Child', type: 'Subtask', typeId: '12', subtask: true, parent: 'HW-5', sprintKnown: true, sprints: [] },
      'HW-50': { summary: 'Other', type: 'Epic', typeId: '1', sprintKnown: true, sprints: [] } };
    var p7 = JR.plan(s7, ecfg, epInfo(r7));
    ok(p7.retypes.some(function (r) { return r.key === 'HW-6' && r.fromSubtask && !r.toSubtask; }), 'Sub-task → Story move planned');
    var c7 = epClient();
    c7.get = function (p) { c7.calls.push(['GET', p]); if (/bulk\/queue/.test(p)) return Promise.resolve({ status: 'COMPLETE' }); return Promise.resolve({ transitions: [] }); };
    var post7 = c7.post;
    c7.post = function (p, b) { if (p === '/rest/api/3/bulk/issues/move') { c7.calls.push(['POST', p, b]); return Promise.resolve({ taskId: 'T7' }); } return post7(p, b); };
    return JR.apply(p7, c7, null).then(function () {
      var put7 = c7.calls.filter(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-6'; })[0];
      eq(put7 && put7[2].fields.parent, { key: 'HW-5' }, 'after the move the feature is set back as Parent');
      eq(put7 && put7[2].update, { labels: [{ remove: 'feature-feat' }] }, '…and the feature-… label removed');
      ok(!c7.calls.some(function (c) { return c[1] === '/rest/api/3/issueLink'; }), '…with no Relates link');
    });
  }).then(function () {
    // fetchRemote reads the parent
    var got = [];
    var fc = { get: function (p) { got.push(p); return Promise.resolve({ fields: { summary: 'S', status: { name: 'To Do', statusCategory: { key: 'new' } },
      issuetype: { id: '10', name: 'Story' }, parent: { key: 'HW-5' } } }); } };
    return JR.fetchRemote(fc, ['HW-6']).then(function (rm) {
      ok(/fields=summary,status,issuetype,parent$/.test(got[0]), 'fetchRemote asks for the parent');
      eq(rm['HW-6'].parent, 'HW-5', 'fetchRemote stores the parent key');
    });
  });
}).then(function () {
  console.log('— field mapping');
  function fmState(jira) {
    return RM.normalizeState({
      meta: { title: 'FM', timelineStart: '2026-07-27', numWeeks: 10, storySizeScheme: 'fibonacci',
        itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Story' },
          { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Task' }],
        hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story'] }] },
        scopeCols: [{ key: 'description' }, { key: 'ac', scope: 'story' }, { key: 'enables' }, { key: 'notes' }, { key: 'cRisk', label: 'Risk level' }, { key: 'cDue', label: 'Target date' }],
        jira: Object.assign({ project: 'HW', pushStories: true, pushEpics: false }, jira || {}) },
      phases: [{ id: 'p1', name: 'P' }],
      items: [{ id: 'f1', num: 1, phaseId: 'p1', feature: 'Feat', description: '<p>Feature body</p>', enables: '<p>Enables text</p>', notes: '<p>Some notes</p>',
        custom: { cRisk: 'High', cDue: '2026-09-01' },
        stories: [{ id: 'st1', num: 10, title: 'Story', type: 'story', size: '5', description: '<p>Story body</p>', ac: '<ul><li>Given a user</li></ul>', custom: { cRisk: 'Medium' } }] }]
    });
  }
  var FMF = JR.fieldCatalog([
    { id: 'summary', name: 'Summary', custom: false, schema: { type: 'string', system: 'summary' } },
    { id: 'customfield_1', name: 'Acceptance Criteria', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
    { id: 'customfield_2', name: 'Notes', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' } },
    { id: 'customfield_3', name: 'Story Points', custom: true, schema: { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float' } },
    { id: 'customfield_4', name: 'Risk Level', custom: true, schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' } },
    { id: 'customfield_5', name: 'Target date', custom: true, schema: { type: 'date', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:datepicker' } },
    { id: 'customfield_6', name: 'Other text', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
    { id: 'customfield_7', name: 'Weird', custom: true, schema: { type: 'any', custom: 'x.y:z' } }
  ]);
  eq(FMF.map(function (f) { return f.id; }).sort(), ['customfield_1', 'customfield_2', 'customfield_3', 'customfield_4', 'customfield_5', 'customfield_6'], 'the catalog keeps custom fields Headway can fill');
  var allOn = {};
  ['customfield_1', 'customfield_2', 'customfield_3', 'customfield_5', 'customfield_6'].forEach(function (id) { allOn[id] = {}; });
  allOn.customfield_4 = { allowedValues: [{ value: 'Low', id: '1' }, { value: 'Medium', id: '2' }, { value: 'High', id: '3' }] };
  function fmInfo(screens) {
    return { remote: {}, types: { byKey: { epic: { name: 'Epic', id: '1', hierarchyLevel: 1 }, feature: { name: 'Story', id: '10' }, story: { name: 'Task', id: '11' } }, known: true, notes: [] },
      startField: null, accounts: {}, board: null, notes: [], fields: FMF, screens: screens === undefined ? { 10: allOn, 11: allOn } : screens };
  }
  function descText(f) { return JR.adfToText(f.description); }
  var fs0 = fmState(), fcfg = JR.cfgOf(fs0, {});
  var fp1 = JR.plan(fs0, fcfg, fmInfo());
  var sf1 = fp1.stories[0].fields, ff1 = fp1.features[0].fields;
  eq(sf1.customfield_1, JR.adfDoc(JR.htmlToAdf('<ul><li>Given a user</li></ul>')), 'AC lands in the Acceptance Criteria (textarea) field as ADF');
  ok(!/Acceptance criteria|Given a user/.test(descText(sf1)), '…and the story description no longer carries it');
  ok(/Story body/.test(descText(sf1)), '…the description itself stays');
  eq(sf1.customfield_3, 5, 'a numeric story size lands in Story Points');
  eq(sf1.customfield_4, { value: 'Medium' }, 'a select field takes the matching allowed option');
  eq(ff1.customfield_2, 'Some notes', 'a single-line text field takes plain text');
  ok(!/Some notes/.test(descText(ff1)) && /Enables text/.test(descText(ff1)), 'mapped Notes leave the feature description; unmapped Enables stay as a section');
  eq(ff1.customfield_4, { value: 'High' }, 'a custom scope column maps by its label (Risk level ↔ Risk Level)');
  eq(ff1.customfield_5, '2026-09-01', 'a date column lands in a date field as ISO');
  // long text into a single-line field is truncated
  var fsL = fmState(); fsL.items[0].notes = '<p>' + new Array(300).join('x') + '</p>';
  var lv = JR.plan(fsL, fcfg, fmInfo()).features[0].fields.customfield_2;
  ok(lv.length === 255 && lv.slice(-1) === '…', 'text over 255 characters is cut with an ellipsis');
  ok(/Notes/.test(descText(JR.plan(fsL, fcfg, fmInfo()).features[0].fields)), '…and a cut built-in section keeps its full text in the description');
  eq([JR.fieldValue('date', '1'), JR.fieldValue('date', 'soon'), JR.fieldValue('date', '2026-09-01'), JR.fieldValue('date', 'Sep 1, 2026'), JR.fieldValue('date', '1 September 2026')],
    [undefined, undefined, '2026-09-01', '2026-09-01', '2026-09-01'], 'dates: ISO or a month name with a year, nothing looser');
  eq([JR.fieldValue('date', '2026-02-31'), JR.fieldValue('date', 'Feb 31, 2026')], [undefined, undefined], 'impossible dates are rejected');
  eq(JR.mappedFieldIds(fs0, FMF).sort(), ['customfield_1', 'customfield_2', 'customfield_3', 'customfield_4', 'customfield_5'], 'the Jira fields a sync reads back are the mapped candidates');
  // no match in options -> stays in the description
  var fsN = fmState(); fsN.items[0].custom.cRisk = 'Catastrophic';
  var fN = JR.plan(fsN, fcfg, fmInfo()).features[0].fields;
  ok(fN.customfield_4 === undefined && !/Risk level|Catastrophic/.test(descText(fN)), 'a custom column value with no matching option is not sent (as before mapping)');
  var fsN2 = fmState({ fieldMap: { cRisk: 'desc' } }); fsN2.items[0].custom.cRisk = 'Catastrophic';
  ok(/Risk level/.test(descText(JR.plan(fsN2, JR.cfgOf(fsN2, {}), fmInfo()).features[0].fields)), '…only an explicit Description section puts it in the description');
  var fsN3 = fmState(); fsN3.items[0].notes = '<p>x</p>';
  var noNotes = {}; Object.keys(allOn).forEach(function (k) { if (k !== 'customfield_2') noNotes[k] = allOn[k]; });
  ok(/Notes/.test(descText(JR.plan(fsN3, fcfg, fmInfo({ 10: noNotes, 11: noNotes })).features[0].fields)), 'a built-in section with no usable field stays in the description (as before)');
  // story built-in sections other than AC were never sent: same rule as custom columns
  var fsSt = fmState(); fsSt.items[0].stories[0].custom.notes = '<p>story note</p>';
  ok(!/story note/.test(descText(JR.plan(fsSt, fcfg, fmInfo({ 10: allOn, 11: noNotes })).stories[0].fields)), 'a story column never sent before stays unsent without a field');
  // non-numeric into a number field
  var fsS = fmState(); fsS.items[0].stories[0].size = '';
  ok(!('customfield_3' in JR.plan(fsS, fcfg, fmInfo()).stories[0].fields), 'an empty size sends nothing on create');
  // field not on the screen
  var noAc = {}; Object.keys(allOn).forEach(function (k) { if (k !== 'customfield_1') noAc[k] = allOn[k]; });
  var fpS = JR.plan(fs0, fcfg, fmInfo({ 10: allOn, 11: noAc }));
  ok(fpS.stories[0].fields.customfield_1 === undefined && /Given a user/.test(descText(fpS.stories[0].fields)), 'a field off the issue type’s screen: the text stays in the description');
  ok(fpS.notes.some(function (n) { return /Acceptance criteria isn.t on the Task screen in HW — kept in the description/.test(n); }), '…with a plan note');
  // unknown screens: assume it is there
  var fpU = JR.plan(fs0, fcfg, fmInfo(null));
  eq(fpU.stories[0].fields.customfield_1 != null, true, 'unknown screens: the matched field is used');
  // no catalog at all: everything in the description
  var infoNoF = fmInfo(); delete infoNoF.fields;
  var fpNF = JR.plan(fs0, fcfg, infoNoF);
  ok(/Given a user/.test(descText(fpNF.stories[0].fields)) && /Some notes/.test(descText(fpNF.features[0].fields)) && !/Risk level/.test(descText(fpNF.features[0].fields)),
    'without Jira’s field list, AC and notes are description sections; custom columns are not sent');
  // size -> Story points only where createmeta shows the field on that type's screen
  var fsP = fmState(); RM.setSizeScheme(fsP, 'points5', 'feature'); fsP.items[0].size = '3';
  var noPts = {}; Object.keys(allOn).forEach(function (k) { if (k !== 'customfield_3') noPts[k] = allOn[k]; });
  eq(JR.plan(fsP, JR.cfgOf(fsP, {}), fmInfo()).features[0].fields.customfield_3, 3, 'a numeric feature size goes to Story points when the feature type’s screen has it');
  var pNo = JR.plan(fsP, JR.cfgOf(fsP, {}), fmInfo({ 10: noPts, 11: allOn }));
  ok(!('customfield_3' in pNo.features[0].fields) && !pNo.notes.some(function (n) { return /Size/.test(n); }), '…not sent (and no note) when the screen lacks it, e.g. an Epic');
  ok(!('customfield_3' in JR.plan(fsP, JR.cfgOf(fsP, {}), fmInfo(null)).features[0].fields), '…and not sent automatically when the screen could not be read');
  // explicit choices
  var fsD = fmState({ fieldMap: { ac: 'desc' } });
  var sD = JR.plan(fsD, JR.cfgOf(fsD, {}), fmInfo()).stories[0].fields;
  ok(sD.customfield_1 === undefined && /Acceptance criteria/.test(descText(sD)), 'fieldMap desc keeps AC in the description');
  var fsE = fmState({ fieldMap: { ac: 'customfield_6' } });
  var sE = JR.plan(fsE, JR.cfgOf(fsE, {}), fmInfo()).stories[0].fields;
  ok(sE.customfield_6 && sE.customfield_1 === undefined, 'an explicit field id overrides the automatic match');
  var fsX = fmState({ fieldMap: { ac: 'customfield_999' } });
  var pX = JR.plan(fsX, JR.cfgOf(fsX, {}), fmInfo());
  ok(/Given a user/.test(descText(pX.stories[0].fields)) && pX.notes.some(function (n) { return /customfield_999/.test(n); }), 'a chosen field Jira no longer has: description + note');
  // records gate mapped fields like any other
  var fsR = fmState(); fsR.items[0].jiraKey = 'HW-1'; fsR.items[0].stories[0].jiraKey = 'HW-2';
  var emptyVals = { customfield_1: null, customfield_2: null, customfield_3: null, customfield_4: null, customfield_5: null, customfield_6: null };
  function withRemote(inf, r) { inf.remote = r; return inf; }
  var rEmpty = { 'HW-1': { summary: 'Feat', values: emptyVals }, 'HW-2': { summary: 'Story', values: emptyVals } };
  var p0 = JR.plan(fsR, JR.cfgOf(fsR, {}), withRemote(fmInfo(), rEmpty));
  var u2 = p0.updates.filter(function (u) { return u.key === 'HW-2'; })[0];
  ok(u2 && u2.fields.customfield_1 && u2.fields.description, 'upgrade: a linked story whose Jira AC field is empty gets the field and its slimmer description once');
  // upgrade with Jira values already there (review fix 1): records as a
  // sync before field mapping left them (no catalog: everything in the description)
  var fsU = fmState(); fsU.items[0].jiraKey = 'HW-1'; fsU.items[0].stories[0].jiraKey = 'HW-2';
  var infoOld = fmInfo(); delete infoOld.fields;
  var pOld = JR.plan(fsU, JR.cfgOf(fsU, {}), infoOld);
  fsU.meta.jira.sent = {};
  pOld.updates.forEach(function (u) { fsU.meta.jira.sent[u.key] = u.record; });
  var rFull = { 'HW-1': { summary: 'Feat', values: { customfield_2: 'Jira notes', customfield_4: { value: 'Low' }, customfield_5: null } },
    'HW-2': { summary: 'Story', values: { customfield_1: JR.adfDoc(JR.htmlToAdf('<p>Jira AC</p>')), customfield_3: 8, customfield_4: null } } };
  var pF = JR.plan(fsU, JR.cfgOf(fsU, {}), withRemote(fmInfo(), rFull));
  var uF2 = pF.updates.filter(function (u) { return u.key === 'HW-2'; })[0];
  ok(uF2 && !('customfield_3' in uF2.fields) && !('customfield_1' in uF2.fields), 'upgrade: Story points and AC Jira already holds are not overwritten');
  ok(uF2 && !('description' in uF2.fields), '…and the AC section stays in that issue’s description (no description re-send)');
  ok(uF2 && uF2.fields.customfield_4 && uF2.fields.customfield_4.value === 'Medium', '…a field Jira has empty is filled');
  ok(uF2 && uF2.caughtF && uF2.caughtF.customfield_3 && uF2.caughtF.customfield_1, '…the held fields are recorded as the baseline');
  ok(pF.notes.some(function (n) { return /^1 issue already has Story Points in Jira — left as it is/.test(n); }), 'one note per held field');
  var uF1 = pF.updates.filter(function (u) { return u.key === 'HW-1'; })[0];
  ok(uF1 && !('customfield_2' in uF1.fields) && !('customfield_4' in uF1.fields) && uF1.fields.customfield_5 === '2026-09-01', 'feature: held Notes and Risk, empty date filled');
  ok(uF1 && !('description' in uF1.fields), '…its Notes section stays in the description');
  // unknown Jira values (not read): nothing is overwritten
  var pU = JR.plan(fsU, JR.cfgOf(fsU, {}), withRemote(fmInfo(), { 'HW-1': { summary: 'Feat' }, 'HW-2': { summary: 'Story' } }));
  ok(!pU.updates.some(function (u) { return Object.keys(u.fields).length; }), 'Jira values not read: nothing is sent');
  // the record keeps the section in place on later syncs; a Headway edit sends both
  var fsK = RM.clone(fsU);
  var cK = { calls: [], get: function () { return Promise.resolve({ transitions: [] }); }, post: function () { return Promise.resolve({}); },
    put: function (p, b) { cK.calls.push([p, b]); return Promise.resolve(null); } };
  return JR.apply(pF, cK, null).then(function (rK) {
    JR.applyToState(fsK, pF, rK, null);
    // a refusal on one issue type leaves other types' updates alone (review fix 2)
    var fs2 = RM.clone(fsR); fs2.items[0].stories[0].custom.notes = '<p>story notes</p>';
    var p2t = JR.plan(fs2, JR.cfgOf(fs2, {}), withRemote(fmInfo(), rEmpty));
    var c2t = { calls: [], get: function () { return Promise.resolve({ transitions: [] }); }, post: function () { return Promise.resolve({}); },
      put: function (p, b) {
        c2t.calls.push([p, b]);
        if (/HW-1$/.test(p) && b.fields.customfield_2 !== undefined) { var e = new Error('x'); e.data = { errors: { customfield_2: 'Field cannot be set.' } }; return Promise.reject(e); }
        return Promise.resolve(null);
      } };
    return JR.apply(p2t, c2t, null).then(function (r2t) {
      var put2 = c2t.calls.filter(function (c) { return /HW-2$/.test(c[0]); })[0];
      ok(put2 && put2[1].fields.customfield_2 === 'story notes', 'Notes refused on the Story-type feature still go to the Task-type story');
      eq(r2t.refused, { customfield_2: ['Story'] }, '…and only Story is recorded as refusing it');
    });
  }).then(function () {
    var fc2 = [];
    return JR.fetchRemote({ get: function (p) { fc2.push(p); return Promise.resolve({ fields: { summary: 'S', customfield_1: 'x' } }); } }, ['HW-9'], null, null, ['customfield_1', 'customfield_3']).then(function (rm) {
      ok(/fields=summary,status,issuetype,parent,customfield_1,customfield_3$/.test(fc2[0]), 'fetchRemote asks for the mapped fields');
      eq(rm['HW-9'].values, { customfield_1: 'x', customfield_3: null }, '…and keeps their values (missing = empty)');
    });
  }).then(function () {
    ok(fsK.meta.jira.sent['HW-2'].keep && fsK.meta.jira.sent['HW-2'].keep.indexOf('customfield_1') !== -1, 'the record remembers the section kept in the description');
    var pK = JR.plan(fsK, JR.cfgOf(fsK, {}), withRemote(fmInfo(), rFull));
    ok(!pK.updates.some(function (u) { return u.changed; }), 'the next sync sends nothing');
    fsK.items[0].stories[0].ac = '<p>New AC</p>';
    var uK = JR.plan(fsK, JR.cfgOf(fsK, {}), withRemote(fmInfo(), rFull)).updates.filter(function (u) { return u.key === 'HW-2'; })[0];
    ok(uK && uK.fields.customfield_1 && uK.fields.description && /New AC/.test(JR.adfToText(uK.fields.description)), 'a Headway AC edit then goes to the field and the kept section');
    ok(fsK.meta.jira.sent['HW-2'].held && fsK.meta.jira.sent['HW-2'].held.indexOf('customfield_1') !== -1, 'held fields are marked in the record');
    fsK.items[0].stories[0].ac = '';
    var uC = JR.plan(fsK, JR.cfgOf(fsK, {}), withRemote(fmInfo(), rFull)).updates.filter(function (u) { return u.key === 'HW-2'; })[0];
    ok(!uC || !('customfield_1' in uC.fields), 'clearing a field Headway never wrote sends no null (Jira’s value stays)');
    fsK.items[0].stories[0].ac = '<p>Mine</p>';
    var pM = JR.plan(fsK, JR.cfgOf(fsK, {}), withRemote(fmInfo(), rFull));
    return JR.apply(pM, cK, null).then(function (rM) {
      JR.applyToState(fsK, pM, rM, null);
      ok((fsK.meta.jira.sent['HW-2'].held || []).indexOf('customfield_1') === -1, 'once Headway writes the field it is no longer held');
      fsK.items[0].stories[0].ac = '';
      var uC2 = JR.plan(fsK, JR.cfgOf(fsK, {}), withRemote(fmInfo(), rFull)).updates.filter(function (u) { return u.key === 'HW-2'; })[0];
      ok(uC2 && uC2.fields.customfield_1 === null, '…and clearing it then clears Jira');
    });
  }).then(function () {
  fsR.meta.jira.sent = { 'HW-2': u2.record, 'HW-1': p0.updates.filter(function (u) { return u.key === 'HW-1'; })[0].record };
  var p1b = JR.plan(fsR, JR.cfgOf(fsR, {}), fmInfo());
  ok(!p1b.updates.some(function (u) { return u.changed; }), 'after that, nothing is sent until Headway changes');
  fsR.items[0].stories[0].ac = '<p>Changed</p>';
  var u2c = JR.plan(fsR, JR.cfgOf(fsR, {}), fmInfo()).updates.filter(function (u) { return u.key === 'HW-2'; })[0];
  eq(Object.keys(u2c.fields), ['customfield_1'], 'an AC edit sends only the AC field');
  fsR.items[0].stories[0].ac = '';
  var u2d = JR.plan(fsR, JR.cfgOf(fsR, {}), fmInfo()).updates.filter(function (u) { return u.key === 'HW-2'; })[0];
  ok(u2d && u2d.fields.customfield_1 === null, 'clearing AC that was sent clears the Jira field');
  // a field Headway never had is not cleared on upgrade
  var fsZ = fmState(); fsZ.items[0].stories[0].jiraKey = 'HW-3'; fsZ.items[0].stories[0].size = '';
  var uZ = JR.plan(fsZ, JR.cfgOf(fsZ, {}), fmInfo()).updates.filter(function (u) { return u.key === 'HW-3'; })[0];
  ok(uZ && !('customfield_3' in uZ.fields), 'an empty Headway value never clears a Jira value it did not send');
  // fingerprint follows the map
  var fpA = JR.fingerprint(fs0), fsM = fmState({ fieldMap: { ac: 'desc' } });
  ok(JR.fingerprint(fsM) !== fpA, 'changing the field map changes the fingerprint');
  var fsC = fmState(); fsC.items[0].custom.cRisk = 'Low';
  ok(JR.fingerprint(fsC) !== fpA, 'a custom column value is part of the fingerprint');
  // refused at write: the text goes back into the description at once, and the refusal is remembered
  var fsW = fmState();
  var pW = JR.plan(fsW, JR.cfgOf(fsW, {}), fmInfo());
  var cw = { calls: [], next: 1 };
  cw.get = function () { return Promise.resolve({ transitions: [] }); };
  cw.put = function () { return Promise.resolve(null); };
  cw.post = function (p, b) {
    cw.calls.push([p, b]);
    if (p !== '/rest/api/3/issue/bulk') return Promise.resolve({});
    var errs = [], iss = [];
    b.issueUpdates.forEach(function (u, i) {
      if (u.fields.customfield_1) errs.push({ failedElementNumber: i, elementErrors: { errors: { customfield_1: 'Field \'customfield_1\' cannot be set. It is not on the appropriate screen, or unknown.' } } });
      else iss.push({ key: 'HW-' + (cw.next++) });
    });
    return Promise.resolve({ issues: iss, errors: errs });
  };
  return JR.apply(pW, cw, null).then(function (rw) {
    var storyPost = cw.calls.filter(function (c) { return c[0] === '/rest/api/3/issue/bulk' && c[1].issueUpdates[0].fields.summary === 'Story'; });
    var last = storyPost[storyPost.length - 1][1].issueUpdates[0].fields;
    ok(!last.customfield_1 && /Given a user/.test(JR.adfToText(last.description)), 'Jira refuses the AC field: the retry puts AC back in the description');
    eq(rw.refused, { customfield_1: ['Task'] }, 'the refusal is reported with its issue type');
    var stW = RM.clone(fsW);
    JR.applyToState(stW, pW, rw, null);
    eq(stW.meta.jira.fieldRefused, { customfield_1: ['Task'] }, 'and remembered in the document');
    var key = rw.storyKeys.st1;
    var pW2 = JR.plan(stW, JR.cfgOf(stW, {}), fmInfo());
    ok(!pW2.updates.some(function (u) { return u.key === key && u.changed; }), 'the next sync keeps AC in the description: nothing to resend');
    ok(pW2.notes.some(function (n) { return /Jira refused/.test(n) && /Acceptance criteria/.test(n); }), '…and says Jira refused it');
  }).then(function () {
    // discovery reads the field list and, when a field matches, the create screens
    var fsD2 = fmState(), seenD = [];
    var dc = { get: function (p) {
      seenD.push(p);
      if (/^\/rest\/api\/3\/project\//.test(p)) return Promise.resolve({ issueTypes: [{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story' }, { id: '11', name: 'Task' }] });
      if (p === '/rest/api/3/field') return Promise.resolve([{ id: 'customfield_1', name: 'Acceptance Criteria', custom: true, schema: { type: 'string', custom: 'x:textarea' } }]);
      var m = /issue\/createmeta\/HW\/issuetypes\/(\d+)\?startAt=(\d+)/.exec(p);
      if (m && m[1] === '11') return Promise.resolve(m[2] === '0' ? { fields: [{ fieldId: 'summary' }], total: 2, startAt: 0, maxResults: 1 } : { fields: [{ fieldId: 'customfield_1' }], total: 2, startAt: 1, maxResults: 1 });
      if (m) return Promise.reject(new Error('no'));
      return Promise.resolve({});
    } };
    return JR.discover(dc, fsD2, JR.cfgOf(fsD2, {}), null).then(function (inf) {
      eq(inf.fields.map(function (f) { return f.id; }), ['customfield_1'], 'discovery keeps the fillable field catalog');
      ok(inf.screens['11'] && inf.screens['11'].customfield_1 && inf.screens['11'].summary, 'createmeta is read page by page per issue type');
      ok(inf.screens['10'] === undefined, 'a createmeta that fails leaves that type unknown');
      ok(!seenD.some(function (p) { return /createmeta\/HW\/issuetypes\/1\?/.test(p); }), 'Epic-level types with no mappable values are not read');
      var dc2 = { get: function (p) { seenD.push(p); if (p === '/rest/api/3/field') return Promise.resolve([]); return dc.get(p); } };
      seenD = [];
      return JR.discover(dc2, fsD2, JR.cfgOf(fsD2, {}), null).then(function () {
        ok(!seenD.some(function (p) { return /createmeta/.test(p); }), 'no matching field: no createmeta calls');
      });
    });
  });
  });
}).then(function () {
  console.log('— Epic parent: failed feature retype, move order, preview note');
  function rsState() {
    return RM.normalizeState({ meta: { title: 'E', timelineStart: '2026-07-27', numWeeks: 20, weeksPerSprint: 2, sprintAnchor: '2026-07-27', sprintAnchorNum: 1,
      itemTypes: [{ key: 'epic', label: 'Epic', icon: 'layers', jira: 'Epic' }, { key: 'feature', label: 'Feature', icon: 'square', jira: 'Epic' }, { key: 'story', label: 'Story', icon: 'bookmark', jira: 'Story' }],
      hierarchy: { levels: [{ key: 'epic', types: ['epic'] }, { key: 'feature', types: ['feature'] }, { key: 'story', types: ['story'] }] },
      jira: { project: 'HW', pushStories: true, pushEpics: false, sprints: false,
        sent: { 'HW-5': { owner: 'feature:f', f: {}, labels: ['ws-data'], type: 'Story', sprint: 3 },
          'HW-6': { owner: 'story:x', f: { parent: JR.hash(JSON.stringify({ key: 'HW-5' })) }, labels: ['feature-feat', 'ws-data'], type: 'Sub-task', sprint: null } } } },
      phases: [{ id: 'p1', name: 'P' }],
      items: [{ id: 'f', num: 1, phaseId: 'p1', feature: 'Feat', workstream: 'Data', jiraKey: 'HW-5', type: 'feature', stories: [{ id: 'x', num: 2, title: 'Child', type: 'story', jiraKey: 'HW-6' }] }] });
  }
  var rsTypes = JR.resolveTypes([{ id: '1', name: 'Epic', hierarchyLevel: 1 }, { id: '10', name: 'Story', hierarchyLevel: 0 }, { id: '12', name: 'Sub-task', subtask: true, hierarchyLevel: -1 }], rsState());
  function rsInfo(r) { return { remote: r, types: rsTypes, startField: null, accounts: {}, notes: [] }; }
  function rsClient(failFeature) {
    var c = { calls: [] };
    c.get = function (p) {
      c.calls.push(['GET', p]);
      if (/bulk\/queue\//.test(p)) return Promise.resolve({ status: p.split('/').pop() === 'HW-5' && failFeature ? 'FAILED' : 'COMPLETE' });
      return Promise.resolve({ transitions: [] });
    };
    c.post = function (p, b) {
      c.calls.push(['POST', p, b]);
      if (/bulk\/issues\/move/.test(p)) { var k = Object.keys(b.targetToSourcesMapping)[0]; return Promise.resolve({ taskId: b.targetToSourcesMapping[k].issueIdsOrKeys[0] }); }
      return Promise.resolve({});
    };
    c.put = function (p, b) { c.calls.push(['PUT', p, b]); if (b.fields && b.fields.issuetype) return Promise.reject(new Error('no')); return Promise.resolve(null); };
    return c;
  }
  var rs = rsState(), rcfg = JR.cfgOf(rs, {});
  var rr1 = { 'HW-5': { summary: 'Feat', type: 'Story', typeId: '10', parent: 'HW-1' }, 'HW-6': { summary: 'Child', type: 'Sub-task', typeId: '12', subtask: true, parent: 'HW-5' } };
  var rp1 = JR.plan(rs, rcfg, rsInfo(rr1));
  ok(rp1.notes.some(function (n) { return /HW-5 will become an Epic; it still has a parent and a sprint in Jira — if the type change fails, clear them in Jira and sync again/.test(n); }),
    'the preview warns that the feature becoming an Epic still has a parent and a sprint');
  var rc1 = rsClient(true);
  return JR.apply(rp1, rc1, null).then(function (res1) {
    var moves = rc1.calls.filter(function (c) { return c[0] === 'POST' && /bulk\/issues\/move/.test(c[1]); }).map(function (c) { return Object.keys(c[2].targetToSourcesMapping)[0]; });
    var firstType = rc1.calls.filter(function (c) { return (c[0] === 'PUT' && c[2].fields && c[2].fields.issuetype) || (c[0] === 'POST' && /bulk\/issues\/move/.test(c[1])); })[0];
    ok(firstType && firstType[0] === 'POST' && JSON.stringify(firstType[2]).indexOf('HW-6') !== -1, 'the story leaves Sub-task before the feature becomes an Epic');
    eq(moves[0], 'HW,10', '…its move is the first type change');
    ok(!(res1.sent['HW-6'] && res1.sent['HW-6'].f.parent), 'a parent held back (feature retype failed) is not left in the record');
    var s2 = RM.clone(rs); JR.applyToState(s2, rp1, res1, null);
    var rr3 = { 'HW-5': { summary: 'Feat', type: 'Epic', typeId: '1', parent: null }, 'HW-6': { summary: 'Child', type: 'Story', typeId: '10', parent: null } };
    var rp3 = JR.plan(s2, rcfg, rsInfo(rr3));
    var u6 = rp3.updates.filter(function (u) { return u.key === 'HW-6'; })[0];
    eq(u6 && u6.fields.parent, { key: 'HW-5' }, 'once the feature is an Epic, the next sync sends the story’s parent');
    // Jira refusing the parent: record drops it too
    var rs4 = rsState();
    // the feature is an Epic already; the story is still a Sub-task whose record holds the sub-task-era parent hash
    var rr4 = { 'HW-5': { summary: 'Feat', type: 'Epic', typeId: '1', parent: null }, 'HW-6': { summary: 'Child', type: 'Sub-task', typeId: '12', subtask: true, parent: 'HW-5' } };
    rs4.meta.jira.sent['HW-5'].type = 'Epic'; rs4.meta.jira.sent['HW-5'].sprint = null;
    var rp4 = JR.plan(rs4, rcfg, rsInfo(rr4));
    var rc4 = rsClient(false);
    rc4.put = function (p, b) {
      rc4.calls.push(['PUT', p, b]);
      if (b.fields && b.fields.parent) { var e = new Error('bad parent'); e.data = { errors: { parent: 'Please select valid parent issue' } }; return Promise.reject(e); }
      return Promise.resolve(null);
    };
    return JR.apply(rp4, rc4, null).then(function (res4) {
      ok(rc4.calls.some(function (c) { return c[0] === 'PUT' && c[1] === '/rest/api/3/issue/HW-6' && c[2].fields.parent; }), 'after the move the parent is sent');
      ok(res4.sent['HW-6'] && !res4.sent['HW-6'].f.parent, 'a parent Jira refused is not recorded as sent');
    });
  });
}).then(function () {
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}, function (e) { console.error(e); process.exit(1); });
