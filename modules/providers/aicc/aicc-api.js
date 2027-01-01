// AICharacterCards API client (aicharactercards.com)
//
// Public JSON API (the same one the site's own search page calls):
//   GET https://api.aicharactercards.com/api/cards?skip=0&limit=24&search=<q>&orderBy=relevance|downloads|createdAt&tags=<id,id>&nsfw=false
//   GET https://api.aicharactercards.com/api/cards/<id>        -> metadata + versions[].fileUrl (PNG)
//
// The JSON API answers without Access-Control-Allow-Origin, so every JSON call is relayed
// server-side through cl-helper's allowlisted /aicc-proxy route. Card images and PNG files on
// the same host are served WITH `Access-Control-Allow-Origin: *` and
// `Cross-Origin-Resource-Policy: cross-origin`, so binaries load straight from the browser
// (no relay and no download rate limit; /api/cards/<id>/download is the rate-limited route the
// site's own download button uses, and we intentionally avoid it).

import { CL_HELPER_PLUGIN_BASE } from '../provider-utils.js';

export const AICC_API_BASE = 'https://api.aicharactercards.com';
export const AICC_SITE_BASE = 'https://aicharactercards.com';

let _apiRequest = null;
let _debugLog = null;

export function initAiccApi(deps) {
    _apiRequest = deps.apiRequest || null;
    _debugLog = deps.debugLog || null;
}

function debugLog(...args) { _debugLog?.(...args); }

export const aiccMetadataCache = new Map();

// Parsed card cache: id -> Promise<{ card, buffer, detail }>. Keeps the downloaded PNG in memory
// so the preview and the import reuse one download (the PNGs can be several MB) and the preview
// can show the real card fields (description / first message / greetings / ...) before importing.
export const aiccCardCache = new Map();
const AICC_CARD_CACHE_MAX = 3;

// ── URL helpers ──────────────────────────────────────────

export function aiccIdFromFullPath(fullPath) {
    const s = String(fullPath ?? '').trim();
    return s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
}

export function aiccCardPageUrl(id) {
    return `${AICC_SITE_BASE}/cards/${encodeURIComponent(String(id))}`;
}

export function aiccImageUrl(imagePath) {
    if (!imagePath) return '';
    if (/^https?:\/\//i.test(imagePath)) return imagePath;
    return `${AICC_API_BASE}${imagePath.startsWith('/') ? '' : '/'}${imagePath}`;
}

export function aiccThumbUrl(hit) {
    return hit ? aiccImageUrl(hit.imageUrl || '') : '';
}

export function aiccPngUrl(detail) {
    const versions = Array.isArray(detail?.versions) ? detail.versions : [];
    const current = versions.find(v => v?.isCurrent) || versions[0];
    return current?.fileUrl ? aiccImageUrl(current.fileUrl) : '';
}

// ── JSON fetch (via cl-helper) ───────────────────────────

export async function aiccFetchJson(apiPath, { timeoutMs = 45000 } = {}) {
    const path = String(apiPath || '');
    if (!path.startsWith('/api/')) throw new Error('AICharacterCards request failed: invalid API path');
    if (!_apiRequest) throw new Error('SillyTavern API not available');
    let resp;
    try {
        resp = await _apiRequest(`${CL_HELPER_PLUGIN_BASE}/aicc-proxy`, 'POST', { path }, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
        throw new Error(`AICharacterCards request failed: ${e?.message || 'network error'}`);
    }
    if (resp?.status === 404) {
        throw new Error('cl-helper plugin is not installed/enabled — AICharacterCards needs its /aicc-proxy relay');
    }
    let body = null;
    try { body = await resp.json(); } catch { /* not JSON */ }
    if (!resp?.ok) {
        throw new Error(`AICharacterCards: ${body?.message || body?.error || `HTTP ${resp?.status}`}`);
    }
    return body;
}

export async function fetchAiccCards({ q = '', sort = 'relevance', tags = [], nsfw = false, limit = 48, skip = 0 } = {}) {
    const params = new URLSearchParams();
    params.set('skip', String(Math.max(0, skip)));
    params.set('limit', String(limit));
    params.set('search', q || '');
    const sortMap = { relevance: 'relevance', downloads: 'downloads', newest: 'createdAt', createdAt: 'createdAt' };
    params.set('orderBy', sortMap[sort] || 'relevance');
    if (Array.isArray(tags) && tags.length) params.set('tags', tags.join(','));
    if (nsfw === false) params.set('nsfw', 'false');
    const data = await aiccFetchJson(`/api/cards?${params.toString()}`);
    const results = Array.isArray(data?.data) ? data.data : [];
    const total = data?.pagination?.total ?? results.length;
    return { results, total };
}

export async function fetchAiccCardDetail(id) {
    const key = String(id);
    if (aiccMetadataCache.has(key)) return aiccMetadataCache.get(key);
    const detail = await aiccFetchJson(`/api/cards/${encodeURIComponent(key)}`);
    aiccMetadataCache.set(key, detail);
    return detail;
}

// ── Binary download (direct from static host) ────────────

export async function fetchAiccPngFromUrl(url, { timeoutMs = 120000 } = {}) {
    if (!url) return null;
    try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!resp.ok) { debugLog('[AICharacterCards] PNG fetch', resp.status, url); return null; }
        return await resp.arrayBuffer();
    } catch (e) {
        debugLog('[AICharacterCards] PNG fetch failed:', e.message);
        return null;
    }
}

