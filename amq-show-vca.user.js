// ==UserScript==
// @name         AMQ Show All VCA
// @namespace    https://github.com/hyther1111/gm_scripts
// @version      1.0.2
// @description  Displays Vocalist (green), Composer (red), and Arranger (light blue) at once using AMQ's native artist element and popup.
// @author       Hyther
// @match        https://animemusicquiz.com/*
// @homepageURL  https://github.com/hyther1111/gm_scripts
// @supportURL   https://github.com/hyther1111/gm_scripts/issues
// @updateURL    https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-show-vca.user.js
// @downloadURL  https://raw.githubusercontent.com/hyther1111/gm_scripts/main/amq-show-vca.user.js
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    let origContainerEl = null;
    let songArtistEl = null;
    let vcaWrapperEl = null;
    let nativeTabs = { v: null, c: null, a: null };
    let slots = {};
    let placeholders = {};
    let rowHasValue = { v: false, c: false, a: false };
    let activeRole = "v";
    let pendingRaf = null;
    let lastMouse = null;

    function injectStyles() {
        if (document.getElementById("amq-vca-og-styles")) return;
        const style = document.createElement("style");
        style.id = "amq-vca-og-styles";
        style.textContent = `
            .vca-tabs-hidden {
                display: none !important;
            }
            .vca-tight-top {
                margin-top: 0 !important;
                padding-top: 0 !important;
                min-height: 0 !important;
            }
            .vca-tight-bottom {
                margin-bottom: 0 !important;
                padding-bottom: 0 !important;
                min-height: 0 !important;
            }
            #amqVcaAllWrapper {
                margin: 5px 0 4px 0;
                text-align: center;
                --vca-font-size: inherit;
                --vca-font-family: inherit;
                --vca-line-height: 1.28;
                --vca-label-font-size: 18px;
                --vca-label-font-family: inherit;
                --vca-label-line-height: 1.2;
                --vca-label-text-shadow: none;
            }
            .vca-row {
                margin: 5px 0;
            }
            .vca-row:first-child {
                margin-top: 0;
            }
            .vca-label {
                display: block;
                font-size: var(--vca-label-font-size);
                font-weight: 700 !important;
                font-family: var(--vca-label-font-family);
                line-height: var(--vca-label-line-height);
                text-shadow: var(--vca-label-text-shadow);
                margin-bottom: 1px;
                user-select: none;
            }
            .vca-slot {
                display: block;
                width: 100%;
                word-wrap: break-word;
            }
            .vca-placeholder {
                display: block;
                width: 100%;
                margin: 0;
                padding: 0;
                font-size: var(--vca-font-size);
                font-weight: 400 !important;
                font-family: var(--vca-font-family);
                line-height: var(--vca-line-height);
                word-wrap: break-word;
                cursor: pointer;
            }
            .vca-slot.vca-active .vca-placeholder {
                display: none !important;
            }
            #amqVcaAllWrapper #qpSongArtist {
                display: block !important;
                width: 100% !important;
                margin: 0 !important;
                padding: 0 !important;
                font-size: var(--vca-font-size);
                font-weight: 400 !important;
                font-family: var(--vca-font-family);
                line-height: var(--vca-line-height);
                word-wrap: break-word;
            }
            #amqVcaAllWrapper #qpSongArtist > span,
            #amqVcaAllWrapper #qpSongArtist > a,
            #amqVcaAllWrapper #qpSongArtist > p,
            #amqVcaAllWrapper #qpSongArtist > b,
            #amqVcaAllWrapper #qpSongArtist > strong,
            #amqVcaAllWrapper #qpSongArtist .clickAble {
                font-weight: 400 !important;
            }
            .vca-placeholder.vca-empty {
                color: #888 !important;
                font-weight: 400 !important;
                cursor: default;
            }

            /* Vocalist - Green */
            .vca-role-v .vca-label,
            .vca-role-v .vca-placeholder:not(.vca-empty),
            .vca-role-v #qpSongArtist,
            .vca-role-v #qpSongArtist > span,
            .vca-role-v #qpSongArtist > a,
            .vca-role-v #qpSongArtist > p,
            .vca-role-v #qpSongArtist .clickAble {
                color: #4ade80 !important;
            }

            /* Composer - Red */
            .vca-role-c .vca-label,
            .vca-role-c .vca-placeholder:not(.vca-empty),
            .vca-role-c #qpSongArtist,
            .vca-role-c #qpSongArtist > span,
            .vca-role-c #qpSongArtist > a,
            .vca-role-c #qpSongArtist > p,
            .vca-role-c #qpSongArtist .clickAble {
                color: #f87171 !important;
            }

            /* Arranger - Light Blue */
            .vca-role-a .vca-label,
            .vca-role-a .vca-placeholder:not(.vca-empty),
            .vca-role-a #qpSongArtist,
            .vca-role-a #qpSongArtist > span,
            .vca-role-a #qpSongArtist > a,
            .vca-role-a #qpSongArtist > p,
            .vca-role-a #qpSongArtist .clickAble {
                color: #7dd3fc !important;
            }
        `;
        document.head.appendChild(style);
    }

    function isElementVisible(el) {
        if (!el || !document.body.contains(el)) return false;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) {
            return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function isNativePopupOpen() {
        if (songArtistEl) {
            const descId = songArtistEl.getAttribute("aria-describedby");
            if (descId && isElementVisible(document.getElementById(descId))) return true;
        }
        for (const pop of document.querySelectorAll(".popover")) {
            if (isElementVisible(pop)) return true;
        }
        for (const el of document.querySelectorAll("body > div, #qpSongInfoContainer div")) {
            if (el === vcaWrapperEl || el.contains(vcaWrapperEl) || vcaWrapperEl?.contains(el)) continue;
            if (!isElementVisible(el)) continue;
            const pos = window.getComputedStyle(el).position;
            if ((pos === "absolute" || pos === "fixed") && /\b(Group|Members|Lineup|Aliases|Other Names|Member of)\b/i.test(el.textContent || "")) {
                return true;
            }
        }
        return false;
    }

    function findNativeTabs(scope) {
        const found = { v: null, c: null, a: null };
        if (!scope) return found;
        for (const el of scope.querySelectorAll("*")) {
            if (el === vcaWrapperEl || vcaWrapperEl?.contains(el)) continue;
            if (el === songArtistEl || songArtistEl?.contains(el)) continue;
            const text = (el.textContent || "").trim();
            if (!text || text.length > 15) continue;
            const hasSameTextChild = Array.from(el.children).some(
                (c) => (c.textContent || "").trim().toLowerCase() === text.toLowerCase()
            );
            if (hasSameTextChild) continue;
            if (/^artist$/i.test(text) && !found.v) found.v = el;
            else if (/^composer$/i.test(text) && !found.c) found.c = el;
            else if (/^arranger$/i.test(text) && !found.a) found.a = el;
        }
        return found;
    }

    function hasVisibleContentOutsideHidden(el) {
        for (const node of el.childNodes) {
            if (node.nodeType === Node.TEXT_NODE) {
                if (node.textContent.replace(/\u00a0/g, " ").trim().length > 0) return true;
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.classList.contains("vca-tabs-hidden")) continue;
                if (node.tagName === "BR") continue;
                if (hasVisibleContentOutsideHidden(node)) return true;
            }
        }
        return false;
    }

    function isElementVisiblyEmpty(el) {
        if (!el || el.classList.contains("vca-tabs-hidden")) return true;
        if (el.tagName === "BR") return true;
        if (!hasVisibleContentOutsideHidden(el)) return true;
        if ((el.innerText || "").replace(/\u00a0/g, " ").trim().length > 0) return false;
        const media = el.querySelectorAll("img, svg, canvas, video, input, button");
        for (const m of media) {
            if (isElementVisible(m)) return false;
        }
        return true;
    }

    function findLowestCommonAncestor(a, b) {
        const ancestors = new Set();
        let cur = a;
        while (cur) {
            ancestors.add(cur);
            cur = cur.parentElement;
        }
        cur = b;
        while (cur) {
            if (ancestors.has(cur)) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    function getChildUnderAncestor(node, ancestor) {
        let cur = node;
        while (cur && cur.parentElement !== ancestor) {
            cur = cur.parentElement;
        }
        return cur;
    }

    function tightenGapBeforeVCA() {
        const songNameEl = document.getElementById("qpSongName");
        if (!songNameEl || !vcaWrapperEl) return;
        if (!isElementVisible(songNameEl) || !isElementVisible(vcaWrapperEl)) return;

        const lca = findLowestCommonAncestor(songNameEl, vcaWrapperEl);
        if (!lca) return;

        // Strip bottom spacing on #qpSongName and its wrappers up to LCA, and hide empty trailing siblings
        let cur = songNameEl;
        while (cur && cur !== lca) {
            cur.classList.add("vca-tight-bottom");
            if (cur.parentElement && cur.parentElement !== lca) {
                let sib = cur.nextElementSibling;
                while (sib) {
                    if (isElementVisiblyEmpty(sib)) sib.classList.add("vca-tabs-hidden");
                    else break;
                    sib = sib.nextElementSibling;
                }
            }
            cur = cur.parentElement;
        }

        // Strip top spacing on #amqVcaAllWrapper's wrappers up to LCA, and hide empty leading siblings
        cur = vcaWrapperEl;
        while (cur && cur !== lca) {
            if (cur !== vcaWrapperEl) {
                cur.classList.add("vca-tight-top");
            }
            if (cur.parentElement && cur.parentElement !== lca) {
                let sib = cur.previousElementSibling;
                while (sib) {
                    if (isElementVisiblyEmpty(sib)) sib.classList.add("vca-tabs-hidden");
                    else break;
                    sib = sib.previousElementSibling;
                }
            }
            cur = cur.parentElement;
        }

        // Collapse any empty elements sitting directly between Song Name's branch and VCA's branch in LCA
        const nameBranch = getChildUnderAncestor(songNameEl, lca);
        const vcaBranch = getChildUnderAncestor(vcaWrapperEl, lca);
        if (nameBranch && vcaBranch && nameBranch !== vcaBranch) {
            let between = nameBranch.nextElementSibling;
            while (between && between !== vcaBranch) {
                if (isElementVisiblyEmpty(between)) {
                    between.classList.add("vca-tabs-hidden");
                }
                between = between.nextElementSibling;
            }
        }
    }

    function findNativeSectionHeader() {
        const songNameEl = document.getElementById("qpSongName");
        let header = null;

        if (songNameEl && songNameEl.previousElementSibling) {
            const prev = songNameEl.previousElementSibling;
            if (/^song name$/i.test((prev.textContent || "").trim())) header = prev;
        }

        if (!header) {
            const container = document.getElementById("qpSongInfoContainer");
            if (container) {
                for (const el of container.querySelectorAll("h1, h2, h3, h4, h5, h6, p, div, span, b, strong")) {
                    if (el === vcaWrapperEl || vcaWrapperEl?.contains(el)) continue;
                    const text = (el.textContent || "").trim();
                    if (!/^(song name|type)$/i.test(text)) continue;
                    const hasSameTextChild = Array.from(el.children).some(
                        (c) => (c.textContent || "").trim().toLowerCase() === text.toLowerCase()
                    );
                    if (!hasSameTextChild) {
                        header = el;
                        break;
                    }
                }
            }
        }

        while (
            header &&
            header.children.length === 1 &&
            (header.children[0].textContent || "").trim().toLowerCase() === (header.textContent || "").trim().toLowerCase()
        ) {
            header = header.children[0];
        }
        return header;
    }

    function locateNativeElements() {
        const songInfoContainer = document.getElementById("qpSongInfoContainer");
        songArtistEl = document.getElementById("qpSongArtist");
        const songNameEl = document.getElementById("qpSongName");
        if (!songInfoContainer || !songArtistEl) return false;

        const parent = songArtistEl.parentElement;
        if (parent && parent !== songInfoContainer && (!songNameEl || !parent.contains(songNameEl))) {
            origContainerEl = parent;
            origContainerEl.classList.add("vca-tight-top");
        } else {
            origContainerEl = songInfoContainer;
        }

        nativeTabs = findNativeTabs(origContainerEl);
        if (!nativeTabs.v && !nativeTabs.c && !nativeTabs.a) {
            nativeTabs = findNativeTabs(songInfoContainer);
        }

        const tabEls = [nativeTabs.v, nativeTabs.c, nativeTabs.a].filter(Boolean);
        tabEls.forEach((t) => t.classList.add("vca-tabs-hidden"));

        tabEls.forEach((t) => {
            let p = t.parentElement;
            while (
                p &&
                p !== origContainerEl &&
                p !== songInfoContainer &&
                !p.contains(songArtistEl) &&
                (!songNameEl || !p.contains(songNameEl)) &&
                (!vcaWrapperEl || !p.contains(vcaWrapperEl))
            ) {
                if (!hasVisibleContentOutsideHidden(p)) {
                    p.classList.add("vca-tabs-hidden");
                    p = p.parentElement;
                } else {
                    break;
                }
            }
        });

        return true;
    }

    function syncTypographyFromNative() {
        if (!vcaWrapperEl) return;

        if (songArtistEl) {
            const sample = songArtistEl.querySelector(".clickAble, a, span") || songArtistEl;
            const st = window.getComputedStyle(sample);
            if (st.fontSize) vcaWrapperEl.style.setProperty("--vca-font-size", st.fontSize);
            if (st.fontFamily) vcaWrapperEl.style.setProperty("--vca-font-family", st.fontFamily);
            if (st.lineHeight && st.lineHeight !== "normal") {
                vcaWrapperEl.style.setProperty("--vca-line-height", st.lineHeight);
            }
        }

        const headerEl = findNativeSectionHeader();
        if (headerEl) {
            const hst = window.getComputedStyle(headerEl);
            if (hst.fontSize) vcaWrapperEl.style.setProperty("--vca-label-font-size", hst.fontSize);
            if (hst.fontFamily) vcaWrapperEl.style.setProperty("--vca-label-font-family", hst.fontFamily);
            if (hst.lineHeight && hst.lineHeight !== "normal") {
                vcaWrapperEl.style.setProperty("--vca-label-line-height", hst.lineHeight);
            }
            if (hst.textShadow) vcaWrapperEl.style.setProperty("--vca-label-text-shadow", hst.textShadow);
        }
    }

    function setActiveSlot(role) {
        ["v", "c", "a"].forEach((r) => {
            if (slots[r]) slots[r].classList.toggle("vca-active", r === role);
        });
        if (songArtistEl && slots[role] && !slots[role].contains(songArtistEl)) {
            slots[role].appendChild(songArtistEl);
        }
        activeRole = role;
    }

    function getSafeCoords(mouseEvent) {
        const rect = songArtistEl.getBoundingClientRect();
        const fallbackClientX = rect.left + rect.width / 2;
        const fallbackClientY = rect.top + rect.height / 2;

        const src = mouseEvent || lastMouse;
        const hasValidPoint = src && (src.clientX > 0 || src.clientY > 0);
        const clientX = hasValidPoint ? src.clientX : fallbackClientX;
        const clientY = hasValidPoint ? src.clientY : fallbackClientY;

        return {
            clientX,
            clientY,
            pageX: hasValidPoint && src.pageX > 0 ? src.pageX : clientX + window.scrollX,
            pageY: hasValidPoint && src.pageY > 0 ? src.pageY : clientY + window.scrollY
        };
    }

    function hasJqHoverHandler(el) {
        if (!el || typeof window.$ !== "function" || typeof window.$._data !== "function") {
            return false;
        }
        const ev = window.$._data(el, "events");
        return Boolean(ev && (ev.mouseover || ev.mouseenter));
    }

    function dispatchHover(type, mouseEvent) {
        if (!songArtistEl) return;
        const coords = getSafeCoords(mouseEvent);
        const childTarget = songArtistEl.querySelector(".clickAble, a, span");

        if (typeof window.$ === "function") {
            const target = hasJqHoverHandler(songArtistEl)
                ? songArtistEl
                : hasJqHoverHandler(childTarget)
                ? childTarget
                : songArtistEl;

            const jqEvt = window.$.Event(type, {
                clientX: coords.clientX,
                clientY: coords.clientY,
                pageX: coords.pageX,
                pageY: coords.pageY
            });
            window.$(target).trigger(jqEvt);
            return;
        }

        songArtistEl.dispatchEvent(
            new MouseEvent(type, {
                bubbles: false,
                clientX: coords.clientX,
                clientY: coords.clientY
            })
        );
    }

    function activateRole(role, triggerHover, mouseEvent) {
        if (!songArtistEl || !slots[role] || !rowHasValue[role]) return;
        if (activeRole === role && slots[role].contains(songArtistEl)) return;

        if (pendingRaf) {
            cancelAnimationFrame(pendingRaf);
            pendingRaf = null;
        }

        dispatchHover("mouseleave", mouseEvent);

        if (nativeTabs[role]) {
            nativeTabs[role].click();
        }

        setActiveSlot(role);
        void songArtistEl.offsetHeight;

        if (triggerHover) {
            pendingRaf = requestAnimationFrame(() => {
                pendingRaf = null;
                if (activeRole !== role || !slots[role].contains(songArtistEl)) return;
                if (!slots[role].matches(":hover")) return;
                dispatchHover("mouseenter", lastMouse || mouseEvent);
            });
        }
    }

    function buildUI() {
        if (vcaWrapperEl && document.body.contains(vcaWrapperEl)) return true;
        if (!locateNativeElements()) return false;

        vcaWrapperEl = document.createElement("div");
        vcaWrapperEl.id = "amqVcaAllWrapper";

        vcaWrapperEl.addEventListener("mousemove", (e) => {
            lastMouse = {
                clientX: e.clientX,
                clientY: e.clientY,
                pageX: e.pageX,
                pageY: e.pageY
            };
        });

        const roles = [
            { key: "v", label: "Vocalist", cls: "vca-role-v" },
            { key: "c", label: "Composer", cls: "vca-role-c" },
            { key: "a", label: "Arranger", cls: "vca-role-a" }
        ];

        slots = {};
        placeholders = {};

        roles.forEach(({ key, label, cls }) => {
            const row = document.createElement("div");
            row.className = `vca-row ${cls}`;

            const lbl = document.createElement("span");
            lbl.className = "vca-label";
            lbl.textContent = label;

            const slot = document.createElement("div");
            slot.className = "vca-slot";

            const ph = document.createElement("div");
            ph.className = "vca-placeholder vca-empty";
            ph.textContent = "—";

            slot.appendChild(ph);
            row.appendChild(lbl);
            row.appendChild(slot);
            vcaWrapperEl.appendChild(row);

            slots[key] = slot;
            placeholders[key] = ph;

            const tryHoverActivate = (e) => {
                if (!rowHasValue[key] || activeRole === key) return;
                if (isNativePopupOpen()) return;
                lastMouse = {
                    clientX: e.clientX,
                    clientY: e.clientY,
                    pageX: e.pageX,
                    pageY: e.pageY
                };
                activateRole(key, true, lastMouse);
            };

            slot.addEventListener("mouseenter", tryHoverActivate);
            slot.addEventListener("mousemove", tryHoverActivate);

            ph.addEventListener("click", (e) => {
                if (!rowHasValue[key]) return;
                e.stopPropagation();
                lastMouse = {
                    clientX: e.clientX,
                    clientY: e.clientY,
                    pageX: e.pageX,
                    pageY: e.pageY
                };
                activateRole(key, false, lastMouse);
                const target = songArtistEl.querySelector(".clickAble, a, span") || songArtistEl;
                target.click();
            });
        });

        songArtistEl.insertAdjacentElement("beforebegin", vcaWrapperEl);
        setActiveSlot("v");
        syncTypographyFromNative();
        tightenGapBeforeVCA();
        return true;
    }

    function extractCreditText(infoObj, fallbackStr) {
        if (Array.isArray(infoObj) && infoObj.length > 0) {
            const names = infoObj
                .map((x) => (typeof x === "string" ? x : x?.name))
                .map((s) => (typeof s === "string" ? s.trim() : ""))
                .filter(Boolean);
            if (names.length > 0) return names.join(", ");
        }
        if (infoObj && typeof infoObj === "object") {
            const name = infoObj.name || infoObj.artist || infoObj.groupName;
            if (typeof name === "string" && name.trim()) return name.trim();
        }
        if (typeof infoObj === "string" && infoObj.trim()) return infoObj.trim();
        if (typeof fallbackStr === "string" && fallbackStr.trim()) return fallbackStr.trim();
        return "";
    }

    function setRowPlaceholder(role, text) {
        const ph = placeholders[role];
        if (!ph) return;
        rowHasValue[role] = Boolean(text);
        ph.textContent = text || "—";
        ph.classList.toggle("vca-empty", !text);
    }

    function renderVCA(songInfo) {
        if (!buildUI()) return;
        if (!songInfo) {
            clearVCA();
            return;
        }

        setTimeout(() => {
            const vText = extractCreditText(songInfo.artistInfo ?? songInfo.artists, songInfo.songArtist);
            const cText = extractCreditText(songInfo.composerInfo ?? songInfo.composers, songInfo.songComposer ?? songInfo.composer);
            const aText = extractCreditText(songInfo.arrangerInfo ?? songInfo.arrangers, songInfo.songArranger ?? songInfo.arranger);

            setRowPlaceholder("v", vText);
            setRowPlaceholder("c", cText);
            setRowPlaceholder("a", aText);

            const initialRole = rowHasValue.v ? "v" : rowHasValue.c ? "c" : rowHasValue.a ? "a" : "v";
            if (nativeTabs[initialRole]) nativeTabs[initialRole].click();

            setActiveSlot(initialRole);
            syncTypographyFromNative();
            tightenGapBeforeVCA();
        }, 0);
    }

    function clearVCA() {
        if (pendingRaf) {
            cancelAnimationFrame(pendingRaf);
            pendingRaf = null;
        }
        if (!vcaWrapperEl) return;
        ["v", "c", "a"].forEach((r) => setRowPlaceholder(r, ""));
        setActiveSlot("v");
    }

    function setupListeners() {
        injectStyles();
        buildUI();

        new Listener("answer results", (payload) => {
            if (payload && payload.songInfo) renderVCA(payload.songInfo);
        }).bindListener();

        new Listener("play next song", () => {
            clearVCA();
        }).bindListener();

        new Listener("quiz ready", () => {
            buildUI();
            clearVCA();
        }).bindListener();

        new Listener("Rejoin Game", (payload) => {
            const info = payload?.quizState?.songInfo || payload?.songInfo;
            if (info) renderVCA(info);
            else clearVCA();
        }).bindListener();

        new Listener("Spectate Game", (payload) => {
            const info = payload?.quizState?.songInfo || payload?.songInfo;
            if (info) renderVCA(info);
            else clearVCA();
        }).bindListener();
    }

    const initInterval = setInterval(() => {
        if (
            document.getElementById("qpSongInfoContainer") &&
            typeof Listener !== "undefined" &&
            typeof quiz !== "undefined"
        ) {
            clearInterval(initInterval);
            setupListeners();
        }
    }, 500);
})();
