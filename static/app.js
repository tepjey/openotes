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
function fmtUsage(u) {
  if (!u || !u.calls) return null;
  const cost = Number(u.cost_usd || 0);
  const costStr = u.provider === 'openrouter'
    ? (cost > 0 && cost < 0.0001 ? '<$0.0001' : cost < 0.1 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`)
    : '$0.00 · Local';
  const tot = Number(u.total_tokens || 0);
  const tokStr = tot >= 1000 ? `${(tot / 1000).toFixed(1)}k tokens` : `${tot} tokens`;
  const tip = `${Number(u.prompt_tokens || 0).toLocaleString()} in · ${Number(u.completion_tokens || 0).toLocaleString()} out · ${u.calls} AI call${u.calls > 1 ? 's' : ''}`;
  return { text: `${costStr} · ${tokStr}`, tip };
}

function usagePill(u) {
  const info = fmtUsage(u);
  if (!info) return null;
  return el('span', { className: 'usage-pill', textContent: info.text, title: info.tip });
}

function setBusy(button, busy) {
  button.disabled = busy;
  if (busy) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

let status = null, files = [], activeJob = null, pollTimer = null, logPos = 0, viewing = null, editorState = null;

/* ---------------- motion & theme ---------------- */
document.documentElement.dataset.motion = 'expressive';
try { localStorage.removeItem('openotes.style'); } catch {}
let themeAnimTimer = null;
function applyTheme(dark, animate = false) {
  if (animate) {
    clearTimeout(themeAnimTimer);
    document.documentElement.classList.add('theme-anim');
    themeAnimTimer = setTimeout(() => document.documentElement.classList.remove('theme-anim'), 360);
  }
  if (dark) document.documentElement.dataset.theme = 'dark';
  else delete document.documentElement.dataset.theme;
  const t = $('#theme-toggle');
  if (t) t.checked = dark;
  try { localStorage.setItem('openotes.theme', dark ? 'dark' : 'light'); } catch {}
}
(() => {
  let dark = false;
  try { dark = localStorage.getItem('openotes.theme') === 'dark'; } catch {}
  applyTheme(dark, false);
  $('#theme-toggle')?.addEventListener('change', e => applyTheme(e.target.checked, true));
})();

/* ---------------- tabs ---------------- */
$$('.top-nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
$('#recent-all').onclick = () => {
  showTab('history');
  $('#history-heading').focus();
};
$('#system-pill').onclick = () => showTab('settings');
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
  $$('.tab').forEach(x => {
    const active = x.id === 'tab-' + name;
    x.classList.toggle('active', active);
    x.classList.remove('is-entering');
    if (active) {
      void x.offsetWidth;
      x.classList.add('is-entering');
      clearTimeout(x._enterTimer);
      x._enterTimer = setTimeout(() => x.classList.remove('is-entering'), 420);
    }
  });
  if (name === 'record') loadRecorderTab();
  else stopWindowAutoRefresh();
  if (name === 'history') loadHistory();
  if (name === 'chat') loadChatNotes();
  if (name === 'settings') { renderSystem(); loadDownloads(); }
  $('#sidebar')?.classList.remove('is-open');
  return true;
}

/* ---------------- status & settings ---------------- */
async function loadStatus(refresh = false) {
  status = await api('/api/status' + (refresh ? '?refresh=true' : ''));
  renderChips();
  const tools = Object.values(status.tools);
  const missing = tools.filter(v => !v).length;
  const pill = $('#system-pill'), txt = $('#system-pill-text');
  if (pill && txt) {
    pill.classList.toggle('warn', missing > 0);
    const prov = status.settings.provider === 'local' ? 'Local AI' : 'OpenRouter';
    txt.textContent = missing > 0
      ? `${missing} tool${missing > 1 ? 's' : ''} missing · Check Settings`
      : `System ready · ${prov}`;
  }
  const sysBtn = $('#sys-check-btn'), sysTxt = $('#sys-score-text');
  if (sysBtn && sysTxt) {
    const checks = [status.gpu?.name && status.gpu.name !== 'none detected', Boolean(status.parakeet_model), ...tools];
    const okCount = checks.filter(Boolean).length;
    sysBtn.classList.toggle('warn', okCount < checks.length);
    sysTxt.textContent = `System check · ${okCount}/${checks.length} ready`;
  }
  return status;
}
function chip(text, cls) { return el('span', { className: 'chip ' + cls, textContent: text }); }
function renderChips() {
  const c = $('#chips'); c.replaceChildren();
  const s = status, t = s.tools;
  c.append(chip('GPU: ' + s.gpu.name, s.gpu.name === 'none detected' ? 'warn' : 'ok'));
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
  if (s.asr_models) {
    Object.values(s.asr_models).forEach(m => row(m.label, m.downloaded ? 'downloaded' : `not yet (auto-downloads, ${m.detail})`));
  } else {
    row('Parakeet v2 model', s.parakeet_model ? 'downloaded' : 'not yet (auto-downloads, ~2.5 GB)');
  }
  Object.entries(s.tools).forEach(([k, v]) => row(k, v ? 'found' : 'MISSING', v ? 'st-done' : 'st-error'));
}
function fillSettingsForm() {
  const s = status.settings;
  $('#s_provider').value = s.provider;
  $('#s_or_model').value = s.openrouter_model;
  $('#s_or_effort').value = s.openrouter_effort || 'default';
  $('#s_local_url').value = s.local_url || 'http://127.0.0.1:11434/v1';
  $('#s_local_model').value = s.local_model || 'gemma3:12b';
  $('#s_delete_media').checked = Boolean(s.delete_uploaded_media);
  if ($('#s_yt_cookies')) $('#s_yt_cookies').value = s.yt_cookies_browser || 'none';
  if ($('#s_cookies_hint')) $('#s_cookies_hint').textContent = s.cookies_file_present ? '(cookies.txt saved)' : '';
  $('#s_clear_cookies')?.classList.toggle('hidden', !s.cookies_file_present);
  $('#s_keyhint').textContent = s.openrouter_key_set ? '(saved ' + s.openrouter_key_hint + ')' : '(not set)';
}
const DETAIL_HINTS = {
  concise: 'Best for quick revision & recaps — key points, definitions, and one example per idea.',
  standard: 'Best for everyday lectures — balanced explanations, definitions, and examples.',
  detailed: 'Best for exam prep & deep dives — thorough coverage, all examples, cases, and steps.',
};
const PARAKEET_LANGUAGES = [
  'English',
  ...[
    'Bulgarian', 'Croatian', 'Czech', 'Danish', 'Dutch', 'Estonian', 'Finnish',
    'French', 'German', 'Greek', 'Hungarian', 'Italian', 'Latvian', 'Lithuanian',
    'Maltese', 'Polish', 'Portuguese', 'Romanian', 'Russian', 'Slovak', 'Slovenian',
    'Spanish', 'Swedish', 'Ukrainian',
  ].sort((a, b) => a.localeCompare(b)),
];
const WHISPER_LANGUAGES = [
  'English',
  ...[
    'Afrikaans', 'Albanian', 'Amharic', 'Arabic', 'Armenian', 'Assamese', 'Azerbaijani',
    'Bashkir', 'Basque', 'Belarusian', 'Bengali', 'Bosnian', 'Bulgarian', 'Cantonese',
    'Catalan', 'Chinese', 'Croatian', 'Czech', 'Danish', 'Dutch', 'Estonian', 'Faroese',
    'Finnish', 'French', 'Galician', 'Georgian', 'German', 'Greek', 'Gujarati',
    'Haitian Creole', 'Hausa', 'Hawaiian', 'Hebrew', 'Hindi', 'Hungarian', 'Icelandic',
    'Indonesian', 'Italian', 'Japanese', 'Javanese', 'Kannada', 'Kazakh', 'Khmer',
    'Korean', 'Lao', 'Latin', 'Latvian', 'Lingala', 'Lithuanian', 'Luxembourgish',
    'Macedonian', 'Malagasy', 'Malay', 'Malayalam', 'Maltese', 'Maori', 'Marathi',
    'Mongolian', 'Myanmar', 'Nepali', 'Norwegian', 'Norwegian Nynorsk', 'Occitan',
    'Pashto', 'Persian', 'Polish', 'Portuguese', 'Punjabi', 'Romanian', 'Russian',
    'Sanskrit', 'Serbian', 'Shona', 'Sindhi', 'Sinhala', 'Slovak', 'Slovenian',
    'Somali', 'Spanish', 'Sundanese', 'Swahili', 'Swedish', 'Tagalog', 'Tajik',
    'Tamil', 'Tatar', 'Telugu', 'Thai', 'Tibetan', 'Turkish', 'Turkmen',
    'Ukrainian', 'Urdu', 'Uzbek', 'Vietnamese', 'Welsh', 'Yiddish', 'Yoruba',
  ].sort((a, b) => a.localeCompare(b)),
];
function syncDetailHint() {
  const elHint = $('#o_detail_hint');
  if (elHint) elHint.textContent = DETAIL_HINTS[$('#o_detail').value] || '';
}
function activeLanguages() {
  const m = $('#o_asr_model')?.value;
  return (m === 'whisper-large-v3' || m === 'malaysian-whisper-v3-turbo') ? WHISPER_LANGUAGES : PARAKEET_LANGUAGES;
}
function syncLanguageOptions(preferred) {
  const inp = $('#o_language'), countEl = $('#o_lang_count'), pillTxt = $('#lang-pill-text');
  if (!inp) return;
  const langs = activeLanguages();
  const keep = (preferred ?? inp.value) || 'English';
  inp.value = langs.includes(keep) ? keep : 'English';
  if (countEl) countEl.textContent = `(${langs.length} available)`;
  if (pillTxt) pillTxt.textContent = inp.value;
}
function syncModelHint() {
  const elHint = $('#o_model_hint'), wsLbl = $('#ws-model-label');
  const prov = $('#o_provider')?.value || 'openrouter';
  const cur = ($('#o_model')?.value || '').trim();
  if (wsLbl) wsLbl.textContent = cur || (prov === 'local' ? 'gemma3:12b' : 'Select model');
  if (!elHint) return;
  const rec = (RECOMMENDED_MODELS[prov] || []).find(m => m.id === cur);
  if (rec) {
    elHint.textContent = `${rec.tier}${rec.price ? ' · ' + rec.price : ''} — ${rec.why}`;
  } else {
    elHint.textContent = prov === 'openrouter'
      ? 'Click to browse models & high-value picks (Artificial Analysis Index / price).'
      : 'Click to pick a local Ollama or LM Studio model.';
  }
}
function fillOptionForm() {
  const s = status.settings;
  $('#o_provider').value = s.provider; syncModelField();
  $('#o_detail').value = s.detail; syncDetailHint();
  $('#o_transcript').value = s.transcript_mode; $('#o_asr_model').value = s.asr_model || 'parakeet-v3'; $('#o_vision').value = s.vision_backend;
  if ($('#o_asr_lang')) $('#o_asr_lang').value = s.asr_language || 'auto';
  if ($('#o_diarize')) $('#o_diarize').checked = s.diarize !== false;
  syncLanguageOptions(s.language);
  $('#o_mode').value = s.output_mode || 'auto'; $('#o_style').value = s.note_style || 'auto'; $('#o_ts').checked = s.timestamps !== false;
  $('#o_analyze').checked = s.analyze_visuals; $('#o_shots').checked = s.include_screenshots; $('#o_quiz').checked = s.add_quiz;
  $$('.o_fmt').forEach(c => { if (c.value !== 'md') c.checked = s.formats.includes(c.value); });
  syncAutoFormatFromMode();
  syncAutoStyleFromStyle();
  updateLaunchSummary();
  updateStartButton();
}
const SUPPORTED_EXTS = new Set(['mp4','mkv','webm','mov','avi','m4v','mp3','wav','m4a','aac','flac','ogg','opus','pptx','pdf']);
function invalidLinkReason(raw) {
  const s = raw.trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || !u.hostname.includes('.')) {
      return `Invalid link "${s}". Paste a full http(s):// video URL.`;
    }
    return '';
  } catch {
    return `Invalid link "${s}". Paste a full http(s):// video URL.`;
  }
}
function validateUrls() {
  const lines = ($('#urls')?.value || '').split('\n').map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const err = invalidLinkReason(line);
    if (err) return { validCount: 0, error: err };
  }
  return { validCount: lines.length, error: '' };
}
function updateStartButton() {
  const btn = $('#start');
  if (!btn) return;
  const { validCount, error } = validateUrls();
  btn.disabled = Boolean(error) || (validCount === 0 && files.length === 0);
}
function syncAutoFormatFromMode() {
  const toggle = $('#auto-format-toggle'), wrap = $('#inline-mode-wrap'), sel = $('#inline_mode'), oMode = $('#o_mode');
  if (!toggle || !wrap || !sel || !oMode) return;
  const isAuto = oMode.value === 'auto';
  toggle.checked = isAuto;
  wrap.classList.toggle('hidden', isAuto);
  if (!isAuto) sel.value = oMode.value;
}
const STYLE_ITEMS = [
  { id: 'auto', name: 'Auto (AI picks per input)', badge: 'Recommended', desc: 'AI inspects your video or slides and automatically chooses the best note-taking method.' },
  { id: 'cornell', name: 'Cornell', badge: 'Lectures & exam review', desc: '2-column Cue/Recall prompts + Notes table with a 3–5 sentence summary.' },
  { id: 'outline', name: 'Outline', badge: 'Structured talks & SOPs', desc: 'Indented hierarchy (Main ideas → Supporting points → Evidence).' },
  { id: 'mapping', name: 'Mapping / Mind Map', badge: 'Systems & brainstorms', desc: 'Central concept branching into subtopics and cross-links.' },
  { id: 'charting', name: 'Charting', badge: 'Comparisons & lists', desc: 'Structured comparison table with labeled columns and scannable rows.' },
  { id: 'sentence', name: 'Sentence', badge: 'Fast / dense talks', desc: 'Numbered sequential thoughts with [?] and [->] follow-up markers.' },
  { id: 'zettelkasten', name: 'Zettelkasten', badge: 'Research & theory', desc: 'Atomic, self-contained idea cards with [[links]] and a cluster index.' },
  { id: 'boxing', name: 'Boxing', badge: 'Workshops & slides', desc: 'Self-contained topic cards (Key point, Evidence, Open question, Action).' },
  { id: 'flow', name: 'Flow Notes', badge: 'Critiques & intuition', desc: 'Concept-first synthesis using -> causal arrows, analogies & questions.' },
  { id: 'qec', name: 'Q/E/C', badge: 'Argument-driven talks', desc: 'Question → Evidence → Conclusion blocks for conceptual reasoning.' },
  { id: 'evergreen', name: 'Evergreen Notes', badge: 'Reusable principles', desc: 'Declarative claim-titled notes written in your own words with [[links]].' },
  { id: 'para', name: 'PARA', badge: 'Projects & planning', desc: 'Sorted by actionability into Projects, Areas, Resources, and Archive.' },
];
const STYLE_DESCRIPTIONS = Object.fromEntries(STYLE_ITEMS.map(x => [x.id, x.desc]));
function persistNoteStyle(val) {
  if (status?.settings) status.settings.note_style = val;
  post('/api/settings', { note_style: val }).catch(() => {});
}
function syncStyleHint() {
  const v = $('#o_style')?.value || 'auto';
  const h = $('#o_style_hint');
  if (h) h.textContent = STYLE_DESCRIPTIONS[v] || '';
  const btnTxt = $('#o_style_text');
  if (btnTxt) btnTxt.textContent = v === 'auto' ? 'Auto (AI picks per input)' : (STYLE_LABELS[v] || 'Outline');
}
function syncAutoStyleFromStyle() {
  const toggle = $('#auto-style-toggle'), pill = $('#style-pill'), pillTxt = $('#style-pill-text'), oStyle = $('#o_style');
  if (!toggle || !oStyle) return;
  const isAuto = oStyle.value === 'auto';
  toggle.checked = isAuto;
  if (pill) pill.classList.toggle('hidden', isAuto);
  if (!isAuto && pillTxt) pillTxt.textContent = STYLE_LABELS[oStyle.value] || 'Outline';
  syncStyleHint();
}
function updateLaunchSummary() {
  const elSum = $('#launch-summary');
  if (!elSum) return;
  const prov = $('#o_provider').value === 'local' ? 'Local AI' : 'OpenRouter';
  const asrVal = $('#o_asr_model').value;
  const asrName = asrVal === 'whisper-large-v3' ? 'Whisper v3' : (asrVal === 'malaysian-whisper-v3-turbo' ? 'Malaysian Whisper' : 'Parakeet v3');
  const tMode = $('#o_transcript').value;
  const hasUrls = Boolean($('#urls')?.value.trim()), hasFiles = files.length > 0;
  const stt = tMode === 'captions' ? 'Video captions' : tMode === 'auto' ? (hasFiles && !hasUrls ? asrName : hasUrls && !hasFiles ? `Auto (Captions → ${asrName})` : 'Auto STT') : asrName;
  const detail = $('#o_detail').selectedOptions[0]?.textContent || 'Standard';
  const modeVal = $('#o_mode').value;
  const mode = modeVal === 'auto' ? 'Auto format' : (MODE_LABELS[modeVal] || $('#inline_mode')?.selectedOptions[0]?.textContent || 'Notes');
  const styleVal = $('#o_style')?.value || 'auto';
  const style = styleVal === 'auto' ? 'Auto style' : (STYLE_LABELS[styleVal] || 'Outline');
  const fmts = [...$$('.o_fmt').filter(c => c.checked && c.value !== 'md').map(c => c.value.toUpperCase()), 'MD'];
  elSum.textContent = modeVal === 'transcribe_only'
    ? `${stt} · Transcribe only · ${fmts.join(' + ')}`
    : `${prov} · ${stt} · ${detail} · ${mode} · ${style} · ${fmts.join(' + ')}`;
  const startBtn = $('#start');
  if (startBtn && startBtn.firstChild?.nodeType === Node.TEXT_NODE) {
    startBtn.firstChild.textContent = modeVal === 'transcribe_only' ? 'Transcribe ' : 'Generate notes ';
  }
}
const VIZ_FORMATS = [
  { id: 'auto', label: 'Auto', sample: '[00:12] AI inspects recording & picks best format automatically' },
  { id: 'lecture_notes', label: 'Lecture notes', sample: '[00:12] Concept explanation, definitions & worked examples' },
  { id: 'lecture_summary', label: 'Lecture summary', sample: '[00:12] Core takeaways, key terms & main thesis' },
  { id: 'meeting_minutes', label: 'Meeting minutes', sample: '[00:12] Attendees, decisions made & owner/due-date actions' },
  { id: 'instructions_assignments', label: 'Instructions', sample: '[00:12] Exact deliverables, rubric rules & submission deadline' },
  { id: 'workshop_walkthrough', label: 'Workshop', sample: '[00:12] Step-by-step commands, settings & pitfalls' },
  { id: 'transcribe_only', label: 'Transcribe only', sample: '[00:12] Speaker 1: Verbatim transcript with auto-detected speakers' },
];
const VIZ_STYLE_MOCKUPS = {
  auto: `<div class="viz-callout"><strong>Auto Style:</strong> AI matches the layout to your input (e.g. <em>Charting</em> for comparisons, <em>Cornell</em> for lectures, <em>Outline</em> for structured talks).</div>
         <table class="viz-table"><tr><th>Input Type</th><th>AI Picks</th></tr><tr><td>University lecture</td><td>Cornell / Outline</td></tr><tr><td>Ranked list / comparison</td><td>Charting</td></tr><tr><td>Workshop / demo</td><td>Boxing / Outline</td></tr></table>`,
  cornell: `<table class="viz-table"><tr><th style="width:34%">Cue / Recall Prompt</th><th>Notes</th></tr><tr><td><b>How does attention scale?</b></td><td>Computes weighted relevance across all tokens; quadratic cost in sequence length.</td></tr><tr><td><b>Key tradeoff?</b></td><td>Parallel training speed vs. memory footprint on long contexts.</td></tr></table>
            <div class="viz-callout"><strong>Summary (3–5 sentences):</strong> Self-attention links any two tokens directly, enabling parallelization at the cost of O(n²) memory.</div>`,
  outline: `<ol class="viz-list" style="list-style:upper-roman"><li><b>Core Architecture</b><ol class="viz-list" style="list-style:upper-alpha"><li>Encoder–Decoder stack<ol class="viz-list"><li>Multi-head attention layer</li><li>Position-wise feed-forward block</li></ol></li></ol></li></ol>`,
  mapping: `<pre class="viz-tree">Central Concept: Neural Scaling
├── Data Quality ──► Deduplication &amp; filtering
├── Model Size   ──► Compute-optimal Chinchilla ratio
└── Cross-link: Better data &lt;-&gt; smaller model needed</pre>`,
  charting: `<table class="viz-table"><tr><th>Method</th><th>Best For</th><th>Recall</th></tr><tr><td>Cornell</td><td>Exam courses</td><td>High</td></tr><tr><td>Charting</td><td>Comparisons &amp; lists</td><td>High</td></tr><tr><td>Q/E/C</td><td>Arguments</td><td>High</td></tr></table>`,
  sentence: `<ol class="viz-list"><li>Every new fact or concept is captured on its own numbered line.</li><li><b>[?]</b> How does this compare to the baseline benchmark?</li><li><b>[-&gt;]</b> Follow up with Lecture 9 slides for worked examples.</li></ol>`,
  zettelkasten: `<div class="viz-grid2"><div class="viz-card"><strong>[Z1] Atomic Idea</strong>One self-contained claim in your own words.<br><em>Links: [[Z2]]</em></div><div class="viz-card"><strong>[Z2] Supporting Evidence</strong>Source-cited example [04:15] connecting back.<br><em>Links: [[Z1]]</em></div></div>`,
  boxing: `<div class="viz-grid2"><div class="viz-card"><strong>Box 1 · Core Concept</strong><b>Key point:</b> Main idea<br><b>Evidence:</b> Example [02:10]<br><b>Action:</b> Review formula</div><div class="viz-card"><strong>Box 2 · Pitfalls</strong><b>Key point:</b> Common mistake<br><b>Question:</b> Edge case?<br><b>Action:</b> Test locally</div></div>`,
  flow: `<div class="viz-callout"><b>Trigger</b> -&gt; Mechanism -&gt; Outcome<br><em>[Intuition]:</em> Think of it like caching hot paths.<br><em>[?]:</em> What happens when cache misses?</div>`,
  qec: `<div class="viz-card"><strong>Question:</strong> Why did the architecture replace RNNs?<br><strong>Evidence:</strong> Sequential steps block GPU parallelism [03:20].<br><strong>Conclusion:</strong> Attention removes recurrence for parallel training.</div>`,
  evergreen: `<div class="viz-card"><strong>Claim: Retrieval practice beats passive re-reading</strong>Written as a reusable principle in your own words, citing [05:40] and linked to <em>[[Active Recall Cues]]</em>.</div>`,
  para: `<div class="viz-grid2"><div class="viz-card"><strong>Projects</strong>Submit lab by Friday</div><div class="viz-card"><strong>Areas</strong>Weekly code review standard</div><div class="viz-card"><strong>Resources</strong>Reference benchmarks</div><div class="viz-card"><strong>Archive</strong>Completed Q1 notes</div></div>`,
};
function renderStyleVisualizer() {
  const fWrap = $('#viz-format-pills'), sWrap = $('#viz-style-pills');
  if (fWrap && !fWrap.children.length) {
    VIZ_FORMATS.forEach(f => {
      const b = el('button', {
        type: 'button', className: 'viz-pill', textContent: f.label,
        onclick: () => {
          $('#o_mode').value = f.id;
          syncAutoFormatFromMode();
          syncPresetButtons();
          updateLaunchSummary();
        },
      });
      b.dataset.vizMode = f.id;
      b.setAttribute('aria-pressed', 'false');
      fWrap.append(b);
    });
  }
  if (sWrap && !sWrap.children.length) {
    STYLE_ITEMS.forEach(s => {
      const b = el('button', {
        type: 'button', className: 'viz-pill',
        textContent: s.id === 'auto' ? 'Auto' : s.name,
        onclick: () => {
          $('#o_style').value = s.id;
          syncAutoStyleFromStyle();
          syncPresetButtons();
          updateLaunchSummary();
          persistNoteStyle(s.id);
        },
      });
      b.dataset.vizStyle = s.id;
      b.setAttribute('aria-pressed', 'false');
      sWrap.append(b);
    });
  }
}
function syncPresetButtons() {
  renderStyleVisualizer();
  const modeVal = $('#o_mode')?.value || 'auto';
  const styleVal = $('#o_style')?.value || 'auto';
  $$('[data-viz-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.vizMode === modeVal)));
  $$('[data-viz-style]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.vizStyle === styleVal)));
  const fObj = VIZ_FORMATS.find(f => f.id === modeVal) || VIZ_FORMATS[0];
  const sObj = STYLE_ITEMS.find(s => s.id === styleVal) || STYLE_ITEMS[0];
  const modeLabel = modeVal === 'auto' ? 'Auto format' : fObj.label;
  const styleLabel = styleVal === 'auto' ? 'Auto style' : sObj.name;
  const badge = $('#viz-active-badge'), title = $('#viz-doc-title'), meta = $('#viz-doc-meta'), body = $('#viz-doc-body');
  if (badge) badge.textContent = `${modeLabel} · ${styleLabel}`;
  if (title) title.textContent = `${modeLabel} in ${styleLabel} layout`;
  if (meta) meta.textContent = sObj.badge;
  if (body) {
    body.innerHTML = `<div class="viz-timeline"><b>What happened:</b> ${fObj.sample}</div>` + (VIZ_STYLE_MOCKUPS[styleVal] || VIZ_STYLE_MOCKUPS.outline);
  }
}
$('#auto-format-toggle')?.addEventListener('change', () => {
  const on = $('#auto-format-toggle').checked;
  if (on) {
    $('#o_mode').value = 'auto';
  } else {
    $('#o_mode').value = $('#inline_mode')?.value || 'lecture_notes';
  }
  syncAutoFormatFromMode();
  syncPresetButtons();
  updateLaunchSummary();
});
$('#inline_mode')?.addEventListener('change', () => {
  $('#o_mode').value = $('#inline_mode').value;
  syncPresetButtons();
  updateLaunchSummary();
});
$('#o_mode')?.addEventListener('change', () => { syncAutoFormatFromMode(); syncPresetButtons(); });
$('#auto-style-toggle')?.addEventListener('change', () => {
  const cur = $('#o_style').value;
  const next = $('#auto-style-toggle').checked ? 'auto' : (cur && cur !== 'auto' ? cur : 'outline');
  $('#o_style').value = next;
  syncAutoStyleFromStyle();
  syncPresetButtons();
  updateLaunchSummary();
  persistNoteStyle(next);
});
$('#style-pill')?.addEventListener('click', () => openStylePopup($('#o_style')));
$('#o_style_btn')?.addEventListener('click', () => openStylePopup($('#o_style')));
$('#o_style')?.addEventListener('change', () => {
  syncAutoStyleFromStyle();
  syncPresetButtons();
  updateLaunchSummary();
  persistNoteStyle($('#o_style').value);
});
$('#urls')?.addEventListener('input', () => {
  const msg = $('#startmsg');
  const { error } = validateUrls();
  if (msg && !msg.classList.contains('pending')) {
    msg.className = 'msg';
    msg.textContent = error;
  }
  updateStartButton();
  updateLaunchSummary();
});
$('#o_detail')?.addEventListener('change', syncDetailHint);
$('#o_asr_model')?.addEventListener('change', () => syncLanguageOptions());
$('#o_model')?.addEventListener('change', syncModelHint);
$('#o_model')?.addEventListener('input', syncModelHint);
['#o_provider', '#o_model', '#o_detail', '#o_transcript', '#o_asr_model', '#o_asr_lang', '#o_mode', '#o_quiz', '#o_diarize'].forEach(id =>
  $(id)?.addEventListener('change', () => { syncPresetButtons(); updateLaunchSummary(); })
);
$$('.o_fmt').forEach(c => c.addEventListener('change', updateLaunchSummary));
function syncModelField() {
  const s = status.settings, p = $('#o_provider').value;
  if (p === 'local') {
    $('#o_model').value = s.local_model || 'gemma3:12b';
    $('#o_model').placeholder = 'e.g. gemma3:12b / qwen3:8b';
  } else {
    $('#o_model').value = s.openrouter_model;
    $('#o_model').placeholder = 'provider/model-name';
  }
  syncModelHint();
}
$('#o_provider').onchange = syncModelField;

$('#s_save').onclick = async () => {
  const body = { provider: $('#s_provider').value,
    openrouter_model: $('#s_or_model').value.trim(),
    openrouter_effort: $('#s_or_effort').value,
    local_url: $('#s_local_url').value.trim() || 'http://127.0.0.1:11434/v1',
    local_model: $('#s_local_model').value.trim() || 'gemma3:12b',
    yt_cookies_browser: $('#s_yt_cookies')?.value || 'none',
    delete_uploaded_media: $('#s_delete_media').checked };
  const k = $('#s_key').value.trim(); if (k) body.openrouter_api_key = k;
  const button = $('#s_save'), msg = $('#s_msg');
  if (body.provider === 'openrouter' && !k && !status?.settings?.openrouter_key_set) {
    msg.className = 'msg';
    msg.textContent = 'Enter your OpenRouter API key first, or switch Default AI to Local AI (Ollama).';
    $('#s_key')?.focus();
    return;
  }
  setBusy(button, true);
  msg.className = 'msg pending'; msg.textContent = 'Saving defaults…';
  try {
    await post('/api/settings', body); $('#s_key').value = ''; await loadStatus(true); fillSettingsForm(); fillOptionForm(); renderSystem();
    msg.className = 'msg ok';
    if (k) {
      msg.textContent = 'OpenRouter key saved! Pick your preferred AI model above (DeepSeek V4.1 Flash is recommended for best value).';
      $('#s_or_model')?.focus();
    } else {
      msg.textContent = 'Saved.';
    }
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(button, false); }
};
$('#s_upload_cookies')?.addEventListener('click', () => $('#s_cookies_file')?.click());
$('#s_cookies_file')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  const fd = new FormData();
  fd.append('file', f);
  try {
    await api('/api/settings/cookies', { method: 'POST', body: fd });
    await loadStatus(true);
    fillSettingsForm();
    const msg = $('#s_msg');
    if (msg) { msg.className = 'msg ok'; msg.textContent = 'cookies.txt uploaded and selected.'; }
  } catch (err) {
    const msg = $('#s_msg');
    if (msg) { msg.className = 'msg err'; msg.textContent = err.message; }
  }
});
$('#s_clear_cookies')?.addEventListener('click', async () => {
  await api('/api/settings/cookies', { method: 'DELETE' });
  await loadStatus(true);
  fillSettingsForm();
});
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
  await loadModelsFor('openrouter', $('#s_loadmodels'), $('#s_msg'), true);
  openModelPopup($('#s_or_model'), 'openrouter');
};
$('#s_loadlocalmodels').onclick = async () => {
  await loadModelsFor('local', $('#s_loadlocalmodels'), $('#s_msg'), true);
  openModelPopup($('#s_local_model'), 'local');
};