// ── PNG card parsing ─────────────────────────────────────

function readPngTextChunks(buffer) {
    const out = [];
    try {
        const bytes = new Uint8Array(buffer);
        if (bytes.length < 8) return out;
        const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return out;
        const dv = new DataView(buffer);
        const td = new TextDecoder('utf-8');
        let off = 8;
        while (off + 8 <= bytes.length) {
            const len = dv.getUint32(off);
            const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
            const dataStart = off + 8;
            if (dataStart + len > bytes.length) break;
            if (type === 'tEXt') {
                const data = bytes.subarray(dataStart, dataStart + len);
                const sep = data.indexOf(0);
                if (sep > 0) {
                    out.push({ key: td.decode(data.subarray(0, sep)), value: td.decode(data.subarray(sep + 1)) });
                }
            }
            off = dataStart + len + 4;
        }
    } catch (e) {
        debugLog('[AICharacterCards] PNG chunk parse failed:', e.message);
    }
    return out;
}

function decodeCardChunk(value) {
    const tries = [];
    const b64 = String(value || '').trim();
    if (b64) {
        try {
            const bin = atob(b64);
            const u8 = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
            tries.push(new TextDecoder('utf-8').decode(u8));
        } catch { /* not base64 */ }
        tries.push(b64);
    }
    for (const t of tries) {
        try {
            const j = JSON.parse(t);
            if (j && typeof j === 'object') return j;
        } catch { /* next */ }
    }
    return null;
}

/** Flatten an arbitrary JSON value into readable text (AICC-Chat structured fields → prompt text). */
function flattenText(v, depth = 0) {
    if (v == null || depth > 4) return '';
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map(x => flattenText(x, depth + 1)).filter(Boolean).join('\n');
    if (typeof v === 'object') {
        return Object.entries(v)
            .filter(([k]) => k !== 'aicc-site-card-id')
            .map(([k, val]) => {
                const s = flattenText(val, depth + 1);
                return s ? `${k.replace(/_/g, ' ')}: ${s}` : '';
            })
            .filter(Boolean)
            .join('\n');
    }
    return '';
}

/** Convert an AICC-Chat structured V3 card (general_description / personality.core / dialogue.greetings) to V2. */
function convertAiccChatFormat(data) {
    const dialogue = data.dialogue || {};
    const prompts = data.prompts || {};
    const world = data.world || {};
    const meta = data.metadata || {};

    const greetings = (Array.isArray(dialogue.greetings) ? dialogue.greetings : []).map(s => String(s || '')).filter(Boolean);
    const groupGreetings = (Array.isArray(dialogue.group_only_greetings) ? dialogue.group_only_greetings : []).map(s => String(s || '')).filter(Boolean);
    const examples = Array.isArray(dialogue.dialogue_examples) ? dialogue.dialogue_examples : [];

    const description = [data.general_description, data.appearance].map(s => String(s || '').trim()).filter(Boolean).join('\n\n');
    const scenario = [data.world_setting_context, data.background_history].map(s => String(s || '').trim()).filter(Boolean).join('\n\n');
    const personality = data.personality ? flattenText(data.personality) : '';

    let characterBook;
    const entries = Array.isArray(world.worldbook_entries) ? world.worldbook_entries : [];
    if (entries.length) {
        characterBook = {
            name: world.worldbook_name || `${data.name || 'Character'} Lorebook`,
            entries: entries.map((e, idx) => {
                const entry = e && typeof e === 'object' ? e : { content: String(e || '') };
                return {
                    id: idx,
                    keys: entry.keys || entry.keywords || entry.triggers || [],
                    secondary_keys: [],
                    comment: entry.comment || entry.name || '',
                    content: entry.content || entry.text || '',
                    constant: !!entry.constant,
                    selective: false,
                    insertion_order: entry.insertion_order ?? entry.order ?? 100,
                    enabled: entry.enabled !== false,
                    position: 'before_char',
                };
            }),
        };
    }

    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: String(data.name || '').trim(),
            description,
            personality,
            scenario,
            first_mes: greetings[0] || '',
            mes_example: examples.map(x => flattenText(x)).filter(Boolean).join('\n<START>\n'),
            creator_notes: String(meta.notes || ''),
            system_prompt: String(prompts.system_prompt || ''),
            post_history_instructions: String(prompts.post_history_instructions || ''),
            alternate_greetings: [...greetings.slice(1), ...groupGreetings],
            tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
            creator: String(meta.creator || ''),
            character_version: String(meta.version ?? '1.0'),
            extensions: {},
            ...(characterBook ? { character_book: characterBook } : {}),
        },
    };
}

