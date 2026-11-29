/**
 * @fileoverview Ask Saans AI drawer, Gemini sessionStorage key bar, offline fallback replies, and voice STT/TTS.
 */

import { $, el, sourceLink, toast, state } from './state.js';
import { api } from './api.js';

let askAbort;

/**
 * Reads the tab-scoped Gemini API key from sessionStorage.
 * @returns {string} Trimmed API key or empty string.
 */
export function getGeminiKey() {
  try {
    return (sessionStorage.getItem('saans_gemini_key') || '').trim();
  } catch {
    // sessionStorage can be blocked in restricted browser contexts
    return '';
  }
}

/**
 * Saves or clears the tab-scoped Gemini API key in sessionStorage.
 * @param {string} rawKey - Candidate API key input.
 */
export function applyGeminiKeyInput(rawKey) {
  const val = rawKey.trim();
  if (val) {
    try {
      sessionStorage.setItem('saans_gemini_key', val);
    } catch {
      toast('Could not store key in sessionStorage.');
      return;
    }
    setAiKeyBarOpen(false);
    syncAiControls(true);
    toast('Gemini API key saved for this tab');
  } else {
    clearGeminiKey();
  }
}

/**
 * Removes any stored Gemini API key from sessionStorage and resets key controls.
 */
export function clearGeminiKey() {
  try {
    sessionStorage.removeItem('saans_gemini_key');
  } catch {
    // Ignore storage removal errors in restricted browser contexts
  }
  if ($('geminiKeyInput')) $('geminiKeyInput').value = '';
  syncAiControls(false);
  toast('Gemini API key cleared');
}

/**
 * Synchronizes Gemini toggle visibility, button label, and status text with current session/key state.
 * @param {boolean} [autoCheck=false] - Whether to automatically enable the AI checkbox if a key/provider is ready.
 */
export function syncAiControls(autoCheck = false) {
  const userKey = getGeminiKey();
  const hasUserKey = Boolean(userKey);
  const provider = state.session?.aiProvider || 'none';
  const hasServerAi = Boolean(state.session?.aiAvailable);
  const geminiActive = hasUserKey || provider === 'gemini';

  $('aiChoice').hidden = !(hasUserKey || hasServerAi);
  if (autoCheck && (hasUserKey || hasServerAi)) {
    $('useAI').checked = true;
  }

  const keyBtn = $('aiKeyBtn');
  keyBtn.classList.toggle('has-key', geminiActive);
  keyBtn.textContent = hasUserKey ? 'GEMINI ✓' : provider === 'gemini' ? 'GEMINI ENV' : 'API KEY';

  $('aiChoiceLabel').textContent = geminiActive
    ? 'Use Gemini synthesis (city, AQI & setup only)'
    : 'Use AI synthesis (city, AQI & setup only)';

  if ($('useAI').checked && geminiActive) {
    $('aiModeLabel').textContent = 'Gemini Ready';
  } else if ($('useAI').checked && hasServerAi) {
    $('aiModeLabel').textContent = 'AI Ready';
  } else {
    $('aiModeLabel').textContent = 'Evidence-Grounded';
  }

  $('geminiKeyNote').textContent = hasUserKey
    ? 'Gemini key active in this tab (sessionStorage). Clear anytime.'
    : provider === 'gemini'
      ? 'Server GEMINI_API_KEY is active. Paste a key here to override for this tab.'
      : 'Stored only in this browser tab (sessionStorage) — never saved on the server.';
}

/**
 * Opens or closes the inline Gemini key configuration bar and syncs #aiKeyBtn aria-expanded.
 * @param {boolean} isOpen - Target visibility state.
 */
export function setAiKeyBarOpen(isOpen) {
  const bar = $('aiKeyBar');
  const btn = $('aiKeyBtn');
  if (!bar || !btn) return;
  bar.hidden = !isOpen;
  btn.setAttribute('aria-expanded', String(isOpen));
  if (isOpen) {
    $('geminiKeyInput').value = getGeminiKey();
    $('geminiKeyInput').focus();
  }
}

/**
 * Opens the Ask Saans drawer, syncs ARIA expanded/hidden states, and focuses the question input.
 */
export function openAiDrawer() {
  const panel = $('aiPanel');
  panel.inert = false;
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  $('aiMain').setAttribute('aria-expanded', 'true');
  $('questionInput').focus();
}

