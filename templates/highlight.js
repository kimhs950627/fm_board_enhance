/* fm_board_enhance — 형광펜 · 밑줄
 *
 * 빌드된 HTML(base/*.html, html/<id>.html, index.html) 어디서든 같은 기능이 뜬다.
 *   · 글자를 끌어 선택하면 고른 도구(형광펜·밑줄·물결 밑줄)로 칠해진다.
 *   · 칠한 곳을 누르면 골라지고, 그 상태에서 다른 범위를 끌면 그 범위로 다시 칠해진다.
 *   · 지우개로 누르거나, 고른 뒤 Delete 로 지운다.
 *
 * 남기는 곳 세 군데 — 어느 기기에서 봐도 같게 보인다.
 *   1) localStorage: 이 브라우저에 즉시.
 *   2) GitHub 저장소 highlights/<페이지>.json: 토큰이 있으면 자동 커밋 → 다른 기기·다른 브라우저가 읽는다.
 *      (읽기는 토큰 없이 raw.githubusercontent.com 에서 공개 저장소라 가능)
 *   3) 'HTML로 저장': 지금 상태를 파일 안에 구워 내려받는다(어디서 열어도 그대로).
 * 위치는 본문 글자 오프셋으로 기억하고, 글자가 바뀌었으면 인용문으로 다시 찾는다.
 */
