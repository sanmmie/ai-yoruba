/**
 * src/app.js
 * YorùbáGPT Production Chat Core v2
 *
 * Security:
 *  - Firebase ID token on every AI request (server verifies)
 *  - Structured messages array — no string interpolation
 *  - All DOM writes via textContent/createElement (never innerHTML with user data)
 *  - Modal replaces all prompt()/confirm()
 *  - Exponential backoff retry on 429/5xx
 *
 * Performance:
 *  - 1 Firestore write per message exchange (was 3-5)
 *  - Debounced draft save (800 ms)
 *  - onSnapshot real-time sidebar (no polling)
 */

import { auth as _auth }  from './firebase-config.js';
import { streamChat, newRequestId } from './api/stream.js';
import { savePending, deletePending, updatePending } from './api/pendingRequests.js';
import { createRecoveryController } from './api/recoveryController.js';
import { reconcileRecoveredExchange, hasUserMessageForRequest } from './api/recoveryDedup.js';
import {
  subscribeToSessions, teardownSubscription,
  loadSessions, getCache,
  createSession, getSessionData, saveSessionData,
  saveDraft, renameSession, deleteSession,
} from './modules/sessions.js';
import { Modal }                              from './modules/modal.js';
import { subscribeToSubscription, startCheckout } from './modules/paymentService.js';
import { logger }                             from './utils/logger.js';
import { renderMarkdown }                      from './ui/messages.js';

// ── Constants ─────────────────────────────────────────────────
const MAX_MSG_LEN      = 2000;
const DEBOUNCE_MS      = 800;
const FREE_DAILY_LIMIT = 10;

const MSG = {
    GENERIC_ERR: 'Àṣìṣe kan ṣẹlẹ̀. Jọ̀wọ́ gbìyànjú lẹ́ẹ̀kan sí i.',
    TIMEOUT:     'Ìsopọ̀ nẹ́tíwọ́ọ̀kì rọra jù. Jọ̀wọ́ gbìyànjú lẹ́ẹ̀kan sí i.',
    RATE_LIMIT:  'Ìwọ̀n ìbéèrè jù. Jọ̀wọ́ dúró díẹ̀ kí o gbìyànjú lẹ́ẹ̀kan sí i.',
    CONSENT:     'Jọ̀wọ́ gba àwọn ìgbàníyè tí ó wúlò láti tẹ̀síwájú.',
    PROCESSING:  'YorùbáGPT ń dáhùn…',
    READY:       'Ìmúra',
    WAIT:        'Jọ̀wọ́ dúró fún ìdáhùn tó ń bọ̀…',
    UPGRADE:     'O ti dé ìwọ̀n ìbéèrè ọfẹ̀ rẹ fún ọjọ́ yìí. Gba Premium láti tẹsiwaju.',
    WELCOME:     'Ẹ kú àbọ̀! Mo jẹ́ YorùbáGPT — olùrànlọ́wọ́ AI kan fún èdè Yorùbá, àṣà, àti ìtàn. Ẹ̀rọ yìí jẹ́ ìfọwọ́sowọ́pọ̀ ìwádìí àárín DeltaOS Core àti Department of Yorùbá Studies, Adekunle Ajasin University. Báwo ni mo ṣe lè ràn ọ́ lọ́wọ́ lónìí?',
  };

class AppError extends Error {
  constructor(msg, code) { super(msg); this.name = 'AppError'; this.code = code; }
}

