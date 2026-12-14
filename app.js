'use strict';

// ---------------------------------------------------------------- constants
const API = 'https://generativelanguage.googleapis.com/v1beta';
const UPLOAD = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const MODEL = 'gemini-4-hydrogen';
const DAILY_LIMIT = 20;
const AUDIO_WINDOW = 15 * 60;
const VIDEO_WINDOW = 20 * 60;
const MAX_WINDOWS = 8;
const PACE_MS = 12000;
const POLL_MS = 5000;

const SYSTEM_INSTRUCTION =
  'You are a study assistant. You turn lectures, videos, PDFs and notes into accurate study ' +
  'material. Never invent facts that are not in the material. Write in the same language as the source.';

const PROMPT = [
  'Study the material provided and build study material from it.',
  '',
  'Return one JSON object matching the schema:',
  '- title: a short title for the material, at most 12 words',
  '- summary: 150 to 300 words of clear prose covering the main argument and the structure',
  '- key_points: 5 to 8 bullet points, one sentence each',
  '- flashcards: 8 to 15 cards, a question on one side and a short answer on the other',
  '- quiz: 5 multiple choice questions, 4 options each, exactly one correct, correct_index',
  '  is 0 to 3, plus a one line explanation of the answer'
].join('\n');

const TRANSCRIBE_INSTRUCTION =
  'You transcribe recordings word for word. You never summarise, never paraphrase, never add ' +
  'commentary, and never leave anything out.';

const TRANSCRIBE_PROMPT = [
  'Write out everything that is said in this recording, word for word, in the language it is',
  'spoken. Keep the order. Do not summarise, do not comment, do not add headings. If two people',
  'speak, start a new line when the speaker changes. Return only the words.'
].join(' ');

const CUT_SHORT = "Google's answer hit its length limit, so the transcript may stop before the end.";

// ------------------------------------------------------------------ schema
function digestSchema() {
  const card = {
    type: 'object',
    properties: { question: { type: 'string' }, answer: { type: 'string' } },
    required: ['question', 'answer']
  };
  const quiz = {
    type: 'object',
    properties: {
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
      correct_index: { type: 'integer' },
      explanation: { type: 'string' }
    },
    required: ['question', 'options', 'correct_index']
  };
  return {
    type: 'object',
    properties: {
      title: { type: 'string' },
      summary: { type: 'string' },
      key_points: { type: 'array', items: { type: 'string' } },
      flashcards: { type: 'array', items: card },
      quiz: { type: 'array', items: quiz }
    },
    required: ['title', 'summary', 'key_points', 'flashcards', 'quiz']
  };
}

function partialSchema() {
  return {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      key_points: { type: 'array', items: { type: 'string' } }
    },
    required: ['summary', 'key_points']
  };
}

// --------------------------------------------------------------- storage
const KEY_SLOT = 'ld.key';
// Injected at deploy time by .github/workflows/pages.yml from the GEMINI_API_KEY secret.
// Empty means no shared key: every visitor then pastes their own.
const BUILTIN_KEY = String(window.LD_BUILTIN_KEY || '').trim();
const PENDING_SLOT = 'ld.pending';

function savedKey() { return localStorage.getItem(KEY_SLOT) || ''; }

/** The key this page actually uses: the visitor's own if they pasted one, else the shared one. */
function activeKey() { return savedKey() || BUILTIN_KEY; }

