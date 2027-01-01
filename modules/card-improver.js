// ========================================
// AI CARD IMPROVER
// Polish existing character cards, clean up their text, and write new
// alternate greetings - using one of SillyTavern's Chat Completion
// connection profiles (same shared LLM client as the Recommender/Creator).
// ========================================

import * as CoreAPI from './core-api.js';

// ========================================
// CONSTANTS
// ========================================

const GENERATE_TIMEOUT_MS = 120_000;
const GREETING_DELIMITER = '<<<GREETING>>>';

// Fields the improver can rewrite. `key` is both the card field and the updates key.
const FIELD_TASKS = [
    {
        key: 'description',
        label: 'Description',
        checkbox: 'Polish description',
        hint: 'Fixes clarity, flow and consistency; keeps every fact.',
        system: `You are a meticulous editor of AI roleplay character cards. Rewrite the character description to improve clarity, flow, grammar and internal consistency.

Rules:
- Keep EVERY fact, name, relationship, ability, backstory detail and quirk that is present.
- Preserve the formatting conventions already used (asterisks, italics, quotes, headings, bullet lists) and any HTML/XML/{{char}}/{{user}} tags verbatim.
- Fix contradictions, repetition and awkward phrasing. You may reorganize sentences/paragraphs for better flow.
- Do not invent new lore, do not censor, do not add commentary, notes or a preamble.
- Keep the length within roughly 10% of the original.
Output ONLY the rewritten description text - no code fences, no explanations.`,
    },
    {
        key: 'personality',
        label: 'Personality',
        checkbox: 'Tighten personality',
        hint: 'Rewrites the personality summary into crisp, concrete traits.',
        system: `You are a meticulous editor of AI roleplay character cards. Rewrite the personality summary so every trait is concrete, specific and readable.

Rules:
- Keep every trait, quirk, speech pattern and behavioural note that is present; drop only empty filler.
- Prefer specific phrasing over generic adjectives.
- Preserve the original format (comma-separated list, short phrases, bullets, prose).
- Do not invent new traits, do not add commentary or a preamble.
- Keep the result at or under the original length (and under ~250 words).
Output ONLY the rewritten personality text - no code fences, no explanations.`,
    },
    {
        key: 'scenario',
        label: 'Scenario',
        checkbox: 'Improve scenario / setting',
        hint: 'Makes the opening situation clearer and more atmospheric.',
        system: `You are a meticulous editor of AI roleplay character cards. Rewrite the scenario/setting section to be clear, atmospheric and consistent with the rest of the card.

Rules:
- Keep every fact and location detail that is present.
- Preserve existing formatting and any HTML/XML tags verbatim.
- Make the immediate situation and what is happening easy for a roleplay opener to act on.
- Do not invent new events, do not add commentary, notes or a preamble.
- Keep it concise (aim for the original length, at most ~200 words).
Output ONLY the rewritten scenario text - no code fences, no explanations.`,
    },
];

// Legacy tasks are available too but tucked behind the same result pipeline.
const EXTRA_FIELD_TASKS = [
    {
        key: 'mes_example',
        label: 'Example dialogue',
        checkbox: 'Improve example dialogue',
        hint: 'Cleans up formatting and keeps the character voice consistent.',
        system: `You are a meticulous editor of AI roleplay character cards. Rewrite the example dialogue so it stays in character and follows the <START> / {{user}}: / {{char}}: format.

Rules:
- Keep 2-3 exchanges that showcase the character's voice and personality.
- Preserve the <START>, {{user}}: and {{char}}: markers exactly.
- Use *asterisks* for actions and narration.
- Do not add commentary or a preamble.
Output ONLY the rewritten example dialogue - no code fences, no explanations.`,
    },
];

const ALL_FIELD_TASKS = [...FIELD_TASKS, ...EXTRA_FIELD_TASKS];

const GREETING_SYSTEM = `You write alternate greetings for an AI roleplay character card. Study the character information and the existing first message below, then write brand-new greetings that fit this character.

Rules:
- Each greeting is a complete opening message written in character, in the same voice, tense and style as the existing first message (use *asterisks* for actions and narration if the first message does).
- Make every greeting start a genuinely different scene or situation. No two may repeat the same entrance.
- 2-6 paragraphs each. Write in the character's point of view unless the first message uses a different convention.
- Do not write the user's reply, do not include labels, titles, numbering, quotes around the greeting, or any preamble.
- Separate each greeting with a line containing ONLY this marker: ${GREETING_DELIMITER}
Output ONLY the greetings separated by the marker, nothing else.`;

