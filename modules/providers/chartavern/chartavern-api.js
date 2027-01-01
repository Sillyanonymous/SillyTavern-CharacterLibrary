// Shared CharacterTavern API utilities - used by both chartavern-provider.js and chartavern-browse.js
//
// Contains constants, fetch helpers, and text utilities for the
// character-tavern.com API.

// ========================================
// CONSTANTS
// ========================================

import { CL_HELPER_PLUGIN_BASE as CL_HELPER_CT_BASE } from '../provider-utils.js';
export { CL_HELPER_CT_BASE };

export const CT_API_BASE = 'https://character-tavern.com/api';
export const CT_SITE_BASE = 'https://character-tavern.com';
export const CT_CARDS_CDN = 'https://ct-cards.storage.character-tavern.com';

// Sort options the site's own /search/cards sort control accepts. The old REST API had different
// values (trending/oldest are gone); anything else makes the site fall back to "best".
export const CT_SORT_OPTIONS = {
    best: 'Best Match',
    most_popular: 'Most Popular',
    newest: 'Newest',
    most_likes: 'Most Liked'
};

// Old call-site sort values → the values the SvelteKit search actually understands.
const CT_SORT_MAP = {
    best: 'best',
    popular: 'popular',
    most_popular: 'popular',
    newest: 'newest',
    most_liked: 'most_liked',
    most_likes: 'most_liked',
    trending: 'best',
    oldest: 'oldest',
};

// ========================================
// SVELTEKIT __data.json DECODING
// ========================================
// character-tavern.com moved off the /api REST routes onto a SvelteKit app. Search, detail and
// the tag catalogue now arrive as `__data.json` payloads: devalue-serialised flat arrays, often
// streamed as NDJSON where `{"type":"chunk","id":N,"data":[...]}` lines resolve `["Promise", ref]`
// placeholders. The adapters below decode those payloads and rebuild the legacy field names the
// rest of the extension speaks (card.definition_*, hit.totalTokens, ...).

function devalueUnflatten(values, resolveChunk) {
    const hydrated = new Map();
    const hydrate = (ref) => {
        if (typeof ref !== 'number') return ref;
        if (hydrated.has(ref)) return hydrated.get(ref);
        const value = values[ref];
        if (value === null || typeof value !== 'object') { hydrated.set(ref, value); return value; }
        if (Array.isArray(value)) {
            if (typeof value[0] === 'string') {
                const kind = value[0];
                if (kind === 'Promise') {
                    const id = hydrate(value[1]);
                    const resolved = typeof resolveChunk === 'function' ? resolveChunk(id) : undefined;
                    hydrated.set(ref, resolved);
                    return resolved;
                }
                if (kind === 'Date') { const d = new Date(hydrate(value[1])); hydrated.set(ref, d); return d; }
                // Other reducers (Set/Map/RegExp/BigInt/Object) don't appear in these payloads; fall
                // through so an unexpected one is still readable as its inner value/array.
                if (value.length === 2 && value[1] !== undefined) {
                    const inner = hydrate(value[1]);
                    hydrated.set(ref, inner);
                    return inner;
                }
            }
            const arr = [];
            hydrated.set(ref, arr);
            for (const item of value) arr.push(hydrate(item));
            return arr;
        }
        const obj = {};
        hydrated.set(ref, obj);
        for (const key in value) obj[key] = hydrate(value[key]);
        return obj;
    };
    return hydrate(0);
}

/**
 * Decode a SvelteKit `__data.json` body (single JSON document or streamed NDJSON) and return every
 * decoded data-node root, in payload order. Chunk lines are decoded first so Promise placeholders
 * in the nodes resolve to their streamed values.
 * @param {string} text
 * @returns {Array<Object>} decoded roots
 */