// ── Lazy DOM refs ─────────────────────────────────────────────
const dom = {};
function D() {
  if (dom._) return dom;
  const $ = id => document.getElementById(id);
  Object.assign(dom, {
    chatMessages:        $('chat-messages'),
    userInput:           $('user-input'),
    sendButton:          $('send-button'),
    chatForm:            $('chat-form'),
    statusText:          $('status-text'),
    statusDot:           document.querySelector('.status-dot'),
    recoveryBanner:      $('recovery-banner'),
    recoveryText:        $('recovery-text'),
    recoveryRetryBtn:    $('recovery-retry-btn'),
    clearButton:         $('clear-button'),
    charCount:           $('char-count'),
    sessionTitle:        $('current-session-title'),
    sessionList:         $('session-list'),
    newSessionBtn:       $('new-session-btn'),
    sidebarToggle:       $('sidebar-toggle'),
    sidebarOverlay:      $('sidebar-overlay'),
    sidebar:             $('sessions-sidebar'),
    suggestionsToggle:   $('suggestions-toggle'),
    suggestionList:      $('suggestion-list'),
    upgradeBtn:          $('upgrade-btn'),
    sidebarUpgradeCTA:   $('sidebar-upgrade-cta'),
  });
  dom._ = true; return dom;
}

// ── State ─────────────────────────────────────────────────────
let currentUser = null, activeSessionId = null, conversationHistory = [];
let isProcessing = false, isSidebarOpen = false, debounceTimer = null;
let recoveryController = null, recoveryPausedId = null;
let unsubPlan = null, currentPlan = 'free', dailyCount = 0;

// ── Daily counter (UX hint — server enforces the real limit) ──
const todayKey  = () => `ygpt_daily_${new Date().toISOString().slice(0,10)}`;
const loadDaily = () => { try { dailyCount = parseInt(localStorage.getItem(todayKey()) ?? '0', 10); } catch { dailyCount = 0; } };
const bumpDaily = () => { dailyCount++; try { localStorage.setItem(todayKey(), String(dailyCount)); } catch {} };

// ── Status bar ────────────────────────────────────────────────
function setStatus(text, type = 'info') {
  const d = D();
  if (d.statusText) d.statusText.textContent = text;
  if (d.statusDot) {
    d.statusDot.style.backgroundColor  = { error:'#ef476f', processing:'#ffd166', info:'#95d5b2' }[type] ?? '#95d5b2';
    d.statusDot.style.animationDuration = type === 'processing' ? '0.5s' : '2s';
  }
}

function setRecoveryUI(kind, extra = {}) {
  const d = D();
  const banner = d.recoveryBanner;
  const textEl = d.recoveryText;
  const btn = d.recoveryRetryBtn;
  if (!banner || !textEl) return;
  const msgs = {
    recovering: 'Recovering interrupted request…',
    reconnecting: 'Reconnecting…',
    recovered: 'Previous response recovered.',
    paused: 'Recovery paused.',
    failed: 'Recovery failed.',
    idle: null,
  };
  const msg = Object.prototype.hasOwnProperty.call(msgs, kind) ? msgs[kind] : null;
  if (!msg) { banner.hidden = true; recoveryPausedId = null; if (btn) btn.hidden = true; return; }
  banner.hidden = false;
  textEl.textContent = msg;
  const canRetry = kind === 'paused' || (kind === 'failed' && extra.canRetry);
  recoveryPausedId = canRetry ? (extra.clientRequestId || recoveryPausedId) : null;
  if (btn) { btn.hidden = !canRetry; btn.onclick = () => { if (recoveryPausedId && recoveryController) recoveryController.manualRetry(recoveryPausedId).catch(() => {}); }; }
  if (kind === 'recovered') { setTimeout(() => { if (textEl.textContent === msg) { banner.hidden = true; } }, 4000); }
}

// ── DOM-safe message render ───────────────────────────────────
function addMessage(content, isUser, timestamp = null) {
  const d = D();
  const wrap = document.createElement('div');
  wrap.className = `message ${isUser ? 'user-message' : 'bot-message'}`;
  wrap.setAttribute('role', 'article');
  wrap.setAttribute('aria-label', isUser ? 'Ìbéèrè rẹ' : 'Ìdáhùn YorùbáGPT');

  const bubble = document.createElement('div');
  bubble.className   = 'message-content';
  bubble.textContent = content; // ← textContent, never innerHTML

  const time = document.createElement('div');
  time.className   = 'message-time';
  time.textContent = timestamp ?? fmtTime();

  wrap.appendChild(bubble); wrap.appendChild(time);
  d.chatMessages.appendChild(wrap);
  d.chatMessages.scrollTop = d.chatMessages.scrollHeight;
}