// Fields the local cleanup sweeps (never drops words - whitespace/invisibles only).
const CLEANUP_FIELDS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator_notes'];

// ========================================
// STATE
// ========================================

let _char = null;
let _loadedProfiles = [];
let _activeSource = '';
let _activeModel = '';
let _activePreset = null;
let _runAbort = null;
let _running = false;
let _results = []; // { id, type: 'field'|'greetings'|'cleanup', ... }

function getOpt(key) {
    return CoreAPI.getSetting(`improver_${key}`);
}

function setOpt(key, value) {
    CoreAPI.setSetting(`improver_${key}`, value);
}

function buildContext(char, { exclude = [], maxChars = 6000 } = {}) {
    const lines = [];
    lines.push(`Character name: ${char.name || '(unnamed)'}`);
    if (char.creator) lines.push(`Creator: ${char.creator}`);
    if (Array.isArray(char.tags) && char.tags.length) lines.push(`Tags: ${char.tags.join(', ')}`);

    const read = (k) => {
        const v = char[k] ?? char.data?.[k] ?? '';
        return typeof v === 'string' ? v : '';
    };
    const add = (k, label, max) => {
        if (exclude.includes(k)) return;
        const v = read(k).trim();
        if (!v) return;
        lines.push(`\n${label}:\n${v.length > max ? `${v.slice(0, max)}...[truncated]` : v}`);
    };
    add('description', 'Description', 3000);
    add('personality', 'Personality', 1500);
    add('scenario', 'Scenario', 1200);
    add('first_mes', 'Existing first message', 1500);

    const alt = char.alternate_greetings ?? char.data?.alternate_greetings ?? [];
    if (Array.isArray(alt) && alt.length) {
        lines.push(`\nExisting alternate greetings (${alt.length}):`);
        alt.slice(0, 3).forEach((g, i) => {
            const text = String(g || '').trim();
            if (text) lines.push(`[${i + 1}] ${text.slice(0, 500)}${text.length > 500 ? '...[truncated]' : ''}`);
        });
    }

    let out = lines.join('\n');
    if (out.length > maxChars) out = out.slice(0, maxChars) + '\n...[context truncated]';
    return out;
}

function getCustomInstructions() {
    return (document.getElementById('improverInstructions')?.value || '').trim();
}

function instructionsBlock() {
    const custom = getCustomInstructions();
    return custom ? `\n\nAdditional instructions from the user (follow these):\n${custom}` : '';
}

function stripModelWrapping(text) {
    let out = String(text || '').trim();
    // Strip a single surrounding code fence if the model ignored "no code fences".
    const fence = out.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/);
    if (fence) out = fence[1].trim();
    return out;
}

