// AICharacterCards Provider - character source backed by aicharactercards.com

import { ProviderBase } from '../provider-interface.js';
import CoreAPI from '../../core-api.js';
import { assignGalleryId, importFromPng, slugify } from '../provider-utils.js';
import aiccBrowseView, { markAiccCardImported } from './aicc-browse.js';
import {
    initAiccApi,
    aiccIdFromFullPath,
    aiccCardPageUrl,
    aiccThumbUrl,
    aiccPngUrl,
    fetchAiccCards,
    fetchAiccCardDetail,
    fetchAiccPngFromUrl,
    buildAiccCharacterCard,
    aiccMetadataCache,
} from './aicc-api.js';

let api = null;

// Cached raw detail from fetchLinkStats - reused by getCachedLinkNode
let _cachedLinkNode = null;

class AiccProvider extends ProviderBase {
    // ── Identity ────────────────────────────────────────────

    get id() { return 'aicc'; }
    get name() { return 'AICharacterCards'; }
    get icon() { return 'fa-solid fa-address-card'; }
    // Site favicon is a plain 32x32 .ico with no CORP header, so it loads directly as <img>.
    get iconUrl() { return 'https://aicharactercards.com/favicon.ico'; }
    get browseView() { return aiccBrowseView; }

    // ── Lifecycle ───────────────────────────────────────────

    async init(coreAPI) {
        super.init(coreAPI);
        api = coreAPI;
        initAiccApi({ debugLog: coreAPI.debugLog, apiRequest: coreAPI.apiRequest });
        // Exposed for the browse modal import button
        window.aiccImportCharacter = (fullPath, hitData, options) =>
            this.importCharacter(fullPath, hitData, options);
    }

    async activate(container, options = {}) {
        aiccBrowseView.activate(container, options);
    }

    deactivate() {
        aiccBrowseView.deactivate();
    }

    // ── View ────────────────────────────────────────────────

    get hasView() { return true; }

    renderFilterBar() { return aiccBrowseView.renderFilterBar(); }
    renderView() { return aiccBrowseView.renderView(); }
    renderModals() { return aiccBrowseView.renderModals(); }

    // ── Character Linking ───────────────────────────────────

    getLinkInfo(char) {
        if (!char) return null;
        const ext = char.data?.extensions?.aicc;
        if (!ext?.card_id) return null;
        return {
            providerId: 'aicc',
            id: String(ext.card_id),
            fullPath: String(ext.card_id),
            linkedAt: ext.linkedAt || null,
        };
    }

    setLinkInfo(char, linkInfo) {
        if (!char) return;
        if (!char.data) char.data = {};
        if (!char.data.extensions) char.data.extensions = {};
        if (linkInfo) {
            const existing = char.data.extensions.aicc || {};
            char.data.extensions.aicc = {
                ...existing,
                card_id: String(linkInfo.fullPath || linkInfo.id || ''),
                linkedAt: linkInfo.linkedAt || new Date().toISOString(),
            };
        } else {
            delete char.data.extensions.aicc;
        }
    }

    getCharacterUrl(linkInfo) {
        if (!linkInfo?.fullPath && !linkInfo?.id) return null;
        return aiccCardPageUrl(linkInfo.fullPath || linkInfo.id);
    }

    openLinkUI(char) {
        CoreAPI.openProviderLinkModal?.(char);
    }

    // ── Remote Data ─────────────────────────────────────────

    async fetchMetadata(fullPath) {
        const id = aiccIdFromFullPath(fullPath);
        const detail = await fetchAiccCardDetail(id);
        if (!detail) return null;
        const tags = Array.isArray(detail.tags) ? detail.tags.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : [];
        return {
            name: detail.title || '',
            creator: detail.author || '',
            tags,
            description: detail.excerpt || '',
            creator_notes: detail.description || '',
            token_count: detail.tokenCount || 0,
            nsfw: detail.isNsfw === true || detail.isNsfw === 'True',
            rating: detail.ratingAvg ? parseFloat(String(detail.ratingAvg)) : 0,
            rating_count: detail.ratingCount || 0,
            download_count: detail.downloadCount || 0,
            card_format: detail.cardFormat || '',
        };
    }

    async fetchRemoteCard(linkInfo) {
        const fullPath = linkInfo?.fullPath || linkInfo?.id;
        if (!fullPath) return null;
        try {
            const id = aiccIdFromFullPath(fullPath);
            const detail = await fetchAiccCardDetail(id);
            const pngBuffer = await fetchAiccPngFromUrl(aiccPngUrl(detail));
            if (!pngBuffer) return null;
            return buildAiccCharacterCard(detail, pngBuffer);
        } catch (e) {
            api?.debugLog?.('[AICharacterCardsProvider] fetchRemoteCard:', e.message);
            return null;
        }
    }

    async fetchLinkStats(linkInfo) {
        const fullPath = linkInfo?.fullPath || linkInfo?.id;
        if (!fullPath) return null;
        try {
            const detail = await fetchAiccCardDetail(aiccIdFromFullPath(fullPath));
            if (!detail) return null;
            _cachedLinkNode = detail;
            return {
                stat1: detail.downloadCount || 0,
                stat2: detail.tokenCount || 0,
                stat3: detail.ratingAvg ? parseFloat(String(detail.ratingAvg)) : 0,
            };
        } catch (e) {
            api?.debugLog?.('[AICharacterCardsProvider] fetchLinkStats:', e.message);
            return null;
        }
    }