/* ---------------- searchable model-picker popup ---------------- */
const RECOMMENDED_MODELS = {
  openrouter: [
    { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', vision: true, tier: 'Best Value', price: '$0.02 / $0.20 /M', why: 'Highest intelligence-per-dollar for full lectures & slides at ultra-low cost.' },
    { id: 'anthropic/claude-haiku-5.5', name: 'Claude Haiku 5.5', vision: true, tier: 'Clean Notes', price: '$0.10 / $0.50 /M', why: 'Crisp structure, strong instruction following & slide reading at budget pricing.' },
    { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna', vision: true, tier: 'Fast & Reliable', price: '$0.10 / $0.50 /M', why: 'Great everyday speed, clean summaries, and Q&A without frontier pricing.' },
    { id: 'qwen/qwen3.8-flash', name: 'Qwen 3.8 Flash', vision: true, tier: 'STEM & Multilingual', price: '$0.15 / $0.47 /M', why: 'Strong math, code & non-English lecture notes with vision support.' },
    { id: 'openai/gpt-6.1-terra', name: 'GPT-6.1 Terra', vision: true, tier: 'High Intelligence', price: '$1.00 / $5.00 /M', why: 'Near-flagship reasoning for dense technical courses & complex diagrams.' },
    { id: 'google/gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', vision: true, tier: 'Long Context', price: '$1.50 / $7.50 /M', why: 'High accuracy on multi-hour recordings and slide-heavy lectures.' },
  ],
  local: [
    { id: 'gemma3:12b', name: 'Gemma 3 12B', vision: true, tier: 'Best All-Round', price: 'Free · Local', why: 'Strongest local notes + slide vision quality on 12–16 GB VRAM.' },
    { id: 'gemma3:4b', name: 'Gemma 3 4B', vision: true, tier: 'Lightweight', price: 'Free · Local', why: 'Fast vision + text for laptops or 4–8 GB VRAM GPUs.' },
    { id: 'qwen3:8b', name: 'Qwen 3 8B', vision: false, tier: 'Fast Text', price: 'Free · Local', why: 'Strong structured text & STEM reasoning on 8 GB+ VRAM.' },
    { id: 'qwen2.5vl:7b', name: 'Qwen 2.5 VL 7B', vision: true, tier: 'Slide Vision', price: 'Free · Local', why: 'Dedicated local OCR & diagram understanding.' },
  ],
};
const MODEL_STARTERS = RECOMMENDED_MODELS;
const MODEL_GROUP_LABEL = { openrouter: 'OpenRouter', local: 'Local (Ollama / LM Studio)' };
const modelCache = { openrouter: null, local: null };
let mpState = { mode: 'model', input: null, provider: 'openrouter', freeOnly: false, visionOnly: false, activeIdx: -1, loading: false, error: '' };

async function loadModelsFor(provider, busyBtn = null, statusEl = null, force = false) {
  if (!force && modelCache[provider]) return;
  mpState.loading = true; mpState.error = '';
  if (busyBtn) setBusy(busyBtn, true);
  if (statusEl) { statusEl.className = 'msg pending'; statusEl.textContent = 'Loading models…'; }
  try {
    let ms;
    if (provider === 'openrouter') {
      ms = await api('/api/openrouter/models');
    } else {
      const url = ($('#s_local_url')?.value || status?.settings?.local_url || 'http://127.0.0.1:11434/v1').trim();
      ms = await api('/api/local/models?url=' + encodeURIComponent(url));
    }
    modelCache[provider] = ms;
    if (statusEl) { statusEl.className = 'msg ok'; statusEl.textContent = ms.length + ' model(s) loaded.'; }
  } catch (e) {
    mpState.error = e.message;
    if (statusEl) { statusEl.className = 'msg'; statusEl.textContent = e.message; }
  } finally {
    mpState.loading = false;
    if (busyBtn) setBusy(busyBtn, false);
    if (!$('#model-backdrop').classList.contains('hidden') && mpState.provider === provider) renderModelPopup();
  }
}

function openModelPopup(input, provider) {
  mpState.mode = 'model';
  mpState.input = input;
  mpState.provider = provider;
  mpState.freeOnly = false;
  mpState.visionOnly = false;
  mpState.activeIdx = -1;
  mpState.error = '';
  const isOR = provider === 'openrouter';
  $('#model-popup').setAttribute('aria-label', 'Select model');
  $('#mp-search').placeholder = 'Search models';
  $('#mp-free').classList.toggle('hidden', !isOR);
  $('#mp-vision').classList.toggle('hidden', !isOR);
  $('#mp-refresh').classList.remove('hidden');
  $('#mp-free').setAttribute('aria-pressed', 'false');
  $('#mp-vision').setAttribute('aria-pressed', 'false');
  $('#mp-search').value = '';
  $('#model-backdrop').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderModelPopup();
  $('#mp-search').focus();
  if (!modelCache[provider]) loadModelsFor(provider);
}

function openLanguagePopup(input) {
  mpState.mode = 'language';
  mpState.input = input;
  mpState.activeIdx = -1;
  mpState.error = '';
  $('#model-popup').setAttribute('aria-label', 'Select language');
  $('#mp-search').placeholder = 'Search languages';
  $('#mp-free').classList.add('hidden');
  $('#mp-vision').classList.add('hidden');
  $('#mp-refresh').classList.add('hidden');
  $('#mp-search').value = '';
  $('#model-backdrop').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderModelPopup();
  $('#mp-search').focus();
}

function openStylePopup(input) {
  mpState.mode = 'style';
  mpState.input = input;
  mpState.activeIdx = -1;
  mpState.error = '';
  $('#model-popup').setAttribute('aria-label', 'Select note style');
  $('#mp-search').placeholder = 'Search note styles';
  $('#mp-free').classList.add('hidden');
  $('#mp-vision').classList.add('hidden');
  $('#mp-refresh').classList.add('hidden');
  $('#mp-search').value = '';
  $('#model-backdrop').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderModelPopup();
  $('#mp-search').focus();
}

function closeModelPopup() {
  $('#model-backdrop').classList.add('hidden');
  if ($('#options-backdrop')?.classList.contains('hidden') ?? true) document.body.style.overflow = '';
  mpState.input = null;
}

function renderModelPopup() {
  const list = $('#mp-list'); list.replaceChildren();
  const q = $('#mp-search').value.trim().toLowerCase();
  const cur = (mpState.input?.value || '').trim();
  if (mpState.mode === 'style') {
    list.append(el('div', { className: 'mp-group', textContent: 'Choose a note-taking method' }));
    const matches = STYLE_ITEMS.filter(s => !q || s.name.toLowerCase().includes(q) || s.badge.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q));
    if (!matches.length) {
      list.append(el('div', { className: 'mp-empty', textContent: 'No note styles match your search.' }));
      return;
    }
    matches.forEach((s, idx) => {
      const sel = s.id === cur;
      list.append(el('button', {
        type: 'button', role: 'option',
        className: 'mp-item is-rec' + (sel ? ' is-selected' : '') + (idx === mpState.activeIdx ? ' is-active' : ''),
        'aria-selected': sel ? 'true' : 'false',
        onclick: () => selectModel(s.id),
      },
      el('div', { className: 'mp-rec' },
        el('div', { className: 'mp-main' },
          el('span', { className: 'mp-check', textContent: sel ? '✓' : '' }),
          el('span', { className: 'mp-name', textContent: s.name }),
          el('span', { className: 'mp-badge tier', textContent: s.badge })),
        el('div', { className: 'mp-why', textContent: s.desc }))));
    });
    return;
  }
  if (mpState.mode === 'language') {
    const langs = activeLanguages();
    const sttVal = $('#o_asr_model')?.value;
    const sttName = sttVal === 'whisper-large-v3' ? 'Whisper Large v3' : (sttVal === 'malaysian-whisper-v3-turbo' ? 'Malaysian Whisper v3 Turbo' : 'Parakeet TDT 0.6B v3');
    list.append(el('div', { className: 'mp-group', textContent: `${sttName} · ${langs.length} supported languages` }));
    const matches = langs.filter(l => !q || l.toLowerCase().includes(q));
    if (!matches.length) {
      list.append(el('div', { className: 'mp-empty', textContent: 'No languages match your search.' }));
      return;
    }
    matches.forEach((lang, idx) => {
      list.append(el('button', {
        type: 'button', role: 'option',
        className: 'mp-item' + (lang === cur ? ' is-selected' : '') + (idx === mpState.activeIdx ? ' is-active' : ''),
        'aria-selected': lang === cur ? 'true' : 'false',
        onclick: () => selectModel(lang),
      }, el('span', { className: 'mp-main' }, el('span', { className: 'mp-check', textContent: lang === cur ? '✓' : '' }), el('span', { className: 'mp-name', textContent: lang }))));
    });
    return;
  }
  const recs = (RECOMMENDED_MODELS[mpState.provider] || []).filter(m => {
    if (mpState.freeOnly && !m.id.endsWith(':free')) return false;
    if (mpState.visionOnly && !m.vision) return false;
    if (!q) return true;
    return m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q) || (m.why || '').toLowerCase().includes(q) || (m.tier || '').toLowerCase().includes(q);
  });
  const recIds = new Set(recs.map(m => m.id));
  const raw = modelCache[mpState.provider] || [];
  let items = raw.filter(m => {
    if (recIds.has(m.id)) return false;
    if (mpState.freeOnly && !m.id.endsWith(':free')) return false;
    if (mpState.visionOnly && !m.vision) return false;
    if (!q) return true;
    return m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q);
  });
  const totalMatches = items.length;
  items = items.slice(0, 120);

  let optionIdx = 0;
  const addItem = (m, isRec = false) => {
    const idx = optionIdx++;
    const badges = [];
    if (isRec && m.tier) badges.push(el('span', { className: 'mp-badge tier', textContent: m.tier }));
    if (isRec && m.price) badges.push(el('span', { className: 'mp-badge price', textContent: m.price }));
    if (m.id.endsWith(':free')) badges.push(el('span', { className: 'mp-badge free', textContent: 'Free' }));
    if (m.vision && mpState.provider === 'openrouter') badges.push(el('span', { className: 'mp-badge', textContent: 'Vision' }));
    const label = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
    const textCol = el('span', { className: 'mp-textcol' },
      el('span', { className: 'mp-name', textContent: label }),
      isRec && m.why ? el('span', { className: 'mp-why', textContent: m.why }) : ''
    );
    const btn = el('button', {
      type: 'button', role: 'option',
      className: 'mp-item' + (isRec ? ' is-rec' : '') + (m.id === cur ? ' is-selected' : '') + (idx === mpState.activeIdx ? ' is-active' : ''),
      'aria-selected': m.id === cur ? 'true' : 'false',
      onclick: () => selectModel(m.id),
    }, el('span', { className: 'mp-main' }, el('span', { className: 'mp-check', textContent: m.id === cur ? '✓' : '' }), textCol), el('span', { className: 'mp-badges' }, ...badges));
    list.append(btn);
  };

  if (recs.length) {
    list.append(el('div', {
      className: 'mp-group',
      textContent: mpState.provider === 'openrouter'
        ? 'Recommended · High Artificial Analysis Index & Low Price'
        : 'Recommended · Best Local Quality & Speed',
    }));
    recs.forEach(m => addItem(m, true));
  }

  if (modelCache[mpState.provider] || mpState.loading || mpState.error) {
    list.append(el('div', { className: 'mp-group', textContent: 'All ' + (MODEL_GROUP_LABEL[mpState.provider] || mpState.provider) + ' models' }));
  }
  if (mpState.loading && !modelCache[mpState.provider]) {
    list.append(el('div', { className: 'mp-empty', textContent: 'Loading full model list…' }));
  } else if (mpState.error && !modelCache[mpState.provider]) {
    list.append(el('div', { className: 'mp-empty', textContent: 'Could not load full list (' + mpState.error + ')' }));
  }

  if (!recs.length && !items.length && !mpState.loading) {
    list.append(el('div', { className: 'mp-empty', textContent: 'No models match the current filter.' }));
  }
  items.forEach(m => addItem(m, false));

  if (totalMatches > 120) {
    list.append(el('div', { className: 'mp-empty', textContent: `Showing 120 of ${totalMatches} matches — type to narrow down.` }));
  }
  const rawQuery = $('#mp-search').value.trim();
  if (rawQuery && !recs.some(m => m.id.toLowerCase() === q) && !items.some(m => m.id.toLowerCase() === q)) {
    list.append(el('button', {
      type: 'button', role: 'option', className: 'mp-item',
      onclick: () => selectModel(rawQuery),
    }, el('span', { className: 'mp-name', textContent: `+ Use "${rawQuery}"` })));
  }
}