function addAssistantMessage(content, timestamp) {
  const d = D();
  const wrap = document.createElement('div');
  wrap.className = 'message bot-message';
  wrap.setAttribute('role', 'article');
  const body = document.createElement('div');
  body.className = 'message-content';
  body.appendChild(renderMarkdown(content));
  const time = document.createElement('div');
  time.className = 'message-time';
  time.textContent = timestamp ?? fmtTime();
  wrap.appendChild(body); wrap.appendChild(time);
  d.chatMessages.appendChild(wrap);
  d.chatMessages.scrollTop = d.chatMessages.scrollHeight;
}

function addTypingIndicator() {
  const d = D();
  const el = document.createElement('div');
  el.className = 'typing-indicator'; el.id = 'typing-indicator';
  el.setAttribute('role','status'); el.setAttribute('aria-label','YorùbáGPT ń kọ̀wé…');
  for (let i = 0; i < 3; i++) { const s = document.createElement('span'); s.setAttribute('aria-hidden','true'); el.appendChild(s); }
  d.chatMessages.appendChild(el);
  d.chatMessages.scrollTop = d.chatMessages.scrollHeight;
}
function removeTypingIndicator() { document.getElementById('typing-indicator')?.remove(); }
const fmtTime = () => new Date().toLocaleTimeString('yo-NG', { hour:'2-digit', minute:'2-digit', hour12:true });

// ── Session list render ───────────────────────────────────────
function renderSessionList() {
  const { sessionList } = D();
  if (!sessionList) return;
  const sessions = getCache();
  while (sessionList.firstChild) sessionList.removeChild(sessionList.firstChild);

  if (!sessions.length) {
    const empty = document.createElement('div'); empty.className = 'session-empty'; empty.setAttribute('role','status');
    const l1 = document.createElement('span'); l1.textContent = 'Kò sí ìbánisọ̀rọ̀ tẹ́lẹ̀.';
    const l2 = document.createElement('span'); l2.className = 'session-empty-hint'; l2.textContent = 'Bẹ̀rẹ̀ ìbánisọ̀rọ̀ tuntun';
    empty.appendChild(l1); empty.appendChild(document.createElement('br')); empty.appendChild(l2);
    sessionList.appendChild(empty); return;
  }

  for (const s of sessions) {
    const item = document.createElement('div');
    item.className = `session-item${s.id === activeSessionId ? ' active' : ''}`;
    item.setAttribute('role','listitem'); item.dataset.sessionId = s.id;

    const ttl = document.createElement('span'); ttl.className = 'session-item-title'; ttl.title = s.title; ttl.textContent = s.title;
    const acts = document.createElement('div'); acts.className = 'session-item-actions';

    const rBtn = mkBtn('✏️','rename','Ṣàtúnṣe orúkọ');
    const dBtn = mkBtn('🗑️','delete','Pa ìbánisọ̀rọ̀', true);

    acts.appendChild(rBtn); acts.appendChild(dBtn);
    item.appendChild(ttl); item.appendChild(acts);
    sessionList.appendChild(item);

    item.addEventListener('click', e => { if (!e.target.closest('.session-item-actions')) switchSession(s.id); });
    rBtn.addEventListener('click', e => { e.stopPropagation(); handleRename(s.id, s.title); });
    dBtn.addEventListener('click', e => { e.stopPropagation(); handleDelete(s.id); });
  }
}