function normalizeV2Card(raw) {
    const data = raw?.data && typeof raw.data === 'object' ? { ...raw.data } : { ...raw };
    if (!Array.isArray(data.alternate_greetings)) {
        data.alternate_greetings = data.alternate_greetings ? [String(data.alternate_greetings)] : [];
    }
    if (!Array.isArray(data.tags)) data.tags = data.tags ? [String(data.tags)] : [];
    if (!data.extensions || typeof data.extensions !== 'object') data.extensions = {};
    for (const k of ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version']) {
        if (typeof data[k] !== 'string') data[k] = data[k] == null ? '' : String(data[k]);
    }
    return { spec: 'chara_card_v2', spec_version: '2.0', data };
}

/**
 * Parse an AICharacterCards PNG and return { card, format } where card is a V2 object.
 * Handles both ST-format cards (chara/ccv3 with description/first_mes/...) and the
 * site's structured AICC-Chat V3 cards (general_description / personality.core / dialogue.greetings).
 */
export function parseAiccPngCard(buffer) {
    if (!buffer) return null;
    const chunks = readPngTextChunks(buffer);
    const decoded = {};
    for (const c of chunks) {
        if (c.key === 'ccv3' || c.key === 'chara') {
            const j = decodeCardChunk(c.value);
            if (j) decoded[c.key] = j;
        }
    }
    const candidates = [decoded.ccv3, decoded.chara].filter(Boolean);
    if (!candidates.length) return null;

    for (const raw of candidates) {
        const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
        const hasStdFields = ['description', 'first_mes', 'personality', 'scenario', 'mes_example']
            .some(k => typeof data[k] === 'string' && data[k].trim().length > 0);
        if (hasStdFields) return { card: normalizeV2Card(raw), format: 'st' };
    }
    // No standard V2 fields → try the structured AICC-Chat layout
    for (const raw of candidates) {
        const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
        if (data.general_description || data.dialogue || data.personality?.core) {
            return { card: convertAiccChatFormat(data), format: 'aicc' };
        }
    }
    return null;
}

/**
 * Build a complete V2 character card from the API detail + the downloaded PNG.
 * Returns null when the PNG has no usable card data.
 */
export function buildAiccCharacterCard(detail, pngBuffer) {
    const parsed = parseAiccPngCard(pngBuffer);
    if (!parsed?.card) return null;
    const card = parsed.card;
    const data = card.data;
    const detailTags = Array.isArray(detail?.tags) ? detail.tags.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : [];
    if (!data.name) data.name = String(detail?.title || '').trim();
    if (!data.creator) data.creator = String(detail?.author || '').trim();
    if (!data.tags?.length && detailTags.length) data.tags = detailTags;
    if (!data.creator_notes) data.creator_notes = String(detail?.excerpt || '').trim();
    data.extensions = data.extensions || {};
    data.extensions.aicc = {
        ...(data.extensions.aicc || {}),
        card_id: String(detail?.id ?? ''),
        source_format: parsed.format,
    };
    return card;
}

/**
 * Load and parse a card's PNG once (cached). Returns { card, buffer, detail }.
 * Used by both the preview modal and the import so a card is downloaded only once per session.
 */
export async function loadAiccCard(id) {
    const key = String(id);
    if (aiccCardCache.has(key)) return aiccCardCache.get(key);
    const pending = (async () => {
        const detail = await fetchAiccCardDetail(key);
        const pngUrl = aiccPngUrl(detail);
        if (!pngUrl) throw new Error('No card file available on AICharacterCards');
        const buffer = await fetchAiccPngFromUrl(pngUrl);
        if (!buffer) throw new Error('Could not download the card PNG');
        const card = buildAiccCharacterCard(detail, buffer);
        if (!card || !card.data?.name) throw new Error('The downloaded PNG has no embedded character card data');
        return { card, buffer, detail };
    })();
    aiccCardCache.set(key, pending);
    pending.catch(() => { if (aiccCardCache.get(key) === pending) aiccCardCache.delete(key); });
    // Prune the oldest entries so a browsing session does not hold many MB of PNGs.
    while (aiccCardCache.size > AICC_CARD_CACHE_MAX) {
        const oldest = aiccCardCache.keys().next().value;
        if (oldest === key) break;
        aiccCardCache.delete(oldest);
    }
    return pending;
}