(function () {
  "use strict";

  var CFG = window.FMHL_CFG || {};
  var COLORS = ["#f7e07a", "#b8e6b4", "#f6c2d4", "#bcd8f5"];
  // 종류별 기본색 — 형광펜 위에 밑줄을 그어도 보이도록 밑줄은 진한 잉크색을 쓴다
  var DEFAULT_COLOR = { hl: "#f7e07a", u: "#745928", w: "#745928", erase: "#f7e07a" };
  var userColor = {};   // 사용자가 고른 색(종류별)
  var TYPES = { hl: "형광펜", u: "밑줄", w: "물결 밑줄" };
  var TAGS = { hl: "mark", u: "span", w: "span" };
  var pagePath = CFG.page || decodeURIComponent(location.pathname.replace(/^\/+/, "")).replace(/\.html?$/i, "");
  var LOCAL_KEY = "fmhl:v1:" + pagePath;
  var TOKEN_KEY = "fm_gh_token";
  // 파일 이름은 페이지 경로 그대로(한글도 그대로) — 빌드가 같은 경로로 읽는다
  var remotePath = "highlights/" + pagePath + ".json";

  var container =
    document.querySelector("article.note") || document.querySelector("main.sheet") || document.body;
  var items = [];
  var mode = "view"; // view(아무 도구 없음) | hl | u | w | erase
  var color = COLORS[0];

  function colorFor(type) {
    var t = TYPES[type] ? type : "hl";
    return userColor[t] || DEFAULT_COLOR[t] || COLORS[0];
  }
  var selectedId = null;
  var bar = null;
  var countEl = null;
  var statusEl = null;
  var memoryOnly = false;
  var remoteSha = null;
  var syncing = false;
  var dirty = false; // 동기화 중에 새로 칠한 것이 있으면 끝난 뒤 한 번 더 올린다
  var syncTimer = null;

  // ---------- 저장 ----------
  function normalize(item) {
    if (!item || typeof item.s !== "number" || typeof item.e !== "number" || item.e <= item.s) return null;
    var type = TYPES[item.t] ? item.t : "hl";
    return {
      id: String(item.id || "h" + item.s + "-" + item.e),
      s: item.s,
      e: item.e,
      t: type,
      c: /^#[0-9a-f]{6}$/i.test(item.c || "") ? item.c : COLORS[0],
      q: typeof item.q === "string" ? item.q : "",
      ts: typeof item.ts === "number" && item.ts > 0 ? item.ts : 1,
      d: item.d ? 1 : 0,
    };
  }

  function mergeItems(a, b) {
    var map = new Map();
    a.concat(b).forEach(function (raw) {
      var item = normalize(raw);
      if (!item) return;
      var old = map.get(item.id);
      if (!old || item.ts > old.ts) map.set(item.id, item);
    });
    // 오래된 지움 표시는 버린다(파일이 무한정 커지지 않게)
    var floor = Date.now() - 60 * 24 * 60 * 60 * 1000;
    return [...map.values()].filter(function (item) {
      return !item.d || item.ts > floor;
    });
  }

  function fromRaw(raw) {
    if (!raw) return [];
    try {
      var data = JSON.parse(raw);
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.items)) return data.items;
    } catch (error) {}
    return [];
  }

  function localItems() {
    try {
      return fromRaw(localStorage.getItem(LOCAL_KEY));
    } catch (error) {
      memoryOnly = true;
      return [];
    }
  }

  function storeLocal() {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(items));
    } catch (error) {
      memoryOnly = true;
    }
    updateCount();
  }

  function liveItems() {
    return items.filter(function (item) {
      return !item.d;
    });
  }

  function updateCount() {
    if (!countEl) return;
    countEl.textContent = liveItems().length ? liveItems().length + "곳" : "없음";
  }

  function setStatus(text, tone) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.tone = tone || "";
  }

  // ---------- GitHub 동기화 ----------
  function token() {
    if (CFG.token) return CFG.token;
    try {
      return localStorage.getItem(TOKEN_KEY) || "";
    } catch (error) {
      return "";
    }
  }

  function rawUrl() {
    if (!CFG.owner || !CFG.repo) return "";
    var url =
      "https://raw.githubusercontent.com/" + CFG.owner + "/" + CFG.repo + "/" + (CFG.branch || "main") + "/" + remotePath;
    var encoded = url.split("/").map(function (part, i) { return i < 5 ? part : encodeURIComponent(decodeURIComponent(part)); }).join("/");
    return encoded + "?t=" + Date.now();
  }

  function apiUrl() {
    var path = remotePath.split("/").map(encodeURIComponent).join("/");
    return "https://api.github.com/repos/" + CFG.owner + "/" + CFG.repo + "/contents/" + path;
  }

  function authHeaders() {
    var headers = { Accept: "application/vnd.github+json" };
    if (token()) headers.Authorization = "Bearer " + token();
    return headers;
  }

  function fromBase64(text) {
    try {
      var binary = atob(String(text || "").replace(/\s/g, ""));
      return new TextDecoder().decode(Uint8Array.from(binary, function (c) { return c.charCodeAt(0); }));
    } catch (error) {
      return "";
    }
  }

  function toBase64(text) {
    var bytes = new TextEncoder().encode(text);
    var binary = "";
    bytes.forEach(function (b) {
      binary += String.fromCharCode(b);
    });
    return btoa(binary);
  }

  async function loadRemote() {
    if (!CFG.owner || !CFG.repo) return [];
    try {
      var response = await fetch(rawUrl(), { cache: "no-store" });
      if (!response.ok) return [];
      return fromRaw(await response.text());
    } catch (error) {
      return [];
    }
  }

  async function pushRemote() {
    if (!CFG.owner || !CFG.repo) return;
    if (!token()) {
      setStatus("동기화 안 됨", "off");
      return;
    }
    if (syncing) {
      dirty = true; // 지금 도는 동기화가 끝나면 다시 올린다
      return;
    }
    syncing = true;
    dirty = false;
    setStatus("동기화 중…", "");
    try {
      var headers = authHeaders();

      // GitHub Contents API 는 GET 응답을 60초 캐시한다. sha 를 그 캐시에서 다시 읽으면
      // 409 가 계속 나므로 no-store + 타임스탬프로 매번 새로 받는다.
      var fetchCurrent = async function () {
        var response = await fetch(
          apiUrl() + "?ref=" + encodeURIComponent(CFG.branch || "main") + "&t=" + Date.now(),
          { headers: headers, cache: "no-store" },
        );
        return response;
      };

      var putOnce = async function (baseSha) {
        var body = JSON.stringify({ page: pagePath, updated: new Date().toISOString(), items: items }, null, 1);
        return fetch(apiUrl(), {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: "highlight: " + pagePath,
            content: toBase64(body),
            branch: CFG.branch || "main",
            ...(baseSha ? { sha: baseSha } : {}),
          }),
        });
      };

      var put = null;
      var sha = remoteSha;
      // 커밋 충돌(409)은 최대 3번까지 다시 받아 합치고 재시도한다
      for (var attempt = 0; attempt < 3; attempt += 1) {
        var current = await fetchCurrent();
        if (current.ok) {
          var data = await current.json();
          sha = data.sha || sha;
          items = mergeItems(fromRaw(fromBase64(data.content)), items);
          storeLocal();
          render();
        } else if (current.status === 401 || current.status === 403) {
          setStatus("토큰을 확인하세요", "off");
          syncing = false;
          return;
        }
        put = await putOnce(sha);
        if (put.status !== 409) break;
        if (attempt < 2) await new Promise(function (r) { setTimeout(r, 400 * (attempt + 1)); });
      }

      if (!put || !put.ok) {
        var detail = put ? await put.json().catch(function () { return {}; }) : {};
        setStatus(put && (put.status === 401 || put.status === 403) ? "토큰 권한 필요" : (put ? put.status : "?") + " " + (detail.message || "저장 실패"), "off");
      } else {
        var saved = await put.json().catch(function () { return {}; });
        remoteSha = saved.content && saved.content.sha ? saved.content.sha : remoteSha;
        setStatus("저장됨", "on");
      }
    } catch (error) {
      setStatus("동기화 실패", "off");
    }
    syncing = false;
    // 동기화 중에 더 칠했으면 그대로 다시 올린다
    if (dirty) {
      dirty = false;
      pushRemote();
    }
  }

  function queueSync() {
    if (syncTimer) clearTimeout(syncTimer);
    if (!token()) {
      setStatus("이 기기만", "off");
      return;
    }
    setStatus("저장 대기…", "");
    syncTimer = setTimeout(function () {
      syncTimer = null;
      pushRemote();
    }, 1200);
  }

  function askToken() {
    var value = window.prompt(
      "다른 기기와 형광펜을 함께 쓰려면 GitHub 토큰이 필요하다.\n" +
        "(fine-grained token · 권한: Contents = Read and write · 이 저장소만)\n" +
        "이 브라우저에만 저장되고, 저장소 highlights/ 폴더에 커밋된다.",
    );
    if (!value) return false;
    try {
      localStorage.setItem(TOKEN_KEY, value.trim());
    } catch (error) {
      return false;
    }
    pushRemote();
    return true;
  }

  async function syncNow() {
    if (!token()) {
      askToken();
      return;
    }
    setStatus("불러오는 중…", "");
    var remote = await loadRemote();
    items = mergeItems(items, remote);
    storeLocal();
    render();
    setStatus("불러옴", "on");
    pushRemote();
  }

  // ---------- 글자 오프셋 ----------
  function skipNode(node) {
    var parent = node.parentElement;
    if (!parent) return true;
    return !!parent.closest("script,style,noscript,.fmhl-bar");
  }

  function textNodes() {
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        return skipNode(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    var list = [];
    var node;
    while ((node = walker.nextNode())) list.push(node);
    return list;
  }

  function textOf() {
    return textNodes()
      .map(function (node) {
        return node.nodeValue;
      })
      .join("");
  }

  function offsetOf(node, offset) {
    try {
      if (!container.contains(node) && node !== container) return null;
      var range = document.createRange();
      range.selectNodeContents(container);
      range.setEnd(node, offset);
      return range.toString().length;
    } catch (error) {
      return null;
    }
  }

  function unwrap(el) {
    var parent = el.parentNode;
    if (!parent) return;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
  }

  function clearMarks() {
    container.querySelectorAll("[data-hl]").forEach(unwrap);
    container.normalize();
  }

  function wrapRange(start, end, item) {
    var nodes = textNodes();
    var segments = [];
    var pos = 0;
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var len = node.nodeValue.length;
      var from = Math.max(start, pos);
      var to = Math.min(end, pos + len);
      if (from < to) segments.push([node, from - pos, to - pos]);
      pos += len;
      if (pos >= end) break;
    }
    for (var j = segments.length - 1; j >= 0; j -= 1) {
      var pair = segments[j];
      var target = pair[0];
      var localStart = pair[1];
      var localEnd = pair[2];
      if (localEnd < target.nodeValue.length) target.splitText(localEnd);
      if (localStart > 0) target = target.splitText(localStart);
      var el = document.createElement(TAGS[item.t] || "mark");
      el.className = item.t === "hl" ? "fm-hl" : item.t === "u" ? "fm-u" : "fm-u fm-u-wavy";
      el.dataset.hl = item.id;
      el.style.setProperty("--hl", item.c);
      el.title = TYPES[item.t] + " · 누르면 선택 · Delete 로 지우기";
      target.parentNode.insertBefore(el, target);
      el.appendChild(target);
    }
  }

  function findQuote(text, item) {
    var needle = item.q;
    if (!needle) return null;
    var index = text.indexOf(needle);
    var best = -1;
    while (index >= 0) {
      if (best < 0 || Math.abs(index - item.s) < Math.abs(best - item.s)) best = index;
      index = text.indexOf(needle, index + 1);
    }
    return best >= 0 ? best : null;
  }

  function render() {
    clearMarks();
    var text = textOf();
    var list = liveItems().sort(function (a, b) {
      return a.s - b.s;
    });

    // 글자가 바뀐 페이지는 저장된 오프셋이 어긋난다 — 인용문으로 위치를 다시 찾는다.
    // 못 찾았다고 지우지 않는다(다른 빌드를 보고 있을 뿐일 수 있다). 그 판에서는 안 그리고 다음에 다시 찾는다.
    var miss = new Set();
    var moved = false;
    list.forEach(function (item) {
      if (!item.q) return;
      if (text.slice(item.s, item.s + item.q.length) === item.q) return;
      var found = findQuote(text, item);
      if (found === null) {
        miss.add(item.id);
        return;
      }
      item.e = Math.min(text.length, found + (item.e - item.s));
      item.s = found;
      moved = true;
    });
    if (moved) storeLocal();

    list
      .filter(function (item) {
        return !miss.has(item.id) && text.slice(item.s, item.e).trim();
      })
      .sort(function (a, b) {
        return b.s - a.s;
      })
      .forEach(function (item) {
        wrapRange(item.s, item.e, item);
      });

    if (selectedId) select(selectedId);
    updateCount();
  }

  // ---------- 칠하기 · 지우기 ----------
  function currentSelection() {
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return null;
    if (range.commonAncestorContainer.parentElement && range.commonAncestorContainer.parentElement.closest(".fmhl-bar")) return null;
    var start = offsetOf(range.startContainer, range.startOffset);
    var end = offsetOf(range.endContainer, range.endOffset);
    if (start === null || end === null) return null;
    if (end < start) {
      var swap = start;
      start = end;
      end = swap;
    }
    if (end - start < 1) return null;
    if (!textOf().slice(start, end).trim()) return null;
    return { s: start, e: end };
  }

  function paint(range) {
    var text = textOf();
    var previous = items.find(function (item) {
      return item.id === selectedId;
    });
    var usedType = previous ? previous.t : mode;
    var usedColor = previous ? previous.c : (userColor[usedType] || DEFAULT_COLOR[usedType] || COLORS[0]);
    var id = "h" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    var now = Date.now();

    // 같은 종류(형광펜/밑줄/물결)가 겹치면 그것만 대체한다.
    // 다른 종류는 그대로 둔다 — 형광펜 위에 밑줄을 겹쳐 그을 수 있다.
    var kept = [];
    items.forEach(function (item) {
      if (item.d) {
        kept.push(item);
        return;
      }
      if (item.id === selectedId) {
        kept.push({ id: item.id, s: item.s, e: item.e, t: item.t, c: item.c, q: "", ts: now, d: 1 });
        return;
      }
      var overlaps = item.s < range.e && item.e > range.s;
      if (!overlaps || item.t !== usedType) {
        kept.push(item);
        return;
      }
      kept.push({ id: item.id, s: item.s, e: item.e, t: item.t, c: item.c, q: "", ts: now, d: 1 });
    });

    kept.push({
      id: id,
      s: range.s,
      e: range.e,
      t: usedType,
      c: usedColor,
      q: text.slice(range.s, Math.min(range.e, range.s + 80)),
      ts: now,
      d: 0,
    });
    items = kept;
    selectedId = null;
    storeLocal();
    render();
    queueSync();
    hintOverride = "";
  }

  function removeById(id) {
    var item = items.find(function (entry) {
      return entry.id === id;
    });
    if (!item || item.d) return;
    item.d = 1;
    item.ts = Date.now();
    item.q = "";
    if (selectedId === id) selectedId = null;
    storeLocal();
    render();
    queueSync();
  }

  function removeOverlapping(range) {
    var now = Date.now();
    var hit = 0;
    items.forEach(function (item) {
      if (item.d) return;
      if (item.s < range.e && item.e > range.s) {
        item.d = 1;
        item.ts = now;
        item.q = "";
        hit += 1;
      }
    });
    if (hit) {
      storeLocal();
      render();
      queueSync();
    }
    return hit;
  }

  function select(id) {
    selectedId = id;
    container.querySelectorAll("[data-hl]").forEach(function (el) {
      el.classList.toggle("is-selected", el.dataset.hl === id);
    });
    updateHint();
  }

  function clearSelection() {
    selectedId = null;
    container.querySelectorAll("[data-hl].is-selected").forEach(function (el) {
      el.classList.remove("is-selected");
    });
    updateHint();
  }

  function retype(type) {
    if (!selectedId) return;
    var item = items.find(function (entry) {
      return entry.id === selectedId;
    });
    if (!item) return;
    item.t = type;
    item.c = color;
    item.ts = Date.now();
    storeLocal();
    render();
    select(selectedId);
    queueSync();
  }

  // ---------- UI ----------
  var hintOverride = "";

  function setHint(text) {
    hintOverride = text || "";
    updateHint();
  }

  function isTouch() {
    return window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  }

  function updateHint() {
    if (!bar) return;
    bar.dataset.mode = mode;
    var hint = bar.querySelector(".fmhl-hint");
    if (hint) {
      if (hintOverride) {
        hint.textContent = hintOverride;
      } else if (mode === "view") {
        hint.textContent = selectedId ? "고른 곳 · 도구를 눌러 종류를 바꾼다" : "도구를 골라 칠한다";
      } else if (isTouch()) {
        hint.textContent =
          mode === "erase"
            ? "지우개: 칠한 곳을 탭"
            : "시작 지점 탭 → 끝 지점 탭";
      } else {
        hint.textContent =
          mode === "erase"
            ? "지우개: 칠한 곳을 누르면 지워진다"
            : selectedId
              ? "고른 곳 · 다른 범위를 끌면 그 범위로 다시 칠해진다"
              : "끌어서 칠하기 · 누르면 고르기";
      }
    }
    bar.querySelectorAll("[data-mode]").forEach(function (button) {
      button.classList.toggle("is-on", button.dataset.mode === mode);
    });
    var activeColor = selectedId
      ? (items.find(function (e) { return e.id === selectedId; }) || {}).c
      : colorFor(mode === "view" ? "hl" : mode);
    bar.querySelectorAll("[data-color]").forEach(function (button) {
      button.classList.toggle("is-on", button.dataset.color === activeColor);
    });
  }

  function measureBar() {
    var h = bar && !bar.hidden ? Math.ceil(bar.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty("--fmhl-h", h + "px");
  }

  function setBarVisible(visible) {
    if (!bar) return;
    var wasVisible = !bar.hidden;
    var y = document.body.scrollTop || window.scrollY || document.documentElement.scrollTop || 0;
    bar.hidden = !visible;
    if (visible) {
      document.documentElement.classList.add("fmhl-on");
    } else {
      document.documentElement.classList.remove("fmhl-on");
    }
    measureBar();
    if (wasVisible !== visible) {
      requestAnimationFrame(function () {
        if (visible) document.body.scrollTop = y;
        else window.scrollTo(0, y);
      });
    }
  }

  function buildBar() {
    bar = document.createElement("div");
    bar.className = "fmhl-bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "형광펜과 밑줄");
    bar.innerHTML =
      '<span class="fmhl-group">' +
      '<button type="button" data-mode="hl" title="형광펜 (M)">형광펜</button>' +
      '<button type="button" data-mode="u" title="밑줄 (U)">밑줄</button>' +
      '<button type="button" data-mode="w" title="물결 밑줄 (W)">물결</button>' +
      '<button type="button" data-mode="erase" title="지우개 (E)">지우개</button>' +
      "</span>" +
      '<span class="fmhl-group">' +
      COLORS.map(function (c) {
        return '<button type="button" class="fmhl-swatch" data-color="' + c + '" style="--sw:' + c + '" aria-label="색"></button>';
      }).join("") +
      "</span>" +
      '<span class="fmhl-count" title="칠한 곳">없음</span>' +
      '<span class="fmhl-status"></span>' +
      '<span class="fmhl-group fmhl-tools">' +
      '<button type="button" data-act="sync" class="fmhl-sync" title="깃허브와 맞추기 — 다른 기기에서도 같은 형광펜">동기화</button>' +
      '<button type="button" data-act="download" title="지금 상태를 담아 HTML 파일로 내려받기">HTML 저장</button>' +
      '<button type="button" data-act="clear" title="이 페이지의 형광펜·밑줄을 모두 지운다">모두 지우기</button>' +
      '<button type="button" data-act="hide" class="fmhl-hide" title="도구 막대 숨기기 (M 다시 누르면 열린다)">×</button>' +
      "</span>" +
      '<span class="fmhl-hint"></span>';
    document.body.appendChild(bar);
    measureBar();
    if (window.ResizeObserver) {
      new ResizeObserver(measureBar).observe(bar);
    }
    window.addEventListener("resize", measureBar, { passive: true });
    countEl = bar.querySelector(".fmhl-count");
    statusEl = bar.querySelector(".fmhl-status");

    bar.querySelectorAll("[data-mode]").forEach(function (button) {
      button.addEventListener("click", function () {
        var next = button.dataset.mode;
        // 고른 표시가 있으면 그 표시의 종류를 바꾸는 동작을 우선한다
        if (selectedId && next !== "erase" && next !== "view") {
          mode = next;
          retype(mode);
          updateHint();
          return;
        }
        setMode(next);
      });
    });
    bar.querySelectorAll("[data-color]").forEach(function (button) {
      button.addEventListener("click", function () {
        color = button.dataset.color;
        var t = selectedId
          ? ((items.find(function (e) { return e.id === selectedId; }) || {}).t || (mode === "view" ? "hl" : mode))
          : (mode === "view" ? "hl" : mode);
        userColor[t] = color;
        if (selectedId) {
          var item = items.find(function (entry) {
            return entry.id === selectedId;
          });
          if (item) {
            item.c = color;
            item.ts = Date.now();
            storeLocal();
            render();
            select(selectedId);
            queueSync();
          }
        }
        updateHint();
      });
    });
    bar.querySelector('[data-act="clear"]').addEventListener("click", function () {
      var live = liveItems();
      if (!live.length) return;
      if (!window.confirm("이 페이지의 형광펜·밑줄 " + live.length + "곳을 모두 지울까요?")) return;
      var now = Date.now();
      live.forEach(function (item) {
        item.d = 1;
        item.ts = now;
        item.q = "";
      });
      selectedId = null;
      storeLocal();
      render();
      queueSync();
    });
    bar.querySelector('[data-act="download"]').addEventListener("click", download);
    bar.querySelector('[data-act="sync"]').addEventListener("click", syncNow);
    bar.querySelector('[data-act="hide"]').addEventListener("click", function () {
      setBarVisible(false);
    });
    document.documentElement.classList.add("fmhl-on");
    measureBar();
    document.documentElement.classList.toggle("fmhl-tool", mode !== "view");
    updateHint();
    updateCount();
  }

  function setMode(next) {
    // 같은 버튼을 다시 누르면 도구를 놓는다(보기 모드)
    mode = (next === mode || next === "view") ? "view" : next;
    if (mode !== "view") color = colorFor(mode);
    setBarVisible(true);
    // 도구가 없으면 본문은 평소처럼 선택·복사할 수 있게 한다
    document.documentElement.classList.toggle("fmhl-tool", mode !== "view");
    updateHint();
  }

  function download() {
    var doc = document.cloneNode(true);
    var cloneBar = doc.querySelector(".fmhl-bar");
    if (cloneBar) cloneBar.remove();

    var cloneContainer = doc.querySelector("article.note") || doc.querySelector("main.sheet") || doc.body;
    cloneContainer.querySelectorAll("[data-hl]").forEach(unwrap);
    cloneContainer.normalize();

    // 원래 HTML 에 구워 둔 씨앗은 지우고, 지금 상태로 다시 심는다
    doc.querySelectorAll("script").forEach(function (script) {
      if (script.textContent && script.textContent.indexOf("FMHL_SEED") >= 0) script.remove();
    });
    var seed = doc.createElement("script");
    seed.textContent =
      "window.FMHL_SEED=" +
      JSON.stringify({ items: items.filter(function (item) { return !item.d; }) }) +
      ";";
    doc.head.appendChild(seed);

    var name = decodeURIComponent(location.pathname.split("/").pop() || "page.html");
    var blob = new Blob(["\uFEFF" + doc.documentElement.outerHTML], { type: "text/html;charset=utf-8" });
    var link = doc.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name.replace(/\.html?$/i, "") + "-표시.html";
    link.click();
    setTimeout(function () {
      URL.revokeObjectURL(link.href);
    }, 4000);
    setStatus("파일로 저장됨", "on");
  }

  // ---------- 사건 ----------
  function onSelectEnd() {
    var range = currentSelection();
    if (!range) {
      clearSelection();
      return;
    }
    if (bar && bar.hidden) setBarVisible(true);
    if (mode === "view") {
      // 도구를 고르지 않았으면 그냥 선택만 남긴다(복사·붙여넣기 가능)
      return;
    }
    if (mode === "erase") {
      removeOverlapping(range);
      window.getSelection().removeAllRanges();
      return;
    }
    paint(range);
    window.getSelection().removeAllRanges();
  }

  // 칠한 곳을 눌렀을 때는 선택(고르기)로 처리한다 — 끌기가 아니므로 칠하지 않는다
  function onMark(target) {
    return !!(target && target.closest && target.closest("[data-hl]"));
  }

  document.addEventListener("mouseup", function (event) {
    if (bar && bar.contains(event.target)) return;
    if (onMark(event.target) && window.getSelection().isCollapsed) return;
    setTimeout(onSelectEnd, 0);
  });

  /* ---------- 모바일: 두 번 탭으로 범위 지정 ----------
   * 폰에서 길게 눌러 끌면 OS 의 '복사·공유' 메뉴가 끼어들어 범위를 못 만든다.
   * 네이티브 선택을 쓰지 않고, 시작점 탭 → 끝점 탭 두 번으로 범위를 만든다.
   */
  var touchAnchor = null;
  var anchorMark = null;
  var touchStartPt = null;
  var touchMoved = false;

  function caretAt(x, y) {
    var range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(x, y);
    } else if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(x, y);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    if (!range) return null;
    if (!container.contains(range.startContainer)) return null;
    var off = offsetOf(range.startContainer, range.startOffset);
    if (off === null) return null;
    return { pos: off };
  }

  function rangeBetween(a, b) {
    var so = Math.min(a, b);
    var eo = Math.max(a, b);
    if (eo - so < 1) return null;
    if (!textOf().slice(so, eo).trim()) return null;
    return { s: so, e: eo };
  }

  function showAnchor(pos) {
    clearAnchor();
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    var acc = 0;
    var node;
    while ((node = walker.nextNode())) {
      var len = node.nodeValue.length;
      if (pos <= acc + len) {
        var span = document.createElement("span");
        span.className = "fmhl-anchor";
        try {
          var r = document.createRange();
          var at = Math.max(0, Math.min(len, pos - acc));
          r.setStart(node, at);
          r.setEnd(node, at);
          r.insertNode(span);
          anchorMark = span;
        } catch (e) { /* 요소 경계면 표시 생략 */ }
        return;
      }
      acc += len;
    }
  }

  function clearAnchor() {
    if (anchorMark && anchorMark.parentNode) {
      var parent = anchorMark.parentNode;
      parent.removeChild(anchorMark);
      parent.normalize();
    }
    anchorMark = null;
  }

  container.addEventListener("touchstart", function (event) {
    if (event.touches.length !== 1) return;
    var t = event.touches[0];
    touchStartPt = { x: t.clientX, y: t.clientY };
    touchMoved = false;
  }, { passive: true });

  container.addEventListener("touchmove", function () { touchMoved = true; }, { passive: true });

  container.addEventListener("touchend", function (event) {
    var t = event.changedTouches && event.changedTouches[0];
    if (!t) return;
    var dist = touchStartPt
      ? Math.sqrt(Math.pow(t.clientX - touchStartPt.x, 2) + Math.pow(t.clientY - touchStartPt.y, 2))
      : 0;
    touchStartPt = null;
    var wasDrag = touchMoved && dist > 12;
    touchMoved = false;
    if (wasDrag) return;   // 끌기는 무시한다(길게 누르기 메뉴 회피)

    var el = event.target.closest && event.target.closest("[data-hl]");
    if (el && mode === "erase") {
      event.preventDefault();
      removeById(el.dataset.hl);
      return;
    }
    // 보기 모드에서만 기존 표시를 '고르기'로 쓴다. 도구가 켜져 있으면
    // 이미 칠한 글자 위에서도 새 범위를 시작할 수 있어야 겹쳐 그을 수 있다.
    if (el && mode === "view") {
      event.preventDefault();
      select(el.dataset.hl);
      return;
    }

    if (mode === "view") return;   // 도구를 고르기 전에는 본문을 건드리지 않는다
    var caret = caretAt(t.clientX, t.clientY);
    if (!caret) return;
    event.preventDefault();

    if (touchAnchor === null) {
      touchAnchor = caret.pos;
      showAnchor(caret.pos);
      setHint("끝 지점을 탭하세요");
      return;
    }
    var rng = rangeBetween(touchAnchor, caret.pos);
    touchAnchor = null;
    clearAnchor();
    if (!rng) { setHint("다시 탭하세요"); return; }
    if (mode === "erase") removeOverlapping(rng);
    else paint(rng);
    setHint("");
  }, { passive: false });

  container.addEventListener("contextmenu", function (event) {
    if (document.documentElement.classList.contains("fmhl-on")) event.preventDefault();
  });


  container.addEventListener("click", function (event) {
    var el = event.target.closest && event.target.closest("[data-hl]");
    if (!el) return;
    if (mode === "erase" || event.altKey) {
      event.preventDefault();
      removeById(el.dataset.hl);
      return;
    }
    if (mode !== "view") return;   // 도구가 켜져 있으면 선택 대신 칠하기로 넘긴다
    select(el.dataset.hl);
  });

  document.addEventListener("keydown", function (event) {
    var target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === "Escape") {
      clearSelection();
      if (mode === "erase") setMode("hl");
      return;
    }
    if (event.key === "m" || event.key === "M") {
      setMode("hl");
      return;
    }
    if (event.key === "u" || event.key === "U") {
      if (selectedId) retype("u");
      else setMode("u");
      return;
    }
    if (event.key === "w" || event.key === "W") {
      if (selectedId) retype("w");
      else setMode("w");
      return;
    }
    if (event.key === "e" || event.key === "E") {
      setMode("erase");
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
      event.preventDefault();
      removeById(selectedId);
      return;
    }
    if (selectedId && event.key === "Enter") clearSelection();
  });

  window.addEventListener("storage", function (event) {
    if (event.key !== LOCAL_KEY) return;
    items = mergeItems(items, localItems());
    render();
  });

  // ---------- 시작 ----------
  async function boot() {
    var seed = window.FMHL_SEED && Array.isArray(window.FMHL_SEED.items) ? window.FMHL_SEED.items : [];
    items = mergeItems(items, localItems().concat(seed));
    render();
    bindBar();

    if (CFG.owner && CFG.repo) {
      setStatus("불러오는 중…", "");
      var remote = await loadRemote();
      if (remote.length) {
        var before = JSON.stringify(items);
        items = mergeItems(items, remote);
        if (JSON.stringify(items) !== before) {
          storeLocal();
          render();
        }
      }
      setStatus(token() ? "깃허브 연결" : "이 기기에만", token() ? "on" : "off");
    }
  }

  function bindBar() {
    buildBar();
    if (memoryOnly) setStatus("저장 막힘", "off");
  }

  boot();
})();
