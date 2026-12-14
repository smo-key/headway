/* Desktop (Tauri) folder backend against an in-memory fake Tauri fs (jsdom).
 * Run: NODE_PATH=./node_modules node tests/desktop.test.js */
'use strict';
const fs = require('fs');
const path = require('path');

let JSDOM;
try { JSDOM = require('jsdom').JSDOM; }
catch (e) { console.log('(skipped — jsdom not resolvable in NODE_PATH)'); process.exit(0); }

const makeFakeTauri = require('./fake-tauri.js');
const ROOT = path.join(__dirname, '..');

let passed = 0, failed = 0;
function ok(cond, name) {
  if (cond) { passed++; }
  else { failed++; console.error('  ✗ ' + name); }
}
function eq(a, b, name) {
  const good = JSON.stringify(a) === JSON.stringify(b);
  if (good) passed++;
  else { failed++; console.error('  ✗ ' + name + '\n      got:  ' + JSON.stringify(a) + '\n      want: ' + JSON.stringify(b)); }
}
function section(name) { console.log('— ' + name); }
const tick = (n) => new Promise((res) => setTimeout(res, n || 5));

// boot core + bundle + desktop in a bare jsdom against one fake Tauri
function boot(tauri, extra, opts) {
  const dom = new JSDOM(
    '<!doctype html><html><body>' + (opts && opts.noTopbar ? '' : '<div id="topbar"><div class="tb-right"></div></div>') +
    '<span id="docTitle"></span><div id="toasts"></div></body></html>',
    { url: 'http://localhost/index.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  // the read-retry ladder is 1.2 s / 3 s / 8 s in production; compress every
  // timer so a corrupt-shard case does not take 12 s
  const realSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = function (fn, ms) { return realSetTimeout(fn, Math.min(+ms || 0, 8)); };
  window.__TAURI__ = { core: {}, fs: tauri.fs, dialog: tauri.dialog, window: tauri.window };
  if (opts && opts.webview) window.__TAURI__.webview = opts.webview;
  if (opts && opts.zoom != null) window.localStorage.setItem('headway-zoom-v1', opts.zoom);
  const calls = [];
  const rec = (name) => function () { calls.push({ name, args: Array.prototype.slice.call(arguments) }); return Promise.resolve(); };
  window.HeadwayApp = {
    toast: rec('toast'), noteRecent: rec('noteRecent'), applyExternalEntities: rec('applyExternalEntities'),
    presenceChanged: rec('presenceChanged'), plansChanged: rec('plansChanged'), loadBuffer: rec('loadBuffer'),
    beforeClose: rec('beforeClose'), planShardChanged: rec('planShardChanged'),
  };
  (extra || []).forEach((n) => { window.HeadwayApp[n] = rec(n); });
  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.message));
  for (const f of ['js/core.js', 'js/bundle.js', 'js/desktop.js']) {
    try { window.eval(fs.readFileSync(path.join(ROOT, f), 'utf8')); }
    catch (e) { failed++; console.error('  ✗ ' + f + ' threw on load: ' + e.message); }
  }
  const named = (n) => calls.filter((c) => c.name === n);
  return { window, calls, named, errors, RM: window.RM, RB: window.RMBundle, HD: window.HeadwayDesktop };
}

const USER = 'tester-abc12';
const T0 = '2026-09-01T10:00:00.000Z';
const T1 = '2026-09-01T10:05:00.000Z';
const T2 = '2026-09-01T10:10:00.000Z';
// a project: the <Project>.headway folder (what the user opens) holding
// headway.json + a hidden .headway/ data folder
const PROJ = 'C:/Users/me/OneDrive/Roadmap.headway';
const DIR = PROJ + '/.headway';            // bundleDir: every shard lives below here
const MARKER = PROJ;                       // what the user opens: the project folder

