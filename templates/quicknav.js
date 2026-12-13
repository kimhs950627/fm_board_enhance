/* quicknav.js — 기본 정리 페이지의 플로팅 챕터 목차 (접고 펼 수 있는 리모콘)
 *
 * dist/base/<대단원>.html 은 길어서 소단원(h2) 아래 챕터(h3)로 바로 가고 싶어진다.
 * 고정 버튼을 누르면 목차가 열리고, 스크롤하면 지금 읽는 챕터가 표시된다.
 * 폰(개념 iframe)과 PC 에서 같은 파일을 쓴다 — 스타일도 이 스크립트가 스스로 넣는다.
 */
(function () {
  "use strict";

  var NOTE = document.querySelector(".note");
  if (!NOTE) return;

  var heads = Array.prototype.filter.call(
    NOTE.querySelectorAll("h2[id], h3[id]"),
    function (h) { return !h.closest(".fmqn") && (h.textContent || "").trim(); }
  );
  if (heads.length < 3) return;

  var OPEN_KEY = "fm_qn_open";
  var open = false;
  try { open = sessionStorage.getItem(OPEN_KEY) === "1"; } catch (e) {}

  var style = document.createElement("style");
  style.textContent = [
    ".fmqn{position:fixed;right:16px;bottom:16px;z-index:60;font-family:var(--font-body,system-ui,sans-serif)}",
    ".fmqn-btn{display:flex;align-items:center;gap:7px;height:44px;padding:0 16px;border-radius:999px;",
    "border:1px solid var(--color-border-strong,rgba(15,23,28,.32));background:var(--color-accent,#0d6c87);",
    "color:var(--color-text-on-accent,#fff);font:inherit;font-size:13.5px;font-weight:700;cursor:pointer;",
    "box-shadow:0 6px 18px rgba(15,23,28,.22)}",
    ".fmqn-btn:focus-visible{outline:2px solid var(--color-focus,#1956c4);outline-offset:2px}",
    ".fmqn-btn .fmqn-ico{font-size:15px;line-height:1}",
    ".fmqn-btn .fmqn-now{max-width:34vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
    "font-weight:400;opacity:.9}",
    ".fmqn-panel{position:absolute;right:0;bottom:54px;width:min(320px,82vw);max-height:min(64vh,540px);",
    "display:flex;flex-direction:column;border:1px solid var(--color-border,rgba(15,23,28,.14));",
    "border-radius:12px;background:var(--color-paper,#fdfdfc);box-shadow:0 12px 32px rgba(15,23,28,.24);overflow:hidden}",
    ".fmqn-panel[hidden]{display:none}",
    ".fmqn-head{display:flex;align-items:center;justify-content:space-between;gap:8px;",
    "padding:10px 12px;border-bottom:1px solid var(--color-border,rgba(15,23,28,.14));",
    "font-size:11.5px;letter-spacing:.1em;color:var(--color-text-3,#5d6468);text-transform:uppercase}",
    ".fmqn-close{border:0;background:transparent;color:var(--color-text-2,#4f585c);font:inherit;",
    "font-size:16px;line-height:1;cursor:pointer;padding:2px 4px}",
    ".fmqn-list{margin:0;padding:6px 0;list-style:none;overflow-y:auto;-webkit-overflow-scrolling:touch}",
    ".fmqn-list a{display:block;padding:7px 14px;color:var(--color-text-2,#4f585c);",
    "text-decoration:none;font-size:13px;line-height:1.45;border-left:2px solid transparent}",
    ".fmqn-l2 a{font-weight:700;color:var(--color-text-1,#0f171c)}",
    ".fmqn-l3 a{padding-left:26px;font-size:12.5px}",
    ".fmqn-list a:hover{background:var(--color-surface-1,#e7edf0)}",
    ".fmqn-list a.on{background:var(--color-accent-quiet,#d1e2e7);border-left-color:var(--color-accent,#0d6c87);",
    "color:var(--color-accent-strong,#0a5165);font-weight:700}",
    ".fmqn-list a:focus-visible{outline:2px solid var(--color-focus,#1956c4);outline-offset:-2px}",
    "@media print{.fmqn{display:none!important}}",
  ].join("");
  document.head.appendChild(style);

  var root = document.createElement("div");
  root.className = "fmqn";
  root.innerHTML =
    '<div class="fmqn-panel" id="fmqn-panel" role="dialog" aria-label="챕터 목차" hidden>' +
    '<div class="fmqn-head"><span>챕터</span>' +
    '<button type="button" class="fmqn-close" aria-label="목차 닫기">✕</button></div>' +
    '<ul class="fmqn-list" id="fmqn-list"></ul></div>' +
    '<button type="button" class="fmqn-btn" aria-expanded="false" aria-controls="fmqn-panel">' +
    '<span class="fmqn-ico" aria-hidden="true">☰</span><span>목차</span>' +
    '<span class="fmqn-now" id="fmqn-now"></span></button>';
  document.body.appendChild(root);

  var panel = root.querySelector(".fmqn-panel");
  var list = root.querySelector(".fmqn-list");
  var btn = root.querySelector(".fmqn-btn");
  var now = root.querySelector(".fmqn-now");

  /* 목차: h2 = 소단원, h3 = 그 아래 챕터 */
  var frag = document.createDocumentFragment();
  heads.forEach(function (h) {
    var li = document.createElement("li");
    li.className = h.tagName === "H2" ? "fmqn-l2" : "fmqn-l3";
    var a = document.createElement("a");
    a.href = "#" + h.id;
    a.textContent = (h.textContent || "").trim().replace(/\s+/g, " ");
    a.dataset.target = h.id;
    li.appendChild(a);
    frag.appendChild(li);
  });
  list.appendChild(frag);

  function setOpen(next) {
    open = next;
    panel.hidden = !next;
    btn.setAttribute("aria-expanded", String(next));
    try { sessionStorage.setItem(OPEN_KEY, next ? "1" : "0"); } catch (e) {}
  }

  btn.addEventListener("click", function () { setOpen(!open); });
  root.querySelector(".fmqn-close").addEventListener("click", function () { setOpen(false); btn.focus(); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && open) { setOpen(false); btn.focus(); }
  });

  list.addEventListener("click", function (e) {
    var a = e.target.closest("a");
    if (!a) return;
    e.preventDefault();
    var target = document.getElementById(a.dataset.target);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    if (history.replaceState) history.replaceState(null, "", "#" + a.dataset.target);
    if (window.innerWidth < 720) setOpen(false);
  });

  /* 지금 읽는 챕터 표시 — 화면 위쪽 1/3 에 마지막으로 들어온 제목 */
  var links = Array.prototype.slice.call(list.querySelectorAll("a"));
  var byId = {};
  links.forEach(function (a) { byId[a.dataset.target] = a; });
  var activeId = "";
  var ticking = false;

  function updateActive() {
    ticking = false;
    var line = Math.max(90, window.innerHeight * 0.3);
    var current = heads[0];
    for (var i = 0; i < heads.length; i += 1) {
      if (heads[i].getBoundingClientRect().top <= line) current = heads[i];
      else break;
    }
    if (!current || current.id === activeId) return;
    if (byId[activeId]) byId[activeId].classList.remove("on");
    activeId = current.id;
    if (byId[activeId]) {
      byId[activeId].classList.add("on");
      now.textContent = (current.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24);
    }
  }

  window.addEventListener("scroll", function () {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(updateActive);
  }, { passive: true });
  window.addEventListener("resize", updateActive, { passive: true });

  setOpen(open);
  updateActive();

  /* 형광펜 도구막대(하단 고정)와 겹치지 않게 그 높이만큼 위로 띄운다.
   * 폰 앱 iframe 안에서는 부모가 막대를 숨기므로 16px 그대로다. */
  function placeAboveToolbar() {
    var bar = document.querySelector(".fmhl-bar");
    var shift = 0;
    if (bar && !bar.hidden && getComputedStyle(bar).display !== "none") {
      var box = bar.getBoundingClientRect();
      if (box.height) shift = box.height + 24;
    }
    root.style.bottom = (shift ? shift + 18 : 16) + "px";
  }
  placeAboveToolbar();
  window.addEventListener("resize", placeAboveToolbar, { passive: true });
  if (window.ResizeObserver) {
    var bar = document.querySelector(".fmhl-bar");
    if (bar) new ResizeObserver(placeAboveToolbar).observe(bar);
  }
})();
