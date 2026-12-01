const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const api = async (url, opts = {}) => {
  const r = await fetch(url, opts);
  if (!r.ok) {
    let m = r.statusText;
    try { m = (await r.json()).detail || m; } catch (e) {}
    throw new Error(m);
  }
  return r.json();
};
const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  kids.forEach(k => e.append(k));
  return e;
};
function setBusy(button, busy) {
  button.disabled = busy;
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

let status = null, files = [], activeJob = null, pollTimer = null, logPos = 0, viewing = null, editorState = null;

/* ---------------- motion preference ---------------- */
const motionButtons = $$('[data-motion-mode]');
function applyMotion(mode) {
  document.documentElement.dataset.motion = mode;
  motionButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.motionMode === mode)));
}
let savedMotion;
try { savedMotion = localStorage.getItem('lecture-notes-motion'); } catch {}
applyMotion(savedMotion === 'subtle' ? 'subtle' : 'expressive');
motionButtons.forEach(button => button.onclick = () => {
  const mode = button.dataset.motionMode;
  applyMotion(mode);
  try { localStorage.setItem('lecture-notes-motion', mode); } catch {}
});

/* ---------------- tabs ---------------- */
$$('.top-nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
$('.activity .round-action').onclick = () => {
  showTab('history');
  $('#history-heading').focus();
};
function showTab(name) {
  if (name !== 'history' && $('#tab-history').classList.contains('active') && editorState?.saving) return false;
  if (name !== 'history' && $('#tab-history').classList.contains('active') && editorState?.dirty &&
      !confirm('Your note has unsaved edits. Leave this tab?')) return false;
  $$('.top-nav button').forEach(button => {
    const current = button.dataset.tab === name;
    button.classList.toggle('active', current);
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $$('.tab').forEach(x => x.classList.toggle('active', x.id === 'tab-' + name));
  if (name === 'history') loadHistory();
  if (name === 'chat') loadChatNotes();
  if (name === 'settings') renderSystem();
  return true;
}

/* ---------------- status & settings ---------------- */
async function loadStatus(refresh = false) {
  status = await api('/api/status' + (refresh ? '?refresh=true' : ''));
  renderChips();
  $('#overview-gpu').textContent = status.gpu.name;
  $('#overview-ai').textContent = status.settings.provider === 'claude_cli' ? 'Claude Code' : 'OpenRouter';
  $('#overview-transcription').textContent = status.parakeet_model ? 'Parakeet ready' : 'Parakeet on demand';
  const tools = Object.values(status.tools);
  $('#overview-tools').textContent = `${tools.filter(Boolean).length} of ${tools.length} available`;
  return status;
}
function chip(text, cls) { return el('span', { className: 'chip ' + cls, textContent: text }); }
function renderChips() {
  const c = $('#chips'); c.replaceChildren();
  const s = status, t = s.tools;
  c.append(chip('GPU: ' + s.gpu.name, s.gpu.name === 'none detected' ? 'warn' : 'ok'));
  c.append(chip(s.claude.found ? (s.claude.logged_in ? 'Claude subscription: signed in' : 'Claude CLI: not signed in') : 'Claude CLI: missing',
    s.claude.logged_in ? 'ok' : 'bad'));
  c.append(chip(s.settings.openrouter_key_set ? 'OpenRouter key: set' : 'OpenRouter key: not set', s.settings.openrouter_key_set ? 'ok' : 'warn'));
  c.append(chip('Parakeet: ' + (s.parakeet_model ? 'ready' : 'downloads on first use'), s.parakeet_model ? 'ok' : 'warn'));
  [['ffmpeg', 'ffmpeg'], ['libreoffice', 'LibreOffice'], ['tesseract', 'Tesseract'], ['deno', 'Deno']].forEach(([k, n]) =>
    c.append(chip(n, t[k] ? 'ok' : 'bad')));
}
function renderSystem() {
  if (!status) return;
  const tb = $('#systable'); tb.replaceChildren();
  const s = status, row = (a, b, cls) => tb.append(el('tr', {}, el('td', { textContent: a }), el('td', { textContent: b, className: cls || '' })));
  row('GPU', `${s.gpu.name} ${s.gpu.memory ? '(' + s.gpu.memory + ')' : ''}`);
  row('Claude Code CLI', s.claude.found ? (s.claude.logged_in ? 'signed in (' + s.claude.method + ')' : 'installed, NOT signed in: run  claude auth login') : 'not installed');
  if (s.asr_models) {
    Object.values(s.asr_models).forEach(m => row(m.label, m.downloaded ? 'downloaded' : `not yet (auto-downloads, ${m.detail})`));
  } else {
    row('Parakeet v2 model', s.parakeet_model ? 'downloaded' : 'not yet (auto-downloads, ~2.5 GB)');
  }
  Object.entries(s.tools).forEach(([k, v]) => row(k, v ? 'found' : 'MISSING', v ? 'st-done' : 'st-error'));
}
function fillSettingsForm() {
  const s = status.settings;
  $('#s_provider').value = s.provider; $('#s_claude_model').value = s.claude_model;
  $('#s_or_model').value = s.openrouter_model;
  $('#s_claude_effort').value = s.claude_effort || 'default';
  $('#s_or_effort').value = s.openrouter_effort || 'default';
  $('#s_keyhint').textContent = s.openrouter_key_set ? '(saved ' + s.openrouter_key_hint + ')' : '(not set)';
}
function fillOptionForm() {
  const s = status.settings;
  $('#o_provider').value = s.provider; syncModelField();
  $('#o_detail').value = s.detail; $('#o_language').value = s.language;
  $('#o_mode').value = s.output_mode || 'auto'; $('#o_ts').checked = s.timestamps !== false;
  $('#o_transcript').value = s.transcript_mode; $('#o_asr_model').value = s.asr_model || 'parakeet-v3'; $('#o_vision').value = s.vision_backend;
  $('#o_analyze').checked = s.analyze_visuals; $('#o_shots').checked = s.include_screenshots; $('#o_quiz').checked = s.add_quiz;
  $$('.o_fmt').forEach(c => { if (c.value !== 'md') c.checked = s.formats.includes(c.value); });
}
function syncModelField() {
  const s = status.settings, p = $('#o_provider').value;
  $('#o_model').value = p === 'claude_cli' ? s.claude_model : s.openrouter_model;
  $('#o_model').placeholder = p === 'claude_cli' ? 'sonnet / opus / haiku' : 'provider/model-name';
}
$('#o_provider').onchange = syncModelField;

$('#s_save').onclick = async () => {
  const body = { provider: $('#s_provider').value, claude_model: $('#s_claude_model').value.trim() || 'sonnet',
    openrouter_model: $('#s_or_model').value.trim(), claude_effort: $('#s_claude_effort').value,
    openrouter_effort: $('#s_or_effort').value };
  const k = $('#s_key').value.trim(); if (k) body.openrouter_api_key = k;
  const button = $('#s_save'), msg = $('#s_msg');
  setBusy(button, true);
  msg.className = 'msg pending'; msg.textContent = 'Saving defaults…';
  try {
    await post('/api/settings', body); $('#s_key').value = ''; await loadStatus(true); fillSettingsForm(); fillOptionForm(); renderSystem();
    msg.className = 'msg ok'; msg.textContent = 'Saved.';
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(button, false); }
};
$('#s_refresh').onclick = async () => {
  const button = $('#s_refresh'), msg = $('#s_checkmsg');
  setBusy(button, true);
  msg.className = 'msg pending'; msg.textContent = 'Checking local tools…';
  try {
    await loadStatus(true); renderSystem();
    msg.className = 'msg ok'; msg.textContent = 'Check complete.';
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(button, false); }
};
$('#s_loadmodels').onclick = async () => {
  const button = $('#s_loadmodels'), msg = $('#s_msg');
  setBusy(button, true);
  msg.className = 'msg pending'; msg.textContent = 'Loading models…';
  try {
    const ms = await api('/api/openrouter/models');
    ['#s_modellist', '#modellist'].forEach(sel => { const dl = $(sel); dl.replaceChildren(...ms.map(m => el('option', { value: m.id, label: m.name + (m.vision ? ' (vision)' : '') }))); });
    msg.className = 'msg ok'; msg.textContent = ms.length + ' models loaded: click the field and type to search.';
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(button, false); }
};

/* ---------------- file picking ---------------- */
const drop = $('#drop'), fileInput = $('#files');
drop.onclick = () => fileInput.click();
fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ''; };
['dragover', 'dragenter'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => addFiles(e.dataTransfer.files));
function addFiles(list) { [...list].forEach(f => files.push(f)); renderFiles(); }
function renderFiles() {
  const ul = $('#filelist'); ul.replaceChildren();
  files.forEach((f, i) => ul.append(el('li', {}, el('span', { textContent: `${f.name}  ·  ${(f.size / 1048576).toFixed(1)} MB` }),
    el('button', { textContent: '✕', title: 'remove', onclick: () => { files.splice(i, 1); renderFiles(); } }))));
}

/* ---------------- start a job ---------------- */
function readOptions() {
  const p = $('#o_provider').value, m = $('#o_model').value.trim();
  const o = { provider: p, detail: $('#o_detail').value, language: $('#o_language').value.trim() || 'English',
    transcript_mode: $('#o_transcript').value, asr_model: $('#o_asr_model').value, vision_backend: $('#o_vision').value, analyze_visuals: $('#o_analyze').checked,
    include_screenshots: $('#o_shots').checked, add_quiz: $('#o_quiz').checked,
    output_mode: $('#o_mode').value, timestamps: $('#o_ts').checked,
    formats: $$('.o_fmt').filter(c => c.checked && c.value !== 'md').map(c => c.value) };
  if (m) o[p === 'claude_cli' ? 'claude_model' : 'openrouter_model'] = m;
  return o;
}
$('#start').onclick = async () => {
  const button = $('#start'), msg = $('#startmsg'); msg.className = 'msg';
  if (!$('#urls').value.trim() && !files.length) { msg.textContent = 'Add a YouTube link or a file first.'; return; }
  const fd = new FormData();
  fd.append('title', $('#title').value); fd.append('urls', $('#urls').value); fd.append('options', JSON.stringify(readOptions()));
  files.forEach(f => fd.append('files', f, f.name));
  setBusy(button, true);
  msg.className = 'msg pending'; msg.textContent = 'Starting your job…';
  try {
    const j = await api('/api/jobs', { method: 'POST', body: fd });
    msg.textContent = '';
    files = []; renderFiles(); watchJob(j.id, j.title);
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(button, false); }
};

/* ---------------- job progress ---------------- */
function setProgress(pct) {
  const value = Math.max(0, Math.min(100, Number(pct) || 0));
  const bar = $('#aj_bar');
  bar.style.setProperty('--progress', value / 100);
  bar.parentElement.setAttribute('aria-valuenow', value);
}
function watchJob(id, title) {
  activeJob = id; logPos = 0;
  $('#activejob').classList.remove('hidden'); $('#aj_done').classList.add('hidden');
  $('#approval').classList.add('hidden'); $('#ap_slot').replaceChildren();
  $('#aj_title').textContent = title || 'Working…'; $('#aj_log').textContent = ''; setProgress(0);
  $('#aj_stage').textContent = 'Checking job progress…'; $('#aj_stage').classList.add('live');
  $('#aj_cancel').classList.remove('hidden');
  clearTimeout(pollTimer); pollTimer = setTimeout(poll, 0);
  loadNoteJobs().catch(() => {});
  if ($('#tab-new').classList.contains('active')) $('#activejob').scrollIntoView();
}
async function poll() {
  if (!activeJob) return;
  const timer = pollTimer;
  let j;
  try { j = await api(`/api/jobs/${activeJob}?since=${logPos}`); }
  catch (e) {
    if (timer === pollTimer) pollTimer = setTimeout(poll, 1500);
    return;
  }
  if (timer !== pollTimer) return;
  const log = $('#aj_log');
  if (j.logs.length) { log.textContent += j.logs.join('\n') + '\n'; log.scrollTop = log.scrollHeight; }
  logPos = j.n_logs;
  setProgress(j.pct); $('#aj_title').textContent = j.title;
  const stage = $('#aj_stage');
  const label = j.status === 'error' ? 'Failed: ' + j.error : j.status === 'cancelled' ? 'Cancelled' : j.stage;
  stage.classList.toggle('live', ['queued', 'running'].includes(j.status));
  if (j.status === 'awaiting') {
    $('#aj_cancel').classList.add('hidden');
    stage.textContent = 'Waiting for you to approve the format';
    showApproval(j.id, j.recommendation, j.title);
    return;
  }
  if (stage.textContent !== label) stage.textContent = label;
  if (['done', 'error', 'cancelled'].includes(j.status)) {
    $('#aj_cancel').classList.add('hidden');
    if (j.status === 'done') { $('#aj_done').classList.remove('hidden'); $('#aj_view').onclick = () => { showTab('history'); openJob(j.id); }; }
    loadStatus().catch(() => {});
    loadNoteJobs().catch(() => {});
    return;
  }
  pollTimer = setTimeout(poll, 1500);
}
$('#aj_cancel').onclick = async () => {
  if (!activeJob) return;
  const button = $('#aj_cancel');
  setBusy(button, true);
  try { await post(`/api/jobs/${activeJob}/cancel`); }
  catch (e) { alert(e.message); }
  finally { setBusy(button, false); }
};

/* ---------------- format approval ---------------- */
const MODE_LABELS = { lecture_notes: 'Lecture notes', lecture_summary: 'Lecture summary', meeting_minutes: 'Meeting minutes',
  instructions_assignments: 'Instructions & assignments', workshop_walkthrough: 'Workshop & walkthrough' };
function showApproval(id, rec, title) {
  const card = $('#approval');
  card.classList.remove('hidden');
  $('#ap_slot').replaceChildren(approveForm(id, rec, title));
  if ($('#tab-new').classList.contains('active')) card.scrollIntoView();
}
function approveForm(id, rec, title) {
  rec = rec || {};
  const box = el('div');
  if (rec.mode) box.append(el('p', { className: 'ai-note' }, el('span', { className: 'ai-tag', textContent: 'AI suggests' }),
    el('b', { textContent: MODE_LABELS[rec.mode] || rec.mode }),
    el('span', { className: 'hint', textContent: rec.reason ? ' — ' + rec.reason : '' })));
  const pick = el('select', {}, ...Object.entries(MODE_LABELS).map(([v, t]) => el('option', { value: v, textContent: t })));
  pick.value = MODE_LABELS[rec.mode] ? rec.mode : 'lecture_notes';
  const ts = el('input', { type: 'checkbox' });
  ts.checked = status.settings.timestamps !== false;
  const btn = el('button', { className: 'primary', textContent: 'Write it' });
  const msg = el('div', { className: 'msg', role: 'status' });
  box.append(el('div', { className: 'row2' },
    el('div', {}, el('label', { textContent: 'Format' }), pick),
    el('div', {}, el('label', { textContent: 'Timeline' }, ),
      el('label', { className: 'chk' }, ts, ' Include timestamps'))), btn, msg);
  btn.onclick = async () => {
    setBusy(btn, true);
    msg.className = 'msg pending'; msg.textContent = 'Confirming format…';
    try {
      await post(`/api/jobs/${id}/approve`, { options: { output_mode: pick.value, timestamps: ts.checked } });
      $('#approval').classList.add('hidden'); $('#ap_slot').replaceChildren();
      showTab('new'); watchJob(id, title);
      msg.textContent = '';
    } catch (e) {
      msg.className = 'msg'; msg.textContent = e.message;
    } finally { setBusy(btn, false); }
  };
  return box;
}

/* timestamps in the document: click to jump in the player (or in YouTube) */
function linkTimestamps(root, job) {
  // shortcut: every timestamp points at the first recording; a job with several media still seeks the first one
  const media = (job.media || []).find(m => m.local) || (job.media || [])[0];
  const player = $('#player');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), hits = [];
  while (walker.nextNode()) if (/\[\d{1,2}(?::\d{2}){1,2}\]/.test(walker.currentNode.nodeValue)) hits.push(walker.currentNode);
  hits.forEach(n => {
    const host = el('span');
    n.nodeValue.split(/(\[\d{1,2}(?::\d{2}){1,2}\])/).forEach((part, i) => {
      if (i % 2 === 0) { host.append(part); return; }
      const t = part.slice(1, -1).split(':').map(Number).reduce((a, b) => a * 60 + b, 0);
      const a = el('a', { className: 'ts', href: '#', textContent: part });
      a.onclick = e => {
        e.preventDefault();
        if (player) { player.currentTime = t; player.play(); player.scrollIntoView({ block: 'center' }); }
        else if (media && media.url) window.open(`${media.url}${media.url.includes('?') ? '&' : '?'}t=${t}s`, '_blank');
      };
      host.append(a);
    });
    n.replaceWith(host);
  });
}

/* ---------------- history & viewer ---------------- */
async function loadNoteJobs() {
  const jobs = await api('/api/jobs');
  const total = jobs.length;
  const done = jobs.filter(job => job.status === 'done').length;
  const pending = jobs.filter(job => ['queued', 'running', 'awaiting'].includes(job.status)).length;
  $('#activity-total').textContent = total;
  $('#activity-done').textContent = done;
  $('#activity-pending').textContent = pending;
  $('#activity-other').textContent = total - done - pending;
  const ring = $('#activity-ring');
  ring.classList.toggle('has-data', total > 0);
  ring.style.setProperty('--done', `${100 * done / (total || 1)}%`);
  ring.style.setProperty('--pending-end', `${100 * (done + pending) / (total || 1)}%`);
  return jobs;
}
async function loadHistory() {
  const request = ++historyRequest, msg = $('#history-status'), ul = $('#histlist');
  msg.textContent = 'Loading history…';
  try {
    const jobs = await loadNoteJobs();
    if (request !== historyRequest) return;
    const focused = document.activeElement.dataset?.jobId;
    ul.replaceChildren(...jobs.map(j => {
      const button = el('button', { type: 'button', onclick: () => openJob(j.id) },
        el('span', { className: 't', textContent: j.title }),
        el('span', { className: 'm' }, el('span', { className: 'st-' + j.status, textContent: j.status }),
          ' · ' + new Date(j.created * 1000).toLocaleString()));
      button.dataset.jobId = j.id;
      return el('li', {}, button);
    }));
    if (viewing && !jobs.some(j => j.id === viewing)) {
      if (editorState?.dirty || editorState?.saving) {
        msg.textContent = 'This note is no longer in history. Copy your unsaved edits before leaving.';
        return;
      }
      editorState = null; viewing = null;
      ++viewRequest;
      $('#viewer').replaceChildren(el('p', { className: 'hint', textContent: 'Select an item to read it.' }));
    }
    markSelectedJob();
    if (focused) $$('#histlist button').find(button => button.dataset.jobId === focused)?.focus({ preventScroll: true });
    msg.textContent = jobs.length ? '' : 'Nothing yet.';
  } catch (e) {
    if (request === historyRequest) msg.textContent = 'Could not load history: ' + e.message;
  }
}
let historyRequest = 0, viewRequest = 0;
function markSelectedJob() {
  $$('#histlist button').forEach(button => {
    if (button.dataset.jobId === viewing) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  });
}
async function openJob(id) {
  if (editorState?.saving) return;
  if (editorState?.dirty && !confirm('Discard unsaved note edits?')) return;
  editorState = null;
  viewing = id; markSelectedJob();
  const request = ++viewRequest, v = $('#viewer');
  const loading = el('p', { className: 'hint', role: 'status', textContent: 'Loading job…' });
  v.replaceChildren(loading);
  let j;
  try { j = await api(`/api/jobs/${id}`); }
  catch (e) {
    if (request === viewRequest) loading.textContent = 'Could not load job: ' + e.message;
    return;
  }
  if (request !== viewRequest) return;
  v.replaceChildren(el('h2', { textContent: j.title }));
  const act = el('div', { className: 'actions' });
  if (j.status === 'done') {
    j.outputs.forEach(f => act.append(el('a', { className: 'ghost', href: `/api/jobs/${id}/download/${f}`, textContent: 'Download ' + ({ md: 'Markdown', pdf: 'PDF', docx: 'Word' })[f] })));
    act.append(el('button', { className: 'ghost', textContent: 'Open folder', onclick: () => post(`/api/jobs/${id}/open-folder`) }));
    act.append(el('button', { className: 'ghost', textContent: 'Regenerate…', onclick: () => $('#regen')?.classList.toggle('hidden') }));
  }
  act.append(el('button', { className: 'ghost danger', textContent: 'Delete', onclick: async () => {
    if (editorState?.saving) return;
    if (editorState?.dirty && !confirm('Discard unsaved note edits?')) return;
    if (!confirm('Delete these notes, their saved conversation and all cached files?')) return;
    try {
      await api(`/api/jobs/${id}`, { method: 'DELETE' });
      if (viewing === id) {
        editorState = null;
        viewing = null;
        ++viewRequest;
        v.replaceChildren(el('p', { className: 'hint', textContent: 'Deleted.' }));
      }
      loadHistory();
    } catch (e) { alert(e.message); }
  } }));
  v.append(act);
  if (j.status === 'awaiting') {
    v.append(el('p', { className: 'hint', textContent: 'Waiting for you to approve the format.' }));
    v.append(approveForm(id, j.recommendation, j.title));
    v.append(el('pre', { className: 'log', textContent: (j.logs || []).join('\n') }));
    return;
  }
  if (j.status !== 'done') {
    v.append(el('p', { className: 'st-' + j.status, textContent: j.status === 'error' ? 'Failed: ' + j.error : j.status }));
    v.append(el('pre', { className: 'log', textContent: (j.logs || []).join('\n') }));
    return;
  }
  v.append(regenBox(id, j.title, j.mode, j.timestamps));
  const media = (j.media || []).find(m => m.local);
  if (media) v.append(el('video', { id: 'player', className: 'player', controls: true, src: `/api/jobs/${id}/media/${media.k}` }));
  loading.textContent = 'Loading notes…'; v.append(loading);
  try {
    const n = await api(`/api/jobs/${id}/notes`);
    if (request !== viewRequest) return;
    const nd = el('div', { className: 'notes', innerHTML: n.html });
    const edit = el('button', { className: 'ghost', type: 'button', textContent: 'Edit notes' });
    act.prepend(edit);
    edit.onclick = () => {
      if (editorState) return;
      const state = editorState = { dirty: false, saving: false, revision: n.revision, mode: 'markdown', visualDirty: false };
      const textarea = el('textarea', { className: 'note-editor', value: n.md, 'ariaLabel': 'Markdown notes' });
      const visual = el('div', { className: 'note-editor note-visual notes', contentEditable: 'true', role: 'textbox', ariaLabel: 'Visual notes', ariaMultiline: 'true', hidden: true });
      const msg = el('p', { className: 'msg', role: 'status' });
      const save = el('button', { className: 'primary', type: 'button', textContent: 'Save notes' });
      const cancel = el('button', { className: 'ghost', type: 'button', textContent: 'Cancel' });
      const markdownMode = el('button', { className: 'ghost', type: 'button', textContent: 'Markdown' });
      const visualMode = el('button', { className: 'ghost', type: 'button', textContent: 'Visual' });
      const modes = el('div', { className: 'actions' }, markdownMode, visualMode);
      markdownMode.setAttribute('aria-pressed', 'true'); visualMode.setAttribute('aria-pressed', 'false');
      const tools = el('div', { className: 'actions' });
      for (const [label, before, after, command, value] of [['Bold', '**', '**', 'bold', null], ['Italic', '*', '*', 'italic', null], ['Heading', '## ', '', 'formatBlock', 'h2'], ['Bullet', '- ', '', 'insertUnorderedList', null], ['Link', '[', '](https://)', 'createLink', null]]) {
        const button = el('button', { className: 'ghost', type: 'button', textContent: label });
        button.onmousedown = e => { if (state.mode === 'visual') e.preventDefault(); };
        button.onclick = () => {
          if (state.mode === 'visual') {
            const argument = command === 'createLink' ? prompt('Link URL (https://…)') : value;
            if (command === 'createLink' && !argument) return;
            visual.focus(); document.execCommand(command, false, argument);
          } else {
            const start = textarea.selectionStart, end = textarea.selectionEnd;
            textarea.setRangeText(before + textarea.value.slice(start, end) + after, start, end, 'select');
            textarea.dispatchEvent(new Event('input')); textarea.focus();
          }
        };
        tools.append(button);
      }
      const controls = el('div', { className: 'actions' }, save, cancel);
      const box = el('div', { className: 'note-edit-box' }, el('p', { className: 'hint', textContent: 'Saved edits are used by chat and downloads. Some formatting requires Markdown mode.' }), modes, tools, textarea, visual, controls, msg);
      textarea.oninput = () => { state.dirty = textarea.value !== n.md; msg.textContent = state.dirty ? 'Unsaved changes' : ''; };
      visual.oninput = () => { state.visualDirty = true; state.dirty = true; msg.textContent = 'Unsaved changes'; };
      visual.onpaste = e => { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData.getData('text/plain')); };
      visual.ondrop = e => e.preventDefault();
      visual.onclick = e => { if (e.target.closest('a')) e.preventDefault(); };
      const convertVisual = async () => {
        if (!state.visualDirty) return;
        const copy = visual.cloneNode(true);
        $$('img[data-note-src]', copy).forEach(img => { img.setAttribute('src', img.dataset.noteSrc); img.removeAttribute('data-note-src'); });
        textarea.value = (await post('/api/editor/markdown', { text: copy.innerHTML })).md;
        state.visualDirty = false;
        state.dirty = textarea.value !== n.md;
      };
      const busy = on => {
        state.saving = on; textarea.readOnly = on; visual.contentEditable = String(!on);
        [...modes.children, ...tools.children, save, cancel].forEach(button => button.disabled = on);
      };
      const switchMode = async mode => {
        if (state.saving || state.mode === mode) return;
        busy(true); msg.textContent = 'Converting…';
        try {
          if (mode === 'visual') {
            visual.innerHTML = (await post('/api/editor/visual', { text: textarea.value })).html;
            $$('img', visual).forEach(img => {
              const src = img.getAttribute('src');
              if (src && src.startsWith('figures/')) { img.dataset.noteSrc = src; img.src = `/api/jobs/${encodeURIComponent(id)}/asset/${src}`; }
            });
            state.visualDirty = false;
          } else await convertVisual();
          state.mode = mode; textarea.hidden = mode !== 'markdown'; visual.hidden = mode !== 'visual';
          markdownMode.setAttribute('aria-pressed', String(mode === 'markdown'));
          visualMode.setAttribute('aria-pressed', String(mode === 'visual'));
          msg.textContent = state.dirty ? 'Unsaved changes' : '';
        } catch (e) { msg.textContent = 'Could not switch editor: ' + e.message; }
        finally { busy(false); (state.mode === 'visual' ? visual : textarea).focus(); }
      };
      markdownMode.onclick = () => switchMode('markdown');
      visualMode.onclick = () => switchMode('visual');
      cancel.onclick = () => {
        if (state.saving || (state.dirty && !confirm('Discard unsaved note edits?'))) return;
        editorState = null; box.replaceWith(nd); edit.hidden = false;
      };
      save.onclick = async () => {
        busy(true); setBusy(save, true);
        msg.textContent = 'Saving…';
        try {
          if (state.mode === 'visual') await convertVisual();
          await api(`/api/jobs/${encodeURIComponent(id)}/notes`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ md: textarea.value, revision: state.revision }) });
          state.dirty = false; state.saving = false; editorState = null; await openJob(id);
        } catch (e) { msg.textContent = 'Could not save: ' + e.message; }
        finally { busy(false); setBusy(save, false); }
      };
      nd.replaceWith(box); edit.hidden = true; textarea.focus();
    };
    loading.replaceWith(nd);
    linkTimestamps(nd, j);
  } catch (e) {
    if (request === viewRequest) loading.textContent = 'Could not load notes: ' + e.message;
  }
}
function regenBox(id, title, mode, timestamps) {
  const o = readOptions(), box = el('div', { id: 'regen', className: 'regen hidden' });
  box.innerHTML = `<b>Regenerate with another model or style</b> <span class="hint">(re-uses the transcripts, OCR and figure descriptions: fast)</span>
   <div class="row2"><div><label>AI</label><select id="r_provider"><option value="claude_cli">Claude subscription</option><option value="openrouter">OpenRouter</option></select></div>
   <div><label>Model</label><input id="r_model"></div></div>
   <div class="row2"><div><label>Detail</label><select id="r_detail"><option value="concise">Concise</option><option value="standard">Standard</option><option value="detailed">Detailed</option></select></div>
   <div><label>Formats</label><div class="inline"><label class="chk"><input type="checkbox" id="r_pdf"> PDF</label><label class="chk"><input type="checkbox" id="r_docx"> Word</label></div></div></div>
   <div class="row2"><div><label>Format</label><select id="r_mode">${Object.entries(MODE_LABELS).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></div>
   <div><label>Timeline</label><label class="chk"><input type="checkbox" id="r_ts"> Include timestamps</label></div></div>
  <label class="chk"><input type="checkbox" id="r_quiz"> Add practice questions</label>`;
  const btn = el('button', { className: 'primary', textContent: 'Regenerate' }); box.append(btn);
  const provider = $('#r_provider', box), model = $('#r_model', box);
  provider.value = o.provider; model.value = $('#o_model').value; $('#r_detail', box).value = o.detail;
  $('#r_pdf', box).checked = o.formats.includes('pdf'); $('#r_docx', box).checked = o.formats.includes('docx');
  $('#r_quiz', box).checked = o.add_quiz;
  $('#r_mode', box).value = MODE_LABELS[mode] ? mode : 'lecture_notes'; $('#r_ts', box).checked = timestamps !== false;
  provider.onchange = () => { model.value = provider.value === 'claude_cli' ? status.settings.claude_model : status.settings.openrouter_model; };
  btn.onclick = async () => {
    if (editorState?.saving || (editorState?.dirty && !confirm('Regenerating will discard unsaved edits. Continue?'))) return;
    const p = provider.value, m = model.value.trim();
    const opt = { provider: p, detail: $('#r_detail', box).value, add_quiz: $('#r_quiz', box).checked,
      output_mode: $('#r_mode', box).value, timestamps: $('#r_ts', box).checked,
      formats: [$('#r_pdf', box).checked && 'pdf', $('#r_docx', box).checked && 'docx'].filter(Boolean) };
    if (m) opt[p === 'claude_cli' ? 'claude_model' : 'openrouter_model'] = m;
    setBusy(btn, true);
    try { await post(`/api/jobs/${id}/regenerate`, { options: opt }); showTab('new'); watchJob(id, title); }
    catch (e) { alert(e.message); }
    finally { setBusy(btn, false); }
  };
  return box;
}

