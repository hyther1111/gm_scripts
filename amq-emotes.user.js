// ==UserScript==
// @name         AMQ Custom Emotes
// @namespace    https://github.com/wixicle727/amq-emotes
// @version      1.5.0
// @description  7TV-style custom chat emotes & GIFs for AnimeMusicQuiz synced from custom JSON libraries and 7TV channels/emote sets, integrated as a native tab inside AMQ's emoji panel.
// @author       wixicle727
// @homepageURL  https://github.com/hyther1111/gm_scripts
// @downloadURL  https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-emotes.user.js
// @updateURL    https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-emotes.user.js
// @match        https://animemusicquiz.com/*
// @match        https://*.animemusicquiz.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @connect      cdn.jsdelivr.net
// @connect      raw.githubusercontent.com
// @connect      7tv.io
// @connect      cdn.7tv.app
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Configuration & Defaults
  // ---------------------------------------------------------------------------
  const STORAGE_KEY_SETTINGS = "amq_emotes_settings_v1";
  const STORAGE_KEY_CACHE = "amq_emotes_cache_v1";
  const STORAGE_KEY_RECENTS = "amq_emotes_recents_v1";

  const LEGACY_JSDELIVR_URL =
    "https://cdn.jsdelivr.net/gh/wixicle727/amq-emotes@main/library/manifest.json";
  const DEFAULT_LIBRARY_URL =
    "https://raw.githubusercontent.com/wixicle727/amq-emotes/main/library/manifest.json";

  const DEFAULT_SETTINGS = {
    libraries: [DEFAULT_LIBRARY_URL],
    sevenTvGlobal: false,
    sevenTvChannels: [], // [{ id: emoteSetId, label: "forsen", enabled: true }]
    githubToken: "", // Optional: Read-only GitHub PAT for private repos
    emoteSize: 28,
    pickerEmoteSize: 36,
    pickerScale: 100, // 100% - 180%
    panelPos: null, // { left, top } saved when dragged
    jumboEnabled: true,
    bareNamesEnabled: true, // 7TV-style: match "martyraiva" as well as ":martyraiva:"
    insertWithColons: false, // 7TV-style: insert "martyraiva " instead of ":martyraiva: "
    caseSensitive: false,
    syncIntervalMinutes: 5,
  };

  const MAX_RECENTS = 24;
  const AUTOCOMPLETE_LIMIT = 8;

  // ---------------------------------------------------------------------------
  // Storage & HTTP helpers
  // ---------------------------------------------------------------------------
  function storageGet(key, fallback) {
    try {
      if (typeof GM_getValue === "function") {
        const val = GM_getValue(key, null);
        return val === null ? fallback : JSON.parse(val);
      }
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function storageSet(key, value) {
    try {
      const serialized = JSON.stringify(value);
      if (typeof GM_setValue === "function") {
        GM_setValue(key, serialized);
      } else {
        localStorage.setItem(key, serialized);
      }
    } catch (err) {
      console.warn("[AMQ Emotes] Failed to save storage:", err);
    }
  }

  function isGithubAuthUrl(url) {
    try {
      const host = new URL(url).hostname;
      return host === "raw.githubusercontent.com" || host === "api.github.com";
    } catch {
      return false;
    }
  }

  function getAuthHeaders(url) {
    const token = (state.settings.githubToken || "").trim();
    if (token && isGithubAuthUrl(url)) {
      return { Authorization: `Bearer ${token}` };
    }
    return {};
  }

  function fetchJson(url) {
    const headers = { Accept: "application/json", ...getAuthHeaders(url) };
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest({
          method: "GET",
          url,
          headers,
          timeout: 12000,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(JSON.parse(res.responseText));
              } catch {
                reject(new Error(`Invalid JSON from ${url}`));
              }
            } else {
              reject(new Error(`HTTP ${res.status} from ${url}`));
            }
          },
          onerror: () => reject(new Error(`Network error fetching ${url}`)),
          ontimeout: () => reject(new Error(`Timeout fetching ${url}`)),
        });
      } else {
        fetch(url, { cache: "no-cache", headers })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          })
          .then(resolve)
          .catch(reject);
      }
    });
  }

  function postJson(url, payload) {
    const body = JSON.stringify(payload);
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest({
          method: "POST",
          url,
          headers,
          data: body,
          timeout: 12000,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(JSON.parse(res.responseText));
              } catch {
                reject(new Error(`Invalid JSON from ${url}`));
              }
            } else {
              reject(new Error(`HTTP ${res.status} from ${url}`));
            }
          },
          onerror: () => reject(new Error(`Network error posting to ${url}`)),
          ontimeout: () => reject(new Error(`Timeout posting to ${url}`)),
        });
      } else {
        fetch(url, { method: "POST", headers, body })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
          })
          .then(resolve)
          .catch(reject);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 7TV v3 API Helpers (Channel username, Emote Set URL/ID, Global)
  // ---------------------------------------------------------------------------
  function extractSevenTvSetId(input) {
    const trimmed = input.trim();
    const urlMatch = trimmed.match(/7tv\.app\/emote-sets\/([a-zA-Z0-9]+)/i);
    if (urlMatch) return urlMatch[1];
    // 7TV ULID (26 chars) or legacy Mongo ObjectID (24 hex chars)
    if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(trimmed) || /^[a-f0-9]{24}$/i.test(trimmed)) {
      return trimmed;
    }
    return null;
  }

  async function resolveSevenTvInput(rawInput) {
    const input = rawInput.trim();
    if (!input) throw new Error("Enter a Twitch username or 7TV emote set ID/URL.");

    // Direct emote set ID or URL
    const directId = extractSevenTvSetId(input);
    if (directId) {
      const setData = await fetchJson(`https://7tv.io/v3/emote-sets/${encodeURIComponent(directId)}`);
      if (!setData || !setData.id) throw new Error("7TV emote set not found.");
      return { id: setData.id, label: setData.name || directId };
    }

    // Resolve channel username via 7TV v3 GraphQL
    const cleanName = input.replace(/^@/, "").toLowerCase();
    const gqlRes = await postJson("https://7tv.io/v3/gql", {
      query:
        "query ($q: String!) { users(query: $q) { id username connections { id platform username emote_set_id } } }",
      variables: { q: cleanName },
    });

    const users = gqlRes?.data?.users || [];
    let bestConn = null;
    let bestLabel = cleanName;

    for (const u of users) {
      const conns = u.connections || [];
      const exactTwitch = conns.find(
        (c) => c.platform === "TWITCH" && c.username?.toLowerCase() === cleanName && c.emote_set_id
      );
      if (exactTwitch) {
        bestConn = exactTwitch;
        bestLabel = exactTwitch.username;
        break;
      }
      const exactAny = conns.find(
        (c) => c.username?.toLowerCase() === cleanName && c.emote_set_id
      );
      if (exactAny && !bestConn) {
        bestConn = exactAny;
        bestLabel = exactAny.username;
      }
      if (u.username?.toLowerCase() === cleanName && !bestConn) {
        const anySet = conns.find((c) => c.emote_set_id);
        if (anySet) {
          bestConn = anySet;
          bestLabel = u.username;
        }
      }
    }

    if (!bestConn || !bestConn.emote_set_id) {
      throw new Error(`No 7TV emote set found for "${input}". Try pasting their 7TV emote set URL/ID.`);
    }

    return { id: bestConn.emote_set_id, label: bestLabel };
  }

  function convertSevenTvSetToManifest(setData, label) {
    const packId = `7tv_${setData.id || label}`;
    const packName = `7TV: ${label || setData.name || setData.id}`;
    const emotes = [];

    for (const item of setData.emotes || []) {
      const host = item?.data?.host;
      if (!item?.name || !host?.url || !Array.isArray(host.files) || host.files.length === 0) {
        continue;
      }
      const files = host.files;
      const pick =
        files.find((f) => f.name === "2x.webp") ||
        files.find((f) => f.name === "1x.webp") ||
        files.find((f) => f.name === "2x.gif") ||
        files.find((f) => f.name === "1x.gif") ||
        files[0];

      const baseHost = host.url.startsWith("//") ? `https:${host.url}` : host.url;
      emotes.push({
        code: item.name,
        aliases: [],
        url: `${baseHost}/${pick.name}`,
        pack: packId,
        animated: Boolean(item.data?.animated),
        tags: ["7tv", label || ""].filter(Boolean),
        author: "7TV",
      });
    }

    return {
      schemaVersion: 1,
      name: packName,
      version: "7tv",
      packs: [{ id: packId, name: packName }],
      emotes,
    };
  }

  const blobUrlCache = new Map(); // url -> string (blob:)
  const blobInFlight = new Map(); // url -> Promise<string>

  function fetchAuthedBlobUrl(url) {
    if (blobUrlCache.has(url)) return Promise.resolve(blobUrlCache.get(url));
    if (blobInFlight.has(url)) return blobInFlight.get(url);

    const headers = getAuthHeaders(url);
    const promise = new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest({
          method: "GET",
          url,
          headers,
          responseType: "blob",
          timeout: 15000,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300 && res.response) {
              const objUrl = URL.createObjectURL(res.response);
              blobUrlCache.set(url, objUrl);
              resolve(objUrl);
            } else {
              reject(new Error(`HTTP ${res.status}`));
            }
          },
          onerror: () => reject(new Error("Network error")),
          ontimeout: () => reject(new Error("Timeout")),
        });
      } else {
        fetch(url, { headers })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.blob();
          })
          .then((blob) => {
            const objUrl = URL.createObjectURL(blob);
            blobUrlCache.set(url, objUrl);
            resolve(objUrl);
          })
          .catch(reject);
      }
    }).finally(() => {
      blobInFlight.delete(url);
    });

    blobInFlight.set(url, promise);
    return promise;
  }

  function setEmoteImageSrc(img, url) {
    const token = (state.settings.githubToken || "").trim();
    if (!token || !isGithubAuthUrl(url)) {
      img.src = url;
      return;
    }
    if (blobUrlCache.has(url)) {
      img.src = blobUrlCache.get(url);
      return;
    }
    fetchAuthedBlobUrl(url)
      .then((blobUrl) => {
        img.src = blobUrl;
      })
      .catch(() => {
        img.src = url;
      });
  }

  function addStyle(css) {
    if (typeof GM_addStyle === "function") {
      GM_addStyle(css);
    } else {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);
    }
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const loadedSettings = { ...DEFAULT_SETTINGS, ...storageGet(STORAGE_KEY_SETTINGS, {}) };
  // Auto-migrate stale jsDelivr @main URL to raw.githubusercontent.com so new emotes appear immediately
  if (Array.isArray(loadedSettings.libraries) && loadedSettings.libraries.includes(LEGACY_JSDELIVR_URL)) {
    loadedSettings.libraries = loadedSettings.libraries.map((u) =>
      u === LEGACY_JSDELIVR_URL ? DEFAULT_LIBRARY_URL : u
    );
    storageSet(STORAGE_KEY_SETTINGS, loadedSettings);
  }

  const state = {
    settings: loadedSettings,
    recents: storageGet(STORAGE_KEY_RECENTS, []),
    libraryStatuses: [],
    emotes: [],
    emoteMap: new Map(),
    packs: [],
    lastSyncedAt: null,
    syncing: false,
    // Native emoji panel tab state: "amq" | "custom" | "settings"
    panelTab: "amq",
    searchQuery: "",
    activeInput: null,
    // Autocomplete popup state (:query)
    acItems: [],
    acIndex: 0,
    acRange: null,
    // 7TV-style bare Tab-completion cycling state
    tabCycle: null,
    // Tracked injected native panels
    panels: new Set(),
  };

  function saveSettings() {
    storageSet(STORAGE_KEY_SETTINGS, state.settings);
    applyDynamicStyles();
  }

  function recordRecent(code) {
    state.recents = [code, ...state.recents.filter((c) => c !== code)].slice(0, MAX_RECENTS);
    storageSet(STORAGE_KEY_RECENTS, state.recents);
  }

  // ---------------------------------------------------------------------------
  // Library Sync & Index Builder
  // ---------------------------------------------------------------------------
  function resolveAssetUrl(manifestUrl, baseUrl, file) {
    const base = new URL(baseUrl || "./emotes/", manifestUrl);
    return new URL(file, base).toString();
  }

  function rebuildIndex(loadedLibraries) {
    const emotes = [];
    const emoteMap = new Map();
    const packMap = new Map();

    const registerEmote = (emote) => {
      const key = state.settings.caseSensitive ? emote.code : emote.code.toLowerCase();
      if (emoteMap.has(key)) return;
      emotes.push(emote);
      emoteMap.set(key, emote);

      if (Array.isArray(emote.aliases)) {
        for (const alias of emote.aliases) {
          const aliasKey = state.settings.caseSensitive ? alias : alias.toLowerCase();
          if (!emoteMap.has(aliasKey)) {
            emoteMap.set(aliasKey, emote);
          }
        }
      }

      if (emote.pack && !packMap.has(emote.pack)) {
        packMap.set(emote.pack, emote.packName || emote.pack);
      }
    };

    for (const lib of loadedLibraries) {
      const manifest = lib.manifest;
      const packsById = new Map();
      if (Array.isArray(manifest.packs)) {
        for (const p of manifest.packs) {
          if (p && p.id) packsById.set(p.id, p.name || p.id);
        }
      }
      if (!Array.isArray(manifest.emotes)) continue;

      for (const raw of manifest.emotes) {
        if (!raw || typeof raw.code !== "string") continue;
        let url = null;
        if (typeof raw.url === "string" && raw.url.startsWith("https://")) {
          url = raw.url;
        } else if (typeof raw.file === "string" && raw.file.trim()) {
          try {
            url = resolveAssetUrl(lib.url, manifest.baseUrl, raw.file);
          } catch {
            continue;
          }
        }
        if (!url) continue;

        const packId = raw.pack || "general";
        registerEmote({
          code: raw.code,
          aliases: Array.isArray(raw.aliases) ? raw.aliases : [],
          url,
          pack: packId,
          packName: packsById.get(packId) || manifest.name || packId,
          tags: Array.isArray(raw.tags) ? raw.tags : [],
          animated: Boolean(raw.animated),
          author: raw.author || "",
          libraryName: manifest.name || lib.url,
        });
      }
    }

    state.emotes = emotes;
    state.emoteMap = emoteMap;
    state.packs = Array.from(packMap.entries()).map(([id, name]) => ({ id, name }));
  }

  async function syncLibraries({ force = false } = {}) {
    if (state.syncing) return;

    const cache = storageGet(STORAGE_KEY_CACHE, null);
    const ttlMs = Math.max(1, state.settings.syncIntervalMinutes) * 60 * 1000;
    const urls = (state.settings.libraries || []).filter((u) => typeof u === "string" && u.trim());
    const activeSevenTv = (state.settings.sevenTvChannels || []).filter((c) => c && c.id && c.enabled !== false);
    const cacheSignature = JSON.stringify({
      urls,
      sevenTvGlobal: Boolean(state.settings.sevenTvGlobal),
      sevenTvIds: activeSevenTv.map((c) => c.id),
    });

    if (
      !force &&
      cache &&
      cache.timestamp &&
      Date.now() - cache.timestamp < ttlMs &&
      cache.signature === cacheSignature
    ) {
      state.libraryStatuses = cache.statuses || [];
      state.lastSyncedAt = cache.timestamp;
      rebuildIndex(cache.loaded || []);
      refreshAllPanels();
      reparseExistingMessages();
      return;
    }

    state.syncing = true;
    refreshAllPanels();

    const loaded = [];
    const statuses = [];

    // 1. Custom JSON libraries (highest priority on emote name collisions)
    for (const url of urls) {
      try {
        const bustUrl = force
          ? `${url}${url.includes("?") ? "&" : "?"}_t=${Date.now()}`
          : url;
        const manifest = await fetchJson(bustUrl);
        if (!manifest || !Array.isArray(manifest.emotes)) {
          throw new Error("Manifest missing emotes array");
        }
        loaded.push({ url, manifest });
        statuses.push({
          url,
          name: manifest.name || "Untitled Library",
          version: manifest.version || "1.0.0",
          emoteCount: manifest.emotes.length,
          error: null,
        });
      } catch (err) {
        statuses.push({
          url,
          name: url,
          version: "-",
          emoteCount: 0,
          error: err.message || "Failed to fetch",
        });
      }
    }

    // 2. Enabled 7TV channel emote sets
    for (const ch of activeSevenTv) {
      const setUrl = `https://7tv.io/v3/emote-sets/${encodeURIComponent(ch.id)}`;
      try {
        const setData = await fetchJson(setUrl);
        const manifest = convertSevenTvSetToManifest(setData, ch.label || setData.name);
        loaded.push({ url: setUrl, manifest });
        statuses.push({
          url: `7tv:${ch.id}`,
          name: manifest.name,
          version: "7tv",
          emoteCount: manifest.emotes.length,
          error: null,
        });
      } catch (err) {
        statuses.push({
          url: `7tv:${ch.id}`,
          name: `7TV: ${ch.label || ch.id}`,
          version: "-",
          emoteCount: 0,
          error: err.message || "Failed to fetch 7TV set",
        });
      }
    }

    // 3. Optional 7TV Global emotes
    if (state.settings.sevenTvGlobal) {
      const globalUrl = "https://7tv.io/v3/emote-sets/global";
      try {
        const setData = await fetchJson(globalUrl);
        const manifest = convertSevenTvSetToManifest(setData, "Global");
        loaded.push({ url: globalUrl, manifest });
        statuses.push({
          url: "7tv:global",
          name: "7TV: Global",
          version: "7tv",
          emoteCount: manifest.emotes.length,
          error: null,
        });
      } catch (err) {
        statuses.push({
          url: "7tv:global",
          name: "7TV: Global",
          version: "-",
          emoteCount: 0,
          error: err.message || "Failed to fetch 7TV global",
        });
      }
    }

    const now = Date.now();
    state.libraryStatuses = statuses;
    state.lastSyncedAt = now;
    state.syncing = false;

    rebuildIndex(loaded);
    storageSet(STORAGE_KEY_CACHE, {
      timestamp: now,
      signature: cacheSignature,
      loaded,
      statuses,
    });

    refreshAllPanels();
    reparseExistingMessages();
  }

  // ---------------------------------------------------------------------------
  // 7TV-Style Chat Message Parsing (bare names + :shortcodes:)
  // ---------------------------------------------------------------------------
  function lookupEmote(rawWord) {
    if (!rawWord) return null;
    const stripped =
      rawWord.length > 2 && rawWord.startsWith(":") && rawWord.endsWith(":")
        ? rawWord.slice(1, -1)
        : state.settings.bareNamesEnabled
        ? rawWord
        : null;
    if (!stripped) return null;
    const key = state.settings.caseSensitive ? stripped : stripped.toLowerCase();
    return state.emoteMap.get(key) || null;
  }

  function createEmoteElement(emote, rawToken, isJumbo) {
    const img = document.createElement("img");
    setEmoteImageSrc(img, emote.url);
    img.alt = rawToken;
    img.className = isJumbo ? "amqe-emote amqe-emote--jumbo" : "amqe-emote";
    img.loading = "lazy";
    img.decoding = "async";
    img.dataset.amqeCode = emote.code;

    img.addEventListener("mouseenter", (e) => showTooltip(e.currentTarget, emote));
    img.addEventListener("mouseleave", hideTooltip);

    img.addEventListener("load", () => {
      const container = document.getElementById("gcMessageContainer");
      if (container) {
        const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distFromBottom < 80) {
          container.scrollTop = container.scrollHeight;
        }
      }
    });

    return img;
  }

  function isJumboMessage(messageEl) {
    if (!state.settings.jumboEnabled) return false;
    const text = (messageEl.textContent || "").trim();
    if (!text) return false;

    const tokens = text.split(/\s+/);
    if (tokens.length < 1 || tokens.length > 3) return false;
    return tokens.every((tok) => Boolean(lookupEmote(tok)));
  }

  function parseMessageElement(messageEl) {
    if (!messageEl || messageEl.dataset.amqeParsed === "1") return;
    if (state.emoteMap.size === 0) return;

    const jumbo = isJumboMessage(messageEl);
    const walker = document.createTreeWalker(messageEl, NodeFilter.SHOW_TEXT, null);
    const textNodes = [];
    let current;
    while ((current = walker.nextNode())) {
      if (current.nodeValue && current.nodeValue.trim().length > 0) {
        textNodes.push(current);
      }
    }

    let replacedAny = false;
    for (const node of textNodes) {
      const parts = node.nodeValue.split(/(\s+)/);
      let hasMatch = false;

      for (let i = 0; i < parts.length; i += 2) {
        if (lookupEmote(parts[i])) {
          hasMatch = true;
          break;
        }
      }
      if (!hasMatch) continue;

      const frag = document.createDocumentFragment();
      for (const part of parts) {
        if (!part) continue;
        if (/^\s+$/.test(part)) {
          frag.appendChild(document.createTextNode(part));
          continue;
        }
        const emote = lookupEmote(part);
        if (emote) {
          frag.appendChild(createEmoteElement(emote, part, jumbo));
          replacedAny = true;
        } else {
          frag.appendChild(document.createTextNode(part));
        }
      }
      node.parentNode.replaceChild(frag, node);
    }

    if (replacedAny || (messageEl.textContent || "").trim().length > 0) {
      messageEl.dataset.amqeParsed = "1";
    }
  }

  function scanContainer(root) {
    if (!root) return;
    const selectors = ".gcMessage, .chatBoxMessage, .dmMessage";
    if (root.matches && root.matches(selectors)) {
      parseMessageElement(root);
    }
    const nodes = root.querySelectorAll ? root.querySelectorAll(selectors) : [];
    for (const el of nodes) {
      parseMessageElement(el);
    }
  }

  function reparseExistingMessages() {
    document.querySelectorAll("[data-amqe-parsed='1']").forEach((el) => {
      delete el.dataset.amqeParsed;
    });
    scanContainer(document.getElementById("gcMessageContainer"));
    scanContainer(document.getElementById("chatContainer"));
  }

  function observeChatContainers() {
    const attachObserver = (el) => {
      if (!el || el.dataset.amqeObserved === "1") return;
      el.dataset.amqeObserved = "1";
      scanContainer(el);

      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              scanContainer(node);
            }
          }
        }
      });
      observer.observe(el, { childList: true, subtree: true });
    };

    attachObserver(document.getElementById("gcMessageContainer"));
    attachObserver(document.getElementById("chatContainer"));

    const bodyObserver = new MutationObserver(() => {
      attachObserver(document.getElementById("gcMessageContainer"));
      attachObserver(document.getElementById("chatContainer"));
      attachToNativeEmojiPanels();
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true });
  }

  // ---------------------------------------------------------------------------
  // Native AMQ Emoji Panel Integration (#gcEmojiPickerContainer / .emojiPickerContainer)
  // ---------------------------------------------------------------------------
  function getInputForPicker(pickerContainer) {
    if (pickerContainer.id === "gcEmojiPickerContainer") {
      return document.getElementById("gcInput");
    }
    const chatBox = pickerContainer.closest(".chatBox");
    if (chatBox) {
      return chatBox.querySelector("textarea, input[type='text']");
    }
    return state.activeInput || document.getElementById("gcInput");
  }

  function attachToNativeEmojiPanels() {
    const containers = document.querySelectorAll("#gcEmojiPickerContainer, .emojiPickerContainer");
    for (const container of containers) {
      if (container.dataset.amqeAttached === "1") continue;
      const nativeInner = container.querySelector(".emojiPickerContainerInner");
      if (!nativeInner) continue;

      container.dataset.amqeAttached = "1";
      container.classList.add("amqe-has-tabs");

      // Tab bar at the top of .emojiPickerContainer (never touches #gcEmojiPickerButton)
      const tabBar = document.createElement("div");
      tabBar.className = "amqe-tabbar";
      tabBar.addEventListener("click", (e) => e.stopPropagation());

      const dragGrip = document.createElement("div");
      dragGrip.className = "amqe-drag-grip";
      dragGrip.title = "Drag to move (double-click to reset position)";
      dragGrip.textContent = "⋮⋮";

      const amqBtn = document.createElement("button");
      amqBtn.type = "button";
      amqBtn.className = "amqe-tabbar-btn";
      amqBtn.dataset.tab = "amq";
      amqBtn.textContent = "AMQ";

      const customBtn = document.createElement("button");
      customBtn.type = "button";
      customBtn.className = "amqe-tabbar-btn";
      customBtn.dataset.tab = "custom";
      customBtn.textContent = `Custom (${state.emotes.length})`;

      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "amqe-tabbar-btn amqe-tabbar-gear";
      settingsBtn.dataset.tab = "settings";
      settingsBtn.title = "Libraries & Settings";
      settingsBtn.innerHTML = '<i class="fa fa-cog" aria-hidden="true"></i>';

      tabBar.appendChild(dragGrip);
      tabBar.appendChild(amqBtn);
      tabBar.appendChild(customBtn);
      tabBar.appendChild(settingsBtn);

      // Draggable floating panel (drag by grip or tab bar)
      enablePanelDrag(container, tabBar, dragGrip);
      applySavedPanelPosition(container);

      // Custom pane sitting alongside .emojiPickerContainerInner
      const customPane = document.createElement("div");
      customPane.className = "amqe-custom-pane";
      customPane.addEventListener("mousedown", (e) => e.stopPropagation());
      customPane.addEventListener("click", (e) => e.stopPropagation());

      const panelCtx = {
        container,
        nativeInner,
        tabBar,
        amqBtn,
        customBtn,
        settingsBtn,
        customPane,
      };

      const switchTab = (tab) => {
        state.panelTab = tab;
        applyPanelTab(panelCtx);
      };

      amqBtn.addEventListener("click", () => switchTab("amq"));
      customBtn.addEventListener("click", () => switchTab("custom"));
      settingsBtn.addEventListener("click", () =>
        switchTab(state.panelTab === "settings" ? "custom" : "settings")
      );

      container.insertBefore(tabBar, nativeInner);
      container.appendChild(customPane);

      state.panels.add(panelCtx);
      applyPanelTab(panelCtx);
    }
  }

  function applySavedPanelPosition(container) {
    const pos = state.settings.panelPos;
    if (pos && typeof pos.left === "number" && typeof pos.top === "number") {
      const clampedLeft = Math.max(8, Math.min(window.innerWidth - 120, pos.left));
      const clampedTop = Math.max(8, Math.min(window.innerHeight - 80, pos.top));
      container.style.setProperty("left", `${clampedLeft}px`, "important");
      container.style.setProperty("top", `${clampedTop}px`, "important");
      container.style.setProperty("right", "auto", "important");
      container.style.setProperty("bottom", "auto", "important");
    } else {
      container.style.removeProperty("left");
      container.style.removeProperty("top");
      container.style.removeProperty("right");
      container.style.removeProperty("bottom");
    }
  }

  function enablePanelDrag(container, tabBar, dragGrip) {
    dragGrip.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      state.settings.panelPos = null;
      saveSettings();
      applySavedPanelPosition(container);
    });

    tabBar.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      if (e.button !== 0) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const rect = container.getBoundingClientRect();
      const offsetX = startX - rect.left;
      const offsetY = startY - rect.top;
      let dragged = false;

      const onMove = (ev) => {
        if (!dragged && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) {
          return;
        }
        dragged = true;
        tabBar.classList.add("dragging");

        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        const left = Math.max(8, Math.min(maxLeft, ev.clientX - offsetX));
        const top = Math.max(8, Math.min(maxTop, ev.clientY - offsetY));

        container.style.setProperty("left", `${left}px`, "important");
        container.style.setProperty("top", `${top}px`, "important");
        container.style.setProperty("right", "auto", "important");
        container.style.setProperty("bottom", "auto", "important");
      };

      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        tabBar.classList.remove("dragging");

        if (dragged) {
          const finalRect = container.getBoundingClientRect();
          state.settings.panelPos = {
            left: Math.round(finalRect.left),
            top: Math.round(finalRect.top),
          };
          saveSettings();
          // Suppress the click on tab buttons if user was dragging
          const swallowClick = (ce) => {
            ce.stopPropagation();
            ce.preventDefault();
          };
          tabBar.addEventListener("click", swallowClick, { capture: true, once: true });
          setTimeout(() => tabBar.removeEventListener("click", swallowClick, { capture: true }), 50);
        }
      };

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  function applyPanelTab(ctx) {
    const tab = state.panelTab;
    ctx.customBtn.textContent = `Custom (${state.emotes.length})`;
    ctx.amqBtn.classList.toggle("active", tab === "amq");
    ctx.customBtn.classList.toggle("active", tab === "custom");
    ctx.settingsBtn.classList.toggle("active", tab === "settings");

    if (tab === "amq") {
      ctx.nativeInner.style.display = "";
      ctx.customPane.style.display = "none";
    } else {
      ctx.nativeInner.style.display = "none";
      ctx.customPane.style.display = "flex";
      renderCustomPane(ctx);
    }
  }

  function refreshAllPanels() {
    for (const ctx of state.panels) {
      if (!document.body.contains(ctx.container)) {
        state.panels.delete(ctx);
        continue;
      }
      applyPanelTab(ctx);
    }
  }

  function renderCustomPane(ctx) {
    const pane = ctx.customPane;
    pane.innerHTML = "";

    if (state.panelTab === "settings") {
      renderSettingsView(pane);
      return;
    }

    // Search bar
    const searchWrap = document.createElement("div");
    searchWrap.className = "amqe-search-wrap";

    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "amqe-search-input";
    searchInput.placeholder = "Search custom emotes...";
    searchInput.value = state.searchQuery;
    searchInput.addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderCustomEmotesList(scrollArea, ctx.container);
    });
    searchWrap.appendChild(searchInput);
    pane.appendChild(searchWrap);

    const scrollArea = document.createElement("div");
    scrollArea.className = "amqe-scroll";
    renderCustomEmotesList(scrollArea, ctx.container);
    pane.appendChild(scrollArea);
  }

  function renderCustomEmotesList(scrollArea, pickerContainer) {
    scrollArea.innerHTML = "";

    const query = state.searchQuery.trim();
    const byCode = new Map(state.emotes.map((e) => [e.code, e]));

    const appendSection = (title, emotes) => {
      if (emotes.length === 0) return;

      const section = document.createElement("div");
      section.className = "amqe-section";

      const header = document.createElement("div");
      header.className = "emojiPickerHeader";
      header.textContent = title;

      const grid = document.createElement("div");
      grid.className = "emojiPickerEmoteContainer amqe-emote-grid";

      for (const emote of emotes) {
        const img = document.createElement("img");
        img.className = "amqEmoji amqe-picker-img";
        setEmoteImageSrc(img, emote.url);
        img.alt = emote.code;
        img.title = emote.code;
        img.draggable = false;
        img.loading = "lazy";

        img.addEventListener("mouseenter", (e) => showTooltip(e.currentTarget, emote));
        img.addEventListener("mouseleave", hideTooltip);
        img.addEventListener("click", (e) => {
          e.stopPropagation();
          hideTooltip();
          const input = getInputForPicker(pickerContainer);
          insertEmoteIntoInput(input, emote, null);
        });

        grid.appendChild(img);
      }

      section.appendChild(header);
      section.appendChild(grid);
      scrollArea.appendChild(section);
    };

    if (query) {
      const results = searchEmotes(query, 200);
      if (results.length === 0) {
        const empty = document.createElement("div");
        empty.className = "amqe-empty";
        empty.textContent = "No matching emotes.";
        scrollArea.appendChild(empty);
      } else {
        appendSection(`Results (${results.length})`, results);
      }
      return;
    }

    // Recent section (matches AMQ's native Recent section)
    const recentEmotes = state.recents.map((c) => byCode.get(c)).filter(Boolean);
    if (recentEmotes.length > 0) {
      appendSection("Recent", recentEmotes);
    }

    if (state.emotes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "amqe-empty";
      empty.textContent = state.syncing
        ? "Syncing emotes..."
        : "No emotes loaded. Open ⚙ to sync or add a library.";
      scrollArea.appendChild(empty);
      return;
    }

    // Group by pack if multiple packs exist, otherwise single "All" section
    if (state.packs.length > 1) {
      for (const pack of state.packs) {
        const packEmotes = state.emotes.filter((e) => e.pack === pack.id);
        appendSection(pack.name, packEmotes);
      }
    } else {
      appendSection("All", state.emotes);
    }
  }

  function renderSettingsView(pane) {
    const body = document.createElement("div");
    body.className = "amqe-settings amqe-scroll";

    const syncRow = document.createElement("div");
    syncRow.className = "amqe-sync-row";

    const syncInfo = document.createElement("span");
    syncInfo.className = "amqe-muted";
    syncInfo.textContent = state.syncing
      ? "Syncing..."
      : state.lastSyncedAt
      ? `Synced ${new Date(state.lastSyncedAt).toLocaleTimeString()}`
      : "Not synced";

    const syncBtn = document.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "amqe-btn";
    syncBtn.textContent = state.syncing ? "Syncing..." : "Sync Now";
    syncBtn.disabled = state.syncing;
    syncBtn.addEventListener("click", () => syncLibraries({ force: true }));

    syncRow.appendChild(syncInfo);
    syncRow.appendChild(syncBtn);
    body.appendChild(syncRow);

    const libHeader = document.createElement("div");
    libHeader.className = "emojiPickerHeader";
    libHeader.textContent = "Libraries";
    body.appendChild(libHeader);

    const statusByUrl = new Map(state.libraryStatuses.map((s) => [s.url, s]));

    (state.settings.libraries || []).forEach((url, idx) => {
      const status = statusByUrl.get(url);
      const item = document.createElement("div");
      item.className = "amqe-lib-item";

      const meta = document.createElement("div");
      meta.className = "amqe-lib-meta";

      const nameEl = document.createElement("div");
      nameEl.className = "amqe-lib-name";
      nameEl.textContent = status?.name || url;

      const badge = document.createElement("div");
      badge.className = status?.error ? "amqe-lib-err" : "amqe-lib-ok";
      badge.textContent = status?.error
        ? status.error
        : status
        ? `${status.emoteCount} emotes`
        : "Pending";

      meta.appendChild(nameEl);
      meta.appendChild(badge);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "amqe-del-btn";
      delBtn.textContent = "×";
      delBtn.title = "Remove";
      delBtn.addEventListener("click", () => {
        state.settings.libraries.splice(idx, 1);
        saveSettings();
        syncLibraries({ force: true });
      });

      item.appendChild(meta);
      item.appendChild(delBtn);
      body.appendChild(item);
    });

    const addRow = document.createElement("div");
    addRow.className = "amqe-add-row";

    const urlInput = document.createElement("input");
    urlInput.type = "url";
    urlInput.className = "amqe-search-input";
    urlInput.placeholder = "Manifest JSON URL...";

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "amqe-btn";
    addBtn.textContent = "Add";
    addBtn.addEventListener("click", () => {
      const val = urlInput.value.trim();
      if (!val) return;
      if (!state.settings.libraries.includes(val)) {
        state.settings.libraries.push(val);
        saveSettings();
        syncLibraries({ force: true });
      }
      urlInput.value = "";
    });

    addRow.appendChild(urlInput);
    addRow.appendChild(addBtn);
    body.appendChild(addRow);

    // 7TV Channels / Emote Sets
    const stvHeader = document.createElement("div");
    stvHeader.className = "emojiPickerHeader";
    stvHeader.textContent = "7TV Channels / Sets";
    body.appendChild(stvHeader);

    const globalRow = document.createElement("label");
    globalRow.className = "amqe-setting-row";
    const globalLabel = document.createElement("span");
    const globalStatus = statusByUrl.get("7tv:global");
    globalLabel.textContent = globalStatus && !globalStatus.error
      ? `7TV Global Emotes (${globalStatus.emoteCount})`
      : "7TV Global Emotes";
    const globalCheck = document.createElement("input");
    globalCheck.type = "checkbox";
    globalCheck.checked = Boolean(state.settings.sevenTvGlobal);
    globalCheck.addEventListener("change", (e) => {
      state.settings.sevenTvGlobal = e.target.checked;
      saveSettings();
      syncLibraries({ force: true });
    });
    globalRow.appendChild(globalLabel);
    globalRow.appendChild(globalCheck);
    body.appendChild(globalRow);

    if (!Array.isArray(state.settings.sevenTvChannels)) {
      state.settings.sevenTvChannels = [];
    }

    state.settings.sevenTvChannels.forEach((ch, idx) => {
      const status = statusByUrl.get(`7tv:${ch.id}`);
      const item = document.createElement("div");
      item.className = "amqe-lib-item";

      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = ch.enabled !== false;
      toggle.title = "Enable / disable channel emotes";
      toggle.addEventListener("change", (e) => {
        ch.enabled = e.target.checked;
        saveSettings();
        syncLibraries({ force: true });
      });

      const meta = document.createElement("div");
      meta.className = "amqe-lib-meta";

      const nameEl = document.createElement("div");
      nameEl.className = "amqe-lib-name";
      nameEl.textContent = ch.label || ch.id;

      const badge = document.createElement("div");
      badge.className = status?.error ? "amqe-lib-err" : "amqe-lib-ok";
      badge.textContent =
        ch.enabled === false
          ? "Disabled"
          : status?.error
          ? status.error
          : status
          ? `${status.emoteCount} emotes`
          : "Pending";

      meta.appendChild(nameEl);
      meta.appendChild(badge);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "amqe-del-btn";
      delBtn.textContent = "×";
      delBtn.title = "Remove channel";
      delBtn.addEventListener("click", () => {
        state.settings.sevenTvChannels.splice(idx, 1);
        saveSettings();
        syncLibraries({ force: true });
      });

      item.appendChild(toggle);
      item.appendChild(meta);
      item.appendChild(delBtn);
      body.appendChild(item);
    });

    const stvAddRow = document.createElement("div");
    stvAddRow.className = "amqe-add-row";

    const stvInput = document.createElement("input");
    stvInput.type = "text";
    stvInput.className = "amqe-search-input";
    stvInput.placeholder = "Twitch channel or 7TV set URL/ID...";

    const stvAddBtn = document.createElement("button");
    stvAddBtn.type = "button";
    stvAddBtn.className = "amqe-btn";
    stvAddBtn.textContent = "Add";

    const stvMsg = document.createElement("div");
    stvMsg.className = "amqe-lib-err";
    stvMsg.style.display = "none";

    const doAddSevenTv = async () => {
      const val = stvInput.value.trim();
      if (!val) return;
      stvAddBtn.disabled = true;
      stvAddBtn.textContent = "...";
      stvMsg.style.display = "none";
      try {
        const resolved = await resolveSevenTvInput(val);
        const existing = state.settings.sevenTvChannels.find((c) => c.id === resolved.id);
        if (existing) {
          existing.enabled = true;
        } else {
          state.settings.sevenTvChannels.push({
            id: resolved.id,
            label: resolved.label,
            enabled: true,
          });
        }
        saveSettings();
        stvInput.value = "";
        syncLibraries({ force: true });
      } catch (err) {
        stvMsg.textContent = err.message || "Failed to add 7TV channel";
        stvMsg.style.display = "block";
      } finally {
        stvAddBtn.disabled = false;
        stvAddBtn.textContent = "Add";
      }
    };

    stvAddBtn.addEventListener("click", doAddSevenTv);
    stvInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doAddSevenTv();
      }
    });

    stvAddRow.appendChild(stvInput);
    stvAddRow.appendChild(stvAddBtn);
    body.appendChild(stvAddRow);
    body.appendChild(stvMsg);

    const tokenHeader = document.createElement("div");
    tokenHeader.className = "emojiPickerHeader";
    tokenHeader.textContent = "Private Repo Token";
    body.appendChild(tokenHeader);

    const tokenRow = document.createElement("div");
    tokenRow.className = "amqe-add-row";

    const tokenInput = document.createElement("input");
    tokenInput.type = "password";
    tokenInput.className = "amqe-search-input";
    tokenInput.placeholder = "GitHub PAT (read-only)...";
    tokenInput.value = state.settings.githubToken || "";

    const saveTokenBtn = document.createElement("button");
    saveTokenBtn.type = "button";
    saveTokenBtn.className = "amqe-btn";
    saveTokenBtn.textContent = "Save";
    saveTokenBtn.addEventListener("click", () => {
      state.settings.githubToken = tokenInput.value.trim();
      saveSettings();
      blobUrlCache.clear();
      syncLibraries({ force: true });
    });

    tokenRow.appendChild(tokenInput);
    tokenRow.appendChild(saveTokenBtn);
    body.appendChild(tokenRow);

    const optHeader = document.createElement("div");
    optHeader.className = "emojiPickerHeader";
    optHeader.textContent = "Options";
    body.appendChild(optHeader);

    const sizeRow = document.createElement("label");
    sizeRow.className = "amqe-setting-row";
    const sizeLabel = document.createElement("span");
    sizeLabel.textContent = `Chat Emote: ${state.settings.emoteSize}px`;
    const sizeRange = document.createElement("input");
    sizeRange.type = "range";
    sizeRange.min = "20";
    sizeRange.max = "48";
    sizeRange.value = String(state.settings.emoteSize);
    sizeRange.addEventListener("input", (e) => {
      state.settings.emoteSize = Number(e.target.value);
      sizeLabel.textContent = `Chat Emote: ${state.settings.emoteSize}px`;
      saveSettings();
    });
    sizeRow.appendChild(sizeLabel);
    sizeRow.appendChild(sizeRange);
    body.appendChild(sizeRow);

    const pickerEmoteRow = document.createElement("label");
    pickerEmoteRow.className = "amqe-setting-row";
    const pickerEmoteLabel = document.createElement("span");
    pickerEmoteLabel.textContent = `Picker Emote: ${state.settings.pickerEmoteSize}px`;
    const pickerEmoteRange = document.createElement("input");
    pickerEmoteRange.type = "range";
    pickerEmoteRange.min = "28";
    pickerEmoteRange.max = "64";
    pickerEmoteRange.step = "2";
    pickerEmoteRange.value = String(state.settings.pickerEmoteSize || 36);
    pickerEmoteRange.addEventListener("input", (e) => {
      state.settings.pickerEmoteSize = Number(e.target.value);
      pickerEmoteLabel.textContent = `Picker Emote: ${state.settings.pickerEmoteSize}px`;
      saveSettings();
    });
    pickerEmoteRow.appendChild(pickerEmoteLabel);
    pickerEmoteRow.appendChild(pickerEmoteRange);
    body.appendChild(pickerEmoteRow);

    const scaleRow = document.createElement("label");
    scaleRow.className = "amqe-setting-row";
    const scaleLabel = document.createElement("span");
    scaleLabel.textContent = `Panel Size: ${state.settings.pickerScale || 100}%`;
    const scaleRange = document.createElement("input");
    scaleRange.type = "range";
    scaleRange.min = "100";
    scaleRange.max = "180";
    scaleRange.step = "10";
    scaleRange.value = String(state.settings.pickerScale || 100);
    scaleRange.addEventListener("input", (e) => {
      state.settings.pickerScale = Number(e.target.value);
      scaleLabel.textContent = `Panel Size: ${state.settings.pickerScale}%`;
      saveSettings();
    });
    scaleRow.appendChild(scaleLabel);
    scaleRow.appendChild(scaleRange);
    body.appendChild(scaleRow);

    const addToggle = (labelText, key, onChange) => {
      const row = document.createElement("label");
      row.className = "amqe-setting-row";
      const label = document.createElement("span");
      label.textContent = labelText;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(state.settings[key]);
      checkbox.addEventListener("change", (e) => {
        state.settings[key] = e.target.checked;
        saveSettings();
        if (onChange) onChange();
      });
      row.appendChild(label);
      row.appendChild(checkbox);
      body.appendChild(row);
    };

    addToggle("7TV bare names (no colons)", "bareNamesEnabled", reparseExistingMessages);
    addToggle("Insert with :colons:", "insertWithColons");
    addToggle("Jumbo emotes (1–3 only)", "jumboEnabled", reparseExistingMessages);
    addToggle("Case-sensitive", "caseSensitive", () => syncLibraries({ force: false }));

    pane.appendChild(body);
  }

  // ---------------------------------------------------------------------------
  // Tooltip Preview
  // ---------------------------------------------------------------------------
  let tooltipEl = null;

  function ensureTooltip() {
    if (tooltipEl) return tooltipEl;
    tooltipEl = document.createElement("div");
    tooltipEl.id = "amqe-tooltip";
    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function showTooltip(targetImg, emote) {
    const tip = ensureTooltip();
    tip.innerHTML = "";

    const preview = document.createElement("img");
    setEmoteImageSrc(preview, emote.url);
    preview.className = "amqe-tooltip-img";

    const info = document.createElement("div");
    info.className = "amqe-tooltip-info";

    const codeEl = document.createElement("div");
    codeEl.className = "amqe-tooltip-code";
    codeEl.textContent = emote.code;

    const metaEl = document.createElement("div");
    metaEl.className = "amqe-tooltip-meta";
    const parts = [];
    if (emote.packName) parts.push(emote.packName);
    if (emote.aliases && emote.aliases.length > 0) {
      parts.push(`Aliases: ${emote.aliases.join(", ")}`);
    }
    metaEl.textContent = parts.join(" • ");

    info.appendChild(codeEl);
    if (parts.length) info.appendChild(metaEl);

    tip.appendChild(preview);
    tip.appendChild(info);
    tip.style.display = "flex";

    const rect = targetImg.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const top = Math.max(8, rect.top - tipRect.height - 10);
    const left = Math.min(
      window.innerWidth - tipRect.width - 8,
      Math.max(8, rect.left + rect.width / 2 - tipRect.width / 2)
    );
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
  }

  function hideTooltip() {
    if (tooltipEl) tooltipEl.style.display = "none";
  }

  // ---------------------------------------------------------------------------
  // Autocomplete Popup (:shortcode) + 7TV Tab Completion
  // ---------------------------------------------------------------------------
  let acEl = null;

  function ensureAutocomplete() {
    if (acEl) return acEl;
    acEl = document.createElement("div");
    acEl.id = "amqe-autocomplete";
    document.body.appendChild(acEl);
    return acEl;
  }

  function closeAutocomplete() {
    state.acItems = [];
    state.acRange = null;
    if (acEl) acEl.style.display = "none";
  }

  function searchEmotes(query, limit = 50) {
    const q = query.trim().toLowerCase();
    if (!q) return state.emotes.slice(0, limit);

    const scored = [];
    for (const emote of state.emotes) {
      const code = emote.code.toLowerCase();
      let score = 0;
      if (code === q) score = 100;
      else if (code.startsWith(q)) score = 80;
      else if (code.includes(q)) score = 60;
      else if ((emote.aliases || []).some((a) => a.toLowerCase().startsWith(q))) score = 70;
      else if ((emote.aliases || []).some((a) => a.toLowerCase().includes(q))) score = 50;
      else if ((emote.tags || []).some((t) => t.toLowerCase().includes(q))) score = 40;

      if (score > 0) scored.push({ emote, score });
    }

    scored.sort((a, b) => b.score - a.score || a.emote.code.localeCompare(b.emote.code));
    return scored.slice(0, limit).map((s) => s.emote);
  }

  function formatEmoteToken(code) {
    return state.settings.insertWithColons ? `:${code}: ` : `${code} `;
  }

  function insertEmoteIntoInput(input, emote, replaceRange = null) {
    if (!input) return;
    const token = formatEmoteToken(emote.code);
    const val = input.value;
    const start = replaceRange ? replaceRange.start : input.selectionStart ?? val.length;
    const end = replaceRange ? replaceRange.end : input.selectionEnd ?? val.length;

    const needsLeadingSpace = start > 0 && !/\s/.test(val[start - 1]);
    const insertText = (needsLeadingSpace ? " " : "") + token;

    input.value = val.slice(0, start) + insertText + val.slice(end);
    const newCursor = start + insertText.length;
    input.focus();
    input.setSelectionRange(newCursor, newCursor);
    input.dispatchEvent(new Event("input", { bubbles: true }));

    recordRecent(emote.code);
    closeAutocomplete();
  }

  function renderAutocomplete(input) {
    const el = ensureAutocomplete();
    if (state.acItems.length === 0) {
      closeAutocomplete();
      return;
    }

    el.innerHTML = "";
    state.acItems.forEach((emote, idx) => {
      const row = document.createElement("div");
      row.className = idx === state.acIndex ? "amqe-ac-item active" : "amqe-ac-item";

      const img = document.createElement("img");
      setEmoteImageSrc(img, emote.url);
      img.className = "amqe-ac-img";

      const label = document.createElement("span");
      label.className = "amqe-ac-code";
      label.textContent = emote.code;

      const pack = document.createElement("span");
      pack.className = "amqe-ac-pack";
      pack.textContent = emote.packName || "";

      row.appendChild(img);
      row.appendChild(label);
      row.appendChild(pack);

      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        insertEmoteIntoInput(input, emote, state.acRange);
      });

      el.appendChild(row);
    });

    el.style.display = "block";
    const rect = input.getBoundingClientRect();
    const acRect = el.getBoundingClientRect();
    const top = Math.max(8, rect.top - acRect.height - 6);
    const left = Math.min(window.innerWidth - acRect.width - 8, Math.max(8, rect.left));
    el.style.top = `${top}px`;
    el.style.left = `${left}px`;
    el.style.width = `${Math.max(240, Math.min(340, rect.width))}px`;
  }

  function handleChatInput(e) {
    const input = e.target;
    if (!isChatInput(input)) return;
    state.activeInput = input;
    state.tabCycle = null;

    const cursor = input.selectionStart;
    if (cursor === null || cursor === undefined) return;

    const beforeCursor = input.value.slice(0, cursor);
    const match = beforeCursor.match(/(?:^|\s)(:[a-zA-Z0-9_-]{1,32})$/);
    if (!match) {
      closeAutocomplete();
      return;
    }

    const query = match[1].slice(1);
    const items = searchEmotes(query, AUTOCOMPLETE_LIMIT);
    if (items.length === 0) {
      closeAutocomplete();
      return;
    }

    state.acItems = items;
    state.acIndex = 0;
    state.acRange = { start: cursor - match[1].length, end: cursor };
    renderAutocomplete(input);
  }

  function handleBareTabComplete(input) {
    if (!state.settings.bareNamesEnabled) return false;
    const cursor = input.selectionStart;
    if (cursor === null || cursor === undefined) return false;

    if (state.tabCycle && state.tabCycle.input === input) {
      const cycle = state.tabCycle;
      cycle.index = (cycle.index + 1) % cycle.matches.length;
      const emote = cycle.matches[cycle.index];
      const replacement = formatEmoteToken(emote.code);
      input.value = input.value.slice(0, cycle.start) + replacement + input.value.slice(cursor);
      const newCursor = cycle.start + replacement.length;
      input.setSelectionRange(newCursor, newCursor);
      recordRecent(emote.code);
      return true;
    }

    const beforeCursor = input.value.slice(0, cursor);
    const match = beforeCursor.match(/(?:^|\s)([a-zA-Z0-9_-]{2,32})$/);
    if (!match) return false;

    const word = match[1];
    const start = cursor - word.length;
    const matches = searchEmotes(word, 12);
    if (matches.length === 0) return false;

    const emote = matches[0];
    const replacement = formatEmoteToken(emote.code);
    input.value = input.value.slice(0, start) + replacement + input.value.slice(cursor);
    const newCursor = start + replacement.length;
    input.setSelectionRange(newCursor, newCursor);
    recordRecent(emote.code);

    state.tabCycle = { input, start, matches, index: 0 };
    return true;
  }

  function handleChatKeyDown(e) {
    const input = e.target;
    if (!isChatInput(input)) return;
    state.activeInput = input;

    if (e.key !== "Tab") {
      state.tabCycle = null;
    }

    if (state.acItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        state.acIndex = (state.acIndex + 1) % state.acItems.length;
        renderAutocomplete(input);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        state.acIndex = (state.acIndex - 1 + state.acItems.length) % state.acItems.length;
        renderAutocomplete(input);
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        insertEmoteIntoInput(input, state.acItems[state.acIndex], state.acRange);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAutocomplete();
        return;
      }
    }

    if (e.key === "Tab") {
      if (handleBareTabComplete(input)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  }

  function isChatInput(el) {
    if (!el) return false;
    return (
      el.id === "gcInput" ||
      el.classList?.contains("chatBoxInput") ||
      (el.tagName === "TEXTAREA" && el.closest("#chatContainer"))
    );
  }

  // ---------------------------------------------------------------------------
  // Styles (matched to AMQ's native dark flat UI)
  // ---------------------------------------------------------------------------
  let dynamicStyleEl = null;

  function applyDynamicStyles() {
    if (!dynamicStyleEl) {
      dynamicStyleEl = document.createElement("style");
      document.head.appendChild(dynamicStyleEl);
    }
    const size = state.settings.emoteSize || 28;
    const jumbo = Math.round(size * 1.65);
    const pickerEmote = state.settings.pickerEmoteSize || 36;
    const scale = (state.settings.pickerScale || 100) / 100;
    const panelWidth = Math.round(270 * scale);
    const panelHeight = Math.round(320 * scale);

    dynamicStyleEl.textContent = `
      .amqe-emote {
        height: ${size}px;
        max-width: ${size * 2.2}px;
      }
      .amqe-emote--jumbo {
        height: ${jumbo}px;
        max-width: ${jumbo * 2.2}px;
      }
      .emojiPickerContainer .amqe-emote-grid img.amqe-picker-img {
        width: ${pickerEmote}px !important;
        height: ${pickerEmote}px !important;
        max-width: none !important;
        max-height: none !important;
      }
      .emojiPickerContainer.amqe-has-tabs {
        position: fixed !important;
        z-index: 99900 !important;
        width: ${panelWidth}px !important;
        height: ${panelHeight}px !important;
        max-width: calc(100vw - 16px) !important;
        max-height: calc(100vh - 16px) !important;
        right: 16px;
        bottom: 62px;
        left: auto;
        top: auto;
        transform: none !important;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.65) !important;
        border: 1px solid #3a3a3a !important;
        border-radius: 6px !important;
        overflow: hidden !important;
      }
      .emojiPickerContainer.amqe-has-tabs::before,
      .emojiPickerContainer.amqe-has-tabs::after {
        display: none !important;
      }
    `;
  }

  function injectBaseStyles() {
    addStyle(`
      .amqe-emote {
        display: inline-block;
        vertical-align: middle;
        object-fit: contain;
        margin: -2px 2px 0 2px;
        cursor: pointer;
        transition: transform 0.1s ease;
      }
      .amqe-emote:hover {
        transform: scale(1.08);
      }

      /* Native AMQ emojiPickerContainer tab integration (never override AMQ's own display state) */
      .emojiPickerContainer.amqe-has-tabs .emojiPickerContainerInner {
        height: calc(100% - 31px) !important;
      }

      .amqe-tabbar {
        display: flex;
        align-items: center;
        height: 31px;
        box-sizing: border-box;
        background: #1b1b1b;
        border-bottom: 1px solid #333;
        user-select: none;
        cursor: grab;
      }
      .amqe-tabbar.dragging {
        cursor: grabbing;
      }
      .amqe-drag-grip {
        flex: 0 0 22px;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #6f6f6f;
        font-size: 13px;
        letter-spacing: -2px;
        cursor: grab;
      }
      .amqe-drag-grip:hover {
        color: #cccccc;
      }
      .amqe-tabbar-btn {
        flex: 1 1 auto;
        height: 100%;
        border: none;
        border-bottom: 2px solid transparent;
        background: transparent;
        color: #9a9a9a;
        font-size: 12px;
        font-weight: 600;
        padding: 0 8px;
        outline: none;
        cursor: pointer;
        transition: color 0.12s ease, border-color 0.12s ease, background 0.12s ease;
      }
      .amqe-tabbar-btn:hover {
        color: #e0e0e0;
        background: rgba(255, 255, 255, 0.04);
      }
      .amqe-tabbar-btn.active {
        color: #ffffff;
        border-bottom-color: #4497ea;
      }
      .amqe-tabbar-gear {
        flex: 0 0 32px;
        padding: 0;
      }

      .amqe-custom-pane {
        display: none;
        flex-direction: column;
        height: calc(100% - 31px);
        box-sizing: border-box;
        overflow: hidden;
      }
      .amqe-search-wrap {
        padding: 6px 8px 4px;
        flex: 0 0 auto;
      }
      .amqe-search-input {
        width: 100%;
        box-sizing: border-box;
        padding: 4px 8px;
        border-radius: 3px;
        border: 1px solid #3a3a3a;
        background: #1b1b1b;
        color: #e6e6e6;
        font-size: 12px;
        outline: none;
      }
      .amqe-search-input:focus {
        border-color: #4497ea;
      }

      .amqe-scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 4px 8px 8px;
      }
      .amqe-section {
        margin-bottom: 8px;
      }
      .amqe-emote-grid {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        padding-top: 4px;
      }
      .amqe-picker-img {
        width: 28px;
        height: 28px;
        object-fit: contain;
        cursor: pointer;
        border-radius: 3px;
        padding: 2px;
        transition: background 0.1s ease, transform 0.1s ease;
      }
      .amqe-picker-img:hover {
        background: rgba(255, 255, 255, 0.12);
        transform: scale(1.12);
      }
      .amqe-empty {
        text-align: center;
        color: #9a9a9a;
        font-size: 12px;
        padding: 20px 6px;
      }

      /* Settings view inside native panel */
      .amqe-settings {
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-size: 12px;
        color: #d9d9d9;
      }
      .amqe-sync-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 2px;
      }
      .amqe-muted {
        color: #9a9a9a;
        font-size: 11px;
      }
      .amqe-btn {
        border: 1px solid #3f3f3f;
        border-radius: 3px;
        background: #2f2f2f;
        color: #f0f0f0;
        font-size: 11px;
        font-weight: 600;
        padding: 3px 8px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .amqe-btn:hover {
        background: #3d3d3d;
        border-color: #4497ea;
      }
      .amqe-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .amqe-lib-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 6px;
        border-radius: 3px;
        background: #1b1b1b;
        border: 1px solid #333;
      }
      .amqe-lib-meta {
        flex: 1;
        min-width: 0;
      }
      .amqe-lib-name {
        font-weight: 600;
        font-size: 11px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .amqe-lib-ok {
        font-size: 10px;
        color: #5cb85c;
      }
      .amqe-lib-err {
        font-size: 10px;
        color: #f0ad4e;
      }
      .amqe-del-btn {
        border: none;
        background: transparent;
        color: #9a9a9a;
        font-size: 15px;
        line-height: 1;
        cursor: pointer;
        padding: 0 4px;
      }
      .amqe-del-btn:hover {
        color: #ffffff;
      }
      .amqe-add-row {
        display: flex;
        gap: 4px;
      }
      .amqe-setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin: 0;
        font-weight: 400;
        font-size: 11px;
      }

      /* Tooltip & Autocomplete */
      #amqe-tooltip {
        position: fixed;
        z-index: 99999;
        display: none;
        align-items: center;
        gap: 8px;
        padding: 6px 10px;
        border-radius: 4px;
        background: #1b1b1b;
        border: 1px solid #3a3a3a;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
        color: #f0f0f0;
        pointer-events: none;
      }
      .amqe-tooltip-img {
        width: 44px;
        height: 44px;
        object-fit: contain;
      }
      .amqe-tooltip-code {
        font-weight: 700;
        font-size: 12px;
      }
      .amqe-tooltip-meta {
        font-size: 11px;
        color: #9a9a9a;
        margin-top: 2px;
      }

      #amqe-autocomplete {
        position: fixed;
        z-index: 99990;
        display: none;
        background: #1b1b1b;
        border: 1px solid #3a3a3a;
        border-radius: 4px;
        box-shadow: 0 8px 22px rgba(0, 0, 0, 0.6);
        padding: 3px;
        color: #f0f0f0;
      }
      .amqe-ac-item {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 5px 8px;
        border-radius: 3px;
        cursor: pointer;
        font-size: 12px;
      }
      .amqe-ac-item.active,
      .amqe-ac-item:hover {
        background: #2f2f2f;
      }
      .amqe-ac-img {
        width: 22px;
        height: 22px;
        object-fit: contain;
        flex-shrink: 0;
      }
      .amqe-ac-code {
        font-weight: 600;
      }
      .amqe-ac-pack {
        margin-left: auto;
        font-size: 10px;
        color: #9a9a9a;
      }
    `);
    applyDynamicStyles();
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------
  function registerWithAmqScriptInfo() {
    if (typeof window.AMQ_addScriptData === "function") {
      window.AMQ_addScriptData({
        name: "AMQ Custom Emotes",
        author: "wixicle727",
        description:
          "7TV-style custom chat emotes & GIFs synced from public JSON libraries, with a native tab in AMQ's emoji panel.",
      });
    }
  }

  function registerTampermonkeyMenu() {
    if (typeof GM_registerMenuCommand !== "function") return;

    GM_registerMenuCommand("Set GitHub Token (Private Repo)", () => {
      const current = state.settings.githubToken || "";
      const maskedHint = current
        ? `Currently set (${current.slice(0, 4)}...${current.slice(-4)}). Leave blank to clear.`
        : "Paste your read-only GitHub token for private repo access:";
      const next = window.prompt(`AMQ Custom Emotes — GitHub Token\n${maskedHint}`, current);
      if (next === null) return; // Cancelled
      state.settings.githubToken = next.trim();
      saveSettings();
      blobUrlCache.clear();
      syncLibraries({ force: true });
      alert(
        state.settings.githubToken
          ? "GitHub token saved! Syncing emotes..."
          : "GitHub token cleared."
      );
    });

    GM_registerMenuCommand("Sync Emotes Now", () => {
      blobUrlCache.clear();
      syncLibraries({ force: true });
    });
  }

  function init() {
    injectBaseStyles();
    observeChatContainers();
    attachToNativeEmojiPanels();
    registerWithAmqScriptInfo();
    registerTampermonkeyMenu();

    document.addEventListener("input", handleChatInput, true);
    document.addEventListener("keydown", handleChatKeyDown, true);
    document.addEventListener("click", (e) => {
      if (acEl && !acEl.contains(e.target) && !isChatInput(e.target)) {
        closeAutocomplete();
      }
    });

    syncLibraries({ force: false });

    setInterval(() => {
      syncLibraries({ force: false });
    }, 5 * 60 * 1000);
  }

  function waitForAmq() {
    const loadingScreen = document.getElementById("loadingScreen");
    if (!loadingScreen || loadingScreen.classList.contains("hidden")) {
      init();
      return;
    }
    const observer = new MutationObserver(() => {
      if (loadingScreen.classList.contains("hidden")) {
        observer.disconnect();
        init();
      }
    });
    observer.observe(loadingScreen, { attributes: true, attributeFilter: ["class"] });
  }

  waitForAmq();
})();