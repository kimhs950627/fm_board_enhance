/* 기출 문제 탭 — 목록 페이지(index.html)용.
 * mobile/items.json 을 그대로 읽어 같은 문항을 데스크톱 폭에 맞게 그린다.
 * 정답·해설은 접힌 채로 두고 고른 보기에서만 채점한다.
 */
(function () {
  "use strict";
  var root = document.getElementById("examList");
  if (!root) return;

  var STATE_KEY = "fm_index_exam_v1";
  var state = {};
  try { state = JSON.parse(localStorage.getItem(STATE_KEY) || "{}"); } catch (e) { state = {}; }
  state.ans = state.ans || {};
  var save = function () { try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (e) {} };

  var meta = window.FM_EXAM_META || { count: 0, divs: [], years: [] };
  var items = [];
  var loaded = false;
  var kind = "*", div = "*", topic = "*", year = "*", mode = "all", randomSet = null;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function optHtml(it) {
    var opts = it.options || [];
    var ai = Number.isInteger(it.answerIndex) ? it.answerIndex
      : (String(it.answer || "").match(/^[1-9]$/) ? Number(it.answer) - 1 : -1);
    return opts.map(function (o, i) {
      return '<button class="exam-opt" data-opt="' + (i + 1) + '"' +
        (i === ai ? " data-correct" : "") + '>' +
        '<span class="n">' + (i + 1) + '</span>' +
        '<span class="t">' + esc(o) + "</span></button>";
    }).join("");
  }

  function answerLabel(it) {
    var ans = String(it.answer || "").trim();
    var ai = Number.isInteger(it.answerIndex) ? it.answerIndex : -1;
    if (ai < 0) return ans || "원문에 없음";
    var opt = (it.options || [])[ai] || "";
    return (ai + 1) + (opt ? " · " + opt : "");
  }

  function itemHtml(it) {
    var badge = esc(it.div) + (it.sub ? " · " + esc(it.sub) : (it.topic && it.topic !== "기타" ? " · " + esc(it.topic) : ""));
    var imgs = (it.images || []).map(function (src) {
      // 목록 페이지는 dist/ 루트에 있으므로 그림은 mobile/ 아래를 가리킨다.
      return '<img src="' + esc("mobile/" + String(src).replace(/^\/?assets\//, "assets/")) + '" alt="문제 그림" loading="lazy">';
    }).join("");
    var hasAns = !!String(it.answer || "").trim();
    var expl = it.explanation || "";
    return '<article class="exam-q" id="' + esc(it.id) + '" data-id="' + esc(it.id) + '"' +
      ' data-div="' + esc(it.div) + '" data-kind="' + esc(it.kind) + '" data-year="' + esc(it.year) + '"' +
      ' data-topic="' + esc(it.topic || "") + '">' +
      '<div class="exam-qhead"><span class="exam-badge">' + badge + '</span>' +
      '<span class="exam-qno">' + esc(it.qnum || "") + "</span></div>" +
      '<p class="exam-stem">' + esc(it.stem) + "</p>" +
      (imgs ? '<div class="exam-imgs">' + imgs + "</div>" : "") +
      (it.imageNote ? '<p class="exam-imgnote">' + esc(it.imageNote) + "</p>" : "") +
      '<div class="exam-opts">' + optHtml(it) + "</div>" +
      '<div class="exam-qfoot"><span>' + esc(it.year) + " / " + esc(it.kind) + "</span>" +
      (it.flags && it.flags.length ? '<span class="exam-flag">' + esc(it.flags.join(",")) + "</span>" : "") +
      "</div>" +
      '<details class="exam-reveal"><summary>정답' + (expl ? " · 해설" : "") + "</summary>" +
      '<div class="exam-ans"><p>정답 <b>' + (hasAns || Number.isInteger(it.answerIndex) ? esc(answerLabel(it)) : "원문에 없음") + "</b></p>" +
      (expl
        ? '<div class="exam-expl"><div class="exam-explhead">해설 <span class="exam-src">' + esc(it.exsrc || "원문") + "</span></div><p>" +
          esc(expl).replace(/\n/g, "<br>") + "</p></div>"
        : '<p class="exam-noexpl">해설 없음</p>') +
      "</div></details>" +
      '<p class="memo-preview" data-preview="' + esc(it.id) + '" hidden></p>' +
      '<div class="memowrap"><button class="casebtn" data-case="' + esc(it.id) + '">☆ 리뷰 케이스</button>' +
      '<button class="memobtn" data-memo="' + esc(it.id) + '">✎ 메모</button>' +
      '<div class="memobody" id="imemo-' + esc(it.id) + '" hidden>' +
      '<textarea class="memoinput" rows="3" placeholder="이 문제에 대한 메모 (자동 저장)"></textarea>' +
      '<div class="memostatus"></div></div></div></article>';
  }

  function cards() { return Array.prototype.slice.call(root.querySelectorAll(".exam-q")); }

  function matches(q) {
    return (kind === "*" || q.dataset.kind === kind) &&
           (div === "*" || q.dataset.div === div) &&
           (topic === "*" || q.dataset.topic === topic) &&
           (year === "*" || q.dataset.year === year);
  }

  function apply() {
    if (!loaded) return;
    var shown = cards().filter(matches);
    if (mode === "random" && randomSet) shown = shown.filter(function (q) { return randomSet[q.dataset.id]; });
    var set = {};
    shown.forEach(function (q) { set[q.dataset.id] = 1; });
    cards().forEach(function (q) { q.hidden = !set[q.dataset.id]; });
    document.getElementById("examCount").textContent = shown.length + "문항";
  }

  // 필터 목록은 빌드 때 구운 작은 메타(window.FM_EXAM_META)에서 만든다.
  // items.json(수 MB)은 Load 를 누를 때만 받는다.
  function buildFilters() {
    var divs = meta.divs || [];
    var years = meta.years || [];
    document.getElementById("examDivFilters").innerHTML =
      '<span class="filter-legend">대단원</span>' +
      '<button class="chip on" data-div="*">대단원 전체</button>' +
      divs.map(function (d) { return '<button class="chip" data-div="' + esc(d) + '">' + esc(d) + "</button>"; }).join("");
    document.getElementById("examYearFilters").innerHTML =
      '<button class="chip on" data-year="*">전체 연도</button>' +
      years.map(function (y) {
        var p = y.split("|");
        return '<button class="chip" data-year="' + esc(p[0]) + '" data-ykind="' + esc(p[1]) + '">' +
          esc(p[0]) + " " + (p[1] === "전문의시험" ? "기출" : "인트") + "</button>";
      }).join("");
    renderTopics("*");
  }

  // 대단원을 고르면 그 소단원 목록을 채운다.
  function renderTopics(division) {
    var box = document.getElementById("examTopicFilters");
    if (!box) return;
    var topics = (meta.topics && meta.topics[division]) || [];
    if (division === "*" || !topics.length) {
      box.innerHTML = "";
      box.hidden = true;
      box.style.display = "none";
      return;
    }
    box.innerHTML =
      '<span class="filter-legend">소단원</span>' +
      '<button class="chip on" data-topic="*">소단원 전체</button>' +
      topics.map(function (t) {
        return '<button class="chip" data-topic="' + esc(t) + '">' + esc(t) + "</button>";
      }).join("");
    box.hidden = false;
    box.style.display = "";
  }

  function setMode(m) {
    mode = m; randomSet = null;
    Array.prototype.forEach.call(document.querySelectorAll("#examModes .chip"), function (b) {
      b.classList.toggle("on", b.dataset.mode === m);
    });
    document.getElementById("examYearFilters").hidden = m !== "year";
    document.getElementById("examDivFilters").hidden = m !== "subject";
    document.getElementById("examYearFilters").style.display = m === "year" ? "" : "none";
    document.getElementById("examDivFilters").style.display = m === "subject" ? "" : "none";
    document.getElementById("examRandRow").hidden = m !== "random";
    if (m !== "subject") {
      var tb = document.getElementById("examTopicFilters");
      if (tb) { tb.hidden = true; tb.style.display = "none"; }
      topic = "*";
    } else if (div !== "*") {
      renderTopics(div);
    }
    if (m !== "all") { year = "*"; div = "*"; topic = "*"; }
    if (!loaded) return;
    if (m === "random") { runRandom(); return; }
    apply();
  }

  function runRandom() {
    if (!loaded) return;
    var pool = cards().filter(matches);
    if (!pool.length) { document.getElementById("examCount").textContent = "0문항"; return; }
    var input = document.getElementById("examRandN");
    var n = Math.max(1, Math.min(Number(input.value) || 20, pool.length));
    input.value = n;
    var arr = pool.slice();
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    var picked = arr.slice(0, n);
    picked.slice().reverse().forEach(function (q) { root.insertBefore(q, root.firstChild); });
    randomSet = {};
    picked.forEach(function (q) { randomSet[q.dataset.id] = 1; });
    apply();
    root.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function restore() {
    Object.keys(state.ans).forEach(function (id) {
      var card = document.getElementById(id);
      if (!card) return;
      var a = state.ans[id];
      var btn = card.querySelector('.exam-opt[data-opt="' + a.picked + '"]');
      var corr = card.querySelector(".exam-opt[data-correct]");
      if (btn) btn.classList.add("picked");
      if (btn && !a.correct) btn.classList.add("wrong");
      if (corr) corr.classList.add("is-correct");
    });
  }

  root.addEventListener("click", function (e) {
    var btn = e.target.closest(".exam-opt");
    if (!btn) return;
    var card = btn.closest(".exam-q");
    var corr = card.querySelector(".exam-opt[data-correct]");
    var ok = !!corr && btn === corr;
    Array.prototype.forEach.call(card.querySelectorAll(".exam-opt"), function (o) {
      o.classList.remove("picked", "wrong", "is-correct");
    });
    btn.classList.add("picked");
    if (!ok) btn.classList.add("wrong");
    if (corr) corr.classList.add("is-correct");
    state.ans[card.dataset.id] = { picked: btn.dataset.opt, correct: ok };
    save();
    var rev = card.querySelector("details.exam-reveal");
    if (rev) rev.open = true;
  });

  var viewUser = null, viewCaseIds = [];

  /* 메모 미리보기 — 접힌 카드에서도 메모가 보이게 한다 (모바일과 동일). */
  function syncMemoPreview(id) {
    var text = window.FMMemo ? (FMMemo.get(id) || "") : "";
    Array.prototype.forEach.call(document.querySelectorAll('.exam-q[data-id="' + id + '"]'), function (q) {
      var pv = q.querySelector(".memo-preview");
      if (!pv) return;
      if (text) {
        pv.textContent = "📝 " + String(text).replace(/\s+/g, " ").slice(0, 120);
        pv.hidden = false;
      } else {
        pv.textContent = "";
        pv.hidden = true;
      }
    });
    Array.prototype.forEach.call(document.querySelectorAll('.memobtn[data-memo="' + id + '"]'), function (b) {
      b.classList.toggle("has-memo", !!text);
    });
  }

  /* 지금 보고 있는 케이스 집합 — 내 리뷰 또는 다른 사용자의 리뷰. */
  function markedSet() {
    var set = {};
    if (viewUser) {
      viewCaseIds.forEach(function (id) { set[id] = 1; });
    } else if (window.FMMemo) {
      set = FMMemo.getCases();
    }
    return set;
  }

  function syncAllCaseBtns() {
    var cc = markedSet();
    Array.prototype.forEach.call(document.querySelectorAll(".casebtn"), function (b) {
      var on = !!cc[b.dataset.case];
      b.classList.toggle("on", on);
      b.textContent = on ? "★ 리뷰 케이스" : "☆ 리뷰 케이스";
    });
  }

  function caseOnly(on) {
    if (!loaded) return;
    var ids = viewUser ? viewCaseIds : Object.keys(window.FMMemo ? FMMemo.getCases() : {});
    var set = {};
    ids.forEach(function (id) { set[id] = 1; });
    Array.prototype.forEach.call(root.querySelectorAll(".exam-q"), function (q) {
      if (!on) { q.hidden = false; return; }
      q.hidden = !set[q.dataset.id];
    });
    document.getElementById("examCount").textContent = on ? ids.length + "문항" : cards().length + "문항";
    syncAllCaseBtns();
  }

  /* 리뷰 케이스 도구모음 */
  function mountCaseTools() {
    var bar = document.querySelector(".exam-toolbar");
    if (!bar || document.getElementById("caseTools")) return;
    var box = document.createElement("div");
    box.id = "caseTools";
    box.className = "casetools";
    box.innerHTML =
      '<span class="uidlabel">내 ID</span>' +
      '<input id="ixUid" class="uidinput" type="text" maxlength="40">' +
      '<button class="chip" id="ixUidSave">등록</button>' +
      '<button class="chip" id="ixLoad">다른 사용자</button>' +
      '<button class="chip" id="ixMine">내 리뷰만</button>' +
      '<span class="uidmsg" id="ixMsg"></span>' +
      '<div class="rvusers" id="ixUsers"></div>';
    bar.parentNode.insertBefore(box, bar);
    var uidIn = document.getElementById("ixUid");
    uidIn.value = window.FMMemo ? FMMemo.uid() : "";

    document.getElementById("ixUidSave").onclick = async function () {
      var r = FMMemo.setUid(uidIn.value);
      var msg = document.getElementById("ixMsg");
      if (!r.ok) { msg.textContent = r.reason; return; }
      msg.textContent = "등록됨 · " + r.path;
      uidIn.value = FMMemo.uid();
      await FMMemo.pull();
      viewUser = null; viewCaseIds = [];
      caseOnly(true);
    };
    document.getElementById("ixMine").onclick = function () {
      viewUser = null; viewCaseIds = [];
      caseOnly(true);
    };
    document.getElementById("ixLoad").onclick = async function () {
      var msg = document.getElementById("ixMsg");
      msg.textContent = "불러오는 중…";
      var res = await FMMemo.listUsers();
      if (!res.ok) { msg.textContent = res.reason; return; }
      msg.textContent = res.users.length + "명";
      var boxU = document.getElementById("ixUsers");
      boxU.innerHTML = res.users.length
        ? res.users.map(function (u) {
            return '<button class="chip rvuser-chip" data-ixuser="' + esc(u) + '">' + esc(u) + "</button>";
          }).join("")
        : '<span class="uidmsg">아직 등록된 사용자가 없습니다.</span>';
    };
    box.addEventListener("click", async function (e) {
      var u = e.target.closest("[data-ixuser]");
      if (!u) return;
      var msg = document.getElementById("ixMsg");
      var who = u.dataset.ixuser;
      msg.textContent = who + " 불러오는 중…";
      var res = await FMMemo.fetchUserCases(who);
      if (!res.ok) { msg.textContent = res.reason; return; }
      viewUser = who;
      viewCaseIds = res.cases.slice();
      msg.textContent = who + " · " + viewCaseIds.length + "문항";
      caseOnly(true);
    });
  }

  root.addEventListener("click", function (e) {
    var c = e.target.closest(".casebtn");
    if (c) {
      var on = window.FMMemo ? FMMemo.toggleCase(c.dataset.case) : false;
      Array.prototype.forEach.call(document.querySelectorAll('.casebtn[data-case="' + c.dataset.case + '"]'), function (b) {
        b.classList.toggle("on", on);
        b.textContent = on ? "★ 리뷰 케이스" : "☆ 리뷰 케이스";
      });
      return;
    }
    var b = e.target.closest(".memobtn");
    if (!b) return;
    var box = document.getElementById("imemo-" + b.dataset.memo);
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) {
      var ta = box.querySelector(".memoinput");
      if (ta && !ta.value) ta.value = (window.FMMemo ? FMMemo.get(b.dataset.memo) : "");
      if (ta) ta.focus();
    }
  });

  root.addEventListener("input", function (e) {
    var ta = e.target.closest(".memoinput");
    if (!ta) return;
    var id = ta.closest(".memobody").id.replace(/^imemo-/, "");
    ta.dataset.dirty = "1";
    if (window.FMMemo) FMMemo.set(id, ta.value);
    syncMemoPreview(id);
    var st = ta.parentNode.querySelector(".memostatus");
    if (st) {
      st.textContent = ta.value.trim() ? "저장됨" : "지움";
      clearTimeout(st._t);
      st._t = setTimeout(function () { st.textContent = ""; }, 1200);
    }
    var btn = document.querySelector('.memobtn[data-memo="' + id + '"]');
    if (btn) btn.classList.toggle("has-memo", !!ta.value.trim());
  });

  document.addEventListener("click", function (e) {
    var m = e.target.closest("#examModes .chip");
    if (m) setMode(m.dataset.mode);
    var d = e.target.closest("#examDivFilters .chip");
    if (d) {
      div = d.dataset.div;
      topic = "*";
      Array.prototype.forEach.call(document.querySelectorAll("#examDivFilters .chip"), function (x) {
        x.classList.toggle("on", x === d);
      });
      renderTopics(div);
      apply();
    }
    var t = e.target.closest("#examTopicFilters .chip");
    if (t) {
      topic = t.dataset.topic;
      Array.prototype.forEach.call(document.querySelectorAll("#examTopicFilters .chip"), function (x) {
        x.classList.toggle("on", x === t);
      });
      apply();
    }
    var y = e.target.closest("#examYearFilters .chip");
    if (y) {
      year = y.dataset.year;
      kind = y.dataset.ykind || "*";
      Array.prototype.forEach.call(document.querySelectorAll("#examYearFilters .chip"), function (x) {
        x.classList.toggle("on", x === y);
      });
      apply();
    }
    if (e.target.closest("#examRandGo")) runRandom();
  });

  function renderGate() {
    var n = meta.count ? meta.count.toLocaleString("en-US") + "문항" : "문항";
    root.innerHTML =
      '<div class="exam-gate">' +
      '<p class="exam-gate-title">' + n + '이 아직 메모리에 올라가지 않았습니다</p>' +
      '<p class="exam-gate-body">위에서 <b>내 ID</b>와 <b>전체 · 연도별 · 과목별 · 랜덤 N개</b> 중 하나를 고른 뒤 ' +
      '<b>문제 Load</b>를 누르면 그때 문항을 내려받습니다. 처음부터 전부 그리지 않아 첫 화면이 가볍습니다.</p>' +
      '</div>';
    var count = document.getElementById("examCount");
    if (count) count.textContent = n + " · Load 대기";
  }

  function loadItems() {
    if (loaded || root.dataset.loading) return;
    root.dataset.loading = "1";
    var btn = document.getElementById("examLoad");
    if (btn) { btn.disabled = true; btn.textContent = "불러오는 중…"; }
    var count = document.getElementById("examCount");
    if (count) count.textContent = "문항 내려받는 중…";
    fetch("mobile/items.json", { cache: "force-cache" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        items = data;
        root.innerHTML = items.map(itemHtml).join("");
        loaded = true;
        delete root.dataset.loading;
        if (btn) { btn.disabled = false; btn.textContent = "다시 Load"; }
        restore();
        if (window.FMMemo) {
          var mm = FMMemo.all();
          Object.keys(mm).forEach(function (id) {
            var box = document.getElementById("imemo-" + id);
            if (!box) return;
            var ta = box.querySelector(".memoinput");
            if (ta) ta.value = (mm[id] && mm[id].text) || "";
            syncMemoPreview(id);
          });
          syncAllCaseBtns();
          FMMemo.onChange(function () {
            // 다른 기기에서 들어온 메모·케이스도 즉시 반영한다.
            var again = FMMemo.all();
            Object.keys(again).forEach(function (id) {
              syncMemoPreview(id);
              var box = document.getElementById("imemo-" + id);
              if (!box) return;
              var ta = box.querySelector(".memoinput");
              // 입력 중인 값을 덮지 않는다.
              if (ta && !ta.dataset.dirty) ta.value = (again[id] && again[id].text) || "";
            });
            syncAllCaseBtns();
          });
          var uidEl = document.getElementById("memoUid");
          if (uidEl) uidEl.textContent = FMMemo.uid();
          var impEl = document.getElementById("memoImportLegacy");
          if (impEl) {
            impEl.onclick = async function () {
              impEl.disabled = true;
              var res = await FMMemo.importLegacy();
              impEl.disabled = false;
              impEl.textContent = res.ok ? "가져옴 " + res.added + "건" : "가져오기 실패";
              setTimeout(function () { impEl.textContent = "공용 파일에서 가져오기"; }, 3000);
            };
          }
          FMMemo.pull();
        }
        if (mode === "random") runRandom(); else apply();
      })
      .catch(function () {
        delete root.dataset.loading;
        loaded = false;
        if (btn) { btn.disabled = false; btn.textContent = "문제 Load"; }
        root.innerHTML = '<p class="empty">문항 데이터를 불러오지 못했습니다. 빌드가 끝났는지 확인하세요.</p>';
      });
  }

  function bootExam() {
    buildFilters();
    renderGate();
    mountCaseTools();
    var loadBtn = document.getElementById("examLoad");
    if (loadBtn) loadBtn.addEventListener("click", loadItems);
    if (window.FMMemo) {
      var uidEl = document.getElementById("memoUid");
      if (uidEl) uidEl.textContent = FMMemo.uid();
    }
    setMode("all");
  }

  bootExam();
})();