function splitGreetings(raw) {
    let text = stripModelWrapping(raw);
    let parts = text.split(new RegExp(`^\\s*${GREETING_DELIMITER.replace(/[<>]/g, '\\$&')}\\s*$`, 'm'));
    parts = parts.map(p => p.trim()).filter(Boolean);

    // Fallback when the model used a different separator: numbered lists or `---` rules.
    if (parts.length < 2 && /\n\s*(?:---{3,}|\d+[.)]\s)/.test(text)) {
        parts = text.split(/\n\s*(?:---{3,}|(?=\d+[.)]\s))/).map(p => p.replace(/^\d+[.)]\s*/, '').trim()).filter(Boolean);
    }
    // De-dupe exact repeats but keep order.
    const seen = new Set();
    return parts.filter(p => {
        const k = p.slice(0, 200);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

function cleanupText(s) {
    if (typeof s !== 'string' || !s) return s || '';
    let out = s.replace(/\r\n?/g, '\n');
    out = out.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');          // zero-width chars
    out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ''); // control chars (keep \n \t)
    out = out.replace(/[ \t]+$/gm, '');                                 // trailing whitespace
    out = out.replace(/\n{3,}/g, '\n\n');                               // 3+ newlines -> one blank line
    out = out.replace(/\n+$/, '');
    return out.trim();
}

// ========================================
// LLM CALLS
// ========================================

function getSelectedProfile() {
    const selectEl = document.getElementById('improverStProfile');
    const id = selectEl?.value || getOpt('stProfileId');
    return _loadedProfiles.find(p => p.id === id) || null;
}

function callLLM(messages, { temperature = 0.8, maxTokens = 4000, signal } = {}) {
    return CoreAPI.callLLM(messages, {
        profile: getSelectedProfile(),
        activeSource: _activeSource,
        activeModel: _activeModel,
        activePreset: _activePreset,
        temperature,
        maxTokens,
        signal,
        returnRawOnNonJson: true,
        checkFinishReason: false,
        debugTag: 'CardImprover',
    });
}

async function runFieldTask(task, char, signal) {
    const original = String(char[task.key] ?? char.data?.[task.key] ?? '');
    const messages = [
        { role: 'system', content: task.system },
        {
            role: 'user',
            content: `Character information (context, do not rewrite it):\n${buildContext(char, { exclude: [task.key] })}\n${instructionsBlock()}\n\nTEXT TO IMPROVE (${task.label}):\n${original}`,
        },
    ];
    const raw = await withTimeout(callLLM(messages, { temperature: 0.7, maxTokens: 4000, signal }), GENERATE_TIMEOUT_MS, signal);
    const value = stripModelWrapping(raw);
    if (!value) throw new Error('The model returned an empty response.');
    return { type: 'field', field: task.key, label: task.label, original, value, apply: true };
}

async function runGreetingTask(count, char, signal) {
    const existing = char.alternate_greetings ?? char.data?.alternate_greetings ?? [];
    const existingList = Array.isArray(existing) ? existing.map(g => String(g || '')) : [];
    const messages = [
        { role: 'system', content: GREETING_SYSTEM },
        {
            role: 'user',
            content: `Character information:\n${buildContext(char, { exclude: [] })}\n${instructionsBlock()}\n\nWrite ${count} NEW alternate greeting${count === 1 ? '' : 's'} for this character now.`,
        },
    ];
    const raw = await withTimeout(callLLM(messages, { temperature: 0.9, maxTokens: 4500, signal }), GENERATE_TIMEOUT_MS, signal);
    let greetings = splitGreetings(raw);
    if (count > 0) greetings = greetings.slice(0, count);
    const firstMes = String(char.first_mes ?? char.data?.first_mes ?? '').trim();
    greetings = greetings.filter(g => g && g !== firstMes && !existingList.includes(g));
    if (!greetings.length) throw new Error('The model did not return any usable new greetings. Try again.');
    return { type: 'greetings', label: 'New greetings', existing: existingList, newOnes: greetings, apply: true };
}

function computeCleanup(char) {
    const changes = {};
    for (const key of CLEANUP_FIELDS) {
        const original = String(char[key] ?? char.data?.[key] ?? '');
        const cleaned = cleanupText(original);
        if (cleaned !== original) changes[key] = { before: original, after: cleaned };
    }
    const alt = char.alternate_greetings ?? char.data?.alternate_greetings ?? [];
    if (Array.isArray(alt) && alt.length) {
        const cleanedAlt = alt.map(g => cleanupText(String(g || '')));
        if (cleanedAlt.some((g, i) => g !== String(alt[i] || ''))) changes.alternate_greetings = { before: alt, after: cleanedAlt };
    }
    return { type: 'cleanup', label: 'Text cleanup', changes, apply: Object.keys(changes).length > 0 };
}

function withTimeout(promise, ms, outerSignal) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`The model did not answer within ${Math.round(ms / 1000)}s.`));
        }, ms);
        const onAbort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const e = new Error('Generation cancelled.');
            e.isCancelled = true;
            reject(e);
        };
        if (outerSignal?.aborted) { onAbort(); return; }
        outerSignal?.addEventListener('abort', onAbort, { once: true });
        promise.then(v => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            outerSignal?.removeEventListener('abort', onAbort);
            resolve(v);
        }, err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            outerSignal?.removeEventListener('abort', onAbort);
            reject(err);
        });
    });
}

// ========================================
// MODAL
// ========================================

