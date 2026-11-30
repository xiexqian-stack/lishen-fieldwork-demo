import { SHARED_CONFIG } from './config.js';

const projectUrl = SHARED_CONFIG.url.replace(/\/$/, '');
const publishableKey = SHARED_CONFIG.publishableKey;
export const sharedMode = Boolean(projectUrl || publishableKey);
const publicKeyPattern = /^sb_publishable_[A-Za-z0-9_-]+$/;

export const sharedPhotoPattern = /^\/api\/photos\/[a-f0-9]{64}$/;
export const imageDataPattern = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

async function request(path, body = {}) {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(projectUrl) || !publicKeyPattern.test(publishableKey)) {
    throw Object.assign(new Error('共享工作台尚未配置正确。'), {status: 400});
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const headers = {apikey: publishableKey, 'Content-Type': 'application/json'};
    const response = await fetch(projectUrl + path, {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: JSON.stringify(body),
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

export function readSharedWorkspace(knownVersion) {
  return request('/rest/v1/rpc/lishen_public_workspace',{known_version:knownVersion});
}

export function saveSharedChanges(payload) {
  return request('/rest/v1/rpc/lishen_public_changes',{payload});
}

const photoRequests = new Map();


function loadPhoto(path) {
  const key = path;
  if (!photoRequests.has(key)) {
    const body = {photo_id:path.slice('/api/photos/'.length)};
    const pending = request('/rest/v1/rpc/lishen_public_photo',body)
      .then(value => {
        if (!imageDataPattern.test(value)) throw new Error('图片格式异常。');
        return value;
      }).catch(error => {
        if (photoRequests.get(key) === pending) photoRequests.delete(key);
        throw error;
      });
    if (photoRequests.size >= 24) photoRequests.delete(photoRequests.keys().next().value);
    photoRequests.set(key,pending);
  }
  return photoRequests.get(key);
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
