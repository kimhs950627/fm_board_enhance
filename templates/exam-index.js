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
  // 세 필터는 서로 독립이다 — 각각 0개(전체) 이상 고를 수 있고, 함께 걸린다.
  var divSel = {}, topicSel = {}, yearSel = {};
  var randomOn = false, randomSet = null;

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /* 문제·해설의 마크다운 표를 진짜 표로 그린다(mobile-client.js 와 같은 규칙).
   * `|` 가 둘 이상인 줄이 둘 이상 이어지면 표, 첫 줄은 머리행, `---` 줄은 버린다. */
  function isTableRow(line) {
    return (String(line).match(/\|/g) || []).length >= 2;
  }
  function tableCells(line) {
    return String(line).trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(function (c) { return c.trim(); });
  }
  function tableHtml(rows) {
    var shaped = rows.filter(function (cells) {
      return !cells.every(function (c) { return /^:?-{2,}:?$/.test(c); });
    });
    if (!shaped.length) return "";
    var head = shaped[0], body = shaped.slice(1);
    var cell = function (tag, text) { return "<" + tag + ">" + text + "</" + tag + ">"; };
    return '<div class="mdtable"><table>' +
      "<thead><tr>" + head.map(function (t) { return cell("th", t); }).join("") + "</tr></thead>" +
      (body.length ? "<tbody>" + body.map(function (r) {
        return "<tr>" + r.map(function (t) { return cell("td", t); }).join("") + "</tr>";
      }).join("") + "</tbody>" : "") +
      "</table></div>";
  }
  function inlineMd(line) {
    return line
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  }
  function mdHtml(text) {
    var lines = esc(text).replace(/\r/g, "").split("\n");
    var out = [];
    for (var i = 0; i < lines.length; i += 1) {
      if (!isTableRow(lines[i])) {
        var line = lines[i];
        var heading = line.match(/^#{1,6}\s+(.+)$/);
        if (heading) out.push('<strong class="md-heading">' + inlineMd(heading[1]) + '</strong>');
        else out.push(inlineMd(line));
        continue;
      }
      var rows = [];
      while (i < lines.length && isTableRow(lines[i])) { rows.push(tableCells(lines[i])); i += 1; }
      i -= 1;
      if (rows.length >= 2) out.push(tableHtml(rows));
      else out.push(rows[0] ? rows[0].join(" | ") : "");
    }
    return out.join("\n").replace(/\n/g, "<br>");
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

  function answerText(it) {
    var ans = String(it.answer || "").trim();
    var ai = Number.isInteger(it.answerIndex) ? it.answerIndex : -1;
    if (ai < 0) return ans || "원문에 없음";
    var opt = (it.options || [])[ai] || "";
    return (ai + 1) + (opt ? " · " + opt : "");
  }

  function answerLabel(it) {
    var ans = String(it.answer || "").trim();
    var ai = Number.isInteger(it.answerIndex) ? it.answerIndex : -1;
    if (ai < 0) return ans || "원문에 없음";
    var opt = (it.options || [])[ai] || "";
    return (ai + 1) + (opt ? " · " + opt : "");
  }

  function inferredLabel(it) {
    var ans = String(it.answerInferred || it.answer_inferred || "").trim();
    if (!ans) return "";
    var ai = /^[1-9]$/.test(ans) ? Number(ans) - 1 : -1;
    if (ai >= 0 && ai < (it.options || []).length) {
      var opt = (it.options || [])[ai] || "";
      return (ai + 1) + (opt ? " · " + opt : "");
    }
    return ans;
  }

  function itemHtml(it) {
    var badge = esc(it.div) + (it.sub ? " · " + esc(it.sub) : (it.topic && it.topic !== "기타" ? " · " + esc(it.topic) : ""));
    var imgs = (it.images || []).map(function (src) {
      // 목록 페이지는 dist/ 루트에 있으므로 그림은 mobile/ 아래를 가리킨다.
      return '<img src="' + esc("mobile/" + String(src).replace(/^\/?assets\//, "assets/")) + '" alt="문제 그림" loading="lazy">';
    }).join("");
    var explImgs = (it.explanationImages || []).map(function (src) {
      return '<img src="' + esc("mobile/" + String(src).replace(/^\/?assets\//, "assets/")) + '" alt="해설 그림" loading="lazy">';
    }).join("");
    var hasAns = !!String(it.answer || "").trim();
    var expl = it.explanation || "";
    var cats = (it.cats && it.cats.length) ? it.cats : [{ div: it.div, topic: it.topic }];
    var divs = Array.from(new Set(cats.map(function (c) { return c.div; })));
    var topics = Array.from(new Set(cats.map(function (c) { return c.topic; })));
    return '<article class="exam-q" id="' + esc(it.id) + '" data-id="' + esc(it.id) + '"' +
      ' data-div="' + esc(it.div) + '" data-divs="' + esc(divs.join("|")) + '"' +
      ' data-kind="' + esc(it.kind) + '" data-year="' + esc(it.year) + '"' +
      ' data-topic="' + esc(it.topic || "") + '" data-topics="' + esc(topics.join("|")) + '">' +
      '<div class="exam-qhead"><span class="exam-badge">' + badge + '</span>' +
      '<span class="exam-qno">' + esc(it.qnum || "") + "</span></div>" +
      '<div class="exam-stem">' + mdHtml(it.stem) + "</div>" +
      (imgs ? '<div class="exam-imgs">' + imgs + "</div>" : "") +
      (it.imageNote ? '<p class="exam-imgnote">' + esc(it.imageNote) + "</p>" : "") +
      '<div class="exam-opts">' + optHtml(it) + "</div>" +
      '<div class="exam-qfoot"><span>' + esc(it.year) + " / " + esc(it.kind) + "</span>" +
      (it.flags && it.flags.length ? '<span class="exam-flag">' + esc(it.flags.join(",")) + "</span>" : "") +
      "</div>" +
      '<details class="exam-reveal"><summary>정답' + (expl ? " · 해설" : "") + "</summary>" +
      '<div class="exam-ans"><p>정답 <b>' + (hasAns || Number.isInteger(it.answerIndex) ? esc(answerLabel(it)) : "원문에 없음") + "</b></p>" +
      (inferredLabel(it) ? '<p class="exam-inferred"><span>추론 정답</span> <b>' + esc(inferredLabel(it)) + "</b></p>" : "") +
      (expl
        ? '<div class="exam-expl"><div class="exam-explhead">해설 <span class="exam-src">' + esc(it.exsrc || "원문") + "</span></div><div class=\"exam-explbody\">" +
          mdHtml(expl) + "</div>" + (explImgs ? '<div class=\"exam-imgs exam-explimgs\">' + explImgs + "</div>" : "") + "</div>"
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

  function anySel(sel) {
    for (var k in sel) { if (sel[k]) return true; }
    return false;
  }

  function selected(sel) {
    return Object.keys(sel).filter(function (k) { return sel[k]; });
  }

  function yearKey(q) { return q.dataset.year + "|" + q.dataset.kind; }

  function matches(q) {
    if (anySel(divSel) && !(q.dataset.divs || q.dataset.div || "").split("|").some(function (d) { return divSel[d]; })) return false;
    if (anySel(topicSel) && !(q.dataset.topics || q.dataset.topic || "").split("|").some(function (t) { return topicSel[t]; })) return false;
    if (anySel(yearSel) && !yearSel[yearKey(q)]) return false;
    return true;
  }

  function apply() {
    if (!loaded) return;
    var pool = cards().filter(matches);
    var shown = pool;
    if (randomOn && randomSet) {
      shown = pool.filter(function (q) { return randomSet[q.dataset.id]; });
    }
    var set = {};
    shown.forEach(function (q) { set[q.dataset.id] = 1; });
    cards().forEach(function (q) { q.hidden = !set[q.dataset.id]; });
    document.getElementById("examCount").textContent = randomOn
      ? pool.length + "문항 중 " + shown.length + "개 (랜덤)"
      : pool.length + "문항";
  }

  function syncChips(sel, boxSel) {
    Array.prototype.forEach.call(document.querySelectorAll(boxSel + " .chip"), function (b) {
      var on;
      if (b.dataset.div != null) {
        on = b.dataset.div === "*" ? !anySel(sel) : !!sel[b.dataset.div];
      } else if (b.dataset.topic != null) {
        on = b.dataset.topic === "*" ? !anySel(sel) : !!sel[b.dataset.topic];
      } else {
        var k = b.dataset.year === "*" ? "*" : b.dataset.year + "|" + (b.dataset.ykind || "");
        on = k === "*" ? !anySel(sel) : !!sel[k];
      }
      b.classList.toggle("on", on);
    });
  }

  // 필터 목록은 빌드 때 구운 작은 메타(window.FM_EXAM_META)에서 만든다.
  // items.json(수 MB)은 Load 를 누를 때만 받는다.
  function buildFilters() {
    var divs = meta.divs || [];
    var years = meta.years || [];
    document.getElementById("examDivFilters").innerHTML =
      '<span class="filter-legend">대단원</span>' +
      '<button class="chip" data-div="*">대단원 전체</button>' +
      divs.map(function (d) { return '<button class="chip" data-div="' + esc(d) + '">' + esc(d) + "</button>"; }).join("");
    document.getElementById("examYearFilters").innerHTML =
      '<span class="filter-legend">연도</span>' +
      '<button class="chip" data-year="*">전체 연도</button>' +
      years.map(function (y) {
        var p = y.split("|");
        return '<button class="chip" data-year="' + esc(p[0]) + '" data-ykind="' + esc(p[1]) + '">' +
          esc(p[0]) + " " + (p[1] === "전문의시험" ? "기출" : "인트") + "</button>";
      }).join("");
    syncChips(divSel, "#examDivFilters");
    syncChips(yearSel, "#examYearFilters");
    renderTopics();
  }

  // 대단원이 하나라도 골라져 있으면, 고른 대단원들의 소단원을 합쳐서 보여준다.
  function renderTopics() {
    var box = document.getElementById("examTopicFilters");
    if (!box) return;
    var ds = selected(divSel);
    if (!ds.length) {
      topicSel = {};
      box.innerHTML = "";
      box.hidden = true;
      box.style.display = "none";
      return;
    }
    var seen = {}, topics = [];
    ds.forEach(function (d) {
      ((meta.topics && meta.topics[d]) || []).forEach(function (t) {
        if (!seen[t]) { seen[t] = 1; topics.push(t); }
      });
    });
    // 고른 대단원이 바뀌어 사라진 소단원은 선택에서 뺀다.
    Object.keys(topicSel).forEach(function (t) { if (!seen[t]) delete topicSel[t]; });
    box.innerHTML =
      '<span class="filter-legend">소단원</span>' +
      '<button class="chip" data-topic="*">소단원 전체</button>' +
      topics.map(function (t) {
        return '<button class="chip" data-topic="' + esc(t) + '">' + esc(t) + "</button>";
      }).join("");
    syncChips(topicSel, "#examTopicFilters");
    box.hidden = false;
    box.style.display = "";
  }

  // 필터가 바뀌면 다시 그린다. 랜덤이 켜져 있으면 새 조건 안에서 다시 뽑는다.
  function refreshRandom() {
    if (randomOn) { runRandom(); return; }
    apply();
  }

  function runRandom() {
    if (!loaded) return;
    var pool = cards().filter(matches);
    var input = document.getElementById("examRandN");
    if (!pool.length) {
      randomSet = {};
      apply();
      return;
    }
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
  }

  function resetFilters() {
    divSel = {}; topicSel = {}; yearSel = {};
    randomOn = false; randomSet = null;
    var on = document.getElementById("examRandOn");
    if (on) on.checked = false;
    var row = document.getElementById("examRandRow");
    if (row) { row.hidden = true; row.style.display = "none"; }
    syncChips(divSel, "#examDivFilters");
    syncChips(yearSel, "#examYearFilters");
    renderTopics();
    apply();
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
    var d = e.target.closest("#examDivFilters .chip");
    if (d) {
      var dv = d.dataset.div;
      if (dv === "*") {
        divSel = {};
      } else if (divSel[dv]) {
        delete divSel[dv];
      } else {
        divSel[dv] = 1;
      }
      syncChips(divSel, "#examDivFilters");
      renderTopics();
      refreshRandom();
      return;
    }
    var t = e.target.closest("#examTopicFilters .chip");
    if (t) {
      var tv = t.dataset.topic;
      if (tv === "*") {
        topicSel = {};
      } else if (topicSel[tv]) {
        delete topicSel[tv];
      } else {
        topicSel[tv] = 1;
      }
      syncChips(topicSel, "#examTopicFilters");
      refreshRandom();
      return;
    }
    var y = e.target.closest("#examYearFilters .chip");
    if (y) {
      var yv = y.dataset.year;
      if (yv === "*") {
        yearSel = {};
      } else {
        var key = yv + "|" + (y.dataset.ykind || "");
        if (yearSel[key]) delete yearSel[key]; else yearSel[key] = 1;
      }
      syncChips(yearSel, "#examYearFilters");
      refreshRandom();
      return;
    }
    if (e.target.closest("#examReset")) { resetFilters(); return; }
    if (e.target.closest("#examRandGo")) { if (randomOn) runRandom(); return; }
  });

  document.addEventListener("change", function (e) {
    if (e.target.closest("#examRandN")) {
      if (randomOn) runRandom();
      return;
    }
    if (!e.target.closest("#examRandOn")) return;
    randomOn = !!e.target.checked;
    randomSet = null;
    var row = document.getElementById("examRandRow");
    if (row) { row.hidden = !randomOn; row.style.display = randomOn ? "" : "none"; }
    if (randomOn) runRandom(); else apply();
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
    // 예전에는 cache:"force-cache" 였다 — 브라우저가 오래된 items.json 을 계속 쓰면
    // 정답을 복원하기 전 판이 남아 "정답 원문에 없음"이 그대로 보였다(폰은 ?v= 로 항상 새로 받는다).
    // 매번 재검증하고, 그래도 남는 캐시를 피하려고 판 번호를 붙인다.
    fetch("mobile/items.json?v=" + Date.now(), { cache: "no-cache" })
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
        if (randomOn) runRandom(); else apply();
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
    var randOn = document.getElementById("examRandOn");
    if (randOn) randOn.checked = randomOn;
  }

  bootExam();
})();
