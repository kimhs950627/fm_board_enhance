/* memo-sync.js — 문제 메모 저장소 + GitHub 동기화 (형광펜과 같은 PAT 방식)
 *
 * 저장 위치
 *   1) 이 브라우저 localStorage (fm_memos_v1) — 즉시 저장
 *   2) GitHub memos/exam.json — 토큰을 넣으면 다른 기기와 같아진다
 *
 * 토큰은 highlight.js 와 같은 키(fm_gh_token)를 쓴다. 한 번 넣으면 둘 다 쓴다.
 * 파일을 memos/ 에 두는 이유: .github/workflows/build.yml 의 paths 에 없어서
 * 메모를 저장할 때마다 Pages 가 다시 빌드되지 않는다.
 */
(function () {
  "use strict";

  var KEY = "fm_memos_v1";
  var CASE_KEY = "fm_cases_v1";
  var TOKEN_KEY = "fm_gh_token";
  var OWNER = "kimhs950627";
  var REPO = "fm_board_enhance";
  var BRANCH = "main";
  var PATH = "memos/exam.json";

  var memos = {};
  var cases = {};
  var sha = null;
  var timer = null;
  var syncing = false;
  var listeners = [];
  var statusEls = [];

  function readToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  }

  function loadLocal() {
    try {
      var raw = localStorage.getItem(KEY);
      memos = raw ? JSON.parse(raw) : {};
      if (!memos || typeof memos !== "object") memos = {};
    } catch (e) { memos = {}; }
    try {
      var raw2 = localStorage.getItem(CASE_KEY);
      cases = raw2 ? JSON.parse(raw2) : {};
      if (!cases || typeof cases !== "object") cases = {};
    } catch (e) { cases = {}; }
  }

  function saveLocal() {
    try { localStorage.setItem(KEY, JSON.stringify(memos)); } catch (e) {}
    try { localStorage.setItem(CASE_KEY, JSON.stringify(cases)); } catch (e) {}
  }

  function nowIso() { return new Date().toISOString(); }

  /* ---------- 값 접근 ---------- */
  function get(id) {
    var m = memos[id];
    return m && m.text ? m.text : "";
  }

  function set(id, text) {
    if (!text || !text.trim()) {
      if (memos[id]) { delete memos[id]; saveLocal(); emit(id); queue(); }
      return;
    }
    var prev = memos[id] || {};
    if (prev.text === text) return;
    memos[id] = { text: text, updated: nowIso() };
    saveLocal();
    emit(id);
    queue();
  }

  function all() { return memos; }

  function emit(id) {
    listeners.forEach(function (fn) {
      try { fn(id); } catch (e) {}
    });
  }

  function onChange(fn) { listeners.push(fn); }

  /* ---------- 서버 ---------- */
  function apiUrl() {
    return "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + PATH;
  }

  function rawUrl() {
    return "https://raw.githubusercontent.com/" + OWNER + "/" + REPO + "/" + BRANCH + "/" + PATH + "?t=" + Date.now();
  }

  function headers() {
    var h = { Accept: "application/vnd.github+json" };
    var t = readToken();
    if (t) h.Authorization = "Bearer " + t;
    return h;
  }

  function toBase64(text) {
    var bytes = new TextEncoder().encode(text);
    var bin = "";
    bytes.forEach(function (b) { bin += String.fromCharCode(b); });
    return btoa(bin);
  }

  function fromBase64(text) {
    try {
      var bin = atob(String(text || "").replace(/\s/g, ""));
      return new TextDecoder().decode(Uint8Array.from(bin, function (c) { return c.charCodeAt(0); }));
    } catch (e) { return ""; }
  }

  function parse(txt) {
    try {
      var d = JSON.parse(txt);
      return { memos: (d && d.memos) || {}, cases: (d && d.cases) || {} };
    } catch (e) { return {}; }
  }

  /* 케이스 병합 — t 가 더 늦은 쪽을 남긴다(off 도 유효한 상태) */
  function mergeCases(a, b) {
    var out = {};
    [a, b].forEach(function (src) {
      Object.keys(src || {}).forEach(function (id) {
        var cand = src[id];
        if (typeof cand === "string") cand = { st: "on", t: cand };
        var cur = out[id];
        if (!cur) { out[id] = cand; return; }
        if ((Date.parse(cand.t) || 0) >= (Date.parse(cur.t) || 0)) out[id] = cand;
      });
    });
    return out;
  }

  /* id 별로 updated 가 더 늦은 쪽을 남긴다 */
  function merge(a, b) {
    var out = {};
    [a, b].forEach(function (src) {
      Object.keys(src || {}).forEach(function (id) {
        var cand = src[id];
        var cur = out[id];
        if (!cur) { out[id] = cand; return; }
        var ct = Date.parse(cur.updated || 0) || 0;
        var nt = Date.parse(cand.updated || 0) || 0;
        if (nt > ct) out[id] = cand;
      });
    });
    return out;
  }

  function setStatus(text) {
    statusEls.forEach(function (el) {
      if (el) el.textContent = text;
    });
  }

  async function pull() {
    try {
      // 토큰이 있으면 Contents API 로 읽는다 — raw CDN 은 최대 몇 분 옛 판을 준다.
      var remote = { memos: {}, cases: {} };
      var have = false;
      if (readToken()) {
        var api = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH), { headers: headers() });
        if (api.ok) {
          var data = await api.json();
          sha = data.sha || sha;
          remote = parse(fromBase64(data.content));
          have = true;
        }
      }
      if (!have) {
        var res = await fetch(rawUrl(), { cache: "no-store" });
        if (!res.ok) return false;
        remote = parse(await res.text());
      }
      var before = Object.keys(memos).length + Object.keys(cases).length;
      memos = merge(memos, remote.memos || {});
      cases = mergeCases(cases, remote.cases || {});
      saveLocal();
      if (Object.keys(memos).length + Object.keys(cases).length !== before) emit(null);
      return true;
    } catch (e) { return false; }
  }

  async function push() {
    if (syncing) return;
    var token = readToken();
    if (!token) { setStatus("이 기기에만"); return; }
    syncing = true;
    setStatus("동기화 중…");
    try {
      var h = headers();
      var cur = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH), { headers: h });
      if (cur.ok) {
        var data = await cur.json();
        sha = data.sha || sha;
        var pd = parse(fromBase64(data.content));
        memos = merge(pd.memos || {}, memos);
        cases = mergeCases(pd.cases || {}, cases);
        saveLocal();
      } else if (cur.status === 401 || cur.status === 403) {
        setStatus("토큰을 확인하세요");
        syncing = false;
        return;
      }

      var putOnce = function (baseSha) {
        var body = JSON.stringify({ updated: nowIso(), memos: memos, cases: cases }, null, 1);
        var payload = {
          message: "memo: 메모 " + Object.keys(memos).length + "건 · 리뷰 " + Object.keys(getCases()).length + "건",
          content: toBase64(body),
          branch: BRANCH,
        };
        if (baseSha) payload.sha = baseSha;
        return fetch(apiUrl(), {
          method: "PUT",
          headers: Object.assign({}, h, { "Content-Type": "application/json" }),
          body: JSON.stringify(payload),
        });
      };

      var put = await putOnce(sha);
      if (put.status === 409) {
        var again = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH), { headers: h });
        if (again.ok) {
          var fresh = await again.json();
          var fpd = parse(fromBase64(fresh.content));
          memos = merge(fpd.memos || {}, memos);
          cases = mergeCases(fpd.cases || {}, cases);
          saveLocal();
          emit(null);
          put = await putOnce(fresh.sha);
        }
      }
      if (put.ok) {
        var saved = await put.json().catch(function () { return {}; });
        if (saved.content && saved.content.sha) sha = saved.content.sha;
        setStatus("깃허브 저장됨");
      } else {
        var detail = await put.json().catch(function () { return {}; });
        setStatus((put.status === 401 || put.status === 403) ? "토큰 권한 필요" : "저장 실패 " + put.status);
      }
    } catch (e) {
      setStatus("동기화 실패");
    }
    syncing = false;
  }

  function queue() {
    if (timer) clearTimeout(timer);
    if (!readToken()) { setStatus("이 기기에만"); return; }
    setStatus("저장 대기…");
    timer = setTimeout(function () { timer = null; push(); }, 1500);
  }

  function askToken() {
    var value = window.prompt(
      "메모를 다른 기기와 함께 쓰려면 GitHub 토큰이 필요합니다.\n" +
        "fine-grained token · 권한 Contents = Read and write · 이 저장소만\n" +
        "이 브라우저에만 저장되고, 저장소 memos/exam.json 에 커밋됩니다.",
    );
    if (!value) return false;
    try { localStorage.setItem(TOKEN_KEY, value.trim()); } catch (e) { return false; }
    push();
    return true;
  }

  async function syncNow() {
    if (!readToken()) { askToken(); return; }
    setStatus("불러오는 중…");
    await pull();
    emit(null);
    await push();
  }

  /* ---------- 버튼 ---------- */
  function bind(statusEl) {
    if (statusEl) {
      statusEls.push(statusEl);
      setStatus(readToken() ? "깃허브 연결" : "이 기기에만");
    }
  }

  function bindButtons() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-memo-sync]"), function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        syncNow();
      });
    });
  }

  loadLocal();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindButtons);
  } else {
    bindButtons();
  }

  /* ---------- 리뷰 케이스 ---------- */
  /* 케이스는 {id: {st:"on"|"off", t:ISO}} 로 둔다.
   * 지울 때 항목을 없애면 서버 판과 병합할 때 되살아나므로 'off' 표시를 남긴다. */
  function caseState(id) {
    var c = cases[id];
    if (!c) return null;
    if (typeof c === "string") return { st: "on", t: c };   // 옛 형식 호환
    return c;
  }
  function getCases() {
    var out = {};
    Object.keys(cases).forEach(function (id) {
      var st = caseState(id);
      if (st && st.st === "on") out[id] = st.t;
    });
    return out;
  }
  function isCase(id) {
    var st = caseState(id);
    return !!st && st.st === "on";
  }
  function toggleCase(id) {
    var on = !isCase(id);
    cases[id] = { st: on ? "on" : "off", t: nowIso() };
    saveLocal();
    queue();
    return on;
  }
  function setCases(obj) {
    cases = {};
    Object.keys(obj || {}).forEach(function (id) {
      cases[id] = { st: "on", t: obj[id] };
    });
    saveLocal();
    queue();
  }

  window.FMMemo = {
    getCases: getCases, isCase: isCase, toggleCase: toggleCase, setCases: setCases,
    get: get, set: set, all: all, onChange: onChange,
    bind: bind, syncNow: syncNow, pull: pull, push: push,
    hasToken: function () { return !!readToken(); },
  };
})();
