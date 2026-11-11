// geocoding.js - Address extraction and geocoding module (using LocationIQ)

require('dotenv').config();
const fetch = require('node-fetch');
const winston = require('winston');
const { getFileTransports } = require('./src/logger');
const { consoleFormat } = require('./src/consoleFormat');
const streets = require('./src/geocoding/streets');
const places = require('./src/geocoding/places');
const osmStreets = require('./src/geocoding/osmStreets');
const osmRoads = require('./src/geocoding/osmRoads');
const llmQueue = require('./src/ai/llmQueue');
const moment = require('moment-timezone');
const fs = require('fs');
const path = require('path');

// Environment variables - strict loading from .env only. Re-read when .env
// changes (see reloadSettings at the end of this file).
let LOCATIONIQ_API_KEY, GOOGLE_MAPS_API_KEY, GEOCODING_STATE, GEOCODING_COUNTRY, GEOCODING_TARGET_COUNTIES,
  GEOCODING_CITY, TIMEZONE, AI_PROVIDER, OPENAI_API_KEY, OPENAI_MODEL, OLLAMA_URL, OLLAMA_MODEL, TARGET_CITIES_LIST;
function readGeocodingEnv() {
  ({
    LOCATIONIQ_API_KEY = null,
    GOOGLE_MAPS_API_KEY = null, // Added for Google API support
    GEOCODING_STATE,
    GEOCODING_COUNTRY,
    GEOCODING_TARGET_COUNTIES,
    GEOCODING_CITY, // Still used as a fallback town name in LLM prompt
    TIMEZONE,
    // --- NEW: AI Provider Env Vars ---
    AI_PROVIDER,
    OPENAI_API_KEY,
    OPENAI_MODEL,
    OLLAMA_URL,
    OLLAMA_MODEL,
    TARGET_CITIES_LIST // Kept for potential future use or reference
  } = process.env);
}
readGeocodingEnv();

// --- VALIDATE AI-RELATED ENV VARS ---
if (!AI_PROVIDER) {
    console.error("FATAL: [Geocoding] AI_PROVIDER is not set in the .env file. Please specify 'ollama' or 'openai'.");
    process.exit(1);
}

if (AI_PROVIDER.toLowerCase() === 'openai') {
    if (!OPENAI_API_KEY || !OPENAI_MODEL) {
        console.error("FATAL: [Geocoding] AI_PROVIDER is 'openai', but OPENAI_API_KEY or OPENAI_MODEL is missing in the .env file.");
        process.exit(1);
    }
} else if (AI_PROVIDER.toLowerCase() === 'ollama') {
    if (!OLLAMA_URL || !OLLAMA_MODEL) {
        console.error("FATAL: [Geocoding] AI_PROVIDER is 'ollama', but OLLAMA_URL or OLLAMA_MODEL is missing in the .env file.");
        process.exit(1);
    }
} else {
    console.error(`FATAL: [Geocoding] Invalid AI_PROVIDER specified in .env file: '${AI_PROVIDER}'. Must be 'openai' or 'ollama'.`);
    process.exit(1);
}
// --- END VALIDATION ---

// Validate required environment variables
// Check if we have at least one geocoding API key
let hasGoogleMaps = !!GOOGLE_MAPS_API_KEY;
let hasLocationIQ = !!LOCATIONIQ_API_KEY;

if (!hasGoogleMaps && !hasLocationIQ) {
  console.error('ERROR: At least one geocoding API key is required (GOOGLE_MAPS_API_KEY or LOCATIONIQ_API_KEY)');
  process.exit(1);
}

// Determine which provider to use and validate required variables
let geocodingProvider = null;

function chooseGeocodingProvider() {
  if (hasGoogleMaps && hasLocationIQ) {
    // Both available - prefer LocationIQ for consistency with existing setup
    geocodingProvider = 'locationiq';
    console.log('[Geocoding] Both Google Maps and LocationIQ available, using LocationIQ');
  } else if (hasLocationIQ) {
    geocodingProvider = 'locationiq';
    console.log('[Geocoding] Using LocationIQ for geocoding');
  } else if (hasGoogleMaps) {
    geocodingProvider = 'google';
    console.log('[Geocoding] Using Google Maps for geocoding');
  }
}
chooseGeocodingProvider();

// Validate required environment variables based on provider
const requiredVars = ['GEOCODING_STATE', 'GEOCODING_COUNTRY', 'GEOCODING_CITY', 'GEOCODING_TARGET_COUNTIES'];
const missingVars = requiredVars.filter(varName => !process.env[varName]);

if (missingVars.length > 0) {
  console.error(`ERROR: Missing required environment variables: ${missingVars.join(', ')}`);
  process.exit(1);
}

// Set default values for any missing optional variables
if (!process.env.GEOCODING_STATE) process.env.GEOCODING_STATE = 'MD';
if (!process.env.GEOCODING_COUNTRY) process.env.GEOCODING_COUNTRY = 'us';
if (!process.env.GEOCODING_CITY) process.env.GEOCODING_CITY = 'Baltimore';
if (!process.env.GEOCODING_TARGET_COUNTIES) process.env.GEOCODING_TARGET_COUNTIES = 'Baltimore,Baltimore City,Anne Arundel,Howard,Carroll,Harford';

// Parse target counties into array
let TARGET_COUNTIES = process.env.GEOCODING_TARGET_COUNTIES.split(',').map(county => county.trim());
let COUNTRY_CODES = process.env.GEOCODING_COUNTRY; // LocationIQ uses country codes

// Console shows only the extracted and geocoded addresses (plus warnings and
// errors); the log files keep every step so extraction can be reviewed later.
const CONSOLE_INFO_PATTERNS = [
  /^Geocoded Address: ".+" with coordinates \(.+, .+\) in .+$/,
  /^LLM Extracted Address:/,
];
function geocodeConsoleFilter(info) {
  if (info.level !== 'info') return true;
  const message = String(info.message || '');
  if (/^LLM Extracted Address: "No address found\.?"$/.test(message)) return false;
  return CONSOLE_INFO_PATTERNS.some((pattern) => pattern.test(message));
}

// Logger setup
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp({
      format: () => moment().tz(TIMEZONE).format('MM/DD/YYYY HH:mm:ss.SSS')
    }),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    // Daily-rotated JSON files in ./logs, shared with bot.js (see src/logger.js)
    ...getFileTransports(),
    new winston.transports.Console({ format: consoleFormat({ source: 'geocode', filter: geocodeConsoleFilter }) })
  ]
});

// Build TALK_GROUPS from environment variables (remains the same)
const TALK_GROUPS = {};
function readTalkGroupHints() {
  Object.keys(TALK_GROUPS).forEach((id) => { delete TALK_GROUPS[id]; });
  Object.keys(process.env).forEach(key => {
    if (key.startsWith('TALK_GROUP_')) {
      const talkGroupId = key.replace('TALK_GROUP_', '');
      TALK_GROUPS[talkGroupId] = process.env[key];
    }
  });
}
readTalkGroupHints();
logger.info(`Loaded ${Object.keys(TALK_GROUPS).length} talk groups from environment variables`);

// Target cities that are allowed to plot. If non-empty, an address whose city
// is NOT in this list is rejected (it won't appear on the map).
let TARGET_CITIES = process.env.TARGET_CITIES_LIST
  ? process.env.TARGET_CITIES_LIST.split(',').map(city => city.trim()).filter(Boolean)
  : [];