/** Stable short name for a key so each key keeps its own count. Not a security boundary. */
function keyId(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function pacificDay() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function usedToday(key) {
  if (!key) return 0;
  const id = keyId(key);
  if (localStorage.getItem('ld.day.' + id) !== pacificDay()) return 0;
  return Number(localStorage.getItem('ld.count.' + id) || 0);
}

function countRequest(key) {
  if (!key) return;
  const id = keyId(key);
  const today = pacificDay();
  const soFar = localStorage.getItem('ld.day.' + id) === today
    ? Number(localStorage.getItem('ld.count.' + id) || 0)
    : 0;
  localStorage.setItem('ld.day.' + id, today);
  localStorage.setItem('ld.count.' + id, String(soFar + 1));
  renderQuota();
}

function uncountRequest(key) {
  if (!key) return;
  const id = keyId(key);
  if (localStorage.getItem('ld.day.' + id) !== pacificDay()) return;
  const now = Number(localStorage.getItem('ld.count.' + id) || 0);
  if (now > 0) localStorage.setItem('ld.count.' + id, String(now - 1));
  renderQuota();
}

// -------------------------------------------------------------------- api
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

class ApiError extends Error {
  constructor(message, retryable) { super(message); this.retryable = !!retryable; }
}

function explain(status, body) {
  let detail = '';
  try { detail = (JSON.parse(body).error || {}).message || ''; } catch (e) { detail = body.slice(0, 400); }
  const daily = /per day/i.test(detail);
  let message;
  if (status === 400 && /api key/i.test(detail)) {
    message = 'That Gemini key was rejected. Check it in Google AI Studio and paste it again.';
  } else if (status === 429 && daily) {
    message = 'The free Gemini allowance for today is used up for this key. It resets at midnight Pacific time.';
  } else if (status === 429) {
    message = 'This key is being rate limited right now. Wait a minute and try again.';
  } else if (status === 403) {
    message = 'This key is not allowed to use ' + MODEL + '.';
  } else if (status === 503) {
    message = 'Google is busy right now. That is their side, not this page. Nothing was generated, so this attempt was not counted against today. Try again in a minute or two.';
  } else if (status >= 500) {
    message = "Google's side had a problem (" + status + '). Nothing was generated, so this attempt was not counted against today. Try again.';
  } else {
    message = 'Request failed (' + status + ').';
  }
  if (detail) message += '\n\n' + detail;
  // Only a plain rate limit is worth retrying: retrying a 5xx silently spends another request.
  return new ApiError(message, status === 429 && !daily);
}

async function call(path, options, count) {
  const key = activeKey();
  if (count !== false) countRequest(key);
  const headers = Object.assign({ 'x-goog-api-key': key }, (options && options.headers) || {});
  const res = await fetch(API + path, Object.assign({}, options, { headers }));
  const text = await res.text();
  if (!res.ok) {
    // A 503 means Google never took the request, so take it back off the count.
    if (res.status === 503) uncountRequest(key);
    throw explain(res.status, text);
  }
  return JSON.parse(text);
}

async function withRetry(fn) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (!(e instanceof ApiError) || !e.retryable) throw e;
      await sleep(Math.min(60000, 10000 * Math.pow(2, attempt)));
    }
  }
  throw last;
}

function outputText(root) {
  let text = '';
  for (const step of root.steps || []) {
    if (step.type !== 'model_output') continue;
    for (const part of step.content || []) {
      if (part.type === 'text') text += part.text || '';
    }
  }
  return text;
}

function jsonOf(root) {
  let text = outputText(root).trim();
  if (text.startsWith('```json')) text = text.slice(7);
  else if (text.startsWith('```')) text = text.slice(3);
  if (text.endsWith('```')) text = text.slice(0, -3);
  return JSON.parse(text.trim());
}

async function createInteraction(parts, background, schema) {
  const body = { model: MODEL, system_instruction: SYSTEM_INSTRUCTION, input: parts };
  if (background) body.background = true;
  if (schema) body.response_format = { type: 'text', mime_type: 'application/json', schema: schema };
  return withRetry(() => call('/interactions', {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }
  }));
}

async function poll(id) { return call('/interactions/' + id, { method: 'GET' }, false); }

async function waitFor(id, what) {
  while (true) {
    checkCancelled();
    await sleep(POLL_MS);
    checkCancelled();
    const job = await poll(id);
    if (job.status === 'completed' || job.status === 'incomplete') return job;
    if (job.status === 'failed' || job.status === 'cancelled') {
      let why = "The job failed on Google's side.";
      if (job.errors && job.errors.length) why = 'The job failed: ' + (job.errors[0].message || why);
      throw new ApiError(why, false);
    }
    setStage('Still working on ' + what);
  }
}

