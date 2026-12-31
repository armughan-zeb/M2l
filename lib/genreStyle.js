'use strict';
/**
 * Subject-native genre style (Dec 28 2026, user: wildlife video got
 * tech-style editing like a template).
 *
 * Root cause this fixes: genre only selected 1 of 3 template dirs
 * (crime/history/standard — wildlife fell to "standard"), Visual DNA
 * picked style grammar/font/grade/opener at random from generic pools
 * (forensic/blueprint/kinetic grammars, technical fonts, cool-steel
 * grade on any subject), and the director blueprint/codegen prompts
 * received no genre/niche/tone at all — only title/channel/script —
 * so hero scenes defaulted to generic broadcast/HUD chrome.
 *
 * This module is the single hard-constraint profile per subject world.
 * It constrains: hue windows, fonts, style grammars, grades, opener
 * grammars, layouts, transitions, and the graphic vocabulary the
 * director blueprint + hero codegen may use (with forbidden
 * cross-genre vocabulary enforced in validation, not just prompted).
 * Anti-repeat still applies WITHIN the genre pool.
 */

const PROFILES = {
  wildlife_nature: {
    id: 'wildlife_nature', label: 'Wildlife / Nature',
    tone: 'patient, observational, reverent; the animal and habitat are the spectacle, graphics stay quiet and organic',
    hueWindows: [142, 96, 172, 38, 198, 24],
    fontIds: ['playfair', 'merriweather', 'lora', 'caveat', 'dm_sans', 'cinzel'],
    styleGrammarIds: ['minimal_cinema', 'archive_serif_press', 'vox_paper_editorial'],
    gradeIds: ['crisp_natural', 'warm_kodak', 'rich_velvet'],
    openerGrammars: ['cold_open_pure', 'editorial_title_slate', 'map_zoom_establish', 'archival_plate_zoom'],
    forbiddenLayouts: ['evidence_bracket', 'process_diagram'],
    forbiddenTransitions: ['snap_zoom', 'slide_left', 'slide_up', 'push_blur'],
    vocabulary: ['organic rules and leaf-like accents', 'soft vignette', 'habitat name plates in serif', 'gentle scale/pan following the animal', 'earth-tone panels with generous breathing room', 'hand-drawn-feel range maps'],
    forbiddenVocabulary: ['HUD', 'heads-up display', 'neon', 'cyber', 'terminal', 'scanline', 'grid overlay', 'blueprint', 'forensic', 'evidence board', 'dossier', 'targeting reticle', 'data stream', 'circuit', 'glitch', 'monospace readout', 'tech chrome'],
    codeMarkers: [/neon/i, /\bhud\b/i, /scanline/i, /reticle/i, /glitch/i, /circuit/i, /terminal/i, /blueprint/i, /forensic/i, /dossier/i],
  },
  tech: {
    id: 'tech', label: 'Technology / AI / Science-tech',
    tone: 'precise, forward, analytical; systems and numbers carry the story',
    hueWindows: [238, 188, 275, 160, 318, 205],
    fontIds: ['grotesk', 'jakarta', 'barlow', 'audiowide', 'dm_sans', 'archivo', 'bebas'],
    styleGrammarIds: ['dossier_blueprint', 'kinetic_broadcast', 'high_contrast_swiss', 'lemmino_monolith'],
    gradeIds: ['cool_steel', 'crisp_natural', 'silver_noir'],
    openerGrammars: ['stat_shock_hook', 'staggered_kinetic_reveal', 'editorial_title_slate', 'cold_open_pure'],
    forbiddenLayouts: ['framed_archival'],
    forbiddenTransitions: ['ink_bleed', 'light_leak'],
    vocabulary: ['clean data panels', 'counters and charts', 'thin rules and grids', 'product/UI framing', 'precise labels'],
    forbiddenVocabulary: ['parchment', 'sepia archival plate', 'hand-drawn', 'royal crest', 'wax seal'],
    codeMarkers: [/parchment/i, /wax seal/i, /royal crest/i],
  },
  crime_mystery: {
    id: 'crime_mystery', label: 'Crime / Mystery',
    tone: 'tense, forensic, withholding; evidence and timeline drive dread',
    hueWindows: [350, 12, 198, 28, 262, 318],
    fontIds: ['oswald', 'barlow', 'anton', 'archivo', 'bebas', 'grotesk'],
    styleGrammarIds: ['fern_forensic_dark', 'lemmino_monolith', 'dossier_blueprint'],
    gradeIds: ['silver_noir', 'cool_steel', 'crisp_natural'],
    openerGrammars: ['cold_open_pure', 'stat_shock_hook', 'archival_plate_zoom', 'staggered_kinetic_reveal'],
    forbiddenLayouts: [],
    forbiddenTransitions: ['light_leak', 'ink_bleed'],
    vocabulary: ['evidence brackets', 'case-file panels', 'timeline reconstruction', 'redacted bars', 'map pins'],
    forbiddenVocabulary: ['pastel', 'playful', 'organic leaf accents', 'warm celebration'],
    codeMarkers: [/pastel/i],
  },
  history_royal: {
    id: 'history_royal', label: 'History / Royal / Heritage',
    tone: 'ceremonial, archival, weighty; provenance and lineage matter',
    hueWindows: [44, 24, 354, 152, 268, 178],
    fontIds: ['playfair', 'cinzel', 'merriweather', 'lora', 'caveat', 'dm_sans'],
    styleGrammarIds: ['archive_serif_press', 'vox_paper_editorial', 'minimal_cinema'],
    gradeIds: ['warm_kodak', 'archival_sepia', 'rich_velvet'],
    openerGrammars: ['archival_plate_zoom', 'editorial_title_slate', 'map_zoom_establish', 'cold_open_pure'],
    forbiddenLayouts: ['process_diagram'],
    forbiddenTransitions: ['snap_zoom', 'push_blur'],
    vocabulary: ['archival plates with matte borders', 'serif title slates', 'lineage/timeline rules', 'crest-like ornaments used sparingly', 'paper texture panels'],
    forbiddenVocabulary: ['HUD', 'neon', 'cyber', 'glitch', 'terminal', 'scanline', 'data stream'],
    codeMarkers: [/neon/i, /\bhud\b/i, /glitch/i, /scanline/i, /terminal/i],
  },
  engineering_transport: {
    id: 'engineering_transport', label: 'Engineering / Transport / Megaproject',
    tone: 'mechanical, scale-driven, explanatory; how it works and how big',
    hueWindows: [196, 38, 165, 218, 28, 205],
    fontIds: ['barlow', 'grotesk', 'oswald', 'jakarta', 'archivo', 'dm_sans', 'bebas'],
    styleGrammarIds: ['dossier_blueprint', 'high_contrast_swiss', 'kinetic_broadcast', 'lemmino_monolith'],
    gradeIds: ['crisp_natural', 'cool_steel', 'warm_kodak'],
    openerGrammars: ['stat_shock_hook', 'map_zoom_establish', 'staggered_kinetic_reveal', 'cold_open_pure'],
    forbiddenLayouts: ['framed_archival'],
    forbiddenTransitions: ['ink_bleed'],
    vocabulary: ['route maps', 'scale comparisons', 'process diagrams', 'spec callouts', 'cross-section labels'],
    forbiddenVocabulary: ['parchment', 'wax seal', 'pastel'],
    codeMarkers: [/parchment/i, /wax seal/i],
  },
  space_science: {
    id: 'space_science', label: 'Space / Deep Science',
    tone: 'vast, quiet, wonder-led; scale and time dwarf the viewer',
    hueWindows: [238, 262, 188, 275, 205, 318],
    fontIds: ['orbitron', 'grotesk', 'jakarta', 'dm_sans', 'cinzel', 'merriweather'],
    styleGrammarIds: ['minimal_cinema', 'lemmino_monolith', 'high_contrast_swiss'],
    gradeIds: ['crisp_natural', 'cool_steel', 'rich_velvet'],
    openerGrammars: ['cold_open_pure', 'stat_shock_hook', 'editorial_title_slate', 'map_zoom_establish'],
    forbiddenLayouts: ['evidence_bracket'],
    forbiddenTransitions: ['ink_bleed', 'slide_left'],
    vocabulary: ['deep-black negative space', 'thin orbital rules', 'distance/time scale bars', 'quiet serif or grotesk labels'],
    forbiddenVocabulary: ['forensic', 'dossier', 'evidence board', 'parchment'],
    codeMarkers: [/forensic/i, /dossier/i, /parchment/i],
  },
  sport_motor: {
    id: 'sport_motor', label: 'Sport / Motor / Racing',
    tone: 'kinetic, loud, competitive; speed and rivalry',
    hueWindows: [32, 8, 205, 45, 142, 268],
    fontIds: ['anton', 'barlow', 'bebas', 'archivo', 'oswald', 'grotesk'],
    styleGrammarIds: ['kinetic_broadcast', 'high_contrast_swiss', 'lemmino_monolith'],
    gradeIds: ['crisp_natural', 'rich_velvet', 'cool_steel'],
    openerGrammars: ['stat_shock_hook', 'staggered_kinetic_reveal', 'cold_open_pure'],
    forbiddenLayouts: ['framed_archival'],
    forbiddenTransitions: ['ink_bleed', 'light_leak'],
    vocabulary: ['speed counters', 'split comparisons', 'bold slabs', 'track/route lines'],
    forbiddenVocabulary: ['parchment', 'sepia archival plate', 'pastel'],
    codeMarkers: [/parchment/i],
  },
  celebrity_culture: {
    id: 'celebrity_culture', label: 'Celebrity / Culture',
    tone: 'glossy, immediate, personality-led',
    hueWindows: [318, 348, 268, 44, 188, 22],
    fontIds: ['montserrat', 'poppins', 'archivo', 'dm_sans', 'bebas', 'playfair'],
    styleGrammarIds: ['kinetic_broadcast', 'vox_paper_editorial', 'minimal_cinema'],
    gradeIds: ['rich_velvet', 'crisp_natural', 'warm_kodak'],
    openerGrammars: ['staggered_kinetic_reveal', 'stat_shock_hook', 'cold_open_pure', 'editorial_title_slate'],
    forbiddenLayouts: ['process_diagram', 'evidence_bracket'],
    forbiddenTransitions: ['ink_bleed'],
    vocabulary: ['magazine-style name plates', 'pull quotes', 'timeline of public moments'],
    forbiddenVocabulary: ['forensic', 'dossier', 'blueprint', 'HUD'],
    codeMarkers: [/forensic/i, /dossier/i, /blueprint/i],
  },
  gaming_gta: {
    id: 'gaming_gta', label: 'Gaming / GTA',
    tone: 'poster-bold, neon sunset, recognition-first; official art is the palette',
    hueWindows: [285, 322, 18, 190, 262, 45],
    fontIds: ['bungee', 'righteous', 'anton', 'archivo', 'bebas', 'grotesk'],
    styleGrammarIds: ['kinetic_broadcast', 'high_contrast_swiss'],
    gradeIds: ['rich_velvet', 'crisp_natural'],
    openerGrammars: ['stat_shock_hook', 'staggered_kinetic_reveal', 'cold_open_pure'],
    forbiddenLayouts: ['framed_archival', 'evidence_bracket', 'process_diagram'],
    forbiddenTransitions: ['ink_bleed', 'light_leak'],
    vocabulary: ['violet-pink-orange sunset gradient', 'heavy italic type', 'fact cards', 'phone-UI cards', 'official stills full-bleed'],
    forbiddenVocabulary: ['parchment', 'Vox paper', 'archival plate', 'sepia', 'cross-section'],
    codeMarkers: [/parchment/i, /sepia/i],
  },
  photo_archival: {
    id: 'photo_archival', label: 'Photo Mysteries / Archival',
    tone: 'authenticity-first; the photograph is evidence, provenance is the graphic',
    hueWindows: [36, 24, 44, 198, 152, 354],
    fontIds: ['merriweather', 'playfair', 'lora', 'patrick', 'dm_sans'],
    styleGrammarIds: ['archive_serif_press', 'vox_paper_editorial', 'minimal_cinema'],
    gradeIds: ['archival_sepia', 'warm_kodak', 'silver_noir'],
    openerGrammars: ['archival_plate_zoom', 'cold_open_pure', 'editorial_title_slate'],
    forbiddenLayouts: ['process_diagram', 'data_chart'],
    forbiddenTransitions: ['snap_zoom', 'push_blur', 'slide_left'],
    vocabulary: ['full photo then detail crop', 'provenance card with archive and plate', 'ink margin notes', 'B&W stays mono'],
    forbiddenVocabulary: ['neon', 'HUD', 'glitch', 'clay 3D', 'fake ageing', 'cyber'],
    codeMarkers: [/neon/i, /\bhud\b/i, /glitch/i, /cyber/i],
  },
  discovery_lost: {
    id: 'discovery_lost', label: 'Discovery / Lost Civilizations',
    tone: 'slow, reverent, evidence-labelled; certainty is shown on screen',
    hueWindows: [38, 24, 96, 178, 44, 152],
    fontIds: ['cinzel', 'playfair', 'merriweather', 'lora', 'caveat', 'dm_sans'],
    styleGrammarIds: ['archive_serif_press', 'minimal_cinema', 'vox_paper_editorial'],
    gradeIds: ['warm_kodak', 'archival_sepia', 'crisp_natural'],
    openerGrammars: ['cold_open_pure', 'map_zoom_establish', 'archival_plate_zoom', 'editorial_title_slate'],
    forbiddenLayouts: ['evidence_bracket', 'process_diagram'],
    forbiddenTransitions: ['snap_zoom', 'slide_left', 'slide_up', 'push_blur'],
    vocabulary: ['earth palette', 'serif era titles', 'site and trade maps', 'certainty labels', 'slow push-ins and dissolves'],
    forbiddenVocabulary: ['neon', 'tabloid', 'beat drop', 'HUD', 'glitch', 'CTA gradient'],
    codeMarkers: [/neon/i, /tabloid/i, /\bhud\b/i, /glitch/i],
  },
  general: {
    id: 'general', label: 'General Documentary',
    tone: 'clear, neutral documentary; let the subject set the register',
    hueWindows: [22, 46, 158, 196, 238, 348, 28, 178],
    fontIds: null, styleGrammarIds: null, gradeIds: null, openerGrammars: null,
    forbiddenLayouts: [], forbiddenTransitions: [],
    vocabulary: ['clean editorial panels', 'subject-led labels'],
    forbiddenVocabulary: [],
    codeMarkers: [],
  },
};