// --- Normalization helpers so matching is forgiving (case + suffixes) ---
function normalizeCounty(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(county|parish|borough)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function normalizePlace(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(city|town|township|village)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

let TARGET_COUNTY_SET = new Set(TARGET_COUNTIES.map(normalizeCounty).filter(Boolean));
let TARGET_CITY_SET = new Set(TARGET_CITIES.map(normalizePlace).filter(Boolean));

function isTargetCounty(county) {
  if (!TARGET_COUNTY_SET.size) return true; // no counties configured -> allow
  return TARGET_COUNTY_SET.has(normalizeCounty(county));
}
function isTargetCity(city) {
  if (!TARGET_CITY_SET.size) return true; // empty list -> allow all (county still gates)
  if (!city) return false;
  return TARGET_CITY_SET.has(normalizePlace(city));
}

// Words of the local town and county names: shared by many places, so they
// don't tell one named place from another (see streets.placeMatches).
function areaWords() {
  const names = [...TARGET_CITIES, GEOCODING_CITY, ...TARGET_COUNTIES.map(normalizeCounty)];
  return new Set(names.flatMap((n) => normalizePlace(n).split(' ')).filter((w) => w.length >= 3 && w !== 'the'));
}

// Local towns named in a place's name ("Spring High School" -> Spring), then
// the default town: where to look again when the place isn't found as spoken.
function townsForPlace(place) {
  const words = new Set(normalizePlace(place).split(' '));
  const named = [...TARGET_CITIES, GEOCODING_CITY].filter((t) => {
    const tw = normalizePlace(t).split(' ').filter((w) => w !== 'the');
    return tw.length && tw.every((w) => words.has(w));
  });
  return [...new Set(named.filter(Boolean))].slice(0, 2);
}

/**
 * Per-talkgroup metadata, primarily populated from the imported `talk_groups`
 * SQLite table (the same data the Setup Wizard imports). Maps talkgroup id ->
 * { town, county }. This replaces the old, rarely-used TALK_GROUP_<id> env vars
 * and gives the LLM/geocoder accurate per-channel county context.
 */
const TALK_GROUP_META = {};

/**
 * Load talkgroup metadata. Prefers the DB `talk_groups` table; falls back to
 * (and merges with) any legacy TALK_GROUP_<id> environment variables.
 * @param {import('sqlite3').Database} [db]
 */
let talkGroupDb = null; // kept so changed TALK_GROUP_<id> hints can be re-merged
function loadTalkGroups(db) {
  if (db) talkGroupDb = db;
  // Seed from legacy env vars first (so DB can override with richer data).
  Object.keys(TALK_GROUPS).forEach((id) => {
    TALK_GROUP_META[id] = { town: TALK_GROUPS[id], county: null };
  });

  if (!db || typeof db.all !== 'function') {
    logger.info(`Loaded ${Object.keys(TALK_GROUP_META).length} talk groups (env only; no DB handle)`);
    return Promise.resolve(TALK_GROUP_META);
  }

  return new Promise((resolve) => {
    db.all('SELECT id, system, alpha_tag, county FROM talk_groups', (err, rows) => {
      if (err) {
        logger.warn(`Could not load talk_groups from DB: ${err.message}. Using env vars only.`);
        return resolve(TALK_GROUP_META);
      }
      (rows || []).forEach((row) => {
        const id = String(row.id);
        const sys = String(row.system || '').trim().toLowerCase();
        const meta = {
          town: (TALK_GROUPS[id] || row.alpha_tag || '').trim(),
          county: (row.county || '').trim() || null,
        };
        // Store under a system-scoped key so overlapping ids across systems keep
        // their own county hint, plus a plain-id key as a best-effort fallback
        // for callers that don't know the system.
        if (sys) TALK_GROUP_META[`${sys}:${id}`] = meta;
        if (!TALK_GROUP_META[id] || sys === '') TALK_GROUP_META[id] = meta;
      });
      logger.info(`Loaded ${Object.keys(TALK_GROUP_META).length} talk group entries (DB + env) for geocoding context`);
      resolve(TALK_GROUP_META);
    });
  });
}

/**
 * Helper Functions
 */

/**
 * Escapes special characters in a string for use in a regular expression. (remains the same)
 * @param {string} string - The string to escape.
 * @returns {string} - The escaped string.
 */
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Street-type tokens — used for format checks and transcript anchoring. */
const STREET_SUFFIX_WORDS = new Set([
  'st', 'street', 'ave', 'avenue', 'rd', 'road', 'dr', 'drive', 'ln', 'lane',
  'blvd', 'boulevard', 'pkwy', 'parkway', 'hwy', 'highway', 'way', 'circle',
  'cir', 'court', 'ct', 'place', 'pl', 'terrace', 'trl', 'trail', 'loop',
  'run', 'row', 'crossing', 'xing', 'square', 'sq', 'block',
]);
const STREET_SUFFIX_RE = /\b(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|pkwy|parkway|hwy|highway|way|circle|cir|court|ct|place|pl|terrace|trl|trail|loop|run|row|square|sq)\b/i;

// Fire dispatches end with the dispatch time: "...646 East Louetta Road. At
// Whitewood Drive 1207." / "...Old Louetta Road, at 0416." Right after a street
// name the time reads like a house number ("1207 Whitewood Drive"), so it is
// removed before the AI sees the transcript. Only a valid 24-hour time at the
// end of a sentence counts: four digits, or three when the hour is said without
// its leading zero ("at Kurgendall Road 100." is 1:00). Roads whose number is
// part of the name are left alone ("Highway 249", "FM 1960", "Forest Service
// Road 231", "County Road 518").
const DISPATCH_TIME = String.raw`(?:[01]\d|2[0-3]|[1-9])[0-5]\d`;
const DISPATCH_TIME_END = String.raw`(?=\s*(?:[.;!?]|,\s|$))`;
const DISPATCH_TIME_SUFFIXES = [...STREET_SUFFIX_WORDS].filter((w) => !['hwy', 'highway', 'loop', 'block'].includes(w));
const NUMBERED_ROAD_PREFIX = String.raw`(?<!\b(?:service|county|farm|market|ranch|private|state|forest|fm|cr|pr)\s+)`;
const DISPATCH_TIME_AFTER_STREET_RE = new RegExp(String.raw`${NUMBERED_ROAD_PREFIX}\b(${DISPATCH_TIME_SUFFIXES.join('|')})\.?,?\s+${DISPATCH_TIME}${DISPATCH_TIME_END}`, 'gi');
const DISPATCH_TIME_AT_RE = new RegExp(String.raw`,?\s+at\s+${DISPATCH_TIME}${DISPATCH_TIME_END}`, 'gi');

function stripDispatchTimes(transcript) {
  return String(transcript || '')
    .replace(DISPATCH_TIME_AFTER_STREET_RE, '$1')
    .replace(DISPATCH_TIME_AT_RE, '');
}

/**
 * Strip trailing city/state from a normalized address for structural checks.
 */
function addressCorePart(address) {
  let core = String(address || '').trim();
  core = core.replace(new RegExp(`,\\s*${escapeRegExp(GEOCODING_STATE)}\\s*$`, 'i'), '').trim();
  core = core.replace(new RegExp(`,\\s*${escapeRegExp(GEOCODING_CITY)}\\s*$`, 'i'), '').trim();
  // Drop any other trailing ", City" segments the model may have added.
  const parts = core.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) core = parts[0];
  return core.trim();
}

/**
 * Reject LLM output that is only numbers, timing references, or lacks a real street/place.
 */
function looksLikePlausibleAddress(address) {
  const core = addressCorePart(address);
  if (!core) return false;

  // Bare numbers: "723", "723. 622", "723, 622"
  if (/^\d{1,6}([.\s,]+\d{1,6})*$/.test(core)) return false;

  // Intersections are valid even without a house number.
  if (/\s&\s/.test(core) || /\band\b/i.test(core)) return true;

  // House number + street suffix (e.g. "723 Main St", "300 Maple Dr")
  if (/^\d{1,6}\s+.+/i.test(core) && STREET_SUFFIX_RE.test(core)) return true;

  // Named place / POI with multiple words and no leading bare number.
  const words = core.split(/\s+/).filter(Boolean);
  if (words.length >= 2 && !/^\d{1,6}$/.test(words[0])) return true;

  // House number + alphabetic street name without suffix ("7908 Cindy Lane" before normalization)
  if (/^\d{1,6}\s+[a-z]{2,}/i.test(core)) {
    const afterNum = words.slice(1);
    if (afterNum.some((w) => /^[a-z]{3,}$/i.test(w) && !STREET_SUFFIX_WORDS.has(w.toLowerCase()))) {
      return true;
    }
  }

  return false;
}

/**
 * Anti-hallucination: at least one significant place/street word in the LLM output
 * must appear in the original transcript (prevents inventing "Main St" for "723").
 */
function addressAnchoredInTranscript(address, transcript) {
  const core = addressCorePart(address).toLowerCase();
  const transcriptLower = String(transcript || '').toLowerCase();
  if (!core || !transcriptLower) return false;

  const tokens = core.split(/[^a-z0-9]+/i).filter((t) => t.length >= 3);
  const placeWords = tokens.filter((t) => !STREET_SUFFIX_WORDS.has(t) && !/^\d+$/.test(t));

  if (placeWords.length === 0) return false;

  // Sound-alike spellings count: the model may correct a misheard name
  // ("Tombo Parkway" in the transcript -> "Tomball Parkway").
  const transcriptWords = transcriptLower.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const inTranscript = (w) => transcriptLower.includes(w)
    || (w.length >= 4 && transcriptWords.some((t) => t.length >= 4 && streets.wordSimilarity(t, w) >= 0.88)); // spoken word first
  const matched = placeWords.filter(inTranscript);
  if (matched.length === 0) return false;

  // Intersections: need evidence of two different street names in the transcript.
  if (/\s&\s/.test(core) || /\band\b/.test(core)) {
    const sides = core.split(/\s+(?:&|and)\s+/i);
    if (sides.length >= 2) {
      const sideHits = sides.map((side) => {
        const sideWords = side.split(/[^a-z0-9]+/i)
          .filter((t) => t.length >= 3 && !STREET_SUFFIX_WORDS.has(t) && !/^\d+$/.test(t));
        return sideWords.some(inTranscript);
      });
      return sideHits.filter(Boolean).length >= 2;
    }
  }

  return true;
}

/**
 * Low-level LLM call shared by extraction and verification. Returns trimmed text
 * (with any <think> block stripped) or null on error/timeout. Honors AI_PROVIDER.
 * @param {string} prompt
 * @param {{maxTokens?: number, timeoutMs?: number}} [opts]
 * @returns {Promise<string|null>}
 */
async function callLLM(prompt, opts = {}) {
  const maxTokens = opts.maxTokens || 800;
  const timeoutMs = opts.timeoutMs || (parseInt(process.env.AI_EXTRACT_TIMEOUT_MS, 10) || 30000);
  const queueOpts = { label: 'Address check', timeoutMs, priority: opts.priority };
  try {
    let text = '';
    if (AI_PROVIDER.toLowerCase() === 'openai') {
      if (!OPENAI_API_KEY) {
        logger.error('[Geocoding] AI_PROVIDER is openai but OPENAI_API_KEY is not configured!');
        return null;
      }
      const response = await llmQueue.request('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
          max_tokens: maxTokens,
        }),
      }, queueOpts);
      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`OpenAI API error! status: ${response.status}. Body: ${errorBody}`);
      }
      const result = await response.json();
      if (result.choices && result.choices.length > 0 && result.choices[0].message) {
        text = result.choices[0].message.content.trim();
      }
    } else {
      const response = await llmQueue.request(`${OLLAMA_URL}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: OLLAMA_MODEL,
          prompt,
          stream: false,
          think: false,
          options: { temperature: 0, top_p: 0.1, num_predict: maxTokens, num_ctx: llmQueue.ollamaNumCtx() },
        }),
      }, queueOpts);
      if (!response.ok) throw new Error(`Ollama API error! status: ${response.status}`);
      const result = await response.json();
      text = (result.response || '').trim();
    }

    // Strip reasoning-model <think> blocks (closed or truncated/open).
    text = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
    const openThink = text.search(/<think>/i);
    if (openThink >= 0) text = text.slice(0, openThink).trim();
    return text;
  } catch (error) {
    if (error.name === 'AbortError') {
      logger.error(`[Geocoding] AI request timed out: ${error.message}`);
    } else if (error.name === 'LlmUnavailableError') {
      // Not an answer: the caller retries the call when the AI is back
      throw error;
    } else {
      logger.error(`[Geocoding] AI request failed: ${error.message}`);
    }
    return null;
  }
}

/**
 * Second-pass sanity check: ask the LLM whether the extracted address is really the
 * incident location described in the transcript. Defaults ON; disable with
 * AI_VERIFY_ADDRESS=false. On error/timeout it fails OPEN (keeps the address) so a
 * flaky AI never silently drops every plot.
 * @param {string} address - The normalized address we're about to geocode.
 * @param {string} transcript - The original transcript.
 * @returns {Promise<boolean>} - true if the address should be kept.
 */
async function verifyAddressWithLLM(address, transcript, opts = {}) {
  if (String(process.env.AI_VERIFY_ADDRESS || 'true').toLowerCase() === 'false') return true;

  // Verify only the street/place part. The trailing city/state was likely
  // auto-added to complete the address and usually isn't spoken in the
  // transcript, so including it would cause false rejections.
  const core = addressCorePart(address) || address;

  const prompt = `You are checking whether a street/place was correctly extracted from a first-responder dispatch transcript.

TRANSCRIPT:
"${transcript}"

EXTRACTED STREET/PLACE:
"${core}"

A city and state may have been added automatically to complete the address — IGNORE the city/state and judge only the street, intersection, or named place above.
The transcript is automatic speech-to-text, so judge the street/place NAME, not how the house number was written: "10-11" may become 1011, "1944 to Archer Glen" may become 1944 Archer Glen, and names may be spelled differently ("Tombo Parkway" for Tomball Parkway).
Answer NO if any of these are true:
- The street/place name does NOT appear in the transcript, even misspelled (it was invented or hallucinated).
- It is actually a unit number, radio code, ETA/time, signal report, patient age, callsign, or other number — not a real location.
- The transcript contains no real street, intersection, or named place at all.
Answer YES if the transcript mentions this street, intersection, or named place (even loosely) as a location.

Respond with exactly one word: YES or NO.`;

  const answer = await callLLM(prompt, { maxTokens: 200, priority: opts.priority });
  if (answer === null) {
    logger.warn(`[Geocoding] Address verification unavailable (AI error/timeout); keeping "${address}".`);
    return true; // fail open
  }
  const verdict = answer.toUpperCase();
  const isYes = /\bYES\b/.test(verdict) && !/\bNO\b/.test(verdict);
  if (!isYes) {
    logger.info(`[Geocoding] Verification rejected "${address}" for transcript snippet: "${String(transcript).slice(0, 120)}" (LLM said: "${answer.slice(0, 40)}")`);
  } else {
    logger.info(`[Geocoding] Verification passed for "${address}".`);
  }
  return isYes;
}

/**
 * Uses local LLM to extract and complete addresses from the full transcript. (remains the same)
 * @param {string} transcript - The full transcript text.
 * @param {string} town - The town associated with the transcript.
 * @returns {Promise<string|null>} - The extracted and completed address or null if not found.
 */
async function extractAddressWithLLM(transcript, town, opts = {}) {
  try {
    const countiesString = TARGET_COUNTIES.join(', ');
    const commonPrompt = `You extract the incident LOCATION from a first-responder dispatch transcript.
The transcript mixes radio codes, unit numbers, call types, and chatter together with the address — ignore the codes and find the location of the incident.

What counts as a location: a street with a house number, an intersection of two streets, or a specific named place (mall, park, school, hospital, building).
What does NOT count: bare numbers, unit IDs (e.g. "ALS-742", "Engine 7"), call types, ETA/timing phrases, signal-strength numbers, or radio chatter with no street/place name.

Rules:
- Normalize spelled-out or hyphenated house numbers ("7-9-0-8 Cindy Lane" -> "7908 Cindy Lane").
- If a house number is present, output ONLY that one street (e.g. "7908 Cindy Lane"). Do NOT append the cross street.
- "Cross street X", "cross of X", or a second street listed after the main one is just a nearby reference — IGNORE it and keep only the street that has the house number.
- Use the "&" intersection format ONLY when there is NO house number and the location is genuinely described as the corner of two streets.
- Never invent a street that is not spoken in the transcript. Every street/place word in your answer MUST appear in the transcript.
- Add a city ONLY if it is spoken in the transcript. Never guess or add a default city; the search is already limited to the coverage area. Never output a city alone.
- Coverage counties: ${countiesString}.
${TARGET_CITIES.length ? `- Known cities/towns in the area: ${TARGET_CITIES.join(', ')}.` : ''}

Examples that are NOT locations (respond: No address found):
- "I made time for 723. 622." (timing/ETA numbers, no street)
- "Copy that, unit 5 responding, 10-4 received"
- "Reference 7-9-0-8" (digits alone, no street name follows)
- "723" (a number without a street or place name)
- A three- or four-digit number at the very end of a dispatch, after the cross street, is the dispatch time, never a house number ("646 East Louetta Road. At Whitewood Drive 1207." -> 646 East Louetta Road; "2218 1960 Road West, at Kurgendall Road 100." -> 2218 1960 Road West)

Formatting:
- Address: 123 Main St (add ", City" only when the city is spoken: 123 Main St, Tomball)
- Block ("300 block of Maple Dr") -> 300 Maple Dr
- Spoken digit groups are one house number ("10-11 Village Square" -> 1011 Village Square; "27, 419 Tomball Parkway" -> 27419 Tomball Parkway)
- Intersection (no house number only): use "&" between the two streets -> Main St & Oak Ave
- Address WITH a house number plus a cross street -> keep only the numbered street. ("71003 Luttrell Lane, cross street Westchester Drive" -> 71003 Luttrell Lane)
- When the address is repeated, use the clearest complete version.

Respond with ONLY the location on one line (for example: 7908 Cindy Lane), or exactly: No address found
Do not wrap the answer in quotes and do not add any commentary.

Transcript (from ${town}):
"${transcript}"`;

    // Sent through the shared AI queue, which also times the request out
    const AI_TIMEOUT_MS = parseInt(process.env.AI_EXTRACT_TIMEOUT_MS, 10) || 30000;
    const queueOpts = { label: 'Address extraction', timeoutMs: AI_TIMEOUT_MS, priority: opts.priority };

    let extractedAddress = '';

    if (AI_PROVIDER.toLowerCase() === 'openai') {
        if (!OPENAI_API_KEY) {
            logger.error("[Geocoding] FATAL: AI_PROVIDER is set to openai, but OPENAI_API_KEY is not configured!");
            return null;
        }
        logger.info(`[Geocoding] Extracting address with OpenAI model: ${OPENAI_MODEL}`);

        const response = await llmQueue.request('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${OPENAI_API_KEY}`
            },
            body: JSON.stringify({
                model: OPENAI_MODEL,
                messages: [{ role: 'user', content: commonPrompt }],
                temperature: 0.1, // Very low temp for extraction
                max_tokens: 50
            }),
        }, queueOpts);

        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`OpenAI API error! status: ${response.status}. Body: ${errorBody}`);
        }
        const result = await response.json();
        if (result.choices && result.choices.length > 0 && result.choices[0].message) {
            extractedAddress = result.choices[0].message.content.trim();
        }

    } else { // Default to Ollama
        logger.info(`[Geocoding] Extracting address with Ollama model: ${OLLAMA_MODEL}`);

        const response = await llmQueue.request(`${OLLAMA_URL}/api/generate`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            model: OLLAMA_MODEL,
            prompt: commonPrompt,
            stream: false,
            // Disable chain-of-thought for reasoning models (qwen3, deepseek-r1, …).
            // Address extraction is a simple task; thinking just adds 8-15s/call
            // (which blows the timeout) and is no more accurate. Unknown to older
            // Ollama builds, which harmlessly ignore the field.
            think: false,
            // Deterministic, low-creativity decoding for reliable extraction.
            // Without this, Ollama uses the model default (~0.8) and the same
            // transcript intermittently yields "No address found".
            options: { temperature: 0, top_p: 0.1, num_predict: 800, num_ctx: llmQueue.ollamaNumCtx() }
          }),
        }, queueOpts);

        if (!response.ok) {
          throw new Error(`Ollama API error! status: ${response.status}`);
        }

        const result = await response.json();
        extractedAddress = result.response.trim();
    }

    // --- ADDED: Remove <think> block (reasoning models: qwen3, deepseek-r1, …) ---
    // Some Ollama builds also return reasoning in a separate "thinking" field and
    // leave only the answer in "response"; in that case there's nothing to strip.
    const thinkBlockRegex = /<think>[\s\S]*?<\/think>\s*/gi;
    extractedAddress = extractedAddress.replace(thinkBlockRegex, '').trim();
    // If a think block was truncated (open tag, no close), drop everything after it.
    const openThink = extractedAddress.search(/<think>/i);
    if (openThink >= 0) extractedAddress = extractedAddress.slice(0, openThink).trim();
    // --- END ADDED ---

    // Strip surrounding quotes the model sometimes adds (e.g. "7908 Cindy Lane, ...")
    // and collapse to a single line; otherwise the literal quotes break geocoding.
    extractedAddress = extractedAddress.split('\n')[0].trim();
    extractedAddress = extractedAddress.replace(/^["'`]+|["'`]+$/g, '').trim();

    logger.info(`LLM Extracted Address: \"${extractedAddress}\"`);

    if (/^no address found\.?$/i.test(extractedAddress)) {
      return null;
    }

    // --- ADDED: Check for overly generic LLM response ---
    const trimmedLlmOutput = extractedAddress.trim();
    const genericCityStatePattern = new RegExp(`^${escapeRegExp(GEOCODING_CITY)},\\s*${escapeRegExp(GEOCODING_STATE)}$`, 'i');
    const justCityPattern = new RegExp(`^${escapeRegExp(GEOCODING_CITY)}$`, 'i');

    if (genericCityStatePattern.test(trimmedLlmOutput) || justCityPattern.test(trimmedLlmOutput)) {
      logger.info(`LLM returned a generic city/state or just city: "${trimmedLlmOutput}". Treating as no address found.`);
      return null;
    }
    // --- END ADDED ---

    return extractedAddress;
  } catch (error) {
    // Check specifically for AbortError (timeout)
    if (error.name === 'AbortError') {
         logger.error(`[Geocoding] AI request timed out during address extraction: ${error.message}`);
         return null; // Return null on timeout
    }
    if (error.name === 'LlmUnavailableError') throw error; // not an answer; retried when the AI is back
    logger.error(`Error extracting address with LLM: ${error.message}`);
    return null;
  }
}