async function uploadFile(file) {
  const key = activeKey();
  // An upload does not spend the model allowance, so it is not counted.
  const res = await fetch(UPLOAD, {
    method: 'POST',
    headers: {
      'x-goog-api-key': key,
      'X-Goog-Upload-Protocol': 'raw',
      'X-Goog-Upload-Header-Content-Length': String(file.size),
      'X-Goog-Upload-Header-Content-Type': file.type,
      'Content-Type': file.type
    },
    body: file
  });
  const text = await res.text();
  // An upload was never counted, so there is nothing to take back here.
  if (!res.ok) throw explain(res.status, text);
  const info = JSON.parse(text).file || {};
  if (!info.uri) throw new ApiError('The upload came back without a file address.', false);

  let state = info.state;
  let waited = 0;
  while (state !== 'ACTIVE' && info.name && waited < 180000) {
    await sleep(3000);
    waited += 3000;
    const fresh = await call('/' + info.name, { method: 'GET' }, false);
    state = fresh.state;
  }
  if (state !== 'ACTIVE') {
    throw new ApiError("The file is still being processed on Google's side. Try again in a moment.", false);
  }
  return info.uri;
}

// -------------------------------------------------------------------- ui
const $ = id => document.getElementById(id);
let busy = false;
let startedAt = 0;
let stage = '';
let cancelled = false;
let ticker = null;

function setStage(text) {
  stage = text;
  $('stage').textContent = text + '   ' + elapsed();
}