// Research-derived (Dec 28, ~/workspace/research_notes/editing-by-niche-part1.md,
// part2.md, editing-retention-science.md): pace, captions, graphic kit, sound.
const RESEARCH_FIELDS = {
  wildlife_nature: { paceMedianSec: [5, 8], captionStyle: 'designed species/habitat lower-thirds with Latin binomial; no burned narration', graphicKit: 'range maps, scale silhouettes, habitat plates', soundBed: 'species-accurate ambience/foley + orchestral bed, ducked under VO' },
  tech: { paceMedianSec: [3, 5], captionStyle: 'labels for names/numbers only; real UI never captioned over', graphicKit: 'real screenshots/logos, data panels, counters, system diagrams', soundBed: 'clean electronic bed, sparse UI clicks' },
  crime_mystery: { paceMedianSec: [3, 5], captionStyle: 'case labels: names, dates, places; document highlights', graphicKit: 'route maps, floor plans, timelines, dossiers, evidence brackets', soundBed: 'dark ambient drone, sparse event SFX' },
  history_royal: { paceMedianSec: [4, 6], captionStyle: 'serif date/portrait labels with artist/year; date card on every time jump', graphicKit: 'family trees, era bands, era-correct maps, portrait labels', soundBed: 'restrained strings/period bed, primary-source readings' },
  engineering_transport: { paceMedianSec: [5, 8], captionStyle: 'dimension/unit labels in place; source on charts', graphicKit: 'route+elevation maps, cross-sections, scale comparisons, process diagrams', soundBed: 'real machine rhythm under VO, measured pacing' },
  space_science: { paceMedianSec: [5, 8], captionStyle: 'distance/time scale labels only', graphicKit: 'orbital rules, scale bars, trajectory maps', soundBed: 'quiet drone, vast negative space in mix' },
  sport_motor: { paceMedianSec: [3, 4], captionStyle: 'bold name/number plates', graphicKit: 'speed counters, split comparisons, track lines', soundBed: 'engine/crowd energy, beat-led' },
  celebrity_culture: { paceMedianSec: [3, 4], captionStyle: 'phrase captions with accent word; headline evidence cards', graphicKit: 'post/headline cards, split versus, red-circle proof', soundBed: 'riser-impact, shutter/notification SFX' },
  gaming_gta: { paceMedianSec: [2.5, 4], captionStyle: 'word-timed phrase captions, fact cards', graphicKit: 'official stills, poster hook, phone-UI cards, mission-passed sting', soundBed: 'song-drop led, game UI tones' },
  photo_archival: { paceMedianSec: [5, 9], captionStyle: 'provenance cards: archive, plate, date; ink margin notes', graphicKit: 'full-photo to detail-crop callouts, provenance plates', soundBed: 'solo cello/piano, paper/room tone' },
  discovery_lost: { paceMedianSec: [6, 10], captionStyle: 'serif era titles, sans map labels, certainty labels (DISPUTED/ESTIMATE/LEGEND)', graphicKit: 'site/trade maps, LiDAR reveal, reconstruction overlay with disclosure', soundBed: 'drone/sparse piano, wind/water' },
  gaming_gta: {
    id: 'gaming_gta', label: 'Gaming / GTA',
    tone: 'poster-bold, neon sunset, recognition-first; official art is the palette',
    hueWindows: [285, 322, 18, 190, 262, 45],
    fontIds: ['archivo', 'bebas', 'grotesk'],
    styleGrammarIds: ['kinetic_broadcast', 'high_contrast_swiss'],
    gradeIds: ['rich_velvet', 'crisp_natural'],
    openerGrammars: ['stat_shock_hook', 'staggered_kinetic_reveal', 'cold_open_pure'],
    forbiddenLayouts: ['framed_archival', 'evidence_bracket', 'process_diagram'],
    forbiddenTransitions: ['ink_bleed', 'light_leak'],
    vocabulary: ['violet-pink-orange sunset gradient', 'heavy italic type', 'fact cards', 'phone-UI cards', 'official stills full-bleed'],
    forbiddenVocabulary: ['parchment', 'Vox paper', 'archival plate', 'sepia', 'cross-section'],
    codeMarkers: [/parchment/i, /sepia/i],
  },
  photo_archival: {
    id: 'photo_archival', label: 'Photo Mysteries / Archival',
    tone: 'authenticity-first; the photograph is evidence, provenance is the graphic',
    hueWindows: [36, 24, 44, 198, 152, 354],
    fontIds: ['merriweather', 'playfair', 'dm_sans'],
    styleGrammarIds: ['archive_serif_press', 'vox_paper_editorial', 'minimal_cinema'],
    gradeIds: ['archival_sepia', 'warm_kodak', 'silver_noir'],
    openerGrammars: ['archival_plate_zoom', 'cold_open_pure', 'editorial_title_slate'],
    forbiddenLayouts: ['process_diagram', 'data_chart'],
    forbiddenTransitions: ['snap_zoom', 'push_blur', 'slide_left'],
    vocabulary: ['full photo then detail crop', 'provenance card with archive and plate', 'ink margin notes', 'B&W stays mono'],
    forbiddenVocabulary: ['neon', 'HUD', 'glitch', 'clay 3D', 'fake ageing', 'cyber'],
    codeMarkers: [/neon/i, /\bhud\b/i, /glitch/i, /cyber/i],
  },
  discovery_lost: {
    id: 'discovery_lost', label: 'Discovery / Lost Civilizations',
    tone: 'slow, reverent, evidence-labelled; certainty is shown on screen',
    hueWindows: [38, 24, 96, 178, 44, 152],
    fontIds: ['cinzel', 'playfair', 'merriweather', 'dm_sans'],
    styleGrammarIds: ['archive_serif_press', 'minimal_cinema', 'vox_paper_editorial'],
    gradeIds: ['warm_kodak', 'archival_sepia', 'crisp_natural'],
    openerGrammars: ['cold_open_pure', 'map_zoom_establish', 'archival_plate_zoom', 'editorial_title_slate'],
    forbiddenLayouts: ['evidence_bracket', 'process_diagram'],
    forbiddenTransitions: ['snap_zoom', 'slide_left', 'slide_up', 'push_blur'],
    vocabulary: ['earth palette', 'serif era titles', 'site and trade maps', 'certainty labels', 'slow push-ins and dissolves'],
    forbiddenVocabulary: ['neon', 'tabloid', 'beat drop', 'HUD', 'glitch', 'CTA gradient'],
    codeMarkers: [/neon/i, /tabloid/i, /\bhud\b/i, /glitch/i],
  },
  general: { paceMedianSec: [4, 6], captionStyle: 'names/dates/numbers labels only', graphicKit: 'subject-led editorial graphics', soundBed: 'neutral bed ducked under VO' },
};
for (const [id, fields] of Object.entries(RESEARCH_FIELDS)) {
  if (PROFILES[id]) Object.assign(PROFILES[id], fields);
}