async function main() {
  const tauri = makeFakeTauri();
  const { window, calls, named, errors, RM, RB, HD } = boot(tauri);

  section('boot');
  ok(errors.length === 0, 'no window errors during boot' + (errors.length ? ' — ' + errors.join('; ') : ''));
  ok(HD && typeof HD.openBundle === 'function' && typeof HD.openDialog === 'function', 'HeadwayDesktop has bundle + xlsx methods');
  ['openBundle', 'readPlan', 'flushShards', 'appendHistory', 'rewriteHistory', 'readHistory', 'writePresence', 'readPresence',
    'removePresence', 'removeShard', 'createBundle', 'closeBundle', 'setUserId', 'bundleDir',
    'activePlanId', 'bundleWarnings', 'friendlyFsError', 'classify'].forEach((m) => {
    ok(typeof HD[m] === 'function', 'HeadwayDesktop.' + m + ' exists');
  });

  section('helpers');
  eq(HD.classify('headway.json').kind, 'plans', 'classify headway.json (the project\'s, beside the data folder)');
  eq(HD.classify('plans/p1/meta.json').kind, 'meta', 'classify meta.json');
  eq(HD.classify('plans/p1/items/i1-2-abc.json'), { kind: 'item', planId: 'p1', file: 'i1-2-abc.json', stem: 'i1-2-abc', entityKind: 'items', userId: null }, 'classify item shard');
  eq(HD.classify('plans/p1/phases/x.json').kind, 'phase', 'classify phase');
  eq(HD.classify('plans/p1/team/x.json').kind, 'team', 'classify team');
  eq(HD.classify('plans/p1/costs/x.json').kind, 'cost', 'classify cost');
  eq(HD.classify('plans/p1/items/x.json.tmp').kind, 'tmp', 'classify .tmp');
  eq(HD.classify('history/bob-1.jsonl'), { kind: 'history', planId: null, file: 'bob-1.jsonl', stem: 'bob-1', entityKind: null, userId: 'bob-1' }, 'classify history');
  eq(HD.classify('presence/bob-1.json').kind, 'presence', 'classify presence');
  eq(HD.classify('plans/p1/items/nested/x.json').kind, 'other', 'classify unknown depth');
  eq(HD.classify('desktop.ini').kind, 'other', 'classify stray file');
  eq(HD.friendlyFsError('fs.rename not allowed. Permissions associated with this command: fs:allow-rename'),
    'Headway is missing capability fs:allow-rename', 'friendlyFsError maps a plugin denial');
  eq(HD.friendlyFsError('fs.write_text_file not allowed'), 'Headway is missing capability fs:allow-write-text-file', 'friendlyFsError derives the cap from the command');
  eq(HD.friendlyFsError(new Error('disk full')), 'disk full', 'friendlyFsError passes other errors through');

  section('createBundle + openBundle');
  const fixture = RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
  const contents = RB.migrateFromState(fixture, USER, T0);
  const pid = contents.headway.plans[0].id;
  const out = await HD.createBundle(PROJ, contents);
  eq(out, PROJ, 'createBundle resolves the project folder');
  eq(JSON.parse(tauri.files.get(PROJ + '/headway.json')).docId, contents.headway.docId, 'headway.json at the top of the project folder');
  ok(!tauri.files.has(DIR + '/headway.json'), '…not inside .headway/');
  eq([...tauri.files.keys()].filter((f) => f.indexOf(PROJ + '/') === 0 && f.indexOf(DIR + '/') !== 0), [PROJ + '/headway.json'],
    'headway.json is the ONLY file outside .headway/');
  ok([...tauri.dirs].filter((d) => d.indexOf(PROJ + '/') === 0).every((d) => d === DIR || d.indexOf(DIR + '/') === 0),
    'every folder lives under .headway/');
  eq(tauri.files.has(DIR + '/plans/' + pid + '/meta.json'), true, 'meta.json written');
  const shardCount = [...tauri.files.keys()].filter((f) => f.indexOf(DIR + '/plans/' + pid + '/items/') === 0).length;
  eq(shardCount, fixture.items.length, 'one item shard per item');
  ok([...tauri.files.keys()].every((f) => !/\.tmp$/.test(f)), 'no .tmp left behind');

  let opened = await HD.openBundle(MARKER);
  eq(opened.planId, pid, 'openBundle picks the first plan');
  eq(opened.doc.items.length, fixture.items.length, 'item count matches the fixture');
  eq(opened.doc.phases.length, fixture.phases.length, 'phase count matches the fixture');
  eq(opened.doc.team.length, fixture.team.length, 'team count matches the fixture');
  eq(opened.doc.meta.title, fixture.meta.title, 'meta.title survives');
  eq(opened.warnings, [], 'no warnings on a clean bundle');
  eq(opened.envs.items.length, fixture.items.length, 'envelopes handed back for lastCanon priming');
  eq(HD.bundleDir(), DIR, 'bundleDir set');
  eq(HD.activePlanId(), pid, 'activePlanId set');
  eq(HD.markerPath(), MARKER, 'markerPath set');
  eq(HD.projectDir(), PROJ, 'projectDir is the project folder');
  eq(HD.projectTitle(), fixture.meta.title, 'projectTitle from headway.json');
  eq(opened.marker, PROJ, 'openBundle hands back the project folder');
  eq(window.document.title, fixture.meta.title + ' — Headway', 'window title from headway.json\'s title');
  eq(tauri.watchOpts() && tauri.log.filter((l) => l.op === 'watch').slice(-1)[0].path, PROJ, 'the watch root is the project folder (headway.json + .headway/)');
  ok(tauri.watching() && tauri.watchOpts().recursive === true, 'recursive watch installed');
  eq(named('noteRecent').slice(-1)[0].args, [MARKER, 'bundle'], 'noteRecent(marker, "bundle")');

  section('corrupt shard is skipped with a warning');
  const itemFiles = [...tauri.files.keys()].filter((f) => f.indexOf(DIR + '/plans/' + pid + '/items/') === 0).sort();
  const badPath = itemFiles[0];
  const badEnv = JSON.parse(tauri.files.get(badPath));
  const goodText = tauri.files.get(badPath);
  tauri.files.set(badPath, '{');
  opened = await HD.openBundle(MARKER);
  eq(opened.doc.items.length, fixture.items.length - 1, 'the corrupt item is missing');
  ok(!opened.doc.items.some((it) => it.id === badEnv.id), 'and it is exactly the corrupt one');
  eq(opened.warnings.length, 1, 'exactly one warning');
  ok(opened.warnings[0].path.indexOf(badPath) >= 0, 'warning names the shard');
  tauri.files.set(badPath, goodText);
  opened = await HD.openBundle(MARKER);
  eq(opened.warnings.length, 0, 'clean again');

  section('flushShards writes only the changed shards, atomically');
  const envsById = {};
  opened.envs.items.forEach((e) => { envsById[e.id] = e; });
  const [idA, idB] = opened.doc.items.slice(0, 2).map((it) => it.id);
  const entA = Object.assign({}, RB.unwrap(envsById[idA]), { notes: 'flushed A' });
  const entB = Object.assign({}, RB.unwrap(envsById[idB]), { size: 'XL' });
  const envA = RB.wrap(entA, envsById[idA], USER, T1);
  const envB = RB.wrap(entB, envsById[idB], USER, T1);
  const mark = tauri.log.length;
  const res = await HD.flushShards(DIR, pid, [
    { kind: 'items', id: idA, env: envA, baseRev: envsById[idA].rev },
    { kind: 'items', id: idB, env: envB, baseRev: envsById[idB].rev },
  ]);
  const writes = tauri.log.slice(mark).filter((l) => l.op === 'writeTextFile' && l.path.indexOf('/plans/') >= 0);
  eq(writes.length, 2, 'exactly 2 shard writes');
  eq(res.written.map((w) => w.id), [idA, idB], 'written ids');
  eq(res.merged, [], 'nothing needed a disk merge');
  const iA = tauri.log.findIndex((l, i) => i >= mark && l.op === 'writeTextFile' && l.path === DIR + '/plans/' + pid + '/items/' + idA + '.json.tmp');
  ok(iA >= 0, 'writeTextFile to <id>.json.tmp logged');
  ok(tauri.log[iA + 1] && tauri.log[iA + 1].op === 'rename' && tauri.log[iA + 1].to === DIR + '/plans/' + pid + '/items/' + idA + '.json',
    'immediately followed by rename → <id>.json');
  const diskA = JSON.parse(tauri.files.get(DIR + '/plans/' + pid + '/items/' + idA + '.json'));
  eq(diskA.fields.notes, 'flushed A', 'shard on disk carries the new value');
  eq(diskA.rev, envsById[idA].rev + 1, 'rev bumped');
  ok(!tauri.files.has(DIR + '/plans/' + pid + '/items/' + idA + '.json.tmp'), 'tmp gone after rename');
  ok(/\n  "fields"/.test(tauri.files.get(DIR + '/plans/' + pid + '/items/' + idA + '.json')), 'shards are pretty-printed');
  eq(RB.canonicalize(diskA), res.written[0].canon, 'returned canon = canonical of what is on disk');

  section('echo: our own write is not applied');
  let before = named('applyExternalEntities').length;
  await tauri.emitPaths(DIR + '/plans/' + pid + '/items/' + idA + '.json');
  await tauri.emitPaths(DIR.replace(/\//g, '\\') + '\\plans\\' + pid + '\\items\\' + idB + '.json');
  await tick();
  eq(named('applyExternalEntities').length, before, 'applyExternalEntities not called for own writes (either separator)');
  await tauri.emitPaths(DIR + '/plans/' + pid + '/items/' + idA + '.json.tmp');
  await tauri.emitPaths(DIR + '/history/' + USER + '.jsonl');
  await tick();
  eq(named('applyExternalEntities').length, before, '.tmp and history events are ignored');

  section('peer change is applied once with the disk envelope');
  const peer = JSON.parse(JSON.stringify(diskA));
  peer.fields.notes = 'peer note';
  peer.fieldsAt.notes = T2;
  peer.updatedAt = T2; peer.updatedBy = 'peer-zz999'; peer.rev = diskA.rev + 1;
  tauri.files.set(DIR + '/plans/' + pid + '/items/' + idA + '.json', JSON.stringify(peer));
  before = named('applyExternalEntities').length;
  await tauri.emitPaths(DIR + '/plans/' + pid + '/items/' + idA + '.json');
  await tick();
  eq(named('applyExternalEntities').length, before + 1, 'applyExternalEntities called once');
  const batch = named('applyExternalEntities').slice(-1)[0].args[0];
  eq(batch.length, 1, 'one entity in the batch');
  eq(batch[0].kind, 'items', 'kind is the RMBundle kind');
  eq(batch[0].id, idA, 'id is the item id');
  eq(batch[0].env.fields.notes, 'peer note', 'env carries the peer notes');
  eq(batch[0].env.fields.size, diskA.fields.size, '…and the other fields from disk');
  eq(batch[0].env.fields.name, diskA.fields.name, '…including name');
  await tauri.emitPaths(DIR + '/plans/' + pid + '/items/' + idA + '.json');
  await tick();
  eq(named('applyExternalEntities').length, before + 1, 'a repeat event for the same content is an echo now');
  // a change in another plan is not applied live
  tauri.files.set(DIR + '/plans/other-plan/items/' + idA + '.json', JSON.stringify(peer));
  await tauri.emitPaths(DIR + '/plans/other-plan/items/' + idA + '.json');
  await tick();
  eq(named('applyExternalEntities').length, before + 1, 'other plan ignored');
  // batch: two peer files in one event → one call
  const peerB = JSON.parse(tauri.files.get(DIR + '/plans/' + pid + '/items/' + idB + '.json'));
  peerB.fields.notes = 'peer B'; peerB.fieldsAt.notes = T2; peerB.updatedAt = T2; peerB.updatedBy = 'peer-zz999'; peerB.rev++;
  const peerA2 = JSON.parse(JSON.stringify(peer)); peerA2.fields.notes = 'peer note 2'; peerA2.fieldsAt.notes = '2026-09-01T10:11:00.000Z'; peerA2.updatedAt = peerA2.fieldsAt.notes; peerA2.rev++;
  tauri.files.set(DIR + '/plans/' + pid + '/items/' + idB + '.json', JSON.stringify(peerB));
  tauri.files.set(DIR + '/plans/' + pid + '/items/' + idA + '.json', JSON.stringify(peerA2));
  await tauri.emitPaths([DIR + '/plans/' + pid + '/items/' + idA + '.json', DIR + '/plans/' + pid + '/items/' + idB + '.json']);
  await tick();
  eq(named('applyExternalEntities').length, before + 2, 'two paths in one event → one call');
  eq(named('applyExternalEntities').slice(-1)[0].args[0].map((x) => x.id).sort(), [idA, idB].sort(), '…carrying both ids');

  section('flushShards merges a shard a peer moved on');
  // our env was based on rev r, but disk is now at peerA2.rev with a newer notes stamp
  const mine = RB.wrap(Object.assign({}, RB.unwrap(diskA), { size: 'S' }), diskA, USER, T1);
  const res2 = await HD.flushShards(DIR, pid, [{ kind: 'items', id: idA, env: mine, baseRev: diskA.rev }]);
  eq(res2.merged, [idA], 'merge reported');
  const afterMerge = JSON.parse(tauri.files.get(DIR + '/plans/' + pid + '/items/' + idA + '.json'));
  eq(afterMerge.fields.size, 'S', 'my size landed');
  eq(afterMerge.fields.notes, 'peer note 2', 'peer notes preserved');
  eq(res2.written[0].env.fields.notes, 'peer note 2', 'returned env is the merged one');

  section('conflict sibling absorbed and removed');
  const canonPath = DIR + '/plans/' + pid + '/items/' + idB + '.json';
  const canonEnv = JSON.parse(tauri.files.get(canonPath));
  const sib = JSON.parse(JSON.stringify(canonEnv));
  sib.fields.size = 'XS'; sib.fieldsAt.size = T2; sib.updatedAt = T2; sib.updatedBy = 'peer-zz999';
  const sibPath = DIR + '/plans/' + pid + '/items/' + idB + '-OMC-HOST.json';
  tauri.files.set(sibPath, JSON.stringify(sib));
  before = named('applyExternalEntities').length;
  await tauri.emitPaths(sibPath, 'create');
  await tick();
  const merged = JSON.parse(tauri.files.get(canonPath));
  eq(merged.fields.size, 'XS', 'canonical shard has the sibling size');
  eq(merged.fields.notes, canonEnv.fields.notes, 'canonical keeps its own newer fields');
  ok(!tauri.files.has(sibPath), 'sibling file removed');
  eq(named('applyExternalEntities').length, before + 1, 'merged result applied once');
  eq(named('applyExternalEntities').slice(-1)[0].args[0][0].env.fields.size, 'XS', '…with the merged env');
  // the canonical's own watch event after the absorb is an echo
  await tauri.emitPaths(canonPath);
  await tick();
  eq(named('applyExternalEntities').length, before + 1, 'rewrite of the canonical is an echo');
  // a sibling found on open is absorbed too
  const sib2 = JSON.parse(JSON.stringify(merged));
  sib2.fields.notes = 'sibling on open'; sib2.fieldsAt.notes = '2026-09-01T10:20:00.000Z'; sib2.updatedAt = sib2.fieldsAt.notes; sib2.updatedBy = 'peer-zz999';
  tauri.files.set(sibPath, JSON.stringify(sib2));
  opened = await HD.openBundle(MARKER);
  ok(!tauri.files.has(sibPath), 'sibling present at open is removed');
  eq(JSON.parse(tauri.files.get(canonPath)).fields.notes, 'sibling on open', 'canonical shard absorbed it');
  eq(opened.doc.items.filter((it) => it.id === idB)[0].notes, 'sibling on open', 'assembled doc reflects the merge');
  eq(opened.doc.items.length, fixture.items.length, 'no duplicate item from the sibling');
  eq(opened.warnings, [], 'no warnings');
  // an EMPTY conflict sibling (OneDrive leaves 0-byte copies) has nothing to
  // merge: once the retry ladder gives up it is removed quietly, as long as
  // its canonical shard is there
  tauri.files.set(sibPath, '');
  opened = await HD.openBundle(MARKER);
  ok(!tauri.files.has(sibPath), 'an empty conflict sibling is removed on open');
  eq(opened.warnings, [], '…without a "could not be read" warning');
  ok(tauri.files.has(canonPath), '…and the canonical shard is untouched');
  // the same empty copy arriving through the watcher
  tauri.files.set(sibPath, '   \n');
  await tauri.emitPaths(sibPath, 'create');
  await tick(); await tick();
  ok(!tauri.files.has(sibPath), 'an empty sibling that arrives later is removed too');
  eq(HD.bundleWarnings(), [], '…without a warning');
  // empty, but no canonical shard beside it: keep it and warn (something is off)
  const orphanPath = DIR + '/plans/' + pid + '/items/zz-no-such-item-OMC-HOST.json';
  tauri.files.set(orphanPath, '');
  opened = await HD.openBundle(MARKER);
  ok(tauri.files.has(orphanPath), 'an empty file without its canonical shard is kept');
  eq(opened.warnings.length, 1, '…and still warned about');
  tauri.files.delete(orphanPath);
  // an empty CANONICAL shard is never removed (only -COMPUTERNAME siblings)
  const canonText = tauri.files.get(canonPath);
  const emptyCanon = DIR + '/plans/' + pid + '/items/zz-empty.json';
  tauri.files.set(emptyCanon, '');
  opened = await HD.openBundle(MARKER);
  ok(tauri.files.has(emptyCanon), 'an empty canonical-looking shard is kept');
  tauri.files.delete(emptyCanon);
  eq(tauri.files.get(canonPath), canonText, 'canonical text unchanged throughout');
  opened = await HD.openBundle(MARKER);
  // removeShard refuses the canonical
  let refused = null;
  await HD.removeShard(DIR, 'plans/' + pid + '/items/' + idB + '.json').catch((e) => { refused = e; });
  ok(refused && /refusing/.test(refused.message), 'removeShard refuses a canonical shard');
  ok(tauri.files.has(canonPath), '…and the file is still there');
  refused = null;
  await HD.removeShard(DIR, 'headway.json').catch((e) => { refused = e; });
  ok(refused && /refusing/.test(refused.message), 'removeShard refuses headway.json');

  section('plans + presence events');
  before = named('plansChanged').length;
  await tauri.emitPaths(PROJ + '/headway.json');
  await tick();
  eq(named('plansChanged').length, before + 1, 'plansChanged called for the project folder\'s headway.json');
  eq(named('plansChanged').slice(-1)[0].args[0].plans[0].id, pid, '…with the parsed headway.json');
  {
    // anything else in the project folder (Finder / Explorer litter) is ignored
    const n0 = calls.length;
    tauri.files.set(PROJ + '/.DS_Store', 'x');
    await tauri.emitPaths([PROJ + '/.DS_Store', PROJ + '/desktop.ini'], 'create');
    await tick();
    eq(calls.length, n0, 'a .DS_Store / desktop.ini event in the project folder calls nothing');
    tauri.files.delete(PROJ + '/.DS_Store');
  }
  HD.setUserId(USER);
  await HD.writePresence(DIR, 'peer-zz999', { name: 'Peer', planId: pid, editing: [idA], ts: 1 });
  await tauri.emitPaths(DIR + '/presence/peer-zz999.json');
  await tick();
  eq(named('presenceChanged').slice(-1)[0].args, ['peer-zz999', { name: 'Peer', planId: pid, editing: [idA], ts: 1 }], 'presenceChanged(userId, obj)');
  before = named('presenceChanged').length;
  await HD.writePresence(DIR, USER, { name: 'Me', planId: pid, editing: [], ts: 2 });
  await tauri.emitPaths(DIR + '/presence/' + USER + '.json');
  await tick();
  eq(named('presenceChanged').length, before, 'own presence event skipped');
  await tauri.emitPaths(DIR + '/presence/peer-zz999.json', 'remove');
  await tick();
  eq(named('presenceChanged').slice(-1)[0].args, ['peer-zz999', null], 'remove → presenceChanged(userId, null)');

  section('presence round-trip');
  const pres = await HD.readPresence(DIR);
  eq(Object.keys(pres).sort(), ['peer-zz999', USER].sort(), 'readPresence lists both');
  eq(pres[USER].name, 'Me', '…with parsed content');
  tauri.files.set(DIR + '/presence/broken.json', '{nope');
  eq(Object.keys(await HD.readPresence(DIR)).indexOf('broken'), -1, 'unparsable presence skipped');
  await HD.removePresence(DIR, 'peer-zz999');
  ok(!tauri.files.has(DIR + '/presence/peer-zz999.json'), 'removePresence deletes');
  await HD.removePresence(DIR, 'peer-zz999');
  ok(true, 'removePresence of a missing file resolves');

  section('history');
  const line = RB.historyLine({ t: 1, u: 'Me', label: 'Edit', n: 1 }, USER, pid);
  await HD.appendHistory(DIR, USER, line);
  await HD.appendHistory(DIR, USER, Object.assign({}, line, { t: 2 }));
  const hist = await HD.readHistory(DIR);
  eq(hist[USER].slice(-2).map((l) => l.t), [1, 2], 'appendHistory appends, readHistory parses');
  eq(hist[USER].length, contents.history[USER].length + 2, 'legacy lines from the migration kept');
  await HD.rewriteHistory(DIR, USER, [line]);
  eq((await HD.readHistory(DIR))[USER].length, 1, 'rewriteHistory replaces the file');

  section('closeBundle');
  await HD.closeBundle();
  eq(HD.bundleDir(), null, 'bundleDir cleared');
  eq(HD.activePlanId(), null, 'activePlanId cleared');
  ok(!tauri.files.has(DIR + '/presence/' + USER + '.json'), 'own presence removed on close');
  ok(!tauri.watching(), 'watcher stopped');
  eq(window.document.title, 'Headway — Roadmap Planner', 'title reset');

  section('openBundle failures');
  let err = null;
  await HD.openBundle('C:/nowhere/Nope.headway').catch((e) => { err = e; });
  ok(err && /Not a Headway project: “Nope\.headway” has no headway\.json/.test(err.message), 'a missing folder rejects: ' + (err && err.message));
  tauri.dirs.add('C:/x/Plain');
  tauri.files.set('C:/x/Plain/notes.txt', 'hi');
  err = null;
  await HD.openBundle('C:/x/Plain').catch((e) => { err = e; });
  ok(err && /has no headway\.json/.test(err.message), 'a folder without headway.json is refused: ' + (err && err.message));
  tauri.dirs.add('C:/x/Bad.headway');
  tauri.files.set('C:/x/Bad.headway/headway.json', JSON.stringify({ format: 'headway-bundle-v1', docId: 'doc-bad', title: 'Bad', plans: [{ id: 'p1', name: 'P' }] }));
  err = null;
  await HD.openBundle('C:/x/Bad.headway').catch((e) => { err = e; });
  ok(err && /\.headway folder inside it is missing/.test(err.message), 'headway.json without the hidden .headway/ data folder is refused: ' + (err && err.message));
  tauri.files.set('C:/x/Bad.headway/headway.json', '{"format":"headway-bundle-v1"}');
  err = null;
  await HD.openBundle('C:/x/Bad.headway').catch((e) => { err = e; });
  ok(err && /plan list/.test(err.message), 'headway.json without plans rejects');
  tauri.files.set('C:/x/Junk.headway/headway.json', 'hello');
  err = null;
  await HD.openBundle('C:/x/Junk.headway').catch((e) => { err = e; });
  ok(err && /not valid JSON/.test(err.message), 'a headway.json that is not JSON is refused: ' + (err && err.message));
  eq(HD.bundleDir(), null, 'a failed open leaves no bundle state');
  // the project's headway.json or its data folder picked instead opens the project
  for (const alt of [PROJ + '/headway.json', DIR, DIR + '/']) {
    const oa = await HD.openBundle(alt);
    eq([oa.marker, HD.bundleDir(), HD.markerPath()], [PROJ, DIR, PROJ], 'openBundle(' + alt.slice(PROJ.length) + ') opens the project folder');
    await HD.closeBundle();
  }
  {
    // the folder name need not end in .headway
    tauri.moveDir(PROJ, 'C:/Users/me/OneDrive/Renamed by hand');
    const oa = await HD.openBundle('C:/Users/me/OneDrive/Renamed by hand');
    eq(oa.marker, 'C:/Users/me/OneDrive/Renamed by hand', 'a project folder without the .headway suffix still opens');
    await HD.closeBundle();
    tauri.moveDir('C:/Users/me/OneDrive/Renamed by hand', PROJ);
  }

  section('close hook');
  const closeCalls = named('beforeClose').length;
  const prevented = await tauri.requestClose();
  ok(prevented === true, 'close request is intercepted');
  eq(named('beforeClose').length, closeCalls + 1, 'beforeClose called');
  ok(tauri.log.some((l) => l.op === 'destroy'), 'window destroyed after beforeClose settled');
  {
    // a page without the editor header (no #topbar) still lands its flush on close
    const tNo = makeFakeTauri();
    const bNo = boot(tNo, [], { noTopbar: true });
    const preventedNo = await tNo.requestClose();
    ok(preventedNo === true, 'without #topbar the close request is still intercepted');
    eq(bNo.named('beforeClose').length, 1, 'and beforeClose still runs');
  }

  section('denied capability surfaces, never masked');
  const t2 = makeFakeTauri({ deny: ['rename'] });
  const b2 = boot(t2);
  const c2 = b2.RB.migrateFromState(b2.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js')))), USER, T0);
  err = null;
  await b2.HD.createBundle(PROJ, c2).catch((e) => { err = e; });
  ok(err && err.message.indexOf('fs:allow-rename') >= 0, 'createBundle rejects naming fs:allow-rename: ' + (err && err.message));
  // a bundle that already exists (written by a peer), then a flush from a build missing the cap
  const t3 = makeFakeTauri();
  const b3 = boot(t3);
  await b3.HD.createBundle(PROJ, c2);
  const o3 = await b3.HD.openBundle(MARKER);
  const id3 = o3.doc.items[0].id;
  const e3 = o3.envs.items.filter((e) => e.id === id3)[0];
  t3.deny.add('rename');
  const shardPath = DIR + '/plans/' + o3.planId + '/items/' + id3 + '.json';
  const textBefore = t3.files.get(shardPath);
  const mark3 = t3.log.length;
  err = null;
  await b3.HD.flushShards(DIR, o3.planId, [{ kind: 'items', id: id3, env: b3.RB.wrap(Object.assign({}, b3.RB.unwrap(e3), { notes: 'nope' }), e3, USER, T1), baseRev: e3.rev }])
    .catch((e) => { err = e; });
  ok(err && err.message.indexOf('fs:allow-rename') >= 0, 'flushShards rejects naming fs:allow-rename');
  eq(t3.files.get(shardPath), textBefore, 'shard on disk untouched — direct-write fallback did NOT run');
  ok(!t3.log.slice(mark3).some((l) => l.op === 'writeTextFile' && l.path === shardPath), 'no direct write of the shard logged');
  ok(!t3.files.has(shardPath + '.tmp'), 'tmp cleaned up');
  before = b3.named('applyExternalEntities').length;
  await t3.emitPaths(shardPath);
  await tick();
  eq(b3.named('applyExternalEntities').length, before, 'lastShardJson rolled back: the unchanged shard is still an echo');

  section('rename retry then in-place fallback on a sharing violation');
  const t4 = makeFakeTauri();
  const b4 = boot(t4);
  await b4.HD.createBundle(PROJ, c2);
  const o4 = await b4.HD.openBundle(MARKER);
  const id4 = o4.doc.items[0].id;
  const e4 = o4.envs.items.filter((e) => e.id === id4)[0];
  const realRename = t4.fs.rename;
  let renameTries = 0;
  t4.fs.rename = () => { renameTries++; return Promise.reject('The process cannot access the file because it is being used by another process. (os error 32)'); };
  const mark4 = t4.log.length;
  const r4 = await b4.HD.flushShards(DIR, o4.planId, [{ kind: 'items', id: id4, env: b4.RB.wrap(Object.assign({}, b4.RB.unwrap(e4), { notes: 'busy' }), e4, USER, T1), baseRev: e4.rev }]);
  eq(renameTries, 4, 'rename attempted 1 + 3 retries');
  eq(r4.written.length, 1, 'flush still resolves');
  const p4 = DIR + '/plans/' + o4.planId + '/items/' + id4 + '.json';
  eq(JSON.parse(t4.files.get(p4)).fields.notes, 'busy', 'in-place fallback wrote the shard');
  ok(!t4.files.has(p4 + '.tmp'), 'tmp removed after fallback');
  ok(t4.log.slice(mark4).some((l) => l.op === 'writeTextFile' && l.path === p4), 'direct write logged');
  t4.fs.rename = realRename;

  section('in-place fallback re-merges a peer shard that landed during the rename retries');
  const t5 = makeFakeTauri();
  const b5 = boot(t5);
  await b5.HD.createBundle(PROJ, c2);
  const o5 = await b5.HD.openBundle(MARKER);
  const id5 = o5.doc.items[0].id;
  const e5 = o5.envs.items.filter((e) => e.id === id5)[0];
  const p5 = DIR + '/plans/' + o5.planId + '/items/' + id5 + '.json';
  // the peer edits a DIFFERENT field and its write is what holds the target
  const peer5 = b5.RB.wrap(Object.assign({}, b5.RB.unwrap(e5), { size: 'L' }), e5, 'peer-zz999', T1);
  const realRename5 = t5.fs.rename;
  let tries5 = 0;
  t5.fs.rename = () => {
    tries5++;
    if (tries5 === 2) t5.files.set(p5, JSON.stringify(peer5)); // lands mid-retry
    return Promise.reject('The process cannot access the file because it is being used by another process. (os error 32)');
  };
  const mine5 = b5.RB.wrap(Object.assign({}, b5.RB.unwrap(e5), { notes: 'mine' }), e5, USER, T1);
  const r5 = await b5.HD.flushShards(DIR, o5.planId, [{ kind: 'items', id: id5, env: mine5, baseRev: e5.rev }]);
  const disk5 = JSON.parse(t5.files.get(p5));
  eq(disk5.fields.notes, 'mine', 'our field is on disk');
  eq(disk5.fields.size, 'L', 'the peer field that landed mid-retry is NOT lost');
  eq(r5.written[0].env.fields.size, 'L', 'the returned env is what landed (merged), not the stale local');
  eq(r5.written[0].canon, b5.RB.canonicalize(disk5), 'the echo key matches the merged shard on disk');
  t5.fs.rename = realRename5;
  before = b5.named('applyExternalEntities').length;
  await t5.emitPaths(p5);
  await tick();
  eq(b5.named('applyExternalEntities').length, before, 'the merged write is recognised as our own echo');

  section('pathExists');
  eq(await HD.pathExists(DIR), true, 'pathExists: the bundle folder exists');
  eq(await HD.pathExists(DIR + '/'), true, 'pathExists tolerates a trailing slash');
  eq(await HD.pathExists('C:/Users/me/OneDrive/Nope.headway'), false, 'pathExists: a missing folder is false');

  section('readPresence skips one unreadable file instead of failing the scan');
  const t6 = makeFakeTauri();
  const b6 = boot(t6);
  await b6.HD.createBundle(PROJ, c2);
  await b6.HD.writePresence(DIR, 'good-aaa11', { name: 'Good', planId: 'p', editing: [], ts: 1 });
  await b6.HD.writePresence(DIR, 'bad-bbb22', { name: 'Bad', planId: 'p', editing: [], ts: 1 });
  const realRead6 = t6.fs.readTextFile;
  t6.fs.readTextFile = (p) => /bad-bbb22\.json$/.test(p) ? Promise.reject('The system cannot find the file specified. (os error 2)') : realRead6(p);
  const pres6 = await b6.HD.readPresence(DIR);
  ok(pres6['good-aaa11'] && pres6['good-aaa11'].name === 'Good', 'the readable presence file is returned');
  ok(!('bad-bbb22' in pres6), 'the unreadable one is skipped');
  t6.fs.readTextFile = realRead6;

  section('a denied read surfaces once, without burning the retry ladder');
  const t7 = makeFakeTauri();
  const b7 = boot(t7);
  await b7.HD.createBundle(PROJ, c2);
  const o7 = await b7.HD.openBundle(MARKER);
  const id7 = o7.doc.items[0].id;
  const p7 = DIR + '/plans/' + o7.planId + '/items/' + id7 + '.json';
  t7.deny.add('readTextFile');
  const toasts7 = b7.named('toast').length;
  const t7start = Date.now();
  await t7.emitPaths(p7);
  await tick();
  await t7.emitPaths(p7);
  await tick();
  ok(Date.now() - t7start < 1000, 'no 12 s ladder on a capability gap (took ' + (Date.now() - t7start) + ' ms)');
  const newToasts7 = b7.named('toast').slice(toasts7);
  eq(newToasts7.length, 1, 'exactly one toast for two denied events');
  ok(newToasts7.length && String(newToasts7[0].args[0]).indexOf('fs:allow-read-text-file') >= 0, 'the toast names the missing capability: ' + (newToasts7[0] && newToasts7[0].args[0]));
  ok(b7.HD.bundleWarnings().some((w) => /fs:allow-read-text-file/.test(w.err)), 'and the warning records it too');
  t7.deny.delete('readTextFile');

  section('writeHeadway / readHeadway: the plan list merges by id');
  const t8 = makeFakeTauri({ dialogOpen: () => 'C:/picked/Parent', dialogSave: (o) => 'C:/picked/' + ((o && o.defaultPath) || 'out') });
  const b8 = boot(t8);
  t8.dirs.add('C:/picked'); // the dialog only ever returns folders that exist
  ['pickFolder', 'exportBlob', 'readHeadway', 'writeHeadway'].forEach((m) => ok(typeof b8.HD[m] === 'function', 'HeadwayDesktop.' + m + ' exists'));
  await b8.HD.createBundle(PROJ, c2);
  const hw0 = await b8.HD.readHeadway(DIR);
  eq(hw0.plans.length, c2.headway.plans.length, 'readHeadway parses the plan list');
  eq(await b8.HD.readHeadway('C:/nowhere/None.headway'), null, 'readHeadway of a missing folder is null');
  const entry = b8.RB.newPlanEntry('plan-b', 'Plan B', T1);
  const hw1 = await b8.HD.writeHeadway(DIR, { plans: [entry] });
  eq(hw1.plans.map((p) => p.name), c2.headway.plans.map((p) => p.name).concat('Plan B'), 'a new entry is appended, existing ones kept');
  eq([hw1.format, hw1.docId, hw1.title], ['headway-bundle-v1', c2.headway.docId, c2.headway.title], 'other keys kept');
  ok(/\n  "plans"/.test(t8.files.get(PROJ + '/headway.json')), 'pretty-printed');
  ok(!t8.files.has(PROJ + '/headway.json.tmp') && !t8.files.has(DIR + '/headway.json'), 'written atomically (no tmp left), beside the data folder — not in it');
  ok(t8.log.some((l) => l.op === 'rename' && l.to === PROJ + '/headway.json'), 'tmp → rename observed');
  // a peer's concurrent entry on disk survives our write
  const disk8 = JSON.parse(t8.files.get(PROJ + '/headway.json'));
  disk8.plans.push(b8.RB.newPlanEntry('plan-c', 'Peer plan', T1));
  t8.files.set(PROJ + '/headway.json', JSON.stringify(disk8));
  const hw2 = await b8.HD.writeHeadway(DIR, { plans: [Object.assign({}, entry, { name: 'Plan B2', updatedAt: T2 })] });
  eq(hw2.plans.filter((p) => p.id === 'plan-b')[0].name, 'Plan B2', 'rename lands (later updatedAt wins)');
  ok(hw2.plans.some((p) => p.id === 'plan-c'), 'the peer\'s entry survives our write');
  const hw3 = await b8.HD.writeHeadway(DIR, { plans: [{ id: 'plan-b', name: 'Plan B2', deleted: true, createdAt: T1, updatedAt: T2 }] });
  eq(hw3.plans.filter((p) => p.id === 'plan-b')[0].deleted, true, 'a tombstone entry lands');
  const hw4 = await b8.HD.writeHeadway(DIR, { plans: [Object.assign({}, entry, { name: 'Late rename', updatedAt: '2026-09-01T11:00:00.000Z' })] });
  eq(hw4.plans.filter((p) => p.id === 'plan-b')[0].deleted, true, 'a later rename does not undelete');
  eq(JSON.parse(t8.files.get(PROJ + '/headway.json')).plans.length, hw4.plans.length, 'what resolved is what is on disk');

  section('pickFolder / exportBlob adopt nothing');
  eq(await b8.HD.pickFolder(), 'C:/picked/Parent', 'pickFolder resolves the chosen folder');
  const o8 = await b8.HD.openBundle(MARKER);
  const blob8 = { arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer) };
  const ep = await b8.HD.exportBlob(blob8, 'Roadmap.xlsx', 'xlsx', 'Excel workbook');
  eq(ep, 'C:/picked/Roadmap.xlsx', 'exportBlob resolves the written path');
  eq(Array.from(t8.files.get('C:/picked/Roadmap.xlsx')), [1, 2, 3], 'bytes written');
  eq(await b8.HD.exportBlob(blob8, 'Plain', 'xlsx'), 'C:/picked/Plain.xlsx', 'the extension is appended when missing');
  eq(b8.HD.bundleDir(), DIR, 'bundle session untouched');
  ok(t8.watching() && t8.watchOpts().recursive === true, 'the recursive bundle watch is still the active one');
  eq(b8.named('noteRecent').filter((c) => c.args[0] === 'C:/picked/Roadmap.xlsx').length, 0, 'an export is not a recent');
  const t8b = makeFakeTauri({ dialogSave: () => null, dialogOpen: () => null });
  const b8b = boot(t8b);
  eq(await b8b.HD.exportBlob(blob8, 'x.xlsx'), null, 'cancelled save → null');
  eq(await b8b.HD.pickFolder(), null, 'cancelled folder pick → null');

  section('planShardChanged for a shard of a plan we are not viewing');
  const idX = o8.doc.items[0].id;
  const otherPath = DIR + '/plans/other-plan/items/' + idX + '.json';
  t8.files.set(otherPath, t8.files.get(DIR + '/plans/' + o8.planId + '/items/' + idX + '.json'));
  before = b8.named('planShardChanged').length;
  const applied8 = b8.named('applyExternalEntities').length;
  await t8.emitPaths(otherPath);
  await tick();
  eq(b8.named('planShardChanged').length, before + 1, 'planShardChanged called once');
  eq(b8.named('planShardChanged').slice(-1)[0].args, ['other-plan'], '…with that plan\'s id');
  eq(b8.named('applyExternalEntities').length, applied8, 'and nothing applied live');
  await t8.emitPaths(DIR + '/plans/other-plan/meta.json');
  await tick();
  eq(b8.named('planShardChanged').length, before + 2, 'a meta shard of another plan reports too');
  await t8.emitPaths(PROJ + '/headway.json');
  await tick();
  eq(b8.named('planShardChanged').length, before + 2, 'headway.json is not a plan shard');

  section('createProject: named after the title, " (2)" on a collision, beside other files');
  {
    const tp = makeFakeTauri();
    const bp = boot(tp);
    const fx = bp.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cp = bp.RB.migrateFromState(fx, USER, T0);
    tp.dirs.add('C:/work');
    tp.files.set('C:/work/Plan.xlsx', 'xlsx bytes');
    const m1 = await bp.HD.createProject('C:/work', 'Plan', cp);
    eq(m1, 'C:/work/Plan.headway', 'first project: <Title>.headway');
    ok(tp.files.has('C:/work/Plan.headway/headway.json') && [...tp.files.keys()].some((k) => k.indexOf('C:/work/Plan.headway/.headway/plans/') === 0), '…with headway.json at its top and its data under .headway/');
    eq(tp.files.get('C:/work/Plan.xlsx'), 'xlsx bytes', 'the file beside it is untouched');
    const m2 = await bp.HD.createProject('C:/work', 'plan', bp.RB.migrateFromState(fx, USER, T0));
    eq(m2, 'C:/work/plan (2).headway', 'a taken name (case-insensitive) gets " (2)" before the extension');
    const m3 = await bp.HD.createProject('C:/work', 'a/b: c?', bp.RB.migrateFromState(fx, USER, T0));
    eq(m3, 'C:/work/a b c.headway', 'the title is sanitised for the folder');
    eq(JSON.parse(tp.files.get(m3 + '/headway.json')).title, fx.meta.title, 'headway.json keeps the document title');
  }

  section('copyProject (Save as…): a complete copy with a new id; the original untouched');
  {
    const tc = makeFakeTauri();
    const bc = boot(tc);
    bc.HD.setUserId(USER);
    const fx = bc.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    fx.options = [{ id: 'opt-b', name: 'Plan B', doc: JSON.parse(JSON.stringify(fx)) }];
    const cc = bc.RB.migrateFromState(fx, USER, T0);
    const SRC = 'C:/w/Orig.headway';
    const srcProj = await bc.HD.createBundle(SRC, cc);
    await bc.HD.writePresence(SRC + '/.headway', 'peer-1', { name: 'Peer', ts: 1 });
    tc.files.set(SRC + '/.headway/plans/' + cc.headway.plans[0].id + '/items/x.json.tmp', '{');
    const snap = new Map([...tc.files.entries()].filter(([k]) => k.indexOf(SRC + '/') === 0));
    const newProj = await bc.HD.copyProject(SRC + '/.headway', 'C:/w/Copy.headway', 'Copy');
    eq(newProj, 'C:/w/Copy.headway', 'resolves the new project folder');
    const hwNew = JSON.parse(tc.files.get('C:/w/Copy.headway/headway.json'));
    ok(hwNew.docId && hwNew.docId !== cc.headway.docId, 'a NEW bundle id in headway.json');
    eq(hwNew.title, 'Copy', 'titled with the new name');
    ok(!tc.files.has('C:/w/Copy.headway/.headway/headway.json'), 'no headway.json inside the data folder');
    eq(tc.log.filter((l) => l.op !== 'watch' && String(l.path).indexOf('C:/w/Copy.headway') === 0).slice(-1)[0].path, 'C:/w/Copy.headway/headway.json', 'headway.json lands last');
    eq(hwNew.plans.map((p) => p.id), cc.headway.plans.map((p) => p.id), 'every plan comes along');
    const relOf = (root) => [...tc.files.keys()].filter((k) => k.indexOf(root + '/') === 0).map((k) => k.slice(root.length + 1));
    const srcShards = relOf(SRC + '/.headway').filter((r) => /^plans\/.*\.json$/.test(r)).sort();
    eq(relOf('C:/w/Copy.headway/.headway').filter((r) => /^plans\/.*\.json$/.test(r)).sort(), srcShards, 'every shard of every plan is copied');
    ok(srcShards.length > fx.items.length * 2, 'both plans\' shards (' + srcShards.length + ')');
    const itemRel = srcShards.find((r) => /\/items\//.test(r));
    eq(tc.files.get('C:/w/Copy.headway/.headway/' + itemRel), tc.files.get(SRC + '/.headway/' + itemRel), 'shards are copied verbatim');
    eq(tc.files.get('C:/w/Copy.headway/.headway/history/' + USER + '.jsonl'), tc.files.get(SRC + '/.headway/history/' + USER + '.jsonl'), 'history copied over');
    eq(relOf('C:/w/Copy.headway/.headway').filter((r) => /^presence\//.test(r)), [], 'no presence copied');
    ok(!relOf('C:/w/Copy.headway/.headway').some((r) => /\.tmp$/.test(r)), 'no .tmp copied');
    // several plans: each keeps its own title (the project name is headway.json + folder)
    cc.headway.plans.forEach((p) => {
      const env = JSON.parse(tc.files.get('C:/w/Copy.headway/.headway/plans/' + p.id + '/meta.json'));
      eq(bc.RB.unwrap(env).meta.title, fx.meta.title, 'plan ' + p.name + ': keeps its own title');
    });
    let same = true;
    snap.forEach((v, k) => { if (tc.files.get(k) !== v) same = false; });
    ok(same && [...tc.files.keys()].filter((k) => k.indexOf(SRC + '/') === 0).length === snap.size, 'the original is untouched');
    eq(JSON.parse(tc.files.get(srcProj + '/headway.json')).docId, cc.headway.docId, 'the original keeps its id');
    const opened = await bc.HD.openBundle(newProj);
    eq(opened.doc.meta.title, fx.meta.title, 'the copy opens with the plan\'s own title');
    eq(bc.HD.projectTitle(), 'Copy', '…in the project named Copy');
    eq(opened.doc.items.length, fx.items.length, '…and every item');
    let err = null;
    await bc.HD.copyProject(SRC + '/.headway', 'C:/w/Copy.headway', 'Copy').catch((e) => { err = e; });
    ok(err && /already exists/.test(err.message), 'an existing target folder is refused: ' + (err && err.message));
  }

  section('copyProject: a shard that vanishes mid-copy is skipped; any other failure leaves no partial folder');
  {
    const tc = makeFakeTauri();
    const bc3 = boot(tc);
    bc3.HD.setUserId(USER);
    const fx = bc3.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cc = bc3.RB.migrateFromState(fx, USER, T0);
    await bc3.HD.createBundle('C:/v/Src.headway', cc);
    const pid = cc.headway.plans[0].id;
    const gone = 'C:/v/Src.headway/.headway/plans/' + pid + '/items/' + cc.plans[pid].items[0].id + '.json';
    tc.beforeRead = (p) => { if (p === gone) tc.files.delete(p); }; // a peer's sync client removed it after the listing
    let err = null;
    const mk = await bc3.HD.copyProject('C:/v/Src.headway/.headway', 'C:/v/Copy.headway', 'Copy').catch((e) => { err = e; });
    tc.beforeRead = null;
    ok(!err && mk === 'C:/v/Copy.headway', 'the copy completes: ' + (err && err.message));
    eq([...tc.files.keys()].filter((k) => k.indexOf('C:/v/Copy.headway/.headway/plans/' + pid + '/items/') === 0).length, cc.plans[pid].items.length - 1, 'every other shard copied');
    tc.mkdirFails = (p) => (p.indexOf('C:/v/Copy2.headway/.headway/plans') === 0 ? 'Access is denied. (os error 5)' : null);
    err = null;
    await bc3.HD.copyProject('C:/v/Src.headway/.headway', 'C:/v/Copy2.headway', 'Copy2').catch((e) => { err = e; });
    tc.mkdirFails = null;
    ok(err && /denied/.test(err.message), 'the failure is reported: ' + (err && err.message));
    ok(![...tc.files.keys()].some((k) => k.indexOf('C:/v/Copy2') === 0) && ![...tc.dirs].some((d) => d.indexOf('C:/v/Copy2') === 0), 'no partial folder is left behind');
    // a source with no headway.json beside its data folder is refused before anything is written
    tc.files.delete('C:/v/Src.headway/headway.json');
    err = null;
    await bc3.HD.copyProject('C:/v/Src.headway/.headway', 'C:/v/Copy3.headway', 'Copy3').catch((e) => { err = e; });
    ok(err && /headway\.json is missing/.test(err.message), 'a source without headway.json is refused: ' + (err && err.message));
    ok(![...tc.files.keys()].some((k) => k.indexOf('C:/v/Copy3') === 0) && ![...tc.dirs].some((d) => d.indexOf('C:/v/Copy3') === 0), '…leaving nothing behind');
  }

  section('copyProject with several plans: the project is named; every plan keeps its own title');
  {
    const tc = makeFakeTauri();
    const bc2 = boot(tc);
    bc2.HD.setUserId(USER);
    const fx = bc2.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    fx.meta.title = 'Plan A title';
    const cc = bc2.RB.migrateFromState(fx, USER, T0);
    await bc2.HD.createBundle('C:/c/Multi.headway', cc);
    const fb = bc2.RM.clone(fx); fb.meta.title = 'Plan B title';
    const chB = [{ kind: 'meta', id: 'meta', env: bc2.RB.wrapMeta(fb, null, USER, T0), baseRev: 0 }];
    await bc2.HD.flushShards('C:/c/Multi.headway/.headway', 'plan-b', chB);
    await bc2.HD.writeHeadway('C:/c/Multi.headway/.headway', { plans: [bc2.RB.newPlanEntry('plan-b', 'Plan B', T0)] });
    const nm = await bc2.HD.copyProject('C:/c/Multi.headway/.headway', 'C:/c/Copy.headway', 'The Copy');
    eq(nm, 'C:/c/Copy.headway', 'resolves the new project folder');
    const hwc = JSON.parse(tc.files.get(nm + '/headway.json'));
    eq(hwc.title, 'The Copy', 'headway.json: the project name');
    eq(hwc.plans.map((p) => p.id).sort(), [cc.headway.plans[0].id, 'plan-b'].sort(), 'headway.json: both plans');
    const metaTitle = (pid) => bc2.RB.unwrap(JSON.parse(tc.files.get('C:/c/Copy.headway/.headway/plans/' + pid + '/meta.json'))).meta.title;
    eq([metaTitle(cc.headway.plans[0].id), metaTitle('plan-b')], ['Plan A title', 'Plan B title'], 'plan titles kept');
  }

  section('renameProject: the project folder follows the title');
  {
    const tr = makeFakeTauri();
    const br = boot(tr, ['bundleMoved', 'bundleGone', 'bundleDetached', 'bundleReattached']);
    br.HD.setUserId(USER);
    const fx = br.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cr = br.RB.migrateFromState(fx, USER, T0);
    // a peer's sync client moved a project folder: its headway.json keeps the docId, the title follows
    const retitle = (proj, title) => {
      const hw = JSON.parse(tr.files.get(proj + '/headway.json'));
      hw.title = title;
      tr.files.set(proj + '/headway.json', JSON.stringify(hw));
    };
    const m0 = await br.HD.createBundle('C:/w/Alpha.headway', cr);
    const o = await br.HD.openBundle(m0);
    const nFiles = [...tr.files.keys()].filter((k) => k.indexOf('C:/w/Alpha.headway/') === 0).length;
    const res = await br.HD.renameProject('Beta: v2');
    eq(res, { marker: 'C:/w/Beta v2.headway', dir: 'C:/w/Beta v2.headway/.headway', renamed: true }, 'resolves the new project folder + data folder');
    eq([...tr.files.keys()].filter((k) => k.indexOf('C:/w/Alpha') === 0), [], 'nothing left under the old name');
    eq([...tr.files.keys()].filter((k) => k.indexOf('C:/w/Beta v2.headway/') === 0).length, nFiles, 'every file moved with the folder');
    eq(tr.log.filter((l) => l.op === 'rename' && l.dir).slice(-1)[0], { op: 'rename', from: 'C:/w/Alpha.headway', to: 'C:/w/Beta v2.headway', path: 'C:/w/Beta v2.headway', dir: true }, 'one folder rename');
    eq(JSON.parse(tr.files.get(res.marker + '/headway.json')).docId, cr.headway.docId, 'headway.json moved with it, same docId (its title is the app\'s writeHeadway)');
    eq([br.HD.bundleDir(), br.HD.markerPath(), br.HD.projectDir(), br.HD.projectTitle()], [res.dir, res.marker, res.marker, 'Beta: v2'], 'the open project is re-pointed');
    const ws = tr.log.filter((l) => l.op === 'watch');
    eq(ws.slice(-1)[0].path, res.marker, 'the watcher restarted on the new project folder');
    ok(tr.watching(), '…and is live');
    eq(br.named('noteRecent').slice(-1)[0].args, [res.marker, 'bundle'], 'recents told about the new project folder');
    eq(br.window.document.title, 'Beta: v2 — Headway', 'window title follows');
    // writes land in the new folder, never re-create the old one
    const env0 = o.envs.items[0];
    const upd = br.RB.wrap(Object.assign(br.RB.unwrap(env0), { notes: 'after rename' }), env0, USER, T1);
    await br.HD.flushShards(br.HD.bundleDir(), o.planId, [{ kind: 'items', id: env0.id, env: upd, baseRev: env0.rev }]);
    ok(tr.files.has(res.dir + '/plans/' + o.planId + '/items/' + env0.id + '.json'), 'a flush after the rename writes into the new folder');
    await br.HD.writePresence('C:/w/Alpha.headway/.headway', USER, { ts: 1 });
    ok(![...tr.files.keys()].some((k) => k.indexOf('C:/w/Alpha') === 0) && ![...tr.dirs].some((d) => d.indexOf('C:/w/Alpha') === 0), 'a late heartbeat for the old folder does not re-create it');

    section('renameProject: nothing on disk when the folder name does not change');
    const l2 = tr.log.length;
    const r2 = await br.HD.renameProject('Beta v2');
    eq(r2, { marker: res.marker, dir: res.dir, renamed: false }, 'no folder rename; same folder handed back');
    eq(tr.log.slice(l2).filter((l) => l.op !== 'watch' && l.op !== 'unwatch'), [], 'nothing written (the app writes headway.json\'s title)');
    eq(br.HD.projectTitle(), 'Beta v2', 'the project title is updated');
    eq(br.window.document.title, 'Beta v2 — Headway', '…and the window title');

    section('renameProject failures keep the old name');
    tr.dirs.add('C:/w/Taken.headway');
    let err = null;
    await br.HD.renameProject('Taken').catch((e) => { err = e; });
    ok(err && /already exists/.test(err.message), 'an existing target folder is refused: ' + (err && err.message));
    ok(tr.files.has(res.marker + '/headway.json') && br.HD.markerPath() === res.marker, 'folder and path unchanged');
    tr.renameFails = (a, b) => (b === 'C:/w/Gamma.headway' ? 'The process cannot access the file because it is being used by another process. (os error 32)' : null);
    err = null;
    await br.HD.renameProject('Gamma').catch((e) => { err = e; });
    ok(err && /used by another process/.test(err.message), 'a folder held by a sync client: the error says why: ' + (err && err.message));
    ok(tr.files.has(res.marker + '/headway.json') && ![...tr.files.keys()].some((k) => k.indexOf('C:/w/Gamma') === 0), 'the project is still whole under its old name');
    eq([br.HD.bundleDir(), br.HD.markerPath()], [res.dir, res.marker], 'still the old folder');
    eq(tr.log.filter((l) => l.op === 'watch').slice(-1)[0].path, res.marker, 'the watcher is back on the old project folder');
    ok(tr.watching(), '…and live');
    tr.renameFails = null;
    const r3 = await br.HD.renameProject('Gamma');
    eq(r3.marker, 'C:/w/Gamma.headway', 'the same rename succeeds once the folder is free');

    section('a peer renamed the folder: followed by docId');
    tr.moveDir('C:/w/Gamma.headway', 'C:/w/Delta.headway');
    retitle('C:/w/Delta.headway', 'Delta');
    // decoys that sort first: another project, and a stray copy of our headway.json with no data folder
    tr.dirs.add('C:/w/Decoy.headway/.headway');
    tr.files.set('C:/w/Decoy.headway/headway.json', JSON.stringify({ format: 'headway-bundle-v1', docId: 'someone-else', title: 'Decoy', plans: [] }));
    tr.dirs.add('C:/w/Copy of Delta.headway');
    tr.files.set('C:/w/Copy of Delta.headway/headway.json', tr.files.get('C:/w/Delta.headway/headway.json'));
    const presBefore = [...tr.files.keys()].length;
    const hb = await br.HD.writePresence(r3.dir, USER, { ts: 2 });
    eq(hb, false, 'the heartbeat into the vanished folder is skipped');
    ok(![...tr.dirs].some((d) => d.indexOf('C:/w/Gamma') === 0) && ![...tr.files.keys()].some((k) => k.indexOf('C:/w/Gamma') === 0), '…and does not re-create it');
    ok(await (async () => { for (let i = 0; i < 50 && br.named('bundleMoved').length === 0; i++) await tick(); return br.named('bundleMoved').length === 1; })(), 'the app is told the project moved');
    eq(br.named('bundleMoved')[0].args[0], { marker: 'C:/w/Delta.headway', dir: 'C:/w/Delta.headway/.headway', from: r3.marker, title: 'Delta' }, '…where to (same docId AND a data folder — not the other project, not the stray headway.json)');
    eq([br.HD.bundleDir(), br.HD.markerPath(), br.HD.projectTitle()], ['C:/w/Delta.headway/.headway', 'C:/w/Delta.headway', 'Delta'], 're-pointed');
    eq(tr.log.filter((l) => l.op === 'watch').slice(-1)[0].path, 'C:/w/Delta.headway', 'watching the new project folder');
    eq(await br.HD.checkBundleLocation(), 'ok', 'a check now finds it in place');
    ok([...tr.files.keys()].length >= presBefore, 'nothing was removed');
    tr.removeDir('C:/w/Copy of Delta.headway');

    section('a watch event on the vanished root starts the search too');
    tr.moveDir('C:/w/Delta.headway', 'C:/w/Epsilon.headway');
    retitle('C:/w/Epsilon.headway', 'Epsilon');
    await tr.emitPaths('C:/w/Delta.headway/.headway', 'remove');
    ok(await (async () => { for (let i = 0; i < 50 && br.named('bundleMoved').length < 2; i++) await tick(); return br.named('bundleMoved').length === 2; })(), 'followed after the event');
    eq(br.HD.markerPath(), 'C:/w/Epsilon.headway', 'on the new project folder');

    section('headway.json briefly missing (a sync client re-creating it): nothing happens');
    {
      const hwp = 'C:/w/Epsilon.headway/headway.json', keep = tr.files.get(hwp);
      const before = [br.named('bundleMoved').length, br.named('bundleDetached').length, br.named('toast').length];
      tr.files.delete(hwp);
      await tr.emitPaths(hwp, 'remove');
      await tick(30);
      eq(await br.HD.checkBundleLocation(), 'ok', 'the data folder is still there → ok');
      eq([br.named('bundleMoved').length, br.named('bundleDetached').length, br.named('toast').length], before, 'no follow, no detach, no toast');
      eq(br.HD.bundleDir(), 'C:/w/Epsilon.headway/.headway', 'still on the same folder');
      tr.files.set(hwp, keep);
    }

    section('the data folder vanishes and is back within the backoff: no state change, no toast');
    {
      const before = [br.named('bundleMoved').length, br.named('bundleDetached').length, br.named('toast').length];
      tr.moveDir('C:/w/Epsilon.headway/.headway', 'C:/stash/eps');
      let n = 0;
      tr.onExists = (p) => { if (p === 'C:/w/Epsilon.headway/.headway' && ++n === 2) tr.moveDir('C:/stash/eps', 'C:/w/Epsilon.headway/.headway'); };
      eq(await br.HD.checkBundleLocation(), 'ok', 'back on a retry → ok');
      tr.onExists = null;
      ok(n >= 2, 'it was looked for again (backoff), not given up on at once');
      eq([br.named('bundleMoved').length, br.named('bundleDetached').length, br.named('toast').length], before, 'no follow, no detach, no toast');
      eq(br.HD.bundleDir(), 'C:/w/Epsilon.headway/.headway', 'still on the same folder');
      ok(tr.watching(), 'the watcher was left alone');
    }

    section('a piecemeal peer rename (headway.json first, the data folder later) is followed once complete');
    {
      tr.moveDir('C:/w/Epsilon.headway', 'C:/w/Zeta.headway');
      retitle('C:/w/Zeta.headway', 'Zeta');
      tr.moveDir('C:/w/Zeta.headway/.headway', 'C:/stash/zdata');
      const moved0 = br.named('bundleMoved').length;
      let n = 0, movedEarly = false;
      tr.onExists = (p) => {
        if (p !== 'C:/w/Epsilon.headway/.headway') return;
        n++;
        if (br.named('bundleMoved').length > moved0) movedEarly = true;
        if (n === 2) tr.moveDir('C:/stash/zdata', 'C:/w/Zeta.headway/.headway');
      };
      eq(await br.HD.checkBundleLocation(), 'moved', 'followed');
      tr.onExists = null;
      ok(!movedEarly && n >= 2, 'not followed before the data folder landed');
      eq(br.HD.markerPath(), 'C:/w/Zeta.headway', 'on the new project folder');
      eq(br.named('bundleDetached').length, 0, 'never detached on the way');
    }

    section('confirmed gone: detached — the session and its path are kept; re-attached when the folder returns');
    {
      const zdir = 'C:/w/Zeta.headway/.headway';
      tr.moveDir('C:/w/Zeta.headway', 'C:/stash/zeta');
      eq(await br.HD.checkBundleLocation(), 'detached', 'resolves detached');
      eq(br.named('bundleGone').length, 0, 'bundleGone is never called');
      eq(br.named('bundleDetached').length, 1, 'bundleDetached called once');
      eq(br.named('bundleDetached')[0].args[0], { marker: 'C:/w/Zeta.headway', title: 'Zeta' }, '…with what was open');
      eq([br.HD.bundleDir(), br.HD.markerPath()], [zdir, 'C:/w/Zeta.headway'], 'the session keeps its folder');
      ok(br.HD.isDetached(), 'isDetached()');
      ok(!tr.watching(), 'no watcher on a missing folder');
      let err = null;
      const env0 = o.envs.items[0];
      await br.HD.flushShards(zdir, o.planId, [{ kind: 'items', id: env0.id, env: env0, baseRev: 0 }]).catch((e) => { err = e; });
      ok(err && /gone/.test(err.message), 'a flush into the missing folder rejects: ' + (err && err.message));
      eq(await br.HD.writePresence(zdir, USER, { ts: 3 }), false, 'a heartbeat is skipped');
      ok(![...tr.dirs].some((d) => d.indexOf('C:/w/Zeta') === 0) && ![...tr.files.keys()].some((k) => k.indexOf('C:/w/Zeta') === 0), 'the missing folder is not re-created');
      eq(await br.HD.checkBundleLocation(), 'detached', 'still missing → still detached');
      eq(br.named('bundleDetached').length, 1, '…without telling the app again');
      // back without its headway.json yet: not complete, still detached
      const hwZ = tr.files.get('C:/stash/zeta/headway.json');
      tr.files.delete('C:/stash/zeta/headway.json');
      tr.moveDir('C:/stash/zeta', 'C:/w/Zeta.headway');
      eq(await br.HD.checkBundleLocation(), 'detached', 'the data folder back but no headway.json → still detached');
      eq(br.named('bundleReattached').length, 0, '…not re-attached');
      tr.files.set('C:/w/Zeta.headway/headway.json', hwZ);
      ok(await (async () => { for (let i = 0; i < 100 && br.named('bundleReattached').length === 0; i++) await tick(); return br.named('bundleReattached').length === 1; })(), 'the retry re-attaches once the folder is complete again');
      eq(br.named('bundleReattached')[0].args[0], { marker: 'C:/w/Zeta.headway', dir: zdir }, '…to the same folder');
      ok(!br.HD.isDetached() && tr.watching(), 'attached and watched again');
      const upd = br.RB.wrap(Object.assign(br.RB.unwrap(env0), { notes: 'after re-attach' }), env0, USER, T2);
      await br.HD.flushShards(zdir, o.planId, [{ kind: 'items', id: env0.id, env: upd, baseRev: 99 }]);
      ok(/after re-attach/.test(tr.files.get(zdir + '/plans/' + o.planId + '/items/' + env0.id + '.json')), 'flushes land again');
      await br.HD.closeBundle();
      eq(await br.HD.checkBundleLocation(), 'none', 'nothing open → none');
    }
  }

  section('after the watcher is re-pointed, peer shards that landed in the gap are applied');
  {
    const tg = makeFakeTauri();
    const bg = boot(tg, ['bundleMoved', 'bundleReattached']);
    bg.HD.setUserId(USER);
    const fx = bg.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cg = bg.RB.migrateFromState(fx, USER, T0);
    const og = await bg.HD.openBundle(await bg.HD.createBundle('C:/g/One.headway', cg));
    const pid = og.planId;
    const peerEdit = (root, env, note) => {
      const p = root + '/.headway/plans/' + pid + '/items/' + env.id + '.json';
      const e = JSON.parse(tg.files.get(p));
      e.fields.notes = note; e.fieldsAt.notes = T2; e.updatedAt = T2; e.updatedBy = 'peer-zz999'; e.rev = e.rev + 1;
      tg.files.set(p, JSON.stringify(e));
    };
    const [e1, e2, e3] = og.envs.items;
    const applied = () => bg.named('applyExternalEntities').map((c) => c.args[0].map((x) => x.id + ':' + (x.env.fields && x.env.fields.notes)));
    // 1. our own rename: a peer write lands while the watcher is off
    tg.renameFails = (a, b) => { if (a === 'C:/g/One.headway' && b === 'C:/g/Two.headway') peerEdit('C:/g/One.headway', e1, 'during our rename'); return null; };
    await bg.HD.renameProject('Two');
    tg.renameFails = null;
    await tick(20);
    eq(applied(), [[e1.id + ':during our rename']], 'our rename: the gap\'s peer shard is applied once');
    // 2. a followed peer rename: a shard changed in the new place before we followed
    tg.moveDir('C:/g/Two.headway', 'C:/g/Three.headway');
    peerEdit('C:/g/Three.headway', e2, 'before we followed');
    eq(await bg.HD.checkBundleLocation(), 'moved', 'followed');
    await tick(20);
    eq(applied().slice(1), [[e2.id + ':before we followed']], 'a followed rename: the changed shard is applied, nothing else');
    // 3. re-attached: changed while detached
    tg.moveDir('C:/g/Three.headway', 'C:/stash/g3');
    eq(await bg.HD.checkBundleLocation(), 'detached', 'detached');
    peerEdit('C:/stash/g3', e3, 'while we were detached');
    tg.moveDir('C:/stash/g3', 'C:/g/Three.headway');
    eq(await bg.HD.checkBundleLocation(), 'reattached', 're-attached');
    await tick(20);
    eq(applied().slice(2), [[e3.id + ':while we were detached']], 're-attached: the changed shard is applied');
  }

  section('L7: only an event on the data folder itself (or its project folder) starts a location check');
  {
    const tw = makeFakeTauri();
    const bw = boot(tw, ['bundleMoved', 'bundleDetached']);
    bw.HD.setUserId(USER);
    const fx = bw.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    await bw.HD.openBundle(await bw.HD.createBundle('C:/l/Proj.headway', bw.RB.migrateFromState(fx, USER, T0)));
    eq(tw.log.filter((l) => l.op === 'watch').slice(-1)[0].path, 'C:/l/Proj.headway', 'the watch root is the project folder');
    let checks = 0;
    tw.onExists = (p) => { if (p === 'C:/l/Proj.headway/.headway') checks++; };
    await tw.emitPaths(['C:/elsewhere/other.json', '/private/var/folders/x/C:/l/Proj.headway/.headway', 'C:/l/Proj Other.headway/.headway',
      'C:/l/Proj.headway/headway.json', 'C:/l/Proj.headway/.DS_Store'], 'remove');
    await tick(30);
    eq(checks, 0, 'paths outside the folder (a symlink / NFD alias, a sibling) and files inside start no check');
    await tw.emitPaths('C:/l/Proj.headway', 'modify');
    await tick(30);
    ok(checks > 0, 'the project folder entry itself does');
    checks = 0;
    await tw.emitPaths('C:/l/Proj.headway/.headway/', 'remove');
    await tick(30);
    ok(checks > 0, '…and so does the data folder itself');
    tw.onExists = null;
    eq([bw.named('bundleMoved').length, bw.named('bundleDetached').length], [0, 0], 'the folder is there: nothing followed or detached');
  }

  section('a peer rename mid-flush: the old folder is never re-created; every shard lands in the new one');
  for (const how of ['inside a shard write', 'between two shards']) {
    const tm = makeFakeTauri();
    const bm = boot(tm, ['bundleMoved', 'bundleDetached']);
    bm.HD.setUserId(USER);
    const fx = bm.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cm = bm.RB.migrateFromState(fx, USER, T0);
    const mk = await bm.HD.createBundle('C:/m/Old.headway', cm);
    const om = await bm.HD.openBundle(mk);
    const envs = om.envs.items.slice(0, 4);
    const changes = envs.map((e) => ({ kind: 'items', id: e.id, env: bm.RB.wrap(Object.assign(bm.RB.unwrap(e), { notes: 'mid-flush ' + e.id }), e, USER, T1), baseRev: e.rev }));
    let moved = false;
    const peerRename = () => {
      moved = true;
      tm.moveDir('C:/m/Old.headway', 'C:/m/New.headway');
      const hw = JSON.parse(tm.files.get('C:/m/New.headway/headway.json'));
      hw.title = 'New';
      tm.files.set('C:/m/New.headway/headway.json', JSON.stringify(hw));
    };
    let n = 0;
    if (how === 'inside a shard write') {
      tm.beforeWrite = (p) => { if (!moved && /^C:\/m\/Old\.headway\/\.headway\/plans\/.*\.json\.tmp$/.test(p) && ++n === 2) peerRename(); };
    } else {
      tm.onExists = (p) => { if (!moved && p === 'C:/m/Old.headway/.headway' && ++n === 2) peerRename(); };
    }
    const res = await bm.HD.flushShards(om.headway ? bm.HD.bundleDir() : '', om.planId, changes).catch((e) => ({ err: e }));
    tm.beforeWrite = null; tm.onExists = null;
    ok(moved, how + ': the peer rename happened mid-flush');
    ok(!res.err, how + ': the flush resolves: ' + (res.err && res.err.message));
    eq(res.dir, 'C:/m/New.headway/.headway', how + ': resolves the folder it ended in');
    eq((res.written || []).length, 4, how + ': all four shards written');
    eq(envs.map((e) => { const f = tm.files.get('C:/m/New.headway/.headway/plans/' + om.planId + '/items/' + e.id + '.json'); return !!f && JSON.parse(f).fields.notes === 'mid-flush ' + e.id; }), [true, true, true, true], how + ': every shard is in New.headway/');
    ok(![...tm.files.keys()].some((k) => k.indexOf('C:/m/Old') === 0) && ![...tm.dirs].some((d) => d.indexOf('C:/m/Old') === 0), how + ': nothing re-created under Old/');
    eq(bm.named('bundleMoved').length, 1, how + ': the app is told once');
    eq(bm.named('bundleDetached').length, 0, how + ': never detached');
  }
  {
    // the mkdir fallback still makes a missing sub-folder inside a LIVE data folder (a new plan's kind dir)
    const tm = makeFakeTauri();
    const bm = boot(tm);
    const fx = bm.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cm = bm.RB.migrateFromState(fx, USER, T0);
    await bm.HD.createBundle('C:/m/Live', cm);
    const env = cm.plans[cm.headway.plans[0].id].items[0];
    const r = await bm.HD.flushShards('C:/m/Live/.headway', 'plan-new01', [{ kind: 'items', id: env.id, env, baseRev: 0 }]);
    ok(tm.files.has('C:/m/Live/.headway/plans/plan-new01/items/' + env.id + '.json') && r.written.length === 1, 'a new plan\'s folders are still created inside a live project');
  }

  section('L-a: a parent removed between the check and the mkdir fails "gone" — the tree is never re-created');
  {
    const tg = makeFakeTauri();
    const bg = boot(tg);
    const fx = bg.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cg = bg.RB.migrateFromState(fx, USER, T0);
    const GP = 'C:/g/Hist', GD = GP + '/.headway';
    await bg.HD.createBundle(GP, cg);
    const away = () => tg.moveDir(GP, 'C:/stash/hist');
    const back = () => tg.moveDir('C:/stash/hist', GP);
    const nothingUnder = () => ![...tg.files.keys()].some((k) => k.indexOf(GP + '/') === 0) && ![...tg.dirs].some((d) => d === GP || d.indexOf(GP + '/') === 0);
    for (const [what, sub, run] of [
      ['appendHistory', 'history', () => bg.HD.appendHistory(GD, USER, { op: 'x' })],
      ['rewriteHistory', 'history', () => bg.HD.rewriteHistory(GD, USER, [{ op: 'x' }])],
      ['writePresence', 'presence', () => bg.HD.writePresence(GD, USER, { ts: 1 })],
      ['a new plan\'s shard', 'plans/plan-gone1', () => bg.HD.flushShards(GD, 'plan-gone1', [{ kind: 'items', id: cg.plans[cg.headway.plans[0].id].items[0].id, env: cg.plans[cg.headway.plans[0].id].items[0], baseRev: 0 }])],
    ]) {
      tg.removeDir(GD + '/' + sub);
      tg.onMkdir = (p) => { if (p === GD + '/' + sub) away(); };
      let err = null, res;
      try { res = await run(); } catch (e) { err = e; }
      tg.onMkdir = null;
      if (what === 'writePresence') eq(res, false, what + ': resolves false (skipped)');
      else ok(err && err.gone, what + ': rejects gone — ' + (err && err.message));
      ok(nothingUnder(), what + ': nothing re-created where the project was');
      back();
    }
    // a live root still gets its missing sub-folders, one level at a time
    tg.removeDir(GD + '/history');
    await bg.HD.appendHistory(GD, USER, { op: 'y' });
    ok(tg.files.has(GD + '/history/' + USER + '.jsonl'), 'a live project still gets its history/ folder');
    await bg.HD.appendHistory(GD, USER, { op: 'z' });
    eq(tg.files.get(GD + '/history/' + USER + '.jsonl').split('\n').filter(Boolean).length, 2, '…and appends once it exists');
  }

  section('L-b: the folder vanishes under the tmp → final rename: tagged gone, not a failed sync');
  {
    const tb = makeFakeTauri();
    const bb = boot(tb);
    const fx = bb.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cb = bb.RB.migrateFromState(fx, USER, T0);
    const BP = 'C:/g/Ren', BD = BP + '/.headway';
    await bb.HD.createBundle(BP, cb);
    const pid = cb.headway.plans[0].id, env = cb.plans[pid].items[0];
    let movedIt = false;
    tb.renameFails = (a) => {
      if (a.indexOf(BD + '/plans/') !== 0 || !/\.tmp$/.test(a)) return null;
      if (!movedIt) { movedIt = true; tb.moveDir(BP, 'C:/stash/ren'); }
      return 'failed to rename: No such file or directory (os error 2)';
    };
    const upd = bb.RB.wrap(Object.assign(bb.RB.unwrap(env), { notes: 'x' }), env, USER, T1);
    let err = null;
    await bb.HD.flushShards(BD, pid, [{ kind: 'items', id: env.id, env: upd, baseRev: env.rev }]).catch((e) => { err = e; });
    tb.renameFails = null;
    ok(movedIt, 'the folder moved during the rename');
    ok(err && err.gone, 'the flush rejects gone — ' + (err && err.message));
    ok(![...tb.files.keys()].some((k) => k.indexOf(BP + '/') === 0), 'nothing re-created where it was');
  }

  section('M-3: no rename while detached; a detach during a failed rename keeps the folder gone and unwatched');
  {
    const tr = makeFakeTauri();
    const br = boot(tr, ['bundleMoved', 'bundleDetached', 'bundleReattached']);
    br.HD.setUserId(USER);
    const fx = br.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js'))));
    const cr = br.RB.migrateFromState(fx, USER, T0);
    const o = await br.HD.openBundle(await br.HD.createBundle('C:/r/Keep', cr));
    tr.moveDir('C:/r/Keep', 'C:/stash/keep');
    eq(await br.HD.checkBundleLocation(), 'detached', 'detached');
    const r0 = tr.log.length;
    let err = null;
    await br.HD.renameProject('Other').catch((e) => { err = e; });
    ok(err && /Project folder is missing — reconnect or Save as… first/.test(err.message), 'renameProject refuses while detached: ' + (err && err.message));
    eq(tr.log.slice(r0).filter((l) => l.op === 'rename' || l.op === 'mkdir' || l.op === 'watch').length, 0, '…touching nothing');
    ok(br.HD.isDetached() && !tr.watching(), 'still detached, unwatched');

    const t2 = makeFakeTauri();
    const b2 = boot(t2, ['bundleMoved', 'bundleDetached', 'bundleReattached']);
    b2.HD.setUserId(USER);
    const c2 = b2.RB.migrateFromState(b2.RM.normalizeState(JSON.parse(JSON.stringify(require('./seed.fixture.js')))), USER, T0);
    const o2 = await b2.HD.openBundle(await b2.HD.createBundle('C:/r/Race', c2));
    const RD = 'C:/r/Race/.headway';
    const realRename = t2.fs.rename;
    let located = null;
    t2.fs.rename = async function (a, b) {
      if (String(a) === 'C:/r/Race' && String(b) === 'C:/r/Other.headway') {
        t2.moveDir('C:/r/Race', 'C:/stash/race'); // the folder goes missing mid-rename
        located = await b2.HD.checkBundleLocation();
        throw 'Access is denied. (os error 5)';
      }
      return realRename.apply(null, arguments);
    };
    err = null;
    await b2.HD.renameProject('Other').catch((e) => { err = e; });
    t2.fs.rename = realRename;
    eq(located, 'detached', 'the location check during the rename detached');
    ok(!!err, 'the rename fails');
    ok(b2.HD.isDetached(), 'still detached after the failure');
    ok(!t2.watching(), 'the missing folder is not re-watched');
    const env0 = o2.envs.items[0];
    let ferr = null;
    await b2.HD.flushShards(RD, o2.planId, [{ kind: 'items', id: env0.id, env: env0, baseRev: 0 }]).catch((e) => { ferr = e; });
    ok(ferr && ferr.gone, 'a flush into it still rejects gone (goneDirs kept)');
    ok(![...t2.files.keys()].some((k) => k.indexOf('C:/r/Race/') === 0), 'nothing re-created');
    void o;
  }

  section('resumeBundle is called once desktop.js has loaded');
  const b9 = boot(makeFakeTauri(), ['resumeBundle']);
  eq(b9.named('resumeBundle').length, 1, 'HeadwayApp.resumeBundle() called at load');
  ok(b9.errors.length === 0, 'no window errors');
  const b9b = boot(makeFakeTauri());
  ok(b9b.errors.length === 0 && b9b.HD, 'an app without resumeBundle still loads (optional contract)');

  section('window zoom: snapped, clamped, saved, applied at startup');
  {
    const zooms = [];
    const webview = { getCurrentWebview: () => ({ setZoom: (v) => { zooms.push(v); return Promise.resolve(); } }) };
    const bz = boot(makeFakeTauri(), null, { webview });
    const Z = bz.HD;
    eq(Z.ZOOM_STEPS, [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2], 'ZOOM_STEPS');
    eq(Z.ZOOM_KEY, 'headway-zoom-v1', 'ZOOM_KEY');
    eq(Z.zoomLevel(), 1, 'no saved level → 1');
    eq(zooms, [], 'at 100% nothing is applied at startup');
    eq(await Z.setZoom(1.3), 1.25, 'setZoom snaps to the nearest step');
    eq(zooms, [1.25], 'and applies the snapped level to the webview');
    eq(bz.window.localStorage.getItem('headway-zoom-v1'), '1.25', 'and saves it');
    eq(Z.zoomLevel(), 1.25, 'zoomLevel reads it back');
    eq(await Z.zoomStep(1), 1.5, 'zoomStep(1) goes up one step');
    eq(await Z.zoomStep(-1), 1.25, 'zoomStep(-1) goes down one step');
    eq(await Z.zoomStep(0), 1, 'zoomStep(0) resets to 100%');
    await Z.setZoom(2);
    eq(await Z.zoomStep(1), 2, 'clamps at 200%');
    await Z.setZoom(0.8);
    eq(await Z.zoomStep(-1), 0.8, 'clamps at 80%');
    // two quick presses: the second steps from the first, not from the saved level
    zooms.length = 0;
    const both = await Promise.all([Z.zoomStep(1), Z.zoomStep(1)]);
    eq(both, [0.9, 1], 'two quick presses step twice (0.8 → 0.9 → 1)');
    eq(zooms, [0.9, 1], 'and both reach the webview');
    eq(Z.zoomLevel(), 1, 'the level follows the last press');
    ok(bz.errors.length === 0, 'no window errors');

    const started = [];
    const wv2 = { getCurrentWebview: () => ({ setZoom: (v) => { started.push(v); return Promise.resolve(); } }) };
    const bs = boot(makeFakeTauri(), null, { webview: wv2, zoom: '1.5' });
    await tick();
    eq(started, [1.5], 'a saved 150% is applied at startup');
    eq(bs.HD.zoomLevel(), 1.5, 'and is the current level');
    ok(bs.errors.length === 0, 'no window errors');

    const bj = boot(makeFakeTauri(), null, { webview: wv2, zoom: 'junk' });
    eq(bj.HD.zoomLevel(), 1, 'an unreadable saved level is 100%');

    // the startup apply fails: the webview is at 100%, so the level says so too
    const logged = [];
    const wvBad = { getCurrentWebview: () => ({ setZoom: () => Promise.reject(new Error('denied')) }) };
    const bf = boot(makeFakeTauri(), null, { webview: wvBad, zoom: '1.5' });
    bf.window.console.error = function () { logged.push(Array.prototype.slice.call(arguments).join(' ')); };
    await tick();
    eq(bf.HD.zoomLevel(), 1, 'a failed startup apply leaves the level at 100%');
    eq(bf.window.localStorage.getItem('headway-zoom-v1'), '1.5', 'and keeps the saved level for next launch');
    ok(logged.length === 1 && /denied/.test(logged[0]), 'and logs the failure');
    ok(bf.errors.length === 0, 'no window errors');
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('  ✗ suite threw: ' + (e && e.stack || e));
  process.exit(1);
});