function elapsed() {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function setBusy(value) {
  busy = value;
  $('go').disabled = value;
  $('cancel').hidden = !value;
  $('progress').hidden = !value;
  if (value) {
    startedAt = Date.now();
    if (ticker) clearInterval(ticker);
    ticker = setInterval(() => { if (busy) setStage(stage); }, 1000);
  } else if (ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

function showError(message) {
  $('error').textContent = message;
  $('error').hidden = false;
}

function clearError() { $('error').hidden = true; }

function renderKeyState() {
  const mine = savedKey();
  const key = activeKey();
  if (!key) {
    $('key-state').textContent = 'No key yet';
    $('forget').hidden = true;
    return;
  }
  if (mine) {
    $('key-state').textContent = 'Using your own key ending in ' + mine.slice(-4);
    $('forget').hidden = false;
    return;
  }
  $('key-state').textContent = 'Using the shared key ending in ' + BUILTIN_KEY.slice(-4);
  $('forget').hidden = true;
}

function renderQuota() {
  const used = usedToday(activeKey());
  $('quota').textContent = 'Requests sent today: ' + used + ' of ' + DAILY_LIMIT;
  $('quota').style.color = used >= DAILY_LIMIT ? '#F87171' : '#9AA4BF';
}

function refresh() { renderKeyState(); renderQuota(); }

// ------------------------------------------------------------------ parts
function part(text) { return { type: 'text', text: text }; }

function videoPart(uri, mime, startSeconds, endSeconds) {
  const p = { type: 'video', uri: uri };
  if (mime) p.mime_type = mime;
  const processing = { type: 'static' };
  if (startSeconds != null && endSeconds != null) {
    processing.start_offset = startSeconds + 's';
    processing.end_offset = endSeconds + 's';
  }
  processing.content_layers = ['audio'];
  p.processing = processing;
  return p;
}

function mediaPart(uri, mime, startSeconds, endSeconds) {
  const isAudio = mime.indexOf('audio/') === 0;
  if (isAudio) {
    const p = { type: 'audio', uri: uri, mime_type: mime };
    if (startSeconds != null && endSeconds != null) {
      p.processing = { type: 'static', start_offset: startSeconds + 's', end_offset: endSeconds + 's' };
    }
    return p;
  }
  return videoPart(uri, mime, startSeconds, endSeconds);
}

function documentPart(uri, startPage, endPage) {
  return {
    type: 'document',
    uri: uri,
    mime_type: 'application/pdf',
    processing: { type: 'static', page_options: { start_page: startPage, end_page: endPage } }
  };
}

function toDigest(root) {
  const data = jsonOf(root);
  return {
    title: String(data.title || ''),
    summary: String(data.summary || ''),
    keyPoints: Array.isArray(data.key_points) ? data.key_points.filter(Boolean) : [],
    flashcards: Array.isArray(data.flashcards)
      ? data.flashcards.filter(c => c && c.question && c.answer)
      : [],
    quiz: Array.isArray(data.quiz)
      ? data.quiz.filter(q => q && q.question && Array.isArray(q.options) && q.options.length > 1)
          .map(q => ({
            question: q.question,
            options: q.options,
            correctIndex: Math.min(Math.max(Number(q.correct_index) || 0, 0), q.options.length - 1),
            explanation: String(q.explanation || '')
          }))
      : [],
    transcript: null,
    transcriptNote: null
  };
}

// ------------------------------------------------------------------ flows
async function digestFromNotes(text) {
  setStage('Building your digest from the notes');
  const root = await createInteraction([part(PROMPT), part(text)], false, digestSchema());
  return toDigest(root);
}

async function digestFromYouTube(url) {
  setStage('Sending the link to Gemini');
  const job = await createInteraction(
    [part(PROMPT), { type: 'video', uri: url, processing: 'agentic' }], true, digestSchema());
  remember(job.id, 'the video');
  const done = await waitFor(job.id, 'the video');
  forgetPending();
  const digest = toDigest(done);
  const words = await transcriptOf(url, null, 0);
  digest.transcript = words.text;
  digest.transcriptNote = words.note;
  return digest;
}

async function digestFromPdf(file) {
  if (file.size > 50 * 1024 * 1024) {
    throw new ApiError('That PDF is over 50 MB, which is more than Gemini accepts in one file. Split it and try again.', false);
  }
  setStage('Uploading the PDF');
  const uri = await uploadFile(file);
  const pages = await pdfPageCount(file);
  if (!pages || pages <= 100) {
    setStage('Reading the document');
    const root = await withRetry(() => createInteraction(
      [part(PROMPT), documentPart(uri, 1, pages || 1)], false, digestSchema()));
    return toDigest(root);
  }
  const needed = Math.ceil(pages / 100);
  const doing = Math.min(needed, 10);
  const pieces = [];
  for (let i = 0; i < doing; i++) {
    checkCancelled();
    const start = i * 100 + 1;
    const end = Math.min(start + 99, pages);
    setStage('Summarising pages ' + start + '-' + end + ' of ' + pages + '  (part ' + (i + 1) + ' of ' + doing + ')');
    const root = await withRetry(() => createInteraction([
      part('Summarise pages ' + start + ' to ' + end + ' of this book. Give the argument, the facts a student must keep and the terms worth memorising. Cover the whole range, not just the start.'),
      documentPart(uri, start, end)
    ], false, partialSchema()));
    const data = jsonOf(root);
    pieces.push({
      start: start, end: end,
      summary: String(data.summary || ''),
      points: (data.key_points || []).join('; ')
    });
    if (i < doing - 1) { checkCancelled(); await sleep(PACE_MS); }
  }
  checkCancelled();
  setStage('Merging ' + pieces.length + ' parts into one digest');
  const merged = pieces.map(p => 'Pages ' + p.start + '-' + p.end + ': ' + p.summary + '\nKey points: ' + p.points).join('\n\n');
  const root = await withRetry(() => createInteraction([
    part('Below are summaries of consecutive parts of one book, in order. Merge them into one digest of the entire book: a summary that follows the book from beginning to end, 8 to 10 key points, 12 to 15 flashcards drawn from across the whole book rather than the early chapters, and 6 quiz questions spanning the whole book.\n\n' + merged)
  ], false, digestSchema()));
  const digest = toDigest(root);
  if (doing < needed) {
    digest.formatWarning = 'This book is long, so this digest covers pages 1-' + (doing * 100) + ' of ' + pages + '.';
  }
  return digest;
}

async function digestFromMedia(file) {
  setStage('Uploading the recording');
  const uri = await uploadFile(file);
  const seconds = await mediaDuration(file);
  const isAudio = file.type.indexOf('audio/') === 0;
  const media = isAudio
    ? { type: 'audio', uri: uri, mime_type: file.type }
    : { type: 'video', uri: uri, mime_type: file.type, processing: 'agentic' };
  setStage('Working on the recording');
  const job = await createInteraction([part(PROMPT), media], true, digestSchema());
  remember(job.id, 'the recording');
  const done = await waitFor(job.id, 'the recording');
  forgetPending();
  const digest = toDigest(done);
  const words = await transcriptOf(uri, file.type, seconds);
  digest.transcript = words.text;
  digest.transcriptNote = words.note;
  return digest;
}

/** Word for word text: in windows when the length is known, one job when it is not. */
async function transcriptOf(uri, mime, seconds) {
  const isAudio = mime && mime.indexOf('audio/') === 0;
  const window = isAudio ? AUDIO_WINDOW : VIDEO_WINDOW;
  let text = '';
  let note = null;

  if (!seconds || seconds <= 0) {
    setStage('Transcribing the whole video');
    const job = await createInteraction([part(TRANSCRIBE_PROMPT), videoPart(uri, mime, null, null)], true, null);
    remember(job.id, 'the transcript');
    const done = await waitFor(job.id, 'the transcript');
    forgetPending();
    if (done.status === 'incomplete') note = CUT_SHORT;
    return { text: outputText(done).trim(), note: note };
  }

  const needed = Math.ceil(seconds / window);
  const doing = Math.min(needed, MAX_WINDOWS);
  for (let i = 0; i < doing; i++) {
    checkCancelled();
    const start = i * window;
    const end = Math.min(start + window, Math.floor(seconds));
    setStage('Transcribing part ' + (i + 1) + ' of ' + doing);
    const job = await createInteraction([part(TRANSCRIBE_PROMPT), mediaPart(uri, mime, start, end)], true, null);
    remember(job.id, 'the transcript');
    const done = await waitFor(job.id, 'the transcript');
    forgetPending();
    if (done.status === 'incomplete') note = CUT_SHORT;
    const piece = outputText(done).trim();
    if (piece) text += (text ? '\n\n' : '') + piece;
    if (i < doing - 1) { checkCancelled(); await sleep(PACE_MS); }
  }
  if (needed > doing) {
    note = 'This recording is long, so the transcript covers the first ' +
      Math.floor(doing * window / 60) + ' minutes of ' + Math.ceil(seconds / 60) + '.';
  }
  return { text: text, note: note };
}

function remember(id, what) {
  localStorage.setItem(PENDING_SLOT, JSON.stringify({ id: id, what: what, at: Date.now() }));
}
function forgetPending() { localStorage.removeItem(PENDING_SLOT); }
function checkCancelled() { if (cancelled) throw new ApiError('Cancelled.', false); }

// ------------------------------------------------------------- file helpers
async function pdfPageCount(file) {
  try {
    const buf = await file.arrayBuffer();
    const text = new TextDecoder('latin1').decode(buf);
    const re = /\/Count\s+(\d+)/g;
    let best = 0;
    let m;
    while ((m = re.exec(text)) !== null) best = Math.max(best, Number(m[1]));
    return best;
  } catch (e) {
    return 0;
  }
}

function mediaDuration(file) {
  return new Promise(resolve => {
    const tag = file.type.indexOf('audio/') === 0 ? 'audio' : 'video';
    const el = document.createElement(tag);
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(value);
    };
    el.preload = 'metadata';
    el.onloadedmetadata = () => finish(isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => finish(0);
    setTimeout(() => finish(0), 8000);
    el.src = url;
  });
}

// ---------------------------------------------------------------- rendering
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function render(digest) {
  const view = $('digest-view');
  view.innerHTML = '';

  view.appendChild(el('h2', null, digest.title || 'Digest'));
  if (digest.formatWarning) view.appendChild(el('p', 'notice', digest.formatWarning));

  if (digest.summary) {
    view.appendChild(el('h3', null, 'Summary'));
    view.appendChild(el('p', 'body', digest.summary));
  }
  if (digest.keyPoints.length) {
    view.appendChild(el('h3', null, 'Key points'));
    const ul = el('ul');
    digest.keyPoints.forEach(p => ul.appendChild(el('li', null, p)));
    view.appendChild(ul);
  }
  if (digest.flashcards.length) {
    view.appendChild(el('h3', null, 'Flashcards (' + digest.flashcards.length + ')'));
    digest.flashcards.forEach((card, i) => {
      const box = el('div', 'card-line');
      box.appendChild(el('p', 'q', (i + 1) + '. ' + card.question));
      box.appendChild(el('p', 'a', card.answer));
      view.appendChild(box);
    });
  }
  if (digest.quiz.length) {
    view.appendChild(el('h3', null, 'Quiz (' + digest.quiz.length + ')'));
    const notes = [];
    const groups = [];
    digest.quiz.forEach((item, i) => {
      view.appendChild(el('p', 'quiz-q', (i + 1) + '. ' + item.question));
      const group = el('div');
      item.options.forEach((option, j) => {
        const label = el('label', 'quiz-opt');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'q' + i;
        input.value = String(j);
        label.appendChild(input);
        label.appendChild(el('span', null, option));
        group.appendChild(label);
      });
      view.appendChild(group);
      groups.push(group);
      const note = el('p', 'quiz-note');
      note.hidden = true;
      view.appendChild(note);
      notes.push(note);
    });
    const score = el('p', 'body');
    const check = el('button', 'primary', 'Check answers');
    check.addEventListener('click', () => {
      let right = 0;
      digest.quiz.forEach((item, i) => {
        const chosen = groups[i].querySelector('input:checked');
        const note = notes[i];
        note.hidden = false;
        const correct = item.options[item.correctIndex] || '';
        if (!chosen) {
          note.className = 'quiz-note';
          note.textContent = 'Not answered. Answer: ' + correct;
        } else if (Number(chosen.value) === item.correctIndex) {
          right++;
          note.className = 'quiz-note good';
          note.textContent = item.explanation ? 'Correct. ' + item.explanation : 'Correct.';
        } else {
          note.className = 'quiz-note bad';
          note.textContent = 'Not quite. Answer: ' + correct + '.' + (item.explanation ? ' ' + item.explanation : '');
        }
      });
      score.textContent = 'Score: ' + right + ' / ' + digest.quiz.length;
    });
    view.appendChild(check);
    view.appendChild(score);
  }

  const transcriptView = $('transcript-view');
  transcriptView.innerHTML = '';
  const hasTranscript = !!(digest.transcript && digest.transcript.trim());
  $('tabs').hidden = !hasTranscript;

  if (hasTranscript) {
    const words = digest.transcript.trim().split(/\s+/).length;
    $('tab-transcript').textContent = 'Transcript (' + words + ' words)';
    if (digest.transcriptNote) transcriptView.appendChild(el('p', 'notice', digest.transcriptNote));

    const copy = el('button', 'ghost', 'Copy transcript');
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(digest.transcript);
        copy.textContent = 'Copied';
      } catch (e) {
        const area = document.createElement('textarea');
        area.value = digest.transcript;
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
        copy.textContent = 'Copied';
      }
    });
    transcriptView.appendChild(copy);
    const text = el('p', null, digest.transcript);
    text.id = 'transcript-text';
    transcriptView.appendChild(text);
  }

  showTab('digest');
  $('input-screen').hidden = true;
  $('result-screen').hidden = false;
  window.scrollTo(0, 0);
}

