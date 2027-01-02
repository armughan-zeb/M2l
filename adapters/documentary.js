'use strict';

/**
 * One-Minute Documentary adapter for the Vidzeo Muse worker.
 *
 * Implements the `one_minute_documentary` skill (yt-dlp footage, verified
 * web/Wikimedia images, TTS voiceover, and Remotion 1080p@30fps rendering)
 * with compulsory Muse inference (never OpenRouter) and strict isolation
 * from 2D Stickman.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const log = require('../lib/log');
const { resolvePython } = require('../lib/python');
const { writeJsonAtomic } = require('../lib/config');
const ffmpeg = require('../lib/ffmpeg');
const { assertNoOpenRouterKey, bridgeRoot } = require('../lib/museInference');
const { resolveScriptStructure, resolvePacingProfile } = require('../lib/variation');
const { resolveVideoStyle, resolveVideoMode, ENGINES, defaultVoiceForStyle } = require('../lib/videoStyle');
const { stampDocumentaryManifest } = require('../lib/masterManifestGuard');
const hybridRender = require('../lib/hybridRender');
const remotionStream = require('../lib/remotionStream');
const remotionBrowser = require('../lib/remotionBrowser');
const { cleanGeneratedCode, runProcess, adaptiveRemotionConcurrency, inferWithMuse, createFrameProgressReporter, readStageCheckpoint, writeStageCheckpoint } = require('../lib/museBridgeInfer');
const memoryJanitor = require('../lib/memoryJanitor');
const directorEdit = require('../lib/directorEdit');
const directedStudio = require('../lib/directedStudio');
const directedCheckpoint = require('../lib/directedCheckpoint');
const pruneCompletedChunks = directedCheckpoint.pruneCompletedChunks;
const graphicIntensity = require('../lib/graphicIntensity');
const { resolveGenreStyle } = require('../lib/genreStyle');
const clipVision = require('../lib/clipVision');
const mediaSpeed = require('../lib/mediaSpeed');
const mediaQueryEngine = require('../lib/mediaQueryEngine');
const mediaParallel = require('../lib/mediaParallel');
const mediaCache = require('../lib/mediaCache');
const clipSupply = require('../lib/clipSupply');
const { createSemaphore } = require('../lib/parallel');
const {
  SCENE_LAYOUTS,
  SAFE_ZONES,
  OPENER_GRAMMARS,
  CAMERA_MOTIONS,
  TRANSITIONS,
  normalizeLayoutName,
  synthesizeUniqueDesignSystem,
  resolveVisualDNA,
  readRecentDesignSignatures,
  recordDesignSignature,
  planEditorialShots,
  generateEditorialCompositionTsx,
  DISPLAY_FONTS,
} = require('../lib/documentaryEditor');

const FPS = 24;
const WIDTH = 1920;
const HEIGHT = 1080;

// --- Media budgets ---
// PDF media pipeline (Dec 1, user order — replaces every earlier lane):
// the ONLY retrieval tools are the PDF's (Commons API direct browse,
// image-search CLI stills, yt-dlp direct URLs, curl, ffprobe, ffmpeg
// trim). No ytsearch, no engine walks, no agent-recovery bridge, no
// ledger, no egress/throttle machinery, no graphics. One 429 stops a
// source for the build. All values are env-overridable in
// milliseconds unless noted.
function envInt(name, fallback, env = process.env) {
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
function envFloat(name, fallback, env = process.env) {
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}
function envIntOrZero(name, fallback, env = process.env) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const raw = Number(env[name]);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}
// Kill-switch flags for Phase 2 rungs (Dec 27): every optional
// rung defaults ON only where it fails open to the Phase 1 ladder,
// and each can be disabled per worker without a code change.
function envFlag(name, fallback, env = process.env) {
  const raw = String(env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  return !['0', 'off', 'false', 'no'].includes(raw);
}
function mediaBudgets(env = process.env) {
  return {
    // PDF media pipeline (Dec 1 replacement — see the PDF pipeline
    // comment above resolveDocumentaryMedia): one attempt per
    // download, no retries, no egress pool, no agent lane, no
    // ledger. A 429 / bot-check STOPS that source for the build
    // (PDF §6/§10 — "One 429 means stop"), it does not
    // pause-and-retry: the 10-minute cool-down that used to re-open
    // a blocked source in pass 2 just re-burned the same doomed
    // attempts. A 403 on ONE candidate download is candidate-
    // specific (age/region/format/file — Dec 27 clip-yield fix:
    // CZ067 lost YouTube for ~30 video-planned shots to one
    // video's 403): that candidate is marked dead and the next
    // distinct candidate is tried; the source stops only after
    // 8 CONSECUTIVE candidate failures with no landed clip since
    // (PDF_CANDIDATE_FAILURE_LIMIT, evidence review Dec 27), or
    // on a Commons API-level 403. The verdict is per-day, not
    // permanent: a stopped source is tested once on the next
    // build day.
    // Dec 11 deep fix: 12s, not 30s. A healthy Commons search
    // answers in ~2-6s through the egress proxy; 30s only bought
    // longer stalls, stacked per query variant per shot (field
    // report: ~2.5 min/shot, 240 shots = 9-10 hours).
    // Clip-supply fix: ONE deadline for the whole Commons search
    // (light search + videoinfo + busy retry + gateway fallback).
    // The old per-call 12s stacked to ~24s+ per query variant and
    // ate the zone budget before YouTube ever ran. 24s total, with
    // a gateway reserve inside it (see searchCommonsVideos).
    commonsSearchTimeoutMs: envInt('MUSE_PDF_COMMONS_SEARCH_TIMEOUT_MS', 24000, env),
    // Modest Commons pacing: min interval between search starts
    // build-wide (CirrusSearch busy is server load-shedding;
    // unpaced parallel lanes re-hammer it). 0 disables (tests).
    commonsPacingMs: envIntOrZero('MUSE_DOCUMENTARY_COMMONS_PACING_MS', 1200, env),
    ytDownloadTimeoutMs: envInt('MUSE_DOCUMENTARY_YT_DOWNLOAD_TIMEOUT_MS', 300000, env),
    ytSocketTimeoutSec: envInt('MUSE_DOCUMENTARY_YT_SOCKET_TIMEOUT_S', 15, env),
    ytTrimTimeoutMs: envInt('MUSE_DOCUMENTARY_YT_TRIM_TIMEOUT_MS', 60000, env),
    // Min interval between YouTube extraction starts (evidence
    // review Dec 27: yt-dlp wiki proven 5-10s between downloads,
    // -t sleep expands to 10-20s; 20-30s would add ~10+ min per
    // build, so 10s default + jitter). 0 disables (tests).
    ytPacingMs: envIntOrZero('MUSE_DOCUMENTARY_YT_PACING_MS', 10000, env),
    // Phase 2 no-stuck budget (Dec 27): hard ceiling for the clip
    // rungs of ONE shot (Commons + YouTube + stock + re-source).
    // Every rung already has its own timeout; this stops their
    // SUM from eating the build when several sources hang in a
    // row. On expiry the shot falls through to the still rung
    // (own timeouts) and then disclosed reuse — never a stuck
    // job. 10 min is well above a healthy shot (searches ~12s,
    // downloads capped 150s, pacing 10s); 0 disables.
    shotMediaBudgetMs: envIntOrZero('MUSE_DOCUMENTARY_SHOT_MEDIA_BUDGET_MS', 240000, env), // flat ceiling; zone budgets (<=180s) bind first
    // Deferred clip-retry bounds (Dec 30 CZ078 loop): retry is an
    // upgrade pass over shots that already hold stills — it must
    // never burn hours. Per-shot cap = zone budget (measured-cost
    // model in lib/mediaSpeed.js), whole pass 10 min default is
    // the binding total bound.
    clipRetryShotBudgetMs: envIntOrZero('MUSE_DOCUMENTARY_CLIP_RETRY_SHOT_BUDGET_MS', 180000, env),
    // Per-zone clip-ladder deadlines from measured serial costs
    // (Commons search 10-12s, YouTube extraction ~35s, section
    // download ~15s, vision 16-25s): intro 180s / mid 150s /
    // end 110s so a shot can serially complete Commons probe +
    // YouTube section + vision (see ZONE_COST_MODEL_SEC math in
    // lib/mediaSpeed.js). Candidate caps intro 6 / mid 5 / end 4 (stock excluded, own cap).
    // Kill-switch MUSE_DOCUMENTARY_ZONE_DEADLINES=0 restores the
    // flat shotMediaBudgetMs behaviour.
    zoneShotBudgetMs: {
      intro: envIntOrZero('MUSE_DOCUMENTARY_ZONE_BUDGET_INTRO_MS', mediaSpeed.ZONE_SHOT_BUDGET_MS.intro, env),
      mid: envIntOrZero('MUSE_DOCUMENTARY_ZONE_BUDGET_MID_MS', mediaSpeed.ZONE_SHOT_BUDGET_MS.mid, env),
      end: envIntOrZero('MUSE_DOCUMENTARY_ZONE_BUDGET_END_MS', mediaSpeed.ZONE_SHOT_BUDGET_MS.end, env),
    },
    zoneCandidateCaps: { ...mediaSpeed.ZONE_CANDIDATE_CAPS },
    clipRetryTotalBudgetMs: envIntOrZero('MUSE_DOCUMENTARY_CLIP_RETRY_TOTAL_BUDGET_MS', 600000, env),
    // Archive minimum slice (Jan 2 proof defect 5): reserved from
    // earlier rungs / deadline-extended so the archive rung never
    // starts with ~2s left and records attempts=0. 0 disables.
    archiveMinSliceMs: envIntOrZero('MUSE_DOCUMENTARY_ARCHIVE_MIN_SLICE_MS', clipSupply.ARCHIVE_MIN_SLICE_MS, env),
    stockSearchTimeoutMs: envInt('MUSE_DOCUMENTARY_STOCK_SEARCH_TIMEOUT_MS', 15000, env),
    stockDownloadTimeoutMs: envInt('MUSE_DOCUMENTARY_STOCK_DOWNLOAD_TIMEOUT_MS', 120000, env),
    frameGateTimeoutMs: envInt('MUSE_DOCUMENTARY_FRAME_GATE_TIMEOUT_MS', 20000, env),
    stillSearchTimeoutMs: envInt('MUSE_PDF_STILL_SEARCH_TIMEOUT_MS', 30000, env),
    stillDownloadTimeoutMs: envInt('MUSE_PDF_STILL_DOWNLOAD_TIMEOUT_MS', 30000, env),
    // Render memory gate (Dec 3 low-memory update): default 256 MB (override
    // via MUSE_RENDER_MIN_FREE_MB) so low-RAM VMs can start chunked renders
    // cleanly while WAITING for a memory window if memory drops critically.
    renderMinFreeMb: envInt('MUSE_RENDER_MIN_FREE_MB', 256, env),
    renderMemWaitMs: envInt('MUSE_RENDER_MEM_WAIT_MS', 900000, env),
    renderMemWaitPollMs: envInt('MUSE_RENDER_MEM_WAIT_POLL_MS', 30000, env),
  };
}
const MEDIA_BUDGETS = mediaBudgets();

// Pool heartbeat age (resident inference pool liveness, used by the
// script/shot-planning inference path — not by media).
const POOL_HEARTBEAT_MAX_AGE_MS = 90000;

const SHOTS_PLAN_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'documentary_shots_plan',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['topicTag', 'headerText', 'shots'],
      properties: {
        topicTag: { type: 'string' },
        headerText: { type: 'string' },
        stylePreset: { type: 'string' },
        creativeDirection: {
          type: 'object',
          additionalProperties: false,
          properties: {
            openingStyle: { type: 'string', enum: OPENER_GRAMMARS },
            pacingNote: { type: 'string' },
          },
        },
        shots: {
          type: 'array',
          minItems: 4,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['beat', 'kind', 'durationSec', 'query', 'title', 'sub', 'zoomIn', 'center'],
            properties: {
              beat: { type: 'string', enum: ['hook', 'background', 'development', 'impact', 'closing'] },
              kind: { type: 'string', enum: ['video', 'image'] },
              durationSec: { type: 'number' },
              query: { type: 'string' },
              clipQuery: { type: 'string' },
              sourceUrl: { type: 'string' },
              sourceUrls: { type: 'array', items: { type: 'string' } },
              soundbite: { type: 'boolean' },
              speaker: { type: 'string' },
              quote: { type: 'string' },
              sourceStartSec: { type: 'number' },
              stockOk: { type: 'boolean' },
              clipTag: { type: 'string', enum: ['exact', 'general', 'stock_only'] },
              entity: { type: 'string' },
              sceneClass: { type: 'string', enum: mediaQueryEngine.SCENE_CLASSES },
              role: { type: 'string', enum: mediaQueryEngine.ROLES },
              title: { type: 'string' },
              sub: { type: 'string' },
              callout: { type: 'string' },
              emphasisWords: { type: 'string' },
              compareLeft: { type: 'string' },
              compareRight: { type: 'string' },
              timelineEvents: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['date', 'label'],
                  properties: {
                    date: { type: 'string' },
                    label: { type: 'string' },
                  },
                },
              },
              steps: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['title'],
                  properties: {
                    title: { type: 'string' },
                    desc: { type: 'string' },
                  },
                },
              },
              chartData: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  variant: { type: 'string', enum: ['editorial_bar', 'ranked_bars', 'trend_line', 'delta'] },
                  title: { type: 'string' },
                  unit: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['label', 'value'],
                      properties: {
                        label: { type: 'string' },
                        value: { type: 'string' },
                      },
                    },
                  },
                  before: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['label', 'value'],
                    properties: { label: { type: 'string' }, value: { type: 'string' } },
                  },
                  after: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['label', 'value'],
                    properties: { label: { type: 'string' }, value: { type: 'string' } },
                  },
                },
              },
              mapRoute: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  origin: { type: 'string' },
                  destination: { type: 'string' },
                  stops: { type: 'array', items: { type: 'string' } },
                  label: { type: 'string' },
                },
              },
              entryDelaySec: { type: 'number' },
              layout: { type: 'string', enum: SCENE_LAYOUTS },
              zone: { type: 'string', enum: SAFE_ZONES },
              focalSide: { type: 'string', enum: ['left', 'right', 'center', 'top', 'bottom'] },
              animated: { type: 'boolean' },
              motion: { type: 'string', enum: CAMERA_MOTIONS },
              transition: { type: 'string', enum: TRANSITIONS },
              zoomIn: { type: 'boolean' },
              center: { type: 'boolean' },
            },
          },
        },
      },
    },
  },
};

function documentaryRoot(env = process.env) {
  const explicit = String(env.MUSE_DOCUMENTARY_ROOT || '').trim();
  if (explicit) return explicit;
  return path.join(__dirname, '..', 'one_minute_documentary');
}

function defaultTemplateDir(env = process.env) {
  return path.join(documentaryRoot(env), 'templates', 'remotion-project');
}

// Template contract (built by another agent): lib/documentaryTemplates.js
// exports resolveDocumentaryTemplate(job) -> { id, dir, label }. Until
// that file exists, this falls back to the default template dir — the
// adapter never fails a job for a missing template helper, and a template
// whose dir is missing on disk also falls back (with a warning) instead
// of rendering into a half-copied project.
function resolveDocumentaryTemplate(job) {
  const fallback = { id: 'default', dir: defaultTemplateDir(), label: 'default' };
  let helper;
  try {
    helper = require('../lib/documentaryTemplates');
  } catch (error) {
    if (error && error.code !== 'MODULE_NOT_FOUND') {
      log.warn(`[documentary] documentaryTemplates helper failed to load (${error.message}); using default template`);
    }
    return fallback;
  }
  if (!helper || typeof helper.resolveDocumentaryTemplate !== 'function') return fallback;
  let picked = null;
  try {
    picked = helper.resolveDocumentaryTemplate(job || {});
  } catch (error) {
    log.warn(`[documentary] resolveDocumentaryTemplate threw (${error.message}); using default template`);
    return fallback;
  }
  if (!picked || typeof picked.dir !== 'string' || !picked.dir.trim()) return fallback;
  if (!fs.existsSync(picked.dir)) {
    log.warn(`[documentary] Template "${picked.id || '?'}" dir missing (${picked.dir}); using default template`);
    return fallback;
  }
  return {
    id: String(picked.id || 'default'),
    dir: picked.dir,
    label: String(picked.label || picked.id || 'default'),
  };
}

function checkTemplateDir(templateDir) {
  const required = [
    path.join(templateDir, 'package.json'),
    path.join(templateDir, 'src', 'Composition.tsx'),
    path.join(templateDir, 'src', 'RemotionRoot.tsx'),
    path.join(templateDir, 'src', 'index.ts'),
  ];
  const missing = required.filter((file) => !fs.existsSync(file));
  return { available: missing.length === 0, templateDir, missing };
}

function documentaryRuntimeStatus(env = process.env) {
  const root = documentaryRoot(env);
  const templateDir = defaultTemplateDir(env);
  const template = checkTemplateDir(templateDir);
  const missing = [
    path.join(root, 'SKILL.md'),
    path.join(root, 'skill.yaml'),
    ...template.missing,
  ].filter((file) => !fs.existsSync(file));
  return {
    available: missing.length === 0,
    root,
    templateDir,
    missing,
  };
}

// Fleet self-diagnosis (Phase 2): yt-dlp + EJS solver versions
// must move together (Dec 27 canary: yt-dlp 2026.10.26 + ejs
// 0.8.0 silently shrank formats) and a JS runtime must exist for
// EJS. Local-only, bounded, never throws — doctor reports it.
async function ytDlpRuntimeStatus({ pythonBin, runFn = runProcess } = {}) {
  const fix = 'pip install -U "yt-dlp[default]" in vidnets/.venv (updates yt-dlp + EJS together), or install Deno >=2.3';
  const nodeOk = Boolean(process.execPath && fs.existsSync(process.execPath));
  try {
    const py = pythonBin || await resolvePython();
    const script = 'import json,yt_dlp;'
      + 'ejs=None\n'
      + 'try:\n import yt_dlp_ejs; ejs=getattr(yt_dlp_ejs,"__version__",None) or getattr(yt_dlp_ejs,"version",None)\n'
      + 'except Exception: pass\n'
      + 'print(json.dumps({"ytDlp":yt_dlp.version.__version__,"ejs":str(ejs) if ejs else None}))';
    const { stdout } = await runFn(py, ['-c', script], { timeoutMs: 15000, label: 'yt-dlp runtime status', logOutput: false });
    const parsed = JSON.parse(String(stdout || '').trim().split('\n').pop());
    const ok = Boolean(parsed.ytDlp && parsed.ejs && nodeOk);
    return {
      ok,
      ytDlp: parsed.ytDlp || null,
      ejs: parsed.ejs || null,
      jsRuntime: nodeOk ? `node ${process.versions.node}` : null,
      detail: ok
        ? `yt-dlp ${parsed.ytDlp} + EJS ${parsed.ejs} + node ${process.versions.node} (JS runtime for EJS)`
        : `CONFIG WARNING: yt-dlp ${parsed.ytDlp || 'missing'}, EJS ${parsed.ejs || 'MISSING'}, JS runtime ${nodeOk ? `node ${process.versions.node}` : 'MISSING'} — YouTube formats will shrink/403. Fix: ${fix}`,
      fix,
    };
  } catch (error) {
    return {
      ok: false, ytDlp: null, ejs: null, jsRuntime: nodeOk ? `node ${process.versions.node}` : null,
      detail: `CONFIG WARNING: yt-dlp/EJS check failed (${error.message}) — YouTube formats may shrink/403. Fix: ${fix}`,
      fix,
    };
  }
}

function buildShotsPlanMessages({ title, scriptText, voiceDurationSec, targetDurationMinutes, channel, recentSignatures }) {
  const dur = Math.max(20, Number(voiceDurationSec) || Math.round((Number(targetDurationMinutes) || 1) * 60));
  const targetMinutes = Math.max(1, Number(targetDurationMinutes) || Math.round((dur / 60) * 10) / 10);
  // NO-TEMPLATE (Nov 30 2026): pacing is seeded from the title, so shot
  // counts and durations vary per video instead of the old fixed
  // "typically 4-10s per shot" for everything.
  const pacing = resolvePacingProfile(title);
  const midShotSec = (pacing.shotSecMin + pacing.shotSecMax) / 2;
  const targetShots = Math.max(6, Math.min(240, Math.round(dur / midShotSec)));
  const minShots = Math.max(5, Math.min(180, Math.round(dur / pacing.shotSecMax)));
  const structure = String(channel?.scriptSettings?.customStructure || '').trim();
  const recentList = Array.isArray(recentSignatures) ? recentSignatures : readRecentDesignSignatures();
  const recentAvoid = recentList.slice(-3)
    .map((r) => [r.openerGrammar || r.openerLayout || '', r.styleGrammar || '', r.fontId || ''].filter(Boolean).join('/'))
    .filter(Boolean)
    .join(', ');
  // NO-TEMPLATE: the beat sequence, proportions and opening approach come
  // from the title-seeded script structure (same resolver the script
  // writer used), never the old fixed 5-beat percentage split.
  const scriptStructure = resolveScriptStructure(title);
  const structureLine = (() => {
    let cursor = 0;
    return scriptStructure.beats.map((b, i) => {
      const start = Math.round(cursor * 100);
      cursor += b.share;
      const end = Math.round(cursor * 100);
      return `${i + 1}) ${b.id} (${start}-${end}%)`;
    }).join(', ');
  })();
  // Niche anchor for this video (Dec 3): the narration names the
  // niche even when the title does not (VE023's narration is all GTA
  // VI; its title never says so). When known, the prompt names the
  // anchor explicitly; otherwise the rule stays generic.
  const planNiche = deriveNicheAnchors({ title, topicTag: '', channel: channel || {} }, scriptText);
  const sys = [
    'You are the Senior Documentary Film Editor & Motion Graphics Director (Vox / Fern / Lemmino editorial rigor).',
    `Plan a bespoke, original shot list covering the ENTIRE ${dur.toFixed(2)}s (~${targetMinutes}-minute) measured voiceover. Never repeat predictable openings, boxy lower-third bars, or generic AI templates.`,
    structure
      ? `Documentary structure: ${structure}`
      : `Documentary structure (${scriptStructure.name}): distribute shots across the beats in this order — ${structureLine} (last shot usually center=true). Opening approach: ${scriptStructure.opening}`,
    '',
    'Rules:',
    '1. CRITICAL DURATION: Sum of shot `durationSec` MUST cover the full ' +
      `${dur.toFixed(2)}s voiceover (~${targetShots} shots, at least ${minShots} shots, ` +
      `typically ${pacing.shotSecMin}-${pacing.shotSecMax}s per shot for this video's ${pacing.id} pacing — NEVER cap a multi-minute video at a 1-minute shot count).`,
    '2. ANTI-SLOP OPENING CREATIVITY (`creativeDirection.openingStyle`):',
    `   - Choose a distinct opening strategy per video from [${OPENER_GRAMMARS.join(', ')}]:`,
    '     * `cold_open_pure`: open shot 0 cleanly (`layout: "media_hold"`) so evocative footage/voiceover hooks the viewer first, revealing the title graphic cleanly on shot 1;',
    '     * `map_zoom_establish`: open immediately with a geographic vector zoom (`map_route`) if narration begins in a named city/country/route;',
    '     * `stat_shock_hook`: open with an oversized counting metric (`stat_counter`) ONLY if the opening line contains a striking real figure;',
    '     * `archival_plate_zoom`: open with a museum-matte historic plate (`framed_archival`);',
    '     * `staggered_kinetic_reveal` or `editorial_title_slate`: asymmetric kinetic/outline title in `upper_left`, `mid_left`, or `center` — NEVER start every film with the same bottom caption bar!',
    recentAvoid ? `   - STRICTLY avoid repeating recent video aesthetics: ${recentAvoid}.` : '',
    '3. RENDER ENGINE DISCIPLINE (FFmpeg Idle vs Remotion Animation/Motion-Graphics):',
    `   - CLIP SHARE + POSITIONING (Jan 2, 2027 real-footage order — production landed only ~10% video at the old rates, audience complaint supersedes) — ATTEMPT INTRO 80% / MID 70% / END 50% CLIPS (blended ~67%), REST IMAGES: of the ~${targetShots} shots, plan ~${Math.round(targetShots * 0.67)} as \`kind: "video"\` (real Commons/YouTube/stock documentary clips) and the rest as \`kind: "image"\`. Position matters: the INTRO (first 25% of shots, ~${Math.round(targetShots * 0.25)} shots) attempts 80% video (consecutive clips are GOOD here, they carry retention); the MID (next 45%) attempts 70% video; the END (last 30%) attempts 50% video. SUPPORTING/atmosphere beats ARE clip beats, not image beats: stock motion (Pexels/Pixabay scene-class B-roll) serves them honestly, so plan support beats as \`kind: "video"\` with \`stockOk: true\` at the same zone rates — do NOT plan them mostly as images mid/end. Entity beats keep the entity name first and \`stockOk\` unset (generic stock must never impersonate a named entity). Every video shot is an ATTEMPT: one that finds no clip falls back to a still, so plan the full share. Code enforces these zone quotas deterministically (soundbites excluded), so plan them honestly instead of fighting the normalizer.`,
    '   - Use `layout: "media_hold"` for ~55-65% of shots:',
    '     * For natural live B-roll clips & calm static still holds where no camera sweep is needed: set `animated: false`, `motion: "static"`, `transition: "cut" | "cross_dissolve"` (rendered fast via FFmpeg).',
    '     * For dynamic animated images (archival photos brought to life with Ken Burns / pan / parallax) or dramatic camera clips: set `animated: true` and pick dynamic motion (`ken_burns_push`, `pull_out_reveal`, `pan_left`, `pan_right`, `pan_vertical`, `diagonal_drift`, `cinematic_parallax`, `alternate_zoom`) (rendered smoothly via Remotion).',
    '4. MULTI-ZONE DOCUMENTARY PLACEMENT & SPARSE MOTION GRAPHICS (NO BOTTOM-STRIP CLUTTER):',
    `   - Deploy motion graphics ONLY when narration/data clearly earn visual clarity (~${Math.round(pacing.graphicShare * 100)}% of shots for this video's ${pacing.id} pacing, never back-to-back graphics in body).`,
    `   - NEVER cluster graphics along the bottom edge. Actively set \`zone\` across [${SAFE_ZONES.join(', ')}] — favor \`upper_left\`, \`upper_right\`, \`mid_left\`, \`mid_right\`, and \`center\`; place overlays opposite the subject's \`focalSide\`.`,
    '   - Choose the right visual grammar cleanly:',
    '     * `data_chart`: provide verified `chartData` (`variant`: `editorial_bar`|`ranked_bars`|`trend_line`|`delta`, plus `>=2` factual items or `before`/`after` values from the script). NEVER fabricate chart numbers!',
    '     * `map_route`: provide named real places (`mapRoute`: `{ origin, destination, stops, label }`) ONLY when geographic locations/routes drive that beat!',
    '     * `process_diagram`: spatial SVG connected schematic (`steps`: [{title, desc}]) placed cleanly mid-stage (NEVER bottom 3-column boxes!);',
    '     * `chronology_timeline`: mid-canvas progressive spine (`timelineEvents`: [{date, label}]) for multi-date sequences;',
    '     * `contrast_comparison`: centered split (`compareLeft` vs `compareRight`) for A-vs-B shifts;',
    '     * `stat_counter` (real `callout` figure), `word_highlight_marker` (2-4 focal `emphasisWords`), `kinetic_title`, `impact_slab`, `outline_type`, `evidence_bracket` (primary quote/record), `framed_archival`, `corner_ident`, `chapter_slate`.',
    `5. Mix \`transition\` rhythmically for this video's ${pacing.id} pacing (${pacing.cutNote}; selective \`${TRANSITIONS.filter((t) => t !== 'cut' && t !== 'cross_dissolve').join('`, `')}\`).`,
    '6. Keep `topicTag` (2-20 chars uppercase), `title` crisp (2-6 words), `sub` brief (<=10 words), and every `query` concrete and specific.',
    '7. Output valid JSON matching the schema ONLY.',
    '8. NEVER repeat a `query`: every shot gets a unique visual search query with different subject, angle, or setting words — two shots must never search the same thing.',
    '9. NICHE ANCHOR IN EVERY QUERY (strict — a shot whose query does not name the niche returns generic stock, not this video\'s media, and is rejected downstream): every `query` MUST name this video\'s game/topic explicitly as its first words'
      + (planNiche ? ` — the niche anchor for this video is "${planNiche.label}" (setting/character words such as ${planNiche.extraAnchors.slice(0, 4).join(', ') || 'its own names'} count too)` : ' (e.g. "GTA VI", "Leonida", "Lucia", "Jason" for a GTA VI video)')
      + ' — plus viewpoint + entity words from the narration. NEVER write a scene-only query ("empty street at night", "bank teller glancing up"): a query with no niche anchor is useless.',
    '10. EVERY SHOT CARRIES A SHORT CLIP QUERY (`clipQuery`) — MAXIMIZE COMMONS + YOUTUBE CLIPS (Dec 29 order): every shot (video AND image — code promotes image shots to clip attempts, intro first) MUST include `clipQuery`: a 2-4 word subject-only noun phrase a Wikimedia Commons video search can match literally (e.g. "Hindenburg disaster", "steam locomotive", "honey badger", "rotary snowplow"). NOT the long archival-photo sentence in `query` — Commons search ANDs terms and long sentences return nothing. Name the subject, not the viewpoint: no "close detail study", no dates unless the date is the subject. NOUN-FIRST, never adjective-first: "shelf display" not "premium shelf", "studio microphone" not "empty studio", "procession crowd" not "royal procession" — Commons returns junk for adjective head words. WISE COMMONS USE: Commons holds little exact-entity footage for most subjects, so for supporting/atmosphere beats write the SUBJECT CLASS a generic Commons clip can honestly show (`clipQuery: "savanna wildlife"`, `"snowplow train"`, `"ocean storm waves"`, `stockOk: true`) — generic Commons clips are explicitly allowed when the scene class matches. For entity/evidence beats keep the entity name first and `stockOk` unset — a generic clip must never impersonate a named entity, person, or event. Vary clipQuery across shots (subject + action/setting word) instead of repeating one phrase — repeated queries return the same one file. Do NOT invent YouTube URLs: `sourceUrl` only when you genuinely know an official trailer / Creative Commons / free-stock direct watch URL for this exact subject — otherwise omit it entirely; a separate FOOTAGE POOL research stage finds real URLs per subject cluster, and a fabricated ID wastes the rung. Never a search/channel/playlist/Shorts URL.',
    '11. SOUNDBITES — PAUSE THE NARRATION FOR THE PERSON\'S OWN VOICE: when the narration centers on a named person with a known public speech/interview moment (a president, athlete, founder, witness), plan 1 soundbite per ~3 minutes (max 3, never shot 0 or the closing shot) where the voiceover pauses and the viewer hears 3-5 seconds of that person speaking. Mark it `soundbite: true`, `kind: "video"`, `durationSec` 3-5, `speaker` = the person, `quote` = the short words/topic of the moment (only if known — never invent a quote), `query` = "<speaker> <event> speech", `sourceUrl` = a direct official/news/Creative Commons speech video, and `sourceStartSec` = the verified second where the line starts (omit if not verified). ONLY where the script is relevant to it: the narration sentence before it must be a complete lead-in that introduces the person or the claim and ends cleanly, and the sentence after must resume as a complete sentence — the voiceover NEVER pauses mid-sentence for a clip, and a soundbite is never decoration where the script does not call for the person\'s own voice. No soundbite when no real speech moment exists — never force one, never use a reaction/commentary channel.',
    '12. GENERAL STOCK SUPPORT (`stockOk`): mark `stockOk: true` on supporting/atmosphere shots where general Pexels/Pixabay stock MOTION would serve (city, crowd, office, weather, hands, machinery) and plan them as `kind: "video"` clip beats at the zone rates — support beats are clip beats, not still beats. Entity shots stay specific and `stockOk` unset.',
    '13. MEDIA HINTS (every shot): `entity` = the named person/place/event/species the shot is about, copied from the narration/title (never invented; empty for pure atmosphere), `sceneClass` = the scene nature (person_speech, person_performance, person_event, person_portrait, city_place, historical_event, wildlife, nature_landscape, engineering_machine, product_brand, crime_evidence, sport_action, tech_product, crowd_event, generic_support, abstract_concept), `role` = anchor (named entity is the subject) / evidence (specific place/object/document the claim rests on) / support (honest generic scene class serves — mark these stockOk too). A smart query stage turns these hints into title-style search queries per scene, so mark them honestly. ALSO tag every shot `clipTag`: exact (named entity/person/event must be shown), general (honest scene-class footage of a NAMED subject/place/species serves — real footage tried before stock), or stock_only (pure atmosphere/support with NO named entity — birds circling, rain clouds, cracked earth, unnamed city lights, crowd/office/weather B-roll — stock motion is the intended PRIMARY source, tried first; mark these stockOk true and entity empty). RULE: role support + entity empty = stock_only, NOT general — a film with atmosphere beats and zero stock_only tags is mis-tagged. Target REAL-clip share is 60-70% of shots and seconds — plan video accordingly. clipQuery is 2-4 concrete visual nouns only: no still words (photo/image/poster), no narration glue, no -keyword operators, and NEVER the main-person name on general/stock_only shots.',
  ].filter(Boolean).join('\n');

  const refs = Array.isArray(channel?.scriptReferences)
    ? channel.scriptReferences.map((r) => r.title || r.url).filter(Boolean).slice(0, 3).join('; ')
    : '';
  const tone = String(channel?.scriptSettings?.tone || '').trim();

  return [
    { role: 'system', content: sys },
    {
      role: 'user',
      content: [
        `TITLE: ${title}`,
        `CHANNEL: ${channel?.name || 'Documentary'} (${channel?.niche || 'General'})`,
        tone ? `TONE: ${tone}` : '',
        refs ? `REFERENCES: ${refs}` : '',
        `TARGET_MINUTES: ${targetMinutes}`,
        `MEASURED_VOICEOVER_SECONDS: ${dur.toFixed(2)}`,
        '',
        'NARRATION:',
        scriptText,
      ].filter(Boolean).join('\n'),
    },
  ];
}

// NO-TEMPLATE (Nov 30 2026): the old fallback was a fixed five-shot
// template — 'THE STORY' / 'ORIGINS' / 'THE TURNING POINT' / 'THE IMPACT' /
// 'THE LEGACY' — identical on-screen text for every video whose planner
// failed. The fallback now derives its titles, subs and queries from the
// job's own title and follows that video's title-seeded script structure,
// so even a planner failure never ships the same generic video twice.
function fallbackShotsForTitle(title, totalFrames) {
  const words = String(title || 'Documentary').trim().split(/\s+/).filter(Boolean);
  const head = words.slice(0, 3).join(' ') || 'Documentary';
  const headLower = head.toLowerCase();
  const upper = (s) => String(s || head).trim().toUpperCase().slice(0, 64);
  const slice = (from, count) => words.slice(from, from + count).join(' ') || head;
  const titleSlices = [
    words.join(' '),
    slice(0, 3),
    slice(1, 3),
    slice(-3, 3),
    slice(-2, 2),
  ];
  const seen = new Set();
  const titles = titleSlices.map((t) => {
    let candidate = upper(t);
    if (seen.has(candidate)) candidate = upper(`${head} ${words[0] || ''}`.trim());
    seen.add(candidate);
    return candidate;
  });
  const subs = [
    `The story of ${headLower}.`,
    `Inside ${headLower}.`,
    `${headLower}, up close.`,
    `After ${headLower}.`,
    `${headLower} — what remains.`,
  ];
  const queries = [
    `${headLower} documentary footage`,
    `${headLower} archive photograph`,
    `${headLower} action footage`,
    `${headLower} modern scene`,
    `${headLower} closing scene`,
  ];
  const kinds = ['image', 'image', 'video', 'video', 'image'];
  const structure = resolveScriptStructure(title);
  const per = totalFrames / (FPS * 5);
  return structure.beats.map((beat, i) => ({
    beat: beat.id,
    kind: kinds[i],
    durationSec: per,
    query: queries[i],
    title: titles[i],
    sub: subs[i],
    zoomIn: i % 2 === 0,
    center: i === structure.beats.length - 1,
  }));
}

// Short clip-search phrase (Dec 28 clip-yield fix): Commons video
// search is literal — the planner's long archival-photo sentence
// ("Hindenburg Lakehurst 1937 silver airship descending through low
// cloud over wet field wide archival view") returns 0 videos, while
// "Hindenburg" returns the disaster newsreels. The planner now emits
// `clipQuery` (2-4 subject words); when it does not (old plans,
// promoted shots, fallback), derive one deterministically from the
// query: proper nouns first, then long subject words, viewpoint /
// photographic-process words stripped. Pure; exported for tests.
const CLIP_QUERY_DROP_WORDS = new Set([
  'archival', 'archive', 'photograph', 'photographs', 'photo', 'photos',
  'footage', 'video', 'film', 'view', 'viewpoint', 'wide', 'close',
  'detail', 'study', 'establishing', 'elevated', 'aerial', 'panorama',
  'silhouette', 'interior', 'exterior', 'portrait', 'illustration',
  'period', 'press', 'museum', 'display', 'scene', 'shot', 'angle',
  'fading', 'light', 'cloud', 'wet', 'field', 'crowd', 'looking',
  'taking', 'positions', 'around', 'through', 'over', 'under', 'with',
  'from', 'into', 'after', 'before', 'during', 'their', 'there',
  'documentary', 'newsreel', 'historical', 'history', 'vintage',
  // Viewpoint/action filler (Dec 29 replay junk queries:
  // "tracking", "telephoto", "entrance", "honey sniffing" were
  // sent to Commons — never subject words).
  'tracking', 'telephoto', 'entrance', 'sniffing', 'digging',
  'walking', 'running', 'resting', 'facing', 'tearing', 'raised',
  'arched', 'snarling', 'spotted', 'thick', 'silver', 'mantle',
  'profile', 'ground', 'level', 'over', 'shoulder', 'closeup',
  'muzzle', 'silhouette', 'backlit', 'aerial', 'establishing',
]);
function clipSubjectTokens(text) {
  return String(text || '').normalize('NFKD').replace(/\p{M}/gu, '')
    .split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3);
}
function deriveClipQuery(shot) {
  const given = String(shot?.clipQuery || '').trim().replace(/\s+/g, ' ');
  if (given) return given.split(' ').slice(0, 5).join(' ');
  const words = clipSubjectTokens(shot?.query || '');
  const scored = words
    .filter((w) => !CLIP_QUERY_DROP_WORDS.has(w.toLowerCase()) && !/^\d+$/.test(w))
    .map((w, i) => ({
      w,
      score: (/^[A-Z]/.test(w) ? 4 : 0) + Math.min(3, Math.floor(w.length / 4)) - i * 0.1,
    }))
    .sort((a, b) => b.score - a.score);
  const picked = [];
  for (const { w } of scored) {
    if (picked.some((p) => p.toLowerCase() === w.toLowerCase())) continue;
    picked.push(w);
    if (picked.length >= 3) break;
  }
  // Keep the planner's word order for the picked subject words.
  const order = new Map(words.map((w, i) => [w.toLowerCase(), i]));
  picked.sort((a, b) => (order.get(a.toLowerCase()) ?? 0) - (order.get(b.toLowerCase()) ?? 0));
  return picked.join(' ') || simplifyQueryFallback(shot?.query);
}
function simplifyQueryFallback(query) {
  return String(query || '').trim().split(/\s+/).slice(0, 3).join(' ');
}

function normalizeShots(rawShots, totalFrames, opts = {}) {
  const total = Math.max(300, Math.round(Number(totalFrames) || 1800));
  const list = Array.isArray(rawShots) && rawShots.length
    ? rawShots
    : fallbackShotsForTitle(opts.title || 'Documentary', total);
  // Niche anchor (Dec 3): every shot query must name the niche —
  // the plan's own queries are the signal when the title does not
  // name it (VE023's title never says "GTA", its queries do).
  // anchorQuery is idempotent, so already-anchored queries pass
  // through unchanged; un-niche-tagged jobs keep their queries.
  const niche = deriveNicheAnchors(
    { title: opts.title, topicTag: opts.topicTag, channel: opts.channel },
    list.map((s) => s.query),
  );

  // Soundbites (Dec 11 order): a 3-5s speech moment INSERTED into the
  // timeline — the voiceover pauses for it, so its frames are extra
  // on top of the voiceover frames, never carved out of narration
  // coverage. Capped at 1 per ~3 minutes (max 3), never the opening
  // or closing shot; extras are demoted to ordinary video shots.
  const maxSoundbites = Math.max(1, Math.min(3, Math.round((total / FPS) / 180)));
  let soundbitesTaken = 0;
  const isSoundbite = list.map((shot, index) => {
    const wants = Boolean(shot.soundbite) && shot.kind === 'video'
      && index > 0 && index < list.length - 1 && soundbitesTaken < maxSoundbites;
    if (wants) soundbitesTaken += 1;
    return wants;
  });
  const weights = list.map((s, i) => (isSoundbite[i] ? 0 : Math.max(2, Number(s.durationSec) || 6)));
  const weightSum = weights.reduce((acc, w) => acc + w, 0) || 1;
  const regularTotal = list.filter((_, i) => !isSoundbite[i]).length;
  let cursor = 0;
  let regularCursor = 0;
  let regularSeen = 0;
  // The planner sometimes repeats one query across shots; identical queries
  // resolve to the identical clip, so force later duplicates apart by folding
  // the shot's own title words into the query. Fetch-level ID exclusion below
  // is the hard guarantee — this keeps the search terms honest too.
  const seenQueries = new Set();
  const normalized = list.map((shot, index) => {
    let dur;
    if (isSoundbite[index]) {
      dur = Math.round(Math.max(3, Math.min(5, Number(shot.durationSec) || 4)) * FPS);
    } else {
      regularSeen += 1;
      const isLastRegular = regularSeen === regularTotal;
      const rawFrames = Math.max(60, Math.round((weights[index] / weightSum) * total));
      dur = isLastRegular
        ? Math.max(60, total - regularCursor)
        : Math.min(rawFrames, Math.max(60, total - regularCursor - (regularTotal - regularSeen) * 60));
      regularCursor += dur;
    }
    const from = cursor;
    cursor += dur;
    let query = String(shot.query || '').trim() || 'documentary archive';
    query = anchorQuery(query, niche);
    const queryKey = query.toLowerCase().replace(/\s+/g, ' ');
    if (seenQueries.has(queryKey)) {
      // Strip niche-anchor words from the discriminator, capped:
      // appending the whole title bloated duplicates with a repeated
      // anchor ("GTA VI vice city gta vi neon"). Subject words stay —
      // they are what differentiates the search.
      const anchorWords = new Set(String(niche?.label || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
      const discriminator = String(shot.title || '').trim().toLowerCase()
        .split(/[^a-z0-9]+/).filter((w) => w && !anchorWords.has(w)).slice(0, 4).join(' ');
      if (discriminator) query = `${query} ${discriminator}`;
    }
    seenQueries.add(queryKey);
    return {
      index,
      beat: ['hook', 'background', 'development', 'impact', 'closing'].includes(shot.beat) ? shot.beat : 'development',
      kind: shot.kind === 'video' ? 'video' : 'image',
      from,
      dur,
      query,
      clipQuery: deriveClipQuery({ ...shot, query }),
      sourceUrl: String(shot.sourceUrl || '').trim(),
      sourceUrls: [...new Set((Array.isArray(shot.sourceUrls) ? shot.sourceUrls : [])
        .map((u) => String(u || '').trim()).filter(Boolean))].slice(0, 8),
      soundbite: isSoundbite[index],
      speaker: String(shot.speaker || '').trim().slice(0, 80),
      quote: String(shot.quote || '').trim().slice(0, 160),
      sourceStartSec: Number.isFinite(Number(shot.sourceStartSec)) && Number(shot.sourceStartSec) > 0
        ? Number(shot.sourceStartSec) : 0,
      stockOk: Boolean(shot.stockOk),
      clipTag: mediaSpeed.CLIP_TAGS.includes(shot.clipTag) ? shot.clipTag : '',
      entity: String(shot.entity || '').trim().slice(0, 60),
      sceneClass: mediaQueryEngine.SCENE_CLASSES.includes(shot.sceneClass) ? shot.sceneClass : '',
      role: mediaQueryEngine.ROLES.includes(shot.role) ? shot.role : '',
      title: String(shot.title || 'DOCUMENTARY').trim().slice(0, 80),
      sub: String(shot.sub || '').trim().slice(0, 140),
      callout: String(shot.callout || '').trim().slice(0, 24),
      emphasisWords: String(shot.emphasisWords || shot.emphasis || '').trim().slice(0, 48),
      compareLeft: String(shot.compareLeft || '').trim().slice(0, 32),
      compareRight: String(shot.compareRight || '').trim().slice(0, 32),
      timelineEvents: Array.isArray(shot.timelineEvents) ? shot.timelineEvents.slice(0, 4) : [],
      steps: Array.isArray(shot.steps) ? shot.steps.slice(0, 3) : [],
      chartData: shot.chartData && typeof shot.chartData === 'object' ? shot.chartData : null,
      mapRoute: shot.mapRoute && typeof shot.mapRoute === 'object' ? shot.mapRoute : null,
      entryDelaySec: Number.isFinite(Number(shot.entryDelaySec)) ? Math.max(0, Math.min(1.5, Number(shot.entryDelaySec))) : 0,
      layout: normalizeLayoutName(shot.layout),
      zone: SAFE_ZONES.includes(shot.zone) ? shot.zone : '',
      focalSide: ['left', 'right', 'center', 'top', 'bottom'].includes(shot.focalSide) ? shot.focalSide : '',
      animated: typeof shot.animated === 'boolean' ? shot.animated : undefined,
      motion: CAMERA_MOTIONS.includes(shot.motion) ? shot.motion : '',
      transition: TRANSITIONS.includes(shot.transition) ? shot.transition : '',
      zoomIn: shot.zoomIn !== false,
      center: Boolean(shot.center),
    };
  });

  // Clip share + positioning (Jan 2, 2027 real-footage order,
  // supersedes Dec 31 80/40/20): ATTEMPT intro (first 25% of
  // shots) 80%, mid (next 45%) 70%, end (last 30%) 50% — blended
  // ~67%. Evidence: Dec 28-31 production landed 126/1262 = 10%
  // video; the old ~44% blended attempt ceiling made a
  // majority-image film structural. Zone quotas are enforced
  // deterministically; inside a zone promotion is role-PARITY
  // (support beats are stock-motion clip beats, not last in
  // line), evenly spaced so attempts still alternate with the
  // zone's stills. Demotion is end-of-zone first regardless of
  // role (never support-first), never a soundbite. Soundbites
  // are always attempted and EXCLUDED from the quota denominator.
  // Small plans (<10 shots) ceil so shorts stay clip-led.
  // Kill-switch: VIDZEO_CLIP_SHARE=off (kinds untouched; zone/role
  // still assigned for telemetry). Emergency rate override:
  // VIDZEO_CLIP_ZONE_RATES="80,40,20" restores the old rates.
  const clipZoneOf = (i) => mediaSpeed.clipZoneOf(i, normalized.length);
  normalized.forEach((s, i) => {
    s.clipZone = clipZoneOf(i);
    s.clipRole = mediaSpeed.deriveShotRole(s);
    s.clipTag = mediaSpeed.deriveClipTag(s);
    // stock_only = stock is the intended primary source: force
    // stockOk so every downstream eligibility check agrees.
    if (s.clipTag === 'stock_only') s.stockOk = true;
  });
  if (process.env.VIDZEO_CLIP_SHARE !== 'off' && normalized.length >= 4) {
    const n = normalized.length;
    const rates = mediaSpeed.clipZoneRates(process.env);
    const zones = mediaSpeed.clipZoneRanges(n).map((z) => {
      const idx = [];
      for (let i = z.from; i < z.to; i += 1) idx.push(i);
      const quotaIdx = idx.filter((i) => !normalized[i].soundbite);
      return {
        ...z, idx, quotaIdx,
        target: mediaSpeed.clipZoneTarget(z.name, quotaIdx.length, n, rates),
      };
    });
    // Evenly-spaced picks inside a zone, role-parity bonus
    // (Jan 2 audit: support not promoted last), media_hold +1.
    const pickEvenly = (candidates, need, from, to) => {
      const chosen = new Set();
      if (need <= 0 || !candidates.length) return chosen;
      const span = Math.max(1, to - from);
      for (let k = 1; k <= Math.min(need, candidates.length); k += 1) {
        const ideal = from + Math.round((span * k) / (Math.min(need, candidates.length) + 1)) - 1;
        let best = null;
        for (const i of candidates) {
          if (chosen.has(i)) continue;
          const s = normalized[i];
          const bonus = (mediaSpeed.ROLE_BONUS[s.clipRole] || 0)
            + (s.layout === 'media_hold' || !s.layout ? 1 : 0);
          const score = Math.abs(i - ideal) - bonus;
          if (!best || score < best.score) best = { i, score };
        }
        if (best) chosen.add(best.i);
      }
      return chosen;
    };
    for (const zone of zones) {
      const videoIdx = zone.quotaIdx.filter((i) => normalized[i].kind === 'video');
      if (videoIdx.length < zone.target) {
        const candidates = zone.quotaIdx.filter((i) => normalized[i].kind !== 'video');
        for (const i of pickEvenly(candidates, zone.target - videoIdx.length, zone.from, zone.to)) {
          normalized[i].kind = 'video';
          normalized[i].clipPromoted = true;
        }
      } else if (videoIdx.length > zone.target) {
        // Demote end-of-zone first regardless of role (Jan 2
        // audit: never support-first — that stripped exactly the
        // beats stock motion lands cheapest). Never a soundbite
        // (excluded from quotaIdx already).
        const demotable = [...videoIdx].sort((a, b) => b - a);
        let excess = videoIdx.length - zone.target;
        for (const i of demotable) {
          if (excess <= 0) break;
          normalized[i].kind = 'image';
          normalized[i].clipDemoted = true;
          excess -= 1;
        }
      }
    }
    // Jan 2 evening spec: general/stock_only beats are ALWAYS
    // clip attempts (stock/archive/pool land them cheapest) —
    // the 60-70% real-clip target cannot be served by attempting
    // only the zone quota of a support-heavy film. Exact beats
    // keep the zone quota. Soundbites already always attempted.
    for (const s of normalized) {
      if (!s.soundbite && s.kind !== 'video'
        && (s.clipTag === 'general' || s.clipTag === 'stock_only')) {
        s.kind = 'video';
        s.clipPromoted = true;
      }
    }
  }
  return normalized;
}

// After media resolution, settle the soundbite timeline: a soundbite
// that landed as a video WITH audio keeps its inserted frames (the
// voiceover pauses there); one that fell back to a still/muted clip
// is dropped outright, so no silent gap is left in the film. Pure;
// returns the shots with
// final from/dur, the timeline length, and the landed soundbites
// with their voiceover insertion points.
function finalizeSoundbiteTimeline(shots, voiceFrames) {
  const list = (Array.isArray(shots) ? shots : []).map((s) => ({ ...s }));
  const landed = (s) => Boolean(s.soundbite) && s.assetType === 'video' && s.hasAudio && !s.reused;
  for (let i = 0; i < list.length; i += 1) {
    if (!list[i].soundbite || landed(list[i])) continue;
    // Failed soundbite: drop it outright. The narration shots
    // already cover the full voiceover, so the film simply plays
    // without the pause — no silent gap, no stretched shot.
    list[i].dur = 0;
    list[i].soundbiteCollapsed = true;
  }
  const kept = list.filter((s) => s.dur > 0);
  let cursor = 0;
  let voiceCursor = 0;
  const soundbites = [];
  for (const shot of kept) {
    shot.from = cursor;
    if (landed(shot)) {
      soundbites.push({
        shotIndex: shot.index,
        speaker: shot.speaker || '',
        quote: shot.quote || '',
        source: shot.source || '',
        assetPath: shot.assetPath,
        voiceAtSec: voiceCursor / FPS,
        timelineAtSec: cursor / FPS,
        durationSec: shot.dur / FPS,
      });
    } else {
      voiceCursor += shot.dur;
    }
    cursor += shot.dur;
  }
  return { shots: kept, totalFrames: Math.max(cursor, Math.round(Number(voiceFrames) || 0)), soundbites };
}

// Build the final audio track: voiceover segments with each landed
// soundbite's own audio spliced in at its insertion point (short
// fades, loudness-matched), so narration pauses and the person is
// heard. Returns the mixed file path, or null when there is nothing
// to splice. The render sections stay muted; this track is muxed at
// the join, exactly where the plain voiceover used to go.
async function buildSoundbiteAudioTrack({ voicePath, voiceDurationSec, soundbites, projectDir, signal } = {}) {
  const bites = (Array.isArray(soundbites) ? soundbites : [])
    .filter((b) => b && b.assetPath && Number(b.durationSec) > 0)
    .sort((a, b) => a.voiceAtSec - b.voiceAtSec);
  if (!bites.length) return null;
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return null;
  const outPath = path.join(projectDir, 'public', 'audio', 'final-audio.m4a');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const inputs = ['-i', voicePath];
  for (const bite of bites) inputs.push('-i', path.join(projectDir, 'public', bite.assetPath));
  const voiceDur = Math.max(1, Number(voiceDurationSec) || 0);
  const filters = [];
  const labels = [];
  let seg = 0;
  let voiceFrom = 0;
  const voiceSegment = (from, to) => {
    if (to - from < 0.05) return;
    filters.push(`[0:a]atrim=start=${from.toFixed(3)}:end=${to.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[v${seg}]`);
    labels.push(`[v${seg}]`);
    seg += 1;
  };
  bites.forEach((bite, i) => {
    const at = Math.max(0, Math.min(voiceDur, Number(bite.voiceAtSec) || 0));
    voiceSegment(voiceFrom, at);
    voiceFrom = at;
    const dur = Number(bite.durationSec);
    const fadeOutAt = Math.max(0, dur - 0.12);
    filters.push(`[${i + 1}:a]atrim=start=0:end=${dur.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=0.08,afade=t=out:st=${fadeOutAt.toFixed(3)}:d=0.12[b${i}]`);
    labels.push(`[b${i}]`);
  });
  voiceSegment(voiceFrom, voiceDur);
  filters.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11[out]`);
  await runProcess(ffmpegBin, [
    '-y', ...inputs,
    '-filter_complex', filters.join(';'),
    '-map', '[out]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    outPath,
  ], { timeoutMs: 10 * 60 * 1000, signal, label: 'ffmpeg soundbite audio mix' });
  const info = await ffmpeg.probeVideo(outPath);
  if (!info.hasAudio || info.duration < voiceDur) {
    throw new Error(`soundbite audio mix failed verification (duration=${info.duration || 0}s, voiceover=${voiceDur}s)`);
  }
  return outPath;
}


// Single-owner loudness (Dec 29 directed system): narration is
// normalized to -16 LUFS once, in place, marker-guarded so resume
// never double-normalizes. Soundbite mix loudnorms its concat too.
// SFX cues (zip catalog) mix in later via applySfxMix, same owner.
async function normalizeVoiceoverLoudness(voicePath, signal) {
  const marker = `${voicePath}.loudnorm.json`;
  try {
    const stat = fs.statSync(voicePath);
    try {
      const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
      if (saved.size === stat.size) return false;
    } catch { /* normalize below */ }
    const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
    if (!ffmpegBin) return false;
    const tmp = `${voicePath}.loudnorm.mp3`;
    // Two-pass measured loudnorm: single-pass dynamic lands ~1.4 LU
    // off target; measured linear mode hits -16 LUFS closely.
    let filter = 'loudnorm=I=-16:TP=-1.5:LRA=11';
    try {
      const { execFile } = require('node:child_process');
      const measured = await new Promise((resolve) => {
        execFile(ffmpegBin, ['-i', voicePath, '-vn', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'],
          { timeout: 5 * 60 * 1000 }, (err, stdout, stderr) => {
            const m = String(stderr || '').match(/\{[^{}]*"input_i"[^{}]*\}/);
            resolve(m ? JSON.parse(m[0]) : null);
          });
      });
      if (measured?.input_i) {
        filter = `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`;
      }
    } catch { /* single-pass fallback */ }
    await runProcess(ffmpegBin, [
      '-y', '-i', voicePath,
      '-af', filter,
      '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', '192k', tmp,
    ], { timeoutMs: 10 * 60 * 1000, signal, label: 'ffmpeg voiceover loudnorm -16 LUFS' });
    fs.renameSync(tmp, voicePath);
    const after = fs.statSync(voicePath);
    fs.writeFileSync(marker, JSON.stringify({ size: after.size, targetLufs: -16, at: new Date().toISOString() }));
    return true;
  } catch (error) {
    log.warn(`[documentary] voiceover loudnorm failed (${String(error?.message || error).slice(0, 160)}); continuing with original voice level`);
    return false;
  }
}

// Single-owner SFX mix (Dec 29 zip): canonical cleared cues mixed
// once into the narration track, volume-capped, then loudnormed to
// -16 LUFS. Marker-guarded by cue hash so resume never double-mixes.
async function applySfxMix(audioPath, cues, signal) {
  if (!audioPath || !Array.isArray(cues) || !cues.length) return 0;
  const marker = `${audioPath}.sfx.json`;
  const hash = crypto.createHash('sha256').update(JSON.stringify(cues.map((c) => [c.sfxId, c.atSec, c.transientOffsetSec || 0, c.volume]))).digest('hex');
  try {
    const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (saved.hash === hash) return cues.length;
  } catch { /* mix below */ }
  try {
    const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
    if (!ffmpegBin) return 0;
    const tmp = `${audioPath}.sfxmix.mp3`;
    const args = ['-y', '-i', audioPath];
    for (const cue of cues) args.push('-i', cue.file);
    const filters = ['[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[voice]'];
    const labels = ['[voice]'];
    cues.forEach((cue, i) => {
      const onsetOffset = Math.max(0, Number(cue.transientOffsetSec) || 0);
      const startSec = cue.atSec - onsetOffset;
      const trimPart = startSec < 0 ? `atrim=start=${(-startSec).toFixed(4)},asetpts=PTS-STARTPTS,` : '';
      const delayMs = startSec > 0 ? Math.round(startSec * 1000) : 0;
      const delayPart = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : '';
      filters.push(`[${i + 1}:a]${trimPart}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${cue.volume}${delayPart}[sfx${i}]`);
      labels.push(`[sfx${i}]`);
    });
    filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[out]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', '192k', tmp);
    await runProcess(ffmpegBin, args, { timeoutMs: 10 * 60 * 1000, signal, label: 'ffmpeg sfx single-owner mix -16 LUFS' });
    fs.renameSync(tmp, audioPath);
    fs.writeFileSync(marker, JSON.stringify({ hash, cues: cues.map((c) => c.sfxId), at: new Date().toISOString() }));
    return cues.length;
  } catch (error) {
    log.warn(`[documentary] sfx mix failed (${String(error?.message || error).slice(0, 160)}); continuing narration-only`);
    return 0;
  }
}

// NOTE: the generated Shot template deliberately puts NO `loop` prop on
// <OffthreadVideo>. In Remotion 4.0.547 the loop prop leaks through
// OffthreadVideoForRendering into an internal <Img>, which renders a looping
// <Sequence> with no durationInFrames, so the render dies at frame 0.
// (Do NOT put this note as a {/* */} comment inside the generated JSX: a
// comment next to the video element makes two adjacent children and breaks
// the bundle with `Expected ")" but found "src"` — proven live 2026-11-27.)
// Clips are trimmed to roughly the shot length, so a clip that ends a few
// frames early simply holds its last frame.
function generateCompositionTsx(options = {}) {
  return generateEditorialCompositionTsx(options);
}

function generateRemotionRootTsx(durationInFrames, { width = WIDTH, height = HEIGHT } = {}) {
  const frames = Math.max(300, Math.round(Number(durationInFrames) || 1800));
  const outW = Number(width) || WIDTH;
  const outH = Number(height) || HEIGHT;
  return `import React from "react";
import { Composition } from "remotion";
import { Documentary } from "./Composition";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="Documentary"
      component={Documentary}
      durationInFrames={${frames}}
      fps={${FPS}}
      width={${outW}}
      height={${outH}}
    />
  );
};
`;
}

function isValidImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}

function selectTtsEngine({ explicitVoice, hatchTtsAvailable } = {}) {
  // Muse TTS (Hatch) is PRIMARY; Edge is only the fallback when the Hatch
  // binary is missing. An explicit voice name must NOT force Edge — the
  // default documentary voice is an Edge-style name, and routing on it
  // silently switched every documentary narration to Edge.
  void explicitVoice;
  return hatchTtsAvailable ? 'hatch' : 'edge';
}

// Voiceover is synthesized in bounded chunks: one long TTS call can hang
// silently (VE017, Nov 29 2026: a 1372-word call sat 6+ min with zero
// output while the service answered fresh probes in seconds). Each chunk
// gets its own wall timeout and retries, then Edge TTS for that chunk, so
// a stuck call can never stall the job. Finished chunks are kept on disk
// keyed by a hash of their text, so a daemon retry resumes from the next
// unfinished chunk instead of re-synthesizing everything.
const VO_CHUNK_MAX_CHARS = 900;
const VO_CHUNK_HATCH_TIMEOUT_MS = 120 * 1000;
const VO_CHUNK_EDGE_TIMEOUT_MS = 180 * 1000;
const VO_CHUNK_ATTEMPTS = 2;

function splitVoiceoverChunks(text) {
  const clean = String(text || '').trim().replace(/\s+/g, ' ');
  if (!clean) return [];
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [clean];
  const chunks = [];
  let cur = '';
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (cur && (cur.length + piece.length + 1) > VO_CHUNK_MAX_CHARS) {
      chunks.push(cur);
      cur = piece;
    } else {
      cur = cur ? `${cur} ${piece}` : piece;
    }
  }
  if (cur) chunks.push(cur);
  // A single over-long sentence still has to fit: hard-split it.
  const out = [];
  for (const chunk of chunks) {
    if (chunk.length <= VO_CHUNK_MAX_CHARS) { out.push(chunk); continue; }
    for (let i = 0; i < chunk.length; i += VO_CHUNK_MAX_CHARS) out.push(chunk.slice(i, i + VO_CHUNK_MAX_CHARS));
  }
  return out;
}

async function synthesizeVoiceoverChunk({ text, outputPath, voice, signal, pythonBin, hatchTts }) {
  // Hatch first (primary), then Edge for this chunk only — never a hang.
  const engines = hatchTts ? ['hatch', 'edge'] : ['edge'];
  let lastError = null;
  for (const engine of engines) {
    const timeoutMs = engine === 'hatch' ? VO_CHUNK_HATCH_TIMEOUT_MS : VO_CHUNK_EDGE_TIMEOUT_MS;
    for (let attempt = 1; attempt <= VO_CHUNK_ATTEMPTS; attempt++) {
      try {
        const py = pythonBin || await resolvePython();
        const textFile = `${outputPath}.txt`;
        fs.writeFileSync(textFile, text, 'utf8');
        try {
          if (engine === 'hatch') {
            await runProcess(py, ['-c', `
import subprocess, sys
text = open(sys.argv[1], encoding="utf-8").read()
proc = subprocess.run([sys.argv[2], "speak", "--output", sys.argv[3], "--text-stdin"], input=text, text=True)
sys.exit(proc.returncode)
`, textFile, hatchTts, outputPath], { timeoutMs, signal, label: `Hatch TTS chunk (${attempt}/${VO_CHUNK_ATTEMPTS})` });
          } else {
            const edgeVoice = String(voice || '').trim() || 'en-US-ChristopherNeural';
            await runProcess(py, ['-m', 'edge_tts', '--voice', edgeVoice, '--file', textFile, '--write-media', outputPath], {
              timeoutMs, signal, label: `Edge TTS chunk (${attempt}/${VO_CHUNK_ATTEMPTS})`,
            });
          }
        } finally {
          try { fs.rmSync(textFile, { force: true }); } catch { /* ignore */ }
        }
        const info = await ffmpeg.probeVideo(outputPath);
        if (info.duration && info.duration > 0) return info.duration;
        throw new Error(`voiceover chunk produced no audio (${info.duration || 0}s)`);
      } catch (error) {
        lastError = error;
        log.warn(`[documentary] voiceover chunk ${engine} attempt ${attempt}/${VO_CHUNK_ATTEMPTS} failed: ${String((error && error.message) || error).slice(0, 240)}`);
        try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
      }
    }
  }
  throw new Error(`voiceover chunk failed on every engine: ${String((lastError && lastError.message) || lastError).slice(0, 300)}`);
}

async function synthesizeVoiceover(scriptText, outputPath, { voice, signal, pythonBin } = {}) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const hatchTts = String(process.env.MUSE_HATCH_TTS_BIN || '/opt/hatch/bin/tts').trim();
  const hasHatch = Boolean(hatchTts) && fs.existsSync(hatchTts);
  const chunks = splitVoiceoverChunks(scriptText);
  if (!chunks.length) throw new Error('Voiceover script is empty');
  const chunkDir = `${outputPath}.chunks`;
  fs.mkdirSync(chunkDir, { recursive: true });
  const chunkPaths = [];
  for (let i = 0; i < chunks.length; i++) {
    const hash = crypto.createHash('sha1').update(chunks[i]).digest('hex').slice(0, 10);
    const chunkPath = path.join(chunkDir, `chunk-${String(i).padStart(3, '0')}-${hash}.mp3`);
    chunkPaths.push(chunkPath);
    let ok = false;
    if (fs.existsSync(chunkPath)) {
      try {
        const info = await ffmpeg.probeVideo(chunkPath);
        ok = Boolean(info.duration && info.duration > 0);
      } catch { ok = false; }
    }
    if (ok) {
      log.info(`[documentary] voiceover chunk ${i + 1}/${chunks.length} reused`);
      continue;
    }
    log.info(`[documentary] voiceover chunk ${i + 1}/${chunks.length} synthesizing (${chunks[i].length} chars)`);
    await synthesizeVoiceoverChunk({ text: chunks[i], outputPath: chunkPath, voice, signal, pythonBin, hatchTts: hasHatch ? hatchTts : '' });
  }
  // Join the chunks into the final voiceover (copy first, re-encode fallback).
  const listPath = path.join(chunkDir, `concat-${Date.now()}.txt`);
  const tmpOut = `${outputPath}.part.mp3`;
  const escapeConcatPath = (p) => String(p).replace(/'/g, "'\\''");
  const lines = chunkPaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n') + '\n';
  fs.writeFileSync(listPath, lines, 'utf8');
  try {
    const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
    if (!ffmpegBin) throw new Error('FFmpeg was not found to join voiceover chunks');
    await runProcess(ffmpegBin, ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-y', tmpOut], { timeoutMs: 5 * 60 * 1000, signal, label: 'ffmpeg voiceover concat' });
    if (!fs.existsSync(tmpOut)) {
      await runProcess(ffmpegBin, ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c:a', 'libmp3lame', '-q:a', '4', '-y', tmpOut], { timeoutMs: 5 * 60 * 1000, signal, label: 'ffmpeg voiceover concat re-encode' });
    }
    if (!fs.existsSync(tmpOut)) throw new Error('Voiceover chunk concat produced no file');
    fs.renameSync(tmpOut, outputPath);
  } finally {
    try { fs.rmSync(listPath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
  }
  const info = await ffmpeg.probeVideo(outputPath);
  if (!info.duration || info.duration < 5) {
    throw new Error(`Voiceover duration is too short or invalid (${info.duration || 0}s)`);
  }
  return info.duration;
}



function normalizeYoutubeVideoId(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const m = raw.match(/(?:[?&]v=|\/shorts\/|\/embed\/|\/v\/|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

// Clip relatedness gate (Dec 1 user order: only verified + RELATED
// clips count). v4 attempt 6 landed a "GTA San Andreas 2004 gameplay"
// clip in a GTA VI video: the bare-hands lane reads id + title and
// never judges the title, so a wrong-game video that downloads fine
// ships. The gate runs on the title ALREADY in hand from the search
// (no transcript, no metadata, no extra fetch): a candidate whose
// title names a DIFFERENT game entry than the job's is dropped before
// any download is spent on it, and the lane moves to the next
// candidate. Pure: ({id,title}, job, niche?) -> boolean. Exported for tests
// and for the agent-candidate path (validateOne).
//
// The gate is niche-generic (Dec 3): when the job names no known
// franchise, every candidate passes — other niches are never
// false-rejected by a list that does not know them. When the job IS
// niche-tagged, a titled candidate must carry a signal of the niche
// (hasNicheSignal: the franchise name, or a setting/character token
// such as Leonida / Miami for GTA VI) — a generic title ("bank heist
// scene", "night street") is rejected even though it names no wrong
// game, because it is not this video's media. A bare plan URL with
// no title cannot be judged and passes (the agent researched it for
// the niche; rejecting it would kill the YouTube rung). Inside the
// GTA family:
//   - a title that names GTA 6 / VI is related (including "GTA 6 vs
//     GTA 5" comparisons — they name the job's game);
//   - a title that names another entry (San Andreas, GTA V/5, GTA
//     IV/4, GTA III/3, GTA Online, Red Dead, or Vice City WITH its
//     2002 year — plain "Vice City" is the GTA 6 setting and passes)
//     is unrelated and dropped.
// An empty title cannot be judged (direct-ID and agent-URL candidates
// carry none) and passes.
// gameToken, not \b: titles and filenames carry underscores and
// hyphens ("GTA_V_gameplay", "san-andreas") that \b cannot see —
// the same hole the image patterns below were fixed for. Defined
// here as pattern strings because gameToken itself is declared
// further down; WRONG_GAME_TITLE_RES materializes them lazily.
const WRONG_GAME_TITLE_TOKENS = [
  'san[-_ ]andreas',
  'gta[-_ ]?v',
  'gta[-_ ]?5',
  'grand[-_ ]theft[-_ ]auto[-_ ]?v',
  'grand[-_ ]theft[-_ ]auto[-_ ]?5',
  'gta[-_ ]?iv',
  'gta[-_ ]?4',
  'grand[-_ ]theft[-_ ]auto[-_ ]?iv',
  'grand[-_ ]theft[-_ ]auto[-_ ]?4',
  'gta[-_ ]?iii',
  'gta[-_ ]?3',
  'grand[-_ ]theft[-_ ]auto[-_ ]?iii',
  'grand[-_ ]theft[-_ ]auto[-_ ]?3',
  'gta[-_ ]?online',
  'red[-_ ]dead',
];
let wrongGameTitleRes = null;
function wrongGameTitlePatterns() {
  if (!wrongGameTitleRes) wrongGameTitleRes = WRONG_GAME_TITLE_TOKENS.map((t) => gameToken(t));
  return wrongGameTitleRes;
}
function isRelatedClipCandidate(candidate, job, opts = {}) {
  const title = String(candidate?.title || '').trim();
  if (!title) return true;
  const niche = job?.niche || deriveNicheAnchors(job);
  if (!niche) return true;
  const lower = title.toLowerCase();
  if (/\bgta\s*(6|vi)\b/.test(lower) || /\bgrand theft auto\s*(6|vi)\b/.test(lower)) return true;
  if (/\bvice city\b/.test(lower) && /\b2002\b/.test(lower)) return false;
  // Cross-franchise check (same hole as the stills gate — a Commons
  // video titled "Tomb Raider gameplay" has no GTA-family token, so
  // the patterns below cannot see it). When the job names a known
  // franchise, a title naming a different one is dropped.
  const jobFranchise = niche.franchise;
  if (jobFranchise) {
    const signalFranchise = franchiseInSignal(lower);
    if (signalFranchise && signalFranchise !== jobFranchise) return false;
  }
  // Strict niche rule (Dec 3): a titled candidate that carries no
  // signal of the job's niche is not this video's media — a generic
  // title ("bank heist scene") is rejected even though it names no
  // wrong game. Setting-named B-roll ("Miami beach aerial 4K")
  // passes via the setting tokens.
  // Clip-supply fix: SUPPORT/generic candidates are exempt from
  // the niche-SIGNAL requirement (generalized scene-class B-roll
  // is honest support, disclosed as such — requiring a franchise
  // token in its title starved support beats). The cross-franchise
  // and wrong-game rejects above/below still apply in full.
  const supportExempt = Boolean(opts.support || opts.stockOk || opts.role === 'support' || opts.allowGeneric);
  if (!supportExempt && !hasNicheSignal(title, niche)) return false;
  return !wrongGameTitlePatterns().some((re) => re.test(lower));
}

// Image relatedness gate + zero-repeat registry (Dec 1 image-lane
// fix). The delivered GTA VI video repeated one GTA V box-art image
// across 21/38 shots: the image lane had NO cross-shot dedup and NO
// relatedness check (the clip lane has both since a67d0fc). The gate
// runs on the signals actually in hand for an image — source URL,
// page title / alt text where the engine or the agent supplies one,
// filename — never a fresh fetch. Where no signal exists at all,
// pass (do not hard-reject on no evidence); where a signal exists
// and the job is niche-tagged, it must carry a niche signal
// (Dec 3 strict rule — a movie still or stock-agency photo with no
// GTA token is not GTA VI media, even though it names no wrong
// game); where the signal names a different game entry than the
// job's, reject. Pure: ({url,title,alt}, job) -> boolean. Exported
// for tests and the agent-candidate path. The media stage threads a
// precomputed niche on job.niche (derived from the job + the plan's
// queries); without it the gate derives the niche from the job text.
const BLOCKED_IMAGE_URLS = [
  // Dec 1 offender: GTA V key art (Trevor, the blonde woman, the
  // dog) that filled 21/38 shots of the GTA VI video. Exact URL,
  // normalized (no query/fragment) — the PlayStation CDN hosts GTA
  // VI art too, so the domain is NOT blocked, only this file.
  'https://image.api.playstation.com/vulcan/ap/rnd/202203/1409/oltI7Zc96usbdvhVVXcV1EAi.png',
  // Dec 1 re-render, visually confirmed wrong/off-topic (viewed, not
  // guessed): exact files only, same normalization. The gate cannot
  // judge these from their URLs — the filenames carry no game signal
  // — so the exact files are blocked after being seen.
  'https://videos-rockstargames-com.akamaized.net/screencaps/12287/_global/1920.jpg', // GTA Online "The Last Dose" key art (shot 2)
  'https://image.api.playstation.com/vulcan/ap/rnd/202202/2816/mYn2ETBKFct26V9mJnZi4aSS.png', // GTA Online key art (shot 3)
  'https://i.playground.ru/e/yr-7YTT2rf12FxTgjvYgpg.png', // GTA VI vs Vice City 2002 comparison, half 2002 footage (shot 5)
  'https://assets.podomatic.net/ts/ad/65/71/bfcrelaunch93359/640x640_11269091.jpg', // "bfc" podcast logo (shot 9)
  'https://i.etsystatic.com/17720877/r/il/e27823/1716080257/il_fullxfull.1716080257_1mu3.jpg', // Barack Obama quote image (shot 10)
  'https://cdna.artstation.com/p/assets/images/images/070/020/524/large/paulo-jose-paullo1990-a-watercolor-drawing-of-a-cat-sitting-in-front-of-a-cbd0f460-2eec-4c7a-a345-fa5bf752a649.jpg', // watercolor cat (shot 15)
  'https://i.pinimg.com/originals/e1/1d/f9/e11df9905b5b0fe5b8318f3c93257ab8.jpg', // abandoned ruin, not a Florida motel (shot 19)
  'https://upload.wikimedia.org/wikipedia/commons/6/6b/Catedral_de_los_Santos_Pedro_y_Cecilia.jpg', // cathedral, not San Andreas gameplay (shot 31)
  // Dec 1 re-render audit, visually confirmed junk in the rendered
  // video (viewed, not guessed). Same rule: exact files only.
  'https://i.pinimg.com/736x/23/39/f1/2339f16dce0d0d340eebf03a69dfd33a.jpg', // cat breeds poster (shot 2)
  'https://i.pinimg.com/736x/ae/64/d5/ae64d5e36b8503df716aa7e6cd5ae1f9.jpg', // Bonnie from Five Nights at Freddy's (shot 9)
  'https://chameleonmemes.com/wp-content/uploads/2025/11/Cat-Humor-Memes-A-Prescription-for-Instant-Smiles-FG.png', // cat humor meme (shot 10)
  'https://cdn.payga.me/editor/wIdPFv4dIl4_20231211110455444742.jpg', // Vice City 2002 vs VI split, top half 2002 footage (shot 13)
  'https://i.pinimg.com/originals/3b/0b/6b/3b0b6b4fb7dc56d6d89a9eadcfb63c06.jpg', // abandoned mansion, not a Florida motel (shot 19)
  'https://upload.wikimedia.org/wikipedia/commons/d/d5/Gta_del_Pozo_de_San_pedro_02.jpg', // Spanish roundabout, not San Andreas (shot 31)
  'https://image.api.playstation.com/vulcan/ap/rnd/202203/0911/VIB0SeEj9vT6DTv7P4thJLZi.jpg', // GTA V key art (shot 35)
  'https://wallpaperaccess.com/full/6405490.jpg', // waterfall, not a Vice City beach sunrise (shot 36)
];
// Separator-aware token matching (Dec 1 fix): '\b' treats '_' as a
// word character, so /\bgta[-_ ]?iv\b/ never matches "gta_iv" inside
// "Mural_ad_GTA_IV_NYC.jpg" — and the literal-space /\bsan andreas\b/
// never matches hyphenated "san-andreas.jpg". Both holes slipped a
// wrong-game image into the Dec 1 re-render (a GTA IV mural, a boy in
// a GTA V T-shirt). A game token starts after a non-alphanumeric (or
// string start) and must not be followed by a letter or digit — so
// "gta-vi" is not read as "gta-v", while "gta-v-box", "gta_iv_nyc"
// and "Grand_Theft_Auto_V" all match.
function gameToken(pattern) {
  return new RegExp(`(?:^|[^a-z0-9])${pattern}(?![a-z0-9])`, 'i');
}
const WRONG_GAME_IMAGE_PATTERNS = [
  gameToken('san[-_ ]andreas'),
  gameToken('gta[-_ ]?v'),
  gameToken('gta[-_ ]?5'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?v'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?5'),
  gameToken('gta[-_ ]?iv'),
  gameToken('gta[-_ ]?4'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?iv'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?4'),
  gameToken('gta[-_ ]?iii'),
  gameToken('gta[-_ ]?3'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?iii'),
  gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?3'),
  gameToken('gta[-_ ]?online'),
  gameToken('vice[-_ ]city[-_ ]stories'),
  gameToken('red[-_ ]dead'),
];
// Cross-franchise table (5-min GTA VI test, shot 30): a Tomb Raider
// charity art print slipped into a GTA VI video because the gate only
// knew the GTA family — a still naming a DIFFERENT franchise has no
// GTA-family token in it, so nothing rejected it. Each entry is a
// franchise key plus separator-aware tokens for its names (same
// gameToken rule as above: "tomb-raider" and "TOMB_RAIDER" match,
// "supersonic" does not match "sonic"). Over-blocking one candidate
// is cheap (the lane tries the next still); under-blocking ships a
// wrong-franchise image, so tokens favour the distinctive franchise
// name over the generic word where they differ.
const OTHER_FRANCHISES = [
  { key: 'tomb-raider', patterns: [gameToken('tomb[-_ ]raider'), gameToken('lara[-_ ]croft')] },
  { key: 'call-of-duty', patterns: [gameToken('call[-_ ]of[-_ ]duty'), gameToken('modern[-_ ]warfare'), gameToken('black[-_ ]ops'), gameToken('warzone')] },
  { key: 'fortnite', patterns: [gameToken('fortnite')] },
  { key: 'minecraft', patterns: [gameToken('minecraft')] },
  { key: 'zelda', patterns: [gameToken('legend[-_ ]of[-_ ]zelda'), gameToken('zelda')] },
  { key: 'mario', patterns: [gameToken('super[-_ ]mario'), gameToken('mario[-_ ]kart'), gameToken('mario')] },
  { key: 'elden-ring', patterns: [gameToken('elden[-_ ]ring')] },
  { key: 'cyberpunk', patterns: [gameToken('cyberpunk')] },
  { key: 'halo', patterns: [gameToken('halo')] },
  { key: 'god-of-war', patterns: [gameToken('god[-_ ]of[-_ ]war')] },
  { key: 'last-of-us', patterns: [gameToken('last[-_ ]of[-_ ]us')] },
  { key: 'spider-man', patterns: [gameToken('spider[-_ ]man'), gameToken('spiderman')] },
  { key: 'batman', patterns: [gameToken('batman'), gameToken('arkham')] },
  { key: 'star-wars', patterns: [gameToken('star[-_ ]wars')] },
  { key: 'assassins-creed', patterns: [gameToken('assassin.?s[-_ ]creed')] },
  { key: 'witcher', patterns: [gameToken('witcher')] },
  { key: 'fallout', patterns: [gameToken('fallout')] },
  { key: 'elder-scrolls', patterns: [gameToken('elder[-_ ]scrolls'), gameToken('skyrim')] },
  { key: 'overwatch', patterns: [gameToken('overwatch')] },
  { key: 'apex-legends', patterns: [gameToken('apex[-_ ]legends')] },
  { key: 'valorant', patterns: [gameToken('valorant')] },
  { key: 'league-of-legends', patterns: [gameToken('league[-_ ]of[-_ ]legends')] },
  { key: 'fifa', patterns: [gameToken('fifa'), gameToken('ea[-_ ]sports[-_ ]fc')] },
  { key: 'gran-turismo', patterns: [gameToken('gran[-_ ]turismo')] },
  { key: 'forza', patterns: [gameToken('forza')] },
  { key: 'need-for-speed', patterns: [gameToken('need[-_ ]for[-_ ]speed')] },
  { key: 'mortal-kombat', patterns: [gameToken('mortal[-_ ]kombat')] },
  { key: 'street-fighter', patterns: [gameToken('street[-_ ]fighter')] },
  { key: 'resident-evil', patterns: [gameToken('resident[-_ ]evil')] },
  { key: 'dark-souls', patterns: [gameToken('dark[-_ ]souls'), gameToken('bloodborne'), gameToken('demon.?s[-_ ]souls')] },
  { key: 'ghost-of-tsushima', patterns: [gameToken('ghost[-_ ]of[-_ ]tsushima')] },
  { key: 'horizon', patterns: [gameToken('horizon[-_ ]zero[-_ ]dawn'), gameToken('horizon[-_ ]forbidden[-_ ]west')] },
  { key: 'uncharted', patterns: [gameToken('uncharted')] },
  { key: 'far-cry', patterns: [gameToken('far[-_ ]cry')] },
  { key: 'destiny', patterns: [gameToken('destiny')] },
  { key: 'warcraft', patterns: [gameToken('warcraft'), gameToken('world[-_ ]of[-_ ]warcraft')] },
  { key: 'pokemon', patterns: [gameToken('pokemon'), gameToken('pok.?mon')] },
  { key: 'sonic', patterns: [gameToken('sonic[-_ ]the[-_ ]hedgehog'), gameToken('sonic')] },
  { key: 'metal-gear', patterns: [gameToken('metal[-_ ]gear')] },
  { key: 'hitman', patterns: [gameToken('hitman')] },
];
// GTA family, separator-aware like every OTHER_FRANCHISES entry.
// The bare substring /gta/ this replaces matched inside ordinary
// words — Dec 11 2026 field report: a coal-train documentary whose
// script credited "Dongtao Wang" was tagged as a GTA job ("Don-gta-o")
// and every query became "GTA coal train ...", poisoning the whole
// media stage. gameToken requires a non-alphanumeric boundary before
// and after, so "GTA VI", "gta_vi", "GTA6" and "Grand Theft Auto"
// match while "Dongtao" never does.
const GTA_FAMILY_PATTERNS = [
  gameToken('gta(?:[-_ ]?(?:6|vi|5|v|4|iv|3|iii|online|san[-_ ]andreas))?'),
  gameToken('grand[-_ ]theft[-_ ]auto(?:[-_ ]?(?:6|vi|5|v|4|iv|3|iii|online))?'),
];
function isGtaFamilyText(text) {
  const raw = String(text || '');
  return GTA_FAMILY_PATTERNS.some((re) => re.test(raw));
}
// Which known franchise a text is about ('gta' for the GTA family,
// else one of OTHER_FRANCHISES' keys, else ''). The job's franchise
// is what the cross-franchise check measures candidates against.
function detectFranchise(text) {
  const raw = String(text || '');
  if (isGtaFamilyText(raw)) return 'gta';
  const lower = raw.toLowerCase();
  for (const f of OTHER_FRANCHISES) {
    if (f.patterns.some((re) => re.test(lower))) return f.key;
  }
  return '';
}
// Which known franchise a candidate's own signals name ('' when none).
function franchiseInSignal(signal) {
  const lower = String(signal || '').toLowerCase();
  if (isGtaFamilyText(lower)) return 'gta';
  for (const f of OTHER_FRANCHISES) {
    if (f.patterns.some((re) => re.test(lower))) return f.key;
  }
  return '';
}

// Niche anchors (Dec 3 2026, user order: strictly niche media in
// niche videos — a GTA VI video must show GTA VI media, not generic
// scene stock). A job is niche-tagged when its title / topicTag /
// channel niche / shot queries name a known franchise. The anchor
// set is the franchise's own names plus, for GTA, its setting and
// characters (Leonida, Vice City, Lucia, Jason, Miami, Florida, the
// Everglades / Grassrivers — Vice City IS Miami, Leonida IS Florida,
// and the in-game Grassrivers ARE the Everglades, so real-world
// location B-roll of those places is niche-relevant, while a random
// neon street is not). The mechanism is generic: any franchise in
// detectFranchise yields anchors from its own name tokens; only GTA
// carries extra setting/character tokens today because it is the
// only franchise with production media data. Jobs with no franchise
// get null and keep the old behaviour (no positive requirement).
// Pure: (job, extraText) -> null | { franchise, label, extraAnchors }.
// extraText is extra job text to scan (the plan's shot queries, the
// narration) — a GTA VI video whose title never says "GTA" (VE023:
// "Can You Rob a Bank Without Getting Caught?", topicTag "BANK
// HEIST") is still tagged by its own queries.
const NICHE_SETTING_TOKENS = {
  gta: ['leonida', 'vice city', 'lucia', 'jason', 'miami', 'florida', 'everglades', 'grassrivers'],
};
function nicheLabelFor(franchise, text) {
  const raw = String(text || '');
  if (franchise === 'gta') {
    if (gameToken('gta[-_ ]?(6|vi)').test(raw) || gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?(6|vi)').test(raw)) return 'GTA VI';
    if (gameToken('gta[-_ ]?(5|v)').test(raw) || gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?(5|v)').test(raw)) return 'GTA V';
    return 'GTA';
  }
  return String(franchise || '').split('-').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
}
// Franchise names that are also ordinary English words. In a title
// they still tag (a video titled "Halo" on a gaming channel is the
// game), but ONE passing mention in narration must not re-tag a
// documentary: "a halo of light" in a cathedral film, "the fallout"
// in a nuclear film, "destiny" anywhere. Narration/queries need two
// mentions of these before the job is niche-tagged.
const COMMON_WORD_FRANCHISES = new Set(['halo', 'destiny', 'fallout', 'uncharted', 'sonic', 'mario', 'zelda', 'warzone']);
function countPatternMentions(patterns, text) {
  const raw = String(text || '');
  let count = 0;
  for (const re of patterns) {
    const global = new RegExp(re.source, 'gi');
    count += (raw.match(global) || []).length;
  }
  return count;
}
// Franchise named by narration/query text alone (extraText). Weaker
// evidence than the job's identity fields, so the bar is higher:
// GTA needs an entry marker ("GTA 6", "Grand Theft Auto") or two
// bare mentions — one bare "GTA" is as likely the Greater Toronto
// Area as the game — and common-word franchises need two mentions.
// Distinctive names (Tomb Raider, Minecraft, Fortnite...) tag on one.
// Franchise-context tokens: evidence a common-word franchise name
// is the GAME, not the ordinary noun ("the fallout from the
// scandal", "a halo of light", planner anchor prefixes like
// "Fallout Rihanna ..." repeated on every query). A common-word
// franchise in extraText tags ONLY with corroboration: a context
// token, a numbered/entry form ("Fallout 4"), or a setting/
// character token in the same segment. Repeated query PREFIXES
// alone never corroborate — that was the Rihanna bug: planner
// queries "Fallout Rihanna ..." self-validated niche=fallout and
// the gate then rejected every researched Rihanna URL (0/105
// landed, twice).
const FRANCHISE_CONTEXT_TOKENS = {
  fallout: ['vault', 'wasteland', 'bethesda', 'pip-boy', 'nuka', 'ghoul', 'brotherhood of steel', 'new vegas', 'rpg', 'gameplay', 'video game', 'xbox', 'playstation'],
  halo: ['spartan', 'master chief', 'covenant', 'combat evolved', 'xbox', 'gameplay', 'video game', 'bungie', '343 industries'],
  destiny: ['bungie', 'guardian', 'crucible', 'traveller', 'traveler', 'gameplay', 'video game', 'xbox', 'playstation'],
  sonic: ['hedgehog', 'sega', 'eggman', 'tails', 'gameplay', 'video game', 'nintendo'],
  mario: ['nintendo', 'luigi', 'bowser', 'mushroom kingdom', 'kart', 'gameplay', 'video game'],
  zelda: ['hyrule', 'ganon', 'triforce', 'nintendo', 'breath of the wild', 'gameplay', 'video game'],
  uncharted: ['drake', 'naughty dog', 'nathan', 'gameplay', 'video game', 'playstation'],
  warzone: ['call of duty', 'verdansk', 'battle royale', 'gameplay', 'video game'],
};
const GENERIC_GAME_CONTEXT = ['gameplay', 'video game', 'trailer', 'xbox', 'playstation', 'nintendo', 'dlc', 'sequel'];
function franchiseCorroboratedInSegment(franchise, segment) {
  const lower = String(segment || '').toLowerCase();
  const contexts = [...(FRANCHISE_CONTEXT_TOKENS[franchise] || []), ...GENERIC_GAME_CONTEXT];
  if (contexts.some((c) => lower.includes(c))) return true;
  // Numbered / entry form: "fallout 4", "halo infinite" is covered
  // by context above for halo; digits are entry evidence generally.
  const name = franchise.split('-').join('[-_ ]');
  if (new RegExp(`(?:^|[^a-z0-9])${name}[-_ ]?(?:\d|iv|v|vi|iii|ii)(?![a-z0-9])`, 'i').test(lower)) return true;
  const setting = NICHE_SETTING_TOKENS[franchise] || [];
  return setting.some((t) => lower.includes(t));
}
function franchiseInExtraText(extraText) {
  // extraText may be an array of shot queries (segment boundaries
  // preserved — prefix detection needs them) or narration text
  // (split into sentences as segments).
  const segments = Array.isArray(extraText)
    ? extraText.map((q) => String(q || '')).filter((q) => q.trim())
    : String(extraText || '').split(/(?<=[.!?])\s+/).filter((q) => q.trim());
  const raw = segments.join(' ');
  if (!raw.trim()) return '';
  const gtaEntry = gameToken('gta[-_ ]?(?:6|vi|5|v|4|iv|3|iii|online)')
    .test(raw)
    || gameToken('grand[-_ ]theft[-_ ]auto').test(raw);
  // GTA corroboration: entry marker, or >=2 mentions where at
  // least one is not a bare repeated query prefix, or a setting
  // token (Leonida/Vice City/Lucia) alongside a mention.
  if (gtaEntry) return 'gta';
  if (countPatternMentions(GTA_FAMILY_PATTERNS, raw) >= 2) {
    const settingHit = (NICHE_SETTING_TOKENS.gta || []).some((t) => raw.toLowerCase().includes(t));
    const nonPrefix = segments.some((seg) => {
      const words = seg.trim().split(/\s+/);
      return words.slice(1).some((w) => isGtaFamilyText(w));
    });
    if (settingHit || nonPrefix || !Array.isArray(extraText)) return 'gta';
  }
  const lower = raw.toLowerCase();
  for (const f of OTHER_FRANCHISES) {
    if (!f.patterns.some((re) => re.test(lower))) continue;
    if (COMMON_WORD_FRANCHISES.has(f.key)) {
      // Common-word franchise: corroboration beyond the repeated
      // prefix is mandatory (see FRANCHISE_CONTEXT_TOKENS).
      const corroborated = segments.some((seg) => f.patterns.some((re) => re.test(seg.toLowerCase()))
        && franchiseCorroboratedInSegment(f.key, seg));
      if (!corroborated) continue;
      return f.key;
    }
    return f.key;
  }
  return '';
}
function deriveNicheAnchors(job, extraText = '') {
  const identityText = [job?.title, job?.topicTag, job?.channel?.niche, job?.channel?.name]
    .filter(Boolean).join(' ');
  const franchise = detectFranchise(identityText) || franchiseInExtraText(extraText);
  if (!franchise) return null;
  const extraJoined = Array.isArray(extraText) ? extraText.join(' ') : String(extraText || '');
  return {
    franchise,
    label: nicheLabelFor(franchise, `${identityText} ${extraJoined}`),
    extraAnchors: NICHE_SETTING_TOKENS[franchise] || [],
  };
}
// Does a text carry a signal of the job's niche: the franchise name
// itself (any entry — entry discrimination stays with the
// WRONG_GAME / cross-franchise layers) or a setting/character token.
// Pure: (text, niche) -> boolean.
function hasNicheSignal(text, niche) {
  if (!niche) return false;
  const signal = String(text || '');
  if (!signal.trim()) return false;
  if (franchiseInSignal(signal) === niche.franchise) return true;
  const lower = signal.toLowerCase();
  return (niche.extraAnchors || []).some((a) => gameToken(String(a).replace(/\s+/g, '[-_ ]')).test(lower));
}
// Anchor a shot query to the niche: a query that already names the
// niche (or its setting/characters) is untouched; a scene-only query
// gets the niche label prepended ("GTA VI empty quiet street night
// neon sign glow"). Idempotent. Pure: (query, niche) -> query.
function anchorQuery(query, niche) {
  const q = String(query || '').trim();
  if (!q || !niche) return q;
  if (hasNicheSignal(q, niche)) return q;
  return `${niche.label} ${q}`;
}
function normalizeImageUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const noFrag = raw.split('#')[0].split('?')[0];
  const m = /^([a-z]+:\/\/)([^/]*)(.*)$/i.exec(noFrag);
  if (!m) return noFrag;
  return `${m[1].toLowerCase()}${m[2].toLowerCase()}${m[3]}`;
}
function isRelatedImageCandidate(candidate, job, opts = {}) {
  const url = String(candidate?.url || candidate?.source || '').trim();
  const signal = `${url} ${candidate?.title || ''} ${candidate?.alt || ''}`.trim();
  if (!signal) return true;
  if (BLOCKED_IMAGE_URLS.includes(normalizeImageUrl(url))) return false;
  const niche = job?.niche || deriveNicheAnchors(job);
  if (!niche) return true;
  const lower = signal.toLowerCase();
  // Dec 1 fix: the positive check uses gameToken too — "gta_vi" in a
  // filename must still read as GTA VI, not fall through to the
  // wrong-game check.
  if (gameToken('gta[-_ ]?(6|vi)').test(lower) || gameToken('grand[-_ ]theft[-_ ]auto[-_ ]?(6|vi)').test(lower)) return true;
  if (gameToken('vice[-_ ]city').test(lower) && /(?:^|[^0-9])2002(?![0-9])/.test(lower)) return false;
  // Cross-franchise check (5-min GTA VI test, shot 30): a still whose
  // own signals name a DIFFERENT franchise than the job's is rejected
  // — the GTA-family patterns above cannot see it.
  const jobFranchise = niche.franchise;
  if (jobFranchise) {
    const signalFranchise = franchiseInSignal(lower);
    if (signalFranchise && signalFranchise !== jobFranchise) return false;
  }
  // Strict niche rule (Dec 3): a still whose own signals carry no
  // niche signal is generic stock, not this video's media — VE023
  // shipped TMDB movie stills and stock-agency photos on exactly
  // this hole. Setting-named B-roll (a Miami beach sunrise for a
  // GTA VI video) passes via the setting tokens. Support/generic
  // stills are exempt from the signal requirement (clip-supply
  // fix, same as clips); cross-franchise/wrong-game still reject.
  const supportExempt = Boolean(opts.support || opts.stockOk || opts.role === 'support');
  if (!supportExempt && !hasNicheSignal(signal, niche)) return false;
  return !WRONG_GAME_IMAGE_PATTERNS.some((re) => re.test(lower));
}

// Per-job image identity registry (Dec 1 image-lane fix): the URLs
// already claimed and the image contents (md5 of the bytes) already
// served, across ALL shots in the job. One image serves one shot,
// ever. Created fresh per resolveDocumentaryMedia call. The still
// rung (fetchStillPdf) claims URLs synchronously at call time, and
// the shot-acceptance point (registerImageAsset) claims contents
// synchronously — both check-and-adds run with no await between
// them, so parallel shots cannot both claim one image.
function createImageRegistry() {
  return { usedUrls: new Set(), usedMd5s: new Set() };
}
function md5Hex(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}
// Claim an accepted image asset's identity for the job: true when the
// image is fresh for this job (its md5 is claimed now), false when
// another shot already serves these exact bytes. An unreadable file
// cannot be judged — it is accepted (the lane already verified it)
// and logged.
function registerImageAsset(asset, projectDir, imageRegistry) {
  if (!imageRegistry) return true;
  if (asset?.source) imageRegistry.usedUrls.add(normalizeImageUrl(asset.source));
  const filePath = asset?.assetPath ? path.join(projectDir, 'public', asset.assetPath) : '';
  let buf;
  try { buf = fs.readFileSync(filePath); } catch { return true; }
  const md5 = md5Hex(buf);
  if (imageRegistry.usedMd5s.has(md5)) return false;
  imageRegistry.usedMd5s.add(md5);
  return true;
}


function pickLeastUsedFallback(fallbacks, usageCounts) {
  let best = null;
  let bestCount = Infinity;
  for (const fb of Array.isArray(fallbacks) ? fallbacks : []) {
    const count = Number(usageCounts?.get?.(fb.assetPath)) || 0;
    if (count < bestCount) {
      best = fb;
      bestCount = count;
    }
  }
  return best;
}


const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// One hard per-request timeout for a web fetch: the passed signal (job/shot
// abort) OR a timeout, whichever fires first. A fetch that cannot answer
// inside the timeout dies instead of hanging the shot (Nov 29 no-stall
// order — this is what killed VE017's shot 23: a bare fetch with no
// timeout sat 6+ min with zero output).










const ffmpegSemaphore = createSemaphore(mediaParallel.semaphoreCap('ffmpeg'));
async function trimDownloadedClip(rawPath, destPath, clipDur, outW, outH, opts = {}) {
  // Semaphore acquire is signal-aware: a budget-expired waiter
  // drops out instead of seizing an ffmpeg slot for dead work.
  // Budget-abort grace: a COMPLETED download whose rung deadline
  // fired during/before trim still gets its trim (bounded 25s) —
  // the bytes are already paid for; killing the trim and marking
  // the candidate dead was pure waste. Parent/job aborts get no
  // grace.
  const grace = clipSupply.isBudgetAbortSignal(opts.signal);
  const runOpts = grace ? {} : { signal: opts.signal };
  try {
    return await ffmpegSemaphore.run(
      () => trimDownloadedClipInner(rawPath, destPath, clipDur, outW, outH, opts), runOpts);
  } catch (error) {
    if (error?.semaphoreAcquireAborted) return false;
    throw error;
  }
}
async function trimDownloadedClipInner(rawPath, destPath, clipDur, outW, outH, { signal, label = '', startSec = 0, keepAudio = false, candidate = false } = {}) {
  // Candidate trim (clip-supply fix): ultrafast at native/720p
  // cap for frame-gate + vision judging; only the ACCEPTED clip
  // is re-trimmed from the raw source at full render size
  // (finalize in the ladder), so rejected candidates never pay a
  // 1080p veryfast encode and accepted quality never comes from
  // upscaling the candidate file.
  const candW = candidate ? Math.min(outW, 1280) : outW;
  const candH = candidate ? Math.round(candW * outH / outW / 2) * 2 : outH;
  const preset = candidate ? 'ultrafast' : 'veryfast';
  const trimSignal = clipSupply.isBudgetAbortSignal(signal)
    ? AbortSignal.timeout(25000) : signal;
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return false;
  const budgets = mediaBudgets();
  try {
    let plan = 'reencode';
    try {
      const rawProbe = await ffmpeg.probeVideo(rawPath);
      plan = trimPlan(rawProbe, outW, outH);
    } catch (error) {
      log.info(`[documentary] Clip probe failed${label}, re-encoding: ${error.message}`);
    }
    // startSec skips into the raw file (YouTube: 10s in, past the
    // intro — the cut the old --download-sections used to take).
    // -ss before -i is a fast seek; the trim is still exactly
    // clipDur seconds, 1920x1080, 30fps, muted (PDF §7).
    const seek = Number(startSec) > 0 ? ['-ss', String(Number(startSec))] : [];
    if (keepAudio) {
      // Soundbite cut: same picture spec, but the clip's own audio
      // rides along (AAC 48kHz stereo) — it is spliced into the
      // final track where the narration pauses.
      await runProcess(ffmpegBin, [
        '-y', ...seek, '-i', rawPath,
        '-t', Number(clipDur).toFixed(2),
        '-vf', `scale=${candW}:${candH}:force_original_aspect_ratio=increase,crop=${candW}:${candH},fps=${FPS}`,
        '-c:v', 'libx264', '-preset', preset, '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        destPath,
      ], { timeoutMs: budgets.ytTrimTimeoutMs, signal: trimSignal, label: 'ffmpeg documentary trim (soundbite)' });
    } else if (plan === 'copy' && !candidate) {
      log.info(`[documentary] Clip trim fast-path (stream copy)${label}`);
      await runProcess(ffmpegBin, [
        '-y', ...seek, '-i', rawPath,
        '-t', Number(clipDur).toFixed(2),
        '-an', '-c:v', 'copy',
        destPath,
      ], { timeoutMs: budgets.ytTrimTimeoutMs, signal: trimSignal, label: 'ffmpeg documentary trim (copy)' });
    } else {
      await runProcess(ffmpegBin, [
        '-y', ...seek, '-i', rawPath,
        '-t', Number(clipDur).toFixed(2),
        '-vf', `scale=${candW}:${candH}:force_original_aspect_ratio=increase,crop=${candW}:${candH},fps=${FPS}`,
        '-an', '-c:v', 'libx264', '-preset', preset, '-pix_fmt', 'yuv420p',
        destPath,
      ], { timeoutMs: budgets.ytTrimTimeoutMs, signal: trimSignal, label: 'ffmpeg documentary trim' });
    }
    const info = await ffmpeg.probeVideo(destPath);
    if (info.hasVideo && info.duration >= 1.5 && (!keepAudio || info.hasAudio)) return true;
    log.info(`[documentary] Trimmed clip failed probe${label}`);
    return false;
  } catch (error) {
    // Trim-cancelled but the output file completed: land it if it
    // probes as a real clip instead of dead-marking a finished
    // download (clip-supply abort-poisoning fix).
    try {
      const info = await ffmpeg.probeVideo(destPath);
      if (info.hasVideo && info.duration >= Math.min(1.5, clipDur - 0.5)
        && (!keepAudio || info.hasAudio)) {
        log.info(`[documentary] Clip trim interrupted${label} but output complete (${info.duration.toFixed(1)}s) — landing it`);
        return true;
      }
    } catch { /* no usable output */ }
    log.info(`[documentary] Clip trim failed${label}: ${error.message}`);
    return false;
  }
}
function trimPlan(probe, outW, outH) {
  const fpsOk = probe && Number.isFinite(probe.fps) && Math.abs(probe.fps - FPS) < 0.5;
  if (probe && probe.hasVideo && probe.videoCodec === 'h264'
    && probe.width === outW && probe.height === outH && fpsOk) {
    return 'copy';
  }
  return 'reencode';
}

// ffprobe frame count, exactly like the bare-hands test:
// ffprobe -count_frames -select_streams v:0 -show_entries
// stream=nb_read_frames -of csv=p=0 <file>. Returns 0 when the
// file cannot be read or has no video stream.
async function probeClipFrames(filePath) {
  const ffprobeBin = await ffmpeg.resolveBinary('ffprobe');
  if (!ffprobeBin) return 0;
  try {
    const { stdout } = await runProcess(ffprobeBin, [
      '-v', 'error',
      '-count_frames',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_frames',
      '-of', 'csv=p=0',
      filePath,
    ], { timeoutMs: 30000, label: 'ffprobe clip frame count' });
    const n = parseInt(String(stdout || '').trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function freeClipVideoId(url) {
  // A stable dedupe key for a free-source clip (no YouTube ID exists):
  // the URL hash. The manifest's videoId field carries it so two shots
  // never download the same free clip twice.
  return `free-${crypto.createHash('sha1').update(String(url || '')).digest('hex').slice(0, 10)}`;
}




function browserExecutablePath(env = process.env, opts = {}) {
  return remotionBrowser.browserExecutablePath(env, opts);
}

function copyTemplateProject(templateDir, projectDir) {
  fs.mkdirSync(projectDir, { recursive: true });
  for (const file of ['package.json', 'README.md']) {
    const src = path.join(templateDir, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(projectDir, file));
  }
  fs.cpSync(path.join(templateDir, 'src'), path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'audio'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
}

async function ensureNodeModules(templateDir, projectDir, signal) {
  const targetModules = path.join(projectDir, 'node_modules');
  if (fs.existsSync(targetModules)) return;
  const cachedModules = path.join(templateDir, 'node_modules');
  if (fs.existsSync(cachedModules)) {
    fs.symlinkSync(cachedModules, targetModules, process.platform === 'win32' ? 'junction' : 'dir');
    return;
  }
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  await runProcess(npmBin, ['install', '--no-audit', '--no-fund'], { cwd: projectDir, timeoutMs: 10 * 60 * 1000, signal, label: 'Remotion npm install' });
}

// --- PDF media pipeline (Dec 1, user order) ---------------------------
// FULL REPLACEMENT of the media retrieval lane with the pipeline in
// ~/workspace/user/files/media-retrieval-pipeline.pdf (the
// one_minute_documentary manual: basketball build Nov 27 2026, re-tests
// Nov 30 2026). Beat-first planning: one search need per beat/shot,
// written before any search. Tools, and ONLY these:
//   browser.search — background research + live verification of a
//     source page (the agent's tool; never the download itself).
//   image-search CLI — stills only (JSON: URL + source page +
//     description); curl downloads the pick; magic bytes verify.
//   yt-dlp — direct URLs only: Wikimedia Commons file pages FIRST
//     (plain yt-dlp, PDF §5), YouTube second and sparingly (direct
//     URLs from the plan's per-shot sourceUrl + the agent's media
//     plan, CC/free-stock, max 720p, ONE attempt each, at most 4
//     YouTube clips per 60s of film — PDF §6).
//   ffprobe — verify every clip (video stream, sensible duration,
//     real file size, frames present), checked at download time so
//     an audio-only file is a failed download, never a landed clip.
//   ffmpeg — trim every clip to 8-12s, 1920x1080, 30fps, muted.
// Order: Commons first, YouTube second, Pexels last (PDF §5)
// (no API key exists on this VM, so the rung is skipped with one log
// line; a hard block ends that source for the build). One 429 = STOP
// that source for the build, do not retry; the verdict is per-day,
// not permanent. Provenance: every source URL is recorded at
// download time, and every rejected clip attempt is logged with its
// reason. Folders: raw downloads stay untouched under
// <projectDir>/footage-raw, trimmed cuts under public/footage,
// stills under public/images.
// EXCLUDED, deliberately: --impersonate chrome, curl-cffi,
// --extractor-args youtube:player_client=android (user decision Nov 30
// 13:13 + safety policy — never reintroduced), yt-dlp ytsearch (the PDF
// bans bulk search), direct search-engine walks, egress pools,
// throttle/cool-down machinery, the agent-recovery bridge / resident
// pool, the media cache ledger, fuse/state-machine machinery, and
// graphics-as-scene (never). The "Muse as brain" is the driver
// process itself: it searches Commons directly (Commons API, not a
// search engine), runs the image-search CLI, and takes YouTube URLs
// only from the plan's per-shot sourceUrl and the agent-researched
// media plan (work/<jobId>/media-plan.json) — YouTube is never
// searched from code.
// Per-shot fallback ladder (PDF §5 + §7): checkpoint -> Commons
// clip -> YouTube direct (per-shot sourceUrl, then plan) ->
// RE-SOURCE for video-planned shots (another Commons file, then a
// YouTube direct URL, once each) -> image-search still (a still
// standing in for a planned clip is a DISCLOSED last resort, logged
// loudly per shot — never silent) -> Pass 2 (simplified query) ->
// closest verified reuse (least-used, disclosed, never a graphic).
// A shot with no verified asset anywhere in the job fails loudly.

const IMAGE_SEARCH_BIN = '/opt/hatch/bin/image-search';
const CURL_BIN = 'curl';
// Wikimedia requires automated clients to identify themselves. The
// Commons API search already sent this UA and worked; clip downloads
// did not, so yt-dlp sent its default Chrome UA and
// upload.wikimedia.org answered 403 (verified live Dec 11 2026:
// same VM, same transcoded URL — descriptive UA returned 206,
// yt-dlp's browser UA had returned 403 throughout Dec 9-10). This is
// identification, not impersonation: no browser UA, no cookies.
const WIKIMEDIA_USER_AGENT = 'VidzeoMuseDocumentary/1.0';

function pdfTimeoutSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 30000));
  if (!signal) return timeoutSignal;
  if (signal.aborted) return signal;
  try {
    return AbortSignal.any([signal, timeoutSignal]);
  } catch {
    return timeoutSignal;
  }
}

// A 429 (or a bot-check naming throttling) from a source: the PDF
// discipline is ONE 429 = STOP that source for the build. The error
// carries which source stopped so the ladder can skip it.
function pdfSourceStoppedError(source, detail) {
  const error = new Error(`PDF media: source ${source} stopped for this build (${detail || 'HTTP 429'})`);
  error.pdfSourceStopped = source;
  return error;
}
// A stopped source stays stopped for the build (PDF §6/§10);
// pass 2 does NOT re-open it. Pure: (Map, source, nowMs) ->
// boolean. Exported for tests.
function isPdfSourcePaused(stoppedUntil, source, nowMs = Date.now()) {
  const until = stoppedUntil?.get?.(source);
  return typeof until === 'number' && nowMs < until;
}
// Block kinds in yt-dlp output (Dec 27 clip-yield fix — the old
// code treated ANY 403 like a 429, so one candidate's 403 killed
// the source for the whole build: CZ067 landed a YouTube clip,
// the next video 403ed at shot 9/82, and the remaining ~30
// video-planned shots fell back to stills; the Dec 22-23 batch
// landed 11 of 294 video-planned shots). Now:
// - HTTP 429 / too-many-requests / bot sign-in check = throttling
//   or bot wall: stop the source immediately, never hammer it.
// - HTTP 403 on ONE candidate download = candidate-specific
//   (age/region/format/file): mark that candidate dead, try the
//   next distinct candidate. The source stops only after 8
//   consecutive candidate failures with no landed clip since
//   (evidence review Dec 27 — supersedes the 3-distinct rule:
//   format/GVS 403s are per-video, and a working lane must not
//   die to scattered bad candidates). A Commons API search 403
//   stays an immediate
//   source stop in searchCommonsVideos (API-level block).
const PDF_CANDIDATE_FAILURE_LIMIT = 8;
function pdfIsRateLimitText(text) {
  return /(^|\D)429(\D|$)|too many requests/i.test(String(text || ''));
}
function pdfIsCandidate403Text(text) {
  const value = String(text || '');
  return /(^|\D)403(\D|$)/.test(value) && !pdfIsRateLimitText(value);
}
// Error taxonomy (evidence review Dec 27, section 3 — exact
// yt-dlp/YouTube strings). Classes:
// - 'stop': IP/session wall (bot-check, 429, rate-limit session,
//   API-page 403) — stop the source for the build immediately.
// - 'permanent': this video only (private/removed/members/age/
//   geo/registered-only) — blacklist the ID, do NOT count toward
//   the failure streak; the next candidate is unaffected.
// - 'candidate': format/GVS/SABR/media-403/bare unavailable —
//   drop this candidate, count toward the consecutive-failure
//   streak; 8 in a row with no landed clip circuit-breaks the
//   source (a landed clip resets the streak). Bare "Video
//   unavailable" is ambiguous (often geo), so it counts: many in
//   a row is the IP-block pattern.
// - 'config': JS-runtime/EJS missing — a pipeline config bug,
//   logged loudly and treated as a source stop, never a
//   candidate failure (formats silently shrink without it).
function pdfClassifyDownloadError(text) {
  const value = String(text || '');
  if (/no supported javascript runtime|extraction without a js runtime|challenge solver script.*skipped|js challenge.*no.*runtime/i.test(value)) return 'config';
  if (/sign in to confirm you.?re not a bot|try again later|current session has been rate-limited|unable to download api page:.*403/i.test(value)) return 'stop';
  if (pdfIsRateLimitText(value)) return 'stop';
  if (/private video|video has been removed|removed by the uploader|join this channel to get access to members-only|sign in to confirm your age|age-restricted|not made this video available in your country|not available from your location|geo.?restriction|only available for registered users/i.test(value)) return 'permanent';
  if (/requested format is not available|only images are available|gvs po token|sabr|unable to download video data:.*403|cannot be partially downloaded|video unavailable|this video is not available/i.test(value)) return 'candidate';
  if (pdfIsCandidate403Text(value)) return 'candidate';
  return null;
}
// A candidate-specific failure: carries source + class so the
// ladder can blacklist/count correctly. pdfCandidate403 kept as
// the property name for the 403 subclass (tests/logs).
function pdfCandidateError(source, detail, errorClass = 'candidate') {
  const error = new Error(`PDF media: candidate ${errorClass} failure from ${source} (${detail || 'download failed'})`);
  error.pdfCandidateError = source;
  error.pdfErrorClass = errorClass;
  if (errorClass === 'candidate') error.pdfCandidate403 = source;
  return error;
}
// EJS solver failure (canary Dec 27: Node 24.22.1 + yt-dlp-ejs
// 0.8.0 -> "addOnDisposeCallback is not a function", signature/n
// solving failed, yet a 720p format still resolved via another
// client). Not a source stop by itself — formats may land — but
// a loud config warning: update yt-dlp[default] together or
// install Deno >=2.3. Never silent.
function pdfIsJsSolverWarningText(text) {
  return /signature solving failed|n challenge solving failed|error solving .* challenge/i.test(String(text || ''));
}
function pdfCandidate403Error(source, detail) {
  return pdfCandidateError(source, detail, 'candidate');
}
// Consecutive candidate-failure streak per source (lazy-init so
// test ctxs work). A landed clip resets it — the circuit-break
// is 8 failures with ZERO successes since the last landed clip,
// not 8 failures scattered across a working build.
function notePdfCandidateFailure(ctx, source) {
  if (!ctx.pdfFailureStreak) ctx.pdfFailureStreak = new Map();
  const next = (ctx.pdfFailureStreak.get(source) || 0) + 1;
  ctx.pdfFailureStreak.set(source, next);
  return next;
}
function notePdfClipSuccess(ctx, source) {
  if (!ctx.pdfFailureStreak) ctx.pdfFailureStreak = new Map();
  ctx.pdfFailureStreak.set(source, 0);
}
// Pacing between YouTube extraction starts: min interval +
// jitter (up to +50%), tracked in ctx. First extraction never
// waits. ctx.ytPacingMs overrides budgets (0 in tests);
// ctx.sleepFn/nowFn/randomFn are test seams.
async function paceYoutubeExtraction(ctx, signal = null) {
  const pacingMs = ctx.ytPacingMs !== undefined ? ctx.ytPacingMs : 0; // resolver sets it from budgets; bare test ctxs stay unpaced
  const nowFn = ctx.nowFn || Date.now;
  const sig = signal || ctx.signal || null;
  if (sig?.aborted) {
    const e = new Error('YouTube pacing aborted before extraction start');
    e.name = 'AbortError';
    throw e;
  }
  if (!pacingMs || pacingMs <= 0) { ctx.ytLastExtractionStartAt = nowFn(); return 0; }
  // Clip-supply fix: the pacing slot is burned at EXTRACTION
  // START, not at reservation. The old reserve-then-sleep burned
  // the slot even when the rung budget cancelled the wait, pushing
  // every later lane's extraction out for work that never ran.
  // Now a serialized chain holds through the sleep; an aborted
  // waiter leaves lastStart untouched and the next lane paces
  // from the last REAL extraction. Sleep is abort-aware.
  const sleepAbortable = async (ms) => {
    if (ms <= 0) return;
    const sleepFn = ctx.sleepFn || ((t) => new Promise((resolve) => setTimeout(resolve, t)));
    if (!sig) { await sleepFn(ms); return; }
    let onAbort;
    try {
      await Promise.race([
        sleepFn(ms),
        new Promise((_, reject) => {
          onAbort = () => {
            const e = new Error('YouTube pacing aborted before extraction start');
            e.name = 'AbortError';
            reject(e);
          };
          if (sig.aborted) onAbort();
          else sig.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) sig.removeEventListener('abort', onAbort);
    }
  };
  let waitedMs = 0;
  const task = async () => {
    if (sig?.aborted) {
      const e = new Error('YouTube pacing aborted before extraction start');
      e.name = 'AbortError';
      throw e;
    }
    const last = ctx.ytLastExtractionStartAt || 0;
    if (last) {
      const jitter = Math.floor((ctx.randomFn ? ctx.randomFn() : Math.random()) * pacingMs * 0.5);
      const waitMs = Math.max(0, last + pacingMs + jitter - nowFn());
      waitedMs = waitMs;
      await sleepAbortable(waitMs);
    }
    if (sig?.aborted) {
      const e = new Error('YouTube pacing aborted before extraction start');
      e.name = 'AbortError';
      throw e;
    }
    ctx.ytLastExtractionStartAt = nowFn();
    return waitedMs;
  };
  const chain = (ctx.ytPacingChain || Promise.resolve()).then(task, task);
  ctx.ytPacingChain = chain.catch(() => {});
  return chain;
}
// Modest Commons pacing (clip-supply fix): same start-burning,
// abort-aware discipline, shorter interval. CirrusSearch busy is
// server load-shedding — unpaced lanes re-hammer it and every
// attempt pays the ~5s egress floor. ctx.commonsPacingMs overrides
// (0 in tests / mock search seams).
async function paceCommonsSearch(ctx, signal = null) {
  const pacingMs = ctx.commonsPacingMs !== undefined
    ? ctx.commonsPacingMs
    : (ctx.budgets?.commonsPacingMs ?? 0);
  if (!pacingMs || pacingMs <= 0) return 0;
  const pacingCtx = {
    ytPacingMs: pacingMs,
    sleepFn: ctx.sleepFn, nowFn: ctx.nowFn, randomFn: ctx.randomFn,
    get ytLastExtractionStartAt() { return ctx.commonsLastSearchStartAt || 0; },
    set ytLastExtractionStartAt(v) { ctx.commonsLastSearchStartAt = v; },
    get ytPacingChain() { return ctx.commonsPacingChain; },
    set ytPacingChain(v) { ctx.commonsPacingChain = v; },
  };
  return paceYoutubeExtraction(pacingCtx, signal || ctx.signal || null);
}

// --- Phase 2 helpers (Dec 27): no-stuck + relevance -------------
// Every helper here is fail-open: a timeout/error in an optional
// step returns the Phase 1 behaviour, never fails the job.

// Race a rung against its remaining per-shot budget and abort a
// linked AbortController on timeout so hung yt-dlp/ffmpeg/fetch
// subprocesses stop immediately instead of leaking in the background.
async function withPdfDeadline(fn, ms, label, parentSignal = null, registerExtend = null) {
  if (!ms || ms <= 0) return Promise.resolve().then(() => fn(parentSignal || undefined));
  const controller = new AbortController();
  const onParentAbort = () => {
    try { controller.abort(parentSignal?.reason || new Error('aborted')); } catch { /* ignore */ }
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const work = Promise.resolve().then(() => fn(controller.signal));
  work.catch(() => { /* late failure after deadline: disclosed, ignored */ });
  let timer = null;
  let deadlineAt = Date.now() + ms;
  let rejectDeadline = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new Error(`PDF media rung "${label}" exceeded its per-shot budget (${ms}ms) — falling through to the next rung`);
      error.pdfShotBudgetExceeded = label;
      try { controller.abort(error); } catch { /* ignore */ }
      if (rejectDeadline) rejectDeadline(error);
    }, Math.max(0, deadlineAt - Date.now()));
    if (timer.unref) timer.unref();
  };
  // Pacing waits are NOT charged to the rung (harness Dec 31:
  // 10s+jitter pacing queue inside the fetch deadline starved
  // extraction). The fetcher reports its pacing wait and the
  // deadline extends by exactly that wait.
  if (registerExtend) registerExtend((extraMs) => {
    if (!(extraMs > 0) || controller.signal.aborted) return;
    deadlineAt += extraMs;
    arm();
  });
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => { rejectDeadline = reject; arm(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

const clipTokens = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD')
  .replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));

// Parse WebVTT subtitle cues: [{ start, end, text }]. Pure.
function parseVttCues(text) {
  const cues = [];
  const stamp = (v) => {
    const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/.exec(String(v || ''));
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]) + (Number(m[4]) / 1000);
  };
  let current = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const timing = /(\S+)\s+-->\s+(\S+)/.exec(line);
    if (timing) {
      if (current) cues.push(current);
      current = { start: stamp(timing[1]), end: stamp(timing[2]), text: '' };
      continue;
    }
    if (current && line.trim() && !/^(WEBVTT|NOTE|STYLE|REGION)/.test(line)) {
      current.text += `${current.text ? ' ' : ''}${line.replace(/<[^>]+>/g, '').trim()}`;
    }
  }
  if (current) cues.push(current);
  return cues.filter((c) => c.start !== null && c.text);
}

// Timestamp intelligence (evidence review Dec 27 §4/§7): chapters
// and subtitle keyword windows are the relevance signal; heatmap
// is engagement, used ONLY as a tie-break inside a chosen chapter.
// Pure; returns { startSec, reason } and always falls back to the
// Phase 1 rule (soundbite: verified line time; muted: 10s in).
function chooseClipStartSec({ info = null, subtitles = null, query = '', quote = '', clipDur = 8, duration = 0, soundbite = false, sourceStartSec = 0 } = {}) {
  const dur = Number(duration) || Number(info?.duration) || 0;
  const maxStart = Math.max(0, dur - clipDur - 0.5);
  const clamp = (v) => Math.max(0, Math.min(maxStart, Number(v) || 0));
  const fallback = soundbite
    ? { startSec: clamp(sourceStartSec), reason: 'soundbite verified line time' }
    : { startSec: dur > 10 + clipDur ? 10 : 0, reason: 'fallback 10s intro skip' };
  try {
    const wanted = clipTokens(`${quote} ${query}`);
    if (!wanted.size) return fallback;
    const scoreText = (text) => {
      const have = clipTokens(text);
      let score = 0;
      for (const w of wanted) if (have.has(w)) score += 1;
      return score;
    };
    // Subtitle keyword window: strongest moment signal (ASR text),
    // and for a soundbite the quote itself. Require >=2 shared
    // tokens (or >=1 for a short quote) so one generic word never
    // moves the cut.
    const cues = Array.isArray(subtitles) ? subtitles : parseVttCues(subtitles);
    let bestCue = null;
    for (const cue of cues) {
      const score = scoreText(cue.text);
      if (score >= 2 && (!bestCue || score > bestCue.score)) bestCue = { ...cue, score };
    }
    if (bestCue && bestCue.start <= maxStart) {
      return { startSec: clamp(bestCue.start), reason: `subtitle keyword window (${bestCue.score} tokens)` };
    }
    // Chapter whose title matches the shot; heatmap peak inside
    // that chapter breaks the tie, never selects on its own.
    const chapters = Array.isArray(info?.chapters) ? info.chapters : [];
    let bestChapter = null;
    for (const chapter of chapters) {
      const score = scoreText(chapter?.title);
      if (score >= 1 && (!bestChapter || score > bestChapter.score)) {
        bestChapter = { start: Number(chapter.start_time) || 0, end: Number(chapter.end_time) || dur, score };
      }
    }
    if (bestChapter && bestChapter.start <= maxStart) {
      let start = bestChapter.start + 1;
      const heat = Array.isArray(info?.heatmap) ? info.heatmap : [];
      let peak = null;
      for (const slice of heat) {
        const s = Number(slice?.start_time);
        if (!Number.isFinite(s) || s < bestChapter.start || s > bestChapter.end - clipDur) continue;
        if (!peak || Number(slice.value) > Number(peak.value)) peak = slice;
      }
      if (peak) start = Number(peak.start_time);
      return { startSec: clamp(start), reason: `chapter match (${bestChapter.score} tokens)${peak ? ' + heatmap tie-break' : ''}` };
    }
  } catch { /* fail open to Phase 1 rule */ }
  return fallback;
}

// Pool ranking (Dec 27): dedupe by video ID (not just URL — the
// same video under watch/youtu.be/shorts URLs is one candidate),
// drop near-duplicate titles, rank by metadata ALREADY in the
// plan (no extra extractions: extraction is the rate-limited
// spend), and greedily diversify channels so one channel's block
// or style cannot fill the whole pool. Pure; returns <=8 entries.
function rankYoutubeCandidates(entries, { limit = 8 } = {}) {
  const seenIds = new Set();
  const seenTitles = new Set();
  const scored = [];
  (Array.isArray(entries) ? entries : []).forEach((entry, index) => {
    const url = String(typeof entry === 'string' ? entry : entry?.url || '').trim();
    if (!url) return;
    const id = normalizeYoutubeVideoId(url);
    if (id && seenIds.has(id)) return;
    if (id) seenIds.add(id);
    const title = String(typeof entry === 'object' ? entry?.title || '' : '');
    const channel = String(typeof entry === 'object' ? entry?.channel || entry?.uploader || '' : '').toLowerCase();
    const entryDur = Number(typeof entry === 'object' ? entry?.duration || entry?.durationSec : 0) || 0;
    // Near-duplicate titles (reuploads of the same footage):
    // token-set overlap >=80% AND corroborating metadata (same
    // channel, or same known duration). Identical titles alone
    // prove nothing — distinct uploads share titles, and deduping
    // them would destroy the fallback pool the streak ladder
    // depends on.
    const titleTokens = clipTokens(title);
    if (titleTokens.size >= 3) {
      for (const seen of seenTitles) {
        const shared = [...titleTokens].filter((w) => seen.tokens.has(w)).length;
        const corroborated = (channel && seen.channel === channel)
          || (entryDur > 0 && seen.duration > 0 && Math.abs(entryDur - seen.duration) <= 2);
        if (corroborated && shared / Math.min(titleTokens.size, seen.tokens.size) >= 0.8) return;
      }
      seenTitles.add({ tokens: titleTokens, channel, duration: entryDur });
    }
    const hay = `${title} ${channel}`.toLowerCase();
    let score = -index * 0.01; // plan order is a weak prior
    if (/\bofficial\b|trailer|teaser/.test(hay)) score += 3;
    if (/\bnews\b|bbc|reuters|associated press|\bap\b|sky news|euronews/.test(hay)) score += 2;
    if (/creative commons|cc by|cc0|public domain/.test(hay)) score += 2;
    if (/reaction|compilation|top \d+|ranking|tier list|podcast|interview|explained|review/.test(hay)) score -= 2;
    const dur = Number(typeof entry === 'object' ? entry?.duration || entry?.durationSec : 0) || 0;
    if (dur >= 30 && dur <= 480) score += 2;
    else if (dur > 900) score -= 3;
    scored.push({ entry, url, id, channel, score });
  });
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  const channelCounts = new Map();
  const rest = [...scored];
  while (picked.length < limit && rest.length) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    rest.forEach((cand, i) => {
      const penalty = cand.channel ? (channelCounts.get(cand.channel) || 0) * 1.5 : 0;
      if (cand.score - penalty > bestScore) { bestScore = cand.score - penalty; bestIdx = i; }
    });
    const [chosen] = rest.splice(bestIdx, 1);
    picked.push(chosen.entry);
    if (chosen.channel) channelCounts.set(chosen.channel, (channelCounts.get(chosen.channel) || 0) + 1);
  }
  return picked;
}

// Frame-signal gate (Dec 27): reject a trimmed clip that is
// essentially black or frozen for its whole window (title cards,
// logo stings, dead feeds) using ffmpeg blackdetect/freezedetect
// on the 8-12s trim — cheap, bounded, fail-open on any probe
// error. Conservative thresholds: a legit static palace/train
// shot must never be rejected, so only near-total black/freeze
// fails. The SOURCE is retained for other shots (different
// window/query may be fine); only this window is rejected.
async function probeClipFrameSignals(filePath, { signal, timeoutMs = 20000, runFn = runProcess } = {}) {
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return { ok: true, reason: 'ffmpeg unavailable — gate skipped (fail-open)' };
  let stderrText = '';
  try {
    await runFn(ffmpegBin, [
      '-v', 'info', '-i', filePath,
      '-vf', 'blackdetect=d=0.5:pix_th=0.10,freezedetect=n=-50dB:d=2',
      '-an', '-f', 'null', '-',
    ], {
      timeoutMs, signal, label: 'ffmpeg clip frame-signal gate', logOutput: false,
      onStderrLine: (line) => { stderrText += `${line}\n`; },
    });
  } catch (error) {
    return { ok: true, reason: `frame gate probe failed (${error.message}) — fail-open` };
  }
  const probe = await ffmpeg.probeVideo(filePath).catch(() => null);
  const duration = Number(probe?.duration) || 0;
  if (!duration) return { ok: true, reason: 'duration unknown — gate skipped (fail-open)' };
  let blackSec = 0;
  for (const m of stderrText.matchAll(/black_duration:([\d.]+)/g)) blackSec += Number(m[1]) || 0;
  let freezeSec = 0;
  for (const m of stderrText.matchAll(/freeze_duration:\s*([\d.]+)/g)) freezeSec += Number(m[1]) || 0;
  // freezedetect also reports an open freeze at EOF without a
  // duration line; a freeze_start with no matching end counts to EOF.
  const freezeStarts = [...stderrText.matchAll(/freeze_start:\s*([\d.]+)/g)].length;
  const freezeEnds = [...stderrText.matchAll(/freeze_end:/g)].length;
  if (freezeStarts > freezeEnds) {
    const lastStart = [...stderrText.matchAll(/freeze_start:\s*([\d.]+)/g)].pop();
    if (lastStart) freezeSec += Math.max(0, duration - Number(lastStart[1]));
  }
  const blackRatio = blackSec / duration;
  const freezeRatio = Math.min(1, freezeSec / duration);
  if (blackRatio >= 0.7) return { ok: false, reason: `black frames ${(blackRatio * 100).toFixed(0)}% of clip`, blackRatio, freezeRatio };
  if (freezeRatio >= 0.95) return { ok: false, reason: `frozen frames ${(freezeRatio * 100).toFixed(0)}% of clip`, blackRatio, freezeRatio };
  return { ok: true, reason: 'frame signals ok', blackRatio, freezeRatio };
}

// CLIP/SigLIP relevance (Dec 27): onnxruntime is present in the
// venv but there is NO model and no transformers/torch; a ViT-B/32
// ONNX model is ~600MB per worker plus uncalibrated thresholds.
// Shipping that unvalidated to every production worker would risk
// disk/startup/rejecting good clips. So: env-gated status only —
// MUSE_CLIP_RELEVANCE=1 without MUSE_CLIP_MODEL_PATH logs why and
// fails open to title/token gates + frame-signal gate. Revisit
// with a labelled calibration set (>=50 clips) before enabling.
function clipRelevanceStatus(env = process.env) {
  if (!envFlag('MUSE_CLIP_RELEVANCE', false, env)) return { enabled: false, reason: 'disabled (default; frame-signal + token gates active)' };
  const modelPath = String(env.MUSE_CLIP_MODEL_PATH || '').trim();
  if (!modelPath || !fs.existsSync(modelPath)) {
    return { enabled: false, reason: 'MUSE_CLIP_RELEVANCE=1 but no MUSE_CLIP_MODEL_PATH model on disk — failing open to token/frame gates' };
  }
  return { enabled: false, reason: 'model present but scorer not yet calibrated/validated — failing open (see Phase 2 report)' };
}

// Run the frame gate for one trimmed clip. Returns true to
// accept. Kill-switch + test seam + fail-open on any error.
async function clipFrameGateAccepts(destPath, ctx, label) {
  if (!envFlag('MUSE_DOCUMENTARY_FRAME_GATE', true, ctx?.env || process.env)) return true;
  try {
    const gateFn = ctx?.overrides?.frameGateFn || probeClipFrameSignals;
    const verdict = await ffmpegSemaphore.run(() => gateFn(destPath, {
      signal: ctx?.signal,
      timeoutMs: ctx?.budgets?.frameGateTimeoutMs || 20000,
    }), { signal: ctx?.signal });
    if (verdict && verdict.ok === false) {
      log.info(`[documentary] Clip REJECTED by frame gate${label}: ${verdict.reason} — trying the next candidate (source retained for other shots)`);
      return false;
    }
    return true;
  } catch (error) {
    log.info(`[documentary] Frame gate error${label} (${error.message}) — fail-open, clip accepted`);
    return true;
  }
}

// Commons API, direct browsing of Commons (not a search engine):
// generator=search over the File: namespace with filetype:video,
// videoinfo with url/size/mime/derivatives. A non-200 or a bad payload
// is a miss. A 429 stops Commons for the build (PDF discipline).
// Short general Commons query (Armughan Dec 29): 1-2 words,
// subject head / subject class only. Dec 31 Phase 1: the intitle:
// rung is DELETED (77% zero of 133 logged intitle searches) — an
// intitle: prefix is stripped to the plain word, never sent.
// OR-groups and long phrases are cut to the first 2 words.
function normalizeCommonsQuery(query) {
  const parts = String(query || '').trim().split(/\s+/).filter(Boolean)
    .map((w) => w.replace(/^intitle:/i, ''));
  const plain = parts.filter((w) => !/^(OR|AND|NOT)$/i.test(w) && !w.includes(':'));
  return plain.slice(0, 2).join(' ') || 'wildlife';
}

// Commons search (clip-supply fix). Diagnosis: NOT IP throttling
// (zero 429/403) — CirrusSearch busy is HTTP-200 server
// load-shedding on 57-75% of attempts plus a ~5s/call egress
// floor. The old shape multiplied that: per-call 12s timeouts
// stacked (search ~24s), any API error counted as busy, busy
// retries re-ran the whole search, the gateway (which answered
// during busy) was never tried on busy, and the semaphore was
// held through retry sleeps. Now:
//  - ONE deadline per search covering search + videoinfo + busy
//    retries + gateway fallback, with a gateway reserve inside it;
//  - error classification BY CODE (only cirrussearch-too-busy /
//    maxlag are busy; other codes are plain failures);
//  - busy in videoinfo retries ONLY videoinfo (titles retained);
//  - busy exhaustion falls back to the gateway inside the deadline;
//  - timeout does NOT fall back to gateway with no time left
//    (that just stacked a second timeout — bug8);
//  - each attempt runs under the Commons semaphore, retry sleeps
//    happen OUTSIDE it;
//  - a failed (non-empty, non-busy) result is flagged
//    commonsFailed so callers never negative-cache it as empty.
function commonsFailedEmpty() {
  const empty = [];
  Object.defineProperty(empty, 'commonsFailed', { value: true, enumerable: false });
  return empty;
}
async function searchCommonsVideos(query, { signal, timeoutMs, fetchFn, sleepFn, ctx = null, semaphore = null } = {}) {
  const totalMs = Math.max(1000, Number(timeoutMs) || 24000);
  const deadlineAt = Date.now() + totalMs;
  const remainingMs = () => deadlineAt - Date.now();
  const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const runAttempt = async (fn) => {
    if (!semaphore) return fn();
    try {
      return await semaphore.run(fn, { signal, deadlineAt });
    } catch (error) {
      if (error?.semaphoreAcquireAborted) {
        const timeoutError = new Error(`Commons search timed out queued for "${query}"`);
        timeoutError.commonsSearchTimeout = true;
        throw timeoutError;
      }
      throw error;
    }
  };
  let lastBusy = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await runAttempt(() => searchCommonsVideosOnce(query, {
        signal, fetchFn, ctx, deadlineAt, sleepFn: sleep,
      }));
    } catch (error) {
      if (error?.pdfSourceStopped) throw error;
      if (signal?.aborted) throw error;
      if (!error?.commonsSearchBusy) throw error;
      lastBusy = error;
      // Gateway reserve: stop primary retries while enough of the
      // single deadline remains for the gateway to answer.
      const gatewayReserveMs = Math.min(9000, Math.max(3000, totalMs * 0.35));
      if (attempt >= 2 || remainingMs() <= gatewayReserveMs) break;
      const delayMs = Math.min(1500 * (attempt + 1), Math.max(0, remainingMs() - gatewayReserveMs));
      if (delayMs <= 0) break;
      log.info(`[documentary] Commons search busy for "${query}" — retry ${attempt + 2}/3 in ${delayMs}ms (single ${totalMs}ms deadline, gateway reserve kept)`);
      await sleep(delayMs);
      if (signal?.aborted) throw signal.reason || lastBusy;
    }
  }
  // Busy exhaustion -> gateway fallback inside the same deadline.
  // The gateway answered during CirrusSearch busy in diagnosis;
  // never trying it on busy threw away that supply.
  if (lastBusy && remainingMs() > 1500 && !ctx?.commonsGatewayFailed) {
    try {
      const headers = { 'User-Agent': WIKIMEDIA_USER_AGENT, 'Accept-Encoding': 'gzip', Connection: 'close' };
      const videos = await runAttempt(() => searchCommonsGatewayVideos(normalizeCommonsQuery(query), {
        headers, signal, fetchImpl: fetchFn || fetch,
        startedAt: deadlineAt - totalMs, query, deadlineAt,
      }));
      log.info(`[documentary] Commons busy exhausted for "${query}" — gateway fallback returned ${videos.length} video(s)`);
      return videos;
    } catch (error) {
      if (error?.pdfSourceStopped || signal?.aborted) throw error;
      log.info(`[documentary] Commons gateway fallback on busy failed for "${query}": ${error.message} — reporting busy`);
    }
  }
  throw lastBusy || new Error(`Commons search failed for "${query}"`);
}

const COMMONS_GATEWAY_BASE = 'https://api.wikimedia.org/core/v1/commons';

async function searchCommonsGatewayVideos(shortQuery, { headers, signal, timeoutMs, fetchImpl, startedAt, query, deadlineAt = 0 }) {
  const deadline = deadlineAt || (Date.now() + Math.max(1000, Number(timeoutMs) || 12000));
  const remainingMs = () => deadline - Date.now();
  if (remainingMs() <= 0) {
    const timeoutError = new Error(`Commons gateway timed out for "${query}" (single search deadline)`);
    timeoutError.commonsSearchTimeout = true;
    throw timeoutError;
  }
  const searchUrl = `${COMMONS_GATEWAY_BASE}/search/page?q=${encodeURIComponent(`filetype:video ${shortQuery}`)}&limit=12`;
  let res;
  try {
    res = await fetchImpl(searchUrl, { headers, signal: pdfTimeoutSignal(signal, remainingMs()) });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      const timeoutError = new Error(`Commons gateway timed out for "${query}"`);
      timeoutError.commonsSearchTimeout = true;
      throw timeoutError;
    }
    const err = new Error(`Commons gateway failed for "${query}": ${error.message}`);
    err.commonsSearchFailed = true;
    throw err;
  }
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    if (res.status === 429 || res.status === 403) throw pdfSourceStoppedError('wikimedia', `gateway HTTP ${res.status}`);
    const err = new Error(`Commons gateway HTTP ${res.status} for "${query}"`);
    err.commonsSearchFailed = true;
    throw err;
  }
  let data;
  try { data = await res.json(); } catch { return commonsFailedEmpty(); }
  const titles = (Array.isArray(data?.pages) ? data.pages : [])
    .map((row) => String(row?.key || row?.title || '').trim())
    .filter((t) => t.startsWith('File:'))
    .slice(0, 8);
  // File metadata in parallel (bounded): serial 8 x ~5s egress
  // calls blew every deadline; the gateway search already paid
  // the relevance cost.
  const fetchFile = async (title) => {
    if (remainingMs() <= 0) return null;
    try {
      const fileUrl = `${COMMONS_GATEWAY_BASE}/file/${encodeURIComponent(title)}`;
      const fileRes = await fetchImpl(fileUrl, { headers, signal: pdfTimeoutSignal(signal, remainingMs()) });
      if (!fileRes.ok) { try { await fileRes.body?.cancel(); } catch { /* ignore */ } return null; }
      const payload = await fileRes.json();
      const orig = payload?.original || {};
      const duration = Number(orig.duration) || 0;
      const url = String(orig.url || '').trim();
      if (orig.mediatype !== 'VIDEO' || !/^https?:\/\//i.test(url)) return null;
      if (duration > 0 && duration < 3) return null;
      if (duration > MAX_COMMONS_CLIP_DURATION_SEC) return null;
      return {
        url,
        title: title.replace(/^File:/, '').replace(/_/g, ' '),
        duration,
        width: Number(orig.width) || 0,
        height: Number(orig.height) || 0,
        mime: String(orig.mediatype || 'video/webm'),
        source: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_')).replace(/%3A/gi, ':')}`,
        viaGateway: true,
        categories: [],
      };
    } catch { return null; }
  };
  const videos = [];
  for (let i = 0; i < titles.length; i += 4) {
    const batch = await Promise.all(titles.slice(i, i + 4).map(fetchFile));
    for (const video of batch) if (video) videos.push(video);
    if (videos.length >= 4) break;
  }
  log.info(`[documentary] Commons gateway fallback for "${query}": ${videos.length} video(s) in ${Date.now() - startedAt}ms`);
  return videos;
}

async function searchCommonsVideosOnce(query, { signal, timeoutMs, fetchFn, ctx = null, deadlineAt = 0, sleepFn = null } = {}) {
  const fetchImpl = fetchFn || fetch;
  const startedAt = Date.now();
  const deadline = deadlineAt || (startedAt + Math.max(1000, Number(timeoutMs) || 24000));
  const remainingMs = () => deadline - Date.now();
  // Light list=search first (srnamespace=6 File:, srlimit=20,
  // documented filetype:video), then ONE videoinfo+categories
  // call for the top titles only. Gateway fallback on DNS/
  // connection/502/504 (not on timeout with no time left, not on
  // busy — busy is the caller's retry/gateway decision), sticky
  // for the build once primary DNS is broken.
  const headers = {
    'User-Agent': WIKIMEDIA_USER_AGENT,
    'Accept-Encoding': 'gzip',
    Connection: 'close',
  };
  const shortQuery = normalizeCommonsQuery(query);
  if (ctx?.commonsPrimaryFailed) {
    return await searchCommonsGatewayVideos(shortQuery, {
      headers, signal, fetchImpl, startedAt, query, deadlineAt: deadline,
    });
  }
  const fetchJson = async (api, label) => {
    if (remainingMs() <= 0) {
      const timeoutError = new Error(`Commons search timed out after ${Date.now() - startedAt}ms for "${query}" (single deadline)`);
      timeoutError.commonsSearchTimeout = true;
      throw timeoutError;
    }
    let res;
    try {
      res = await fetchImpl(api, { headers, signal: pdfTimeoutSignal(signal, remainingMs()) });
    } catch (error) {
      if (signal?.aborted) throw error;
      const elapsedMs = Date.now() - startedAt;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        log.info(`[documentary] Commons video search TIMED OUT for "${query}" after ${elapsedMs}ms`);
        const timeoutError = new Error(`Commons search timed out after ${elapsedMs}ms for "${query}"`);
        timeoutError.commonsSearchTimeout = true;
        throw timeoutError;
      }
      log.info(`[documentary] Commons video search failed for "${query}" after ${elapsedMs}ms: ${error.message}`);
      const netErr = new Error(`Commons ${label} network failure for "${query}": ${error.message}`);
      netErr.commonsSearchFailed = true;
      netErr.commonsGatewayEligible = true;
      throw netErr;
    }
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (res.status === 429 || res.status === 403) throw pdfSourceStoppedError('wikimedia', `HTTP ${res.status}`);
      log.info(`[documentary] Commons ${label} for "${query}" returned HTTP ${res.status} after ${Date.now() - startedAt}ms — moving on`);
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        const gwErr = new Error(`Commons ${label} HTTP ${res.status} for "${query}"`);
        gwErr.commonsSearchFailed = true;
        gwErr.commonsGatewayEligible = true;
        throw gwErr;
      }
      // Other HTTP errors are failures, not true-empty results:
      // flagged so negative/empty caches never record them.
      return null;
    }
    let data;
    try { data = await res.json(); } catch { return null; }
    if (data?.error) {
      const code = String(data.error.code || 'unknown');
      const classification = clipSupply.classifyCommonsApiError(code);
      const err = new Error(`Commons search error for "${query}": ${code} ${String(data.error.info || '').slice(0, 120)}`);
      if (classification === 'busy') err.commonsSearchBusy = true;
      else err.commonsSearchFailed = true;
      err.commonsErrorCode = code;
      throw err;
    }
    return data;
  };
  const gatewayOrThrow = async (error) => {
    if (error?.pdfSourceStopped || error?.commonsSearchBusy || signal?.aborted) throw error;
    // Gateway only when it can still answer inside the deadline:
    // DNS/connection/502-504 with time left. A timeout that ate
    // the deadline rethrows typed (bug8 — no stacked timeout).
    if (error?.commonsGatewayEligible && remainingMs() > 1500) {
      if (ctx) ctx.commonsPrimaryFailed = true;
      return await searchCommonsGatewayVideos(shortQuery, {
        headers, signal, fetchImpl, startedAt, query, deadlineAt: deadline,
      });
    }
    throw error;
  };
  let searchData;
  try {
    const searchApi = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&list=search'
      + `&srsearch=${encodeURIComponent(`filetype:video ${shortQuery}`)}`
      + '&srnamespace=6&srlimit=12&srprop=&maxlag=30';
    searchData = await fetchJson(searchApi, 'search');
  } catch (error) {
    return gatewayOrThrow(error);
  }
  if (!searchData) return commonsFailedEmpty();
  const titles = (searchData?.query?.search || [])
    .map((r) => String(r?.title || '').trim()).filter(Boolean).slice(0, 12);
  if (!titles.length) {
    log.info(`[documentary] Commons video search for "${query}": 0 video(s) in ${Date.now() - startedAt}ms`);
    return [];
  }
  const infoApi = 'https://commons.wikimedia.org/w/api.php?action=query&format=json'
    + `&titles=${encodeURIComponent(titles.join('|'))}`
    + '&prop=videoinfo%7Ccategories&viprop=url%7Csize%7Cmime%7Cderivatives&viurlwidth=1280&cllimit=5&clshow=!hidden&maxlag=30';
  let infoData = null;
  // Busy in videoinfo retries ONLY videoinfo (titles retained) —
  // re-running the search re-pays CirrusSearch busy roulette.
  for (let infoAttempt = 0; infoAttempt < 2; infoAttempt += 1) {
    try {
      infoData = await fetchJson(infoApi, 'videoinfo');
      break;
    } catch (error) {
      if (error?.commonsSearchBusy && infoAttempt === 0 && remainingMs() > 4000) {
        log.info(`[documentary] Commons videoinfo busy for "${query}" — retrying videoinfo only (search titles retained)`);
        await (sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms))))(1000);
        continue;
      }
      return gatewayOrThrow(error);
    }
  }
  if (!infoData) return commonsFailedEmpty();
  const pages = Object.values(infoData?.query?.pages || {});
  // Preserve search relevance order (pages object is unordered).
  const byTitle = new Map(pages.map((p) => [String(p.title || ''), p]));
  const videos = titles.map((t) => byTitle.get(t)).filter(Boolean)
    .map((p) => pickCommonsVideo(p)).filter(Boolean);
  log.info(`[documentary] Commons video search for "${query}": ${videos.length} video(s) in ${Date.now() - startedAt}ms`);
  return videos;
}

// Pure: pick the best playable file for one Commons API page. Prefers
// a 720p/1080p transcode, then the largest derivative, then the
// original file. ffmpeg re-encodes webm/ogv/mov, so the container does
// not matter — only that the file is a real video of usable size.
// A file longer than MAX_COMMONS_CLIP_DURATION_SEC is never a 7-12s
// cut: the 5-min GTA VI test downloaded two 69-minute speeches
// (140 MB each) for a 7s shot, then failed the frame-count probe —
// the whole file has to download before the trim, so long files are
// rejected here, before any byte is fetched.
const MAX_COMMONS_CLIP_DURATION_SEC = 600;
function pickCommonsVideo(page) {
  const vi = Array.isArray(page?.videoinfo) ? page.videoinfo[0] : null;
  if (!vi || !vi.url || !/^https?:\/\//i.test(vi.url)) return null;
  const duration = Number(vi.duration) || 0;
  if (duration > 0 && duration < 3) return null;
  if (duration > MAX_COMMONS_CLIP_DURATION_SEC) return null;
  const derivatives = (Array.isArray(vi.derivatives) ? vi.derivatives : [])
    .filter((d) => d && /^https?:\/\//i.test(d.src) && Number(d.width) > 0);
  // Smallest sufficient derivative: >=1280w (720p-class) smallest
  // first — the old widest-HD pick downloaded 1920w files for a
  // 720p-sufficient cut and burned the Commons slice on bytes.
  // Below HD, widest available (quality floor, disclosed by the
  // probed size in the landed log). Size breaks width ties.
  const hd = derivatives.filter((d) => d.width >= 1280)
    .sort((a, b) => (a.width - b.width) || ((Number(a.size) || Infinity) - (Number(b.size) || Infinity)))[0];
  const best = hd || derivatives.sort((a, b) => b.width - a.width)[0];
  const url = best ? best.src : vi.url;
  return {
    url,
    title: String(page.title || '').replace(/^File:/, ''),
    duration,
    width: Number(best?.width || vi.width) || 0,
    height: Number(best?.height || vi.height) || 0,
    mime: String(vi.mime || ''),
    sizeBytes: Number(best?.size || vi.size) || 0,
    source: String(vi.descriptionurl || url),
    categories: (Array.isArray(page.categories) ? page.categories : [])
      .map((c) => String(c?.title || '').replace(/^Category:/, '')).filter(Boolean),
  };
}

// yt-dlp, direct URL only, ONE attempt (PDF §5-6, minus the
// excluded impersonation flags). YouTube muted candidates use
// --download-sections for the candidate window range (his
// go-ahead Dec 31; span covers primary + one alternate window,
// see clipSupply.youtubeSectionPlan) instead of downloading the
// full file to cut 8-12s. Leonida's audio-only section trap is
// closed by construction here: muted section downloads are
// video-only formats (no audio track to slip through alone) and
// every landed file is ffprobe-verified for a video stream at
// download time below — an audio-only resolve is deleted and
// re-sourced, never shipped. Soundbites stay FULL download
// (phrase alignment needs audio context; merged section is the
// historical trap). Commons stays full derivative download
// (already size-capped). Format, by source — the PDF's literal §6 command
// `-f "best[height<=720]"` CANNOT be followed literally for
// YouTube any more (verified live Dec 5 2026): YouTube serves NO
// combined formats for the GTA VI trailer — DASH video-only +
// audio-only only — so `best[height<=720]` matches nothing and the
// download fails with "Requested format is not available". The
// closest faithful equivalent, same discipline (one file out, one
// attempt, ≤720p, no sections, no impersonation): best ≤720p video
// + best audio merged to one mp4. The old selector's
// `/b[height<=720]` fallback is deliberately NOT carried over —
// that fallback is what could resolve to an audio-only format when
// the video list was throttled. Commons FILE PAGES take the PDF's
// literal command (yt-dlp's wikimedia extractor lists real
// heights; verified live Dec 11 2026). A transcoded derivative URL
// does NOT work with it — the generic extractor reports unknown
// height and the selector matches nothing — which is why
// fetchCommonsClipPdf downloads the file page, not the derivative.
// No cookies, no playlist, no
// impersonation, no extractor-args, no ytsearch. Returns the actual
// raw file path, or null when nothing usable landed. A 429 /
// bot-check throws a pdfSourceStopped error so the caller stops
// that source for the build; a candidate 403 throws a
// pdfCandidate403 error so the caller marks this candidate dead,
// counts distinct 403s, and tries the next candidate. rawStem has
// NO extension: yt-dlp writes <stem>.<ext>.
async function downloadClipDirect(url, rawStem, { signal, timeoutMs, pythonBin, label = '', runProcessFn = runProcess, soundbite = false, ctx = null, onInfo = null, section = null, loadInfoJsonPath = '' } = {}) {
  const py = pythonBin || await resolvePython();
  const budgets = mediaBudgets();
  const isYoutube = /youtu\.?be/i.test(String(url || ''));
  const isWikimedia = /^https?:\/\/([^/]+\.)?(wikimedia\.org|wikipedia\.org)\//i.test(String(url || ''));
  const args = [
    '-m', 'yt_dlp',
    '--no-cookies',
    '--no-playlist',
    // Modest retries (evidence review Dec 27): a dead candidate
    // fails fast and is replaced; fragment retries ride out one
    // transient fragment failure without re-extracting. No
    // --limit-rate (folklore for 429 — it caps media bandwidth,
    // not extraction limits). Warnings stay ON: JS-runtime/GVS
    // warnings in stderr are taxonomy signals, not noise.
    '--retries', '1',
    '--fragment-retries', '2',
    '--concurrent-fragments', '1',
    '--socket-timeout', String(budgets.ytSocketTimeoutSec),
  ];
  if (isWikimedia) {
    // Without this, yt-dlp sends its default Chrome UA and
    // upload.wikimedia.org 403s the request (the Dec 9-10 Commons
    // clip failures). A descriptive UA is what Wikimedia's robot
    // policy asks for; it is not browser impersonation.
    args.push('--user-agent', WIKIMEDIA_USER_AGENT);
  }
  if (isYoutube) {
    // EJS JS challenges (evidence review Dec 27): only Deno is
    // enabled by default; Node >=22 must be named explicitly or
    // formats silently shrink. yt-dlp[default] EJS scripts are
    // in the venv; the runtime is this process's Node.
    const nodePath = process.execPath;
    if (nodePath && fs.existsSync(nodePath)) {
      args.push('--js-runtimes', `node:${nodePath}`);
      if (ctx && !ctx.jsRuntimeLogged) {
        ctx.jsRuntimeLogged = true;
        log.info(`[documentary] YouTube JS runtime: node (${nodePath}) via --js-runtimes for EJS challenge solving`);
      }
    } else {
      log.warn('[documentary] CONFIG BUG: no Node runtime found for yt-dlp EJS (--js-runtimes) — YouTube formats will shrink and 403s rise until fixed');
    }
    // Legitimate extractor-args only: one subtitle language,
    // never auto-translated tracks (rate-limited hardest).
    args.push('--extractor-args', 'youtube:skip=translated_subs;lang=en');
    args.push('--sleep-requests', '0.5');
    // Smallest sufficient format: >=720p preferred, capped
    // 1080p, -S res:720 sorts closest-to-720 first so a 720p
    // format wins over 1080p (bytes) and 1080p wins over 480p
    // (quality). Fallbacks below 720p only when nothing >=720p
    // exists — the probed height is logged at land time, so a
    // sub-720p land is disclosed, never silent.
    if (soundbite) {
      // Speech needs audio (the muted selector below cannot
      // serve a soundbite): H.264 <=720p video + best audio.
      args.push('-f', 'bv[vcodec^=avc][height<=720]+ba/bv[height<=720]+ba/b[height<=720]/b', '-S', 'res:720,proto,vcodec:h264,acodec:aac', '--merge-output-format', 'mp4');
    } else {
      // Muted (Jan 2 evening spec): H.264 <=720p video-only —
      // halves bytes, no merge, no audio-format 403s. Fallbacks
      // stay <=720p before any permissive tail; the landed file
      // is ffprobe-verified for a video stream, so an audio-only
      // resolve is rejected, never shipped.
      args.push('-f', 'bv[vcodec^=avc][height<=720]/bv[height<=720]/b[height<=720]/bv/b', '-S', 'res:720,proto,vcodec:h264');
    }
    // 32 MB cap (Jan 2 evening spec): a section download that
    // wants more than that is the wrong candidate for an 8-12s cut.
    args.push('--max-filesize', '33554432');
    if (section && !soundbite
      && Number.isFinite(Number(section.startSec)) && Number(section.endSec) > Number(section.startSec)) {
      // Candidate-window range only. No --force-keyframes-at-cuts
      // (re-encode of the span on a 1.5-core VM eats the saving);
      // the candidate trim re-cuts from the section raw and
      // vision checks the actual frames landed.
      args.push('--download-sections', `*${Number(section.startSec).toFixed(1)}-${Number(section.endSec).toFixed(1)}`);
    }
    // Duration pre-check (PDF §5: YouTube is brief shots only): a
    // 30-43 min video must never be fully downloaded for an 8s cut
    // (TC039 paid for three of them, then rejected each at the
    // duration bound). The filter reads the video's metadata
    // before any byte is fetched, so a long video is skipped, not
    // downloaded. Commons is NOT filtered here — its duration is
    // already capped by pickCommonsVideo from the API metadata, and
    // a direct file URL has no duration for the filter to read (it
    // would skip everything).
    args.push('--match-filter', `duration <= ${MAX_CLIP_DURATION_SEC}`);
    // Timestamp intelligence (Phase 2): info-json rides the SAME
    // invocation (no extra extraction — extraction is the
    // rate-limited spend) so chapters/heatmap can choose the trim
    // window. Soundbites also fetch en subtitles only, paced;
    // --ignore-errors keeps a subtitle 429 from killing an
    // otherwise-good download (produced-file + ffprobe gates
    // still decide success; taxonomy loss is acceptable here
    // because a bot-wall still yields no file -> candidate miss).
    if (envFlag('MUSE_DOCUMENTARY_TIMESTAMP_INTEL', true)) {
      args.push('--write-info-json');
      if (soundbite) {
        args.push('--write-subs', '--write-auto-subs', '--sub-langs', 'en', '--sub-format', 'vtt', '--sleep-subtitles', '5', '--ignore-errors');
      }
    }
  } else if (isWikimedia) {
    // Direct upload.wikimedia.org URLs (gateway/DNS fallback) AND
    // Commons file pages whose only format is .ogv/.webm without
    // height metadata: a height-filtered selector alone matches
    // NOTHING there (no-height format miss, clip-supply
    // diagnosis). Smallest >=720p capped 1080p where heights are
    // known; /best fallback lands the file; ffprobe + trim still
    // verify/normalize it.
    args.push('-f', 'best[height>=720][height<=1080]/best[height<=1080]/best', '--max-filesize', '104857600');
  } else {
    args.push('-f', 'best[height>=720][height<=1080]/best[height<=1080]/best');
  }
  args.push('-o', `${rawStem}.%(ext)s`, '--no-check-certificates');
  if (isYoutube && loadInfoJsonPath && fs.existsSync(loadInfoJsonPath)) {
    // Extraction cache hit (in-job): download from the cached
    // info-json instead of re-extracting (~35s + pacing saved).
    // Signed format URLs expire, so this is in-job only with a
    // short age cap at the call site; a stale-cache failure
    // falls back to a fresh extraction there.
    args.push('--load-info-json', loadInfoJsonPath);
  } else {
    args.push(url);
  }
  let stderrText = '';
  try {
    await runProcessFn(py, args, {
      timeoutMs: timeoutMs || budgets.ytDownloadTimeoutMs, signal,
      label: `yt-dlp direct clip${label}`,
      onStderrLine: (line) => { stderrText += `${line}\n`; },
    });
  } catch (error) {
    const text = `${error?.message || ''}\n${stderrText}`;
    const source = isYoutube ? 'youtube' : 'wikimedia';
    const detail = (text.split('\n').find((l) => /429|403|bot|unavailable|private|age|format|sabr|javascript/i.test(l)) || 'download failed').trim();
    if (pdfIsJsSolverWarningText(text)) {
      log.warn('[documentary] CONFIG WARNING: yt-dlp EJS JS challenge solving failed (runtime/solver version mismatch) — formats may be missing; update yt-dlp[default] in the venv or install Deno >=2.3');
    }
    const errorClass = pdfClassifyDownloadError(text);
    if (errorClass === 'config') {
      log.warn(`[documentary] CONFIG BUG: yt-dlp JS runtime/EJS problem (${detail}) — stopping ${source} for this build; fix the runtime, do not burn candidates`);
      const stopped = pdfSourceStoppedError(source, `JS runtime config: ${detail}`);
      stopped.pdfConfigError = true;
      throw stopped;
    }
    // IP/session wall: stop immediately, never hammer it.
    if (errorClass === 'stop') {
      throw pdfSourceStoppedError(source, detail);
    }
    // Permanent (this video only) or candidate (format/GVS/403):
    // the ladder blacklists this candidate; permanent does not
    // count toward the streak, candidate does.
    if (errorClass === 'permanent' || errorClass === 'candidate') {
      throw pdfCandidateError(source, detail, errorClass);
    }
    throw error;
  }
  if (pdfIsJsSolverWarningText(stderrText) && !(ctx && ctx.jsSolverWarned)) {
    if (ctx) ctx.jsSolverWarned = true;
    log.warn('[documentary] CONFIG WARNING: yt-dlp EJS JS challenge solving failed (runtime/solver version mismatch) — formats may be missing; update yt-dlp[default] in the venv or install Deno >=2.3');
  }
  // The produced file is <stem>.<ext> — find it (one file per stem).
  let produced = null;
  try {
    const dir = path.dirname(rawStem);
    const base = path.basename(rawStem);
    const files = fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.`) && /\.(mp4|webm|mkv|mov|m4v|ogv|ogg|avi|flv|ts)$/i.test(f)).sort();
    if (files.length) produced = path.join(dir, files[files.length - 1]);
  } catch { /* ignore */ }
  if (!produced) {
    // yt-dlp exited 0 but wrote nothing: the duration filter
    // skipped a too-long YouTube video, or the URL is unavailable.
    // Soundbite --ignore-errors can also land here after a real
    // block — classify stderr so a bot-wall still stops the
    // source instead of masquerading as a plain miss.
    const errorClass = pdfClassifyDownloadError(stderrText);
    if (errorClass === 'stop' || errorClass === 'config') {
      throw pdfSourceStoppedError(isYoutube ? 'youtube' : 'wikimedia',
        (stderrText.split('\n').find((l) => /bot|429|try again|javascript/i.test(l)) || 'blocked').trim());
    }
    if (errorClass === 'permanent' || errorClass === 'candidate') {
      throw pdfCandidateError(isYoutube ? 'youtube' : 'wikimedia', 'no file produced', errorClass);
    }
    log.info(`[documentary] Clip download produced no file${label} (${url}) — skipped (duration filter, unavailable, or blocked)`);
    return null;
  }
  let size = 0;
  try {
    size = fs.statSync(produced).size;
  } catch {
    return null;
  }
  if (size < 16384) return null;
  // PDF §7 verification AT DOWNLOAD TIME: a landed file must carry
  // a video stream — size alone is not proof. An audio-only file is
  // a FAILED download, not a landed clip: delete it, log the
  // rejection with the reason, and return null so the caller
  // re-sources from the fallback ladder. Never let an audio-only
  // file reach verifyClipFile as if it were a clip.
  let probe = null;
  try {
    probe = await ffmpeg.probeVideo(produced);
  } catch {
    probe = null;
  }
  if (!probe?.hasVideo) {
    const reason = probe ? 'audio-only / no video stream' : 'ffprobe could not read the file';
    log.info(`[documentary] Clip download REJECTED${label} (${url}): ${reason} (${size} bytes) — deleting, re-sourcing from the fallback ladder`);
    try { fs.rmSync(produced, { force: true }); } catch { /* ignore */ }
    return null;
  }
  // Hand extraction metadata to the caller for timestamp choice.
  // Fail-open: missing/corrupt info-json or subtitles simply
  // means the Phase 1 trim rule applies.
  if (onInfo && isYoutube) {
    try {
      let info = null;
      try { info = JSON.parse(fs.readFileSync(`${rawStem}.info.json`, 'utf8')); } catch { /* no info */ }
      if (!info && loadInfoJsonPath) {
        try { info = JSON.parse(fs.readFileSync(loadInfoJsonPath, 'utf8')); } catch { /* no info */ }
      }
      let subtitles = null;
      for (const suffix of ['.en.vtt', '.en-orig.vtt']) {
        try { subtitles = fs.readFileSync(`${rawStem}${suffix}`, 'utf8'); break; } catch { /* next */ }
      }
      if (info || subtitles) onInfo({ info, subtitles });
    } catch { /* fail open */ }
  }
  return produced;
}

// ffprobe verification (PDF §7): a real video stream, a sensible
// duration, real file size, frames present. Nothing else counts.
// A file longer than MAX_CLIP_DURATION_SEC is never a cut, and
// counting its frames decodes the whole file — the cap is enforced
// here so the 30s frame-count probe never times out on it.
const MAX_CLIP_DURATION_SEC = 900;
async function verifyClipFile(filePath, minDur) {
  let probe = null;
  try {
    probe = await ffmpeg.probeVideo(filePath);
  } catch {
    probe = null;
  }
  if (!probe?.hasVideo) return { ok: false };
  const duration = Number(probe.duration) || 0;
  // Duration bounds are checked BEFORE the frame count: counting
  // frames decodes the whole file, and a 69-minute file times out the
  // 30s probe (frames=0) — the 5-min test's Commons failure. A file
  // outside [minDur, MAX_CLIP_DURATION_SEC] can never be a cut.
  if (duration < Math.max(1.5, minDur) || duration > MAX_CLIP_DURATION_SEC) {
    return { ok: false, duration, frames: 0 };
  }
  const frames = await probeClipFramesGate(filePath, duration, probe);
  if (frames === 0) {
    return { ok: false, duration, frames: 0 };
  }
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch { /* ignore */ }
  if (size < 16384) {
    return { ok: false, duration, frames };
  }
  return { ok: true, duration, frames, width: Number(probe.width) || 0, height: Number(probe.height) || 0 };
}

// Frame count (PDF §7: "frames present") — but counting frames
// DECODES the whole file, and the probe caps at 30s: a valid
// 400-500s clip times out at frames=0 and is rejected AFTER paying
// the full download (CZ012: two such YouTube clips, rejected twice
// each). The PDF's check is a video stream + a sensible duration +
// a real file size — all three are already proven in verifyClipFile
// — and the trim step probes its 8-12s output, which is the real
// backstop for an undecodable file. So count frames only when the
// clip is short enough that the decode is cheap (<=120s); longer
// clips report an fps-based frame estimate for the log instead.
// Returns 0 only when frames were actually counted and came back
// empty (a corrupt clip).
async function probeClipFramesGate(filePath, duration, probe) {
  if (Number(duration) > 120) {
    return Math.round(Number(duration) * (Number(probe?.fps) || FPS));
  }
  return probeClipFrames(filePath);
}

// Commons title-vs-query gate (Dec 11 2026, Hitler 1-min test): the
// franchise gate passes every candidate in non-franchise niches, and
// the simplified/single-word retries drop the entity from the SEARCH
// — so "microphones" landed the Ivy Mike nuclear test in a Hitler
// speech shot and "liberation" landed a dance performance in an
// Auschwitz shot. A Commons candidate's title must share at least
// TWO real subject tokens with the ORIGINAL shot query. One token
// never suffices, however long: Dec 12 2026 audit of CR008/CR026/
// CR027/CR029 + the Princes in the Tower job found 64+ of 97 landed
// clips wrong-topic on a single shared word — "staircase" landed a
// Yosemite waterfall for the Tower of London, "Westminster" a Tube
// station, "Elizabeth" Elizabeth Warren, "Buckingham" Buckingham
// Palace for the Duke of Buckingham, "fortress" Petra. A name token
// alone cannot tell the right bearer from the wrong one; the second
// corroborating token (Westminster+Abbey, Traitors+Gate,
// Elizabeth+Windsor) is what does. Generic scene/role words never
// count toward the two. Replay of the five audited manifests under
// this rule: 22 of 157 clips kept, nearly all genuinely relevant;
// the rest fall through to the next candidate, YouTube, or a still.
// Pure; exported for tests.
const GENERIC_CLIP_TOKENS = new Set([
  'archival', 'photograph', 'photo', 'footage', 'video', 'film', 'speech',
  'speaking', 'microphones', 'microphone', 'podium', 'rally', 'crowd',
  'liberation', 'survivors', 'invasion', 'destruction', 'ruins', 'war',
  'world', 'germany', 'german', 'berlin', 'history', 'historical',
  'chancellor', 'president', 'minister', 'leader', 'party', 'government',
  'documentary', 'newsreel', 'test', 'performance', 'dance',
  // Scene/setting/role words (Dec 12 2026): these describe the kind
  // of shot, not its subject, so sharing one proves nothing.
  'staircase', 'portrait', 'gallery', 'interior', 'exterior', 'medieval',
  'fortress', 'apartments', 'apartment', 'windows', 'window',
  'illustration', 'examination', 'demolition', 'survival', 'visitors',
  'visitor', 'silhouette', 'display', 'legend', 'theory', 'suspicion',
  'reputation', 'chronicle', 'parliament', 'coronation', 'crown',
  'jewels', 'museum', 'royal', 'king', 'queen', 'prince', 'princes',
  // Collision fragments (Dec 14, 2026 — CZ025): words that completed
  // a two-token overlap for the WRONG bearer. "South Windsor, CT"
  // matched a Royal Lodge/Windsor Great Park shot on windsor+park;
  // "Elizabeth Warren … my family" matched a Queen Elizabeth Windsor
  // family shot on elizabeth+family. Park/family/aerial/panorama/
  // estate describe the kind of scene, and directional fragments
  // (south/north/great) are place-name pieces shared by countless
  // different places — none of them corroborate a subject.
  'park', 'family', 'aerial', 'panorama', 'estate',
  'south', 'north', 'east', 'west', 'great',
]);
// Place-conflict tokens: a title that locates itself in a country
// the query never mentions is a different place sharing a name
// fragment ("South Windsor, CT, USA"; "USA tomb of the unknown
// soldier" for a Buckingham Palace changing-of-the-guard shot).
// Reject unless the query itself names that country.
const PLACE_CONFLICT_TOKENS = new Set([
  'usa', 'australia', 'canada', 'india', 'pakistan', 'china', 'japan',
  'france', 'spain', 'italy', 'russia', 'ukraine', 'poland', 'hungary',
  'austria', 'bulgaria', 'croatia', 'serbia', 'greece', 'turkey',
  'egypt', 'nigeria', 'kenya', 'brazil', 'mexico', 'argentina', 'chile',
  'peru', 'colombia', 'indonesia', 'malaysia', 'thailand', 'vietnam',
  'korea', 'taiwan', 'philippines', 'bangladesh', 'nepal', 'srilanka',
  // Clip-supply fix: sub-national places that landed wrong-setting
  // clips (Assam elephants for a savanna shot, Siberian tigers for
  // Bengal, Alaska bears for Yellowstone...). A title locating
  // itself there conflicts unless the query names it (or its
  // parent country, below).
  'assam', 'kerala', 'karnataka', 'rajasthan', 'gujarat', 'sikkim',
  'uttarakhand', 'himachal', 'odisha', 'jharkhand', 'chhattisgarh',
  'bihar', 'haryana', 'punjab', 'bengal', 'kashmir', 'ladakh',
  'siberia', 'alaska', 'texas', 'california', 'arizona', 'nevada',
  'colorado', 'montana', 'wyoming', 'oregon', 'florida', 'hawaii',
  'scotland', 'wales', 'ireland', 'bavaria', 'saxony', 'catalonia',
  'andalusia', 'sicily', 'sardinia', 'crete', 'cyprus', 'malta',
]);
const PLACE_PARENT_COUNTRY = {
  assam: 'india', kerala: 'india', karnataka: 'india', rajasthan: 'india',
  gujarat: 'india', sikkim: 'india', uttarakhand: 'india', himachal: 'india',
  odisha: 'india', jharkhand: 'india', chhattisgarh: 'india', bihar: 'india',
  haryana: 'india', punjab: 'india', bengal: 'india', kashmir: 'india',
  ladakh: 'india', siberia: 'russia', alaska: 'usa', texas: 'usa',
  california: 'usa', arizona: 'usa', nevada: 'usa', colorado: 'usa',
  montana: 'usa', wyoming: 'usa', oregon: 'usa', florida: 'usa', hawaii: 'usa',
  scotland: 'britain', wales: 'britain', bavaria: 'germany', saxony: 'germany',
  catalonia: 'spain', andalusia: 'spain', sicily: 'italy', sardinia: 'italy',
  crete: 'greece',
};
function placeConflictInTitle(title, queryText) {
  const rawTitle = new Set(String(title || '').toLowerCase().normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean));
  const queryTokens = clipGateTokens(queryText || '');
  const rawQuery = new Set(String(queryText || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  for (const w of rawTitle) {
    if (!PLACE_CONFLICT_TOKENS.has(w)) continue;
    if (queryTokens.has(w) || rawQuery.has(w)) continue;
    const parent = PLACE_PARENT_COUNTRY[w];
    if (parent && (queryTokens.has(parent) || rawQuery.has(parent))) continue;
    return w;
  }
  return '';
}
// A soundbite must be the named speaker's own voice: the Commons
// title must name the speaker (surname token). Topic words alone
// ("artificial intelligence") landed Kamala Harris for an Elon Musk
// bite on 2026-12-11. Pure; exported for tests.
function speakerNamedInTitle(title, speaker) {
  const norm = (s) => String(s || '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const nameTokens = norm(speaker).filter((w) => w.length >= 3);
  if (nameTokens.length === 0) return true;
  const titleTokens = new Set(norm(title));
  return titleTokens.has(nameTokens[nameTokens.length - 1]);
}
// Subject synonyms for the gate/search (Dec 28): the canonical
// Hindenburg clip is titled "Zeppelin Explodes Scores Dead" —
// neither "hindenburg" nor "airship" appears, but its categories
// say "Hindenburg disaster". The gate now reads title + categories
// and expands a small subject-synonym map both ways. The two-token
// corroboration rule itself is unchanged (Dec 13 decision).
const CLIP_SUBJECT_SYNONYMS = {
  airship: ['zeppelin', 'dirigible', 'blimp'],
  zeppelin: ['airship', 'dirigible'],
  airplane: ['aircraft', 'aeroplane', 'plane'],
  aircraft: ['airplane', 'aeroplane'],
  locomotive: ['train', 'railway', 'railroad'],
  train: ['locomotive', 'railway'],
  ship: ['liner', 'vessel', 'steamer'],
  liner: ['ship', 'steamer'],
  automobile: ['car', 'motorcar'],
  car: ['automobile'],
  explosion: ['explodes', 'exploded', 'blast'],
  explodes: ['explosion'],
  disaster: ['crash', 'wreck'],
  crash: ['disaster', 'wreck'],
  photograph: ['camera', 'darkroom'],
  camera: ['photograph'],
  // Dec 29: subject-class synonyms so generic Commons clips can
  // corroborate a scene class (snowplow->railway snow clearing,
  // savanna->grassland wildlife) without loosening the exact tier.
  snowplow: ['snowplough', 'schneeschleuder', 'snow'],
  snowplough: ['snowplow', 'snow'],
  savanna: ['savannah', 'grassland', 'serengeti'],
  savannah: ['savanna', 'grassland'],
  wildlife: ['animal', 'animals', 'safari'],
  lion: ['lioness', 'pride'],
  elephant: ['elephants'],
  ocean: ['sea', 'waves', 'marine'],
  waves: ['ocean', 'sea', 'surf'],
  storm: ['thunderstorm', 'hurricane', 'cyclone'],
  mountain: ['alpine', 'peak', 'summit'],
  forest: ['woodland', 'jungle', 'rainforest'],
  desert: ['dunes', 'sahara'],
  river: ['stream', 'waterfall'],
  city: ['urban', 'skyline', 'street'],
  factory: ['industrial', 'plant', 'manufacturing'],
  rocket: ['spacecraft', 'launch', 'missile'],
  soldier: ['military', 'troops', 'army'],
  battle: ['combat', 'warfare'],
  king: ['royal', 'monarch', 'palace'],
  palace: ['castle', 'royal'],
  castle: ['palace', 'fortress'],
  volcano: ['eruption', 'lava'],
  eruption: ['volcano', 'lava'],
  earthquake: ['seismic', 'tremor'],
  fire: ['flames', 'wildfire', 'blaze'],
  snow: ['winter', 'snowfall', 'blizzard'],
  ice: ['glacier', 'frozen', 'arctic'],
  glacier: ['ice', 'arctic'],
  whale: ['whales', 'cetacean'],
  shark: ['sharks'],
  horse: ['horses', 'stallion'],
  dog: ['dogs', 'canine'],
  cat: ['cats', 'feline'],
  bird: ['birds', 'eagle', 'owl'],
  fish: ['fishing', 'marine'],
  mining: ['mine', 'miner'],
  bridge: ['viaduct'],
  tunnel: ['underground'],
  airport: ['runway', 'airfield'],
  harbour: ['harbor', 'port', 'dock'],
  harbor: ['harbour', 'port', 'dock'],
};
function clipGateTokens(text) {
  const stem = (w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
  return new Set(String(text || '').toLowerCase().normalize('NFKD')
    .replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4).map(stem));
}
function commonsTitleMatchesQuery(title, query, extraSignal = '') {
  const queryTokens = new Set([...clipGateTokens(query)]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w)));
  if (queryTokens.size === 0) return true;
  const titleTokens = clipGateTokens(`${title || ''} ${extraSignal || ''}`);
  const stemSyn = (syn) => (syn.length > 4 && syn.endsWith('s') ? syn.slice(0, -1) : syn);
  const overlaps = [...queryTokens].filter((w) => titleTokens.has(w)
    || (CLIP_SUBJECT_SYNONYMS[w] || []).some((syn) => titleTokens.has(stemSyn(syn))));
  // Dec 29 exact-tier leak: "Savanna Elephant big bull" landed
  // EXACT for a honey-badger scent shot and "Burning grassland"
  // exact for a jackal shot — two scene words made exact.
  // Scene-class tokens count at most ONCE toward exact, and at
  // least one overlap must be a non-scene subject/entity token.
  const nonSceneOverlaps = overlaps.filter((w) => !CLIP_SCENE_CLASS_TOKENS.has(w));
  const sceneOverlaps = overlaps.length - nonSceneOverlaps.length;
  const exactScore = nonSceneOverlaps.length + Math.min(1, sceneOverlaps);
  // A conflicting country in the title defeats a bare two-token
  // overlap; three or more corroborating subject tokens outvote it
  // (a legitimately on-topic clip that happens to name its country).
  if (overlaps.length < 3 && placeConflictInTitle(title, query)) return false;
  // Two corroborating subject tokens, always (see above), at
  // least one of them non-scene (Dec 29). A shot whose query
  // reduces to one subject token falls back to the next
  // candidate / YouTube / a still instead of landing a clip that
  // merely shares a name with the subject.
  return exactScore >= 2 && nonSceneOverlaps.length >= 1;
}

// Negative lexicon (Dec 29): fiction/game/animation/title-card
// material must never land as documentary footage — SW007 landed
// "The Wolverine – Extended Train Fight Scene" for a wolverine
// forest shot on a two-token overlap. A title naming these is
// rejected at BOTH tiers unless the query itself asks for it
// (a film/gaming niche naming movie/gameplay in its query).
const CLIP_NEGATIVE_TITLE_TOKENS = new Set([
  'movie', 'movies', 'trailer', 'gameplay', 'animation', 'animated',
  'cartoon', 'anime', 'fictional', 'fiction', 'cosplay', 'meme',
  'slideshow', 'screensaver', 'wallpaper', 'unboxing', 'review',
  'reaction', 'podcast', 'interview', 'trampoline',
  // Dec 31 Phase 1 (research junk that validation let through):
  // haul / tutorial / routine / compilation / ASMR angles are
  // never documentary footage of the subject.
  'haul', 'tutorial', 'routine', 'compilation', 'asmr', 'grwm',
  'vlog', 'challenge', 'prank',
  // Harness Dec 31: 'Edison - Electrocuting an Elephant.ogv'
  // was an exact candidate for an elephant-calf shot.
  'electrocuting', 'execution', 'slaughter', 'poaching',
]);
function clipTitleHasNegativeSignal(title, queryText) {
  // "top 5" listicle angle (Dec 31): phrase, not a single token.
  if (/\btop\s*\d+\b/i.test(String(title || ''))
    && !/\btop\s*\d+\b/i.test(String(queryText || ''))) return 'top-N';
  const queryTokens = clipGateTokens(queryText || '');
  const titleTokens = clipGateTokens(title || '');
  for (const w of titleTokens) {
    if (CLIP_NEGATIVE_TITLE_TOKENS.has(w) && !queryTokens.has(w)) return w;
  }
  return '';
}
// Scene-class vocabulary for the GENERIC tier (Dec 29 order:
// generic Commons clips allowed when the scene class matches).
// These words describe a class of scene a generic clip can
// honestly show; they never count toward the exact two-token
// gate (GENERIC_CLIP_TOKENS), but two of them corroborating in
// title+categories + one subject token = an honest generic.
const CLIP_SCENE_CLASS_TOKENS = new Set([
  'savanna', 'savannah', 'grassland', 'wildlife', 'safari', 'animal',
  'snow', 'winter', 'railway', 'railroad', 'train', 'locomotive',
  'ocean', 'sea', 'waves', 'storm', 'mountain', 'forest', 'desert',
  'river', 'city', 'urban', 'factory', 'industrial', 'rocket',
  'military', 'battle', 'palace', 'castle', 'volcano', 'fire',
  'ice', 'glacier', 'harbor', 'harbour', 'port', 'airport',
  'bridge', 'tunnel', 'mining', 'farm', 'field', 'beach', 'coast',
  'island', 'lake', 'valley', 'canyon', 'cliff', 'cave', 'jungle',
  'rainforest', 'tundra', 'arctic', 'prairie', 'wetland', 'marsh',
  'highway', 'traffic', 'construction', 'machinery', 'engine',
  'aircraft', 'airplane', 'ship', 'boat', 'sailing', 'fishing',
  'hunting', 'herd', 'flock', 'migration', 'sunrise', 'sunset',
  'night', 'aerial', 'landscape', 'nature', 'wilderness',
]);
const stemClipToken = (w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
function clipTokenHits(w, signalTokens) {
  return signalTokens.has(w)
    || (CLIP_SUBJECT_SYNONYMS[w] || []).some((syn) => signalTokens.has(stemClipToken(syn)));
}
// Gate tier for one Commons/pool candidate (Dec 29). Pure.
//  - 'exact': Dec 13 two-token corroboration (unchanged rule).
//  - 'generic': >=1 clipQuery subject token AND >=2 scene-class
//    tokens corroborating in title+categories, no negative
//    signal, no place conflict. Only accepted when the caller
//    allows generic (stockOk shot or the post-YouTube generic
//    rung) — never for soundbites/entity beats by default.
//  - '' : rejected.
function commonsGateTier(video, { clipQuery = '', query = '' } = {}) {
  const title = String(video?.title || '');
  const categories = (video?.categories || []).join(' ');
  if (clipTitleHasNegativeSignal(title, `${clipQuery} ${query}`)) return '';
  // Place conflict defeats BOTH tiers (an Assam elephant is not
  // savanna support footage); exact tier re-checks inside
  // commonsTitleMatchesQuery with its 3-token outvote.
  if (placeConflictInTitle(title, `${clipQuery} ${query}`)
    && !commonsTitleMatchesQuery(title, `${clipQuery} ${query}`, categories)) return '';
  const clipTokens = [...clipGateTokens(clipQuery)]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w));
  const signalTokens = clipGateTokens(`${title} ${categories}`);
  const clipHits = clipTokens.filter((w) => clipTokenHits(w, signalTokens));
  if (commonsTitleMatchesQuery(title, `${clipQuery} ${query}`, categories)
    && (!clipQuery || clipHits.length >= 1)) {
    // Category-entity corroboration also counts as exact: a
    // category naming the entity + another subject word.
    return 'exact';
  }
  const entity = clipTokens.find((w) => !CLIP_SCENE_CLASS_TOKENS.has(w)) || '';
  if (entity.length >= 6 && clipHits.some((w) => !CLIP_SCENE_CLASS_TOKENS.has(w))
    && (video?.categories || []).some((cat) => {
    const catTokens = clipGateTokens(cat);
    return catTokens.has(entity) && catTokens.size >= 2;
  }) && clipHits.length >= 1) return 'exact';
  if (clipHits.length >= 1) {
    const wantClass = new Set([...clipGateTokens(`${clipQuery} ${query}`)]
      .filter((w) => CLIP_SCENE_CLASS_TOKENS.has(w)
        || (CLIP_SUBJECT_SYNONYMS[w] || []).some((syn) => CLIP_SCENE_CLASS_TOKENS.has(stemClipToken(syn)))));
    const classHits = [...wantClass].filter((w) => clipTokenHits(w, signalTokens)
      || [...signalTokens].some((t) => CLIP_SCENE_CLASS_TOKENS.has(t)
        && (CLIP_SUBJECT_SYNONYMS[w] || []).includes(t)));
    // Also count scene-class tokens present in the signal that
    // the query's subject class implies via synonyms.
    const signalClass = [...signalTokens].filter((t) => CLIP_SCENE_CLASS_TOKENS.has(t));
    if (classHits.length >= 1 && signalClass.length >= 2) return 'generic';
    if (classHits.length >= 2) return 'generic';
  }
  return '';
}

// A soundbite trim can carry an audio stream that is effectively
// silent — a newsreel title card passes ffprobe but the viewer hears
// nothing where narration paused (Dec 11 2026 Hitler test: mean
// -66dB). Probe the trimmed bite's mean volume; below -42dB it is
// not speech and the candidate is rejected like any other miss.
async function probeAudioMeanDb(filePath, signal) {
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return null;
  let meanDb = null;
  try {
    await runProcess(ffmpegBin, ['-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'], {
      timeoutMs: 60 * 1000, signal, label: 'ffmpeg soundbite volume probe', logOutput: false,
      onStderrLine: (line) => {
        const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(String(line));
        if (m) meanDb = Number(m[1]);
      },
    });
  } catch { return null; }
  return meanDb;
}
const SOUNDBITE_MIN_MEAN_DB = -42;

// A soundbite must never cut in or out mid-sentence. Given the raw
// speech file, find a clipDur window whose START and END both land
// in a phrase dip (local RMS minimum) with real speech energy
// between, searching from baseStartSec (the verified line time, or
// 0) up to 60s ahead. Returns the absolute start second, or null
// when no clean window exists (caller keeps baseStartSec; the
// silent-bite gate still applies after the trim).
async function findSpeechPhraseStart(rawPath, clipDur, baseStartSec, signal) {
  const ffmpegBin = await ffmpeg.resolveBinary('ffmpeg');
  if (!ffmpegBin) return null;
  const base = Math.max(0, Number(baseStartSec) || 0);
  const wavPath = `${rawPath}.phrase.wav`;
  try {
    await runProcess(ffmpegBin, [
      '-v', 'error', '-y', '-ss', String(base), '-t', String(clipDur + 65),
      '-i', rawPath, '-vn', '-ac', '1', '-ar', '8000', wavPath,
    ], { timeoutMs: 60 * 1000, signal, label: 'ffmpeg soundbite phrase scan', logOutput: false });
    const buf = fs.readFileSync(wavPath);
    // Walk RIFF chunks to the real 'data' chunk (a bare indexOf can
    // hit the word inside metadata).
    let pcm = null;
    for (let off = 12; off + 8 <= buf.length;) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') { pcm = buf.subarray(off + 8, off + 8 + size); break; }
      off += 8 + size + (size % 2);
    }
    if (!pcm || pcm.length < 800) return null;
    const win = 400; // 50ms at 8kHz
    const rms = [];
    for (let i = 0; i + win * 2 <= pcm.length; i += win * 2) {
      let sum = 0;
      for (let j = 0; j < win; j += 1) { const v = pcm.readInt16LE(i + j * 2) / 32768; sum += v * v; }
      rms.push(Math.sqrt(sum / win));
    }
    if (rms.length < clipDur * 20 + 20) return null;
    const sm = rms.map((_, i) => {
      const a = rms.slice(Math.max(0, i - 1), i + 2);
      return a.reduce((x, y) => x + y, 0) / a.length;
    });
    const sorted = [...sm].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] || 0;
    if (median <= 0) return null;
    const span = Math.round(clipDur * 20);
    const maxStart = Math.min(sm.length - span - 1, 60 * 20);
    let best = null;
    // Prefix sums for fast body-energy means.
    const prefix = [0];
    for (const v of sm) prefix.push(prefix[prefix.length - 1] + v);
    // Prefer windows whose edges are real dips (< 60% of median
    // level); relax only if no such window exists.
    for (const dipFactor of [0.6, 1.0]) {
      for (let s = 0; s <= maxStart; s += 1) {
        if (sm[s] > median * dipFactor || sm[s + span] > median * dipFactor) continue;
        const body = (prefix[s + span] - prefix[s]) / span;
        // Real speech inside; 0.8 not 0.95 — the phrase gaps at
        // both edges sit inside the span and lower the mean.
        if (body < median * 0.8) continue;
        const score = sm[s] + sm[s + span];
        if (!best || score < best.score) best = { score, start: s };
      }
      if (best) break;
    }
    if (!best) return null;
    return base + best.start * 0.05;
  } catch { return null; } finally {
    try { fs.unlinkSync(wavPath); } catch { /* already gone */ }
  }
}

// Rung 1 — Wikimedia Commons clip for one shot (Dec 29 rework:
// merged query ladder, exact/generic gate tiers, up to 8
// candidates tried, timeouts never cache-poisoned). Returns
// { path, source, videoId, title, matchTier } or null.
// opts.allowGeneric: accept the generic scene-class tier (user
// order: generic Commons clips allowed when the scene class
// matches). Exact-tier candidates always rank first; the caller
// runs the exact rung before YouTube and the generic rung after,
// so a generic clip never pre-empts an exact YouTube clip.
async function fetchCommonsClipPdf(query, destPath, rawStem, clipDur, ctx, opts = {}) {
  // Phase 4 shared source-stop: a 429 seen by any lane stops
  // Commons for every lane that has not yet entered the rung
  // (in-flight attempts at the stop moment are bounded by the
  // lane/semaphore caps and never re-open the source).
  if (isPdfSourcePaused(ctx.stoppedUntil, 'wikimedia')) return null;
  const { signal, job, topicTag, usedMediaUrls } = ctx;
  const jobForGate = { title: job?.title || '', topicTag: topicTag || '', niche: job?.niche };
  const clipQuery = String(opts.clipQuery || '').trim() || deriveClipQuery({ query });
  const allowGeneric = Boolean(opts.allowGeneric) && !opts.soundbite;
  // Search one ladder query (cached per build). Only TRUE-empty
  // and successful results are cached: a timeout/busy/error must
  // never poison the query for the whole build (audit Dec 29 —
  // one busy moment permanently killed that query; Commons busy
  // retries were 86/98 in SW007).
  const telemetry = ctx.mediaTelemetry || (ctx.mediaTelemetry = {
    commonsSearches: 0, commonsZero: 0, commonsCacheHits: 0,
    commonsBusy: 0, commonsSkippedKnownEmpty: 0,
  });
  const searchRaw = async (q) => {
    const cacheKey = String(q).toLowerCase().trim().replace(/\s+/g, ' ');
    const cache = ctx.commonsSearchCache || (ctx.commonsSearchCache = new Map());
    if (cache.has(cacheKey)) {
      telemetry.commonsCacheHits += 1;
      return { videos: cache.get(cacheKey), timedOut: false, completed: true };
    }
    // Busy short-cache/cooldown per query (clip-supply fix): a
    // query that just answered busy is not re-hammered by the next
    // lane/shot inside the cooldown — busy was uncached and every
    // shot re-paid it. Short (20s), never a negative/empty record.
    const busyCache = ctx.commonsBusyCache || (ctx.commonsBusyCache = new Map());
    if ((busyCache.get(cacheKey) || 0) > Date.now()) {
      telemetry.commonsBusy = (telemetry.commonsBusy || 0) + 1;
      return { videos: [], timedOut: true, busy: true, completed: false, busyCached: true };
    }
    // Phase 5 cross-job Commons cache (24h TTL, empty 6h): a
    // repeat query from an earlier job/pass costs zero searches.
    // Only present when resolveDocumentaryMedia threaded it —
    // direct callers keep in-build behaviour. Fail-open.
    const crossJob = ctx.mediaCache?.getCommons?.(cacheKey);
    if (crossJob) {
      telemetry.commonsCacheHits += 1;
      telemetry.commonsCrossJobCacheHits = (telemetry.commonsCrossJobCacheHits || 0) + 1;
      cache.set(cacheKey, crossJob);
      return { videos: crossJob, timedOut: false, completed: true };
    }
    // Phase 4: parallel lanes asking the same query share ONE
    // in-flight search (28% of logged searches were repeats);
    // the shared busy pause below is likewise build-wide state.
    const inFlight = ctx.commonsSearchInFlight || (ctx.commonsSearchInFlight = new Map());
    if (inFlight.has(cacheKey)) {
      telemetry.commonsCacheHits += 1;
      return inFlight.get(cacheKey);
    }
    const promise = searchRawOnce(q, cacheKey, cache);
    inFlight.set(cacheKey, promise);
    try { return await promise; } finally { inFlight.delete(cacheKey); }
  };
  const searchRawOnce = async (q, cacheKey, cache) => {
    if ((ctx.commonsSearchPausedUntil && Date.now() < ctx.commonsSearchPausedUntil)
      || (ctx.commonsBusyUntil && Date.now() < ctx.commonsBusyUntil)) {
      return { videos: [], timedOut: true, paused: true, completed: false };
    }
    try {
      // Modest pacing before the search (real lane only; mock
      // search seams stay unpaced unless explicitly configured).
      if (!ctx.overrides?.searchCommonsFn || ctx.commonsPacingMs !== undefined) {
        await paceCommonsSearch(ctx, signal);
      }
      telemetry.commonsSearches += 1;
      const searchTimeoutMs = Math.max(6000, Math.min(
        ctx.budgets?.commonsSearchTimeoutMs || 24000,
        Number(opts.searchTimeoutMs) || Infinity));
      // Semaphore per ATTEMPT inside searchCommonsVideos (retry
      // sleeps outside it); mock seams keep the old wrap.
      const videos = ctx.overrides?.searchCommonsFn
        ? await (ctx.semaphores?.commons
          ? ctx.semaphores.commons.run(
            () => ctx.overrides.searchCommonsFn(q, { signal, timeoutMs: searchTimeoutMs, ctx }),
            { signal })
          : ctx.overrides.searchCommonsFn(q, { signal, timeoutMs: searchTimeoutMs, ctx }))
        : await searchCommonsVideos(q, {
          signal, timeoutMs: searchTimeoutMs, ctx,
          semaphore: ctx.semaphores?.commons || null,
        });
      if (videos.commonsFailed) {
        // HTTP/API failure dressed as []: NOT a completed probe,
        // never cached as empty, never negative-recorded.
        return { videos: [], timedOut: false, completed: false, failed: true };
      }
      if (!videos.length) telemetry.commonsZero += 1;
      ctx.commonsSearchTimeoutStreak = 0;
      cache.set(cacheKey, videos);
      // Persist successful (incl. true-empty) results cross-job;
      // busy/timeout/error paths below never reach this write.
      ctx.mediaCache?.putCommons?.(cacheKey, videos);
      return { videos, timedOut: false, completed: true };
    } catch (error) {
      if (error?.pdfSourceStopped) {
        ctx.stoppedUntil?.set('wikimedia', Infinity);
        throw error;
      }
      if (clipSupply.isAbortClassError(error, signal) && signal?.aborted) {
        return { videos: [], timedOut: true, completed: false, aborted: true };
      }
      if (error?.commonsSearchBusy) {
        telemetry.commonsBusy += 1;
        // Pause single-flight, no re-extend: concurrent busy lanes
        // set the pause once; later busy answers inside the pause
        // do not push it out (that starved Commons indefinitely).
        if (!ctx.commonsBusyUntil || ctx.commonsBusyUntil <= Date.now()) {
          ctx.commonsBusyUntil = Date.now() + 20000;
          log.info('[documentary] Commons search backend busy — pausing Commons rung 20s; shots fall through to pool/YouTube/stills');
        }
        (ctx.commonsBusyCache || (ctx.commonsBusyCache = new Map()))
          .set(cacheKey, Date.now() + 20000);
        return { videos: [], timedOut: true, busy: true, completed: false };
      }
      if (error?.commonsSearchTimeout) {
        ctx.commonsSearchTimeoutStreak = (ctx.commonsSearchTimeoutStreak || 0) + 1;
        if (ctx.commonsSearchTimeoutStreak >= 3
          && (!ctx.commonsSearchPausedUntil || ctx.commonsSearchPausedUntil <= Date.now())) {
          ctx.commonsSearchPausedUntil = Date.now() + 10 * 60 * 1000;
          log.warn(`[documentary] Commons search timed out ${ctx.commonsSearchTimeoutStreak} times in a row — pausing the Commons search rung for 10 minutes; shots fall through to YouTube/stills instead of stacking timeouts`);
        }
        return { videos: [], timedOut: true, completed: false };
      }
      log.info(`[documentary] Commons search failed for "${q}": ${error.message}`);
      return { videos: [], timedOut: false, completed: false, failed: true };
    }
  };
  const tierOf = (v) => commonsGateTier(v, { clipQuery, query });
  const usable = (v) => !usedMediaUrls.has(v.url) && !ctx.deadMediaUrls?.has(v.url) && !ctx.claimedMediaUrls?.has(v.url)
    && !(v.duration > 0 && v.duration < clipDur + (opts.soundbite ? Number(opts.sourceStartSec) || 0 : 0))
    && isRelatedClipCandidate(v, jobForGate, { support: allowGeneric || opts.stockOk, role: opts.role })
    && (!opts.soundbite || speakerNamedInTitle(v.title, opts.speaker));
  // Query ladder (Dec 31 Phase 1): 5 -> 3 searches, intitle and
  // distinctive-longest rungs DELETED, head-noun validation on the
  // 1-word rung ("premium shelf" probes "shelf", never "premium").
  // Balance-lane budget caps searches (entity-person probe = 1,
  // support/city = 2, Commons-rich = 3, end zone = 1). MERGED
  // pools accumulate until >=8 usable candidates or the lane
  // budget is spent. Kill-switch MUSE_DOCUMENTARY_COMMONS_LADDER_V2=0
  // restores the legacy 5-search ladder.
  const ladderV2 = envFlag('MUSE_DOCUMENTARY_COMMONS_LADDER_V2', true, ctx.env || process.env);
  const maxSearches = ladderV2
    ? Math.max(1, Math.min(3, Number(opts.commonsMaxSearches) || 3))
    : 5;
  // In-build negative memory (lane A/F fast-skip): an entity whose
  // Commons probe already returned zero gate-passing candidates in
  // this build is not re-probed on every later shot — straight to
  // YouTube. Cross-job cache is Phase 5.
  const negativeKey = mediaSpeed.cleanClipWords(
    String(opts.commonsQuery || clipQuery).split(/\s+/).filter(Boolean),
  ).slice(0, 2).join(' ').toLowerCase();
  const negativeSet = ctx.commonsNegativeEntities || (ctx.commonsNegativeEntities = new Set());
  // Phase 5: negative memory is cross-job (6h TTL) — an entity
  // Commons proved empty for in an earlier job is not re-probed.
  const negativeKnown = negativeKey && (negativeSet.has(negativeKey)
    || ctx.mediaCache?.isNegative?.(negativeKey));
  if (ladderV2 && maxSearches <= 1 && negativeKnown && !allowGeneric) {
    telemetry.commonsSkippedKnownEmpty += 1;
    if (!negativeSet.has(negativeKey)) {
      telemetry.commonsNegativeCacheHits = (telemetry.commonsNegativeCacheHits || 0) + 1;
    }
    negativeSet.add(negativeKey);
    log.info(`[documentary] Commons skipped-known-empty for "${negativeKey}" (probe already returned no gate-passing candidates) — straight to YouTube`);
    return null;
  }
  const ladder = mediaSpeed.buildCommonsLadder({
    clipQuery, query, allowGeneric, maxSearches, ladderV2,
    sceneClassTokens: CLIP_SCENE_CLASS_TOKENS,
    synonyms: CLIP_SUBJECT_SYNONYMS, dropWords: CLIP_QUERY_DROP_WORDS,
    // Phase 2: validated smart commonsQuery (1-2 words) searched
    // first; Phase 1 ladder angles follow inside the lane budget.
    seedQuery: String(opts.commonsQuery || '').trim(),
  });
  const pool = new Map();
  // Researched Commons file pages from media-plan.json (Jan 2
  // spec: direct watch/Commons URLs per cluster) seed the pool
  // before any search — zero search cost, same relevance gate.
  for (const filePage of Array.isArray(opts.commonsUrls) ? opts.commonsUrls : []) {
    const title = decodeURIComponent(String(filePage).split('/wiki/File:')[1] || '')
      .replace(/_/g, ' ').replace(/\.[a-z0-9]+$/i, '');
    const candidate = { url: String(filePage), source: String(filePage), title, duration: 0, categories: [] };
    if (!usable(candidate)) continue;
    const tier = tierOf(candidate) || (allowGeneric ? 'generic' : '');
    if (!tier || (tier === 'generic' && !allowGeneric)) continue;
    pool.set(candidate.url, { ...candidate, matchTier: tier, researched: true });
  }
  if (pool.size) log.info(`[documentary] Commons researched pool: ${pool.size} media-plan file page(s) for "${clipQuery || query}"`);
  let searches = 0;
  let sawSearchTimeout = false;
  let probeCompleted = true;
  for (const rungQuery of ladder) {
    if (pool.size >= 24 || searches >= maxSearches) break; // up to 24 metadata candidates per pool
    if (signal?.aborted) { probeCompleted = false; break; }
    searches += 1;
    const { videos, timedOut, completed } = await searchRaw(rungQuery);
    if (timedOut) sawSearchTimeout = true;
    if (!completed) probeCompleted = false;
    let added = 0;
    for (const v of videos) {
      if (pool.has(v.url) || !usable(v)) continue;
      const tier = tierOf(v);
      if (!tier) continue;
      if (tier === 'generic' && !allowGeneric) continue;
      pool.set(v.url, { ...v, matchTier: tier });
      added += 1;
    }
    if (added) log.info(`[documentary] Commons ladder "${rungQuery}": +${added} candidate(s), pool ${pool.size} for "${clipQuery || query}"`);
    if (timedOut) break;
    // Download the first EXACT candidate after search 1 — do not
    // search-all-then-download (clip-supply fix): serial searches
    // at ~5s egress + busy retries ate the whole zone budget
    // before any download started. A failed/vision-rejected first
    // candidate re-enters via attemptRung's second try, where
    // cached search 1 + fresh ladder angles supply the next one.
    // Generic-only pools keep searching for an exact candidate.
    if ([...pool.values()].some((v) => v.matchTier === 'exact')) break;
    // Single search where possible: a generic-acceptable caller
    // (stockOk/support) with >=2 usable generic candidates stops
    // searching — extra angles at 10-12s each to hunt an exact
    // Commons candidate starve the YouTube slice; exact supply
    // is YouTube's job in that lane. Exact-only callers keep
    // searching their lane budget for an exact candidate.
    if (allowGeneric && pool.size >= 2) break;
  }
  let related = [...pool.values()];
  if (!related.length) {
    // Record negative ONLY on a completed exact probe (successful
    // zero / gate-empty): busy/timeout/failed/generic probes are
    // transient or tier-scoped and must never mark the entity
    // empty (clip-supply negative-cache poisoning fix).
    if (ladderV2 && maxSearches <= 1 && negativeKey && probeCompleted
      && !sawSearchTimeout && searches >= 1 && !allowGeneric) {
      negativeSet.add(negativeKey);
      ctx.mediaCache?.putNegative?.(negativeKey);
    }
    return null;
  }
  // Candidate pre-filter (Phase 1): a >150MB single-window file is
  // skipped when a smaller gate-passing candidate exists — the
  // full file downloads before the 8-12s trim.
  const LARGE_COMMONS_BYTES = 150 * 1024 * 1024;
  if (related.some((v) => !(Number(v.sizeBytes) > LARGE_COMMONS_BYTES))) {
    related = related.filter((v) => !(Number(v.sizeBytes) > LARGE_COMMONS_BYTES));
  }
  const gateTokens = clipGateTokens(clipQuery || query);
  const relevance = (v) => {
    const signalTokens = clipGateTokens(`${v.title || ''} ${(v.categories || []).join(' ')}`);
    return [...gateTokens].filter((w) => clipTokenHits(w, signalTokens)).length;
  };
  related.sort((a, b) => ((a.matchTier === 'exact' ? 0 : 1) - (b.matchTier === 'exact' ? 0 : 1))
    || (relevance(b) - relevance(a))
    || ((Number(a.sizeBytes) > LARGE_COMMONS_BYTES ? 1 : 0) - (Number(b.sizeBytes) > LARGE_COMMONS_BYTES ? 1 : 0))
    // Harness Dec 31: a 37MiB original at ~1.7MiB/s ate the
    // whole Commons slice, but pure size-first picked a
    // 352x240 .ogv repeatedly. Bucket >40MiB last, then HD
    // width, then smaller size.
    || (((Number(a.sizeBytes) || 67108864) > 41943040 ? 1 : 0)
      - ((Number(b.sizeBytes) || 67108864) > 41943040 ? 1 : 0))
    || ((Number(b.width) >= 1280 ? 1 : 0) - (Number(a.width) >= 1280 ? 1 : 0))
    || ((Number(a.sizeBytes) || 67108864) - (Number(b.sizeBytes) || 67108864))
    || (Math.abs(Math.min(Number(a.duration) || 0, 300) - clipDur * 4)
      - Math.abs(Math.min(Number(b.duration) || 0, 300) - clipDur * 4)));
  if (opts.soundbite) related.sort((a, b) => (Number(a.duration) || Infinity) - (Number(b.duration) || Infinity));
  const candidateBudget = opts.candidateBudget || null;
  const candidateFamily = opts.candidateFamily || '';
  let callDownloads = 0;
  for (let k = 0; k < Math.min(8, related.length); k += 1) {
    if (candidateBudget && candidateBudget.used >= candidateBudget.cap) break;
    // Per-rung Commons sub-cap (Jan 2 audit): Commons exact+generic
    // combined may not burn the whole shared cap — YouTube and
    // re-source always keep shared slots.
    if (candidateFamily && candidateBudget?.familyCaps?.[candidateFamily] !== undefined
      && (candidateBudget.familyUsed?.[candidateFamily] || 0) >= candidateBudget.familyCaps[candidateFamily]) break;
    if (candidateBudget?.perCall && callDownloads >= candidateBudget.perCall) break;
    const video = related[k];
    if (usedMediaUrls.has(video.url) || ctx.deadMediaUrls?.has(video.url)) continue;
    // Phase 4 claim-before-download: synchronous check-and-add so
    // no parallel lane downloads the same candidate. Released only
    // on frame-gate reject (source stays available); every other
    // exit marks the URL dead or used, which carries the verdict.
    const claimedUrls = ctx.claimedMediaUrls || (ctx.claimedMediaUrls = new Set());
    if (!mediaParallel.claimCandidate(claimedUrls, video.url)) continue;
    if (video.duration > 0 && video.duration < clipDur) { claimedUrls.delete(video.url); continue; }
    // Download from the Commons FILE PAGE, not the transcoded
    // derivative URL (Dec 11: generic extractor reports unknown
    // height, best[height<=720] matches nothing; wikimedia
    // extractor lists real heights). Descriptive UA is set in
    // downloadClipDirect for Wikimedia hosts.
    // When commons.wikimedia.org failed DNS (gateway fallback active), download
    // directly from upload.wikimedia.org (video.url) so yt-dlp skips broken DNS.
    const useDirectUrl = Boolean(video.viaGateway || ctx.commonsPrimaryFailed);
    // Harness Dec 31: file-page download picked the 37MiB
    // ORIGINAL ('source' format) and aborted at 72%. When the
    // API gave a sized transcoded derivative on
    // upload.wikimedia.org, download THAT directly (descriptive
    // UA + best[height<=720]/best land it; Dec 11 403 was the
    // missing UA, fixed). File page only when no sized
    // derivative is known.
    const hasSizedDerivative = /^https:\/\/upload\.wikimedia\.org\//i.test(String(video.url || ''))
      && Number(video.sizeBytes) > 0 && Number(video.sizeBytes) <= 104857600;
    const downloadUrl = (!useDirectUrl && !hasSizedDerivative
      && /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/i.test(String(video.source || '')))
      ? video.source
      : video.url;
    let rawPath = null;
    if (candidateBudget) {
      candidateBudget.used += 1; callDownloads += 1;
      if (candidateFamily) {
        candidateBudget.familyUsed = candidateBudget.familyUsed || {};
        candidateBudget.familyUsed[candidateFamily] = (candidateBudget.familyUsed[candidateFamily] || 0) + 1;
      }
    }
    try {
      rawPath = await (ctx.overrides?.downloadClipFn || downloadClipDirect)(downloadUrl, `${rawStem}-${k}`, { signal, pythonBin: ctx.pythonBin, label: ` Commons "${video.title}"`, soundbite: Boolean(opts.soundbite), ctx });
    } catch (error) {
      if (error?.pdfSourceStopped) throw error;
      if (clipSupply.isAbortClassError(error, signal)) {
        // Abort != dead (clip-supply fix): release the claim, stop
        // the candidate loop — continuing aborted dead-marked the
        // NEXT candidates build-wide.
        claimedUrls.delete(video.url);
        log.info(`[documentary] Commons download aborted for "${query}" (${video.title}) — candidate NOT dead-marked, claim released, loop stopped`);
        return null;
      }
      ctx.deadMediaUrls?.add(video.url);
      if (error?.pdfCandidateError) {
        if (error.pdfErrorClass === 'permanent') {
          log.info(`[documentary] Commons candidate permanently unavailable for "${query}" (${video.title}) — candidate dead, not counted toward the failure streak`);
          continue;
        }
        const streak = notePdfCandidateFailure(ctx, 'wikimedia');
        log.info(`[documentary] Commons candidate failure for "${query}" (${video.title}) — candidate dead, ${streak}/${PDF_CANDIDATE_FAILURE_LIMIT} consecutive Commons failure(s) since last landed clip${streak >= PDF_CANDIDATE_FAILURE_LIMIT ? '' : ', trying the next candidate'}`);
        if (streak >= PDF_CANDIDATE_FAILURE_LIMIT) {
          throw pdfSourceStoppedError('wikimedia', `${streak} consecutive candidate failures with no landed clip`);
        }
        continue;
      }
      log.info(`[documentary] Commons clip download failed for "${query}" (${video.title}): ${error.message}`);
      continue;
    }
    if (!rawPath) {
      if (signal?.aborted) { claimedUrls.delete(video.url); return null; }
      ctx.deadMediaUrls?.add(video.url);
      continue;
    }
    const check = await verifyClipFile(rawPath, clipDur - 1);
    if (!check.ok) {
      ctx.deadMediaUrls?.add(video.url);
      log.info(`[documentary] Commons clip for "${query}" (${video.title}) failed the ffprobe check (duration=${check.duration ?? 'n/a'}, frames=${check.frames ?? 0}) — trying the next candidate`);
      continue;
    }
    // Window: soundbites phrase-align; ordinary clips skip the
    // opening seconds of a long file (title cards / leader) —
    // Dec 29 audit: Commons always trimmed from 0s.
    let startSec = opts.soundbite ? Math.max(0, Number(opts.sourceStartSec) || 0)
      : (check.duration > clipDur + 6 ? Math.min(5, Math.floor(check.duration * 0.1)) : 0);
    if (opts.soundbite) {
      const aligned = await findSpeechPhraseStart(rawPath, clipDur, startSec, signal);
      if (aligned !== null) startSec = aligned;
    }
    if (startSec > 0 && check.duration < startSec + clipDur - 0.5) startSec = 0;
    // Frame gate with ONE alternate window from the same raw file
    // before giving up on the candidate (rejected window != dead
    // source; audit: frame-gate rejects were re-downloaded).
    let accepted = false;
    for (const tryStart of [startSec, startSec + clipDur + 2]) {
      if (tryStart + clipDur > check.duration + 0.5) break;
      const ok = await trimDownloadedClip(rawPath, destPath, clipDur, ctx.renderWidth, ctx.renderHeight, { signal, label: ` Commons "${video.title}"`, startSec: tryStart, keepAudio: Boolean(opts.soundbite), candidate: true });
      if (!ok) break;
      if (await clipFrameGateAccepts(destPath, ctx, ` Commons "${video.title}"`)) {
        startSec = tryStart;
        accepted = true;
        break;
      }
      if (opts.soundbite) break;
    }
    if (!accepted) {
      claimedUrls.delete(video.url);
      if (signal?.aborted && !clipSupply.isBudgetAbortSignal(signal)) return null;
      continue;
    }
    if (opts.soundbite) {
      const meanDb = await probeAudioMeanDb(destPath, signal);
      if (meanDb === null || meanDb < SOUNDBITE_MIN_MEAN_DB) {
        ctx.deadMediaUrls?.add(video.url);
        log.info(`[documentary] Soundbite candidate "${video.title}" is silent (mean ${meanDb ?? 'n/a'}dB) — trying the next candidate`);
        continue;
      }
    }
    usedMediaUrls.add(video.url);
    notePdfClipSuccess(ctx, 'wikimedia');
    log.info(`[documentary] Commons clip ready (${video.matchTier}) for "${query}" (${video.title}, ${check.width}x${check.height}, ${check.duration.toFixed(1)}s)`);
    return {
      path: destPath, source: video.source, videoId: freeClipVideoId(video.url),
      title: video.title, hasAudio: Boolean(opts.soundbite),
      rawPath, sourceDurationSec: check.duration, windowStartSec: startSec,
      categories: video.categories || [], matchTier: video.matchTier,
      provider: 'commons', candidateTrim: true,
    };
  }
  return null;
}

// Rung 2 — YouTube, direct URLs only, from the shot's sourceUrl
// and the agent's media plan (PDF §5: Commons first, YouTube
// second and sparingly).
// Section download per URL for muted candidates (candidate
// window range only, smallest >=720p capped 1080p; soundbites
// full download), ffprobe after, first verified trim wins.
// Extraction metadata is cached per video ID (in-job info-json
// for --load-info-json reuse + cross-job slim meta in
// mediaCache) so repeat candidates gate/plan without paying
// extraction again. A 429 / bot-check stops
// YouTube for the build (PDF §6 — the resolver never re-opens
// it); a candidate 403 kills that URL and the next distinct
// candidate is tried, stopping YouTube only after 8 consecutive candidate
// failures with no landed clip since.
// Plan entries are strings or { url, title } (title is
// relatedness-gated first). The caller passes the shot's sourceUrl
// first, then the media plan's per-shot URLs, then the global
// fallback list — up to 4 are tried per call,
// deduped. The old slice(0, 3) silently cut the global list off:
// in the 5-min test every shot's list was 3 rotations of the same
// 14 IDs, so the global fallback never ran for any shot.
// oEmbed title probe with 401 fallback (Jan 2 evening spec):
// oEmbed 401/403/404 (embed-disabled/private/region) is NOT a
// blacklist signal — it falls back to yt-dlp extraction metadata
// (the download itself decides), never dead-marks the ID.
async function fetchYoutubeOEmbedTitle(url, { fetchFn, timeoutMs = 8000, signal } = {}) {
  const fetchImpl = fetchFn || fetch;
  try {
    const res = await fetchImpl(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
      { signal: pdfTimeoutSignal(signal, timeoutMs) });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* release socket */ }
      return { title: '', status: res.status, fallback: true };
    }
    const data = await res.json();
    return { title: String(data?.title || ''), status: 200, fallback: false };
  } catch {
    return { title: '', status: 0, fallback: true };
  }
}

async function fetchYoutubeDirectClipPdf(urls, destPath, rawStem, clipDur, ctx, opts = {}) {
  if (isPdfSourcePaused(ctx.stoppedUntil, 'youtube')) return null;
  // Dedupe by URL, keeping the entry objects (their titles are
  // relatedness-gated below). Caller orders per-shot URLs first,
  // then the global fallback list. Already-used IDs are dropped
  // here, BEFORE the cap: the old code capped first, so a late shot
  // whose first 6 were all used got almost no real attempts (clip
  // proof: shot 46 got 1 attempt, tJbzMqJGH4k, while mRmW-5sgQcw /
  // dlp0GIWR7mQ / Qc0YO-XU778 sat past the cap, unused).
  // Pool quality (Phase 2): rank/diversify up to 8 candidates by
  // plan metadata (no extra extractions), dedupe by video ID +
  // near-duplicate title. Dead/used filtering happens BEFORE
  // ranking so the re-source round sees the REMAINING pool, and
  // the attempt cap (4 per call) counts real download attempts —
  // title-gate rejects do not burn attempts.
  const attemptCap = Math.max(1, Number(opts.attemptCap) || 5);
  const fresh = clipSupply.orderResearchUrls(Array.isArray(urls) ? urls : [], { zone: opts.zone || '' }).filter((entry) => {
    const url = String(typeof entry === 'string' ? entry : entry?.url || '').trim();
    if (!url || ctx.deadMediaUrls?.has(url)) return false;
    const id = normalizeYoutubeVideoId(url);
    return !(id && (ctx.usedVideoIds.has(id) || ctx.deadVideoIds?.has(id) || ctx.claimedVideoIds?.has(id)))
      && !ctx.claimedMediaUrls?.has(url);
  });
  const ranked = rankYoutubeCandidates(fresh, { limit: 24 }); // up to 24 metadata candidates per pool (Jan 2 spec)
  // Per-shot pre-rank (Phase 1): candidates whose title hits this
  // shot's subject tokens first, so the global pool stops offering
  // another cluster's URL ahead of on-subject ones. Stable for ties.
  const subjectPreTokens = [...clipGateTokens(opts.clipQuery || '')]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w));
  const list = subjectPreTokens.length
    ? ranked.map((entry, idx) => {
      const t = String(typeof entry === 'object' ? entry?.title || '' : '');
      const tt = clipGateTokens(t);
      const hits = subjectPreTokens.filter((w) => clipTokenHits(w, tt)).length;
      return { entry, idx, hits };
    }).sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx)).map((x) => x.entry)
    : ranked;
  const jobForGate = { title: ctx.job?.title || '', topicTag: ctx.topicTag || '', niche: ctx.job?.niche };
  // Research gate circuit-break log (clip-supply fix): if >80% of
  // titled research candidates are gate-rejected, something
  // systemic is wrong (Rihanna: niche mis-tag rejected 105/105
  // silently). Log loudly once per build with the niche named.
  const gateStats = ctx.researchGateStats || (ctx.researchGateStats = { seen: 0, rejected: 0 });
  const noteGate = (rejected) => {
    gateStats.seen += 1;
    if (rejected) gateStats.rejected += 1;
    if (!ctx.researchGateCircuitLogged && gateStats.seen >= 10
      && gateStats.rejected / gateStats.seen > 0.8) {
      ctx.researchGateCircuitLogged = true;
      log.warn(`[documentary] RESEARCH GATE CIRCUIT: ${gateStats.rejected}/${gateStats.seen} titled research candidates gate-rejected (>80%) — niche="${ctx.job?.niche?.franchise || 'none'}" clipQuery="${opts.clipQuery || ''}"; check niche tagging / subject gate before blaming supply`);
    }
  };
  // Subject gate (clip-supply fix, was 1-token): a titled
  // candidate needs >=2 subject-token hits, OR one DISTINCTIVE
  // hit (entity token or >=7 chars — "elephant" alone is subject
  // evidence, "herd"/"stage" alone is not), OR scene-class
  // corroboration on stockOk support shots.
  const subjectTokens = [...clipGateTokens(opts.clipQuery || '')]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w));
  const entityToken = String(opts.entity || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).pop() || '';
  const titleMatchesSubject = (t) => {
    if (!t || !subjectTokens.length) return true;
    if (clipTitleHasNegativeSignal(t, `${opts.clipQuery || ''} ${opts.query || ''}`)) return false;
    if (placeConflictInTitle(t, `${opts.clipQuery || ''} ${opts.query || ''}`)) return false;
    const tt = clipGateTokens(t);
    const hits = subjectTokens.filter((w) => clipTokenHits(w, tt));
    if (hits.length >= 2) return true;
    if (hits.length === 1 && (hits[0].length >= 7 || hits[0] === entityToken
      || subjectTokens.length === 1)) return true;
    return Boolean(opts.stockOk || opts.role === 'support')
      && [...tt].some((w) => CLIP_SCENE_CLASS_TOKENS.has(w)
        && subjectTokens.some((sw) => CLIP_SCENE_CLASS_TOKENS.has(sw)));
  };
  let attempts = 0;
  for (let k = 0; k < list.length && attempts < attemptCap; k += 1) {
    const entry = list[k];
    const url = String(typeof entry === 'string' ? entry : entry?.url || '').trim();
    if (!url) continue;
    const entryTitle = String(typeof entry === 'object' ? entry?.title || '' : '');
    const idEarly = normalizeYoutubeVideoId(url);
    // Extraction/metadata cache: in-job first, then cross-job
    // slim meta (title/duration/chapters). A cached title gates
    // BEFORE extraction; cached duration/chapters plan the
    // section window. Fail-open: no cache = research metadata.
    const ytMetaCache = ctx.ytMetaCache || (ctx.ytMetaCache = new Map());
    let cachedMeta = (idEarly && ytMetaCache.get(idEarly)?.meta)
      || (idEarly ? ctx.mediaCache?.getYtMeta?.(idEarly) : null) || null;
    if (cachedMeta && idEarly && !ytMetaCache.has(idEarly)) {
      ytMetaCache.set(idEarly, { meta: cachedMeta, infoJsonPath: '', ts: Date.now() });
      ctx.mediaTelemetry = ctx.mediaTelemetry || {};
      ctx.mediaTelemetry.ytMetaCacheHits = (ctx.mediaTelemetry.ytMetaCacheHits || 0) + 1;
    }
    let title = entryTitle || String(cachedMeta?.title || '');
    // Test-double isolation (same rule as Archive): a stubbed
    // download seam must not trigger a real oEmbed network call.
    const oembedIsolated = Boolean(ctx.overrides?.downloadClipFn)
      && !ctx.overrides?.oembedFn && !ctx.overrides?.oembedFetchFn;
    if (!title && !opts.soundbite && !oembedIsolated) {
      const oembedCache = ctx.ytOembedCache || (ctx.ytOembedCache = new Map());
      if (oembedCache.has(url)) {
        title = oembedCache.get(url);
      } else {
        const probe = await (ctx.overrides?.oembedFn || fetchYoutubeOEmbedTitle)(url, {
          fetchFn: ctx.overrides?.oembedFetchFn, signal: ctx.signal,
        });
        title = probe.title || '';
        oembedCache.set(url, title);
        if (probe.fallback) {
          log.info(`[documentary] YouTube oEmbed ${probe.status || 'error'} for ${idEarly || url} — falling back to yt-dlp metadata (not blacklisted)`);
        }
      }
    }
    if (title && !isRelatedClipCandidate({ title }, jobForGate,
      { support: opts.stockOk, role: opts.role })) {
      noteGate(true);
      log.info(`[documentary] YouTube plan URL rejected as unrelated to the job (${title.slice(0, 80)}) — trying the next one`);
      continue;
    }
    if (title && !titleMatchesSubject(title)) {
      noteGate(true);
      log.info(`[documentary] YouTube candidate rejected: title does not match shot subject "${opts.clipQuery || ''}" (${title.slice(0, 80)}) — trying the next one`);
      continue;
    }
    if (title) noteGate(false);
    const id = normalizeYoutubeVideoId(url);
    if (id && (ctx.usedVideoIds.has(id) || ctx.deadVideoIds?.has(id))) continue;
    const markDead = () => {
      ctx.deadMediaUrls?.add(url);
      if (id) ctx.deadVideoIds?.add(id);
    };
    if (opts.candidateBudget && opts.candidateBudget.used >= opts.candidateBudget.cap) break;
    if (opts.candidateBudget?.perCall && attempts >= opts.candidateBudget.perCall) break;
    // Phase 4 claim-before-download (see Commons): a candidate
    // another lane is already downloading is skipped without
    // burning an attempt or a pacing slot.
    const claimedUrls = ctx.claimedMediaUrls || (ctx.claimedMediaUrls = new Set());
    const claimedIds = ctx.claimedVideoIds || (ctx.claimedVideoIds = new Set());
    if ((id && claimedIds.has(id)) || claimedUrls.has(url)) continue;
    claimedUrls.add(url);
    if (id) claimedIds.add(id);
    const releaseClaim = () => {
      claimedUrls.delete(url);
      if (id) claimedIds.delete(id);
    };
    let rawPath = null;
    let clipMeta = null;
    // Section plan from cached/research metadata: chapter-chosen
    // start when chapters are cached, else deterministic
    // intro-skip by known duration. Kill-switch
    // MUSE_DOCUMENTARY_YT_SECTIONS=0 restores full download.
    const knownDurationSec = Number(cachedMeta?.durationSec)
      || Number(typeof entry === 'object' ? entry?.durationSec ?? entry?.duration : 0) || 0;
    let chosenStartSec = null;
    if (cachedMeta?.chapters?.length && !opts.soundbite) {
      const preChosen = chooseClipStartSec({
        info: { chapters: cachedMeta.chapters, duration: knownDurationSec },
        query: opts.query || title, clipDur, duration: knownDurationSec,
      });
      if (!preChosen.reason.startsWith('fallback')) chosenStartSec = preChosen.startSec;
    }
    const section = envFlag('MUSE_DOCUMENTARY_YT_SECTIONS', true, ctx.env || process.env)
      ? clipSupply.youtubeSectionPlan({
        durationSec: knownDurationSec, clipDur,
        soundbite: Boolean(opts.soundbite), chosenStartSec,
      })
      : null;
    // In-job extraction cache: a fresh info-json (<2h, signed
    // URLs still valid) downloads via --load-info-json with no
    // re-extraction and no pacing slot burned.
    const cachedInfo = id ? ytMetaCache.get(id) : null;
    let loadInfoJsonPath = (cachedInfo?.infoJsonPath
      && Date.now() - (cachedInfo.ts || 0) < 2 * 60 * 60 * 1000
      && fs.existsSync(cachedInfo.infoJsonPath)) ? cachedInfo.infoJsonPath : '';
    let attemptCounted = false;
    const downloadOnce = async (useLoadInfo) => {
      if (!useLoadInfo) {
        // Pacing first, burn after: a budget-cancelled pacing wait
        // must not burn the candidate cap, the pacing slot, or the
        // candidate itself (clip-supply abort-poisoning fix).
        const pacingWaitedMs = await paceYoutubeExtraction(ctx, ctx.signal);
        if (pacingWaitedMs > 0 && typeof opts.onPacingWait === 'function') {
          try { opts.onPacingWait(pacingWaitedMs); } catch { /* deadline extension is best-effort */ }
        }
      } else {
        log.info(`[documentary] YouTube extraction cache hit (${id}) — section download via cached info, no re-extraction/pacing`);
      }
      if (!attemptCounted) {
        attemptCounted = true;
        attempts += 1;
        if (opts.candidateBudget) opts.candidateBudget.used += 1;
      }
      return (ctx.overrides?.downloadClipFn || downloadClipDirect)(url, `${rawStem}-${k}`, {
        signal: ctx.signal, pythonBin: ctx.pythonBin, label: ` YouTube ${id || url}`,
        soundbite: Boolean(opts.soundbite), ctx, section,
        loadInfoJsonPath: useLoadInfo ? loadInfoJsonPath : '',
        onInfo: (meta) => { clipMeta = meta; },
      });
    };
    try {
      try {
        rawPath = await downloadOnce(Boolean(loadInfoJsonPath));
      } catch (error) {
        // Stale signed URLs in cached info: evict and retry ONCE
        // with fresh extraction — never dead-mark a candidate for
        // our cache's expiry. Stop/abort classes never retry.
        if (!loadInfoJsonPath || error?.pdfSourceStopped
          || clipSupply.isAbortClassError(error, ctx.signal)) throw error;
        log.info(`[documentary] YouTube cached-info download failed (${id}: ${error.message}) — evicting cache, fresh extraction retry`);
        if (id) ytMetaCache.delete(id);
        loadInfoJsonPath = '';
        clipMeta = null;
        rawPath = await downloadOnce(false);
      }
      if (section) {
        log.info(`[documentary] YouTube section candidate (${id || url}): range ${section.startSec}-${section.endSec}s of ${knownDurationSec ? `${knownDurationSec}s source` : 'unknown-duration source'} (provenance: ${url} @${section.startSec}s)`);
      }
    } catch (error) {
      if (error?.pdfSourceStopped) {
        ctx.stoppedUntil?.set('youtube', Infinity);
        throw error;
      }
      if (clipSupply.isAbortClassError(error, ctx.signal)) {
        releaseClaim();
        log.info(`[documentary] YouTube download aborted (${id || url}) — candidate NOT dead-marked, claim released, loop stopped`);
        return null;
      }
      markDead();
      if (error?.pdfCandidateError) {
        if (error.pdfErrorClass === 'permanent') {
          log.info(`[documentary] YouTube candidate permanently unavailable (${id || url}) — candidate dead, not counted toward the failure streak`);
          continue;
        }
        const streak = notePdfCandidateFailure(ctx, 'youtube');
        log.info(`[documentary] YouTube candidate failure (${id || url}) — candidate dead, ${streak}/${PDF_CANDIDATE_FAILURE_LIMIT} consecutive YouTube failure(s) since last landed clip${streak >= PDF_CANDIDATE_FAILURE_LIMIT ? '' : ', trying the next candidate'}`);
        if (streak >= PDF_CANDIDATE_FAILURE_LIMIT) {
          throw pdfSourceStoppedError('youtube', `${streak} consecutive candidate failures with no landed clip`);
        }
        continue;
      }
      log.info(`[documentary] YouTube direct download failed (${id || url}): ${error.message}`);
      continue;
    }
    if (!rawPath) {
      if (ctx.signal?.aborted) { releaseClaim(); return null; }
      markDead();
      continue;
    }
    const check = await verifyClipFile(rawPath, clipDur - 1);
    if (!check.ok) {
      markDead();
      log.info(`[documentary] YouTube clip for (${id || url}) failed the ffprobe check (duration=${check.duration ?? 'n/a'}, frames=${check.frames ?? 0}) — trying the next URL`);
      continue;
    }
    // Info-title re-gate (Dec 29): the extracted real title must
    // match the shot subject too — markDead so youtube-resource
    // never re-downloads the same rejected video.
    const infoTitle = String(clipMeta?.info?.title || clipMeta?.title || '');
    if (infoTitle && !titleMatchesSubject(infoTitle)) {
      markDead();
      log.info(`[documentary] YouTube candidate rejected after extraction: real title "${infoTitle.slice(0, 80)}" does not match shot subject "${opts.clipQuery || ''}" — trying the next URL`);
      continue;
    }
    // Persist extraction metadata for later shots/jobs: in-job
    // info-json copy (load-info reuse) + cross-job slim meta
    // (no signed URLs). Fail-open.
    if (id && clipMeta?.info) {
      const info = clipMeta.info;
      const slim = {
        title: String(info.title || title || ''),
        durationSec: Number(info.duration) || knownDurationSec || 0,
        channel: String(info.channel || info.uploader || ''),
        categories: Array.isArray(info.categories) ? info.categories : [],
        chapters: Array.isArray(info.chapters) ? info.chapters : (cachedMeta?.chapters || []),
      };
      let infoJsonPath = '';
      try {
        const srcInfo = `${rawStem}-${k}.info.json`;
        if (fs.existsSync(srcInfo)) {
          infoJsonPath = path.join(path.dirname(rawStem), `yt-info-${id}.info.json`);
          fs.copyFileSync(srcInfo, infoJsonPath);
        }
      } catch { infoJsonPath = ''; }
      ytMetaCache.set(id, { meta: slim, infoJsonPath, ts: Date.now() });
      ctx.mediaCache?.putYtMeta?.(id, slim);
      cachedMeta = slim;
    }
    const sourceDurationSec = Number(clipMeta?.info?.duration) || knownDurationSec
      || (section ? section.endSec : check.duration);
    // Window choice. Section raw covers [section.startSec,
    // section.endSec] of the source; trims use offsets relative
    // to rawOffsetSec, provenance/vision use absolute startSec.
    // Full download (soundbite/kill-switch): timestamp
    // intelligence from the same extraction chooses the window.
    const rawOffsetSec = section ? section.startSec : 0;
    let chosen;
    if (section) {
      chosen = { startSec: section.startSec, reason: chosenStartSec !== null ? 'cached chapter window (section)' : 'section window' };
    } else {
      chosen = chooseClipStartSec({
        info: clipMeta?.info || (typeof entry === 'object' ? entry : null),
        subtitles: clipMeta?.subtitles || null,
        query: opts.query || title,
        quote: opts.quote || '',
        clipDur,
        duration: check.duration,
        soundbite: Boolean(opts.soundbite),
        sourceStartSec: opts.sourceStartSec,
      });
    }
    let startSec = chosen.startSec;
    if (!chosen.reason.startsWith('fallback') && !chosen.reason.startsWith('soundbite verified')) {
      log.info(`[documentary] YouTube trim window for (${id || url}) at ${startSec.toFixed(1)}s — ${chosen.reason}`);
    }
    if (opts.soundbite) {
      const aligned = await findSpeechPhraseStart(rawPath, clipDur, startSec, ctx.signal);
      if (aligned !== null) startSec = aligned;
    }
    // Clamp late default startSec on valid shorter clips instead of discarding them.
    if (!section && startSec > 0 && check.duration < startSec + clipDur - 0.5) {
      if (opts.soundbite) { markDead(); continue; }
      startSec = Math.max(0, check.duration - clipDur);
    }
    // Frame gate rejects a WINDOW (black/frozen), not the source:
    // try spaced windows from the same raw file before marking
    // dead (section span holds primary + one alternate; full
    // download also tries a mid window).
    let accepted = false;
    const midStart = !section && check.duration > clipDur * 2.5 ? Math.floor(check.duration * 0.45) : -1;
    const windowTries = [...new Set([startSec, startSec + clipDur + 2, midStart].filter((t) => t >= 0))];
    for (const tryStart of windowTries) {
      if (tryStart - rawOffsetSec + clipDur > check.duration + 0.5) continue;
      const ok = await trimDownloadedClip(rawPath, destPath, clipDur, ctx.renderWidth, ctx.renderHeight, { signal: ctx.signal, label: ` YouTube ${id || url}`, startSec: Math.max(0, tryStart - rawOffsetSec), keepAudio: Boolean(opts.soundbite), candidate: true });
      if (!ok) break;
      if (await clipFrameGateAccepts(destPath, ctx, ` YouTube ${id || url}`)) {
        startSec = tryStart;
        accepted = true;
        break;
      }
      if (opts.soundbite) break;
    }
    if (!accepted) {
      if (ctx.signal?.aborted) { releaseClaim(); return null; }
      markDead();
      continue;
    }
    if (opts.soundbite) {
      const meanDb = await probeAudioMeanDb(destPath, ctx.signal);
      if (meanDb === null || meanDb < SOUNDBITE_MIN_MEAN_DB) {
        markDead();
        log.info(`[documentary] Soundbite candidate (${id || url}) is silent (mean ${meanDb ?? 'n/a'}dB) — trying the next URL`);
        continue;
      }
    }
    if (id) ctx.usedVideoIds.add(id);
    ctx.usedMediaUrls.add(url);
    ctx.ytClipsAccepted = (ctx.ytClipsAccepted || 0) + 1;
    notePdfClipSuccess(ctx, 'youtube');
    log.info(`[documentary] YouTube clip ready (${id || url}, ${section ? `section ${section.startSec}-${section.endSec}s, ` : ''}raw ${check.duration.toFixed(1)}s ${check.width}x${check.height}${check.height && check.height < 720 ? ' SUB-720p (no >=720p format, DISCLOSED)' : ''}, ${check.frames} frames, window @${startSec.toFixed(1)}s)`);
    return {
      path: destPath, source: url, videoId: id || '', title: infoTitle || title,
      hasAudio: Boolean(opts.soundbite), rawPath,
      sourceDurationSec, rawDurationSec: check.duration, rawOffsetSec,
      windowStartSec: startSec, section: section || null,
      matchTier: 'exact', provider: 'youtube', candidateTrim: true,
      categories: Array.isArray(clipMeta?.info?.categories) ? clipMeta.info.categories : (cachedMeta?.categories || []),
    };
  }
  return null;
}

// Stills (PDF §4): image-search CLI, one query per need. Returns
// [{ url, pageUrl, description, title }]. The CLI is the only
// stills-discovery tool — no search-engine walks.
async function searchStillsPdf(query, { signal, timeoutMs, maxResults = 5, runFn } = {}) {
  const budgets = mediaBudgets();
  const run = runFn || runProcess;
  let stdout = '';
  try {
    const result = await run(IMAGE_SEARCH_BIN, [query, '--max-results', String(maxResults)], {
      timeoutMs: timeoutMs || budgets.stillSearchTimeoutMs, signal, label: 'image-search stills', logOutput: false,
    });
    stdout = String(result?.stdout || '');
  } catch (error) {
    log.info(`[documentary] Image search failed for "${query}": ${error.message}`);
    return [];
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  return (Array.isArray(data?.results) ? data.results : [])
    .filter((r) => r?.media_url)
    .map((r) => ({
      url: String(r.media_url),
      pageUrl: String(r.page_url || ''),
      description: String(r.description || ''),
      title: String(r.title || ''),
    }));
}

// General stock stills (Dec 11 order) + stock VIDEO (Phase 2),
// reworked Jan 2, 2027 (real-footage audit): the old lane queried
// Pexels first with per_page=5, only asked Pixabay when Pexels
// returned <5, tried only the first 3 list entries (Pixabay
// unreachable whenever Pexels returned >=3, even if all were
// used/dead/short), stopped query variants at the first non-empty
// result, and collapsed no-keys/auth/429/zero/unusable into one
// silent 'miss'. Now: both providers in PARALLEL, per_page>=10,
// results interleaved, provider status + miss reason recorded on
// the returned array (missReason/providerStatus), a 429 stops
// that provider for the rest of the build, portrait orientation
// for Shorts, smallest adequate file (width>=960 landscape)
// preferred so the download fits the rung slice. Keys from env
// only, never logged. Licence/provenance rides the asset into
// the manifest. Every step timed out; any failure is a miss with
// a recorded reason, never a job failure.
function stockMissReasonFromStatus(providerStatus) {
  const values = Object.values(providerStatus || {});
  if (!values.length) return 'zero';
  if (values.every((v) => v === 'no-key')) return 'no-keys';
  if (values.some((v) => v.startsWith('rate-limit') || v === 'stopped')) return 'rate-limit';
  if (values.some((v) => v.startsWith('auth'))) return 'auth';
  if (values.some((v) => v.startsWith('error'))) return 'error';
  return 'zero';
}
function pickStockFile(files, orientation = 'landscape') {
  const list = (Array.isArray(files) ? files : [])
    .map((f) => ({
      link: String(f?.link || f?.url || ''),
      width: Number(f?.width) || 0,
      height: Number(f?.height) || 0,
      size: Number(f?.size) || 0,
    }))
    .filter((f) => f.link && /\.mp4(\?|$)/i.test(f.link));
  if (!list.length) return null;
  const adequate = list.filter((f) => (orientation === 'portrait'
    ? (f.height >= 1280 || f.width >= 720)
    : f.width >= 960) && f.width <= 1920);
  if (adequate.length) {
    // Smallest adequate download wins: bytes when known, else width.
    return adequate.sort((a, b) => ((a.size || a.width * 1000) - (b.size || b.width * 1000)))[0];
  }
  const bounded = list.filter((f) => f.width > 0 && f.width <= 1920);
  if (bounded.length) return bounded.sort((a, b) => b.width - a.width)[0];
  return list.sort((a, b) => (a.width || Infinity) - (b.width || Infinity))[0];
}
function interleaveStockLists(a, b) {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i]) out.push(a[i]);
    if (b[i]) out.push(b[i]);
  }
  return out;
}
// One provider search with status capture. Returns
// { list, status } where status is ok:N | zero | no-key |
// auth:CODE | rate-limit:429 | stopped | error:msg.
async function stockProviderSearch(provider, key, providerState, run) {
  if (!key) return { list: [], status: 'no-key' };
  if (providerState?.stopped?.[provider]) return { list: [], status: 'stopped' };
  try {
    const res = await run();
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* release socket */ }
      if (res.status === 429) {
        if (providerState) {
          providerState.stopped = providerState.stopped || {};
          if (!providerState.stopped[provider]) {
            log.warn(`[documentary] Stock provider ${provider} rate-limited (429) — stopped for this build, other provider continues`);
          }
          providerState.stopped[provider] = true;
        }
        return { list: [], status: 'rate-limit:429' };
      }
      if (res.status === 401 || res.status === 403) {
        log.warn(`[documentary] Stock provider ${provider} auth failed (HTTP ${res.status}) — check the key; other provider continues`);
        return { list: [], status: `auth:${res.status}` };
      }
      log.warn(`[documentary] Stock provider ${provider} search failed (HTTP ${res.status})`);
      return { list: [], status: `error:http-${res.status}` };
    }
    const data = await res.json();
    const list = run.parse(data);
    return { list, status: list.length ? `ok:${list.length}` : 'zero' };
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return { list: [], status: 'error:timeout' };
    }
    return { list: [], status: `error:${String(error?.message || error).slice(0, 60)}` };
  }
}

async function searchStockStillsPdf(query, { signal, timeoutMs, env = process.env, fetchFn, orientation = 'landscape', providerState } = {}) {
  const fetchImpl = fetchFn || fetch;
  const pexelsKey = String(env.PEXELS_API_KEY || '').trim();
  const pixabayKey = String(env.PIXABAY_API_KEY || '').trim();
  const pexelsRun = () => fetchImpl(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=10&orientation=${orientation === 'portrait' ? 'portrait' : 'landscape'}`, {
    headers: { Authorization: pexelsKey },
    signal: pdfTimeoutSignal(signal, timeoutMs || 15000),
  });
  pexelsRun.parse = (data) => (Array.isArray(data?.photos) ? data.photos : [])
    .map((photo) => {
      const url = photo?.src?.large2x || photo?.src?.large || photo?.src?.original;
      return url ? { url: String(url), title: String(photo.alt || ''), description: String(photo.alt || ''), provider: 'pexels' } : null;
    }).filter(Boolean);
  const pixabayRun = () => fetchImpl(`https://pixabay.com/api/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&image_type=photo&orientation=${orientation === 'portrait' ? 'vertical' : 'horizontal'}&per_page=10`, {
    signal: pdfTimeoutSignal(signal, timeoutMs || 15000),
  });
  pixabayRun.parse = (data) => (Array.isArray(data?.hits) ? data.hits : [])
    .map((hit) => {
      const url = hit?.largeImageURL || hit?.webformatURL;
      return url ? { url: String(url), title: String(hit.tags || ''), description: String(hit.tags || ''), provider: 'pixabay' } : null;
    }).filter(Boolean);
  const [pexels, pixabay] = await Promise.all([
    stockProviderSearch('pexels', pexelsKey, providerState, pexelsRun),
    stockProviderSearch('pixabay', pixabayKey, providerState, pixabayRun),
  ]);
  const out = interleaveStockLists(pexels.list, pixabay.list);
  out.providerStatus = { pexels: pexels.status, pixabay: pixabay.status };
  out.missReason = out.length ? '' : stockMissReasonFromStatus(out.providerStatus);
  out.query = query;
  return out;
}

async function searchStockVideosPdf(query, { signal, timeoutMs, env = process.env, fetchFn, orientation = 'landscape', providerState } = {}) {
  if (!envFlag('MUSE_DOCUMENTARY_STOCK_VIDEO', true, env)) {
    const out = [];
    out.providerStatus = { pexels: 'disabled', pixabay: 'disabled' };
    out.missReason = 'disabled';
    out.query = query;
    return out;
  }
  const fetchImpl = fetchFn || fetch;
  const pexelsKey = String(env.PEXELS_API_KEY || '').trim();
  const pixabayKey = String(env.PIXABAY_API_KEY || '').trim();
  const pexelsRun = () => fetchImpl(`https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=10&orientation=${orientation === 'portrait' ? 'portrait' : 'landscape'}`, {
    headers: { Authorization: pexelsKey },
    signal: pdfTimeoutSignal(signal, timeoutMs || 15000),
  });
  pexelsRun.parse = (data) => (Array.isArray(data?.videos) ? data.videos : [])
    .map((video) => {
      const pick = pickStockFile(video?.video_files, orientation);
      if (!pick) return null;
      return {
        url: pick.link,
        source: String(video.url || pick.link),
        title: `Pexels stock video ${video.id || ''}`.trim(),
        duration: Number(video.duration) || 0,
        width: pick.width, height: pick.height, sizeBytes: pick.size,
        licence: 'Pexels License (free commercial use, no attribution required)',
        provider: 'pexels',
      };
    }).filter(Boolean);
  const pixabayRun = () => fetchImpl(`https://pixabay.com/api/videos/?key=${encodeURIComponent(pixabayKey)}&q=${encodeURIComponent(query)}&per_page=10`, {
    signal: pdfTimeoutSignal(signal, timeoutMs || 15000),
  });
  pixabayRun.parse = (data) => (Array.isArray(data?.hits) ? data.hits : [])
    .map((hit) => {
      const pick = pickStockFile(Object.values(hit?.videos || {}), orientation);
      if (!pick) return null;
      return {
        url: pick.link,
        source: String(hit.pageURL || pick.link),
        title: String(hit.tags || 'Pixabay stock video'),
        duration: Number(hit.duration) || 0,
        width: pick.width, height: pick.height, sizeBytes: pick.size,
        licence: 'Pixabay Content License (free commercial use, no attribution required)',
        provider: 'pixabay',
      };
    }).filter(Boolean);
  const [pexels, pixabay] = await Promise.all([
    stockProviderSearch('pexels', pexelsKey, providerState, pexelsRun),
    stockProviderSearch('pixabay', pixabayKey, providerState, pixabayRun),
  ]);
  const out = interleaveStockLists(pexels.list, pixabay.list);
  out.providerStatus = { pexels: pexels.status, pixabay: pixabay.status };
  out.missReason = out.length ? '' : stockMissReasonFromStatus(out.providerStatus);
  out.query = query;
  return out;
}

async function fetchStockVideoPdf(query, destPath, rawStem, clipDur, ctx, opts = {}) {
  const budgets = ctx.budgets || mediaBudgets();
  const searchFn = ctx.overrides?.searchStockVideosFn || searchStockVideosPdf;
  const orientation = opts.orientation
    || (Number(ctx.renderHeight) > Number(ctx.renderWidth) ? 'portrait' : 'landscape');
  const providerState = ctx.stockProviderState || (ctx.stockProviderState = { stopped: {} });
  const maxAttempts = Math.max(1, Number(opts.maxStockAttempts) || mediaSpeed.STOCK_CANDIDATE_CAP);
  const outcome = opts.stockOutcome || {};
  const telemetry = ctx.mediaTelemetry || null;
  const tryQueries = [String(query || '').trim()];
  const queryWords = String(query || '').trim().split(/\s+/).filter((w) => w.length >= 3);
  if (queryWords.length > 3) tryQueries.push(queryWords.slice(0, 3).join(' '));
  const classWords = [...clipGateTokens(query || '')].filter((w) => CLIP_SCENE_CLASS_TOKENS.has(w));
  if (classWords.length) tryQueries.push(classWords.slice(0, 2).join(' '));
  if (queryWords.length > 2) tryQueries.push(queryWords.slice(0, 2).join(' '));
  const seenQ = new Set();
  const seenUrls = new Set();
  let attempts = 0;
  let candidateCount = 0;
  let lastMissReason = '';
  let providerStatus = {};
  const finishMiss = (reason) => {
    outcome.query = String(query || '');
    outcome.missReason = reason || lastMissReason || 'zero';
    outcome.providerStatus = providerStatus;
    outcome.candidates = candidateCount;
    outcome.attempts = attempts;
    if (telemetry) {
      telemetry.stockMissReasons = telemetry.stockMissReasons || {};
      telemetry.stockMissReasons[outcome.missReason] = (telemetry.stockMissReasons[outcome.missReason] || 0) + 1;
    }
    log.info(`[documentary] Stock video miss for "${query}": reason=${outcome.missReason} providers=${JSON.stringify(providerStatus)} candidates=${candidateCount} download-attempts=${attempts}`);
    return null;
  };
  for (const sq of tryQueries) {
    const key = sq.toLowerCase();
    if (!sq || seenQ.has(key)) continue;
    seenQ.add(key);
    if (attempts >= maxAttempts) break;
    if (ctx.signal?.aborted) return finishMiss('budget');
    let candidates = [];
    try {
      if (telemetry) telemetry.stockSearches = (telemetry.stockSearches || 0) + 1;
      const found = await searchFn(sq, {
        signal: ctx.signal,
        timeoutMs: budgets.stockSearchTimeoutMs,
        env: ctx.env || process.env,
        fetchFn: ctx.overrides?.stockFetchFn,
        orientation,
        providerState,
      });
      candidates = Array.isArray(found) ? found : [];
      if (found?.providerStatus) providerStatus = { ...providerStatus, ...found.providerStatus };
      if (!candidates.length) {
        lastMissReason = found?.missReason || stockMissReasonFromStatus(providerStatus);
        // No-keys/auth/rate-limit/disabled will not heal on a
        // query variant — stop burning the slice.
        if (['no-keys', 'auth', 'rate-limit', 'disabled'].includes(lastMissReason)) break;
        continue;
      }
    } catch (error) {
      if (clipSupply.isAbortClassError(error, ctx.signal)) return finishMiss('budget');
      lastMissReason = 'error';
      log.info(`[documentary] Stock video search failed for "${sq}": ${error.message} — next variant`);
      continue;
    }
    candidateCount += candidates.length;
    if (telemetry) telemetry.stockCandidates = (telemetry.stockCandidates || 0) + candidates.length;
    // Iterate until maxAttempts USABLE candidates have been
    // download-attempted: used/dead/claimed/too-short skips are
    // prefiltered and never consume an attempt slot.
    for (const cand of candidates) {
      if (attempts >= maxAttempts) break;
      if (!cand?.url || seenUrls.has(cand.url)) continue;
      seenUrls.add(cand.url);
      if (ctx.deadMediaUrls?.has(cand.url) || ctx.usedMediaUrls?.has(cand.url)) continue;
      if (cand.duration > 0 && cand.duration < clipDur) continue;
      const claimedUrls = ctx.claimedMediaUrls || (ctx.claimedMediaUrls = new Set());
      if (!mediaParallel.claimCandidate(claimedUrls, cand.url)) continue;
      attempts += 1;
      if (telemetry) telemetry.stockDownloadAttempts = (telemetry.stockDownloadAttempts || 0) + 1;
      // Own stock candidate budget — excluded from the shared
      // zone cap so Commons can never starve this rung (and this
      // rung can never starve YouTube/re-source).
      if (opts.candidateBudget) opts.candidateBudget.used += 1;
      const rawPath = `${rawStem}-stock${attempts}.mp4`;
      try {
        const downloadFn = ctx.overrides?.stockDownloadFn;
        if (downloadFn) {
          await downloadFn(cand.url, rawPath, ctx);
        } else {
          await runProcess(CURL_BIN, [
            '-L', '--fail', '--max-time', String(Math.max(5, Math.floor((budgets.stockDownloadTimeoutMs || 120000) / 1000))),
            '--max-filesize', '209715200', '-o', rawPath, cand.url,
          ], { timeoutMs: budgets.stockDownloadTimeoutMs, signal: ctx.signal, label: 'curl stock video', logOutput: false });
        }
      } catch (error) {
        if (clipSupply.isAbortClassError(error, ctx.signal)) {
          claimedUrls.delete(cand.url);
          return finishMiss('budget');
        }
        ctx.deadMediaUrls?.add(cand.url);
        log.info(`[documentary] Stock video download failed (${cand.provider || 'stock'}): ${error.message} — next candidate`);
        continue;
      }
      const check = await verifyClipFile(rawPath, clipDur - 1);
      if (!check.ok) {
        ctx.deadMediaUrls?.add(cand.url);
        continue;
      }
      const startSec = check.duration > 10 + clipDur ? 5 : 0;
      const ok = await trimDownloadedClip(rawPath, destPath, clipDur, ctx.renderWidth, ctx.renderHeight, {
        signal: ctx.signal, label: ` stock ${cand.provider || ''}`, startSec, keepAudio: false, candidate: true,
      });
      if (!ok) {
        ctx.deadMediaUrls?.add(cand.url);
        continue;
      }
      if (!(await clipFrameGateAccepts(destPath, ctx, ` stock ${cand.provider || ''}`))) {
        ctx.deadMediaUrls?.add(cand.url);
        claimedUrls.delete(cand.url);
        continue;
      }
      ctx.usedMediaUrls?.add(cand.url);
      outcome.query = sq;
      outcome.missReason = '';
      outcome.providerStatus = providerStatus;
      outcome.candidates = candidateCount;
      outcome.attempts = attempts;
      log.info(`[documentary] Stock video ready for "${sq}" (${cand.provider}, ${cand.licence}) providers=${JSON.stringify(providerStatus)}`);
      return {
        path: destPath, source: cand.source, videoId: freeClipVideoId(cand.url),
        title: cand.title, hasAudio: false, licence: cand.licence, provider: cand.provider,
        rawPath, sourceDurationSec: check.duration, windowStartSec: startSec, candidateTrim: true,
        stockQuery: sq,
      };
    }
    // All candidates from this variant were unusable (prefiltered
    // or failed): continue to the next query variant while
    // download attempts remain.
    if (attempts < maxAttempts) lastMissReason = 'unusable';
  }
  return finishMiss(attempts > 0 || candidateCount > 0 ? 'unusable' : lastMissReason);
}

// Internet Archive lane (Jan 2, 2027 evening spec —
// clip_source_order youtube -> commons -> archive -> stock_video):
// advancedsearch for movie items, metadata for direct files,
// curl download of a bounded mp4/ogv/webm, ffprobe + trim +
// frame gate, provenance = archive.org/details page + item
// licence as listed. Pacing >=1s between searches build-wide;
// a 429/bot-check hard-stops Archive for the build and the
// ladder hands off to stock -> still. Any failure is a miss
// with a recorded reason, never a job failure.
async function searchArchiveVideos(query, { signal, timeoutMs, fetchFn, ctx = null } = {}) {
  const fetchImpl = fetchFn || fetch;
  const out = [];
  out.providerStatus = { archive: 'zero' };
  out.missReason = 'zero';
  out.query = query;
  if (ctx?.archiveStopped) {
    out.providerStatus.archive = 'stopped';
    out.missReason = 'rate-limit';
    return out;
  }
  // Pacing: reserve the slot synchronously so parallel lanes
  // cannot burst archive.org.
  if (ctx) {
    const now = Date.now();
    const waitMs = Math.max(0, (ctx.archiveNextSearchAt || 0) - now);
    ctx.archiveNextSearchAt = Math.max(now, ctx.archiveNextSearchAt || 0) + 1000;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  }
  const q = `(${query}) AND mediatype:movies`;
  const url = 'https://archive.org/advancedsearch.php'
    + `?q=${encodeURIComponent(q)}`
    + '&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=description&fl%5B%5D=downloads'
    + '&rows=10&sort%5B%5D=downloads+desc&output=json';
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
      signal: pdfTimeoutSignal(signal, timeoutMs || 15000),
    });
  } catch (error) {
    out.providerStatus.archive = `error:${String(error?.message || error).slice(0, 60)}`;
    out.missReason = 'error';
    return out;
  }
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* release socket */ }
    if (res.status === 429 || res.status === 403) {
      if (ctx) ctx.archiveStopped = true;
      log.warn(`[documentary] Internet Archive stopped for this build (HTTP ${res.status}) — handing off to stock/still`);
      out.providerStatus.archive = `rate-limit:${res.status}`;
      out.missReason = 'rate-limit';
    } else {
      out.providerStatus.archive = `error:http-${res.status}`;
      out.missReason = 'error';
    }
    return out;
  }
  let data;
  try { data = await res.json(); } catch { out.missReason = 'error'; return out; }
  const docs = Array.isArray(data?.response?.docs) ? data.response.docs : [];
  for (const doc of docs.slice(0, 10)) {
    if (!doc?.identifier) continue;
    out.push({
      identifier: String(doc.identifier),
      title: String(doc.title || doc.identifier),
      description: String(Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || ''),
      source: `https://archive.org/details/${encodeURIComponent(String(doc.identifier))}`,
      provider: 'archive',
    });
  }
  out.providerStatus.archive = out.length ? `ok:${out.length}` : 'zero';
  out.missReason = out.length ? '' : 'zero';
  return out;
}

async function fetchArchiveClipPdf(query, destPath, rawStem, clipDur, ctx, opts = {}) {
  const budgets = ctx.budgets || mediaBudgets();
  const searchFn = ctx.overrides?.searchArchiveFn || searchArchiveVideos;
  const fetchImpl = ctx.overrides?.archiveFetchFn || fetch;
  const outcome = opts.archiveOutcome || {};
  const finishMiss = (reason, candidates = 0, attempts = 0) => {
    outcome.query = query;
    outcome.missReason = reason;
    outcome.candidates = candidates;
    outcome.attempts = attempts;
    log.info(`[documentary] Archive miss for "${query}": reason=${reason} candidates=${candidates} attempts=${attempts}`);
    return null;
  };
  if (ctx.archiveStopped || isPdfSourcePaused(ctx.stoppedUntil, 'archive')) {
    return finishMiss('rate-limit');
  }
  let items = [];
  try {
    items = await searchFn(query, {
      signal: ctx.signal, timeoutMs: budgets.stockSearchTimeoutMs,
      fetchFn: ctx.overrides?.archiveFetchFn, ctx,
    });
  } catch (error) {
    if (clipSupply.isAbortClassError(error, ctx.signal)) return finishMiss('budget');
    return finishMiss('error');
  }
  if (!items.length) return finishMiss(items.missReason || 'zero');
  const jobForGate = { title: ctx.job?.title || '', topicTag: ctx.topicTag || '', niche: ctx.job?.niche };
  const subjectTokens = [...clipGateTokens(opts.clipQuery || query)]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w));
  const entityToken = String(opts.entity || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).pop() || '';
  // Rank by subject-token hits (stable) so the bounded attempts
  // spend on the most plausible candidates first.
  const ranked = items.map((item, idx) => {
    const hayTokens = clipGateTokens(`${item.title} ${item.description || ''}`);
    const hits = subjectTokens.filter((w) => clipTokenHits(w, hayTokens));
    return { item, idx, hits };
  }).sort((a, b) => (b.hits.length - a.hits.length) || (a.idx - b.idx));
  let attempts = 0;
  let gateRejected = 0;
  for (const { item, hits } of ranked) {
    if (attempts >= 3) break;
    if (ctx.signal?.aborted) return finishMiss('budget', items.length, attempts);
    if (ctx.usedMediaUrls?.has(item.source) || ctx.deadMediaUrls?.has(item.source)) continue;
    // Relevance gate (Jan 2 proof defect 5): exact beats keep the
    // strict title gate (>=2 tokens or the entity token).
    // General/stock_only beats are RELAXED — Archive titles/
    // descriptions are opaque (identifier-like titles, empty
    // descriptions) and the >=1-token gate rejected every
    // candidate (attempts=0 on candidates=10/5/3) while the
    // search itself already matched the query in full metadata.
    // Relaxed relevance: hit-ranked order + hard rejects only
    // (negative title signal, cross-franchise/wrong-game via
    // isRelatedClipCandidate); VISION decides on the frames.
    const relevant = opts.clipTag === 'exact'
      ? (hits.length >= 2 || (entityToken && hits.includes(entityToken)) || subjectTokens.length <= 1 && hits.length >= 1)
      : !clipTitleHasNegativeSignal(item.title, `${opts.clipQuery || query} ${query}`);
    if (!relevant || !isRelatedClipCandidate(
      { title: item.title, description: item.description || '' }, jobForGate,
      { support: opts.clipTag !== 'exact', role: opts.role })) { gateRejected += 1; continue; }
    let meta;
    try {
      const res = await fetchImpl(`https://archive.org/metadata/${encodeURIComponent(item.identifier)}`, {
        headers: { 'User-Agent': WIKIMEDIA_USER_AGENT },
        signal: pdfTimeoutSignal(ctx.signal, budgets.stockSearchTimeoutMs),
      });
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* release socket */ }
        if (res.status === 429 || res.status === 403) {
          ctx.archiveStopped = true;
          ctx.stoppedUntil?.set('archive', Infinity);
          log.warn(`[documentary] Internet Archive stopped for this build (metadata HTTP ${res.status}) — handing off to stock/still`);
          return finishMiss('rate-limit', items.length, attempts);
        }
        continue;
      }
      meta = await res.json();
    } catch (error) {
      if (clipSupply.isAbortClassError(error, ctx.signal)) return finishMiss('budget', items.length, attempts);
      continue;
    }
    const files = (Array.isArray(meta?.files) ? meta.files : [])
      .filter((f) => /\.(mp4|ogv|webm|m4v|mov)$/i.test(String(f?.name || ''))
        && Number(f.size || 0) > 16384 && Number(f.size || 0) <= 100 * 1024 * 1024
        && !(Number(f.length) > 0 && Number(f.length) < clipDur))
      .sort((a, b) => (Number(a.size) || Infinity) - (Number(b.size) || Infinity));
    if (!files.length) continue;
    const file = files[0];
    const downloadUrl = `https://archive.org/download/${encodeURIComponent(item.identifier)}/${encodeURIComponent(file.name)}`;
    if (ctx.usedMediaUrls?.has(downloadUrl) || ctx.deadMediaUrls?.has(downloadUrl)) continue;
    const claimedUrls = ctx.claimedMediaUrls || (ctx.claimedMediaUrls = new Set());
    if (!mediaParallel.claimCandidate(claimedUrls, downloadUrl)) continue;
    attempts += 1;
    if (opts.candidateBudget) opts.candidateBudget.used += 1;
    const rawPath = `${rawStem}-archive${attempts}.mp4`;
    try {
      const downloadFn = ctx.overrides?.archiveDownloadFn;
      if (downloadFn) {
        await downloadFn(downloadUrl, rawPath, ctx);
      } else {
        await runProcess(CURL_BIN, [
          '-L', '--fail', '--max-time', String(Math.max(5, Math.floor((budgets.stockDownloadTimeoutMs || 120000) / 1000))),
          '--max-filesize', '104857600', '-A', WIKIMEDIA_USER_AGENT, '-o', rawPath, downloadUrl,
        ], { timeoutMs: budgets.stockDownloadTimeoutMs, signal: ctx.signal, label: 'curl archive video', logOutput: false });
      }
    } catch (error) {
      if (clipSupply.isAbortClassError(error, ctx.signal)) {
        claimedUrls.delete(downloadUrl);
        return finishMiss('budget', items.length, attempts);
      }
      ctx.deadMediaUrls?.add(downloadUrl);
      log.info(`[documentary] Archive download failed (${item.identifier}): ${error.message} — next candidate`);
      continue;
    }
    const check = await verifyClipFile(rawPath, clipDur - 1);
    if (!check.ok) { ctx.deadMediaUrls?.add(downloadUrl); continue; }
    const startSec = check.duration > 10 + clipDur ? 5 : 0;
    const ok = await trimDownloadedClip(rawPath, destPath, clipDur, ctx.renderWidth, ctx.renderHeight, {
      signal: ctx.signal, label: ' archive', startSec, keepAudio: false, candidate: true,
    });
    if (!ok || !(await clipFrameGateAccepts(destPath, ctx, ' archive'))) {
      ctx.deadMediaUrls?.add(downloadUrl);
      claimedUrls.delete(downloadUrl);
      continue;
    }
    ctx.usedMediaUrls?.add(downloadUrl);
    ctx.usedMediaUrls?.add(item.source);
    const licence = String(meta?.metadata?.licenseurl || meta?.metadata?.rights || 'Internet Archive item — licence as listed on the item page');
    log.info(`[documentary] Archive clip ready for "${query}" (${item.title}, ${licence})`);
    outcome.query = query;
    outcome.missReason = '';
    outcome.candidates = items.length;
    outcome.attempts = attempts;
    return {
      path: destPath, source: item.source, videoId: freeClipVideoId(downloadUrl),
      identifier: item.identifier,
      title: item.title, hasAudio: false, licence, provider: 'archive',
      rawPath, sourceDurationSec: check.duration, windowStartSec: startSec, candidateTrim: true,
      matchTier: opts.clipTag === 'exact' ? 'exact' : 'generic',
    };
  }
  // Honest miss reason: candidates existed but the gate rejected
  // every one is 'gate', never 'zero' (zero = search returned
  // nothing) — the proof logs conflated the two.
  return finishMiss(attempts > 0 ? 'unusable' : gateRejected > 0 ? 'gate' : 'zero', items.length, attempts);
}

// Rung 3 — image-search still for one shot. curl downloads the pick;
// magic bytes + size verify it (PDF: curl + `file`). First verified,
// related, never-before-served still wins. Returns the asset or null.
async function fetchStillPdf(rawQuery, destStem, ctx) {
  const { signal, job, imageRegistry, projectDir } = ctx;
  // Still-query cleanup (Dec 31 Phase 1): strip shot number /
  // "documentary" / wrong anchor junk; entity anchor only on
  // anchor/evidence beats, support stills scene-only. The niche
  // anchor label survives (relatedness gate). Kill-switch
  // MUSE_DOCUMENTARY_STILL_QUERY_CLEAN=0.
  const query = envFlag('MUSE_DOCUMENTARY_STILL_QUERY_CLEAN', true, ctx.env || process.env)
    ? mediaSpeed.cleanStillQuery(rawQuery, {
      role: ctx.clipRole || '', stockOk: Boolean(ctx.stockOk),
      keepTokens: [ctx.clipQuery || '', ctx.commonsQuery || ''],
      entityTokens: [job?.title || '', ctx.speaker || '', ctx.entity || ''],
      stripLeadingWords: (() => {
        const first = String(rawQuery || '').trim().split(/\s+/)[0] || '';
        const franchise = franchiseInSignal(first.toLowerCase());
        return franchise && franchise !== (job?.niche?.franchise || '') ? [first] : [];
      })(),
      anchorLabel: job?.niche?.label || '',
    })
    : rawQuery;
  if (query !== rawQuery) {
    log.info(`[documentary] Still query cleaned: "${rawQuery}" -> "${query}"`);
  }
  // Candidate lists in order, each tried only if the previous landed
  // nothing: stock APIs (supporting shots only), the specific image
  // search, then a generalized stock-phrased search. No list is
  // fetched until the one before it misses — no wasted requests.
  const candidateLists = [];
  if (ctx.stockOk) {
    candidateLists.push(async () => (ctx.overrides?.searchStockFn || searchStockStillsPdf)(query, {
      signal, timeoutMs: Math.min(15000, ctx.budgets.stillSearchTimeoutMs), fetchFn: ctx.overrides?.stockFetchFn,
      // Jan 2 audit: stock stills read ctx.env (keys fetched into
      // memory / harness env snapshots), not bare process.env.
      env: ctx.env || process.env,
      orientation: Number(ctx.renderHeight) > Number(ctx.renderWidth) ? 'portrait' : 'landscape',
      providerState: ctx.stockProviderState || (ctx.stockProviderState = { stopped: {} }),
    }));
  }
  candidateLists.push(async () => (ctx.overrides?.searchStillsFn || searchStillsPdf)(query, { signal, timeoutMs: ctx.budgets.stillSearchTimeoutMs }));
  if (ctx.stockOk) {
    const general = `${simplifyQuery(query) || query} stock photo`;
    candidateLists.push(async () => (ctx.overrides?.searchStillsFn || searchStillsPdf)(general, { signal, timeoutMs: ctx.budgets.stillSearchTimeoutMs }));
  }
  for (const loadCandidates of candidateLists) {
  let candidates;
  try {
    candidates = await loadCandidates();
  } catch (error) {
    log.info(`[documentary] Image search failed for "${query}": ${error.message}`);
    continue;
  }
  for (const cand of candidates || []) {
    const url = String(cand?.url || '').trim();
    if (!url) continue;
    // The gate reads url + title + alt: the still result's description
    // is the engine's own account of the image, so it rides as alt —
    // without it the gate only ever sees the URL.
    if (ctx.stockOk) {
      // Supporting stock is generalized by design — no niche signal
      // required — but a different franchise or a blocked URL still
      // never ships.
      const signalText = `${url} ${cand.title || ''} ${cand.description || ''}`.toLowerCase();
      const niche = job?.niche || deriveNicheAnchors(job);
      const wrongFranchise = niche?.franchise && franchiseInSignal(signalText) && franchiseInSignal(signalText) !== niche.franchise;
      if (wrongFranchise || BLOCKED_IMAGE_URLS.includes(normalizeImageUrl(url))) continue;
    } else if (!isRelatedImageCandidate({ url, title: cand.title, alt: cand.description || '' }, job)) continue;
    const urlKey = normalizeImageUrl(url);
    if (imageRegistry.usedUrls.has(urlKey)) continue;
    imageRegistry.usedUrls.add(urlKey);
    const tmpPath = `${destStem}.tmp`;
    try {
      await runProcess(CURL_BIN, ['-L', '--fail', '--max-time', String(Math.max(5, Math.floor(ctx.budgets.stillDownloadTimeoutMs / 1000))), '-o', tmpPath, url], {
        timeoutMs: ctx.budgets.stillDownloadTimeoutMs, signal, label: 'curl still', logOutput: false,
      });
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(tmpPath);
    } catch {
      continue;
    }
    const ext = isValidImageBuffer(buf);
    if (!ext || buf.length < 8192) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      continue;
    }
    const dest = `${destStem}${ext}`;
    try {
      fs.renameSync(tmpPath, dest);
    } catch {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      continue;
    }
    const asset = { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: url };
    if (!registerImageAsset(asset, projectDir, imageRegistry)) {
      log.info(`[documentary] Still repeats an already-served image — trying the next candidate (${url.slice(0, 100)})`);
      continue;
    }
    log.info(`[documentary] Still ready for "${query}" (${url.slice(0, 100)})`);
    return asset;
  }
  }
  return null;
}

// The media plan (agent research): work/<jobId>/media-plan.json, or
// overrides.mediaPlan. YouTube is NEVER searched from code — its
// direct URLs come only from here and from the plan's per-shot
// sourceUrl, researched by the agent with browser.search. Shape:
//   { "youtube": { "<shotIndex>": ["https://www.youtube.com/watch?v=...", ...] },
//     "youtubeUrls": ["..."],            // global fallback list, any shot
//     "commons":  { "<shotIndex>": ["https://commons.wikimedia.org/wiki/File:....", ...] } }
// A missing plan is fine — the YouTube rung falls back to the shots'
// own sourceUrl fields, and is skipped only when those are empty too.
function loadMediaPlan(workDir, overrides = {}) {
  if (overrides && typeof overrides.mediaPlan === 'object' && overrides.mediaPlan) {
    return normalizeMediaPlan(overrides.mediaPlan);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(workDir, 'media-plan.json'), 'utf8'));
    return normalizeMediaPlan(raw);
  } catch {
    return { youtubeByShot: new Map(), youtubeUrls: [], commonsByShot: new Map() };
  }
}
function normalizeMediaPlan(raw) {
  const plan = { youtubeByShot: new Map(), youtubeUrls: [], commonsByShot: new Map() };
  const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  // Duration discipline on load too (clip-supply fix): known
  // >900s entries dropped, <=600s preferred — old checkpoints
  // carried 3/6 elephant URLs over 900s into every shot.
  for (const [k, v] of Object.entries(raw?.youtube || {})) {
    plan.youtubeByShot.set(String(k), clipSupply.orderResearchUrls(asList(v)));
  }
  plan.youtubeUrls = clipSupply.orderResearchUrls(asList(raw?.youtubeUrls));
  for (const [k, v] of Object.entries(raw?.commons || {})) plan.commonsByShot.set(String(k), asList(v));
  return plan;
}

const PDF_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'with', 'and', 'from', 'to', 'for', 'at', 'by', 'is', 'its', 'as']);
// Pass 2 query: the shot's query reduced to its significant words,
// so the retry spends FRESH Commons candidates instead of repeating
// the exact query that just missed.
function simplifyQuery(query) {
  const words = String(query || '').toLowerCase().split(/[^\p{L}\p{N}\p{M}]+/u).filter((w) => w && !PDF_STOPWORDS.has(w));
  // Dedupe (order-preserving): a simplified retry must actually
  // simplify — repeated anchor/subject words wasted the 5-word
  // budget ("gta vi gta vi vice" -> "gta vi vice").
  return [...new Set(words)].slice(0, 5).join(' ');
}

// Motion guarantee for stills standing in for planned clips (5-min
// GTA VI test, defect 3). Pure: (shots, mediaResults) -> overrides
// by shot index: { animated: true, motion: 'diagonal_drift' } for
// every shot whose plan said kind=video but whose final asset is an
// image with motion 'static', plus the closing shot unconditionally
// when it is a still with motion 'static'. A deliberate calm still
// (planned kind=image, motion static) is untouched — only the
// fallback case is fixed, where the plan expected moving footage.
// Exported for tests.
const CLOSING_STILL_MOTION = 'diagonal_drift';
function ensureVideoPlannedStillsMove(shots, mediaResults) {
  const out = {};
  const list = Array.isArray(shots) ? shots : [];
  for (let i = 0; i < list.length; i += 1) {
    const shot = list[i] || {};
    const result = (Array.isArray(mediaResults) ? mediaResults : [])[i] || {};
    if (result.assetType !== 'image') continue;
    if (shot.motion !== 'static') continue;
    const isClosing = i === list.length - 1;
    if (shot.kind === 'video' || isClosing) {
      out[i] = { animated: true, motion: CLOSING_STILL_MOTION };
    }
  }
  return out;
}

// --- PDF media resolution (replaces the old lanes) ----------------------
// Sequential, one shot at a time (PDF discipline — low volume by
// design, no parallel lanes, no egress pool). Per shot:
//   checkpoint -> Commons clip -> YouTube direct (per-shot sourceUrl,
//   then plan) -> re-source for video-planned shots (PDF §7) ->
//   image-search still (disclosed last resort for a planned clip).
// Pass 2 re-runs still-missed shots once with a
// simplified query. Last resort is the closest verified reuse
// (least-used, disclosed in the manifest and the report — never a
// graphic). A job with zero verified assets anywhere fails loudly.
// Same return shape as before, so render() is untouched:
// { resolvedShots, videoShotCount, imageShotCount, graphicShotCount: 0,
//   mediaSources, mediaCheckpoints, mediaResults, mediaMisses,
//   mediaReport, heroIndices (= clip indices), clipIndices }.
// mediaReport is the per-shot provenance the manifest carries: one
// entry per shot (asset or honest miss, reuse disclosed).
// Pool-window tier (Dec 29 landfix). The old gate excluded anchor
// tokens (>40% of shots — usually the ENTITY, e.g. "cheetah") and
// then demanded >=2 remaining tokens in the source title, so the
// pool never fired on entity-anchored films: cheetah retry landed
// 5 long sources (234-465s) and reused zero windows while 12 video
// shots starved. Evidence now = source title/categories PLUS the
// verified subject (the landing shot's clipQuery — that window was
// vision-checked, so the source's subject is proven, not assumed;
// the Dec 29 self-fulfilling bug was using it WITHOUT vision and
// matching on anchor words alone for a DIFFERENT entity).
//  - exact: shot entity token hits evidence AND (overlap>=2 OR
//    entity is in the verified subject/title). A lion shot against
//    a honey-badger source: entity misses -> never exact.
//  - generic: >=1 subject overlap + scene-class corroboration.
// Every window still passes frame gate + per-clip vision.
function poolWindowTier(entry, clipQuery, query, { generic = false } = {}) {
  const want = [...clipGateTokens(clipQuery)].filter((w) => !GENERIC_CLIP_TOKENS.has(w));
  if (!want.length) return '';
  if (clipTitleHasNegativeSignal(entry.title || '', `${clipQuery} ${query}`)) return '';
  const evidence = entry.subjectTokens instanceof Set ? entry.subjectTokens
    : clipGateTokens(`${entry.title || ''} ${(entry.categories || []).join(' ')} ${entry.verifiedSubject || ''}`);
  const overlap = want.filter((w) => clipTokenHits(w, evidence));
  const entity = want.find((w) => !CLIP_SCENE_CLASS_TOKENS.has(w)) || '';
  const entityHit = entity && clipTokenHits(entity, evidence);
  if (entityHit && (overlap.length >= 2 || clipTokenHits(entity, clipGateTokens(`${entry.title || ''} ${entry.verifiedSubject || ''}`)))) return 'exact';
  if (generic && overlap.length >= 1) {
    const signalClass = [...evidence].filter((t) => CLIP_SCENE_CLASS_TOKENS.has(t));
    const wantClass = want.filter((w) => CLIP_SCENE_CLASS_TOKENS.has(w));
    if (signalClass.length >= 2 || wantClass.some((w) => clipTokenHits(w, evidence))) return 'generic';
  }
  return '';
}

// Rejected candidate-window identity (Dec 30 CZ078 loop): a clip
// window vision already rejected for a shot query must never be
// re-visioned or re-trimmed on a later pass/restart. Keyed by
// source + window + query so the same source can still serve a
// different shot/window it actually fits.
function rejectedClipWindowKey({ source = '', windowStartSec = 0, windowEndSec = 0, query = '' } = {}) {
  const start = Math.round(Number(windowStartSec) || 0);
  const end = Math.round(Number(windowEndSec) || 0);
  return `${String(source || '').trim()}|${start}-${end}|${String(query || '').trim().toLowerCase()}`;
}
// Resume rule (Dec 30): once media is complete AND rendering has
// started (render chunks/checkpoint on disk), a restart resumes
// rendering — the deferred clip-retry upgrade pass is skipped
// entirely. Retry only runs before first render or when media
// was incomplete.
function shouldSkipClipRetry({ renderStarted = false, mediaCheckpointComplete = false } = {}) {
  return Boolean(renderStarted && mediaCheckpointComplete);
}
function detectRenderStarted(projectDir) {
  try {
    const rc = JSON.parse(fs.readFileSync(path.join(projectDir, 'render-checkpoint.json'), 'utf8'));
    if (rc && rc.completed && Object.keys(rc.completed).length) return true;
  } catch { /* no render checkpoint yet */ }
  try {
    return fs.readdirSync(path.join(projectDir, 'render-chunks'))
      .some((f) => /\.mp4$/i.test(f));
  } catch { return false; }
}

async function resolveDocumentaryMedia({
  shots, projectDir, workDir, job, topicTag, signal, pythonBin,
  renderWidth, renderHeight, onProgress, mediaCheckpoints: savedCheckpoints,
  savedCheckpointMeta = null, genreId = '',
  mediaCheckpointPath, inputDigest, overrides = {},
}) {
  const budgets = mediaBudgets();
  const mediaStartedAtMs = Date.now();
  let mediaCheckpoints = savedCheckpoints ? { ...savedCheckpoints } : {};
  // Persisted rejected candidate-windows per shot (Dec 30): loaded
  // from the media checkpoint so a restart never re-vision/re-trim
  // a window already rejected for that shot query.
  const rejectedWindowsByShot = new Map();
  for (const [idx, entry] of Object.entries(mediaCheckpoints)) {
    const list = Array.isArray(entry?.rejectedClipWindows) ? entry.rejectedClipWindows : [];
    if (list.length) rejectedWindowsByShot.set(Number(idx), list.filter((r) => r && r.source));
  }
  const renderStartedAtMediaStart = detectRenderStarted(projectDir);
  const mediaCheckpointCompleteAtStart = shots.length > 0
    && shots.every((_, idx) => Boolean(mediaCheckpoints[String(idx)]?.assetPath));
  const mediaPlan = loadMediaPlan(workDir, overrides);
  // Niche for the whole media stage (Dec 3 strict rule): derived
  // once from the job + the plan's own queries — a GTA VI video
  // whose title never says "GTA" (VE023: "Can You Rob a Bank
  // Without Getting Caught?", topicTag "BANK HEIST") is still tagged
  // by its queries. Threaded to the gates via job.niche (the gates
  // read job.niche first, else derive it from the job text).
  const niche = deriveNicheAnchors(job, shots.map((s) => s.query));
  const jobWithNiche = niche ? { ...job, niche } : job;
  if (niche) log.info(`[documentary] PDF media niche: ${niche.franchise} (anchor "${niche.label}") — stills and clips must carry a niche signal`);
  // Checkpoint niche guard (Dec 11 deep fix): saved media was gated
  // for the niche recorded in the checkpoint file. If the job's
  // niche has changed since (the Dongtao mis-tag fix un-tags a coal
  // documentary that was fetched as GTA), the saved assets were
  // accepted under the wrong gate — discard them and fetch clean
  // rather than shipping poisoned media. A legacy checkpoint with
  // no recorded niche is kept, but its shots must exact-match the
  // current queries (see validateCheckpointShot).
  const savedNiche = savedCheckpointMeta && 'niche' in savedCheckpointMeta
    ? (savedCheckpointMeta.niche?.franchise || '')
    : null;
  const checkpointNicheKnown = savedNiche !== null;
  if (checkpointNicheKnown && savedNiche !== (niche?.franchise || '') && Object.keys(mediaCheckpoints).length) {
    log.warn(`[documentary] Saved media checkpoint was gated for niche "${savedNiche || 'none'}" but this job's niche is "${niche?.franchise || 'none'}" — discarding ${Object.keys(mediaCheckpoints).length} checkpoint shot(s) and fetching clean`);
    mediaCheckpoints = {};
  }
  // A 429 / bot-check STOPS a source for the build (PDF §6/§10 —
  // "One 429 means stop"); a candidate 403 kills that candidate
  // and the source stops only after 403s on
  // PDF_CANDIDATE_FAILURE_LIMIT consecutive candidate failures (or a Commons
  // API-level 403). The 10-minute cool-down that used to re-open
  // a stopped source in pass 2 only re-burned the same doomed
  // attempts. The verdict is per-day, not permanent — the source
  // is tested once on the next build day. `stoppedUntil` holds
  // Infinity for a stopped source; isPdfSourcePaused reads it
  // like any deadline.
  const stoppedUntil = new Map();
  const usedVideoIds = new Set();
  const usedMediaUrls = new Set();
  // Dead-URL memory (Dec 9 fix): a URL that failed to download or
  // failed ffprobe is never attempted again in this build — not by
  // the next shot, not by the re-source round, not by pass 2.
  // TC039 tried "Golden State Valkyries ... 44.webm" 41 times and
  // "Types of Evacuations from California OES.ogv" 37 times: the
  // Commons search returns the same top files for similar queries,
  // and nothing remembered the failures.
  const deadMediaUrls = new Set();
  const deadVideoIds = new Set();
  const usedAssetPaths = new Set();
  const imageRegistry = createImageRegistry();
  const mediaSources = [];
  const verifiedFallbacks = [];
  let mediaMisses = [];
  const mediaReport = [];
  const fallbackUsage = new Map();
  const mediaResults = new Array(shots.length).fill(null);
  const clipIndices = [];
  let videoShotCount = 0;
  let imageShotCount = 0;
  const graphicShotCount = 0;
  let mediaResolvedCount = 0;

  // Direct callers may omit kind: a kindless shot is video-planned
  // (the pre-Jan-2 ladder treated kind!=='image' as clip-eligible).
  for (const sh of shots) if (!sh.kind) sh.kind = 'video';
  const rawDir = path.join(projectDir, 'footage-raw');
  fs.mkdirSync(path.join(projectDir, 'public', 'footage'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'public', 'images'), { recursive: true });
  fs.mkdirSync(rawDir, { recursive: true });

  // Beat-first plan (PDF §1): one search need per beat/shot, written
  // BEFORE any search — the shopping list the whole stage works from.
  log.info(`[documentary] PDF media plan: ${shots.length} shot(s), clip_source_order=["youtube","commons","archive","stock_video"], all video lanes exhausted before image-search stills; one 429 stops a source, a candidate failure skips that candidate and ${PDF_CANDIDATE_FAILURE_LIMIT} consecutive failures stop the source`);
  log.info(`[documentary] Media lanes: ${mediaParallel.mediaLanes(overrides.env || process.env)} shot lane(s), semaphores ffmpeg ${ffmpegSemaphore.cap} / Commons ${mediaParallel.semaphoreCap('commons', overrides.env || process.env)} / vision ${mediaParallel.semaphoreCap('vision', overrides.env || process.env)} / still ${mediaParallel.semaphoreCap('still', overrides.env || process.env)}, YouTube pacing ${budgets.ytPacingMs}ms global, speculative still ${mediaParallel.speculativeStillDelayMs('mid', overrides.env || process.env) === null ? 'off' : 'on (intro T+90s, mid T+60s, end T+30s)'}`);
  {
    const model = mediaSpeed.mediaBudgetModel({ totalShots: shots.length, lanes: mediaParallel.mediaLanes(overrides.env || process.env), budgetsMs: budgets.zoneShotBudgetMs });
    log.info(`[documentary] Media budget model: zone budgets intro ${budgets.zoneShotBudgetMs.intro / 1000}s/mid ${budgets.zoneShotBudgetMs.mid / 1000}s/end ${budgets.zoneShotBudgetMs.end / 1000}s (Commons search ~12s + YT extraction ~35s + section ~15s + trim/gate ~8s + vision ~25s + finalize ~8s serial path), attempted ~${model.attempted}/${shots.length} shots, worst-case clip-ladder wall ~${Math.round(model.worstWallMs / 60000)}min over ${model.lanes} lane(s) if every attempted shot burns its full budget (landed shots exit early; clip-retry pass separately capped ${Math.round(budgets.clipRetryTotalBudgetMs / 1000)}s)`);
  }
  for (let i = 0; i < shots.length; i += 1) {
    log.info(`[documentary] PDF need ${i + 1}/${shots.length} (${shots[i].beat}): "${shots[i].query}"`);
  }
  if (!mediaPlan.youtubeUrls.length && ![...mediaPlan.youtubeByShot.values()].some((l) => l.length) && !shots.some((s) => String(s.sourceUrl || '').trim() || (Array.isArray(s.sourceUrls) && s.sourceUrls.length))) {
    log.info('[documentary] No media plan with YouTube URLs and no per-shot sourceUrl found — the YouTube rung is skipped; the film is built from Commons clips + stills');
  }

  const writeMediaCheckpoint = () => {
    // Record the niche the media was gated for and the plan size, so
    // a later resume can tell poisoned/misaligned checkpoints from
    // resumable ones instead of trusting or discarding blindly.
    writeJsonAtomic(mediaCheckpointPath, {
      digest: inputDigest,
      updatedAt: new Date().toISOString(),
      niche: niche ? { franchise: niche.franchise, label: niche.label } : null,
      shotCount: shots.length,
      shots: mediaCheckpoints,
    });
  };
  const pct = () => 28 + Math.round((mediaResolvedCount / Math.max(1, shots.length)) * 32);
  const isRejectedClipWindow = (i, source, windowStartSec, windowEndSec, query) => {
    // Overlap match, not exact-end: clip duration can differ
    // between passes, the rejected footage is the same.
    const start = Number(windowStartSec) || 0;
    const end = Number(windowEndSec) || start;
    return (rejectedWindowsByShot.get(i) || []).some((r) => {
      if (String(r.source || '').trim() !== String(source || '').trim()) return false;
      if (String(r.query || '').trim().toLowerCase() !== String(query || '').trim().toLowerCase()) return false;
      const rStart = Number(r.windowStartSec) || 0;
      const rEnd = Number(r.windowEndSec) || rStart;
      return rEnd > rStart ? (start < rEnd && end > rStart) : start === rStart;
    });
  };
  const recordRejectedClipWindow = (i, { source, windowStartSec = 0, windowEndSec = 0, query = '', rung = '', reason = '' }) => {
    if (!source) return;
    const entry = {
      source: String(source), windowStartSec: Math.round(Number(windowStartSec) || 0),
      windowEndSec: Math.round(Number(windowEndSec) || 0),
      query: String(query || ''), rung, reason: String(reason || '').slice(0, 160),
      rejectedAt: new Date().toISOString(),
    };
    const list = rejectedWindowsByShot.get(i) || [];
    if (list.some((r) => rejectedClipWindowKey(r) === rejectedClipWindowKey(entry))) return;
    list.push(entry);
    rejectedWindowsByShot.set(i, list.slice(-80));
    // Persist immediately: a restart mid-pass must not lose the
    // rejection and re-burn vision/trim on the same window.
    const prior = mediaCheckpoints[String(i)] || {};
    mediaCheckpoints[String(i)] = { ...prior, rejectedClipWindows: rejectedWindowsByShot.get(i) };
    try { writeMediaCheckpoint(); } catch { /* checkpoint write retried on accept */ }
  };
  const reportUpsert = (entry) => {
    const existing = mediaReport.find((r) => r.shot === entry.shot);
    if (existing) Object.assign(existing, entry);
    else mediaReport.push(entry);
  };

  // YouTube landed budget (Dec 29 order: maximize Commons +
  // YouTube clips, 60-70% attempts): 6 landed YouTube clips per
  // 60s of film (was 4 — at 65% attempts the old cap starved
  // long films). Extraction pacing/breaker discipline unchanged.
  const totalFilmSec = shots.reduce((acc, s) => acc + (Number(s.dur) || 0), 0) / FPS;
  const ytClipBudget = Math.max(9, Math.ceil(totalFilmSec / 60) * 9);
  // Per-shot clip-attempt provenance (PDF §8): every clip rung
  // attempt and its outcome, so a rejected clip is on the record
  // instead of invisible like Leonida's 25 audio-only downloads.
  const clipAttemptsByShot = new Map();
  const ctx = {
    signal, pythonBin, job: jobWithNiche, topicTag, projectDir, workDir,
    renderWidth, renderHeight, budgets, overrides,
    stoppedUntil, usedVideoIds, usedMediaUrls, deadMediaUrls, deadVideoIds, imageRegistry,
    ytClipBudget, ytClipsAccepted: 0,
    // Dec 11 deep fix: per-build Commons search memory. The same
    // normalized query (including empty/timeout results) is never
    // searched twice in one build, and repeated search timeouts
    // pause the Commons search rung instead of stacking a timeout
    // on every shot (see fetchCommonsClipPdf).
    // Consecutive candidate-failure streak per source (see
    // notePdfCandidateFailure); a landed clip resets it.
    pdfFailureStreak: new Map(),
    ytPacingMs: budgets.ytPacingMs,
    env: overrides.env || process.env,
    commonsSearchCache: new Map(),
    ytMetaCache: new Map(), // per-video extraction metadata (in-job)
    // Phase 0 telemetry v2 + Phase 1 lane state.
    mediaTelemetry: {
      commonsSearches: 0, commonsZero: 0, commonsCacheHits: 0,
      commonsBusy: 0, commonsSkippedKnownEmpty: 0,
      commonsCrossJobCacheHits: 0, commonsNegativeCacheHits: 0,
      clipLibraryHits: 0, clipLibraryStored: 0,
      stockSearches: 0, stockCandidates: 0, stockDownloadAttempts: 0,
      stockMissReasons: {},
      speculativeStillsStarted: 0, speculativeStillsUsed: 0,
      speculativeStillsDiscarded: 0,
    },
    // Phase 5 cross-job caches + verified clip library. Prod
    // (no test doubles) = on, disk-backed under
    // vidnets-runtime/media-cache. Any caller-supplied env or
    // *Fn/mediaPlan test double keeps caches OFF unless it
    // explicitly sets a cache dir / enable flag or passes
    // overrides.mediaCache — tests must never read/write the
    // production cache or be served library clips from earlier
    // runs. Kill-switches
    // MUSE_DOCUMENTARY_MEDIA_CACHE=0 / _CLIP_LIBRARY=0.
    mediaCache: overrides.mediaCache !== undefined
      ? overrides.mediaCache
      : ((overrides.env || Object.keys(overrides).some((k) => k.endsWith('Fn') || k === 'mediaPlan'))
        && !overrides.env?.MUSE_DOCUMENTARY_MEDIA_CACHE_DIR
        && String(overrides.env?.MUSE_DOCUMENTARY_MEDIA_CACHE ?? '').trim() !== '1'
        ? mediaCache.disabledMediaCache()
        : mediaCache.createMediaCache({ env: overrides.env || process.env })),
    commonsNegativeEntities: new Set(),
    // Phase 4 parallel lanes: 3 shot lanes max (VM-safe), shared
    // resource semaphores, candidate claims, YT budget reservation.
    // Kill-switch MUSE_DOCUMENTARY_MEDIA_LANES=1 = sequential.
    mediaLanes: mediaParallel.mediaLanes(overrides.env || process.env),
    semaphores: {
      commons: createSemaphore(mediaParallel.semaphoreCap('commons', overrides.env || process.env)),
      vision: createSemaphore(mediaParallel.semaphoreCap('vision', overrides.env || process.env)),
      still: createSemaphore(mediaParallel.semaphoreCap('still', overrides.env || process.env)),
    },
    // Jan 2 audit: per-build stock provider state — a 429 stops
    // that provider (Pexels/Pixabay) for the rest of the build.
    stockProviderState: { stopped: {} },
    claimedMediaUrls: new Set(),
    claimedVideoIds: new Set(),
    commonsSearchInFlight: new Map(),
    ytClipsReserved: 0,
    poolWindowsReserved: 0,
    genreId: genreId || overrides.genreId || '',
    commonsSearchTimeoutStreak: 0,
    commonsSearchPausedUntil: 0,
    // Source-window pool (Dec 28): a landed long source (e.g. a
    // 294s Hindenburg newsreel) can supply several NON-OVERLAPPING
    // windows to later same-subject shots instead of one shot
    // consuming the whole file. Windows are disclosed in attempts
    // (rung 'source-pool'), capped per source, never repeated.
    clipSourcePool: [],
    poolWindowsLanded: 0,
    // Per-clip visual verification (Dec 29; Phase 3 role-aware
    // tiers Dec 31): verdict cache by tier-version+source+window+
    // role+sceneClass+entity+subject, decision+tier counts for
    // clip-yield (support counted separate, never exact).
    visionVerdictCache: new Map(),
    visionCounts: { accept: 0, reject: 0, uncertain: 0, unverified: 0, subjectOnly: 0, support: 0 },
    visionFrameDir: path.join(rawDir, 'vision-frames'),
    plannedVideoCount: shots.filter((sh) => sh.kind === 'video').length,
    // Anchor tokens: clipQuery words on >40% of video shots
    // (niche anchor, e.g. honey/badger/savanna) prove nothing
    // about a specific scene — pool gate excludes them.
    anchorTokens: (() => {
      const freq = new Map();
      const videoShots = shots.filter((sh) => sh.kind === 'video');
      for (const sh of videoShots) {
        for (const w of clipGateTokens(sh.clipQuery || '')) freq.set(w, (freq.get(w) || 0) + 1);
      }
      return new Set([...freq].filter(([, n]) => videoShots.length >= 5 && n / videoShots.length > 0.4).map(([w]) => w));
    })(),
  };

  const acceptAsset = (i, asset, { reused = false, reusedFromShot = null } = {}) => {
    const shot = shots[i];
    const full = { ...asset, reused, reusedFromShot, originShot: i + 1 };
    mediaResults[i] = full;
    const priorCheckpointAttempts = mediaCheckpoints[String(i)]?.clipAttempts;
    const priorRejectedWindows = mediaCheckpoints[String(i)]?.rejectedClipWindows
      || rejectedWindowsByShot.get(i) || [];
    mediaCheckpoints[String(i)] = { query: shot.query, beat: shot.beat, clipTag: shot.clipTag || mediaSpeed.deriveClipTag(shot), ...full };
    usedAssetPaths.add(full.assetPath);
    fallbackUsage.set(full.assetPath, (fallbackUsage.get(full.assetPath) || 0) + 1);
    verifiedFallbacks.push(full);
    mediaSources.push(full.source);
    mediaResolvedCount += 1;
    if (full.assetType === 'video') {
      videoShotCount += 1;
      clipIndices.push(i);
    } else {
      imageShotCount += 1;
    }
    // Provenance (PDF §8): the clip attempts behind this shot ride
    // in the report, so a rejected clip is on the record. A still
    // standing in for a planned clip is a DISCLOSED fallback, never
    // a silent one — its cause says so in the manifest.
    const attempts = clipAttemptsByShot.get(i)
      || full.clipAttempts || priorCheckpointAttempts || [];
    if (attempts.length) mediaCheckpoints[String(i)].clipAttempts = attempts;
    if (priorRejectedWindows.length) mediaCheckpoints[String(i)].rejectedClipWindows = priorRejectedWindows;
    const stillForPlannedClip = !reused && full.assetType === 'image' && shot.kind === 'video' && attempts.length > 0;
    reportUpsert({
      shot: i + 1, beat: shot.beat, query: shot.query,
      assetType: full.assetType, assetPath: full.assetPath, source: full.source,
      soundbite: Boolean(shot.soundbite), speaker: shot.speaker || '', hasAudio: Boolean(full.hasAudio),
      licence: full.licence || '', provider: full.provider || '', title: full.title || '',
      matchTier: full.matchTier || '', clipZone: shot.clipZone || '',
      clipTag: shot.clipTag || mediaSpeed.deriveClipTag(shot),
      role: shot.role || shot.clipRole || '', sceneClass: shot.sceneClass || '',
      entity: shot.entity || '',
      visionTier: full.vision?.relevanceTier || '',
      vision: full.vision || null,
      reused, reusedFromShot, missed: false,
      cause: reused
        ? 'no fresh asset — closest verified reuse'
        : stillForPlannedClip
          ? 'video planned — clip ladder exhausted after re-source; still fallback (DISCLOSED)'
          : 'resolved',
      clipAttempts: attempts,
    });
    writeMediaCheckpoint();
  };

  const resolveShotMediaLadder = async (i, pass, { clipOnly = false, specStill = null } = {}) => {
    const shot = shots[i];
    const clipDur = Math.max(2, Math.min(30, Math.ceil(shot.dur / FPS)));
    const clipFile = path.join(projectDir, 'public', 'footage', `shot-${i + 1}.mp4`);
    const rawStem = path.join(rawDir, `shot-${i + 1}-pass${pass}`);
    const query = pass === 2 ? (simplifyQuery(shot.query) || shot.query) : shot.query;
    log.info(`[documentary] Shot ${i + 1}/${shots.length} (${shot.beat}, pass ${pass}): "${query}"`);
    onProgress(pct(), `[documentary] Fetching media for shot ${i + 1}/${shots.length}: ${shot.query.slice(0, 60)}`, true);
    // Provenance (PDF §8): every clip attempt for this shot, with
    // its outcome — a rejected clip is on the record.
    const attempts = clipAttemptsByShot.get(i) || [];
    clipAttemptsByShot.set(i, attempts);
    const recordAttempt = (rung, source, outcome) => {
      attempts.push({ rung, source: String(source || ''), outcome });
    };
    // Vision-rejected candidates for THIS shot (Jan 2 proof
    // defect 1, CRITICAL): candidate identity (source/videoId),
    // not window. Seeded from persisted rejected windows so a
    // restart/pass-2 cannot resurrect them either. Every
    // fail-open path (budget-exhausted unverified, vision-queue
    // expiry, stock skip-vision, library/pool reuse) checks this
    // set: unverified accept is only for never-judged candidates.
    const visionRejectedCandidates = new Set();
    for (const r of rejectedWindowsByShot.get(i) || []) {
      clipSupply.markVisionRejectedCandidate(visionRejectedCandidates, r);
    }
    const candidateWasVisionRejected = (candidate) =>
      clipSupply.isVisionRejectedCandidate(visionRejectedCandidates, candidate);
    const markCandidateVisionRejected = (candidate) =>
      clipSupply.markVisionRejectedCandidate(visionRejectedCandidates, candidate);
    // Balance lane (Dec 31 Phase 1): Commons budget + ordering by
    // genre/role/zone. Kill-switch MUSE_DOCUMENTARY_BALANCE_LANES=0
    // restores the single global ladder (3-search cap still applies
    // unless the ladder kill-switch is also off).
    const balanceLanes = envFlag('MUSE_DOCUMENTARY_BALANCE_LANES', true, ctx.env || process.env);
    const lane = !balanceLanes
      ? { id: 'legacy', role: mediaSpeed.deriveShotRole(shot), commonsMaxSearches: 3, ytFirst: false, genericAllowed: true }
      : (mediaQueryEngine.laneForSmartShot({ genreId: ctx.genreId, shot, zone: shot.clipZone || '' })
        || mediaSpeed.mediaLaneFor({ genreId: ctx.genreId, shot, zone: shot.clipZone || '' }));
    const hasResearchedUrls = Boolean(
      normalizeYoutubeVideoId(shot.sourceUrl || '')
      || (Array.isArray(shot.sourceUrls) && shot.sourceUrls.some((u) => normalizeYoutubeVideoId(u || '')))
      || (mediaPlan.youtubeByShot.get(String(i)) || []).length
      || mediaPlan.youtubeUrls.length);
    // End-zone cheap attempt: an already-supplied researched
    // YouTube URL is preferred over a fresh Commons search.
    const endCheapSkipCommons = Boolean(lane.cheapEnd && hasResearchedUrls && !shot.soundbite);
    const candidateCap = envFlag('MUSE_DOCUMENTARY_ZONE_DEADLINES', true, ctx.env || process.env)
      ? (budgets.zoneCandidateCaps[shot.clipZone] || 3) : 99;
    const clipOpts = {
      soundbite: Boolean(shot.soundbite), sourceStartSec: shot.sourceStartSec || 0,
      speaker: shot.speaker || '', query, quote: shot.quote || '',
      clipQuery: shot.clipQuery || deriveClipQuery(shot),
      stockOk: Boolean(shot.stockOk),
      // Phase 2 smart-query fields (absent under the kill-switch /
      // old checkpoints — every rung falls back deterministically).
      entity: shot.entity || '',
      sceneClass: shot.sceneClass || '',
      role: shot.role || lane.role,
      commonsQuery: shot.commonsQuery || '',
      stillQuery: shot.stillQuery || '',
      youtubeQuery: shot.youtubeQuery || '',
      stockQuery: mediaSpeed.stockQueryFor(shot),
      clipTag: shot.clipTag || mediaSpeed.deriveClipTag(shot),
      commonsUrls: mediaPlan.commonsByShot.get(String(i)) || [],
      clipRole: shot.clipRole || lane.role,
      lane: lane.id,
      zone: shot.clipZone || 'mid',
      commonsMaxSearches: lane.commonsMaxSearches,
      candidateBudget: {
        cap: candidateCap, used: 0, perCall: 2,
        familyCaps: {
          commons: envFlag('MUSE_DOCUMENTARY_ZONE_DEADLINES', true, ctx.env || process.env)
            ? (mediaSpeed.ZONE_COMMONS_SUBCAPS[shot.clipZone] ?? 3) : 99,
        },
        familyUsed: {},
      },
      // Stock excluded from the shared cap (own cap, Jan 2 audit).
      stockCandidateBudget: { cap: mediaSpeed.STOCK_CANDIDATE_CAP, used: 0 },
    };
    const videoAsset = (fetched) => {
      // Register long sources for later same-subject windows.
      const srcDur = Number(fetched.sourceDurationSec) || 0;
      // Section raw holds only the downloaded range: pool windows
      // are bounded by the RAW duration, offsets relative to it.
      const rawDur = Number(fetched.rawDurationSec) || srcDur;
      const rawOffset = Number(fetched.rawOffsetSec) || 0;
      // A subject-only (scene-mismatch) or uncertain source never
      // seeds the pool — its windows would propagate the wrong
      // setting/ambiguity. Exact seeds freely; support seeds only
      // for the same sceneClass/role (Phase 3, enforced in
      // trySourcePoolWindow); unverified keeps legacy seeding so
      // vision-off builds retain pool yield.
      const seedTier = fetched.vision?.relevanceTier || fetched.matchTier || '';
      // Never seed the pool from unverified (clip-supply fix): an
      // unlooked-at source's windows burned later shots' budgets
      // on wrong-setting footage. Exact/support only.
      // Pool EVERY raw download (Jan 2 evening spec): exact/
      // support seeds serve freely; uncertain/unverified seeds
      // are restricted to general/stock_only beats at use time
      // and every pool window is vision-checked again.
      if (!shot.soundbite && !fetched.subjectOnly && seedTier !== 'subject-only'
        && fetched.rawPath && rawDur >= clipDur * 2
        && !ctx.clipSourcePool.some((e) => e.source === fetched.source)) {
        ctx.clipSourcePool.push({
          source: fetched.source, title: fetched.title || '',
          categories: fetched.categories || [], rawPath: fetched.rawPath,
          durationSec: rawDur,
          rawOffsetSec: rawOffset,
          nextStartSec: clipSupply.poolFirstStartSec({
            durationSec: rawDur, clipDur,
            originStartSec: Math.max(0, (Number(fetched.windowStartSec) || 0) - rawOffset),
          }),
          windowsUsed: 1,
          provider: fetched.provider || '',
          // Dec 29: subject evidence is the SOURCE's own title/
          // categories only — the originating shot's clipQuery
          // made the pool gate self-fulfilling (lion shots got
          // honey-badger windows on anchor words).
          visionTier: seedTier,
          sceneClass: clipOpts.sceneClass || '',
          role: clipOpts.role || '',
          verifiedSubject: clipOpts.clipQuery || '',
          subjectTokens: new Set([...clipGateTokens(`${fetched.title || ''} ${(fetched.categories || []).join(' ')} ${clipOpts.clipQuery || ''}`)]
            .filter((w) => !GENERIC_CLIP_TOKENS.has(w))),
        });
      }
      // Phase 5 verified clip library: a landed clip whose
      // vision verdict accepted at exact/support tier is stored
      // cross-job with provenance + tags (tier preserved on
      // reuse, never upgraded). Subject-only/uncertain/
      // unverified never store (enforced in mediaCache too);
      // soundbites never store; library hits don't re-store.
      // Licensed stock SUPPORT landings DO store (Jan 2 audit,
      // licence recorded, tier stays support — mediaCache
      // enforces provider+licence+tier). Fail-open.
      if (!shot.soundbite && !fetched.fromLibrary) {
        const stored = ctx.mediaCache?.storeLibraryClip?.({
          clipFile, source: fetched.source, videoId: fetched.videoId || '',
          title: fetched.title || '', provider: fetched.provider || '',
          licence: fetched.licence || '',
          matchTier: fetched.matchTier, vision: fetched.vision,
          entity: clipOpts.entity, sceneClass: clipOpts.sceneClass,
          role: clipOpts.role, clipQuery: clipOpts.clipQuery, query,
          windowStartSec: fetched.windowStartSec || 0, durationSec: clipDur,
        });
        if (stored) ctx.mediaTelemetry.clipLibraryStored += 1;
      }
      return {
        assetType: 'video', assetPath: `footage/shot-${i + 1}.mp4`, source: fetched.source,
        videoId: fetched.videoId || '', hasAudio: Boolean(fetched.hasAudio),
        licence: fetched.licence || '', provider: fetched.provider || '', title: fetched.title || '',
        matchTier: fetched.matchTier || 'exact',
        vision: fetched.vision || null,
      };
    };
    // Subject-only deferral (Dec 30 media-relevance fix): vision
    // found the right subject in the wrong setting/action (zoo
    // polar bear for an Arctic shot). That clip is NOT accepted
    // on the spot and NOT hard-rejected: it is backed up as a
    // disclosed lower-tier fallback while the ladder tries
    // bounded alternatives (alternate window, next candidate,
    // later rungs — at most MAX_DEFERRED_ALTERNATIVES further
    // vision verdicts, inside the existing per-shot budget).
    // Phase 3: support accepts at once (no deferral burn), so the
    // subject-only cap drops 3 -> 2; the support-tier kill-switch
    // restores the old cap with the old binary parsing.
    // An on-scene accept anywhere clears it; if alternatives are
    // exhausted it lands as matchTier 'subject-only' (never
    // 'exact'), before the still fallback, so yield survives.
    const MAX_DEFERRED_ALTERNATIVES = clipVision.supportTierEnabled(ctx.env || process.env) ? 2 : 3;
    let deferredSubjectOnly = null;
    let deferredAlternativesTried = 0;
    const deferredBudgetExhausted = () => Boolean(deferredSubjectOnly)
      && deferredAlternativesTried >= MAX_DEFERRED_ALTERNATIVES;
    const clearDeferredSubjectOnly = () => {
      if (deferredSubjectOnly?.backupPath) {
        try { fs.rmSync(deferredSubjectOnly.backupPath, { force: true }); } catch { /* ignore */ }
      }
      deferredSubjectOnly = null;
    };
    const deferSubjectOnly = (rung, fetched, vision) => {
      if (deferredSubjectOnly) {
        recordAttempt(rung, fetched.source, `scene-mismatch subject-only deferred (earlier fallback kept): ${vision.reason}`.slice(0, 160));
        return;
      }
      const backupPath = `${clipFile}.subject-only-${pass}`;
      try { fs.copyFileSync(clipFile, backupPath); } catch { return; }
      deferredSubjectOnly = { rung, fetched, vision, backupPath };
      // Stash clean scene-mismatch clips for later shots (Jan 2
      // spec): the raw enters the pool restricted to general/
      // stock_only beats, vision re-checked per window.
      const stashRawDur = Number(fetched.rawDurationSec) || Number(fetched.sourceDurationSec) || 0;
      if (fetched.rawPath && stashRawDur >= clipDur * 2
        && !ctx.clipSourcePool.some((e) => e.source === fetched.source)) {
        ctx.clipSourcePool.push({
          source: fetched.source, title: fetched.title || '',
          categories: fetched.categories || [], rawPath: fetched.rawPath,
          durationSec: stashRawDur,
          rawOffsetSec: Number(fetched.rawOffsetSec) || 0,
          nextStartSec: clipSupply.poolFirstStartSec({
            durationSec: stashRawDur, clipDur,
            originStartSec: Math.max(0, (Number(fetched.windowStartSec) || 0) - (Number(fetched.rawOffsetSec) || 0)),
          }),
          windowsUsed: 1, provider: fetched.provider || '',
          visionTier: 'subject-only', stashedSceneMismatch: true,
          sceneClass: clipOpts.sceneClass || '', role: clipOpts.role || '',
          verifiedSubject: clipOpts.clipQuery || '',
          subjectTokens: new Set([...clipGateTokens(`${fetched.title || ''} ${clipOpts.clipQuery || ''}`)]
            .filter((w) => !GENERIC_CLIP_TOKENS.has(w))),
        });
        log.info(`[documentary] Shot ${i + 1}: scene-mismatch clip stashed in source pool for later general shots (${fetched.title || fetched.source})`);
      }
      recordAttempt(rung, fetched.source, `scene-mismatch subject-only DEFERRED behind bounded alternatives: ${vision.reason}`.slice(0, 160));
      log.info(`[documentary] Shot ${i + 1}: ${rung} clip is subject-only (setting/action mismatch: ${vision.reason}) — deferring behind up to ${MAX_DEFERRED_ALTERNATIVES} alternative(s), not accepting as exact`);
    };
    const acceptDeferredSubjectOnly = async () => {
      if (!deferredSubjectOnly) return null;
      const { rung, fetched, vision, backupPath } = deferredSubjectOnly;
      try { fs.copyFileSync(backupPath, clipFile); } catch { clearDeferredSubjectOnly(); return null; }
      clearDeferredSubjectOnly();
      // Candidate-resolution backup -> finalize from raw if held.
      if (fetched.candidateTrim && fetched.rawPath) {
        await trimDownloadedClip(fetched.rawPath, clipFile, clipDur,
          ctx.renderWidth, ctx.renderHeight, {
            signal: ctx.signal, label: ' subject-only finalize',
            startSec: Math.max(0, (Number(fetched.windowStartSec) || 0) - (Number(fetched.rawOffsetSec) || 0)),
            keepAudio: Boolean(shot.soundbite),
          }).catch(() => false);
      }
      ctx.visionCounts.subjectOnly = (ctx.visionCounts.subjectOnly || 0) + 1;
      // A deferred pool window that finally lands IS a pool
      // landing (telemetry defect 6: it never incremented the
      // counter, so the share line undercounted pool reuse).
      if (rung === 'source-pool') ctx.poolWindowsLanded = (ctx.poolWindowsLanded || 0) + 1;
      recordAttempt(rung, fetched.source, 'landed subject-only (DISCLOSED lower tier — bounded alternatives exhausted, setting/action mismatch)');
      log.info(`[documentary] Shot ${i + 1}: accepting SUBJECT-ONLY clip from ${rung} after bounded alternatives exhausted (DISCLOSED, not exact): ${vision.reason}`);
      return videoAsset({
        ...fetched,
        subjectOnly: true,
        matchTier: 'subject-only',
        vision: {
          ...vision,
          decision: 'subject-only',
          relevanceTier: 'subject-only',
          disclosed: true,
          reason: `${vision.reason} — accepted subject-only after bounded alternatives exhausted (DISCLOSED lower tier, not exact)`.slice(0, 320),
        },
      });
    };
    // Source-pool rung: cut the next non-overlapping window from a
    // long source already downloaded for this subject. Zero new
    // requests, zero cost; relevance = subject-token overlap with
    // the source's title/categories/clipQuery (>=2, same gate).
    // Source-pool window (Dec 29 rework). Exact tier (pre-YouTube):
    // >=2 clipQuery subject tokens in the source's OWN title/
    // categories. Generic tier (post-YouTube only): >=1 subject
    // token + scene-class corroboration, disclosed matchTier
    // 'generic'. Caps: 3 windows/source (was 5 — one wrong land
    // became 5 wrong clips), pool windows <= 1/3 of planned video
    // shots film-wide. Best-overlap entry wins, not first entry.
    const trySourcePoolWindow = async ({ generic = false } = {}) => {
      if (shot.soundbite || shot.kind !== 'video') return null;
      if (deferredBudgetExhausted()) return null;
      // Pool inside budget (clip-supply fix): pre-YouTube pool
      // windows (trim + vision each) must not eat the guaranteed
      // researched-YouTube slice — skip when <35s remains and
      // YouTube supply is still untried. Post-YouTube generic
      // pool may use a smaller remainder.
      const poolRemainingMs = typeof remainingShotMs === 'function'
        ? remainingShotMs() : Infinity;
      if (poolRemainingMs < 12000) {
        recordAttempt('source-pool', query, 'budget: skipped, <12s remains');
        return null;
      }
      const poolCap = clipSupply.poolReuseCap(ctx.plannedVideoCount || 0); // pooled reuse <= 1/3 of video shots
      if ((ctx.poolWindowsReserved || ctx.poolWindowsLanded || 0) >= poolCap) return null;
      const candidates = [];
      for (const entry of ctx.clipSourcePool) {
        if ((entry.windowsReserved ?? entry.windowsUsed) >= clipSupply.POOL_MAX_CUTS_PER_SOURCE) continue;
        // Phase 3 pool seeding rule: a support-tier source may
        // only serve support/generic beats of the same sceneClass
        // — never an anchor/evidence exact window.
        if (entry.visionTier === 'support'
          && !(generic || clipOpts.role === 'support')) continue;
        // Generic pool windows may cross sceneClass when the
        // generic tier gate corroborates (Jan 2 audit: support
        // seeds serve generic beats more broadly; every window
        // still passes trim + frame gate + vision).
        if (!generic && entry.visionTier === 'support' && entry.sceneClass && clipOpts.sceneClass
          && entry.sceneClass !== clipOpts.sceneClass) continue;
        if (!clipSupply.poolWindowFits({ durationSec: entry.durationSec, clipDur, startSec: entry.nextStartSec })) continue;
        // Restricted seeds (uncertain/unverified/subject-only
        // stash) serve only general/stock_only beats, never exact.
        if (['uncertain', 'unverified', 'subject-only'].includes(entry.visionTier)
          && clipOpts.clipTag === 'exact') continue;
        let tier = poolWindowTier(entry, clipOpts.clipQuery, query, { generic: generic || clipOpts.clipTag !== 'exact' });
        if (!tier) continue;
        if (['uncertain', 'unverified', 'subject-only'].includes(entry.visionTier)) tier = 'generic';
        const clipOverlap = [...clipGateTokens(clipOpts.clipQuery)]
          .filter((w) => clipTokenHits(w, entry.subjectTokens)).length;
        candidates.push({ entry, clipOverlap, tier });
      }
      candidates.sort((a, b) => (b.clipOverlap - a.clipOverlap)
        || (a.entry.windowsUsed - b.entry.windowsUsed));
      for (const { entry, tier } of candidates.slice(0, 3)) {
       if (shotDeadlineAt && Date.now() >= shotDeadlineAt) break;
       for (let windowTry = 0; windowTry < 3 && (entry.windowsReserved ?? entry.windowsUsed) < clipSupply.POOL_MAX_CUTS_PER_SOURCE; windowTry += 1) {
        if (shotDeadlineAt && Date.now() >= shotDeadlineAt) break;
        const startSec = entry.nextStartSec; // relative to raw file
        const absoluteStartSec = (Number(entry.rawOffsetSec) || 0) + startSec;
        if (!clipSupply.poolWindowFits({ durationSec: entry.durationSec, clipDur, startSec })) break;
        if (isRejectedClipWindow(i, entry.source, absoluteStartSec, absoluteStartSec + clipDur, query)) {
          recordAttempt('source-pool', entry.source, `skipped rejected window@${absoluteStartSec.toFixed(0)}s (persisted)`);
          entry.nextStartSec += clipDur + clipSupply.poolGapSec(clipDur); // gap >= max(10s, dur*1.5)
          continue;
        }
        // Phase 4 window reservation: read+advance+count in one
        // synchronous block (no await between), so parallel lanes
        // reserve DISTINCT non-overlapping windows. Released on
        // trim/frame-gate/vision-reject; kept on accept/defer.
        if ((ctx.poolWindowsReserved || 0) >= poolCap) return null;
        entry.nextStartSec += clipDur + clipSupply.poolGapSec(clipDur); // gap >= max(10s, dur*1.5)
        entry.windowsReserved = (entry.windowsReserved ?? entry.windowsUsed) + 1;
        ctx.poolWindowsReserved = (ctx.poolWindowsReserved || 0) + 1;
        const releaseWindow = () => {
          entry.windowsReserved -= 1;
          ctx.poolWindowsReserved -= 1;
        };
        const ok = await (ctx.overrides?.trimFn || trimDownloadedClip)(entry.rawPath, clipFile, clipDur,
          ctx.renderWidth, ctx.renderHeight,
          { signal: ctx.signal, label: ` source-pool "${entry.title}"`, startSec, keepAudio: false, candidate: true });
        if (!ok) { releaseWindow(); break; }
        if (!(await clipFrameGateAccepts(clipFile, ctx, ` source-pool "${entry.title}"`))) {
          releaseWindow();
          continue;
        }
        // Visual verification (Dec 29): pool windows were the
        // worst wrong-entity source (honey-badger windows for
        // lion shots). Reject = advance window, next candidate.
        const poolVisionTimeoutMs = clipSupply.visionTimeoutForRemaining(
          typeof remainingShotMs === 'function' ? remainingShotMs() : Infinity);
        const poolVision = poolVisionTimeoutMs === 0
          ? { decision: 'unverified', relevanceTier: 'unverified', reason: 'pool vision budget exhausted — unverified (DISCLOSED)', disclosed: true, framesChecked: 0 }
          : await ctx.semaphores.vision.run(() => (ctx.overrides?.visionFn || clipVision.verifyLandedClipVision)({
            clipFile, clipQuery: clipOpts.clipQuery, query, title: entry.title,
            source: entry.source, windowStartSec: absoluteStartSec,
            stockOk: Boolean(shot.stockOk), matchTier: tier,
            role: clipOpts.role, sceneClass: clipOpts.sceneClass, entity: clipOpts.entity,
            ctx, rung: 'source-pool', timeoutMs: poolVisionTimeoutMs,
          }), { signal: ctx.signal, deadlineAt: shotDeadlineAt || 0 })
            .catch((error) => {
              if (error?.semaphoreAcquireAborted) {
                return { decision: 'unverified', relevanceTier: 'unverified', reason: 'pool vision queue budget expired — unverified (DISCLOSED)', disclosed: true, framesChecked: 0 };
              }
              throw error;
            });
        ctx.visionCounts[poolVision.decision] = (ctx.visionCounts[poolVision.decision] || 0) + 1;
        if (poolVision.relevanceTier === 'support') ctx.visionCounts.support = (ctx.visionCounts.support || 0) + 1;
        if (deferredSubjectOnly) deferredAlternativesTried += 1;
        // Fail-open guard: a pool window of a source already
        // vision-rejected for this shot never lands unverified.
        if (poolVision.decision === 'unverified' && candidateWasVisionRejected(entry)) {
          recordAttempt('source-pool', entry.source, 'blocked: unverified accept of vision-rejected candidate (fail-open guard)');
          log.info(`[documentary] Shot ${i + 1}: source-pool window blocked — source already vision-rejected for this shot, unverified accept forbidden (${entry.title || entry.source})`);
          releaseWindow();
          continue;
        }
        if (poolVision.sceneMismatch) {
          markCandidateVisionRejected(entry);
          // Right subject, wrong setting/action: defer as
          // subject-only fallback, keep scanning windows.
          deferSubjectOnly('source-pool', {
            source: entry.source, title: entry.title,
            provider: 'source-pool', matchTier: tier,
            rawPath: entry.rawPath, windowStartSec: absoluteStartSec, rawOffsetSec: Number(entry.rawOffsetSec) || 0, candidateTrim: true,
          }, poolVision);
          entry.windowsUsed += 1;
          if (deferredBudgetExhausted()) return null;
          continue;
        }
        if (poolVision.decision === 'reject') {
          markCandidateVisionRejected(entry);
          recordRejectedClipWindow(i, { source: entry.source, windowStartSec: absoluteStartSec, windowEndSec: absoluteStartSec + clipDur, query, rung: 'source-pool', reason: poolVision.reason });
          recordAttempt('source-pool', entry.source, `vision-rejected window@${absoluteStartSec.toFixed(0)}s: ${poolVision.reason}`.slice(0, 160));
          releaseWindow();
          continue;
        }
        clearDeferredSubjectOnly();
        entry.windowsUsed += 1;
        ctx.poolWindowsLanded = (ctx.poolWindowsLanded || 0) + 1;
        // NOTE: Do NOT increment ctx.ytClipsAccepted here — pool reuse spends
        // zero new YouTube extraction requests. Counting it locked out fresh
        // YouTube downloads in SW007 (4 YT + 12 pool hit the YT budget).
        const poolLandedTier = poolVision.relevanceTier === 'support' ? 'support'
          : poolVision.relevanceTier === 'uncertain' ? 'uncertain'
            : poolVision.decision === 'unverified' ? 'unverified'
              : poolVision.relevanceTier === 'exact' ? 'exact' : tier;
        recordAttempt('source-pool', entry.source, `landed ${poolLandedTier} window@${absoluteStartSec.toFixed(0)}s${poolLandedTier === 'support' ? ' (DISCLOSED support, not exact)' : ''}`);
        log.info(`[documentary] Shot ${i + 1}: source-pool ${tier} window @${absoluteStartSec.toFixed(0)}s from "${entry.title}" (window ${entry.windowsUsed}/${clipSupply.POOL_MAX_CUTS_PER_SOURCE}, pool ${ctx.poolWindowsLanded}/${poolCap})`);
        // Finalize candidate trim at full render size from raw.
        if (!ctx.overrides?.trimFn) {
          await trimDownloadedClip(entry.rawPath, clipFile, clipDur,
            ctx.renderWidth, ctx.renderHeight,
            { signal: ctx.signal, label: ` source-pool finalize "${entry.title}"`, startSec, keepAudio: false })
            .catch(() => false);
        }
        return {
          assetType: 'video', assetPath: `footage/shot-${i + 1}.mp4`,
          source: entry.source, videoId: '', hasAudio: false,
          licence: '', provider: 'source-pool', title: entry.title,
          matchTier: poolLandedTier, vision: poolVision,
        };
       }
      }
      return null;
    };
    // Per-shot clip-rung budget (Phase 2 no-stuck): Commons +
    // stock + YouTube + re-source share one deadline; expiry
    // falls through to the still rung, disclosed in attempts.
    // Per-zone deadline (measured costs): intro 180s / mid 150s /
    // end 110s; clip-retry uses the same zone budget, bounded in
    // total by clipRetryTotalBudgetMs. A lower operator-set flat
    // budget still binds (min). Kill-switch
    // MUSE_DOCUMENTARY_ZONE_DEADLINES=0 = flat budget as before.
    const zoneDeadlines = envFlag('MUSE_DOCUMENTARY_ZONE_DEADLINES', true, ctx.env || process.env);
    const zoneBudgetMs = zoneDeadlines
      ? (budgets.zoneShotBudgetMs[shot.clipZone] || budgets.shotMediaBudgetMs)
      : budgets.shotMediaBudgetMs;
    const shotBudgetMs = clipOnly
      ? Math.min(zoneBudgetMs || Infinity, budgets.clipRetryShotBudgetMs || Infinity)
      : Math.min(zoneBudgetMs || Infinity, budgets.shotMediaBudgetMs || Infinity);
    const effectiveShotBudgetMs = Number.isFinite(shotBudgetMs) ? shotBudgetMs : 0;
    let shotDeadlineAt = effectiveShotBudgetMs > 0 ? Date.now() + effectiveShotBudgetMs : 0;
    let pacingExtensionUsedMs = 0;
    const remainingShotMs = () => (shotDeadlineAt ? shotDeadlineAt - Date.now() : Infinity);
    // Archive minimum slice (proof defect 5): earlier rungs are
    // capped so this much shot budget survives to the archive
    // rung; vision rejects charged past a rung cap are covered
    // by a bounded deadline extension at archive start.
    let archiveAttempted = false;
    const archiveReserveMs = () => (!archiveAttempted && shot.kind === 'video' && !shot.soundbite
      ? (budgets.archiveMinSliceMs || 0) : 0);
    const capForArchiveReserve = (budgetMs, floorMs = 10000) => {
      const reserve = archiveReserveMs();
      const remaining = remainingShotMs();
      if (!reserve || !Number.isFinite(remaining) || !budgetMs) return budgetMs;
      return Math.min(budgetMs, Math.max(floorMs, remaining - reserve));
    };
    // Per-rung reserves (clip-supply fix): Commons capped so the
    // researched-YouTube slice is guaranteed; vision + pool run
    // INSIDE the remaining budget, never past it.
    const rungPlan = clipSupply.rungBudgetPlan({
      zone: shot.clipZone || 'mid', totalMs: effectiveShotBudgetMs,
      hasResearchedUrls, soundbite: Boolean(shot.soundbite),
    });
    let currentAttemptDeadlineAt = 0;
    // Rung ctx: per-rung signal WITHOUT shallow-copying ctx.
    // The old {...ctx, signal} copy lost every primitive shared
    // field mutation (commonsBusyUntil, timeout streak,
    // commonsPrimaryFailed, pacing start) — pauses never stuck
    // and busy/timeout discipline reset per rung. Proxy: signal
    // is rung-local, everything else reads/writes shared ctx.
    const rungCtx = (sig) => (!sig || sig === ctx.signal ? ctx : new Proxy(ctx, {
      get: (target, key) => (key === 'signal' ? sig : target[key]),
      set: (target, key, value) => { target[key] = value; return true; },
    }));
    const runClipRung = async (rung, fn, budgetMs = 0, registerExtend = null) => {
      if (!shotDeadlineAt && !budgetMs) return fn();
      const remaining = Math.min(remainingShotMs(), budgetMs > 0 ? budgetMs : Infinity);
      if (remaining <= 0) {
        recordAttempt(rung, query, 'skipped: per-shot media budget exhausted');
        log.info(`[documentary] Shot ${i + 1}: per-shot media budget exhausted before ${rung} rung — falling through to still/reuse (DISCLOSED)`);
        return null;
      }
      try {
        return await withPdfDeadline(fn, remaining, rung, ctx.signal, registerExtend);
      } catch (error) {
        if (error?.pdfShotBudgetExceeded) {
          recordAttempt(rung, query, 'budget: rung/per-shot media budget exceeded');
          log.info(`[documentary] Shot ${i + 1}: ${rung} rung exceeded its budget (${Math.round(remaining / 1000)}s) — falling through (DISCLOSED)`);
          return null;
        }
        throw error;
      }
    };
    // Finalize an accepted candidate: re-trim from the RAW source
    // at full render size (candidate was ultrafast/native). If the
    // finalize fails, the candidate file stands (render scales) —
    // never lose a landed clip to the upscale step.
    const finalizeAcceptedTrim = async (fetched) => {
      if (!fetched?.candidateTrim || !fetched.rawPath) return fetched;
      try {
        const ok = await trimDownloadedClip(fetched.rawPath, clipFile, clipDur,
          ctx.renderWidth, ctx.renderHeight, {
            signal: ctx.signal, label: ` finalize ${fetched.provider || ''}`,
            startSec: Math.max(0, (Number(fetched.windowStartSec) || 0) - (Number(fetched.rawOffsetSec) || 0)),
            keepAudio: Boolean(shot.soundbite),
          });
        if (ok) return { ...fetched, candidateTrim: false, finalizedTrim: true };
        log.info(`[documentary] Shot ${i + 1}: finalize trim failed — candidate-resolution clip stands (DISCLOSED)`);
      } catch (error) {
        log.info(`[documentary] Shot ${i + 1}: finalize trim error (${error.message}) — candidate clip stands`);
      }
      return fetched;
    };

    // Per-clip visual verification (Dec 29): a landed clip is
    // LOOKED at (3-frame contact sheet, one vision call) before
    // acceptance. Clear wrong-entity/absent rejects; ambiguous
    // uncertain and vision-unavailable accept disclosed
    // (fail-open, never stalls); subject-present but setting/
    // action mismatch defers as subject-only behind bounded
    // alternatives (Dec 30). Rejection-avoidance ladder: alternate window from
    // the same source first (re-trim + re-verify, max 2 windows),
    // then ONE more candidate from the same rung (the fetchers
    // skip used URLs/IDs, so a re-call lands the next candidate),
    // then fall through the ladder as before.
    const verifyFetched = async (rung, fetched) => {
      // Stock videos (Pexels/Pixabay) are pre-vetted generic B-roll;
      // skip vision verification to protect latency and avoid false rejects.
      if (rung === 'stock-video') {
        // Skip-vision must never resurrect a candidate already
        // vision-rejected for this shot.
        if (candidateWasVisionRejected(fetched)) {
          recordAttempt(rung, fetched.source, 'blocked: stock skip-vision of vision-rejected candidate (fail-open guard)');
          log.info(`[documentary] Shot ${i + 1}: stock candidate blocked — already vision-rejected for this shot (${fetched.title || fetched.source})`);
          return null;
        }
        clearDeferredSubjectOnly();
        // Phase 3: stock is honest scene-class B-roll — recorded
        // as disclosed SUPPORT (never exact), not generic-
        // unverified. Kill-switch restores the legacy label.
        const supportOn = clipVision.supportTierEnabled(ctx.env || process.env);
        if (supportOn) ctx.visionCounts.support = (ctx.visionCounts.support || 0) + 1;
        return {
          ...fetched,
          matchTier: supportOn ? 'support' : (fetched.matchTier || 'generic'),
          vision: {
            decision: 'unverified', relevanceTier: supportOn ? 'support' : 'unverified',
            reason: 'stock-video — pre-vetted scene-class B-roll, vision skipped (DISCLOSED support, not exact)',
            tier: supportOn ? 'support' : 'generic', role: 'support',
            sceneClass: clipOpts.sceneClass || '', disclosed: true,
            framesChecked: 0, cached: false, ms: 0,
          },
        };
      }
      // One alternate window from the same source; returns the
      // re-trimmed candidate or null. Shared by reject (up to 3
      // alternates, as before) and scene-mismatch (1 alternate).
      const tryAltWindow = async (current, windowTry, maxWindowTry) => {
        // Raw may be a section range: alternate windows must lie
        // inside [rawOffsetSec, rawOffsetSec+rawDurationSec].
        const rawOffset = Number(current.rawOffsetSec) || 0;
        const rawEnd = rawOffset + (Number(current.rawDurationSec) || Number(current.sourceDurationSec) || 0);
        const isSectionRaw = rawOffset > 0 || (Number(current.rawDurationSec) > 0
          && Number(current.rawDurationSec) < Number(current.sourceDurationSec));
        let altStart = !isSectionRaw && windowTry === 1 && Number(current.sourceDurationSec) > clipDur * 6
          ? Math.floor(Number(current.sourceDurationSec) * 0.5)
          : (Number(current.windowStartSec) || 0) + clipDur + (isSectionRaw ? 2 : 8);
        // Never re-trim a persisted rejected alternate window.
        while (isRejectedClipWindow(i, current.source, altStart, altStart + clipDur, query)
          && rawEnd >= altStart + clipDur + clipDur + 8) {
          altStart += clipDur + 8;
        }
        const canAlt = windowTry < maxWindowTry && current.rawPath
          && rawEnd >= altStart + clipDur
          && !isRejectedClipWindow(i, current.source, altStart, altStart + clipDur, query);
        if (!canAlt) return null;
        const ok = await trimDownloadedClip(current.rawPath, clipFile, clipDur,
          ctx.renderWidth, ctx.renderHeight,
          { signal: ctx.signal, label: ` ${rung} vision-alt-window`, startSec: Math.max(0, altStart - rawOffset), keepAudio: Boolean(shot.soundbite), candidate: true });
        if (!ok || !(await clipFrameGateAccepts(clipFile, ctx, ` ${rung} vision-alt-window`))) return null;
        log.info(`[documentary] Shot ${i + 1}: ${rung} vision alternate window @${altStart.toFixed(0)}s — re-verifying`);
        return { ...current, windowStartSec: altStart };
      };
      let current = fetched;
      for (let windowTry = 0; windowTry < 4; windowTry += 1) {
        // Vision is charged to the remaining SHOT budget, not the
        // rung fetch cap: the fetch cap exists to preserve the
        // next rung's slice, but once a candidate has landed,
        // squeezing its vision to the rung remainder forced
        // unverified accepts. A vision reject after this still
        // leaves whatever shot budget remains for alternatives.
        const visionDeadlineAt = shotDeadlineAt || Infinity;
        const visionRemainingMs = visionDeadlineAt === Infinity
          ? Infinity : visionDeadlineAt - Date.now();
        const visionTimeoutMs = clipSupply.visionTimeoutForRemaining(visionRemainingMs);
        if (visionTimeoutMs === 0) {
          // CRITICAL fail-open guard (proof defect 1): budget
          // exhaustion must NEVER land a candidate already
          // vision-rejected/judged for this shot — an alternate
          // window of the same source is the same candidate.
          // Unverified accept is only for never-judged candidates.
          if (candidateWasVisionRejected(current)) {
            recordAttempt(rung, current.source, 'blocked: budget-exhausted unverified accept of vision-rejected candidate (fail-open guard)');
            log.info(`[documentary] Shot ${i + 1}: media budget exhausted before ${rung} vision, but candidate was already vision-rejected for this shot — NOT landing unverified (${current.title || current.source})`);
            return null;
          }
          recordAttempt(rung, current.source, 'budget: vision skipped, media budget exhausted');
          log.info(`[documentary] Shot ${i + 1}: media budget exhausted before ${rung} vision — accepting unverified (DISCLOSED)`);
          return { ...current, matchTier: 'unverified', vision: { decision: 'unverified', relevanceTier: 'unverified', reason: 'per-shot media budget exhausted — vision skipped (DISCLOSED unverified, not exact)', tier: 'exact', role: clipOpts.role, sceneClass: clipOpts.sceneClass || '', disclosed: true, framesChecked: 0, cached: false, ms: 0 } };
        }
        if (isRejectedClipWindow(i, current.source, current.windowStartSec || 0,
          (Number(current.windowStartSec) || 0) + clipDur, query)) {
          recordAttempt(rung, current.source, `skipped rejected window@${(Number(current.windowStartSec) || 0).toFixed(0)}s (persisted, no re-vision)`);
          log.info(`[documentary] Shot ${i + 1}: ${rung} candidate window already vision-rejected for this query — skipping without re-vision (${current.title || current.source})`);
          return null;
        }
        const hadDeferred = Boolean(deferredSubjectOnly);
        const vision = await ctx.semaphores.vision.run(() => (ctx.overrides?.visionFn || clipVision.verifyLandedClipVision)({
          clipFile, clipQuery: clipOpts.clipQuery, query,
          title: current.title || '', source: current.source || '',
          windowStartSec: current.windowStartSec || 0,
          stockOk: Boolean(shot.stockOk), matchTier: current.matchTier || '',
          role: clipOpts.role, sceneClass: clipOpts.sceneClass, entity: clipOpts.entity,
          soundbite: Boolean(shot.soundbite), ctx, rung,
          timeoutMs: visionTimeoutMs,
        }), { signal: ctx.signal, deadlineAt: visionDeadlineAt === Infinity ? 0 : visionDeadlineAt })
          .catch((error) => {
            if (error?.semaphoreAcquireAborted) {
              return { decision: 'unverified', relevanceTier: 'unverified', reason: 'vision queue budget expired — unverified (DISCLOSED)', tier: 'exact', role: clipOpts.role, sceneClass: clipOpts.sceneClass || '', disclosed: true, framesChecked: 0, cached: false, ms: 0 };
            }
            throw error;
          });
        ctx.visionCounts[vision.decision] = (ctx.visionCounts[vision.decision] || 0) + 1;
        if (vision.relevanceTier === 'support') ctx.visionCounts.support = (ctx.visionCounts.support || 0) + 1;
        if (hadDeferred) deferredAlternativesTried += 1;
        // Fail-open guard: vision-queue expiry / vision
        // unavailable returns 'unverified' — that must not land a
        // candidate already rejected/judged for this shot.
        if (vision.decision === 'unverified' && candidateWasVisionRejected(current)) {
          recordAttempt(rung, current.source, 'blocked: unverified accept of vision-rejected candidate (fail-open guard)');
          log.info(`[documentary] Shot ${i + 1}: ${rung} vision unverified, but candidate was already vision-rejected for this shot — NOT landing (${current.title || current.source})`);
          return null;
        }
        if (vision.decision !== 'reject' && !vision.sceneMismatch) {
          clearDeferredSubjectOnly();
          // Phase 3 landed-tier honesty: the manifest matchTier
          // follows the vision tier — support/uncertain/unverified
          // are disclosed and NEVER counted exact, whatever tier
          // the rung fetched the candidate at. Support accepts at
          // once here: no deferral, no alternate-window burn.
          const landedTier = vision.relevanceTier === 'support' ? 'support'
            : vision.relevanceTier === 'uncertain' ? 'uncertain'
              : vision.decision === 'unverified' ? 'unverified'
                : vision.relevanceTier === 'exact' ? 'exact'
                  : current.matchTier;
          if (landedTier === 'support') {
            recordAttempt(rung, current.source, 'support tier accept (DISCLOSED, not exact)');
          }
          return { ...current, matchTier: landedTier, vision };
        }
        if (vision.sceneMismatch) {
          // Judged candidate: a later alternate window may still
          // be vision-accepted on-scene, but never land unverified
          // (the disclosed subject-only deferral is its floor).
          markCandidateVisionRejected(current);
          // Back up this window as the subject-only fallback,
          // then give the same source ONE alternate window that
          // may be on-scene before moving to the next candidate.
          deferSubjectOnly(rung, current, vision);
          // Jan 2 spec: test 2 alternate timestamps before
          // discarding any video (reject path already tries 3).
          if (windowTry < 2) {
            const alt = await tryAltWindow(current, windowTry, 2);
            if (alt) { current = alt; continue; }
          }
          return { deferredSubjectOnly: true };
        }
        markCandidateVisionRejected(current);
        recordRejectedClipWindow(i, {
          source: current.source, windowStartSec: current.windowStartSec || 0,
          windowEndSec: (Number(current.windowStartSec) || 0) + clipDur,
          query, rung, reason: vision.reason,
        });
        recordAttempt(rung, current.source, `vision-rejected: ${vision.reason}`.slice(0, 160));
        log.info(`[documentary] Shot ${i + 1}: ${rung} clip vision-REJECTED (${current.title || current.source}) — ${vision.reason}`);
        const alt = await tryAltWindow(current, windowTry, 3);
        if (!alt) return null;
        current = alt;
      }
      return null;
    };
    const attemptRung = async (rung, fn, { budgetMs = 0, visionReserveCapMs = 25000, candidateBudget = null } = {}) => {
      const rungCandidateBudget = candidateBudget || clipOpts.candidateBudget;
      // One attempt deadline covering fetch + vision + finalize
      // across both candidate tries: the second try does not get
      // a fresh rung budget (that re-starved later rungs).
      const attemptBudgetMs = budgetMs > 0
        ? Math.min(budgetMs, remainingShotMs()) : remainingShotMs();
      currentAttemptDeadlineAt = Number.isFinite(attemptBudgetMs)
        ? Date.now() + Math.max(0, attemptBudgetMs) : 0;
      try {
        for (let candidateTry = 0; candidateTry < 2; candidateTry += 1) {
          if (deferredBudgetExhausted()) return null;
          if (rungCandidateBudget.used >= rungCandidateBudget.cap) {
            recordAttempt(rung, query, `skipped: candidate cap ${rungCandidateBudget.cap} reached`);
            return null;
          }
          const fetchRemainingMs = currentAttemptDeadlineAt
            ? currentAttemptDeadlineAt - Date.now() : Infinity;
          if (fetchRemainingMs <= 0) {
            recordAttempt(rung, query, 'budget: rung budget exhausted');
            return null;
          }
          // Reserve a vision slice inside the rung budget so the
          // fetch cannot consume the whole deadline and force an
          // unverified accept.
          // Soft reserve (30% of the rung slice, cap 25s = measured
          // vision cost): fetch must not consume everything, but a
          // Commons download must not be starved by reserving the
          // full vision cost inside a 55s cap either — vision's
          // hard deadline is the shot budget (see verifyFetched).
          const visionReserveMs = Number.isFinite(fetchRemainingMs)
            ? Math.min(visionReserveCapMs, fetchRemainingMs * 0.3) : 0;
          const fetchBudgetMs = Number.isFinite(fetchRemainingMs)
            ? Math.max(3000, fetchRemainingMs - visionReserveMs) : 0;
          let rungExtend = null;
          clipOpts.onPacingWait = (waitedMs) => {
            const extra = Math.max(0, Math.min(waitedMs, 45000 - pacingExtensionUsedMs));
            if (!extra) return;
            pacingExtensionUsedMs += extra;
            if (shotDeadlineAt) shotDeadlineAt += extra;
            if (currentAttemptDeadlineAt) currentAttemptDeadlineAt += extra;
            if (rungExtend) rungExtend(extra);
          };
          const fetched = await runClipRung(rung, fn, fetchBudgetMs, (extend) => { rungExtend = extend; });
          if (!fetched) return null;
          const verified = await verifyFetched(rung, fetched);
          if (verified && !verified.deferredSubjectOnly) {
            return await finalizeAcceptedTrim(verified);
          }
          // Deferred subject-only: try the next candidate in this
          // rung (bounded by the alternatives cap + shot budget).
        }
        return null;
      } finally {
        currentAttemptDeadlineAt = 0;
      }
    };

    // Phase 4 YouTube budget reservation: parallel lanes reserve
    // a landed-budget slot synchronously before the rung and
    // release it on miss/error, so accepted+in-flight never
    // exceeds ytClipBudget. Sequential behaviour is identical.
    const reserveYtBudget = () => {
      const reserved = Math.max(ctx.ytClipsReserved || 0, ctx.ytClipsAccepted || 0);
      if (reserved >= ctx.ytClipBudget) return false;
      ctx.ytClipsReserved = reserved + 1;
      return true;
    };
    const releaseYtBudget = () => {
      ctx.ytClipsReserved = Math.max(ctx.ytClipsAccepted || 0, (ctx.ytClipsReserved || 0) - 1);
    };

    // Rung 0 — Phase 5 verified clip library (cross-job): a clip
    // an earlier job landed AND vision-verified at exact/support
    // tier, matched by entity/sceneClass/query, costs zero
    // searches/downloads/vision. Tier is preserved, never
    // upgraded; provenance (source/title/provider/licence)
    // carried unchanged. File existence + ffprobe verified
    // before use; a corrupt entry is invalidated and the ladder
    // continues. Soundbites never reuse (speech-specific).
    // Kill-switch MUSE_DOCUMENTARY_CLIP_LIBRARY=0.
    const tryClipLibrary = async () => {
      if (shot.kind !== 'video' || shot.soundbite) return null;
      const candidates = ctx.mediaCache?.findLibraryClips?.({
        entity: clipOpts.entity, sceneClass: clipOpts.sceneClass,
        role: clipOpts.role, clipQuery: clipOpts.clipQuery,
        minDurationSec: clipDur,
      }) || [];
      for (const entry of candidates.slice(0, 8)) { // top-8, used/dead skipped (Jan 2 audit)
        if (usedMediaUrls.has(entry.source) || ctx.deadMediaUrls?.has(entry.source)) continue;
        // Library reuse skips vision: never resurrect a candidate
        // already vision-rejected for this shot (pass 2 / resume).
        if (candidateWasVisionRejected(entry)) {
          recordAttempt('clip-library', entry.source, 'blocked: library reuse of vision-rejected candidate (fail-open guard)');
          continue;
        }
        const claimedUrls = ctx.claimedMediaUrls || (ctx.claimedMediaUrls = new Set());
        if (!mediaParallel.claimCandidate(claimedUrls, entry.source)) continue;
        const check = await (ctx.overrides?.verifyClipFn || verifyClipFile)(entry.filePath, clipDur - 1);
        if (!check.ok) {
          claimedUrls.delete(entry.source);
          ctx.mediaCache.invalidateLibraryClip(entry.id);
          recordAttempt('clip-library', entry.source, 'library file failed ffprobe — entry invalidated, ladder continues');
          log.info(`[documentary] Shot ${i + 1}: clip-library entry for "${entry.title || entry.source}" failed ffprobe — invalidated, falling through to live ladder`);
          continue;
        }
        const ok = await (ctx.overrides?.trimFn || trimDownloadedClip)(entry.filePath, clipFile, clipDur,
          ctx.renderWidth, ctx.renderHeight,
          { signal: ctx.signal, label: ` clip-library "${entry.title}"`, startSec: 0, keepAudio: false, candidate: true });
        if (!ok || !(await clipFrameGateAccepts(clipFile, ctx, ` clip-library "${entry.title}"`))) {
          claimedUrls.delete(entry.source);
          ctx.deadMediaUrls?.add(entry.source);
          recordAttempt('clip-library', entry.source, 'library trim/frame-gate failed — source dead this build, ladder continues');
          continue;
        }
        usedMediaUrls.add(entry.source);
        ctx.mediaCache.touchLibraryClip(entry.id);
        ctx.mediaTelemetry.clipLibraryHits += 1;
        clearDeferredSubjectOnly();
        recordAttempt('clip-library', entry.source,
          `landed ${entry.matchTier} (verified library reuse, tier preserved${entry.matchTier === 'support' ? ' — DISCLOSED support, not exact' : ''})`);
        log.info(`[documentary] Shot ${i + 1}: clip-library ${entry.matchTier} reuse "${entry.title}" (${entry.provider || 'unknown provider'}, zero searches/downloads/vision)`);
        if (!ctx.overrides?.trimFn) {
          await trimDownloadedClip(entry.filePath, clipFile, clipDur,
            ctx.renderWidth, ctx.renderHeight,
            { signal: ctx.signal, label: ` clip-library finalize "${entry.title}"`, startSec: 0, keepAudio: false })
            .catch(() => false);
        }
        return videoAsset({
          fromLibrary: true, source: entry.source, videoId: entry.videoId || '',
          title: entry.title || '', provider: entry.provider || '',
          licence: entry.licence || '', matchTier: entry.matchTier,
          hasAudio: false, windowStartSec: entry.windowStartSec || 0,
          vision: { ...entry.vision, cached: true, library: true },
        });
      }
      return null;
    };
    {
      const libraryHit = await runClipRung('clip-library', tryClipLibrary, 20000);
      if (libraryHit) return libraryHit;
    }

    // clip_source_order (Jan 2, 2027 evening spec, supersedes
    // stock-first-for-support): ["youtube","commons","archive",
    // "stock_video"] — exhaust ALL video lanes (stock included
    // for general shots) BEFORE any image fallback. stock_only
    // shots try stock first by tag semantics, then still exhaust
    // youtube/commons/archive before a still. Library/pool are
    // reuse of already-landed sources, not fresh-source order.
    // Queries stripped to 2-4 concrete visual nouns; general/
    // stock_only queries never carry the main-person name.
    const clipTag = clipOpts.clipTag || mediaSpeed.deriveClipTag(shot);
    clipOpts.clipTag = clipTag;
    {
      const entityTokens = clipTag === 'exact' ? [] : [clipOpts.entity, shot.speaker || ''];
      clipOpts.clipQuery = mediaSpeed.cleanVisualQuery(clipOpts.clipQuery, { entityTokens }) || clipOpts.clipQuery;
      clipOpts.commonsQuery = mediaSpeed.cleanVisualQuery(clipOpts.commonsQuery, { entityTokens, maxWords: 2 });
      clipOpts.stockQuery = mediaSpeed.cleanVisualQuery(clipOpts.stockQuery, { entityTokens })
        || mediaSpeed.cleanVisualQuery(clipOpts.clipQuery, { entityTokens });
      clipOpts.youtubeQuery = mediaSpeed.cleanVisualQuery(clipOpts.youtubeQuery, { entityTokens }) || clipOpts.youtubeQuery;
    }
    const stockEligible = shot.kind === 'video' && mediaSpeed.isStockEligible({
      kind: shot.kind, stockOk: shot.stockOk, role: clipOpts.role,
      soundbite: shot.soundbite, clipTag,
    });
    let stockAttempted = false;
    const runStockRung = async () => {
      if (!stockEligible || stockAttempted) return null;
      stockAttempted = true;
      const stockQuery = clipOpts.stockQuery || clipOpts.clipQuery || query;
      const stockOutcome = {};
      try {
        const stockFn = overrides.stockVideoFn || fetchStockVideoPdf;
        const stockBudgetMs = capForArchiveReserve(effectiveShotBudgetMs
          ? Math.min(effectiveShotBudgetMs, Math.max(
            Math.floor(effectiveShotBudgetMs * 0.3),
            clipOpts.role === 'support' ? 45000 : 0))
          : 0);
        const fetched = await attemptRung('stock-video',
          (rungSig) => stockFn(stockQuery, clipFile, rawStem, clipDur, rungCtx(rungSig), {
            ...clipOpts,
            candidateBudget: clipOpts.stockCandidateBudget,
            stockOutcome,
            orientation: ctx.renderHeight > ctx.renderWidth ? 'portrait' : 'landscape',
          }),
          { budgetMs: stockBudgetMs, visionReserveCapMs: 0, candidateBudget: clipOpts.stockCandidateBudget });
        if (fetched) {
          recordAttempt('stock-video', fetched.stockQuery || stockQuery,
            `landed ${fetched.provider || 'stock'} support (DISCLOSED, not exact)`);
          return videoAsset(fetched);
        }
        const reason = stockOutcome.missReason
          || (remainingShotMs() <= 0 ? 'budget' : 'zero');
        recordAttempt('stock-video', stockOutcome.query || stockQuery,
          `miss:${reason} providers=${JSON.stringify(stockOutcome.providerStatus || {})} candidates=${stockOutcome.candidates ?? 0} attempts=${stockOutcome.attempts ?? 0}`);
      } catch (error) {
        log.info(`[documentary] Stock video failed for shot ${i + 1}: ${error.message} — falling through`);
        recordAttempt('stock-video', stockQuery, `error: ${error.message}`.slice(0, 160));
      }
      return null;
    };
    const runCommonsRung = async ({ generic = false } = {}) => {
      if (shot.kind === 'image' || isPdfSourcePaused(stoppedUntil, 'wikimedia')) return null;
      const rung = generic ? 'commons-generic' : 'commons';
      try {
        const commonsFn = overrides.commonsClipFn || fetchCommonsClipPdf;
        const budgetMs = capForArchiveReserve(generic
          ? (Number.isFinite(remainingShotMs()) ? Math.max(10000, remainingShotMs() * 0.5) : 0)
          : rungPlan.commonsMs);
        const fetched = await attemptRung(rung, (rungSig) => commonsFn(query, clipFile, rawStem, clipDur, rungCtx(rungSig), {
          ...clipOpts,
          allowGeneric: generic ? clipTag !== 'exact' : clipTag !== 'exact',
          candidateFamily: 'commons',
          searchTimeoutMs: Math.max(8000, Math.min(24000, (budgetMs || 24000) * 0.55)),
        }), { budgetMs });
        if (fetched) {
          recordAttempt(rung, fetched.source, `landed ${fetched.matchTier || ''}`.trim());
          return videoAsset(fetched);
        }
        recordAttempt(rung, query, 'miss');
      } catch (error) {
        if (error?.pdfSourceStopped === 'wikimedia') {
          stoppedUntil.set('wikimedia', Infinity);
          log.info('[documentary] Wikimedia STOPPED for this build (429/bot-check) — handing off to archive/stock/still');
        } else {
          log.info(`[documentary] Commons clip failed for shot ${i + 1}: ${error.message}`);
        }
        recordAttempt(rung, query, `error: ${error.message}`.slice(0, 120));
      }
      return null;
    };
    const runYoutubeRung = async ({ resource = false } = {}) => {
      if (shot.kind === 'image' || isPdfSourcePaused(stoppedUntil, 'youtube')) return null;
      const rung = resource ? 'youtube-resource' : 'youtube';
      if (Math.max(ctx.ytClipsAccepted || 0, ctx.ytClipsReserved || 0) >= ctx.ytClipBudget) {
        recordAttempt(rung, '', 'skipped: clip budget reached');
        return null;
      }
      const planUrls = [
        ...(normalizeYoutubeVideoId(shot.sourceUrl || '') ? [String(shot.sourceUrl).trim()] : []),
        ...(Array.isArray(shot.sourceUrls) ? shot.sourceUrls.filter((u) => normalizeYoutubeVideoId(u || '')) : []),
        ...clipSupply.rotateForShot(mediaPlan.youtubeByShot.get(String(i)) || [], i + (resource ? 2 : 0)),
        ...clipSupply.rotateForShot(mediaPlan.youtubeUrls, i * 3 + (resource ? 2 : 1)),
      ];
      if (!planUrls.length || !reserveYtBudget()) return null;
      try {
        const ytFn = overrides.youtubeClipFn || fetchYoutubeDirectClipPdf;
        // Bounded slice so commons/archive/stock lanes survive a
        // slow extraction (exhaust-all-lanes discipline).
        const remaining = remainingShotMs();
        const ytBudgetMs = capForArchiveReserve(Number.isFinite(remaining)
          ? Math.max(20000, Math.min(80000, remaining * (resource ? 0.7 : 0.45)))
          : 0, 15000);
        const fetched = await attemptRung(rung, (rungSig) => ytFn(planUrls, clipFile, rawStem, clipDur, rungCtx(rungSig), clipOpts),
          { budgetMs: ytBudgetMs, visionReserveCapMs: 25000 });
        if (fetched) {
          recordAttempt(rung, fetched.source, 'landed');
          return videoAsset(fetched);
        }
        recordAttempt(rung, String(planUrls[0]?.url || planUrls[0] || ''), 'miss');
      } catch (error) {
        if (error?.pdfSourceStopped === 'youtube') {
          stoppedUntil.set('youtube', Infinity);
          log.info('[documentary] YouTube STOPPED for this build (429/bot-check) — handing off to commons/archive/stock/still');
        } else {
          log.info(`[documentary] YouTube clip failed for shot ${i + 1}: ${error.message}`);
        }
        recordAttempt(rung, String(planUrls[0]?.url || planUrls[0] || ''), `error: ${error.message}`.slice(0, 120));
      }
      releaseYtBudget();
      return null;
    };
    const runArchiveRung = async () => {
      if (shot.kind !== 'video' || shot.soundbite || archiveAttempted) return null;
      if (!envFlag('MUSE_DOCUMENTARY_ARCHIVE', true, ctx.env || process.env)) {
        archiveAttempted = true;
        return null;
      }
      // Test-double isolation (same pattern as mediaCache):
      // caller-supplied *Fn/mediaPlan doubles without an archive
      // double must never hit archive.org from a unit test.
      if (!overrides.archiveClipFn && !overrides.searchArchiveFn
        && Object.keys(overrides).some((k) => k.endsWith('Fn') || k === 'mediaPlan')) {
        recordAttempt('archive', clipOpts.clipQuery, 'skipped: test-double isolation (no archive double supplied)');
        archiveAttempted = true;
        return null;
      }
      if (ctx.archiveStopped || isPdfSourcePaused(stoppedUntil, 'archive')) {
        recordAttempt('archive', clipOpts.clipQuery, 'miss:rate-limit (archive stopped this build)');
        archiveAttempted = true;
        return null;
      }
      archiveAttempted = true;
      const archiveQuery = clipOpts.clipQuery || query;
      const archiveOutcome = {};
      // Minimum slice floor: if earlier rungs/vision rejects ate
      // the reserve, extend the shot deadline by exactly the
      // shortfall (once, bounded by the slice, disclosed) so
      // archive attempts actually happen instead of
      // miss:budget attempts=0.
      if (shotDeadlineAt && budgets.archiveMinSliceMs > 0) {
        const plan = clipSupply.archiveMinSlicePlan({
          remainingMs: remainingShotMs(), minSliceMs: budgets.archiveMinSliceMs,
        });
        if (plan.extensionMs > 0) {
          shotDeadlineAt += plan.extensionMs;
          recordAttempt('archive', archiveQuery,
            `budget: shot deadline extended ${Math.round(plan.extensionMs / 1000)}s for archive minimum slice (${Math.round(budgets.archiveMinSliceMs / 1000)}s)`);
          log.info(`[documentary] Shot ${i + 1}: archive minimum slice — shot deadline extended ${Math.round(plan.extensionMs / 1000)}s so archive attempts happen (DISCLOSED)`);
        }
      }
      try {
        const archiveFn = overrides.archiveClipFn || fetchArchiveClipPdf;
        const fetched = await attemptRung('archive',
          (rungSig) => archiveFn(archiveQuery, clipFile, rawStem, clipDur, rungCtx(rungSig), {
            ...clipOpts, archiveOutcome,
          }),
          { budgetMs: Math.max(35000, budgets.archiveMinSliceMs || 0), visionReserveCapMs: 25000 });
        if (fetched) {
          recordAttempt('archive', fetched.source, `landed ${fetched.matchTier || ''}`.trim());
          return videoAsset(fetched);
        }
        recordAttempt('archive', archiveQuery,
          `miss:${archiveOutcome.missReason || (remainingShotMs() <= 0 ? 'budget' : 'zero')} candidates=${archiveOutcome.candidates ?? 0} attempts=${archiveOutcome.attempts ?? 0}`);
      } catch (error) {
        log.info(`[documentary] Archive clip failed for shot ${i + 1}: ${error.message} — falling through to stock/still`);
        recordAttempt('archive', archiveQuery, `error: ${error.message}`.slice(0, 160));
      }
      return null;
    };
    if (shot.kind === 'video') {
      const laneOrder = clipTag === 'stock_only'
        ? ['stock_video', 'youtube', 'commons', 'archive']
        : mediaSpeed.CLIP_SOURCE_ORDER;
      const laneRunners = {
        youtube: () => runYoutubeRung(),
        commons: () => runCommonsRung(),
        archive: () => runArchiveRung(),
        stock_video: () => runStockRung(),
      };
      for (const laneName of laneOrder) {
        const landed = await laneRunners[laneName]();
        if (landed) return landed;
      }
      // Pool reuse (every raw pooled; cuts/gap/reuse caps in
      // trySourcePoolWindow), then re-source second angles —
      // all video lanes exhausted before any still.
      {
        const pooled = await trySourcePoolWindow({ generic: clipTag !== 'exact' });
        if (pooled) return pooled;
      }
      {
        const landed = await runYoutubeRung({ resource: true });
        if (landed) return landed;
      }
      if (clipTag !== 'exact' && !shot.soundbite) {
        const landed = await runCommonsRung({ generic: true });
        if (landed) return landed;
        const pooled = await trySourcePoolWindow({ generic: true });
        if (pooled) return pooled;
      }
      log.info(`[documentary] Shot ${i + 1}/${shots.length}: video planned but all video lanes exhausted (${attempts.map((a) => `${a.rung}:${a.outcome}`).join(', ')}) — ${deferredSubjectOnly ? 'accepting deferred subject-only clip (DISCLOSED lower tier)' : 'falling back to a still (DISCLOSED)'}`);
    }
    // Bounded alternatives exhausted with only a subject-only
    // (scene-mismatch) clip in hand: land it disclosed as the
    // lower tier instead of dropping to a still — yield kept,
    // relevance honestly labelled in manifest/log.
    {
      const subjectOnly = await acceptDeferredSubjectOnly();
      if (subjectOnly) return subjectOnly;
    }
    // Rung 3 — image-search still (curl + file check). clipOnly
    // (deferred clip-retry pass) returns null instead: the shot
    // already holds a still, only a landed clip replaces it.
    if (clipOnly) return null;
    const stillDeadlineMs = Math.min(90000, Math.max(30000, (budgets.stillSearchTimeoutMs || 30000) + (budgets.stillDownloadTimeoutMs || 30000) + 15000));
    // Phase 4 speculative still: search started at T+90s intro /
    // T+60s mid / T+30s end, overlapping the clip ladder, so ladder
    // exhaustion or zone-deadline expiry already has a still
    // ready. A speculative miss IS this shot's still attempt
    // (pass 2 retries simplified) — no duplicate serial search.
    if (specStill) {
      specStill.start();
      try {
        const still = await withPdfDeadline(() => specStill.promise, stillDeadlineMs, 'speculative-still', ctx.signal);
        if (still) {
          ctx.mediaTelemetry.speculativeStillsUsed += 1;
          log.info(`[documentary] Shot ${i + 1}: speculative still ready at ladder exhaustion — no serial still wait`);
          return still;
        }
        log.info(`[documentary] Shot ${i + 1}: speculative still missed — pass 2 simplified retry remains (DISCLOSED)`);
        return null;
      } catch (error) {
        specStill.discard();
        log.info(`[documentary] Speculative still failed for shot ${i + 1}: ${error.message}`);
        return null;
      }
    }
    try {
      const stillFn = overrides.stillFn || fetchStillPdf;
      const imgStem = path.join(projectDir, 'public', 'images', `shot-${i + 1}-pass${pass}`);
      const still = await ctx.semaphores.still.run(() => withPdfDeadline(
        (stillSig) => stillFn(clipOpts.stillQuery || query, imgStem, { ...ctx, signal: stillSig || ctx.signal, stockOk: Boolean((shot.stockOk || clipOpts.role === 'support') && clipOpts.role !== 'anchor' && !shot.soundbite), clipRole: clipOpts.clipRole, clipQuery: clipOpts.clipQuery, commonsQuery: clipOpts.commonsQuery, entity: clipOpts.entity, sceneClass: clipOpts.sceneClass, speaker: shot.speaker || '' }),
        stillDeadlineMs,
        'still',
        ctx.signal
      ));
      if (still) return still;
    } catch (error) {
      log.info(`[documentary] Still failed for shot ${i + 1}: ${error.message}`);
    }
    return null;
  };

  // Phase 4 speculative-still wrapper around the ladder. Only in
  // parallel mode (lanes>1), pass 1, video-planned non-soundbite
  // shots: lanes=1 keeps byte-identical sequential behaviour.
  // If a clip lands, the speculative still is discarded and its
  // image-registry claims released so another shot may use it.
  const discardSpeculativeAsset = (asset) => {
    if (!asset?.assetPath) return;
    const diskPath = path.join(projectDir, 'public', asset.assetPath);
    try {
      const buf = fs.readFileSync(diskPath);
      imageRegistry.usedMd5s.delete(md5Hex(buf));
    } catch { /* already gone */ }
    if (asset.source) imageRegistry.usedUrls.delete(normalizeImageUrl(asset.source));
    try { fs.rmSync(diskPath, { force: true }); } catch { /* ignore */ }
  };
  const resolveShotMedia = async (i, pass, { clipOnly = false } = {}) => {
    const shot = shots[i];
    const delayMs = (pass === 1 && !clipOnly && shot.kind === 'video' && !shot.soundbite
      && ctx.mediaLanes > 1)
      ? mediaParallel.speculativeStillDelayMs(shot.clipZone || 'mid', ctx.env || process.env)
      : null;
    if (delayMs === null) return resolveShotMediaLadder(i, pass, { clipOnly });
    const spec = {
      started: false, settled: false, asset: null, discarded: false,
      promise: null, timer: null,
      start() {
        if (spec.started || spec.discarded) return;
        spec.started = true;
        ctx.mediaTelemetry.speculativeStillsStarted += 1;
        const stillFn = overrides.stillFn || fetchStillPdf;
        const imgStem = path.join(projectDir, 'public', 'images', `shot-${i + 1}-spec-pass${pass}`);
        const stillDeadlineMs = Math.min(90000, Math.max(30000, (budgets.stillSearchTimeoutMs || 30000) + (budgets.stillDownloadTimeoutMs || 30000) + 15000));
        spec.promise = ctx.semaphores.still.run(() => withPdfDeadline(
          (stillSig) => stillFn(shot.stillQuery || shot.query, imgStem, {
            ...ctx, signal: stillSig || ctx.signal, stockOk: Boolean((shot.stockOk || shot.role === 'support' || shot.clipRole === 'support') && shot.role !== 'anchor' && shot.clipRole !== 'anchor' && !shot.soundbite),
            clipRole: shot.clipRole || shot.role || '', clipQuery: shot.clipQuery || '',
            commonsQuery: shot.commonsQuery || '', entity: shot.entity || '',
            sceneClass: shot.sceneClass || '', speaker: shot.speaker || '',
          }),
          stillDeadlineMs, 'speculative-still', ctx.signal,
        )).catch((error) => {
          log.info(`[documentary] Speculative still failed for shot ${i + 1}: ${error.message}`);
          return null;
        }).then((asset) => {
          spec.settled = true;
          spec.asset = asset || null;
          if (spec.discarded && spec.asset) discardSpeculativeAsset(spec.asset);
          return spec.asset;
        });
      },
      discard() {
        if (spec.timer) clearTimeout(spec.timer);
        if (!spec.started || spec.discarded) { spec.discarded = true; return; }
        spec.discarded = true;
        ctx.mediaTelemetry.speculativeStillsDiscarded += 1;
        if (spec.settled && spec.asset) discardSpeculativeAsset(spec.asset);
      },
    };
    if (delayMs > 0) {
      spec.timer = setTimeout(() => spec.start(), delayMs);
      if (spec.timer.unref) spec.timer.unref();
    } else {
      spec.start();
    }
    try {
      const result = await resolveShotMediaLadder(i, pass, { clipOnly, specStill: spec });
      if (result?.assetType === 'video') spec.discard();
      else if (spec.timer) clearTimeout(spec.timer);
      return result;
    } catch (error) {
      spec.discard();
      throw error;
    }
  };

  // RESUME FIX (Dec 5, 2026): a restart used to re-walk the whole media
  // stage from shot 1, so progress visibly dropped back to the first
  // uncached shot ("Fetching media for shot 5/128") even though the
  // checkpoints were all on disk. Validate a checkpoint shot exactly
  // the way the loop does, and pre-accept the highest CONTIGUOUS
  // verified prefix before Pass 1 starts — the stage then reports
  // progress from the checkpoint count, not from 0, and never
  // re-validates shots it already holds.
  // Query match for checkpoint reuse. Exact match always counts.
  // When the checkpoint recorded the same niche this job derives
  // now, a strong token overlap also counts: plan regeneration and
  // anchor/discriminator wording drift must not invalidate finished
  // media (Dec 11 field report: every restart re-fetched from shot
  // 1). Legacy checkpoints with no recorded niche stay exact-only,
  // so media fetched under a since-fixed mis-tag cannot sneak back
  // through overlap.
  const queryTokens = (q) => new Set(String(q || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
  const checkpointQueryMatches = (cachedQuery, shotQuery) => {
    if (cachedQuery === shotQuery) return true;
    if (!checkpointNicheKnown) return false;
    const a = queryTokens(cachedQuery);
    const b = queryTokens(shotQuery);
    if (!a.size || !b.size) return false;
    const shared = [...a].filter((w) => b.has(w)).length;
    return shared / Math.max(a.size, b.size) >= 0.5;
  };
  const validateCheckpointShot = (i, { quiet = false } = {}) => {
    const shot = shots[i];
    const cachedShot = mediaCheckpoints[String(i)];
    if (!cachedShot || cachedShot.beat !== shot.beat || !cachedShot.assetPath) return null;
    if (!checkpointQueryMatches(cachedShot.query, shot.query)) return null;
    const diskPath = path.join(projectDir, 'public', cachedShot.assetPath);
    try {
      if (usedAssetPaths.has(cachedShot.assetPath) || fs.statSync(diskPath).size < 1024) return null;
    } catch { return null; }
    const candidate = { assetType: cachedShot.assetType, assetPath: cachedShot.assetPath, source: cachedShot.source || 'checkpoint', videoId: cachedShot.videoId || '', hasAudio: Boolean(cachedShot.hasAudio), title: cachedShot.title || '', provider: cachedShot.provider || '', licence: cachedShot.licence || '', matchTier: cachedShot.matchTier || '', vision: cachedShot.vision || null };
    if (candidate.assetType === 'image') {
      // Dec 11 deep fix: a checkpoint asset was ALREADY accepted by
      // every gate when it was fetched. Re-running the relatedness
      // gate on resume rejected previously accepted stills and
      // forced slow re-fetches (30s Commons timeouts) after every
      // restart — the job looped instead of finishing. Existence +
      // size sanity above is the whole resume check. The image
      // identity is still claimed so fresh fetches never duplicate
      // a checkpoint still, but a duplicate inside the checkpoint
      // itself is reused as-is, never re-fetched.
      registerImageAsset(candidate, projectDir, imageRegistry);
    }
    return candidate;
  };

  let resumeFrom = 0;
  while (resumeFrom < shots.length) {
    if (signal?.aborted) break;
    const candidate = validateCheckpointShot(resumeFrom, { quiet: true });
    if (!candidate) break;
    if (candidate.videoId) usedVideoIds.add(candidate.videoId);
    acceptAsset(resumeFrom, candidate);
    resumeFrom += 1;
  }
  if (resumeFrom > 0) {
    log.info(`[documentary] Resuming media from checkpoint: ${resumeFrom}/${shots.length} shot(s) already verified on disk — fetching from shot ${resumeFrom + 1}`);
    onProgress(pct(), `[documentary] Resuming media from checkpoint: ${resumeFrom}/${shots.length} shots verified — fetching from shot ${resumeFrom + 1}`, true);
  }

  // Pass 1: checkpoint reuse sequentially (deterministic claims),
  // then the ladder over pending shots in parallel lanes
  // (Phase 4: 3 lanes, intro scheduled first; lanes=1 is the old
  // sequential order byte-for-byte). acceptAsset/checkpoint writes
  // are synchronous, so per-shot checkpointing is lane-safe, and
  // results land in mediaResults[i] — manifest order never
  // depends on completion order.
  const pendingPass1 = [];
  for (let i = resumeFrom; i < shots.length; i += 1) {
    if (signal?.aborted) break;
    const candidate = validateCheckpointShot(i);
    if (candidate) {
      if (candidate.videoId) usedVideoIds.add(candidate.videoId);
      log.info(`[documentary] Shot ${i + 1}/${shots.length} reused from checkpoint (${candidate.assetPath})`);
      acceptAsset(i, candidate);
      continue;
    }
    pendingPass1.push(i);
  }
  {
    const ordered = ctx.mediaLanes > 1
      ? mediaParallel.orderIndicesForLanes(pendingPass1, shots)
      : pendingPass1;
    const { stats } = await mediaParallel.runShotLanes(ordered, ctx.mediaLanes, async (i) => {
      if (signal?.aborted) return;
      const shot = shots[i];
      const asset = await resolveShotMedia(i, 1);
      if (asset) {
        acceptAsset(i, asset);
      } else {
        mediaMisses.push({ shotIndex: i, cause: 'ladder missed (YouTube plan, Commons, still)' });
        reportUpsert({
          shot: i + 1, beat: shot.beat, query: shot.query,
          assetType: '', assetPath: '', source: '',
          reused: false, reusedFromShot: null, missed: true, cause: 'ladder missed (YouTube plan, Commons, still)',
        });
      }
    });
    if (ctx.mediaLanes > 1) {
      log.info(`[documentary] Pass 1 lanes done: ${ordered.length} shot(s), max ${stats.maxInFlight} in flight`);
    }
  }

  // Deferred clip-retry pass (Dec 29 landfix): video-planned
  // shots that fell back to stills in pass 1 get ONE clip-only
  // retry now that the source pool is richer, Commons busy
  // pauses have expired, and search caches are warm. Cheetah
  // retry: shots during a 45s Commons pause + zero YT supply
  // fell to stills permanently while 5 long landed sources sat
  // unreused. A landed clip replaces the still; a miss keeps it.
  {
    const stillForClip = [];
    for (let i = 0; i < shots.length; i += 1) {
      // Stills AND disclosed subject-only clips get the retry:
      // a richer pool may now land an on-scene clip (Dec 30).
      if (shots[i].kind === 'video' && !shots[i].soundbite
        && (mediaResults[i]?.assetType === 'image' || mediaResults[i]?.matchTier === 'subject-only')) stillForClip.push(i);
    }
    if (stillForClip.length && !signal?.aborted
      && shouldSkipClipRetry({ renderStarted: renderStartedAtMediaStart, mediaCheckpointComplete: mediaCheckpointCompleteAtStart })) {
      // Dec 30 CZ078: restart during rendering re-ran this upgrade
      // pass over 27 stills for ~20 min instead of resuming render
      // chunks. Media was already complete and rendering had
      // started — resume rendering, stills stay disclosed.
      log.info(`[documentary] Clip-retry pass SKIPPED on resume: media checkpoint complete (${shots.length} shots) and rendering already started — resuming from render checkpoint, ${stillForClip.length} still(s) stay disclosed`);
    } else if (stillForClip.length && !signal?.aborted) {
      const pauseLeft = Math.max(0, (ctx.commonsBusyUntil || 0) - Date.now());
      if (pauseLeft > 0 && pauseLeft <= 30000) {
        log.info(`[documentary] Clip-retry pass: waiting ${Math.ceil(pauseLeft / 1000)}s for Commons busy pause to expire`);
        await new Promise((r) => setTimeout(r, pauseLeft + 500));
      }
      // Seed pool from checkpoint-landed clips: on a resumed job
      // pass 1 is checkpoint reuse, so the live pool is empty
      // even though long raw sources sit in footage-raw/.
      if (!ctx.clipSourcePool.length) {
        for (let i = 0; i < shots.length; i += 1) {
          const asset = mediaResults[i];
          if (!asset || asset.assetType !== 'video' || !asset.source) continue;
          // Never seed pool from unverified/subject-only/uncertain
          // checkpoint clips (clip-supply fix).
          const assetTier = asset.vision?.relevanceTier || asset.matchTier || '';
          // Pool every raw download on resume too; restricted
          // tiers are gated at use time. Subject-only assets
          // stash for later general shots.
          if (!assetTier) continue;
          let rawFiles = [];
          try {
            rawFiles = fs.readdirSync(rawDir)
              .filter((f) => f.startsWith(`shot-${i + 1}-pass`) && /\.(mp4|webm|mkv|mov|m4v)$/i.test(f))
              .map((f) => path.join(rawDir, f))
              .filter((f) => { try { return fs.statSync(f).size > 1024 * 1024; } catch { return false; } });
          } catch { /* no raw dir */ }
          for (const rawPath of rawFiles.slice(0, 2)) {
            const check = await verifyClipFile(rawPath, 1);
            if (!check.ok || check.duration < 15) continue;
            if (ctx.clipSourcePool.some((e) => e.rawPath === rawPath)) continue;
            ctx.clipSourcePool.push({
              source: asset.source, title: asset.title || '', categories: [],
              rawPath, durationSec: check.duration,
              nextStartSec: clipSupply.poolFirstStartSec({ durationSec: check.duration, clipDur: 8, originStartSec: 0 }),
              windowsUsed: 1, provider: asset.provider || '',
              visionTier: assetTier === 'generic' ? 'support' : assetTier,
              sceneClass: shots[i].sceneClass || '', role: shots[i].role || '',
              verifiedSubject: shots[i].clipQuery || '',
              subjectTokens: new Set([...clipGateTokens(`${asset.title || ''} ${shots[i].clipQuery || ''}`)]
                .filter((w) => !GENERIC_CLIP_TOKENS.has(w))),
            });
          }
        }
        if (ctx.clipSourcePool.length) log.info(`[documentary] Clip-retry pass: seeded source pool with ${ctx.clipSourcePool.length} checkpoint source(s)`);
      }
      log.info(`[documentary] Clip-retry pass: ${stillForClip.length} video-planned shot(s) on stills get one clip-only retry (pool ${ctx.clipSourcePool.length} source(s))`);
      let upgraded = 0;
      const clipRetryDeadlineAt = budgets.clipRetryTotalBudgetMs > 0
        ? Date.now() + budgets.clipRetryTotalBudgetMs : 0;
      const retryOrdered = ctx.mediaLanes > 1
        ? mediaParallel.orderIndicesForLanes(stillForClip, shots)
        : stillForClip;
      let retryBudgetLogged = false;
      await mediaParallel.runShotLanes(retryOrdered, ctx.mediaLanes, async (idx) => {
        if (signal?.aborted) return;
        if (clipRetryDeadlineAt && Date.now() >= clipRetryDeadlineAt) {
          if (!retryBudgetLogged) {
            retryBudgetLogged = true;
            log.info(`[documentary] Clip-retry pass budget exhausted (${Math.round(budgets.clipRetryTotalBudgetMs / 1000)}s) — remaining stills stay disclosed, proceeding to render`);
          }
          return;
        }
        const priorAsset = mediaResults[idx];
        const priorSubjectOnly = priorAsset?.matchTier === 'subject-only';
        // Retry overwrites footage/shot-N.mp4; back up a landed
        // subject-only clip so a miss (or another subject-only)
        // restores the exact asset the manifest already names.
        const priorClipPath = priorSubjectOnly
          ? path.join(projectDir, 'public', priorAsset.assetPath) : '';
        const priorBackup = priorClipPath ? `${priorClipPath}.subject-only-retry` : '';
        if (priorBackup) { try { fs.copyFileSync(priorClipPath, priorBackup); } catch { /* ignore */ } }
        const asset = await resolveShotMedia(idx, 3, { clipOnly: true });
        const isUpgrade = asset && asset.assetType === 'video'
          && !(priorSubjectOnly && asset.matchTier === 'subject-only');
        if (!isUpgrade && priorBackup) {
          try { fs.copyFileSync(priorBackup, priorClipPath); } catch { /* ignore */ }
        }
        if (priorBackup) { try { fs.rmSync(priorBackup, { force: true }); } catch { /* ignore */ } }
        if (isUpgrade) {
          const full = { ...asset, reused: false, reusedFromShot: null, originShot: idx + 1 };
          mediaResults[idx] = full;
          mediaCheckpoints[String(idx)] = { query: shots[idx].query, beat: shots[idx].beat, ...full, clipAttempts: clipAttemptsByShot.get(idx) || [], rejectedClipWindows: rejectedWindowsByShot.get(idx) || [] };
          usedAssetPaths.add(full.assetPath);
          verifiedFallbacks.push(full);
          mediaSources.push(full.source);
          if (priorAsset?.assetType === 'image') { imageShotCount -= 1; videoShotCount += 1; }
          if (!clipIndices.includes(idx)) clipIndices.push(idx);
          reportUpsert({
            shot: idx + 1, assetType: 'video', assetPath: full.assetPath, source: full.source,
            provider: full.provider || '', title: full.title || '', matchTier: full.matchTier || '',
            vision: full.vision || null, cause: 'clip landed on deferred retry pass',
            clipAttempts: clipAttemptsByShot.get(idx) || [],
          });
          writeMediaCheckpoint();
          upgraded += 1;
        } else {
          // Persist retry attempts/rejections on a miss too, so a
          // restart sees why the still stayed and never re-burns
          // the same candidate windows.
          const prior = mediaCheckpoints[String(idx)] || {};
          mediaCheckpoints[String(idx)] = {
            ...prior,
            clipAttempts: clipAttemptsByShot.get(idx) || prior.clipAttempts || [],
            rejectedClipWindows: rejectedWindowsByShot.get(idx) || prior.rejectedClipWindows || [],
          };
          reportUpsert({ shot: idx + 1, clipAttempts: clipAttemptsByShot.get(idx) || [] });
          writeMediaCheckpoint();
        }
      });
      log.info(`[documentary] Clip-retry pass done: ${upgraded}/${stillForClip.length} still(s) upgraded to clips`);
    }
  }

  // Pass 2: still-missed shots get ONE fresh pass with a simplified
  // query (fresh Commons candidates + fresh stills). No third pass.
  const missedIndices = () => {
    const out = [];
    for (let i = 0; i < shots.length; i += 1) if (!mediaResults[i]) out.push(i);
    return out;
  };
  let missed = missedIndices();
  if (missed.length && !signal?.aborted) {
    log.info(`[documentary] PDF Pass 2: ${missed.length} shot(s) still unresolved — simplified query, fresh candidates`);
    const missedOrdered = ctx.mediaLanes > 1
      ? mediaParallel.orderIndicesForLanes(missed, shots)
      : missed;
    await mediaParallel.runShotLanes(missedOrdered, ctx.mediaLanes, async (idx) => {
      if (signal?.aborted) return;
      const asset = await resolveShotMedia(idx, 2);
      if (asset) {
        mediaMisses = mediaMisses.filter((m) => m.shotIndex !== idx);
        acceptAsset(idx, asset);
      }
    });
  }

  // Last resort — closest verified reuse (PDF: never a graphic).
  // Least-used verified asset, disclosed in the manifest and the
  // report. Zero-repeat holds while ANY alternative exists; reuse
  // only fires when a shot has nothing else.
  // Phase 4 determinism: lane completion order must not leak
  // into reuse tie-breaks, the report, or the manifest.
  verifiedFallbacks.sort((a, b) => (a.originShot || 0) - (b.originShot || 0));
  mediaMisses.sort((a, b) => a.shotIndex - b.shotIndex);
  missed = missedIndices();
  if (missed.length && verifiedFallbacks.length && !signal?.aborted) {
    log.info(`[documentary] PDF reuse: ${missed.length} shot(s) with no fresh asset — reusing the least-used verified media (disclosed, never a graphic)`);
    for (const idx of missed) {
      const reuse = pickLeastUsedFallback(verifiedFallbacks, fallbackUsage);
      if (!reuse) break;
      const asset = { assetType: reuse.assetType, assetPath: reuse.assetPath, source: reuse.source, videoId: reuse.videoId || '', hasAudio: false };
      mediaMisses = mediaMisses.filter((m) => m.shotIndex !== idx);
      acceptAsset(idx, asset, { reused: true, reusedFromShot: reuse.originShot || null });
    }
  }

  missed = missedIndices();
  if (missed.length) {
    if (!mediaResults.some(Boolean)) {
      throw new Error(`Documentary job ${job.jobId || ''} has zero verified media assets — refusing to render a graphics-only video (NO-graphics order). ${mediaMisses.length} shot(s) missed.`);
    }
    const causes = mediaMisses.map((m) => `shot ${m.shotIndex + 1}: ${m.cause || 'miss'}`).join('; ');
    throw new Error(`Documentary job ${job.jobId || ''} could not resolve ${missed.length} shot(s) with distinct verified assets — refusing to render with repeats. Unresolved shot(s): ${missed.map((idx) => idx + 1).join(', ')} (${causes || 'no cause recorded'}).`);
  }

  const resolvedShots = [];
  // A still standing in for a planned clip must MOVE (5-min GTA VI
  // test: 24 shots were planned kind=video with motion static; the
  // ones that fell back to stills froze for up to 7.3s, and the
  // closing shot — planned as a Vice City clip — held static to the
  // end). A planned clip needs no camera motion because the footage
  // moves; a still in its place inherits "static" and reads as a
  // freeze. So every video-planned shot that landed as an image gets
  // a substantial motion treatment, and the closing shot gets it
  // unconditionally when it is a still — a closing still never holds
  // static. diagonal_drift moves on two axes (zoom + pan), so it
  // cannot read as frozen the way a flat push can. Pure helper below,
  // exported for tests.
  const moved = ensureVideoPlannedStillsMove(shots, mediaResults);
  for (let i = 0; i < shots.length; i += 1) {
    resolvedShots.push({ ...shots[i], ...mediaResults[i], ...(moved[i] || {}) });
  }
  log.info(`[documentary] PDF media done in ${Math.round((Date.now() - mediaStartedAtMs) / 1000)}s (${videoShotCount} video, ${imageShotCount} image, 0 graphic; ${mediaReport.filter((r) => r.reused).length} reuse(s))`);
  // Clip telemetry (Dec 28): attempted / landed per rung, so yield
  // is auditable from the log + manifest, never a single blended %.
  const plannedVideo = shots.filter((sh) => sh.kind === 'video').length;
  // Single outcome per rung per shot (clip-supply telemetry fix):
  // raw attempts keep provenance, the summary counts each rung
  // once with budget/skipped/error classes separate from misses.
  const rungCounts = clipSupply.summarizeRungAttempts(mediaReport);
  const landedByZone = {};
  const landedByProvider = {};
  const landedByTier = {};
  const uniqueSources = new Set();
  for (const r of mediaReport) {
    if (r.assetType !== 'video') continue;
    landedByZone[r.clipZone || '?'] = (landedByZone[r.clipZone || '?'] || 0) + 1;
    landedByProvider[r.provider || '?'] = (landedByProvider[r.provider || '?'] || 0) + 1;
    landedByTier[r.matchTier || '?'] = (landedByTier[r.matchTier || '?'] || 0) + 1;
    if (r.source) uniqueSources.add(r.source);
  }
  const attemptedByZone = {};
  const zoneDurationShare = {};
  const totalDurFrames = shots.reduce((acc, sh) => acc + (Number(sh.dur) || 0), 0) || 1;
  for (const z of mediaSpeed.clipZoneRanges(shots.length)) {
    const zoneShots = shots.slice(z.from, z.to);
    const quotaShots = zoneShots.filter((sh) => !sh.soundbite);
    attemptedByZone[z.name] = {
      attempted: quotaShots.filter((sh) => sh.kind === 'video').length,
      shots: quotaShots.length,
    };
    zoneDurationShare[z.name] = Math.round(
      (zoneShots.reduce((acc, sh) => acc + (Number(sh.dur) || 0), 0) / totalDurFrames) * 100) / 100;
  }
  // Tier split (Phase 0 telemetry, Phase 3 honesty): the vision
  // relevance tier wins over the fetched matchTier, so a support/
  // uncertain/unverified clip fetched at the exact rung is never
  // counted exact/on-topic. Support is its own disclosed tier.
  // Legacy checkpoints without a vision tier fall back to
  // matchTier (generic counts as support, as before).
  const tierV2 = { exact: 0, support: 0, 'subject-only': 0, uncertain: 0, unverified: 0, other: 0 };
  for (const r of mediaReport) {
    if (r.assetType !== 'video') continue;
    const vt = r.vision?.relevanceTier || r.visionTier || '';
    if (vt === 'support' || r.matchTier === 'support') tierV2.support += 1;
    else if (vt === 'subject-only' || r.matchTier === 'subject-only') tierV2['subject-only'] += 1;
    else if (vt === 'uncertain' || r.matchTier === 'uncertain' || r.vision?.decision === 'uncertain') tierV2.uncertain += 1;
    else if (vt === 'unverified' || r.matchTier === 'unverified' || r.vision?.decision === 'unverified') tierV2.unverified += 1;
    else if (vt === 'exact' || vt === 'on-scene' || r.matchTier === 'exact') tierV2.exact += 1;
    else if (r.matchTier === 'generic') tierV2.support += 1;
    else tierV2.other += 1;
  }
  const mediaTelemetry = {
    ...ctx.mediaTelemetry,
    cacheHitRate: (ctx.mediaTelemetry.commonsSearches + ctx.mediaTelemetry.commonsCacheHits)
      ? Math.round((ctx.mediaTelemetry.commonsCacheHits
        / (ctx.mediaTelemetry.commonsSearches + ctx.mediaTelemetry.commonsCacheHits)) * 100) / 100
      : 0,
    zeroRate: ctx.mediaTelemetry.commonsSearches
      ? Math.round((ctx.mediaTelemetry.commonsZero / ctx.mediaTelemetry.commonsSearches) * 100) / 100
      : 0,
  };
  clipIndices.sort((a, b) => a - b);
  mediaReport.sort((a, b) => a.shot - b.shot);
  log.info(`[documentary] Media lanes summary: lanes=${ctx.mediaLanes} semaphore peaks ffmpeg=${ffmpegSemaphore.stats().maxInFlight}/${ffmpegSemaphore.cap} commons=${ctx.semaphores.commons.stats().maxInFlight}/${ctx.semaphores.commons.cap} vision=${ctx.semaphores.vision.stats().maxInFlight}/${ctx.semaphores.vision.cap} still=${ctx.semaphores.still.stats().maxInFlight}/${ctx.semaphores.still.cap} speculative stills started=${ctx.mediaTelemetry.speculativeStillsStarted} used=${ctx.mediaTelemetry.speculativeStillsUsed} discarded=${ctx.mediaTelemetry.speculativeStillsDiscarded} cross-job commons-cache hits=${ctx.mediaTelemetry.commonsCrossJobCacheHits} negative-cache hits=${ctx.mediaTelemetry.commonsNegativeCacheHits} clip-library hits=${ctx.mediaTelemetry.clipLibraryHits} stored=${ctx.mediaTelemetry.clipLibraryStored} stock searches=${ctx.mediaTelemetry.stockSearches || 0} candidates=${ctx.mediaTelemetry.stockCandidates || 0} download-attempts=${ctx.mediaTelemetry.stockDownloadAttempts || 0} miss-reasons=${JSON.stringify(ctx.mediaTelemetry.stockMissReasons || {})} providers-stopped=${JSON.stringify(ctx.stockProviderState?.stopped || {})}`);
  // Jan 2 evening spec log fields — which rung leaked to images,
  // visible immediately per run.
  {
    // Landing-lane buckets from the final report (proof defect
    // 6): youtube+commons+archive+stock+pool_reused === landed
    // by construction; library reuse (incl. stock library) is
    // inside pool_reused, disclosed as a subset. See
    // mediaSpeed.summarizeRealClipLanded for the definition.
    const landedBuckets = mediaSpeed.summarizeRealClipLanded(mediaReport);
    const realClipSeconds = mediaReport.reduce((acc, r) => {
      if (r.assetType !== 'video') return acc;
      const shot = shots[(r.shot || 1) - 1];
      return acc + ((Number(shot?.dur) || 0) / FPS);
    }, 0);
    const totalSeconds = totalDurFrames / FPS;
    const realSharePct = totalSeconds ? Math.round((realClipSeconds / totalSeconds) * 1000) / 10 : 0;
    const shotSharePct = shots.length ? Math.round((videoShotCount / shots.length) * 1000) / 10 : 0;
    log.info(`[documentary] Real-clip share: youtube_landed=${landedBuckets.youtube} commons_landed=${landedBuckets.commons} archive_landed=${landedBuckets.archive} stock_landed=${landedBuckets.stock} stills_landed=${imageShotCount} pool_reused=${landedBuckets.poolReused} library_reused=${landedBuckets.libraryReused} stock_library_reused=${landedBuckets.stockLibraryReused} landed_video=${landedBuckets.landed} uncertain_accepted=${tierV2.uncertain} real_clip_share_seconds=${Math.round(realClipSeconds * 10) / 10}/${Math.round(totalSeconds * 10) / 10} (${realSharePct}% seconds, ${shotSharePct}% shots, target 60-70%) clip_source_order=${JSON.stringify(mediaSpeed.CLIP_SOURCE_ORDER)} clip_tags=${JSON.stringify(shots.reduce((acc, sh) => { const t = sh.clipTag || mediaSpeed.deriveClipTag(sh); acc[t] = (acc[t] || 0) + 1; return acc; }, {}))}`);
  }
  log.info(mediaSpeed.buildClipYieldLine({
    plannedVideo, totalShots: shots.length, landed: videoShotCount,
    uniqueSources: uniqueSources.size, landedByZone, landedByProvider,
    landedByTier, rungCounts, visionCounts: ctx.visionCounts,
    attemptedByZone, soundbites: shots.filter((sh) => sh.soundbite).length,
    tierV2, commons: mediaTelemetry,
    mediaMinutes: Math.round(((Date.now() - mediaStartedAtMs) / 60000) * 10) / 10,
    zoneDurationShare, zoneRates: mediaSpeed.clipZoneRates(process.env),
    querySources: shots.reduce((acc, sh) => {
      const src = sh.smartQuerySource || 'none';
      acc[src] = (acc[src] || 0) + 1;
      return acc;
    }, {}),
  }));
  return {
    resolvedShots,
    videoShotCount,
    imageShotCount,
    graphicShotCount,
    mediaSources,
    mediaCheckpoints,
    mediaResults,
    mediaMisses,
    mediaReport,
    heroIndices: clipIndices,
    clipIndices,
    mediaTelemetry,
  };
}

function loadTemplateConfig(templateDir) {
  try {
    const file = path.join(templateDir, 'template-config.json');
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* optional template config */ }
  return null;
}

/**
 * Prune a saved render checkpoint to chunks whose content still
 * matches a current section (lib/directedCheckpoint.js): frame range
 * + per-section content hash (assets, layouts, director component
 * hashes), with rename rescue when a section kept its range/content
 * under a new index. Dec 30 CZ078: hero-set changes on resume moved
 * section boundaries and index-keyed pruning dropped 18 chunks.
 */

function buildRenderSections(totalFrames, chunkFrames) {
  const total = Math.max(1, Math.round(Number(totalFrames) || 300));
  const step = Math.max(30, Math.round(Number(chunkFrames) || 900));
  const sections = [];
  for (let start = 0; start < total; start += step) {
    const end = Math.min(total - 1, start + step - 1);
    sections.push({
      index: sections.length,
      start,
      end,
      frameCount: end - start + 1,
    });
  }
  return sections;
}

function cleanStalePartChunks(chunksDir) {
  try {
    if (!fs.existsSync(chunksDir)) return;
    for (const entry of fs.readdirSync(chunksDir)) {
      if (entry.endsWith('.part.mp4')) {
        fs.rmSync(path.join(chunksDir, entry), { force: true });
      }
    }
  } catch { /* ignore */ }
}

/**
 * Renders the documentary Composition cleanly without any wall-clock cutoff.
 * Splits long renders into durable 30s frame sections verified via ffprobe so
 * transient Chromium OOMs, stalls, or VM reboots resume from the last intact
 * section with adaptive concurrency stepping down toward 1 on retry.
 */
async function renderDocumentaryWithCheckpoints({
  jobId = '',
  projectDir,
  rawVideo,
  voicePath = '',
  totalFrames,
  compositionDigest,
  npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx',
  browserExec = '',
  onProgress = () => {},
  signal,
  options = {},
}) {
  const runProcessFn = typeof options.runProcessFn === 'function' ? options.runProcessFn : runProcess;
  const verifyChunkFn = typeof options.verifyChunkFn === 'function' ? options.verifyChunkFn : ffmpeg.verifyRenderChunk;
  const concatChunksFn = typeof options.concatChunksFn === 'function' ? options.concatChunksFn : ffmpeg.concatVideoChunksWithAudio;
  const inactivityTimeoutMs = Number(options.inactivityTimeoutMs || process.env.MUSE_REMOTION_INACTIVITY_MS) || 20 * 60 * 1000;
  const maxRenderRetries = Math.max(1, Math.min(8, Math.floor(Number(options.maxRenderRetries || process.env.MUSE_RENDER_MAX_RETRIES) || 5)));
  const retryDelayFn = typeof options.retryDelayFn === 'function'
    ? options.retryDelayFn
    : (attempt) => Math.min(30000, 3000 * (attempt + 1));
  const chunkFrames = options.forceSinglePass
    ? 0
    : (options.chunkFrames !== undefined ? Math.max(0, Number(options.chunkFrames) || 0) : (Number(process.env.MUSE_REMOTION_CHUNK_FRAMES) || 900));
  const readAvailMbFn = typeof options.readAvailMbFn === 'function'
    ? options.readAvailMbFn
    : () => memoryJanitor.availableMemoryMb();
  const availMbNow = Number(readAvailMbFn());
  const envCacheBytes = Number(process.env.MUSE_REMOTION_CACHE_BYTES);
  const optCacheBytes = Number(options.cacheBytes);
  const lowMemCacheDefault = (Number.isFinite(availMbNow) && availMbNow > 0 && availMbNow < 1024)
    ? 64 * 1024 * 1024
    : 268435456;
  const cacheBytes = Math.max(
    64 * 1024 * 1024,
    (Number.isFinite(optCacheBytes) && optCacheBytes > 0)
      ? optCacheBytes
      : ((Number.isFinite(envCacheBytes) && envCacheBytes > 0) ? envCacheBytes : lowMemCacheDefault)
  );
  const sectionConcurrency = ({ attempt: att = 0 } = {}) => {
    const base = adaptiveRemotionConcurrency({ attempt: att });
    const freeNow = Number(readAvailMbFn());
    return (Number.isFinite(freeNow) && freeNow > 0 && freeNow < 1024) ? 1 : base;
  };
  const delayRenderTimeoutMs = Math.max(30000, Number(process.env.MUSE_REMOTION_DELAY_TIMEOUT_MS) || 120000);
  const ffmpegBin = typeof options.concatChunksFn === 'function' ? 'mock-ffmpeg' : await ffmpeg.resolveBinary('ffmpeg');
  const useChunked = chunkFrames > 0 && Boolean(ffmpegBin);

  const reportFrame = createFrameProgressReporter(onProgress, {
    prefix: '[documentary]',
    basePct: 70,
    spanPct: 25,
    logger: log,
  });

  // Track active Chromium binary across policy-error fallbacks (Dec 31):
  // if Hatch's patched chrome-headless-shell fails with "Hatch WebGL domain
  // policy", blacklist it and switch immediately to stock Chromium or ''
  // (Remotion's own bundled browser) without burning retry attempts.
  let activeBrowserExec = browserExec || '';
  let triedUndefinedBrowser = activeBrowserExec === '';
  let browserPolicySwitches = 0;
  const maxBrowserPolicySwitches = 6;
  const switchBrowserOnPolicyError = (error) => {
    if (!remotionBrowser.isBrowserPolicyError(error) || browserPolicySwitches >= maxBrowserPolicySwitches) {
      return false;
    }
    const next = remotionBrowser.pickNextBrowserExecutable({
      current: activeBrowserExec,
      triedUndefined: triedUndefinedBrowser,
      projectDir,
    });
    if (!next) return false;
    log.warn(`[documentary] Job ${jobId}: browser "${activeBrowserExec || 'default'}" failed WebGL domain policy startup check — switching to "${next.label}"`);
    activeBrowserExec = next.browserExec;
    triedUndefinedBrowser = next.triedUndefined;
    browserPolicySwitches += 1;
    return true;
  };

  if (!useChunked) {
    let lastError = null;
    for (let attempt = 0; attempt < maxRenderRetries; attempt += 1) {
      const concurrency = sectionConcurrency({ attempt });
      const renderArgs = [
        'remotion', 'render', 'src/index.ts', 'Documentary',
        `--output=${rawVideo}`, '--codec=h264',
        `--concurrency=${concurrency}`,
        `--timeout=${delayRenderTimeoutMs}`,
        `--offthreadvideo-cache-size-in-bytes=${cacheBytes}`,
        '--overwrite',
      ];
      if (activeBrowserExec) renderArgs.push(`--browser-executable=${activeBrowserExec}`);
      let maxRendered = -1;
      let maxEncoded = -1;
      const handleLine = (line, control) => {
        const text = String(line || '');
        const m = text.match(/(\d+)\s*\/\s*(\d+)/);
        if (!m) return;
        const done = Number(m[1]) || 0;
        const isEncode = /\bencod/i.test(text);
        if (isEncode) {
          if (done > maxEncoded) {
            maxEncoded = done;
            control?.touchActivity?.();
          }
        } else if (done > maxRendered) {
          maxRendered = done;
          control?.touchActivity?.();
        }
        reportFrame(done, m[2]);
      };
      try {
        await runProcessFn(npxBin, renderArgs, {
          cwd: projectDir,
          timeoutMs: null,
          inactivityTimeoutMs,
          signal,
          label: 'Remotion documentary render',
          onStdoutLine: handleLine,
          onStderrLine: handleLine,
        });
        return { mode: 'single-pass', attempts: attempt + 1, chunks: 1, reusedChunks: 0 };
      } catch (error) {
        if (!signal?.aborted && switchBrowserOnPolicyError(error)) {
          attempt -= 1;
          continue;
        }
        const exhaustedPolicy = remotionBrowser.isBrowserPolicyError(error);
        lastError = Object.assign(error, { retryable: exhaustedPolicy ? false : error.retryable !== false });
        if (signal?.aborted || exhaustedPolicy || attempt >= maxRenderRetries - 1) break;
        const waitMs = Math.max(0, Number(retryDelayFn(attempt)) || 0);
        log.warn(`[documentary] Job ${jobId}: Remotion render attempt ${attempt + 1}/${maxRenderRetries} failed (${error.message}); retrying with lower concurrency in ${Math.round(waitMs / 1000)}s`);
        onProgress(70, `[documentary] Render interrupted (${error.message.slice(0, 100)}); retrying (${attempt + 2}/${maxRenderRetries})`, false);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    throw lastError || new Error('Remotion documentary render failed');
  }

  const sections = (() => {
    // Hybrid render (Nov 29, 2026): ffmpeg renders plain shots, Remotion
    // keeps only shots whose motion graphics ffmpeg cannot replicate.
    // Kill-switch: MUSE_HYBRID_RENDER=0 falls back to pure Remotion.
    const hybridShots = Array.isArray(options.hybrid?.editorialShots) ? options.hybrid.editorialShots : null;
    const hybridEnabled = process.env.MUSE_HYBRID_RENDER !== '0'
      && hybridShots && hybridShots.length > 0
      && options.hybrid?.width === WIDTH && options.hybrid?.height === HEIGHT;
    if (!hybridEnabled) return buildRenderSections(totalFrames, chunkFrames).map((s) => ({ ...s, mode: 'remotion' }));
    return hybridRender.buildHybridSections(hybridShots, {
      maxFrames: chunkFrames,
      captionsEnabled: options.hybrid?.captionsEnabled !== false,
    });
  })();
  const hybridEnabled = sections.some((s) => s.mode === 'ffmpeg');
  const hybridSummary = {
    enabled: hybridEnabled,
    ffmpegSections: sections.filter((s) => s.mode === 'ffmpeg').length,
    remotionSections: sections.filter((s) => s.mode !== 'ffmpeg').length,
    ffmpegFallbacks: [],
  };
  // The plan digest is content-only (frames + shot assets, NOT the render
  // mode): a classifier change that flips a section ffmpeg<->Remotion must
  // not invalidate its finished chunk — the chunk is a finished mp4 for those
  // frames either way, and the mode only decides how a MISSING chunk renders.
  const renderPlanDigest = crypto.createHash('sha256').update(JSON.stringify(
    sections.map((s) => ({
      start: s.start, end: s.end,
      shots: (s.shots || []).map((x) => x.assetPath),
      contentHash: directedCheckpoint.sectionContentHash(s),
    }))
  )).digest('hex');
  const chunksDir = path.join(projectDir, 'render-chunks');
  const renderCheckpointPath = path.join(projectDir, 'render-checkpoint.json');
  fs.mkdirSync(chunksDir, { recursive: true });
  let prevChunkCkpt = null;
  try { prevChunkCkpt = JSON.parse(fs.readFileSync(renderCheckpointPath, 'utf8')); } catch { /* ignore */ }
  // Nov 29 VE017 regression: a digest change used to rm -rf the whole chunks
  // dir, so a VM reboot that loaded new editor code threw away a 94% render.
  // Now the checkpoint is PRUNED to the chunks whose section still covers the
  // same frames with the same shots, and any chunk file with no kept entry is
  // deleted too (so the loop's frame-count verify cannot reuse wrong footage
  // under a recycled filename). A digest change alone never wipes the render.
  const hadPrev = !!prevChunkCkpt;
  const planChanged = !hadPrev
    || prevChunkCkpt.digest !== compositionDigest
    || prevChunkCkpt.renderPlanDigest !== renderPlanDigest;
  let pruned = { kept: {}, dropped: [], renames: [] };
  if (hadPrev) {
    pruned = pruneCompletedChunks(prevChunkCkpt.completed || {}, sections);
    // Rename rescue first (via temp names so a target that is also a
    // rename source cannot be clobbered), then delete dropped/orphan
    // chunk files, then land the rescued chunks under their current
    // section filenames.
    const rescueTemps = [];
    for (const { from, to } of pruned.renames || []) {
      const src = path.join(chunksDir, from);
      if (!fs.existsSync(src)) continue;
      const tmpName = `${to}.keep-tmp.mp4`;
      try {
        fs.renameSync(src, path.join(chunksDir, tmpName));
        rescueTemps.push({ tmpName, to });
      } catch { /* verify step re-renders a missing chunk */ }
    }
    for (const name of pruned.dropped) { try { fs.rmSync(path.join(chunksDir, name), { force: true }); } catch { /* ignore */ } }
    try {
      for (const entry of fs.readdirSync(chunksDir)) {
        if (entry.endsWith('.mp4') && !entry.endsWith('.part.mp4') && !entry.endsWith('.keep-tmp.mp4')
          && !Object.prototype.hasOwnProperty.call(pruned.kept, entry)) {
          fs.rmSync(path.join(chunksDir, entry), { force: true });
        }
      }
    } catch { /* ignore */ }
    for (const { tmpName, to } of rescueTemps) {
      try { fs.renameSync(path.join(chunksDir, tmpName), path.join(chunksDir, to)); } catch { /* ignore */ }
    }
    if ((pruned.renames || []).length) {
      log.info(`[documentary] Job ${jobId}: rescued ${rescueTemps.length} render chunk(s) whose section moved index but kept frame range + content`);
    }
    prevChunkCkpt = {
      digest: compositionDigest,
      renderPlanDigest,
      totalFrames,
      chunkFrames,
      updatedAt: new Date().toISOString(),
      completed: pruned.kept,
    };
    writeJsonAtomic(renderCheckpointPath, prevChunkCkpt);
  } else {
    prevChunkCkpt = { digest: compositionDigest, renderPlanDigest, totalFrames, chunkFrames, completed: {} };
  }
  if (hadPrev && planChanged) {
    log.warn(`[documentary] Job ${jobId}: render plan changed since last run — kept ${Object.keys(pruned.kept).length} matching chunk(s), dropped ${pruned.dropped.length}; no full re-render`);
  }
  cleanStalePartChunks(chunksDir);

  const chunkPaths = [];
  let reusedChunks = 0;
  let totalAttempts = 0;

  // Frame-streaming (Dec 2, step 4): one webpack bundle for the whole job,
  // shared by every streamed Remotion section; disposed in the finally
  // below. Kill-switch MUSE_REMOTION_STREAM=0 restores pure CLI renders.
  const streamEnabled = process.env.MUSE_REMOTION_STREAM !== '0';
  // Test injection (same pattern as runProcessFn/verifyChunkFn below):
  // production uses lib/remotionStream; tests pass a stub.
  const streamImpl = typeof options.remotionStream === 'object' && options.remotionStream !== null
    ? options.remotionStream
    : remotionStream;
  let streamBundlePromise = null;
  const getStreamBundle = () => {
    if (!streamBundlePromise) {
      streamBundlePromise = streamImpl.createRemotionBundle({ projectDir }).catch((error) => {
        streamBundlePromise = null;
        throw error;
      });
    }
    return streamBundlePromise;
  };
  try {
  for (const section of sections) {
    const chunkName = `chunk_${String(section.index).padStart(4, '0')}.mp4`;
    const chunkPath = path.join(chunksDir, chunkName);
    const check = await verifyChunkFn(chunkPath, section.frameCount, FPS);
    if (check?.ok) {
      reusedChunks += 1;
      chunkPaths.push(chunkPath);
      reportFrame(section.end + 1, totalFrames);
      continue;
    }
    try { fs.rmSync(chunkPath, { force: true }); } catch { /* ignore */ }

    const partPath = path.join(chunksDir, `chunk_${String(section.index).padStart(4, '0')}.part.mp4`);
    let chunkError = null;
    let sectionMode = section.mode || 'remotion';
    for (let attempt = 0; attempt < maxRenderRetries; attempt += 1) {
      totalAttempts += 1;
      try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }

      if (sectionMode === 'ffmpeg') {
        try {
          const ffResult = await hybridRender.renderFfmpegSection(section, {
            projectDir,
            chunksDir,
            partPath,
            ffmpegBin,
            verifyChunkFn,
            signal,
            pythonBin: options.hybrid?.pythonBin || '',
            topicTag: options.hybrid?.topicTag || 'DOCUMENTARY',
            captionsEnabled: options.hybrid?.captionsEnabled !== false,
            width: options.hybrid?.width || WIDTH,
            height: options.hybrid?.height || HEIGHT,
            grade: options.hybrid?.grade || '',
            inactivityTimeoutMs,
            onProgress: (globalFrame) => reportFrame(globalFrame, totalFrames),
          });
          fs.renameSync(partPath, chunkPath);
          prevChunkCkpt = {
            digest: compositionDigest,
            renderPlanDigest,
            totalFrames,
            chunkFrames,
            updatedAt: new Date().toISOString(),
            completed: { ...(prevChunkCkpt.completed || {}), [chunkName]: { start: section.start, end: section.end, mode: 'ffmpeg', shots: (section.shots || []).map((x) => x.assetPath), contentHash: directedCheckpoint.sectionContentHash(section) } },
          };
          writeJsonAtomic(renderCheckpointPath, prevChunkCkpt);
          log.info(`[documentary] Job ${jobId}: ffmpeg section ${section.index + 1}/${sections.length} rendered in ${Math.round((ffResult.ms || 0) / 1000)}s (${section.frameCount} frames)`);
          chunkError = null;
          break;
        } catch (error) {
          // Honest fallback: a bad filtergraph or missing asset must never
          // kill the job — this section renders with Remotion instead.
          log.warn(`[documentary] Job ${jobId}: ffmpeg section ${section.index + 1}/${sections.length} failed (${error.message}); falling back to Remotion for this section`);
          hybridSummary.ffmpegFallbacks.push({ section: section.index, reason: String(error.message || '').slice(0, 200) });
          sectionMode = 'remotion';
        }
      }

      // Frame-streaming (Dec 2, step 4): first attempt only. Renders this
      // Remotion section by piping frame buffers straight into ffmpeg —
      // no per-frame files — reusing the job's shared bundle. Any failure
      // falls through to the CLI render below in the same attempt.
      let streamedOk = false;
      if (attempt === 0 && streamEnabled && sectionMode === 'remotion') {
        try {
          const bundle = await getStreamBundle();
          const streamResult = await streamImpl.renderRemotionSectionStreamed({
            projectDir,
            serveUrl: bundle.serveUrl,
            compositionId: 'Documentary',
            start: section.start,
            end: section.end,
            outputPath: partPath,
            ffmpegBin,
            browserExec: activeBrowserExec,
            concurrency: sectionConcurrency({ attempt }),
            imageFormat: 'jpeg',
            jpegQuality: 80,
            timeoutMs: delayRenderTimeoutMs,
            signal,
            onProgress: (done) => reportFrame(Math.min(totalFrames, section.start + done), totalFrames),
          });
          log.info(`[documentary] Job ${jobId}: streamed Remotion section ${section.index + 1}/${sections.length} in ${Math.round((streamResult.ms || 0) / 1000)}s (${section.frameCount} frames)`);
          streamedOk = true;
        } catch (error) {
          log.warn(`[documentary] Job ${jobId}: streamed Remotion section ${section.index + 1}/${sections.length} failed (${error.message}); falling back to CLI render`);
          switchBrowserOnPolicyError(error);
          try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
        }
      }

      const concurrency = sectionConcurrency({ attempt });
      const args = [
        'remotion', 'render', 'src/index.ts', 'Documentary',
        `--output=${partPath}`, '--codec=h264',
        `--frames=${section.start}-${section.end}`,
        '--muted',
        `--concurrency=${concurrency}`,
        `--timeout=${delayRenderTimeoutMs}`,
        `--offthreadvideo-cache-size-in-bytes=${cacheBytes}`,
        '--overwrite',
      ];
      if (activeBrowserExec) args.push(`--browser-executable=${activeBrowserExec}`);

      let maxRendered = -1;
      let maxEncoded = -1;
      const onChunkLine = (line, control) => {
        const text = String(line || '');
        const m = text.match(/(\d+)\s*\/\s*(\d+)/);
        if (!m) return;
        const done = Number(m[1]) || 0;
        const isEncode = /\bencod/i.test(text);
        if (isEncode) {
          if (done > maxEncoded) {
            maxEncoded = done;
            control?.touchActivity?.();
          }
        } else if (done > maxRendered) {
          maxRendered = done;
          control?.touchActivity?.();
        }
        const globalFrame = Math.min(totalFrames, section.start + Math.min(section.frameCount, done));
        reportFrame(globalFrame, totalFrames);
      };

      try {
        if (!streamedOk) {
          await runProcessFn(npxBin, args, {
            cwd: projectDir,
            timeoutMs: null,
            inactivityTimeoutMs,
            signal,
            label: `Remotion chunk ${section.index + 1}/${sections.length}`,
            onStdoutLine: onChunkLine,
            onStderrLine: onChunkLine,
          });
        }
        const verifyOut = await verifyChunkFn(partPath, section.frameCount, FPS);
        if (!verifyOut?.ok) {
          throw Object.assign(
            new Error(`Rendered chunk ${section.index + 1}/${sections.length} failed verification (${verifyOut?.reason || 'invalid chunk'})`),
            { retryable: true }
          );
        }
        fs.renameSync(partPath, chunkPath);
        prevChunkCkpt = {
          digest: compositionDigest,
          renderPlanDigest,
          totalFrames,
          chunkFrames,
          updatedAt: new Date().toISOString(),
          completed: { ...(prevChunkCkpt.completed || {}), [chunkName]: { start: section.start, end: section.end, mode: sectionMode, shots: (section.shots || []).map((x) => x.assetPath), contentHash: directedCheckpoint.sectionContentHash(section) } },
        };
        writeJsonAtomic(renderCheckpointPath, prevChunkCkpt);
        chunkError = null;
        break;
      } catch (error) {
        if (!signal?.aborted && switchBrowserOnPolicyError(error)) {
          try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
          attempt -= 1;
          continue;
        }
        const exhaustedPolicy = remotionBrowser.isBrowserPolicyError(error);
        chunkError = Object.assign(error, { retryable: exhaustedPolicy ? false : error.retryable !== false });
        try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
        if (exhaustedPolicy) break;
        try {
          if (typeof options.reclaimMemoryFn === 'function') {
            options.reclaimMemoryFn({ jobId, sectionIndex: section.index, attempt });
          } else {
            memoryJanitor.runMemoryJanitor({ minFreeMb: mediaBudgets().renderMinFreeMb, activeJobIds: [jobId] });
          }
        } catch { /* janitor is best-effort */ }
        if (signal?.aborted || attempt >= maxRenderRetries - 1) break;
        const waitMs = Math.max(0, Number(retryDelayFn(attempt)) || 0);
        log.warn(`[documentary] Job ${jobId}: chunk ${section.index + 1}/${sections.length} attempt ${attempt + 1}/${maxRenderRetries} failed (${error.message}); retrying with reduced concurrency in ${Math.round(waitMs / 1000)}s`);
        onProgress(
          Math.min(94, 70 + Math.round((section.start / Math.max(1, totalFrames)) * 25)),
          `[documentary] Section ${section.index + 1}/${sections.length} interrupted; resuming with safe concurrency (${attempt + 2}/${maxRenderRetries})`,
          false
        );
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    if (chunkError) throw chunkError;
    chunkPaths.push(chunkPath);
    reportFrame(section.end + 1, totalFrames);
  }
  } finally {
    if (streamBundlePromise) {
      streamBundlePromise.then((b) => b.dispose()).catch(() => {});
    }
  }

  onProgress(95, `[documentary] Joining ${chunkPaths.length} rendered section(s) with uninterrupted audio`, true);
  await concatChunksFn({
    chunkPaths,
    audioPath: voicePath,
    outputPath: rawVideo,
    targetDurationSec: totalFrames / FPS,
  });
  return { mode: 'chunked', chunks: sections.length, reusedChunks, attempts: totalAttempts, hybrid: hybridSummary };
}

// Slice-extension guard (Dec 1 grand operation): a progressing
// direct attempt earns an extension ONLY if the extension leaves the
// FULL agent recovery window intact before the shot deadline. The old
// guard asked only whether the extension itself fit — so shot 1 of
// the Dec 1 proof run burned 210s of "progress" (150s slice + 2x30s
// extensions) and landed nothing, leaving the agent 90s against a
// ~105s worker composition; the worker's verified 873KB image
// expired 15s before delivery. Progress signals without a landing
// are never worth the recovery's time. With the default 150+150=300s
// partition there is no room for an extension at all — extensions
// only fire when the shot budget is raised above the partition.
// Pure: (nowMs, shotDeadlineMs, budgets, extensionsUsed) -> boolean.
async function waitForMemoryWindow({ freeMbFn, thresholdMb, waitMs, pollMs, reclaimFn = null, log: logger = log, signal, jobId = '' }) {
  const startedAt = Date.now();
  let freeMb = Math.floor(Number(freeMbFn()) || 0);
  while (freeMb < thresholdMb) {
    if (typeof reclaimFn === 'function') {
      try {
        reclaimFn();
        freeMb = Math.floor(Number(freeMbFn()) || 0);
        if (freeMb >= thresholdMb) break;
      } catch { /* reclaim is best-effort */ }
    }
    const waitedMs = Date.now() - startedAt;
    if (waitedMs >= waitMs) {
      const err = new Error(`Documentary job ${jobId} BLOCKED: only ${freeMb} MB available memory after waiting ${Math.round(waitedMs / 1000)}s (threshold ${thresholdMb} MB) — refusing to start the render. Media, voiceover and plan checkpoints are preserved; retry when memory frees up.`);
      err.retryable = true;
      err.code = 'MEMORY_PRESSURE_WAIT';
      throw err;
    }
    logger?.info?.(`[documentary] Job ${jobId}: render memory check — ${freeMb} MB available (threshold ${thresholdMb} MB), waiting for a window (${Math.round(waitedMs / 1000)}s waited, up to ${Math.round(waitMs / 1000)}s)`);
    await new Promise((resolve) => {
      // KEEP REF'D (Nov 30): this guard timer must hold the event loop.
      const timer = setTimeout(resolve, Math.max(50, Number(pollMs) || 30000));
      if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (signal?.aborted) throw new Error(`Documentary job ${jobId} aborted while waiting for a memory window`);
    freeMb = Math.floor(Number(freeMbFn()) || 0);
  }
  return freeMb;
}

/**
 * The digest that identifies a documentary render's inputs (title,
 * narration, voice, aspect, captions, target length, engine). The
 * render reuses voiceover / shots plan / media / composition / render
 * chunks only when the saved digest matches, so a re-claim for the
 * same title + narration resumes instead of redoing the work — and a
 * changed input starts clean. Exported so the Drive re-claim path can
 * prove a previous attempt's checkpoints belong to this title before
 * adopting them (resume-across-reclaim, Dec 7, 2026). The formula is
 * the one render() has always used; changing it orphans every
 * in-flight checkpoint, so pin it, don't drift it.
 */
function documentaryInputDigest(job, narration) {
  const voice = defaultVoiceForStyle(job);
  const aspect = resolveVideoMode(job).aspect;
  const captionsEnabled = job.documentaryOptions?.captionsEnabled !== false && job.videoOptions?.captionsEnabled !== false && job.channel?.videoOptions?.captionsEnabled !== false;
  const targetMinutes = Math.max(1, Number(job.targetDurationMinutes) || Number(job.documentaryOptions?.durationMinutes) || 1);
  return crypto.createHash('sha256').update(JSON.stringify({
    title: job.title || '',
    narration,
    voice,
    aspect,
    captionsEnabled,
    targetMinutes,
    engine: ENGINES.DOCUMENTARY,
  })).digest('hex');
}


// --- Media research stage (Dec 28 clip-yield fix) --------------------
// The planner cannot know real YouTube URLs (no web access in the
// planning request; demanding 1+8 URLs per video shot produced zero
// URLs on PM001 and would manufacture hallucinated IDs if enforced).
// PDF pipeline §3: the AGENT researches with browser.search, code
// downloads direct URLs only. This stage wires that step into the
// daemon flow for the first time: video shots are clustered by
// subject, ONE bounded inference request asks the pool worker to
// web-search each cluster and return only URLs copied from search
// results, and the result is checkpointed as media-plan.json (the
// file loadMediaPlan already consumes). Fail-open always: research
// failure/empty = Commons/stills proceed, job never stalls/fails.
const MEDIA_RESEARCH_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'documentary_media_research',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['clusters'],
      properties: {
        clusters: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['cluster', 'query', 'urls'],
            properties: {
              cluster: { type: 'number' },
              query: { type: 'string' },
              queries: { type: 'array', items: { type: 'string' } },
              urls: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['url', 'title', 'durationSec'],
                  properties: {
                    url: { type: 'string' },
                    title: { type: 'string' },
                    channel: { type: 'string' },
                    durationSec: { type: 'number' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function clusterVideoShots(shots, maxClusters = 24) {
  // Dec 29: stricter clustering. The old 1-token overlap + token
  // accretion built a 76-shot mega-cluster sharing 3 URLs on
  // SW007 (every query carried the niche anchor). Now: anchor/
  // generic/scene tokens never join clusters, joining needs >=2
  // distinctive tokens shared with the cluster SEED (no
  // accretion), cluster size caps at 24 shots, overflow forms
  // its own cluster or joins the best-overlap cluster.
  const distinctive = (cq) => new Set([...clipGateTokens(cq)]
    .filter((w) => !GENERIC_CLIP_TOKENS.has(w) && !CLIP_SCENE_CLASS_TOKENS.has(w)));
  const clusters = [];
  (Array.isArray(shots) ? shots : []).forEach((shot, i) => {
    if (shot.kind !== 'video' || shot.soundbite) return;
    const clipQuery = shot.clipQuery || deriveClipQuery(shot);
    const tokens = distinctive(clipQuery);
    // Phase 2: clusters key on (entity, sceneClass) when the smart
    // engine supplied them — same subject + same scene nature
    // shares one research supply; token overlap is the fallback
    // for kill-switch / old-checkpoint shots. Mega-cluster guard
    // (<=24 shots) unchanged.
    const smartKey = (shot.entity || shot.sceneClass)
      ? `${String(shot.entity || '').toLowerCase()}|${shot.sceneClass || ''}` : '';
    if (smartKey) {
      const existing = clusters.find((c) => c.smartKey === smartKey && c.shotIndices.length < 24);
      if (existing) { existing.shotIndices.push(i); return; }
      if (clusters.length < maxClusters) {
        clusters.push({ clipQuery, tokens, shotIndices: [i], firstShot: i, smartKey });
        return;
      }
    }
    let best = null;
    for (const c of clusters) {
      if (c.shotIndices.length >= 24) continue;
      const shared = [...tokens].filter((w) => c.tokens.has(w));
      const overlap = shared.length;
      // >=2 distinctive tokens, or one long entity token
      // (Hindenburg) — never one short/scene word (lion, snow).
      const joins = overlap >= 2 || shared.some((w) => w.length >= 7)
        || (overlap >= 1 && overlap / Math.max(1, Math.min(tokens.size, c.tokens.size)) >= 0.5 && tokens.size <= 2 && c.tokens.size <= 2);
      if (joins && (!best || overlap > best.overlap)) best = { c, overlap };
    }
    if (best) {
      best.c.shotIndices.push(i);
    } else if (clusters.length < maxClusters) {
      clusters.push({ clipQuery, tokens, shotIndices: [i], firstShot: i });
    } else {
      const room = clusters.filter((c) => c.shotIndices.length < 24);
      const target = (room.length ? room : clusters)
        .reduce((a, b) => (b.shotIndices.length < a.shotIndices.length ? b : a));
      target.shotIndices.push(i);
    }
  });
  // Intro clusters first: research supply must cover the
  // retention-critical opening before the tail.
  clusters.sort((a, b) => a.firstShot - b.firstShot);
  // Phase 1 research validation flags: support clusters (every
  // shot stockOk) need >=2 title-token hits; anchor clusters need
  // the entity (first distinctive) token in the title.
  for (const c of clusters) {
    const first = shots[c.shotIndices[0]] || {};
    c.entity = String(first.entity || '');
    c.sceneClass = String(first.sceneClass || '');
    c.role = String(first.role || '');
    c.zones = [...new Set(c.shotIndices.map((i) => shots[i]?.clipZone).filter(Boolean))];
    // Supplied smart queries, distinct, primary angles first — the
    // researcher must use these VERBATIM (search 1 = youtubeQuery,
    // search 2 = youtubeQueryAlt).
    c.suppliedQueries = [...new Set([
      ...c.shotIndices.map((i) => String(shots[i]?.youtubeQuery || '').trim()),
      ...c.shotIndices.map((i) => String(shots[i]?.youtubeQueryAlt || '').trim()),
    ].filter(Boolean))].slice(0, 4);
    c.support = c.shotIndices.every((i) => Boolean(shots[i]?.stockOk) || shots[i]?.role === 'support');
    // Anchor gate token: entity surname/last token when known
    // (stronger bearer check), else first distinctive token.
    const entityTokens = c.entity.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    c.entityToken = entityTokens[entityTokens.length - 1] || [...c.tokens][0] || '';
  }
  return clusters;
}

// URLs wanted per cluster (Dec 29 landfix): a 14-shot cluster
// wanted 6 and got 3 — supply exhausted by shot 5. Distinct
// sources must scale with shots sharing the cluster; pool windows
// stretch each landed source, but timeouts/vision rejects burn
// whole URLs, so want ~1 URL per 2 shots, cap 12.
function researchUrlsWanted(cluster) {
  const n = Array.isArray(cluster?.shotIndices) ? cluster.shotIndices.length : Number(cluster) || 0;
  // Jan 2 evening spec: web-search 3-8 direct watch/Commons
  // URLs per cluster (clusters >=2 shared tokens, max 24 shots,
  // intro first — clusterVideoShots). Intro clusters (80%
  // attempts, retention) get the top of the range; end-only the
  // floor. Pool windows + archive/stock lanes stretch supply
  // beyond these URLs.
  const zones = Array.isArray(cluster?.zones) ? cluster.zones : [];
  if (zones.length && zones.every((z) => z === 'end')) return 3;
  if (zones.includes('intro')) return Math.max(6, Math.min(8, 4 + Math.ceil(n / 4)));
  return Math.max(3, Math.min(6, 3 + Math.ceil(n / 6)));
}

async function researchMediaPlan({ job, shots, workDir, signal, inferFn, onProgress }) {
  const planPath = path.join(workDir, 'media-plan.json');
  if (fs.existsSync(planPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(planPath, 'utf8'));
      if (existing && existing.version >= 2) return { skipped: 'media-plan.json v2 checkpoint exists' };
      log.info('[documentary] Media research: replacing pre-v2 media-plan.json (supply-starved clustering) with a fresh research pass');
    } catch { /* unreadable checkpoint: re-research */ }
  }
  if (process.env.MUSE_DOCUMENTARY_MEDIA_RESEARCH === '0') return { skipped: 'kill-switch' };
  const clusters = clusterVideoShots(shots, Math.max(12, Math.min(24, Math.ceil(shots.filter((sh) => sh.kind === 'video').length / 6))));
  const videoShots = clusters.reduce((n, c) => n + c.shotIndices.length, 0);
  if (videoShots < 6 || !clusters.length) return { skipped: `only ${videoShots} video shots` };
  const urlsWanted = researchUrlsWanted;
  // Phase 2: clusters carry supplied smart queries (title-style,
  // subject-nature). The researcher uses them VERBATIM — search 1
  // = youtubeQuery, search 2 = youtubeQueryAlt — and returns the
  // exact queries used per cluster; a researcher-invented query is
  // logged as a deviation, never silently accepted. Clusters
  // without supplied queries (kill-switch/old checkpoint) keep
  // the Phase 1 short-general instruction.
  const clusterLine = (c, i, want) => `${i}. Subject: "${c.clipQuery}"`
    + `${c.entity ? ` entity="${c.entity}"` : ''}${c.sceneClass ? ` class=${c.sceneClass}` : ''}${c.role ? ` role=${c.role}` : ''}`
    + ` (${c.shotIndices.length} shot(s), want ${want} URLs`
    + `${c.suppliedQueries?.length ? `, SEARCH VERBATIM: 1) "${c.suppliedQueries[0]}"${c.suppliedQueries[1] ? ` 2) "${c.suppliedQueries[1]}"` : ''}` : ''}`
    + `, e.g. "${String(shots[c.shotIndices[0]]?.query || '').slice(0, 100)}")`;
  const clusterLines = clusters.map((c, i) => clusterLine(c, i, urlsWanted(c)));
  const instructions = [
    'You are the media researcher for a documentary build. Use your web search tool (browser.search) — TWO searches per subject cluster below — to find real YouTube videos of that subject. Where a cluster says SEARCH VERBATIM, use those exact supplied queries as search 1 and search 2, word for word, no rewriting, no added words: they are title-style queries written for this subject (e.g. "Ben Shapiro university speech", "Karachi streets", "1965 war raw footage"). Where no supplied query is given, use SHORT GENERAL search queries only: subject + "footage" or "documentary" — never long scene sentences. Return the exact queries you used per cluster in the "queries" array (and the first in "query") so they are auditable. Fill the requested URL count per cluster with DISTINCT videos; under-supply starves the build.',
    'Return ONLY direct YouTube watch URLs or Wikimedia Commons file-page URLs (commons.wikimedia.org/wiki/File:...) copied verbatim from search results, 3-8 per cluster as requested, with the exact video title and channel name from the result. NEVER invent, guess, or reconstruct a video ID or URL from memory — a fabricated URL is worse than none. An empty urls list for a cluster is a valid, honest answer.',
    'Prefer official, archive, news, Creative Commons, or free-stock footage of the actual subject. durationSec is REQUIRED for every URL: copy the exact duration in seconds from the search result. Prefer SHORT videos under 300 seconds (focused subject footage, cheapest to evaluate); intro clusters may also use 300-600 second sources; NEVER return a video over 900 seconds (it will be dropped). Fill the requested count with under-300-second videos first where they exist. No Shorts, no playlists, no channel pages, no reaction/commentary videos.',
    'Reply with ONLY schema-valid JSON. Never call OpenRouter.',
  ].join(' ');
  for (const line of clusterLines) log.info(`[documentary] Media research cluster ${line}`);
  const reply = await inferWithMuse({
    operation: 'documentary_media_research',
    kind: 'text',
    messages: [
      { role: 'system', content: instructions },
      {
        role: 'user',
        content: [
          `DOCUMENTARY TITLE: ${job.title || 'Documentary'}`,
          'Find the requested number of real YouTube footage URLs per subject cluster (more shots = more distinct URLs needed; distinct videos, distinct channels where possible):',
          ...clusterLines,
        ].join('\n'),
      },
    ],
    responseFormat: MEDIA_RESEARCH_SCHEMA,
    instructions,
    jobId: job.jobId,
    timeoutMs: Number(process.env.MUSE_DOCUMENTARY_RESEARCH_TIMEOUT_MS) || 10 * 60 * 1000,
    signal,
    workDir,
    inferFn,
    // Optional enhancement, fail-open in the caller: bounded
    // retries so a dead pool never stalls production.
    maxAttempts: 2,
    validate: (data) => (Array.isArray(data?.clusters) ? true
      : 'Media research JSON must contain a "clusters" array.'),
  });
  const youtube = {};
  const seenIds = new Set();
  const clusterUrls = clusters.map(() => []);
  const clusterCommonsUrls = clusters.map(() => []);
  let supplied = 0;
  let returned = 0;
  let dropped = 0;
  const droppedByReason = { invalid: 0, negative: 0, 'weak-title': 0, duration: 0, durationUnknown: 0 };
  const usedQueriesByCluster = clusters.map(() => []);
  const queryDeviationByCluster = clusters.map(() => false);
  const absorb = (data, passLabel) => {
    for (const entry of data?.clusters || []) {
      const cluster = clusters[Number(entry?.cluster)];
      if (!cluster) continue;
      const urls = clusterUrls[Number(entry.cluster)];
      const usedQueries = [...new Set([
        ...(Array.isArray(entry.queries) ? entry.queries : []),
        entry.query,
      ].map((q) => String(q || '').trim()).filter(Boolean))];
      for (const q of usedQueries) {
        if (!usedQueriesByCluster[Number(entry.cluster)].includes(q)) {
          usedQueriesByCluster[Number(entry.cluster)].push(q);
        }
      }
      const suppliedFirst = String(cluster.suppliedQueries?.[0] || '').trim().toLowerCase();
      const deviation = Boolean(suppliedFirst && usedQueries.length
        && !usedQueries.some((q) => q.toLowerCase() === suppliedFirst));
      if (deviation) queryDeviationByCluster[Number(entry.cluster)] = true;
      let added = 0;
      for (const item of Array.isArray(entry.urls) ? entry.urls : []) {
        returned += 1;
        const url = String(item?.url || '').trim();
        const id = normalizeYoutubeVideoId(url);
        const isCommonsFile = /^https:\/\/commons\.wikimedia\.org\/wiki\/File:/i.test(url);
        if ((!id && !isCommonsFile) || (id && seenIds.has(id)) || /\/shorts\//.test(url)) { dropped += 1; droppedByReason.invalid += 1; continue; }
        const title = String(item?.title || '').trim();
        // Negative gate reads the supplied smart queries too, so a
        // title matching the query's own words (e.g. "interview")
        // is not dropped for the word the query itself asked for.
        const gateQueryText = `${cluster.clipQuery} ${(cluster.suppliedQueries || []).join(' ')} ${cluster.entity || ''}`;
        if (!title || clipTitleHasNegativeSignal(title, gateQueryText)) { dropped += 1; droppedByReason.negative += 1; continue; }
        const titleTokens = clipGateTokens(title);
        // Subject tokens: clipQuery + supplied smart-query tokens +
        // entity (Phase 2) — an on-subject title the mechanical
        // clipQuery gate dropped ("Perfume Bottles Display" for
        // clipQuery "fragrance shelf") now supplies; haul/review
        // junk still dies on the negative gate above.
        const subjectTokens = [...new Set([
          ...clipGateTokens(cluster.clipQuery),
          ...clipGateTokens((cluster.suppliedQueries || []).join(' ')),
          ...clipGateTokens(cluster.entity || ''),
        ])].filter((w) => !GENERIC_CLIP_TOKENS.has(w));
        const hits = subjectTokens.filter((w) => clipTokenHits(w, titleTokens));
        // Phase 1 gate: generic/support clusters need >=2 subject
        // tokens in the title (today >=1 let haul junk pass on one
        // word); anchor clusters need the entity token itself.
        const gateOk = cluster.support
          ? hits.length >= Math.min(2, subjectTokens.length || 1)
          : (!cluster.entityToken || hits.includes(cluster.entityToken));
        if (!hits.length || !gateOk) { dropped += 1; droppedByReason['weak-title'] += 1; continue; }
        const durationSec = Number(item?.durationSec ?? item?.duration) || 0;
        if (durationSec > 900) { dropped += 1; droppedByReason.duration += 1; continue; }
        if (!durationSec) droppedByReason.durationUnknown += 1;
        if (isCommonsFile) {
          if (!clusterCommonsUrls[Number(entry.cluster)].includes(url)) {
            clusterCommonsUrls[Number(entry.cluster)].push(url);
          }
        } else {
          seenIds.add(id);
          urls.push({
            url: `https://www.youtube.com/watch?v=${id}`, title,
            channel: String(item?.channel || ''), durationSec,
          });
        }
        added += 1;
        // Collect a little past wanted so duration ordering can
        // prefer <=600s over unknown/long before truncating.
        if (urls.length >= urlsWanted(cluster) + 6) break;
      }
      const ordered = clipSupply.orderResearchUrls(urls, { zone: cluster.zones?.includes('intro') ? 'intro' : (cluster.zones?.[0] || '') }).slice(0, urlsWanted(cluster));
      urls.length = 0;
      urls.push(...ordered);
      log.info(`[documentary] Media research${passLabel} cluster ${entry.cluster} supplied=${JSON.stringify(cluster.suppliedQueries || [])} used=${JSON.stringify(usedQueries)}${deviation ? ' QUERY-DEVIATION (researcher did not use the supplied query verbatim)' : ''} -> +${added} URL(s), cluster total ${urls.length}/${urlsWanted(cluster)}: ${urls.map((u) => u.title.slice(0, 60)).join(' | ')}`);
    }
  };
  absorb(reply.data, '');
  supplied = clusterUrls.reduce((n, u) => n + u.length, 0);
  // Second pass (Dec 29 landfix): under-supply is the norm, not
  // the exception (cheetah: 5 URLs for 17 shots). One more
  // research call for under-filled clusters only, different
  // query angles, fail-open — supply shortfall must not fail
  // or stall the job, but it must not be accepted silently.
  const underFilled = clusters.map((c, i) => ({ c, i }))
    .filter(({ c, i }) => clusterUrls[i].length < urlsWanted(c)
      && !(c.zones?.length && c.zones.every((z) => z === 'end')));
  if (underFilled.length && supplied < Math.ceil(videoShots * 0.8)) {
    try {
      const retryLines = underFilled.map(({ c, i }) =>
        clusterLine(c, i, urlsWanted(c) - clusterUrls[i].length));
      log.info(`[documentary] Media research second pass: ${supplied} URL(s) for ${videoShots} video shot(s) is under-supply — re-asking ${underFilled.length} cluster(s) with fresh query angles`);
      const retry = await inferWithMuse({
        operation: 'documentary_media_research',
        kind: 'text',
        messages: [
          { role: 'system', content: `${instructions} This is a SECOND pass: where SEARCH VERBATIM queries are supplied use the SECOND supplied query (the alt angle) verbatim first; otherwise use DIFFERENT short queries than a first pass would (synonyms, broader subject class, "wildlife footage" style). Do not repeat videos already supplied.` },
          {
            role: 'user',
            content: [
              `DOCUMENTARY TITLE: ${job.title || 'Documentary'}`,
              'Find MORE real YouTube footage URLs per subject cluster below (distinct videos, distinct channels where possible):',
              ...retryLines,
            ].join('\n'),
          },
        ],
        responseFormat: MEDIA_RESEARCH_SCHEMA,
        instructions,
        jobId: job.jobId,
        timeoutMs: Number(process.env.MUSE_DOCUMENTARY_RESEARCH_TIMEOUT_MS) || 10 * 60 * 1000,
        signal,
        workDir,
        inferFn,
        maxAttempts: 2,
        validate: (data) => (Array.isArray(data?.clusters) ? true
          : 'Media research JSON must contain a "clusters" array.'),
      });
      absorb(retry.data, ' pass2');
      supplied = clusterUrls.reduce((n, u) => n + u.length, 0);
    } catch (error) {
      log.info(`[documentary] Media research second pass failed (${error.message}) — continuing with ${supplied} URL(s), job not failed`);
    }
  }
  const commons = {};
  clusters.forEach((cluster, i) => {
    for (const shotIndex of cluster.shotIndices) {
      if (clusterUrls[i].length) youtube[String(shotIndex)] = clusterUrls[i];
      if (clusterCommonsUrls[i].length) commons[String(shotIndex)] = clusterCommonsUrls[i];
    }
  });
  // Global pool = every supplied URL; the download rung's
  // subject gate makes it safe to offer beyond its cluster.
  const youtubeUrls = [...new Map(Object.values(youtube).flat()
    .map((u) => [u.url, u])).values()];
  const clusterDetail = clusters.map((c, i) => ({
    cluster: i, clipQuery: c.clipQuery, entity: c.entity || '',
    sceneClass: c.sceneClass || '', role: c.role || '', zones: c.zones || [],
    shots: c.shotIndices.length, wanted: urlsWanted(c), supplied: clusterUrls[i].length,
    commonsSupplied: clusterCommonsUrls[i].length, clipTags: [...new Set(c.shotIndices.map((ix) => shots[ix]?.clipTag || ''))],
    suppliedQueries: c.suppliedQueries || [],
    usedQueries: usedQueriesByCluster[i],
    queryDeviation: queryDeviationByCluster[i],
  }));
  writeJsonAtomic(planPath, {
    version: 2,
    clip_source_order: mediaSpeed.CLIP_SOURCE_ORDER,
    real_clip_share_target: mediaSpeed.REAL_CLIP_SHARE_TARGET,
    youtube, youtubeUrls, commons,
    researchedAt: new Date().toISOString(), clusters: clusters.length, supplied,
    returned, dropped, droppedByReason, clusterDetail,
  });
  const deviations = queryDeviationByCluster.filter(Boolean).length;
  log.info(`[documentary] Media research (media-plan.json FIRST): ${supplied} verified YouTube URL(s) + ${clusterCommonsUrls.flat().length} Commons URL(s) across ${clusters.length} subject cluster(s) for ${videoShots} video shot(s), clip_source_order=${JSON.stringify(mediaSpeed.CLIP_SOURCE_ORDER)} real-clip-share-target=60-70% (returned ${returned}, dropped ${dropped} ${JSON.stringify(droppedByReason)}, query-deviations ${deviations})`);
  return { supplied, clusters: clusters.length, videoShots, returned, dropped, droppedByReason, queryDeviations: deviations, clusterDetail };
}

async function render(job, scriptText, workDir, options = {}) {
  const resolved = resolveVideoStyle(job);
  if (resolved.engine !== ENGINES.DOCUMENTARY) {
    throw new Error(
      `Style isolation violation: Documentary adapter refused job with resolved engine=${resolved.engine} (${resolved.style})`
    );
  }
  assertNoOpenRouterKey();

  const narration = String(scriptText || '').trim();
  if (!narration) throw new Error('Documentary render requires non-empty narration scriptText');

  const runtime = documentaryRuntimeStatus();
  if (!runtime.available) {
    throw new Error(`One-Minute Documentary runtime is missing required files under ${runtime.root}: ${runtime.missing.join(', ')}`);
  }
  // Template is picked per job via the documentaryTemplates helper
  // contract (another agent's module); until it exists, this resolves to
  // the default template dir. The project copy + node_modules below use
  // the picked template, never the hardcoded default.
  const template = resolveDocumentaryTemplate(job);
  const templateCheck = checkTemplateDir(template.dir);
  if (!templateCheck.available) {
    throw new Error(`One-Minute Documentary template "${template.id}" is missing required files under ${template.dir}: ${templateCheck.missing.join(', ')}`);
  }
  log.info(`[documentary] Job ${job.jobId}: using Remotion template "${template.id}" (${template.label})`);

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const signal = options.signal;
  const pythonBin = options.pythonBin || await resolvePython();
  const voice = defaultVoiceForStyle(job);
  // CMS mode (Dec 14): shorts = portrait 1080x1920, long = landscape
  // 1920x1080 (default). Media trims center-crop to this canvas,
  // composition/root render it, hybrid ffmpeg path stays landscape-only
  // so portrait renders pure Remotion.
  const videoMode = resolveVideoMode(job, resolved);
  const aspect = videoMode.aspect;
  const renderWidth = videoMode.width;
  const renderHeight = videoMode.height;
  log.info(`[documentary] Job ${job.jobId}: mode=${videoMode.mode} canvas=${renderWidth}x${renderHeight} aspect=${aspect} explicit=${videoMode.explicit}`);
  const captionsEnabled = job.documentaryOptions?.captionsEnabled !== false && job.videoOptions?.captionsEnabled !== false && job.channel?.videoOptions?.captionsEnabled !== false;
  const targetMinutes = Math.max(1, Number(job.targetDurationMinutes) || Number(job.documentaryOptions?.durationMinutes) || 1);

  const projectDir = path.join(workDir, 'documentary-project');
  const inputDigest = documentaryInputDigest(job, narration);

  const markerPath = path.join(projectDir, 'documentary-input.json');
  const checkpointPath = path.join(projectDir, 'checkpoint.json');
  const mediaCheckpointPath = path.join(projectDir, 'media-checkpoint.json');
  let prevMarker = null;
  try { prevMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { /* ignore */ }

  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    copyTemplateProject(template.dir, projectDir);
  } else if (prevMarker && prevMarker.digest !== inputDigest) {
    // Dec 11 deep fix: media-checkpoint.json is NOT deleted on a
    // digest change. The digest moves for reasons that do not
    // invalidate finished media (CMS re-dispatch with a different
    // target length, regenerated narration wording, code updates),
    // and deleting the checkpoint restarted fetching from shot 1
    // after every reboot — the job looped instead of finishing.
    // The checkpoint carries its niche + per-shot queries, and the
    // media stage validates every saved shot before reuse, so
    // keeping the file is safe; deleting it was the bug. The plan
    // and voiceover are narration-shaped and still regenerate.
    for (const stale of ['shots-plan.json', 'checkpoint.json', path.join('public', 'audio', 'voiceover.mp3')]) {
      try { fs.rmSync(path.join(projectDir, stale), { force: true }); } catch { /* ignore */ }
    }
    log.info(`[documentary] Job ${job.jobId}: input digest changed — regenerating plan/voiceover, keeping media checkpoint for per-shot validated reuse`);
  }
  writeJsonAtomic(markerPath, { digest: inputDigest, voice, jobId: job.jobId, updatedAt: new Date().toISOString() });

  const voicePath = path.join(projectDir, 'public', 'audio', 'voiceover.mp3');
  let voiceDurationSec = 0;
  if (fs.existsSync(voicePath) && prevMarker?.digest === inputDigest) {
    try { voiceDurationSec = (await ffmpeg.probeVideo(voicePath)).duration || 0; } catch { voiceDurationSec = 0; }
  }
  if (!voiceDurationSec) {
    log.info(`[documentary] Job ${job.jobId}: synthesizing voiceover (${voice})`);
    onProgress(10, `[documentary] Synthesizing voiceover (${voice})`, true);
    voiceDurationSec = await synthesizeVoiceover(narration, voicePath, { voice, signal, pythonBin });
    log.info(`[documentary] Job ${job.jobId}: voiceover ready (${voiceDurationSec.toFixed(2)}s)`);
  } else {
    log.info(`[documentary] Job ${job.jobId}: reusing voiceover checkpoint (${voiceDurationSec.toFixed(2)}s)`);
  }
  if (await normalizeVoiceoverLoudness(voicePath, signal)) {
    log.info(`[documentary] Job ${job.jobId}: voiceover normalized to -16 LUFS (single-owner mix)`);
    try { voiceDurationSec = (await ffmpeg.probeVideo(voicePath)).duration || voiceDurationSec; } catch { /* keep */ }
  }
  writeStageCheckpoint(checkpointPath, inputDigest, { tts: { durationSec: voiceDurationSec, voice } });

  const voiceFrames = Math.max(300, Math.ceil(voiceDurationSec * FPS));
  let totalFrames = voiceFrames;
  const inferRequests = [];
  const planFile = path.join(projectDir, 'shots-plan.json');
  let plan = null;
  if (fs.existsSync(planFile) && prevMarker?.digest === inputDigest) {
    try { plan = JSON.parse(fs.readFileSync(planFile, 'utf8')); } catch { plan = null; }
  }
  if (!plan || !Array.isArray(plan.shots) || !plan.shots.length) {
    log.info(`[documentary] Job ${job.jobId}: requesting shot plan via Muse inference (${totalFrames} frames)`);
    onProgress(20, '[documentary] Planning documentary shots and visual queries via Muse', true);
    const reply = await inferWithMuse({
      operation: 'documentary_shots_plan',
      kind: 'text',
      messages: buildShotsPlanMessages({
        title: job.title || 'Documentary',
        scriptText: narration,
        voiceDurationSec,
        targetDurationMinutes: targetMinutes,
        channel: job.channel || {},
      }),
      responseFormat: SHOTS_PLAN_SCHEMA,
      jobId: job.jobId,
      timeoutMs: Number(process.env.MUSE_DOCUMENTARY_PLAN_TIMEOUT_MS) || 15 * 60 * 1000,
      signal,
      workDir,
      inferFn: options.inferFn,
      validate: (data) => (Array.isArray(data?.shots) && data.shots.length > 0)
        ? true
        : 'Shot plan JSON must contain a non-empty "shots" array.',
    });
    inferRequests.push({ id: reply.id, operation: 'documentary_shots_plan' });
    plan = reply.data;
    writeJsonAtomic(planFile, { ...plan, inferRequests });
    log.info(`[documentary] Job ${job.jobId}: planned ${Array.isArray(plan?.shots) ? plan.shots.length : 0} shots (tag=${plan?.topicTag || 'DOCUMENTARY'})`);
  } else {
    if (Array.isArray(plan.inferRequests)) inferRequests.push(...plan.inferRequests);
    log.info(`[documentary] Job ${job.jobId}: reusing shots-plan.json checkpoint (${plan.shots.length} shots)`);
  }
  writeStageCheckpoint(checkpointPath, inputDigest, { shotsPlan: { count: plan.shots.length, topicTag: plan.topicTag || '' } });

  const normalizedShots = normalizeShots(plan.shots, totalFrames, { title: job.title || 'Documentary', topicTag: plan.topicTag || '', channel: job.channel || {} });

  // Subject-native genre style (Dec 28): resolved once from
  // genre/niche/channel/title/topicTag/script and hard-constrains
  // director blueprint, hero codegen, Visual DNA and layout planning.
  const genreStyle = resolveGenreStyle(job, { topicTag: plan.topicTag || '', scriptText: narration });
  log.info(`[documentary] Job ${job.jobId}: genre style ${genreStyle.id} (${genreStyle.label}) — editing constrained to subject world`);

  // Directed studio (Dec 29, anti-templated replacement): art
  // director invents this film's visual world via Muse inference
  // (genre-constrained), originality gate reserves its structural
  // signature (replan x2 on collision), per-shot treatments authored
  // fresh later. Fixed layouts are emergency fallback only.
  // Kill-switch MUSE_DOCUMENTARY_DIRECTED=0 / MUSE_DOCUMENTARY_DIRECTOR=0.
  const directorState = {
    enabled: directorEdit.directorEnabled() && directedStudio.directedEnabled(),
    budget: 0,
    heroes: [],
    dropped: [],
    blueprintMs: 0,
    codegenMs: 0,
    validationMs: 0,
    error: '',
    concept: null,
    signature: '',
    replans: 0,
    intensityPlan: null,
    restScenes: 0,
  };
  if (directorState.enabled) {
    const blueprintPath = path.join(projectDir, 'directed-blueprint.json');
    directorState.budget = directedStudio.directedBudget(voiceDurationSec, normalizedShots.length);
    // Blueprint identity is title+narration only: voice/captions/
    // target-minutes changes (inputDigest) must not replan art
    // direction or re-reserve originality on resume (Dec 30 CZ078).
    directorState.blueprintKey = directedCheckpoint.blueprintKey({ title: job.title || '', narration });
    let savedBlueprint = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(blueprintPath, 'utf8'));
      if (directedCheckpoint.blueprintReusable(parsed, {
        key: directorState.blueprintKey, inputDigest,
        genreId: genreStyle.id, shotCount: normalizedShots.length,
      })) savedBlueprint = parsed;
    } catch { /* ignore */ }
    // Visual rest (Dec 30): graphics only where earned. Intensity
    // per shot (graphic/light/rest) is code-enforced downstream. A
    // resumed job keeps the intensity plan its blueprint was authored
    // under — recomputing it after a code change would flip hero
    // intensities and invalidate checkpointed components/chunks.
    const savedIntensities = Array.isArray(savedBlueprint?.intensities)
      && savedBlueprint.intensities.length === normalizedShots.length
      ? savedBlueprint.intensities : null;
    directorState.intensityPlan = savedIntensities
      ? {
        intensities: savedIntensities,
        counts: graphicIntensity.countOf(savedIntensities),
        targetGraphicShare: savedBlueprint.targetGraphicShare ?? 0,
        maxConsecutiveGraphic: savedBlueprint.maxConsecutiveGraphic ?? 0,
      }
      : graphicIntensity.planGraphicIntensity(normalizedShots, {
        genreId: genreStyle.id, durationSec: voiceDurationSec, mode: videoMode.mode,
      });
    log.info(`[documentary] Job ${job.jobId}: graphic intensity — ${directorState.intensityPlan.counts.graphic} graphic, ${directorState.intensityPlan.counts.light} light-label, ${directorState.intensityPlan.counts.rest} rest (clean, no graphics) of ${normalizedShots.length} shots, genre target ${Math.round(directorState.intensityPlan.targetGraphicShare * 100)}% graphic, max ${directorState.intensityPlan.maxConsecutiveGraphic} graphic in a row${savedIntensities ? ' (saved plan reused on resume)' : ''}`);
    if (savedBlueprint) {
      directorState.concept = savedBlueprint.concept;
      if (Number(savedBlueprint.budget) > 0) directorState.budget = Number(savedBlueprint.budget);
      directorState.heroes = graphicIntensity.enforceIntensity(savedBlueprint.concept.shots || [], directorState.intensityPlan)
        .map((h) => ({ ...h, planShotIndex: h.shotIndex }));
      directorState.signature = savedBlueprint.signature || '';
      // Upgrade legacy checkpoints in place so the next resume keys
      // on blueprintKey + saved intensities. No replan, no originality
      // re-reservation: the stored signature stands.
      if (!savedBlueprint.blueprintKey || !savedIntensities || !savedBlueprint.conceptHash) {
        try {
          writeJsonAtomic(blueprintPath, {
            ...savedBlueprint,
            jobId: job.jobId,
            blueprintKey: directorState.blueprintKey,
            conceptHash: directedCheckpoint.conceptHash(savedBlueprint.concept),
            intensities: directorState.intensityPlan.intensities,
            targetGraphicShare: directorState.intensityPlan.targetGraphicShare,
            maxConsecutiveGraphic: directorState.intensityPlan.maxConsecutiveGraphic,
          });
        } catch { /* checkpoint upgrade is best-effort */ }
      }
      log.info(`[documentary] Job ${job.jobId}: reusing directed blueprint checkpoint ("${directorState.concept.conceptName}", ${directorState.heroes.length} directed shot(s)) — no replan, originality reservation stands`);
    } else {
      const blueprintStart = Date.now();
      try {
        onProgress(22, '[documentary] Art direction: inventing this film visual world via Muse', true);
        const channelName = job.channel?.name || plan.topicTag || '';
        const historyDir = process.env.MUSE_DIRECTOR_HISTORY_DIR
          || path.join(os.homedir(), 'workspace', 'vidnets-runtime', 'director-history');
        const intensityIndices = directorState.intensityPlan.intensities
          .map((v, i) => (v === 'rest' ? -1 : i)).filter((i) => i >= 0);
        const graphicFirst = [...intensityIndices].sort((a, b) =>
          (directorState.intensityPlan.intensities[a] === 'graphic' ? 0 : 1)
          - (directorState.intensityPlan.intensities[b] === 'graphic' ? 0 : 1) || a - b);
        const directedIndices = graphicFirst.slice(0, directorState.budget).sort((a, b) => a - b);
        const planned = await directedStudio.planDirectedFilm({
          infer: async ({ operation, messages, json, timeoutMs }) => {
            const reply = await inferWithMuse({
              operation, kind: 'text', messages,
              responseFormat: json, jobId: job.jobId, timeoutMs,
              signal, workDir, inferFn: options.inferFn, maxAttempts: 2,
            });
            inferRequests.push({ id: reply.id, operation });
            return reply;
          },
          title: job.title || 'Documentary',
          channelName,
          scriptText: narration,
          shots: normalizedShots,
          directedIndices,
          genreStyle,
          fonts: DISPLAY_FONTS,
          historyPath: path.join(historyDir, 'edit-history.json'),
          jobId: job.jobId,
          timeoutMs: Number(process.env.MUSE_DOCUMENTARY_DIRECTOR_TIMEOUT_MS) || 4 * 60 * 1000,
          intensityPlan: directorState.intensityPlan,
        });
        directorState.concept = planned.concept;
        directorState.heroes = planned.concept.shots.map((h) => ({
          ...h,
          planShotIndex: h.shotIndex,
          conceptName: planned.concept.conceptName,
          motionPersonality: planned.concept.motionPersonality,
          transitionLanguage: planned.concept.transitionLanguage,
          surfaceMode: planned.concept.surfaceMode,
        }));
        directorState.signature = planned.signature;
        directorState.replans = planned.replans;
        directorState.error = planned.error || '';
        writeJsonAtomic(blueprintPath, {
          jobId: job.jobId,
          blueprintKey: directorState.blueprintKey,
          conceptHash: directedCheckpoint.conceptHash(planned.concept),
          digest: inputDigest, genreId: genreStyle.id, budget: directorState.budget,
          intensities: directorState.intensityPlan.intensities,
          targetGraphicShare: directorState.intensityPlan.targetGraphicShare,
          maxConsecutiveGraphic: directorState.intensityPlan.maxConsecutiveGraphic,
          concept: planned.concept, signature: planned.signature,
          replans: planned.replans, error: planned.error || '',
          createdAt: new Date().toISOString(),
        });
        log.info(`[documentary] Job ${job.jobId}: directed concept "${planned.concept.conceptName}" (${planned.concept.surfaceMode}, ${directorState.heroes.length} directed shot(s), replans ${planned.replans}${planned.concept.fallback ? ', FALLBACK concept disclosed' : ''})`);
      } catch (error) {
        directorState.error = String(error?.message || error).slice(0, 300);
        directorState.heroes = [];
        log.warn(`[documentary] Job ${job.jobId}: directed planning failed (${directorState.error}); continuing disclosed fallback`);
      }
      directorState.blueprintMs = Date.now() - blueprintStart;
    }
  }
  let savedMediaCheckpoint = null;
  try {
    const parsedMedia = JSON.parse(fs.readFileSync(mediaCheckpointPath, 'utf8'));
    // Dec 11 deep fix: digest equality is no longer required to
    // load the media checkpoint (see the digest-change note above).
    // Per-shot validation + the recorded-niche guard in the media
    // stage decide what is actually reused.
    if (parsedMedia?.shots && typeof parsedMedia.shots === 'object') {
      savedMediaCheckpoint = parsedMedia;
      if (parsedMedia.digest !== inputDigest) {
        log.info(`[documentary] Job ${job.jobId}: media checkpoint digest differs from current inputs — reusing per-shot validated media only`);
      }
    }
  } catch { /* ignore */ }
  const mediaCheckpoints = savedMediaCheckpoint?.shots ? { ...savedMediaCheckpoint.shots } : {};
  const savedCheckpointMeta = savedMediaCheckpoint
    ? { digest: savedMediaCheckpoint.digest || '', niche: 'niche' in savedMediaCheckpoint ? savedMediaCheckpoint.niche : undefined, shotCount: savedMediaCheckpoint.shotCount || 0 }
    : null;

  // Smart query engine (Dec 31 Phase 2, plan §3): Muse inference
  // writes title-style queries per scene by subject nature
  // ("Ben Shapiro university speech", "Karachi streets",
  // "1965 war raw footage") before research/ladder consume them.
  // Batched <=24, max 2 concurrent, 75s/batch, 180s total (60s
  // shorts), maxAttempts 1, checkpointed to media-queries.json,
  // fail-open to Phase 1 deterministic queries on any failure.
  // Kill-switch MUSE_DOCUMENTARY_SMART_QUERIES=0. Attempted zones
  // were already decided in normalizeShots — the engine never
  // changes kinds/quotas.
  try {
    onProgress(23, '[documentary] Writing smart media queries per scene via Muse', true);
    const smart = await mediaQueryEngine.runSmartQueryEngine({
      shots: normalizedShots,
      title: job.title || 'Documentary',
      genreId: genreStyle.id,
      genreLabel: genreStyle.label,
      topicTag: plan.topicTag || '',
      scriptText: narration,
      workDir,
      jobId: job.jobId,
      signal,
      mode: videoMode.mode,
      logFn: (line) => log.info(`[documentary] ${line}`),
      inferFn: (opts) => inferWithMuse({
        operation: opts.operation,
        kind: 'text',
        messages: opts.messages,
        responseFormat: opts.responseFormat,
        instructions: opts.instructions,
        jobId: job.jobId,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        workDir,
        inferFn: options.inferFn,
        maxAttempts: 1,
        validate: opts.validate,
      }),
    });
    if (smart.stats.skipped) {
      log.info(`[documentary] Smart query engine skipped: ${smart.stats.skipped}`);
    } else {
      log.info(`[documentary] Smart queries: ${smart.stats.llm} llm, ${smart.stats.cache} cache, ${smart.stats.checkpoint} checkpoint, ${smart.stats.fallback} fallback of ${normalizedShots.length} scene(s) in ${smart.stats.wallMs}ms`);
    }
  } catch (error) {
    // Engine is fail-open by design; this guard is belt-and-braces
    // so a query-stage bug can never fail or park the job.
    log.warn(`[documentary] Smart query engine failed (${String(error?.message || error).slice(0, 200)}); continuing with deterministic queries — job not failed`);
  }

  // Media research (Dec 28): real YouTube URLs via agent web
  // search, checkpointed to media-plan.json. Fail-open — any
  // failure logs and production continues Commons/stills.
  try {
    onProgress(24, '[documentary] Researching real clip URLs for video shots', true);
    const research = await researchMediaPlan({
      job, shots: normalizedShots, workDir, signal,
      inferFn: options.inferFn, onProgress,
    });
    if (research.skipped) log.info(`[documentary] Media research skipped: ${research.skipped}`);
  } catch (error) {
    log.warn(`[documentary] Media research failed (${String(error?.message || error).slice(0, 200)}); continuing with Commons/stills — job not failed`);
  }

  const mediaStartMs = Date.now();
  const media = await resolveDocumentaryMedia({
    shots: normalizedShots,
    projectDir,
    workDir,
    job,
    topicTag: plan.topicTag || 'DOCUMENTARY',
    signal,
    pythonBin,
    renderWidth,
    renderHeight,
    onProgress,
    mediaCheckpoints,
    savedCheckpointMeta,
    genreId: genreStyle.id,
    mediaCheckpointPath,
    inputDigest,
    overrides: options.mediaOverrides || {},
  });
  // Soundbite timeline: landed speech clips extend the film and
  // pause the narration; failed ones collapse with no silent gap.
  const finalized = finalizeSoundbiteTimeline(media.resolvedShots, voiceFrames);
  const resolvedShots = finalized.shots;
  const soundbites = finalized.soundbites;
  totalFrames = finalized.totalFrames;
  if (soundbites.length) {
    log.info(`[documentary] Job ${job.jobId}: ${soundbites.length} soundbite(s) landed (${soundbites.map((b) => `${b.speaker || 'speaker'} ${b.durationSec.toFixed(1)}s @${b.timelineAtSec.toFixed(1)}s`).join(', ')}) — narration pauses, timeline ${totalFrames} frames`);
  }
  const videoShotCount = resolvedShots.filter((s) => s.assetType === 'video').length;
  const imageShotCount = resolvedShots.filter((s) => s.assetType === 'image').length;
  const graphicShotCount = media.graphicShotCount;
  const mediaSources = media.mediaSources;
  const mediaReport = media.mediaReport || [];
  const mediaMisses = media.mediaMisses || [];
  log.info(`[documentary] Job ${job.jobId}: media stage finished in ${Math.round((Date.now() - mediaStartMs) / 1000)}s (${videoShotCount} video, ${imageShotCount} image, ${graphicShotCount} graphic)`);
  writeStageCheckpoint(checkpointPath, inputDigest, { mediaReady: { totalShots: resolvedShots.length, videoShotCount, imageShotCount, graphicShotCount } });

  const templateConfig = loadTemplateConfig(template.dir);
  let visualDNA = resolveVisualDNA({
    templateId: template.id,
    templateConfig,
    job,
    topicTag: plan.topicTag || job.channel?.name || 'DOCUMENTARY',
    headerText: plan.headerText || job.title || '',
    stylePreset: plan.stylePreset || job.documentaryOptions?.stylePreset || '',
    creativeDirection: plan.creativeDirection || null,
    genreStyle,
  });
  if (directorState.concept) {
    const c = directorState.concept;
    visualDNA = {
      ...visualDNA,
      themeId: `directed_${c.conceptName.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
      palette: c.palette,
      fonts: {
        display: c.typography.display.display,
        body: c.typography.body.body || c.typography.display.body,
        mono: c.typography.mono.mono || c.typography.display.mono,
      },
      fontId: c.typography.display.id,
      surfaceMode: c.surfaceMode,
      conceptName: c.conceptName,
      graphicSystem: c.graphicSystem || null,
    };
    log.info(`[documentary] Job ${job.jobId}: visual world from directed concept (theme=${visualDNA.themeId}, surface=${c.surfaceMode}) — random grammar pools not primary`);
  }
  const editorialShots = planEditorialShots(resolvedShots, visualDNA);
  // Visual rest enforcement: planned rest scenes are clean media
  // holds with no overlay graphics, whatever layout planning chose.
  if (directorState.intensityPlan) {
    for (const shot of editorialShots) {
      if (directorState.intensityPlan.intensities[shot.index] === 'rest' && !shot.soundbite) {
        shot.layout = 'media_hold';
        shot.graphicIntensity = 'rest';
      }
    }
  }
  // Director heroes were planned against normalizedShots indices;
  // collapsed soundbites can shift the timeline, so remap by the
  // shot's original index before codegen.
  if (directorState.heroes.length) {
    const c = directorState.concept || {};
    directorState.heroes = directorState.heroes
      .map((hero, i, arr) => ({
        ...hero,
        // planShotIndex is the checkpoint identity (blueprint index);
        // shotIndex becomes the editorial index after soundbite remap.
        planShotIndex: Number.isFinite(Number(hero.planShotIndex)) ? Number(hero.planShotIndex) : hero.shotIndex,
        shotIndex: editorialShots.findIndex((s) => s.index === hero.shotIndex),
        conceptName: c.conceptName || '',
        motionPersonality: c.motionPersonality || '',
        transitionLanguage: c.transitionLanguage || '',
        surfaceMode: c.surfaceMode || '',
        graphicSystem: c.graphicSystem || null,
        neighbourGrammar: arr[i - 1]?.visualGrammar || arr[i + 1]?.visualGrammar || '',
      }))
      .filter((hero) => hero.shotIndex >= 0);
  }
  const finalAudioPath = soundbites.length
    ? await buildSoundbiteAudioTrack({ voicePath, voiceDurationSec, soundbites, projectDir, signal })
    : null;
  const renderAudioPath = finalAudioPath || voicePath;

  // Pre-grade (Dec 2, render-speed step 3): bake the video's grade into
  // the Remotion stills once, now, so the Composition renders them with
  // no per-frame CSS filter (~40% of Remotion's per-frame cost). The
  // ffmpeg path is untouched — it reads shot.assetPath (the original)
  // and grades in its own filtergraph. Best-effort: any failure here
  // leaves the shots ungraded and the Composition keeps the old
  // per-frame filter. Kill-switch: MUSE_PREGRAD=0.
  if (process.env.MUSE_PREGRAD !== '0' && visualDNA.grade) {
    try {
      const pregrade = require('../lib/pregrade');
      const pregradeFfmpegBin = await ffmpeg.resolveBinary('ffmpeg');
      const pregradeSummary = await pregrade.pregradeShotAssets(editorialShots, {
        projectDir,
        grade: visualDNA.grade,
        ffmpegBin: pregradeFfmpegBin,
      });
      log.info(`[documentary] Job ${job.jobId}: pre-grade finished — ${pregradeSummary.graded} still(s) graded (${pregradeSummary.cached} cached), ${pregradeSummary.skipped} skipped (kept CSS filter)`);
      for (const r of pregradeSummary.results) {
        if (!r.gradedAssetPath && r.reason !== 'video asset') {
          log.warn(`[documentary] Job ${job.jobId}: pre-grade skipped ${r.assetPath || '(no asset)'} (${r.reason}); Remotion keeps the CSS filter for this shot`);
        }
      }
    } catch (error) {
      log.warn(`[documentary] Job ${job.jobId}: pre-grade failed (${error.message}); Remotion keeps the per-frame CSS filter`);
    }
  }

  // Director hero components: parallel codegen + cheap-first
  // validation. Validated heroes replace their shot's fixed layout;
  // failures fall back per-shot, disclosed. Never throws.
  let directorScenes = null;
  if (directorState.enabled && directorState.heroes.length) {
    try {
      onProgress(62, `[documentary] Director edit: generating ${directorState.heroes.length} bespoke hero scene(s)`, true);
      await ensureNodeModules(template.dir, projectDir, signal);
      directedStudio.installPrimitives(projectDir);
      const componentsPath = path.join(projectDir, 'director-components.json');
      // Checkpoint identity is per-hero plan+shot+component hashes
      // (lib/directedCheckpoint.js), NOT the volatile input digest:
      // a voice/captions change must not re-author every hero. Once a
      // composition or render chunks exist for this job the hero set
      // is FROZEN — validated and fallback heroes alike are reused
      // identically with zero codegen, so hybrid section boundaries
      // and finished chunks cannot move (Dec 30 CZ078: fallback
      // heroes regenerated on every resume, flipped layouts, and
      // index-keyed chunk pruning dropped 18 finished chunks).
      let cached = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(componentsPath, 'utf8'));
        if (Array.isArray(parsed?.heroes)) cached = parsed;
      } catch { /* ignore */ }
      let renderChunksExist = false;
      try {
        const rc = JSON.parse(fs.readFileSync(path.join(projectDir, 'render-checkpoint.json'), 'utf8'));
        renderChunksExist = Boolean(rc?.completed && Object.keys(rc.completed).length);
      } catch { /* ignore */ }
      const heroesFrozen = Boolean(cached?.frozen)
        || renderChunksExist
        || Boolean(cached && fs.existsSync(path.join(projectDir, 'src', 'Composition.tsx')));
      directorState.heroesFrozen = heroesFrozen;
      const reusePlan = directedCheckpoint.planHeroReuse({
        heroes: directorState.heroes,
        cachedHeroes: cached?.heroes || [],
        concept: directorState.concept,
        shots: editorialShots,
        width: renderWidth,
        height: renderHeight,
        frozen: heroesFrozen,
      });
      const heroResults = [...reusePlan.reuse];
      // Reused validated code is rewritten from the checkpoint: the
      // TSX file on disk is a build artifact, not the checkpoint.
      for (const hero of heroResults) {
        if (hero.status === 'validated' && hero.code) {
          const dir = path.join(projectDir, 'src', 'director');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, directorEdit.heroComponentFileName(hero)), hero.code, 'utf8');
        }
      }
      // Incremental checkpoint: every authored/validated/fallback hero
      // is persisted as it lands, not only at stage end, so a crash
      // mid-codegen or mid-validation loses nothing already authored.
      // Seed from cached entries so a crash during resume codegen
      // cannot persist a checkpoint missing not-yet-regenerated heroes.
      const checkpointEntries = new Map(
        (cached?.heroes || []).map((h) => [Number(h.planShotIndex), h])
      );
      const recordCheckpoint = (hero) => {
        checkpointEntries.set(
          Number.isFinite(Number(hero.planShotIndex)) ? Number(hero.planShotIndex) : Number(hero.shotIndex),
          directedCheckpoint.heroCheckpointEntry(hero, {
            concept: directorState.concept,
            shot: editorialShots[hero.shotIndex],
            width: renderWidth,
            height: renderHeight,
          })
        );
        writeJsonAtomic(componentsPath, {
          jobId: job.jobId,
          blueprintKey: directorState.blueprintKey || '',
          conceptHash: directedCheckpoint.conceptHash(directorState.concept),
          digest: inputDigest,
          frozen: heroesFrozen,
          heroes: [...checkpointEntries.values()].sort((a, b) => a.planShotIndex - b.planShotIndex),
          updatedAt: new Date().toISOString(),
        });
      };
      for (const hero of heroResults) recordCheckpoint(hero);
      log.info(`[documentary] Job ${job.jobId}: director checkpoint — ${reusePlan.reuse.length} hero(es) reused identical (${heroResults.filter((h) => h.status === 'validated').length} validated, ${heroResults.filter((h) => h.status === 'fallback').length} frozen fallback), ${reusePlan.validateOnly.length} re-validate only (zero codegen), ${reusePlan.generate.length} to author${heroesFrozen ? ' [hero set FROZEN: composition/render exists]' : ''}`);
      for (const d of reusePlan.decisions || []) {
        if (d.action === 'generate') log.info(`[documentary] Job ${job.jobId}: director hero planShot ${d.planShotIndex} generate — ${d.why}`);
      }
      const toValidate = [...reusePlan.validateOnly];
      if (reusePlan.generate.length) {
        const generated = await directorEdit.generateHeroComponents({
          heroes: reusePlan.generate,
          shots: editorialShots,
          visualDNA,
          width: renderWidth,
          height: renderHeight,
          fps: FPS,
          projectDir,
          concurrency: Math.max(1, Math.min(6, Number(process.env.MUSE_DOCUMENTARY_DIRECTOR_CONCURRENCY) || 3)),
          timeoutMs: Number(process.env.MUSE_DOCUMENTARY_DIRECTOR_COMPONENT_TIMEOUT_MS) || 3 * 60 * 1000,
          scriptText: narration,
          onResult: recordCheckpoint,
          compileCheck: async (code) => {
            const r = await directedStudio.compileDirectedShot({ code, projectDir });
            return r.ok ? { ok: true } : { ok: false, error: (r.problems || []).join('; ') };
          },
          infer: ({ operation, messages, json, timeoutMs }) => inferWithMuse({
            operation,
            kind: 'text',
            messages,
            jobId: job.jobId,
            timeoutMs,
            signal,
            workDir,
            inferFn: options.inferFn,
            json,
          }),
        });
        directorState.codegenMs = generated.ms;
        toValidate.push(...generated.heroes);
      }
      if (toValidate.length) {
        const validated = await directorEdit.validateHeroComponents({
          heroes: toValidate,
          shots: editorialShots,
          visualDNA,
          width: renderWidth,
          height: renderHeight,
          fps: FPS,
          projectDir,
          browserExec: browserExecutablePath(),
          stillDir: path.join(projectDir, 'director-stills'),
          onResult: recordCheckpoint,
        });
        directorState.validationMs = validated.ms;
        heroResults.push(...validated.heroes);
      }
      heroResults.sort((a, b) => a.shotIndex - b.shotIndex);
      directorState.heroes = heroResults;
      for (const hero of heroResults) recordCheckpoint(hero);
      const validatedHeroes = heroResults.filter((h) => h.status === 'validated');
      if (validatedHeroes.length) {
        directorScenes = {};
        for (const hero of validatedHeroes) {
          const shot = editorialShots[hero.shotIndex];
          if (!shot) continue;
          shot.layout = 'director_hero';
          shot.animated = true;
          // Chunk content identity: a section containing this shot is
          // reusable only while this exact component renders it.
          shot.directorComponentHash = hero.hash || directedCheckpoint.componentHash(hero.code);
          directorScenes[hero.shotIndex] = directorEdit.directorPropsFor(hero, shot, visualDNA, renderWidth, renderHeight);
        }
        // Anti-repeat: record used ideas only after validation success.
        try {
          const blueprint = JSON.parse(fs.readFileSync(path.join(projectDir, 'director-blueprint.json'), 'utf8'));
          if (blueprint?.historyPath) {
            directorEdit.appendDirectorHistory(blueprint.historyPath, validatedHeroes.map((h) => h.visualIdea));
          }
        } catch { /* history is best-effort */ }
      }
      log.info(`[documentary] Job ${job.jobId}: director edit — ${validatedHeroes.length}/${heroResults.length} hero scene(s) validated, ${heroResults.length - validatedHeroes.length} fallback (codegen ${Math.round(directorState.codegenMs / 1000)}s, validation ${Math.round(directorState.validationMs / 1000)}s)`);
      // Anti-templated primary path: shots without a validated
      // directed component render as clean media holds, not fixed
      // layout cards. Per-shot authoring failures keep their layout
      // as disclosed emergency fallback (counted in manifest).
      const directedOk = new Set(validatedHeroes.map((h) => h.shotIndex));
      const directedFailed = new Set(heroResults.filter((h) => h.status !== 'validated').map((h) => h.shotIndex));
      let cleanHolds = 0;
      let restScenes = 0;
      editorialShots.forEach((shot, idx) => {
        if (!directedOk.has(idx) && !directedFailed.has(idx) && !shot.soundbite) {
          shot.layout = 'media_hold';
          cleanHolds += 1;
          // Intentional visual rest (planned), not a fallback.
          if (directorState.intensityPlan?.intensities?.[shot.index] === 'rest') restScenes += 1;
        }
      });
      directorState.cleanHolds = cleanHolds;
      directorState.restScenes = restScenes;
      const lightCount = validatedHeroes.filter((h) => h.intensity === 'light').length;
      log.info(`[documentary] Job ${job.jobId}: directed primary path — ${validatedHeroes.length - lightCount} graphic, ${lightCount} light-label, ${restScenes} rest scenes (clean, no graphics), ${cleanHolds - restScenes} other clean holds, ${directedFailed.size} disclosed layout fallback(s)`);

      // SFX: sparse genre-texture cues at validated directed shots,
      // single-owner mix into narration, -16 LUFS. Never over soundbites.
      try {
        const { planSfxCues } = require('../lib/sfxCatalog');
        const cues = planSfxCues({
          genreId: genreStyle.id,
          shots: validatedHeroes.map((h) => ({
            shotIndex: h.shotIndex,
            role: h.role || 'evidence',
            startSec: (editorialShots[h.shotIndex]?.from || 0) / FPS,
          })),
        });
        const mixed = await applySfxMix(renderAudioPath, cues, signal);
        if (mixed) log.info(`[documentary] Job ${job.jobId}: sfx mix — ${mixed} canonical cue(s) (${cues.map((c) => c.sfxId).join(', ')}) at <=0.18 volume into -16 LUFS narration`);
        directorState.sfxCues = cues.map((c) => ({ sfxId: c.sfxId, atSec: c.atSec, volume: c.volume }));
      } catch (error) {
        log.warn(`[documentary] Job ${job.jobId}: sfx planning failed (${String(error?.message || error).slice(0, 140)}); narration-only`);
      }
      for (const hero of heroResults.filter((h) => h.status !== 'validated')) {
        log.warn(`[documentary] Job ${job.jobId}: director hero shot ${hero.shotIndex} fell back to fixed layout (${hero.reason || 'unknown'})`);
      }
    } catch (error) {
      directorState.error = String(error?.message || error).slice(0, 300);
      directorScenes = null;
      log.warn(`[documentary] Job ${job.jobId}: director stage failed (${directorState.error}); continuing with fixed-layout edit`);
    }
  }

  log.info(`[documentary] Job ${job.jobId}: building Remotion project (${videoShotCount} video, ${imageShotCount} image, ${graphicShotCount} graphic shots, theme=${visualDNA.themeId}, opener=${visualDNA.openerGrammar})`);
  onProgress(64, `[documentary] Writing bespoke Remotion composition (theme=${visualDNA.themeId}, opener=${visualDNA.openerGrammar})`, true);
  // Nov 29 VE017 regression: the composition was regenerated from current
  // editor code on every resume, so a VM reboot that loaded a new editor
  // changed the composition digest and wiped the in-progress render. A job's
  // composition is fixed when its render first starts: on resume, reuse the
  // saved Composition.tsx (and its digest) when the saved inputs still
  // reproduce it. Only a genuinely changed input regenerates it.
  const compositionPath = path.join(projectDir, 'src', 'Composition.tsx');
  const rootPath = path.join(projectDir, 'src', 'RemotionRoot.tsx');
  const shotAssets = editorialShots.map((s) => ({ assetPath: s.assetPath, gradedAssetPath: s.gradedAssetPath || null, from: s.from, dur: s.dur }));
  const composeDigest = (tsx, root) => crypto.createHash('sha256').update(JSON.stringify({
    compositionTsx: tsx,
    rootTsx: root,
    voiceDurationSec,
    shotAssets,
  })).digest('hex');
  const rootTsx = generateRemotionRootTsx(totalFrames, { width: renderWidth, height: renderHeight });
  const savedStage = readStageCheckpoint(checkpointPath, inputDigest);
  const savedComposition = savedStage?.stages?.compositionWritten;
  // The exact director components this composition imports. A changed
  // hero set (only possible before the freeze, or a validate-only hero
  // failing under a legacy composition) regenerates the composition;
  // chunk pruning then drops only sections whose content changed.
  // Legacy checkpoints without the field reuse as before — the hero
  // set is frozen from here on either way.
  const directorHeroHashes = (directorState.heroes || [])
    .filter((h) => h.status === 'validated')
    .map((h) => `${h.planShotIndex ?? h.shotIndex}:${h.hash || directedCheckpoint.componentHash(h.code)}`)
    .sort();
  let compositionTsx;
  let compositionDigest;
  if (savedComposition?.compositionDigest
    && savedComposition.width === renderWidth
    && savedComposition.height === renderHeight
    && savedComposition.totalFrames === totalFrames
    && (!Array.isArray(savedComposition.directorHeroHashes)
      || JSON.stringify(savedComposition.directorHeroHashes) === JSON.stringify(directorHeroHashes))
    && fs.existsSync(compositionPath) && fs.existsSync(rootPath)) {
    const savedTsx = fs.readFileSync(compositionPath, 'utf8');
    if (composeDigest(savedTsx, rootTsx) === savedComposition.compositionDigest) {
      compositionTsx = savedTsx;
      compositionDigest = savedComposition.compositionDigest;
      log.info(`[documentary] Job ${job.jobId}: reusing saved composition (digest ${compositionDigest.slice(0, 12)}…) — editor code changes do not re-render a job in flight`);
    }
  }
  if (compositionDigest === undefined) {
    compositionTsx = generateCompositionTsx({
      topicTag: plan.topicTag || job.channel?.name || 'DOCUMENTARY',
      headerText: plan.headerText || job.title || '',
      shots: editorialShots,
      captionsEnabled,
      visualDNA,
      templateId: template.id,
      templateConfig,
      job,
      preserveExplicitLayouts: true,
      directorScenes,
      fontFaceRules: directorState.concept ? directedStudio.installFontRules(projectDir, directorState.concept) : [],
      fontFaceCss: '',
    });
    fs.writeFileSync(compositionPath, compositionTsx, 'utf8');
    fs.writeFileSync(rootPath, rootTsx, 'utf8');
    compositionDigest = composeDigest(compositionTsx, rootTsx);
    writeStageCheckpoint(checkpointPath, inputDigest, {
      compositionWritten: { width: renderWidth, height: renderHeight, totalFrames, themeId: visualDNA.themeId, compositionDigest, directorHeroHashes },
    });
  }
  // Freeze point: a composition now exists for this exact hero set.
  // From here every resume reuses validated AND fallback heroes
  // identically (zero codegen) so finished chunks stay valid.
  try {
    const componentsPath = path.join(projectDir, 'director-components.json');
    const parsed = JSON.parse(fs.readFileSync(componentsPath, 'utf8'));
    if (Array.isArray(parsed?.heroes) && !parsed.frozen) {
      writeJsonAtomic(componentsPath, { ...parsed, frozen: true, updatedAt: new Date().toISOString() });
    }
  } catch { /* no directed heroes / checkpoint is best-effort */ }

  await ensureNodeModules(template.dir, projectDir, signal);

  const hybridForRender = renderWidth === WIDTH && renderHeight === HEIGHT
    ? {
        editorialShots,
        topicTag: plan.topicTag || job.channel?.name || 'DOCUMENTARY',
        captionsEnabled,
        width: renderWidth,
        height: renderHeight,
        pythonBin,
        // The ffmpeg path must grade with the video's own MEDIA_GRADE
        // (visualDNA.grade); without it every video got crisp_natural's
        // eq regardless of theme.
        grade: visualDNA.grade || '',
      }
    : null;
  log.info(`[documentary] Job ${job.jobId}: starting ${hybridForRender ? 'hybrid ffmpeg/Remotion' : 'Remotion'} render (${renderWidth}x${renderHeight}@${FPS}fps, ${totalFrames} frames, no wall-clock timeout)`);
  onProgress(70, `[documentary] Rendering ${renderWidth}x${renderHeight} master${hybridForRender ? ' (ffmpeg idle clips + slow-zoom stills, Remotion animated clips & motion graphics)' : ' with Remotion'}`, true);
  // Render memory gate (Dec 1): v4 attempt 6 started its render with
  // only ~742-970 MB available, below the 1500 MB rule the VE017
  // re-render driver enforces — a render that starts starved risks
  // an OOM kill mid-render and a corrupt master. Refuse loudly
  // instead: media/voiceover/plan checkpoints are already written,
  // so a retry resumes at the render phase. Same threshold, same
  // rule, in the adapter so every direct driver gets it (run.js
  // needs no change).
  // Dec 1 grand operation: the gate WAITS instead of throwing on a
  // transient dip — the Dec 1 proof run never rose above 1374 MB
  // available, so an instant throw would have killed the job before
  // the render. The janitor sheds safe junk first (stale /tmp
  // scratch only, never work files), then the gate re-checks every
  // 30s for up to 15 min and logs what it waits on. Never starts a
  // render below safe memory; throws only if the window never comes.
  const renderBudgets = mediaBudgets();
  const readAvailMb = () => memoryJanitor.availableMemoryMb();
  let freeMb = readAvailMb();
  if (freeMb < renderBudgets.renderMinFreeMb) {
    const tryReclaim = () => {
      try {
        const janitorReport = memoryJanitor.runMemoryJanitor({ minFreeMb: renderBudgets.renderMinFreeMb, activeJobIds: [job.jobId] });
        log.info(`[documentary] Job ${job.jobId}: memory janitor ran before render — freed ${janitorReport.freedMb} MB, removed ${janitorReport.deleted.length} stale tmp entries`);
      } catch { /* janitor is best-effort */ }
    };
    tryReclaim();
    freeMb = await waitForMemoryWindow({
      freeMbFn: readAvailMb,
      reclaimFn: tryReclaim,
      thresholdMb: renderBudgets.renderMinFreeMb,
      waitMs: renderBudgets.renderMemWaitMs,
      pollMs: renderBudgets.renderMemWaitPollMs,
      signal,
      jobId: job.jobId,
    });
  }
  log.info(`[documentary] Job ${job.jobId}: render memory check — ${freeMb} MB available (threshold ${renderBudgets.renderMinFreeMb} MB)`);
  const rawVideo = path.join(workDir, 'video.mp4');
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const browserExec = browserExecutablePath();

  const renderSummary = await renderDocumentaryWithCheckpoints({
    jobId: job.jobId,
    projectDir,
    rawVideo,
    voicePath: renderAudioPath,
    totalFrames,
    compositionDigest,
    npxBin,
    browserExec,
    onProgress,
    signal,
    options: hybridForRender ? { ...options, hybrid: hybridForRender } : options,
  });

  if (!fs.existsSync(rawVideo)) {
    throw new Error('Remotion documentary render finished without producing video.mp4');
  }

  const manifestPath = stampDocumentaryManifest(rawVideo, {
    jobId: job.jobId,
    genreId: genreStyle.id,
    themeId: visualDNA.themeId,
    fontId: visualDNA.fontId,
    styleGrammar: visualDNA.styleGrammar,
    openerGrammar: visualDNA.openerGrammar,
    topicTag: plan.topicTag || '',
    headerText: plan.headerText || '',
    voice,
    durationSeconds: totalFrames / FPS,
    shotCount: editorialShots.length,
    videoShotCount,
    imageShotCount,
    mediaSources,
    mediaReport,
    mediaMisses,
    soundbites,
    inferRequests,
    mode: videoMode.mode,
    orientation: videoMode.orientation,
    aspect,
    width: renderWidth,
    height: renderHeight,
    director: directorState.enabled ? {
      engine: 'directed',
      concept_name: directorState.concept?.conceptName || '',
      surface_mode: directorState.concept?.surfaceMode || '',
      palette: directorState.concept?.palette || null,
      typography: directorState.concept ? {
        display: directorState.concept.typography.display.id,
        body: directorState.concept.typography.body.id,
        mono: directorState.concept.typography.mono.id,
      } : null,
      motion_personality: directorState.concept?.motionPersonality || '',
      transition_language: directorState.concept?.transitionLanguage || '',
      graphic_system: directorState.concept?.graphicSystem || null,
      sfx_cues: directorState.sfxCues || [],
      originality_signature: directorState.signature || '',
      replans: directorState.replans || 0,
      clean_media_holds: directorState.cleanHolds || 0,
      graphic_intensity: directorState.intensityPlan ? {
        counts: directorState.intensityPlan.counts,
        target_graphic_share: directorState.intensityPlan.targetGraphicShare,
        max_consecutive_graphic: directorState.intensityPlan.maxConsecutiveGraphic,
        intensities: directorState.intensityPlan.intensities,
        rest_scenes_rendered: directorState.restScenes || 0,
      } : null,
      budget: directorState.budget,
      blueprint_ms: directorState.blueprintMs,
      codegen_ms: directorState.codegenMs,
      validation_ms: directorState.validationMs,
      error: directorState.error || '',
      dropped: directorState.dropped,
      heroes: directorState.heroes.map((h) => ({
        shot_index: h.shotIndex,
        intent: h.intent,
        role: h.role || '',
        visual_grammar: h.visualGrammar || '',
        focal_zone: h.focalZone || '',
        intensity: h.intensity || 'graphic',
        visual_idea: h.visualIdea,
        status: h.status || 'planned',
        reason: h.reason || '',
        attempts: h.attempts || 0,
        hash: h.hash || '',
        plan_hash: h.planHash || '',
        cached: Boolean(h.cached),
      })),
      heroes_frozen: Boolean(directorState.heroesFrozen),
      blueprint_key: directorState.blueprintKey || '',
    } : null,
  });
  recordDesignSignature(visualDNA);

  return {
    videoPath: rawVideo,
    thumbnailPath: '',
    meta: {
      engine: ENGINES.DOCUMENTARY,
      videoStyle: resolved.style,
      mode: videoMode.mode,
      orientation: videoMode.orientation,
      aspect,
      width: renderWidth,
      height: renderHeight,
      skill: 'one_minute_documentary',
      voice,
      durationSeconds: totalFrames / FPS,
      soundbiteCount: soundbites.length,
      shotCount: editorialShots.length,
      videoShotCount,
      imageShotCount,
      graphicShotCount,
      templateId: template.id,
      themeId: visualDNA.themeId,
      renderSummary,
      documentaryManifestPath: manifestPath,
      inferRequests,
    },
  };
}

module.exports = {
  FPS,
  WIDTH,
  HEIGHT,
  SHOTS_PLAN_SCHEMA,
  documentaryRoot,
  documentaryRuntimeStatus,
  ytDlpRuntimeStatus,
  envFlag,
  withPdfDeadline,
  parseVttCues,
  chooseClipStartSec,
  rankYoutubeCandidates,
  probeClipFrameSignals,
  clipFrameGateAccepts,
  clipRelevanceStatus,
  searchStockVideosPdf,
  fetchStockVideoPdf,
  pickStockFile,
  searchArchiveVideos,
  fetchArchiveClipPdf,
  stockMissReasonFromStatus,
  buildShotsPlanMessages,
  normalizeShots,
  deriveClipQuery,
  clusterVideoShots,
  researchMediaPlan,
  finalizeSoundbiteTimeline,
  buildSoundbiteAudioTrack,
  normalizeVoiceoverLoudness,
  generateCompositionTsx,
  generateRemotionRootTsx,
  renderDocumentaryWithCheckpoints,
  buildRenderSections,
  pruneCompletedChunks,
  adaptiveRemotionConcurrency,
  resolveVisualDNA,
  planEditorialShots,
  isValidImageBuffer,
  normalizeYoutubeVideoId,
  pickLeastUsedFallback,
  isRelatedClipCandidate,
  commonsTitleMatchesQuery,
  commonsGateTier,
  poolWindowTier,
  researchUrlsWanted,
  normalizeCommonsQuery,
  clipTitleHasNegativeSignal,
  speakerNamedInTitle,
  probeAudioMeanDb,
  SOUNDBITE_MIN_MEAN_DB,
  findSpeechPhraseStart,
  isRelatedImageCandidate,
  detectFranchise,
  franchiseInSignal,
  deriveNicheAnchors,
  hasNicheSignal,
  anchorQuery,
  isPdfSourcePaused,
  pdfIsRateLimitText,
  pdfIsCandidate403Text,
  pdfClassifyDownloadError,
  pdfIsJsSolverWarningText,
  notePdfCandidateFailure,
  notePdfClipSuccess,
  paceYoutubeExtraction,
  PDF_CANDIDATE_FAILURE_LIMIT,
  ensureVideoPlannedStillsMove,
  CLOSING_STILL_MOTION,
  MAX_COMMONS_CLIP_DURATION_SEC,
  MAX_CLIP_DURATION_SEC,
  createImageRegistry,
  registerImageAsset,
  normalizeImageUrl,
  MEDIA_BUDGETS,
  mediaBudgets,
  resolveDocumentaryTemplate,
  checkTemplateDir,
  resolveDocumentaryMedia,
  rejectedClipWindowKey,
  shouldSkipClipRetry,
  detectRenderStarted,
  probeClipFrames,
  trimDownloadedClip,
  trimPlan,
  freeClipVideoId,
  searchCommonsVideos,
  pickCommonsVideo,
  downloadClipDirect,
  verifyClipFile,
  fetchCommonsClipPdf,
  fetchYoutubeDirectClipPdf,
  fetchYoutubeOEmbedTitle,
  clipVision,
  searchStillsPdf,
  fetchStillPdf,
  mediaSpeed,
  mediaQueryEngine,
  mediaParallel,
  mediaCache,
  clipSupply,
  placeConflictInTitle,
  paceCommonsSearch,
  ffmpegSemaphore,
  searchStockStillsPdf,
  loadMediaPlan,
  normalizeMediaPlan,
  simplifyQuery,
  selectTtsEngine,
  synthesizeVoiceover,
  splitVoiceoverChunks,
  waitForMemoryWindow,
  documentaryInputDigest,
  render,
};
