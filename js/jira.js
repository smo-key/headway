/*
 * Headway ↔ Jira Cloud sync (REST API v3 + Agile API, Basic auth with an
 * API token).
 *
 * Pure, node-testable pieces:
 *  - discover(client, state, cfg, onProgress) -> what Jira looks like: the
 *    project's issue types, its Start date field, the account ids behind
 *    Headway's assignees, the Scrum board and its sprints, and the linked
 *    issues' current state.
 *  - plan(state, cfg, info) -> what a sync would do: epics / features /
 *    stories to create, issues to update, dependency links, sprints to
 *    create and issues to place in them, and done-flags to pull back.
 *  - apply(plan, client, onProgress) -> Promise<result>: runs the plan;
 *    never touches Headway state — the caller commits the returned keys.
 *  - adf(text): plain text -> Atlassian Document Format; htmlToAdf(html):
 *    Headway rich text -> ADF blocks (paragraphs, lists, marks, links).
 *
 * Milestones never sync: they are dates on Headway's timeline, not work.
 * Every synced issue carries Start date + Due date so Jira's timeline
 * shows it; the Start date field is found automatically.
 *
 * Browser glue (window.HeadwayJira): a Setup tab (login is stored on this
 * machine only; site, project and types live in the document as
 * meta.jira), the Sync dialog (previews the plan), a background job with a
 * topbar status button.
 *
 * Transport: Tauri's http plugin in the desktop app (Jira Cloud sends no
 * CORS headers, so a plain browser page cannot call it); fetch otherwise.
 */
