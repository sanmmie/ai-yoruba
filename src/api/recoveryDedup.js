/**
 * src/api/recoveryDedup.js
 * Deterministic message deduplication/reconciliation for chat recovery (Phase 15).
 * Ensures one user message per request and one assistant message per generated response.
 */

function norm(s) { return typeof s === 'string' ? s : ''; }

export function hasUserMessageForRequest(history, clientRequestId, messageText) {
  if (!Array.isArray(history)) return false;
  const rid = norm(clientRequestId);
  const text = norm(messageText);
  return history.some(m => {
    if (!m || m.role !== 'user') return false;
    if (rid && norm(m.clientRequestId) === rid) return true;
    // conservative fallback for legacy/history entries without id
    if (!rid && text && norm(m.content) === text) return true;
    return false;
  });
}

export function assistantIndexForResponse(history, { messageId, clientRequestId }) {
  if (!Array.isArray(history)) return -1;
  const mid = norm(messageId);
  const rid = norm(clientRequestId);
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || m.role !== 'assistant') continue;
    if (mid && norm(m.messageId) === mid) return i;
    if (rid && norm(m.clientRequestId) === rid) return i;
  }
  return -1;
}

export function reconcileRecoveredExchange(history, { clientRequestId, userMessage, assistantMessage }) {
  const next = Array.isArray(history) ? history.slice() : [];
  const rid = norm(clientRequestId);
  const userText = norm(userMessage?.content);
  let userIdx = -1;
  if (rid || userText) {
    userIdx = next.findIndex(m => m && m.role === 'user' && ((rid && norm(m.clientRequestId) === rid) || (!rid && userText && norm(m.content) === userText)));
  }
  if (userIdx < 0 && userMessage) next.push({ ...userMessage, clientRequestId: rid || userMessage.clientRequestId || undefined });
  else if (userIdx >= 0 && rid && !next[userIdx].clientRequestId) next[userIdx] = { ...next[userIdx], clientRequestId: rid };

  if (assistantMessage) {
    const aIdx = assistantIndexForResponse(next, { messageId: assistantMessage.messageId, clientRequestId: rid });
    const merged = { ...assistantMessage, clientRequestId: rid || assistantMessage.clientRequestId || undefined };
    if (aIdx >= 0) next[aIdx] = { ...next[aIdx], ...merged };
    else next.push(merged);
  }
  return next;
}