function selectModel(id) {
  if (mpState.input) {
    mpState.input.value = id;
    if (mpState.input.id === 'o_language') {
      const pillTxt = $('#lang-pill-text');
      if (pillTxt) pillTxt.textContent = id;
    } else if (mpState.input.id === 'o_model') {
      syncModelHint();
    }
    mpState.input.dispatchEvent(new Event('change', { bubbles: true }));
    if (mpState.input.offsetParent !== null) mpState.input.focus();
  }
  closeModelPopup();
}

function bindModelInput(input, getProvider) {
  input.addEventListener('click', () => openModelPopup(input, getProvider()));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || (e.key === 'Enter' && $('#model-backdrop').classList.contains('hidden'))) {
      e.preventDefault();
      openModelPopup(input, getProvider());
    }
  });
}
bindModelInput($('#o_model'), () => $('#o_provider').value);
bindModelInput($('#s_or_model'), () => 'openrouter');
bindModelInput($('#s_local_model'), () => 'local');
$('#o_language')?.addEventListener('click', () => openLanguagePopup($('#o_language')));
$('#o_language')?.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || (e.key === 'Enter' && $('#model-backdrop').classList.contains('hidden'))) {
    e.preventDefault();
    openLanguagePopup($('#o_language'));
  }
});
$$('.mp-trigger').forEach(btn => {
  btn.onclick = e => {
    e.stopPropagation();
    const lpId = btn.dataset.lpFor;
    if (lpId) {
      const inp = $('#' + lpId);
      if (!$('#model-backdrop').classList.contains('hidden') && mpState.input === inp) closeModelPopup();
      else openLanguagePopup(inp);
      return;
    }
    const id = btn.dataset.mpFor;
    const inp = $('#' + id);
    const prov = id === 'o_model' ? $('#o_provider').value : (id === 's_local_model' ? 'local' : 'openrouter');
    if (!$('#model-backdrop').classList.contains('hidden') && mpState.input === inp) closeModelPopup();
    else openModelPopup(inp, prov);
  };
});
$('#mp-search').oninput = () => { mpState.activeIdx = -1; renderModelPopup(); };
$('#mp-search').onkeydown = e => {
  const opts = $$('#mp-list .mp-item');
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeModelPopup(); }
  else if (e.key === 'ArrowDown' && opts.length) {
    e.preventDefault(); mpState.activeIdx = (mpState.activeIdx + 1) % opts.length; renderModelPopup();
    $$('#mp-list .mp-item')[mpState.activeIdx]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp' && opts.length) {
    e.preventDefault(); mpState.activeIdx = (mpState.activeIdx - 1 + opts.length) % opts.length; renderModelPopup();
    $$('#mp-list .mp-item')[mpState.activeIdx]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    (opts[mpState.activeIdx >= 0 ? mpState.activeIdx : 0])?.click();
  }
};
$('#mp-free').onclick = () => {
  mpState.freeOnly = !mpState.freeOnly;
  $('#mp-free').setAttribute('aria-pressed', String(mpState.freeOnly));
  mpState.activeIdx = -1; renderModelPopup(); $('#mp-search').focus();
};
$('#mp-vision').onclick = () => {
  mpState.visionOnly = !mpState.visionOnly;
  $('#mp-vision').setAttribute('aria-pressed', String(mpState.visionOnly));
  mpState.activeIdx = -1; renderModelPopup(); $('#mp-search').focus();
};
$('#mp-refresh').onclick = () => loadModelsFor(mpState.provider, $('#mp-refresh'), null, true);
$('#model-backdrop').addEventListener('click', e => {
  if (e.target === $('#model-backdrop')) closeModelPopup();
});

