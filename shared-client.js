import { SHARED_CONFIG } from './config.js';

const projectUrl = SHARED_CONFIG.url.replace(/\/$/, '');
const publishableKey = SHARED_CONFIG.publishableKey;
export const sharedMode = Boolean(projectUrl || publishableKey);
const publicKeyPattern = /^sb_publishable_[A-Za-z0-9_-]+$/;
const configValid = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(projectUrl) && publicKeyPattern.test(publishableKey);

export const sharedPhotoPattern = /^\/api\/photos\/[a-f0-9]{64}$/;
export const imageDataPattern = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

// Staff accounts are provisioned with a phone number. The auth provider expects an
// email-shaped identifier; this mapping is an internal detail and is never shown.
const PHONE_LOGIN_DOMAIN = 'phone.lishen.local';
const AUTH_STORAGE_KEY = `lishen-fieldwork-auth-v1:${projectUrl}`;
const REFRESH_MARGIN_SECONDS = 60;
const AUTH_TIMEOUT_MS = 25000;
const RPC_TIMEOUT_MS = 25000;

let authExpiredHandler = null;
let refreshPromise = null;
let authEpoch = 0;
let photoEpoch = 0;

function authError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

function authExpiredError() {
  return authError('登录已过期，请重新登录。', {authExpired: true, status: 401});
}

function readSession() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw);
    if (!session || typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string') return null;
    return session;
  } catch {
    return null;
  }
}

function writeSession(session) {
  try { localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session)); }
  catch { /* Storage may be unavailable or full; the in-memory flow still works this session. */ }
}

function clearStoredSession() {
  try { localStorage.removeItem(AUTH_STORAGE_KEY); }
  catch { /* Nothing else to clear. */ }
}

export function hasStoredSession() {
  return Boolean(readSession());
}

function normalizeSession(data, previousUser = null) {
  const expiresAt = Number.isFinite(Number(data?.expires_at))
    ? Number(data.expires_at)
    : Math.floor(Date.now() / 1000) + (Number(data?.expires_in) || 3600);
  const user = data?.user
    ? {id: data.user.id || previousUser?.id || '', email: data.user.email || previousUser?.email || ''}
    : (previousUser || {id: '', email: ''});
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || '',
    expires_at: expiresAt,
    user
  };
}

async function rawRequest(path, body, {token = '', method = 'POST', timeout = RPC_TIMEOUT_MS} = {}) {
  if (!configValid) throw authError('共享工作台尚未配置正确。', {status: 400});
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const headers = {apikey: publishableKey};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(projectUrl + path, {
      method,
      credentials: 'omit',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: controller.signal
    });
    const text = (await response.text()) || 'null';
    let details = null;
    try { details = JSON.parse(text); } catch { details = null; }
    if (!response.ok) {
      const message = details?.message || details?.msg || details?.error_description || details?.error;
      throw Object.assign(new Error(message || '工作台暂时无法完成这项操作。'), {
        status: response.status,
        code: details?.code || details?.error_code || details?.error
      });
    }
    return details;
  } catch (error) {
    if (error.status) throw error;
    throw authError('连接工作台超时或中断，请检查网络后重试。', {cause: error, network: true});
  } finally {
    clearTimeout(timer);
  }
}

/** Register the single handler invoked when a session can no longer be refreshed. */
export function onAuthExpired(handler) {
  authExpiredHandler = typeof handler === 'function' ? handler : null;
}

function notifyAuthExpired() {
  if (typeof authExpiredHandler === 'function') authExpiredHandler();
}