export function decodeSvelteKitData(text) {
    const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
        try { parsed.push(JSON.parse(line)); } catch { /* skip malformed line */ }
    }
    const chunks = new Map();
    // Two passes: a chunk can reference another chunk's id, so re-decode once all ids are known.
    for (let pass = 0; pass < 2; pass++) {
        for (const doc of parsed) {
            if (doc?.type !== 'chunk' || !Array.isArray(doc.data)) continue;
            try { chunks.set(doc.id, devalueUnflatten(doc.data, (id) => chunks.get(id))); } catch { /* keep previous */ }
        }
    }
    const roots = [];
    for (const doc of parsed) {
        if (doc?.type !== 'data' || !Array.isArray(doc.nodes)) continue;
        for (const node of doc.nodes) {
            if (node?.type !== 'data' || !Array.isArray(node.data)) continue;
            try {
                const root = devalueUnflatten(node.data, (id) => chunks.get(id));
                if (root && typeof root === 'object') roots.push(root);
            } catch { /* skip undecodable node */ }
        }
    }
    return roots;
}

function findDecodedRoot(text, predicate) {
    for (const root of decodeSvelteKitData(text)) {
        try { if (predicate(root)) return root; } catch { /* keep looking */ }
    }
    return null;
}

/** Rebuild the legacy search-hit shape from a SvelteKit search row. */
function adaptCtSearchHit(hit) {
    const tokens = Number(hit?.permanentTokens) || 0;
    const author = hit?.author || (hit?.path ? String(hit.path).split('/')[0] : '');
    return {
        id: hit?.id || null,
        path: hit?.path || '',
        name: hit?.name || '',
        author,
        author_username: author,
        tagline: hit?.tagline || '',
        permanentTokens: tokens,
        totalTokens: tokens,
        contentWarnings: Array.isArray(hit?.contentWarnings) ? hit.contentWarnings : [],
        // The new index row only carries the fields above; the detail fetch backfills the rest
        // when the preview opens. Defaults keep the old consumers safe in the meantime.
        tags: [],
        pageDescription: '',
        likes: 0,
        downloads: 0,
        hasLorebook: false,
        isOC: false,
        isNSFW: false,
        alternativeFirstMessage: [],
        createdAt: 0,
    };
}

/** Rebuild the legacy detail `card` shape from a decoded character page payload. */
function adaptCtDetail(root) {
    const c = root?.character || {};
    const tags = Array.isArray(root?.tags) ? root.tags.filter(Boolean) : [];
    const likes = Number(root?.likesData?.likeCount) || 0;
    const alt = Array.isArray(root?.alternativeGreetings) ? root.alternativeGreetings.filter(Boolean) : [];
    const desc = c.description || '';
    const def = {
        description: c.definition_character_description || '',
        personality: c.definition_personality || '',
        scenario: c.definition_scenario || '',
        first_message: c.definition_first_message || '',
        example_messages: c.definition_example_messages || '',
        system_prompt: c.definition_system_prompt || '',
        post_history_prompt: c.definition_post_history_prompt || '',
    };
    const tokenTotal = Number(c.tokenTotal) || 0;
    return {
        id: c.id || null,
        path: c.path || null,
        name: c.name || '',
        inChatName: c.inChatName || '',
        author: root?.authorUsername || c.authorId || '',
        author_username: root?.authorUsername || '',
        authorId: c.authorId || null,
        authorInfo: root?.authorInfo || null,
        tagline: c.tagline || '',
        description: desc,
        pageDescription: desc,
        isNSFW: !!c.isNSFW,
        isOC: !!c.isOC,
        visibility: c.visibility || null,
        createdAt: c.createdAt || null,
        lastUpdatedAt: c.lastUpdatedAt || null,
        lorebookId: c.lorebookId ?? null,
        hasLorebook: c.lorebookId != null,
        tags,
        likes,
        likesData: root?.likesData || null,
        downloads: Number(c.analytics_chats) || 0,
        analytics_chats: Number(c.analytics_chats) || 0,
        analytics_messages: Number(c.analytics_messages) || 0,
        analytics_downloads: null, // site no longer exposes downloads
        totalTokens: tokenTotal,
        tokenTotal,
        tokenDescription: Number(c.tokenDescription) || 0,
        tokenPersonality: Number(c.tokenPersonality) || 0,
        tokenScenario: Number(c.tokenScenario) || 0,
        tokenMesExample: Number(c.tokenMesExample) || 0,
        tokenFirstMes: Number(c.tokenFirstMes) || 0,
        tokenSystemPrompt: Number(c.tokenSystemPrompt) || 0,
        tokenPostHistoryInstructions: Number(c.tokenPostHistoryInstructions) || 0,
        // Legacy snake_case definition fields (used by the preview + V2 builder)
        definition_character_description: def.description,
        definition_personality: def.personality,
        definition_scenario: def.scenario,
        definition_first_message: def.first_message,
        definition_example_messages: def.example_messages,
        definition_system_prompt: def.system_prompt,
        definition_post_history_prompt: def.post_history_prompt,
        // CamelCase aliases the older search-hit builders and preview code read
        characterDefinition: def.description,
        characterPersonality: def.personality,
        characterScenario: def.scenario,
        characterFirstMessage: def.first_message,
        characterExampleMessages: def.example_messages,
        characterPostHistoryPrompt: def.post_history_prompt,
        characterSystemPrompt: def.system_prompt,
        characterDescription: desc,
        alternativeFirstMessage: alt,
    };
}