function createModal() {
    const fieldTasksHtml = ALL_FIELD_TASKS.map(t => `
        <label class="improver-task">
            <input type="checkbox" class="improver-task-check" data-task="${t.key}">
            <span class="improver-task-text">
                <strong>${CoreAPI.escapeHtml(t.checkbox)}</strong>
                <small>${CoreAPI.escapeHtml(t.hint)}</small>
            </span>
        </label>`).join('');

    const countOptions = [1, 2, 3, 4, 5].map(n => `<option value="${n}"${n === 3 ? ' selected' : ''}>${n}</option>`).join('');

    const html = `
    <div id="cardImproverModal" class="cl-modal" role="dialog" aria-modal="true" aria-labelledby="improverTitle">
        <div class="cl-modal-content improver-modal-content">
            <div class="cl-modal-header">
                <h3><i class="fa-solid fa-wand-magic-sparkles"></i> <span id="improverTitle">Improve Card with AI</span></h3>
                <button class="cl-modal-close" id="improverCloseBtn" title="Close" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>

            <div class="improver-body">
                <div class="improver-target" id="improverTarget"></div>

                <div class="improver-connection">
                    <select id="improverStProfile" class="glass-input improver-profile-select" title="SillyTavern connection profile"></select>
                    <div class="improver-profile-status">
                        <span class="improver-connection-dot neutral" id="improverConnectionDot"></span>
                        <span id="improverConnectionLabel" class="improver-connection-label">Loading profiles...</span>
                    </div>
                </div>

                <div class="improver-tasks">
                    <div class="improver-section-label"><i class="fa-solid fa-list-check"></i> What to improve</div>
                    ${fieldTasksHtml}
                    <label class="improver-task">
                        <input type="checkbox" class="improver-task-check" data-task="cleanup" checked>
                        <span class="improver-task-text">
                            <strong>Clean up text</strong>
                            <small>Removes invisible characters, trailing spaces and broken blank lines (no AI call).</small>
                        </span>
                    </label>
                    <label class="improver-task">
                        <input type="checkbox" class="improver-task-check" data-task="greetings">
                        <span class="improver-task-text">
                            <strong>Generate new greetings</strong>
                            <small>Writes brand-new alternate greetings in the character's voice.</small>
                        </span>
                    </label>
                    <div class="improver-greeting-count-row hidden" id="improverGreetingCountRow">
                        <label for="improverGreetingCount">How many greetings</label>
                        <select id="improverGreetingCount" class="glass-input">${countOptions}</select>
                    </div>
                </div>

                <div class="improver-instructions">
                    <label for="improverInstructions">Extra instructions <span>(optional)</span></label>
                    <textarea id="improverInstructions" class="glass-input" rows="2"
                        placeholder="e.g. keep it dark fantasy, expand the appearance section, make the tone colder..." autocomplete="one-time-code"></textarea>
                </div>

                <div class="improver-actions">
                    <button id="improverRunBtn" class="action-btn primary"><i class="fa-solid fa-wand-magic-sparkles"></i> Run</button>
                    <button id="improverStopBtn" class="action-btn secondary hidden"><i class="fa-solid fa-stop"></i> Stop</button>
                    <span id="improverStatus" class="improver-status"></span>
                </div>

                <div class="improver-results" id="improverResults"></div>

                <div class="improver-footer">
                    <button id="improverApplyBtn" class="action-btn primary" disabled><i class="fa-solid fa-check"></i> Apply selected</button>
                    <button id="improverCloseFooterBtn" class="action-btn secondary">Close</button>
                </div>
            </div>
        </div>
    </div>`;

    document.body.insertAdjacentHTML('beforeend', html);
}

