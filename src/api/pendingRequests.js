'use strict';

const STORAGE_KEY = 'ygpt.pendingRequests.v1';
const LOCK_PREFIX = 'ygpt.recovery.lock.';
const MAX_RECORDS = 50;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const LOCK_TTL_MS = 30 * 1000;
export const MAX_RECOVERY_ATTEMPTS = 3;

function safeParse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function readAll() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = safeParse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidRecord);
  } catch {
    return [];
  }
}

function writeAll(records) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    return true;
  } catch {
    return false;
  }
}

function isValidRecord(r) {
  return r && typeof r === 'object' &&
    typeof r.clientRequestId === 'string' && r.clientRequestId.length > 0 &&
    typeof r.uid === 'string' && r.uid.length > 0 &&
    typeof r.sessionId === 'string' &&
    typeof r.message === 'string' &&
    typeof r.createdAt === 'number' &&
    typeof r.status === 'string';
}

export function isValidRecoveryPayload(r) {
  if (!isValidRecord(r)) return false;
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(r.clientRequestId)) return false;
  if (typeof r.sessionId !== 'string' || !r.sessionId) return false;
  if (typeof r.message !== 'string') return false;
  if (r.message.length > 8000) return false;
  if ((r.mode !== null && r.mode !== undefined) && r.mode !== 'chat') return false; // only chat supported for now
  if ((r.regenerate !== null && r.regenerate !== undefined) && typeof r.regenerate !== 'boolean') return false;
  return true;
}

function now() { return Date.now(); }

function cleanup(records, { preserveIds = new Set() } = {}) {
  const cutoff = now() - MAX_AGE_MS;
  const seen = new Set();
  const out = [];
  for (const r of records) {
    if (!r || !r.clientRequestId) continue;
    if (seen.has(r.clientRequestId)) continue;
    seen.add(r.clientRequestId);
    const active = r.status === 'pending' || r.status === 'recovering' || preserveIds.has(r.clientRequestId);
    const updated = typeof r.updatedAt === 'number' ? r.updatedAt : (typeof r.createdAt === 'number' ? r.createdAt : 0);
    if (!active && updated < cutoff) continue;
    out.push(r);
  }
  if (out.length <= MAX_RECORDS) return out;
  const active = out.filter(r => r.status === 'pending' || r.status === 'recovering' || preserveIds.has(r.clientRequestId));
  const rest = out.filter(r => !active.includes(r)).slice(-(MAX_RECORDS - Math.min(active.length, MAX_RECORDS)));
  return active.concat(rest).slice(-MAX_RECORDS);
}

export function listPending(uid) {
  if (!uid) return [];
  return readAll().filter(r => r.uid === uid).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function getPending(clientRequestId, uid) {
  if (!clientRequestId) return null;
  const rec = readAll().find(r => r.clientRequestId === clientRequestId);
  if (!rec) return null;
  if (uid && rec.uid !== uid) return null;
  return rec;
}

export function savePending(record) {
  if (!isValidRecord(record)) return false;
  const records = readAll();
  const idx = records.findIndex(r => r.clientRequestId === record.clientRequestId);
  // Never overwrite another UID's record
  if (idx >= 0 && records[idx].uid !== record.uid) return false;
  const prev = idx >= 0 ? records[idx] : null;
  const next = { ...(prev || {}), ...record, updatedAt: now() };
  if (idx >= 0) records[idx] = next; else records.push(next);
  return writeAll(cleanup(records, { preserveIds: new Set([record.clientRequestId]) }));
}

export function updatePending(clientRequestId, uid, patch) {
  const records = readAll();
  const idx = records.findIndex(r => r.clientRequestId === clientRequestId && (!uid || r.uid === uid));
  if (idx < 0) return false;
  records[idx] = { ...records[idx], ...(patch || {}), updatedAt: now() };
  if (!isValidRecord(records[idx])) return false;
  return writeAll(cleanup(records, { preserveIds: new Set([clientRequestId]) }));
}

export function deletePending(clientRequestId, uid) {
  const records = readAll().filter(r => !(r.clientRequestId === clientRequestId && (!uid || r.uid === uid)));
  return writeAll(records);
}

export function clearUserPending(uid) {
  if (!uid) return false;
  return writeAll(readAll().filter(r => r.uid !== uid));
}

export function clearAllPending() {
  try { localStorage.removeItem(STORAGE_KEY); return true; } catch { return false; }
}

// Multi-tab lock helpers
export function acquireLock(clientRequestId) {
  const key = LOCK_PREFIX + clientRequestId;
  const owner = Math.random().toString(36).slice(2) + Date.now().toString(36);
  try {
    const raw = localStorage.getItem(key);
    const existing = raw ? safeParse(raw) : null;
    if (existing && typeof existing.expiresAt === 'number' && existing.expiresAt > now() && typeof existing.owner === 'string') {
      return { acquired: false, owner: null, currentOwner: existing.owner };
    }
    localStorage.setItem(key, JSON.stringify({ expiresAt: now() + LOCK_TTL_MS, owner }));
    // verify ownership (atomic-ish check)
    const verify = safeParse(localStorage.getItem(key));
    if (!verify || verify.owner !== owner) return { acquired: false, owner: null, currentOwner: verify?.owner || null };
    return { acquired: true, owner };
  } catch {
    return { acquired: true, owner };
  }
}

export function releaseLock(clientRequestId, owner) {
  const key = LOCK_PREFIX + clientRequestId;
  try {
    const raw = localStorage.getItem(key);
    const existing = raw ? safeParse(raw) : null;
    if (!existing) return true;
    if (owner && existing.owner !== owner) return false; // stale owner cannot release
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function renewLock(clientRequestId, owner) {
  try {
    const key = LOCK_PREFIX + clientRequestId;
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const existing = safeParse(raw);
    if (!existing) return false;
    if (owner && existing.owner !== owner) return false;
    localStorage.setItem(key, JSON.stringify({ ...existing, expiresAt: now() + LOCK_TTL_MS, owner: existing.owner || owner }));
    return true;
  } catch {
    return false;
  }
}

export function getLock(clientRequestId) {
  try {
    const raw = localStorage.getItem(LOCK_PREFIX + clientRequestId);
    const existing = raw ? safeParse(raw) : null;
    if (!existing) return null;
    return existing;
  } catch { return null; }
}

export function broadcast(channelName, message) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(channelName);
      bc.postMessage(message);
      bc.close();
      return true;
    }
  } catch {}
  return false;
}
