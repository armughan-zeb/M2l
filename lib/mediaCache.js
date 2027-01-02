'use strict';

// Media speed Phase 5 (Dec 31 plan §5.7/§5.12): cross-job caches +
// verified clip library.
//
// - Commons query cache: normalized query -> result list, 24h TTL
//   (empty results 6h — an empty answer must not poison a query for
//   a full day). Kills the 28% repeat searches measured Dec 30-31.
// - Commons negative cache: entity probe keys that returned zero
//   gate-passing candidates, 6h TTL, driving the lane-A/F
//   fast-skip across jobs (straight to YouTube, no re-probe).
// - Vision verdict cache: persisted by the same key clipVision
//   uses in-build (tier-version+source+window+role+sceneClass+
//   entity+subject), 30d TTL. Only real verdicts persist —
//   unverified (timeout/error/kill-switch) is transient and is
//   NEVER written, so a bad minute cannot poison a source.
// - Verified clip library: landed clips whose vision verdict was
//   accept at exact/support tier, stored with full provenance
//   (source/title/provider/licence) and entity/sceneClass/role/
//   query tags. Reuse preserves the stored tier — never upgraded
//   (support stays support, never counted exact). Subject-only /
//   uncertain / unverified clips are never stored. Size-capped
//   LRU eviction touches only library files, never masters or
//   active job files. Same sources, same licence — reuse changes
//   nothing about provenance.
//
// Every cache is fail-open: corrupt/missing/unwritable cache =
// cache miss, job continues exactly as before. Atomic writes
// (tmp + rename), merge-on-save so concurrent workers on one VM
// do not clobber each other's entries. No credentials stored.
//
// Kill-switches: MUSE_DOCUMENTARY_MEDIA_CACHE=0 (all),
// MUSE_DOCUMENTARY_CLIP_LIBRARY=0 (library only).
// Dir: MUSE_DOCUMENTARY_MEDIA_CACHE_DIR or
// ~/workspace/vidnets-runtime/media-cache.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const COMMONS_TTL_MS = 24 * 60 * 60 * 1000;
const COMMONS_EMPTY_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const VISION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// YouTube extraction metadata (slim: title/duration/chapters/
// channel/categories — NEVER signed format URLs, which expire
// and must not persist). Lets a later shot/job gate the title
// and plan the section window without paying extraction first.
const YT_META_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const YT_META_MAX_ENTRIES = 2000;
const COMMONS_MAX_ENTRIES = 2000;
const NEGATIVE_MAX_ENTRIES = 2000;
const VISION_MAX_ENTRIES = 5000;
const LIBRARY_MAX_ENTRIES = 500;
const LIBRARY_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB
const LIBRARY_MAX_CLIP_BYTES = 64 * 1024 * 1024;
const COMMONS_MAX_VIDEOS_PER_QUERY = 20;

function envOff(env, name) {
  return String(env?.[name] ?? '').trim() === '0';
}
function defaultCacheDir(env = process.env) {
  const configured = String(env?.MUSE_DOCUMENTARY_MEDIA_CACHE_DIR || '').trim();
  if (configured) return configured;
  return path.join(os.homedir(), 'workspace', 'vidnets-runtime', 'media-cache');
}
function normalizeKey(text) {
  return String(text || '').toLowerCase().trim().replace(/\s+/g, ' ');
}
function hashOf(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
}
function readJsonFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; } // corrupt cache = cache miss, fail-open
}
function writeJsonAtomic(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; } // cache write is best-effort, never fails a job
}
// Keep newest maxEntries by ts; returns trimmed object.
function trimEntries(entries, maxEntries) {
  const keys = Object.keys(entries);
  if (keys.length <= maxEntries) return entries;
  keys.sort((a, b) => (Number(entries[b].ts) || 0) - (Number(entries[a].ts) || 0));
  const out = {};
  for (const key of keys.slice(0, maxEntries)) out[key] = entries[key];
  return out;
}
// Merge-on-save: entries another worker wrote since our load are
// kept; for the same key the newer ts wins.
function mergeEntries(onDisk, ours) {
  const merged = { ...(onDisk || {}) };
  for (const [key, entry] of Object.entries(ours || {})) {
    const existing = merged[key];
    if (!existing || (Number(entry.ts) || 0) >= (Number(existing.ts) || 0)) {
      merged[key] = entry;
    }
  }
  return merged;
}