/* ---------------- note chat ---------------- */
const chatNote = $('#chat-note'), chatInput = $('#chat-question'), chatSend = $('#chat-send');
const chatLog = $('#chat-log'), chatStatus = $('#chat-status'), chatRetry = $('#chat-retry');
const chatThreads = new Map();
let chatNotesRequest = 0;

async function loadChatNotes() {
  const request = ++chatNotesRequest, sourceStatus = $('#chat-source-status');
  sourceStatus.textContent = 'Loading notes…';
  chatRetry.classList.add('hidden');
  try {
    const jobs = (await loadNoteJobs()).filter(j => j.status === 'done');
    if (request !== chatNotesRequest) return;
    const selected = chatNote.value;
    chatNote.replaceChildren(...(jobs.length ? jobs.map(j => el('option', {
      value: j.id, textContent: `${j.title} · ${new Date(j.created * 1000).toLocaleString()}`,
    })) : [el('option', { value: '', textContent: 'No completed notes' })]));
    chatNote.disabled = !jobs.length;
    sourceStatus.textContent = jobs.length ? '' : 'Generate a note in Overview to start chatting.';
    for (const id of chatThreads.keys()) {
      if (!jobs.some(j => j.id === id) && !chatThreads.get(id).dirty && !chatThreads.get(id).pending) chatThreads.delete(id);
    }
    if (jobs.some(j => j.id === selected)) chatNote.value = selected;
    $('#chat-list').replaceChildren(...jobs.map(j => el('button', { type: 'button', className: 'ghost',
      textContent: j.title, onclick: () => { chatNote.value = j.id; showChatThread(); markChatSelection(); } })));
    $$('#chat-list button').forEach((button, i) => { button.dataset.jobId = jobs[i].id; });
    markChatSelection();
    if (chatNote.value !== selected) showChatThread();
  } catch (e) {
    if (request !== chatNotesRequest) return;
    if (!chatNote.value) chatNote.options[0].textContent = 'Notes unavailable';
    sourceStatus.textContent = 'Could not load notes: ' + e.message;
    chatRetry.classList.remove('hidden');
  }
}

