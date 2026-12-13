/* checklist.js — 홈(개념 탭 첫 화면)의 진도 체크리스트.
 *
 * 두 가지를 따로 둔다.
 *   1) 공용 "내용 정리 보강" 체크리스트 — 누구나 본다. memos/content.json 에 저장한다.
 *   2) 사용자별 "기출 풀이 진도" — FMMemo(memos/u/<id>.json)의 progress 에 함께 저장한다.
 *
 * 공용 파일은 토큰이 있으면 GitHub Contents API 로 읽고 쓴다. 토큰이 없으면
 * 이 브라우저(localStorage)에만 남고, 화면에 그 사실을 표시한다.
 */
(function () {
  "use strict";

  var OWNER = "kimhs950627";
  var REPO = "fm_board_enhance";
  var BRANCH = "main";
  var PATH = "memos/content.json";
  var LOCAL_KEY = "fm_content_status_v1";
  var TOKEN_KEY = "fm_gh_token";

  var TREE = window.FM_TREE || [];
  var EXAM = window.FM_EXAM || { years: [], divs: [] };
  var SEP = "::";

  var content = {};        // { "대단원::소단원": {st, t} }
  var contentSha = null;
  var contentDirty = false;
  var contentTimer = null;
  var expanded = {};       // 펼친 대단원
  var viewUser = null;     // 남의 진도를 보는 중이면 그 ID
  var viewProgress = {};   // 보기 전용 진도

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function nowIso() { return new Date().toISOString(); }
  function token() {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; }
  }
  function headers() {
    var h = { Accept: "application/vnd.github+json" };
    if (token()) h.Authorization = "Bearer " + token();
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

  /* ---------- 공용 체크리스트 저장소 ---------- */
  function loadContentLocal() {
    try {
      var raw = localStorage.getItem(LOCAL_KEY);
      content = raw ? JSON.parse(raw) : {};
      if (!content || typeof content !== "object") content = {};
    } catch (e) { content = {}; }
  }
  function saveContentLocal() {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(content)); } catch (e) {}
  }

  function apiUrl() {
    return "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + PATH;
  }
  function rawUrl() {
    return "https://raw.githubusercontent.com/" + OWNER + "/" + REPO + "/" + BRANCH + "/" + PATH + "?t=" + Date.now();
  }

  function parseContent(txt) {
    try {
      var d = JSON.parse(txt);
      return (d && d.topics) || {};
    } catch (e) { return {}; }
  }

  function mergeStamped(a, b) {
    var out = {};
    [a, b].forEach(function (src) {
      Object.keys(src || {}).forEach(function (k) {
        var cand = src[k];
        if (typeof cand === "string") cand = { st: "on", t: cand };
        var cur = out[k];
        if (!cur) { out[k] = cand; return; }
        if ((Date.parse(cand.t) || 0) >= (Date.parse(cur.t) || 0)) out[k] = cand;
      });
    });
    return out;
  }

  async function pullContent() {
    try {
      var remote = null;
      if (token()) {
        var res = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
          { headers: headers(), cache: "no-store" });
        if (res.ok) {
          var data = await res.json();
          contentSha = data.sha || contentSha;
          remote = parseContent(fromBase64(data.content));
        }
      }
      if (!remote) {
        var raw = await fetch(rawUrl(), { cache: "no-store" });
        if (raw.ok) remote = parseContent(await raw.text());
      }
      if (!remote) { setContentState(); return; }
      content = mergeStamped(content, remote);
      saveContentLocal();
      renderContent();
    } catch (e) {
      setContentState("공용 파일을 읽지 못했습니다");
    }
  }

  async function pushContent() {
    var t = token();
    if (!t) { setContentState(); return; }
    setContentState("저장 중…");
    try {
      for (var attempt = 0; attempt < 3; attempt += 1) {
        var cur = await fetch(apiUrl() + "?ref=" + encodeURIComponent(BRANCH) + "&t=" + Date.now(),
          { headers: headers(), cache: "no-store" });
        if (cur.status === 401 || cur.status === 403) { setContentState("토큰 권한 필요"); return; }
        var sha = null;
        if (cur.ok) {
          var data = await cur.json();
          sha = data.sha || null;
          content = mergeStamped(parseContent(fromBase64(data.content)), content);
          saveContentLocal();
        } else if (cur.status !== 404) {
          setContentState("읽기 실패 " + cur.status);
          return;
        }
        var body = JSON.stringify({ updated: nowIso(), topics: content }, null, 1);
        var payload = {
          message: "checklist: 내용 정리 보강 " + Object.keys(content).length + "개 소단원",
          content: toBase64(body),
          branch: BRANCH,
        };
        if (sha) payload.sha = sha;
        var put = await fetch(apiUrl(), {
          method: "PUT",
          headers: Object.assign({}, headers(), { "Content-Type": "application/json" }),
          body: JSON.stringify(payload),
        });
        if (put.ok) {
          var saved = await put.json().catch(function () { return {}; });
          if (saved.content && saved.content.sha) contentSha = saved.content.sha;
          setContentState("깃허브 저장됨");
          renderContent();
          return;
        }
        if (put.status !== 409) { setContentState("저장 실패 " + put.status); return; }
        await new Promise(function (r) { setTimeout(r, 400 * (attempt + 1)); });
      }
      setContentState("저장 실패 (충돌)");
    } catch (e) {
      setContentState("저장 실패");
    }
  }

  function queueContent() {
    contentDirty = true;
    saveContentLocal();
    if (contentTimer) clearTimeout(contentTimer);
    contentTimer = setTimeout(function () {
      contentTimer = null;
      if (!contentDirty) return;
      contentDirty = false;
      pushContent();
    }, 900);
  }

  function setContentState(extra) {
    var el = $("#contentState");
    if (!el) return;
    var base = token() ? (extra || "깃허브 연결") : "이 기기에만 (토큰 없음)";
    el.textContent = base;
    el.classList.toggle("warn", !token());
  }

  /* ---------- 공용 체크리스트 상태 ---------- */
  function topicOn(division, topic) {
    var v = content[division + SEP + topic];
    if (!v) return false;
    return typeof v === "string" ? true : v.st === "on";
  }
  function divisionCounts(division) {
    var d = TREE.find(function (x) { return x.division === division; });
    var topics = d ? d.topics : [];
    var on = topics.filter(function (t) { return topicOn(division, t); }).length;
    return { on: on, total: topics.length };
  }
  function setTopic(division, topic, on) {
    content[division + SEP + topic] = { st: on ? "on" : "off", t: nowIso() };
  }

  /* ---------- 사용자 진도 ---------- */
  function isDone(key) {
    if (viewUser) return !!viewProgress[key];
    return window.FMMemo ? FMMemo.isProgress(key) : false;
  }
  function setDone(key, on) {
    if (viewUser) return;
    if (window.FMMemo) FMMemo.toggleProgress(key, on);
    renderExam();
  }

  /* ---------- 렌더 ---------- */
  function examYearKey(y) { return "year:" + y.year + "|" + y.kind; }
  function examDivKey(d) { return "div:" + d; }

  function renderExam() {
    var ybox = $("#examYearTable");
    var dbox = $("#examDivTable");
    if (!ybox || !dbox) return;

    var years = EXAM.years.slice().sort(function (a, b) {
      if (a.year !== b.year) return String(b.year).localeCompare(String(a.year));
      if (a.kind === b.kind) return 0;
      return a.kind === "전문의시험" ? -1 : 1;
    });

    var doneY = years.filter(function (y) { return isDone(examYearKey(y)); }).length;
    var doneD = EXAM.divs.filter(function (d) { return isDone(examDivKey(d.division)); }).length;

    var who = viewUser ? esc(viewUser) : "내";
    $("#progSummary").innerHTML =
      '<span class="psum"><b>' + who + '</b> 기출 ' + doneY + "/" + years.length +
      ' · 과목 ' + doneD + "/" + EXAM.divs.length + "</span>" +
      (viewUser ? ' <button class="chip" id="progBackMine">내 진도 보기</button>' : "");

    $("#examYearTable").innerHTML =
      '<thead><tr><th>연도</th><th>구분</th><th class="num">문항</th><th class="chkcol">완료</th></tr></thead><tbody>' +
      years.map(function (y) {
        var k = examYearKey(y);
        var on = isDone(k);
        return '<tr' + (on ? ' class="done"' : "") + '>' +
          "<td>" + esc(y.year) + "</td>" +
          "<td>" + esc(y.kind === "전문의시험" ? "기출" : "인트") + "</td>" +
          '<td class="num">' + esc(y.count || "") + "</td>" +
          '<td class="chkcol"><input type="checkbox" data-p="' + esc(k) + '"' + (on ? " checked" : "") +
          ' aria-label="' + esc(y.year + " " + y.kind) + ' 완료"></td></tr>';
      }).join("") + "</tbody>";

    $("#examDivTable").innerHTML =
      '<thead><tr><th>과목</th><th class="num">문항</th><th class="chkcol">완료</th></tr></thead><tbody>' +
      EXAM.divs.map(function (d) {
        var k = examDivKey(d.division);
        var on = isDone(k);
        return '<tr' + (on ? ' class="done"' : "") + ">" +
          "<td>" + esc(d.division) + "</td>" +
          '<td class="num">' + esc(d.count || "") + "</td>" +
          '<td class="chkcol"><input type="checkbox" data-p="' + esc(k) + '"' + (on ? " checked" : "") +
          ' aria-label="' + esc(d.division) + ' 완료"></td></tr>';
      }).join("") + "</tbody>";
  }

  function renderContent() {
    var box = $("#contentList");
    if (!box) return;
    box.innerHTML = TREE.map(function (d) {
      var c = divisionCounts(d.division);
      var all = c.total > 0 && c.on === c.total;
      var open = !!expanded[d.division];
      var topics = d.topics.map(function (t) {
        var on = topicOn(d.division, t);
        return '<label class="trow"><input type="checkbox" data-topic="' + esc(t) + '"' +
          ' data-div="' + esc(d.division) + '"' + (on ? " checked" : "") + ">" +
          '<span class="tlabel">' + esc(t) + "</span></label>";
      }).join("");
      return '<div class="crow' + (all ? " all" : "") + '" data-crow="' + esc(d.division) + '">' +
        '<div class="crowhead">' +
        '<input type="checkbox" class="cdiv" data-div="' + esc(d.division) + '"' + (all ? " checked" : "") +
        ' aria-label="' + esc(d.division) + " 전체 완료\">" +
        '<button type="button" class="cname" data-open="' + esc(d.division) + '" aria-expanded="' + (open ? "true" : "false") + '">' +
        '<span class="caret">' + (open ? "▾" : "▸") + "</span>" + esc(d.division) + "</button>" +
        '<span class="cnum">' + c.on + "/" + c.total + "</span></div>" +
        '<div class="ctopics"' + (open ? "" : " hidden") + ">" + topics + "</div></div>";
    }).join("");
  }

  function renderAll() {
    renderExam();
    renderContent();
  }

  /* ---------- 이벤트 ---------- */
  function bind() {
    var list = $("#contentList");
    if (list) {
      list.addEventListener("change", function (e) {
        var t = e.target;
        if (t.classList.contains("cdiv")) {
          // 대단원 체크 → 소속 소단원 전체가 함께 켜지고 꺼진다
          var div = t.dataset.div;
          var d = TREE.find(function (x) { return x.division === div; });
          if (!d) return;
          var on = t.checked;
          d.topics.forEach(function (topic) { setTopic(div, topic, on); });
          queueContent();
          renderContent();
          return;
        }
        if (t.dataset.topic != null) {
          setTopic(t.dataset.div, t.dataset.topic, t.checked);
          queueContent();
          renderContent();
        }
      });
      list.addEventListener("click", function (e) {
        var b = e.target.closest("[data-open]");
        if (!b) return;
        var div = b.dataset.open;
        expanded[div] = !expanded[div];
        renderContent();
      });
    }

    ["#examYearTable", "#examDivTable"].forEach(function (sel) {
      var box = $(sel);
      if (!box) return;
      box.addEventListener("change", function (e) {
        var t = e.target;
        if (!t.dataset.p) return;
        setDone(t.dataset.p, t.checked);
      });
    });

    document.addEventListener("fm:prog-back-mine", function () {
      viewUser = null; viewProgress = {}; renderAll();
    });

    var uidSave = $("#hmUidSave");
    if (uidSave) uidSave.onclick = async function () {
      if (!window.FMMemo) return;
      var r = FMMemo.setUid($("#hmUid").value);
      if (!r.ok) { $("#hmUidMsg").textContent = r.reason; return; }
      $("#hmUidMsg").textContent = "등록됨 · " + r.path;
      viewUser = null; viewProgress = {};
      $$(".uidinput").forEach(function (i) { if (document.activeElement !== i) i.value = r.uid; });
      await FMMemo.pull();
      renderAll();
      fillUsers();
    };
    var uidList = $("#hmUidUsers");
    if (uidList) uidList.onclick = function () { fillUsers(true); };
    var usersBox = $("#hmUsers");
    if (usersBox) usersBox.onclick = async function (e) {
      var b = e.target.closest("[data-user]");
      if (!b) return;
      var who = b.dataset.user;
      $("#hmUidMsg").textContent = who + " 불러오는 중…";
      var r = await FMMemo.fetchUserProgress(who);
      if (!r.ok) { $("#hmUidMsg").textContent = r.reason; return; }
      viewUser = who;
      viewProgress = r.progress || {};
      $("#hmUidMsg").textContent = who + " 진도 (보기 전용)";
      $$("#hmUsers .rvuser-chip").forEach(function (c) { c.classList.toggle("on", c.dataset.user === who); });
      renderAll();
    };
  }

  async function fillUsers(force) {
    if (!window.FMMemo) return;
    var box = $("#hmUsers");
    if (!box) return;
    if (!force && box.dataset.filled === "1") return;
    var r = await FMMemo.listUsers();
    var dl = $("#hmUidList");
    if (dl) dl.innerHTML = (r.users || []).map(function (u) {
      return '<option value="' + esc(u) + '"></option>';
    }).join("");
    if (!r.ok) return;
    box.dataset.filled = "1";
    box.innerHTML = (r.users || []).length
      ? r.users.map(function (u) {
          return '<button class="chip rvuser-chip' + (u === viewUser ? " on" : "") +
            '" data-user="' + esc(u) + '">' + esc(u) + "</button>";
        }).join("")
      : '<span class="uidmsg">아직 등록된 사용자가 없습니다.</span>';
  }

  function init() {
    if (!$("#homeProgress")) return;
    if (window.FMMemo) {
      $("#hmUid").value = FMMemo.uid();
      FMMemo.onChange(function () { if (!viewUser) renderExam(); });
    }
    loadContentLocal();
    bind();
    renderAll();
    setContentState();
    fillUsers();
    if (window.FMMemo) {
      FMMemo.pull().then(function () { if (!viewUser) renderExam(); });
    }
    pullContent();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
