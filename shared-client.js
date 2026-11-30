import { SHARED_CONFIG } from './config.js';

const projectUrl = SHARED_CONFIG.url.replace(/\/$/, '');
const publishableKey = SHARED_CONFIG.publishableKey;
export const sharedMode = Boolean(projectUrl || publishableKey);
const storageKey = `lishen-auth:${projectUrl}`;
let authSession;
let refresh;
const publicKeyPattern = /^sb_publishable_[A-Za-z0-9_-]+$/;

export const sharedPhotoPattern = /^\/api\/photos\/[a-f0-9]{64}$/;
export const imageDataPattern = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function readSession() {
  if (authSession !== undefined) return authSession;
  try { authSession = JSON.parse(sessionStorage.getItem(storageKey)); }
  catch { authSession = null; }
  return authSession;
}

function setSession(value) {
  authSession = value;
  try {
    if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
    else sessionStorage.removeItem(storageKey);
  } catch { /* The login stays available in this tab. */ }
}

async function request(path, {body, token, method = 'POST'} = {}) {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(projectUrl) || !publicKeyPattern.test(publishableKey)) {
    throw Object.assign(new Error('共享工作台尚未配置正确。'), {status: 400});
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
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
    const result = (await response.text()) || 'null';
    if (!response.ok) {
      let details;
      try { details = JSON.parse(result); } catch { details = {}; }
      const message = details?.message || details?.msg || details?.error_description;
      throw Object.assign(new Error(message || '工作台暂时无法完成这项操作。'), {
        status: response.status, code: details?.code || details?.error_code
      });
    }
    return JSON.parse(result);
  } catch (error) {
    if (error.status) throw error;
    throw new Error('连接工作台超时或中断，请检查网络后重试。', {cause: error});
  } finally {
    clearTimeout(timer);
  }
}

function storeAuth(data) {
  const value = {token: data.access_token, refresh: data.refresh_token, expires: Date.now() + Number(data.expires_in) * 1000};
  setSession(value);
  return value;
}

async function getSessionToken(force = false) {
  const session = readSession();
  if (!session?.token || !session.refresh) return null;
  if (!force && Date.now() + 45000 < session.expires) return session.token;
  if (!refresh) {
    refresh = request('/auth/v1/token?grant_type=refresh_token',{body:{refresh_token:session.refresh}})
      .then(storeAuth).catch(error => {
        if ([400,401,403].includes(error.status)) {
          setSession(null);
          return null;
        }
        throw error;
      }).finally(() => { refresh = null; });
  }
  return (await refresh)?.token ?? null;
}

async function rpc(name, body = {}) {
  const token = await getSessionToken();
  if (!token) throw Object.assign(new Error('登录已过期，请重新登录。'), {status:401});
  return request('/rest/v1/rpc/lishen_' + name, {token, body});
}

export async function sharedRequest(path, {method = 'GET', body} = {}) {
  if (path === 'session') {
    if (method === 'POST') {
      try {
        storeAuth(await request('/auth/v1/token?grant_type=password', {
          body:{email:body.username,password:body.password}
        }));
        const session = await rpc('session');
        if (!session?.user) throw Object.assign(new Error('此账号尚未分配力神工作台权限。'), {status:403});
        return session;
      } catch (error) {
        setSession(null);
        if (error.code === 'invalid_credentials' || error.code === 'email_not_confirmed') {
          throw new Error('邮箱或密码不正确，或账号尚未启用。');
        }
        throw error;
      }
    }
    if (method === 'DELETE') {
      try {
        const token = await getSessionToken();
        if (token) await request('/auth/v1/logout?scope=local',{token});
      } finally { setSession(null); }
      return {};
    }
    return readSession() ? rpc('session').catch(error => {
      if (![401,403].includes(error.status)) throw error;
      setSession(null);
      return {user:null};
    }) : {user:null};
  }
  if (path === 'changes' || path === 'import') return rpc(path,{payload:body});
  return rpc(path,body);
}

const photoRequests = new Map();
export function clearSharedPhotos() { photoRequests.clear(); }

function loadPhoto(path) {
  if (!photoRequests.has(path)) {
    const request = rpc('photo',{photo_id:path.slice('/api/photos/'.length)})
      .then(value => {
        if (!imageDataPattern.test(value)) throw new Error('图片格式异常。');
        return value;
      }).catch(error => {
        if (photoRequests.get(path) === request) photoRequests.delete(path);
        throw error;
      });
    if (photoRequests.size >= 24) photoRequests.delete(photoRequests.keys().next().value);
    photoRequests.set(path,request);
  }
  return photoRequests.get(path);
}

const photoObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    photoObserver.unobserve(entry.target);
    hydratePhoto(entry.target);
  }
}, {rootMargin:'150px'}) : null;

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

export function workspaceChanges(previous, next, id) {
  const storesBefore = new Map(previous.stores.map(store => [store.id, store]));
  const nextIds = new Set(next.stores.map(store => store.id));
  const priorVisits = new Set(previous.visits.map(visit => visit.id));
  return {
    id,
    stores: next.stores.flatMap(record => {
      const old = storesBefore.get(record.id);
      if (old && JSON.stringify(old) === JSON.stringify(record)) return [];
      const {_revision, ...fields} = record;
      return [{record: fields, revision: old?._revision ?? null}];
    }),
    visits: next.visits.filter(visit => !priorVisits.has(visit.id)),
    deleteStores: previous.stores.filter(store => !nextIds.has(store.id))
      .map(store => ({id: store.id, revision: store._revision}))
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