function attachEvents() {
    const modal = document.getElementById('cardImproverModal');
    if (!modal) return;

    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeImprover();
    });

    document.getElementById('improverCloseBtn')?.addEventListener('click', () => closeImprover());
    document.getElementById('improverCloseFooterBtn')?.addEventListener('click', () => closeImprover());

    document.getElementById('improverRunBtn')?.addEventListener('click', () => runSelectedTasks());
    document.getElementById('improverStopBtn')?.addEventListener('click', () => {
        _runAbort?.abort();
    });

    document.getElementById('improverStProfile')?.addEventListener('change', (e) => {
        setOpt('stProfileId', e.target.value);
        updateProfileStatus();
    });

    const greetCheck = modal.querySelector('.improver-task-check[data-task="greetings"]');
    greetCheck?.addEventListener('change', () => {
        document.getElementById('improverGreetingCountRow')?.classList.toggle('hidden', !greetCheck.checked);
    });

    document.getElementById('improverApplyBtn')?.addEventListener('click', () => applySelected());

    // Results list is re-rendered from `_results`; delegate interactions.
    document.getElementById('improverResults')?.addEventListener('click', (e) => {
        const regenBtn = e.target.closest('.improver-result-regen');
        if (regenBtn) {
            const id = regenBtn.closest('.improver-result')?.dataset.resultId;
            const result = _results.find(r => r.id === id);
            if (result && result.type !== 'cleanup') regenerateResult(result);
            return;
        }
        const removeBtn = e.target.closest('.improver-result-remove');
        if (removeBtn) {
            const id = removeBtn.closest('.improver-result')?.dataset.resultId;
            _results = _results.filter(r => r.id !== id);
            renderResults();
        }
    });

    document.getElementById('improverResults')?.addEventListener('change', (e) => {
        const applyBox = e.target.closest('.improver-result-apply');
        if (applyBox) {
            const id = applyBox.closest('.improver-result')?.dataset.resultId;
            const result = _results.find(r => r.id === id);
            if (result) result.apply = applyBox.checked;
        }
    });

    // Keep edited result text in state before Apply reads it.
    document.getElementById('improverResults')?.addEventListener('input', (e) => {
        const ta = e.target.closest('.improver-result-textarea, .improver-greeting-textarea');
        if (ta) syncResultFromDom();
    });
}

// Pull textarea edits back into the result objects (cheap; called on input and before apply).
function syncResultFromDom() {
    const root = document.getElementById('improverResults');
    if (!root) return;
    root.querySelectorAll('.improver-result').forEach(card => {
        const result = _results.find(r => r.id === card.dataset.resultId);
        if (!result) return;
        if (result.type === 'field') {
            const ta = card.querySelector('.improver-result-textarea');
            if (ta) result.value = ta.value;
        } else if (result.type === 'greetings') {
            const tas = [...card.querySelectorAll('.improver-greeting-textarea')];
            result.newOnes = tas.map(t => t.value).filter(v => v.trim());
        }
    });
}

function setStatus(text) {
    const el = document.getElementById('improverStatus');
    if (el) el.textContent = text || '';
}

function setRunning(on) {
    _running = on;
    document.getElementById('improverRunBtn')?.classList.toggle('hidden', on);
    document.getElementById('improverStopBtn')?.classList.toggle('hidden', !on);
    document.querySelectorAll('.improver-task-check').forEach(cb => { cb.disabled = on; });
    const countEl = document.getElementById('improverGreetingCount');
    if (countEl) countEl.disabled = on;
    const instr = document.getElementById('improverInstructions');
    if (instr) instr.disabled = on;
    updateApplyState();
}

function updateApplyState() {
    syncResultFromDom();
    const btn = document.getElementById('improverApplyBtn');
    if (!btn) return;
    const hasApplicable = _results.some(r => r.apply && !r.applied);
    btn.disabled = _running || !hasApplicable;
}

async function loadProfiles() {
    const dot = document.getElementById('improverConnectionDot');
    const label = document.getElementById('improverConnectionLabel');
    const selectEl = document.getElementById('improverStProfile');
    if (!dot || !label || !selectEl) return;

    dot.className = 'improver-connection-dot neutral';
    label.textContent = 'Loading profiles...';
    selectEl.classList.add('hidden');

    try {
        const s = await CoreAPI.getLlmSettings();
        if (s.error) throw new Error('Could not fetch SillyTavern settings');

        _activeSource = s.activeSource;
        _activeModel = s.activeModel;
        _activePreset = s.activePreset;
        const ccProfiles = s.profiles || [];

        if (!s.hasProfiles || !ccProfiles.length) {
            _loadedProfiles = [];
            dot.className = _activeSource ? 'improver-connection-dot connected' : 'improver-connection-dot neutral';
            label.textContent = _activeSource
                ? `${_activeSource}${_activeModel ? ' / ' + _activeModel : ''} (no profiles)`
                : 'No Chat Completion profiles found - create one in SillyTavern';
            return;
        }

        _loadedProfiles = ccProfiles;
        selectEl.innerHTML = ccProfiles.map(p =>
            `<option value="${CoreAPI.escapeHtml(p.id)}">${CoreAPI.escapeHtml(p.name || p.api || 'Unnamed')}</option>`
        ).join('');

        const savedId = getOpt('stProfileId');
        if (savedId && ccProfiles.some(p => p.id === savedId)) selectEl.value = savedId;
        else if (s.selectedProfileId && ccProfiles.some(p => p.id === s.selectedProfileId)) selectEl.value = s.selectedProfileId;
        else selectEl.value = ccProfiles[0].id;
        setOpt('stProfileId', selectEl.value);

        selectEl.classList.remove('hidden');
        updateProfileStatus();
    } catch (err) {
        console.error('[CardImprover] Failed to load profiles:', err);
        _loadedProfiles = [];
        dot.className = 'improver-connection-dot disconnected';
        label.textContent = 'Could not reach SillyTavern server';
    }
}

