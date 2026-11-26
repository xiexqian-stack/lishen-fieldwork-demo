import { CATALOG_META, createSeedData } from './data.js';
import { hasUserVisitEvidence } from './business-annotations.js';
import { hasStorePhotos } from './store-photos.js';

const legacyStoreId = id => typeof id === 'string' && /^store-\d{3}$/.test(id);
const legacyVisitId = id => typeof id === 'string' && /^visit-\d{3}$/.test(id);
const hasIllustrativeAddress = store => /(?:\(示意\)|（示意）)/.test(store.address || '');
const isOldFictionalStore = store => store.catalogRecord !== true &&
  ((legacyStoreId(store.id) && hasIllustrativeAddress(store)) || store.isDemo === true);
const isDisposableOldVisit = visit => legacyVisitId(visit.id) &&
  visit.isDemo !== false && /演示/.test(visit.locationSource || '') &&
  !hasUserVisitEvidence(visit);

// Legacy samples lacked audit flags. Only the known unchanged placeholder can
// be discarded; a free-text note or contact may already be the user's work.
const hasUncertainStoreWork = store => Boolean(store.updatedAt || store.userAnnotation ||
  store.annotationSource === 'user' || hasStorePhotos(store) ||
  [store.contact, store.phone].some(value => typeof value === 'string' && value.trim()) ||
  (typeof store.notes === 'string' && store.notes.trim() && store.notes.trim() !== '虚构演示资料') ||
  (typeof store.locationSource === 'string' && store.locationSource.startsWith('GPS')) ||
  store.locationCapturedAt || store.rawLng != null || store.rawLat != null ||
  (typeof store.accuracy === 'number' && Number.isFinite(store.accuracy)));

/**
 * Stable IDs are the only merge key. Provider/name/address/distance matches
 * must never replace a locally edited record or re-parent its visit history.
 * Tencent keeps poi-<original ID>; other providers use their namespaced IDs.
 */
export function appendCatalogStores(existingStores, incomingStores) {
  if (!Array.isArray(existingStores) || !Array.isArray(incomingStores)) {
    throw new Error('无法迁移：门店名录结构无效');
  }
  const existingIds = new Set(), incomingIds = new Set();
  for (const [stores, ids] of [[existingStores, existingIds], [incomingStores, incomingIds]]) {
    for (const store of stores) {
      if (!store || typeof store.id !== 'string' || !store.id || ids.has(store.id)) {
        throw new Error('无法迁移：门店编号缺失或重复');
      }
      ids.add(store.id);
    }
  }
  return structuredClone([
    ...existingStores,
    ...incomingStores.filter(store => !existingIds.has(store.id)),
  ]);
}

/**
 * Upgrades old fictional catalogs and appends each new multi-provider snapshot.
 * Never changes an existing real-POI record or deletes uncertain user work.
 * The caller validates and persists the returned clone atomically.
 */
export function migrateCatalog(db) {
  if (!db || !Array.isArray(db.stores) || !Array.isArray(db.visits)) {
    throw new Error('无法迁移：门店或走访数据结构无效');
  }
  const next = structuredClone(db);
  // Apply this repair even to the current catalog version: earlier releases may
  // have retained user evidence while leaving the sample flag on its visit.
  for (const visit of next.visits) {
    if (visit.isDemo === true && hasUserVisitEvidence(visit)) {
      visit.isDemo = false;
      visit.userAnnotation = true;
    }
  }
  if (next.settings?.catalogVersion === CATALOG_META.version) return next;

  const removedVisits = next.visits.filter(isDisposableOldVisit);
  const removedVisitIds = new Set(removedVisits.map(visit => visit.id));
  next.visits = next.visits.filter(visit => !removedVisitIds.has(visit.id));
  // Every retained visit protects its parent, including any uncertain legacy work.
  const protectedStoreIds = new Set(next.visits.map(visit => visit.storeId));
  const latestVisits = new Map();
  for (const visit of next.visits) {
    const prior = latestVisits.get(visit.storeId);
    if (!prior || new Date(visit.visitedAt) > new Date(prior.visitedAt)) latestVisits.set(visit.storeId, visit);
  }
  const removedVisitKeys = new Set(removedVisits.map(visit => `${visit.storeId}\0${visit.visitedAt}`));
  const keptStores = [];
  for (const store of next.stores) {
    const oldFictional = isOldFictionalStore(store);
    const safeToRemove = oldFictional && legacyStoreId(store.id) && store.isDemo !== false &&
      !hasUncertainStoreWork(store) && !protectedStoreIds.has(store.id);
    if (safeToRemove) continue;
    if (oldFictional) {
      // It may now contain actual work; retain it without claiming a real POI source.
      store.catalogRecord = false;
      store.isDemo = false;
      if (!store.locationSource?.startsWith('GPS')) store.locationSource = '原演示坐标，待现场核实';
      if (protectedStoreIds.has(store.id) || hasUncertainStoreWork(store)) store.userAnnotation = true;
    }
    if (removedVisitKeys.has(`${store.id}\0${store.lastVisitAt}`)) {
      store.lastVisitAt = latestVisits.get(store.id)?.visitedAt || '';
    }
    keptStores.push(store);
  }

  const seed = createSeedData();
  next.stores = appendCatalogStores(keptStores, seed.stores);
  next.settings = { ...seed.settings, ...next.settings, catalogVersion: CATALOG_META.version };
  return next;
}