    get linkStatFields() {
        return {
            stat1: { icon: 'fa-solid fa-download', label: 'Downloads' },
            stat2: { icon: 'fa-solid fa-message', label: 'Tokens' },
            stat3: { icon: 'fa-solid fa-star', label: 'Rating' },
        };
    }

    getCachedLinkNode() { return _cachedLinkNode; }
    clearCachedLinkNode() { _cachedLinkNode = null; }

    // ── URL Handling ────────────────────────────────────────

    canHandleUrl(url) {
        if (!url) return false;
        try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            return /^(www\.)?aicharactercards\.com$/i.test(u.hostname);
        } catch {
            return false;
        }
    }

    parseUrl(url) {
        if (!url) return null;
        try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            // Card pages: /cards/<id> (any trailing slug is ignored)
            const match = u.pathname.match(/^\/cards?\/(\d+)/);
            if (match) return match[1];
        } catch { /* ignore */ }
        return null;
    }

    // ── Settings ────────────────────────────────────────────

    getSettings() {
        return [];
    }

    get needsHelperPlugin() { return true; }

    // ── Bulk Linking ────────────────────────────────────────

    get supportsBulkLink() { return true; }

    openBulkLinkUI() {
        CoreAPI.openBulkAutoLinkModal?.();
    }

    async searchForBulkLink(name, creator) {
        try {
            if (!name || !name.trim()) return [];
            const data = await fetchAiccCards({ q: name.trim(), limit: 15, sort: 'downloads' });
            const results = (data.results || []).map(r => this._normalizeSearchResult(r));
            const creatorNorm = (creator || '').toLowerCase().trim();
            if (creatorNorm) {
                const byCreator = results.filter(r => (r.creator || '').toLowerCase().trim().includes(creatorNorm));
                if (byCreator.length) return [...byCreator, ...results.filter(r => !byCreator.includes(r))];
            }
            return results;
        } catch (e) {
            api?.debugLog?.('[AICharacterCardsProvider] searchForBulkLink:', e.message);
            return [];
        }
    }

    getResultAvatarUrl(result) {
        return result?.avatarUrl || '';
    }

    // ── Import Pipeline ─────────────────────────────────────

    get supportsImport() { return true; }

    /**
     * Import a character from AICharacterCards by numeric id (fullPath).
     * The PNG on the CDN is downloaded directly (static host, CORS-allowed, no rate limit);
     * the character data embedded in it (chara/ccv3 chunk) is the source of truth.
     */
    async importCharacter(fullPath, hitData, options = {}) {
        try {
            const id = aiccIdFromFullPath(fullPath);
            if (!id) throw new Error('Invalid card id');
            const detail = await fetchAiccCardDetail(id);
            if (!detail) throw new Error('Could not fetch card metadata');

            const pngUrl = aiccPngUrl(detail);
            if (!pngUrl) throw new Error('No card file available on AICharacterCards');
            const pngBuffer = await fetchAiccPngFromUrl(pngUrl);
            if (!pngBuffer) throw new Error('Could not download the card PNG');

            const characterCard = buildAiccCharacterCard(detail, pngBuffer);
            if (!characterCard || !characterCard.data?.name) {
                throw new Error('The downloaded PNG has no embedded character card data');
            }
            const characterName = characterCard.data.name;

            assignGalleryId(characterCard, options, api);

            const result = await importFromPng({
                characterCard,
                imageBuffer: pngBuffer,
                fileName: `aicc_${slugify(characterName)}.png`,
                characterName,
                hasGallery: false,
                providerCharId: id,
                fullPath: String(id),
                avatarUrl: aiccThumbUrl(detail),
                api,
            });

            if (result?.success) {
                markAiccCardImported(id);
            }
            return result;
        } catch (e) {
            api?.debugLog?.('[AICharacterCardsProvider] importCharacter:', e.message);
            return { success: false, error: e.message };
        }
    }

    // ── Import Duplicate Detection ──────────────────────────

    async searchForImportMatch(name, creator) {
        if (!name) return null;
        try {
            const results = await this.searchForBulkLink(name, creator || '');
            if (results.length === 0) return null;
            const norm = name.toLowerCase().trim();
            for (const r of results) {
                if ((r.name || '').toLowerCase().trim() === norm) {
                    return { id: r.id, fullPath: r.id, hasGallery: false };
                }
            }
            return { id: results[0].id, fullPath: results[0].id, hasGallery: false };
        } catch (e) {
            api?.debugLog?.('[AICharacterCardsProvider] searchForImportMatch:', e.message);
            return null;
        }
    }

    // ── Private ─────────────────────────────────────────────

    _normalizeSearchResult(r) {
        const id = String(r.id ?? '');
        const tags = Array.isArray(r.tags) ? r.tags.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : [];
        return {
            id,
            fullPath: id,
            name: r.title || r.titleEn || `Card ${id}`,
            creator: r.author || '',
            avatarUrl: aiccThumbUrl(r),
            rating: r.ratingAvg ? parseFloat(String(r.ratingAvg)) : 0,
            starCount: r.ratingCount || 0,
            description: r.excerpt || '',
            tagline: tags.slice(0, 4).join(', '),
            tags,
            nTokens: r.tokenCount || 0,
            downloads: r.downloadCount || 0,
            nsfw: r.isNsfw === true || r.isNsfw === 'True',
            cardFormat: r.cardFormat || '',
            createdAt: r.createdAt || null,
            _raw: r,
        };
    }
}

const aiccProvider = new AiccProvider();
export default aiccProvider;