function mkBtn(emoji, action, label, danger = false) {
  const b = document.createElement('button');
  b.className = `session-action-btn${danger ? ' danger' : ''}`;
  b.dataset.action = action; b.setAttribute('aria-label', label); b.setAttribute('title', label);
  b.textContent = emoji; return b;
}

// ── Session switching ─────────────────────────────────────────
async function switchSession(id) {
  if (id === activeSessionId) { closeSidebar(); return; }
  if (isProcessing) { setStatus(MSG.WAIT, 'info'); return; }
  try {
    if (activeSessionId && currentUser) { clearTimeout(debounceTimer); await saveDraft(currentUser.uid, activeSessionId, D().userInput?.value ?? ''); }
    activeSessionId = id;
    const s = getCache().find(x => x.id === id);
    if (s && D().sessionTitle) D().sessionTitle.textContent = s.title;
    const data = await getSessionData(currentUser.uid, id);
    conversationHistory = data.history ?? [];
    D().chatMessages.innerHTML = '';
    if (!conversationHistory.length) addMessage(MSG.WELCOME, false);
    else conversationHistory.forEach(m => addMessage(m.content, m.role === 'user', m.timestamp));
    D().userInput.value = data.draft ?? ''; updateCharCount(); renderSessionList();
    setStatus(`Ìbánisọ̀rọ̀: ${s?.title ?? 'Tuntun'}`, 'info'); closeSidebar();
  } catch (err) { logger.error('switchSession failed', err, { id }); setStatus('Kò lè ṣí ìbánisọ̀rọ̀ yìí.','error'); }
}

async function createNewSession() {
  if (!currentUser) return;
  try {
    const id = await createSession(currentUser.uid);
    renderSessionList(); await switchSession(id);
    D().userInput?.focus(); setStatus('Ìbánisọ̀rọ̀ tuntun bẹ̀rẹ̀','info');
  } catch (err) { logger.error('createNewSession failed', err); setStatus('Kò lè ṣẹ̀dá ìbánisọ̀rọ̀ tuntun.','error'); }
}

async function handleRename(id, current) {
  const newTitle = await Modal.prompt('Tẹ orúkọ tuntun fún ìbánisọ̀rọ̀ yìí:', current);
  if (!newTitle || newTitle === current) return;
  try {
    await renameSession(currentUser.uid, id, newTitle);
    if (id === activeSessionId && D().sessionTitle) D().sessionTitle.textContent = newTitle;
    renderSessionList(); setStatus('Orúkọ ti ṣàtúnṣe','info');
  } catch (err) { logger.error('renameSession failed', err, { id }); setStatus('Kò lè ṣàtúnṣe orúkọ.','error'); }
}

async function handleDelete(id) {
  const ok = await Modal.confirm('Ṣe ó dá ọ lójú pé o fẹ́ pa ìbánisọ̀rọ̀ yìí?', { danger: true });
  if (!ok) return;
  try {
    await deleteSession(currentUser.uid, id); renderSessionList();
    if (id === activeSessionId) { const r = getCache(); if (r.length) await switchSession(r[0].id); else await createNewSession(); }
    setStatus('Ìbánisọ̀rọ̀ ti pa','info');
  } catch (err) { logger.error('deleteSession failed', err, { id }); setStatus('Kò lè pa ìbánisọ̀rọ̀ yìí.','error'); }
}