/**
 * Geocodes an address using LocationIQ's Geocoding API, filtering for specific results.
 * @param {string} address - The address query string.
 * @returns {Promise<{ lat: number, lng: number, formatted_address: string, county: string } | null>} - Geocoded data or null.
 */
async function geocodeAddress(address) {
  // 1. Input Validation
  if (!address || address.trim() === '') {
    logger.info('No address provided for geocoding.');
    return null;
  }

  // Check which geocoding provider to use
  if (geocodingProvider === 'locationiq') {
    return await geocodeAddressWithLocationIQ(address);
  } else if (geocodingProvider === 'google') {
    return await geocodeAddressWithGoogleMaps(address);
  } else {
    logger.error('No geocoding API key available');
    return null;
  }
}

// --- Search area and street list ---------------------------------------------
// Searches are limited to a box around the target counties instead of naming a
// city (appending GEOCODING_CITY sent Houston streets to "Spring" and some to
// Big Spring, TX). The street list holds real local road names from past
// geocodes, used to correct misheard streets (see src/geocoding/streets.js).

let targetViewbox = null;        // "minLon,minLat,maxLon,maxLat" for LocationIQ
let targetViewboxPromise = null;
let streetGazetteer = [];

// Every LocationIQ request takes its turn here, LOCATIONIQ_REQUESTS_PER_SEC
// apart (1 = the free plan's 60 a minute), since live calls and the AI
// catch-up geocode at the same time. A 429 waits and tries again: a second or
// minute limit holds back every request until it clears; the daily limit isn't
// retried.
let locationIqNextAt = 0;
let locationIqBlockedUntil = 0; // after a 429, nobody sends before this
let locationIqDayWarnedAt = 0;