/** Log in with the staff phone number and password; persists the session to localStorage. */
export async function loginWithPhone(phone, password) {
  if (!configValid) throw authError('共享工作台尚未配置正确。', {status: 400});
  const digits = String(phone || '').replace(/\D/g, '');
  if (!/^1\d{10}$/.test(digits)) throw authError('请输入正确的 11 位手机号。', {status: 400});
  if (!password) throw authError('请输入登录密码。', {status: 400});
  let data;
  try {
    data = await rawRequest('/auth/v1/token?grant_type=password', {
      email: `${digits}@${PHONE_LOGIN_DOMAIN}`,
      password
    }, {timeout: AUTH_TIMEOUT_MS});
  } catch (error) {
    if (error.status === 400 || error.status === 401) throw authError('手机号或密码不正确，请重试。', {status: 400});
    if (error.status === 429) throw authError('尝试次数过多，请稍后再试。', {status: 429});
    if (error.status) throw authError(error.message || '登录失败，请稍后重试。', {status: error.status});
    throw error;
  }
  if (!data?.access_token || !data?.refresh_token) throw authError('登录响应异常，请稍后重试。', {status: 502});
  authEpoch++;
  const session = normalizeSession(data);
  writeSession(session);
  return session;
}

async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  const epoch = authEpoch;
  refreshPromise = (async () => {
    const session = readSession();
    if (!session?.refresh_token) throw authExpiredError();
    let data;
    try {
      data = await rawRequest('/auth/v1/token?grant_type=refresh_token', {
        refresh_token: session.refresh_token
      }, {timeout: AUTH_TIMEOUT_MS});
    } catch (error) {
      if (error.status === 400 || error.status === 401 || error.status === 403) {
        if (epoch === authEpoch) clearStoredSession();
        throw authExpiredError();
      }
      if (error.network) throw error;
      if (error.status) throw error;
      throw authError('登录状态刷新失败，请检查网络后重试。', {cause: error});
    }
    if (!data?.access_token) {
      if (epoch === authEpoch) clearStoredSession();
      throw authExpiredError();
    }
    if (epoch !== authEpoch) throw authExpiredError();
    const next = normalizeSession({...data, refresh_token: data.refresh_token || session.refresh_token}, session.user);
    writeSession(next);
    return next;
  })().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

async function ensureSession() {
  const session = readSession();
  if (!session) throw authExpiredError();
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(session.expires_at) || session.expires_at - now < REFRESH_MARGIN_SECONDS) {
    return refreshAccessToken();
  }
  return session;
}

async function staffRequest(path, body) {
  let session;
  try {
    session = await ensureSession();
  } catch (error) {
    if (error.authExpired) notifyAuthExpired();
    throw error;
  }
  try {
    return await rawRequest(path, body, {token: session.access_token});
  } catch (error) {
    if (error.status !== 401) throw error;
    // Access tokens can be revoked or expire slightly early; refresh once and retry.
    let refreshed;
    try {
      refreshed = await refreshAccessToken();
    } catch (refreshError) {
      if (refreshError.authExpired) notifyAuthExpired();
      throw refreshError;
    }
    try {
      return await rawRequest(path, body, {token: refreshed.access_token});
    } catch (retryError) {
      if (retryError.status === 401) {
        clearStoredSession();
        const expired = authExpiredError();
        notifyAuthExpired();
        throw expired;
      }
      throw retryError;
    }
  }
}

/** Restore a persisted session on boot; refreshes an expiring/expired access token. */
export async function restoreAuth() {
  const session = readSession();
  if (!session) return null;
  const now = Math.floor(Date.now() / 1000);
  if (Number.isFinite(session.expires_at) && session.expires_at - now >= REFRESH_MARGIN_SECONDS) return session;
  try {
    return await refreshAccessToken();
  } catch (error) {
    if (error.authExpired) return null;
    // Network trouble: keep the stored session and let the workspace request report it.
    return session;
  }
}

/** Clear the local session first, then best-effort revoke it on the server. */
export async function logoutStaff() {
  const session = readSession();
  authEpoch++;
  clearStoredSession();
  photoRequests.clear();
  photoEpoch++;
  if (session?.access_token) {
    try { await rawRequest('/auth/v1/logout', undefined, {token: session.access_token, timeout: 8000}); }
    catch { /* Logout is local-first; server failures are ignored. */ }
  }
}