// ── AI call ───────────────────────────────────────────────────
  // Stream timeout: generous by design. A cold v2 instance plus slow
  // Firestore history can exceed a 45s window; aborting then produces
  // the "network too slow" UI. 120s covers the worst case while still
  // surfacing a real hang. Override via VITE_AI_TIMEOUT_MS.
  const AI_TIMEOUT_MS = parseInt(import.meta.env.VITE_AI_TIMEOUT_MS || '120000', 10);

  async function callAI(message, opts = {}) {
    const ctrl = opts.signal ? null : new AbortController();
    const signal = opts.signal || ctrl.signal;
    const timer = setTimeout(() => { try { (ctrl || { abort(){} }).abort(); } catch {} if (opts.abort) try { opts.abort(); } catch {} }, AI_TIMEOUT_MS);
    let full = '';
    let donePayload = null;
    const clientRequestId = opts.clientRequestId || newRequestId();
    const sessionId = opts.sessionId || activeSessionId;
    const tsUser = opts.timestamp || fmtTime();
    const ownPending = !opts.reusePending;
    try {
      if (ownPending) {
        savePending({ clientRequestId, uid: currentUser?.uid || '', sessionId, message, mode: 'chat', regenerate: false, createdAt: Date.now(), updatedAt: Date.now(), status: 'pending', recoveryState: 'none', timestamp: tsUser });
      } else {
        updatePending(clientRequestId, currentUser?.uid || '', { status: 'recovering', recoveryState: 'recovering' });
      }
      await streamChat(
        { sessionId, message, clientRequestId, mode: opts.mode || 'chat', regenerate: !!opts.regenerate, expectedLastMessageId: opts.expectedLastMessageId },
        {
          onDelta: (t) => { full += t || ''; try { opts.onDelta?.(t); } catch {} },
          onDone: (payload) => { donePayload = payload || {}; },
          onError: (e) => {
            const code = e?.code || 'BACKEND_ERROR';
            const msg = e?.message || MSG.GENERIC_ERR;
            throw new AppError(msg, code);
          },
          signal,
        }
      );
      clearTimeout(timer);
      if (!donePayload) throw new AppError(MSG.GENERIC_ERR, 'INCOMPLETE_STREAM');
      return { text: full, done: donePayload, clientRequestId, ownPending };
    } catch (err) {
      clearTimeout(timer);
      if (ownPending && err instanceof AppError && (err.code === 'UNAUTHORIZED' || err.code === 'CONSENT_REQUIRED')) {
        updatePending(clientRequestId, currentUser?.uid || '', { status: 'paused', recoveryState: String(err.code).toLowerCase() });
      }
      if (err?.name === 'AbortError') throw new AppError(MSG.TIMEOUT, 'TIMEOUT');
      if (err?.code === 'consent_required') throw new AppError(MSG.CONSENT, 'CONSENT_REQUIRED');
      if (err?.code === 'unauthenticated') throw new AppError('Kò sí ìgbàláàyè. Jọ̀wọ́ wọlé lẹ́ẹ̀kan sí i.', 'UNAUTHORIZED');
      if (err?.code === 'quota_exceeded' || err?.code === 'rate_limited' || err?.code === 'resource-exhausted') throw new AppError(MSG.RATE_LIMIT, 'RATE_LIMITED');
      if (err?.code === 'parse_error') throw new AppError(MSG.GENERIC_ERR, 'PARSE_ERROR');
      if (err?.code === 'incomplete_stream') throw new AppError('Ìdáhùn náà kò pé. Jọ̀wọ́ gbìyànjú lẹ́ẹ̀kan sí i.', 'INCOMPLETE_STREAM');
      if (err instanceof AppError) throw err;
      throw new AppError(err?.message || MSG.GENERIC_ERR, err?.code || 'STREAM_ERROR');
    }
  }

