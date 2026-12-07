// ==UserScript==
// @name         AMQ Anime List Song Stats
// @namespace    https://animemusicquiz.com/
// @version      1.0.2
// @description  Calculates song, anime, artist, and difficulty stats for your linked anime list inside Settings > Anime List.
// @author       Hyther / Gemini
// @homepageURL  https://github.com/hyther1111/gm_scripts
// @updateURL    https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-anime-list-song-stats.user.js
// @downloadURL  https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-anime-list-song-stats.user.js
// @match        https://animemusicquiz.com/*
// @grant        GM_xmlhttpRequest
// @connect      graphql.anilist.co
// @connect      myanimelist.net
// @connect      anisongdb.com
// ==/UserScript==

(function () {
    'use strict';

    // Customize the 5 difficulty tiers (AMQ difficulty = % of players who guess it right)
    const DIFFICULTY_TIERS = {
        beginner: { label: 'Beginner', min: 80, max: 100 }, // 80% - 100%
        easy:     { label: 'Easy',     min: 60, max: 80  }, // 60% - 79.99%
        medium:   { label: 'Medium',   min: 40, max: 60  }, // 40% - 59.99%
        hard:     { label: 'Hard',     min: 20, max: 40  }, // 20% - 39.99%
        expert:   { label: 'Expert',   min: 0,  max: 20  }, //  0% - 19.99%
    };

    const ANISONGDB_BATCH_SIZE = 200;
    const BATCH_DELAY_MS = 300;

    if (document.getElementById('startPage')) return;

    // --- HTTP Helper ---
    function gmFetch(url, options = {}) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: options.method || 'GET',
                url,
                headers: options.headers || {},
                data: options.body || undefined,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) {
                        try {
                            resolve(JSON.parse(res.responseText));
                        } catch (err) {
                            reject(new Error(`Invalid JSON from ${url}`));
                        }
                    } else {
                        reject(new Error(`HTTP ${res.status} from ${url}`));
                    }
                },
                onerror: () => reject(new Error(`Network error contacting ${url}`)),
                ontimeout: () => reject(new Error(`Request timed out: ${url}`)),
            });
        });
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // --- DOM Helpers ---
    function getAnimeListContainer() {
        const direct = document.getElementById('smAnimeListContainer');
        if (direct) return direct;

        const modal = document.getElementById('settingModal');
        if (!modal) return null;
        const candidates = modal.querySelectorAll('.settingContentContainer, .tab-pane, div');
        for (const el of candidates) {
            if (el.textContent.includes('Included Entries') && el.textContent.includes('AniList Username')) {
                return el;
            }
        }
        return null;
    }

    function findIncludedEntriesHeading(container) {
        const els = container.querySelectorAll('h1, h2, h3, h4, h5, p, div, span, label');
        let best = null;
        for (const el of els) {
            if (el.children.length === 0 && el.textContent.trim() === 'Included Entries') {
                best = el;
            }
        }
        return best;
    }

    function findInputByLabelOrPlaceholder(container, keyword) {
        const lower = keyword.toLowerCase();
        const inputs = container.querySelectorAll('input[type="text"], input:not([type])');
        for (const input of inputs) {
            const ph = (input.placeholder || '').toLowerCase();
            const id = (input.id || '').toLowerCase();
            if (ph.includes(lower) || id.includes(lower)) return input;
        }
        return null;
    }

    function getIncludedStatuses(container) {
        const statusMap = {
            watching: true,
            completed: true,
            onHold: true,
            dropped: true,
            planning: false,
        };

        const labels = {
            watching: ['watching'],
            completed: ['completed'],
            onHold: ['on hold', 'onhold', 'paused'],
            dropped: ['dropped'],
            planning: ['planning', 'plan to watch'],
        };

        const checkboxes = container.querySelectorAll('input[type="checkbox"]');
        for (const cb of checkboxes) {
            const text = (
                (cb.closest('label')?.textContent || '') + ' ' +
                (cb.parentElement?.textContent || '') + ' ' +
                (cb.id || '')
            ).toLowerCase();

            for (const [key, keywords] of Object.entries(labels)) {
                if (keywords.some((kw) => text.includes(kw))) {
                    statusMap[key] = cb.checked;
                }
            }
        }
        return statusMap;
    }

    function getLinkedUser(container) {
        const anilistInput =
            document.getElementById('smAnilistInput') ||
            findInputByLabelOrPlaceholder(container, 'anilist');
        const malInput =
            document.getElementById('smMalInput') ||
            findInputByLabelOrPlaceholder(container, 'mal');

        const anilistUser = anilistInput?.value?.trim();
        const malUser = malInput?.value?.trim();

        if (anilistUser) return { platform: 'anilist', username: anilistUser };
        if (malUser) return { platform: 'mal', username: malUser };
        return null;
    }

    // --- Fetch Anime IDs ---
    async function fetchAniListMalIds(username, included) {
        const query = `
            query ($userName: String) {
                MediaListCollection(userName: $userName, type: ANIME) {
                    lists {
                        entries {
                            status
                            media {
                                id
                                idMal
                            }
                        }
                    }
                }
            }
        `;

        const data = await gmFetch('https://graphql.anilist.co', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query, variables: { userName: username } }),
        });

        if (data.errors?.length) {
            throw new Error(`AniList error: ${data.errors[0].message}`);
        }

        const lists = data?.data?.MediaListCollection?.lists || [];
        const malIds = new Set();
        const totalListAnime = new Set();

        const statusAllowed = (status) => {
            if (status === 'CURRENT' || status === 'REPEATING') return included.watching;
            if (status === 'COMPLETED') return included.completed;
            if (status === 'PAUSED') return included.onHold;
            if (status === 'DROPPED') return included.dropped;
            if (status === 'PLANNING') return included.planning;
            return false;
        };

        for (const list of lists) {
            for (const entry of list.entries || []) {
                if (!statusAllowed(entry.status)) continue;
                totalListAnime.add(entry.media.id);
                if (entry.media.idMal) malIds.add(entry.media.idMal);
            }
        }

        return { malIds: [...malIds], listCount: totalListAnime.size };
    }

    async function fetchMalIds(username, included) {
        const malIds = new Set();
        let offset = 0;

        const statusAllowed = (status) => {
            if (status === 1) return included.watching;
            if (status === 2) return included.completed;
            if (status === 3) return included.onHold;
            if (status === 4) return included.dropped;
            if (status === 6) return included.planning;
            return false;
        };

        while (true) {
            const url = `https://myanimelist.net/animelist/${encodeURIComponent(username)}/load.json?offset=${offset}&status=7`;
            const page = await gmFetch(url);
            if (!Array.isArray(page) || page.length === 0) break;

            for (const item of page) {
                if (statusAllowed(item.status) && item.anime_id) {
                    malIds.add(item.anime_id);
                }
            }

            if (page.length < 300) break;
            offset += 300;
            await sleep(250);
        }

        return { malIds: [...malIds], listCount: malIds.size };
    }

    // --- Fetch Songs from AnisongDB ---
    async function fetchAnisongDbSongs(malIds, onProgress) {
        const allSongs = [];
        const totalBatches = Math.ceil(malIds.length / ANISONGDB_BATCH_SIZE);

        for (let i = 0; i < malIds.length; i += ANISONGDB_BATCH_SIZE) {
            const batchNum = Math.floor(i / ANISONGDB_BATCH_SIZE) + 1;
            onProgress(`Fetching (${batchNum}/${totalBatches})...`);

            const chunk = malIds.slice(i, i + ANISONGDB_BATCH_SIZE);
            const songs = await gmFetch('https://anisongdb.com/api/mal_ids_request', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mal_ids: chunk,
                    opening_filter: true,
                    ending_filter: true,
                    insert_filter: true,
                }),
            });

            if (Array.isArray(songs)) {
                allSongs.push(...songs);
            }

            if (i + ANISONGDB_BATCH_SIZE < malIds.length) {
                await sleep(BATCH_DELAY_MS);
            }
        }
        return allSongs;
    }

    // --- Compute Stats ---
    function calculateStats(songs, listCount) {
        const seenSongs = new Set();
        const uniqueAnimes = new Set();
        const uniqueArtists = new Set();

        let totalSongs = 0;
        let opCount = 0;
        let edCount = 0;
        let insertCount = 0;

        let difficultySum = 0;
        let ratedCount = 0;
        let unratedCount = 0;

        const tiers = {
            beginner: 0,
            easy: 0,
            medium: 0,
            hard: 0,
            expert: 0,
        };

        for (const song of songs) {
            if (song.annId != null) uniqueAnimes.add(song.annId);

            const songKey = (song.songName && song.songArtist)
                ? `${song.songName.trim().toLowerCase()}|${song.songArtist.trim().toLowerCase()}`
                : (song.annSongId ?? `${song.annId}|${song.songType}|${song.songName}|${song.songArtist}`);
            if (seenSongs.has(songKey)) continue;
            seenSongs.add(songKey);

            totalSongs++;

            const typeStr = (song.songType || '').toLowerCase();
            if (typeStr.startsWith('opening')) opCount++;
            else if (typeStr.startsWith('ending')) edCount++;
            else if (typeStr.startsWith('insert')) insertCount++;

            if (Array.isArray(song.artists) && song.artists.length > 0) {
                for (const artist of song.artists) {
                    if (artist?.id != null) uniqueArtists.add(`id:${artist.id}`);
                    else if (artist?.names?.[0]) uniqueArtists.add(`name:${artist.names[0].toLowerCase()}`);
                }
            } else if (song.songArtist) {
                uniqueArtists.add(`name:${song.songArtist.trim().toLowerCase()}`);
            }

            const diff = song.songDifficulty;
            if (typeof diff === 'number' && !Number.isNaN(diff)) {
                difficultySum += diff;
                ratedCount++;

                if (diff >= DIFFICULTY_TIERS.beginner.min) tiers.beginner++;
                else if (diff >= DIFFICULTY_TIERS.easy.min) tiers.easy++;
                else if (diff >= DIFFICULTY_TIERS.medium.min) tiers.medium++;
                else if (diff >= DIFFICULTY_TIERS.hard.min) tiers.hard++;
                else tiers.expert++;
            } else {
                unratedCount++;
            }
        }

        const avgDifficulty = ratedCount > 0 ? (difficultySum / ratedCount) : null;

        return {
            totalSongs,
            opCount,
            edCount,
            insertCount,
            totalAnimes: uniqueAnimes.size,
            listCount,
            totalArtists: uniqueArtists.size,
            avgDifficulty,
            unratedCount,
            tiers,
        };
    }

    function formatPlainText(stats, user) {
        const lines = [
            `AMQ List Stats (${user.platform.toUpperCase()}: ${user.username})`,
            `- Total Songs: ${stats.totalSongs.toLocaleString()}`,
            `- OP: ${stats.opCount.toLocaleString()}`,
            `- ED: ${stats.edCount.toLocaleString()}`,
            `- Insert: ${stats.insertCount.toLocaleString()}`,
            `- Total Animes (in AMQ / List): ${stats.totalAnimes.toLocaleString()} / ${stats.listCount.toLocaleString()}`,
            `- Total Artists: ${stats.totalArtists.toLocaleString()}`,
            `- Average Difficulty (Guess Rate): ${stats.avgDifficulty !== null ? stats.avgDifficulty.toFixed(2) + '%' : 'N/A'}`,
            `- Beginner (${DIFFICULTY_TIERS.beginner.min}-${DIFFICULTY_TIERS.beginner.max}%): ${stats.tiers.beginner.toLocaleString()}`,
            `- Easy (${DIFFICULTY_TIERS.easy.min}-${DIFFICULTY_TIERS.easy.max}%): ${stats.tiers.easy.toLocaleString()}`,
            `- Medium (${DIFFICULTY_TIERS.medium.min}-${DIFFICULTY_TIERS.medium.max}%): ${stats.tiers.medium.toLocaleString()}`,
            `- Hard (${DIFFICULTY_TIERS.hard.min}-${DIFFICULTY_TIERS.hard.max}%): ${stats.tiers.hard.toLocaleString()}`,
            `- Expert (${DIFFICULTY_TIERS.expert.min}-${DIFFICULTY_TIERS.expert.max}%): ${stats.tiers.expert.toLocaleString()}`,
        ];
        if (stats.unratedCount > 0) {
            lines.push(`- Unrated: ${stats.unratedCount.toLocaleString()}`);
        }
        return lines.join('\n');
    }

    // --- Styles & Popup Modal ---
    function injectStyles() {
        if (document.getElementById('amqListStatsStyle')) return;
        const style = document.createElement('style');
        style.id = 'amqListStatsStyle';
        style.textContent = `
            #amqCalcStatsBtn {
                margin-left: 10px;
                padding: 3px 10px;
                font-size: 12px;
                line-height: 1.4;
                vertical-align: middle;
            }
            #amqListStatsOverlay {
                display: none;
                position: fixed;
                inset: 0;
                z-index: 10000;
                background: rgba(0, 0, 0, 0.65);
                align-items: center;
                justify-content: center;
            }
            #amqListStatsOverlay.open {
                display: flex;
            }
            #amqListStatsCard {
                width: 440px;
                max-width: 92vw;
                background: #2f2f2f;
                border: 1px solid #4a4a4a;
                border-radius: 6px;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.75);
                color: #e6e6e6;
                overflow: hidden;
                font-size: 13px;
            }
            #amqListStatsHeader {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px 14px;
                background: #232323;
                border-bottom: 1px solid #444;
            }
            #amqListStatsTitle {
                font-size: 15px;
                font-weight: 700;
                color: #fff;
            }
            #amqListStatsClose {
                background: none;
                border: none;
                color: #aaa;
                font-size: 20px;
                line-height: 1;
                cursor: pointer;
                padding: 0 4px;
            }
            #amqListStatsClose:hover {
                color: #fff;
            }
            #amqListStatsBody {
                padding: 14px 16px;
                line-height: 1.6;
            }
            #amqListStatsFooter {
                display: flex;
                justify-content: flex-end;
                gap: 8px;
                padding: 10px 14px;
                background: #262626;
                border-top: 1px solid #3f3f3f;
            }
            .amq-stats-grid {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 5px 18px;
            }
            .amq-stats-divider {
                grid-column: 1 / -1;
                border-top: 1px solid rgba(255, 255, 255, 0.14);
                margin: 6px 0;
            }
            .amq-stats-row {
                display: flex;
                justify-content: space-between;
                gap: 8px;
            }
            .amq-stats-label {
                color: #bdbdbd;
            }
            .amq-stats-val {
                font-weight: 700;
                color: #ffffff;
            }
            .amq-stats-full {
                grid-column: 1 / -1;
            }
            .amq-stats-error {
                color: #ff7b7b;
                text-align: center;
                padding: 8px 0;
            }
        `;
        document.head.appendChild(style);
    }

    function ensurePopupModal() {
        let overlay = document.getElementById('amqListStatsOverlay');
        if (overlay) return overlay;

        overlay = document.createElement('div');
        overlay.id = 'amqListStatsOverlay';
        overlay.innerHTML = `
            <div id="amqListStatsCard" role="dialog" aria-modal="true">
                <div id="amqListStatsHeader">
                    <span id="amqListStatsTitle">Anime List Stats</span>
                    <button type="button" id="amqListStatsClose" title="Close">&times;</button>
                </div>
                <div id="amqListStatsBody"></div>
                <div id="amqListStatsFooter">
                    <button type="button" id="amqCopyStatsBtn" class="btn btn-primary btn-sm" style="display:none;">Copy</button>
                    <button type="button" id="amqCloseStatsBtn" class="btn btn-default btn-sm">Close</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const closeModal = () => overlay.classList.remove('open');
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) closeModal();
        });
        document.getElementById('amqListStatsClose').addEventListener('click', closeModal);
        document.getElementById('amqCloseStatsBtn').addEventListener('click', closeModal);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && overlay.classList.contains('open')) {
                closeModal();
            }
        });

        return overlay;
    }

    function injectUI() {
        const container = getAnimeListContainer();
        if (!container || document.getElementById('amqCalcStatsBtn')) return false;

        injectStyles();
        const overlay = ensurePopupModal();
        const titleEl = document.getElementById('amqListStatsTitle');
        const bodyEl = document.getElementById('amqListStatsBody');
        const copyBtn = document.getElementById('amqCopyStatsBtn');

        const calcBtn = document.createElement('button');
        calcBtn.type = 'button';
        calcBtn.id = 'amqCalcStatsBtn';
        calcBtn.className = 'btn btn-primary';
        calcBtn.textContent = 'Calculate stats';

        // Place next to the "Included Entries" heading to avoid extra vertical height
        const heading = findIncludedEntriesHeading(container);
        if (heading) {
            heading.appendChild(calcBtn);
        } else {
            const fallbackWrap = document.createElement('div');
            fallbackWrap.style.cssText = 'text-align:center; margin-top:8px;';
            calcBtn.style.marginLeft = '0';
            fallbackWrap.appendChild(calcBtn);
            container.appendChild(fallbackWrap);
        }

        let lastPlainText = '';

        copyBtn.addEventListener('click', () => {
            if (!lastPlainText) return;
            navigator.clipboard.writeText(lastPlainText).then(() => {
                const orig = copyBtn.textContent;
                copyBtn.textContent = 'Copied!';
                setTimeout(() => { copyBtn.textContent = orig; }, 1500);
            });
        });

        calcBtn.addEventListener('click', async () => {
            const user = getLinkedUser(container);
            if (!user) {
                titleEl.textContent = 'Anime List Stats';
                bodyEl.innerHTML = `<div class="amq-stats-error">Please enter an AniList or MyAnimeList username above first.</div>`;
                copyBtn.style.display = 'none';
                overlay.classList.add('open');
                return;
            }

            const included = getIncludedStatuses(container);
            calcBtn.disabled = true;
            copyBtn.style.display = 'none';

            try {
                calcBtn.textContent = `Fetching ${user.platform === 'anilist' ? 'AniList' : 'MAL'}...`;
                const { malIds, listCount } =
                    user.platform === 'anilist'
                        ? await fetchAniListMalIds(user.username, included)
                        : await fetchMalIds(user.username, included);

                if (malIds.length === 0) {
                    throw new Error('No anime found for the selected "Included Entries" statuses (check username or list privacy).');
                }

                const songs = await fetchAnisongDbSongs(malIds, (msg) => {
                    calcBtn.textContent = msg;
                });

                const stats = calculateStats(songs, listCount);
                lastPlainText = formatPlainText(stats, user);

                titleEl.textContent = `Anime List Stats (${user.platform === 'anilist' ? 'AniList' : 'MAL'}: ${user.username})`;
                bodyEl.innerHTML = `
                    <div class="amq-stats-grid">
                        <div class="amq-stats-row amq-stats-full">
                            <span class="amq-stats-label">Total Songs</span>
                            <span class="amq-stats-val">${stats.totalSongs.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">OP</span>
                            <span class="amq-stats-val">${stats.opCount.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">ED</span>
                            <span class="amq-stats-val">${stats.edCount.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Insert</span>
                            <span class="amq-stats-val">${stats.insertCount.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Total Artists</span>
                            <span class="amq-stats-val">${stats.totalArtists.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row amq-stats-full">
                            <span class="amq-stats-label">Total Animes (in AMQ / List)</span>
                            <span class="amq-stats-val">${stats.totalAnimes.toLocaleString()} / ${stats.listCount.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row amq-stats-full">
                            <span class="amq-stats-label">Average Difficulty (Guess Rate)</span>
                            <span class="amq-stats-val">${stats.avgDifficulty !== null ? stats.avgDifficulty.toFixed(2) + '%' : 'N/A'}</span>
                        </div>

                        <div class="amq-stats-divider"></div>

                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Beginner (${DIFFICULTY_TIERS.beginner.min}–${DIFFICULTY_TIERS.beginner.max}%)</span>
                            <span class="amq-stats-val">${stats.tiers.beginner.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Easy (${DIFFICULTY_TIERS.easy.min}–${DIFFICULTY_TIERS.easy.max}%)</span>
                            <span class="amq-stats-val">${stats.tiers.easy.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Medium (${DIFFICULTY_TIERS.medium.min}–${DIFFICULTY_TIERS.medium.max}%)</span>
                            <span class="amq-stats-val">${stats.tiers.medium.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Hard (${DIFFICULTY_TIERS.hard.min}–${DIFFICULTY_TIERS.hard.max}%)</span>
                            <span class="amq-stats-val">${stats.tiers.hard.toLocaleString()}</span>
                        </div>
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Expert (${DIFFICULTY_TIERS.expert.min}–${DIFFICULTY_TIERS.expert.max}%)</span>
                            <span class="amq-stats-val">${stats.tiers.expert.toLocaleString()}</span>
                        </div>
                        ${stats.unratedCount > 0 ? `
                        <div class="amq-stats-row">
                            <span class="amq-stats-label">Unrated</span>
                            <span class="amq-stats-val">${stats.unratedCount.toLocaleString()}</span>
                        </div>` : ''}
                    </div>
                `;
                copyBtn.style.display = 'inline-block';
                overlay.classList.add('open');
            } catch (err) {
                titleEl.textContent = 'Anime List Stats';
                bodyEl.innerHTML = `<div class="amq-stats-error">${err.message}</div>`;
                copyBtn.style.display = 'none';
                overlay.classList.add('open');
            } finally {
                calcBtn.disabled = false;
                calcBtn.textContent = 'Calculate stats';
            }
        });

        return true;
    }

    const initInterval = setInterval(() => {
        const loading = document.getElementById('loadingScreen');
        const isReady = !loading || loading.classList.contains('hidden');
        if (isReady && injectUI()) {
            clearInterval(initInterval);
        }
    }, 500);
})();
