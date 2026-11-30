import { clearDemoAnnotations, hasUserVisitEvidence } from './business-annotations.js';
import { hasStorePhotos, normalizeStorePhotos } from './store-photos.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const text = value => typeof value === 'string' ? value.trim() : '';
const own = (record, key) => Object.prototype.hasOwnProperty.call(record, key);
const knownDemoNote = value => value === '虚构演示资料' ||
  value === '演示标注：仅用于展示颜色、级别与陈列登记功能，不能视为实际经营情况。' ||
  /^演示走访：(展示未铺货门店的跟进流程|展示补货与陈列提升登记|展示已达标门店的陈列档案)。虚拟走访与分级，仅用于展示系统；未核实门店的力神铺货、陈列或经营情况。$/.test(value || '');

// Never send settings, credentials, claims or server revisions from a local file.
// The import endpoint must independently authorize, validate and compare records.
const STORE_KEYS = [
  'id', 'name', 'address', 'town', 'type', 'lng', 'lat', 'phone', 'contact',
  'repId', 'status', 'grade', 'skuCount', 'skuIds', 'facings', 'display', 'stock',
  'monthlySales', 'lastVisitAt', 'notes', 'photos', 'photosUpdatedAt', 'createdAt',
  'updatedAt', 'source', 'poiId', 'sources', 'catalogPhone', 'catalogCategory',
  'catalogRecord', 'catalogImportedAt', 'coordinateSystem', 'locationSource',
  'accuracy', 'rawLng', 'rawLat', 'locationCapturedAt', 'isDemo',
  'annotationIsDemo', 'userAnnotation', 'annotationSource', 'annotationNotice',
];
const VISIT_KEYS = [
  'id', 'storeId', 'repId', 'visitedAt', 'status', 'grade', 'skuIds', 'facings',
  'display', 'stock', 'notes', 'photos', 'lng', 'lat', 'accuracy', 'rawLng',
  'rawLat', 'locationCapturedAt', 'locationSource', 'createdAt', 'updatedAt',
  'isDemo', 'userAnnotation',
];

function pick(record, keys) {
  return Object.fromEntries(keys.filter(key => own(record, key))
    .map(key => [key, structuredClone(record[key])]));
}

function indexRecords(records, label) {
  if (!Array.isArray(records)) throw new Error(`${label}必须是数组，未改变本机原数据。`);
  const result = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        typeof record.id !== 'string' || !SAFE_ID.test(record.id) || result.has(record.id)) {
      throw new Error(`${label}编号无效或重复，请先备份并核对原数据。`);
    }
    result.set(record.id, record);
  }
  return result;
}

function isLegacyIllustration(store) {
  return store.catalogRecord !== true && store.isDemo !== false &&
    (store.isDemo === true || (/^store-\d{3}$/.test(store.id) && /[（(]示意[）)]/.test(store.address || '')));
}

function hasGpsEvidence(record) {
  return Boolean(record.locationCapturedAt) || record.rawLng != null || record.rawLat != null ||
    (typeof record.accuracy === 'number' && Number.isFinite(record.accuracy) && record.accuracy >= 0) ||
    text(record.locationSource).startsWith('GPS');
}

function hasExplicitStoreWork(store) {
  return store.userAnnotation === true || store.annotationSource === 'user' ||
    Boolean(store.updatedAt || store.photosUpdatedAt) || hasStorePhotos(store) || hasGpsEvidence(store) ||
    Boolean(text(store.contact)) || Boolean(text(store.notes) && !knownDemoNote(store.notes)) ||
    (typeof store.monthlySales === 'number' && Number.isFinite(store.monthlySales) && store.monthlySales !== 0) ||
    // Old POI phones came from the provider. A different phone is user work.
    Boolean(text(store.phone) && (store.catalogRecord !== true ||
      (own(store, 'catalogPhone') && text(store.phone) !== text(store.catalogPhone))));
}

function hasBusinessChanges(store, baseline) {
  // Pure fictional labels are never evidence of an actual business change.
  if (store.annotationIsDemo === true || isLegacyIllustration(store)) return false;
  const defaults = {
    status: 'unvisited', grade: 'ungraded', repId: '', skuCount: 0, facings: 0,
    display: '未登记', stock: '未登记', lastVisitAt: '',
  };
  return Object.entries(defaults).some(([key, fallback]) => {
    if (!own(store, key) || store[key] == null) return false;
    const expected = baseline?.[key] ?? fallback;
    return store[key] !== expected;
  }) || (Array.isArray(store.skuIds) && store.skuIds.length > 0);
}

function hasIdentityChanges(store, baseline) {
  // Different provider snapshots can legitimately change names/coordinates. Only
  // compare bare identity edits when both rows name the exact same source snapshot.
  if (!baseline || !text(store.catalogImportedAt) || store.catalogImportedAt !== baseline.catalogImportedAt ||
      store.annotationIsDemo === true || isLegacyIllustration(store)) return false;
  return ['name', 'address', 'town', 'type', 'lng', 'lat', 'phone']
    .some(key => own(store, key) && own(baseline, key) && store[key] !== baseline[key]);
}