export function readSharedWorkspace(knownVersion) {
  return staffRequest('/rest/v1/rpc/lishen_workspace', {known_version: knownVersion ?? null});
}

/** Only edits to existing stores, visits and photos. Deletions must go through the request flow. */
export function saveSharedChanges(payload) {
  const safe = {...payload, deleteStores: []};
  return staffRequest('/rest/v1/rpc/lishen_changes', {payload: safe});
}

export function submitStoreRequest(payload) {
  return staffRequest('/rest/v1/rpc/lishen_submit_request', {payload});
}

export function reviewStoreRequest(payload) {
  return staffRequest('/rest/v1/rpc/lishen_review_request', {payload});
}

const photoRequests = new Map();

function loadPhoto(path) {
  const key = path;
  const epoch = photoEpoch;
  if (!photoRequests.has(key)) {
    const body = {photo_id: path.slice('/api/photos/'.length)};
    const pending = staffRequest('/rest/v1/rpc/lishen_photo', body)
      .then(value => {
        if (!imageDataPattern.test(value)) throw new Error('图片格式异常。');
        return value;
      }).catch(error => {
        if (photoRequests.get(key) === pending) photoRequests.delete(key);
        throw error;
      });
    if (photoRequests.size >= 24) photoRequests.delete(photoRequests.keys().next().value);
    photoRequests.set(key, pending);
    // Drop the entry if the user logged out while it was in flight.
    pending.catch(() => {}).finally(() => {
      if (epoch !== photoEpoch && photoRequests.get(key) === pending) photoRequests.delete(key);
    });
  }
  return photoRequests.get(key);
}

const photoObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    photoObserver.unobserve(entry.target);
    hydratePhoto(entry.target);
  }
}, {rootMargin: '150px'}) : null;

function hydratePhoto(image) {
  const path = image.dataset.sharedPhoto;
  if (!sharedPhotoPattern.test(path)) return;
  loadPhoto(path).then(src => {
    if (image.isConnected && image.dataset.sharedPhoto === path) image.src = src;
  }).catch(() => {
    if (image.isConnected) image.alt = '照片暂未加载，点开重试';
  });
}

export function hydrateSharedPhotos(root, {immediate = false} = {}) {
  if (!sharedMode || !root) return;
  for (const image of root.querySelectorAll('img[data-shared-photo]')) {
    if (immediate || !photoObserver) hydratePhoto(image);
    else photoObserver.observe(image);
  }
}

/**
 * Diff the workspace for the edit/visit/photo RPC. New stores and removals are
 * deliberately excluded: both must pass through lishen_submit_request so that
 * lishen_changes always receives an empty deleteStores list.
 */
export function workspaceChanges(previous, next, id) {
  const storesBefore = new Map(previous.stores.map(store => [store.id, store]));
  const priorVisits = new Set(previous.visits.map(visit => visit.id));
  return {
    id,
    stores: next.stores.flatMap(record => {
      const old = storesBefore.get(record.id);
      if (!old) return [];
      if (JSON.stringify(old) === JSON.stringify(record)) return [];
      const {_revision, ...fields} = record;
      return [{record: fields, revision: old._revision ?? null}];
    }),
    visits: next.visits.filter(visit => !priorVisits.has(visit.id)),
    deleteStores: []
  };
}

function mergeRecords(previous, changed, deleted) {
  const records = new Map(previous.map(record => [record.id, record]));
  for (const record of changed) records.set(record.id, record);
  for (const id of deleted) records.delete(id);
  return [...records.values()];
}

export function applyWorkspaceChanges(db, result) {
  const deleted = new Set(result.deleted || []);
  return {
    ...db,
    stores: mergeRecords(db.stores, result.stores, deleted),
    visits: mergeRecords(db.visits, result.visits, [])
      .filter(visit => !deleted.has(visit.storeId))
  };
}