// ── Send message ──────────────────────────────────────────────
async function sendMessage() {
  if (isProcessing) { setStatus(MSG.WAIT,'info'); return; }
  if (currentPlan === 'free' && dailyCount >= FREE_DAILY_LIMIT) {
    const go = await Modal.confirm(`${MSG.UPGRADE}\n\nGba Premium báyìí?`);
    if (go) startCheckout('stripe','premium').catch(e => logger.error('Checkout failed',e));
    return;
  }
  const { userInput, sendButton } = D();
  const raw = userInput.value.trim();
  if (!raw) { setStatus('Jọ̀wọ́ kọ ìbéèrè rẹ síbí.','error'); return; }
  const message = raw.slice(0, MAX_MSG_LEN);

  userInput.value = ''; updateCharCount();
  isProcessing = true; sendButton.disabled = true;
  sendButton.setAttribute('aria-label','YorùbáGPT ń dáhùn');
  setStatus(MSG.PROCESSING,'processing');

  const ts = fmtTime();
  const clientRequestId = newRequestId();
  addMessage(message, true, ts);
  if (!hasUserMessageForRequest(conversationHistory, clientRequestId, message)) conversationHistory.push({ role:'user', content:message, timestamp:ts, clientRequestId });
  addTypingIndicator();

  try {
    const result = await callAI(message, { clientRequestId, sessionId: activeSessionId, timestamp: ts });
    const response = typeof result === 'string' ? result : (result?.text || '');
    removeTypingIndicator();
    if (!response && !result?.done) throw new AppError(MSG.GENERIC_ERR, 'NO_RESPONSE');
    const rts = fmtTime();
    addAssistantMessage(response || '…', rts);
    conversationHistory = reconcileRecoveredExchange(conversationHistory, { clientRequestId, userMessage: null, assistantMessage: { role:'assistant', content:response, timestamp:rts, messageId: result?.done?.messageId || null, clientRequestId } });
    bumpDaily();

    if (activeSessionId && currentUser) {
      const isFirst = conversationHistory.length === 2;
      const newTitle = isFirst ? message.slice(0,50) + (message.length > 50 ? '…' : '') : undefined;
      await saveSessionData(currentUser.uid, activeSessionId, conversationHistory, '', newTitle);
      if (isFirst && newTitle) { if (D().sessionTitle) D().sessionTitle.textContent = newTitle; renderSessionList(); }
    }
    if (result?.ownPending) deletePending(result.clientRequestId || clientRequestId, currentUser?.uid || '');
    setStatus(MSG.READY,'info'); logger.info('Message sent', { sessionId: activeSessionId });
  } catch (err) {
    removeTypingIndicator();
    const m = err instanceof AppError ? err.message : MSG.GENERIC_ERR;
    logger.error('sendMessage failed', err, { sessionId: activeSessionId });
    addMessage(`❌ ${m}`, false);
    if (err.code === 'PAYMENT_REQUIRED') {
      const go = await Modal.confirm(`${MSG.UPGRADE}\n\nGba Premium báyìí?`);
      if (go) startCheckout('stripe','premium').catch(e => logger.error('Checkout failed',e));
    }
    setStatus(m,'error');
  } finally {
    isProcessing = false; sendButton.disabled = false;
    sendButton.setAttribute('aria-label','Fífiranṣẹ'); userInput.focus();
  }
}

// ── Clear chat ────────────────────────────────────────────────
async function clearChat() {
  if (isProcessing) { setStatus(MSG.WAIT,'info'); return; }
  if (!conversationHistory.length) { setStatus('Kò sí ìbánisọ̀rọ̀ láti nu.','info'); return; }
  const ok = await Modal.confirm('Ṣe ó dá ọ lójú pé o fẹ́ nu gbogbo ìbánisọ̀rọ̀ yìí?', { danger:true });
  if (!ok) return;
  const { chatMessages, userInput } = D();
  chatMessages.innerHTML = ''; conversationHistory = []; userInput.value = ''; updateCharCount();
  addMessage(MSG.WELCOME, false);
  if (activeSessionId && currentUser) await saveSessionData(currentUser.uid, activeSessionId, [], '');
  setStatus('Ìbánisọ̀rọ̀ ti nu','info');
}

// ── Suggestion chips ──────────────────────────────────────────
function handleSuggestion(e) {
  const chip = e.target.closest('.suggestion-chip'), prompt = chip?.dataset.prompt;
  if (!prompt) return;
  const { userInput, suggestionList, suggestionsToggle } = D();
  userInput.value = prompt; updateCharCount(); userInput.focus();
  if (suggestionList) suggestionList.hidden = true;
  if (suggestionsToggle) suggestionsToggle.setAttribute('aria-expanded','false');
  setTimeout(() => { if (userInput.value.trim()) sendMessage(); }, 300);
}

