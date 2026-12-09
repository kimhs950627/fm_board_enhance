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
  var PATH_LEGACY = "memos/exam.json";
  var UID_KEY = "fm_uid";
  var PATH = "memos/exam.json";   // setPath() 가 덮어쓴다

  /* 이 브라우저의 사용자 ID. 기기마다 하나 만들고 localStorage 에 남긴다.
   * 같은 브라우저(폰·PC 각각)는 자기 파일만 건드리므로 서로 덮어쓰지 않는다. */
  function makeUid() {
    var t = Date.now().toString(36);
    var r = "";
    try {
      var a = new Uint8Array(6);
      (window.crypto || window.msCrypto).getRandomValues(a);
      for (var i = 0; i < a.length; i++) r += a[i].toString(16).padStart(2, "0");
    } catch (e) {
      r = Math.random().toString(16).slice(2, 14);
    }
    return "u" + t + r.slice(0, 8);
  }

  function uid() {
    var v = "";
    try { v = localStorage.getItem(UID_KEY) || ""; } catch (e) { v = ""; }
    if (!v) {
      v = makeUid();
      try { localStorage.setItem(UID_KEY, v); } catch (e) {}
    }
    return v;
  }

  function setPath() {
    PATH = "memos/u/" + uid() + ".json";
  }

  /* 사용자가 직접 ID 를 지정한다. 안전한 문자만 허용한다. */
  function setUid(raw) {
    var v = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-");
    if (v.length < 3) return { ok: false, reason: "3자 이상이어야 합니다" };
    if (v.length > 40) v = v.slice(0, 40);
    try { localStorage.setItem(UID_KEY, v); } catch (e) { return { ok: false, reason: "저장 실패" }; }
    setPath();
    return { ok: true, uid: v, path: PATH };
  }

  /* 입력할 수 있는지 미리 검사한다 */
  function checkUid(raw) {
    var v = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-");
    if (v.length < 3) return { ok: false, value: v, reason: "3자 이상" };
    return { ok: true, value: v.slice(0, 40) };
  }

  var memos = {};
  var cases = {};
  var sha = null;
  var timer = null;
  var syncing = false;
  var dirty = false;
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

  var localTimer = null;
  var localDirty = false;

  function saveLocal() {
    localDirty = true;
    if (localTimer) return;
    // 타이핑 중에는 쓰지 않고, 손이 멈추면 한 번만 쓴다.
    // 이전에는 글자마다 전체 JSON 을 문자열화해 입력이 느렸다.
    localTimer = setTimeout(function () {
      flushLocal();
    }, 400);
  }

  function flushLocal() {
    if (localTimer) { clearTimeout(localTimer); localTimer = null; }
    if (!localDirty) return;
    localDirty = false;
    try { localStorage.setItem(KEY, JSON.stringify(memos)); } catch (e) {}
    try { localStorage.setItem(CASE_KEY, JSON.stringify(cases)); } catch (e) {}
  }

  // 페이지를 떠나기 전에는 반드시 쓴다
  window.addEventListener("beforeunload", flushLocal);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flushLocal();
  });

  function nowIso() { return new Date().toISOString(); }

  /* ---------- 값 접근 ---------- */
  function get(id) {
    var m = memos[id];
    return m && m.text ? m.text : "";
  }

  function set(id, text, opts) {
    var silent = opts && opts.silent;
    if (!text || !text.trim()) {
      if (memos[id]) {
        delete memos[id];
        saveLocal();
        if (!silent) emit(id);
        queue();
      }
      return;
    }
    var prev = memos[id] || {};
    if (prev.text === text) return;
    memos[id] = { text: text, updated: nowIso() };
    saveLocal();
    if (!silent) emit(id);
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
      // 개수가 아니라 '내용이 바뀌었는지'로 판단한다.
      // 다른 기기에서 같은 문항 메모를 고치면 개수는 그대로라 예전엔 화면이 안 바뀌었다.
      var beforeSig = JSON.stringify({ m: memos, c: cases });
      memos = merge(memos, remote.memos || {});
      cases = mergeCases(cases, remote.cases || {});
      var afterSig = JSON.stringify({ m: memos, c: cases });
      saveLocal();
      if (afterSig !== beforeSig) emit(null);
      return true;
    } catch (e) { return false; }
  }

  async function push() {
    if (syncing) { dirty = true; return; }
    var token = readToken();
    if (!token) { setStatus("이 기기에만"); return; }
    syncing = true;
    dirty = false;
    setStatus("동기화 중…");
    try {
      var h = headers();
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

      // Contents API GET 은 60초 캐시된다. 캐시된 sha 로 PUT 하면 409 가 계속 나므로
      // no-store + 타임스탬프로 새 sha 를 받고, 충돌하면 다시 합쳐 재시도한다.
      var put = null;
      for (var attempt = 0; attempt < 3; attempt += 1) {
        var cur = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
          { headers: h, cache: "no-store" });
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
        put = await putOnce(sha);
        if (put.status !== 409) break;
        if (attempt < 2) await new Promise(function (r) { setTimeout(r, 400 * (attempt + 1)); });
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
    if (dirty) {
      dirty = false;
      push();
    }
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

  /* ---------- 예전 공용 파일에서 가져오기 ---------- */
  function legacyApiUrl() {
    return "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + PATH_LEGACY;
  }
  async function importLegacy() {
    try {
      var res = await fetch(legacyApiUrl() + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
        { headers: headers(), cache: "no-store" });
      if (!res.ok) return { ok: false, reason: "공용 파일을 읽지 못했습니다 (" + res.status + ")" };
      var data = await res.json();
      var d = parse(fromBase64(data.content));
      var before = Object.keys(memos).length + Object.keys(getCases()).length;
      memos = merge(memos, d.memos || {});
      cases = mergeCases(cases, d.cases || {});
      saveLocal();
      emit(null);
      var after = Object.keys(memos).length + Object.keys(getCases()).length;
      await push();
      return { ok: true, added: after - before, total: after };
    } catch (e) {
      return { ok: false, reason: String(e) };
    }
  }

  /* ---------- 다른 사용자 불러오기 ----------
   * memos/u/ 아래 파일 목록을 읽어 사용자 ID 를 모은다.
   * 특정 사용자의 리뷰 케이스를 '보기 전용'으로 가져와 화면에만 얹는다(내 파일은 안 건드림).
   */
  function userDirUrl() {
    return "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/memos/u";
  }
  function userFileUrl(name) {
    return "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/memos/u/" + encodeURIComponent(name);
  }

  async function listUsers() {
    try {
      var res = await fetch(userDirUrl() + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
        { headers: headers(), cache: "no-store" });
      if (!res.ok) return { ok: false, reason: "목록을 읽지 못했습니다 (" + res.status + ")", users: [] };
      var arr = await res.json();
      if (!Array.isArray(arr)) return { ok: true, users: [] };
      var users = arr
        .filter(function (x) { return x.type === "file" && /\.json$/.test(x.name); })
        .map(function (x) { return x.name.replace(/\.json$/, ""); });
      return { ok: true, users: users };
    } catch (e) {
      return { ok: false, reason: String(e), users: [] };
    }
  }

  /* 남의 리뷰 케이스만 읽어 온다(내 저장소에는 쓰지 않는다) */
  async function fetchUserCases(uidStr) {
    try {
      var res = await fetch(userFileUrl(uidStr + ".json") + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
        { headers: headers(), cache: "no-store" });
      if (!res.ok) return { ok: false, reason: "읽지 못했습니다 (" + res.status + ")", cases: [] };
      var data = await res.json();
      var d = parse(fromBase64(data.content));
      var cc = d.cases || {};
      var ids = Object.keys(cc).filter(function (id) {
        var v = cc[id];
        if (typeof v === "string") return true;
        return v && v.st === "on";
      });
      return { ok: true, user: uidStr, cases: ids };
    } catch (e) {
      return { ok: false, reason: String(e), cases: [] };
    }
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
  setPath();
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
    uid: uid, setUid: setUid, checkUid: checkUid, path: function () { return PATH; },
    listUsers: listUsers, fetchUserCases: fetchUserCases,
    /* 예전 공용 파일(memos/exam.json)에서 내 것으로 가져온다 */
    importLegacy: importLegacy,
    get: get, set: set, all: all, onChange: onChange,
    bind: bind, syncNow: syncNow, pull: pull, push: push,
    hasToken: function () { return !!readToken(); },
  };
})();