/* ---------------- file picking ---------------- */
const drop = $('#drop'), fileInput = $('#files'), promptDrop = $('#sources');
drop.onclick = () => fileInput.click();
fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ''; };
[drop, promptDrop].filter(Boolean).forEach(zone => {
  ['dragover', 'dragenter'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); promptDrop?.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); promptDrop?.classList.remove('over'); }));
  zone.addEventListener('drop', e => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });
});

/* ---------------- workspace shell & options popup ---------------- */
function openOptionsPopup() {
  $('#options-backdrop')?.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeOptionsPopup() {
  $('#options-backdrop')?.classList.add('hidden');
  if ($('#model-backdrop')?.classList.contains('hidden')) document.body.style.overflow = '';
}
$('#options-trigger')?.addEventListener('click', openOptionsPopup);
$('#ws-options-btn')?.addEventListener('click', openOptionsPopup);
$('#options-close')?.addEventListener('click', closeOptionsPopup);
$('#options-backdrop')?.addEventListener('click', e => { if (e.target === $('#options-backdrop')) closeOptionsPopup(); });
$('#ws-model-pill')?.addEventListener('click', () => openModelPopup($('#o_model'), $('#o_provider').value));
$('#lang-pill')?.addEventListener('click', () => openLanguagePopup($('#o_language')));
$('#new-note-btn')?.addEventListener('click', () => {
  showTab('new');
  $('#title').value = '';
  $('#urls').value = '';
  files = []; renderFiles();
  const m = $('#startmsg'); if (m) m.textContent = '';
  updateLaunchSummary();
  $('#urls')?.focus();
  $('#sidebar')?.classList.remove('is-open');
});
$('#menu-toggle')?.addEventListener('click', e => { e.stopPropagation(); $('#sidebar')?.classList.toggle('is-open'); });
document.addEventListener('click', e => {
  const sb = $('#sidebar');
  if (sb?.classList.contains('is-open') && !sb.contains(e.target) && e.target !== $('#menu-toggle')) sb.classList.remove('is-open');
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#options-backdrop')?.classList.contains('hidden') && $('#model-backdrop')?.classList.contains('hidden')) {
    closeOptionsPopup();
  }
});
function addFiles(list) {
  const bad = [], added = [];
  for (const f of [...list]) {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) { bad.push(f.name); continue; }
    if (!files.some(x => x.name === f.name && x.size === f.size)) { files.push(f); added.push(f.name); }
  }
  const m = $('#startmsg');
  if (bad.length && m) {
    m.className = 'msg';
    m.textContent = `Unsupported file format: ${bad.join(', ')}. Supported: MP4, MKV, WEBM, MOV, AVI, M4V, MP3, WAV, M4A, AAC, FLAC, OGG, OPUS, PPTX, PDF.`;
  } else if (added.length && m && !m.classList.contains('pending')) {
    const { error } = validateUrls();
    m.textContent = error;
  }
  renderFiles();
}
function renderFiles() {
  const ul = $('#filelist'); ul.replaceChildren();
  files.forEach((f, i) => ul.append(el('li', {}, el('span', { textContent: `${f.name}  ·  ${(f.size / 1048576).toFixed(1)} MB` }),
    el('button', { textContent: '✕', title: 'remove', onclick: () => { files.splice(i, 1); renderFiles(); } }))));
  updateStartButton();
  updateLaunchSummary();
}

/* ---------------- start a job ---------------- */
function readOptions() {
  const p = $('#o_provider').value, m = $('#o_model').value.trim();
  const o = { provider: p, detail: $('#o_detail').value, language: $('#o_language').value.trim() || 'English',
    transcript_mode: $('#o_transcript').value, asr_model: $('#o_asr_model').value, asr_language: $('#o_asr_lang')?.value || 'auto',
    diarize: $('#o_diarize')?.checked ?? true, vision_backend: $('#o_vision').value, analyze_visuals: $('#o_analyze').checked,
    include_screenshots: $('#o_shots').checked, add_quiz: $('#o_quiz').checked,
    output_mode: $('#o_mode').value, note_style: $('#o_style')?.value || 'auto', timestamps: $('#o_ts').checked,
    formats: $$('.o_fmt').filter(c => c.checked && c.value !== 'md').map(c => c.value) };
  if (m) o[p === 'local' ? 'local_model' : 'openrouter_model'] = m;
  return o;
}
$('#start').onclick = async () => {
  const button = $('#start'), msg = $('#startmsg'); msg.className = 'msg';
  const { validCount, error } = validateUrls();
  if (error) { msg.textContent = error; $('#urls')?.focus(); return; }
  if (validCount === 0 && !files.length) { updateStartButton(); return; }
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
  const aj = $('#activejob');
  aj.classList.remove('hidden', 'is-error', 'is-cancelled', 'is-done');
  aj.classList.add('is-running');
  const logBox = aj.querySelector('details.opts');
  if (logBox) logBox.open = false;
  $('#aj_done').classList.add('hidden');
  $('#aj_usage')?.classList.add('hidden');
  $('#approval').classList.add('hidden'); $('#ap_slot').replaceChildren();
  $('#aj_title').textContent = title || 'Working…'; $('#aj_log').textContent = ''; setProgress(0);
  const ajFmt = $('#aj_format'); if (ajFmt) { ajFmt.textContent = ''; ajFmt.dataset.fmt = ''; ajFmt.dataset.style = ''; ajFmt.classList.add('hidden'); }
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
  if (j.logs.length) {
    log.textContent += j.logs.join('\n') + '\n'; log.scrollTop = log.scrollHeight;
    const ajFmt = $('#aj_format');
    for (const line of j.logs) {
      const mf = line.match(/Format chosen:\s*(.+)$/) || line.match(/Suggested format:\s*([^—(]+)/);
      const ms = line.match(/Style chosen:\s*(.+)$/);
      if (mf && ajFmt) {
        ajFmt.dataset.fmt = mf[1].trim();
      }
      if (ms && ajFmt) {
        ajFmt.dataset.style = ms[1].trim();
      }
      if ((mf || ms) && ajFmt && (ajFmt.dataset.fmt || ajFmt.dataset.style)) {
        const parts = [];
        if (ajFmt.dataset.fmt) parts.push(`Format: ${ajFmt.dataset.fmt}`);
        if (ajFmt.dataset.style) parts.push(`Style: ${ajFmt.dataset.style}`);
        ajFmt.textContent = parts.join(' · ');
        ajFmt.classList.remove('hidden');
      }
    }
  }
  logPos = j.n_logs;
  setProgress(j.pct); $('#aj_title').textContent = j.title;
  const aj = $('#activejob'), stage = $('#aj_stage');
  const running = ['queued', 'running'].includes(j.status);
  aj.classList.toggle('is-running', running);
  aj.classList.toggle('is-error', j.status === 'error');
  aj.classList.toggle('is-cancelled', j.status === 'cancelled');
  aj.classList.toggle('is-done', j.status === 'done');
  const label = j.status === 'error' ? 'Failed: ' + j.error : j.status === 'cancelled' ? 'Cancelled' : j.stage;
  stage.classList.toggle('live', running);
  if (j.status === 'awaiting') {
    $('#aj_cancel').classList.add('hidden');
    stage.textContent = 'Waiting for you to approve the format';
    showApproval(j.id, j.recommendation, j.title);
    return;
  }
  if (stage.textContent !== label) stage.textContent = label;
  if (['done', 'error', 'cancelled'].includes(j.status)) {
    $('#aj_cancel').classList.add('hidden');
    if (j.status === 'error') {
      const logBox = aj.querySelector('details.opts');
      if (logBox) logBox.open = true;
    }
    loadStatus().catch(() => {});
    loadNoteJobs().catch(() => {});
    loadSavedRecordings().catch(() => {});
    if (j.status === 'done') {
      const uInfo = fmtUsage(j.usage);
      const uEl = $('#aj_usage');
      if (uEl && uInfo) {
        uEl.textContent = uInfo.text;
        uEl.title = uInfo.tip;
        uEl.classList.remove('hidden');
      }
      $('#aj_done').classList.remove('hidden');
      $('#aj_view').onclick = () => { showTab('history'); openJob(j.id); };
      showTab('history');
      openJob(j.id);
    }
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
  instructions_assignments: 'Instructions & assignments', workshop_walkthrough: 'Workshop & walkthrough', transcribe_only: 'Transcribe only' };
const STYLE_LABELS = { cornell: 'Cornell', outline: 'Outline', mapping: 'Mapping / Mind Map', charting: 'Charting',
  sentence: 'Sentence', zettelkasten: 'Zettelkasten', boxing: 'Boxing', flow: 'Flow Notes',
  qec: 'Q/E/C', evergreen: 'Evergreen Notes', para: 'PARA' };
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
        else if (media && media.url) {
          const isYT = /youtu\.?be/i.test(media.url);
          window.open(isYT ? `${media.url}${media.url.includes('?') ? '&' : '?'}t=${t}s` : media.url, '_blank');
        }
      };
      host.append(a);
    });
    n.replaceWith(host);
  });
}