// Order matters: explicit genre/niche first, then strongest subject
// signals. Wildlife BEFORE engineering/space so "ocean wildlife" is
// nature, not engineering (the old hue table checked ocean under
// engineering first). Word-boundary-ish matching avoids "ai" inside
// other words.
const RULES = [
  ['discovery_lost', /\b(lost civilization|lost civilisations|lost city|ancient ruins|archaeology|archaeological|lost kingdom|forgotten empire|megalith)\b/i],
  ['wildlife_nature', /\b(wildlife|nature|animal|animals|species|habitat|predator|prey|savanna|rainforest|jungle|forest|ocean life|marine life|whale|shark|lion|tiger|elephant|wolf|bear|bird|birds|snake|insect|bee|butterfly|coral|reef|migration|endangered|extinct species|national park|documentary earth|planet earth)\b/i],
  ['gaming_gta', /\b(gta|grand theft auto|vice city|leonida|gaming|video game)\b/i],
  ['photo_archival', /\b(archival photograph|archival photo|photo mysteries|old photograph|photographs taken|vintage photo)\b/i],
  ['crime_mystery', /\b(crime|murder|killer|detective|cold case|true crime|disappearance|vanished|missing person|heist|kidnap|abduct|forensic|autopsy|conspiracy|scandal)\b/i],
  ['engineering_transport', /\b(train|rail|railway|bridge|canal|engineering|megaproject|factory|locomotive|submarine|tunnel|dam\b|airport|ship|titanic|aircraft|aviation|construction|titan sub|submersible|deep sea|sonar|hull)\b/i],
  ['history_royal', /\b(royal|crown|king|queen|monarch|palace|dynasty|prince|princess|history|historical|ancient|empire|victorian|medieval|century|expedition|archives|heritage)\b/i],
  ['space_science', /\b(space|nasa|cosmic|galaxy|planet|moon landing|mars|quantum|black hole|telescope|astronaut|universe|deep ocean trench|volcano science)\b/i],
  ['tech', /\b(tech|technology|artificial intelligence|\bai\b|software|app\b|startup|cyber|robot|computer|internet|gadget|smartphone|silicon|algorithm|saas)\b/i],
  ['sport_motor', /\b(racing|race car|porsche|mustang|ferrari|motor|formula|football|soccer|boxing|athlete|championship|olympic)\b/i],
  ['celebrity_culture', /\b(celebrity|celeb|hollywood|pop star|singer|actor|actress|influencer|famous)\b/i],
];

