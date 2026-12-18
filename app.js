/* Labelling app (static, runs on GitHub Pages). No libraries, no external requests except the
   label store on api.github.com.

   Personal link:  <site>/#b=<bundle>&k=<key>
     bundle  = <round>-<annotator>, e.g. pilot2-A03  -> tasks/<bundle>.bin (AES-256-GCM, gzip JSON)
     key     = base64url 32-byte key; kept in this browser after the first visit
   Every saved article is written at once to the private label store (one JSON file per article:
   <prefix>/<round>/<annotator>/<article_id>.json) and kept in this browser until the upload succeeds. */
'use strict';

(function () {
  const APP_VERSION = '1.0.0';
  const MAGIC = [0x4d, 0x4d, 0x42, 0x31]; // "MMB1"

  const ACTORS = [
    { name: 'Awami League', bn: 'আওয়ামী লীগ', color: '#9ecae1' },
    { name: 'BNP', bn: 'বিএনপি', color: '#a1d99b' },
    { name: 'Jamaat-e-Islami', bn: 'জামায়াতে ইসলামী', color: '#cbc9e2' },
    { name: 'Interim government', bn: 'অন্তর্বর্তীকালীন সরকার', color: '#fdd0a2' },
    { name: 'Students / anti-discrimination movement / NCP', bn: 'বৈষম্যবিরোধী ছাত্র আন্দোলন / এনসিপি', color: '#f4c2e0' },
    { name: 'Armed forces', bn: 'সশস্ত্র বাহিনী', color: '#d9c3b5' },
    { name: 'India', bn: 'ভারত', color: '#b3e6ee' },
  ];
  const STANCES = [
    { v: 'favor', en: 'Favor', bn: 'পক্ষে' },
    { v: 'against', en: 'Against', bn: 'বিপক্ষে' },
    { v: 'neutral', en: 'Neutral', bn: 'নিরপেক্ষ' },
    { v: 'not_mentioned', en: 'Not mentioned', bn: 'উল্লেখ নেই' },
  ];
  const TYPES = ['news', 'opinion', 'editorial', 'interview', 'other'];
  const MAX_SPANS = 3;
  const MAX_SPAN_CHARS = 400;

  // ---------------------------------------------------------------- helpers
  function b64urlToBytes(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }
  function utf8ToB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function b64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  async function decryptBundle(buffer, keyBytes) {
    const u8 = new Uint8Array(buffer);
    for (let i = 0; i < 4; i++) if (u8[i] !== MAGIC[i]) throw new Error('not a task file');
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.slice(4, 16), additionalData: u8.slice(0, 4) },
      key, u8.slice(16));
    const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function nowIso() { return new Date().toISOString(); }

  // ---------------------------------------------------------------- records
  function emptyRecord(task, bundle) {
    const stances = {};
    ACTORS.forEach((a) => { stances[a.name] = null; });
    return {
      schema: 1, app_version: APP_VERSION, round: bundle.round, annotator: bundle.annotator,
      codebook: bundle.codebook || '', article_id: task.id,
      is_political: null, article_type: task.type_guess || null, type_prefill: task.type_guess || null,
      incumbent_check: null, stances, spans: [], confidence: null, notes: '',
      skipped: false, complete: false, seconds: 0, n_saves: 0, first_saved_at: null, saved_at: null,
    };
  }

  /** What is still missing before this record can be saved (empty list = ready). */
  function problems(r) {
    if (r.skipped) return [];
    const p = [];
    if (!r.is_political) p.push('Question 1: is the article political?');
    if (!r.article_type) p.push('Question 2: article type');
    if (r.is_political === 'yes') {
      if (!r.incumbent_check) p.push('Question 3: government check');
      if (r.incumbent_check === 'incorrect' && !String(r.notes || '').trim()) {
        p.push('Notes: say why the government shown is incorrect');
      }
      ACTORS.forEach((a) => {
        const v = r.stances[a.name];
        const nm = S.actorNames ? S.actorNames[a.name] : a.name;
        if (!v) { p.push('Question 4: ' + nm); return; }
        if (v === 'favor' || v === 'against') {
          const n = r.spans.filter((s) => s.actor === a.name).length;
          if (n === 0) p.push('Evidence for ' + nm + ': highlight at least one passage');
          if (n > MAX_SPANS) p.push('Evidence for ' + nm + ': at most ' + MAX_SPANS + ' passages');
        }
      });
      if (!r.confidence) p.push('Question 5: confidence');
    }
    return p;
  }

  /** The record as it is stored: fields that do not apply are cleared. */
  function finalRecord(r) {
    const out = JSON.parse(JSON.stringify(r));
    if (out.skipped || out.is_political === 'no') {
      out.incumbent_check = null;
      out.confidence = null;
      ACTORS.forEach((a) => { out.stances[a.name] = null; });
      out.spans = [];
    } else {
      out.spans = out.spans.filter((s) => ['favor', 'against'].includes(out.stances[s.actor]));
    }
    out.complete = !out.skipped && problems(out).length === 0;
    return out;
  }

  /** Split text into pieces at highlight borders; each piece knows which actors highlight it. */
  function segments(text, spans) {
    const cuts = new Set([0, text.length]);
    spans.forEach((s) => {
      cuts.add(Math.max(0, Math.min(text.length, s.start)));
      cuts.add(Math.max(0, Math.min(text.length, s.end)));
    });
    const pts = Array.from(cuts).sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (b <= a) continue;
      out.push({ start: a, end: b, actors: spans.filter((s) => s.start <= a && s.end >= b).map((s) => s.actor) });
    }
    return out;
  }

  /** Character offsets of a selection range inside a container (whose text is the field's text). */
  function offsetsIn(container, range) {
    const pre = document.createRange();
    pre.selectNodeContents(container);
    pre.setEnd(range.startContainer, range.startOffset);
    let start = pre.toString().length;
    let end = start + range.toString().length;
    const text = container.textContent;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    return { start, end, text: text.slice(start, end) };
  }

  // ---------------------------------------------------------------- local storage
  class Store {
    constructor(ns, storage) { this.ns = 'lbl:' + ns + ':'; this.s = storage || window.localStorage; }
    get(k, d) { try { const v = this.s.getItem(this.ns + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }
    set(k, v) { this.s.setItem(this.ns + k, JSON.stringify(v)); }
  }

  // ---------------------------------------------------------------- label store (GitHub contents API)
  class FatalError extends Error {}

  class Sync {
    constructor(cfg, store, fetchFn) {
      this.cfg = cfg; this.store = store; this.fetch = fetchFn || window.fetch.bind(window);
      this.shas = store.get('shas', {});
      this.state = 'idle'; this.message = ''; this.backoff = 0; this.onchange = () => {};
      this.flushing = null;
    }
    dir() { return [this.cfg.prefix || 'labels', this.cfg.round, this.cfg.annotator].join('/'); }
    path(id) { return this.dir() + '/' + id + '.json'; }
    async api(method, path, body) {
      const base = this.cfg.api || 'https://api.github.com';
      let url = base + '/repos/' + this.cfg.owner + '/' + this.cfg.repo + '/contents/' +
        path.split('/').map(encodeURIComponent).join('/');
      if (method === 'GET') url += '?ref=' + encodeURIComponent(this.cfg.branch || 'main');
      const headers = { Authorization: 'Bearer ' + this.cfg.token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28' };
      if (body) headers['Content-Type'] = 'application/json';
      return this.fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    }
    async check(resp) {
      if (resp.status === 401) throw new FatalError('The saving key has expired or is wrong. Please tell the researcher.');
      if (resp.status === 403 || resp.status === 429) {
        const wait = Number(resp.headers.get('retry-after')) || 60;
        this.backoff = Math.max(this.backoff, wait * 1000);
        let body = '';
        try { body = await resp.text(); } catch (e) { /* ignore */ }
        if (/rate limit/i.test(body) || resp.status === 429) throw new Error('GitHub asked us to slow down');
        throw new FatalError('Saving is not allowed with this key. Please tell the researcher.');
      }
    }
    /** Which articles already have a saved file in the label store. */
    async remoteIndex() {
      const resp = await this.api('GET', this.dir());
      if (resp.status === 404) return {};
      await this.check(resp);
      if (!resp.ok) throw new Error('could not read saved work (' + resp.status + ')');
      const items = await resp.json();
      const idx = {};
      (Array.isArray(items) ? items : []).forEach((it) => {
        if (it.type === 'file' && it.name.endsWith('.json')) {
          const id = it.name.slice(0, -5);
          idx[id] = it.sha; this.shas[this.path(id)] = it.sha;
        }
      });
      this.store.set('shas', this.shas);
      return idx;
    }
    async fetchRecord(id) {
      const resp = await this.api('GET', this.path(id));
      if (resp.status === 404) return null;
      await this.check(resp);
      if (!resp.ok) throw new Error('could not read ' + id);
      const j = await resp.json();
      this.shas[this.path(id)] = j.sha; this.store.set('shas', this.shas);
      return JSON.parse(b64ToUtf8(j.content));
    }
    async currentSha(path) {
      const resp = await this.api('GET', path);
      if (resp.status === 404) return null;
      await this.check(resp);
      if (!resp.ok) throw new Error('could not check ' + path);
      return (await resp.json()).sha;
    }
    async put(record) {
      const path = this.path(record.article_id);
      let sha = this.shas[path] || null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const body = { message: record.annotator + ' ' + record.round + ' ' + record.article_id +
            (record.skipped ? ' (skipped)' : ''),
          content: utf8ToB64(JSON.stringify(record, null, 1)), branch: this.cfg.branch || 'main' };
        if (sha) body.sha = sha;
        let resp;
        try { resp = await this.api('PUT', path, body); } catch (e) { throw new Error('no connection'); }
        if (resp.status === 200 || resp.status === 201) {
          const j = await resp.json();
          this.shas[path] = j.content && j.content.sha; this.store.set('shas', this.shas);
          return true;
        }
        if (resp.status === 409 || resp.status === 422) {
          // someone else committed at the same moment, or our copy of the file version is stale
          if (attempt) await sleep(500 + Math.random() * 1500);
          sha = await this.currentSha(path);
          continue;
        }
        await this.check(resp);
        if (resp.status === 404) throw new FatalError('The label store was not found. Please tell the researcher.');
        throw new Error('save failed (' + resp.status + ')');
      }
      throw new Error('save failed after retries');
    }
    pendingIds() { return Object.keys(this.store.get('pending', {})); }
    queue(record) {
      const pending = this.store.get('pending', {});
      pending[record.article_id] = record;
      this.store.set('pending', pending);
    }
    flush() {
      if (!this.flushing) this.flushing = this._flush().finally(() => { this.flushing = null; });
      return this.flushing;
    }
    async _flush() {
      for (;;) {
        const pending = this.store.get('pending', {});
        const ids = Object.keys(pending);
        if (!ids.length) { this.set('ok', ''); this.backoff = 0; return true; }
        if (this.backoff) { await sleep(Math.min(this.backoff, 300000)); }
        this.set('saving', '');
        const id = ids[0];
        try {
          await this.put(pending[id]);
          const now = this.store.get('pending', {});
          // a newer edit of the same article may have been queued while uploading
          if (now[id] && JSON.stringify(now[id]) === JSON.stringify(pending[id])) delete now[id];
          this.store.set('pending', now);
          this.backoff = 0;
        } catch (e) {
          if (e instanceof FatalError) { this.set('error', e.message); return false; }
          this.backoff = Math.min(Math.max(this.backoff * 2, 15000), 300000);
          this.set('offline', ids.length + ' not uploaded yet: will retry automatically');
          return false;
        }
      }
    }
    set(state, message) { this.state = state; this.message = message; this.onchange(); }
  }

  // ---------------------------------------------------------------- DOM helper
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    kids.flat().forEach((c) => { if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c)); });
    return el;
  }

  // ---------------------------------------------------------------- app
  const S = { bundle: null, id: '', store: null, sync: null, idx: 0, rec: null, remote: {}, t0: null, root: null,
    actorNames: null };

  function actorLabel(a) { return S.actorNames ? S.actorNames[a.name] : a.name; }
  function actorBn(a) { return S.actorNames ? '' : a.bn; }
  function tasks() { return S.bundle.tasks; }
  function records() { return S.store.get('records', {}); }
  function statusOf(id) {
    const rec = records()[id];
    const pending = S.store.get('pending', {});
    if (pending[id]) return 'pending';
    if (rec && rec.skipped) return 'skipped';
    if (rec && rec.complete) return 'done';
    if (S.remote[id]) return 'done';
    return 'todo';
  }
  function doneCount() { return tasks().filter((t) => statusOf(t.id) !== 'todo').length; }
  function firstUnfinished() {
    const i = tasks().findIndex((t) => statusOf(t.id) === 'todo');
    return i < 0 ? tasks().length - 1 : i;
  }

  function startTimer() { S.t0 = document.hidden ? null : Date.now(); }
  function takeSeconds() {
    const extra = S.t0 ? (Date.now() - S.t0) / 1000 : 0;
    S.t0 = document.hidden ? null : Date.now();
    return extra;
  }
  document.addEventListener('visibilitychange', () => {
    if (!S.rec) return;
    if (document.hidden) { S.rec.seconds += takeSeconds(); S.t0 = null; } else { S.t0 = Date.now(); }
  });

  function saveDraft() {
    const drafts = S.store.get('drafts', {});
    drafts[S.rec.article_id] = S.rec;
    S.store.set('drafts', drafts);
  }
  function clearDraft(id) {
    const drafts = S.store.get('drafts', {});
    delete drafts[id];
    S.store.set('drafts', drafts);
  }

  async function openArticle(i) {
    if (S.rec) { S.rec.seconds += takeSeconds(); saveDraft(); }
    S.idx = Math.max(0, Math.min(tasks().length - 1, i));
    S.store.set('pos', S.idx);
    const task = tasks()[S.idx];
    const drafts = S.store.get('drafts', {});
    let rec = drafts[task.id] || records()[task.id];
    if (!rec && S.remote[task.id]) {
      renderMessage('Loading your saved answers…');
      try { rec = await S.sync.fetchRecord(task.id); } catch (e) { rec = null; }
      if (rec) { const all = records(); all[task.id] = rec; S.store.set('records', all); }
    }
    S.rec = rec ? JSON.parse(JSON.stringify(rec)) : emptyRecord(task, S.bundle);
    S.rec.skipped = false;
    startTimer();
    render();
    window.scrollTo(0, 0);
  }

  async function save(skip) {
    const r = S.rec;
    r.skipped = !!skip;
    if (!skip) {
      const p = problems(r);
      if (p.length) { showProblems(p); return; }
    }
    r.seconds += takeSeconds();
    r.n_saves += 1;
    r.saved_at = nowIso();
    r.first_saved_at = r.first_saved_at || r.saved_at;
    r.app_version = APP_VERSION;
    const fin = finalRecord(r);
    const all = records();
    all[fin.article_id] = fin;
    S.store.set('records', all);
    S.sync.queue(fin);
    clearDraft(fin.article_id);
    S.rec = null;
    S.sync.flush();
    if (S.idx >= tasks().length - 1 && doneCount() >= tasks().length) { renderFinished(); return; }
    await openArticle(S.idx + 1 < tasks().length ? S.idx + 1 : firstUnfinished());
  }

  function showProblems(list) {
    const box = S.root.querySelector('#problems');
    box.replaceChildren(h('strong', {}, 'Please complete before saving:'), h('ul', {}, list.map((x) => h('li', {}, x))));
    box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function setField(k, v) { S.rec[k] = v; saveDraft(); render(); }
  function setStance(actor, v) {
    S.rec.stances[actor] = v;
    if (v !== 'favor' && v !== 'against') S.rec.spans = S.rec.spans.filter((s) => s.actor !== actor);
    saveDraft(); render();
  }
  function restNotMentioned() {
    ACTORS.forEach((a) => { if (!S.rec.stances[a.name]) S.rec.stances[a.name] = 'not_mentioned'; });
    saveDraft(); render();
  }
  function addEvidence(actor) {
    const sel = window.getSelection();
    const hint = S.root.querySelector('[data-hint="' + CSS.escape(actor) + '"]');
    const say = (m) => { if (hint) { hint.textContent = m; hint.hidden = false; } };
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { say('First select a phrase or sentence in the article, then click this button.'); return; }
    const range = sel.getRangeAt(0);
    let field = null;
    for (const f of ['title', 'body']) {
      const el = S.root.querySelector('#field-' + f);
      if (el && el.contains(range.startContainer) && el.contains(range.endContainer)) field = f;
    }
    if (!field) { say('Select text inside the article (title or body).'); return; }
    const o = offsetsIn(S.root.querySelector('#field-' + field), range);
    if (o.end <= o.start) { say('The selection is empty.'); return; }
    if (o.end - o.start > MAX_SPAN_CHARS) { say('Too long: select one phrase or one sentence.'); return; }
    if (S.rec.spans.filter((s) => s.actor === actor).length >= MAX_SPANS) { say('At most ' + MAX_SPANS + ' passages per actor.'); return; }
    S.rec.spans.push({ actor, field, start: o.start, end: o.end, text: o.text });
    sel.removeAllRanges();
    saveDraft(); render();
  }
  function removeEvidence(i) { S.rec.spans.splice(i, 1); saveDraft(); render(); }

  // ---------------------------------------------------------------- rendering
  function textWithHighlights(field, text) {
    const spans = S.rec ? S.rec.spans.filter((s) => s.field === field) : [];
    const colour = {};
    ACTORS.forEach((a) => { colour[a.name] = a.color; });
    return segments(text, spans).map((seg) => {
      const piece = text.slice(seg.start, seg.end);
      if (!seg.actors.length) return document.createTextNode(piece);
      return h('mark', { class: 'hl', style: 'background:' + colour[seg.actors[0]], title: seg.actors.map((n) => {
        const a = ACTORS.find((x) => x.name === n); return a ? actorLabel(a) : n; }).join(', ') }, piece);
    });
  }

  function choiceButtons(options, current, onpick, cls) {
    return h('div', { class: 'choices ' + (cls || '') }, options.map((o) => h('button', {
      type: 'button', class: 'choice' + (current === o.v ? ' on' : '') + (o.cls ? ' ' + o.cls : ''),
      'aria-pressed': current === o.v ? 'true' : 'false', onclick: () => onpick(o.v),
    }, o.label, o.sub ? h('span', { class: 'sub' }, o.sub) : null)));
  }

  function statusChip() {
    const st = S.sync.state;
    const n = S.sync.pendingIds().length;
    let cls = 'ok', text = 'All work saved';
    if (st === 'saving' || (n && st !== 'offline' && st !== 'error')) { cls = 'saving'; text = 'Saving…'; }
    if (st === 'offline') { cls = 'warn'; text = n + ' not uploaded yet (kept here, will retry)'; }
    if (st === 'error') { cls = 'err'; text = S.sync.message; }
    return h('span', { class: 'chip ' + cls, id: 'save-status' }, text);
  }

  function topbar() {
    const total = tasks().length, done = doneCount();
    return h('header', { class: 'top' },
      h('div', { class: 'who' }, h('strong', {}, S.bundle.title || S.bundle.round), ' · ', S.bundle.annotator),
      h('div', { class: 'progress' }, h('div', { class: 'bar' }, h('div', { style: 'width:' + (100 * done / total) + '%' })),
        h('span', {}, done + ' of ' + total + ' done')),
      statusChip(),
      h('div', { class: 'top-buttons' },
        h('button', { type: 'button', class: 'link', onclick: renderList }, 'All articles'),
        h('button', { type: 'button', class: 'link', onclick: renderHelp }, 'Help'),
        h('button', { type: 'button', class: 'link', onclick: downloadBackup }, 'Download backup')));
  }

  function articlePane(task) {
    return h('section', { class: 'article', lang: task.lang === 'bn' ? 'bn' : 'en' },
      h('div', { class: 'meta' },
        h('span', {}, 'Article ' + (S.idx + 1) + ' of ' + tasks().length),
        h('span', {}, 'Date: ' + task.date),
        h('span', {}, 'Government on this date: ', h('strong', {}, task.gov), task.gov_bn ? ' (' + task.gov_bn + ')' : '')),
      h('h1', { id: 'field-title', class: 'title' }, textWithHighlights('title', task.title)),
      h('div', { id: 'field-body', class: 'body' }, textWithHighlights('body', task.body)));
  }

  function formPane(task) {
    const r = S.rec;
    const pol = r.is_political === 'yes';
    const step = (n, title, help, ...content) => h('div', { class: 'step' },
      h('div', { class: 'step-title' }, h('span', { class: 'num' }, n), title),
      help ? h('div', { class: 'help' }, help) : null, ...content);

    const parts = [
      step(1, 'Is this article political?', 'Yes = mainly about Bangladeshi politics: government, parties, elections, parliament, protests with political demands, or a foreign state acting in Bangladeshi politics. Politics of another country (e.g. UK news) with no Bangladeshi actor = No.',
        choiceButtons([{ v: 'yes', label: 'Yes', sub: 'হ্যাঁ' }, { v: 'no', label: 'No', sub: 'না' }], r.is_political,
          (v) => setField('is_political', v), 'big')),
      step(2, 'What type of article is it?', r.type_prefill ? 'Pre-filled guess: check it and change it if wrong.' : null,
        choiceButtons(TYPES.map((t) => ({ v: t, label: t[0].toUpperCase() + t.slice(1) })), r.article_type,
          (v) => setField('article_type', v))),
    ];
    if (pol) {
      parts.push(step(3, 'When the article talks about "the government", does it mean the ' + task.gov + '?',
        'This is the government that ruled Bangladesh on the article’s date (shown above the title). Almost always: Correct. ' +
        'Choose Incorrect only if the article is mainly about an earlier Bangladeshi government (e.g. a 2025 article about what the government did in 2019), ' +
        'and write in Notes which government it means. Foreign governments are not asked here (see question 1).',
        choiceButtons([{ v: 'correct', label: 'Correct', sub: 'yes, this government' },
          { v: 'incorrect', label: 'Incorrect', sub: 'an earlier government' }], r.incumbent_check,
          (v) => setField('incumbent_check', v))));
      const rows = ACTORS.map((a) => {
        const v = r.stances[a.name];
        const needs = v === 'favor' || v === 'against';
        const mine = r.spans.map((s, i) => ({ s, i })).filter((x) => x.s.actor === a.name);
        return h('div', { class: 'actor' + (v ? ' answered' : '') },
          h('div', { class: 'actor-name' }, h('span', { class: 'dot', style: 'background:' + a.color }),
            actorLabel(a), actorBn(a) ? h('span', { class: 'bn' }, actorBn(a)) : null),
          choiceButtons(STANCES.map((s) => ({ v: s.v, label: s.en, sub: s.bn, cls: 's-' + s.v })), v,
            (nv) => setStance(a.name, nv), 'stance'),
          needs ? h('div', { class: 'evidence' },
            h('div', { class: 'help' }, 'Evidence: select 1–3 short passages in the article, then click the button.'),
            mine.map((x) => h('div', { class: 'quote' }, h('span', {}, '“' + x.s.text + '”'),
              h('button', { type: 'button', class: 'x', title: 'Remove', onclick: () => removeEvidence(x.i) }, '×'))),
            mine.length < MAX_SPANS ? h('button', { type: 'button', class: 'add', onmousedown: (e) => e.preventDefault(),
              onclick: () => addEvidence(a.name) }, '+ Add selected text as evidence') : null,
            h('div', { class: 'hint', 'data-hint': a.name, hidden: true })) : null);
      });
      parts.push(step(4, 'How does the article itself present each actor?',
        'Judge the article’s own voice, not what quoted people say. Answer every actor.',
        h('div', { class: 'actors' }, rows),
        h('button', { type: 'button', class: 'link small', onclick: restNotMentioned }, 'Set all unanswered actors to “Not mentioned”')));
      parts.push(step(5, 'How confident are you?', null,
        choiceButtons([{ v: 1, label: '1 Low' }, { v: 2, label: '2 Medium' }, { v: 3, label: '3 High' }], r.confidence,
          (v) => setField('confidence', v))));
    }
    parts.push(h('div', { class: 'step' }, h('div', { class: 'step-title' }, 'Notes (optional)'),
      h('textarea', { rows: 3, placeholder: 'Anything unclear? Headline and body disagree? Write it here.',
        oninput: (e) => { S.rec.notes = e.target.value; saveDraft(); } }, r.notes || '')));
    parts.push(h('div', { id: 'problems', class: 'problems', hidden: true }));
    parts.push(h('div', { class: 'nav' },
      h('button', { type: 'button', class: 'secondary', disabled: S.idx === 0, onclick: () => openArticle(S.idx - 1) }, '← Previous'),
      h('button', { type: 'button', class: 'secondary', onclick: () => {
        if (window.confirm('Skip this article? You can come back to it later from "All articles".')) save(true);
      } }, 'Skip'),
      h('button', { type: 'button', class: 'primary', id: 'save-next', onclick: () => save(false) }, 'Save & next →')));
    return h('section', { class: 'form' }, parts);
  }

  function render() {
    const task = tasks()[S.idx];
    S.root.replaceChildren(topbar(), h('main', { class: 'work' }, articlePane(task), formPane(task)));
  }
  function renderStatusOnly() {
    const chip = S.root.querySelector('#save-status');
    if (chip) chip.replaceWith(statusChip());
  }
  function renderMessage(msg, extra) {
    S.root.replaceChildren(h('div', { class: 'center-msg' }, h('p', {}, msg), extra || null));
  }
  function modal(title, body) {
    const close = () => { back.remove(); };
    const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) close(); } },
      h('div', { class: 'modal' }, h('div', { class: 'modal-head' }, h('strong', {}, title),
        h('button', { type: 'button', class: 'x', onclick: close }, '×')), body));
    document.body.append(back);
    return close;
  }
  function renderList() {
    let close = null;
    const label = { done: '✓ Saved', pending: '↑ Waiting to upload', skipped: 'Skipped', todo: 'Not started' };
    const rows = tasks().map((t, i) => h('button', { type: 'button', class: 'list-row ' + statusOf(t.id),
      onclick: () => { close(); openArticle(i); } },
      h('span', { class: 'n' }, i + 1), h('span', { class: 't', lang: t.lang }, t.title), h('span', { class: 's' }, label[statusOf(t.id)])));
    close = modal('All articles', h('div', {},
      h('button', { type: 'button', class: 'primary', onclick: () => { close(); openArticle(firstUnfinished()); } }, 'Go to next unfinished article'),
      h('div', { class: 'list' }, rows)));
  }
  function renderHelp() {
    modal('Quick rules', h('div', { class: 'help-text', html: HELP_HTML }));
  }
  function renderFinished() {
    S.root.replaceChildren(topbar(), h('div', { class: 'center-msg' },
      h('h2', {}, 'All articles in this set are done. Thank you!'),
      h('p', {}, 'Wait until the status at the top says “All work saved” before closing this page.'),
      h('button', { type: 'button', class: 'secondary', onclick: renderList }, 'Review my articles')));
  }
  function downloadBackup() {
    const data = { bundle: S.id, saved: records(), pending: S.store.get('pending', {}), exported_at: nowIso() };
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })),
      download: 'labels-backup-' + S.id + '.json' });
    document.body.append(a); a.click(); a.remove();
  }

  const HELP_HTML = [
    '<ol>',
    '<li>Read the whole article once.</li>',
    '<li><b>Political?</b> Yes if it is mainly about <i>Bangladeshi</i> politics: government, parties, elections, parliament, political protests, or a foreign state acting in Bangladeshi politics. Another country’s politics with no Bangladeshi actor = No.</li>',
    '<li><b>Type:</b> check the pre-filled guess.</li>',
    '<li><b>Government check (question 3):</b> does the article’s "government" mean the one shown above the title (who ruled on that date)? Almost always Correct. Incorrect only if it is mainly about an earlier Bangladeshi government; say which in Notes.</li>',
    '<li><b>Each actor:</b> judge the <i>article’s own voice</i>, not the people it quotes. Favor = the article makes the actor look better; Against = worse; Neutral = mentioned without judging; Not mentioned = absent.</li>',
    '<li>“The government” = whoever governed on the article’s date (shown at the top).</li>',
    '<li><b>Evidence:</b> for every Favor or Against, select 1–3 short passages and click “Add selected text”.</li>',
    '<li><b>Confidence:</b> 3 clear, 2 some judgement, 1 unsure.</li>',
    '<li><b>Symmetry check:</b> would your labels change if the party names were swapped? They should not.</li>',
    '</ol><p>Full rules: the guide PDF you received. You may skip any article.</p>',
  ].join('');

  // ---------------------------------------------------------------- start-up
  function parseHash() {
    const out = {};
    (location.hash || '').replace(/^#/, '').split('&').forEach((kv) => {
      const i = kv.indexOf('=');
      if (i > 0) out[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1));
    });
    return out;
  }

  async function boot(root, opts) {
    opts = opts || {};
    S.root = root;
    const hash = opts.hash || parseHash();
    let id = hash.b || localStorage.getItem('lbl:last');
    if (hash.b && hash.k) {
      localStorage.setItem('lbl:' + hash.b + ':key', hash.k);
      if (!opts.keepHash) history.replaceState(null, '', location.pathname + location.search + '#b=' + hash.b);
    }
    if (!id) { renderMessage('Please open the personal link you received from the researcher.'); return; }
    const key = localStorage.getItem('lbl:' + id + ':key');
    if (!key) { renderMessage('This browser does not have your key yet. Please open the full personal link you received (it ends with a long code).'); return; }
    localStorage.setItem('lbl:last', id);
    S.id = id;
    renderMessage('Opening your articles…');
    let bundle;
    try {
      const resp = await (opts.fetch || window.fetch.bind(window))((opts.base || '') + 'tasks/' + encodeURIComponent(id) + '.bin', { cache: 'no-cache' });
      if (!resp.ok) throw new Error('not found');
      bundle = await decryptBundle(await resp.arrayBuffer(), b64urlToBytes(key));
    } catch (e) {
      renderMessage('Your articles could not be opened. Check that you used the full personal link, or ask the researcher for a new one.');
      return;
    }
    S.bundle = bundle;
    S.actorNames = bundle.actor_names || null;
    S.store = new Store(id, opts.storage);
    const cfg = Object.assign({ round: bundle.round, annotator: bundle.annotator }, bundle.store);
    S.sync = new Sync(cfg, S.store, opts.apiFetch);
    S.sync.onchange = renderStatusOnly;
    renderMessage('Checking your saved work…');
    try { S.remote = await S.sync.remoteIndex(); } catch (e) {
      S.remote = {};
      if (e instanceof FatalError) S.sync.set('error', e.message);
    }
    const pos = S.store.get('pos', null);
    await openArticle(pos === null ? firstUnfinished() : pos);
    S.sync.flush();
    if (!opts.noTimers) {
      setInterval(() => { if (S.sync.pendingIds().length) S.sync.flush(); }, 30000);
      window.addEventListener('online', () => S.sync.flush());
      window.addEventListener('beforeunload', (e) => {
        if (S.rec) saveDraft();
        if (S.sync.pendingIds().length) { e.preventDefault(); e.returnValue = ''; }
      });
    }
  }

  window.LabelApp = { APP_VERSION, ACTORS, STANCES, problems, finalRecord, emptyRecord, segments, offsetsIn,
    utf8ToB64, b64ToUtf8, b64urlToBytes, decryptBundle, Store, Sync, FatalError, boot, state: S,
    _save: save, _addEvidence: addEvidence, _openArticle: openArticle };

  if (!window.LABEL_APP_TEST) {
    window.addEventListener('DOMContentLoaded', () => boot(document.getElementById('app')));
  }
})();