function createMediaCache({ env = process.env, dir, now = () => Date.now() } = {}) {
  const enabled = !envOff(env, 'MUSE_DOCUMENTARY_MEDIA_CACHE');
  const libraryEnabled = enabled && !envOff(env, 'MUSE_DOCUMENTARY_CLIP_LIBRARY');
  const baseDir = dir || defaultCacheDir(env);
  const commonsFile = path.join(baseDir, 'commons-cache.json');
  const visionFile = path.join(baseDir, 'vision-cache.json');
  const ytMetaFile = path.join(baseDir, 'yt-meta-cache.json');
  const libraryDir = path.join(baseDir, 'clip-library');
  const libraryIndexFile = path.join(libraryDir, 'index.json');
  const libraryMaxBytes = (() => {
    const raw = Number(env?.MUSE_DOCUMENTARY_CLIP_LIBRARY_MAX_BYTES);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : LIBRARY_DEFAULT_MAX_BYTES;
  })();

  const stats = {
    commonsHits: 0, commonsMisses: 0, commonsStored: 0,
    negativeHits: 0, negativeStored: 0,
    visionHits: 0, visionMisses: 0, visionStored: 0,
    ytMetaHits: 0, ytMetaMisses: 0, ytMetaStored: 0,
    libraryHits: 0, libraryMisses: 0, libraryStored: 0, libraryEvicted: 0,
  };

  // Lazy-loaded entry maps; null = not loaded yet.
  let commonsEntries = null; // { [query]: { ts, videos } }
  let negativeEntries = null; // { [key]: { ts } }
  let visionEntries = null; // { [key]: { ts, verdict } }
  let ytMetaEntries = null; // { [videoId]: { ts, meta } }
  let libraryEntries = null; // { [id]: entry }

  const loadCommons = () => {
    if (commonsEntries) return;
    const parsed = enabled ? readJsonFile(commonsFile) : null;
    commonsEntries = parsed?.commons && typeof parsed.commons === 'object' ? parsed.commons : {};
    negativeEntries = parsed?.negative && typeof parsed.negative === 'object' ? parsed.negative : {};
  };
  const saveCommons = () => {
    if (!enabled) return;
    const onDisk = readJsonFile(commonsFile) || {};
    const commons = trimEntries(mergeEntries(onDisk.commons, commonsEntries), COMMONS_MAX_ENTRIES);
    const negative = trimEntries(mergeEntries(onDisk.negative, negativeEntries), NEGATIVE_MAX_ENTRIES);
    commonsEntries = commons;
    negativeEntries = negative;
    writeJsonAtomic(commonsFile, { version: 1, commons, negative });
  };
  const loadVision = () => {
    if (visionEntries) return;
    const parsed = enabled ? readJsonFile(visionFile) : null;
    visionEntries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  };
  const saveVision = () => {
    if (!enabled) return;
    const onDisk = readJsonFile(visionFile) || {};
    visionEntries = trimEntries(mergeEntries(onDisk.entries, visionEntries), VISION_MAX_ENTRIES);
    writeJsonAtomic(visionFile, { version: 1, entries: visionEntries });
  };
  const loadYtMeta = () => {
    if (ytMetaEntries) return;
    const parsed = enabled ? readJsonFile(ytMetaFile) : null;
    ytMetaEntries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  };
  const saveYtMeta = () => {
    if (!enabled) return;
    const onDisk = readJsonFile(ytMetaFile) || {};
    ytMetaEntries = trimEntries(mergeEntries(onDisk.entries, ytMetaEntries), YT_META_MAX_ENTRIES);
    writeJsonAtomic(ytMetaFile, { version: 1, entries: ytMetaEntries });
  };
  const loadLibrary = () => {
    if (libraryEntries) return;
    const parsed = libraryEnabled ? readJsonFile(libraryIndexFile) : null;
    libraryEntries = parsed?.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  };
  const saveLibrary = () => {
    if (!libraryEnabled) return;
    const onDisk = readJsonFile(libraryIndexFile) || {};
    // Library merge: our view wins for ids we touched/evicted —
    // merging an evicted id back would resurrect a deleted file.
    // Entries only on disk (another worker added) are kept if
    // their file still exists.
    const merged = { ...libraryEntries };
    for (const [id, entry] of Object.entries(onDisk.entries || {})) {
      if (!merged[id] && entry?.file && fs.existsSync(path.join(libraryDir, entry.file))) {
        merged[id] = entry;
      }
    }
    libraryEntries = merged;
    writeJsonAtomic(libraryIndexFile, { version: 1, entries: libraryEntries });
  };

  // --- Commons query cache ---
  function getCommons(query) {
    if (!enabled) return null;
    loadCommons();
    const key = normalizeKey(query);
    const entry = commonsEntries[key];
    if (!entry || !Array.isArray(entry.videos)) { stats.commonsMisses += 1; return null; }
    const ttl = entry.videos.length ? COMMONS_TTL_MS : COMMONS_EMPTY_TTL_MS;
    if (now() - (Number(entry.ts) || 0) >= ttl) {
      delete commonsEntries[key];
      stats.commonsMisses += 1;
      return null;
    }
    stats.commonsHits += 1;
    // Copy so callers can never mutate the cached list.
    return entry.videos.map((v) => ({ ...v }));
  }
  function putCommons(query, videos) {
    if (!enabled || !Array.isArray(videos)) return false;
    loadCommons();
    const key = normalizeKey(query);
    if (!key) return false;
    // Store only the fields the ladder consumes; cap list length.
    const slim = videos.slice(0, COMMONS_MAX_VIDEOS_PER_QUERY).map((v) => ({
      url: v.url || '', source: v.source || '', title: v.title || '',
      duration: Number(v.duration) || 0, width: Number(v.width) || 0,
      height: Number(v.height) || 0, sizeBytes: Number(v.sizeBytes) || 0,
      categories: Array.isArray(v.categories) ? v.categories.slice(0, 12) : [],
      ...(v.viaGateway ? { viaGateway: true } : {}),
    })).filter((v) => v.url);
    commonsEntries[key] = { ts: now(), videos: slim };
    stats.commonsStored += 1;
    saveCommons();
    return true;
  }

  // --- Commons negative cache (zero gate-passing probe) ---
  function isNegative(key) {
    if (!enabled) return false;
    loadCommons();
    const k = normalizeKey(key);
    const entry = negativeEntries[k];
    if (!entry) return false;
    if (now() - (Number(entry.ts) || 0) >= NEGATIVE_TTL_MS) {
      delete negativeEntries[k];
      return false;
    }
    stats.negativeHits += 1;
    return true;
  }
  function putNegative(key) {
    if (!enabled) return false;
    loadCommons();
    const k = normalizeKey(key);
    if (!k) return false;
    negativeEntries[k] = { ts: now() };
    stats.negativeStored += 1;
    saveCommons();
    return true;
  }

  // --- Vision verdict cache ---
  function getVision(cacheKey) {
    if (!enabled || !cacheKey) return null;
    loadVision();
    const entry = visionEntries[cacheKey];
    if (!entry?.verdict) { stats.visionMisses += 1; return null; }
    if (now() - (Number(entry.ts) || 0) >= VISION_TTL_MS) {
      delete visionEntries[cacheKey];
      stats.visionMisses += 1;
      return null;
    }
    stats.visionHits += 1;
    return { ...entry.verdict };
  }
  function putVision(cacheKey, verdict) {
    if (!enabled || !cacheKey || !verdict) return false;
    // Only real, frame-checked verdicts persist. Unverified is a
    // transient failure (timeout/error/kill-switch), never a fact
    // about the clip.
    if (!['accept', 'reject', 'uncertain'].includes(verdict.decision)) return false;
    if (!(Number(verdict.framesChecked) > 0)) return false;
    loadVision();
    const { ms, cached, ...rest } = verdict;
    visionEntries[cacheKey] = { ts: now(), verdict: rest };
    stats.visionStored += 1;
    saveVision();
    return true;
  }

  // --- YouTube extraction metadata cache (slim, no signed URLs) ---
  function getYtMeta(videoId) {
    if (!enabled || !videoId) return null;
    loadYtMeta();
    const entry = ytMetaEntries[String(videoId)];
    if (!entry?.meta) { stats.ytMetaMisses += 1; return null; }
    if (now() - (Number(entry.ts) || 0) >= YT_META_TTL_MS) {
      delete ytMetaEntries[String(videoId)];
      stats.ytMetaMisses += 1;
      return null;
    }
    stats.ytMetaHits += 1;
    return { ...entry.meta, chapters: Array.isArray(entry.meta.chapters) ? entry.meta.chapters.map((c) => ({ ...c })) : [] };
  }
  function putYtMeta(videoId, meta) {
    if (!enabled || !videoId || !meta) return false;
    const durationSec = Number(meta.durationSec ?? meta.duration) || 0;
    const title = String(meta.title || '').slice(0, 300);
    if (!title && !durationSec) return false;
    loadYtMeta();
    ytMetaEntries[String(videoId)] = {
      ts: now(),
      meta: {
        title, durationSec,
        channel: String(meta.channel || meta.uploader || '').slice(0, 120),
        categories: Array.isArray(meta.categories) ? meta.categories.slice(0, 8).map(String) : [],
        chapters: (Array.isArray(meta.chapters) ? meta.chapters : []).slice(0, 24).map((c) => ({
          title: String(c?.title || '').slice(0, 160),
          start_time: Number(c?.start_time) || 0,
          end_time: Number(c?.end_time) || 0,
        })),
      },
    };
    stats.ytMetaStored += 1;
    saveYtMeta();
    return true;
  }

  // --- Verified clip library ---
  const tokensOf = (text) => new Set(
    String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3),
  );
  function libraryIdFor({ source, windowStartSec, matchTier }) {
    return hashOf(`${source}|${Math.round(Number(windowStartSec) || 0)}|${matchTier}`);
  }
  function evictLibrary(protectId = '') {
    // LRU by lastUsedAt (then ts) until under the byte cap and
    // entry cap. Only files inside the library dir are touched.
    let total = Object.values(libraryEntries)
      .reduce((acc, e) => acc + (Number(e.bytes) || 0), 0);
    const byAge = Object.entries(libraryEntries)
      .sort((a, b) => ((Number(a[1].lastUsedAt) || Number(a[1].ts) || 0)
        - (Number(b[1].lastUsedAt) || Number(b[1].ts) || 0)));
    for (const [id, entry] of byAge) {
      if (total <= libraryMaxBytes && Object.keys(libraryEntries).length <= LIBRARY_MAX_ENTRIES) break;
      if (id === protectId) continue;
      try { fs.rmSync(path.join(libraryDir, entry.file), { force: true }); } catch { /* ignore */ }
      total -= Number(entry.bytes) || 0;
      delete libraryEntries[id];
      stats.libraryEvicted += 1;
    }
  }
  // Store one landed clip file. Tier must be exact/support with
  // an accept verdict — anything else is not "verified" and is
  // refused here as well as at the call site. One disclosed
  // exception (Jan 2 audit): licensed stock support landings
  // (Pexels/Pixabay, vision skipped by design, tier support,
  // licence recorded) store too — they are the most common
  // support landing and excluding them starved the library.
  // Tier is preserved on reuse, never upgraded to exact.
  function storeLibraryClip({
    clipFile, source, videoId = '', title = '', provider = '', licence = '',
    matchTier, vision, entity = '', sceneClass = '', role = '',
    clipQuery = '', query = '', windowStartSec = 0, durationSec = 0,
  } = {}) {
    if (!libraryEnabled || !clipFile || !source) return null;
    if (!['exact', 'support'].includes(matchTier)) return null;
    const isLicensedStockSupport = matchTier === 'support'
      && ['pexels', 'pixabay'].includes(String(provider || '').toLowerCase())
      && Boolean(String(licence || '').trim())
      && vision?.relevanceTier === 'support';
    if (vision?.decision !== 'accept' && !isLicensedStockSupport) return null;
    if (vision?.relevanceTier && vision.relevanceTier !== matchTier) return null;
    let size = 0;
    try { size = fs.statSync(clipFile).size; } catch { return null; }
    if (size < 1024 || size > LIBRARY_MAX_CLIP_BYTES || size > libraryMaxBytes) return null;
    loadLibrary();
    const id = libraryIdFor({ source, windowStartSec, matchTier });
    const file = `${id}.mp4`;
    try {
      fs.mkdirSync(libraryDir, { recursive: true });
      const tmp = path.join(libraryDir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.mp4`);
      fs.copyFileSync(clipFile, tmp);
      fs.renameSync(tmp, path.join(libraryDir, file));
    } catch { return null; }
    const ts = now();
    libraryEntries[id] = {
      id, file, bytes: size, ts, lastUsedAt: ts,
      source, videoId, title, provider, licence,
      matchTier, entity, sceneClass, role, clipQuery, query,
      windowStartSec: Math.round(Number(windowStartSec) || 0),
      durationSec: Number(durationSec) || 0,
      vision: {
        decision: vision.decision, relevanceTier: vision.relevanceTier || matchTier,
        reason: String(vision.reason || '').slice(0, 320),
        tier: vision.tier || matchTier, role: vision.role || role,
        sceneClass: vision.sceneClass || sceneClass, entity: vision.entity || entity,
        disclosed: true, framesChecked: Number(vision.framesChecked) || 0,
      },
    };
    stats.libraryStored += 1;
    evictLibrary(id);
    saveLibrary();
    return { ...libraryEntries[id] };
  }
  // Find reusable clips for one shot. Tier rules (never upgraded,
  // never impersonating):
  // - anchor/evidence: exact-tier entry whose entity matches the
  //   shot entity (or, entity-less shot, clipQuery overlap >= 2).
  // - support: support-tier entry with same sceneClass or
  //   clipQuery overlap >= 2; or exact entry for the SAME entity
  //   (tier stays exact — it honestly shows the subject).
  // Duration must cover the needed cut; file must exist.
  function findLibraryClips({
    entity = '', sceneClass = '', role = '', clipQuery = '', minDurationSec = 0,
  } = {}) {
    if (!libraryEnabled) return [];
    loadLibrary();
    const shotEntity = normalizeKey(entity);
    const shotTokens = tokensOf(clipQuery);
    const overlap = (entry) => [...tokensOf(entry.clipQuery)]
      .filter((w) => shotTokens.has(w)).length;
    const matches = [];
    for (const entry of Object.values(libraryEntries)) {
      if (!['exact', 'support'].includes(entry.matchTier)) continue;
      if (minDurationSec > 0 && Number(entry.durationSec) > 0
        && Number(entry.durationSec) < minDurationSec - 0.5) continue;
      const entryEntity = normalizeKey(entry.entity);
      const entityMatch = Boolean(shotEntity && entryEntity && shotEntity === entryEntity);
      let ok = false;
      if (role === 'support') {
        ok = (entry.matchTier === 'support'
          && ((sceneClass && entry.sceneClass === sceneClass) || overlap(entry) >= 2))
          || (entry.matchTier === 'exact' && entityMatch);
      } else {
        ok = entry.matchTier === 'exact'
          && (entityMatch || (!shotEntity && overlap(entry) >= 2));
      }
      if (!ok) continue;
      const filePath = path.join(libraryDir, entry.file);
      try {
        if (fs.statSync(filePath).size < 1024) continue;
      } catch { continue; } // missing file = miss, never an error
      matches.push({ ...entry, filePath, overlap: overlap(entry) });
    }
    matches.sort((a, b) => ((a.matchTier === 'exact' ? 0 : 1) - (b.matchTier === 'exact' ? 0 : 1))
      || (b.overlap - a.overlap)
      || ((Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0)));
    if (matches.length) stats.libraryHits += 1;
    else stats.libraryMisses += 1;
    return matches;
  }
  function touchLibraryClip(id) {
    if (!libraryEnabled || !id) return;
    loadLibrary();
    if (!libraryEntries[id]) return;
    libraryEntries[id].lastUsedAt = now();
    saveLibrary();
  }
  function invalidateLibraryClip(id) {
    if (!libraryEnabled || !id) return;
    loadLibrary();
    const entry = libraryEntries[id];
    if (!entry) return;
    try { fs.rmSync(path.join(libraryDir, entry.file), { force: true }); } catch { /* ignore */ }
    delete libraryEntries[id];
    saveLibrary();
  }
  function librarySummary() {
    loadLibrary();
    const entries = Object.values(libraryEntries);
    return {
      entries: entries.length,
      bytes: entries.reduce((acc, e) => acc + (Number(e.bytes) || 0), 0),
      maxBytes: libraryMaxBytes,
    };
  }

  return {
    enabled, libraryEnabled, baseDir, libraryDir, stats,
    getCommons, putCommons, isNegative, putNegative,
    getVision, putVision, getYtMeta, putYtMeta,
    storeLibraryClip, findLibraryClips, touchLibraryClip,
    invalidateLibraryClip, librarySummary,
  };
}

// Disabled instance for test harnesses / kill-switch: same shape,
// every lookup a miss, nothing written.
function disabledMediaCache() {
  return createMediaCache({ env: { MUSE_DOCUMENTARY_MEDIA_CACHE: '0' } });
}

module.exports = {
  createMediaCache,
  disabledMediaCache,
  defaultCacheDir,
  normalizeKey,
  COMMONS_TTL_MS,
  COMMONS_EMPTY_TTL_MS,
  NEGATIVE_TTL_MS,
  VISION_TTL_MS,
  YT_META_TTL_MS,
  LIBRARY_DEFAULT_MAX_BYTES,
};