function locationIqGapMs() {
  const n = parseFloat(process.env.LOCATIONIQ_REQUESTS_PER_SEC);
  return 1000 / (n > 0 ? n : 1);
}

async function locationIqFetch(url) {
  for (let attempt = 1; ; attempt++) {
    // Wait for a turn; a 429 meanwhile pushes everyone already waiting back too
    do {
      const now = Date.now();
      const at = Math.max(now, locationIqNextAt, locationIqBlockedUntil);
      locationIqNextAt = at + locationIqGapMs();
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
    } while (Date.now() < locationIqBlockedUntil);
    const res = await fetch(url);
    if (res.status !== 429) return res;
    const why = String(await res.clone().text().catch(() => '')).match(/rate limited (second|minute|day)/i);
    const limit = why ? why[1].toLowerCase() : 'second';
    if (limit === 'day') {
      if (Date.now() - locationIqDayWarnedAt > 3600000) {
        locationIqDayWarnedAt = Date.now();
        logger.error('[Geocoding] LocationIQ daily request limit reached; calls are posted without a location until it resets');
      }
      return res;
    }
    if (attempt >= 4) return res;
    const retryAfter = parseInt(res.headers.get('retry-after'), 10);
    const waitMs = retryAfter > 0 ? retryAfter * 1000 : (limit === 'minute' ? 30000 : 2000 * attempt);
    logger.warn(`[Geocoding] LocationIQ per-${limit} limit hit; waiting ${Math.round(waitMs / 1000)}s before trying again`);
    locationIqBlockedUntil = Math.max(locationIqBlockedUntil, Date.now() + waitMs);
  }
}