function updateProfileStatus() {
    const dot = document.getElementById('improverConnectionDot');
    const label = document.getElementById('improverConnectionLabel');
    if (!dot || !label) return;
    const profile = getSelectedProfile();
    const source = profile?.api || _activeSource;
    const model = profile?.model || _activeModel;
    if (!source) {
        dot.className = 'improver-connection-dot neutral';
        label.textContent = 'No active Chat Completion source';
        return;
    }
    dot.className = 'improver-connection-dot connected';
    label.textContent = model || source;
}

function renderTarget() {
    const el = document.getElementById('improverTarget');
    if (!el || !_char) return;
    const name = _char.name || 'this character';
    const notes = [];
    if (_char._slim) notes.push('card data is still loading');
    el.innerHTML = `<i class="fa-solid fa-id-badge"></i> <span>Improving <strong>${CoreAPI.escapeHtml(name)}</strong>` +
        (notes.length ? ` <em>(${CoreAPI.escapeHtml(notes.join(', '))})</em>` : '') + `</span>` +
        `<small>Changes are written to the saved card only when you press Apply.</small>`;
}

// ========================================
// RESULT RENDERING
// ========================================

function renderResults() {
    const root = document.getElementById('improverResults');
    if (!root) return;
    if (!_results.length) {
        root.innerHTML = '';
        updateApplyState();
        return;
    }
    root.innerHTML = _results.map(result => renderResultCard(result)).join('');
    updateApplyState();
}

function renderResultCard(result) {
    const id = CoreAPI.escapeHtml(result.id);
    const appliedBadge = result.applied ? ' <span class="improver-applied-badge"><i class="fa-solid fa-check"></i> applied</span>' : '';
    const head = `
        <div class="improver-result-head">
            <label class="improver-result-apply-label">
                <input type="checkbox" class="improver-result-apply"${result.apply ? ' checked' : ''}${result.applied ? ' disabled' : ''}>
                <span>Apply</span>
            </label>
            <h4>${CoreAPI.escapeHtml(result.label)}${appliedBadge}</h4>
            ${result.type !== 'cleanup'
                ? `<button type="button" class="improver-result-regen" title="Generate a different result"${_running ? ' disabled' : ''}><i class="fa-solid fa-rotate"></i> Regenerate</button>` : ''}
            <button type="button" class="improver-result-remove" title="Discard this result"><i class="fa-solid fa-xmark"></i></button>
        </div>`;

    if (result.type === 'field') {
        return `<div class="improver-result" data-result-id="${id}">
            ${head}
            <textarea class="glass-input improver-result-textarea" rows="6" autocomplete="one-time-code">${CoreAPI.escapeHtml(result.value)}</textarea>
        </div>`;
    }
    if (result.type === 'greetings') {
        const items = result.newOnes.map((g, i) => `
            <div class="improver-greeting-item">
                <div class="improver-greeting-head">Greeting ${i + 1} <span>will be added to Alternate Greetings</span></div>
                <textarea class="glass-input improver-greeting-textarea" rows="5" autocomplete="one-time-code">${CoreAPI.escapeHtml(g)}</textarea>
            </div>`).join('');
        return `<div class="improver-result" data-result-id="${id}">
            ${head}
            ${items}
            <small class="improver-result-footnote">Existing ${result.existing.length} alternate greeting${result.existing.length === 1 ? '' : 's'} stay as they are; these are appended.</small>
        </div>`;
    }
    // cleanup
    const keys = Object.keys(result.changes || {});
    const LABELS = { description: 'Description', personality: 'Personality', scenario: 'Scenario', first_mes: 'First message', mes_example: 'Example dialogue', system_prompt: 'System prompt', post_history_instructions: 'Post-history instructions', creator_notes: "Creator's notes", alternate_greetings: 'Alternate greetings' };
    const summary = keys.length
        ? keys.map(k => {
            const before = result.changes[k].before;
            const after = result.changes[k].after;
            const shrink = Array.isArray(before)
                ? `${before.length} greeting${before.length === 1 ? '' : 's'} cleaned`
                : `${before.length} -> ${after.length} chars`;
            return `<li><strong>${CoreAPI.escapeHtml(LABELS[k] || k)}</strong> <span>${CoreAPI.escapeHtml(shrink)}</span></li>`;
        }).join('')
        : '<li class="improver-clean-none">Nothing to clean - the text is already tidy.</li>';
    return `<div class="improver-result" data-result-id="${id}">
        ${head}
        <ul class="improver-clean-list">${summary}</ul>
    </div>`;
}