function markChatSelection() {
  $$('#chat-list button').forEach(button => {
    if (button.dataset.jobId === chatNote.value) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  });
}

function appendChatMessage(who, text, html) {
  const content = el('div', { className: 'chat-content' });
  if (who === 'assistant' && html != null) content.innerHTML = html;
  else content.textContent = text;
  const message = el('div', { className: `chat-message ${who}` },
    el('strong', { className: 'chat-author', textContent: who === 'user' ? 'You' : 'Study assistant' }),
    content);
  chatLog.append(message);
  return message;
}

function updateChatComposer(thread) {
  const waiting = Boolean(thread?.pending || thread?.loading || thread?.saving);
  chatInput.disabled = !thread || thread.loading || thread.dirty;
  chatInput.readOnly = waiting;
  setBusy(chatSend, waiting);
  chatSend.disabled = !thread || waiting || thread.dirty || !thread.revision;
  chatStatus.classList.toggle('pending', waiting);
  chatStatus.textContent = thread?.loading ? 'Loading conversation…' : thread?.saving ? 'Saving conversation…' : waiting ? 'Waiting for the AI…' : thread?.error || '';
  $('#chat-save-retry').classList.toggle('hidden', !thread?.dirty || waiting);
  $('#chat-load-retry').classList.toggle('hidden', !thread || !!thread.revision || waiting);
  $('#chat-empty').classList.toggle('hidden', chatLog.hasChildNodes());
}