async function getTargetViewbox() {
  if (targetViewbox !== null || !LOCATIONIQ_API_KEY) return targetViewbox || null;
  if (!targetViewboxPromise) {
    targetViewboxPromise = (async () => {
      const boxes = [];
      for (const county of TARGET_COUNTIES) {
        const name = /county|parish/i.test(county) ? county : `${county} County`;
        const params = new URLSearchParams({ q: `${name}, ${GEOCODING_STATE}`, key: LOCATIONIQ_API_KEY, format: 'json', limit: '1', countrycodes: COUNTRY_CODES });
        try {
          const res = await locationIqFetch(`https://us1.locationiq.com/v1/search?${params}`);
          const data = res.ok ? await res.json() : [];
          const bb = Array.isArray(data) && data[0] && data[0].boundingbox; // [south, north, west, east]
          if (bb) boxes.push(bb.map(Number));
        } catch (e) {
          logger.warn(`[Geocoding] Could not look up the area of ${name}: ${e.message}`);
        }
      }
      if (boxes.length === 0) {
        logger.warn('[Geocoding] No target county areas found; searching without an area limit');
        targetViewbox = '';
        return null;
      }
      const pad = 0.02; // ~2 km so addresses on a county line aren't cut off
      const south = Math.min(...boxes.map((b) => b[0])) - pad, north = Math.max(...boxes.map((b) => b[1])) + pad;
      const west = Math.min(...boxes.map((b) => b[2])) - pad, east = Math.max(...boxes.map((b) => b[3])) + pad;
      targetViewbox = `${west},${south},${east},${north}`;
      logger.info(`[Geocoding] Searching within ${TARGET_COUNTIES.join(' + ')}: ${targetViewbox}`);
      return targetViewbox;
    })();
  }
  return targetViewboxPromise;
}

// Past-geocode streets, kept so the OpenStreetMap names can be added again when they arrive
let geocodedStreets = [];

/** The street list: streets from past geocodes, plus every OpenStreetMap street name with a street type. */
function mergeOsmStreets() {
  const have = new Set(geocodedStreets.map((g) => g.road.toLowerCase()));
  const extra = [];
  for (const road of osmStreets.names()) {
    if (have.has(road.toLowerCase())) continue;
    const parsed = streets.parseStreet(road);
    // "Plaistow" (no Road/Drive...) would match any "...Road" spoken; numbered roads are fine
    if (!parsed.name || (!parsed.suffix && !streets.isNumberedRoad(road))) continue;
    extra.push({ road, count: 1, parsed, key: streets.soundKey(parsed.name) });
  }
  streetGazetteer = geocodedStreets.concat(extra);
  return extra.length;
}

/**
 * Correct each misheard street in an address as spoken ("14,777 Wonderluck Drive at Shaftesbury Drive"
 * -> "14,777 Wunderlich Drive at Shaftesbury Drive"), against the street list. Streets that are already
 * real, or have no confident match, are left as heard. Returns { text, fixed: [[heard, real], ...] }.
 */