// ========================================
// NETWORK (shared)
// ========================================

import { fetchWithProxy } from '../provider-utils.js';
export { fetchWithProxy };

// ========================================
// AUTH - cl-helper cookie session
// ========================================

let ctSessionActive = false;

/**
 * Check if the cl-helper plugin is reachable.
 * @param {Function} apiRequest - CoreAPI.apiRequest
 * @returns {Promise<boolean>}
 */
export async function checkCtPluginAvailable(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/health`);
        if (!resp.ok) return false;
        const data = await resp.json();
        return data?.ok === true;
    } catch {
        return false;
    }
}

/**
 * Check if a CT session is active in cl-helper.
 * @param {Function} apiRequest - CoreAPI.apiRequest
 * @returns {Promise<boolean>}
 */
export async function checkCtSession(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-session`);
        if (!resp.ok) return false;
        const data = await resp.json();
        ctSessionActive = data?.active === true;
        return ctSessionActive;
    } catch {
        ctSessionActive = false;
        return false;
    }
}

/**
 * Store cookies in cl-helper for proxied CT requests.
 * @param {Function} apiRequest
 * @param {string} cookieString - Raw cookie header value (e.g. "session=abc123")
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function ctSetCookie(apiRequest, cookieString) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-set-cookie`, 'POST', {
            cookie: cookieString,
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { ok: false, error: `Server returned ${resp.status}: ${text.substring(0, 100)}` };
        }
        const data = await resp.json();
        if (data?.ok) {
            ctSessionActive = true;
            return { ok: true };
        }
        return { ok: false, error: data?.error || 'Failed to store cookies' };
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/**
 * Validate stored CT cookies by making a test request through cl-helper.
 * Clears session state if cookies are expired/invalid.
 * @param {Function} apiRequest
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function ctValidateSession(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-validate`);
        // Client-side failures never judged the cookie, so they are transient by construction
        if (!resp.ok) return { valid: false, transient: true, reason: 'validation request failed' };
        const data = await resp.json();
        if (!data?.valid) {
            ctSessionActive = false;
        }
        return data;
    } catch {
        ctSessionActive = false;
        return { valid: false, transient: true, reason: 'network error' };
    }
}

/**
 * Log out from CharacterTavern via cl-helper.
 * @param {Function} apiRequest
 */
export async function ctLogout(apiRequest) {
    try {
        await apiRequest(`${CL_HELPER_CT_BASE}/ct-logout`, 'POST');
    } catch { /* ignore */ }
    ctSessionActive = false;
}

/** @returns {boolean} */
export function isCtSessionActive() {
    return ctSessionActive;
}

/**
 * Richer session read: the last-known rolling expiry cl-helper snapshotted from CT's
 * Set-Cookie. Purely a stored-state read (no CT request), so it never slides the window.
 * @param {Function} apiRequest
 * @returns {Promise<{active: boolean, expires: number|null}>} expires in ms epoch
 */