// ── UI helpers ────────────────────────────────────────────────
function updateCharCount() {
  const { userInput, charCount } = D();
  if (!userInput || !charCount) return;
  const n = userInput.value.length;
  charCount.textContent = n; charCount.style.color = n > MAX_MSG_LEN * 0.9 ? '#ef476f' : '';
}
function resizeInput() {
  const { userInput } = D(); if (!userInput) return;
  userInput.style.height = 'auto';
  userInput.style.height = Math.min(userInput.scrollHeight, 140) + 'px';
}
function toggleSidebar()  { isSidebarOpen = !isSidebarOpen; applySidebar(); }
function closeSidebar()   { isSidebarOpen = false;           applySidebar(); }
function applySidebar() {
  const { sidebar, sidebarOverlay, sidebarToggle } = D();
  sidebar?.classList.toggle('open', isSidebarOpen);
  sidebarOverlay?.classList.toggle('visible', isSidebarOpen);
  sidebarToggle?.setAttribute('aria-expanded', String(isSidebarOpen));
  document.body.style.overflow = isSidebarOpen ? 'hidden' : '';
}
function toggleSuggestions() {
  const { suggestionsToggle, suggestionList } = D();
  const open = suggestionsToggle?.getAttribute('aria-expanded') === 'true';
  if (suggestionList) suggestionList.hidden = open;
  if (suggestionsToggle) suggestionsToggle.setAttribute('aria-expanded', String(!open));
}
function handleKeyboard(e) {
  if ((e.metaKey||e.ctrlKey) && e.key === 'k') { e.preventDefault(); toggleSidebar(); }
  if (e.key === 'Escape' && isSidebarOpen) closeSidebar();
  if ((e.metaKey||e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); const { userInput } = D(); if (!isProcessing && userInput?.value.trim()) sendMessage(); }
}
function scheduleDraft(uid, id, draft) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => saveDraft(uid, id, draft).catch(e => logger.warn('Draft save failed', e)), DEBOUNCE_MS);
}

// ── Event wiring ──────────────────────────────────────────────
function bindEvents() {
  const d = D();
  d.chatForm?.addEventListener('submit', e => { e.preventDefault(); if (!isProcessing && d.userInput?.value.trim()) sendMessage(); });
  d.userInput?.addEventListener('input', () => { updateCharCount(); resizeInput(); if (currentUser && activeSessionId) scheduleDraft(currentUser.uid, activeSessionId, d.userInput.value); });
  d.userInput?.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!isProcessing && d.userInput.value.trim()) sendMessage(); } });
  d.sendButton?.addEventListener('click', () => { if (!isProcessing && d.userInput?.value.trim()) sendMessage(); });
  d.clearButton?.addEventListener('click', clearChat);
  d.newSessionBtn?.addEventListener('click', createNewSession);
  d.sidebarToggle?.addEventListener('click', toggleSidebar);
  d.sidebarOverlay?.addEventListener('click', closeSidebar);
  d.suggestionsToggle?.addEventListener('click', toggleSuggestions);
  d.suggestionList?.addEventListener('click', handleSuggestion);
  d.upgradeBtn?.addEventListener('click', async () => {
    try { await startCheckout('stripe','premium'); }
    catch (err) { logger.error('Checkout redirect failed', err); await Modal.alert('Kò lè bẹ̀rẹ̀ ìsanwó. Jọ̀wọ́ gbìyànjú lẹ́ẹ̀kan sí i.'); }
  });
  document.addEventListener('keydown', handleKeyboard);
  window.matchMedia('(min-width:768px)').addEventListener('change', mq => { if (mq.matches && isSidebarOpen) closeSidebar(); });
  if (window.location.search.includes('payment=success')) {
    Modal.alert('🎉 Ẹ kú oríire! Premium ti ṣiṣẹ. Ẹ jẹ́ kí a tẹ̀síwájú!');
    history.replaceState({}, '', window.location.pathname);
  }
}