function keepVisit(visit) {
  const manualNote = Boolean(text(visit.notes) && !knownDemoNote(visit.notes));
  if (hasUserVisitEvidence(visit) || manualNote) return true;
  if (visit.isDemo === true) return false;
  // Earlier samples had predictable IDs and a demonstration location source.
  if (/^visit-\d{3}$/.test(visit.id) && /演示/.test(visit.locationSource || '')) return false;
  // Unknown provenance is retained for review rather than silently discarded.
  return true;
}

/**
 * Builds an admin import candidate without reading/writing browser or cloud state.
 * seed is the original blank catalog (a dataset or its stores array), never the
 * current cloud list: an archived/deleted cloud POI must not look like a new store.
 * Unchanged catalog rows, including older POIs absent from seed, are omitted.
 * Retained history always carries its original parent under the same stable ID.
 * The backend must insert/compare durably, reject archived parents and report
 * conflicts. This candidate is not permission to overwrite or delete cloud rows.
 */
export function buildLegacyImport(dataset, seed = { stores: [] }) {
  if (!dataset || typeof dataset !== 'object' || Array.isArray(dataset)) {
    throw new Error('无法读取本机数据，请先保留原始备份。');
  }
  const sourceStores = indexRecords(dataset.stores, '门店');
  const sourceVisits = indexRecords(dataset.visits, '走访');
  const seedStores = indexRecords(Array.isArray(seed) ? seed : seed?.stores, '原始名录');
  const keptVisits = [...sourceVisits.values()].filter(keepVisit);
  const keptVisitIds = new Set(keptVisits.map(visit => visit.id));
  const parentIds = new Set();
  for (const visit of keptVisits) {
    if (typeof visit.storeId !== 'string' || !sourceStores.has(visit.storeId)) {
      throw new Error(`走访 ${visit.id} 找不到原门店，已停止导入以保留记录。`);
    }
    parentIds.add(visit.storeId);
  }

  // Work on sanitized clones only; never upload or modify the original settings.
  const candidate = {
    stores: [...sourceStores.values()].map(store => pick(store, STORE_KEYS)),
    // Keep disposable rows until cleanup has repaired any matching lastVisitAt.
    visits: [...sourceVisits.values()].map(visit => ({
      ...pick(visit, VISIT_KEYS), isDemo: !keptVisitIds.has(visit.id),
    })),
    settings: {},
  };
  const cleaned = clearDemoAnnotations(candidate);
  const stores = [];
  for (const store of cleaned.stores) {
    const original = sourceStores.get(store.id), baseline = seedStores.get(store.id);
    const explicitWork = hasExplicitStoreWork(original);
    const isCatalog = original.catalogRecord === true || /^poi-/.test(original.id) ||
      (['tencent', 'amap', 'baidu'].includes(original.source) && Boolean(original.poiId)) || Boolean(baseline);
    const isNewLocalStore = !isCatalog && !isLegacyIllustration(original);
    const hasRealBusinessChanges = original.annotationIsDemo !== true &&
      !isLegacyIllustration(original) && hasBusinessChanges(store, baseline);
    if (!parentIds.has(store.id) && !explicitWork && !isNewLocalStore &&
        !hasRealBusinessChanges && !hasIdentityChanges(original, baseline)) continue;
    if (isLegacyIllustration(original)) {
      store.catalogRecord = false;
      if (!text(store.locationSource).startsWith('GPS')) store.locationSource = '原演示坐标，待现场核实';
    }
    store.isDemo = false;
    if (original.annotationIsDemo === true && explicitWork) {
      store.annotationIsDemo = false;
      // Preserve manually edited status fields when cleanup has sufficient evidence.
      // Photo-only work remains independent from business status verification.
    }
    stores.push(store);
  }
  return { stores, visits: cleaned.visits.filter(visit => keptVisitIds.has(visit.id))
    .map(visit => pick(visit, VISIT_KEYS)) };
}

/** Local candidate counts for preview; confirmed totals come from the endpoint. */
export function summarizeImport(result) {
  const stores = Array.isArray(result?.stores) ? result.stores : [];
  const visits = Array.isArray(result?.visits) ? result.visits : [];
  let storePhotos = 0;
  for (const store of stores) {
    const photos = normalizeStorePhotos(store);
    storePhotos += photos.storefront.length + photos.display.length;
  }
  const visitPhotos = visits.reduce((count, visit) => count + (Array.isArray(visit.photos) ? visit.photos.length : 0), 0);
  return { stores: stores.length, visits: visits.length, storePhotos, visitPhotos,
    photos: storePhotos + visitPhotos };
}