function showTab(which) {
  const digestOn = which === 'digest';
  $('digest-view').hidden = !digestOn;
  $('transcript-view').hidden = digestOn;
  $('tab-digest').classList.toggle('active', digestOn);
  $('tab-transcript').classList.toggle('active', !digestOn);
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------- wiring
let pickedFile = null;

function resetInputs() {
  $('source').value = '';
  pickedFile = null;
  $('file').value = '';
  $('file-name').hidden = true;
  $('result-screen').hidden = true;
  $('input-screen').hidden = false;
  clearError();
  setBusy(false);
  refresh();
}

function describeFile(file) {
  const mb = (file.size / (1024 * 1024)).toFixed(1);
  return 'Attached: ' + file.name + ' (' + mb + ' MB)';
}

function isYouTube(text) {
  return /(youtube\.com\/(watch|shorts|live|embed)|youtu\.be\/)/i.test(text);
}

async function run() {
  clearError();
  if (!activeKey()) { showError('Paste a Gemini API key first, then save it.'); return; }

  const typed = $('source').value.trim();
  if (!pickedFile && !typed) {
    showError('Give me something to work from: a YouTube link, a file, or your notes.');
    return;
  }
  if (!pickedFile && /^https?:\/\//i.test(typed) && !isYouTube(typed)) {
    showError('Only YouTube links can be read from a URL. Paste the notes instead, or pick a file.');
    return;
  }

  cancelled = false;
  setBusy(true);
  setStage('Getting started');

  try {
    let digest;
    if (pickedFile && pickedFile.type === 'application/pdf') {
      digest = await digestFromPdf(pickedFile);
    } else if (pickedFile) {
      digest = await digestFromMedia(pickedFile);
    } else if (isYouTube(typed)) {
      digest = await digestFromYouTube(typed);
    } else {
      digest = await digestFromNotes(typed);
    }
    setBusy(false);
    refresh();
    try {
      localStorage.setItem('ld.last', JSON.stringify({ at: Date.now(), digest: digest }));
    } catch (e) { /* a very long transcript may not fit; the digest still shows now */ }
    render(digest);
  } catch (e) {
    setBusy(false);
    refresh();
    showError(e && e.message ? e.message : 'Something went wrong.');
  }
}

function restoreLast() {
  try {
    const raw = localStorage.getItem('ld.last');
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || !saved.digest || Date.now() - saved.at > 24 * 60 * 60 * 1000) {
      localStorage.removeItem('ld.last');
      return;
    }
    render(saved.digest);
    showError('This is the digest you made earlier. A long job keeps running on Google\'s side even if you leave the page, but the result only comes back to a page that stays open.');
  } catch (e) { localStorage.removeItem('ld.last'); }
}

