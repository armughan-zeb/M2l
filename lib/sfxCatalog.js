'use strict';
/**
 * Verified local SFX catalog (Dec 29 zip integration).
 * 88 rights-cleared WAVs from the anti-template bundle, SHA-verified
 * against catalog_verified.json at import. Cues are canonical
 * sfx_id only, sparse, genre-texture matched, volume-capped, and
 * mixed once into the single-owner -16 LUFS voice mix.
 */
const fs = require('node:fs');
const path = require('node:path');

const CATALOG_PATH = path.join(__dirname, '..', 'assets', 'sound-effects', 'catalog_verified.json');
const SFX_DIR = path.join(__dirname, '..', 'assets', 'sound-effects');
const MAX_SFX_VOLUME = 0.18;

let cached = null;
function loadCatalog() {
  if (cached) return cached;
  try {
    const data = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    cached = data.entries || {};
  } catch {
    cached = {};
  }
  return cached;
}

function sfxEntry(sfxId) {
  const entry = loadCatalog()[String(sfxId || '')];
  if (!entry || entry.rights_status !== 'cleared') return null;
  const file = path.join(SFX_DIR, entry.file);
  return fs.existsSync(file) ? { ...entry, absFile: file } : null;
}

// Genre -> preferred textures (quiet/organic for wildlife, never
// percussive tech hits; paper for archival; crisp for tech).
const GENRE_TEXTURES = {
  wildlife_nature: ['air_sweep', 'sustained_bed', 'editorial_neutral'],
  history_royal: ['paper_archive', 'editorial_neutral', 'air_sweep'],
  photo_archival: ['paper_archive', 'dry_friction', 'editorial_neutral'],
  discovery_lost: ['paper_archive', 'air_sweep', 'sustained_bed'],
  crime_mystery: ['percussive_impact', 'sustained_bed', 'mechanical_snap'],
  tech: ['crisp_transient', 'tonal_ping', 'air_sweep'],
  engineering_transport: ['mechanical_snap', 'crisp_transient', 'percussive_impact'],
  space_science: ['tonal_ping', 'sustained_bed', 'air_sweep'],
  sport_motor: ['percussive_impact', 'air_sweep', 'crisp_transient'],
  celebrity_culture: ['crisp_transient', 'tonal_ping', 'editorial_neutral'],
  gaming_gta: ['percussive_impact', 'crisp_transient', 'tonal_ping'],
  general: ['editorial_neutral', 'air_sweep', 'crisp_transient'],
};

const ROLE_TEXTURE_HINT = {
  opener: 'air_sweep', reveal: 'tonal_ping', stat: 'crisp_transient',
  comparison: 'crisp_transient', timeline: 'editorial_neutral',
  finale: 'sustained_bed', evidence: 'editorial_neutral',
  atmosphere: 'sustained_bed', soundbite: null,
};

/**
 * Plan sparse SFX cues for directed shots. Deterministic rotation
 * within genre textures, no repeat of same sfx_id consecutively,
 * max 1 cue per minGapSec, opener+finale always eligible.
 * shots: [{ shotIndex, role, startSec }] -> cues [{sfxId, atSec, volume, file}]
 */
function planSfxCues({ shots = [], genreId = 'general', minGapSec = 8, volume = 0.14 } = {}) {
  const catalog = loadCatalog();
  const textures = GENRE_TEXTURES[genreId] || GENRE_TEXTURES.general;
  const pool = Object.values(catalog)
    .filter((e) => e.rights_status === 'cleared' && textures.includes(e.texture) && e.role !== 'ambience')
    .filter((e) => !['wildlife_nature', 'history_royal', 'photo_archival', 'discovery_lost'].includes(genreId) || !/cursor|type|click|keyboard|ui_|data_|technical|notification|mouse/.test(e.sfx_id))
    .sort((a, b) => a.sfx_id.localeCompare(b.sfx_id));
  if (!pool.length) return [];
  const cues = [];
  let lastAt = -Infinity;
  let lastId = '';
  let cursor = 0;
  const ordered = [...shots].sort((a, b) => (a.startSec || 0) - (b.startSec || 0));
  for (const shot of ordered) {
    const atSec = Number(shot.startSec) || 0;
    const hint = ROLE_TEXTURE_HINT[shot.role];
    if (hint === null) continue; // never over a soundbite
    if (atSec - lastAt < minGapSec && cues.length) continue;
    let pick = null;
    for (let probe = 0; probe < pool.length; probe += 1) {
      const cand = pool[(cursor + probe) % pool.length];
      if (cand.sfx_id === lastId) continue;
      if (hint && cand.texture === hint) { pick = cand; cursor = (cursor + probe + 1) % pool.length; break; }
      if (!pick) pick = cand;
    }
    if (!pick) continue;
    const entry = sfxEntry(pick.sfx_id);
    if (!entry) continue;
    cues.push({
      sfxId: pick.sfx_id,
      atSec: Math.max(0, atSec),
      transientOffsetSec: Math.max(0, Number(entry.transient_offset_seconds) || 0),
      volume: Math.min(MAX_SFX_VOLUME, Math.max(0.02, Number(volume) || 0.14)),
      file: entry.absFile,
      shotIndex: shot.shotIndex,
    });
    lastAt = atSec;
    lastId = pick.sfx_id;
  }
  return cues;
}

module.exports = { loadCatalog, sfxEntry, planSfxCues, GENRE_TEXTURES, MAX_SFX_VOLUME, SFX_DIR };