(function (root) {
  'use strict';

  var RM = root.RM || (typeof require !== 'undefined' ? require('./core.js') : null);
  var JR = {};

  JR.DEFAULTS = { pushEpics: true, pushStories: true, sprints: true, auto: true, startField: '' };
  JR.lastTypes = null; // the last discovered project's resolved types, for the settings card
  JR.AUTO_MS = 5 * 60 * 1000; // auto-sync cadence once a sync has succeeded
  // Your Jira login (email + API token) lives ONLY in this machine's local
  // storage under this key. The document carries the shared part (site,
  // project, issue types) in meta.jira and never the token.
  JR.LOCAL_KEY = 'headway-jira-v1';
  // Each person's workstream filter, per document (HeadwayApp.ai.docKey()):
  // { docKey: { ws: [names] | null, synced: fingerprint of the last filtered sync | null } }
  JR.WS_KEY = 'headway-jira-ws-v1';

  // ------------------------------------------------------------ helpers
  function slug(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  // free-form tags push as plain slugged labels
  function tagLabels(o) {
    return ((o && o.tags) || []).map(slug);
  }
  // a titled block of rich text: a level-3 heading over its ADF, or nothing
  function heading(title) {
    return { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: title }] };
  }
  function section(title, html) {
    var blocks = JR.htmlToAdf(html);
    return blocks.length ? [heading(title)].concat(blocks) : [];
  }
  function joinSections(parts) {
    return [].concat.apply([], parts);
  }
  function sched(x) { return x && x.startDay != null && x.durDays != null; }
  function iso(meta, day) { return RM.fmtISO(RM.dayToDate(meta, day)); }
  function lc(s) { return String(s || '').trim().toLowerCase(); }
  // readable text for whatever was thrown: Error, string, or a Jira body
  function errText(e) {
    if (e == null) return 'unknown error';
    if (typeof e === 'string') return e;
    if (typeof e.message === 'string' && e.message) return e.message;
    if (e.message != null) return errText(e.message);
    try { return JSON.stringify(e); } catch (x) { return String(e); }
  }
  JR.errText = errText;
  // the messages inside a Jira error body: errorMessages[] plus errors{} —
  // and, for a bulk response, each element's own errorMessages / errors
  function bodyMessages(data) {
    var msg = [];
    if (!data || typeof data !== 'object') return msg;
    (Array.isArray(data.errorMessages) ? data.errorMessages : []).forEach(function (m) { msg.push(errText(m)); });
    if (Array.isArray(data.errors)) {
      data.errors.forEach(function (er) {
        var ee = (er && er.elementErrors) || er || {};
        var inner = bodyMessages(ee);
        msg.push((er && er.failedElementNumber != null ? 'item ' + (er.failedElementNumber + 1) + ': ' : '') + (inner.join('; ') || errText(er)));
      });
    } else if (data.errors && typeof data.errors === 'object') {
      Object.keys(data.errors).forEach(function (k) { msg.push(k + ': ' + errText(data.errors[k])); });
    }
    return msg;
  }
  JR.bodyMessages = bodyMessages;
  function cfgOf(state, creds) {
    var out = {};
    Object.keys(JR.DEFAULTS).forEach(function (k) { out[k] = JR.DEFAULTS[k]; });
    var doc = (state && state.meta && state.meta.jira) || {};
    Object.keys(doc).forEach(function (k) { if (doc[k] != null && doc[k] !== '') out[k] = doc[k]; });
    Object.keys(creds || {}).forEach(function (k) { if (k !== 'site' || !out.site) out[k] = creds[k]; });
    return out;
  }
  JR.cfgOf = cfgOf;
  function memberById(state, id) {
    var team = (state && state.team) || [];
    for (var i = 0; i < team.length; i++) if (team[i].id === id) return team[i];
    return null;
  }
  // the person an issue goes to: Headway's first assignee (Jira holds one)
  function assigneeLabel(state, x) {
    var m = memberById(state, (x && x.assignees || [])[0]);
    return m ? RM.memberLabel(m) : '';
  }

  // Plain text -> ADF: blank lines split paragraphs, single newlines break lines
  JR.adf = function (text) {
    var content = [];
    String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/).forEach(function (para) {
      if (!para.trim()) return;
      var nodes = [];
      para.split('\n').forEach(function (line, i) {
        if (i) nodes.push({ type: 'hardBreak' });
        if (line) nodes.push({ type: 'text', text: line });
      });
      content.push({ type: 'paragraph', content: nodes });
    });
    return { type: 'doc', version: 1, content: content };
  };
  JR.adfDoc = function (blocks) {
    return { type: 'doc', version: 1, content: blocks };
  };

  // ------------------------------------------------------------ rich text
  // Headway's rich HTML (B I U S EM STRONG UL OL LI P DIV BR, no
  // attributes) -> ADF block nodes. Pure string parsing so it runs in Node;
  // any other tag is unwrapped, URLs become link marks (as Headway shows
  // them) and empty blocks are dropped. Text without tags reads like adf().
  var MARK_TAGS = { b: 'strong', strong: 'strong', i: 'em', em: 'em', u: 'underline', s: 'strike' };
  var BLOCK_TAGS = /^(p|div|h[1-6]|blockquote|pre|tr)$/;
  var ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  var URL_RE = /https?:\/\/[^\s<>"']+/g;
  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, function (m, e) {
      if (e.charAt(0) !== '#') return ENTITIES.hasOwnProperty(e.toLowerCase()) ? ENTITIES[e.toLowerCase()] : m;
      var c = /x/i.test(e.charAt(1)) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (c === 160) return ' ';
      if (!c || c > 0x10FFFF) return m;
      if (c < 0x10000) return String.fromCharCode(c);
      c -= 0x10000;
      return String.fromCharCode(0xD800 + (c >> 10), 0xDC00 + (c & 0x3FF));
    });
  }
  // a run of text -> text nodes, URLs split out with a link mark
  function textNodes(text, types) {
    var out = [], last = 0, m;
    var marks = types.map(function (t) { return { type: t }; });
    function push(t, mk) {
      if (t) out.push(mk.length ? { type: 'text', text: t, marks: mk } : { type: 'text', text: t });
    }
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(text))) {
      var u = m[0], tail = u.match(/[.,;:!?)\]}'"]+$/);
      if (tail) u = u.slice(0, -tail[0].length);
      push(text.slice(last, m.index), marks);
      push(u, marks.concat([{ type: 'link', attrs: { href: u } }]));
      last = m.index + u.length;
    }
    push(text.slice(last), marks);
    return out;
  }
  // inline runs ({ text, marks } or { br }) -> a paragraph, or null when it
  // holds nothing; neighbours with the same marks merge, whitespace at the
  // edges of each line and breaks at the edges of the block are dropped
  function paragraphOf(runs) {
    var lines = [[]];
    runs.forEach(function (r) {
      if (r.br) { lines.push([]); return; }
      var line = lines[lines.length - 1], prev = line[line.length - 1], key = r.marks.join(',');
      if (prev && prev.key === key) prev.text += r.text;
      else line.push({ text: r.text, marks: r.marks, key: key });
    });
    lines.forEach(function (line) {
      while (line.length && !(line[0].text = line[0].text.replace(/^\s+/, ''))) line.shift();
      while (line.length && !(line[line.length - 1].text = line[line.length - 1].text.replace(/\s+$/, ''))) line.pop();
    });
    while (lines.length && !lines[0].length) lines.shift();
    while (lines.length && !lines[lines.length - 1].length) lines.pop();
    if (!lines.length) return null;
    var content = [];
    lines.forEach(function (line, i) {
      if (i) content.push({ type: 'hardBreak' });
      line.forEach(function (r) { content = content.concat(textNodes(r.text, r.marks)); });
    });
    return { type: 'paragraph', content: content };
  }
  function isList(n) { return n.type === 'bulletList' || n.type === 'orderedList'; }
  function isItem(n) { return n.type === 'listItem'; }
  JR.htmlToAdf = function (html) {
    var src = html == null ? '' : String(html);
    var root = { content: [] };
    if (!/<\/?[a-z][^>]*>/i.test(src)) {
      decodeEntities(src).replace(/\r\n?/g, '\n').split(/\n{2,}/).forEach(function (para) {
        var runs = [];
        para.split('\n').forEach(function (line, i) {
          if (i) runs.push({ br: true });
          runs.push({ text: line, marks: [] });
        });
        var p = paragraphOf(runs);
        if (p) root.content.push(p);
      });
      return root.content;
    }
    // frames: the root, then open lists and list items
    var stack = [root], runs = null, marks = [];
    function top() { return stack[stack.length - 1]; }
    // ends the current paragraph at a block boundary; marks left open by
    // unclosed tags end with it
    function flush() {
      var p = runs && paragraphOf(runs);
      if (p) top().content.push(p);
      runs = null;
      marks = [];
    }
    function open(node) { flush(); stack.push(node); }
    function pop() {
      var n = stack.pop();
      if (!n.content.length) return;
      // a list item must lead with a paragraph
      if (isItem(n) && n.content[0].type !== 'paragraph') n.content.unshift({ type: 'paragraph', content: [] });
      top().content.push(n);
    }
    // close the nearest open frame that matches, and everything inside it
    function close(match) {
      flush();
      for (var i = stack.length - 1; i > 0; i--) {
        if (match(stack[i])) { while (stack.length > i) pop(); return; }
      }
    }
    function inline(run) {
      if (!runs) {
        if (!run.br && !/\S/.test(run.text)) return;
        if (isList(top())) stack.push({ type: 'listItem', content: [] });
        runs = [];
      }
      runs.push(run);
    }
    function activeMarks() {
      return marks.filter(function (t, i) { return marks.indexOf(t) === i; });
    }
    src = src.replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
    var re = /<(\/?)([a-z][a-z0-9]*)[^>]*>|([^<]+|<)/gi, m;
    while ((m = re.exec(src))) {
      if (m[3] != null) {
        inline({ text: decodeEntities(m[3].replace(/[ \t\r\n]+/g, ' ')), marks: activeMarks() });
        continue;
      }
      var end = !!m[1], tag = m[2].toLowerCase();
      if (MARK_TAGS[tag]) {
        var k = marks.lastIndexOf(MARK_TAGS[tag]);
        if (!end) marks.push(MARK_TAGS[tag]);
        else if (k !== -1) marks.splice(k, 1);
      } else if (tag === 'br') inline({ br: true });
      else if (tag === 'ul' || tag === 'ol') {
        if (end) close(isList);
        else {
          // a list straight inside a list (pasted HTML does this) nests
          // under the previous item; ADF lists hold only list items
          flush();
          if (isList(top())) {
            var items = top().content, prev = items[items.length - 1];
            if (prev && isItem(prev)) stack.push(items.pop());
            else stack.push({ type: 'listItem', content: [] });
          }
          open({ type: tag === 'ul' ? 'bulletList' : 'orderedList', content: [] });
        }
      } else if (tag === 'li') {
        if (end || isItem(top())) close(isItem);
        if (!end) {
          if (!isList(top())) open({ type: 'bulletList', content: [] });
          open({ type: 'listItem', content: [] });
        }
      } else if (BLOCK_TAGS.test(tag)) flush();
    }
    flush();
    while (stack.length > 1) pop();
    return root.content;
  };

  // Headway priority letters -> Jira's default priority names
  JR.PRIORITY_NAMES = {
    levels: { C: 'Highest', H: 'High', M: 'Medium', L: 'Low' },
    moscow: { M: 'Highest', S: 'High', C: 'Medium', W: 'Low' }
  };
  function priorityField(scheme, v) {
    var map = JR.PRIORITY_NAMES[scheme];
    return map && v && map[v] ? { name: map[v] } : null;
  }

  // ------------------------------------------------------------ fields
  // info (optional): discover() output — resolved type names, the Start
  // date field id and the assignee account ids
  // the Jira issue type for an epic name / item / story
  function typeName(info, state, obj, kind) {
    var key = RM.typeOf(state, obj, kind).key;
    var r = info && info.types && info.types.byKey && info.types.byKey[key];
    return r ? r.name : RM.jiraTypeName(state, key);
  }
  // a linked issue whose current Jira type (r: fetchRemote record) is not
  // the one its Headway type maps to now: fills e with from/to and returns
  // it, else null. Needs the remote type and the resolved target's id.
  // recType: the type Headway last sent; once recorded, only a change on
  // Headway's side retypes (a type changed by hand in Jira survives)
  function retypeOf(info, state, obj, kind, r, e, recType) {
    if (!r || !r.type) return null;
    var key = RM.typeOf(state, obj, kind).key;
    var t = info.types && info.types.byKey && info.types.byKey[key];
    if (!t || !t.id || lc(t.name) === lc(r.type)) return null;
    if (recType && lc(t.name) === lc(recType)) return null;
    e.from = r.type; e.to = t.name; e.toId = t.id; e.toSubtask = !!t.subtask; e.fromSubtask = !!r.subtask;
    return e;
  }
  // the record still names the type Headway sent before, but Jira already
  // has the type the mapping asks for now (changed by hand there): nothing to
  // send, only the record to bring up to date
  function typeCaughtUp(info, state, obj, kind, r, recType) {
    if (!r || !r.type || !recType) return false;
    var t = info.types && info.types.byKey && info.types.byKey[RM.typeOf(state, obj, kind).key];
    return !!(t && t.name && lc(t.name) === lc(r.type) && lc(recType) !== lc(t.name));
  }
  function isSubtask(info, state, st) {
    var key = RM.typeOf(state, st, 'story').key;
    var r = info && info.types && info.types.byKey && info.types.byKey[key];
    // no project info yet: assume the default Sub-task nesting
    return r ? !!r.subtask : true;
  }
  // the Headway type of obj maps to an Epic-level Jira type: the project's
  // hierarchy level 1 when Jira told us, else a type named Epic
  function isEpicLevel(info, state, obj, kind) { return epicLevelKey(info, state, RM.typeOf(state, obj, kind).key); }
  function epicLevelKey(info, state, key) {
    var r = info && info.types && info.types.byKey && info.types.byKey[key];
    if (r && typeof r.hierarchyLevel === 'number') return r.hierarchyLevel === 1;
    return /^epic$/i.test(r ? r.name : RM.jiraTypeName(state, key));
  }
  // features that are Epics in Jira: no epic parent, no sprint, and their
  // standard-type stories become their children (parent = the feature)
  JR.featureIsEpic = function (state, it, info) { return isEpicLevel(info, state, it, 'feature'); };
  // Setup's hint: some feature-level type maps to an Epic-level Jira type
  JR.featuresAreEpics = function (state, types) {
    return RM.levelOf(state, 'feature').types.some(function (k) { return epicLevelKey({ types: types }, state, k); });
  };
  JR.storyUnderEpic = function (state, it, st, info) {
    return JR.featureIsEpic(state, it, info) && !isSubtask(info, state, st) && !isEpicLevel(info, state, st, 'story');
  };
  function withDates(f, meta, startDay, durDays, deadline, info) {
    var on = startDay != null && durDays != null;
    var start = on ? iso(meta, startDay) : null;
    var end = deadline || (on ? RM.fmtISO(RM.spanEndDate(meta, startDay, Math.max(1, durDays))) : null);
    if (end) f.duedate = end;
    var sf = info && info.startField;
    if (sf && start) f[sf] = start;
  }
  function withAssignee(f, info, label) {
    var id = info && info.accounts && label ? info.accounts[label] : null;
    if (id) f.assignee = { accountId: id };
  }
  // ------------------------------------------------------------ field mapping
  // Headway text fields (and size) land in a Jira field of their own when
  // the project has one: matched by name at discovery (meta.jira.fieldMap
  // overrides per field: 'auto' | 'desc' | a Jira field id). Without a
  // usable field the text stays a titled section of the description.
  JR.FIELD_SYNONYMS = {
    ac: ['Acceptance criteria', 'AC', 'Acceptance criterion'],
    extDeps: ['External dependencies', 'Dependencies', 'External dependency'],
    outOfScope: ['Out of scope'],
    notes: ['Notes'],
    enables: ['Enables'],
    size: ['Story points', 'Story point estimate']
  };
  JR.FIELD_BUILTINS = ['ac', 'enables', 'outOfScope', 'extDeps', 'notes'];
  function normName(s) { return lc(s).replace(/[^a-z0-9]+/g, ''); }
  // the kind of value a Jira field takes, from its /field schema; null when
  // Headway cannot fill it (those never leave the description)
  JR.fieldKind = function (schema) {
    var s = schema || {}, c = String(s.custom || '');
    if (/:textarea$/.test(c)) return 'rich';
    if (/:textfield$/.test(c)) return 'text';
    if (/:(select|radiobuttons)$/.test(c)) return 'option';
    if (s.type === 'number') return 'number';
    if (s.type === 'date') return 'date';
    if (s.type === 'array' && s.items === 'string') return 'list';
    return null;
  };
  // GET /field -> the custom fields Headway can fill, by name
  JR.fieldCatalog = function (fields) {
    return (Array.isArray(fields) ? fields : []).filter(function (f) {
      return f && f.id && f.custom && JR.fieldKind(f.schema);
    }).map(function (f) {
      return { id: f.id, name: f.name || f.id, kind: JR.fieldKind(f.schema) };
    }).sort(function (a, b) { return lc(a.name) < lc(b.name) ? -1 : lc(a.name) > lc(b.name) ? 1 : 0; });
  };
  JR.lastFields = null; // the last discovered catalog, for the settings card
  // a size scale whose every step is a number (story points), or a rolled-up feature size
  JR.sizeNumeric = function (state, kind) {
    if (kind !== 'story' && RM.sizeRollup(state)) return true;
    if (!RM.sizingEnabled(state, kind)) return false;
    var order = RM.sizeOrderOf(state, kind);
    return order.length > 0 && order.every(function (l) { return /^\d+(\.\d+)?$/.test(String(l)); });
  };
  function scopeCol(state, key) {
    return ((state.meta && state.meta.scopeCols) || []).filter(function (c) { return c.key === key; })[0] || null;
  }
  // the Headway fields a mapping row exists for: { key, label, names, size }
  JR.mappableFields = function (state) {
    var out = [];
    JR.FIELD_BUILTINS.forEach(function (k) {
      var col = scopeCol(state, k);
      var label = col ? RM.scopeColLabel(col) : RM.SCOPE_BUILTIN_LABELS[k];
      out.push({ key: k, label: label, names: JR.FIELD_SYNONYMS[k].concat([label, RM.SCOPE_BUILTIN_LABELS[k]]) });
    });
    ((state.meta && state.meta.scopeCols) || []).forEach(function (c) {
      if (RM.SCOPE_BUILTIN_LABELS[c.key]) return;
      out.push({ key: c.key, label: RM.scopeColLabel(c), names: [RM.scopeColLabel(c)] });
    });
    if (RM.sizingEnabled(state, 'feature') || RM.sizingEnabled(state, 'story')) {
      out.push({ key: 'size', label: 'Size', names: JR.FIELD_SYNONYMS.size, size: true });
    }
    return out;
  };
  function fieldMapOf(state) { return (state && state.meta && state.meta.jira && state.meta.jira.fieldMap) || {}; }
  function refusedOf(state) { return (state && state.meta && state.meta.jira && state.meta.jira.fieldRefused) || {}; }
  // catalog fields a row would match automatically (size: only on a numeric scale)
  JR.autoCandidates = function (hw, catalog) {
    var want = {};
    hw.names.forEach(function (n) { want[normName(n)] = true; });
    return (catalog || []).filter(function (f) { return want[normName(f.name)] && (!hw.size || f.kind === 'number'); });
  };
  // every Jira field a sync could write (auto matches and chosen ids):
  // read back with the linked issues so a value Jira holds is never overwritten
  JR.mappedFieldIds = function (state, catalog) {
    var map = fieldMapOf(state), out = [];
    function add(id) { if (out.indexOf(id) === -1) out.push(id); }
    JR.mappableFields(state).forEach(function (hw) {
      var c = map[hw.key] || 'auto';
      if (c === 'desc') return;
      if (c === 'auto') JR.autoCandidates(hw, catalog).forEach(function (f) { add(f.id); });
      else if ((catalog || []).some(function (f) { return f.id === c; })) add(c);
    });
    return out;
  };
  // the Jira field one Headway field goes to on one issue type:
  // { field, allowed } or null (description / not sent); notes collects why not
  // fallback: the text's place without a field ('desc' or 'none')
  function targetOf(state, info, hw, typeKey, kind, notes, fallback) {
    var choice = fieldMapOf(state)[hw.key] || 'auto';
    var cat = info && info.fields;
    if (choice === 'desc' || !cat) return null;
    if (hw.size && choice === 'auto' && !JR.sizeNumeric(state, kind)) return null;
    var t = info.types && info.types.byKey && info.types.byKey[typeKey];
    var tname = t ? t.name : RM.jiraTypeName(state, typeKey);
    var screen = t && t.id != null && info.screens ? info.screens[t.id] : null;
    var where = fallback === 'desc' ? 'kept in the description' : 'not sent';
    // story points only where Jira's create screen shows them (Epics usually don't)
    if (hw.size && choice === 'auto' && !screen) return null;
    var cands = choice === 'auto' ? JR.autoCandidates(hw, cat) : cat.filter(function (f) { return f.id === choice; });
    if (!cands.length) {
      if (choice !== 'auto' && notes) notes[hw.label + ': Jira has no field ' + choice + ' — ' + where + ' (pick another in Setup → Jira Integration)'] = true;
      return null;
    }
    var refused = refusedOf(state);
    var usable = cands.filter(function (f) { return (refused[f.id] || []).indexOf(tname) === -1; });
    if (!usable.length) {
      if (notes) notes[hw.label + ': Jira refused ' + cands[0].name + ' on ' + tname + ' issues — ' + where + ' (choose it again in Setup → Jira Integration to retry)'] = true;
      return null;
    }
    var on = screen ? usable.filter(function (f) { return !!screen[f.id]; }) : usable;
    if (!on.length) {
      if (notes && !(hw.size && choice === 'auto')) notes[hw.label + ' isn’t on the ' + tname + ' screen in ' + ((info.project) || (state.meta.jira && state.meta.jira.project) || 'Jira') + ' — ' + where] = true;
      return null;
    }
    return { field: on[0], allowed: screen && screen[on[0].id] ? screen[on[0].id].allowedValues || null : null };
  }
  // Headway rich text as one line of plain text
  function plainLine(html) {
    return JR.adfToText(JR.adfDoc(JR.htmlToAdf(html))).replace(/\s*\n+\s*/g, ' ').replace(/\s+/g, ' ').trim();
  }
  JR.TEXT_MAX = 255;
  // html -> the value a field of this kind takes; null clears (empty in
  // Headway), undefined = does not fit (stays in the description)
  JR.fieldValue = function (kind, html, allowed) {
    var txt = plainLine(html);
    if (!txt) return null;
    if (kind === 'rich') return JR.adfDoc(JR.htmlToAdf(html));
    if (kind === 'text') return txt.length > JR.TEXT_MAX ? txt.slice(0, JR.TEXT_MAX - 1) + '…' : txt;
    if (kind === 'number') return /^-?\d+(\.\d+)?$/.test(txt) ? Number(txt) : undefined;
    if (kind === 'option') {
      var hit = (allowed || []).filter(function (o) { return lc(o.value != null ? o.value : o.name) === lc(txt); })[0];
      return hit ? { value: hit.value != null ? hit.value : hit.name } : undefined;
    }
    if (kind === 'date') {
      // ISO (a time part is dropped), or a month name with a 4-digit year
      var m = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/.exec(txt);
      // round-trips through Date, so 2026-02-31 is refused rather than rolled over
      if (m) {
        var di = new Date(+m[1], +m[2] - 1, +m[3]);
        return di.getFullYear() === +m[1] && di.getMonth() === +m[2] - 1 && di.getDate() === +m[3] ? m[1] + '-' + m[2] + '-' + m[3] : undefined;
      }
      if (!/\b\d{4}\b/.test(txt) || !/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\b/i.test(txt)) return undefined;
      var clean = txt.replace(/(\d+)(st|nd|rd|th)\b/, '$1');
      var d = new Date(clean);
      if (isNaN(d.getTime())) return undefined;
      var day = /(^|\D)(\d{1,2})(?!\d)/.exec(clean.replace(/\b\d{4}\b/, ''));
      return day && +day[2] !== d.getDate() ? undefined : RM.fmtISO(d);
    }
    if (kind === 'list') {
      var l = txt.split(/[,;]+/).map(function (x) { return x.trim().replace(/\s+/g, '-'); }).filter(Boolean);
      return l.length ? l : null;
    }
    return undefined;
  };
  // the extra Headway fields of a feature or story, in description order:
  // { hw, title, html }
  function extrasOf(state, obj, kind) {
    var out = [];
    JR.mappableFields(state).forEach(function (hw) {
      var col = scopeCol(state, hw.key), html;
      if (hw.size) {
        if (obj.size == null || obj.size === '') return;
        out.push({ hw: hw, html: String(obj.size) });
        return;
      }
      if (kind === 'feature') {
        if (hw.key === 'ac') { if (!col || !RM.scopeColShows(col, 'feature')) return; html = obj.ac; }
        else if (RM.SCOPE_BUILTIN_LABELS[hw.key]) html = obj[hw.key];
        else { if (!RM.scopeColShows(col, 'feature')) return; html = obj.custom && obj.custom[hw.key]; }
      } else {
        if (hw.key === 'ac') html = obj.ac;
        else { if (!col || !RM.scopeColShows(col, 'story')) return; html = obj.custom && obj.custom[hw.key]; }
      }
      // built-ins keep their canonical heading (as before mapping existed);
      // legacy: a section the description carried before mapping existed
      var legacy = kind === 'feature' ? ['enables', 'outOfScope', 'extDeps', 'notes'].indexOf(hw.key) !== -1 : hw.key === 'ac';
      out.push({ hw: hw, title: RM.SCOPE_BUILTIN_LABELS[hw.key] || hw.label, html: html || '', legacy: legacy });
    });
    return out;
  }
  // fills f with the mapped fields and returns the description parts:
  // [{ blocks, field }] — a part with a field id is left out while that
  // field carries the text (apply puts it back if Jira refuses the field)
  function mapExtras(state, f, obj, kind, info, head, ctx) {
    var typeKey = RM.typeOf(state, obj, kind).key;
    var parts = head.map(function (b) { return { blocks: b, field: null }; });
    var notes = ctx && ctx.notes, bad = {};
    var map = fieldMapOf(state);
    extrasOf(state, obj, kind).forEach(function (x) {
      // without a usable field: the sections the description always had stay
      // there; anything never sent before (custom columns, story columns
      // other than AC, feature AC) goes in only when "Description section"
      // is picked for it — else it is not sent, as before mapping
      var fallback = !x.hw.size && (x.legacy || map[x.hw.key] === 'desc') ? 'desc' : 'none';
      var t = targetOf(state, info, x.hw, typeKey, kind, notes, fallback);
      var v = t ? JR.fieldValue(t.field.kind, x.html, t.allowed) : undefined;
      if (t && v !== undefined) {
        f[t.field.id] = v;
        if (ctx) {
          (ctx.mapped = ctx.mapped || {})[t.field.id] = true;
          (ctx.own = ctx.own || {})[t.field.id] = { legacy: fallback === 'desc', html: x.html, name: t.field.name };
        }
        // a built-in section cut to fit a one-line field keeps its full text in the description too
        var cut = t.field.kind === 'text' && plainLine(x.html).length > JR.TEXT_MAX;
        if (fallback === 'desc' && v !== null) parts.push({ blocks: section(x.title, x.html), field: cut ? null : t.field.id });
        return;
      }
      if (t && notes && !bad[x.hw.key]) { bad[x.hw.key] = true; notes['Some ' + x.hw.label + ' values don’t fit Jira’s ' + t.field.name + ' field — ' + (fallback === 'desc' ? 'kept in the description' : 'not sent')] = true; }
      if (fallback === 'desc') parts.push({ blocks: section(x.title, x.html), field: null });
    });
    if (ctx) ctx.desc = parts;
    return parts;
  }
  // sections an issue keeps in its description although their field is
  // mapped (Jira's field held other text when mapping began): record.keep
  function keepMap(ctx) {
    var out = {};
    ((ctx && ctx.keep) || []).forEach(function (k) { out[k] = true; });
    return out;
  }
  function descOf(parts, back) {
    return JR.adfDoc(joinSections(parts.filter(function (p) { return !p.field || (back && back[p.field]); }).map(function (p) { return p.blocks; })));
  }
  JR.featureFields = function (state, it, cfg, parentKey, info, ctx) {
    var meta = state.meta;
    var phase = null;
    state.phases.forEach(function (p) { if (p.id === it.phaseId) phase = p; });
    var checklist = cfg.pushStories || !it.stories.length ? [] : [heading('Stories'), {
      type: 'bulletList',
      content: it.stories.map(function (s) {
        return { type: 'listItem', content: [{ type: 'paragraph', content: [
          { type: 'text', text: (s.done ? '☑ ' : '☐ ') + (s.title || '(untitled)') }] }] };
      })
    }];
    var f = {
      project: { key: cfg.project },
      issuetype: { name: typeName(info, state, it, 'feature') },
      summary: it.feature || '(untitled)',
      description: null,
      labels: [
        it.workstream ? 'ws-' + slug(it.workstream) : '',
        phase ? 'phase-' + slug(phase.name) : '',
        it.size ? 'size-' + slug(it.size) : ''
      ].concat(tagLabels(it)).filter(Boolean)
    };
    f.description = descOf(mapExtras(state, f, it, 'feature', info, [JR.htmlToAdf(it.description), checklist], ctx), keepMap(ctx));
    var pr = priorityField(RM.prioritySchemeOf(state), it.priority);
    if (pr) f.priority = pr;
    withDates(f, meta, it.startDay, it.durDays, it.deadline, info);
    withAssignee(f, info, assigneeLabel(state, it));
    if (parentKey) f.parent = { key: parentKey };
    return f;
  };
  JR.storyFields = function (state, it, st, cfg, parentKey, info, ctx) {
    var meta = state.meta;
    var f = {
      project: { key: cfg.project },
      issuetype: { name: typeName(info, state, st, 'story') },
      summary: st.title || '(untitled)',
      description: null,
      // a story parented to its Epic-level feature needs no feature-… label
      labels: [JR.storyUnderEpic(state, it, st, info) ? '' : 'feature-' + slug(it.feature), it.workstream ? 'ws-' + slug(it.workstream) : '']
        .concat(tagLabels(st)).filter(Boolean)
    };
    f.description = descOf(mapExtras(state, f, st, 'story', info, [JR.htmlToAdf(st.description)], ctx), keepMap(ctx));
    var pr = priorityField(RM.prioritySchemeOf(state, 'story'), st.priority);
    if (pr) f.priority = pr;
    // a story without its own timeline rides along with the feature's dates
    var own = st.startDay != null && st.durDays > 0;
    if (own) withDates(f, meta, st.startDay, st.durDays, st.deadline, info);
    else withDates(f, meta, it.startDay, it.durDays, st.deadline || it.deadline, info);
    withAssignee(f, info, assigneeLabel(state, st) || assigneeLabel(state, it));
    if (parentKey) f.parent = { key: parentKey };
    return f;
  };
  // an epic's dates: the first start and the last end/deadline of its
  // scheduled, non-milestone features — Jira's timeline draws epic bars from
  // the epic's own Start date / Due date, not from the children
  JR.epicSpan = function (state, name) {
    var meta = state.meta, lo = null, hi = null;
    state.items.forEach(function (it) {
      if (it.epic !== name || it.milestone || !sched(it)) return;
      var start = iso(meta, it.startDay);
      var end = it.deadline || RM.fmtISO(RM.spanEndDate(meta, it.startDay, Math.max(1, it.durDays)));
      if (lo == null || start < lo) lo = start;
      if (hi == null || end > hi) hi = end;
    });
    return lo ? { start: lo, end: hi } : null;
  };
  JR.epicFields = function (name, cfg, info, state) {
    var f = { project: { key: cfg.project }, issuetype: { name: typeName(info, state, name, 'epic') }, summary: name };
    var span = state ? JR.epicSpan(state, name) : null;
    if (span) {
      f.duedate = span.end;
      if (info && info.startField) f[info.startField] = span.start;
    }
    return f;
  };

  // ------------------------------------------------------------ sprints
  // Headway sprint number for a day, and the calendar span of a sprint
  JR.sprintOfDay = function (meta, day) {
    return RM.sprintNumForWeek(meta, Math.floor(day / RM.slotsOf(meta)));
  };
  JR.sprintSpan = function (meta, num) {
    var r = RM.sprintRange(meta, num);
    var start = RM.weekStartDate(meta, r.w0);
    var end = new Date(RM.weekStartDate(meta, r.w1).getTime() - 86400000);
    return { num: num, name: 'Sprint ' + num, start: RM.fmtISO(start), end: RM.fmtISO(end) };
  };
  // the Jira sprint whose dates hold the Headway sprint's first day, else
  // one named the same way
  function matchSprint(sprints, span) {
    var t = Date.parse(span.start + 'T12:00:00Z');
    for (var i = 0; i < sprints.length; i++) {
      var s = sprints[i];
      var a = Date.parse(s.startDate || ''), b = Date.parse(s.endDate || '');
      if (a && b && a <= t && t < b) return s;
    }
    for (i = 0; i < sprints.length; i++) if (lc(sprints[i].name) === lc(span.name)) return sprints[i];
    return null;
  }

  // ------------------------------------------------------------ workstream scope
  // cfg.workstreams: null (every workstream) or the names a sync covers
  JR.wsOf = function (state, it) { return it.workstream || RM.defaultWsName(state); };
  // the document's workstreams in display order, the default one last
  JR.wsOptions = function (state) {
    var out = [], dn = RM.defaultWsName(state);
    function add(w) { if (w && w !== dn && out.indexOf(w) === -1) out.push(w); }
    (state.wsOrder || []).forEach(add);
    (state.items || []).forEach(function (it) { add(it.workstream); });
    out.push(dn);
    return out;
  };
  // a saved filter minus names gone from the document; nothing left = all
  JR.normWsFilter = function (state, list) {
    if (!Array.isArray(list)) return null;
    var opts = JR.wsOptions(state);
    var out = list.filter(function (w, i) { return opts.indexOf(w) !== -1 && list.indexOf(w) === i; });
    return out.length ? out : null;
  };
  JR.inScope = function (state, cfg, it) {
    var ws = cfg && cfg.workstreams;
    return !Array.isArray(ws) || ws.indexOf(JR.wsOf(state, it)) !== -1;
  };

  // ------------------------------------------------------------ plan
  // the last-sent record's field hashes (spec §5): every field but the ones
  // an update never carries (project, issue type) and labels (kept as a list)
  function fieldHashes(f) {
    var out = {};
    Object.keys(f).forEach(function (k) {
      if (k !== 'project' && k !== 'issuetype' && k !== 'labels') out[k] = JR.hash(JSON.stringify(f[k]));
    });
    return out;
  }
  // info: discover() output ({ remote, types, startField, accounts, board,
  // notes }); an object with only `remote` is fine for tests.
  var NULL_HASH = null; // JR.hash('null'), set once hash exists
  JR.plan = function (state, cfg, info) {
    if (!NULL_HASH) NULL_HASH = JR.hash('null');
    info = info || {};
    // a bare { KEY: issue } map (the older signature) still works as `remote`
    var bare = !('remote' in info) && !('types' in info) && !('board' in info) && !('accounts' in info);
    var remote = bare ? info : (info.remote || {});
    if (bare) info = { remote: remote };
    var meta = state.meta;
    var plan = { epics: [], features: [], stories: [], updates: [], links: [], storyLinks: [], pulls: [], transitions: [], missing: [], milestones: [], retypes: [], catchUps: [],
      sprints: null, notes: (info.notes || []).slice() };
    // stories nest under their feature only as sub-tasks; any other type
    // sits beside the feature (same level) and is tied to it with a link
    var anyFlat = false, anyUnder = false, anyWait = false;
    // what Headway last sent per Jira key; an issue without a record gets
    // everything once (the first sync after records began)
    var sentAll = (meta.jira && meta.jira.sent) || {};
    // a key's record, only while it belongs to the same item (owner
    // 'feature:<id>', 'story:<id>', 'epic:<name>'); a key relinked to
    // another item is sent in full
    function recOf(key, owner) {
      var r = key ? sentAll[key] : null;
      return r && r.owner === owner ? r : null;
    }
    // fills an update entry from every field Headway has for it now:
    // fields = those whose hash moved, labelOps = the difference from the
    // last-sent labels, record = what to store once the update went through
    function gate(entry, all, labels, type, sprint) {
      var prev = recOf(entry.key, entry.owner);
      var f = fieldHashes(all), was = (prev && prev.labels) || [];
      entry.fields = {};
      Object.keys(f).forEach(function (k) {
        if (prev && prev.f && prev.f[k] === f[k]) return;
        // an empty mapped field clears only a value Headway sent before:
        // what Jira has there otherwise is Jira's
        // nor one only held as a baseline (Headway never wrote it: record.held)
        if (all[k] === null && (!(prev && prev.f && prev.f[k] && prev.f[k] !== NULL_HASH) || (prev.held || []).indexOf(k) !== -1)) return;
        entry.fields[k] = all[k];
      });
      entry.labelOps = {
        add: labels.filter(function (l) { return was.indexOf(l) === -1; }),
        remove: was.filter(function (l) { return labels.indexOf(l) === -1; })
      };
      entry.record = { owner: entry.owner, f: f, labels: labels.slice(), type: type, sprint: sprint };
      entry.prev = prev;
      entry.changed = !!(Object.keys(entry.fields).length || entry.labelOps.add.length || entry.labelOps.remove.length);
      return entry;
    }
    // creates carry project/type; updates must not (Jira rejects type moves
    // here), and their labels go as add/remove operations
    function updFields(f) {
      var uf = {};
      Object.keys(f).forEach(function (k) { if (k !== 'project' && k !== 'issuetype' && k !== 'labels') uf[k] = f[k]; });
      return uf;
    }
    // mapped fields: notes once per field / type, the field ids in use
    var fctx = { notes: {}, mapped: {} };
    function fieldsCtx(prev) { return { notes: fctx.notes, mapped: fctx.mapped, desc: null, own: {}, keep: (prev && prev.keep) || [] }; }
    // first sync of a mapped field on a linked issue (its record has no hash
    // for it): Jira is the source of truth, so the field is sent only when
    // Jira's value is empty. Otherwise Headway's value becomes the baseline
    // without sending, and a built-in section stays in that issue's
    // description (record.keep). Values Jira did not return count as held.
    var held = {}, unread = {};
    function emptyValue(v) {
      return v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && v.type === 'doc' && !JR.adfToText(v).trim());
    }
    function textOf(v) {
      if (v && typeof v === 'object' && !Array.isArray(v)) v = v.type === 'doc' ? JR.adfToText(v) : (v.value != null ? v.value : v.name);
      return lc(Array.isArray(v) ? v.join(' ') : v).replace(/\s+/g, ' ');
    }
    function holdMapped(entry, prev, ctx, r) {
      var keep = (ctx.keep || []).slice(), any = false;
      var heldNow = ((prev && prev.held) || []).slice();
      Object.keys(ctx.own || {}).forEach(function (k) {
        if (!(k in entry.fields) || (prev && prev.f && k in prev.f)) return;
        var vals = r && r.values, known = !!vals && Object.prototype.hasOwnProperty.call(vals, k);
        if (known && emptyValue(vals[k])) return;
        var m = ctx.own[k];
        var same = known && textOf(vals[k]) === lc(plainLine(m.html));
        delete entry.fields[k];
        entry.caughtF = entry.caughtF || {};
        entry.caughtF[k] = entry.record.f[k];
        if (heldNow.indexOf(k) === -1) heldNow.push(k);
        any = true;
        if (same) return;
        var bucket = known ? held : unread;
        bucket[m.name] = (bucket[m.name] || 0) + 1;
        if (m.legacy && keep.indexOf(k) === -1) keep.push(k);
      });
      if (keep.length > (ctx.keep || []).length) {
        var back = {};
        keep.forEach(function (k) { back[k] = true; });
        var d = descOf(entry.descParts, back), h = JR.hash(JSON.stringify(d));
        entry.record.f.description = h;
        if (prev && prev.f && prev.f.description === h) delete entry.fields.description;
        else entry.fields.description = d;
      }
      if (keep.length) {
        entry.record.keep = keep;
        entry.descBack = {};
        keep.forEach(function (k) { entry.descBack[k] = true; });
      }
      if (heldNow.length) entry.record.held = heldNow;
      entry.changed = !!(Object.keys(entry.fields).length || entry.labelOps.add.length || entry.labelOps.remove.length);
      if (any) plan.catchUps.push(entry.key);
      return any;
    }
    // a create never sends an empty mapped field
    function noNulls(f) { Object.keys(f).forEach(function (k) { if (f[k] === null) delete f[k]; }); return f; }
    var epicKey = {};
    Object.keys(state.epicJira || {}).forEach(function (e) { if (state.epicJira[e]) epicKey[e] = state.epicJira[e]; });
    var work = state.items.filter(function (it) {
      if (it.milestone) { plan.milestones.push({ id: it.id, num: it.num, title: it.feature, key: it.jiraKey || '' }); return false; }
      return JR.inScope(state, cfg, it);
    });
    if (cfg.pushEpics) {
      var seen = {};
      work.forEach(function (it) {
        // a feature that is an Epic in Jira cannot sit under one
        if (!it.epic || epicKey[it.epic] || seen[it.epic] || JR.featureIsEpic(state, it, info)) return;
        seen[it.epic] = true;
        var epf = JR.epicFields(it.epic, cfg, info, state);
        plan.epics.push({ name: it.epic, fields: epf, record: { owner: 'epic:' + it.epic, sprint: null } });
      });
    }
    // epics already in Jira get their rolled-up dates refreshed
    Object.keys(epicKey).forEach(function (name) {
      if (!work.some(function (it) { return it.epic === name; })) return;
      var span = JR.epicSpan(state, name);
      if (!span) return;
      var ef = { duedate: span.end };
      if (info.startField) ef[info.startField] = span.start;
      var eu = gate({ kind: 'epic', id: 'epic:' + name, owner: 'epic:' + name, title: name, key: epicKey[name] }, ef, [], typeName(info, state, name, 'epic'), null);
      if (eu.changed) plan.updates.push(eu);
    });
    var sprintsOn = !!(cfg.sprints && info.board && RM.sprintsEnabled(meta));
    if (sprintsOn) plan.sprints = { boardId: info.board.id, boardName: info.board.name || '', create: [], assign: [], backlog: [] };
    var newSprint = {};
    // plans the move into day's sprint unless the issue was last placed in
    // that sprint already; true when a move is planned. With no day (not
    // scheduled in Headway) an issue Headway itself placed in a sprint goes
    // back to the backlog; one with no such record is left where Jira has it.
    // Sub-tasks (nest) follow their parent and are never moved.
    // Only while Jira still has it there (the recorded sprint among the
    // issue's open sprints) and it is not done; moved by hand, done or
    // already in the backlog: no move, the record catches up ('record').
    // Where Jira has it is unknown (no Sprint field): left alone.
    function placeInSprint(ref, day, prev, key, nest) {
      if (!sprintsOn) return false;
      if (day == null) {
        if (nest || !key || !prev || prev.sprint == null) return false;
        var r = remote[key];
        if (!r || !r.sprintKnown) return false;
        var open = (r.sprints || []).filter(function (x) { return lc(x.state) !== 'closed'; });
        if (!r.done && matchSprint(open, JR.sprintSpan(meta, prev.sprint))) {
          plan.sprints.backlog.push({ ref: ref, key: key });
          return true;
        }
        return 'record';
      }
      var num = JR.sprintOfDay(meta, day);
      if (prev && prev.sprint === num) return false;
      var span = JR.sprintSpan(meta, num);
      var found = matchSprint(info.board.sprints || [], span);
      if (!found && !newSprint[num]) { newSprint[num] = true; plan.sprints.create.push(span); }
      plan.sprints.assign.push({ ref: ref, num: num, sprintId: found ? found.id : null });
      return true;
    }
    // the sprint a record keeps: day's sprint, else (sprints off) the last one
    function sprintRec(day, prev) {
      if (!sprintsOn) return prev && prev.sprint != null ? prev.sprint : null;
      return day == null ? null : JR.sprintOfDay(meta, day);
    }
    // every linked issue in scope, by kind:id, for links and sprint moves in
    // apply (an issue with nothing to send has no update entry)
    plan.keys = {};
    work.forEach(function (it) {
      // an Epic-level feature never gets an epic parent (nor sends one
      // again), and is not placed in sprints (Jira keeps epics off them)
      var featEpic = JR.featureIsEpic(state, it, info), featRetype = null;
      var parent = it.epic && !featEpic ? (epicKey[it.epic] || null) : null;
      var fc = fieldsCtx(recOf(it.jiraKey, 'feature:' + it.id));
      var fields = JR.featureFields(state, it, cfg, parent, info, fc);
      var entry = { id: it.id, num: it.num, title: it.feature, epic: featEpic ? '' : it.epic || '', fields: fields, kind: 'feature', owner: 'feature:' + it.id, descParts: fc.desc };
      if (it.jiraKey && remote[it.jiraKey] === null) { plan.missing.push({ kind: 'feature', id: it.id, key: it.jiraKey, title: it.feature }); return; }
      var prev = recOf(it.jiraKey, entry.owner);
      var fday = sched(it) && !featEpic ? it.startDay : null;
      var moves = featEpic ? false : placeInSprint({ kind: 'feature', id: it.id }, fday, prev, it.jiraKey);
      if (it.jiraKey) {
        plan.keys['feature:' + it.id] = it.jiraKey;
        entry.key = it.jiraKey;
        gate(entry, updFields(fields), fields.labels, fields.issuetype.name, sprintRec(fday, prev));
        var fheld = holdMapped(entry, prev, fc, remote[it.jiraKey]);
        var rt = retypeOf(info, state, it, 'feature', remote[it.jiraKey], { kind: 'feature', id: it.id, key: it.jiraKey, title: it.feature, parentKey: null },
          prev && prev.type);
        if (rt) { plan.retypes.push(rt); featRetype = rt; }
        if (rt && featEpic) {
          // Jira may refuse an Epic that still has a parent or a sprint
          var rk = remote[it.jiraKey] || {};
          var hasParent = !!rk.parent || !!(prev && prev.f && prev.f.parent);
          var hasSprint = !!(prev && prev.sprint != null) || (rk.sprints || []).some(function (x) { return lc(x.state) !== 'closed'; });
          if (hasParent || hasSprint) {
            plan.notes.push(it.jiraKey + ' will become an Epic; it still has ' + (hasParent && hasSprint ? 'a parent and a sprint' : hasParent ? 'a parent' : 'a sprint') +
              ' in Jira — if the type change fails, clear ' + (hasParent && hasSprint ? 'them' : 'it') + ' in Jira and sync again.');
          }
        }
        var cu = typeCaughtUp(info, state, it, 'feature', remote[it.jiraKey], prev && prev.type);
        if (cu || moves === 'record') plan.catchUps.push(it.jiraKey);
        // an epic created in this run becomes its parent during apply
        if (cfg.pushEpics && it.epic && !featEpic && !epicKey[it.epic]) entry.changed = true;
        if (entry.changed || rt || moves || cu || fheld) plan.updates.push(entry);
        // done is sticky in both directions: Jira's Done comes back to
        // Headway; Headway's Done moves the Jira issue to a done status
        var r = remote[it.jiraKey];
        if (r && r.done && !it.done) plan.pulls.push({ kind: 'feature', id: it.id, key: it.jiraKey, title: it.feature, done: true, status: r.status });
        if (r && !r.done && it.done) plan.transitions.push({ kind: 'feature', id: it.id, key: it.jiraKey, title: it.feature });
      } else {
        entry.record = { owner: entry.owner, sprint: sprintRec(fday, null) };
        noNulls(fields);
        plan.features.push(entry);
        if (it.done) plan.transitions.push({ kind: 'feature', id: it.id, key: null, title: it.feature });
      }
      if (cfg.pushStories) {
        it.stories.forEach(function (st) {
          var nest = isSubtask(info, state, st);
          // under an Epic-level feature a standard story is its child: a
          // real parent, no Relates link, no feature-… label. While the
          // feature is being retyped to Epic in this run, an existing
          // story's update waits for that retype to go through (waitFor)
          // and a new one is created without a parent (the next sync sets it)
          var under = !nest && JR.storyUnderEpic(state, it, st, info);
          var wait = under && featRetype ? [it.jiraKey] : null;
          if (!nest && !under) anyFlat = true;
          if (under) anyUnder = true;
          if (wait) anyWait = true;
          var sc = fieldsCtx(recOf(st.jiraKey, 'story:' + st.id));
          var sf = JR.storyFields(state, it, st, cfg, nest || (under && !(wait && !st.jiraKey)) ? (it.jiraKey || null) : null, info, sc);
          var se = { id: st.id, itemId: it.id, title: st.title, fields: sf, kind: 'story', owner: 'story:' + st.id, nest: nest, under: under, waitFor: wait, descParts: sc.desc };
          if (!nest && !under) plan.storyLinks.push({ storyId: st.id, itemId: it.id });
          if (st.jiraKey && remote[st.jiraKey] === null) { plan.missing.push({ kind: 'story', id: st.id, itemId: it.id, key: st.jiraKey, title: st.title }); return; }
          var sprev = recOf(st.jiraKey, se.owner);
          // sub-tasks follow their parent's sprint in Jira; other story
          // types are placed by their own dates only — a story without them
          // is unscheduled (the Sprints view's rule), not in its feature's sprint
          var sday = nest ? null : (st.startDay != null && st.durDays > 0 ? st.startDay : null);
          var smoves = placeInSprint({ kind: 'story', id: st.id }, sday, sprev, st.jiraKey, nest);
          if (st.jiraKey) {
            plan.keys['story:' + st.id] = st.jiraKey;
            se.key = st.jiraKey;
            gate(se, updFields(sf), sf.labels, sf.issuetype.name, sprintRec(sday, sprev));
            var sheld = holdMapped(se, sprev, sc, remote[st.jiraKey]);
            var srt = retypeOf(info, state, st, 'story', remote[st.jiraKey],
              { kind: 'story', id: st.id, itemId: it.id, key: st.jiraKey, title: st.title, parentKey: it.jiraKey || null, under: under }, sprev && sprev.type);
            if (srt) plan.retypes.push(srt);
            var srm = remote[st.jiraKey];
            if (under && srt && srt.fromSubtask && sf.parent) {
              // a sub-task moved to a standard type loses its parent in the
              // move: the feature goes back on as Parent once the move is done
              se.fields.parent = sf.parent;
              se.changed = true;
              se.waitFor = (se.waitFor || []).concat([st.jiraKey]);
            } else if (under && se.fields.parent && srm && srm.parent && srm.parent === se.fields.parent.key) {
              // the parent Headway wants is in Jira already (set by hand, or
              // before records began): nothing to send, the record catches up
              delete se.fields.parent;
              se.caughtF = { parent: se.record.f.parent };
              se.changed = !!(Object.keys(se.fields).length || se.labelOps.add.length || se.labelOps.remove.length);
              plan.catchUps.push(st.jiraKey);
              plan.updates.push(se);
            }
            var scu = typeCaughtUp(info, state, st, 'story', remote[st.jiraKey], sprev && sprev.type);
            if (scu || smoves === 'record') plan.catchUps.push(st.jiraKey);
            if ((se.changed || srt || smoves || scu || sheld) && plan.updates.indexOf(se) === -1) plan.updates.push(se);
            var sr = remote[st.jiraKey];
            if (sr && sr.done && !st.done) plan.pulls.push({ kind: 'story', id: st.id, itemId: it.id, key: st.jiraKey, title: st.title, done: true, status: sr.status });
            if (sr && !sr.done && st.done) plan.transitions.push({ kind: 'story', id: st.id, key: st.jiraKey, title: st.title });
          } else {
            se.record = { owner: se.owner, sprint: sprintRec(sday, null) };
            noNulls(sf);
            plan.stories.push(se);
            if (st.done) plan.transitions.push({ kind: 'story', id: st.id, key: null, title: st.title });
          }
        });
      }
    });
    if (cfg.pushStories && anyFlat && info.types && info.types.known) {
      plan.notes.push('Some ' + RM.levelLabel(state, 'story', true).toLowerCase() + ' use a type that is not a sub-task in Jira; they are created beside their ' +
        RM.levelLabel(state, 'feature').toLowerCase() + ', linked to it and labelled feature-….');
    }
    if (cfg.pushStories && anyUnder) {
      plan.notes.push(RM.levelLabel(state, 'feature', true) + ' are Epics in Jira; their ' + RM.levelLabel(state, 'story', true).toLowerCase() +
        ' get the ' + RM.levelLabel(state, 'feature').toLowerCase() + ' as their Parent.');
    }
    if (anyWait) {
      plan.notes.push('Some ' + RM.levelLabel(state, 'story', true).toLowerCase() + ' get their Parent once their ' +
        RM.levelLabel(state, 'feature').toLowerCase() + '’s type change to Epic goes through (new ones on the next sync).');
    }
    // dependency links: "X blocks Y" for every dep whose two ends will both
    // have keys once creates land (resolved in apply); milestones excluded
    var workId = {};
    work.forEach(function (it) { workId[it.id] = true; });
    // a blocker outside the chosen workstreams links by the key it already
    // has; without one the link waits, and the preview says so
    function skipped(num, depNum, depItem) {
      plan.notes.push('#' + num + ' is blocked by #' + depNum + ' (' + JR.wsOf(state, depItem) + '), not synced yet — link skipped');
    }
    work.forEach(function (it) {
      it.deps.forEach(function (d) {
        // deps hold item ids (a legacy number resolves by num)
        var dep = RM.itemById(state, d) || RM.itemByNum(state, +d);
        if (!dep || dep.milestone) return;
        var link = { blockerNum: dep.num, blockerId: dep.id, blockedNum: it.num, blockedId: it.id };
        if (!workId[dep.id]) {
          if (!dep.jiraKey) { skipped(it.num, dep.num, dep); return; }
          link.blockerKey = dep.jiraKey;
        }
        plan.links.push(link);
      });
    });
    // story -> story dependencies become the same Blocks link, as long as
    // both stories are being pushed (their features are in this run)
    if (cfg.pushStories) {
      work.forEach(function (it) {
        it.stories.forEach(function (st) {
          var res = RM.resolveStoryDeps(state, st);
          res.deps.forEach(function (ref) {
            if (ref.it.milestone) return;
            var link = {
              story: true,
              blockerNum: ref.st.num, blockerId: ref.st.id, blockerTitle: ref.st.title,
              blockedNum: st.num, blockedId: st.id, blockedTitle: st.title
            };
            if (!workId[ref.it.id]) {
              if (!ref.st.jiraKey) { skipped(st.num, ref.st.num, ref.it); return; }
              link.blockerKey = ref.st.jiraKey;
            }
            plan.links.push(link);
          });
        });
      });
    }
    Object.keys(fctx.notes).forEach(function (n) { plan.notes.push(n); });
    Object.keys(held).forEach(function (n) {
      plan.notes.push(held[n] === 1 ? '1 issue already has ' + n + ' in Jira — left as it is' : held[n] + ' issues already have ' + n + ' in Jira — left as they are');
    });
    Object.keys(unread).forEach(function (n) {
      plan.notes.push(n + ' could not be read from Jira for ' + unread[n] + ' issue' + (unread[n] === 1 ? '' : 's') + ' — left as ' + (unread[n] === 1 ? 'it is' : 'they are'));
    });
    plan.mappedIds = Object.keys(fctx.mapped);
    // people: who resolved, who did not
    var people = {}, unresolved = [];
    work.forEach(function (it) {
      var l = assigneeLabel(state, it);
      if (l) people[l] = true;
      if (cfg.pushStories) it.stories.forEach(function (st) { var sl = assigneeLabel(state, st); if (sl) people[sl] = true; });
    });
    Object.keys(people).forEach(function (l) { if (!(info.accounts && info.accounts[l])) unresolved.push(l); });
    plan.people = { total: Object.keys(people).length, unresolved: unresolved };
    plan.counts = {
      create: plan.epics.length + plan.features.length + plan.stories.length,
      update: plan.updates.filter(function (u) { return u.changed; }).length, link: plan.links.length, pull: plan.pulls.length, missing: plan.missing.length,
      done: plan.transitions.length, retype: plan.retypes.length,
      sprintsCreate: plan.sprints ? plan.sprints.create.length : 0,
      sprintAssign: plan.sprints ? plan.sprints.assign.length : 0,
      sprintBacklog: plan.sprints ? plan.sprints.backlog.length : 0,
      catchUp: plan.catchUps.filter(function (k, i, a) { return a.indexOf(k) === i; }).length
    };
    return plan;
  };
  // Auto-sync never changes issue types (a bulk move lets Jira infer status
  // defaults, which could reset statuses unattended): take the planned
  // retypes out of an automatic run. An update that stays records the type
  // last sent, so a manual sync still plans the change. Returns how many
  // were held back.
  JR.deferRetypes = function (plan) {
    var held = plan.retypes || [];
    if (!held.length) return 0;
    var keys = {};
    held.forEach(function (r) { keys[r.key] = true; });
    plan.updates.forEach(function (u) {
      if (keys[u.key] && u.record) u.record.type = (u.prev && u.prev.type) || null;
    });
    plan.heldRetypes = held.map(function (r) { return r.key; });
    plan.retypes = [];
    if (plan.counts) plan.counts.retype = 0;
    return held.length;
  };
  // Issue type changes waiting for a manual sync: exactly the retypes the
  // last run's plan held back, kept in the document (meta.jira.retypesHeld:
  // [KEY]) so every machine sees them, after a restart too. Every run
  // rewrites its own scope's part: an automatic one with what it held, a
  // manual one with the retypes that failed (result: JR.apply's).
  JR.noteHeldRetypes = function (s, plan, cfg, result) {
    s.meta.jira = s.meta.jira || {};
    var scope = JR.keysOf(s, cfg);
    var held = ((plan && plan.heldRetypes) || []).concat((result && result.retypeFailed) || []);
    var next = ((s.meta.jira.retypesHeld) || []).filter(function (k) { return scope.indexOf(k) === -1; })
      .concat(held).filter(function (k, i, a) { return a.indexOf(k) === i; }).sort();
    var was = JSON.stringify(s.meta.jira.retypesHeld || []);
    if (next.length) s.meta.jira.retypesHeld = next; else delete s.meta.jira.retypesHeld;
    return JSON.stringify(next) !== was;
  };
  // how many of them are linked and in scope now. The list rides across
  // undo (it describes Jira), so a key whose mapped type is back to the one
  // last sent (the mapping edit undone) no longer counts.
  JR.typesWaiting = function (state, cfg) {
    var held = (state.meta && state.meta.jira && state.meta.jira.retypesHeld) || [];
    if (!held.length) return 0;
    var scope = JR.keysOf(state, cfg), sent = state.meta.jira.sent || {}, objOf = {};
    state.items.forEach(function (it) {
      if (it.jiraKey) objOf[it.jiraKey] = [it, 'feature'];
      (it.stories || []).forEach(function (st) { if (st.jiraKey) objOf[st.jiraKey] = [st, 'story']; });
    });
    return held.filter(function (k) {
      if (scope.indexOf(k) === -1) return false;
      var rec = sent[k], o = objOf[k];
      if (!rec || !rec.type || !o) return true;
      return lc(RM.jiraTypeName(state, RM.typeOf(state, o[0], o[1]).key)) !== lc(rec.type);
    }).length;
  };
  // the keys a plan wants to look at in Jira (milestones and items outside
  // the chosen workstreams excluded)
  JR.keysOf = function (state, cfg) {
    var keys = [];
    state.items.forEach(function (it) {
      if (it.milestone || !JR.inScope(state, cfg, it)) return;
      if (it.jiraKey) keys.push(it.jiraKey);
      if (cfg.pushStories) it.stories.forEach(function (st) { if (st.jiraKey) keys.push(st.jiraKey); });
    });
    return keys;
  };
  // the assignee names a sync needs account ids for
  JR.peopleOf = function (state, cfg) {
    var seen = {}, out = [];
    state.items.forEach(function (it) {
      if (it.milestone || !JR.inScope(state, cfg, it)) return;
      var l = assigneeLabel(state, it);
      if (l && !seen[l]) { seen[l] = true; out.push(l); }
      if (cfg.pushStories) it.stories.forEach(function (st) {
        var sl = assigneeLabel(state, st);
        if (sl && !seen[sl]) { seen[sl] = true; out.push(sl); }
      });
    });
    return out;
  };

  // ------------------------------------------------------------ client
  function b64(s) {
    if (typeof btoa === 'function') return btoa(unescape(encodeURIComponent(s)));
    return Buffer.from(s, 'utf8').toString('base64');
  }
  JR.siteUrl = function (site) {
    var s = String(site || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    return s;
  };
  // pick the transport: Tauri's http plugin (no CORS) when present
  JR.fetchImpl = null;
  function fetchFn() {
    if (JR.fetchImpl) return JR.fetchImpl;
    var t = root.__TAURI__;
    if (t && t.http && t.http.fetch) return t.http.fetch;
    return root.fetch ? root.fetch.bind(root) : null;
  }
  JR.client = function (creds) {
    var base = JR.siteUrl(creds.site);
    var auth = 'Basic ' + b64((creds.email || '') + ':' + (creds.token || ''));
    function request(method, path, body) {
      var f = fetchFn();
      if (!f) return Promise.reject(new Error('No HTTP transport available'));
      if (!base) return Promise.reject(new Error('Jira site URL is not set'));
      var opts = { method: method, headers: { Authorization: auth, Accept: 'application/json' } };
      if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
      return f(base + path, opts).then(function (res) {
        return res.text().then(function (txt) {
          var data = null;
          try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = null; }
          if (!res.ok) {
            var msg = bodyMessages(data);
            var err = new Error(msg.length ? msg.join('; ') : 'HTTP ' + res.status + (txt ? ' ' + txt.slice(0, 200) : ''));
            err.status = res.status;
            err.data = data;
            err.fields = data && data.errors && !Array.isArray(data.errors) && typeof data.errors === 'object' ? Object.keys(data.errors) : [];
            throw err;
          }
          return data;
        });
      }, function (e) {
        // the transport itself failed (no network, blocked URL, CORS…)
        if (e instanceof Error) throw e;
        throw new Error(errText(e));
      });
    }
    return {
      get: function (p) { return request('GET', p); },
      post: function (p, b) { return request('POST', p, b); },
      put: function (p, b) { return request('PUT', p, b); }
    };
  };

  // ------------------------------------------------------------ discover
  // { KEY: { summary, done, status, cat, type, typeId, subtask, parent } | null (not
  // found) } — one GET per key,
  // a few in flight; a bad key must not sink the whole sync
  // sprintField (optional): the site's Sprint custom field id; each record
  // then carries sprints [{ id, name, state, startDate, endDate }] and sprintKnown
  // extra: mapped Jira field ids whose values come back as r.values (missing = null)
  JR.fetchRemote = function (client, keys, onProgress, sprintField, extra) {
    extra = Array.isArray(extra) ? extra : [];
    var out = {}, i = 0, done = 0;
    var uniq = keys.filter(function (k, idx) { return keys.indexOf(k) === idx; });
    function next() {
      if (i >= uniq.length) return Promise.resolve();
      var key = uniq[i++];
      return client.get('/rest/api/3/issue/' + encodeURIComponent(key) + '?fields=summary,status,issuetype,parent' + (sprintField ? ',' + sprintField : '') +
        extra.map(function (f) { return ',' + f; }).join('')).then(function (iss) {
        var st = iss && iss.fields && iss.fields.status;
        var ty = iss && iss.fields && iss.fields.issuetype;
        out[key] = { summary: iss && iss.fields ? iss.fields.summary : '',
          done: !!(st && st.statusCategory && st.statusCategory.key === 'done'), status: st ? st.name : '',
          cat: st && st.statusCategory ? st.statusCategory.key || '' : '',
          type: ty ? ty.name || '' : '', typeId: ty ? ty.id || null : null, subtask: !!(ty && ty.subtask),
          parent: iss && iss.fields && iss.fields.parent ? iss.fields.parent.key || null : null };
        if (extra.length) {
          out[key].values = {};
          extra.forEach(function (f) { var v = iss && iss.fields ? iss.fields[f] : null; out[key].values[f] = v === undefined ? null : v; });
        }
        if (sprintField) {
          var sv = iss && iss.fields ? iss.fields[sprintField] : null;
          out[key].sprintKnown = true;
          out[key].sprints = (Array.isArray(sv) ? sv : sv ? [sv] : []).filter(function (x) { return x && typeof x === 'object'; })
            .map(function (x) { return { id: x.id, name: x.name || '', state: x.state || '', startDate: x.startDate || '', endDate: x.endDate || '' }; });
        }
      }, function (err) {
        if (err && err.status === 404) out[key] = null; else throw err;
      }).then(function () {
        done += 1;
        if (onProgress) onProgress('Reading ' + done + ' of ' + uniq.length + ' linked issues…');
        return next();
      });
    }
    var lanes = [];
    for (var l = 0; l < 4; l++) lanes.push(next());
    return Promise.all(lanes).then(function () { return out; });
  };
  // ---- Jira status, read-only in Headway (state.jiraStatus = { status: { KEY: { n, c } }, at }:
  // its own top-level key, so it merges apart from meta in a shared bundle)
  // every feature and story key in the document — the filter does not apply
  JR.linkedKeys = function (state) {
    var out = [];
    function add(k) { if (k && out.indexOf(k) === -1) out.push(k); }
    (state.items || []).forEach(function (it) {
      add(it.jiraKey);
      (it.stories || []).forEach(function (st) { add(st.jiraKey); });
    });
    return out;
  };
  function statusOf(st) {
    return { n: st.name || '', c: (st.statusCategory && st.statusCategory.key) || 'new' };
  }
  // { KEY: { n, c } | null (not found) } for every linked key, 100 per JQL
  // search. Jira refuses a whole search naming a deleted issue (400): that
  // batch falls back to one read per key.
  JR.refreshStatuses = function (client, state) {
    var out = {};
    return chunks(JR.linkedKeys(state), 100).reduce(function (p, keys) {
      return p.then(function () {
        var jql = 'key in (' + keys.map(function (k) { return JSON.stringify(k); }).join(',') + ')';
        return client.post('/rest/api/3/search/jql', { jql: jql, fields: ['status'], maxResults: 100 }).then(function (res) {
          ((res && res.issues) || []).forEach(function (iss) {
            var st = iss && iss.fields && iss.fields.status;
            if (st) out[iss.key] = statusOf(st);
          });
        }, function (err) {
          if (!err || err.status !== 400) throw err;
          return JR.fetchRemote(client, keys).then(function (remote) {
            keys.forEach(function (k) {
              var r = remote[k];
              out[k] = r ? { n: r.status, c: r.cat || 'new' } : null;
            });
          });
        });
      });
    }, Promise.resolve()).then(function () { return out; });
  };
  // the status map after `fresh` lands: a key fresh names takes its value
  // (null drops it), the rest keep theirs, unlinked keys fall away. Sorted,
  // so reordering rows never reads as a change.
  JR.mergeStatuses = function (state, fresh) {
    var old = (state.jiraStatus && state.jiraStatus.status) || {}, out = {};
    JR.linkedKeys(state).sort().forEach(function (k) {
      var v = Object.prototype.hasOwnProperty.call(fresh, k) ? fresh[k] : old[k];
      if (v) out[k] = { n: v.n, c: v.c };
    });
    return out;
  };
  // discovery's reads ({ KEY: remote | null }) as status entries
  function remoteStatuses(remote) {
    var out = {};
    Object.keys(remote).forEach(function (k) {
      var r = remote[k];
      out[k] = r && r.status ? { n: r.status, c: r.cat || (r.done ? 'done' : 'new') } : null;
    });
    return out;
  }
  // write the merged map into s only when it changed; true when it did
  JR.writeStatuses = function (s, fresh) {
    var next = JR.mergeStatuses(s, fresh);
    var cur = (s.jiraStatus && s.jiraStatus.status) || {};
    if (JSON.stringify(next) === JSON.stringify(cur)) return false;
    s.jiraStatus = { status: next, at: new Date().toISOString() };
    return true;
  };
  // the read-only pill: name, colored by category; '' without a status
  JR.statusPillHtml = function (st, at) {
    if (!st || !st.n) return '';
    var cls = st.c === 'done' ? 'jp-done' : st.c === 'indeterminate' ? 'jp-prog' : 'jp-todo';
    var when = at ? ago(at) : '';
    return '<span class="jira-pill ' + cls + '" title="' + esc('Jira status (read-only)' + (when ? ' · updated ' + when : '')) + '">' +
      esc(st.n) + '</span>';
  };
  // the project's issue types resolved per Headway type key:
  // { byKey: { key: { name, subtask, id, hierarchyLevel } }, known, notes }
  JR.resolveTypes = function (issueTypes, state) {
    var list = Array.isArray(issueTypes) ? issueTypes : [];
    function byName(n) { return n ? list.filter(function (t) { return lc(t.name) === lc(n); })[0] : null; }
    function first(pred) { return list.filter(pred)[0]; }
    var epicKeys = RM.levelOf(state, 'epic').types, storyKeys = RM.levelOf(state, 'story').types;
    var out = { byKey: {}, known: list.length > 0, notes: [] };
    RM.itemTypes(state).forEach(function (t) {
      var want = t.jira || t.label;
      var hit = byName(want);
      if (!hit && list.length) {
        if (epicKeys.indexOf(t.key) !== -1) hit = first(function (x) { return x.hierarchyLevel === 1; }) || byName('Epic');
        else if (storyKeys.indexOf(t.key) !== -1) hit = first(function (x) { return !!x.subtask; }) || byName('Story') || byName('Task');
        if (!hit) hit = byName('Story') || byName('Task') || first(function (x) { return !x.subtask && x.hierarchyLevel !== 1 && lc(x.name) !== 'epic'; });
        if (hit) out.notes.push('Type “' + want + '” (' + t.label + ') is not in the project; using “' + hit.name + '”');
      }
      out.byKey[t.key] = { name: hit ? hit.name : want, subtask: !!(hit && hit.subtask) };
      if (hit && hit.id != null) out.byKey[t.key].id = String(hit.id);
      if (hit && typeof hit.hierarchyLevel === 'number') out.byKey[t.key].hierarchyLevel = hit.hierarchyLevel;
    });
    return out;
  };
  // Jira's Start date field: the configured id, else the field named so
  // the Jira Software Sprint field (custom type gh-sprint), else one named Sprint
  JR.findSprintField = function (fields) {
    var list = Array.isArray(fields) ? fields : [];
    var f = list.filter(function (x) { return x && x.schema && x.schema.custom === 'com.pyxis.greenhopper.jira:gh-sprint'; })[0] ||
      list.filter(function (x) { return x && lc(x.name) === 'sprint' && x.schema && x.schema.type === 'array'; })[0];
    return f ? f.id : null;
  };
  JR.findStartField = function (fields, configured) {
    var list = Array.isArray(fields) ? fields : [];
    if (configured) {
      var hit = list.filter(function (f) { return f.id === configured; })[0];
      return { id: configured, name: hit ? hit.name : configured };
    }
    var cands = list.filter(function (f) {
      var t = f.schema && f.schema.type;
      return lc(f.name) === 'start date' && (t === 'date' || t === 'datetime' || !t);
    });
    cands.sort(function (a, b) { return (a.custom ? 1 : 0) - (b.custom ? 1 : 0); });
    return cands.length ? { id: cands[0].id, name: cands[0].name } : null;
  };
  // the Jira user behind a Headway name: an exact display name or email,
  // else the one candidate carrying every word of the name, else the sole
  // candidate; null when it stays ambiguous. Returns the user object.
  JR.pickUser = function (users, label) {
    var list = Array.isArray(users) ? users : [];
    var want = lc(label);
    var exact = list.filter(function (u) { return lc(u.displayName) === want || lc(u.emailAddress) === want; });
    if (exact.length === 1) return exact[0];
    var words = want.split(/[\s,.]+/).filter(function (w) { return w.length > 1; });
    if (words.length) {
      var all = list.filter(function (u) {
        var hay = lc(u.displayName) + ' ' + lc(u.emailAddress);
        return words.every(function (w) { return hay.indexOf(w) !== -1; });
      });
      if (all.length === 1) return all[0];
    }
    if (list.length === 1) return list[0];
    return null;
  };
  JR.discover = function (client, state, cfg, onProgress) {
    var progress = onProgress || function () {};
    var info = { remote: {}, types: null, startField: cfg.startField || null, startFieldName: '', accounts: {}, accountNames: {}, board: null, notes: [] };
    var cached = (state.meta.jira && state.meta.jira.accounts) || {};
    var cachedNames = (state.meta.jira && state.meta.jira.accountNames) || {};
    return Promise.resolve()
      .then(function () {
        progress('Reading project ' + cfg.project + '…');
        return client.get('/rest/api/3/project/' + encodeURIComponent(cfg.project)).then(function (p) {
          info.types = JR.resolveTypes((p && p.issueTypes) || [], state);
          info.types.notes.forEach(function (n) { info.notes.push(n); });
          JR.lastTypes = info.types;
        }, function (err) { info.notes.push('Could not read the project: ' + errText(err)); });
      })
      .then(function () {
        progress('Finding the Start date field…');
        return client.get('/rest/api/3/field').then(function (fields) {
          var sf = JR.findStartField(fields, cfg.startField);
          info.sprintField = JR.findSprintField(fields);
          info.fields = JR.fieldCatalog(fields);
          JR.lastFields = info.fields;
          if (sf) { info.startField = sf.id; info.startFieldName = sf.name; }
          else info.notes.push('No “Start date” field in this Jira site — only due dates will be set. Enter the field id in Setup → Jira Integration if it goes by another name.');
        }, function (err) { info.notes.push('Could not list fields: ' + errText(err)); });
      })
      .then(function () { return JR.readScreens(client, state, cfg, info, progress); })
      .then(function () {
        var people = JR.peopleOf(state, cfg);
        var i = 0;
        function next() {
          if (i >= people.length) return Promise.resolve();
          var label = people[i++];
          if (cached[label]) { info.accounts[label] = cached[label]; info.accountNames[label] = cachedNames[label] || ''; return next(); }
          progress('Matching people (' + i + ' of ' + people.length + ')…');
          return client.get('/rest/api/3/user/assignable/search?project=' + encodeURIComponent(cfg.project) +
            '&query=' + encodeURIComponent(label) + '&maxResults=20').then(function (users) {
            var u = JR.pickUser(users, label);
            info.accounts[label] = u ? u.accountId : null;
            info.accountNames[label] = u ? (u.displayName || '') : '';
          }, function (err) {
            info.accounts[label] = null;
            if (i === 1) info.notes.push('Could not look up people: ' + errText(err));
          }).then(next);
        }
        return next();
      })
      .then(function () {
        if (!cfg.sprints || !RM.sprintsEnabled(state.meta)) return;
        progress('Finding the Scrum board…');
        return client.get('/rest/agile/1.0/board?projectKeyOrId=' + encodeURIComponent(cfg.project) + '&type=scrum').then(function (res) {
          var boards = res && Array.isArray(res.values) ? res.values : [];
          if (!boards.length) { info.notes.push('No Scrum board for ' + cfg.project + ' — issues are not placed in sprints'); return; }
          info.board = { id: boards[0].id, name: boards[0].name, sprints: [] };
          function page(startAt) {
            return client.get('/rest/agile/1.0/board/' + info.board.id + '/sprint?startAt=' + startAt + '&maxResults=50').then(function (r) {
              var vals = r && Array.isArray(r.values) ? r.values : [];
              info.board.sprints = info.board.sprints.concat(vals);
              if (r && r.isLast === false && vals.length) return page(startAt + vals.length);
            });
          }
          return page(0);
        }, function (err) { info.notes.push('Could not read boards: ' + errText(err)); });
      })
      .then(function () {
        var extra = info.fields ? JR.mappedFieldIds(state, info.fields) : [];
        return JR.fetchRemote(client, JR.keysOf(state, cfg), progress, info.board ? info.sprintField : null, extra).then(function (remote) { info.remote = remote; });
      })
      .then(function () { return info; });
  };
  // the create screen of each issue type a mapped field could go to
  // (GET createmeta, paged): info.screens[typeId] = { fieldId: { allowedValues } }.
  // Only when some Headway field matches a Jira field; a type whose
  // screen cannot be read stays unknown (the field is tried, and a refusal
  // at write time puts the text back into the description).
  JR.readScreens = function (client, state, cfg, info, onProgress) {
    info.screens = {};
    var cat = info.fields, map = fieldMapOf(state);
    if (!cat || !cat.length || !info.types || !info.types.byKey) return Promise.resolve();
    var any = JR.mappableFields(state).some(function (hw) {
      var c = map[hw.key] || 'auto';
      if (c === 'desc') return false;
      return c === 'auto' ? JR.autoCandidates(hw, cat).length > 0 : cat.some(function (f) { return f.id === c; });
    });
    if (!any) return Promise.resolve();
    var ids = [];
    function want(obj, kind) {
      var t = info.types.byKey[RM.typeOf(state, obj, kind).key];
      if (t && t.id != null && ids.indexOf(String(t.id)) === -1) ids.push(String(t.id));
    }
    (state.items || []).forEach(function (it) {
      if (it.milestone || !JR.inScope(state, cfg, it)) return;
      want(it, 'feature');
      if (cfg.pushStories) (it.stories || []).forEach(function (st) { want(st, 'story'); });
    });
    return ids.reduce(function (p, id) {
      return p.then(function () {
        if (onProgress) onProgress('Reading the issue screens…');
        var got = {};
        function page(startAt) {
          return client.get('/rest/api/3/issue/createmeta/' + encodeURIComponent(cfg.project) + '/issuetypes/' + encodeURIComponent(id) +
            '?startAt=' + startAt + '&maxResults=200').then(function (r) {
            var list = r && (r.fields || r.values || r.results);
            if (!Array.isArray(list)) return false;
            list.forEach(function (f) { var k = f && (f.fieldId || f.key); if (k) got[k] = { allowedValues: f.allowedValues || null }; });
            var more = r.total != null ? startAt + list.length < r.total : r.isLast === false;
            return more && list.length ? page(startAt + list.length) : true;
          });
        }
        return page(0).then(function (okd) { if (okd) info.screens[id] = got; }, function () {});
      });
    }, Promise.resolve());
  };
  JR.testConnection = function (creds, project) {
    var c = JR.client(creds);
    return c.get('/rest/api/3/myself').then(function (me) {
      var who = (me && me.displayName) || (me && me.emailAddress) || 'signed in';
      if (!project) return { user: who };
      return c.get('/rest/api/3/project/' + encodeURIComponent(project)).then(function (p) {
        return { user: who, project: (p && p.name) || project, issueTypes: (p && p.issueTypes) || [] };
      });
    });
  };

  // ------------------------------------------------------------ apply
  function chunks(arr, n) {
    var out = [];
    for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }
  // a field Jira refuses (typically "cannot be set — not on the screen") is
  // dropped from the batch and the failed entries go once more without it
  // a mapped field (mapped: { id: true }) is dropped on any error Jira
  // gives for it — its text goes back into the description
  function fieldErrors(errObj, mapped) {
    if (!errObj || typeof errObj !== 'object' || Array.isArray(errObj)) return [];
    return Object.keys(errObj).filter(function (k) {
      return (mapped && mapped[k]) || /cannot be set|not on the appropriate screen|unknown/i.test(errText(errObj[k]));
    });
  }
  // remember which issue type refused a mapped field (meta.jira.fieldRefused)
  function noteRefused(result, mapped, fields, type) {
    fields.forEach(function (f) {
      if (!mapped || !mapped[f] || !type) return;
      var l = result.refused[f] = result.refused[f] || [];
      if (l.indexOf(type) === -1) l.push(type);
    });
  }
  // Jira refusing the parent ("Please select valid parent issue") means the
  // type cannot nest there — the entry goes again on its own
  function parentRefused(errObj) {
    if (!errObj || typeof errObj !== 'object' || Array.isArray(errObj)) return false;
    return Object.keys(errObj).some(function (k) { return /^parent/i.test(k) && /parent/i.test(errText(errObj[k])); });
  }
  // the fields an issue was created or updated with, as they went (later
  // drops for other issues must not rewrite what this one took)
  function shallow(o) {
    var out = {};
    Object.keys(o).forEach(function (k) { out[k] = o[k]; });
    return out;
  }
  // types (optional): only entries of these issue types (a mapped field
  // one type refused stays on the others)
  function entryType(e) { return (e.fields && e.fields.issuetype && e.fields.issuetype.name) || (e.record && e.record.type) || null; }
  function dropField(entries, field, types) {
    entries.forEach(function (e) {
      if (types && types.indexOf(entryType(e)) === -1) return;
      var had = Object.prototype.hasOwnProperty.call(e.fields, field);
      delete e.fields[field];
      // a refused mapped field: its text goes back into the description
      if (had && e.descParts && e.descParts.some(function (p) { return p.field === field; })) {
        e.descBack = e.descBack || {};
        e.descBack[field] = true;
        e.fields.description = descOf(e.descParts, e.descBack);
      }
      if (field === 'labels' && e.labelOps) { e.labelOps = { add: [], remove: [] }; e.labelsDropped = true; }
    });
  }
  // POST /issue/bulk keeps input order: issues[] carry the keys, errors[]
  // point back at failedElementNumber
  function bulkCreate(client, entries, label, result, onProgress, dropped, mapped) {
    var made = 0;
    function run(batch, retry) {
      return client.post('/rest/api/3/issue/bulk', { issueUpdates: batch.map(function (e) { return { fields: e.fields }; }) })
        .then(null, function (err) {
          // every element failed: Jira answers 400 with the same issues[] /
          // errors[] body a partial failure would carry
          if (err && err.data && Array.isArray(err.data.errors)) return { issues: err.data.issues || [], errors: err.data.errors };
          throw err;
        })
        .then(function (res) {
          var issues = (res && res.issues) || [];
          var errs = (res && res.errors) || [];
          var failed = {}, again = [], badFields = {};
          errs.forEach(function (er) {
            failed[er.failedElementNumber] = true;
            var el = batch[er.failedElementNumber];
            var ee = er.elementErrors || {};
            var fe = fieldErrors(ee.errors, mapped);
            if (fe.length && !retry) {
              fe.forEach(function (f) { badFields[f] = true; });
              if (el) { noteRefused(result, mapped, fe, el.fields.issuetype && el.fields.issuetype.name); again.push(el); }
              return;
            }
            if (el && el.fields.parent && parentRefused(ee.errors) && !retry) {
              delete el.fields.parent;
              el.unnested = true; // it will be linked to its feature instead
              result.parentRefused = (result.parentRefused || 0) + 1;
              again.push(el);
              return;
            }
            var m = bodyMessages(ee);
            result.errors.push((el ? (el.title || el.name) : label) + ': ' + (m.join('; ') || 'not created'));
          });
          var ii = 0;
          batch.forEach(function (e, idx) {
            if (failed[idx]) return;
            var iss = issues[ii++];
            if (iss && iss.key) { e.key = iss.key; e.sentFields = shallow(e.fields); made += 1; }
            else result.errors.push((e.title || e.name) + ': no key returned');
          });
          var bf = Object.keys(badFields);
          if (bf.length) bf.forEach(function (f) { dropped[f] = true; dropField(entries, f, mapped && mapped[f] ? result.refused[f] || [] : null); });
          if (again.length) return run(again, true);
        });
    }
    return chunks(entries, 50).reduce(function (p, batch) {
      return p.then(function () {
        if (onProgress) onProgress('Creating ' + label + ' (' + made + ' of ' + entries.length + ')…');
        return run(batch, false);
      });
    }, Promise.resolve()).then(function () { return made; });
  }
  // Jira Cloud's bulk move (async, needs the "Make bulk changes" global
  // permission): the only way across the sub-task boundary, and the fallback
  // when a plain type edit is refused. Jira infers field/status defaults.
  JR.MOVE_POLL_MS = 1000;
  JR.MOVE_TIMEOUT_MS = 60000;
  function wait(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  function bulkMove(client, r, parentKey) {
    var target = r.key.replace(/-\d+$/, '') + ',' + r.toId + (r.toSubtask ? ',' + parentKey : '');
    var map = {};
    map[target] = { inferClassificationDefaults: true, inferFieldDefaults: true, inferStatusDefaults: true,
      inferSubtaskTypeDefault: true, issueIdsOrKeys: [r.key] };
    var until = Date.now() + JR.MOVE_TIMEOUT_MS;
    return client.post('/rest/api/3/bulk/issues/move', { sendBulkNotification: false, targetToSourcesMapping: map }).then(function (res) {
      var id = res && res.taskId;
      if (!id) throw new Error('Jira did not start the move');
      function poll() {
        return client.get('/rest/api/3/bulk/queue/' + encodeURIComponent(id)).then(function (q) {
          var st = q && q.status;
          if (st === 'COMPLETE') {
            var failed = q.failedAccessibleIssues || {}, msgs = [];
            Object.keys(failed).forEach(function (k) { msgs = msgs.concat(failed[k] || []); });
            if (msgs.length || Object.keys(failed).length) throw new Error(msgs.join('; ') || 'Jira could not move the issue');
            if (q.invalidOrInaccessibleIssueCount) throw new Error('the issue is invalid or not accessible to this login');
            return;
          }
          if (st === 'FAILED' || st === 'DEAD' || st === 'CANCELLED') throw new Error('the move task ended ' + st);
          if (Date.now() >= until) throw new Error('the move did not finish within ' + Math.round(JR.MOVE_TIMEOUT_MS / 1000) + 's');
          return wait(JR.MOVE_POLL_MS).then(poll);
        });
      }
      return poll();
    });
  }
  JR.apply = function (plan, client, onProgress) {
    var result = { epicKeys: {}, itemKeys: {}, storyKeys: {}, created: 0, updated: 0, retyped: 0, linked: 0, storyLinked: 0, transitioned: 0,
      sprintsCreated: 0, sprintAssigned: 0, backlogged: 0, sprintIds: {}, errors: [], droppedFields: [], sent: {}, retypeFailed: [], refused: {} };
    var progress = onProgress || function () {};
    var dropped = {};
    var mapped = {};
    (plan.mappedIds || []).forEach(function (id) { mapped[id] = true; });
    // a mapped field is dropped only from the issue types that refused it
    function typesOf(f) { return mapped[f] ? result.refused[f] || [] : null; }
    // what went through, per key, for the last-sent records
    var sentOk = {}, retypeFailed = {}, placed = {};
    // retypes that went through, for the Relates link a story moved out of
    // sub-task nesting needs (step 4b)
    var retypedOk = [];
    return Promise.resolve()
      // 1. epics
      .then(function () { return bulkCreate(client, plan.epics, 'epics', result, progress, dropped, mapped); })
      .then(function (n) {
        result.created += n;
        plan.epics.forEach(function (e) { if (e.key) result.epicKeys[e.name] = e.key; });
        // features under a freshly created epic get their parent now
        plan.features.forEach(function (f) {
          if (f.epic && result.epicKeys[f.epic]) f.fields.parent = { key: result.epicKeys[f.epic] };
        });
        plan.updates.forEach(function (u) {
          if (u.kind === 'feature' && u.epic && result.epicKeys[u.epic]) u.fields.parent = { key: result.epicKeys[u.epic] };
        });
        Object.keys(dropped).forEach(function (f) { dropField(plan.features, f, typesOf(f)); dropField(plan.stories, f, typesOf(f)); dropField(plan.updates, f, typesOf(f)); });
        return bulkCreate(client, plan.features, 'features', result, progress, dropped, mapped);
      })
      // 2. features
      .then(function (n) {
        result.created += n;
        plan.features.forEach(function (f) { if (f.key) result.itemKeys[f.id] = f.key; });
        plan.stories.forEach(function (s) {
          if ((s.nest !== false || (s.under && !s.waitFor)) && !s.fields.parent && result.itemKeys[s.itemId]) s.fields.parent = { key: result.itemKeys[s.itemId] };
        });
        // a nesting story whose feature never got a key cannot be created
        var ready = plan.stories.filter(function (s) { return s.nest === false || !!s.fields.parent; });
        plan.stories.forEach(function (s) { if (s.nest !== false && !s.fields.parent) result.errors.push(s.title + ': feature has no Jira key yet'); });
        Object.keys(dropped).forEach(function (f) { dropField(plan.stories, f, typesOf(f)); dropField(plan.updates, f, typesOf(f)); });
        return bulkCreate(client, ready, 'stories', result, progress, dropped, mapped);
      })
      // 3. stories, then type changes (before the updates, so those carry
      //    fields valid for the new type), then updates one by one
      .then(function (n) {
        result.created += n;
        plan.stories.forEach(function (s) { if (s.key) result.storyKeys[s.id] = s.key; });
        // stories leaving Sub-task go first: team-managed Jira keeps no
        // sub-tasks under an Epic, so the feature's move to Epic waits for them
        var all = plan.retypes || [];
        function outOfSubtask(r) { return r.kind === 'story' && r.fromSubtask && !r.toSubtask; }
        var retypes = all.filter(outOfSubtask).concat(all.filter(function (r) { return !outOfSubtask(r); })), i = 0;
        return retypes.reduce(function (p, r) {
          return p.then(function () {
            i += 1;
            progress('Changing type ' + i + ' of ' + retypes.length + '…');
            // a story's parent may be a feature created a moment ago
            var parentKey = r.parentKey || (r.itemId && result.itemKeys[r.itemId]) || null;
            var move;
            if (r.fromSubtask !== r.toSubtask) {
              move = r.toSubtask && !parentKey ? Promise.reject(new Error('no parent issue to move it under'))
                : bulkMove(client, r, parentKey);
            } else {
              // the plain edit refused: try the bulk move, and if that fails
              // too, report both reasons
              move = client.put('/rest/api/3/issue/' + encodeURIComponent(r.key), { fields: { issuetype: { id: r.toId } } })
                .then(null, function (e1) {
                  return bulkMove(client, r, parentKey).then(null, function (e2) {
                    throw new Error(errText(e1) + '; the bulk move also failed: ' + errText(e2));
                  });
                });
            }
            return move.then(function () { result.retyped += 1; retypedOk.push(r); }, function (err) {
              retypeFailed[r.key] = true;
              result.retypeFailed.push(r.key);
              result.errors.push(r.key + ' ' + r.title + ': could not change type ' + r.from + ' → ' + r.to + ': ' + errText(err));
            });
          });
        }, Promise.resolve());
      })
      .then(function () {
        Object.keys(dropped).forEach(function (f) { dropField(plan.updates, f, typesOf(f)); });
        var i = 0;
        function put(u, retry) {
          // a story whose feature is being retyped to Epic takes its parent
          // (and loses its feature-… label) only once that went through;
          // otherwise the rest is sent and the record keeps neither, so the
          // next sync tries again
          if (u.waitFor && !u.waitFor.every(function (k) { return retypedOk.some(function (r) { return r.key === k; }); })) {
            if (u.fields.parent) u.parentHeld = true;
            delete u.fields.parent;
            var keep = u.labelOps.remove.filter(function (l) { return /^feature-/.test(l); });
            u.labelOps.remove = u.labelOps.remove.filter(function (l) { return keep.indexOf(l) === -1; });
            u.record.labels = u.record.labels.concat(keep);
            u.waitFor = null;
          }
          var ops = u.labelOps ? u.labelOps.add.map(function (l) { return { add: l }; })
            .concat(u.labelOps.remove.map(function (l) { return { remove: l }; })) : [];
          // what this issue takes if the PUT goes through: the fields as sent,
          // and the labels unless Jira refused them (then the old ones stand)
          var took = { fields: shallow(u.fields), labels: u.labelsDropped ? ((u.prev && u.prev.labels) || []) : u.record.labels.slice() };
          // only a type change or sprint move to record: nothing to send
          if (!Object.keys(took.fields).length && !ops.length) { sentOk[u.key] = took; return Promise.resolve(); }
          var body = { fields: took.fields };
          if (ops.length) body.update = { labels: ops };
          return client.put('/rest/api/3/issue/' + encodeURIComponent(u.key), body)
            .then(function () { result.updated += 1; sentOk[u.key] = took; }, function (err) {
              var eo = err.data && err.data.errors && !Array.isArray(err.data.errors) ? err.data.errors : {};
              var fe = fieldErrors(eo, mapped);
              if (fe.length && !retry) {
                noteRefused(result, mapped, fe, u.record && u.record.type);
                fe.forEach(function (f) { dropped[f] = true; dropField(plan.updates, f, typesOf(f)); });
                return put(u, true);
              }
              if (u.fields.parent && parentRefused(eo) && !retry) {
                u.parentHeld = true;
                delete u.fields.parent;
                return put(u, true);
              }
              result.errors.push(u.key + ' ' + u.title + ': ' + errText(err));
            });
        }
        return plan.updates.reduce(function (p, u) {
          return p.then(function () {
            i += 1;
            progress('Updating ' + i + ' of ' + plan.updates.length + '…');
            return put(u, false);
          });
        }, Promise.resolve());
      })
      // 4. dependency links
      .then(function () {
        // links resolve against the issues created above and the ones that
        // already had a key (ids never collide across features and stories)
        var keyOf = {};
        linkedKeys(keyOf, true);
        plan.features.forEach(function (f) { if (f.key) keyOf[f.id] = f.key; });
        plan.stories.forEach(function (s2) { if (s2.key) keyOf[s2.id] = s2.key; });
        // a blocker outside the synced workstreams carries its own key
        function blockerOf(l) { return keyOf[l.blockerId] || l.blockerKey; }
        var links = plan.links.filter(function (l) { return blockerOf(l) && keyOf[l.blockedId]; });
        var i = 0;
        return links.reduce(function (p, l) {
          return p.then(function () {
            i += 1;
            progress('Linking ' + i + ' of ' + links.length + '…');
            return client.post('/rest/api/3/issueLink', {
              type: { name: 'Blocks' },
              outwardIssue: { key: blockerOf(l) },
              inwardIssue: { key: keyOf[l.blockedId] }
            }).then(function () { result.linked += 1; }, function (err) {
              // an already-present link is fine; anything else is reported
              if (!/already|exist/i.test(errText(err))) result.errors.push('Link ' + blockerOf(l) + ' → ' + keyOf[l.blockedId] + ': ' + errText(err));
            });
          });
        }, Promise.resolve());
      })
      // 4b. stories that sit beside their feature (no sub-task nesting) are
      //     tied to it with a Relates link — new ones, and sub-tasks a
      //     retype just moved out from under their feature
      .then(function () {
        var keyOf = {};
        linkedKeys(keyOf, false);
        plan.features.forEach(function (f) { if (f.key) keyOf['feature:' + f.id] = f.key; });
        var todo = [];
        plan.stories.forEach(function (st) {
          if (!st.key) return;
          if ((st.nest === false && !st.under) || st.unnested) todo.push({ story: st.key, feature: keyOf['feature:' + st.itemId], title: st.title });
        });
        retypedOk.forEach(function (r) {
          if (r.kind !== 'story' || !r.fromSubtask || r.toSubtask || r.under) return;
          todo.push({ story: r.key, feature: keyOf['feature:' + r.itemId] || r.parentKey, title: r.title });
        });
        todo = todo.filter(function (t) { return !!t.feature; });
        var i = 0;
        return todo.reduce(function (p, t) {
          return p.then(function () {
            i += 1;
            progress('Linking stories to features (' + i + ' of ' + todo.length + ')…');
            return client.post('/rest/api/3/issueLink', {
              type: { name: 'Relates' }, outwardIssue: { key: t.feature }, inwardIssue: { key: t.story }
            }).then(function () { result.storyLinked += 1; }, function (err) {
              if (!/already|exist/i.test(errText(err))) result.errors.push(t.story + ' ' + t.title + ': ' + errText(err));
            });
          });
        }, Promise.resolve());
      })
      // 5. done in Headway -> a done status in Jira (the first transition
      //    that leads to the Done category)
      .then(function () {
        var keyOf = {};
        plan.features.forEach(function (f) { if (f.key) keyOf['feature:' + f.id] = f.key; });
        plan.stories.forEach(function (s) { if (s.key) keyOf['story:' + s.id] = s.key; });
        var todo = plan.transitions.map(function (t) { return { key: t.key || keyOf[t.kind + ':' + t.id], title: t.title }; })
          .filter(function (t) { return !!t.key; });
        var i = 0;
        return todo.reduce(function (p, t) {
          return p.then(function () {
            i += 1;
            progress('Marking done in Jira (' + i + ' of ' + todo.length + ')…');
            return client.get('/rest/api/3/issue/' + encodeURIComponent(t.key) + '/transitions').then(function (res) {
              var list = res && Array.isArray(res.transitions) ? res.transitions : [];
              var tr = list.filter(function (x) { return x.to && x.to.statusCategory && x.to.statusCategory.key === 'done'; })[0];
              if (!tr) { result.errors.push(t.key + ' ' + t.title + ': no transition to a done status is available'); return; }
              return client.post('/rest/api/3/issue/' + encodeURIComponent(t.key) + '/transitions', { transition: { id: tr.id } })
                .then(function () { result.transitioned += 1; });
            }).then(null, function (err) { result.errors.push(t.key + ' ' + t.title + ': ' + errText(err)); });
          });
        }, Promise.resolve());
      })
      // 6. sprints: create the missing ones, then place issues
      .then(function () {
        if (!plan.sprints) return;
        var sp = plan.sprints;
        var idByNum = {};
        sp.assign.forEach(function (a) { if (a.sprintId) idByNum[a.num] = a.sprintId; });
        var i = 0;
        return sp.create.reduce(function (p, span) {
          return p.then(function () {
            i += 1;
            progress('Creating sprint ' + i + ' of ' + sp.create.length + '…');
            return client.post('/rest/agile/1.0/sprint', {
              name: span.name, originBoardId: sp.boardId,
              startDate: span.start + 'T00:00:00.000Z', endDate: span.end + 'T23:59:00.000Z'
            }).then(function (s) {
              if (s && s.id) { idByNum[span.num] = s.id; result.sprintsCreated += 1; result.sprintIds[span.num] = s.id; }
              else result.errors.push(span.name + ': sprint not created');
            }, function (err) { result.errors.push(span.name + ': ' + errText(err)); });
          });
        }, Promise.resolve()).then(function () {
          var keyOf = {};
          linkedKeys(keyOf, false);
          plan.features.forEach(function (f) { if (f.key) keyOf['feature:' + f.id] = f.key; });
          plan.stories.forEach(function (s) { if (s.key) keyOf['story:' + s.id] = s.key; });
          var bySprint = {};
          sp.assign.forEach(function (a) {
            var id = idByNum[a.num], key = keyOf[a.ref.kind + ':' + a.ref.id];
            if (!id || !key) return;
            (bySprint[id] = bySprint[id] || []).push(key);
          });
          var ids = Object.keys(bySprint), j = 0;
          return ids.reduce(function (p, id) {
            return p.then(function () {
              j += 1;
              progress('Placing issues in sprints (' + j + ' of ' + ids.length + ')…');
              return chunks(bySprint[id], 50).reduce(function (q, keys) {
                return q.then(function () {
                  return client.post('/rest/agile/1.0/sprint/' + id + '/issue', { issues: keys })
                    .then(function () { result.sprintAssigned += keys.length; keys.forEach(function (k) { placed[k] = true; }); },
                      function (err) { result.errors.push('Sprint ' + id + ': ' + errText(err)); });
                });
              }, Promise.resolve());
            });
          }, Promise.resolve()).then(function () {
            // issues no longer scheduled in Headway leave the sprint Headway put them in
            var keys = (sp.backlog || []).map(function (b) { return b.key; });
            if (!keys.length) return;
            progress('Moving ' + keys.length + ' issue' + (keys.length === 1 ? '' : 's') + ' to the backlog…');
            return chunks(keys, 50).reduce(function (q, batch) {
              return q.then(function () {
                return client.post('/rest/agile/1.0/backlog/issue', { issues: batch })
                  .then(function () { result.backlogged += batch.length; batch.forEach(function (k) { placed[k] = true; }); }, function (err) {
                    if (batch.length === 1) { result.errors.push('Backlog ' + batch[0] + ': ' + errText(err)); return; }
                    // one bad key fails the whole batch: try each once
                    return batch.reduce(function (q2, k) {
                      return q2.then(function () {
                        return client.post('/rest/agile/1.0/backlog/issue', { issues: [k] })
                          .then(function () { result.backlogged += 1; placed[k] = true; },
                            function (e2) { result.errors.push('Backlog ' + k + ': ' + errText(e2)); });
                      });
                    }, Promise.resolve());
                  });
              });
            }, Promise.resolve());
          });
        });
      })
      .then(function () {
        result.droppedFields = Object.keys(dropped);
        if (result.parentRefused) result.errors.push(result.parentRefused + ' stor' + (result.parentRefused === 1 ? 'y' : 'ies') +
          ' could not nest under the feature (Jira refused the parent) and were created beside it, linked. Add the Subtask issue type to the project to nest stories.');
        recordSent();
        return result;
      });
    // the keys of every linked issue in scope, as 'kind:id' (bare: 'id')
    function linkedKeys(keyOf, bare) {
      var ks = plan.keys || {};
      Object.keys(ks).forEach(function (k) { keyOf[bare ? k.slice(k.indexOf(':') + 1) : k] = ks[k]; });
    }
    // result.sent: the last-sent record of every issue whose create or update
    // went through, built from what that issue took. A type change, sprint
    // move or field Jira refused that did not go through keeps its old value,
    // so the next sync tries it again; a field this run did not compute (no
    // Start date field found, an account not matched) keeps its old hash.
    function recordSent() {
      var moving = {};
      if (plan.sprints) plan.sprints.assign.concat(plan.sprints.backlog || []).forEach(function (a) { moving[a.ref.kind + ':' + a.ref.id] = true; });
      function sprintOf(e) {
        if (!moving[e.kind + ':' + e.id] || placed[e.key]) return e.record.sprint;
        return e.prev && e.prev.sprint != null ? e.prev.sprint : null;
      }
      plan.epics.concat(plan.features, plan.stories).forEach(function (e) {
        if (!e.key || !e.record || !e.sentFields) return;
        var sf = e.sentFields;
        result.sent[e.key] = { owner: e.record.owner, f: fieldHashes(sf), labels: (sf.labels || []).slice(),
          type: sf.issuetype ? sf.issuetype.name : null, sprint: sprintOf(e) };
      });
      plan.updates.forEach(function (u) {
        var took = sentOk[u.key];
        if (!took || !u.record) return;
        var rec = { owner: u.record.owner, f: shallow((u.prev && u.prev.f) || {}), labels: took.labels,
          keep: u.record.keep || (u.prev && u.prev.keep) || undefined,
          // fields held as a baseline, until Headway writes a value to them
          held: (u.record.held || (u.prev && u.prev.held) || []).filter(function (k) { return !(k in took.fields) || took.fields[k] === null; }),
          type: retypeFailed[u.key] ? ((u.prev && u.prev.type) || null) : u.record.type, sprint: sprintOf(u) };
        // fields Jira already had as Headway wants them
        Object.keys(u.caughtF || {}).forEach(function (k) { if (u.caughtF[k]) rec.f[k] = u.caughtF[k]; });
        // fields whose hash did not move are in the old record already
        Object.keys(took.fields).forEach(function (k) { rec.f[k] = JR.hash(JSON.stringify(took.fields[k])); });
        // a parent held back (its feature's move to Epic failed) or refused
        // by Jira: an older parent hash (from sub-task days) must not stand
        // in for it, so the next sync sends it
        if (u.parentHeld) delete rec.f.parent;
        if (!rec.held.length) delete rec.held;
        if (!rec.keep) delete rec.keep;
        result.sent[u.key] = rec;
      });
    }
  };

  // write the sync result + pulls into a Headway state (used inside commit)
  JR.applyToState = function (s, plan, result, info) {
    Object.keys(result.epicKeys).forEach(function (e) { s.epicJira[e] = result.epicKeys[e]; });
    s.items.forEach(function (it) {
      if (result.itemKeys[it.id]) it.jiraKey = result.itemKeys[it.id];
      it.stories.forEach(function (st) { if (result.storyKeys[st.id]) st.jiraKey = result.storyKeys[st.id]; });
    });
    plan.pulls.forEach(function (pl) {
      var it = RM.itemById(s, pl.itemId || pl.id);
      if (!it) return;
      if (pl.kind === 'feature') it.done = pl.done;
      else it.stories.forEach(function (st) { if (st.id === pl.id) st.done = pl.done; });
    });
    // mapped fields Jira refused, per issue type: they stay in the
    // description until the mapping is chosen again in Setup
    var rf = result.refused || {};
    if (Object.keys(rf).length) {
      s.meta.jira = s.meta.jira || {};
      var had = s.meta.jira.fieldRefused || {};
      Object.keys(rf).forEach(function (f) {
        var l = (had[f] || []).slice();
        rf[f].forEach(function (t) { if (l.indexOf(t) === -1) l.push(t); });
        had[f] = l;
      });
      s.meta.jira.fieldRefused = had;
    }
    // what Headway last sent, per Jira key (spec §5); never part of the fingerprint
    var sent = result.sent || {};
    if (Object.keys(sent).length) {
      s.meta.jira = s.meta.jira || {};
      var rec = s.meta.jira.sent || {};
      Object.keys(sent).forEach(function (k) { rec[k] = sent[k]; });
      s.meta.jira.sent = rec;
    }
    if (info) {
      s.meta.jira = s.meta.jira || {};
      // remember who matched whom, so the next sync skips the lookups
      var acc = s.meta.jira.accounts || {}, names = s.meta.jira.accountNames || {};
      Object.keys(info.accounts || {}).forEach(function (l) {
        if (!info.accounts[l]) return;
        acc[l] = info.accounts[l];
        if (info.accountNames && info.accountNames[l]) names[l] = info.accountNames[l];
      });
      s.meta.jira.accounts = acc;
      s.meta.jira.accountNames = names;
    }
    // the statuses discovery read (a missing issue drops its pill)
    if (info && info.remote) JR.writeStatuses(s, remoteStatuses(info.remote));
  };

  // ------------------------------------------------------------ status
  // FNV-1a as 8 hex digits: short enough to store per field (meta.jira.sent)
  JR.hash = function (str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8);
  };
  // what a sync would look at, compacted — equal fingerprints mean nothing
  // sync-relevant changed since the last run. ws (cfg.workstreams) limits it
  // to the items a filtered sync covers; without it every item counts.
  JR.fingerprint = function (state, ws) {
    var scope = { workstreams: ws };
    var parts = [];
    // deps are stored by item id; hash their numbers (the display form, and
    // what v1.0.13 stored) so fingerprints recorded before the move to ids
    // still match — a legacy numeric dep hashes as itself
    function depNums(it) {
      return (it.deps || []).map(function (d) {
        var dep = RM.itemById(state, d);
        return dep ? dep.num : d;
      }).join(',');
    }
    (state.items || []).forEach(function (it) {
      if (it.milestone || !JR.inScope(state, scope, it)) return;
      parts.push([it.num, it.jiraKey || '', it.feature, it.description || '', it.epic || '', it.workstream || '',
        it.size || '', it.priority || '', it.deadline || '', it.startDay, it.durDays, it.done ? 1 : 0, it.phaseId,
        depNums(it), (it.assignees || []).join(','), it.enables || '', it.outOfScope || '',
        it.extDeps || '', it.notes || '', it.type || '',
        (it.stories || []).map(function (st) {
          return [st.jiraKey || '', st.title, st.done ? 1 : 0, st.priority || '', st.deadline || '', st.startDay, st.durDays,
            (st.assignees || []).join(','), st.description || '', st.ac || '', st.type || ''].join('');
        }).join('')].join(''));
    });
    var ej = state.epicJira || {};
    parts.push(Object.keys(ej).sort().map(function (k) { return k + '=' + ej[k]; }).join(','));
    // the Jira type each Headway type maps to: a changed mapping retypes
    parts.push(((state.meta && state.meta.itemTypes) || []).map(function (t) { return t.key + '=' + (t.jira || ''); }).join(','));
    // the description format pushed to Jira: bumping it resyncs every
    // document once (adf1: rich text as formatted ADF, spec §4)
    parts.push('adf1');
    // fields that can map to Jira fields of their own (fm1): scope-column
    // values, feature AC, sizes, the columns' names, the size scales, the
    // field map and the fields Jira refused. The token resyncs every
    // document once, so text moves to its matched field after the upgrade.
    function sorted(o) {
      return o && typeof o === 'object' ? Object.keys(o).sort().map(function (k) { return k + '=' + o[k]; }).join('|') : '';
    }
    var m = state.meta || {}, j = m.jira || {};
    parts.push('fm1');
    (state.items || []).forEach(function (it) {
      if (it.milestone || !JR.inScope(state, scope, it)) return;
      parts.push([it.num, it.ac || '', sorted(it.custom), (it.stories || []).map(function (st) {
        return [st.size || '', sorted(st.custom)].join('');
      }).join('')].join(''));
    });
    parts.push((m.scopeCols || []).map(function (c) { return c.key + ':' + (c.label || '') + ':' + (c.scope || ''); }).join(','));
    parts.push([m.sizeScheme || '', (m.sizeOrder || []).join(','), m.storySizeScheme || '', (m.storySizeOrder || []).join(',')].join(';'));
    parts.push(sorted(j.fieldMap));
    parts.push(Object.keys(j.fieldRefused || {}).sort().map(function (k) { return k + '=' + (j.fieldRefused[k] || []).join(','); }).join('|'));
    var str = parts.join('\n');
    return JR.hash(str) + ':' + str.length;
  };
  // what meta.jira.lastCounts keeps of a finished sync (the "Last sync…" line)
  JR.lastCountsOf = function (plan, result) {
    return { created: result.created, updated: result.updated, retyped: result.retyped || 0, linked: result.linked,
      sprints: result.sprintAssigned, backlog: result.backlogged || 0, done: result.transitioned, pulled: plan.pulls.length };
  };
  JR.job = null;        // the running background sync: { progress, title }
  JR.lastResult = null; // { plan, result, at } of the last finished sync (this session)
  // { kind: 'off' | 'busy' | 'never' | 'dirty' | 'clean' | 'error', label, linked, total, lastSync, last }
  JR.status = function (state) {
    var j = (state && state.meta && state.meta.jira) || {};
    var items = ((state && state.items) || []).filter(function (it) { return !it.milestone; });
    var linked = items.filter(function (it) { return !!it.jiraKey; }).length;
    var cfg = JR.cfgFor(state);
    var out = { linked: linked, total: items.length, lastSync: j.lastSync || null, project: j.project || '', last: '', ws: cfg.workstreams };
    var lc2 = j.lastCounts;
    if (lc2) {
      var bits = [];
      if (lc2.created) bits.push(lc2.created + ' created');
      if (lc2.updated) bits.push(lc2.updated + ' updated');
      if (lc2.retyped) bits.push(lc2.retyped + ' issue type' + (lc2.retyped === 1 ? '' : 's') + ' changed');
      if (lc2.linked) bits.push(lc2.linked + ' linked');
      if (lc2.sprints) bits.push(lc2.sprints + ' placed in sprints');
      if (lc2.backlog) bits.push(lc2.backlog + ' moved to the backlog');
      if (lc2.done) bits.push(lc2.done + ' marked done in Jira');
      if (lc2.pulled) bits.push(lc2.pulled + ' done flag' + (lc2.pulled === 1 ? '' : 's') + ' read back');
      out.last = bits.length ? bits.join(', ') : 'nothing changed';
    }
    if (JR.job) { out.kind = 'busy'; out.label = 'Syncing… ' + (JR.job.progress || ''); return out; }
    if (!JR.hasCreds() || !j.project) { out.kind = 'off'; out.label = 'Jira sync not set up'; return out; }
    var problem = JR.loginProblem(state);
    if (problem) { out.kind = 'error'; out.label = 'Jira login needs attention'; out.problem = problem; out.bindHost = JR.bindHost(state); return out; }
    if (!j.lastSync) { out.kind = 'never'; out.label = 'Not synced yet'; return out; }
    out.auto = j.auto !== false;
    if (j.lastErrors) { out.kind = 'error'; out.label = 'Last sync had ' + j.lastErrors + ' problem' + (j.lastErrors === 1 ? '' : 's'); return out; }
    var sh = JR.syncedHash(state, cfg);
    if (sh && JR.fingerprint(state, cfg.workstreams) === sh) {
      // auto-sync held type changes back: only a manual sync applies them
      if (JR.typesWaiting(state, cfg)) { out.kind = 'dirty'; out.label = 'Issue type changes waiting — sync to apply'; return out; }
      out.kind = 'clean'; out.label = 'In sync with ' + j.project; return out;
    }
    out.kind = 'dirty'; out.label = 'Changes since the last sync';
    return out;
  };
  function ago(iso) {
    var t = Date.parse(iso);
    if (!t) return '';
    var m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    var h = Math.round(m / 60);
    if (h < 48) return h + ' h ago';
    return Math.round(h / 24) + ' days ago';
  }

  // ------------------------------------------------------------ read (the assistant's read_jira tool)
  // Read-only: searches and issue reads, never a write. Self-contained so the
  // sync code above stays untouched.
  var ADF_LISTS = { bulletList: 1, orderedList: 1, taskList: 1 };
  var ADF_INLINE = { text: 1, hardBreak: 1, mention: 1, emoji: 1, status: 1, date: 1, inlineCard: 1 };
  JR.ADF_MAX_DEPTH = 50; // deeper than this, the rest is emitted as flat text
  function adfIsInline(n) { return !!(n && ADF_INLINE[n.type]); }
  // a node's children, holes (null / undefined) dropped
  function adfKids(n) { return n && Array.isArray(n.content) ? n.content.filter(function (c) { return c != null; }) : []; }
  // every text in a subtree, space-joined, without recursion (a runaway tail)
  function adfFlat(n) {
    var out = [], stack = [n];
    while (stack.length) {
      var x = stack.pop();
      if (!x || typeof x !== 'object') continue;
      if (typeof x.text === 'string' && x.text) out.push(x.text);
      else if (x.attrs && typeof x.attrs.text === 'string' && x.attrs.text) out.push(x.attrs.text);
      var k = adfKids(x);
      for (var i = k.length - 1; i >= 0; i--) stack.push(k[i]);
    }
    return out.join(' ');
  }
  function adfInline(nodes, lv) {
    return (nodes || []).map(function (n) {
      if (!n) return '';
      var a = n.attrs || {};
      if (n.type === 'text') {
        var s = n.text || '', href = null;
        (n.marks || []).forEach(function (m) {
          if (!m) return;
          if (m.type === 'code') s = '`' + s + '`';
          else if (m.type === 'strong') s = '**' + s + '**';
          else if (m.type === 'em') s = '*' + s + '*';
          else if (m.type === 'strike') s = '~~' + s + '~~';
          else if (m.type === 'link' && m.attrs && m.attrs.href) href = m.attrs.href;
        });
        if (href && href !== n.text) s += ' (' + href + ')';
        return s;
      }
      if (n.type === 'hardBreak') return '\n';
      if (n.type === 'mention') { var nm = String(a.text || a.id || ''); return nm.charAt(0) === '@' ? nm : '@' + nm; }
      if (n.type === 'emoji') return a.text || a.shortName || '';
      if (n.type === 'status') return '[' + (a.text || '') + ']';
      if (n.type === 'date') { var dt = new Date(+a.timestamp); return a.timestamp && !isNaN(dt.getTime()) ? dt.toISOString().slice(0, 10) : ''; }
      if (n.type === 'inlineCard') return a.url || '';
      if (lv > JR.ADF_MAX_DEPTH) return adfFlat(n);
      return adfInline(adfKids(n), lv + 1);
    }).join('');
  }
  function adfList(n, depth, lv) {
    if (lv > JR.ADF_MAX_DEPTH) return [new Array(depth + 1).join('  ') + adfFlat(n)];
    var lines = [], pad = new Array(depth + 1).join('  '), num = +((n.attrs || {}).order) || 1;
    adfKids(n).forEach(function (item) {
      if (ADF_LISTS[item.type]) { lines = lines.concat(adfList(item, depth + 1, lv + 1)); return; }
      var marker = n.type === 'orderedList' ? (num++) + '. ' : n.type === 'taskList' ? ((item.attrs && item.attrs.state) === 'DONE' ? '☑ ' : '☐ ') : '- ';
      var kids = adfKids(item);
      if (kids.some(adfIsInline)) kids = [{ type: 'paragraph', content: kids }]; // a taskItem holds inline nodes
      var first = true;
      kids.forEach(function (c) {
        if (ADF_LISTS[c.type]) { lines = lines.concat(adfList(c, depth + 1, lv + 1)); return; }
        lines.push(pad + (first ? marker : '  ') + adfBlock(c, lv + 1).split('\n').join('\n' + pad + '  '));
        first = false;
      });
      if (first) lines.push(pad + marker.replace(/\s+$/, ''));
    });
    return lines;
  }
  function adfTable(n, lv) {
    var rows = [];
    adfKids(n).forEach(function (r) {
      var rc = adfKids(r);
      var cells = rc.map(function (c) { return adfBlocks(adfKids(c), lv + 1).join(' ').replace(/\n/g, ' ').replace(/\|/g, '\\|'); });
      rows.push('| ' + cells.join(' | ') + ' |');
      var head = rc.length && rc.every(function (c) { return c.type === 'tableHeader'; });
      if (rows.length === 1 && head) rows.push('|' + cells.map(function () { return ' --- '; }).join('|') + '|');
    });
    return rows.join('\n');
  }
  function adfBlock(n, lv) {
    if (!n) return '';
    lv = lv || 0;
    if (lv > JR.ADF_MAX_DEPTH) return adfFlat(n);
    var a = n.attrs || {};
    if (n.type === 'paragraph') return adfInline(adfKids(n), lv + 1);
    if (n.type === 'heading') return new Array(Math.min(6, Math.max(1, +a.level || 1)) + 1).join('#') + ' ' + adfInline(adfKids(n), lv + 1);
    if (ADF_LISTS[n.type]) return adfList(n, 0, lv + 1).join('\n');
    if (n.type === 'codeBlock') return '```' + (a.language || '') + '\n' + adfInline(adfKids(n), lv + 1) + '\n```';
    if (n.type === 'blockquote') return adfBlocks(adfKids(n), lv + 1).join('\n\n').split('\n').map(function (l) { return l ? '> ' + l : '>'; }).join('\n');
    if (n.type === 'rule') return '---';
    if (n.type === 'table') return adfTable(n, lv + 1);
    if (n.type === 'mediaSingle' || n.type === 'mediaGroup' || n.type === 'media') return '[attachment]';
    if (n.type === 'blockCard' || n.type === 'embedCard') return a.url || '';
    if (adfIsInline(n)) return adfInline([n], lv + 1);
    var kids = adfKids(n);
    var body = kids.some(adfIsInline) ? adfInline(kids, lv + 1) : adfBlocks(kids, lv + 1).join('\n\n');
    // expand / nestedExpand: keep the title as a bold line
    if ((n.type === 'expand' || n.type === 'nestedExpand') && a.title) return '**' + a.title + '**' + (body ? '\n\n' + body : '');
    return body;
  }
  function adfBlocks(nodes, lv) {
    return (nodes || []).map(function (n) { return adfBlock(n, lv); }).filter(function (s) { return s !== ''; });
  }
  // Atlassian Document Format -> plain text with light markdown: headings,
  // lists (task items ☐ / ☑), code, links "text (url)", mentions "@name",
  // tables as pipe rows, expand titles in bold. A v2 string passes through.
  // Null children are skipped; past JR.ADF_MAX_DEPTH levels the rest is flat text.
  JR.adfToText = function (adf) {
    if (adf == null) return '';
    if (typeof adf === 'string') return adf;
    if (adf.type === 'doc') return adfBlocks(adfKids(adf), 0).join('\n\n');
    return adfBlock(adf, 0);
  };

  JR.READ_FIELDS = ['summary', 'issuetype', 'status', 'priority', 'assignee', 'reporter', 'created', 'updated', 'duedate',
    'labels', 'parent', 'issuelinks', 'subtasks', 'description'];
  JR.READ_DESC_MAX = 4000;
  JR.READ_COMMENT_MAX = 1000;
  JR.readFieldCache = {}; // site -> { sprint, points }: field ids found once per session
  function readFieldIds(client, site) {
    if (JR.readFieldCache[site]) return Promise.resolve(JR.readFieldCache[site]);
    return client.get('/rest/api/3/field').then(function (fields) {
      var out = { sprint: null, points: null };
      (Array.isArray(fields) ? fields : []).forEach(function (f) {
        var custom = (f && f.schema && f.schema.custom) || '';
        if (!out.sprint && /:gh-sprint$/.test(custom)) out.sprint = f.id;
        if (!out.points && /^(story points?|story point estimate)$/i.test(String((f && f.name) || '').trim())) out.points = f.id;
      });
      JR.readFieldCache[site] = out;
      return out;
    }, function () { return { sprint: null, points: null }; }); // optional extras: never fatal
  }
  function clipText(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '\n… [truncated: ' + (s.length - n) + ' more characters]' : s;
  }
  function plainValue(v) {
    if (v == null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(plainValue);
    if (v.type === 'doc') return JR.adfToText(v);
    var pick = v.displayName || v.name || v.value || v.key;
    return pick != null ? pick : v;
  }
  // an extra field's value, held to the description cap
  function clipValue(v) {
    if (typeof v === 'string') return clipText(v, JR.READ_DESC_MAX);
    var j = v == null ? '' : JSON.stringify(v);
    return j && j.length > JR.READ_DESC_MAX ? clipText(j, JR.READ_DESC_MAX) : v;
  }
  // hold a result to JR.READ_BUDGET characters of JSON: drop comments, then
  // shorten descriptions, then leave issues out (truncated, omitted keys)
  JR.READ_BUDGET = 100 * 1024;
  JR.READ_SHORT_DESC = 500;
  JR.READ_LIST_MAX = 10; // links / subtasks kept per issue when trimming
  function fitBudget(out, list) {
    function over() { return JSON.stringify(out).length > JR.READ_BUDGET; }
    if (!over()) return out;
    var did = [];
    // one step: apply fn to every issue while still over; name it only when it changed something
    function step(label, fn) {
      if (!over()) return;
      var changed = false;
      list.forEach(function (i) { if (fn(i)) changed = true; });
      if (changed) did.push(label);
    }
    step('dropped comments (read single issues for them)', function (i) {
      if (!i.comments) return false;
      delete i.comments; delete i.commentCount;
      return true;
    });
    step('shortened descriptions to ' + JR.READ_SHORT_DESC + ' characters', function (i) {
      if (!i.description || i.description.length <= JR.READ_SHORT_DESC) return false;
      i.description = clipText(i.description, JR.READ_SHORT_DESC);
      return true;
    });
    step('dropped the extra fields', function (i) {
      if (!i.fields) return false;
      delete i.fields;
      return true;
    });
    step('trimmed links and subtasks to ' + JR.READ_LIST_MAX + ' each (linkCount / subtaskCount give the totals)', function (i) {
      var ch = false;
      if (i.links && i.links.length > JR.READ_LIST_MAX) { i.linkCount = i.links.length; i.links = i.links.slice(0, JR.READ_LIST_MAX); ch = true; }
      if (i.subtasks && i.subtasks.length > JR.READ_LIST_MAX) { i.subtaskCount = i.subtasks.length; i.subtasks = i.subtasks.slice(0, JR.READ_LIST_MAX); ch = true; }
      return ch;
    });
    if (over() && out.issues && out.issues.length > 1) {
      var omitted = [];
      while (out.issues.length > 1 && over()) omitted.unshift(out.issues.pop().key);
      out.truncated = true;
      out.omitted = omitted;
      did.push('left out ' + omitted.length + ' issue(s), listed in omitted — narrow the JQL, ask for fewer (maxResults), or read the omitted keys with keys');
    }
    if (did.length) out.note = 'Result too large for one reply: ' + did.join('; ') + '.';
    if (over()) out.truncated = true;
    return out;
  }
  function sprintNames(v) {
    return (Array.isArray(v) ? v : [v]).map(function (s) {
      if (s && typeof s === 'object') return (s.name || '') + (s.state ? ' (' + String(s.state).toLowerCase() + ')' : '');
      var m = /name=([^,\]]*)/.exec(String(s || '')), st = /state=([^,\]]*)/.exec(String(s || ''));
      return m ? m[1] + (st ? ' (' + st[1].toLowerCase() + ')' : '') : '';
    }).filter(Boolean).join(', ');
  }
  function briefIssue(x) {
    var f = (x && x.fields) || {};
    var o = { key: x && x.key, summary: f.summary || '' };
    if (f.status && f.status.name) o.status = f.status.name;
    return o;
  }
  // one issue as the compact object the model reads; ids = { sprint, points },
  // ctx = { site, links: { KEY: '#num title' }, extra: [field ids], comments: false to drop them }
  JR.compactIssue = function (iss, ids, ctx) {
    ids = ids || {}; ctx = ctx || {};
    var f = (iss && iss.fields) || {}, out = { key: iss && iss.key };
    function put(k, v) { if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) out[k] = v; }
    put('summary', f.summary);
    put('type', f.issuetype && f.issuetype.name);
    if (f.status) {
      put('status', f.status.name);
      put('statusCategory', f.status.statusCategory && (f.status.statusCategory.name || f.status.statusCategory.key));
    }
    put('priority', f.priority && f.priority.name);
    put('assignee', f.assignee && f.assignee.displayName);
    put('reporter', f.reporter && f.reporter.displayName);
    put('created', f.created);
    put('updated', f.updated);
    put('duedate', f.duedate);
    put('labels', f.labels);
    if (f.parent) {
      var pf = f.parent.fields || {}, pt = pf.issuetype || {};
      put('parent', { key: f.parent.key, summary: pf.summary || '', type: pt.name || '' });
      if (/^epic$/i.test(pt.name || '') || pt.hierarchyLevel === 1) put('epic', f.parent.key);
    }
    if (ids.sprint && f[ids.sprint]) put('sprint', sprintNames(f[ids.sprint]));
    if (ids.points && f[ids.points] != null) put('storyPoints', f[ids.points]);
    put('links', (f.issuelinks || []).map(function (l) {
      var t = l.type || {}, out2 = l.outwardIssue, dir = 'outward';
      if (!out2) { out2 = l.inwardIssue; dir = 'inward'; }
      var o = briefIssue(out2);
      return { type: t.name || '', direction: dir, relation: (dir === 'outward' ? t.outward : t.inward) || '', key: o.key, summary: o.summary, status: o.status || '' };
    }));
    put('subtasks', (f.subtasks || []).map(briefIssue));
    put('description', clipText(JR.adfToText(f.description), JR.READ_DESC_MAX));
    if (ctx.comments !== false && f.comment) {
      var list = f.comment.comments || [];
      put('comments', list.slice(-5).map(function (c) {
        return { author: (c.author && c.author.displayName) || '', created: c.created || '', text: clipText(JR.adfToText(c.body), JR.READ_COMMENT_MAX) };
      }));
      var total = f.comment.total != null ? f.comment.total : list.length;
      if (total > 5) out.commentCount = total;
    }
    var extra = {};
    (ctx.extra || []).forEach(function (id) { if (f[id] !== undefined) extra[id] = clipValue(plainValue(f[id])); });
    if (Object.keys(extra).length) out.fields = extra;
    if (ctx.site && out.key) out.url = JR.siteUrl(ctx.site) + '/browse/' + out.key;
    if (ctx.links && out.key && ctx.links[out.key]) out.headway = ctx.links[out.key];
    return out;
  };
  // the read_jira tool's work: args = { jql | keys | issue, fields, maxResults,
  // comments, nextPageToken }; ctx = { site, links }. Bad arguments reject;
  // anything Jira (or the transport) says comes back as { error }.
  JR.readJira = function (client, args, ctx) {
    args = args || {}; ctx = ctx || {};
    var modes = ['jql', 'keys', 'issue'].filter(function (k) {
      var v = args[k];
      return v != null && v !== '' && !(Array.isArray(v) && !v.length);
    });
    if (modes.length !== 1) return Promise.reject(new Error('give exactly one of jql, keys or issue'));
    var mode = modes[0], keys = null;
    if (mode === 'issue') keys = [args.issue];
    if (mode === 'keys') {
      if (!Array.isArray(args.keys)) return Promise.reject(new Error('keys must be an array of issue keys'));
      if (args.keys.length > 20) return Promise.reject(new Error('at most 20 keys per call (use jql "key in (…)" for more)'));
      keys = args.keys;
    }
    if (keys) {
      keys = keys.map(function (k) { return String(k).trim().toUpperCase(); });
      var bad = keys.filter(function (k) { return !/^[A-Z][A-Z0-9_]*-\d+$/.test(k); });
      if (bad.length) return Promise.reject(new Error('not an issue key: ' + bad.join(', ')));
    }
    var comments = args.comments != null ? !!args.comments : mode !== 'jql';
    var extra = Array.isArray(args.fields) ? args.fields.map(String).filter(Boolean) : [];
    if (extra.length > 20) return Promise.reject(new Error('at most 20 extra fields per call'));
    var max = Math.max(1, Math.min(50, Math.round(+args.maxResults) || 25));
    return readFieldIds(client, ctx.site || '').then(function (ids) {
      var fields = [];
      JR.READ_FIELDS.concat(comments ? ['comment'] : [], [ids.sprint, ids.points].filter(Boolean), extra).forEach(function (x) {
        if (fields.indexOf(x) === -1) fields.push(x);
      });
      var cctx = { site: ctx.site, links: ctx.links || {}, extra: extra, comments: comments };
      function compact(iss) { return JR.compactIssue(iss, ids, cctx); }
      if (mode === 'jql') {
        var body = { jql: String(args.jql), fields: fields, maxResults: max };
        if (args.nextPageToken) body.nextPageToken = String(args.nextPageToken);
        return client.post('/rest/api/3/search/jql', body).then(function (res) {
          var issues = (res && res.issues) || [];
          var out = { jql: body.jql, count: issues.length, isLast: !(res && res.nextPageToken) && !(res && res.isLast === false) };
          if (res && res.total != null) out.total = res.total;
          if (res && res.nextPageToken) out.nextPageToken = res.nextPageToken;
          out.issues = issues.map(compact);
          return fitBudget(out, out.issues);
        });
      }
      // one GET per key (4 in flight, results in the asked order); a missing
      // key is reported, not fatal
      var got = new Array(keys.length), missing = [], i = 0;
      var q = '?fields=' + fields.map(encodeURIComponent).join(',');
      function next() {
        if (i >= keys.length) return Promise.resolve();
        var at = i++, k = keys[at];
        return client.get('/rest/api/3/issue/' + encodeURIComponent(k) + q).then(function (iss) { got[at] = compact(iss); }, function (err) {
          if (err && err.status === 404) missing.push(k); else throw err;
        }).then(next);
      }
      var lanes = [];
      for (var l = 0; l < 4; l++) lanes.push(next());
      return Promise.all(lanes).then(function () {
        var found = got.filter(Boolean);
        if (mode === 'issue') return found.length ? fitBudget(found[0], [found[0]]) : { error: 'Jira has no issue ' + keys[0] + ' (or this login cannot see it)' };
        var out = { issues: found };
        if (missing.length) out.notFound = missing;
        return fitBudget(out, found);
      });
    }).then(null, function (err) {
      var out = { error: errText(err) };
      if (err && err.status) {
        out.status = err.status;
        if (err.status === 401) out.error += ' — the Jira login was refused; check the email and API token in Setup → Jira Integration';
      }
      return out;
    });
  };

  // ------------------------------------------------------------ browser UI
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  JR.loadCreds = function () {
    try { return JSON.parse(root.localStorage.getItem(JR.LOCAL_KEY) || '{}') || {}; } catch (e) { return {}; }
  };
  JR.saveCreds = function (c) {
    try { root.localStorage.setItem(JR.LOCAL_KEY, JSON.stringify(c)); } catch (e) { /* storage blocked */ }
  };
  JR.hasCreds = function () {
    var c = JR.loadCreds();
    return !!(c.email && c.token);
  };
  // the host part of a site, for comparing: no scheme, path, :443, case or
  // trailing dot — and '' when the result is not a plain host name (letters, digits, hyphens,
  // dots, an optional :port): whitespace and backslashes are refused up front,
  // since a browser reads "evil.com\@x.net" as evil.com
  JR.HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/;
  JR.siteHost = function (site) {
    var raw = String(site == null ? '' : site).trim();
    if (!raw || /[\s\\]/.test(raw)) return '';
    var m = /^https?:\/\/([^\/?#]*)/i.exec(JR.siteUrl(raw));
    var h = (m ? m[1] : '').toLowerCase().replace(/^[^@]*@/, '').replace(/:443$/, '').replace(/\.$/, '');
    return JR.HOST_RE.test(h) ? h : '';
  };
  JR.invalidSiteMsg = function (raw) { return 'The project\'s Jira site isn\'t a valid address: ' + JSON.stringify(String(raw)); };
  // The login on this machine, for the site it was saved with. The login
  // goes only to that site: a document naming another site (or a login saved
  // before logins kept their site) gets no email, token or site — and an
  // error saying why — so a shared project cannot send the token elsewhere.
  JR.credsFor = function (state) {
    var c = JR.loadCreds();
    var docSite = (state && state.meta && state.meta.jira && state.meta.jira.site) || '';
    var email = c.email || '', token = c.token || '';
    if (!email || !token) return { site: JR.siteUrl(c.site || docSite), email: email, token: token };
    var none = { site: '', email: '', token: '' };
    if (String(docSite).trim() && !JR.siteHost(docSite)) { none.error = JR.invalidSiteMsg(docSite); return none; }
    var dh = JR.siteHost(docSite), lh = JR.siteHost(c.site);
    var fix = '“' + JR.BIND_LABEL + ' ' + dh + '” (Jira menu, Sync dialog or Setup → Jira)';
    if (!lh) {
      none.error = 'Your Jira login on this machine is not tied to a Jira site yet — ' +
        (dh ? 'choose ' + fix : 'enter the site in Setup → Jira and press Test and use');
      return none;
    }
    if (dh && dh !== lh) {
      none.error = 'This project points at ' + dh + ' but your Jira login is for ' + lh + ' — choose ' + fix + ' to switch it';
      return none;
    }
    return { site: 'https://' + lh, email: email, token: token };
  };
  JR.BIND_LABEL = 'Use my Jira login with';
  // why this machine's login will not be used for this project, or null
  JR.loginProblem = function (state) { return JR.credsFor(state).error || null; };
  // the document's site host, the one the login can be tied to ('' when none)
  JR.bindHost = function (state) {
    return JR.siteHost((state && state.meta && state.meta.jira && state.meta.jira.site) || '');
  };
  // the explicit, one-click confirm: tie this machine's login to the
  // document's host (https). Only ever called from a button the user clicked.
  // expectedHost = the host the clicked button showed: a project whose site
  // changed since then binds nothing (the caller redraws with the new host)
  JR.bindLogin = function (state, expectedHost) {
    var h = JR.bindHost(state);
    if (!h || !expectedHost || h !== expectedHost) { JR.refreshStatus(); return null; }
    var c = JR.loadCreds();
    c.site = 'https://' + h;
    JR.saveCreds(c);
    JR.autoFailedHash = null;
    JR.refreshStatus();
    return c.site;
  };
  // problem texts already toasted this session (auto-sync speaks up once)
  JR.loginToasted = {};
  // an automatic run that would need the login but cannot use it: show it in
  // the topbar, toast once per problem text, and tell the caller to stop
  function noteLoginProblem(state) {
    var j = (state && state.meta && state.meta.jira) || {};
    if (!JR.autoEnabled(state) || !JR.hasCreds() || !j.project) return false;
    var p = JR.loginProblem(state);
    if (!p) return false;
    JR.refreshStatus();
    if (!JR.loginToasted[p]) {
      JR.loginToasted[p] = true;
      var A = app();
      if (A && A.toast) A.toast(p, 'err');
    }
    return true;
  }
  function app() { return root.HeadwayApp; }
  function docCfg() { return cfgOf(app().ai.state(), null); }

  // ---- the per-person workstream filter (never in the document)
  function wsStore() {
    try { return JSON.parse(root.localStorage.getItem(JR.WS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function wsStoreSave(all) {
    try { root.localStorage.setItem(JR.WS_KEY, JSON.stringify(all)); } catch (e) { /* storage blocked */ }
  }
  function curDocKey() {
    var A = app();
    return A && A.ai && A.ai.docKey ? A.ai.docKey() : 'local';
  }
  JR.loadWsFilter = function (docKey) {
    var e = wsStore()[docKey];
    return e && Array.isArray(e.ws) ? e.ws : null;
  };
  // null removes the entry (All workstreams)
  JR.saveWsFilter = function (docKey, list) {
    var all = wsStore();
    if (!Array.isArray(list)) delete all[docKey];
    else all[docKey] = { ws: list, synced: (all[docKey] && all[docKey].synced) || null };
    wsStoreSave(all);
  };
  // the sync settings for the open document: its mapping, this machine's
  // login and this person's (normalised) workstream filter
  JR.cfgFor = function (state) {
    var key = curDocKey();
    var cfg = cfgOf(state, JR.credsFor(state));
    cfg.workstreams = JR.normWsFilter(state, JR.loadWsFilter(key));
    cfg.docKey = key;
    return cfg;
  };
  // the fingerprint the last sync of this scope recorded: the document's
  // for an unfiltered sync, this machine's for a filtered one
  JR.syncedHash = function (state, cfg) {
    if (!cfg || !cfg.workstreams) return (state && state.meta && state.meta.jira && state.meta.jira.syncedHash) || null;
    var e = wsStore()[cfg.docKey || curDocKey()];
    return (e && e.synced) || null;
  };
  // a filtered sync records its fingerprint here; an unfiltered one is
  // recorded by the caller in meta.jira.syncedHash. Only while the saved
  // filter is still the one the sync ran with: a filter changed or cleared
  // mid-sync is left as the person set it. state (optional) normalises the
  // saved list the way cfgFor does.
  JR.markSynced = function (cfg, fp, state) {
    if (!cfg || !cfg.workstreams) return;
    var all = wsStore(), key = cfg.docKey || curDocKey();
    var e = all[key];
    var saved = e && Array.isArray(e.ws) ? (state ? JR.normWsFilter(state, e.ws) : e.ws) : null;
    function same(a, b) { return !!a && !!b && JSON.stringify(a.slice().sort()) === JSON.stringify(b.slice().sort()); }
    if (!same(saved, cfg.workstreams)) return;
    all[key] = { ws: e.ws, synced: fp };
    wsStoreSave(all);
  };
  // record a finished sync of cfg's scope; call inside a commit with its state
  function recordSynced(s, cfg) {
    var fp = JR.fingerprint(s, cfg.workstreams);
    if (cfg.workstreams) JR.markSynced(cfg, fp, s);
    else { s.meta.jira = s.meta.jira || {}; s.meta.jira.syncedHash = fp; }
  }
  JR.recordSynced = recordSynced;
  // the Sync dialog's ticked list; the default workstream only when used or picked
  JR.wsFilterHtml = function (state, list) {
    var dn = RM.defaultWsName(state);
    var all = !Array.isArray(list);
    var opts = JR.wsOptions(state).filter(function (w) {
      return w !== dn || (!all && list.indexOf(w) !== -1) || (state.items || []).some(function (it) { return !it.milestone && JR.wsOf(state, it) === dn; });
    });
    return '<div class="m-sec jr-ws"><label>Workstreams</label><div class="jr-ws-list">' +
      '<label><input type="checkbox" data-jr-ws-all' + (all ? ' checked' : '') + '> All workstreams</label>' +
      opts.map(function (w) {
        return '<label><input type="checkbox" data-jr-ws="' + esc(w) + '"' + (!all && list.indexOf(w) !== -1 ? ' checked' : '') + (all ? ' disabled' : '') + '> ' + esc(w) + '</label>';
      }).join('') + '</div></div>';
  };

  JR.renderStatus = function (btn, state) {
    if (!btn) return;
    var st = JR.status(state);
    btn.className = st.kind;
    if (st.problem) { btn.title = st.label + ': ' + st.problem; return; }
    // a filtered sync names its workstreams: "… (Platform, Data only)"
    btn.title = st.label + (st.ws && st.kind !== 'off' ? ' (' + st.ws.join(', ') + ' only)' : '') +
      (st.lastSync && st.kind !== 'busy' ? ' · synced ' + ago(st.lastSync) + (st.last ? ': ' + st.last : '') : '') +
      (st.auto && st.kind !== 'busy' && st.kind !== 'off' ? ' · auto-sync every 5 min' : '');
  };
  // re-read the button from the live document (progress ticks, job end)
  JR.refreshStatus = function () {
    var btn = root.document && root.document.getElementById('btnJira');
    var A = app();
    if (btn && A && A.ai.hasDoc()) JR.renderStatus(btn, A.ai.state());
  };
  // Runs a plan in the background: the topbar button spins with the
  // progress, a toast reports the outcome, and the keys / done flags land
  // in the document through one commit. Nothing here needs a dialog open.
  // opts: { quiet } — an automatic run only speaks up about problems;
  // { resume } — the caller already opened JR.job (auto-sync discovery);
  // { cfg } — the settings the plan was made with (its workstream scope)
  JR.runSync = function (plan, client, info, opts) {
    var A = app();
    opts = opts || {};
    var cfg = opts.cfg || JR.cfgFor(A.ai.state());
    if (JR.job && !opts.resume) { A.toast('A Jira sync is already running'); return Promise.resolve(null); }
    var title = A.ai.state().meta.title;
    // an automatic run leaves issue types alone; a manual one applies them
    if (opts.quiet) JR.deferRetypes(plan);
    JR.job = { progress: 'Starting…', title: title, startedAt: Date.now(), auto: !!opts.quiet };
    JR.refreshStatus();
    return JR.apply(plan, client, function (msg) { JR.job.progress = msg; JR.refreshStatus(); }).then(function (result) {
      JR.job = null;
      var refusedMapped = Object.keys(result.refused || {});
      if (refusedMapped.length) {
        result.errors.push('Jira refused ' + refusedMapped.map(function (f) {
          var hit = ((info && info.fields) || []).filter(function (x) { return x.id === f; })[0];
          return (hit ? hit.name + ' (' + f + ')' : f) + ' on ' + result.refused[f].join(', ');
        }).join('; ') + ' — the text went into the description instead (Setup → Jira Integration → Field mapping to retry)');
      }
      var otherDropped = result.droppedFields.filter(function (f) { return refusedMapped.indexOf(f) === -1; });
      if (otherDropped.length) {
        result.errors.push('Jira refused ' + otherDropped.map(function (f) {
          return f === (info && info.startField) ? 'Start date (' + f + ')' : f;
        }).join(', ') + ' — add the field to the project’s screens so it can be set');
      }
      JR.lastResult = { plan: plan, result: result, at: new Date().toISOString() };
      // the sync belongs to the document it started on; a project switched
      // mid-sync keeps its own keys untouched
      if (!A.ai.hasDoc() || A.ai.state().meta.title !== title) {
        A.toast('Jira sync finished, but a different project is open — keys were not recorded', 'warn');
        JR.refreshStatus();
        return result;
      }
      A.ai.commit('jira sync', function (s) {
        JR.applyToState(s, plan, result, info);
        s.meta.jira = s.meta.jira || {};
        s.meta.jira.lastSync = new Date().toISOString();
        s.meta.jira.lastErrors = result.errors.length;
        s.meta.jira.lastCounts = JR.lastCountsOf(plan, result);
        JR.noteHeldRetypes(s, plan, cfg, result);
        recordSynced(s, cfg);
      });
      if (!opts.quiet || result.errors.length) {
        A.toast('Jira sync: ' + result.created + ' created, ' + result.updated + ' updated' +
          (result.retyped ? ', ' + result.retyped + ' issue type' + (result.retyped === 1 ? '' : 's') + ' changed' : '') +
          (result.linked ? ', ' + result.linked + ' linked' : '') +
          (result.sprintAssigned ? ', ' + result.sprintAssigned + ' placed in sprints' : '') +
          (result.backlogged ? ', ' + result.backlogged + ' moved to the backlog' : '') +
          (result.transitioned ? ', ' + result.transitioned + ' marked done in Jira' : '') +
          (plan.pulls.length ? ', ' + plan.pulls.length + ' done flag' + (plan.pulls.length === 1 ? '' : 's') + ' read back' : '') +
          (result.errors.length ? ' · ' + result.errors.length + ' problem' + (result.errors.length === 1 ? '' : 's') : ''),
          result.errors.length ? 'warn' : '');
      }
      JR.refreshStatus();
      return JR.refreshAfterSync(client, title).then(function () { return result; });
    }, function (err) {
      JR.job = null;
      if (opts.quiet) JR.autoFailedHash = opts.fingerprint || null;
      if (root.console) console.error('Jira sync failed', err);
      JR.lastResult = { plan: plan, result: null, error: errText(err), at: new Date().toISOString() };
      A.toast('Jira sync failed: ' + errText(err), 'err');
      JR.refreshStatus();
      return null;
    });
  };
  // ---- auto-sync: every AUTO_MS, a document with at least one item already
  // linked to Jira (a sync got that far once) and changed since the last run
  // is synced again without a dialog. A failed automatic run waits for the
  // next change rather than retrying every tick.
  JR.autoTimer = null;
  JR.autoFailedHash = null;
  JR.autoEnabled = function (state) {
    var j = (state && state.meta && state.meta.jira) || {};
    return j.auto !== false;
  };
  // the fingerprint an automatic run should sync to, or null when nothing is due
  // anything in the document already linked to Jira: a feature, story or epic
  JR.linkedOnce = function (state) {
    if (!state) return false;
    var ej = state.epicJira || {};
    if (Object.keys(ej).some(function (k) { return !!ej[k]; })) return true;
    return (state.items || []).some(function (it) {
      return !!it.jiraKey || (it.stories || []).some(function (st) { return !!st.jiraKey; });
    });
  };
  JR.autoDue = function (state) {
    if (!state || JR.job) return null;
    var j = (state.meta && state.meta.jira) || {};
    if (!JR.autoEnabled(state) || !JR.hasCreds() || !j.project) return null;
    if (!j.lastSync && !JR.linkedOnce(state)) return null;
    var cfg = JR.cfgFor(state);
    var fp = JR.fingerprint(state, cfg.workstreams);
    if (fp === JR.syncedHash(state, cfg) || fp === JR.autoFailedHash) return null;
    return fp;
  };
  JR.autoTick = function () {
    var A = app();
    if (!A || !A.ai || !A.ai.hasDoc()) return Promise.resolve(false);
    var state = A.ai.state();
    if (noteLoginProblem(state)) return Promise.resolve(false);
    var fp = JR.autoDue(state);
    if (!fp) return JR.autoStatus().then(function () { return false; });
    var creds = JR.credsFor(state);
    var cfg = JR.cfgFor(state);
    if (!creds.site) return Promise.resolve(false);
    var client = JR.client(creds);
    JR.job = { progress: 'Looking at Jira…', title: state.meta.title, startedAt: Date.now(), auto: true };
    JR.refreshStatus();
    return JR.discover(client, state, cfg, function (msg) { if (JR.job) { JR.job.progress = msg; JR.refreshStatus(); } }).then(function (info) {
      var plan = JR.plan(state, cfg, info);
      // type changes wait for a manual sync, and alone are nothing to do here
      JR.deferRetypes(plan);
      var c = plan.counts;
      if (!c.create && !c.update && !c.pull && !c.link && !c.sprintAssign && !c.sprintBacklog && !c.catchUp && !c.done) {
        // nothing Jira needs — remember this shape so the tick stays quiet
        JR.job = null;
        // the held retypes (or none), the synced mark and the statuses go in
        // one quiet write: no undo step (Ctrl-Z after a mapping edit undoes
        // the edit), held while text is typed or a drag runs (one slot, so
        // one write). The mark is this tick's fingerprint, never the
        // document's at write time: later edits stay due.
        var fresh = remoteStatuses(info.remote);
        var probe = RM.clone(state);
        var heldChanged = JR.noteHeldRetypes(probe, plan, cfg);
        var statusChanged = JR.writeStatuses(probe, fresh);
        if (cfg.workstreams) JR.markSynced(cfg, fp, state);
        var same = A.ai.hasDoc() && A.ai.state().meta.title === state.meta.title;
        if (same && (heldChanged || statusChanged || !cfg.workstreams)) {
          A.ai.commitQuiet('jira sync', function (s) {
            JR.noteHeldRetypes(s, plan, cfg);
            if (!cfg.workstreams) { s.meta.jira = s.meta.jira || {}; s.meta.jira.syncedHash = fp; }
            JR.writeStatuses(s, fresh);
          });
        }
        JR.refreshStatus();
        return true;
      }
      return JR.runSync(plan, client, info, { quiet: true, resume: true, fingerprint: fp, cfg: cfg }).then(function () { return true; });
    }, function (err) {
      JR.job = null;
      JR.autoFailedHash = fp;
      if (root.console) console.error('Jira auto-sync failed', err);
      A.toast('Jira auto-sync failed: ' + errText(err), 'err');
      JR.refreshStatus();
      return false;
    });
  };
  // statuses land in the open document without an undo step, and only when
  // something changed; true when they did
  function storeStatuses(fresh, title, A) {
    A = A || app();
    if (!A.ai.hasDoc()) return false;
    var cur = A.ai.state();
    if (cur.meta.title !== title) return false;
    var was = (cur.jiraStatus && cur.jiraStatus.status) || {};
    if (JSON.stringify(JR.mergeStatuses(cur, fresh)) === JSON.stringify(was)) return false;
    // while text is typed or a drag runs the app holds the write (false:
    // not stored yet) and lands it when the field is left or the drag ends
    return A.ai.commitQuiet('jira status', function (s) { JR.writeStatuses(s, fresh); }) !== false;
  }
  // after a sync committed: discovery read the statuses before anything was
  // applied, so read the linked keys once more (auto-sync on or off). A
  // failure is one console line; the old values stay.
  // A: the app bridge (defaults to window.HeadwayApp)
  JR.refreshAfterSync = function (client, title, A) {
    A = A || app();
    if (!A || !A.ai || !A.ai.hasDoc()) return Promise.resolve(false);
    var state = A.ai.state();
    if (state.meta.title !== title || !JR.linkedKeys(state).length) return Promise.resolve(false);
    return JR.refreshStatuses(client, state).then(function (fresh) {
      return storeStatuses(fresh, title, A);
    }, function (err) {
      if (root.console) console.warn('Jira status refresh failed: ' + errText(err));
      return false;
    });
  };
  // the tick's status-only refresh: auto-sync on, Jira set up, no sync
  // running. A failure is one console line; the old values stay.
  JR.autoStatus = function () {
    var A = app();
    if (!A || !A.ai || !A.ai.hasDoc() || JR.job) return Promise.resolve(false);
    var state = A.ai.state();
    var j = state.meta.jira || {};
    if (!JR.autoEnabled(state) || !JR.hasCreds() || !j.project) return Promise.resolve(false);
    if (noteLoginProblem(state)) return Promise.resolve(false);
    var creds = JR.credsFor(state);
    if (!creds.site || !JR.linkedKeys(state).length) return Promise.resolve(false);
    return JR.refreshStatuses(JR.client(creds), state).then(function (fresh) {
      return storeStatuses(fresh, state.meta.title);
    }, function (err) {
      if (root.console) console.warn('Jira status refresh failed: ' + errText(err));
      return false;
    });
  };
  // arm the timer once per page; the tick itself decides whether to run
  JR.armAuto = function () {
    if (JR.autoTimer || !root.document || typeof root.setInterval !== 'function') return;
    JR.autoTimer = root.setInterval(function () { JR.autoTick(); }, JR.AUTO_MS);
    root.setTimeout(function () { JR.autoTick(); }, 20000); // shortly after the app opens
  };

  function line(n, what) { return n ? '<li><b>' + n + '</b> ' + what + '</li>' : ''; }
  function list(title, rows) {
    if (!rows.length) return '';
    return '<div class="m-sec"><label>' + title + '</label><div class="jr-list">' + rows.map(function (r) { return '<div title="' + esc(r) + '">' + esc(r) + '</div>'; }).join('') + '</div></div>';
  }
  // the last run's outcome, for the status menu
  JR.resultModal = function () {
    var A = app();
    var lr = JR.lastResult;
    if (!lr) return;
    var body;
    if (lr.error) body = '<div class="m-hint">Sync failed: ' + esc(lr.error) + '</div>';
    else {
      var r = lr.result;
      body = '<ul class="jr-plan">' +
        line(r.created, 'issue' + (r.created === 1 ? '' : 's') + ' created') +
        line(r.updated, 'issue' + (r.updated === 1 ? '' : 's') + ' updated') +
        line(r.retyped, 'issue type' + (r.retyped === 1 ? '' : 's') + ' changed') +
        line(r.linked, 'link' + (r.linked === 1 ? '' : 's') + ' added') +
        line(r.sprintsCreated, 'sprint' + (r.sprintsCreated === 1 ? '' : 's') + ' created') +
        line(r.sprintAssigned, 'issue' + (r.sprintAssigned === 1 ? '' : 's') + ' placed in sprints') +
        line(r.backlogged, 'issue' + (r.backlogged === 1 ? '' : 's') + ' moved to the backlog') +
        line(r.transitioned, 'issue' + (r.transitioned === 1 ? '' : 's') + ' marked done in Jira') +
        line(lr.plan.pulls.length, 'Done flag' + (lr.plan.pulls.length === 1 ? '' : 's') + ' read back') +
        '</ul>' + list('Problems', r.errors);
      if (!r.created && !r.updated && !r.retyped && !r.linked && !r.sprintAssigned && !r.backlogged && !r.transitioned && !lr.plan.pulls.length && !r.errors.length) body = '<div class="m-hint">Nothing changed.</div>';
    }
    A.openModal('<div class="modal" style="width:520px">' +
      '<div class="m-head"><h2>Last Jira sync</h2><button class="p-close" data-m="x"><i data-lucide="x"></i></button></div>' +
      '<div class="m-body">' + body + '<div class="m-hint">' + esc(ago(lr.at)) + '</div></div>' +
      '<div class="m-foot"><button data-m="x2" class="primary">Close</button></div></div>', function (host) {
      host.querySelector('[data-m=x]').onclick = A.closeModal;
      host.querySelector('[data-m=x2]').onclick = A.closeModal;
    });
  };
  JR.statusMenu = function (anchor) {
    var A = app();
    if (!A.ai.hasDoc()) { A.toast('Open a project first'); return; }
    var st = JR.status(A.ai.state());
    var detail = st.kind === 'off' || st.kind === 'busy' ? st.label
      : st.label + ' · ' + st.linked + ' of ' + st.total + ' features linked';
    var lastLine = st.lastSync && st.kind !== 'busy' ? 'Last sync ' + ago(st.lastSync) + (st.last ? ': ' + st.last : '') : '';
    A.openDropdown(anchor, [
      { label: esc(detail), disabled: true },
      st.problem ? { label: esc(st.problem), disabled: true } : null,
      st.problem && st.bindHost ? { icon: 'link', label: esc(JR.BIND_LABEL + ' ' + st.bindHost), fn: function () {
        if (JR.bindLogin(A.ai.state(), st.bindHost)) A.toast('Your Jira login is now used with ' + st.bindHost);
        else A.toast('The project’s Jira site changed — open the Jira menu again', 'err');
      } } : null,
      st.ws ? { label: esc('Syncing: ' + st.ws.join(', ')), disabled: true } : null,
      lastLine ? { label: esc(lastLine), disabled: true } : null,
      { sep: true },
      { icon: 'refresh-cw', label: 'Sync now…', disabled: !!JR.job, fn: function () { JR.syncModal(); } },
      { icon: 'timer-reset', label: 'Auto-sync every 5 min', checked: JR.autoEnabled(A.ai.state()), fn: function () {
        var on = !JR.autoEnabled(A.ai.state());
        A.ai.commit('jira settings', function (s) { s.meta.jira = s.meta.jira || {}; s.meta.jira.auto = on; });
        A.toast('Jira auto-sync ' + (on ? 'on' : 'off'));
      } },
      JR.lastResult ? { icon: 'list-checks', label: 'Last sync result…', fn: JR.resultModal } : null,
      { icon: 'settings-2', label: 'Jira settings…', fn: function () { A.openSetup('jira'); } }
    ].filter(Boolean));
  };

  // which site the login is for, and the warning + one-click confirm when the project differs
  function loginSiteHtml(st, c) {
    if (!c.email && !c.token) return '';
    var bound = JR.siteHost(c.site), prob = JR.loginProblem(st), bh = JR.bindHost(st);
    return '<div class="m-hint" id="jrLoginSite">' + (bound ? 'Your login is for ' + esc(bound) + '.' : 'Your login is not tied to a site yet.') + '</div>' +
      (prob ? '<div class="m-hint jr-warn"><i data-lucide="triangle-alert"></i> ' + esc(prob) +
        (bh ? ' <button id="jrBind" data-host="' + esc(bh) + '">' + esc(JR.BIND_LABEL + ' ' + bh) + '</button>' : '') + '</div>' : '');
  }
  // Test connection never sends the login to another host silently: the
  // button names the switch ("Test and use with <host>") when the site field
  // is not the login's host
  function testHost(fieldSite) {
    var fh = JR.siteHost(fieldSite), bh = JR.siteHost(JR.loadCreds().site);
    return fh && fh !== bh ? fh : '';
  }
  function testLabel(fieldSite) {
    var h = testHost(fieldSite);
    return h ? 'Test and use with ' + h : 'Test connection';
  }
  JR.settingsHtml = function () {
    var st = app().ai.state();
    var c = JR.loadCreds();
    var d = docCfg();
    var desktop = !!root.__TAURI__;
    function inp(id, val, ph, type) {
      return '<input id="' + id + '" type="' + (type || 'text') + '" style="width:100%" value="' + esc(val || '') + '" placeholder="' + esc(ph || '') + '" autocomplete="off">';
    }
    function ck(id, on, label) {
      return '<label class="p-check" style="margin-top:7px"><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '> ' + label + '</label>';
    }
    return '<h2>Your login (this machine only)</h2>' +
      '<div class="p-grid2">' +
      '<div class="m-sec"><label>Email</label>' + inp('jrEmail', c.email, 'you@example.com') + '</div>' +
      '<div class="m-sec"><label>API token</label>' + inp('jrToken', c.token, '', 'password') + '</div></div>' +
      '<div class="m-hint">Kept in this app’s local storage on this computer and never written to the roadmap file, so nobody who opens the file sees it. Create a token at id.atlassian.com → Security → API tokens.' +
      (desktop ? '' : ' Jira Cloud blocks browser calls; syncing works from the desktop app.') + '</div>' +
      loginSiteHtml(st, c) +
      '<div class="p-row" style="margin-top:8px"><button id="jrTest" data-host="' + esc(testHost(d.site || c.site)) + '">' + esc(testLabel(d.site || c.site)) + '</button><span id="jrTestOut" class="m-hint" style="margin:0 0 0 10px"></span></div>' +
      '<h2 style="margin-top:22px">Project (shared in the file) <span class="su-pill jr-saved">Saved in this project</span></h2>' +
      '<div class="m-sec"><label>Site</label>' + inp('jrSite', d.site || c.site, 'your-team.atlassian.net') + '</div>' +
      '<div class="p-grid2">' +
      '<div class="m-sec"><label>Project key</label>' + inp('jrProject', d.project, 'e.g. HW') + '</div>' +
      '<div class="m-sec"><label>Start date field id</label>' + inp('jrStartField', d.startField, 'found automatically') + '</div>' +
      '</div>' +
      ck('jrPushEpics', d.pushEpics, 'Create an epic per Headway epic and parent features to it') +
      (JR.featuresAreEpics(st, JR.lastTypes) ? '<div class="m-hint">' + esc(RM.levelLabel(st, 'feature', true)) + ' are Epics in Jira; their ' +
        esc(RM.levelLabel(st, 'story', true).toLowerCase()) + ' are parented to them.</div>' : '') +
      ck('jrPushStories', d.pushStories, 'Sync stories as their own issues under the feature') +
      ck('jrSprints', d.sprints, 'Place issues in the board’s sprints by start date, creating missing sprints') +
      ck('jrAuto', d.auto, 'Sync automatically every 5 minutes once anything is linked to Jira') +
      '<h2 style="margin-top:18px">Issue types</h2>' +
      '<div class="m-hint">Each Headway type becomes this Jira issue type. Types are defined in Setup → Organization; the Jira name can be edited here or there.</div>' +
      '<table class="hol-table jr-types"><thead><tr><th>Headway type</th><th>Jira issue type</th><th>In project</th></tr></thead><tbody>' +
      RM.itemTypes(st).map(function (t) {
        var r = JR.lastTypes && JR.lastTypes.byKey && JR.lastTypes.byKey[t.key];
        var res = !r ? '' : (lc(r.name) === lc(t.jira || t.label) ? '✓' : 'falls back to ' + esc(r.name));
        return '<tr><td><i data-lucide="' + esc(t.icon) + '"></i> ' + esc(t.label) + '</td>' +
          '<td><input data-jrtype="' + esc(t.key) + '" value="' + esc(t.jira || '') + '" placeholder="' + esc(t.label) + '"></td>' +
          '<td class="m-hint">' + res + '</td></tr>';
      }).join('') + '</tbody></table>' +
      '<div class="m-hint">Site, project and issue types travel with the file, so teammates only add their own login. ' +
      'Every synced issue gets a Start date and a Due date from the timeline; milestones are never sent. ' +
      'Types that do not exist in the project fall back to what it has. Jira keys land back on features, stories and epics after a sync; ' +
      'the Done state of linked issues is read back from Jira.</div>' +
      JR.fieldMapHtml(st) +
      '<div class="p-row" style="margin-top:10px"><button id="jrSync" class="primary">Sync with Jira…</button></div>' +
      JR.peopleHtml();
  };
  // Headway fields -> Jira fields: Auto (the field matched by name, else a
  // description section), Description section, or any field Jira has.
  // The list of Jira fields comes from the last sync or Test connection.
  JR.fieldMapHtml = function (st) {
    var cat = JR.lastFields, map = fieldMapOf(st), refused = refusedOf(st);
    function nameOf(id) {
      var hit = (cat || []).filter(function (f) { return f.id === id; })[0];
      return hit ? hit.name : id;
    }
    return '<h2 style="margin-top:18px">Field mapping</h2>' +
      '<div class="m-hint">Each Headway field goes into the Jira field of the same name when the project has one (rich text, text, number, ' +
      'select, date or labels fields) and the issue type’s screen shows it. Without one, the built-in sections stay in the description; ' +
      'your own columns are not sent unless you pick Description section. ' +
      'Changing a row fills that field on the next sync where it’s empty in Jira.' + (cat ? '' : ' Test the connection or sync once to list this site’s fields.') + '</div>' +
      '<table class="hol-table jr-fields"><thead><tr><th>Headway field</th><th>In Jira</th></tr></thead><tbody>' +
      JR.mappableFields(st).map(function (hw) {
        var cur = map[hw.key] || 'auto';
        var auto = cat ? JR.autoCandidates(hw, cat)[0] : null;
        // custom columns were never sent: without a match they still are not
        var none = hw.size || !RM.SCOPE_BUILTIN_LABELS[hw.key] ? 'not sent' : 'description section';
        var autoLabel = 'Auto — ' + (auto ? esc(auto.name) : cat ? none : 'matched at sync');
        var opts = '<option value="auto"' + (cur === 'auto' ? ' selected' : '') + '>' + autoLabel + '</option>' +
          '<option value="desc"' + (cur === 'desc' ? ' selected' : '') + '>' + (hw.size ? 'Not sent' : 'Description section') + '</option>';
        var listed = false;
        (cat || []).forEach(function (f) {
          if (f.id === cur) listed = true;
          opts += '<option value="' + esc(f.id) + '"' + (f.id === cur ? ' selected' : '') + '>' + esc(f.name) + ' (' + esc(f.id) + ')</option>';
        });
        if (cur !== 'auto' && cur !== 'desc' && !listed) opts += '<option value="' + esc(cur) + '" selected>' + esc(cur) + '</option>';
        var ids = JR.rowFieldIds(st, hw, cat);
        var ref = ids.filter(function (id) { return refused[id] && refused[id].length; }).map(function (id) {
          return 'Jira refused ' + esc(nameOf(id)) + ' on ' + esc(refused[id].join(', ')) + ' — kept in the description';
        });
        return '<tr><td>' + esc(hw.label) + '</td><td><select data-jrfield="' + esc(hw.key) + '" aria-label="' + esc('Jira field for ' + hw.label) + '">' + opts + '</select>' +
          (ref.length ? '<div class="m-hint jr-warn">' + ref.join('<br>') + ' <button data-jrfield-retry="' + esc(hw.key) + '">Try again</button></div>' : '') +
          '</td></tr>';
      }).join('') + '</tbody></table>';
  };
  // every Jira field a row could send to: its chosen one and its automatic matches
  JR.rowFieldIds = function (st, hw, cat) {
    var cur = fieldMapOf(st)[hw.key];
    var ids = JR.autoCandidates(hw, cat || []).map(function (f) { return f.id; });
    if (cur && cur !== 'auto' && cur !== 'desc' && ids.indexOf(cur) === -1) ids.push(cur);
    return ids;
  };
  function clearRefused(s, hw, extra) {
    var r = s.meta.jira && s.meta.jira.fieldRefused;
    if (!r) return;
    JR.rowFieldIds(s, hw, JR.lastFields).concat(extra || []).forEach(function (id) { delete r[id]; });
    if (!Object.keys(r).length) delete s.meta.jira.fieldRefused;
  }
  // Headway people -> Jira accounts (the Assignee field). Automatic matches
  // show as such; a search box per person fixes the rest by hand.
  JR.peopleHtml = function () {
    var st = app().ai.state();
    var j = st.meta.jira || {};
    var acc = j.accounts || {}, names = j.accountNames || {};
    var team = (st.team || []).map(function (m) { return RM.memberLabel(m); }).filter(function (l, i, a) { return a.indexOf(l) === i; });
    if (!team.length) return '';
    return '<h2 style="margin-top:22px">People → Jira accounts</h2>' +
      '<div class="m-hint">Each person on the Team becomes the Jira assignee through this mapping. Names are matched automatically during a sync; search here for anyone that did not match.</div>' +
      '<div class="jr-people">' + team.map(function (l) {
        var id = acc[l];
        return '<div class="jr-person" data-jr-person="' + esc(l) + '">' +
          '<span class="jr-pname">' + esc(l) + '</span>' +
          '<span class="jr-pstate' + (id ? ' on' : '') + '">' + (id ? esc(names[l] || id) : 'not matched') + '</span>' +
          '<input class="jr-psearch" placeholder="Search Jira users…" value="" autocomplete="off">' +
          '<button data-jr-find>Find</button>' +
          (id ? '<button data-jr-clear title="Clear">×</button>' : '') +
          '<span class="jr-presults"></span></div>';
      }).join('') + '</div>';
  };
  JR.wireSettings = function (host) {
    function $(sel) { return host.querySelector(sel); }
    // editing the login keeps the site it is for: credsFor sends it nowhere
    // else, and only an explicit button moves it
    function creds() {
      return { email: $('#jrEmail').value.trim(), token: $('#jrToken').value.trim(), site: JR.loadCreds().site || '' };
    }
    // the Test button shows (and data-host holds) the host a click would switch to
    function relabelTest() {
      var b = $('#jrTest'), v = $('#jrSite').value;
      b.textContent = testLabel(v);
      b.setAttribute('data-host', testHost(v));
    }
    $('#jrSite').addEventListener('input', relabelTest);
    var bindBtn = $('#jrBind');
    if (bindBtn) bindBtn.addEventListener('click', function () {
      var A = app();
      var h = bindBtn.getAttribute('data-host');
      var done = JR.bindLogin(A.ai.state(), h);
      if (A.toast) A.toast(done ? 'Your Jira login is now used with ' + h : 'The project’s Jira site changed — check it and try again', done ? undefined : 'err');
      A.openSetup('jira');
    });
    ['#jrEmail', '#jrToken'].forEach(function (sel) {
      $(sel).addEventListener('change', function () { JR.saveCreds(creds()); });
    });
    function mapping() {
      return {
        site: JR.siteUrl($('#jrSite').value),
        project: $('#jrProject').value.trim().toUpperCase(),
        startField: $('#jrStartField').value.trim(),
        pushEpics: $('#jrPushEpics').checked,
        pushStories: $('#jrPushStories').checked,
        sprints: $('#jrSprints').checked,
        auto: $('#jrAuto').checked
      };
    }
    ['#jrSite', '#jrProject', '#jrStartField', '#jrPushEpics', '#jrPushStories', '#jrSprints', '#jrAuto'].forEach(function (sel) {
      $(sel).addEventListener('change', function () {
        var m = mapping();
        app().ai.commit('jira settings', function (s) {
          var cur = s.meta.jira || {};
          Object.keys(m).forEach(function (k) { cur[k] = m[k]; });
          s.meta.jira = cur;
        });
      });
    });
    function hwOf(key) { return JR.mappableFields(app().ai.state()).filter(function (h) { return h.key === key; })[0]; }
    host.addEventListener('change', function (ev) {
      var sel = ev.target.closest && ev.target.closest('[data-jrfield]');
      if (!sel) return;
      var key = sel.getAttribute('data-jrfield'), val = sel.value, hw = hwOf(key);
      if (!hw) return;
      app().ai.commit('jira field mapping', function (s) {
        s.meta.jira = s.meta.jira || {};
        clearRefused(s, hw, [val]);
        var m = s.meta.jira.fieldMap || {};
        if (val === 'auto') delete m[key]; else m[key] = val;
        s.meta.jira.fieldMap = m;
      });
    });
    host.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-jrfield-retry]');
      if (!b) return;
      var hw = hwOf(b.getAttribute('data-jrfield-retry'));
      if (!hw) return;
      app().ai.commit('jira field mapping', function (s) { s.meta.jira = s.meta.jira || {}; clearRefused(s, hw); });
      app().openSetup('jira');
    });
    host.addEventListener('change', function (ev) {
      var inp = ev.target.closest && ev.target.closest('[data-jrtype]');
      if (!inp) return;
      var key = inp.dataset.jrtype, val = inp.value;
      app().ai.commit('jira issue type', function (s) { RM.setItemTypeJira(s, key, val); });
    });
    $('#jrTest').addEventListener('click', function () {
      var out = $('#jrTestOut');
      var c = creds();
      var raw = $('#jrSite').value.trim();
      var fh = JR.siteHost(raw), bh = JR.siteHost(c.site);
      if (raw && !fh) { out.textContent = JR.invalidSiteMsg(raw); return; } // no request to a malformed address
      var target = fh || bh;
      if (!target || !c.email || !c.token) { out.textContent = 'Fill in site, email and token first'; return; }
      if (target !== bh) {
        // only the host the button showed ("Test and use with <host>"): the click is the consent
        if ($('#jrTest').getAttribute('data-host') !== target) { relabelTest(); out.textContent = 'The site changed — check the button and press it again'; return; }
        c.site = 'https://' + target;
      }
      JR.saveCreds(c);
      relabelTest();
      var ls = $('#jrLoginSite');
      if (ls) ls.textContent = 'Your login is for ' + target + '.';
      var full = { site: 'https://' + target, email: c.email, token: c.token };
      out.textContent = 'Connecting…';
      JR.testConnection(full, $('#jrProject').value.trim().toUpperCase()).then(function (r) {
        out.textContent = 'Connected as ' + r.user + (r.project ? ' · project “' + r.project + '”' : '');
        if (r.issueTypes) JR.lastTypes = JR.resolveTypes(r.issueTypes, app().ai.state());
        // the site's fields, for Field mapping (best effort)
        return JR.client(full).get('/rest/api/3/field').then(function (fl) { JR.lastFields = JR.fieldCatalog(fl); }, function () {}).then(function () {
          if (r.issueTypes || JR.lastFields) app().openSetup('jira');
        });
      }, function (err) { out.textContent = 'Failed: ' + errText(err); });
    });
    $('#jrSync').addEventListener('click', function () { JR.syncModal(); });
    // people picker
    host.addEventListener('click', function (e) {
      var row = e.target.closest('[data-jr-person]');
      if (!row) return;
      var label = row.dataset.jrPerson;
      if (e.target.closest('[data-jr-clear]')) {
        app().ai.commit('jira settings', function (s) {
          s.meta.jira = s.meta.jira || {};
          if (s.meta.jira.accounts) delete s.meta.jira.accounts[label];
          if (s.meta.jira.accountNames) delete s.meta.jira.accountNames[label];
        });
        return;
      }
      if (e.target.closest('[data-jr-find]')) {
        var out = row.querySelector('.jr-presults');
        var st = app().ai.state();
        var creds = JR.credsFor(st);
        var project = (st.meta.jira && st.meta.jira.project) || '';
        if (creds.error) { out.textContent = creds.error; return; }
        if (!creds.site || !creds.email || !creds.token || !project) { out.textContent = 'Set the login, site and project key first'; return; }
        var q = row.querySelector('.jr-psearch').value.trim() || label;
        out.textContent = 'Searching…';
        JR.client(creds).get('/rest/api/3/user/assignable/search?project=' + encodeURIComponent(project) + '&query=' + encodeURIComponent(q) + '&maxResults=20')
          .then(function (users) {
            var list = Array.isArray(users) ? users : [];
            if (!list.length) { out.textContent = 'No assignable user matches “' + q + '”'; return; }
            out.innerHTML = '<select data-jr-pick><option value="">Pick…</option>' + list.map(function (u) {
              return '<option value="' + esc(u.accountId) + '" data-name="' + esc(u.displayName || '') + '">' + esc(u.displayName || u.accountId) + (u.emailAddress ? ' · ' + esc(u.emailAddress) : '') + '</option>';
            }).join('') + '</select>';
          }, function (err) { out.textContent = 'Failed: ' + errText(err); });
      }
    });
    host.addEventListener('change', function (e) {
      var sel = e.target.closest('[data-jr-pick]');
      if (!sel || !sel.value) return;
      var row = sel.closest('[data-jr-person]');
      var label = row.dataset.jrPerson, id = sel.value, name = sel.options[sel.selectedIndex].dataset.name || '';
      app().ai.commit('jira settings', function (s) {
        s.meta.jira = s.meta.jira || {};
        s.meta.jira.accounts = s.meta.jira.accounts || {};
        s.meta.jira.accountNames = s.meta.jira.accountNames || {};
        s.meta.jira.accounts[label] = id;
        s.meta.jira.accountNames[label] = name;
      });
    });
  };

  // The Sync dialog: look at Jira, show the plan, hand it to the background
  // job on Apply
  JR.syncModal = function () {
    var A = app();
    if (!A.ai.hasDoc()) { A.toast('Open a project first'); return; }
    var creds = JR.credsFor(A.ai.state());
    var cfg = JR.cfgFor(A.ai.state());
    function shell(body, foot) {
      return '<div class="modal" style="width:540px">' +
        '<div class="m-head"><h2>Sync with Jira</h2><button class="p-close" data-m="x"><i data-lucide="x"></i></button></div>' +
        '<div class="m-body">' + body + '</div>' +
        '<div class="m-foot">' + foot + '</div></div>';
    }
    if (!creds.site || !creds.email || !creds.token || !cfg.project) {
      var bh = creds.error ? JR.bindHost(A.ai.state()) : '';
      A.openModal(shell('<div class="m-hint">' + esc(creds.error || 'Add your Jira login, the site and a project key first.') + '</div>',
        '<button data-m="x2">Close</button><button data-m="setup"' + (bh ? '' : ' class="primary"') + '>Open Jira settings</button>' +
        (bh ? '<button data-m="bind" class="primary">' + esc(JR.BIND_LABEL + ' ' + bh) + '</button>' : '')), function (host) {
        var bb = host.querySelector('[data-m=bind]');
        if (bb) bb.onclick = function () {
          var done = JR.bindLogin(A.ai.state(), bh);
          A.closeModal();
          A.toast(done ? 'Your Jira login is now used with ' + bh : 'The project’s Jira site changed — check it and try again', done ? undefined : 'err');
          JR.syncModal(); // the next step, or the dialog again with the new site
        };
        host.querySelector('[data-m=x]').onclick = A.closeModal;
        host.querySelector('[data-m=x2]').onclick = A.closeModal;
        host.querySelector('[data-m=setup]').onclick = function () { A.closeModal(); A.openSetup('jira'); };
      });
      return;
    }
    if (JR.job) { A.toast('A Jira sync is already running'); return; }
    var client = JR.client(creds);
    var state = A.ai.state();
    var plan = null, info = null;
    A.openModal(shell('<div id="jrWs"></div><div id="jrBody" class="m-hint">Looking at Jira…</div>', '<button data-m="x2">Cancel</button><button data-m="go" class="primary" disabled>Apply</button>'), function (host) {
      var body = host.querySelector('#jrBody');
      var wsHost = host.querySelector('#jrWs');
      var go = host.querySelector('[data-m=go]');
      var cancel = host.querySelector('[data-m=x2]');
      var gen = 0;
      host.querySelector('[data-m=x]').onclick = A.closeModal;
      cancel.onclick = A.closeModal;
      // look at Jira and plan with the current filter; a newer look wins
      function look() {
        var my = ++gen;
        cfg = JR.cfgFor(state);
        plan = null; info = null;
        go.disabled = true;
        wsHost.innerHTML = JR.wsFilterHtml(state, cfg.workstreams);
        body.textContent = 'Looking at Jira…';
        JR.discover(client, state, cfg, function (msg) { if (my === gen) body.textContent = msg; }).then(function (inf) {
          if (my !== gen) return;
          info = inf;
          plan = JR.plan(state, cfg, info);
          showPlan();
        }, function (err) {
          if (my !== gen) return;
          if (root.console) console.error('Jira discovery failed', err);
          body.innerHTML = '<div class="m-hint">Could not reach Jira: ' + esc(errText(err)) + '</div>';
        });
      }
      function showPlan() {
        var c = plan.counts;
        if (!c.create && !c.update && !c.pull && !c.link && !c.sprintAssign && !c.sprintBacklog && !c.catchUp && !c.done && !c.retype) { body.innerHTML = '<div class="m-hint">Nothing to sync.</div>' + list('Notes', plan.notes); return; }
        body.innerHTML = '<ul class="jr-plan">' +
          line(plan.epics.length, esc(RM.levelLabel(state, 'epic', plan.epics.length !== 1).toLowerCase()) + ' to create in ' + esc(cfg.project)) +
          line(plan.features.length, esc(RM.levelLabel(state, 'feature', plan.features.length !== 1).toLowerCase()) + ' to create') +
          line(plan.stories.length, esc(RM.levelLabel(state, 'story', plan.stories.length !== 1).toLowerCase()) + ' to create') +
          line(c.update, 'linked issue' + (c.update === 1 ? '' : 's') + ' to update') +
          line(c.retype, 'issue type' + (c.retype === 1 ? '' : 's') + ' to change') +
          line(c.link, 'dependency link' + (c.link === 1 ? '' : 's') + ' to add') +
          line(c.sprintsCreate, 'sprint' + (c.sprintsCreate === 1 ? '' : 's') + ' to create on ' + esc(plan.sprints ? plan.sprints.boardName : '')) +
          line(c.sprintAssign, 'issue' + (c.sprintAssign === 1 ? '' : 's') + ' to place in sprints') +
          line(c.sprintBacklog, 'issue' + (c.sprintBacklog === 1 ? '' : 's') + ' to move to the backlog') +
          line(c.catchUp, 'record' + (c.catchUp === 1 ? '' : 's') + ' to bring up to date with Jira (nothing sent)') +
          line(c.done, 'issue' + (c.done === 1 ? '' : 's') + ' to mark done in Jira') +
          line(c.pull, 'Done flag' + (c.pull === 1 ? '' : 's') + ' to read back from Jira') +
          '</ul>' +
          '<div class="m-hint">' +
          (cfg.workstreams ? esc('Syncing only: ' + cfg.workstreams.join(', ') + '. ') : '') +
          (info.startField ? 'Start date → ' + esc(info.startFieldName || info.startField) + ', end → Due date; epics span their features. ' : 'Only Due dates (no Start date field). ') +
          (plan.people.total ? (plan.people.total - plan.people.unresolved.length) + ' of ' + plan.people.total + ' people matched to Jira accounts. ' : '') +
          (plan.milestones.length ? plan.milestones.length + ' milestone' + (plan.milestones.length === 1 ? '' : 's') + ' skipped. ' : '') +
          'Apply runs in the background; the sync button in the toolbar shows progress and the result.</div>' +
          list('People not found in Jira (left unassigned)', plan.people.unresolved) +
          list('Notes', plan.notes) +
          list('Issue types to change', plan.retypes.map(function (r) { return r.key + ' ' + r.title + ': ' + r.from + ' → ' + r.to; })) +
          list('Done state from Jira', plan.pulls.map(function (p) { return p.key + ' ' + p.title + ' → ' + (p.done ? 'done' : 'not done') + ' (' + p.status + ')'; })) +
          list('Keys not found in Jira (left alone)', plan.missing.map(function (m) { return m.key + ' ' + m.title; })) +
          list('Milestones already in Jira (never updated — delete them there if unwanted)', plan.milestones.filter(function (m) { return m.key; }).map(function (m) { return m.key + ' ' + m.title; }));
        go.disabled = false;
      }
      // the ticked list: unticking All frees the boxes; the picked boxes are
      // the filter (none picked = All); every saved change plans again
      wsHost.addEventListener('change', function (e) {
        var key = cfg.docKey;
        if (e.target.matches('[data-jr-ws-all]')) {
          if (!e.target.checked) {
            Array.prototype.forEach.call(wsHost.querySelectorAll('[data-jr-ws]'), function (b) { b.disabled = false; });
            return;
          }
          if (!cfg.workstreams) { wsHost.innerHTML = JR.wsFilterHtml(state, null); return; }
          JR.saveWsFilter(key, null);
        } else if (e.target.matches('[data-jr-ws]')) {
          var picked = Array.prototype.filter.call(wsHost.querySelectorAll('[data-jr-ws]'), function (b) { return b.checked; })
            .map(function (b) { return b.getAttribute('data-jr-ws'); });
          JR.saveWsFilter(key, picked.length ? picked : null);
        } else return;
        JR.refreshStatus();
        look();
      });
      look();
      go.onclick = function () {
        if (!plan) return;
        A.closeModal();
        JR.runSync(plan, client, info, { cfg: cfg });
      };
    });
  };

  root.HeadwayJira = JR;
  JR.armAuto();
  if (typeof module !== 'undefined' && module.exports) module.exports = JR;
})(typeof window !== 'undefined' ? window : globalThis);
