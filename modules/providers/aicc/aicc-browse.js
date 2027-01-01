// AiccBrowseView - AICharacterCards browse/search UI for the Online tab

import { BrowseView } from '../browse-view.js';
import CoreAPI from '../../core-api.js';
import { IMG_PLACEHOLDER, formatNumber } from '../provider-utils.js';
import {
    aiccThumbUrl,
    aiccCardPageUrl,
    fetchAiccCards,
    fetchAiccCardDetail,
    loadAiccCard,
} from './aicc-api.js';

/* eslint-disable no-unused-vars */
const { showToast, escapeHtml, safePurify, formatRichText, renderLoadingState, debugLog, hideModal } = CoreAPI;
/* eslint-enable no-unused-vars */

const PURIFY_CONFIG = {
    ALLOWED_TAGS: [
        'p', 'br', 'hr', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del',
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'code', 'pre',
        'ul', 'ol', 'li', 'a', 'img', 'center', 'font', 'style',
        'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary',
    ],
    ALLOWED_ATTR: [
        'href', 'src', 'alt', 'title', 'class', 'style', 'target', 'rel',
        'width', 'height', 'loading', 'color', 'size', 'align',
    ],
    ALLOW_DATA_ATTR: false,
};

// ========================================
// STATE
// ========================================

const PAGE_SIZE = 48;

let characters = [];
let currentSkip = 0;
let hasMore = true;
let isLoading = false;
let loadToken = 0;
let currentSearch = '';
let sortMode = 'relevance';
let sfwOnly = true;          // nsfw=false on the API
let selectedChar = null;
let renderedCount = 0;
let modalWired = false;

// Module-scoped view reference
let view;

// ========================================
// HELPERS
// ========================================

function aiccIsInLibrary(char) {
    const id = String(char.id || '').toLowerCase();
    const name = (char.name || '').toLowerCase().trim();
    const creator = (char.creator || '').toLowerCase().trim();
    if (id && view._lookup.byProviderId.has(id)) return true;
    if (name && creator && view._lookup.byNameAndCreator.has(`${name}|${creator}`)) return true;
    return false;
}

function aiccIsPossibleMatch(char) {
    if (aiccIsInLibrary(char)) return false;
    return view.isCharPossibleMatch(char.name || '', char.creator || '');
}