function init() {
  refresh();

  $('save-key').addEventListener('click', () => {
    const value = $('key').value.trim();
    if (!value) { showError('Paste a key first.'); return; }
    localStorage.setItem(KEY_SLOT, value);
    $('key').value = '';
    clearError();
    refresh();
  });

  $('forget').addEventListener('click', () => {
    localStorage.removeItem(KEY_SLOT);
    refresh();
  });

  $('pick-pdf').addEventListener('click', () => {
    $('file').accept = 'application/pdf';
    $('file').click();
  });

  $('pick-media').addEventListener('click', () => {
    $('file').accept = 'audio/*,video/*';
    $('file').click();
  });

  $('file').addEventListener('change', () => {
    const file = $('file').files && $('file').files[0];
    if (!file) return;
    pickedFile = file;
    $('source').value = '';
    $('file-name').textContent = describeFile(file);
    $('file-name').hidden = false;
  });

  $('source').addEventListener('input', () => {
    if ($('source').value.trim() && pickedFile) {
      pickedFile = null;
      $('file').value = '';
      $('file-name').hidden = true;
    }
  });

  $('go').addEventListener('click', run);
  $('cancel').addEventListener('click', () => {
    cancelled = true;
    showError('Cancelling. Google may still finish the part it is on.');
  });
  $('again').addEventListener('click', resetInputs);
  $('tab-digest').addEventListener('click', () => showTab('digest'));
  $('tab-transcript').addEventListener('click', () => showTab('transcript'));

  const last = localStorage.getItem('ld.last');
  if (last) {
    const button = document.createElement('button');
    button.className = 'ghost';
    button.textContent = 'Show my last digest';
    button.addEventListener('click', restoreLast);
    $('input-screen').appendChild(button);
  }
}

document.addEventListener('DOMContentLoaded', init);