/* ---------------- history & viewer ---------------- */
let recentJobsCache = [];
function renderRecentNotes() {
  const box = $('#recent-notes');
  if (!box) return;
  const q = ($('#side-search')?.value || '').trim().toLowerCase();
  const list = q
    ? recentJobsCache.filter(j => (j.title || '').toLowerCase().includes(q) || (j.status || '').toLowerCase().includes(q)).slice(0, 8)
    : recentJobsCache.slice(0, 4);
  if (!recentJobsCache.length) {
    box.replaceChildren(el('p', { className: 'hint', textContent: 'No notes yet. Add a video or file to create your first one.' }));
    return;
  }
  if (!list.length) {
    box.replaceChildren(el('p', { className: 'hint', textContent: 'No matching notes.' }));
    return;
  }
  box.replaceChildren(...list.map(j => el('button', {
    type: 'button', className: 'recent-item',
    onclick: () => { showTab('history'); openJob(j.id); },
  },
  el('span', { className: 'recent-info' },
    el('span', { className: 'recent-title', textContent: j.title }),
    el('span', { className: 'recent-meta' }, el('span', { className: 'st-' + j.status, textContent: j.status }), ' · ' + new Date(j.created * 1000).toLocaleDateString())),
  el('span', { className: 'recent-open', textContent: 'Open →' }))));
}
$('#side-search')?.addEventListener('input', renderRecentNotes);

