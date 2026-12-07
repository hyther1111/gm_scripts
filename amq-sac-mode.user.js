// ==UserScript==
// @name         AMQ Song / Artist / Composer Mode (Silent Sync + Panel)
// @namespace    https://animemusicquiz.com/
// @version      1.0.0
// @description  Zero-lag, native-styled Song, Artist, and togglable Composer mode for AMQ with spectator lock, persistent band-member & AKA alias cache, Coop team sharing (script users only), romaji/Greek matching, and an in-page settings modal.
// @author       Hyther
// @match        https://animemusicquiz.com/*
// @match        https://*.animemusicquiz.com/*
// @downloadURL  https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-sac-mode.user.js
// @updateURL    https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-sac-mode.user.js
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      anisongdb.com
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';

    if (document.getElementById('startPage')) return;

    const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    const initInterval = setInterval(() => {
        const loading = document.getElementById('loadingScreen');
        if (
            loading &&
            loading.classList.contains('hidden') &&
            W.quiz &&
            W.Listener &&
            W.socket &&
            document.getElementById('qpAnswerInputContainer')
        ) {
            clearInterval(initInterval);
            bootstrap();
        }
    }, 350);

    /* =========================================================================
       1. CONFIG & STATE
    ========================================================================= */
    const STORAGE_KEY = 'amq_sac_settings_v9';
    const ALIAS_DB_NAME = 'amq_sac_aliases_v1';
    const ALIAS_DB_STORE = 'songs';
    const GROUP_DB_STORE = 'groups';
    const LEGACY_SIG = 'sa-';
    const DROPDOWN_LIMIT = 30;
    const MAX_ANSWER_LEN = 140;
    const MQTT_BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';

    const settings = Object.assign({
        enabled: true,
        composerEnabled: false,
        flipSA: false,            // false = Song -> Artist, true = Artist -> Song
        allowGroupMembers: true,  // true = any member of a group counts as correct
        allowAliases: true,       // true = artist/composer AKA aliases count as correct
        coopSharedAnswers: true,  // true = teammates with this script share correct answers in Coop/Team mode
        syncMode: 'silent'        // 'silent' (zero chat) | 'chat' (legacy sa-) | 'off'
    }, JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));

    function saveSettings() {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    }

    const state = {
        inQuiz: false,
        isSpectator: false,
        guessingPhase: false,
        sentRevealThisRound: false,
        roundId: 0,
        dbLoaded: false,
        dbLoading: false,
        nativeResultTarget: 'text',
        submitted: { song: '', artist: '', composer: '' },
        locked: { song: false, artist: false, composer: false },
        lastSongInfo: null,
        scriptUsers: new Set(),          // Canonical names of active players confirmed to have the script
        playerAnswers: new Map(),        // playerName -> { sv, av, cv, hasComposer }
        avatarBoxes: new Map(),          // playerName -> { inner, nativeBox, boxes }
        artistById: new Map(),           // artistId -> name
        groupById: new Map(),            // groupId -> name
        groupMembersById: new Map(),     // groupId -> Set<memberName>
        groupSubgroupsById: new Map(),   // groupId -> Set<childGroupId>
        groupMembersByName: new Map(),   // compact(groupName) -> Set<memberName> (from libraryMasterList)
        persistedGroupMembers: new Map(),// compact(groupName) -> Set<memberName> (from IndexedDB / AnisongDB)
        songAliasCache: new Map(),       // songKey -> { a: [], am: [], c: [], cm: [] }
        aliasPending: new Set(),         // songKeys currently being fetched
        lists: { songs: [], artists: [], composers: [] },
        sets: { songs: new Set(), artists: new Set(), composers: new Set() }
    };

    /* =========================================================================
       2. ZERO-DEPENDENCY SILENT RELAY (MQTT 3.1.1 OVER WEBSOCKET)
    ========================================================================= */
    class SilentMqttRelay {
        constructor(url, onMessage, onConnect) {
            this.url = url;
            this.onMessage = onMessage;
            this.onConnect = onConnect;
            this.ws = null;
            this.topic = null;
            this.connected = false;
            this.queue = [];
            this.pingTimer = null;
            this.reconnectTimer = null;
            this.enc = new TextEncoder();
            this.dec = new TextDecoder();
        }

        encodeVarLen(len) {
            const out = [];
            do {
                let b = len % 128;
                len = Math.floor(len / 128);
                if (len > 0) b |= 0x80;
                out.push(b);
            } while (len > 0);
            return out;
        }

        encodeStr(str) {
            const bytes = this.enc.encode(str);
            const out = new Uint8Array(2 + bytes.length);
            out[0] = (bytes.length >> 8) & 0xff;
            out[1] = bytes.length & 0xff;
            out.set(bytes, 2);
            return out;
        }

        concat(...arrays) {
            let total = 0;
            for (const a of arrays) total += a.length;
            const res = new Uint8Array(total);
            let offset = 0;
            for (const a of arrays) {
                res.set(a, offset);
                offset += a.length;
            }
            return res;
        }

        buildConnect() {
            const clientId = 'amqsac_' + Math.random().toString(36).slice(2, 11);
            const varHeader = new Uint8Array([0x00, 0x04, 77, 81, 84, 84, 0x04, 0x02, 0x00, 0x3C]);
            const payload = this.encodeStr(clientId);
            const fixed = new Uint8Array([0x10, ...this.encodeVarLen(varHeader.length + payload.length)]);
            return this.concat(fixed, varHeader, payload);
        }

        buildSubscribe(topic) {
            const pktId = new Uint8Array([0x00, 0x01]);
            const topicBytes = this.encodeStr(topic);
            const qos = new Uint8Array([0x00]);
            const rem = pktId.length + topicBytes.length + qos.length;
            const fixed = new Uint8Array([0x82, ...this.encodeVarLen(rem)]);
            return this.concat(fixed, pktId, topicBytes, qos);
        }

        buildPublish(topic, text) {
            const topicBytes = this.encodeStr(topic);
            const payloadBytes = this.enc.encode(text);
            const rem = topicBytes.length + payloadBytes.length;
            const fixed = new Uint8Array([0x30, ...this.encodeVarLen(rem)]);
            return this.concat(fixed, topicBytes, payloadBytes);
        }

        connect(topic) {
            if (!topic) return;
            if (this.topic === topic && this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) {
                return;
            }
            this.disconnect();
            this.topic = topic;

            try {
                this.ws = new W.WebSocket(this.url, ['mqtt']);
                this.ws.binaryType = 'arraybuffer';
            } catch (_) {
                return;
            }

            this.ws.onopen = () => {
                if (this.ws && this.ws.readyState === 1) {
                    this.ws.send(this.buildConnect());
                }
            };

            this.ws.onmessage = (ev) => {
                const buf = new Uint8Array(ev.data);
                let offset = 0;
                while (offset < buf.length) {
                    const header = buf[offset++];
                    const pktType = header >> 4;
                    let mult = 1;
                    let remLen = 0;
                    let b = 0;
                    do {
                        if (offset >= buf.length) return;
                        b = buf[offset++];
                        remLen += (b & 127) * mult;
                        mult *= 128;
                    } while ((b & 128) !== 0);

                    const end = offset + remLen;
                    if (end > buf.length) return;

                    if (pktType === 2) {
                        this.connected = true;
                        if (this.ws && this.ws.readyState === 1 && this.topic) {
                            this.ws.send(this.buildSubscribe(this.topic));
                            while (this.queue.length) {
                                const msg = this.queue.shift();
                                this.ws.send(this.buildPublish(this.topic, msg));
                            }
                            if (this.onConnect) this.onConnect();
                        }
                        clearInterval(this.pingTimer);
                        this.pingTimer = setInterval(() => {
                            if (this.ws && this.ws.readyState === 1) {
                                this.ws.send(new Uint8Array([0xC0, 0x00]));
                            }
                        }, 30000);
                    } else if (pktType === 3) {
                        const qos = (header >> 1) & 3;
                        const tLen = (buf[offset] << 8) | buf[offset + 1];
                        offset += 2;
                        const topicStr = this.dec.decode(buf.subarray(offset, offset + tLen));
                        offset += tLen;
                        if (qos > 0) offset += 2;
                        const body = this.dec.decode(buf.subarray(offset, end));
                        if (this.onMessage) this.onMessage(topicStr, body);
                    }

                    offset = end;
                }
            };

            this.ws.onclose = () => {
                this.connected = false;
                clearInterval(this.pingTimer);
                if (state.inQuiz && settings.enabled && settings.syncMode === 'silent' && this.topic) {
                    clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = setTimeout(() => {
                        if (state.inQuiz && settings.syncMode === 'silent') {
                            this.connect(this.topic);
                        }
                    }, 2000);
                }
            };
        }

        publish(obj) {
            if (!this.topic) return;
            const text = JSON.stringify(obj);
            if (this.connected && this.ws && this.ws.readyState === 1) {
                this.ws.send(this.buildPublish(this.topic, text));
            } else {
                if (this.queue.length < 16) this.queue.push(text);
                if (!this.ws || this.ws.readyState > 1) this.connect(this.topic);
            }
        }

        disconnect() {
            clearInterval(this.pingTimer);
            clearTimeout(this.reconnectTimer);
            this.connected = false;
            this.queue.length = 0;
            if (this.ws) {
                try {
                    this.ws.onclose = null;
                    this.ws.close();
                } catch (_) {}
                this.ws = null;
            }
        }
    }

    function sendSilentPresence(type = 'hi') {
        if (!settings.enabled || settings.syncMode !== 'silent' || !W.selfName || isSpectating()) return;
        silentRelay.publish({ t: type, u: W.selfName });
    }

    const silentRelay = new SilentMqttRelay(
        MQTT_BROKER_URL,
        (_topic, body) => {
            try {
                handleSilentPacket(JSON.parse(body));
            } catch (_) {}
        },
        () => {
            sendSilentPresence('hi');
        }
    );

    function computeRoomTopic() {
        if (!W.quiz || !W.quiz.players) return null;
        const names = [];
        for (const id of Object.keys(W.quiz.players)) {
            const p = W.quiz.players[id];
            const n = p && (p.name || p._name);
            if (n) names.push(n.toLowerCase());
        }
        if (names.length === 0) return null;
        names.sort();
        return 'amq/sac/v9/' + hashCode(names.join(',')).toString(16);
    }

    function ensureSilentConnection() {
        if (!settings.enabled || settings.syncMode !== 'silent' || !state.inQuiz) {
            silentRelay.disconnect();
            return;
        }
        const topic = computeRoomTopic();
        if (topic) silentRelay.connect(topic);
    }

    /* =========================================================================
       3. TRANSLITERATION, ROMAJI FOLDING & PRE-INDEXED DATABASE
    ========================================================================= */
    const CHAR_MAP = {
        'α': 'a', 'β': 'b', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'ζ': 'z', 'η': 'e',
        'θ': 'th', 'ι': 'i', 'κ': 'k', 'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x',
        'ο': 'o', 'π': 'p', 'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't', 'υ': 'u',
        'φ': 'f', 'χ': 'x', 'ψ': 'ps', 'ω': 'o',
        'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd',
        'þ': 'th', 'ı': 'i', '×': 'x', '∞': 'infinity',
        'а': 'a', 'в': 'b', 'е': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o',
        'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j'
    };

    const ALT_CHAR_MAP = {
        'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'ε': 'epsilon',
        'ζ': 'zeta', 'η': 'n', 'θ': 'theta', 'λ': 'lambda', 'μ': 'myu',
        'π': 'pi', 'σ': 'sigma', 'υ': 'y', 'φ': 'ph', 'χ': 'ch',
        'ψ': 'psi', 'ω': 'omega', 'ß': 'b'
    };

    const NON_ASCII_RE = /[^\x00-\x7f]/;

    function transliterate(str, useAlt = false) {
        if (!str) return '';
        const base = str
            .toLowerCase()
            .normalize('NFKC')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '');

        if (!NON_ASCII_RE.test(base)) return base;

        let out = '';
        for (let i = 0; i < base.length; i++) {
            const ch = base[i];
            if (useAlt && ALT_CHAR_MAP[ch]) out += ALT_CHAR_MAP[ch];
            else if (CHAR_MAP[ch]) out += CHAR_MAP[ch];
            else out += ch;
        }
        return out;
    }

    function normalizeText(str, useAlt = false) {
        if (!str) return '';
        return transliterate(str, useAlt)
            .replace(/[^\p{L}\p{N}\s]/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function romajiFold(normStr) {
        if (!normStr) return '';
        return normStr
            .replace(/ou/g, 'o')
            .replace(/oo/g, 'o')
            .replace(/oh(?=[bcdfghjklmnpqrstvwxyz])/g, 'o')
            .replace(/uu/g, 'u')
            .replace(/aa/g, 'a')
            .replace(/ii/g, 'i')
            .replace(/ee/g, 'e')
            .replace(/jy([auo])/g, 'j$1')
            .replace(/zy([auo])/g, 'j$1')
            .replace(/sy([auo])/g, 'sh$1')
            .replace(/ty([auo])/g, 'ch$1')
            .replace(/m([bp])/g, 'n$1');
    }

    function compactText(normStr) {
        return normStr.replace(/\s+/g, '');
    }

    function makeIndexEntry(raw) {
        const norm = normalizeText(raw, false);
        const compact = compactText(norm);
        const words = norm ? norm.split(' ') : [];
        let revCompact = '';
        if (words.length === 2) revCompact = words[1] + words[0];
        else if (words.length === 3) revCompact = words[2] + words[1] + words[0];

        const romajiNorm = romajiFold(norm);
        const romajiCompact = compactText(romajiNorm);
        const rWords = romajiNorm ? romajiNorm.split(' ') : [];
        let romajiRevCompact = '';
        if (rWords.length === 2) romajiRevCompact = rWords[1] + rWords[0];
        else if (rWords.length === 3) romajiRevCompact = rWords[2] + rWords[1] + rWords[0];

        let altCompact = '';
        if (NON_ASCII_RE.test(raw)) {
            const alt = compactText(normalizeText(raw, true));
            if (alt && alt !== compact) altCompact = alt;
        }

        return { raw, norm, compact, revCompact, romajiCompact, romajiRevCompact, altCompact };
    }

    function addEntry(type, raw) {
        if (!raw || typeof raw !== 'string') return;
        const trimmed = raw.trim();
        if (!trimmed || state.sets[type].has(trimmed)) return;
        state.sets[type].add(trimmed);
        state.lists[type].push(makeIndexEntry(trimmed));
    }

    function addMemberToGroup(gid, memberName) {
        if (gid == null || !memberName || typeof memberName !== 'string') return;
        const key = String(gid);
        const trimmed = memberName.trim();
        if (!trimmed) return;
        if (!state.groupMembersById.has(key)) state.groupMembersById.set(key, new Set());
        state.groupMembersById.get(key).add(trimmed);
    }

    function addSubgroupToGroup(parentGid, childGid) {
        if (parentGid == null || childGid == null) return;
        const pk = String(parentGid);
        const ck = String(childGid);
        if (pk === ck) return;
        if (!state.groupSubgroupsById.has(pk)) state.groupSubgroupsById.set(pk, new Set());
        state.groupSubgroupsById.get(pk).add(ck);
    }

    function collectGroupRefs(gid, val, isGroupHint) {
        if (val == null) return;
        if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) collectGroupRefs(gid, val[i], isGroupHint);
            return;
        }
        if (typeof val === 'number' || typeof val === 'string') {
            const idStr = String(val);
            if (isGroupHint) {
                if (state.groupById.has(idStr)) addSubgroupToGroup(gid, idStr);
            } else if (state.artistById.has(idStr)) {
                addMemberToGroup(gid, state.artistById.get(idStr));
            }
            return;
        }
        if (typeof val === 'object') {
            if (typeof val.name === 'string') addMemberToGroup(gid, val.name);
            if (val.artistId != null && state.artistById.has(String(val.artistId))) {
                addMemberToGroup(gid, state.artistById.get(String(val.artistId)));
            }
            if (val.groupId != null && state.groupById.has(String(val.groupId))) {
                addSubgroupToGroup(gid, val.groupId);
            }
            if (val.id != null) {
                const idStr = String(val.id);
                if (isGroupHint && state.groupById.has(idStr)) addSubgroupToGroup(gid, idStr);
                else if (!isGroupHint && state.artistById.has(idStr)) addMemberToGroup(gid, state.artistById.get(idStr));
            }
            if (val.artists) collectGroupRefs(gid, val.artists, false);
            if (val.artistIds) collectGroupRefs(gid, val.artistIds, false);
            if (val.members) collectGroupRefs(gid, val.members, false);
            if (val.lineUps) collectGroupRefs(gid, val.lineUps, false);
            if (val.lineups) collectGroupRefs(gid, val.lineups, false);
            if (val.groups) collectGroupRefs(gid, val.groups, true);
            if (val.groupIds) collectGroupRefs(gid, val.groupIds, true);
        }
    }

    function getExpandedGroupMembers(gid, visited = new Set()) {
        const key = String(gid);
        if (visited.has(key)) return [];
        visited.add(key);

        const out = [];
        const direct = state.groupMembersById.get(key);
        if (direct) direct.forEach(n => out.push(n));

        const subs = state.groupSubgroupsById.get(key);
        if (subs) {
            subs.forEach(subId => {
                const subName = state.groupById.get(subId);
                if (subName) out.push(subName);
                getExpandedGroupMembers(subId, visited).forEach(n => out.push(n));
            });
        }
        return out;
    }

    async function loadMasterList() {
        if (state.dbLoaded || state.dbLoading) return;
        state.dbLoading = true;
        try {
            const resp = await W.fetch('https://animemusicquiz.com/libraryMasterList', {
                credentials: 'same-origin'
            });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const data = await resp.json();

            const songSet = new Set();
            const artistSet = new Set();
            const composerSet = new Set();

            state.artistById.clear();
            state.groupById.clear();
            state.groupMembersById.clear();
            state.groupSubgroupsById.clear();
            state.groupMembersByName.clear();

            if (data.songMap) {
                for (const k in data.songMap) {
                    const name = data.songMap[k]?.name;
                    if (name) songSet.add(name.trim());
                }
            }
            if (data.artistMap) {
                for (const k in data.artistMap) {
                    const name = data.artistMap[k]?.name;
                    if (name) {
                        const t = name.trim();
                        state.artistById.set(String(k), t);
                        artistSet.add(t);
                        composerSet.add(t);
                    }
                }
            }
            if (data.groupMap) {
                for (const k in data.groupMap) {
                    const name = data.groupMap[k]?.name;
                    if (name) {
                        const t = name.trim();
                        state.groupById.set(String(k), t);
                        artistSet.add(t);
                        composerSet.add(t);
                    }
                }
            }
            if (data.composerMap) {
                for (const k in data.composerMap) {
                    const name = data.composerMap[k]?.name;
                    if (name) composerSet.add(name.trim());
                }
            }

            if (data.artistMap) {
                for (const k in data.artistMap) {
                    const a = data.artistMap[k];
                    const name = a?.name?.trim();
                    if (!name) continue;
                    const groupRefs = a.groups || a.groupIds;
                    if (Array.isArray(groupRefs)) {
                        for (let i = 0; i < groupRefs.length; i++) {
                            const ref = groupRefs[i];
                            const gid = (ref && typeof ref === 'object') ? (ref.groupId ?? ref.id) : ref;
                            if (gid != null) addMemberToGroup(gid, name);
                        }
                    }
                }
            }

            if (data.groupMap) {
                for (const k in data.groupMap) {
                    const g = data.groupMap[k];
                    if (!g || typeof g !== 'object') continue;
                    collectGroupRefs(k, g.artists, false);
                    collectGroupRefs(k, g.artistIds, false);
                    collectGroupRefs(k, g.members, false);
                    collectGroupRefs(k, g.lineUps, false);
                    collectGroupRefs(k, g.lineups, false);
                    collectGroupRefs(k, g.groups, true);
                    collectGroupRefs(k, g.groupIds, true);
                }

                for (const k in data.groupMap) {
                    const gName = state.groupById.get(String(k));
                    if (!gName) continue;
                    const members = getExpandedGroupMembers(k);
                    if (members.length === 0) continue;
                    const key = compactText(normalizeText(gName, false));
                    if (!key) continue;
                    if (!state.groupMembersByName.has(key)) state.groupMembersByName.set(key, new Set());
                    const target = state.groupMembersByName.get(key);
                    for (let i = 0; i < members.length; i++) target.add(members[i]);
                }
            }

            const buildList = (set, key) => {
                const arr = Array.from(set).sort((a, b) => a.length - b.length || a.localeCompare(b));
                state.sets[key] = set;
                state.lists[key] = new Array(arr.length);
                for (let i = 0; i < arr.length; i++) {
                    state.lists[key][i] = makeIndexEntry(arr[i]);
                }
            };

            buildList(songSet, 'songs');
            buildList(artistSet, 'artists');
            buildList(composerSet, 'composers');

            state.dbLoaded = true;
        } catch (err) {
            console.warn('[SAC] libraryMasterList load failed:', err);
        } finally {
            state.dbLoading = false;
        }
    }

    /* =========================================================================
       3B. EXACT-SONG AKA ALIAS & PERSISTENT BAND-MEMBER CACHE (INDEXEDDB)
    ========================================================================= */
    let aliasDBPromise = null;

    function openAliasDB() {
        if (aliasDBPromise) return aliasDBPromise;
        aliasDBPromise = new Promise((resolve, reject) => {
            try {
                const req = indexedDB.open(ALIAS_DB_NAME, 2);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(ALIAS_DB_STORE)) {
                        db.createObjectStore(ALIAS_DB_STORE);
                    }
                    if (!db.objectStoreNames.contains(GROUP_DB_STORE)) {
                        db.createObjectStore(GROUP_DB_STORE);
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            } catch (e) {
                reject(e);
            }
        });
        return aliasDBPromise;
    }

    async function loadAliasCache() {
        try {
            const db = await openAliasDB();
            const tx = db.transaction([ALIAS_DB_STORE, GROUP_DB_STORE], 'readonly');

            const songReq = tx.objectStore(ALIAS_DB_STORE).openCursor();
            songReq.onsuccess = () => {
                const cursor = songReq.result;
                if (!cursor) return;
                if (cursor.key && cursor.value) {
                    state.songAliasCache.set(String(cursor.key), cursor.value);
                }
                cursor.continue();
            };

            const groupReq = tx.objectStore(GROUP_DB_STORE).openCursor();
            groupReq.onsuccess = () => {
                const cursor = groupReq.result;
                if (!cursor) return;
                if (cursor.key && Array.isArray(cursor.value)) {
                    const gKey = String(cursor.key);
                    if (!state.persistedGroupMembers.has(gKey)) {
                        state.persistedGroupMembers.set(gKey, new Set());
                    }
                    const target = state.persistedGroupMembers.get(gKey);
                    for (let i = 0; i < cursor.value.length; i++) {
                        if (typeof cursor.value[i] === 'string') target.add(cursor.value[i]);
                    }
                }
                cursor.continue();
            };
        } catch (_) {}
    }

    async function persistSongAliases(songKey, record) {
        try {
            const db = await openAliasDB();
            const tx = db.transaction(ALIAS_DB_STORE, 'readwrite');
            tx.objectStore(ALIAS_DB_STORE).put(record, songKey);
        } catch (_) {}
    }

    async function persistGroupMembers(groupKey, membersArray) {
        try {
            const db = await openAliasDB();
            const tx = db.transaction(GROUP_DB_STORE, 'readwrite');
            tx.objectStore(GROUP_DB_STORE).put(membersArray, groupKey);
        } catch (_) {}
    }

    function getSongAliasKey(songInfo) {
        if (!songInfo) return '';
        if (songInfo.annSongId != null) return 'ann:' + songInfo.annSongId;
        const s = compactText(normalizeText(songInfo.songName || '', false));
        const a = compactText(normalizeText(songInfo.artist || '', false));
        if (!s) return '';
        return `sa:${s}|${a}`;
    }

    function extractNestedMemberNames(members, outSet) {
        if (!Array.isArray(members)) return;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || typeof m !== 'object') continue;
            if (Array.isArray(m.names)) {
                for (let j = 0; j < m.names.length; j++) {
                    const n = m.names[j];
                    if (typeof n === 'string' && n.trim()) outSet.add(n.trim());
                }
            }
            if (Array.isArray(m.members)) extractNestedMemberNames(m.members, outSet);
        }
    }

    function cacheAnisongGroups(list) {
        if (!Array.isArray(list)) return;
        for (let i = 0; i < list.length; i++) {
            const entry = list[i];
            if (!entry || typeof entry !== 'object' || !Array.isArray(entry.members) || entry.members.length === 0) {
                continue;
            }
            const memberSet = new Set();
            extractNestedMemberNames(entry.members, memberSet);
            if (memberSet.size === 0) continue;

            const groupNames = Array.isArray(entry.names) ? entry.names : [];
            for (let j = 0; j < groupNames.length; j++) {
                const gName = groupNames[j];
                if (typeof gName !== 'string' || !gName.trim()) continue;
                const gKey = compactText(normalizeText(gName, false));
                if (!gKey) continue;
                if (!state.persistedGroupMembers.has(gKey)) {
                    state.persistedGroupMembers.set(gKey, new Set());
                }
                const target = state.persistedGroupMembers.get(gKey);
                let changed = false;
                memberSet.forEach(m => {
                    if (!target.has(m)) {
                        target.add(m);
                        changed = true;
                    }
                });
                if (changed) persistGroupMembers(gKey, Array.from(target));
            }
        }
    }

    function collectAnisongPersonNames(list, creditedStr, primarySet, memberSet) {
        if (!Array.isArray(list)) return;
        const creditedCompact = compactText(normalizeText(creditedStr || '', false));

        for (let i = 0; i < list.length; i++) {
            const entry = list[i];
            if (!entry || typeof entry !== 'object') continue;
            const names = Array.isArray(entry.names)
                ? entry.names.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim())
                : [];

            const isCreditedMatch = !creditedCompact || list.length === 1 ||
                names.some(n => compactText(normalizeText(n, false)) === creditedCompact);

            for (let j = 0; j < names.length; j++) {
                if (isCreditedMatch) primarySet.add(names[j]);
                memberSet.add(names[j]);
            }

            if (Array.isArray(entry.members)) {
                collectAnisongPersonNames(entry.members, '', memberSet, memberSet);
            }
        }
    }

    function findMatchingAnisongRows(rows, songInfo) {
        if (!Array.isArray(rows) || rows.length === 0) return [];

        if (songInfo.annSongId != null) {
            const byId = rows.filter(r => r && Number(r.annSongId) === Number(songInfo.annSongId));
            if (byId.length > 0) return byId;
        }

        const targetSong = compactText(normalizeText(songInfo.songName || '', false));
        const targetArtist = compactText(normalizeText(songInfo.artist || '', false));
        const targetAnnId = songInfo.annId ?? songInfo.siteIds?.annId ?? null;

        return rows.filter(r => {
            if (!r) return false;
            const rSong = compactText(normalizeText(r.songName || '', false));
            if (targetSong && rSong !== targetSong) return false;
            if (targetAnnId != null && r.annId != null && Number(r.annId) !== Number(targetAnnId)) return false;

            if (!targetArtist) return true;
            const rArt = compactText(normalizeText(r.songArtist || '', false));
            if (rArt === targetArtist) return true;
            if (Array.isArray(r.artists)) {
                return r.artists.some(a =>
                    Array.isArray(a?.names) &&
                    a.names.some(n => compactText(normalizeText(n, false)) === targetArtist)
                );
            }
            return false;
        });
    }

    function requestAnisongSearch(payload) {
        return new Promise((resolve) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                resolve(null);
                return;
            }
            try {
                GM_xmlhttpRequest({
                    method: 'POST',
                    url: 'https://anisongdb.com/api/search_request',
                    headers: { 'Content-Type': 'application/json' },
                    timeout: 2500,
                    data: JSON.stringify(payload),
                    onload: (res) => {
                        try {
                            if (res.status >= 200 && res.status < 300) {
                                const parsed = JSON.parse(res.responseText);
                                resolve(Array.isArray(parsed) ? parsed : null);
                            } else {
                                resolve(null);
                            }
                        } catch (_) {
                            resolve(null);
                        }
                    },
                    onerror: () => resolve(null),
                    ontimeout: () => resolve(null)
                });
            } catch (_) {
                resolve(null);
            }
        });
    }

    async function fetchSongAliasesIfNeeded(songInfo, roundToken) {
        if ((!settings.allowAliases && !settings.allowGroupMembers) || !songInfo || !songInfo.songName) return;
        const songKey = getSongAliasKey(songInfo);
        if (!songKey || state.songAliasCache.has(songKey) || state.aliasPending.has(songKey)) return;

        state.aliasPending.add(songKey);
        try {
            const baseReq = {
                and_logic: true,
                ignore_duplicate: false,
                opening_filter: true,
                ending_filter: true,
                insert_filter: true,
                song_name_search_filter: { search: songInfo.songName, partial_match: false }
            };
            if (songInfo.artist) {
                baseReq.artist_search_filter = {
                    search: songInfo.artist,
                    partial_match: true,
                    group_granularity: 0,
                    max_other_artist: 99
                };
            }

            let rows = await requestAnisongSearch(baseReq);
            let matched = findMatchingAnisongRows(rows, songInfo);

            if (matched.length === 0 && songInfo.artist) {
                const fallbackRows = await requestAnisongSearch({
                    and_logic: false,
                    ignore_duplicate: false,
                    opening_filter: true,
                    ending_filter: true,
                    insert_filter: true,
                    song_name_search_filter: { search: songInfo.songName, partial_match: false }
                });
                if (fallbackRows !== null) rows = fallbackRows;
                matched = findMatchingAnisongRows(rows, songInfo);
            }

            const aPrimary = new Set();
            const aMembers = new Set();
            const cPrimary = new Set();
            const cMembers = new Set();

            for (let i = 0; i < matched.length; i++) {
                const r = matched[i];
                collectAnisongPersonNames(r.artists, songInfo.artist, aPrimary, aMembers);
                collectAnisongPersonNames(r.composers, songInfo.composer || songInfo.composerInfo?.name, cPrimary, cMembers);
                cacheAnisongGroups(r.artists);
                cacheAnisongGroups(r.composers);
            }

            if (rows !== null) {
                const record = {
                    a: Array.from(aPrimary),
                    am: Array.from(aMembers),
                    c: Array.from(cPrimary),
                    cm: Array.from(cMembers)
                };
                state.songAliasCache.set(songKey, record);
                if (matched.length > 0) persistSongAliases(songKey, record);
            }
        } finally {
            state.aliasPending.delete(songKey);
            if (state.roundId === roundToken && state.lastSongInfo === songInfo) {
                gradeAllPlayers(songInfo, false);
            }
        }
    }

    /* =========================================================================
       4. FOCUS & TAB CYCLING (ANIME NAME <-> SONG <-> ARTIST <-> COMPOSER)
    ========================================================================= */
    function isSpectating() {
        if (W.quiz && typeof W.quiz.isSpectator === 'boolean') return W.quiz.isSpectator;
        return state.isSpectator;
    }

    function syncInputDisabledState() {
        if (!ui.inputs) return;
        const nativeInput = document.getElementById('qpAnswerInput');
        const spectating = isSpectating();
        const shouldDisable = spectating || !state.guessingPhase || Boolean(nativeInput && nativeInput.disabled);

        for (const key of ['song', 'artist', 'composer']) {
            const inp = ui.inputs[key];
            if (!inp) continue;
            inp.disabled = shouldDisable;
            if (shouldDisable) {
                if (spectating) {
                    inp.value = '';
                    ui.containers?.[key]?.classList.remove('sac-locked');
                }
                if (document.activeElement === inp) inp.blur();
                ui.dropdowns?.[key]?.close();
            }
        }
    }

    function refreshSpectatorState() {
        if (W.quiz && typeof W.quiz.isSpectator === 'boolean') {
            state.isSpectator = W.quiz.isSpectator;
        }
        if (isSpectating() && W.selfName) {
            state.scriptUsers.delete(canonicalPlayerName(W.selfName));
        }
        syncInputDisabledState();
    }

    function observeNativeInputState() {
        const nativeInput = document.getElementById('qpAnswerInput');
        if (!nativeInput || nativeInput._sacDisableObs) return;
        const obs = new MutationObserver(() => syncInputDisabledState());
        obs.observe(nativeInput, { attributes: true, attributeFilter: ['disabled'] });
        nativeInput._sacDisableObs = obs;
    }

    function getFocusOrder() {
        const list = [];
        const nativeInput = document.getElementById('qpAnswerInput');
        if (nativeInput && !nativeInput.disabled) list.push(nativeInput);

        if (settings.enabled && !isSpectating() && ui.inputs) {
            const roles = settings.flipSA
                ? (settings.composerEnabled ? ['artist', 'song', 'composer'] : ['artist', 'song'])
                : (settings.composerEnabled ? ['song', 'artist', 'composer'] : ['song', 'artist']);
            for (const r of roles) {
                const el = ui.inputs[r];
                if (el && !el.disabled) list.push(el);
            }
        }
        return list;
    }

    function moveFocusStep(currentEl, delta) {
        const order = getFocusOrder();
        if (order.length < 2) return false;
        const idx = order.indexOf(currentEl);
        if (idx === -1) return false;
        const nextEl = order[(idx + delta + order.length) % order.length];
        if (nextEl) {
            nextEl.focus();
            return true;
        }
        return false;
    }

    function isNativeAnimeDropdownOpen() {
        const container = document.getElementById('qpAnswerInputContainer');
        if (!container) return false;
        const ul = container.querySelector('ul');
        if (!ul || ul.hidden) return false;
        const cs = W.getComputedStyle(ul);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        return ul.querySelectorAll('li').length > 0;
    }

    function bindNativeTabHook() {
        const nativeInput = document.getElementById('qpAnswerInput');
        if (!nativeInput || nativeInput._sacTabBound) return;
        nativeInput._sacTabBound = true;

        nativeInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Tab' || !settings.enabled) return;
            if (!e.shiftKey && isNativeAnimeDropdownOpen()) return;
            e.preventDefault();
            e.stopPropagation();
            moveFocusStep(nativeInput, e.shiftKey ? -1 : 1);
        }, true);
    }

    /* =========================================================================
       5. ZERO-LAG NATIVE AMQ DROPDOWN (ROMAJI + GREEK + REVERSED NAME SEARCH)
    ========================================================================= */
    class FastDropdown {
        constructor(containerEl, inputEl, listKey, onSubmit) {
            this.container = containerEl;
            this.input = inputEl;
            this.listKey = listKey;
            this.onSubmit = onSubmit;
            this.matches = [];
            this.activeIndex = -1;
            this.isOpen = false;
            this.lastTokens = [];
            this.lastRomajiTokens = [];
            this.lastCompact = '';

            this.menu = document.createElement('ul');
            this.menu.className = 'sac-dropdown';
            this.container.appendChild(this.menu);

            this.bindEvents();
        }

        bindEvents() {
            this.input.addEventListener('input', () => {
                if (this.input.disabled || isSpectating()) {
                    this.close();
                    return;
                }
                this.search(this.input.value);
            });

            this.input.addEventListener('keydown', (e) => {
                if (this.input.disabled || isSpectating()) return;
                if (e.key === 'ArrowDown') {
                    if (!this.isOpen) return;
                    e.preventDefault();
                    this.move(1);
                } else if (e.key === 'ArrowUp') {
                    if (!this.isOpen) return;
                    e.preventDefault();
                    this.move(-1);
                } else if (e.key === 'Tab') {
                    if (!e.shiftKey && this.isOpen && this.matches.length > 0) {
                        e.preventDefault();
                        e.stopPropagation();
                        const pick = this.matches[this.activeIndex >= 0 ? this.activeIndex : 0];
                        this.select(pick.raw, false);
                    } else {
                        this.close();
                        e.preventDefault();
                        e.stopPropagation();
                        moveFocusStep(this.input, e.shiftKey ? -1 : 1);
                    }
                } else if (e.key === 'Escape') {
                    this.close();
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (this.isOpen && this.activeIndex >= 0 && this.matches[this.activeIndex]) {
                        this.select(this.matches[this.activeIndex].raw, true);
                    } else {
                        this.close();
                        this.onSubmit(this.input.value.trim());
                    }
                }
            });

            this.input.addEventListener('blur', () => setTimeout(() => this.close(), 120));

            this.menu.addEventListener('mousedown', (e) => {
                const li = e.target.closest('li[data-idx]');
                if (!li) return;
                e.preventDefault();
                const idx = Number(li.dataset.idx);
                if (this.matches[idx]) this.select(this.matches[idx].raw, true);
            });
        }

        search(query) {
            const qNorm = normalizeText(query);
            if (!qNorm) {
                this.close();
                return;
            }
            const qCompact = compactText(qNorm);
            const qRomajiNorm = romajiFold(qNorm);
            const qRomajiCompact = compactText(qRomajiNorm);
            const qRomajiTokens = qRomajiNorm.split(' ').filter(Boolean);

            this.lastTokens = qNorm.split(' ').filter(Boolean);
            this.lastRomajiTokens = qRomajiTokens;
            this.lastCompact = qRomajiCompact;

            const list = state.lists[this.listKey];
            const startsBucket = [];
            const includesBucket = [];
            const extraBucket = [];

            for (let i = 0; i < list.length; i++) {
                const item = list[i];
                const idx = item.compact.indexOf(qCompact);
                if (idx === 0) {
                    startsBucket.push(item);
                    if (startsBucket.length >= DROPDOWN_LIMIT) break;
                    continue;
                }
                if (idx > 0) {
                    if (includesBucket.length < DROPDOWN_LIMIT) includesBucket.push(item);
                    continue;
                }

                const rIdx = item.romajiCompact.indexOf(qRomajiCompact);
                if (rIdx === 0) {
                    if (startsBucket.length < DROPDOWN_LIMIT) startsBucket.push(item);
                    continue;
                }
                if (rIdx > 0) {
                    if (includesBucket.length < DROPDOWN_LIMIT) includesBucket.push(item);
                    continue;
                }

                if (extraBucket.length < DROPDOWN_LIMIT) {
                    if (item.romajiRevCompact && item.romajiRevCompact.includes(qRomajiCompact)) {
                        extraBucket.push(item);
                    } else if (item.altCompact && item.altCompact.includes(qCompact)) {
                        extraBucket.push(item);
                    } else if (qRomajiTokens.length > 1) {
                        let allFound = true;
                        for (let t = 0; t < qRomajiTokens.length; t++) {
                            if (!item.romajiCompact.includes(qRomajiTokens[t])) {
                                allFound = false;
                                break;
                            }
                        }
                        if (allFound) extraBucket.push(item);
                    }
                }
            }

            this.matches = startsBucket.concat(includesBucket, extraBucket).slice(0, DROPDOWN_LIMIT);
            this.activeIndex = -1;
            this.render();
        }

        renderHighlightedItem(li, raw, hlRegex) {
            if (hlRegex) {
                hlRegex.lastIndex = 0;
                let lastIdx = 0;
                let matched = false;
                let m;
                while ((m = hlRegex.exec(raw)) !== null) {
                    matched = true;
                    if (m.index > lastIdx) {
                        li.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
                    }
                    const b = document.createElement('b');
                    b.textContent = m[0];
                    li.appendChild(b);
                    lastIdx = hlRegex.lastIndex;
                }
                if (matched) {
                    if (lastIdx < raw.length) li.appendChild(document.createTextNode(raw.slice(lastIdx)));
                    return;
                }
            }

            if (this.lastCompact && NON_ASCII_RE.test(raw)) {
                let mapped = '';
                const owners = [];
                for (let i = 0; i < raw.length; i++) {
                    const piece = compactText(romajiFold(normalizeText(raw[i], false)));
                    for (let j = 0; j < piece.length; j++) {
                        mapped += piece[j];
                        owners.push(i);
                    }
                }
                const pos = mapped.indexOf(this.lastCompact);
                if (pos !== -1) {
                    const startOrig = owners[pos];
                    const endOrig = owners[pos + this.lastCompact.length - 1] + 1;
                    if (startOrig > 0) li.appendChild(document.createTextNode(raw.slice(0, startOrig)));
                    const b = document.createElement('b');
                    b.textContent = raw.slice(startOrig, endOrig);
                    li.appendChild(b);
                    if (endOrig < raw.length) li.appendChild(document.createTextNode(raw.slice(endOrig)));
                    return;
                }
            }

            li.textContent = raw;
        }

        render() {
            if (this.matches.length === 0) {
                this.close();
                return;
            }

            const frag = document.createDocumentFragment();
            const tokenSet = new Set([...this.lastTokens, ...this.lastRomajiTokens].filter(Boolean));
            const escTokens = Array.from(tokenSet)
                .sort((a, b) => b.length - a.length)
                .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
            const hlRegex = escTokens.length ? new RegExp(escTokens.join('|'), 'gi') : null;

            for (let i = 0; i < this.matches.length; i++) {
                const li = document.createElement('li');
                li.dataset.idx = i;
                this.renderHighlightedItem(li, this.matches[i].raw, hlRegex);
                frag.appendChild(li);
            }

            this.menu.textContent = '';
            this.menu.appendChild(frag);
            this.menu.classList.add('sac-open');
            this.isOpen = true;
        }

        move(delta) {
            const len = this.matches.length;
            if (!len) return;
            if (this.activeIndex >= 0 && this.menu.children[this.activeIndex]) {
                this.menu.children[this.activeIndex].classList.remove('sac-active');
            }
            if (this.activeIndex === -1) {
                this.activeIndex = delta > 0 ? 0 : len - 1;
            } else {
                this.activeIndex = (this.activeIndex + delta + len) % len;
            }
            const next = this.menu.children[this.activeIndex];
            if (next) {
                next.classList.add('sac-active');
                next.scrollIntoView({ block: 'nearest' });
            }
        }

        select(value, submitNow) {
            this.input.value = value;
            this.close();
            if (submitNow) this.onSubmit(value);
        }

        close() {
            this.menu.classList.remove('sac-open');
            this.isOpen = false;
            this.activeIndex = -1;
        }
    }

    /* =========================================================================
       6. STYLES
    ========================================================================= */
    function detectNativeResultTarget() {
        let onContainer = false;
        let onText = false;
        try {
            for (const sheet of document.styleSheets) {
                let rules;
                try { rules = sheet.cssRules; } catch (_) { continue; }
                if (!rules) continue;
                for (const r of rules) {
                    const sel = r.selectorText;
                    if (!sel) continue;
                    if (sel.includes('qpAvatarAnswerContainer') && (sel.includes('.rightAnswer') || sel.includes('.wrongAnswer'))) {
                        if (!sel.includes('qpAvatarAnswerText')) onContainer = true;
                        else onText = true;
                    } else if (sel.includes('qpAvatarAnswerText') && (sel.includes('.rightAnswer') || sel.includes('.wrongAnswer'))) {
                        onText = true;
                    }
                }
            }
        } catch (_) {}

        if (onContainer && onText) state.nativeResultTarget = 'both';
        else if (onContainer) state.nativeResultTarget = 'container';
        else state.nativeResultTarget = 'text';
    }

    function injectStyles() {
        const style = document.createElement('style');
        style.textContent = `
            #sac-stack {
                margin: 4px auto 0 auto;
                display: flex;
                flex-direction: column;
                gap: 4px;
                position: relative;
                z-index: auto;
                box-sizing: border-box;
            }
            #sac-stack.sac-hidden-all,
            #quizPage.hidden #sac-stack,
            body:has(#storeWindow:not(.hidden)) #sac-stack,
            #qpAnswerInputContainer.hide + #sac-stack,
            #qpAnswerInputContainer.hidden + #sac-stack {
                display: none !important;
            }

            .sac-box-frame {
                position: relative;
                width: 100%;
                background-color: #424242;
                padding: 5px 5px;
                border-radius: 0;
                box-shadow: 0 0 10px 2px rgba(0, 0, 0, 0.55);
                box-sizing: border-box;
                transition: box-shadow 0.2s ease;
            }
            .sac-box-frame.sac-hidden { display: none !important; }

            .sac-box-input {
                width: 100%;
                height: 32px;
                background-color: #1b1b1b;
                color: #d9d9d9;
                border: none;
                border-radius: 4px;
                font-family: inherit;
                text-align: center;
                outline: none;
                padding: 0 10px;
                box-sizing: border-box;
                display: block;
            }
            .sac-box-input::placeholder {
                color: var(--sac-ph-color, #777);
                opacity: var(--sac-ph-opacity, 1);
            }
            .sac-box-input:focus {
                box-shadow: inset 0 0 0 1px #d9d9d9;
            }
            .sac-box-input:disabled {
                cursor: default;
                opacity: 1;
            }

            .sac-dropdown {
                display: none;
                position: absolute;
                top: 100%;
                left: 0;
                right: 0;
                max-height: 195px;
                overflow-y: auto;
                margin: 0.2em 0 0 0;
                padding: 0;
                list-style: none;
                background: #424242;
                border: none;
                border-radius: 0.3em;
                box-shadow: 0 0 10px 2px rgb(0, 0, 0);
                z-index: 10000;
                box-sizing: border-box;
                text-shadow: none;
                font-family: inherit;
            }
            .sac-dropdown.sac-open { display: block; }
            .sac-dropdown li {
                position: relative;
                padding: 0.2em 0.5em;
                font-size: 14px;
                color: #d9d9d9;
                cursor: pointer;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                text-align: center;
            }
            .sac-dropdown li b { color: #4497ea; font-weight: 700; }
            .sac-dropdown li:hover,
            .sac-dropdown li.sac-active { background: #3d6d8f; color: #fff; }

            .sac-cloned-answer {
                pointer-events: none;
                z-index: 2;
            }
            /* Prevent premature red flash (including custom Stylus themes) while checking AnisongDB */
            .sac-cloned-answer.sac-pending {
                box-shadow: none !important;
            }

            /* In-page Settings Modal */
            #sac-modal-backdrop {
                display: none;
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.68);
                z-index: 99999;
                align-items: center;
                justify-content: center;
                font-family: inherit;
            }
            #sac-modal-backdrop.sac-open { display: flex; }
            #sac-modal {
                width: 360px;
                max-width: 92vw;
                background: #232323;
                border: 1px solid #444;
                border-radius: 6px;
                color: #e6e6e6;
                box-shadow: 0 12px 32px rgba(0, 0, 0, 0.8);
                overflow: hidden;
            }
            .sac-modal-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 12px 16px;
                background: #1b1b1b;
                border-bottom: 1px solid #383838;
                font-weight: 700;
                font-size: 14px;
            }
            .sac-modal-close {
                background: none;
                border: none;
                color: #aaa;
                font-size: 18px;
                cursor: pointer;
                line-height: 1;
            }
            .sac-modal-close:hover { color: #fff; }
            .sac-modal-body {
                padding: 14px 16px;
                display: flex;
                flex-direction: column;
                gap: 12px;
                font-size: 13px;
            }
            .sac-setting-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
            }
            .sac-setting-row label {
                margin: 0;
                font-weight: 400;
                cursor: pointer;
            }
            .sac-setting-select {
                background: #161616;
                color: #e6e6e6;
                border: 1px solid #4c4c4c;
                border-radius: 4px;
                padding: 4px 8px;
                font-size: 12px;
                outline: none;
            }
            .sac-setting-hint {
                font-size: 11px;
                color: #999;
                line-height: 1.4;
                background: #1a1a1a;
                border: 1px solid #333;
                border-radius: 4px;
                padding: 8px 10px;
            }
        `;
        document.head.appendChild(style);
    }

    /* =========================================================================
       7. IN-PAGE SETTINGS MODAL (SINGLE TAMPERMONKEY MENU ENTRY)
    ========================================================================= */
    let modalBackdrop = null;

    function buildSettingsModal() {
        modalBackdrop = document.createElement('div');
        modalBackdrop.id = 'sac-modal-backdrop';
        modalBackdrop.innerHTML = `
            <div id="sac-modal">
                <div class="sac-modal-head">
                    <span>Song / Artist / Composer Settings</span>
                    <button type="button" class="sac-modal-close" id="sac-modal-close">&times;</button>
                </div>
                <div class="sac-modal-body">
                    <div class="sac-setting-row">
                        <label for="sac-opt-enabled">Enable S/A Mode</label>
                        <input type="checkbox" id="sac-opt-enabled">
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-composer">Show Composer Box</label>
                        <input type="checkbox" id="sac-opt-composer">
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-members">Allow Group Members</label>
                        <input type="checkbox" id="sac-opt-members">
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-aliases">Allow Artist / Composer Aliases (AKA)</label>
                        <input type="checkbox" id="sac-opt-aliases">
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-coopshare">Coop Shared Correct Answers</label>
                        <input type="checkbox" id="sac-opt-coopshare">
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-flip">Box Order</label>
                        <select id="sac-opt-flip" class="sac-setting-select">
                            <option value="0">Song → Artist</option>
                            <option value="1">Artist → Song</option>
                        </select>
                    </div>
                    <div class="sac-setting-row">
                        <label for="sac-opt-sync">Multiplayer Sync</label>
                        <select id="sac-opt-sync" class="sac-setting-select">
                            <option value="silent">Silent Relay (No AMQ Chat)</option>
                            <option value="chat">AMQ Chat (Legacy sa-)</option>
                            <option value="off">Off (Solo)</option>
                        </select>
                    </div>
                    <div class="sac-setting-hint">
                        <strong>AKA Aliases &amp; Band Members</strong> cache locally in IndexedDB so repeat bands match in 0ms. <strong>Coop Shared Answers</strong> applies only to active teammates using this script.
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modalBackdrop);

        const optEnabled = modalBackdrop.querySelector('#sac-opt-enabled');
        const optComposer = modalBackdrop.querySelector('#sac-opt-composer');
        const optMembers = modalBackdrop.querySelector('#sac-opt-members');
        const optAliases = modalBackdrop.querySelector('#sac-opt-aliases');
        const optCoopShare = modalBackdrop.querySelector('#sac-opt-coopshare');
        const optFlip = modalBackdrop.querySelector('#sac-opt-flip');
        const optSync = modalBackdrop.querySelector('#sac-opt-sync');

        const syncControls = () => {
            optEnabled.checked = settings.enabled;
            optComposer.checked = settings.composerEnabled;
            optMembers.checked = settings.allowGroupMembers;
            optAliases.checked = settings.allowAliases;
            optCoopShare.checked = settings.coopSharedAnswers;
            optFlip.value = settings.flipSA ? '1' : '0';
            optSync.value = settings.syncMode;
        };
        syncControls();

        optEnabled.addEventListener('change', () => {
            settings.enabled = optEnabled.checked;
            saveSettings();
            applyLayoutSettings();
            ensureSilentConnection();
        });

        optComposer.addEventListener('change', () => {
            settings.composerEnabled = optComposer.checked;
            saveSettings();
            applyLayoutSettings();
        });

        optMembers.addEventListener('change', () => {
            settings.allowGroupMembers = optMembers.checked;
            saveSettings();
        });

        optAliases.addEventListener('change', () => {
            settings.allowAliases = optAliases.checked;
            saveSettings();
        });

        optCoopShare.addEventListener('change', () => {
            settings.coopSharedAnswers = optCoopShare.checked;
            saveSettings();
        });

        optFlip.addEventListener('change', () => {
            settings.flipSA = optFlip.value === '1';
            saveSettings();
            applyLayoutSettings();
        });

        optSync.addEventListener('change', () => {
            settings.syncMode = optSync.value;
            saveSettings();
            if (settings.syncMode === 'chat') interceptChatDisplay();
            ensureSilentConnection();
        });

        const closeModal = () => modalBackdrop.classList.remove('sac-open');
        modalBackdrop.querySelector('#sac-modal-close').addEventListener('click', closeModal);
        modalBackdrop.addEventListener('mousedown', (e) => {
            if (e.target === modalBackdrop) closeModal();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && modalBackdrop.classList.contains('sac-open')) closeModal();
        });

        W.openAMQSACSettings = () => {
            syncControls();
            modalBackdrop.classList.add('sac-open');
        };

        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('Song / Artist Settings', () => W.openAMQSACSettings());
        }
    }

    /* =========================================================================
       8. INPUT BOXES + SUB-PIXEL EXACT AMQ METRIC, PADDING & RADIUS SYNC
    ========================================================================= */
    const ui = {};

    function createBox(role, placeholder) {
        const frame = document.createElement('div');
        frame.id = `sac-frame-${role}`;
        frame.className = 'sac-box-frame';

        const input = document.createElement('input');
        input.type = 'text';
        input.id = `sac-input-${role}`;
        input.className = 'sac-box-input';
        input.placeholder = placeholder;
        input.autocomplete = 'off';
        input.maxLength = MAX_ANSWER_LEN;

        frame.appendChild(input);
        return { container: frame, input };
    }

    function syncNativeMetrics() {
        const nativeContainer = document.getElementById('qpAnswerInputContainer');
        const nativeInput = document.getElementById('qpAnswerInput');
        if (!nativeContainer || !ui.stack) return;

        const cRect = nativeContainer.getBoundingClientRect();
        if (cRect.width > 100) ui.stack.style.width = cRect.width + 'px';

        if (!nativeInput) return;
        const iRect = nativeInput.getBoundingClientRect();
        const cCS = W.getComputedStyle(nativeContainer);
        const iCS = W.getComputedStyle(nativeInput);
        const pCS = W.getComputedStyle(nativeInput, '::placeholder');

        ui.stack.style.fontFamily = iCS.fontFamily;
        if (pCS.color) ui.stack.style.setProperty('--sac-ph-color', pCS.color);
        if (pCS.opacity) ui.stack.style.setProperty('--sac-ph-opacity', pCS.opacity);

        const canMeasureInsets = cRect.width > 100 && iRect.width > 50 && iRect.height > 15;
        const padRight = canMeasureInsets ? Math.max(0, cRect.right - iRect.right) : null;
        const padTop = canMeasureInsets ? Math.max(0, iRect.top - cRect.top) : null;
        const padBottom = canMeasureInsets ? Math.max(0, cRect.bottom - iRect.bottom) : null;

        for (const key of ['song', 'artist', 'composer']) {
            const frame = ui.containers[key];
            const inp = ui.inputs[key];

            frame.style.borderRadius = cCS.borderRadius;
            if (cCS.backgroundColor && cCS.backgroundColor !== 'rgba(0, 0, 0, 0)') {
                frame.style.backgroundColor = cCS.backgroundColor;
            }
            if (canMeasureInsets) {
                frame.style.padding = `${padTop}px ${padRight}px ${padBottom}px ${padRight}px`;
                inp.style.height = iRect.height + 'px';
            }

            inp.style.fontFamily = iCS.fontFamily;
            inp.style.fontSize = iCS.fontSize;
            inp.style.fontWeight = iCS.fontWeight;
            inp.style.letterSpacing = iCS.letterSpacing;
            inp.style.lineHeight = iCS.lineHeight;
            inp.style.paddingTop = iCS.paddingTop;
            inp.style.paddingBottom = iCS.paddingBottom;
            inp.style.textShadow = iCS.textShadow;
            inp.style.borderRadius = iCS.borderRadius;
            if (iCS.backgroundColor && iCS.backgroundColor !== 'rgba(0, 0, 0, 0)') {
                inp.style.backgroundColor = iCS.backgroundColor;
            }
        }
    }

    function buildUI() {
        const answerContainer = document.getElementById('qpAnswerInputContainer');
        const stack = document.createElement('div');
        stack.id = 'sac-stack';

        const songBox = createBox('song', 'Song Title');
        const artistBox = createBox('artist', 'Artist');
        const composerBox = createBox('composer', 'Composer');

        ui.stack = stack;
        ui.containers = {
            song: songBox.container,
            artist: artistBox.container,
            composer: composerBox.container
        };
        ui.inputs = {
            song: songBox.input,
            artist: artistBox.input,
            composer: composerBox.input
        };

        stack.appendChild(ui.containers.song);
        stack.appendChild(ui.containers.artist);
        stack.appendChild(ui.containers.composer);

        answerContainer.insertAdjacentElement('afterend', stack);

        syncNativeMetrics();
        if (typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(syncNativeMetrics).observe(answerContainer);
        }
        window.addEventListener('resize', () => {
            syncNativeMetrics();
            positionAllAvatarBoxes();
        });

        ui.dropdowns = {
            song: new FastDropdown(ui.containers.song, ui.inputs.song, 'songs', (val) => submitAnswer('song', val)),
            artist: new FastDropdown(ui.containers.artist, ui.inputs.artist, 'artists', (val) => submitAnswer('artist', val)),
            composer: new FastDropdown(ui.containers.composer, ui.inputs.composer, 'composers', (val) => submitAnswer('composer', val))
        };

        for (const key of ['song', 'artist', 'composer']) {
            ui.inputs[key].addEventListener('input', () => {
                if (!state.guessingPhase || isSpectating()) return;
                state.submitted[key] = ui.inputs[key].value.trim();
                ui.containers[key].classList.remove('sac-locked');
                state.locked[key] = false;
            });
        }

        bindNativeTabHook();
        observeNativeInputState();
        applyLayoutSettings();
        syncInputDisabledState();
    }

    function applyLayoutSettings() {
        if (!ui.stack) return;

        ui.stack.classList.toggle('sac-hidden-all', !settings.enabled);
        ui.containers.composer.classList.toggle('sac-hidden', !settings.composerEnabled);

        const order = settings.flipSA ? ['artist', 'song', 'composer'] : ['song', 'artist', 'composer'];
        for (const role of order) ui.stack.appendChild(ui.containers[role]);

        positionAllAvatarBoxes();
    }

    /* =========================================================================
       9. NATIVE-WIDTH CLONED AVATAR BOXES
    ========================================================================= */
    function positionAvatarEntry(entry) {
        const inner = entry.inner;
        const nativeBox = entry.nativeBox;
        if (!inner || !nativeBox) return;

        const innerH = inner.clientHeight || 160;
        const nCS = W.getComputedStyle(nativeBox);
        const nativeTop = nativeBox.offsetHeight > 0
            ? nativeBox.offsetTop
            : (parseFloat(nCS.top) || -18);
        const nativeH = nativeBox.offsetHeight > 0
            ? nativeBox.offsetHeight
            : (parseFloat(nCS.height) || Math.round(innerH * 0.24));

        const count = settings.composerEnabled ? 3 : 2;
        const gap = count === 3 ? 3 : 4;
        const startY = nativeTop + nativeH + gap;
        const endY = innerH - 22;
        const avail = Math.max(48, endY - startY);
        const boxH = Math.max(20, Math.min(nativeH, Math.floor((avail - gap * (count - 1)) / count)));

        const order = settings.flipSA ? ['artist', 'song', 'composer'] : ['song', 'artist', 'composer'];
        for (let i = 0; i < order.length; i++) {
            const role = order[i];
            const b = entry.boxes[role];
            if (!b) continue;

            b.el.style.top = (startY + i * (boxH + gap)) + 'px';
            b.el.style.height = boxH + 'px';
            b.el.style.minHeight = '0px';

            if (!settings.enabled || (role === 'composer' && !settings.composerEnabled)) {
                b.el.classList.add('hide');
            }
        }
    }

    function positionAllAvatarBoxes() {
        state.avatarBoxes.forEach((entry) => positionAvatarEntry(entry));
    }

    function ensureAvatarBoxes() {
        if (!W.quiz || !W.quiz.players) return;

        for (const id of Object.keys(W.quiz.players)) {
            const p = W.quiz.players[id];
            if (!p || !p.avatarSlot) continue;
            const name = p.name || p._name;
            if (!name) continue;

            const slot = p.avatarSlot;
            const inner = slot.$innerContainer && slot.$innerContainer[0];
            const nativeBox = slot.$answerContainer && slot.$answerContainer[0];
            if (!inner || !nativeBox) continue;

            const existing = state.avatarBoxes.get(name);
            if (existing && inner.contains(existing.boxes.song.el)) continue;

            inner.querySelectorAll('.sac-avatar-stack, .sac-cloned-answer').forEach(el => el.remove());

            const makeClonedBox = () => {
                const clone = nativeBox.cloneNode(true);
                clone.removeAttribute('id');
                clone.classList.add('sac-cloned-answer', 'hide');
                clone.classList.remove('rightAnswer', 'wrongAnswer', 'sac-pending');
                clone.removeAttribute('style');

                clone.querySelectorAll('.qpAvatarAnswerNumber, .qpAvatarAnswerCorner, .qpAvatarScoreNumber').forEach(n => n.remove());

                const textEl = clone.querySelector('.qpAvatarAnswerText');
                if (textEl) {
                    textEl.textContent = '';
                    textEl.classList.remove('rightAnswer', 'wrongAnswer');
                }

                inner.appendChild(clone);
                return { el: clone, $el: W.$(clone), textEl, $text: W.$(textEl) };
            };

            const entry = {
                inner,
                nativeBox,
                boxes: {
                    song: makeClonedBox(),
                    artist: makeClonedBox(),
                    composer: makeClonedBox()
                }
            };

            state.avatarBoxes.set(name, entry);
            positionAvatarEntry(entry);
        }
    }

    function setAvatarBox(playerName, role, text, correct, showIfBlank) {
        ensureAvatarBoxes();
        const entry = state.avatarBoxes.get(playerName);
        if (!entry || !entry.boxes[role]) return;

        positionAvatarEntry(entry);

        const box = entry.boxes[role];
        const allowed = settings.enabled && (role !== 'composer' || settings.composerEnabled);
        const trimmed = (text || '').trim();

        if (!allowed || (!trimmed && !showIfBlank)) {
            box.el.classList.add('hide');
            box.el.classList.remove('sac-pending');
            return;
        }

        box.el.classList.remove('hide', 'rightAnswer', 'wrongAnswer', 'sac-pending');
        if (box.textEl) {
            box.textEl.classList.remove('rightAnswer', 'wrongAnswer');
            box.textEl.textContent = trimmed || '...';
        }

        if (trimmed && correct === 'pending') {
            box.el.classList.add('sac-pending');
        } else if (trimmed && (correct === true || correct === false)) {
            const cls = correct ? 'rightAnswer' : 'wrongAnswer';
            if (state.nativeResultTarget === 'container' || state.nativeResultTarget === 'both') {
                box.el.classList.add(cls);
            }
            if ((state.nativeResultTarget === 'text' || state.nativeResultTarget === 'both') && box.textEl) {
                box.textEl.classList.add(cls);
            }
        }

        if (typeof W.fitTextToContainer === 'function' && box.$text && box.$el) {
            const h = parseFloat(box.el.style.height) || 30;
            const maxFont = Math.max(12, Math.min(23, Math.floor(h * 0.72)));
            W.fitTextToContainer(box.$text, box.$el, maxFont, 9);
        }
    }

    function hideAllAvatarBoxes() {
        ensureAvatarBoxes();
        state.avatarBoxes.forEach((entry) => {
            ['song', 'artist', 'composer'].forEach(role => {
                const b = entry.boxes[role];
                b.el.classList.add('hide');
                b.el.classList.remove('rightAnswer', 'wrongAnswer', 'sac-pending');
                if (b.textEl) {
                    b.textEl.textContent = '';
                    b.textEl.classList.remove('rightAnswer', 'wrongAnswer');
                }
            });
        });
    }

    /* =========================================================================
       10. STRICT SOLO vs COOP / TEAM DETECTION & SUBMISSION
    ========================================================================= */
    function hashCode(str) {
        const s = (str + 'alphanumeric').toLowerCase();
        let h = 0;
        for (let i = 0; i < s.length; i++) {
            h = (h << 5) - h + s.charCodeAt(i);
            h |= 0;
        }
        return Math.abs(h);
    }

    function makeSAHash(inputStr, sender, ts) {
        const first = hashCode(sender + inputStr + ts);
        const rev = inputStr.split('').reverse().join('');
        const second = hashCode(sender + rev + ts);
        return (first.toString(16).padEnd(8, '0') + second.toString(16).padEnd(8, '0')).toUpperCase();
    }

    function getPlayerTeam(p) {
        if (!p) return null;
        const raw = (p.teamNumber !== null && p.teamNumber !== undefined)
            ? p.teamNumber
            : ((p._teamNumber !== null && p._teamNumber !== undefined) ? p._teamNumber : null);
        if (raw === null || raw === undefined || raw === false) return null;
        const num = Number(raw);
        return Number.isFinite(num) && num > 0 ? num : null;
    }

    function getAllQuizPlayers() {
        const list = [];
        if (!W.quiz || !W.quiz.players) return list;
        for (const id of Object.keys(W.quiz.players)) {
            const p = W.quiz.players[id];
            const name = p && (p.name || p._name);
            if (name) list.push({ name, team: getPlayerTeam(p), player: p });
        }
        return list;
    }

    function getTeamByName(playerName) {
        if (!playerName) return null;
        const target = playerName.toLowerCase();
        const players = getAllQuizPlayers();
        for (let i = 0; i < players.length; i++) {
            if (players[i].name.toLowerCase() === target) return players[i].team;
        }
        return null;
    }

    function getMyTeamNumber() {
        if (isSpectating()) return null;
        const players = getAllQuizPlayers();
        for (let i = 0; i < players.length; i++) {
            const item = players[i];
            if (item.player.isSelf) return item.team;
            if (W.selfName && item.name.toLowerCase() === W.selfName.toLowerCase()) return item.team;
        }
        return null;
    }

    function isTeamOrCoopMode() {
        if (!W.quiz) return false;
        const players = getAllQuizPlayers();
        if (players.length < 2) return false;

        const counts = new Map();
        for (let i = 0; i < players.length; i++) {
            const t = players[i].team;
            if (t !== null) {
                const c = (counts.get(t) || 0) + 1;
                if (c >= 2) return true;
                counts.set(t, c);
            }
        }

        if (W.quiz.teamMode || W.quiz.isTeamMode || W.quiz.inTeamMode) return true;
        if (W.lobby?.settings?.teamSize > 1) return true;
        if (W.quiz.scoreboard?.teamEntries && Object.keys(W.quiz.scoreboard.teamEntries).length > 0) return true;
        return false;
    }

    function isAllSameTeamCoop() {
        if (!isTeamOrCoopMode()) return false;
        const players = getAllQuizPlayers();
        const teams = new Set();
        for (let i = 0; i < players.length; i++) {
            if (players[i].team !== null) teams.add(players[i].team);
        }
        return teams.size <= 1;
    }

    function getPlayerTeamKey(playerName) {
        if (!isTeamOrCoopMode()) return null;
        const t = getTeamByName(playerName);
        if (t !== null) return t;
        if (isAllSameTeamCoop()) return 1;
        return null;
    }

    function areTeammates(senderName, pktTeam) {
        if (isSpectating()) return false;
        if (!isTeamOrCoopMode()) return false;
        if (isAllSameTeamCoop()) return true;
        const myTeam = getMyTeamNumber();
        const theirTeam = getTeamByName(senderName) ?? (pktTeam !== undefined && pktTeam !== null ? Number(pktTeam) : null);
        if (myTeam !== null && theirTeam !== null) return myTeam === theirTeam;
        return false;
    }

    function sendLegacyChat(body, teamMessage = false) {
        if (!settings.enabled || settings.syncMode !== 'chat' || !W.socket || isSpectating()) return;
        const msg = (LEGACY_SIG + body).slice(0, 150);
        W.socket.sendCommand({
            type: 'lobby',
            command: 'game chat message',
            data: { msg, teamMessage: Boolean(teamMessage) }
        });
    }

    function markScriptUser(name) {
        if (!name) return;
        state.scriptUsers.add(canonicalPlayerName(name));
    }

    function submitAnswer(key, value) {
        if (!state.guessingPhase || isSpectating()) return;
        const val = (value || '').trim().slice(0, MAX_ANSWER_LEN);
        state.submitted[key] = val;
        state.locked[key] = Boolean(val);
        ui.containers[key].classList.toggle('sac-locked', Boolean(val));

        const myName = canonicalPlayerName(W.selfName || 'You');
        markScriptUser(myName);
        setAvatarBox(myName, key, val, undefined, false);

        const fieldChar = key[0];
        const inCoop = isTeamOrCoopMode();

        if (settings.syncMode === 'silent') {
            if (inCoop) {
                ensureSilentConnection();
                silentRelay.publish({
                    t: 'l',
                    u: myName,
                    tm: getMyTeamNumber(),
                    k: fieldChar,
                    v: val
                });
            }
        } else if (settings.syncMode === 'chat') {
            const ts = Date.now().toString(16).toUpperCase();
            sendLegacyChat(`h${fieldChar}${makeSAHash(val, myName, ts)}${ts}`, false);
            if (inCoop) {
                const teamOnly = !isAllSameTeamCoop();
                setTimeout(() => {
                    if (state.submitted[key] === val) sendLegacyChat(`t${fieldChar}${val}`, teamOnly);
                }, 40);
            }
        }
    }

    function broadcastFinalReveal() {
        if (!settings.enabled || state.sentRevealThisRound || isSpectating()) return;
        state.sentRevealThisRound = true;

        const myName = canonicalPlayerName(W.selfName || 'You');
        markScriptUser(myName);
        const myAns = getOrCreatePlayerAns(myName);
        myAns.sv = state.submitted.song;
        myAns.av = state.submitted.artist;
        myAns.cv = settings.composerEnabled ? state.submitted.composer : '';
        myAns.hasComposer = settings.composerEnabled;

        setAvatarBox(myName, 'song', myAns.sv, undefined, true);
        setAvatarBox(myName, 'artist', myAns.av, undefined, true);
        if (settings.composerEnabled) {
            setAvatarBox(myName, 'composer', myAns.cv, undefined, true);
        }

        if (settings.syncMode === 'silent') {
            ensureSilentConnection();
            silentRelay.publish({
                t: 'r',
                u: myName,
                sv: myAns.sv,
                av: myAns.av,
                cv: settings.composerEnabled ? myAns.cv : null
            });
        } else if (settings.syncMode === 'chat') {
            if (myAns.sv) sendLegacyChat(`rs${myAns.sv}`, false);
            if (myAns.av) sendLegacyChat(`ra${myAns.av}`, false);
            if (settings.composerEnabled && myAns.cv) sendLegacyChat(`rc${myAns.cv}`, false);
        }
    }

    /* =========================================================================
       11. INCOMING PACKETS, GROUP-MEMBER, AKA ALIAS & COOP TEAM GRADING
    ========================================================================= */
    function canonicalPlayerName(name) {
        if (!name) return name;
        const lower = name.toLowerCase();
        const players = getAllQuizPlayers();
        for (let i = 0; i < players.length; i++) {
            if (players[i].name.toLowerCase() === lower) return players[i].name;
        }
        return name;
    }

    function getOrCreatePlayerAns(playerName) {
        const key = canonicalPlayerName(playerName);
        if (!state.playerAnswers.has(key)) {
            state.playerAnswers.set(key, { sv: '', av: '', cv: '', hasComposer: false });
        }
        return state.playerAnswers.get(key);
    }

    function handleSilentPacket(pkt) {
        if (!settings.enabled || settings.syncMode !== 'silent' || !pkt || !pkt.u) return;
        if (W.selfName && pkt.u.toLowerCase() === W.selfName.toLowerCase()) return;

        const sender = canonicalPlayerName(pkt.u);
        markScriptUser(sender);

        if (pkt.t === 'hi') {
            sendSilentPresence('ack');
            if (state.lastSongInfo) gradeAllPlayers(state.lastSongInfo, true);
            return;
        }
        if (pkt.t === 'ack') {
            if (state.lastSongInfo) gradeAllPlayers(state.lastSongInfo, true);
            return;
        }

        const ans = getOrCreatePlayerAns(sender);

        if (pkt.t === 'l') {
            // Never show live guessing-phase team guesses to spectators
            if (isSpectating() || !areTeammates(sender, pkt.tm)) return;

            const roleMap = { s: 'song', a: 'artist', c: 'composer' };
            const role = roleMap[pkt.k];
            if (!role) return;

            if (pkt.k === 's') ans.sv = pkt.v || '';
            if (pkt.k === 'a') ans.av = pkt.v || '';
            if (pkt.k === 'c') {
                ans.cv = pkt.v || '';
                ans.hasComposer = true;
            }
            if (state.lastSongInfo) {
                gradeAllPlayers(state.lastSongInfo, true);
            } else {
                setAvatarBox(sender, role, pkt.v || '', undefined, false);
            }
        } else if (pkt.t === 'r') {
            ans.sv = pkt.sv || '';
            ans.av = pkt.av || '';
            if (pkt.cv !== null && pkt.cv !== undefined) {
                ans.cv = pkt.cv;
                ans.hasComposer = true;
            }

            if (state.lastSongInfo) {
                gradeAllPlayers(state.lastSongInfo, true);
            } else {
                setAvatarBox(sender, 'song', ans.sv, undefined, true);
                setAvatarBox(sender, 'artist', ans.av, undefined, true);
                if (settings.composerEnabled || ans.hasComposer) {
                    setAvatarBox(sender, 'composer', ans.cv, undefined, true);
                }
            }
        }
    }

    function handleLegacyChatSync(rawSender, rawMessage) {
        if (settings.syncMode !== 'chat') return;
        if (!rawMessage || !rawMessage.startsWith(LEGACY_SIG)) return;
        if (W.selfName && rawSender.toLowerCase() === W.selfName.toLowerCase()) return;

        const body = rawMessage.slice(LEGACY_SIG.length);
        if (body.length < 2) return;

        const type = body[0];
        const field = body[1];
        const content = body.slice(2);
        const roleMap = { s: 'song', a: 'artist', c: 'composer' };
        const role = roleMap[field];
        if (!role) return;

        if (type === 't' && isSpectating()) return;

        const sender = canonicalPlayerName(rawSender);
        markScriptUser(sender);
        const ans = getOrCreatePlayerAns(sender);
        if (type === 'h') {
            if (field === 'c') ans.hasComposer = true;
            return;
        }

        if (field === 's') ans.sv = content;
        if (field === 'a') ans.av = content;
        if (field === 'c') {
            ans.cv = content;
            ans.hasComposer = true;
        }

        if (state.lastSongInfo) {
            gradeAllPlayers(state.lastSongInfo, true);
        } else if (type === 't') {
            setAvatarBox(sender, role, content, undefined, false);
        } else if (type === 'r') {
            setAvatarBox(sender, role, content, undefined, true);
        }
    }

    const COLLAB_SPLIT_RE = /\s*(?:&|×|•|·|、|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bvs\.?\b|,)\s*/i;

    function addGroupMembersForName(name, outSet) {
        if (!name || typeof name !== 'string') return;
        const key = compactText(normalizeText(name, false));
        if (key) {
            if (state.groupMembersByName.has(key)) {
                state.groupMembersByName.get(key).forEach(m => outSet.add(m));
            }
            if (state.persistedGroupMembers.has(key)) {
                state.persistedGroupMembers.get(key).forEach(m => outSet.add(m));
            }
        }
        if (COLLAB_SPLIT_RE.test(name)) {
            const parts = name.split(COLLAB_SPLIT_RE);
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i].trim();
                if (compactText(normalizeText(p, false)).length >= 2) {
                    outSet.add(p);
                    const pKey = compactText(normalizeText(p, false));
                    if (pKey && state.persistedGroupMembers.has(pKey)) {
                        state.persistedGroupMembers.get(pKey).forEach(m => outSet.add(m));
                    }
                }
            }
        }
    }

    function collectPeopleFromInfo(info, outSet, allowMembers) {
        if (!info) return;
        if (Array.isArray(info)) {
            info.forEach(item => collectPeopleFromInfo(item, outSet, allowMembers));
            return;
        }
        if (typeof info === 'string') {
            const t = info.trim();
            if (t) {
                outSet.add(t);
                if (allowMembers) addGroupMembersForName(t, outSet);
            }
            return;
        }
        if (typeof info !== 'object') return;

        if (typeof info.name === 'string' && info.name.trim()) {
            const t = info.name.trim();
            outSet.add(t);
            if (allowMembers) addGroupMembersForName(t, outSet);
        }
        if (Array.isArray(info.names)) {
            info.names.forEach(n => collectPeopleFromInfo(n, outSet, allowMembers));
        }
        if (info.artistId != null && state.artistById.has(String(info.artistId))) {
            outSet.add(state.artistById.get(String(info.artistId)));
        }
        if (allowMembers) {
            if (info.groupId != null) {
                getExpandedGroupMembers(info.groupId).forEach(m => outSet.add(m));
            }
            if (info.id != null && state.groupMembersById.has(String(info.id))) {
                getExpandedGroupMembers(info.id).forEach(m => outSet.add(m));
            }
            if (info.members) collectPeopleFromInfo(info.members, outSet, true);
            if (info.artists) collectPeopleFromInfo(info.artists, outSet, true);
            if (info.lineUp) collectPeopleFromInfo(info.lineUp, outSet, true);
            if (info.groups) collectPeopleFromInfo(info.groups, outSet, true);
        }
    }

    function extractArtists(songInfo) {
        const out = new Set();
        const allowMembers = settings.allowGroupMembers;
        if (songInfo.artist) collectPeopleFromInfo(songInfo.artist, out, allowMembers);
        if (songInfo.artistInfo) collectPeopleFromInfo(songInfo.artistInfo, out, allowMembers);

        const cached = state.songAliasCache.get(getSongAliasKey(songInfo));
        if (cached) {
            if (settings.allowAliases && Array.isArray(cached.a)) cached.a.forEach(n => out.add(n));
            if (allowMembers && Array.isArray(cached.am)) cached.am.forEach(n => out.add(n));
        }
        return Array.from(out);
    }

    function extractComposers(songInfo) {
        const out = new Set();
        const allowMembers = settings.allowGroupMembers;
        if (songInfo.composer) collectPeopleFromInfo(songInfo.composer, out, allowMembers);
        if (songInfo.composerInfo) collectPeopleFromInfo(songInfo.composerInfo, out, allowMembers);

        const cached = state.songAliasCache.get(getSongAliasKey(songInfo));
        if (cached) {
            if (settings.allowAliases && Array.isArray(cached.c)) cached.c.forEach(n => out.add(n));
            if (allowMembers && Array.isArray(cached.cm)) cached.cm.forEach(n => out.add(n));
        }
        return Array.from(out);
    }

    function sortedWordKey(normStr) {
        const words = normStr.split(' ').filter(Boolean);
        if (words.length < 2 || words.length > 4) return '';
        return words.sort().join(' ');
    }

    function isMatch(guess, validList, allowWordOrder = false) {
        const gNorm = normalizeText(guess, false);
        const g1 = compactText(gNorm);
        if (!g1) return false;

        const g2 = compactText(normalizeText(guess, true));
        const gRomNorm = romajiFold(gNorm);
        const gRom = compactText(gRomNorm);
        const gWordKey = allowWordOrder ? sortedWordKey(gRomNorm) : '';

        return validList.some(v => {
            const vNorm = normalizeText(v, false);
            const v1 = compactText(vNorm);
            if (v1 === g1 || v1 === g2) return true;

            const vRomNorm = romajiFold(vNorm);
            const vRom = compactText(vRomNorm);
            if (vRom === gRom) return true;

            if (gWordKey && sortedWordKey(vRomNorm) === gWordKey) return true;

            if (NON_ASCII_RE.test(v)) {
                const v2 = compactText(normalizeText(v, true));
                if (v2 === g1 || v2 === g2) return true;
            }
            return false;
        });
    }

    function gradeAllPlayers(songInfo, allowRemoteAliasLookup = true) {
        if (!songInfo) return;

        const validSongs = songInfo.songName ? [songInfo.songName] : [];
        const validArtists = extractArtists(songInfo);
        const validComposers = extractComposers(songInfo);

        const coopShareActive = settings.coopSharedAnswers && isTeamOrCoopMode();
        const songKey = getSongAliasKey(songInfo);
        const canLookupRemote = Boolean(
            allowRemoteAliasLookup &&
            (settings.allowAliases || settings.allowGroupMembers) &&
            songKey &&
            !state.songAliasCache.has(songKey)
        );

        // 1. Grade each confirmed active script user's own answers
        const individual = new Map();
        const teamWinners = new Map();
        let hasUnmatchedPersonGuess = false;

        state.playerAnswers.forEach((ans, playerName) => {
            if (!state.scriptUsers.has(playerName)) return;

            const hasS = Boolean(ans.sv && ans.sv.trim());
            const hasA = Boolean(ans.av && ans.av.trim());
            const hasC = Boolean(ans.cv && ans.cv.trim());

            const sOk = hasS ? isMatch(ans.sv, validSongs, false) : undefined;
            const aOk = hasA ? isMatch(ans.av, validArtists, true) : undefined;
            const showComposer = settings.composerEnabled || ans.hasComposer;
            const cOk = showComposer ? (hasC ? isMatch(ans.cv, validComposers, true) : undefined) : null;

            if (aOk === false || cOk === false) hasUnmatchedPersonGuess = true;

            individual.set(playerName, { ans, sOk, aOk, cOk, showComposer });

            if (coopShareActive) {
                const teamKey = getPlayerTeamKey(playerName);
                if (teamKey !== null) {
                    if (!teamWinners.has(teamKey)) {
                        teamWinners.set(teamKey, { song: null, artist: null, composer: null, showComposer: false });
                    }
                    const win = teamWinners.get(teamKey);
                    if (sOk === true && !win.song) win.song = ans.sv.trim();
                    if (aOk === true && !win.artist) win.artist = ans.av.trim();
                    if (cOk === true && !win.composer) win.composer = ans.cv.trim();
                    if (showComposer) win.showComposer = true;
                }
            }
        });

        // Hold off red glow on Artist/Composer while remote AnisongDB lookup resolves (prevents red->green flash)
        const deferWrongPerson = Boolean(
            (canLookupRemote && hasUnmatchedPersonGuess) ||
            (songKey && state.aliasPending.has(songKey))
        );

        // 2. Render ONLY for players confirmed to have the script
        const targets = new Set(individual.keys());
        if (coopShareActive && teamWinners.size > 0) {
            state.scriptUsers.forEach((pName) => {
                const tKey = getPlayerTeamKey(pName);
                if (tKey !== null && teamWinners.has(tKey)) {
                    const win = teamWinners.get(tKey);
                    if (win.song || win.artist || win.composer) targets.add(pName);
                }
            });
        }

        // 3. Apply final avatar boxes
        targets.forEach((playerName) => {
            const ind = individual.get(playerName) || {
                ans: { sv: '', av: '', cv: '', hasComposer: false },
                sOk: undefined,
                aOk: undefined,
                cOk: settings.composerEnabled ? undefined : null,
                showComposer: settings.composerEnabled
            };

            const teamWin = coopShareActive ? teamWinners.get(getPlayerTeamKey(playerName)) : null;

            const finalSongText = ind.sOk === true ? ind.ans.sv : (teamWin?.song || ind.ans.sv);
            const finalSongOk = ind.sOk === true ? true : (teamWin?.song ? true : ind.sOk);

            const finalArtistText = ind.aOk === true ? ind.ans.av : (teamWin?.artist || ind.ans.av);
            let finalArtistOk = ind.aOk === true ? true : (teamWin?.artist ? true : ind.aOk);
            if (deferWrongPerson && finalArtistOk === false) finalArtistOk = 'pending';

            const showComp = ind.showComposer || Boolean(teamWin?.showComposer);
            const finalCompText = ind.cOk === true ? ind.ans.cv : (teamWin?.composer || ind.ans.cv);
            let finalCompOk = ind.cOk === true ? true : (teamWin?.composer ? true : ind.cOk);
            if (deferWrongPerson && finalCompOk === false) finalCompOk = 'pending';

            setAvatarBox(playerName, 'song', finalSongText, finalSongOk, true);
            setAvatarBox(playerName, 'artist', finalArtistText, finalArtistOk, true);
            if (showComp) {
                setAvatarBox(playerName, 'composer', finalCompText, finalCompOk, true);
            }
        });

        // 4. Lazy, non-blocking AKA / band-member lookup ONLY when an artist/composer guess didn't match locally
        if (canLookupRemote && hasUnmatchedPersonGuess) {
            fetchSongAliasesIfNeeded(songInfo, state.roundId);
        }
    }

    function resetRoundUI() {
        state.roundId++;
        state.submitted = { song: '', artist: '', composer: '' };
        state.locked = { song: false, artist: false, composer: false };
        state.sentRevealThisRound = false;
        state.lastSongInfo = null;
        state.playerAnswers.clear();

        for (const key of ['song', 'artist', 'composer']) {
            ui.inputs[key].value = '';
            ui.containers[key].classList.remove('sac-locked');
            ui.dropdowns[key].close();
        }

        syncInputDisabledState();
        hideAllAvatarBoxes();
    }

    /* =========================================================================
       12. LEGACY CHAT FILTER & AMQ EVENT LISTENERS
    ========================================================================= */
    function interceptChatDisplay() {
        if (!W.gameChat) return;

        const wrapChatUpdate = (listener) => {
            if (!listener || listener._sacWrapped) return;
            const orig = listener.callback;
            listener.callback = function (payload) {
                if (settings.syncMode === 'chat' && payload && Array.isArray(payload.messages)) {
                    const filtered = payload.messages.filter(m => !m.message || !m.message.startsWith(LEGACY_SIG));
                    if (filtered.length === 0) return;
                    return orig.call(this, Object.assign({}, payload, { messages: filtered }));
                }
                return orig.call(this, payload);
            };
            listener._sacWrapped = true;
        };

        const wrapSingleMessage = (listener) => {
            if (!listener || listener._sacWrapped) return;
            const orig = listener.callback;
            listener.callback = function (payload) {
                if (settings.syncMode === 'chat' && payload && payload.message && payload.message.startsWith(LEGACY_SIG)) {
                    return;
                }
                return orig.call(this, payload);
            };
            listener._sacWrapped = true;
        };

        wrapChatUpdate(W.gameChat._chatUpdateListener);
        wrapSingleMessage(W.gameChat._newMessageListner || W.gameChat._newMessageListener);
    }

    function bindAMQListeners() {
        new W.Listener('Join Game', () => {
            if (settings.syncMode === 'chat') interceptChatDisplay();
            if (!state.dbLoaded) loadMasterList();
            state.isSpectator = false;
            state.scriptUsers.clear();
            setTimeout(() => {
                refreshSpectatorState();
                if (!isSpectating() && W.selfName) markScriptUser(W.selfName);
                bindNativeTabHook();
                observeNativeInputState();
                syncNativeMetrics();
                ensureAvatarBoxes();
            }, 300);
        }).bindListener();

        new W.Listener('Spectate Game', () => {
            if (settings.syncMode === 'chat') interceptChatDisplay();
            if (!state.dbLoaded) loadMasterList();
            state.isSpectator = true;
            state.guessingPhase = false;
            state.scriptUsers.clear();
            state.playerAnswers.clear();
            hideAllAvatarBoxes();
            syncInputDisabledState();
            setTimeout(() => {
                refreshSpectatorState();
                bindNativeTabHook();
                observeNativeInputState();
                syncNativeMetrics();
                ensureAvatarBoxes();
                const quizPage = document.getElementById('quizPage');
                if (quizPage && !quizPage.classList.contains('hidden')) {
                    state.inQuiz = true;
                    ensureSilentConnection();
                }
            }, 300);
        }).bindListener();

        new W.Listener('Game Starting', () => {
            if (settings.syncMode === 'chat') interceptChatDisplay();
            state.inQuiz = true;
            state.scriptUsers.clear();
            state.avatarBoxes.clear();
            if (!state.dbLoaded) loadMasterList();
            setTimeout(() => {
                refreshSpectatorState();
                if (!isSpectating() && W.selfName) markScriptUser(W.selfName);
                bindNativeTabHook();
                observeNativeInputState();
                syncNativeMetrics();
                ensureAvatarBoxes();
                resetRoundUI();
                ensureSilentConnection();
                sendSilentPresence('hi');
            }, 250);
        }).bindListener();

        new W.Listener('play next song', () => {
            state.inQuiz = true;
            refreshSpectatorState();
            state.guessingPhase = !isSpectating();
            if (!isSpectating() && W.selfName) markScriptUser(W.selfName);
            bindNativeTabHook();
            observeNativeInputState();
            syncNativeMetrics();
            ensureAvatarBoxes();
            ensureSilentConnection();
            resetRoundUI();
        }).bindListener();

        new W.Listener('guess phase over', () => {
            state.guessingPhase = false;
            if (!isSpectating()) {
                const myName = canonicalPlayerName(W.selfName || 'You');
                markScriptUser(myName);

                for (const key of ['song', 'artist', 'composer']) {
                    const typed = ui.inputs[key].value.trim().slice(0, MAX_ANSWER_LEN);
                    if (typed && !state.locked[key]) {
                        state.submitted[key] = typed;
                        state.locked[key] = true;
                        ui.containers[key].classList.add('sac-locked');
                        if (settings.syncMode === 'chat') {
                            const ts = Date.now().toString(16).toUpperCase();
                            sendLegacyChat(`h${key[0]}${makeSAHash(typed, myName, ts)}${ts}`, false);
                        }
                    }
                }
            }
            syncInputDisabledState();
        }).bindListener();

        new W.Listener('player answers', () => {
            if (!isSpectating()) broadcastFinalReveal();
        }).bindListener();

        new W.Listener('answer results', (data) => {
            if (!settings.enabled || !data?.songInfo) return;
            state.guessingPhase = false;
            state.lastSongInfo = data.songInfo;
            syncInputDisabledState();

            const info = data.songInfo;
            if (info.songName) addEntry('songs', info.songName);
            extractArtists(info).forEach(a => addEntry('artists', a));
            extractComposers(info).forEach(c => addEntry('composers', c));

            if (!isSpectating()) {
                broadcastFinalReveal();
                const myName = canonicalPlayerName(W.selfName || 'You');
                markScriptUser(myName);
                const myAns = getOrCreatePlayerAns(myName);
                myAns.sv = state.submitted.song;
                myAns.av = state.submitted.artist;
                myAns.cv = settings.composerEnabled ? state.submitted.composer : '';
                myAns.hasComposer = settings.composerEnabled;
            }

            gradeAllPlayers(info, true);
        }).bindListener();

        new W.Listener('quiz over', () => {
            state.roundId++;
            state.inQuiz = false;
            state.guessingPhase = false;
            syncInputDisabledState();
            silentRelay.disconnect();
        }).bindListener();

        new W.Listener('game chat update', (payload) => {
            if (!payload?.messages) return;
            for (const m of payload.messages) handleLegacyChatSync(m.sender, m.message);
        }).bindListener();

        new W.Listener('Game Chat Message', (m) => {
            if (m) handleLegacyChatSync(m.sender, m.message);
        }).bindListener();
    }

    function bootstrap() {
        detectNativeResultTarget();
        injectStyles();
        buildUI();
        buildSettingsModal();
        if (settings.syncMode === 'chat') interceptChatDisplay();
        bindAMQListeners();
        loadAliasCache();
        loadMasterList();
    }
})();
