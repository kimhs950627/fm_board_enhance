/* fm_board_enhance — 폰 교재 클라이언트
 * items.json 을 받아 문제를 그리고, 모드(전체·연도별·과목별·랜덤N)를 처리한다.
 * 정답·해설은 접힌 상태로 두고, 고른 보기만 즉시 채점한다.
 */
(function () {
  "use strict";

  const STATE_KEY = "fm_mobile_v1";
  let state = {};
  try { state = JSON.parse(localStorage.getItem(STATE_KEY) || "{}"); } catch (e) { state = {}; }
  state.ans = state.ans || {};

  const save = () => { try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (e) {} };

  let ITEMS = [];
  const byId = new Map();

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  /* ---------- 본문 표 ----------
   * 문제·해설에 붙은 마크다운 표를 진짜 표로 그린다.
   *   | | A | B |        →  첫 줄이 머리행
   *   | --- | --- | ---  →  구분선은 버린다
   * `|` 가 두 개 이상인 줄이 둘 이상 이어지면 표로 본다(한 줄짜리는 글자 그대로).
   */
  function isTableRow(line) {
    return (String(line).match(/\|/g) || []).length >= 2;
  }
  function tableCells(line) {
    return String(line).trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
  }
  function tableHtml(rows) {
    const shaped = rows.filter(cells => !cells.every(c => /^:?-{2,}:?$/.test(c)));
    if (!shaped.length) return "";
    const head = shaped[0];
    const body = shaped.slice(1);
    const cell = (tag, text) => "<" + tag + ">" + text + "</" + tag + ">";
    return '<div class="mdtable"><table>' +
      "<thead><tr>" + head.map(t => cell("th", t)).join("") + "</tr></thead>" +
      (body.length ? "<tbody>" + body.map(r => "<tr>" + r.map(t => cell("td", t)).join("") + "</tr>").join("") + "</tbody>" : "") +
      "</table></div>";
  }
  /* 글자 → HTML. 표는 <table>, 나머지 줄바꿈은 <br>. */
  function inlineMd(line) {
    return line
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  }
  function mdHtml(text) {
    const lines = esc(text).replace(/\r/g, "").split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!isTableRow(lines[i])) {
        const line = lines[i];
        const heading = line.match(/^#{1,6}\s+(.+)$/);
        if (heading) out.push('<strong class="md-heading">' + inlineMd(heading[1]) + '</strong>');
        else out.push(inlineMd(line));
        continue;
      }
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) { rows.push(tableCells(lines[i])); i += 1; }
      i -= 1;
      if (rows.length >= 2) out.push(tableHtml(rows));
      else out.push(rows[0] ? rows[0].join(" | ") : "");
    }
    return out.join("\n").replace(/\n/g, "<br>");
  }

  /* ---------- 탭 ---------- */
  const TITLES = { concept: "개념", quiz: "문제", review: "리뷰 케이스", wrong: "오답", search: "검색" };
  let currentPanel = "concept";
  function showPanel(name) {
    currentPanel = name;
    $$(".panel").forEach(p => p.classList.toggle("on", p.id === "panel-" + name));
    $$(".tab").forEach(t => t.setAttribute("aria-selected", String(t.dataset.panel === name)));
    $("#mobTitle").textContent = TITLES[name] || "";
    if (name !== "quiz") $("#mobProgress").textContent = "";
    if (name === "wrong") renderWrong();
    if (name === "review") renderReview();
    window.scrollTo(0, 0);
  }

  /* ---------- 개념 탭 ---------- */
  let currentDiv = null, currentTopic = null, conceptTab = "concept";

  function setConceptView() {
    $$(".concept-block").forEach(b => {
      const on = b.dataset.div === currentDiv && !currentTopic;
      b.hidden = !on;
      b.style.display = on ? "block" : "none";
    });
    const frame = $("#conceptFrame");
    const fOn = !!(currentDiv && currentTopic && conceptTab === "concept");
    frame.hidden = !fOn;
    frame.style.display = fOn ? "block" : "none";
    const list = $("#divList");
    const showList = !currentDiv;
    list.hidden = !showList;
    list.style.display = showList ? "" : "none";
    const sb = $("#divSearch").parentNode;
    sb.hidden = !showList;
    sb.style.display = showList ? "" : "none";
    const hp = $("#homeProgress");
    if (hp) { hp.hidden = !showList; hp.style.display = showList ? "" : "none"; }
    $("#topicBar").hidden = !currentTopic;
    $("#topicBar").style.display = currentTopic ? "flex" : "none";
    $("#topicQuiz").hidden = !(currentTopic && conceptTab === "quiz");
    $("#topicQuiz").style.display = (currentTopic && conceptTab === "quiz") ? "block" : "none";
    $$("#topicTabs .ttab").forEach(b =>
      b.setAttribute("aria-selected", String(b.dataset.ttab === conceptTab)));
    $("#conceptBody").innerHTML = currentDiv && !currentTopic
      ? '<button class="chip" id="backDiv">← 대단원 목록</button>'
      : (currentTopic ? '<button class="chip" id="backTopic">← 소단원 목록</button>' : "");
    const b1 = $("#backDiv");
    if (b1) b1.onclick = () => { currentDiv = null; currentTopic = null; $("#mobTitle").textContent = "개념"; setConceptView(); };
    const b2 = $("#backTopic");
    if (b2) b2.onclick = () => { currentTopic = null; $("#mobTitle").textContent = currentDiv; setConceptView(); window.scrollTo(0, 0); };
  }

  function showDivision(div) {
    currentDiv = div;
    currentTopic = null;
    conceptTab = "concept";
    $("#mobTitle").textContent = div;
    setConceptView();
    window.scrollTo(0, 0);
  }

  function showTopic(div, topic, anchor) {
    currentDiv = div;
    currentTopic = topic;
    conceptTab = "concept";
    $("#mobTitle").textContent = topic;
    // dist/base/<대단원>.html 은 매일 밤 다시 빌드된다 — 그 파일을 그대로 띄운다.
    const url = "../base/" + encodeURIComponent(div) + ".html" + (anchor ? "#" + anchor : "");
    const fr = $("#conceptIframe");
    fr.src = url;
    // iframe 안 형광펜 도구막대는 부모 화면을 가린다 → 숨긴다
    fr.onload = () => {
      try {
        const d = fr.contentDocument;
        if (!d) return;
        const st = d.createElement("style");
        st.textContent = ".fmhl-bar{display:none !important} html.fmhl-on{--fmhl-h:0px !important;overflow:hidden !important} html.fmhl-on body,html.fmqn-on:not(.fmhl-on) body{height:calc(100dvh - var(--fmqn-h,0px)) !important;overflow-y:auto !important;overflow-x:hidden !important} .sheet{padding-bottom:28px !important;border:0 !important}";
        d.head.appendChild(st);
      } catch (e) {}
    };
    renderTopicQuiz(div, topic);
    setConceptView();
    window.scrollTo(0, 0);
  }

  /* 소단원 문제 목록 — 같은 대단원·소단원으로 분류된 문항만 */
  function renderTopicQuiz(div, topic) {
    flushDirtyMemos();
    const box = $("#topicQuiz");
    const hit = ITEMS.filter(it => {
      const cats = it.cats && it.cats.length ? it.cats : [{ div: it.div, topic: it.topic }];
      return cats.some(c => c.div === div && c.topic === topic);
    });
    if (!hit.length) {
      box.innerHTML = '<div class="empty-state">이 소단원으로 분류된 문항이 아직 없습니다.</div>';
      return;
    }
    box.innerHTML = '<p class="qcount">' + hit.length + '문항</p>' + hit.map(itemHtml).join("");
    restore();
    restoreMemo();
  }

  /* ---------- 문제 렌더 ---------- */
  const KIND_SHORT = k => (k === "전문의시험" ? "기출" : "인트");

  function optionHtml(it) {
    const opts = it.options || [];
    const ai = Number.isInteger(it.answerIndex) ? it.answerIndex
      : (String(it.answer || "").match(/^[1-9]$/) ? Number(it.answer) - 1 : -1);
    return opts.map((o, i) => {
      const corr = i === ai ? " data-correct" : "";
      return '<button class="opt" data-opt="' + (i + 1) + '"' + corr + '>' +
        '<span class="on">' + (i + 1) + '</span>' +
        '<span class="ot">' + esc(o) + '</span></button>';
    }).join("");
  }

  function answerLabel(it) {
    const ans = String(it.answer || "").trim();
    const ai = Number.isInteger(it.answerIndex) ? it.answerIndex : -1;
    if (ai < 0) return ans || "원문에 없음";
    const opt = (it.options || [])[ai] || "";
    return (ai + 1) + (opt ? " · " + opt : "");
  }

  function inferredLabel(it) {
    const ans = String(it.answerInferred || it.answer_inferred || "").trim();
    if (!ans) return "";
    const ai = /^[1-9]$/.test(ans) ? Number(ans) - 1 : -1;
    if (ai >= 0 && ai < (it.options || []).length) {
      const opt = (it.options || [])[ai] || "";
      return (ai + 1) + (opt ? " · " + opt : "");
    }
    return ans;
  }

  function itemHtml(it) {
    const badge = esc(it.div) + (it.sub ? " · " + esc(it.sub) : (it.topic && it.topic !== "기타" ? " · " + esc(it.topic) : ""));
    const imgs = (it.images || []).map(src =>
      '<img class="qimg" src="' + esc(src) + '" alt="문제 그림" loading="lazy">').join("");
    const explImgs = (it.explanationImages || []).map(src =>
      '<img class="qimg" src="' + esc(src) + '" alt="해설 그림" loading="lazy">').join("");
    const hasAns = Boolean(String(it.answer || "").trim());
    const expl = it.explanation || "";
    const divs = (it.divs && it.divs.length ? it.divs : (it.cats && it.cats.length ? it.cats.map(c => c.div) : [it.div]));
    const topics = (it.topics && it.topics.length ? it.topics : (it.cats && it.cats.length ? it.cats.map(c => c.topic) : [it.topic]));
    return '<article class="q" data-id="' + esc(it.id) + '"' +
      ' data-div="' + esc(it.div) + '"' +
      ' data-divs="' + esc(Array.from(new Set(divs)).join("|")) + '"' +
      ' data-topics="' + esc(Array.from(new Set(topics)).join("|")) + '"' +
      ' data-kind="' + esc(it.kind) + '"' +
      ' data-year="' + esc(it.year) + '">' +
      '<div class="qhead"><span class="qbadge">' + badge + '</span>' +
      '<span class="qno">' + esc(it.qnum || "") + '</span></div>' +
      '<div class="stem">' + mdHtml(it.stem) + '</div>' +
      (imgs ? '<div class="qimgs">' + imgs + '</div>' : "") +
      (it.imageNote ? '<p class="imgnote">' + esc(it.imageNote) + '</p>' : "") +
      '<div class="opts">' + optionHtml(it) + '</div>' +
      '<div class="qfoot"><span class="src">' + esc(it.year) + " / " + esc(it.kind) + '</span>' +
      (it.flags && it.flags.length ? '<span class="flag">' + esc(it.flags.join(",")) + '</span>' : "") +
      '</div>' +
      '<details class="reveal"><summary>정답' + (expl ? " · 해설" : "") + '</summary>' +
      '<div class="ansbox"><p class="ans">정답 <b>' + (hasAns || Number.isInteger(it.answerIndex) ? esc(answerLabel(it)) : "원문에 없음") + '</b></p>' +
      (inferredLabel(it) ? '<p class="ans inferred"><span>추론 정답</span> <b>' + esc(inferredLabel(it)) + '</b></p>' : '') +
      (expl
        ? '<div class="expl"><div class="explhead">해설 <span class="exsrc">' + esc(it.exsrc || "원문") + '</span></div><div class="explbody">' + mdHtml(expl) + '</div>' + (explImgs ? '<div class="qimgs explimgs">' + explImgs + '</div>' : '') + '</div>'
        : '<p class="noexpl">해설 없음</p>') +
      '</div></details>' +
      '<p class="memo-preview" data-preview="' + esc(it.id) + '" hidden></p>' +
      '<div class="memowrap">' +
      '<button class="casebtn" data-case="' + esc(it.id) + '">☆ 리뷰 케이스</button>' +
      '<button class="memobtn" data-memo="' + esc(it.id) + '">✎ 메모</button>' +
      '<div class="memobody" hidden>' +
      '<textarea class="memoinput" placeholder="이 문제에 대한 메모 (자동 저장)" rows="3" spellcheck="false" autocapitalize="off" autocorrect="off"></textarea>' +
      '<div class="memostatus"></div>' +
      '</div></div>' +
      '</article>';
  }

  /* ---------- 필터/모드 ---------- */
  // 세 필터는 독립 다중 선택이다 — 0개(전체) 이상 고르고 함께 걸 수 있다.
  let divSel = {}, yearSel = {}, kindSel = {};
  let randomOn = false, randomSet = null;

  function cards() { return $$("#quizList .q"); }

  function anySel(sel) {
    for (const k in sel) { if (sel[k]) return true; }
    return false;
  }

  function yearKey(q) { return q.dataset.year + "|" + q.dataset.kind; }

  function matches(q) {
    if (anySel(divSel) && !(q.dataset.divs || q.dataset.div || "").split("|").some(d => divSel[d])) return false;
    if (anySel(yearSel) && !yearSel[yearKey(q)]) return false;
    if (anySel(kindSel) && !kindSel[q.dataset.kind]) return false;
    return true;
  }

  function applyView() {
    const pool = cards().filter(matches);
    const shown = (randomOn && randomSet) ? pool.filter(q => randomSet.has(q.dataset.id)) : pool;
    const set = new Set(shown);
    cards().forEach(q => { q.hidden = !set.has(q); });
    $("#quizCount").textContent = randomOn
      ? pool.length + "문항 중 " + shown.length + "개 (랜덤)"
      : pool.length + "문항";
    $("#mobProgress").textContent = shown.length ? shown.length + "문항" : "";
  }

  function syncChips(sel, boxSel) {
    $$(boxSel + " .chip").forEach(b => {
      let on;
      if (b.dataset.div != null) {
        on = b.dataset.div === "*" ? !anySel(sel) : !!sel[b.dataset.div];
      } else if (b.dataset.kind != null) {
        on = b.dataset.kind === "*" ? !anySel(sel) : !!sel[b.dataset.kind];
      } else {
        const k = b.dataset.year === "*" ? "*" : b.dataset.year + "|" + (b.dataset.ykind || "");
        on = k === "*" ? !anySel(sel) : !!sel[k];
      }
      b.classList.toggle("on", on);
    });
  }

  function buildFilters() {
    const cs = cards();
    const order = window.FM_DIV_ORDER || [];
    const rank = {};
    order.forEach((d, i) => { rank[d] = i; });
    const divs = Array.from(new Set(cs.flatMap(q => (q.dataset.divs || q.dataset.div || "").split("|").filter(Boolean))))
      .sort((a, b) => {
        const ra = a in rank ? rank[a] : order.length;
        const rb = b in rank ? rank[b] : order.length;
        return ra !== rb ? ra - rb : a.localeCompare(b, "ko");
      });
    const years = Array.from(new Set(cs.map(q => q.dataset.year + "|" + q.dataset.kind)))
      .sort((a, b) => b.localeCompare(a));
    $("#divFilters").innerHTML = '<button class="chip" data-div="*">대단원 전체</button>' +
      divs.map(d => '<button class="chip" data-div="' + esc(d) + '">' + esc(d) + '</button>').join("");
    $("#yearFilters").innerHTML = '<button class="chip" data-year="*">전체 연도</button>' +
      years.map(y => {
        const p = y.split("|");
        return '<button class="chip" data-year="' + esc(p[0]) + '" data-ykind="' + esc(p[1]) + '">' +
          esc(p[0]) + " " + KIND_SHORT(p[1]) + "</button>";
      }).join("");
    syncChips(divSel, "#divFilters");
    syncChips(yearSel, "#yearFilters");
    syncChips(kindSel, "#kindFilters");
  }

  function resetFilters() {
    divSel = {}; yearSel = {}; kindSel = {};
    randomOn = false; randomSet = null;
    const on = $("#randOn");
    if (on) on.checked = false;
    const rb = $("#randomBar");
    if (rb) { rb.hidden = true; rb.style.display = "none"; }
    syncChips(divSel, "#divFilters");
    syncChips(yearSel, "#yearFilters");
    syncChips(kindSel, "#kindFilters");
    applyView();
  }

  function runRandom() {
    const pool = cards().filter(matches);
    if (!pool.length) { randomSet = new Set(); applyView(); return; }
    const input = $("#randN");
    const n = Math.max(1, Math.min(Number(input.value) || 20, pool.length));
    input.value = n;
    const arr = pool.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    const picked = arr.slice(0, n);
    const list = $("#quizList");
    picked.forEach(q => list.insertBefore(q, list.firstChild));
    picked.reverse().forEach(q => list.insertBefore(q, list.firstChild));
    randomSet = new Set(picked.map(q => q.dataset.id));
    applyView();
    window.scrollTo(0, 0);
  }

  function refreshRandom() {
    if (randomOn) runRandom(); else applyView();
  }

  /* ---------- 채점 ---------- */
  function onOptClick(e) {
    const btn = e.target.closest(".opt");
    if (!btn) return;
    const card = btn.closest(".q");
    const id = card.dataset.id;
    const correctBtn = card.querySelector('.opt[data-correct]');
    const isCorrect = Boolean(correctBtn) && btn === correctBtn;
    card.querySelectorAll(".opt").forEach(o => o.classList.remove("picked", "wrong", "is-correct"));
    btn.classList.add("picked");
    if (!isCorrect) btn.classList.add("wrong");
    if (correctBtn) correctBtn.classList.add("is-correct");
    state.ans[id] = { picked: btn.dataset.opt, correct: isCorrect };
    save();
    const rev = card.querySelector("details.reveal");
    if (rev) rev.open = true;
  }

  function restore() {
    Object.keys(state.ans).forEach(id => {
      const a = state.ans[id];
      // 같은 문항이 여러 목록에 있으므로 카드마다 복원한다
      document.querySelectorAll('.q[data-id="' + id + '"]').forEach(card => {
        const btn = card.querySelector('.opt[data-opt="' + a.picked + '"]');
        const correctBtn = card.querySelector('.opt[data-correct]');
        if (btn) btn.classList.add("picked");
        if (btn && !a.correct) btn.classList.add("wrong");
        if (correctBtn) correctBtn.classList.add("is-correct");
      });
    });
  }

  /* ---------- 메모 ---------- */
  function memoText(id) {
    return window.FMMemo ? FMMemo.get(id) : "";
  }

  function memoBox(id) {
    // 같은 문항이 여러 목록(문제/소단원/리뷰)에 렌더되므로 id 가 아니라 카드로 찾는다.
    // 화면에 보이는 패널 안의 카드를 우선한다.
    const visible = [...document.querySelectorAll('.q[data-id="' + id + '"]')].filter(c => {
      const panel = c.closest(".panel");
      return panel && panel.classList.contains("on");
    });
    const card = visible[0] || document.querySelector('.q[data-id="' + id + '"]');
    return card ? card.querySelector(".memobody") : null;
  }

  function toggleMemo(id) {
    const box = memoBox(id);
    if (!box) return;
    box.hidden = !box.hidden;
    if (!box.hidden) {
      const ta = box.querySelector(".memoinput");
      if (ta && !ta.value) ta.value = memoText(id);
      if (ta) ta.focus();
    }
  }

  function onMemoInput(e) {
    const ta = e.target.closest(".memoinput");
    if (!ta) return;
    ta.dataset.dirty = "1";
    // 글자마다 저장·미리보기·상태표시를 건드리면 태블릿에서 입력이 밀린다.
    // 손이 멈춘 뒤 한 번만 반영하고, 초점이 빠지면 즉시 반영한다(commitMemo).
    clearTimeout(ta._pv);
    ta._pv = setTimeout(() => commitMemo(ta), 400);
  }

  function commitMemo(ta) {
    if (!ta || !ta.isConnected) return;
    const card = ta.closest(".q");
    if (!card) return;
    const id = card.dataset.id;
    const val = ta.value;
    if (window.FMMemo) FMMemo.set(id, val, { silent: true });
    syncMemoPreview(id);
    const st = ta.parentNode.querySelector(".memostatus");
    if (st) {
      clearTimeout(st._t);
      clearTimeout(st._t2);
      st.textContent = val.trim() ? "저장됨" : "지움";
      st._t2 = setTimeout(() => { st.textContent = ""; }, 1200);
    }
  }

  function syncMemoPreview(id) {
    const text = memoText(id);
    document.querySelectorAll('.q[data-id="' + id + '"]').forEach(card => {
      const pv = card.querySelector(".memo-preview");
      if (!pv) return;
      if (text) { pv.textContent = "📝 " + text.replace(/\s+/g, " ").slice(0, 120); pv.hidden = false; }
      else { pv.textContent = ""; pv.hidden = true; }
    });
    document.querySelectorAll('.memobtn[data-memo="' + id + '"]').forEach(b => {
      b.classList.toggle("has-memo", !!text);
    });
  }

  /* 미뤄 둔 메모를 지금 반영한다 — 화면을 닫거나 목록을 다시 그리기 전에 부른다. */
  function flushDirtyMemos() {
    $$(".memoinput").forEach(ta => {
      if (!ta._pv) return;
      clearTimeout(ta._pv);
      commitMemo(ta);
    });
    if (window.FMMemo && FMMemo.flush) FMMemo.flush();
  }

  function restoreMemo() {
    if (!window.FMMemo) return;
    const all = FMMemo.all();
    Object.keys(all).forEach(id => {
      const text = (all[id] && all[id].text) || "";
      document.querySelectorAll('.q[data-id="' + id + '"]').forEach(card => {
        const ta = card.querySelector(".memoinput");
        if (ta && !ta.dataset.dirty) ta.value = text;
      });
      syncMemoPreview(id);
    });
    FMMemo.bind(document.getElementById("memoSyncState"));
    const uidEl = document.getElementById("memoUid");
    if (uidEl) uidEl.textContent = FMMemo.uid();
    FMMemo.onChange(() => { if (uidEl) uidEl.textContent = FMMemo.uid(); });
    const imp = document.getElementById("memoImportLegacy");
    if (imp) {
      imp.onclick = async () => {
        imp.disabled = true;
        const r = await FMMemo.importLegacy();
        imp.disabled = false;
        imp.textContent = r.ok ? "가져옴 " + r.added + "건" : "가져오기 실패";
        if (r.ok) { restoreMemo(); renderReview(); syncAllCaseBtns(); }
        setTimeout(() => { imp.textContent = "공용 파일에서 가져오기"; }, 3000);
      };
    }
    FMMemo.onChange(() => {
      const again = FMMemo.all();
      Object.keys(again).forEach(id => {
        const text = (again[id] && again[id].text) || "";
        syncMemoPreview(id);
        document.querySelectorAll('.q[data-id="' + id + '"]').forEach(card => {
          const ta = card.querySelector(".memoinput");
          // 다른 기기에서 들어온 값만 채운다(입력 중인 값을 덮지 않도록)
          if (ta && text && !ta.dataset.dirty && ta.value !== text) ta.value = text;
        });
      });
    });
    FMMemo.pull();
  }

  /* ---------- 리뷰 케이스 ---------- */
  let reviewMode = "div", reviewN = 0, reviewPick = null;
  let viewUser = null;            // 남의 케이스를 보는 중이면 그 ID
  let viewCaseIds = [];           // 보기 전용 케이스 목록

  function reviewItems() {
    if (viewUser) return ITEMS.filter(it => viewCaseIds.indexOf(it.id) >= 0);
    const on = window.FMMemo ? FMMemo.getCases() : {};
    return ITEMS.filter(it => on[it.id]);
  }

  function userBar(p) {
    p = p || "rv";
    const me = window.FMMemo ? FMMemo.uid() : "";
    return '<div class="rvuser">' +
      '<span class="uidlabel">내 ID</span>' +
      '<input id="' + p + 'Uid" class="uidinput" type="text" maxlength="40" value="' + esc(me) + '">' +
      '<button class="chip" id="' + p + 'UidSave">등록</button>' +
      '<button class="chip" id="' + p + 'Load">다른 사용자</button>' +
      '<span class="uidmsg" id="' + p + 'Msg"></span>' +
      '</div><div id="' + p + 'Users" class="rvusers"></div>';
  }

  /* 사용자 도구 처리 — 리뷰·문제 탭이 같은 함수를 쓴다 */
  function bindUserTools(p) {
    const uidIn = $("#" + p + "Uid");
    const uidBtn = $("#" + p + "UidSave");
    const loadBtn = $("#" + p + "Load");
    const msg = $("#" + p + "Msg");
    const box = $("#" + p + "Users");
    const setMsg = t => { if (msg) msg.textContent = t; };

    if (uidBtn) uidBtn.onclick = async () => {
      const r = FMMemo.setUid(uidIn.value);
      if (!r.ok) { setMsg(r.reason); return; }
      setMsg("등록됨 · " + r.path);
      syncAllUidInputs();
      await FMMemo.pull();
      restoreMemo();
      syncAllCaseBtns();
      syncAllUidInputs();
      if (currentPanel === "review") renderReview();
    };
    if (loadBtn) loadBtn.onclick = async () => {
      setMsg("불러오는 중…");
      const res = await FMMemo.listUsers();
      if (!res.ok) { setMsg(res.reason); return; }
      setMsg(res.users.length + "명");
      if (!box) return;
      box.innerHTML = res.users.length
        ? res.users.map(u => '<button class="chip rvuser-chip' + (u === viewUser ? " on" : "") +
            '" data-user="' + esc(u) + '">' + esc(u) + "</button>").join("")
        : '<span class="uidmsg">아직 등록된 사용자가 없습니다.</span>';
    };
    if (box) box.onclick = async (e) => {
      const u = e.target.closest("[data-user]");
      if (!u) return;
      const who = u.dataset.user;
      setMsg(who + " 불러오는 중…");
      const res = await FMMemo.fetchUserCases(who);
      if (!res.ok) { setMsg(res.reason); return; }
      viewUser = who;
      viewCaseIds = res.cases.slice();
      setMsg(who + " · " + viewCaseIds.length + "문항");
      document.querySelectorAll(".rvuser-chip").forEach(c => c.classList.toggle("on", c.dataset.user === who));
      if (currentPanel === "review") renderReview();
      else showPanel("review");
    };
  }

  function syncAllUidInputs() {
    if (!window.FMMemo) return;
    const me = FMMemo.uid();
    document.querySelectorAll(".uidinput").forEach(i => {
      if (document.activeElement !== i) i.value = me;
    });
    const el = document.getElementById("memoUid");
    if (el) el.textContent = me;
  }

  function renderReview() {
    flushDirtyMemos();
    const host = $("#reviewBody");
    if (!host) return;
    const all = reviewItems();
    if (!all.length) {
      host.innerHTML = '<div class="empty-state">아직 담은 문제가 없습니다.<br>문제 카드의 <b>☆ 리뷰 케이스</b>를 누르면 여기에 모입니다.</div>';
      return;
    }
    // 단원별 묶음
    const byDiv = {};
    all.forEach(it => { (byDiv[it.div] = byDiv[it.div] || []).push(it); });
    const order = window.FM_DIV_ORDER || [];
    const rank = {};
    order.forEach((d, i) => { rank[d] = i; });
    const divs = Object.keys(byDiv).sort((a, b) => {
      const ra = a in rank ? rank[a] : order.length;
      const rb = b in rank ? rank[b] : order.length;
      return ra !== rb ? ra - rb : a.localeCompare(b, "ko");
    });

    let list;
    if (reviewMode === "all") list = all;
    else if (reviewMode === "pick") {
      const n = Math.max(1, Math.min(reviewN || all.length, all.length));
      if (!reviewPick) {
        reviewPick = all.slice();
        for (let i = reviewPick.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          const t = reviewPick[i]; reviewPick[i] = reviewPick[j]; reviewPick[j] = t;
        }
        reviewPick = reviewPick.slice(0, n);
      }
      list = reviewPick;
    } else {
      list = null;
    }

    const bar =
      '<div class="modes rvmodes">' +
      '<button class="mode' + (reviewMode === "div" ? " on" : "") + '" data-rvmode="div">단원별</button>' +
      '<button class="mode' + (reviewMode === "all" ? " on" : "") + '" data-rvmode="all">전체</button>' +
      '<button class="mode' + (reviewMode === "pick" ? " on" : "") + '" data-rvmode="pick">N개 뽑기</button>' +
      '</div>';
    const pickbar = reviewMode === "pick"
      ? '<div class="randrow"><input id="rvN" type="number" min="1" value="' + (reviewN || Math.min(10, all.length)) +
        '" inputmode="numeric"><span>문항</span><button class="chip" id="rvGo">섞기</button></div>'
      : "";

    const head = userBar() + '<p class="qcount">' + (viewUser ? esc(viewUser) + " 님의 담은 문제 " : "담은 문제 ") +
      all.length + "문항" + (viewUser ? ' <button class="chip" id="rvBackMine">내 것 보기</button>' : "") + "</p>" + bar + pickbar;

    if (list) {
      host.innerHTML = head + (list.length ? list.map(itemHtml).join("") : '<div class="empty-state">없음</div>');
    } else {
      // 단원별: 대단원마다 접기
      host.innerHTML = head + divs.map(d =>
        '<details class="rvdiv"><summary>' + esc(d) + ' <span class="tl-count">' + byDiv[d].length + '문항</span></summary>' +
        byDiv[d].map(itemHtml).join("") + '</details>').join("");
    }
    restore();
    restoreMemo();
    restoreCases();
    bindUserTools("rv");
  }

  function isCase(id) {
    return window.FMMemo ? FMMemo.isCase(id) : false;
  }

  function toggleCase(id) {
    if (viewUser) {          // 남의 케이스를 보는 중에는 편집하지 않는다
      const msg = $("#rvMsg");
      if (msg) msg.textContent = "보기 전용입니다";
      return;
    }
    if (window.FMMemo) FMMemo.toggleCase(id);
    syncAllCaseBtns();
    if (currentPanel === "review") renderReview();
  }

  function syncCaseBtn(id) {
    const on = isCase(id);
    document.querySelectorAll('.casebtn[data-case="' + id + '"]').forEach(b => {
      b.classList.toggle("on", on);
      b.textContent = on ? "★ 리뷰 케이스" : "☆ 리뷰 케이스";
    });
  }

  function syncAllCaseBtns() {
    if (!window.FMMemo) return;
    const all = FMMemo.getCases();
    document.querySelectorAll(".casebtn").forEach(b => {
      const on = !!all[b.dataset.case];
      b.classList.toggle("on", on);
      b.textContent = on ? "★ 리뷰 케이스" : "☆ 리뷰 케이스";
    });
  }

  function restoreCases() {
    if (!window.FMMemo) return;
    const all = FMMemo.getCases();
    Object.keys(all).forEach(id => syncCaseBtn(id));
    FMMemo.onChange(() => syncAllCaseBtns());
  }

  /* ---------- 오답 ---------- */
  function renderWrong() {
    const box = $("#wrongList");
    const wrong = cards().filter(q => {
      const a = state.ans[q.dataset.id];
      return a && !a.correct;
    });
    if (!wrong.length) { box.innerHTML = '<div class="empty-state">아직 틀린 문항이 없습니다.</div>'; return; }
    box.innerHTML = '<p style="font-size:13px;color:var(--color-text-3);margin:0 0 12px">' +
      wrong.length + '문항 · 누르면 문제 탭에서 그 문항으로 갑니다</p>' +
      wrong.map(q => {
        const badge = q.querySelector(".qbadge").textContent;
        const stem = q.querySelector(".stem").textContent;
        return '<button class="divcard" data-jump="' + q.dataset.id + '" style="width:100%;text-align:left">' +
          '<p style="margin:0 0 4px;font-size:11.5px;color:var(--color-accent-strong)">' + esc(badge) + "</p>" +
          '<p style="margin:0;font-size:14px;line-height:1.5">' + esc(stem).slice(0, 100) + "…</p></button>";
      }).join("");
  }

  // 검색·오답에서 고른 문항으로 이동한다.
  // 필터(연도·대단원·랜덤)에 가려진 카드는 hidden 이라 scrollIntoView 가 0으로 튀거나
  // 아무 일도 하지 않는다 — 먼저 전체 보기로 되돌리고 나서 그 카드로 스크롤한다.
  function resetView() {
    divSel = {}; yearSel = {}; kindSel = {};
    randomOn = false; randomSet = null;
    const on = $("#randOn");
    if (on) on.checked = false;
    const rb = $("#randomBar");
    if (rb) { rb.hidden = true; rb.style.display = "none"; }
    syncChips(divSel, "#divFilters");
    syncChips(yearSel, "#yearFilters");
    syncChips(kindSel, "#kindFilters");
    applyView();
  }

  function jumpTo(id) {
    if (!byId.has(id)) return;
    resetView();
    showPanel("quiz");
    const q = document.querySelector('#panel-quiz .q[data-id="' + id + '"]');
    if (!q) return;
    q.hidden = false;
    requestAnimationFrame(() => {
      // smooth 는 3만 px 를 넘는 거리에서 수 초씩 끌다 멈춘다 — 즉시 이동하고 깜빡임으로 표시한다
      q.scrollIntoView({ block: "start", behavior: "auto" });
      // 화면 밖 카드는 content-visibility 로 높이를 추정한다 — 한 프레임 뒤 실제 높이로 다시 맞춘다
      requestAnimationFrame(() => q.scrollIntoView({ block: "start", behavior: "auto" }));
      q.classList.add("q-hit");
      setTimeout(() => q.classList.remove("q-hit"), 1800);
    });
  }

  /* ---------- 검색 ---------- */
  function doSearch(term) {
    const box = $("#searchList");
    const q = term.trim().toLowerCase();
    if (q.length < 2) { box.innerHTML = ""; return; }
    const hits = cards().filter(c =>
      (c.dataset.id + " " + c.textContent).toLowerCase().includes(q));
    box.innerHTML = hits.length
      ? hits.slice(0, 80).map(c => {
          const badge = c.querySelector(".qbadge").textContent;
          const stem = c.querySelector(".stem").textContent;
          return '<button class="divcard" data-jump="' + c.dataset.id + '" style="width:100%;text-align:left">' +
            '<p style="margin:0 0 4px;font-size:11.5px;color:var(--color-accent-strong)">' + esc(badge) + "</p>" +
            '<p style="margin:0;font-size:14px;line-height:1.5">' + esc(stem).slice(0, 110) + "</p></button>";
        }).join("")
      : '<div class="empty-state">결과 없음</div>';
  }

  /* ---------- 부트 ---------- */
  function bind() {
    $$(".tab").forEach(t => t.onclick = () => showPanel(t.dataset.panel));
    $$("[data-goto]").forEach(b => b.onclick = () => showDivision(b.dataset.goto));
    const ps = $("#progSummary");
    if (ps) ps.addEventListener("click", e => {
      if (e.target.closest("#progBackMine")) document.dispatchEvent(new CustomEvent("fm:prog-back-mine"));
    });
    document.addEventListener("click", e => {
      const t = e.target.closest(".topiclink");
      if (t) { showTopic(t.dataset.div, t.dataset.topic, t.dataset.anchor); return; }
      const st = e.target.closest("#topicTabs .ttab");
      if (st) { conceptTab = st.dataset.ttab; setConceptView(); }
    });
    $("#topicQuiz").addEventListener("click", onOptClick);
    $("#topicQuiz").addEventListener("click", e => {
      const b = e.target.closest(".memobtn");
      if (b) { toggleMemo(b.dataset.memo); b.classList.add("has-memo"); }
      const c = e.target.closest(".casebtn");
      if (c) toggleCase(c.dataset.case);
    });
    $("#topicQuiz").addEventListener("input", onMemoInput);
    // 초점이 빠지거나 화면을 닫으면 미뤄 둔 메모를 지금 반영한다(입력 중 유실 방지).
    document.addEventListener("focusout", e => {
      const ta = e.target && e.target.closest && e.target.closest(".memoinput");
      if (!ta) return;
      clearTimeout(ta._pv);
      commitMemo(ta);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushDirtyMemos();
    });
    window.addEventListener("pagehide", flushDirtyMemos);
    $("#divSearch").oninput = e => {
      const q = e.target.value.trim();
      $$("#divList .divcard").forEach(c => {
        c.hidden = Boolean(q) && !c.querySelector("h3").textContent.includes(q);
      });
    };
    $("#quizReset").onclick = resetFilters;
    $("#randOn").onchange = e => {
      randomOn = !!e.target.checked;
      randomSet = null;
      const rb = $("#randomBar");
      if (rb) { rb.hidden = !randomOn; rb.style.display = randomOn ? "" : "none"; }
      refreshRandom();
    };
    $("#randGo").onclick = () => { if (randomOn) runRandom(); };
    $("#randN").onchange = () => { if (randomOn) runRandom(); };
    $("#quizList").addEventListener("click", onOptClick);
    $("#quizList").addEventListener("click", e => {
      const b = e.target.closest(".memobtn");
      if (b) { toggleMemo(b.dataset.memo); b.classList.add("has-memo"); }
      const c = e.target.closest(".casebtn");
      if (c) toggleCase(c.dataset.case);
    });
    $("#quizList").addEventListener("input", onMemoInput);
    document.addEventListener("click", e => {
      const k = e.target.closest("#kindFilters .chip");
      if (k) {
        const kv = k.dataset.kind;
        if (kv === "*") kindSel = {};
        else if (kindSel[kv]) delete kindSel[kv];
        else kindSel[kv] = 1;
        syncChips(kindSel, "#kindFilters");
        refreshRandom();
        return;
      }
      const d = e.target.closest("#divFilters .chip");
      if (d) {
        const dv = d.dataset.div;
        if (dv === "*") divSel = {};
        else if (divSel[dv]) delete divSel[dv];
        else divSel[dv] = 1;
        syncChips(divSel, "#divFilters");
        refreshRandom();
        return;
      }
      const y = e.target.closest("#yearFilters .chip");
      if (y) {
        const yv = y.dataset.year;
        if (yv === "*") yearSel = {};
        else {
          const key = yv + "|" + (y.dataset.ykind || "");
          if (yearSel[key]) delete yearSel[key]; else yearSel[key] = 1;
        }
        syncChips(yearSel, "#yearFilters");
        refreshRandom();
        return;
      }
      const j = e.target.closest("[data-jump]");
      if (j) jumpTo(j.dataset.jump);
    });
    $("#qSearch").oninput = e => doSearch(e.target.value);
    const qb = $("#quizUserBar");
    if (qb) { qb.innerHTML = userBar("qz"); bindUserTools("qz"); }

    const rv = $("#panel-review");
    if (rv) {
      rv.addEventListener("click", e => {
        const b = e.target.closest(".memobtn");
        if (b) { toggleMemo(b.dataset.memo); b.classList.add("has-memo"); }
        const c = e.target.closest(".casebtn");
        if (c) toggleCase(c.dataset.case);
        const m = e.target.closest("[data-rvmode]");
        if (m) { reviewMode = m.dataset.rvmode; reviewPick = null; renderReview(); }
        if (e.target.closest("#rvGo")) {
          const n = Math.max(1, Number($("#rvN").value) || 10);
          reviewN = n; reviewPick = null; renderReview();
        }
        if (e.target.closest("#rvBackMine")) {
          viewUser = null; viewCaseIds = []; reviewPick = null;
          renderReview();
          return;
        }
      });
      rv.addEventListener("input", onMemoInput);
    }
  }

  /* ---------- 배포 판 자동 갱신 ----------
   * GitHub Pages 는 HTML·JS 를 10분 캐시한다. 그래서 배포 직후에도 브라우저가
   * 옛 index.html 을 들고 있으면 옛 화면이 그대로 보인다. version.json 을
   * no-store 로 확인해 판이 다르면 새 판으로 한 번 갈아끼운다(빌드당 1회).
   */
  async function reloadIfStale() {
    try {
      const res = await fetch("version.json?v=" + Date.now(), { cache: "no-store" });
      const v = await res.json();
      if (!v || !v.build || !window.FM_BUILD || v.build === window.FM_BUILD) return false;
      const key = "fm_reload_" + v.build;
      try {
        if (sessionStorage.getItem(key)) return false;
        sessionStorage.setItem(key, "1");
      } catch (e) { /* 저장 막혀도 한 번은 시도 */ }
      const url = new URL(location.href);
      url.searchParams.set("v", v.build);
      location.replace(url.toString());
      return true;
    } catch (e) {
      return false;
    }
  }

  async function boot() {
    if (await reloadIfStale()) return;
    bind();
    try {
      // 배포 직후 옛 목록이 남지 않도록 항상 재검증한다(조건부 요청이라 전송량은 작다)
      // 매번 새로 받는다 — 배포 직후 옛 문제·해설이 보이던 문제(캐시) 방지
      const res = await fetch("items.json?v=" + Date.now(), { cache: "no-store" });
      ITEMS = await res.json();
    } catch (e) {
      $("#quizList").innerHTML = '<div class="empty-state">items.json 을 불러오지 못했습니다.</div>';
      return;
    }
    ITEMS.forEach(it => byId.set(it.id, it));
    $("#quizList").innerHTML = ITEMS.map(itemHtml).join("");
    buildFilters();
    restore();
    restoreMemo();
    restoreCases();
    applyView();
    setConceptView();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