async function loadNoteJobs() {
  const jobs = await api('/api/jobs');
  recentJobsCache = jobs;
  renderRecentNotes();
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
  const uPill = usagePill(j.usage);
  if (uPill) v.append(el('div', { className: 'viewer-usage-row' }, uPill));
  const act = el('div', { className: 'actions' });
  if (j.status === 'done') {
    j.outputs.forEach(f => act.append(el('a', { className: 'ghost', href: `/api/jobs/${id}/download/${f}`, textContent: 'Download ' + ({ md: 'Markdown', pdf: 'PDF', docx: 'Word', txt: 'Text (.txt)' })[f] })));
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
      loadSavedRecordings().catch(() => {});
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
  v.append(regenBox(id, j.title, j.mode, j.style, j.timestamps));
  const media = (j.media || []).find(m => m.local);
  const split = el('div', { className: 'viewer-split' });
  const notesCol = el('div', { className: 'viewer-notes-col' });
  if (media) notesCol.append(el('video', { id: 'player', className: 'player', controls: true, src: `/api/jobs/${id}/media/${media.k}` }));
  loading.textContent = 'Loading notes…'; notesCol.append(loading);
  split.append(notesCol, noteChatPanel(id));
  v.append(split);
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
function noteChatPanel(id) {
  const panel = el('aside', { className: 'viewer-chat-col', 'aria-label': 'Ask AI about this note' });
  const log = el('div', { className: 'inline-chat-log' });
  const empty = el('p', { className: 'hint inline-chat-empty', textContent: 'Ask a question, request a quiz, or clarify any concept in these notes.' });
  const msg = el('p', { className: 'msg', role: 'status' });
  const qInput = el('textarea', { rows: 2, maxlength: 4000, placeholder: 'Ask anything about these notes…' });
  const sendBtn = el('button', { type: 'submit', className: 'primary', textContent: 'Ask' });
  const form = el('form', { className: 'inline-chat-form' }, qInput, el('div', { className: 'inline-chat-foot' }, msg, sendBtn));
  panel.append(el('h3', { textContent: 'Ask AI about this note' }), empty, log, form);

  let turns = [], revision = 0, pending = false;
  const addMsg = (role, text, html) => {
    empty.classList.add('hidden');
    const body = el('div', { className: 'chat-content' });
    if (role === 'assistant' && html) body.innerHTML = html;
    else body.textContent = text;
    log.append(el('div', { className: 'chat-message ' + role }, el('span', { className: 'chat-author', textContent: role === 'user' ? 'You' : 'Assistant' }), body));
    log.scrollTop = log.scrollHeight;
  };
  api(`/api/jobs/${encodeURIComponent(id)}/conversation`).then(saved => {
    if (viewing !== id) return;
    turns = saved.turns || [];
    revision = saved.revision || 0;
    turns.forEach(t => { addMsg('user', t.question); addMsg('assistant', t.answer, t.html); });
  }).catch(() => {});

  form.onsubmit = async e => {
    e.preventDefault();
    const question = qInput.value.trim();
    if (!question || pending) return;
    pending = true; setBusy(sendBtn, true); msg.textContent = '';
    qInput.value = '';
    addMsg('user', question);
    try {
      const history = turns.slice(-8).map(t => ({ question: t.question, answer: [...t.answer].slice(0, 12000).join('') }));
      const { answer, html } = await post(`/api/jobs/${encodeURIComponent(id)}/chat`, { question, history });
      turns.push({ question, answer, html });
      addMsg('assistant', answer, html);
      const saved = await api(`/api/jobs/${encodeURIComponent(id)}/conversation`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, turns: turns.map(({ question: q, answer: a }) => ({ question: q, answer: a })) }),
      });
      revision = saved.revision;
    } catch (err) {
      msg.textContent = err.message;
      log.lastElementChild?.remove();
      qInput.value = question;
    } finally {
      pending = false; setBusy(sendBtn, false);
    }
  };
  return panel;
}
function regenBox(id, title, mode, style, timestamps) {
  const o = readOptions(), box = el('div', { id: 'regen', className: 'regen hidden' });
  box.innerHTML = `<b>Regenerate with another model or style</b> <span class="hint">(re-uses the transcripts, OCR and figure descriptions: fast)</span>
   <div class="row2"><div><label>AI</label><select id="r_provider"><option value="openrouter">OpenRouter</option><option value="local">Local (Ollama / LM Studio)</option></select></div>
   <div><label>Model</label><input id="r_model"></div></div>
   <div class="row2"><div><label>Detail</label><select id="r_detail"><option value="concise">Concise</option><option value="standard">Standard</option><option value="detailed">Detailed</option></select></div>
   <div><label>Formats</label><div class="inline"><label class="chk"><input type="checkbox" id="r_pdf"> PDF</label><label class="chk"><input type="checkbox" id="r_docx"> Word</label></div></div></div>
   <div class="row2"><div><label>Format</label><select id="r_mode">${Object.entries(MODE_LABELS).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></div>
   <div><label>Note style</label><input type="hidden" id="r_style"><button type="button" id="r_style_btn" class="style-select-btn" aria-haspopup="listbox"><span id="r_style_text">Outline</span><span aria-hidden="true">▾</span></button><p id="r_style_hint" class="field-hint"></p></div></div>
   <div class="row2"><div><label>Timeline</label><label class="chk"><input type="checkbox" id="r_ts"> Include timestamps</label></div>
   <div><label>Practice</label><label class="chk"><input type="checkbox" id="r_quiz"> Add practice questions</label></div></div>`;
  const btn = el('button', { className: 'primary', textContent: 'Regenerate' }); box.append(btn);
  const provider = $('#r_provider', box), model = $('#r_model', box);
  provider.value = o.provider; model.value = $('#o_model').value; $('#r_detail', box).value = o.detail;
  $('#r_pdf', box).checked = o.formats.includes('pdf'); $('#r_docx', box).checked = o.formats.includes('docx');
  $('#r_quiz', box).checked = o.add_quiz;
  $('#r_mode', box).value = MODE_LABELS[mode] ? mode : 'lecture_notes';
  const rStyle = $('#r_style', box), rStyleBtn = $('#r_style_btn', box), rStyleTxt = $('#r_style_text', box), rStyleHint = $('#r_style_hint', box);
  const syncRegenStyle = () => {
    const val = rStyle.value || 'outline';
    if (rStyleTxt) rStyleTxt.textContent = val === 'auto' ? 'Auto (AI picks per input)' : (STYLE_LABELS[val] || 'Outline');
    if (rStyleHint) rStyleHint.textContent = STYLE_DESCRIPTIONS[val] || '';
  };
  rStyle.value = STYLE_LABELS[style] ? style : 'outline';
  syncRegenStyle();
  rStyleBtn.onclick = () => openStylePopup(rStyle);
  rStyle.onchange = syncRegenStyle;
  $('#r_ts', box).checked = timestamps !== false;
  provider.onchange = () => { model.value = provider.value === 'local' ? (status.settings.local_model || 'gemma3:12b') : status.settings.openrouter_model; };
  btn.onclick = async () => {
    if (editorState?.saving || (editorState?.dirty && !confirm('Regenerating will discard unsaved edits. Continue?'))) return;
    const p = provider.value, m = model.value.trim();
    const opt = { provider: p, detail: $('#r_detail', box).value, add_quiz: $('#r_quiz', box).checked,
      output_mode: $('#r_mode', box).value, note_style: $('#r_style', box).value, timestamps: $('#r_ts', box).checked,
      formats: [$('#r_pdf', box).checked && 'pdf', $('#r_docx', box).checked && 'docx'].filter(Boolean) };
    if (m) opt[p === 'local' ? 'local_model' : 'openrouter_model'] = m;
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

function appendChatMessage(who, text, html, usage = null) {
  const content = el('div', { className: 'chat-content' });
  if (who === 'assistant' && html != null) content.innerHTML = html;
  else content.textContent = text;
  const kids = [
    el('strong', { className: 'chat-author', textContent: who === 'user' ? 'You' : 'Study assistant' }),
    content,
  ];
  const uInfo = who === 'assistant' ? fmtUsage(usage) : null;
  if (uInfo) kids.push(el('div', { className: 'chat-usage', textContent: uInfo.text, title: uInfo.tip }));
  const message = el('div', { className: `chat-message ${who}` }, ...kids);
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
    appendChatMessage('assistant', turn.answer, turn.html, turn.usage);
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
    const { answer, html, usage } = await post(`/api/jobs/${encodeURIComponent(id)}/chat`, { question, history });
    thread.turns.push({ question, answer, html, usage });
    thread.dirty = true;
    if (showing()) {
      const atEnd = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 24;
      appendChatMessage('assistant', answer, html, usage);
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

/* ---------------- custom dropdown menus ---------------- */
const csRegistry = new WeakMap();
let csOpen = null;

function closeCustomSelect() {
  if (!csOpen) return;
  csOpen.menu.remove();
  csOpen.btn.setAttribute('aria-expanded', 'false');
  csOpen = null;
}

function syncCustomSelect(sel) {
  const rec = csRegistry.get(sel);
  if (!rec) return;
  const opt = sel.selectedOptions[0] || sel.options[0];
  rec.label.textContent = opt ? opt.textContent : '';
  rec.btn.disabled = sel.disabled;
}

function openCustomSelect(sel) {
  const rec = csRegistry.get(sel);
  if (!rec || sel.disabled) return;
  if (csOpen && csOpen.sel === sel) { closeCustomSelect(); return; }
  closeCustomSelect();

  const menu = el('div', { className: 'cs-menu', role: 'listbox' });
  let activeIdx = Math.max(0, sel.selectedIndex);
  const renderOpts = () => {
    menu.replaceChildren();
    [...sel.options].forEach((opt, idx) => {
      const selected = opt.value === sel.value;
      const desc = opt.dataset.desc;
      const textWrap = desc
        ? el('span', { className: 'cs-opt-body' }, el('span', { className: 'cs-opt-text', textContent: opt.textContent }), el('span', { className: 'cs-opt-desc', textContent: desc }))
        : el('span', { className: 'cs-opt-text', textContent: opt.textContent });
      const btn = el('button', {
        type: 'button', role: 'option',
        className: 'cs-opt' + (selected ? ' is-selected' : '') + (idx === activeIdx ? ' is-active' : ''),
        'aria-selected': selected ? 'true' : 'false',
        disabled: opt.disabled,
        onclick: e => {
          e.stopPropagation();
          sel.value = opt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          closeCustomSelect();
          rec.btn.focus();
        },
      }, el('span', { className: 'cs-opt-check', textContent: selected ? '✓' : '' }), textWrap);
      menu.append(btn);
    });
  };
  renderOpts();
  document.body.append(menu);

  const r = rec.btn.getBoundingClientRect();
  menu.style.minWidth = Math.max(r.width, 200) + 'px';
  menu.style.maxWidth = 'min(360px, calc(100vw - 24px))';
  menu.style.left = Math.max(12, Math.min(r.left, window.innerWidth - menu.offsetWidth - 12)) + 'px';
  const spaceBelow = window.innerHeight - r.bottom - 10;
  const spaceAbove = r.top - 10;
  if (spaceBelow >= Math.min(menu.offsetHeight, 200) || spaceBelow >= spaceAbove) {
    menu.style.top = (r.bottom + 5) + 'px';
    menu.style.bottom = 'auto';
    menu.style.transformOrigin = 'top center';
  } else {
    menu.style.top = 'auto';
    menu.style.bottom = (window.innerHeight - r.top + 5) + 'px';
    menu.style.transformOrigin = 'bottom center';
  }
  rec.btn.setAttribute('aria-expanded', 'true');
  csOpen = { sel, btn: rec.btn, menu, renderOpts, getActive: () => activeIdx, setActive: v => { activeIdx = v; renderOpts(); } };
}

function enhanceSelect(sel) {
  if (csRegistry.has(sel) || sel.multiple) return;
  const wrap = el('div', { className: 'cs-wrap' });
  const label = el('span', { className: 'cs-label' });
  const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chev.setAttribute('class', 'cs-chev'); chev.setAttribute('viewBox', '0 0 16 16');
  chev.setAttribute('fill', 'none'); chev.setAttribute('stroke', 'currentColor');
  chev.setAttribute('stroke-width', '1.8'); chev.setAttribute('stroke-linecap', 'round'); chev.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'm4 6 4 4 4-4');
  chev.append(path);

  const btn = el('button', {
    type: 'button', className: 'cs-btn',
    'aria-haspopup': 'listbox', 'aria-expanded': 'false',
    onclick: e => { e.stopPropagation(); openCustomSelect(sel); },
    onkeydown: e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (!csOpen || csOpen.sel !== sel) openCustomSelect(sel);
        else if (e.key === 'ArrowDown') {
          const n = (csOpen.getActive() + 1) % sel.options.length;
          csOpen.setActive(n);
          csOpen.menu.children[n]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
          const n = (csOpen.getActive() - 1 + sel.options.length) % sel.options.length;
          csOpen.setActive(n);
          csOpen.menu.children[n]?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter' || e.key === ' ') {
          csOpen.menu.children[csOpen.getActive()]?.click();
        }
      } else if (e.key === 'Escape') {
        closeCustomSelect();
      }
    },
  }, label, chev);

  sel.parentNode.insertBefore(wrap, sel);
  wrap.append(sel, btn);
  sel.classList.add('cs-native');
  sel.tabIndex = -1;
  if (sel.id) {
    const lbl = document.querySelector(`label[for="${CSS.escape(sel.id)}"]`);
    if (lbl) {
      lbl.removeAttribute('for');
      lbl.classList.add('cs-label-inert');
      lbl.addEventListener('click', e => e.preventDefault());
    }
  }
  csRegistry.set(sel, { wrap, btn, label });
  syncCustomSelect(sel);

  sel.addEventListener('change', () => syncCustomSelect(sel));
  new MutationObserver(() => syncCustomSelect(sel)).observe(sel, { childList: true, attributes: true, attributeFilter: ['disabled'] });
}

function initCustomSelects() {
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (desc && desc.set && !HTMLSelectElement.prototype._csPatched) {
    Object.defineProperty(HTMLSelectElement.prototype, 'value', {
      get: desc.get,
      set(v) { desc.set.call(this, v); syncCustomSelect(this); },
      configurable: true,
    });
    HTMLSelectElement.prototype._csPatched = true;
  }
  $$('select').forEach(enhanceSelect);
  new MutationObserver(muts => {
    muts.forEach(m => m.addedNodes.forEach(n => {
      if (n.nodeType !== 1) return;
      if (n.tagName === 'SELECT') enhanceSelect(n);
      else n.querySelectorAll?.('select').forEach(enhanceSelect);
    }));
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('click', e => { if (csOpen && !csOpen.menu.contains(e.target) && !csOpen.btn.contains(e.target)) closeCustomSelect(); });
  window.addEventListener('resize', closeCustomSelect);
}

/* ---------------- first-run setup wizard ---------------- */
let setupStep = 0;
function renderSetupTools() {
  const list = $('#setup-tools-list'), hint = $('#setup-tools-hint');
  if (!list || !status) return;
  list.replaceChildren();
  const t = status.tools || {};
  [['ffmpeg', 'ffmpeg'], ['libreoffice', 'LibreOffice'], ['tesseract', 'Tesseract'], ['deno', 'Deno']].forEach(([k, n]) =>
    list.append(chip(n + (t[k] ? ' ✓' : ' missing'), t[k] ? 'ok' : 'warn'))
  );
  const missing = Object.entries(t).filter(([, v]) => !v).map(([k]) => k);
  if (hint) hint.textContent = missing.length
    ? `Missing: ${missing.join(', ')}. Install them if you process slides, OCR, or YouTube links (see Settings for details).`
    : 'All local media and slide tools are detected and ready!';
}
function setSetupStep(step) {
  setupStep = Math.max(0, Math.min(1, step));
  $$('.setup-panel').forEach((p, i) => p.classList.toggle('hidden', i !== setupStep));
  $$('.wizard-dots span').forEach((d, i) => d.classList.toggle('is-active', i === setupStep));
  const ind = $('#setup-step-indicator');
  if (ind) ind.textContent = `Step ${setupStep + 1} of 2`;
  $('#setup-prev')?.classList.toggle('hidden', setupStep === 0);
  $('#setup-next')?.classList.toggle('hidden', setupStep === 1);
  $('#setup-done')?.classList.toggle('hidden', setupStep !== 1);
}
function canLeaveStep1() {
  if (setupStep !== 0) return true;
  if (wizSelectedAI === 'openrouter' && !status?.settings?.openrouter_key_set) {
    const msg = $('#wiz-or-msg');
    if (msg) {
      msg.className = 'msg';
      msg.textContent = 'Save your OpenRouter API key first, or click Ollama instead.';
    }
    $('#wiz-or-key')?.focus();
    return false;
  }
  return true;
}
function closeSetupGuide(markDone = true) {
  if (!canLeaveStep1()) return;
  clearTimeout(wizOllamaTimer);
  $('#setup-backdrop')?.classList.add('hidden');
  if (markDone) { try { localStorage.setItem('openotes.onboarded', '1'); } catch {} }
}
$('#setup-prev')?.addEventListener('click', () => setSetupStep(setupStep - 1));
$('#setup-next')?.addEventListener('click', () => { if (canLeaveStep1()) setSetupStep(setupStep + 1); });
$('#setup-skip')?.addEventListener('click', () => closeSetupGuide(true));
$('#setup-done')?.addEventListener('click', () => { closeSetupGuide(true); startTour(); });

/* Step 1 AI choice cards */
let wizOllamaTimer = null, wizSelectedAI = 'ollama';
function selectWizAI(which) {
  wizSelectedAI = which === 'openrouter' ? 'openrouter' : 'ollama';
  const isOR = wizSelectedAI === 'openrouter';
  $('#wiz-choose-openrouter')?.classList.toggle('is-selected', isOR);
  $('#wiz-choose-openrouter')?.setAttribute('aria-checked', String(isOR));
  $('#wiz-choose-ollama')?.classList.toggle('is-selected', !isOR);
  $('#wiz-choose-ollama')?.setAttribute('aria-checked', String(!isOR));
  $('#wiz-or-panel')?.classList.toggle('hidden', !isOR);
  $('#wiz-ollama-panel')?.classList.toggle('hidden', isOR);
}
$('#wiz-choose-openrouter')?.addEventListener('click', () => {
  clearTimeout(wizOllamaTimer);
  selectWizAI('openrouter');
  $('#wiz-or-key')?.focus();
});
$('#wiz-or-save')?.addEventListener('click', async () => {
  const inp = $('#wiz-or-key'), msg = $('#wiz-or-msg'), btn = $('#wiz-or-save');
  const key = (inp?.value || '').trim();
  if (!key) { msg.className = 'msg'; msg.textContent = 'Paste your OpenRouter API key first.'; inp?.focus(); return; }
  setBusy(btn, true); msg.className = 'msg pending'; msg.textContent = 'Saving key & activating OpenRouter…';
  try {
    await post('/api/settings', {
      provider: 'openrouter',
      openrouter_api_key: key,
      openrouter_model: status?.settings?.openrouter_model || 'deepseek/deepseek-v4.1-flash-1017',
    });
    if (inp) inp.value = '';
    await loadStatus(true); fillSettingsForm(); fillOptionForm(); renderSystem();
    msg.className = 'msg ok';
    msg.textContent = '✓ OpenRouter active! Using DeepSeek V4.1 Flash (you can switch models anytime).';
  } catch (e) {
    msg.className = 'msg'; msg.textContent = e.message;
  } finally { setBusy(btn, false); }
});

async function pollWizOllama(autoStart = true) {
  clearTimeout(wizOllamaTimer);
  const stEl = $('#wiz-ollama-status'), prog = $('#wiz-ollama-prog'), bar = $('#wiz-ollama-bar'), instBtn = $('#wiz-ollama-install');
  try {
    const data = await api('/api/downloads');
    const ol = (data.items || []).find(i => i.id === 'ollama');
    if (!ol) return;
    if (ol.installed || ol.status === 'done') {
      if (prog) prog.classList.add('hidden');
      if (instBtn) instBtn.classList.add('hidden');
      if (stEl) stEl.textContent = '✓ Ollama is installed and set as your Local AI!';
      await post('/api/settings', { provider: 'local' });
      await loadStatus(true); fillSettingsForm(); fillOptionForm();
      return;
    }
    if (ol.status === 'running') {
      if (prog) prog.classList.remove('hidden');
      if (instBtn) instBtn.classList.add('hidden');
      if (bar) bar.style.width = `${Math.max(8, ol.pct)}%`;
      if (stEl) stEl.textContent = `${ol.message} (${ol.pct}%)`;
      wizOllamaTimer = setTimeout(() => pollWizOllama(false), 1200);
      return;
    }
    if (ol.status === 'error') {
      if (prog) prog.classList.add('hidden');
      if (instBtn) instBtn.classList.toggle('hidden', !ol.can_auto);
      if (stEl) stEl.textContent = ol.message;
      return;
    }
    if (ol.can_auto && autoStart) {
      if (prog) prog.classList.remove('hidden');
      if (instBtn) instBtn.classList.add('hidden');
      if (bar) bar.style.width = '10%';
      if (stEl) stEl.textContent = 'Starting Ollama download & install…';
      await post('/api/downloads/ollama');
      wizOllamaTimer = setTimeout(() => pollWizOllama(false), 1000);
    } else if (ol.can_auto) {
      if (prog) prog.classList.add('hidden');
      if (instBtn) instBtn.classList.remove('hidden');
      if (stEl) stEl.textContent = 'Ollama is not installed yet. Click Install Ollama or Download in browser ↗.';
    } else {
      if (instBtn) instBtn.classList.add('hidden');
      if (stEl) stEl.textContent = 'Auto-install unavailable — use Download in browser ↗ above.';
    }
  } catch (e) {
    if (stEl) stEl.textContent = 'Could not check Ollama: ' + e.message;
  }
}
$('#wiz-choose-ollama')?.addEventListener('click', () => {
  selectWizAI('ollama');
  pollWizOllama(true);
});
$('#wiz-ollama-install')?.addEventListener('click', () => pollWizOllama(true));

/* ---------------- Live Spotlight App Walkthrough ---------------- */
const TOUR_STOPS = [
  { sel: '#sources', title: '1. Add your lecture', body: 'Paste YouTube, Shorts, Instagram Reels, or TikTok links — or drop one or multiple video, audio, PowerPoint, or PDF files here.' },
  { sel: '#style-visualizer', title: '2. Preview formats & note styles', body: 'Click any Format or Note style pill here to see a live preview of how your notes will be structured — or keep both on Auto.' },
  { sel: '#ws-model-pill', title: '3. AI model & Note options', body: 'Switch your AI model anytime from this pill, or click Note options on the right for language, detail level, and PDF/Word export.' },
  { sel: '.side-nav button[data-tab="history"]', title: '4. Read & Ask AI', body: 'When your notes finish generating, they open here automatically with an Ask AI chat panel right beside them!' },
];
let tourIdx = 0;
function startTour() {
  showTab('new');
  $('#tab-new')?.classList.remove('is-entering');
  tourIdx = 0;
  $('#tour-layer')?.classList.remove('hidden');
  renderTourStep();
}
function closeTour() {
  $('#tour-layer')?.classList.add('hidden');
}
function positionTour() {
  const stop = TOUR_STOPS[tourIdx];
  const target = stop ? $(stop.sel) : null;
  if (!stop || !target) return;
  const r = target.getBoundingClientRect();
  const spot = $('#tour-spotlight'), card = $('#tour-card');
  const pad = 6;
  const rad = parseFloat(getComputedStyle(target).borderTopLeftRadius) || 14;
  if (spot) {
    spot.style.left = Math.max(4, r.left - pad) + 'px';
    spot.style.top = Math.max(4, r.top - pad) + 'px';
    spot.style.width = (r.width + pad * 2) + 'px';
    spot.style.height = (r.height + pad * 2) + 'px';
    spot.style.borderRadius = (rad >= 99 ? 999 : rad + pad) + 'px';
  }
  if (card) {
    const cw = Math.min(360, window.innerWidth - 24);
    const ch = card.offsetHeight || 190;
    const left = Math.max(12, Math.min(r.left, window.innerWidth - cw - 12));
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    let top;
    if (spaceBelow >= ch + 18) top = r.bottom + 14;
    else if (spaceAbove >= ch + 18) top = r.top - ch - 14;
    else top = Math.max(12, window.innerHeight - ch - 14);
    card.style.left = left + 'px';
    card.style.top = top + 'px';
  }
}
function renderTourStep() {
  const stop = TOUR_STOPS[tourIdx];
  const target = stop ? $(stop.sel) : null;
  if (!stop || !target) { closeTour(); return; }
  $('#tour-step-badge').textContent = `Tour ${tourIdx + 1} of ${TOUR_STOPS.length}`;
  $('#tour-title').textContent = stop.title;
  $('#tour-body').textContent = stop.body;
  $('#tour-prev').classList.toggle('hidden', tourIdx === 0);
  $('#tour-next').textContent = tourIdx === TOUR_STOPS.length - 1 ? 'Finish tour ✓' : 'Next →';
  target.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
  requestAnimationFrame(() => {
    positionTour();
    setTimeout(positionTour, 60);
  });
}
window.addEventListener('scroll', () => { if (!$('#tour-layer')?.classList.contains('hidden')) positionTour(); }, { passive: true });
$('#tour-prev')?.addEventListener('click', () => { if (tourIdx > 0) { tourIdx--; renderTourStep(); } });
$('#tour-next')?.addEventListener('click', () => {
  if (tourIdx < TOUR_STOPS.length - 1) { tourIdx++; renderTourStep(); }
  else closeTour();
});
$('#tour-skip')?.addEventListener('click', closeTour);
window.addEventListener('resize', () => { if (!$('#tour-layer')?.classList.contains('hidden')) renderTourStep(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#tour-layer')?.classList.contains('hidden')) closeTour();
});
$('#setup-open-downloads')?.addEventListener('click', () => {
  closeSetupGuide(true);
  showTab('settings');
  setTimeout(() => {
    const card = $('#downloads-card');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.classList.add('is-highlight');
      setTimeout(() => card.classList.remove('is-highlight'), 1800);
    }
  }, 150);
});

/* ---------------- Downloads & Setup ---------------- */
let dlPollTimer = null;
const prevDlStatus = new Map();
function renderDownloadRow(item) {
  const prev = prevDlStatus.get(item.id);
  const justCompleted = prev === 'running' && (item.status === 'done' || item.installed);
  prevDlStatus.set(item.id, item.status);

  const isRunning = item.status === 'running';
  const isDone = item.status === 'done' || (item.installed && item.status !== 'error');
  const badgeCls = item.status === 'error' ? 'bad' : isDone ? 'ok' : isRunning ? 'warn' : '';
  const badgeTxt = item.status === 'error' ? 'Error' : isRunning ? `${item.pct}%` : isDone ? '✓ Ready' : 'Not installed';

  const actions = [];
  if (!isDone || item.status === 'error') {
    if (item.can_auto) {
      const btn = el('button', {
        type: 'button',
        className: 'primary dl-btn',
        disabled: isRunning,
        textContent: isRunning ? 'Downloading…' : (item.kind === 'asr' ? 'Download' : 'Install (winget)'),
        onclick: async () => {
          setBusy(btn, true);
          try {
            await post(`/api/downloads/${encodeURIComponent(item.id)}`);
            await loadDownloads();
          } catch (e) {
            alert(e.message);
          } finally { setBusy(btn, false); }
        },
      });
      actions.push(btn);
    }
  }
  actions.push(el('a', {
    className: 'ghost dl-browser-btn',
    href: item.browser_url,
    target: '_blank',
    rel: 'noopener noreferrer',
    textContent: 'Download in browser ↗',
  }));

  const row = el('div', {
    className: 'dl-row' + (isRunning ? ' is-running' : '') + (isDone ? ' is-ready' : '') + (justCompleted ? ' is-done-anim' : ''),
  },
    el('div', { className: 'dl-info' },
      el('div', { className: 'dl-title-row' },
        el('strong', { textContent: item.label }),
        el('span', { className: 'chip ' + badgeCls, textContent: badgeTxt }),
      ),
      el('span', { className: 'hint', textContent: `${item.detail} · ${item.message}` }),
      (isRunning || justCompleted) ? el('div', { className: 'dl-progress' },
        el('div', { className: 'dl-bar' + (isRunning ? ' is-running' : ' is-done'), style: `width:${Math.max(4, item.pct)}%` })
      ) : ''
    ),
    el('div', { className: 'dl-actions' }, ...actions)
  );
  return row;
}

async function loadDownloads() {
  const asrBox = $('#dl-asr-list'), toolsBox = $('#dl-tools-list');
  if (!asrBox || !toolsBox) return;
  clearTimeout(dlPollTimer);
  try {
    const data = await api('/api/downloads');
    const items = data.items || [];
    asrBox.replaceChildren(...items.filter(i => i.kind === 'asr').map(renderDownloadRow));
    toolsBox.replaceChildren(...items.filter(i => i.kind === 'tool').map(renderDownloadRow));
    const anyRunning = items.some(i => i.status === 'running');
    if (anyRunning) {
      dlPollTimer = setTimeout(loadDownloads, 1000);
    } else if (items.some(i => i.status === 'done')) {
      loadStatus(true).then(() => renderSystem()).catch(() => {});
    }
  } catch (e) {
    asrBox.replaceChildren(el('p', { className: 'msg', textContent: 'Could not load downloads: ' + e.message }));
  }
}
$('#sys-check-btn')?.addEventListener('click', () => {
  renderSystem();
  $('#sys-backdrop')?.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
});
function closeSysPopup() {
  $('#sys-backdrop')?.classList.add('hidden');
  if ($('#model-backdrop')?.classList.contains('hidden') && $('#options-backdrop')?.classList.contains('hidden')) {
    document.body.style.overflow = '';
  }
}
$('#sys-close')?.addEventListener('click', closeSysPopup);
$('#sys-backdrop')?.addEventListener('click', e => { if (e.target === $('#sys-backdrop')) closeSysPopup(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('#sys-backdrop')?.classList.contains('hidden')) closeSysPopup();
});

$('#dl_refresh')?.addEventListener('click', async () => {
  const btn = $('#dl_refresh'); setBusy(btn, true);
  try { await loadDownloads(); } finally { setBusy(btn, false); }
});
$('#setup-recheck')?.addEventListener('click', async () => {
  const btn = $('#setup-recheck'); setBusy(btn, true);
  try { await loadStatus(true); renderSetupTools(); } finally { setBusy(btn, false); }
});
$('#setup-backdrop')?.addEventListener('click', e => { if (e.target === $('#setup-backdrop')) closeSetupGuide(true); });

function maybeShowSetupGuide(jobs) {
  const forceSetup = new URLSearchParams(location.search).get('setup') === '1';
  let done = false;
  try { done = localStorage.getItem('openotes.onboarded') === '1'; } catch {}
  if (!forceSetup && (done || (jobs && jobs.length > 0) || status?.settings?.openrouter_key_set)) return;
  renderSetupTools();
  selectWizAI('ollama');
  pollWizOllama(false);
  setSetupStep(0);
  $('#setup-backdrop')?.classList.remove('hidden');
}

/* ---------------- boot ---------------- */
$('#today').textContent = new Intl.DateTimeFormat(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
}).format(new Date());
(async () => {
  initCustomSelects();
  const newTab = $('#tab-new');
  if (newTab) {
    newTab.classList.add('is-entering');
    clearTimeout(newTab._enterTimer);
    newTab._enterTimer = setTimeout(() => newTab.classList.remove('is-entering'), 500);
  }
  await loadStatus(); fillSettingsForm(); fillOptionForm(); syncPresetButtons();
  const jobs = await loadNoteJobs();
  maybeShowSetupGuide(jobs);
  const running = jobs.find(j => ['queued', 'running'].includes(j.status));
  if (running) watchJob(running.id, running.title);
  pollRecorderStatus().catch(() => {});
  setInterval(() => loadStatus().catch(() => {}), 60000);
})();


/* ---------------- lecture recorder ---------------- */
let recSelectedHwnd = null;
let recSelectedFps = 24;
let recCaptureMode = 'video';
let recRefFiles = [];
let recActiveId = '';
let recLastWarn = '';
let recPollTimer = null;
let recWinTimer = null;
let recLastWinSig = '';
let recWindowsCache = [];

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function fmtBytes(bytes) {
  if (!bytes) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(1)} MB`;
}

function fmtRecDate(ts) {
  if (!ts) return '';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ts * 1000));
}

function updateArmedWindow() {
  const box = $('#rec-armed-box');
  const titleEl = $('#rec-armed-title');
  const metaEl = $('#rec-armed-meta');
  const btn = $('#rec-start-btn');
  if (!box || !titleEl || !metaEl || !btn) return;
  const win = recWindowsCache.find(w => w.hwnd === recSelectedHwnd);
  if (!win) {
    box.classList.remove('is-armed', 'is-warn');
    titleEl.textContent = 'Select a window on the left';
    metaEl.textContent = '';
    btn.disabled = true;
    return;
  }
  titleEl.textContent = win.title;
  if (recCaptureMode === 'video' && win.minimized) {
    box.classList.remove('is-armed');
    box.classList.add('is-warn');
    metaEl.textContent = `${win.app_name} · Minimized — restore or switch to Audio only`;
    btn.disabled = true;
  } else {
    box.classList.add('is-armed');
    box.classList.remove('is-warn');
    const dims = (recCaptureMode === 'video' && win.width && win.height) ? ` · ${win.width}×${win.height}` : '';
    const modeTag = recCaptureMode === 'audio' ? ' · Audio only' : '';
    metaEl.textContent = `${win.app_name}${dims}${modeTag}`;
    btn.disabled = false;
  }
}

function sendBrowserNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(title, { body }); } catch {}
}

function renderRefChips() {
  const box = $('#rec-ref-chips');
  if (!box) return;
  box.innerHTML = '';
  recRefFiles.forEach((f, idx) => {
    const rm = el('button', { type: 'button', textContent: '×', 'aria-label': `Remove ${f.name}` });
    rm.onclick = () => { recRefFiles.splice(idx, 1); renderRefChips(); };
    box.append(el('span', { className: 'rec-ref-chip' }, el('span', { textContent: f.name, title: f.name }), rm));
  });
}

function addRefFiles(fileList) {
  for (const f of fileList || []) {
    if (!recRefFiles.some(x => x.name === f.name && x.size === f.size)) {
      recRefFiles.push(f);
    }
  }
  renderRefChips();
}

async function uploadRecordingRefs(recId, fileList, rawUrls) {
  const urlLines = (rawUrls || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  if ((!fileList || !fileList.length) && !urlLines.length) return null;
  const fd = new FormData();
  fd.append('urls', urlLines.join('\n'));
  (fileList || []).forEach(f => fd.append('files', f));
  return api(`/api/recorder/recordings/${encodeURIComponent(recId)}/refs`, { method: 'POST', body: fd });
}

async function loadRecorderTab() {
  await Promise.all([pollRecorderStatus(), loadRecorderWindows(true), loadSavedRecordings()]);
  startWindowAutoRefresh();
}

function startWindowAutoRefresh() {
  if (recWinTimer) return;
  recWinTimer = setInterval(() => {
    if (!$('#tab-record')?.classList.contains('active')) return;
    if (document.visibilityState === 'hidden' || recPollTimer) return;
    loadRecorderWindows(false).catch(() => {});
  }, 3000);
}

function stopWindowAutoRefresh() {
  if (recWinTimer) {
    clearInterval(recWinTimer);
    recWinTimer = null;
  }
}

async function loadRecorderWindows(force = true) {
  const list = $('#rec-window-list');
  if (!list) return;
  try {
    const data = await api('/api/recorder/windows');
    const wins = data.windows || [];
    const sig = JSON.stringify(wins.map(w => [w.hwnd, w.title, w.category, w.minimized, w.width, w.height]));
    if (!force && sig === recLastWinSig) return;
    recLastWinSig = sig;
    recWindowsCache = wins;
    const otherWasOpen = !!$('.rec-other-group', list)?.open;
    list.innerHTML = '';
    if (!wins.length) {
      list.append(el('p', { className: 'hint', textContent: 'No recordable windows detected. Open Google Meet, Zoom, or a browser window and it will appear here automatically.' }));
      recSelectedHwnd = null;
      updateArmedWindow();
      return;
    }

    const groups = [
      { key: 'meeting', label: 'Detected Meetings & Lectures', open: true },
      { key: 'browser', label: 'Open Browsers', open: true },
      { key: 'other', label: 'Other Windows', open: wins.every(w => w.category === 'other') },
    ];

    if (!wins.some(w => w.hwnd === recSelectedHwnd)) {
      const firstValid = wins.find(w => !w.minimized) || wins[0];
      recSelectedHwnd = firstValid ? firstValid.hwnd : null;
    }

    const renderWinItem = (w) => {
      const item = el('button', {
        type: 'button',
        className: 'rec-win-item' + (w.hwnd === recSelectedHwnd ? ' selected' : '') + (w.minimized ? ' is-minimized' : ''),
      });
      item.onclick = () => {
        recSelectedHwnd = w.hwnd;
        $$('.rec-win-item', list).forEach(x => x.classList.remove('selected'));
        item.classList.add('selected');
        updateArmedWindow();
      };
      const dims = (!w.minimized && w.width && w.height) ? `${w.width}×${w.height}` : '';
      const top = el('div', { className: 'rec-win-top' },
        el('span', { className: 'rec-win-app', textContent: w.app_name }),
        w.category === 'meeting' ? el('span', { className: 'rec-tag rec-tag-meet', textContent: 'Detected' }) : '',
        w.minimized ? el('span', { className: 'rec-tag rec-tag-warn', textContent: 'Minimized' }) : '',
        dims ? el('span', { className: 'rec-win-dims', textContent: dims }) : '',
      );
      const title = el('div', { className: 'rec-win-title', textContent: w.title });
      item.append(top, title);
      return item;
    };

    groups.forEach(g => {
      const items = wins.filter(w => w.category === g.key);
      if (!items.length) return;
      if (g.key === 'other' && !g.open) {
        const det = el('details', { className: 'rec-other-group', open: otherWasOpen },
          el('summary', { textContent: `${g.label} (${items.length})` }),
          el('div', { className: 'rec-group-grid' }, ...items.map(renderWinItem)),
        );
        list.append(det);
      } else {
        const sec = el('div', { className: 'rec-group' },
          el('div', { className: 'rec-group-title', textContent: g.label }),
          el('div', { className: 'rec-group-grid' }, ...items.map(renderWinItem)),
        );
        list.append(sec);
      }
    });
    updateArmedWindow();
  } catch (e) {
    list.innerHTML = '';
    list.append(el('p', { className: 'msg err', textContent: e.message }));
  }
}

function syncStopButtonLabel() {
  const stopBtn = $('#rec-stop-btn');
  if (!stopBtn) return;
  stopBtn.textContent = $('#rec-auto-notes')?.checked ? 'Stop & Generate Notes' : 'Stop & Save';
}

function recSvgIcon(id) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', 'icon');
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#${id}`);
  s.appendChild(u);
  return s;
}