/**
 * Closes the Ask Saans drawer and optionally restores focus to the #aiMain trigger.
 * @param {{ returnFocus?: boolean }} [opts={}] - Close options.
 */
export function closeAiDrawer({ returnFocus = false } = {}) {
  const panel = $('aiPanel');
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  panel.inert = true;
  $('aiMain').setAttribute('aria-expanded', 'false');
  if (returnFocus) $('aiMain').focus();
}

/**
 * Speaks a summary aloud using the Web SpeechSynthesis API when supported.
 * @param {string} text - Text to speak.
 */
function speakText(text) {
  if (!window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-IN';
  window.speechSynthesis.speak(u);
}

/**
 * Generates an on-device offline guidance reply with urgent symptom safety triage.
 * @param {string} question - User's question text.
 * @returns {Record<string, any>} Structured assistant response object.
 */
export function buildLocalOfflineReply(question) {
  const q = String(question || '').trim();
  if (/chest pain|struggl.*breath|cannot breathe|can.t breathe|difficulty breathing|shortness of breath|fainting/i.test(q)) {
    return {
      mode: 'Safety guidance',
      topic: 'urgent_medical',
      title: 'Seek urgent medical care immediately',
      summary: 'Chest pain, severe wheezing, fainting, or difficulty breathing requires immediate in-person medical evaluation — call local emergency services right away.',
      exposureNote: 'Stay indoors in the cleanest smoke-free room while seeking help.',
      emissionsNote: '',
      steps: [
        'Call emergency medical services or visit the nearest clinic immediately.',
        'Follow any existing doctor-prescribed rescue plan while seeking care.'
      ],
      sources: [],
      followUps: []
    };
  }

  const profile = state.session?.profile;
  const reading = state.session?.reading;
  const forecast = state.session?.forecast;
  const city = profile?.city || 'your city';
  const aqi = reading?.value ?? '--';
  const band = reading?.band?.label || 'Unknown';
  const best = forecast?.bestSlot?.label || '14:00';
  const peak = forecast?.peakSlot?.label || '06:00';
  const planSteps = (state.session?.plan?.actions || []).slice(0, 2).map(a => a.step);

  return {
    mode: 'Device Offline Fallback',
    topic: 'offline_fallback',
    title: `Offline cached guidance for ${city} (AQI ${aqi})`,
    summary: `Mobile data or the Saans server is unreachable right now. Based on your last cached ${city} snapshot (AQI ${aqi} · ${band}), avoid peak haze around ${peak} and aim for brief outdoor/ventilation activity near ${best}.`,
    exposureNote: reading?.band?.summary || 'Keep indoor rooms sealed during smog peaks.',
    emissionsNote: 'Avoid idling engines and open waste burning.',
    steps: planSteps.length
      ? planSteps
      : [
          `Limit outdoor exertion near busy roads until ${best}.`,
          'Reconnect to mobile data or Wi-Fi for live Gemini/server guidance.'
        ],
    sources: [],
    followUps: ['Can children play outside today?', 'When should we open windows today?']
  };
}

/**
 * Renders the Ask Saans message transcript inside #aiMsgs.
 */
export function renderChat() {
  if (!state.messages.length && state.session) {
    const { profile, reading } = state.session;
    state.messages.push({
      role: 'bot',
      data: {
        mode: 'Assistant',
        title: `Saans ready for ${profile.city} (AQI ${reading.value})`,
        summary: 'Ask about children’s outdoor play, indoor smoke on a budget, N95 masks, or commute exposure.',
        exposureNote: '',
        emissionsNote: '',
        steps: [],
        sources: [],
        followUps: []
      }
    });
  }

  $('aiMsgs').replaceChildren(
    ...state.messages.map(msg => {
      if (msg.role === 'user') return el('div', 'msg msg-user', msg.text);

      const d = msg.data;
      const isSafety = d.mode === 'Safety guidance';
      const isBlocked = Boolean(d.blocked || d.mode === 'Scope guard');
      const box = el(
        'div',
        'msg msg-bot' + (isSafety ? ' msg-safety' : isBlocked ? ' msg-blocked' : '')
      );

      const top = el('div', 'card-top');
      top.append(el('div', 'a-t', d.title));
      const speakBtn = el('button', 'n-clear', 'READ');
      speakBtn.type = 'button';
      speakBtn.addEventListener('click', () => speakText(`${d.title}. ${d.summary}`));
      top.append(speakBtn);

      box.append(top, el('div', 'a-b', d.summary));

      if (d.exposureNote || d.emissionsNote) {
        const tags = el('div', 'impact-tags');
        tags.style.marginTop = '8px';
        if (d.exposureNote) tags.append(el('span', 'tag-exp', 'Exposure: ' + d.exposureNote));
        if (d.emissionsNote) tags.append(el('span', 'tag-emi', 'Emissions: ' + d.emissionsNote));
        box.append(tags);
      }

      if (d.steps && d.steps.length) {
        const ul = el('ul', 'msg-steps');
        for (const s of d.steps) ul.append(el('li', '', s));
        box.append(ul);
      }

      if (d.sources && d.sources.length) {
        const srcRow = el('div', 'msg-sources');
        for (const src of d.sources) srcRow.append(sourceLink(src));
        box.append(srcRow);
      }

      if (d.followUps && d.followUps.length) {
        const fRow = el('div', 'quick-prompts');
        fRow.style.display = 'flex';
        fRow.style.flexWrap = 'wrap';
        fRow.style.gap = '6px';
        fRow.style.marginTop = '8px';
        for (const q of d.followUps) {
          const b = el('button', 'chip', q);
          b.type = 'button';
          b.addEventListener('click', () => submitQuestion(q));
          fRow.append(b);
        }
        box.append(fRow);
      }
      return box;
    })
  );
  $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;
}

/**
 * Submits a question to `/api/ask` (with optional Gemini key) or falls back locally when offline.
 * @param {string} text - Raw user question text.
 */
export async function submitQuestion(text) {
  const question = text.trim();
  if (!question) return;
  openAiDrawer();

  askAbort?.abort();
  askAbort = new AbortController();
  state.messages.push({ role: 'user', text: question });
  renderChat();

  const loading = el('div', 'msg msg-bot', 'Reviewing scientific guidance…');
  $('aiMsgs').append(loading);
  $('aiMsgs').scrollTop = $('aiMsgs').scrollHeight;

  try {
    const key = getGeminiKey();
    const extraHeaders = key ? { 'x-gemini-api-key': key } : {};
    const reply = await api(
      'ask',
      'POST',
      { question, allowAI: $('useAI').checked },
      askAbort.signal,
      extraHeaders
    );
    if (askAbort.signal.aborted) return;
    $('aiModeLabel').textContent = reply.mode || 'Evidence-Grounded';
    if (reply.aiNotice) toast(reply.aiNotice);
    state.messages.push({ role: 'bot', data: reply });
    renderChat();
  } catch (err) {
    if (!askAbort.signal.aborted) {
      if (err?.status === 429) {
        loading.classList.add('msg-blocked');
        loading.textContent = err.message;
        $('aiModeLabel').textContent = 'Rate limited';
        toast(err.message);
      } else if (err?.isNetwork || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        const offlineReply = buildLocalOfflineReply(question);
        $('aiModeLabel').textContent = offlineReply.mode;
        state.messages.push({ role: 'bot', data: offlineReply });
        renderChat();
        toast('Offline — showing cached device guidance');
      } else {
        loading.classList.add('msg-blocked');
        loading.textContent = err?.message || 'Answer unavailable. Please try again.';
      }
    }
  }
}

/**
 * Captures a spoken question via Web SpeechRecognition and submits it to Ask Saans.
 */
export function startVoiceInput() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    openAiDrawer();
    toast('Voice input unavailable in this browser — type your question.');
    return;
  }
  const rec = new SR();
  rec.lang = 'en-IN';
  rec.interimResults = false;
  $('aiBtn').classList.add('listening');
  rec.onresult = e => {
    const transcript = e.results?.[0]?.[0]?.transcript || '';
    $('aiBtn').classList.remove('listening');
    if (transcript) submitQuestion(transcript);
  };
  rec.onerror = () => {
    $('aiBtn').classList.remove('listening');
    toast('Voice capture failed.');
  };
  rec.onend = () => $('aiBtn').classList.remove('listening');
  rec.start();
}