function showChatThread() {
  const id = chatNote.value;
  if (id && !chatThreads.has(id)) {
    const thread = { turns: [], draft: '', pending: '', error: '', loading: true, revision: '', dirty: false };
    chatThreads.set(id, thread);
    api(`/api/jobs/${encodeURIComponent(id)}/conversation`).then(saved => {
      thread.turns = saved.turns; thread.revision = saved.revision;
    }).catch(e => { thread.error = 'Could not load conversation: ' + e.message; })
      .finally(() => { thread.loading = false; if (chatNote.value === id && chatThreads.get(id) === thread) showChatThread(); });
  }
  const thread = chatThreads.get(id);
  chatLog.replaceChildren();
  for (const turn of thread?.turns || []) {
    appendChatMessage('user', turn.question);
    appendChatMessage('assistant', turn.answer, turn.html);
  }
  if (thread?.pending) appendChatMessage('user', thread.pending);
  chatInput.value = thread?.draft || '';
  updateChatComposer(thread);
  chatLog.parentElement.scrollTop = chatLog.parentElement.scrollHeight;
}

chatNote.onchange = () => { showChatThread(); markChatSelection(); };
chatRetry.onclick = loadChatNotes;
$('#chat-load-retry').onclick = () => { chatThreads.delete(chatNote.value); showChatThread(); };
chatInput.oninput = () => { chatThreads.get(chatNote.value).draft = chatInput.value; };
async function saveChatThread(id, thread) {
  try {
    const saved = await api(`/api/jobs/${encodeURIComponent(id)}/conversation`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: thread.revision, turns: thread.turns.map(({question, answer}) => ({question, answer})) }) });
    thread.revision = saved.revision; thread.dirty = false; thread.error = '';
  } catch (e) {
    thread.dirty = true; thread.error = 'Conversation not saved: ' + e.message;
  }
}
$('#chat-save-retry').onclick = async () => {
  const id = chatNote.value, thread = chatThreads.get(id);
  if (!thread || !thread.dirty) return;
  thread.saving = true; updateChatComposer(thread);
  await saveChatThread(id, thread); thread.saving = false;
  if (chatNote.value === id) updateChatComposer(thread);
};
window.addEventListener('beforeunload', e => {
  if (editorState?.dirty || editorState?.saving || [...chatThreads.values()].some(t => t.dirty || t.pending || t.saving)) { e.preventDefault(); e.returnValue = ''; }
});
$('#chat-form').onsubmit = async event => {
  event.preventDefault();
  const id = chatNote.value, thread = chatThreads.get(id), question = chatInput.value.trim();
  if (!thread || thread.pending) return;
  if (!question) {
    chatStatus.textContent = 'Enter a question first.';
    chatInput.focus();
    return;
  }
  const showing = () => chatNote.value === id && chatThreads.get(id) === thread;
  thread.pending = question;
  thread.error = '';
  thread.draft = chatInput.value = '';
  appendChatMessage('user', question);
  chatInput.focus({ preventScroll: true });
  updateChatComposer(thread);
  const transcript = chatLog.parentElement;
  transcript.scrollTop = transcript.scrollHeight;

  try {
    const history = thread.turns.slice(-8).map(turn => ({ question: turn.question, answer: [...turn.answer].slice(0, 12000).join('') }));
    const { answer, html } = await post(`/api/jobs/${encodeURIComponent(id)}/chat`, { question, history });
    thread.turns.push({ question, answer, html });
    thread.dirty = true;
    if (showing()) {
      const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 24;
      appendChatMessage('assistant', answer, html);
      if (atEnd) transcript.scrollTop = transcript.scrollHeight;
    }
    await saveChatThread(id, thread);
  } catch (e) {
    thread.draft = question;
    thread.error = e.message;
    if (showing()) {
      chatLog.lastElementChild.remove();
      chatInput.value = thread.draft;
    }
  } finally {
    thread.pending = '';
    if (showing()) updateChatComposer(thread);
  }
};

/* ---------------- boot ---------------- */
$('#today').textContent = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
}).format(new Date());
(async () => {
  await loadStatus(); fillSettingsForm(); fillOptionForm();
  const running = (await loadNoteJobs()).find(j => ['queued', 'running'].includes(j.status));
  if (running) watchJob(running.id, running.title);
  setInterval(() => loadStatus().catch(() => {}), 60000);
})();