function renderRecorderStatus(st) {
  const active = st.state === 'recording' || st.state === 'finalizing';
  recActiveId = active ? (st.rec_id || '') : '';
  $('#rec-nav-dot')?.classList.toggle('hidden', !active);
  $('#rec-active-card')?.classList.toggle('hidden', !active);
  $('#rec-setup-grid')?.classList.toggle('hidden', active);

  const island = $('#rec-island');
  if (island) {
    island.classList.toggle('hidden', !active);
    if (active) {
      const timerTxt = st.state === 'finalizing' ? 'Saving…' : fmtDuration(st.elapsed_s);
      $('#rec-island-timer').textContent = timerTxt;
      const isWarn = !!(st.warning && st.state === 'recording');
      island.classList.toggle('is-warn', isWarn);
      $('#rec-island-label').textContent = isWarn
        ? 'Minimized — click to fix'
        : (st.app_name || st.title || 'Recording lecture');
    }
  }

  if (active) {
    $('#rec-timer').textContent = st.state === 'finalizing' ? 'Saving…' : fmtDuration(st.elapsed_s);
    $('#rec-live-title').textContent = st.title || st.window_title || 'Recording…';
    const resTag = st.capture_mode === 'audio'
      ? 'Audio only'
      : `${st.max_height ? `${st.max_height}p · ` : ''}${st.fps} fps`;
    $('#rec-live-app').textContent = st.app_name ? `${st.app_name} · ${resTag}` : resTag;
    const cd = $('#rec-countdown-pill');
    if (cd) {
      if (st.max_duration_s > 0 && st.state === 'recording') {
        cd.textContent = `Auto-stop ${fmtDuration(st.remaining_s)}`;
        cd.classList.remove('hidden');
      } else {
        cd.classList.add('hidden');
      }
    }
    const refsCnt = $('#rec-live-refs-count');
    if (refsCnt) refsCnt.textContent = st.refs_count ? `(${st.refs_count} attached)` : '';

    const modeLabel = st.audio_mode === 'app_loopback'
      ? 'App audio isolated'
      : (st.audio_mode === 'system_loopback' ? 'System audio' : 'No app audio');
    $('#rec-audio-pill').textContent = st.mic_active ? `${modeLabel} + Mic` : modeLabel;

    const warn = $('#rec-live-warn');
    if (st.warning) {
      warn.textContent = st.warning;
      warn.classList.remove('hidden');
      if (st.warning !== recLastWarn) {
        recLastWarn = st.warning;
        sendBrowserNotification('openotes — Recording warning', st.warning);
      }
    } else {
      warn.classList.add('hidden');
      recLastWarn = '';
    }
    syncStopButtonLabel();
    $('#rec-stop-btn').disabled = st.state === 'finalizing';
  } else {
    recLastWarn = '';
  }
}

