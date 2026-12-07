// ==UserScript==
// @name         AMQ EMQ-Style Continuous Spaceless Autocomplete
// @namespace    amq-emq-spaceless
// @version      1.0.0
// @description  Allow typing without spaces in AMQ using continuous characters only (no non-continuous fuzzy jumps), with EMQ-style blue highlighting
// @match        https://animemusicquiz.com/*
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @downloadURL  https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-spaceless-autocomplete.user.js
// @updateURL    https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-spaceless-autocomplete.user.js
// ==/UserScript==

(function () {
  "use strict";

  const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;

  // true  = ignore spaces + punctuation (e.g. "rezero" -> "Re:Zero", "noway" -> "no wa Y")
  // false = ignore spaces only (e.g. "noway" -> "no wa Y", "dkn" -> "d Kn")
  const CFG_IGNORE_PUNCT = "amq_emq_ignore_punct";
  let ignorePunctuation = GM_getValue(CFG_IGNORE_PUNCT, true);

  const listCache = new WeakMap();
  const patchedProtos = new WeakSet();

  // EMQ-style blue highlight for matched continuous span
  const styleEl = document.createElement("style");
  styleEl.textContent = `
    .awesomplete > ul > li mark.amq-emq-hl,
    ul[id^="awesomplete_list"] > li mark.amq-emq-hl {
      background: transparent !important;
      color: #4da6ff !important;
      font-weight: 700;
      padding: 0;
    }
  `;
  (document.head || document.documentElement).appendChild(styleEl);

  GM_registerMenuCommand(
    `Ignore Punctuation: ${ignorePunctuation ? "ON" : "OFF"} (click to toggle)`,
    () => {
      ignorePunctuation = !ignorePunctuation;
      GM_setValue(CFG_IGNORE_PUNCT, ignorePunctuation);
      alert(`Ignore Punctuation is now ${ignorePunctuation ? "ON" : "OFF"}.`);
    }
  );

  function escapeHtml(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function normalizeChar(ch) {
    // Strip diacritics (ō -> o, é -> e, ü -> u) and lowercase
    const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    if (base === "×") return "x";
    return base;
  }

  function buildNormalized(str, stripPunct) {
    let norm = "";
    const map = []; // map[normIndex] = original index in str

    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (/\s/.test(ch)) continue;
      if (stripPunct && !/[\p{L}\p{N}]/u.test(ch)) continue;

      const n = normalizeChar(ch);
      for (let k = 0; k < n.length; k++) {
        const c = n[k];
        if (/\s/.test(c)) continue;
        if (stripPunct && !/[\p{L}\p{N}]/u.test(c)) continue;
        norm += c;
        map.push(i);
      }
    }
    return { norm, map };
  }

  function makeSuggestion(label, value) {
    return {
      label: String(label),
      value: String(value),
      toString() {
        return this.label;
      },
    };
  }

  function getCachedEntries(rawList, dataFn, stripPunct) {
    const len = rawList.length;
    const first = rawList[0];
    const last = rawList[len - 1];
    const cached = listCache.get(rawList);

    if (
      cached &&
      cached.len === len &&
      cached.first === first &&
      cached.last === last &&
      cached.stripPunct === stripPunct
    ) {
      return cached.entries;
    }

    const entries = new Array(len);
    for (let i = 0; i < len; i++) {
      let item = rawList[i];
      if (typeof dataFn === "function") {
        try {
          item = dataFn(item, "");
        } catch (_) {}
      }

      let label, value;
      if (Array.isArray(item)) {
        label = String(item[0] ?? "");
        value = String(item[1] ?? item[0] ?? "");
      } else if (item && typeof item === "object" && ("label" in item || "value" in item)) {
        label = String(item.label ?? item.value ?? "");
        value = String(item.value ?? item.label ?? "");
      } else {
        label = String(item ?? "");
        value = label;
      }

      const { norm, map } = buildNormalized(label, stripPunct);
      entries[i] = {
        label,
        value,
        lower: label.toLowerCase(),
        norm,
        map,
      };
    }

    listCache.set(rawList, { len, first, last, stripPunct, entries });
    return entries;
  }

  function isWordBoundary(str, origIdx) {
    if (origIdx <= 0) return true;
    return !/[\p{L}\p{N}]/u.test(str[origIdx - 1]);
  }

  function buildHighlightedLi(label, origStart, origEnd, listCount, idx) {
    const li = document.createElement("li");
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", "false");
    if (listCount != null) {
      li.id = `awesomplete_list_${listCount}_item_${idx}`;
    }

    if (origStart >= 0 && origEnd >= origStart) {
      const before = escapeHtml(label.slice(0, origStart));
      const hit = escapeHtml(label.slice(origStart, origEnd + 1));
      const after = escapeHtml(label.slice(origEnd + 1));
      li.innerHTML = `${before}<mark class="amq-emq-hl">${hit}</mark>${after}`;
    } else {
      li.textContent = label;
    }
    return li;
  }

  function createEmqEvaluate(origEvaluate) {
    return function emqEvaluate() {
      const rawList = Array.isArray(this._list)
        ? this._list
        : Array.isArray(this.list)
          ? this.list
          : null;

      if (!rawList || rawList.length === 0 || !this.input || !this.ul) {
        return origEvaluate.apply(this, arguments);
      }

      const rawInput = String(this.input.value || "");
      const minChars = typeof this.minChars === "number" ? this.minChars : 1;
      const maxItems = typeof this.maxItems === "number" && this.maxItems > 0 ? this.maxItems : 25;

      if (rawInput.trim().length < minChars) {
        this.close({ reason: "minchars" });
        if (this.status) this.status.textContent = "No results found";
        return;
      }

      const { norm: normQuery } = buildNormalized(rawInput, ignorePunctuation);
      const entries = getCachedEntries(rawList, this.data, ignorePunctuation);
      const matches = [];

      if (normQuery.length > 0) {
        const qLen = normQuery.length;
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          const pos = e.norm.indexOf(normQuery);
          if (pos === -1) continue;

          const origStart = e.map[pos];
          const origEnd = e.map[pos + qLen - 1];

          // Rank: 0 = exact, 1 = starts at 0, 2 = word boundary, 3 = mid-word
          let rank = 3;
          if (e.norm === normQuery) rank = 0;
          else if (pos === 0) rank = 1;
          else if (isWordBoundary(e.label, origStart)) rank = 2;

          matches.push({ entry: e, rank, pos, origStart, origEnd });
        }
      } else {
        // Fallback if user typed only punctuation (e.g. "!!!")
        const qLow = rawInput.toLowerCase();
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          const pos = e.lower.indexOf(qLow);
          if (pos === -1) continue;
          matches.push({
            entry: e,
            rank: pos === 0 ? 1 : 2,
            pos,
            origStart: pos,
            origEnd: pos + qLow.length - 1,
          });
        }
      }

      matches.sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.entry.label.length !== b.entry.label.length) {
          return a.entry.label.length - b.entry.label.length;
        }
        return a.entry.label.localeCompare(b.entry.label);
      });

      const top = matches.slice(0, maxItems);

      this.index = -1;
      this.ul.innerHTML = "";
      this.suggestions = top.map((m) => makeSuggestion(m.entry.label, m.entry.value));

      for (let i = 0; i < top.length; i++) {
        const m = top[i];
        this.ul.appendChild(
          buildHighlightedLi(m.entry.label, m.origStart, m.origEnd, this.count, i)
        );
      }

      if (this.ul.children.length === 0) {
        if (this.status) this.status.textContent = "No results found";
        this.close({ reason: "nomatches" });
      } else {
        this.open();
        if (this.status) this.status.textContent = `${this.ul.children.length} results found`;
      }
    };
  }

  function resolveGlobal(name) {
    if (pageWin[name]) return pageWin[name];
    try {
      return pageWin.eval(`typeof ${name} !== "undefined" ? ${name} : null`);
    } catch (_) {
      return null;
    }
  }

  function patchClass(name) {
    const cls = resolveGlobal(name);
    if (!cls || !cls.prototype || typeof cls.prototype.evaluate !== "function") return false;
    if (patchedProtos.has(cls.prototype)) return true;

    const origEval = cls.prototype.evaluate;
    cls.prototype.evaluate = createEmqEvaluate(origEval);
    patchedProtos.add(cls.prototype);
    console.log(`[AMQ EMQ-Spaceless] Patched ${name}.prototype.evaluate`);
    return true;
  }

  function tryPatchAll() {
    const a = patchClass("Awesomplete");
    const b = patchClass("AmqAwesomeplete");
    return a || b;
  }

  // Patch immediately and keep checking briefly in case scripts finish loading asynchronously
  tryPatchAll();
  const timer = setInterval(() => {
    const hasAws = Boolean(resolveGlobal("Awesomplete"));
    const hasAmq = Boolean(resolveGlobal("AmqAwesomeplete"));
    tryPatchAll();
    if (hasAws && hasAmq) clearInterval(timer);
  }, 500);
  setTimeout(() => clearInterval(timer), 30000);
})();