// ========================================
// RUNNING
// ========================================

function getSelectedTaskKeys() {
    return [...document.querySelectorAll('#cardImproverModal .improver-task-check:checked')].map(cb => cb.dataset.task);
}

function makeId() {
    return `imp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function runSelectedTasks() {
    if (_running || !_char) return;
    const keys = getSelectedTaskKeys();
    if (!keys.length) { CoreAPI.showToast('Pick at least one thing to improve', 'info'); return; }

    _runAbort = new AbortController();
    const { signal } = _runAbort;
    setRunning(true);
    setStatus('Working...');

    try {
        for (const key of keys) {
            if (signal.aborted) break;
            const task = ALL_FIELD_TASKS.concat([{ key: 'cleanup', label: 'Text cleanup' }, { key: 'greetings', label: 'New greetings' }]).find(t => t.key === key);
            if (!task) continue;
            setStatus(`${task.label}...`);
            try {
                const result = await runSingleTask(key, signal);
                if (signal.aborted) break;
                // Replace an earlier result for the same field so Apply cannot write conflicting versions.
                _results = _results.filter(r => !(r.type === result.type && r.field === result.field));
                result.id = makeId();
                _results.push(result);
                renderResults();
            } catch (err) {
                if (err?.isCancelled || err?.name === 'AbortError') break;
                console.error('[CardImprover] Task failed:', key, err);
                CoreAPI.showToast(`${task.label} failed: ${err.message || err}`, 'error', 6000);
            }
        }
    } finally {
        _runAbort = null;
        setRunning(false);
        setStatus(signal.aborted ? 'Stopped.' : '');
    }
}

async function runSingleTask(key, signal) {
    if (key === 'cleanup') return computeCleanup(_char);
    if (key === 'greetings') {
        const count = parseInt(document.getElementById('improverGreetingCount')?.value || '3', 10) || 3;
        return runGreetingTask(count, _char, signal);
    }
    const task = ALL_FIELD_TASKS.find(t => t.key === key);
    if (!task) throw new Error(`Unknown task: ${key}`);
    return runFieldTask(task, _char, signal);
}

async function regenerateResult(result) {
    if (_running || !_char) return;
    _runAbort = new AbortController();
    const { signal } = _runAbort;
    setRunning(true);
    setStatus(`Regenerating ${result.label}...`);
    try {
        const key = result.type === 'greetings' ? 'greetings' : result.field;
        const fresh = await runSingleTask(key, signal);
        if (signal.aborted) return;
        fresh.id = result.id;
        fresh.apply = true;
        _results = _results.map(r => r.id === result.id ? fresh : r);
        renderResults();
    } catch (err) {
        if (!(err?.isCancelled || err?.name === 'AbortError')) {
            CoreAPI.showToast(`Regenerate failed: ${err.message || err}`, 'error', 6000);
        }
    } finally {
        _runAbort = null;
        setRunning(false);
        setStatus('');
    }
}

// ========================================
// APPLY
// ========================================

async function applySelected() {
    if (_running || !_char) return;
    syncResultFromDom();
    const chosen = _results.filter(r => r.apply && !r.applied);
    if (!chosen.length) { CoreAPI.showToast('No results selected to apply', 'info'); return; }

    const updates = {};
    for (const r of chosen) {
        if (r.type === 'field') {
            updates[r.field] = r.value;
        } else if (r.type === 'greetings') {
            updates.alternate_greetings = [...(r.existing || []), ...(r.newOnes || []).map(g => g.trim()).filter(Boolean)];
        } else if (r.type === 'cleanup') {
            for (const [field, change] of Object.entries(r.changes || {})) {
                updates[field] = change.after;
            }
        }
    }
    if (!Object.keys(updates).length) { CoreAPI.showToast('Nothing to apply', 'info'); return; }

    const applyBtn = document.getElementById('improverApplyBtn');
    if (applyBtn) applyBtn.disabled = true;
    setStatus('Saving to card...');

    try {
        const ok = await CoreAPI.applyCardFieldUpdates(_char.avatar, updates, { awaitNotify: true });
        if (!ok) throw new Error('the card write failed');
        chosen.forEach(r => { r.applied = true; r.apply = false; });
        _char = CoreAPI.getCharacterByAvatar?.(_char.avatar) || _char;
        try { window.syncEditFieldsAfterAi?.(updates); } catch (e) { console.warn('[CardImprover] Edit pane sync failed:', e); }
        CoreAPI.showToast(`Updated ${Object.keys(updates).length} field${Object.keys(updates).length === 1 ? '' : 's'} on "${_char.name || 'character'}"`, 'success');
        renderResults();
        setStatus('');
    } catch (err) {
        console.error('[CardImprover] Apply failed:', err);
        CoreAPI.showToast(`Could not save changes: ${err.message || err}`, 'error', 6000);
        setStatus('');
        updateApplyState();
    }
}

// ========================================
// OPEN / CLOSE
// ========================================

async function openImprover() {
    const char = window.activeChar;
    if (!char) { CoreAPI.showToast('Open a character first', 'info'); return; }
    _char = char;

    if (!document.getElementById('cardImproverModal')) {
        createModal();
        attachEvents();
    }

    _results = [];
    renderResults();
    setStatus('');
    renderTarget();

    // Hydrate lazy-loaded (slim) cards so the prompts get the real text.
    if (_char._slim) {
        try { await CoreAPI.hydrateCharacter(_char); } catch { /* still try with what we have */ }
        renderTarget();
    }
    const instr = document.getElementById('improverInstructions');
    if (instr) instr.value = '';
    const greetRow = document.getElementById('improverGreetingCountRow');
    const greetCheck = document.querySelector('#cardImproverModal .improver-task-check[data-task="greetings"]');
    if (greetRow && greetCheck) greetRow.classList.toggle('hidden', !greetCheck.checked);

    document.getElementById('cardImproverModal')?.classList.add('visible');
    loadProfiles();
}

function closeImprover() {
    if (_running) {
        CoreAPI.showConfirm?.({
            title: 'Stop and close?',
            message: 'A generation is still running. Closing will stop it and discard its results.',
            confirmLabel: 'Stop & Close',
            cancelLabel: 'Keep Open',
            danger: true,
        }).then(ok => { if (ok) forceClose(); });
        return;
    }
    forceClose();
}

function forceClose() {
    _runAbort?.abort();
    document.getElementById('cardImproverModal')?.classList.remove('visible');
    _results = [];
    _char = null;
}

function init() {
    // The Edit tab button lives in library.html, which is loaded before this module.
    document.addEventListener('click', (e) => {
        const btn = e.target.closest('#improveCardBtn');
        if (btn) {
            e.preventDefault();
            window.openCardImprover?.();
        }
    });
    // Keyboard: Escape closes this modal (the overlay registry covers the rest).
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const modal = document.getElementById('cardImproverModal');
        if (modal?.classList.contains('visible')) closeImprover();
    });
}

export { openImprover, closeImprover, init };

// init is called by module-loader right after import (it only binds the delegated listeners);
// keeping it out of the default export avoids running it a second time via ModuleLoader.initAll.
export default { openImprover, closeImprover };