$('#rec-island')?.addEventListener('click', () => showTab('record'));

async function pollRecorderStatus() {
  const st = await api('/api/recorder/status');
  renderRecorderStatus(st);
  if (st.state === 'recording' || st.state === 'finalizing') {
    if (!recPollTimer) {
      recPollTimer = setInterval(() => pollRecorderStatus().catch(() => {}), 1000);
    }
  } else {
    if (recPollTimer) {
      clearInterval(recPollTimer);
      recPollTimer = null;
    }
    if (st.error) {
      const msg = $('#rec-msg');
      if (msg) { msg.textContent = st.error; msg.className = 'msg err'; }
      sendBrowserNotification('openotes — Recording error', st.error);
    }
    if (st.auto_stopped) {
      await loadSavedRecordings();
      if (st.auto_job) {
        showTab('new');
        watchJob(st.auto_job.id, st.auto_job.title);
        loadNoteJobs();
      }
    }
  }
  return st;
}

async function loadSavedRecordings() {
  const box = $('#rec-saved-list');
  if (!box) return;
  try {
    const data = await api('/api/recorder/recordings');
    const recs = data.recordings || [];
    box.innerHTML = '';
    if (!recs.length) {
      box.append(el('p', { className: 'hint', textContent: 'No saved recordings yet. Record a window above to get started.' }));
      return;
    }
    recs.forEach(r => {
      const wrap = el('div', { className: 'rec-saved-item' });
      const topRow = el('div', { className: 'rec-saved-row' });
      const audioLabel = r.capture_mode === 'audio'
        ? 'Audio only'
        : (r.audio_mode === 'app_loopback' ? 'Isolated audio' : (r.audio_mode === 'system_loopback' ? 'System audio' : 'Video'));
      const refCount = (r.refs?.files?.length || 0) + (r.refs?.urls?.length || 0);
      const refTag = refCount ? `${refCount} ref${refCount > 1 ? 's' : ''}` : '';
      const parts = [fmtRecDate(r.created), r.app_name || 'App', fmtDuration(r.duration_s), fmtBytes(r.file_size), audioLabel, refTag].filter(Boolean);
      const displayTitle = (r.job_status === 'done' && r.job_title) ? r.job_title : (r.title || 'Lecture recording');
      const info = el('div', { className: 'rec-saved-info' },
        el('strong', { textContent: displayTitle, title: displayTitle }),
        el('div', { className: 'hint', textContent: parts.join(' · ') }),
      );
      const actions = el('div', { className: 'rec-saved-actions' });

      const startGen = async (btn) => {
        setBusy(btn, true);
        try {
          const res = await post(`/api/recorder/recordings/${encodeURIComponent(r.rec_id)}/generate`, {
            options: readOptions(),
          });
          showTab('new');
          watchJob(res.job.id, res.job.title);
          loadNoteJobs();
        } catch (e) {
          alert(e.message);
        } finally {
          setBusy(btn, false);
        }
      };

      if (r.job_id && (r.job_status === 'queued' || r.job_status === 'running')) {
        const progBtn = el('button', { type: 'button', className: 'primary', textContent: 'Generating…' });
        progBtn.onclick = () => {
          showTab('new');
          watchJob(r.job_id, r.job_title || r.title);
        };
        actions.append(progBtn);
      } else if (r.job_id && r.job_status === 'done') {
        const viewBtn = el('button', { type: 'button', className: 'primary', textContent: 'View notes' });
        viewBtn.onclick = () => {
          showTab('history');
          openJob(r.job_id);
        };
        actions.append(viewBtn);
      } else {
        const genBtn = el('button', { type: 'button', className: 'primary', textContent: 'Generate notes' });
        genBtn.onclick = () => startGen(genBtn);
        actions.append(genBtn);
      }

      const previewBtn = el('button', {
        type: 'button',
        className: 'rec-icon-btn',
        title: 'Preview recording',
        'aria-label': 'Preview recording',
      }, recSvgIcon('icon-play'));
      const previewWrap = el('div', { className: 'rec-preview-wrap hidden' });
      previewBtn.onclick = () => {
        const hidden = previewWrap.classList.toggle('hidden');
        previewBtn.classList.toggle('is-active', !hidden);
        previewBtn.title = hidden ? 'Preview recording' : 'Hide preview';
        if (!hidden && !previewWrap.firstChild) {
          const mediaTag = r.media_ext === 'm4a' ? 'audio' : 'video';
          previewWrap.append(el(mediaTag, {
            controls: true,
            preload: 'metadata',
            src: `/api/recorder/recordings/${encodeURIComponent(r.rec_id)}/file`,
          }));
        } else if (hidden && previewWrap.firstChild) {
          previewWrap.firstChild.pause?.();
        }
      };
      actions.append(previewBtn);

      const dlLink = el('a', {
        className: 'rec-icon-btn',
        href: `/api/recorder/recordings/${encodeURIComponent(r.rec_id)}/file`,
        title: 'Download MP4',
        'aria-label': 'Download MP4',
      }, recSvgIcon('icon-download'));
      actions.append(dlLink);

      if (r.job_id && r.job_status === 'done') {
        const regenBtn = el('button', {
          type: 'button',
          className: 'rec-icon-btn',
          title: 'Regenerate notes',
          'aria-label': 'Regenerate notes',
        }, recSvgIcon('icon-refresh'));
        regenBtn.onclick = () => startGen(regenBtn);
        actions.append(regenBtn);
      }

      const delBtn = el('button', {
        type: 'button',
        className: 'rec-icon-btn rec-icon-del',
        title: 'Delete recording',
        'aria-label': 'Delete recording',
      }, recSvgIcon('icon-trash'));
      delBtn.onclick = async () => {
        if (!confirm('Delete this recording MP4?')) return;
        await api(`/api/recorder/recordings/${encodeURIComponent(r.rec_id)}`, { method: 'DELETE' });
        loadSavedRecordings();
      };
      actions.append(delBtn);

      topRow.append(info, actions);
      wrap.append(topRow, previewWrap);
      box.append(wrap);
    });
  } catch (e) {
    box.innerHTML = '';
    box.append(el('p', { className: 'msg err', textContent: e.message }));
  }
}

$$('#rec-mode-pills .rec-seg-btn').forEach(b => {
  b.addEventListener('click', () => {
    recCaptureMode = b.dataset.mode === 'audio' ? 'audio' : 'video';
    $$('#rec-mode-pills .rec-seg-btn').forEach(x => x.classList.toggle('active', x === b));
    $('#rec-video-only-opts')?.classList.toggle('hidden', recCaptureMode === 'audio');
    $('#rec-cursor-row')?.classList.toggle('hidden', recCaptureMode === 'audio');
    updateArmedWindow();
  });
});

$$('#rec-fps-pills .rec-fps-btn').forEach(b => {
  b.addEventListener('click', () => {
    recSelectedFps = Number(b.dataset.fps || 24);
    $$('#rec-fps-pills .rec-fps-btn').forEach(x => x.classList.toggle('active', x === b));
  });
});

const refDrop = $('#rec-ref-drop');
const refInput = $('#rec-ref-files');
refDrop?.addEventListener('click', () => refInput?.click());
refDrop?.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); refInput?.click(); } });
refDrop?.addEventListener('dragover', (e) => { e.preventDefault(); refDrop.classList.add('dragover'); });
refDrop?.addEventListener('dragleave', () => refDrop.classList.remove('dragover'));
refDrop?.addEventListener('drop', (e) => { e.preventDefault(); refDrop.classList.remove('dragover'); addRefFiles(e.dataTransfer?.files); });
refInput?.addEventListener('change', () => { addRefFiles(refInput.files); refInput.value = ''; });

$('#rec-live-ref-add-url')?.addEventListener('click', async () => {
  const inp = $('#rec-live-ref-url');
  const val = inp?.value.trim();
  if (!val || !recActiveId) return;
  try {
    await uploadRecordingRefs(recActiveId, [], val);
    inp.value = '';
    await pollRecorderStatus();
  } catch (e) { alert(e.message); }
});
$('#rec-live-ref-file-btn')?.addEventListener('click', () => $('#rec-live-ref-files')?.click());
$('#rec-live-ref-files')?.addEventListener('change', async (e) => {
  const fl = [...(e.target.files || [])];
  e.target.value = '';
  if (!fl.length || !recActiveId) return;
  try {
    await uploadRecordingRefs(recActiveId, fl, '');
    await pollRecorderStatus();
  } catch (err) { alert(err.message); }
});

$('#rec-test-notify')?.addEventListener('click', async () => {
  if ('Notification' in window && Notification.permission === 'default') {
    await Notification.requestPermission().catch(() => {});
  }
  await post('/api/recorder/notify-test', {});
  sendBrowserNotification('openotes — Notifications active', 'Windows & browser alerts are working.');
});

$('#rec-refresh-btn')?.addEventListener('click', () => loadRecorderWindows(true));
$('#rec-auto-notes-pre')?.addEventListener('change', (e) => {
  if ($('#rec-auto-notes')) $('#rec-auto-notes').checked = e.target.checked;
  syncStopButtonLabel();
});
$('#rec-auto-notes')?.addEventListener('change', (e) => {
  if ($('#rec-auto-notes-pre')) $('#rec-auto-notes-pre').checked = e.target.checked;
  syncStopButtonLabel();
});

$('#rec-start-btn')?.addEventListener('click', async () => {
  const btn = $('#rec-start-btn');
  const msg = $('#rec-msg');
  if (!recSelectedHwnd) return;
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  msg.textContent = '';
  msg.className = 'msg';
  setBusy(btn, true);
  try {
    const autoGen = !!$('#rec-auto-notes-pre')?.checked;
    const st = await post('/api/recorder/start', {
      hwnd: recSelectedHwnd,
      title: $('#rec-title').value.trim(),
      capture_mode: recCaptureMode,
      audio_source: $('#rec-audio-source')?.value || 'app',
      fps: recSelectedFps,
      max_height: Number($('#rec-max-height')?.value || 1080),
      max_duration_s: Number($('#rec-auto-stop')?.value || 0),
      include_mic: !!$('#rec-mic').checked,
      capture_cursor: !!$('#rec-cursor').checked,
      auto_generate: autoGen,
      options: autoGen ? readOptions() : {},
    });
    const rawUrls = $('#rec-ref-urls')?.value || '';
    if (st.rec_id && (recRefFiles.length || rawUrls.trim())) {
      await uploadRecordingRefs(st.rec_id, recRefFiles, rawUrls);
      recRefFiles = [];
      renderRefChips();
      if ($('#rec-ref-urls')) $('#rec-ref-urls').value = '';
    }
    await pollRecorderStatus();
  } catch (e) {
    msg.textContent = e.message;
    msg.className = 'msg err';
  } finally {
    setBusy(btn, false);
  }
});

$('#rec-stop-btn')?.addEventListener('click', async () => {
  const btn = $('#rec-stop-btn');
  setBusy(btn, true);
  try {
    const autoGen = !!$('#rec-auto-notes').checked;
    const res = await post('/api/recorder/stop', {
      auto_generate: autoGen,
      options: autoGen ? readOptions() : {},
    });
    if ($('#rec-title')) $('#rec-title').value = '';
    await pollRecorderStatus();
    await loadSavedRecordings();
    loadRecorderWindows(true).catch(() => {});
    if (res.job) {
      showTab('new');
      watchJob(res.job.id, res.job.title);
      loadNoteJobs();
    }
  } catch (e) {
    alert(e.message);
  } finally {
    setBusy(btn, false);
  }
});