function resolveGenreStyle(job = {}, { topicTag = '', scriptText = '' } = {}) {
  const explicit = [
    job?.documentaryOptions?.genre, job?.genre, job?.channel?.niche,
    job?.channel?.genre, job?.niche?.label,
  ].filter(Boolean).join(' ');
  const identity = [explicit, job?.title, job?.channel?.name, topicTag].filter(Boolean).join(' ');
  for (const [id, re] of RULES) if (re.test(explicit)) return PROFILES[id];
  for (const [id, re] of RULES) if (re.test(identity)) return PROFILES[id];
  // Script only as last resort, and only on repeated strong signals,
  // so one tech word in a wildlife script cannot flip the world.
  const script = String(scriptText || '').slice(0, 8000);
  if (script) {
    let best = null;
    for (const [id, re] of RULES) {
      const hits = (script.match(new RegExp(re.source, 'gi')) || []).length;
      if (hits >= 4 && (!best || hits > best.hits)) best = { id, hits };
    }
    if (best) return PROFILES[best.id];
  }
  return PROFILES.general;
}

/** Prompt block: hard constraints for blueprint + codegen. */
function genrePromptBlock(profile) {
  if (!profile || profile.id === 'general') return '';
  return [
    `SUBJECT WORLD (hard constraint): ${profile.label}. Tone: ${profile.tone}.`,
    `Graphic vocabulary ALLOWED: ${profile.vocabulary.join('; ')}. Graphic kit: ${profile.graphicKit || ''}. Pace: median visual change ${profile.paceMedianSec ? profile.paceMedianSec.join('-') + 's' : '4-6s'}, hook faster, never metronome. Captions: ${profile.captionStyle || ''}. Sound world: ${profile.soundBed || ''}.`,
    `FORBIDDEN cross-genre vocabulary — never use or imitate: ${profile.forbiddenVocabulary.join(', ')}.`,
    'Every visual idea must belong to this subject world. If an idea could sit unchanged in a different genre video, it is wrong — reinvent it from this subject\'s own materials, places and behaviour.',
  ].join('\n');
}