export async function fetchCtSessionInfo(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-session`);
        if (!resp.ok) return { active: false, expires: null };
        const data = await resp.json();
        ctSessionActive = data?.active === true;
        return { active: ctSessionActive, expires: data?.expires ?? null };
    } catch {
        return { active: false, expires: null };
    }
}

// One /health probe per session backing ctFetch's transport choice; concurrent callers share it.
let _ctHelperProbe = null;

function ctHelperAvailable(apiRequest) {
    if (!apiRequest) return Promise.resolve(false);
    if (!_ctHelperProbe) _ctHelperProbe = checkCtPluginAvailable(apiRequest);
    return _ctHelperProbe;
}

/**
 * Fetch a CT API URL, routing through cl-helper's /ct-proxy whenever cl-helper is available.
 * @param {string} url - Full CT API URL (e.g. https://character-tavern.com/api/search/cards?...)
 * @param {Function} [apiRequest] - CoreAPI.apiRequest (required for proxied requests)
 * @returns {Promise<Response>}
 */
async function ctFetch(url, apiRequest) {
    // /ct-proxy is preferred even with NO session, not just for the cookie: ST's /proxy/ forwards
    // the browser's Accept-Encoding (modern Chrome/Firefox advertise zstd), CT's edge then answers
    // zstd, and STs node-fetch pipe can neither decompress it nor forward the Content-Encoding
    // header, so the browser receives undecodable bytes. /ct-proxy negotiates only encodings its
    // runtime can decode, so its responses always arrive readable.
    if (apiRequest && (ctSessionActive || await ctHelperAvailable(apiRequest))) {
        const path = url.replace(CT_SITE_BASE, '');
        return apiRequest(`${CL_HELPER_CT_BASE}/ct-proxy${path}`);
    }
    return fetchWithProxy(url);
}

// ========================================
// API FUNCTIONS
// ========================================

/**
 * Search characters via /api/search/cards
 * @param {Object} opts
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for authenticated proxy
 * @returns {Promise<{hits: Array, totalHits: number, totalPages: number, page: number}>}
 */
export async function searchCards(opts = {}, apiRequest) {
    const {
        query = '',
        sort = 'most_popular',
        page = 1,
        tags = '',
        excludeTags = '',
        minimumTokens,
        maximumTokens,
        hasLorebook,
        isOC,
        nsfw = true
    } = opts;

    // SvelteKit search endpoint (the old /api/search/cards route is gone - see decodeSvelteKitData).
    const params = new URLSearchParams();
    params.set('query', query);
    params.set('sort', CT_SORT_MAP[sort] || 'best');
    params.set('page', String(page));
    if (tags) params.set('tags', tags);

    // NSFW handling uses exclude_tags, same as before: the site indexes it as a tag.
    const excl = excludeTags ? excludeTags.split(',').map(t => t.trim()).filter(Boolean) : [];
    if (!nsfw && !excl.some(t => t.toLowerCase() === 'nsfw')) excl.push('nsfw');
    if (excl.length > 0) params.set('exclude_tags', excl.join(','));

    if (minimumTokens != null && minimumTokens > 0) params.set('minimum_tokens', String(minimumTokens));
    if (maximumTokens != null && maximumTokens > 0) params.set('maximum_tokens', String(maximumTokens));
    if (hasLorebook != null) params.set('hasLorebook', String(!!hasLorebook));
    if (isOC != null) params.set('isOC', String(!!isOC));

    const url = `${CT_SITE_BASE}/search/cards/__data.json?${params}`;
    const resp = await ctFetch(url, apiRequest);
    if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`CT search returned HTTP ${resp.status}${text ? ': ' + text.slice(0, 160) : ''}`);
    }
    const bodyText = await resp.text();
    const root = findDecodedRoot(bodyText, r => r?.searchResults && Array.isArray(r.searchResults.hits));
    if (!root) throw new Error('CT search returned an unexpected response');
    const sr = root.searchResults;

    return {
        hits: (sr.hits || []).map(adaptCtSearchHit),
        totalHits: Number(sr.totalHits) || 0,
        totalPages: Number(sr.totalPages) || 1,
        page: Number(sr.page) || Number(page) || 1,
        hitsPerPage: Number(sr.hitsPerPage) || 30,
        query: sr.query || query,
    };
}

/**
 * Fetch full character details via the SvelteKit detail payload.
 * `__data.json` for /character/{author}/{slug}, decoded and mapped back onto the old `card` shape.
 * @param {string} author
 * @param {string} slug
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for authenticated proxy
 * @returns {Promise<Object>} { card: {...}, ownerCTId: ... }
 */
export async function fetchCharacterDetail(author, slug, apiRequest) {
    const url = `${CT_SITE_BASE}/character/${encodeURIComponent(author)}/${encodeURIComponent(slug)}/__data.json`;
    const resp = await ctFetch(url, apiRequest);
    if (!resp.ok) {
        throw new Error(`CT detail returned HTTP ${resp.status}`);
    }
    const bodyText = await resp.text();
    const root = findDecodedRoot(bodyText, r => r?.character && typeof r.character === 'object' && (r.character.id || r.character.path));
    if (!root) throw new Error('CT detail returned an unexpected response');
    return { card: adaptCtDetail(root), ownerCTId: root.authorUserId || null };
}

/**
 * Fetch the tag catalogue from the SvelteKit /tags payload.
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for the cl-helper transport
 * @returns {Promise<Array<{tag: string, label: string, count: number}>>}
 */
export async function fetchTopTags(apiRequest) {
    const url = `${CT_SITE_BASE}/tags/__data.json`;
    const resp = await ctFetch(url, apiRequest);
    if (!resp.ok) throw new Error(`Top tags fetch failed (${resp.status})`);
    const bodyText = await resp.text();
    // The /tags page payload carries `tagPages: [{ slug, name, tags[], count }]`.
    const root = findDecodedRoot(bodyText, r => Array.isArray(r?.tagPages));
    if (!root) throw new Error('Top tags response could not be read');
    return root.tagPages
        .filter(t => t && t.slug)
        .map(t => ({ tag: t.slug, label: t.name || t.slug, count: Number(t.count) || 0 }))
        .sort((a, b) => b.count - a.count);
}

// ========================================
// URL / PATH HELPERS
// ========================================

/**
 * Card image URL. CT moved cards to the storage host and dropped the /cdn-cgi/image resize (404s there now), so this serves the full image direct; browsers get webp via content negotiation.
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getAvatarUrl(path) {
    return `${CT_CARDS_CDN}/${path}.png`;
}

/**
 * Build full-size card PNG URL (for download / import).
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getCardPngUrl(path) {
    return `${CT_CARDS_CDN}/${path}.png`;
}

/**
 * Build the web page URL for a character.
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getCharacterPageUrl(path) {
    return `${CT_SITE_BASE}/character/${path}`;
}

/**
 * Parse a character-tavern.com URL into author/slug path.
 * Accepts: https://character-tavern.com/character/author/slug
 * @param {string} url
 * @returns {string|null} "author/slug" or null
 */
export function parseCharacterUrl(url) {
    if (!url) return null;
    try {
        const u = new URL(url.startsWith('http') ? url : `https://${url}`);
        if (!/^(www\.)?character-tavern\.com$/i.test(u.hostname)) return null;
        const match = u.pathname.match(/^\/character\/([^/]+)\/([^/]+)/);
        if (match) return `${match[1]}/${match[2]}`;
    } catch { /* ignore */ }
    return null;
}

// ========================================
// TEXT UTILITIES (shared + local)
// ========================================

export { slugify, stripHtml, formatNumber } from '../provider-utils.js';

/**
 * The clean character name. CT's `name` is the listing title ("Shy Cousin") while `inChatName`
 * carries the plain name ("Elara"), the same split Wyvern and JanitorAI have. Nullable, and real
 * data carries trailing spaces, so trim. Both search hits and the detail card have both fields.
 * @param {Object} apiData - CT card object (detail card or search hit)
 * @returns {string}
 */
export function getCtCharName(apiData) {
    return (apiData?.inChatName || '').trim() || apiData?.name || 'Unknown';
}

/**
 * Normalize tags into an array of strings.
 * CT API returns tags as an array; handles legacy space-separated strings too.
 */
export function parseTags(tags) {
    if (!tags) return [];
    if (Array.isArray(tags)) return tags.filter(Boolean);
    if (typeof tags === 'string') return tags.split(/\s+/).filter(Boolean);
    return [];
}