const STREET_PHRASE_RE = /\b((?:[A-Za-z][A-Za-z'-]*\s+){1,3}(?:Street|St|Road|Rd|Drive|Dr|Lane|Ln|Boulevard|Blvd|Parkway|Pkwy|Court|Ct|Circle|Cir|Trail|Trl|Way|Place|Pl|Avenue|Ave|Loop|Crossing|Terrace|Bend|Cove|Pass|Ridge|Run|Path))\b/g;
const PHRASE_LEAD = /^(?:(?:at|and|in|on|of|the|near|off|by|to|from|onto|into|eastbound|westbound|northbound|southbound|feeder|block|apartments?|unit|suite|number|cross|streets?)\s+)+/i;
function fixStreets(address) {
  const text = String(address || '');
  if (!text || !streetGazetteer.length) return { text, fixed: [] };
  const fixed = [];
  const out = text.replace(STREET_PHRASE_RE, (phrase) => {
    const lead = (phrase.match(PHRASE_LEAD) || [''])[0];
    const street = phrase.slice(lead.length);
    if (street.split(/\s+/).length < 2) return phrase;
    const c = streets.correctStreet(street, streetGazetteer);
    // the real street keeps the spoken street type ("Sweetwine Lane" is not "Sutton")
    if (!c || streets.parseStreet(c.road).suffix !== streets.parseStreet(street).suffix) return phrase;
    fixed.push([street, c.road]);
    return lead + c.road;
  });
  return { text: out, fixed };
}

/** Build the street list from addresses already geocoded and OpenStreetMap (call at startup and daily). */
function loadStreetGazetteer(db) {
  return new Promise((resolve) => {
    db.all('SELECT address FROM transcriptions WHERE address IS NOT NULL AND lat IS NOT NULL', [], (err, rows) => {
      if (err) {
        logger.warn(`[Geocoding] Could not build the street list: ${err.message}`);
        return resolve(streetGazetteer.length);
      }
      geocodedStreets = streets.buildGazetteer(rows.map((r) => r.address));
      const osmCount = mergeOsmStreets();
      logger.info(`[Geocoding] Street list: ${geocodedStreets.length} local streets from ${rows.length} past geocodes`
        + (osmCount ? ` + ${osmCount} from OpenStreetMap` : ''));
      resolve(streetGazetteer.length);
      // OpenStreetMap names in the background (saved list at once; refetched weekly, ~1 minute)
      getTargetViewbox().then((box) => osmStreets.load(box, logger).then(() => {
        const n = mergeOsmStreets();
        if (n && n !== osmCount) logger.info(`[Geocoding] Street list: ${streetGazetteer.length} streets (${n} from OpenStreetMap)`);
        return osmRoads.load(box, logger); // road shapes for intersections (saved copy at once; weekly download in tiles)
      })).catch((e) => logger.warn(`[Geocoding] OpenStreetMap streets not added: ${e.message}`));
    });
  });
}

function houseNumberOf(address) {
  const m = String(address || '').match(/^\s*(\d+)[a-z]?\s/i);
  return m ? m[1] : null;
}

async function locationIqSearch(query, viewbox) {
  const params = new URLSearchParams({
    q: query,
    key: LOCATIONIQ_API_KEY,
    format: 'json',
    addressdetails: '1',
    normalizeaddress: '1',
    countrycodes: COUNTRY_CODES,
    limit: '10',
    dedupe: '1',
  });
  if (viewbox) { params.set('viewbox', viewbox); params.set('bounded', '1'); }
  const response = await locationIqFetch(`https://us1.locationiq.com/v1/search?${params.toString()}`);
  if (response.status === 404) return []; // LocationIQ answers "no results" with 404
  if (!response.ok) {
    logger.error(`LocationIQ API error: ${response.status} ${response.statusText} for query: "${query}"`);
    return [];
  }
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

/**
 * Check one LocationIQ result. Returns { ok, reason, exactHouse, result }.
 * spokenStreet is the street as extracted (or corrected); results on another
 * street are rejected so a matching house number elsewhere can't win.
 */
function judgeLocationIqResult(result, spokenStreet, houseNumber, spokenPlace) {
  const lat = parseFloat(result.lat), lon = parseFloat(result.lon);
  const details = result.address || {};
  if (isNaN(lat) || isNaN(lon) || !result.display_name) return { ok: false, reason: 'missing coordinates' };

  const isAdmin = ['city', 'town', 'village', 'municipality', 'administrative', 'county', 'state', 'postcode'].includes(result.type);
  const isHighway = result.class === 'highway' || result.type === 'intersection';
  // normalizeaddress=1 leaves out class/type, so a named place with no street
  // ("Jesse H. Jones Park & Nature Center") also counts when its name says
  // what kind of place it is; neighborhoods and towns don't
  const isPlace = (result.class === 'place' && !isAdmin)
    || (!result.class && !!details.name && streets.placeKindWords(details.name).length > 0);
  if (!details.road && !isPlace && !isHighway) return { ok: false, reason: `too vague (${result.type || 'no street'})` };

  if (!details.county || !isTargetCounty(details.county)) {
    return { ok: false, reason: `outside target counties (${details.county || 'no county'})` };
  }
  const cityName = details.city || details.town || details.village || details.hamlet || details.municipality || '';
  if (TARGET_CITY_SET.size && !isTargetCity(cityName)) {
    return { ok: false, reason: `city "${cityName || 'unknown'}" not in TARGET_CITIES_LIST` };
  }
  const exactHouse = !!(houseNumber && details.house_number && String(details.house_number) === String(houseNumber));
  if (spokenStreet && details.road) {
    // A matching house number backs up a loose spelling match; a street-level
    // result (house number not found) has to match the name more closely.
    const needed = houseNumber && !exactHouse ? 0.95 : 0.88;
    if (!streets.roadMatches(spokenStreet, details.road, needed)) {
      return { ok: false, reason: `different street (${details.road})` };
    }
  } else if (!spokenStreet && spokenPlace) {
    // Named place or intersection: the result has to be that place / one of those streets
    const sides = spokenPlace.split(/\s+(?:&|and)\s+/i);
    // normalizeaddress=1 leaves out class/type: a street result leads with the
    // road name or a house number, a place leads with its own name
    const leading = result.display_name.split(',')[0].trim();
    const isStreetResult = result.class === 'highway'
      || (!!details.road && (leading === details.road || /^\d/.test(leading)));
    let ok;
    if (sides.length > 1) {
      // Intersection: on one of the two streets
      ok = sides.some((side) => details.road && streets.roadMatches(side, details.road));
    } else if (streets.parseStreet(spokenPlace).suffix || streets.isNumberedRoad(spokenPlace)) {
      // A street with no house number ("Spring Cypress Road"): must be that street
      ok = !!details.road && streets.roadMatches(spokenPlace, details.road, 0.95);
    } else {
      // A named place (school, store, park): the place itself, never a street
      // that shares a word with it ("Lucas Auto Care" is not Lucas Street)
      const placeName = [details.name, result.display_name.split(',')[0]].filter(Boolean).join(' ');
      ok = !isStreetResult && streets.placeMatches(spokenPlace, placeName, { areaWords: areaWords(), town: cityName });
    }
    if (!ok) return { ok: false, reason: `different place (${result.display_name.split(',')[0]})` };
  }
  return {
    ok: true,
    exactHouse,
    result: { lat, lng: lon, formatted_address: result.display_name, county: details.county },
  };
}

/** Best acceptable result for a query: exact house number first, then the geocoder's order. */
async function bestLocationIqMatch(query, spokenStreet, houseNumber, viewbox) {
  const results = await locationIqSearch(query, viewbox);
  const spokenPlace = query.split(',')[0].trim();
  const judged = results.map((r) => judgeLocationIqResult(r, spokenStreet, houseNumber, spokenPlace));
  const good = judged.filter((j) => j.ok);
  const pick = good.find((j) => j.exactHouse) || good[0];
  return { pick: pick ? pick.result : null, exactHouse: !!(pick && pick.exactHouse), judged, count: results.length };
}

/** Load the local place list for the search area (startup, then daily; refetched weekly). */
async function loadPlaceList() {
  const box = await getTargetViewbox();
  return places.load(box, logger);
}

/**
 * A place from the local list as a geocode result, after checking with a
 * LocationIQ reverse lookup that it's in the target counties and towns (the
 * list covers the search box, which reaches past them).
 */
async function placeInTargetArea(place) {
  const params = new URLSearchParams({ lat: String(place.lat), lon: String(place.lon), key: LOCATIONIQ_API_KEY, format: 'json', addressdetails: '1', normalizeaddress: '1' });
  try {
    const res = await locationIqFetch(`https://us1.locationiq.com/v1/reverse?${params}`);
    if (!res.ok) {
      logger.warn(`[Geocoding] Could not check where "${place.name}" is: LocationIQ ${res.status}`);
      return null;
    }
    const data = await res.json();
    const details = data.address || {};
    if (!details.county || !isTargetCounty(details.county)) return null;
    const cityName = details.city || details.town || details.village || details.hamlet || details.municipality || '';
    if (TARGET_CITY_SET.size && !isTargetCity(cityName)) return null;
    const shown = String(data.display_name || '');
    return {
      lat: place.lat,
      lng: place.lon,
      formatted_address: shown.startsWith(place.name) ? shown : `${place.name}, ${shown}`,
      county: details.county,
    };
  } catch (e) {
    logger.warn(`[Geocoding] Could not check where "${place.name}" is: ${e.message}`);
    return null;
  }
}

// Farm-to-market roads said by number alone ("13125 1960 Road West", "2920 Rd & Kuykendahl Rd")
function withFmRoads(address) {
  return String(address || '').replace(/(^|&\s*|\band\s+|\b\d{3,6},?\s+)(\d{3,4})\s+(?:Rd|Road)\b/gi, '$1FM $2');
}

async function geocodeAddressWithLocationIQ(address) {
  const fm = withFmRoads(address);
  if (fm !== address) { logger.info(`[Geocoding] Read as a farm-to-market road: "${address}" -> "${fm}"`); address = fm; }
  try {
    const viewbox = await getTargetViewbox();
    const spokenStreet = streets.streetOf(address);
    const houseNumber = houseNumberOf(address);

    let { pick, exactHouse, judged, count } = await bestLocationIqMatch(address, spokenStreet, houseNumber, viewbox);
    let usedQuery = address;

    // Not found as spoken: try the closest real local street (speech-to-text
    // often mishears names, e.g. "Tombo Parkway" for Tomball Parkway)
    if (!pick && spokenStreet) {
      const corrected = streets.correctStreet(spokenStreet, streetGazetteer);
      if (corrected) {
        const correctedAddress = address.replace(spokenStreet, corrected.road);
        logger.info(`[Geocoding] "${spokenStreet}" not found; trying likely street "${corrected.road}" (match ${corrected.score})`);
        ({ pick, exactHouse, judged, count } = await bestLocationIqMatch(correctedAddress, corrected.road, houseNumber, viewbox));
        usedQuery = correctedAddress;
      }
    }

    // A named place with no town ("Spring High School, TX"): LocationIQ can
    // return only other places sharing a word with it, so look again in the
    // town it names, or the default town. The search area still applies.
    const parts = address.split(',').map((p) => p.trim()).filter(Boolean);
    if (!pick && !spokenStreet && parts.length <= 2 && !/\s(&|and)\s/i.test(parts[0])) {
      for (const town of townsForPlace(parts[0])) {
        const withTown = `${parts[0]}, ${town}, ${GEOCODING_STATE}`;
        ({ pick, exactHouse, judged, count } = await bestLocationIqMatch(withTown, null, houseNumber, viewbox));
        usedQuery = withTown;
        if (pick) {
          logger.info(`[Geocoding] "${parts[0]}" found after adding the town: "${withTown}"`);
          break;
        }
      }
      // Still not found: the local place list (OpenStreetMap), which also
      // catches misheard names ("Twin Peaks Middle" -> Twin Creeks Middle School)
      if (!pick) {
        const local = places.findPlace(parts[0], { areaWords: areaWords() });
        if (local) {
          pick = await placeInTargetArea(local);
          if (pick) {
            logger.info(`[Geocoding] "${parts[0]}" ${local.corrected ? `not found; likely "${local.name}" (match ${local.score})` : `found as "${local.name}"`} in the local place list`);
          }
        }
      }
    }

    // An intersection the geocoder can't place ("Darrington Rd & Gessner Rd"): where the two
    // roads meet in the OpenStreetMap road shapes, then the usual check that it's in the area
    const corner = parts[0] && parts[0].split(/\s+(?:&|and)\s+/i);
    if (!pick && corner && corner.length === 2) {
      const meet = osmRoads.intersect(corner[0], corner[1]);
      if (meet) {
        pick = await placeInTargetArea({ name: `${meet.names[0]} & ${meet.names[1]}`, lat: meet.lat, lon: meet.lon });
        if (pick) logger.info(`[Geocoding] "${parts[0]}" placed where ${meet.names[0]} meets ${meet.names[1]} (OpenStreetMap road shapes)`);
      }
    }

    if (!pick) {
      const reasons = [...new Set(judged.map((j) => j.reason))].slice(0, 3).join('; ');
      logger.warn(`[Filter Action] No usable geocode for "${usedQuery}": ${count ? `${count} result(s) rejected (${reasons})` : 'no results in the target area'}`);
      return null;
    }
    logger.info(`Geocoded Address: "${pick.formatted_address}" with coordinates (${pick.lat}, ${pick.lng}) in ${pick.county}` +
      (houseNumber && !exactHouse ? ' (street-level, house number not found)' : ''));
    return pick;
  } catch (error) {
    logger.error(`Unexpected error in geocodeAddressWithLocationIQ for query "${address}": ${error.message}`, { stack: error.stack });
    return null;
  }
}

async function geocodeAddressWithGoogleMaps(address) {
  const endpoint = `https://maps.googleapis.com/maps/api/geocode/json`;
  // Extraction no longer guesses a city; Google has no area limit here, so
  // fall back to the default city when none was spoken ("123 Main St, TX").
  if (address.split(',').map((p) => p.trim()).filter(Boolean).length <= 2) {
    address = address.replace(new RegExp(`,\\s*${escapeRegExp(GEOCODING_STATE)}\\s*$`, 'i'), `, ${GEOCODING_CITY}, ${GEOCODING_STATE}`);
  }

  const params = new URLSearchParams({
    address: address,
    key: GOOGLE_MAPS_API_KEY,
    components: `country:${process.env.GEOCODING_COUNTRY}|administrative_area:${process.env.GEOCODING_STATE}`
  });

  try {
    const response = await fetch(`${endpoint}?${params.toString()}`);
    if (!response.ok) {
      logger.error(`Geocoding API error: ${response.status} ${response.statusText}`);
      return null;
    }

    const data = await response.json();

    if (data.status !== 'OK' || !data.results || data.results.length === 0) {
      logger.warn(`Geocoding API returned status: ${data.status} for address: "${address}"`);
      return null;
    }
    
    // Find the most specific result (preferring street_address over locality)
    const preferredTypes = ['street_address', 'premise', 'subpremise', 'route', 'intersection', 'establishment', 'point_of_interest'];
    let bestResult = null;
    
    // First try to find results with preferred types
    for (const type of preferredTypes) {
      const matchingResult = data.results.find(r => r.types.includes(type));
      if (matchingResult) {
        bestResult = matchingResult;
        break;
      }
    }
    
    // If no preferred type found, use the first result
    const result = bestResult || data.results[0];
    const { lat, lng } = result.geometry.location;
    const formatted_address = result.formatted_address;
    const resultTypes = result.types;

    // Skip generic city-level results
    if (formatted_address.match(new RegExp(`^${process.env.GEOCODING_CITY}, ${process.env.GEOCODING_STATE} \\d{5}, USA$`))) {
      logger.info(`Skipping city-level result for ${process.env.GEOCODING_CITY}: "${formatted_address}"`);
      return null;
    }

    // Skip only generic city-level results while keeping useful partial matches
    if (resultTypes.includes('locality') && resultTypes.length <= 3 && !formatted_address.includes('Caravan')) {
      logger.info(`Skipping city-level result: "${formatted_address}"`);
      return null;
    }
    
    // Check for county-level results
    if (TARGET_COUNTIES.some(county => formatted_address === `${county}, ${process.env.GEOCODING_STATE}, USA`) || 
        (resultTypes.includes('administrative_area_level_2') && resultTypes.length <= 3)) {
      logger.info(`Skipping county-level result: "${formatted_address}"`);
      return null;
    }

    // Verify that the result is in one of the target counties (normalized match).
    const countyComponent = result.address_components.find(component =>
      component.types.includes('administrative_area_level_2')
    );
    const county = countyComponent ? countyComponent.long_name : null;

    if (!county || !isTargetCounty(county)) {
      const countiesList = TARGET_COUNTIES.join(' or ');
      logger.warn(`Geocoded address "${formatted_address}" (county: ${county || 'unknown'}) is not within ${countiesList}.`);
      return null;
    }

    // Target City Filtering (only when a TARGET_CITIES_LIST is configured).
    if (TARGET_CITY_SET.size) {
      const localityComponent = result.address_components.find(component =>
        component.types.includes('locality') || component.types.includes('sublocality')
        || component.types.includes('administrative_area_level_3')
      );
      const cityName = localityComponent ? localityComponent.long_name : '';
      if (!isTargetCity(cityName)) {
        logger.warn(`Address "${formatted_address}" is in target county but city "${cityName || 'unknown'}" is not in TARGET_CITIES_LIST. Skipping (won't plot).`);
        return null;
      }
    }

    logger.info(`Geocoded Address: "${formatted_address}" with coordinates (${lat}, ${lng}) in ${county}`);
    return { lat, lng, formatted_address, county };
  } catch (error) {
    logger.error(`Error geocoding address "${address}": ${error.message}`);
    return null;
  }
}


/**
 * Hyperlinks an address within the transcript text using coordinates.
 * @param {string} transcript - The transcript text.
 * @param {string} address - The address text to find and replace.
 * @param {number} lat - Latitude.
 * @param {number} lng - Longitude.
 * @returns {string} - Transcription with hyperlinked address.
 */
function hyperlinkAddress(transcript, address, lat, lng) {
  // Use a generic Google Maps URL with coordinates for the link
  if (!address || address.trim() === '' || lat === null || lng === null) {
    return transcript;
  }

  const encodedCoords = `${lat},${lng}`;
  // Link to Google Maps centered on the coordinates
  const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodedCoords}`;

  try {
      // Use a global, case-insensitive regex to replace all instances of the plain address text
      // Escape special regex characters in the address string
      const escapedAddress = escapeRegExp(address);
      const regex = new RegExp(`\\b${escapedAddress}\\b`, 'gi');
      // Replace with Markdown link using the coordinate-based URL
      return transcript.replace(regex, `[${address}](${mapUrl})`);
  } catch (e) {
      logger.error(`Error creating regex for hyperlinking address "${address}": ${e.message}`);
      return transcript; // Return original transcript if regex fails
  }
}


/**
 * Extracts potential addresses from a transcript using local LLM. (remains the same)
 * @param {string} transcript - The transcript text.
 * @param {string} talkGroupId - The talk group ID associated with the transcript.
 * @param {string} [systemName] - Radio system label (disambiguates overlapping ids).
 * @returns {Promise<string|null>} - Extracted and completed addresses or null if none are found.
 */
/**
 * The address a transcript names, or null.
 * @param {object} [opts] { priority } for the AI queue ('low' for catching up)
 * @throws {LlmUnavailableError} when the AI is paused or not answering, so the
 *   call can be looked up again later rather than saved as "no address"
 */
async function extractAddress(transcript, talkGroupId, systemName, opts = {}) {
  // Pull per-talkgroup context (county from the imported talk_groups table),
  // preferring the system-scoped entry so overlapping ids resolve correctly.
  const sysKey = String(systemName || '').trim().toLowerCase();
  const meta = (sysKey && TALK_GROUP_META[`${sysKey}:${talkGroupId}`]) || TALK_GROUP_META[talkGroupId] || {};
  const legacyTown = TALK_GROUPS[talkGroupId]; // explicit TALK_GROUP_<id> env override (rare)

  const descriptiveTownForLog = meta.county
    ? `${meta.county}, ${GEOCODING_STATE}`
    : (legacyTown || `${TARGET_COUNTIES.join(' or ')}, ${GEOCODING_STATE}`);
  logger.info(`Extracting address for talk group ID: ${talkGroupId} (${descriptiveTownForLog})`);

  // Town used by the LLM to COMPLETE partial addresses. Only trust an explicit
  // env-provided town; a talkgroup's alpha_tag (e.g. "City PD Dispatch") is a
  // channel name, not a place, so we default to the primary GEOCODING_CITY.
  let townForLLMPrompt = GEOCODING_CITY;
  if (legacyTown &&
      !legacyTown.toLowerCase().includes('county') &&
      !legacyTown.toLowerCase().includes(' or ')) {
    townForLLMPrompt = legacyTown;
  }

  const transcriptForLLM = stripDispatchTimes(transcript);
  if (transcriptForLLM !== transcript) logger.info(`[Geocoding] Removed the dispatch time before extraction: "${transcriptForLLM.slice(0, 200)}"`);
  let extractedAddress = await extractAddressWithLLM(transcriptForLLM, townForLLMPrompt, opts);

  if (!extractedAddress) {
    return null;
  }

  // Clean up potentially messy LLM responses (remains the same)
  extractedAddress = extractedAddress
    .replace(/\([^)]*\)/g, '')
    .replace(/Note:.*$/i, '')
    .replace(/Town Not Specified/gi, GEOCODING_CITY)
    .trim();

  if (extractedAddress.split(',').length > 3 || extractedAddress.includes('\n')) {
    const firstLine = extractedAddress.split('\n')[0].trim();
    const firstPart = extractedAddress.split(',').slice(0, 3).join(',').trim();
    extractedAddress = firstLine.length < firstPart.length ? firstLine : firstPart;
    logger.warn(`Fixed malformed address response from LLM: "${extractedAddress}"`);
  }

  extractedAddress = extractedAddress.replace(/(?<=\d),(?=\d)/g, '');
  extractedAddress = extractedAddress.replace(/(?<=\d)-(?=\d)/g, '');
  extractedAddress = extractedAddress
    .replace(/\bAvenue\b/gi, 'Ave')
    .replace(/\bRoad\b/gi, 'Rd')
    .replace(/\bStreet\b/gi, 'St')
    .replace(/\bDrive\b/gi, 'Dr')
    .replace(/\bBoulevard\b/gi, 'Blvd')
    .replace(/\bLane\b/gi, 'Ln')
    .replace(/\bPlace\b/gi, 'Pl')
    .replace(/\bParkway\b/gi, 'Pkwy')
    .replace(/\bHighway\b/gi, 'Hwy');

  if (!extractedAddress.includes(GEOCODING_STATE)) {
    extractedAddress += `, ${GEOCODING_STATE}`;
  }
  extractedAddress = extractedAddress.trim();

  if (!looksLikePlausibleAddress(extractedAddress)) {
    logger.info(`Rejected implausible LLM address (no street/place structure): "${extractedAddress}"`);
    return null;
  }
  if (!addressAnchoredInTranscript(extractedAddress, transcript)) {
    logger.info(`Rejected LLM address not anchored in transcript (possible hallucination): "${extractedAddress}"`);
    return null;
  }

  // Second-pass LLM sanity check (does this address actually make sense for the
  // transcript?). A house number on a street named in the transcript is already
  // well supported, and the geocoder must then find that same street, so only
  // named places and intersections (where the model is likelier to misread
  // chatter as a location) get the extra AI request.
  const hasHouseNumberAndStreet = /^\s*\d+[a-z]?\s+\S/i.test(addressCorePart(extractedAddress))
    && !/\s(&|and)\s/i.test(addressCorePart(extractedAddress));
  if (!hasHouseNumberAndStreet) {
    const verified = await verifyAddressWithLLM(extractedAddress, transcript, opts);
    if (!verified) {
      return null;
    }
  }

  // LLM extraction log moved inside extractAddressWithLLM
  // logger.info(`Extracted Address for ID ${talkGroupId}: ${extractedAddress}`);
  return extractedAddress;
}


/**
 * Processes a transcript to extract and geocode addresses.
 * Note: Now relies on the updated geocodeAddress and hyperlinkAddress.
 * @param {string} transcript - The transcript text.
 * @param {string} talkGroupId - The talk group ID associated with the transcript.
 * @returns {Promise<{ geocodedResult: { lat: number, lng: number, formatted_address: string, county: string }, linkedTranscript: string } | null>} - Geocoded data and updated transcript or null.
 */
async function processTranscriptAndLink(transcript, talkGroupId) {
  // Verify the AI backend is reachable (only relevant for local Ollama).
  if (AI_PROVIDER.toLowerCase() === 'ollama') {
    try {
      const response = await fetch(`${OLLAMA_URL}/api/version`);
      if (!response.ok) {
        logger.error('Ollama server is not responding properly');
        return null;
      }
    } catch (error) {
      logger.error(`Ollama server connection error: ${error.message}. Make sure Ollama is running at ${OLLAMA_URL}`);
      return null;
    }
  }

  let extractedAddress;
  try {
    extractedAddress = await extractAddress(transcript, talkGroupId);
  } catch (error) {
    if (error.name !== 'LlmUnavailableError') throw error;
    logger.warn(`[Geocoding] ${error.message}`);
    return null;
  }

  if (!extractedAddress) {
    logger.info('No valid address extracted from transcript.');
    return null; // Return null if no address extracted
  }

  // Geocode the single extracted address
  const geocodeResult = await geocodeAddress(extractedAddress);

  if (geocodeResult) {
    // Hyperlink the address in the original transcript using the geocoded coordinates
    const linkedTranscript = hyperlinkAddress(transcript, geocodeResult.formatted_address, geocodeResult.lat, geocodeResult.lng);
    return { geocodedResult: geocodeResult, linkedTranscript: linkedTranscript };
  } else {
    logger.warn(`Failed to geocode extracted address: "${extractedAddress}"`);
    return null; // Return null if geocoding failed
  }
}


// Apply settings changed in .env while running (called by bot.js)
function reloadSettings(changedKeys = []) {
  readGeocodingEnv();
  hasGoogleMaps = !!GOOGLE_MAPS_API_KEY;
  hasLocationIQ = !!LOCATIONIQ_API_KEY;
  const previousProvider = geocodingProvider;
  if (changedKeys.some((k) => k === 'GOOGLE_MAPS_API_KEY' || k === 'LOCATIONIQ_API_KEY')) {
    geocodingProvider = null;
    chooseGeocodingProvider();
    if (!geocodingProvider) {
      logger.error('[Geocoding] No geocoding API key is set; keeping the previous provider');
      geocodingProvider = previousProvider;
    }
  }
  TARGET_COUNTIES = String(GEOCODING_TARGET_COUNTIES || '').split(',').map((county) => county.trim()).filter(Boolean);
  COUNTRY_CODES = GEOCODING_COUNTRY;
  TARGET_CITIES = TARGET_CITIES_LIST ? TARGET_CITIES_LIST.split(',').map((city) => city.trim()).filter(Boolean) : [];
  TARGET_COUNTY_SET = new Set(TARGET_COUNTIES.map(normalizeCounty).filter(Boolean));
  TARGET_CITY_SET = new Set(TARGET_CITIES.map(normalizePlace).filter(Boolean));
  if (changedKeys.some((k) => ['GEOCODING_TARGET_COUNTIES', 'GEOCODING_STATE', 'GEOCODING_COUNTRY', 'LOCATIONIQ_API_KEY'].includes(k))) {
    targetViewbox = null; // search area is looked up again on the next geocode
    targetViewboxPromise = null;
  }
  if (changedKeys.some((k) => k.startsWith('TALK_GROUP_'))) {
    readTalkGroupHints();
    Object.keys(TALK_GROUP_META).forEach((id) => { delete TALK_GROUP_META[id]; });
    loadTalkGroups(talkGroupDb);
  }
}

module.exports = {
  reloadSettings,
  loadStreetGazetteer,
  fixStreets,
  loadPlaceList,
  extractAddress,
  geocodeAddress,
  hyperlinkAddress, // Note: Signature changed slightly if used directly
  processTranscriptAndLink, // Renamed for clarity, returns linked text now
  processTranscript: processTranscriptAndLink, // Alias for backward compatibility
  loadTalkGroups
};