function markAiccCardImported(id) {
    const grid = document.getElementById('aiccGrid');
    if (!grid || !id) return;
    const card = grid.querySelector(`[data-full-path="${CSS.escape(String(id))}"]`);
    if (!card) return;
    card.classList.add('in-library');
    card.classList.remove('possible-library');
    let badgesEl = card.querySelector('.browse-feature-badges');
    if (!badgesEl) {
        const imgWrap = card.querySelector('.browse-card-image');
        if (imgWrap) {
            imgWrap.insertAdjacentHTML('beforeend', '<div class="browse-feature-badges"></div>');
            badgesEl = imgWrap.querySelector('.browse-feature-badges');
        }
    }
    if (badgesEl) {
        badgesEl.querySelector('.possible-library')?.remove();
        if (!badgesEl.querySelector('.in-library')) {
            badgesEl.insertAdjacentHTML('afterbegin', '<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
        }
    }
}

// ========================================
// BROWSE VIEW CLASS
// ========================================

class AiccBrowseView extends BrowseView {

    constructor(provider) {
        super(provider);
        this._preloadLimit = 72;
        view = this;
    }

    _extractProviderIds(char, idSet) {
        const aicc = char.data?.extensions?.aicc;
        if (aicc?.card_id) idSet.add(String(aicc.card_id).toLowerCase());
    }

    get previewModalId() { return 'aiccCharModal'; }

    _getImageGridIds() { return ['aiccGrid']; }

    getSearchInputId(mode) { return mode === 'character' ? 'aiccSearchInput' : null; }

    closePreview() {
        const modal = document.getElementById('aiccCharModal');
        if (modal) modal.classList.add('hidden');
        selectedChar = null;
    }

    canLoadMore() { return hasMore && !isLoading; }

    async loadMore() {
        currentSkip += PAGE_SIZE;
        await loadAiccCharacters();
    }

    // ── Filter Bar ──────────────────────────────────────────

    renderFilterBar() {
        return `
            <div class="browse-sort-container">
                <select id="aiccSortSelect" class="glass-select" title="Sort order">
                    <option value="relevance" selected>Best Match</option>
                    <option value="downloads">Most Downloaded</option>
                    <option value="newest">Newest</option>
                </select>
            </div>

            <button id="aiccSfwToggle" class="glass-btn nsfw-toggle" title="Toggle NSFW filter (SFW only / SFW + NSFW)">
                <i class="fa-solid fa-shield-halved"></i> <span id="aiccSfwToggleLabel">SFW Only</span>
            </button>

            <button id="refreshAiccBtn" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    // ── Main View ───────────────────────────────────────────

    renderView() {
        return `
            <div id="aiccBrowseSection" class="browse-section">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input type="search" id="aiccSearchInput" placeholder="Search AICharacterCards characters..." autocomplete="one-time-code">
                        <button id="aiccClearSearchBtn" class="browse-search-clear hidden" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="aiccSearchBtn" class="browse-search-submit">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                </div>

                <div id="aiccGrid" class="browse-grid"></div>

                <div class="browse-load-more" id="aiccLoadMore" style="display: none;">
                    <button id="aiccLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    // ── Preview Modal ───────────────────────────────────────

    renderModals() {
        return `
    <div id="aiccCharModal" class="modal-overlay hidden">
        <div class="modal-glass browse-char-modal">
            <div class="modal-header">
                <div class="browse-char-header-info">
                    <img id="aiccCharAvatar" src="" alt="" class="browse-char-avatar">
                    <div>
                        <h2 id="aiccCharName">Character Name</h2>
                        <p class="browse-char-meta">by <span id="aiccCharCreator">Creator</span></p>
                    </div>
                </div>
                <div class="modal-controls">
                    <a id="aiccOpenInBrowserBtn" href="#" target="_blank" rel="noopener" class="action-btn secondary" title="Open on AICharacterCards">
                        <i class="fa-solid fa-external-link"></i> Open
                    </a>
                    <button id="aiccDownloadBtn" class="action-btn primary" title="Import to SillyTavern">
                        <i class="fa-solid fa-download"></i> Import
                    </button>
                    <button class="close-btn" id="aiccCharClose">&times;</button>
                </div>
            </div>
            <div class="browse-char-body">
                <div class="aicc-modal-stats">
                    <div class="aicc-modal-stat" title="Downloads on AICharacterCards">
                        <i class="fa-solid fa-download"></i> <span id="aiccCharDownloads">0</span>
                    </div>
                    <div class="aicc-modal-stat" title="Token count">
                        <i class="fa-solid fa-message"></i> <span id="aiccCharTokens">0</span> tokens
                    </div>
                    <div class="aicc-modal-stat" title="Rating">
                        <i class="fa-solid fa-star"></i> <span id="aiccCharRating">–</span>
                    </div>
                </div>
                <div class="browse-char-tags" id="aiccCharTags"></div>

                <!-- Site description (rich text from the AICharacterCards card page) -->
                <div class="browse-char-section">
                    <h3 class="browse-section-title" data-section="aiccCharAbout" data-label="About this card" data-icon="fa-solid fa-circle-info" title="Click to expand">
                        <i class="fa-solid fa-circle-info"></i> About this card
                    </h3>
                    <div id="aiccCharAbout" class="scrolling-text">Loading...</div>
                </div>

                <div class="aicc-card-loading" id="aiccCardLoadingNote"><i class="fa-solid fa-spinner fa-spin"></i> Loading card definition…</div>

                <!-- Card fields, read from the character data embedded in the card PNG -->
                <div class="browse-char-section aicc-card-field" id="aiccCharDefSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharDef" data-label="Character Definition" data-icon="fa-solid fa-scroll" title="Click to expand">
                        <i class="fa-solid fa-scroll"></i> Character Definition
                    </h3>
                    <div id="aiccCharDef" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section aicc-card-field" id="aiccCharPersonalitySection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharPersonality" data-label="Personality" data-icon="fa-solid fa-brain" title="Click to expand">
                        <i class="fa-solid fa-brain"></i> Personality
                    </h3>
                    <div id="aiccCharPersonality" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section aicc-card-field" id="aiccCharScenarioSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharScenario" data-label="Scenario" data-icon="fa-solid fa-theater-masks" title="Click to expand">
                        <i class="fa-solid fa-theater-masks"></i> Scenario
                    </h3>
                    <div id="aiccCharScenario" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section aicc-card-field" id="aiccCharFirstMsgSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharFirstMsg" data-label="First Message" data-icon="fa-solid fa-message" title="Click to expand">
                        <i class="fa-solid fa-message"></i> First Message
                    </h3>
                    <div id="aiccCharFirstMsg" class="scrolling-text first-message-preview"></div>
                </div>

                <div class="browse-char-section browse-section-collapsed aicc-card-field" id="aiccCharExamplesSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharExamples" data-label="Example Dialogs" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Example Dialogs
                    </h3>
                    <div id="aiccCharExamples" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section browse-section-collapsed aicc-card-field" id="aiccCharSystemPromptSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharSystemPrompt" data-label="System Prompt" data-icon="fa-solid fa-gear" title="Click to expand">
                        <i class="fa-solid fa-gear"></i> System Prompt
                    </h3>
                    <div id="aiccCharSystemPrompt" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section browse-section-collapsed aicc-card-field" id="aiccCharPostHistorySection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharPostHistory" data-label="Post-History Instructions" data-icon="fa-solid fa-flag-checkered" title="Click to expand">
                        <i class="fa-solid fa-flag-checkered"></i> Post-History Instructions
                    </h3>
                    <div id="aiccCharPostHistory" class="scrolling-text"></div>
                </div>

                <div class="browse-char-section aicc-card-field" id="aiccCharAltGreetingsSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="browseAltGreetings" data-label="Alternate Greetings" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Alternate Greetings
                        <span class="browse-section-count" id="aiccCharAltGreetingsCount"></span>
                    </h3>
                    <div id="aiccCharAltGreetings" class="browse-alt-greetings-list"></div>
                </div>

                <div class="browse-char-section browse-section-collapsed aicc-card-field" id="aiccCharNotesSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="aiccCharNotes" data-label="Creator's Notes" data-icon="fa-solid fa-feather-pointed" title="Click to expand">
                        <i class="fa-solid fa-feather-pointed"></i> Creator's Notes
                    </h3>
                    <div id="aiccCharNotes" class="scrolling-text"></div>
                </div>
            </div>
        </div>
    </div>`;
    }

    // ── Lifecycle ───────────────────────────────────────────

    init() {
        super.init();
        initAiccView();
    }

    applyDefaults(defaults) {
        if (defaults?.sort) {
            const el = document.getElementById('aiccSortSelect');
            if (el && [...el.options].some(o => o.value === defaults.sort)) {
                sortMode = defaults.sort;
                el.value = defaults.sort;
            }
        }
    }

    activate(container, options = {}) {
        if (options.domRecreated) {
            currentSearch = '';
            characters = [];
            currentSkip = 0;
            hasMore = true;
            isLoading = false;
            renderedCount = 0;
            selectedChar = null;
        }
        super.activate(container, options);

        this.buildLocalLibraryLookup();
        const grid = document.getElementById('aiccGrid');
        if (characters.length === 0) {
            loadAiccCharacters();
        } else if (grid && grid.children.length === 0) {
            renderedCount = 0;
            renderAiccGrid();
        } else {
            this.reconnectImageObserver();
        }
    }

    refreshInLibraryBadges() {
        super.refreshInLibraryBadges(card => {
            const fullPath = card.dataset.fullPath;
            const name = card.querySelector('.browse-card-name')?.textContent || '';
            return aiccIsInLibrary({ id: fullPath, name });
        }, ['aiccGrid']);
    }

    deactivate() {
        super.deactivate();
        this.disconnectImageObserver();
    }

    closeDropdowns() {}
}

// ========================================
// LOAD & RENDER
// ========================================

async function loadAiccCharacters(reset = false) {
    if (isLoading) return;
    if (reset) {
        characters = [];
        currentSkip = 0;
        hasMore = true;
        renderedCount = 0;
    }
    if (!hasMore) return;

    const token = ++loadToken;
    isLoading = true;

    const grid = document.getElementById('aiccGrid');
    if (currentSkip === 0 && grid) {
        renderLoadingState?.(grid, 'Loading AICharacterCards characters...', 'browse-loading');
    }

    try {
        const data = await fetchAiccCards({
            q: currentSearch,
            sort: sortMode,
            nsfw: sfwOnly ? false : null,
            limit: PAGE_SIZE,
            skip: currentSkip,
        });
        if (token !== loadToken) return;

        const results = (data.results || []).map(r => view.provider ? view.provider._normalizeSearchResult(r) : r);
        const total = data.total || 0;

        characters = currentSkip === 0 ? results : characters.concat(results);
        hasMore = characters.length < total && results.length === PAGE_SIZE;
        renderAiccGrid();
    } catch (e) {
        if (token !== loadToken) return;
        debugLog('[AICharacterCards] load error:', e.message);
        if (currentSkip === 0 && grid) {
            grid.innerHTML = `<div class="browse-error"><i class="fa-solid fa-exclamation-triangle"></i> Failed to load: ${escapeHtml(e.message)}</div>`;
        }
        hasMore = false;
    } finally {
        if (token === loadToken) isLoading = false;
    }
}

function renderAiccGrid() {
    const grid = document.getElementById('aiccGrid');
    if (!grid) return;

    grid.innerHTML = '';
    renderedCount = 0;

    const fragment = document.createDocumentFragment();
    for (let i = 0; i < characters.length; i++) {
        fragment.appendChild(buildAiccCard(characters[i], i));
    }
    grid.appendChild(fragment);
    renderedCount = characters.length;

    view.observeImages(grid);
    view.updateLoadMoreVisibility('aiccLoadMore', hasMore, characters.length > 0);
}

function buildAiccCard(char, idx) {
    const inLib = aiccIsInLibrary(char);
    const possible = !inLib && aiccIsPossibleMatch(char);
    const thumbUrl = char.avatarUrl || aiccThumbUrl(char._raw);
    const name = escapeHtml(char.name || 'Unknown');
    const creator = escapeHtml(char.creator || '');
    const tokens = char.nTokens ? formatNumber(char.nTokens) : '';
    const rating = (typeof char.rating === 'number' && char.rating > 0) ? char.rating.toFixed(1) : '';
    const downloads = char.downloads ? formatNumber(char.downloads) : '';
    const isNsfw = !!char.nsfw;
    const tagline = char.description ? escapeHtml(String(char.description).slice(0, 200)) : '';

    const tags = Array.isArray(char.tags) ? char.tags.slice(0, 3) : [];

    const badges = [];
    if (inLib) {
        badges.push('<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
    } else if (possible) {
        badges.push('<span class="browse-feature-badge possible-library" title="Possible Match in Library"><i class="fa-solid fa-check"></i></span>');
    }

    const card = document.createElement('div');
    card.className = `browse-card${inLib ? ' in-library' : ''}${possible ? ' possible-library' : ''}`;
    card.dataset.fullPath = String(char.id);
    card.dataset.charIdx = String(idx);
    if (tagline) card.title = tagline;
    card.innerHTML = `
        <div class="browse-card-image">
            <img data-src="${escapeHtml(thumbUrl)}" src="${IMG_PLACEHOLDER}" alt="${name}" loading="lazy" decoding="async" fetchpriority="low">
            ${isNsfw ? '<span class="browse-nsfw-badge">NSFW</span>' : ''}
            ${badges.length ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
        </div>
        <div class="browse-card-body">
            <div class="browse-card-name">${name}</div>
            ${creator ? `<span class="browse-card-creator-link">${creator}</span>` : ''}
            <div class="browse-card-tags">
                ${tags.map(t => `<span class="browse-card-tag" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('')}
            </div>
        </div>
        <div class="browse-card-footer">
            ${rating ? `<span class="browse-card-stat" title="Rating"><i class="fa-solid fa-star"></i> ${rating}</span>` : ''}
            ${tokens ? `<span class="browse-card-stat" title="Tokens"><i class="fa-solid fa-message"></i> ${tokens}</span>` : ''}
            ${downloads ? `<span class="browse-card-stat" title="Downloads"><i class="fa-solid fa-download"></i> ${downloads}</span>` : ''}
        </div>
    `;
    return card;
}

// ========================================
// EVENT WIRING
// ========================================

function performAiccSearch() {
    const input = document.getElementById('aiccSearchInput');
    currentSearch = input ? input.value.trim() : '';
    loadAiccCharacters(true);
}

function updateAiccSfwToggle() {
    const btn = document.getElementById('aiccSfwToggle');
    const label = document.getElementById('aiccSfwToggleLabel');
    if (!btn) return;
    btn.classList.toggle('nsfw-active', !sfwOnly);
    if (label) label.textContent = sfwOnly ? 'SFW Only' : 'SFW + NSFW';
}

function initAiccView() {
    const sortEl = document.getElementById('aiccSortSelect');
    if (sortEl) {
        sortEl.value = sortMode;
        CoreAPI.initCustomSelect?.(sortEl);
    }
    updateAiccSfwToggle();

    const section = document.getElementById('aiccBrowseSection');
    if (section && !section.dataset.aiccWired) {
        section.dataset.aiccWired = '1';
        section.addEventListener('click', (e) => {
            const card = e.target.closest('.browse-card');
            if (!card) return;
            const idx = parseInt(card.dataset.charIdx, 10);
            const char = characters[idx];
            if (char) openAiccPreview(char);
        });
    }

    sortEl?.addEventListener('change', (e) => {
        sortMode = e.target.value;
        loadAiccCharacters(true);
    });

    const searchInput = document.getElementById('aiccSearchInput');
    searchInput?.addEventListener('keypress', (e) => { if (e.key === 'Enter') performAiccSearch(); });
    searchInput?.addEventListener('input', (e) => {
        document.getElementById('aiccClearSearchBtn')?.classList.toggle('hidden', !e.target.value.trim());
    });
    document.getElementById('aiccSearchBtn')?.addEventListener('click', () => performAiccSearch());
    document.getElementById('aiccClearSearchBtn')?.addEventListener('click', () => {
        const input = document.getElementById('aiccSearchInput');
        if (input) { input.value = ''; input.focus(); }
        document.getElementById('aiccClearSearchBtn')?.classList.add('hidden');
        performAiccSearch();
    });

    document.getElementById('aiccSfwToggle')?.addEventListener('click', () => {
        sfwOnly = !sfwOnly;
        updateAiccSfwToggle();
        loadAiccCharacters(true);
    });

    document.getElementById('refreshAiccBtn')?.addEventListener('click', () => loadAiccCharacters(true));

    document.getElementById('aiccLoadMoreBtn')?.addEventListener('click', async () => {
        if (isLoading) return;
        currentSkip += PAGE_SIZE;
        await loadAiccCharacters();
    });

    wireAiccModalOnce();
}

function wireAiccModalOnce() {
    if (modalWired) return;
    modalWired = true;

    document.addEventListener('click', (e) => {
        const modal = document.getElementById('aiccCharModal');
        if (!modal || modal.classList.contains('hidden')) return;

        if (e.target.closest('#aiccCharClose')) {
            view.closePreview();
            return;
        }
        if (e.target === modal) {
            view.closePreview();
            return;
        }
        if (e.target.closest('#aiccDownloadBtn')) {
            doAiccImport(e.target.closest('#aiccDownloadBtn'));
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const modal = document.getElementById('aiccCharModal');
        if (modal && !modal.classList.contains('hidden')) view.closePreview();
    });
}

// ========================================
// PREVIEW
// ========================================

// Field map: [section id, content id, card data key]
const AICC_CARD_FIELDS = [
    ['aiccCharDefSection', 'aiccCharDef', 'description'],
    ['aiccCharPersonalitySection', 'aiccCharPersonality', 'personality'],
    ['aiccCharScenarioSection', 'aiccCharScenario', 'scenario'],
    ['aiccCharFirstMsgSection', 'aiccCharFirstMsg', 'first_mes'],
    ['aiccCharExamplesSection', 'aiccCharExamples', 'mes_example'],
    ['aiccCharSystemPromptSection', 'aiccCharSystemPrompt', 'system_prompt'],
    ['aiccCharPostHistorySection', 'aiccCharPostHistory', 'post_history_instructions'],
    ['aiccCharNotesSection', 'aiccCharNotes', 'creator_notes'],
];

function resetAiccCardFields() {
    for (const [secId, elId] of AICC_CARD_FIELDS) {
        const sec = document.getElementById(secId);
        const el = document.getElementById(elId);
        if (sec) sec.style.display = 'none';
        if (el) { el.innerHTML = ''; delete el.dataset.fullContent; }
    }
    const altSec = document.getElementById('aiccCharAltGreetingsSection');
    if (altSec) altSec.style.display = 'none';
    const altEl = document.getElementById('aiccCharAltGreetings');
    if (altEl) altEl.innerHTML = '';
    const altCount = document.getElementById('aiccCharAltGreetingsCount');
    if (altCount) altCount.textContent = '';
    window.currentBrowseAltGreetings = [];
}

function aiccRichHtml(value, cName) {
    const text = String(value ?? '');
    if (formatRichText) return formatRichText(text, cName, true);
    return escapeHtml(text).replace(/\n/g, '<br>');
}

function renderAiccCardField(secId, elId, value, cName) {
    const sec = document.getElementById(secId);
    const el = document.getElementById(elId);
    if (!sec || !el) return;
    const text = String(value ?? '').trim();
    if (!text) return;
    sec.style.display = '';
    const rich = aiccRichHtml(text, cName);
    el.innerHTML = safePurify ? safePurify(rich, PURIFY_CONFIG) : rich;
    el.dataset.fullContent = text;
}

function renderAiccAltGreetings(alts, cName) {
    const sec = document.getElementById('aiccCharAltGreetingsSection');
    const el = document.getElementById('aiccCharAltGreetings');
    const countEl = document.getElementById('aiccCharAltGreetingsCount');
    if (!sec || !el) return;
    window.currentBrowseAltGreetings = Array.isArray(alts) ? alts : [];
    if (!Array.isArray(alts) || alts.length === 0) { sec.style.display = 'none'; return; }
    sec.style.display = '';
    if (countEl) countEl.textContent = `(${alts.length})`;
    const buildPreview = (text) => {
        const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
        if (!cleaned) return 'No content';
        return cleaned.length > 90 ? `${cleaned.slice(0, 87)}\u2026` : cleaned;
    };
    el.innerHTML = alts.map((g, i) => `
        <details class="browse-alt-greeting" data-greeting-idx="${i}">
            <summary>
                <span class="browse-alt-greeting-index">#${i + 1}</span>
                <span class="browse-alt-greeting-preview">${escapeHtml(buildPreview(g))}</span>
                <span class="browse-alt-greeting-chevron"><i class="fa-solid fa-chevron-down"></i></span>
            </summary>
            <div class="browse-alt-greeting-body"></div>
        </details>`).join('');
    el.querySelectorAll('details.browse-alt-greeting').forEach(details => {
        details.addEventListener('toggle', function onToggle() {
            if (!details.open) return;
            const body = details.querySelector('.browse-alt-greeting-body');
            if (body && !body.dataset.rendered) {
                const idx = parseInt(details.dataset.greetingIdx, 10);
                if (alts[idx] != null) {
                    const rich = aiccRichHtml(alts[idx], cName);
                    body.innerHTML = safePurify ? safePurify(rich, PURIFY_CONFIG) : rich;
                }
                body.dataset.rendered = '1';
            }
        }, { once: true });
    });
}

function fillAiccCardPreview(card, charName) {
    const data = card?.data || {};
    const cName = charName || data.name || '';
    for (const [secId, elId, key] of AICC_CARD_FIELDS) {
        renderAiccCardField(secId, elId, data[key], cName);
    }
    renderAiccAltGreetings(data.alternate_greetings || [], cName);
}

function openAiccPreview(char) {
    selectedChar = char;
    const modal = document.getElementById('aiccCharModal');
    if (!modal) return;

    const avatar = document.getElementById('aiccCharAvatar');
    if (avatar) { avatar.src = char.avatarUrl || IMG_PLACEHOLDER; avatar.alt = char.name || ''; }
    document.getElementById('aiccCharName').textContent = char.name || 'Unknown';
    document.getElementById('aiccCharCreator').textContent = char.creator || 'Unknown';

    document.getElementById('aiccCharTags').innerHTML = (char.tags || [])
        .map(t => `<span class="browse-card-tag" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('');

    document.getElementById('aiccCharDownloads').textContent = formatNumber(char.downloads || 0);
    document.getElementById('aiccCharTokens').textContent = formatNumber(char.nTokens || 0);
    document.getElementById('aiccCharRating').textContent = char.rating > 0 ? char.rating.toFixed(1) : '–';

    const openLink = document.getElementById('aiccOpenInBrowserBtn');
    if (openLink) openLink.href = aiccCardPageUrl(char.id);

    // Site description area: show the excerpt while the rich page text arrives
    const aboutEl = document.getElementById('aiccCharAbout');
    if (aboutEl) {
        const excerpt = char.description || '';
        aboutEl.innerHTML = excerpt
            ? `<p>${escapeHtml(String(excerpt))}</p><p><i class="fa-solid fa-spinner fa-spin"></i> Loading…</p>`
            : '<p><i class="fa-solid fa-spinner fa-spin"></i> Loading…</p>';
    }

    // Card fields (from the embedded card data) start empty with a loading note
    resetAiccCardFields();
    const loadingNote = document.getElementById('aiccCardLoadingNote');
    if (loadingNote) loadingNote.style.display = '';

    const importBtn = document.getElementById('aiccDownloadBtn');
    if (importBtn) {
        importBtn.disabled = false;
        importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
    }

    modal.classList.remove('hidden');

    const stillOn = () => selectedChar?.id === char.id;

    // 1) Site metadata: rich description, fresh stats, tags
    fetchAiccCardDetail(char.id).then(detail => {
        if (!detail || !stillOn()) return;
        const el = document.getElementById('aiccCharAbout');
        if (el) {
            const html = String(detail.description || '').trim();
            if (html) {
                el.innerHTML = safePurify ? safePurify(html, PURIFY_CONFIG) : escapeHtml(html);
            } else {
                el.textContent = detail.excerpt || 'No description available.';
            }
        }
        document.getElementById('aiccCharDownloads').textContent = formatNumber(detail.downloadCount || 0);
        document.getElementById('aiccCharTokens').textContent = formatNumber(detail.tokenCount || 0);
        const r = detail.ratingAvg ? parseFloat(String(detail.ratingAvg)) : 0;
        document.getElementById('aiccCharRating').textContent = r > 0 ? r.toFixed(1) : '–';
        if (Array.isArray(detail.tags) && detail.tags.length) {
            const tags = detail.tags.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean);
            document.getElementById('aiccCharTags').innerHTML = tags
                .map(t => `<span class="browse-card-tag" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('');
        }
    }).catch(err => {
        if (!stillOn()) return;
        const el = document.getElementById('aiccCharAbout');
        if (el && !el.textContent.trim()) el.textContent = `Could not load description: ${err.message}`;
    });

    // 2) The card itself: download + parse the PNG once (cached for Import), then fill the fields
    loadAiccCard(char.id).then(({ card }) => {
        if (!stillOn()) return;
        fillAiccCardPreview(card, char.name);
        if (loadingNote) loadingNote.style.display = 'none';
    }).catch(err => {
        if (!stillOn()) return;
        debugLog('[AICharacterCards] preview card load error:', err.message);
        if (loadingNote) {
            loadingNote.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Could not load the card definition: ${escapeHtml(err.message)}`;
        }
    });
}

// ========================================
// IMPORT
// ========================================

async function doAiccImport(importBtn) {
    if (!selectedChar) return;
    const char = selectedChar;
    const origHtml = importBtn.innerHTML;
    importBtn.disabled = true;
    importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing...';
    try {
        const result = await window.aiccImportCharacter?.(char.id, char._raw || char);
        if (result?.success) {
            markAiccCardImported(char.id);
            showToast?.(`Imported "${result.characterName || char.name}"`, 'success');
        } else {
            showToast?.(`Import failed: ${result?.error || 'unknown error'}`, 'error');
        }
    } catch (err) {
        showToast?.(`Import failed: ${err.message || err}`, 'error');
    } finally {
        if (document.contains(importBtn)) {
            importBtn.disabled = false;
            importBtn.innerHTML = origHtml;
        }
    }
}

// ========================================
// EXPORTS
// ========================================

export { loadAiccCharacters, markAiccCardImported };

const aiccBrowseView = new AiccBrowseView(null);
export default aiccBrowseView;