// ── Public API ────────────────────────────────────────────────
export async function initializeChat(user) {
  currentUser = user; loadDaily(); D(); bindEvents();

  unsubPlan = subscribeToSubscription(user.uid, ({ plan }) => {
    currentPlan = plan;
    const { upgradeBtn, sidebarUpgradeCTA } = D();
    if (upgradeBtn)       upgradeBtn.hidden       = plan === 'premium';
    if (sidebarUpgradeCTA) sidebarUpgradeCTA.hidden = plan === 'premium';
  });

  try {
    await loadSessions(user.uid);
    subscribeToSessions(user.uid, () => renderSessionList());
    const sessions   = getCache();
    const sessionId  = sessions.length ? sessions[0].id : await createSession(user.uid);
    activeSessionId  = sessionId;
    const s          = getCache().find(x => x.id === sessionId);
    if (s && D().sessionTitle) D().sessionTitle.textContent = s.title;
    const data       = await getSessionData(user.uid, sessionId);
    conversationHistory = data.history ?? [];
    D().chatMessages.innerHTML = '';
    if (!conversationHistory.length) addMessage(MSG.WELCOME, false);
    else conversationHistory.forEach(m => addMessage(m.content, m.role === 'user', m.timestamp));
    D().userInput.value = data.draft ?? ''; updateCharCount();
    renderSessionList(); setStatus(MSG.READY,'info'); D().userInput.focus();

    // Phase 15: startup recovery runs only after auth resolved (user arg) and session restored.
    try {
      recoveryController = createRecoveryController({
        getUser: () => currentUser,
        getActiveSessionId: () => activeSessionId,
        isProcessing: () => isProcessing,
        onStatus: (kind, extra) => setRecoveryUI(kind, extra),
        onApplyHistory: async (sessionId, updater) => {
          if (sessionId !== activeSessionId) return;
          conversationHistory = await updater(conversationHistory);
          D().chatMessages.innerHTML = '';
          if (!conversationHistory.length) addMessage(MSG.WELCOME, false);
          else conversationHistory.forEach(m => (m.role === 'assistant' ? addAssistantMessage(m.content, m.timestamp) : addMessage(m.content, m.role === 'user', m.timestamp)));
          if (currentUser && activeSessionId) {
            try { await saveSessionData(currentUser.uid, activeSessionId, conversationHistory, D().userInput?.value ?? ''); } catch {}
          }
          renderSessionList();
        },
        deps: { streamChat, getSessionData, saveSessionData },
      });
      recoveryController.start();
    } catch (e) { logger.warn('recovery controller init failed', e); }
    logger.info('Chat initialized', { uid: user.uid, sessionId });
  } catch (err) { logger.error('initializeChat failed', err); setStatus('Kò lè bẹ̀rẹ̀ ìbánisọ̀rọ̀','error'); throw err; }
}

export function teardownChat() {
  teardownSubscription(); unsubPlan?.(); unsubPlan = null;
  try { recoveryController?.stop?.(); } catch {} recoveryController = null; recoveryPausedId = null;
  clearTimeout(debounceTimer);
  if (currentUser && activeSessionId && dom.userInput?.value)
    saveDraft(currentUser.uid, activeSessionId, dom.userInput.value).catch(() => {});
  currentUser = null; activeSessionId = null; conversationHistory = [];
  isProcessing = false; isSidebarOpen = false; currentPlan = 'free';
  const { chatMessages, userInput } = D();
  if (chatMessages) chatMessages.innerHTML = '';
  if (userInput)    userInput.value = '';
  updateCharCount(); setStatus('A ti jáde','info'); logger.info('Chat torn down');
}