/** Reject blueprint ideas / hero code carrying forbidden genre markers. */
function genreViolations(text, profile) {
  if (!profile || !profile.codeMarkers?.length) return [];
  const body = String(text || '');
  const hits = [];
  for (const re of profile.codeMarkers) {
    const m = body.match(re);
    if (m) hits.push(m[0]);
  }
  // Also catch forbidden phrases in prose ideas.
  const lower = body.toLowerCase();
  for (const phrase of profile.forbiddenVocabulary || []) {
    if (phrase.length > 3 && lower.includes(phrase.toLowerCase()) && !hits.includes(phrase)) hits.push(phrase);
  }
  return hits;
}

// Media balance-lane default per genre (Dec 31 plan §2, Phase 2):
// sceneClass always wins over this default — a city support beat
// inside a celebrity video is lane D (city-support), not lane A
// (entity-person). lib/mediaQueryEngine.laneForSmartShot consumes
// this; lib/mediaSpeed.mediaLaneFor remains the Phase 1 fallback
// when a shot carries no sceneClass.
const GENRE_LANE_DEFAULTS = {
  celebrity_culture: 'entity-person',
  history_royal: 'entity-person',
  sport_motor: 'entity-person',
  wildlife_nature: 'commons-first',
  engineering_transport: 'commons-first',
  space_science: 'commons-first',
  discovery_lost: 'commons-first',
  photo_archival: 'commons-first',
  tech: 'product',
  crime_mystery: 'crime',
  gaming_gta: 'default',
  general: 'default',
};

module.exports = { PROFILES, resolveGenreStyle, genrePromptBlock, genreViolations, GENRE_LANE_DEFAULTS };
