import { firebaseConfig, isConfigured } from "./config.js";
import { academicEvents, academicMeta } from "./academic-calendar.js";
import { lunarToSolar, solarToLunar, LUNAR_FIRST, LUNAR_LAST, LUNAR_MONTH_END } from "./lunar.js";

// ============================================================
//  전역 상태
// ============================================================
// 일정 분류 정의 (표시 순서: 개인 → 업무 → 교과)
const CATEGORIES = {
  personal: { label: "개인", color: "#7c4deb", googleColorId: "3" },   // 보라
  work:     { label: "업무", color: "#3a63f0", googleColorId: "9" },   // 파랑
  subject:  { label: "교과", color: "#17804f", googleColorId: "10" },  // 초록
};
const ACADEMIC_COLOR = "#b35a06";  // 학사(주황)
const HOLIDAY_COLOR = "#d13438";   // 공휴일(빨강)

function catColor(ev) {
  if (ev.category === "academic") return ev.holiday ? HOLIDAY_COLOR : ACADEMIC_COLOR;
  return CATEGORIES[ev.category]?.color || CATEGORIES.work.color;
}

const state = {
  view: new Date(),        // 현재 보고 있는 달
  selected: null,          // 선택한 날짜 (YYYY-MM-DD)
  memos: [],               // 메모 목록
  allEvents: [],           // 클라우드 일정 전체 (로그인 시)
  user: null,              // Firebase 사용자
  synced: false,           // 클라우드 동기화 활성 여부
  cloudReady: { events: false, memos: false, todos: false },   // 클라우드 자료를 처음 받아 왔는지
  editingEventId: null,    // 모달에서 수정 중인 일정 id
  filters: { personal: true, work: true, subject: true, academic: true }, // 레이어 표시 여부
  memoCats: [],            // 메모 항목(카테고리) 목록
  memoFilter: "all",       // 메모 항목 필터 ("all" 또는 항목명)
  memoSearch: "",          // 메모 검색어
  paletteFor: null,        // 색상 팔레트가 열린 메모 id
  todos: [],               // 할 일 목록
  activeView: "home",      // 현재 탭 (home/calendar/memo/...)
  timetable: { mon: [], tue: [], wed: [], thu: [], fri: [] },
  seating: { rows: 6, cols: 8, grid: [] },
  students: [],
  classFilter: "all",      // 학생 목록 반 필터 ("all" 또는 반 이름)
  settings: { school: "", grade: "", teacher: "" },
  timerInterval: null,
  timerTime: 0,
  stopwatchInterval: null,
  stopwatchTime: 0,
};

const LOCAL_TODOS_KEY = "myplanner.todos";
const LOCAL_TIMETABLE_KEY = "myplanner.timetable";
const LOCAL_SEATING_KEY = "myplanner.seating";
const LOCAL_STUDENTS_KEY = "myplanner.students";
const LOCAL_SETTINGS_KEY = "myplanner.settings";

// 메모 항목 관련
const DEFAULT_MEMO_CATS = ["수업", "업무", "개인"];
const UNCAT = "미분류";
const LOCAL_MEMOCATS_KEY = "myplanner.memocats";

// 메모 색상 팔레트 (Google Keep 스타일)
const MEMO_COLORS = ["default", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"];

// Firebase 핸들 (설정된 경우에만 채워짐)
let fb = null;
let migrationChecked = false;  // 로그인 세션당 로컬→클라우드 업로드 제안 1회

// ============================================================
//  유틸
// ============================================================
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => ymd(new Date());

function toast(msg, ms = 2600) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

function fmtMonthTitle(d) {
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
}
function fmtDayTitle(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wd = ["일", "월", "화", "수", "목", "금", "토"][new Date(y, m - 1, d).getDay()];
  return `${m}월 ${d}일 (${wd})`;
}

// ============================================================
//  저장소 계층 — 클라우드(Firebase) 또는 로컬(localStorage)
// ============================================================
const LOCAL_EVENTS_KEY = "myplanner.events";
const LOCAL_MEMOS_KEY = "myplanner.memos";

function loadLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)) || []; }
  catch { return []; }
}
function saveLocal(key, arr) {
  localStorage.setItem(key, JSON.stringify(arr));
}
function uid() {
  return "id-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

// ---------- 일정 (클라우드=Firestore / 비로그인=로컬) ----------
// 저장된 내 일정 그대로 (로그인=클라우드, 비로그인=이 기기)
function savedEvents() {
  const list = (state.synced && fb) ? state.allEvents : loadLocal(LOCAL_EVENTS_KEY);
  return list
    .filter((e) => e && e.date)
    .map((e) => ({ ...e, category: CATEGORIES[e.category] ? e.category : "work" }));
}
// 화면에 보일 내 일정 (매년 반복 일정은 해마다 하나씩 펼친다)
function userEvents() {
  return savedEvents().flatMap(expandRepeat);
}

// ---------- 매년 반복 ----------
// repeat: "solar"(양력) | "lunar"(음력 lunarMonth월 lunarDay일). date는 첫 번째 날짜(양력)이고 LUNAR_LAST년까지 펼친다.
function expandRepeat(ev) {
  if (!ev.repeat) return [ev];
  const out = [];
  const [y0, m, d] = ev.date.split("-").map(Number);
  // 음력 11·12월은 양력으로 이듬해에 오므로 한 해 앞에서부터 본다
  for (let y = y0 - 1; y <= LUNAR_LAST; y++) {
    const date = ev.repeat === "lunar"
      ? lunarToSolar(y, ev.lunarMonth, ev.lunarDay)
      : ymd(new Date(y, m - 1, Math.min(d, new Date(y, m, 0).getDate())));   // 2월 29일은 평년에 28일
    if (date && date >= ev.date) out.push({ ...ev, date, endDate: null });
  }
  return out;
}
function lunarText(ev) {
  return `음력 ${ev.lunarMonth}월 ${ev.lunarDay === LUNAR_MONTH_END ? "마지막 날" : ev.lunarDay + "일"}`;
}
// 목록에서 반복 일정은 한 번만: 다가오는 첫 날짜, 모두 지났으면 마지막 날짜
function oncePerRepeat(list) {
  const today = todayStr();
  const pick = new Map();
  for (const e of list) {
    if (!e.repeat) continue;
    const cur = pick.get(e.id);
    if (!cur || (cur.date < today && e.date > cur.date) || (e.date >= today && e.date < cur.date)) pick.set(e.id, e);
  }
  return list.filter((e) => !e.repeat || pick.get(e.id) === e);
}
// 끝나는 날 (하루짜리면 시작일과 같다)
function eventEnd(ev) {
  return ev.endDate && ev.endDate > ev.date ? ev.endDate : ev.date;
}
// Firestore에 저장하는 모양
function eventDoc(ev) {
  return {
    title: ev.title,
    date: ev.date,
    endDate: eventEnd(ev) > ev.date ? ev.endDate : null,
    allDay: !!ev.allDay,
    start: ev.start || null,
    end: ev.end || null,
    desc: ev.desc || "",
    category: ev.category || "work",
    repeat: ev.repeat || null,
    lunarMonth: ev.repeat === "lunar" ? ev.lunarMonth : null,
    lunarDay: ev.repeat === "lunar" ? ev.lunarDay : null,
  };
}

async function saveEvent(ev) {
  if (state.synced && fb) {
    const { addDoc, updateDoc, doc, collection } = fb.fs;
    const data = eventDoc(ev);
    if (ev.id) {
      await updateDoc(doc(fb.db, "users", state.user.uid, "events", ev.id), data);
    } else {
      await addDoc(collection(fb.db, "users", state.user.uid, "events"), data);
    }
    return;
  }
  const all = loadLocal(LOCAL_EVENTS_KEY);
  if (ev.id) {
    const i = all.findIndex((e) => e.id === ev.id);
    if (i >= 0) all[i] = ev;
  } else {
    ev.id = uid();
    all.push(ev);
  }
  saveLocal(LOCAL_EVENTS_KEY, all);
}

async function deleteEvent(ev) {
  if (state.synced && fb) {
    const { deleteDoc, doc } = fb.fs;
    await deleteDoc(doc(fb.db, "users", state.user.uid, "events", ev.id));
    return;
  }
  const all = loadLocal(LOCAL_EVENTS_KEY).filter((e) => e.id !== ev.id);
  saveLocal(LOCAL_EVENTS_KEY, all);
}

// 클라우드 일정 실시간 구독
let eventsUnsub = null;
function subscribeEvents() {
  if (!(state.synced && fb)) return;
  const { collection, onSnapshot } = fb.fs;
  if (eventsUnsub) eventsUnsub();
  eventsUnsub = onSnapshot(collection(fb.db, "users", state.user.uid, "events"), (snap) => {
    state.allEvents = snap.docs.map((d) => {
      const x = d.data();
      return {
        id: d.id,
        title: x.title,
        date: x.date,
        endDate: x.endDate || null,
        allDay: !!x.allDay,
        start: x.start || null,
        end: x.end || null,
        desc: x.desc || "",
        category: x.category || "work",
        repeat: x.repeat || null,
        lunarMonth: x.lunarMonth || null,
        lunarDay: x.lunarDay || null,
      };
    });
    state.cloudReady.events = true;
    refreshEvents();
  });
}

// ---------- 메모 (로컬 모드) ----------
function loadLocalMemos() {
  return loadLocal(LOCAL_MEMOS_KEY).sort((a, b) => b.createdAt - a.createdAt);
}

// ============================================================
//  캘린더 렌더링
// ============================================================
function refreshEvents() {
  renderCalendar();
  if (state.selected) renderDayDetail();
  if (state.activeView === "home") { renderDday(); renderTodayEvents(); }
}

// 학사일정: 여러 날 이어지는 같은 행사(시험 등)를 하나의 기간으로 묶는다 — 읽기 전용
const academicRanges = (() => {
  const out = [], last = new Map();
  for (const a of [...academicEvents].sort((x, y) => x.date.localeCompare(y.date))) {
    const prev = last.get(a.title);
    if (prev && prev.holiday === !!a.holiday && ymdAdd(eventEnd(prev), 1) === a.date) {
      prev.endDate = a.date;
      continue;
    }
    const range = {
      id: `ac-${a.date}-${a.title}`, title: a.title, date: a.date, endDate: null,
      allDay: true, start: null, end: null, desc: "",
      category: "academic", holiday: !!a.holiday, readOnly: true,
    };
    out.push(range);
    last.set(a.title, range);
  }
  return out;
})();

// 정렬: 휴일 → 학사 → 여러 날 일정 → 종일 → 시간순
function eventRank(e) {
  if (e.category === "academic") return e.holiday ? 0 : 1;
  return eventEnd(e) > e.date ? 2 : 3;
}
function compareInDay(a, b) {
  return eventRank(a) - eventRank(b) || (a.start || "").localeCompare(b.start || "");
}

// 분류 칩을 적용한 일정 전체 (내 일정 + 학사일정)
function calendarEvents() {
  const mine = userEvents().filter((e) => state.filters[e.category]);
  return state.filters.academic ? [...academicRanges, ...mine] : mine;
}
function eventsOn(dateStr, list = calendarEvents()) {
  return list.filter((e) => e.date <= dateStr && eventEnd(e) >= dateStr).sort(compareInDay);
}

function eventClass(ev) {
  return ev.category === "academic" ? (ev.holiday ? "cat-holiday" : "cat-academic") : `cat-${ev.category}`;
}
// "오늘" · "진행 중" · "D-5" (지난 일정은 빈칸)
function ddayText(ev) {
  const today = todayStr();
  if (eventEnd(ev) < today) return "";
  if (ev.date > today) return `D-${dateDiffDays(today, ev.date)}`;
  return eventEnd(ev) > ev.date ? "진행 중" : "오늘";
}
// "12월 25일 (금)" · "6월 28일 (월) ~ 7월 2일 (금)" — 올해가 아니면 연도도 붙인다
function fmtEventDate(ev) {
  const thisYear = String(new Date().getFullYear());
  const one = (d) => (d.slice(0, 4) === thisYear ? "" : `${d.slice(0, 4)}년 `) + fmtDayTitle(d);
  const end = eventEnd(ev);
  if (end === ev.date) return one(ev.date);
  return `${one(ev.date)} ~ ${end.slice(0, 4) === ev.date.slice(0, 4) ? fmtDayTitle(end) : one(end)}`;
}

function renderCalendar() {
  $("cal-title").textContent = fmtMonthTitle(state.view);
  const grid = $("calendar-grid");
  const hadFocus = grid.contains(document.activeElement);

  const year = state.view.getFullYear();
  const month = state.view.getMonth();
  const lead = new Date(year, month, 1).getDay();   // 앞쪽 이전 달 칸 수 (0=일)
  const cellCount = Math.ceil((lead + new Date(year, month + 1, 0).getDate()) / 7) * 7;
  const list = calendarEvents();
  const today = todayStr();

  const cells = [];
  for (let i = 0; i < cellCount; i++) {
    const day = new Date(year, month, 1 - lead + i);
    cells.push(makeCell(day, day.getMonth() !== month, list, today));
  }
  grid.replaceChildren(...cells);

  // 키보드로는 달력에 한 번만 멈추고, 안에서는 화살표로 옮긴다
  const stop = grid.querySelector(".cal-cell.selected") || grid.querySelector(".cal-cell:not(.other-month)");
  stop.tabIndex = 0;
  if (hadFocus) stop.focus({ preventScroll: true });

  renderAgenda(list);
}

function makeCell(dateObj, otherMonth, list, today) {
  const cell = document.createElement("button");
  cell.type = "button";
  cell.className = "cal-cell";
  cell.tabIndex = -1;
  const dateStr = ymd(dateObj);
  const dow = dateObj.getDay();
  const evs = eventsOn(dateStr, list);
  cell.dataset.date = dateStr;
  if (otherMonth) cell.classList.add("other-month");
  if (dow === 0 || evs.some((e) => e.holiday)) cell.classList.add("sun");
  else if (dow === 6) cell.classList.add("sat");
  if (dateStr === today) cell.classList.add("today");
  if (dateStr === state.selected) { cell.classList.add("selected"); cell.setAttribute("aria-current", "date"); }
  cell.setAttribute("aria-label", [fmtDayTitle(dateStr), ...evs.map((e) => e.title)].join(", "));

  const num = document.createElement("span");
  num.className = "cal-date";
  num.textContent = dateObj.getDate();
  cell.appendChild(num);

  const MAX = 3;
  for (const ev of evs.slice(0, MAX)) {
    const bar = document.createElement("span");
    bar.className = "cal-ev";
    if (ev.date < dateStr && dow !== 0) bar.classList.add("from-prev");     // 전날에서 이어짐
    if (eventEnd(ev) > dateStr && dow !== 6) bar.classList.add("to-next");  // 다음 날로 이어짐
    bar.style.background = catColor(ev);
    bar.textContent = (ev.allDay || !ev.start || ev.date < dateStr) ? ev.title : `${ev.start} ${ev.title}`;
    bar.title = ev.title;
    cell.appendChild(bar);
  }
  if (evs.length > MAX) {
    const more = document.createElement("span");
    more.className = "cal-more";
    more.textContent = `+${evs.length - MAX}개 더`;
    cell.appendChild(more);
  }
  return cell;
}

// 날짜 선택 — 다른 달의 날짜면 그 달로 넘어간다
function selectDate(dateStr) {
  state.selected = dateStr;
  if (ymd(state.view).slice(0, 7) !== dateStr.slice(0, 7)) {
    const [y, m] = dateStr.split("-").map(Number);
    state.view = new Date(y, m - 1, 1);
  }
  renderCalendar();
  renderDayDetail();
}
function shiftMonth(n) {
  state.view = new Date(state.view.getFullYear(), state.view.getMonth() + n, 1);
  renderCalendar();
}
// 다른 화면이나 검색 결과에서 그 날짜의 달력으로
function gotoCalendar(dateStr) {
  setView("calendar");
  selectDate(dateStr);
}
function onCalendarKey(e) {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
  const cell = e.target.closest(".cal-cell");
  if (!step || !cell) return;
  e.preventDefault();
  selectDate(ymdAdd(cell.dataset.date, step));
}

function renderDayDetail() {
  $("day-detail-title").textContent = fmtEventDate({ date: state.selected });
  const evs = eventsOn(state.selected);
  $("event-list").replaceChildren(...(evs.length ? evs.map(makeEventItem) : [emptyNote("등록된 일정이 없습니다.")]));
}

// ---------- 이달의 일정 / 검색 결과 (한 줄에 하나, 누르면 그 날짜로) ----------
function makeAgendaItem(ev, when, target = ev.date) {
  const li = document.createElement("li");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `agenda-item ${eventClass(ev)}`;
  if (eventEnd(ev) < todayStr()) btn.classList.add("past");
  const add = (cls, text) => {
    const el = document.createElement("span");
    el.className = cls;
    el.textContent = text;
    btn.appendChild(el);
  };
  add("agenda-when", when);
  add("agenda-title", (ev.start && !ev.allDay ? `${ev.start} ` : "") + ev.title);
  const dd = ddayText(ev);
  if (dd) add("agenda-dday", dd);
  btn.addEventListener("click", () => { closeCalSearch(); selectDate(target); });
  li.appendChild(btn);
  return li;
}

function renderAgenda(list) {
  const ym = ymd(state.view).slice(0, 7);
  const evs = list
    .filter((e) => e.date.slice(0, 7) <= ym && eventEnd(e).slice(0, 7) >= ym)
    .sort((a, b) => a.date.localeCompare(b.date) || compareInDay(a, b));
  $("agenda-title").textContent = `${state.view.getMonth() + 1}월 일정`;
  $("agenda-count").textContent = evs.length ? `${evs.length}건` : "";

  // 같은 달이면 "7~11일", 달을 넘기면 "6.28~7.2"
  const when = (ev) => {
    const [, m, d] = ev.date.split("-").map(Number);
    const [, em, ed] = eventEnd(ev).split("-").map(Number);
    if (eventEnd(ev) === ev.date) return `${d}일 ${fmtDayTitle(ev.date).slice(-2, -1)}`;
    return m === em ? `${d}~${ed}일` : `${m}.${d}~${em}.${ed}`;
  };
  $("agenda-list").replaceChildren(...(evs.length
    ? evs.map((e) => makeAgendaItem(e, when(e), e.date.slice(0, 7) < ym ? `${ym}-01` : e.date))
    : [emptyNote("이달에는 일정이 없습니다.")]));
  $("cal-note").textContent = state.filters.academic ? academicMeta.note : "";
}

// 띄어쓰기를 무시하고 제목·메모에서 찾는다. 다가오는 일정 먼저, 지난 일정은 최근 것부터.
function searchEvents(query) {
  const squash = (t) => (t || "").replace(/\s+/g, "").toLowerCase();
  const q = squash(query);
  if (!q) return [];
  const today = todayStr();
  const hits = [...academicRanges, ...oncePerRepeat(userEvents())]
    .filter((e) => squash(e.title).includes(q) || squash(e.desc).includes(q))
    .sort((a, b) => a.date.localeCompare(b.date));
  return [
    ...hits.filter((e) => eventEnd(e) >= today),
    ...hits.filter((e) => eventEnd(e) < today).reverse(),
  ];
}
function renderCalSearch() {
  const query = $("cal-search").value.trim();
  $("cal-search-clear").classList.toggle("hidden", !query);
  $("cal-search-panel").classList.toggle("hidden", !query);
  if (!query) return;
  const MAX = 40;
  const hits = searchEvents(query);
  $("cal-search-info").textContent = hits.length
    ? `'${query}' ${hits.length}건${hits.length > MAX ? ` 중 ${MAX}건` : ""} — 누르면 그 날짜로 이동합니다`
    : `'${query}'이(가) 들어간 일정이 없습니다.`;
  $("cal-search-list").replaceChildren(...hits.slice(0, MAX).map((e) => makeAgendaItem(e, fmtEventDate(e))));
}
function closeCalSearch() {
  $("cal-search").value = "";
  renderCalSearch();
}

// ---------- 월 바로 고르기 ----------
let pickerYear = 0;
function toggleMonthPicker(open = $("month-picker").classList.contains("hidden")) {
  $("month-picker").classList.toggle("hidden", !open);
  $("cal-title").setAttribute("aria-expanded", String(open));
  if (open) { pickerYear = state.view.getFullYear(); renderMonthPicker(); }
}
function renderMonthPicker() {
  $("month-picker-year").textContent = `${pickerYear}년`;
  const now = new Date();
  $("month-picker-grid").replaceChildren(...Array.from({ length: 12 }, (_, m) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = `${m + 1}월`;
    b.classList.toggle("active", pickerYear === state.view.getFullYear() && m === state.view.getMonth());
    b.classList.toggle("now", pickerYear === now.getFullYear() && m === now.getMonth());
    b.addEventListener("click", () => {
      state.view = new Date(pickerYear, m, 1);
      toggleMonthPicker(false);
      renderCalendar();
      $("cal-title").focus();
    });
    return b;
  }));
}

function makeEventItem(ev) {
  const li = document.createElement("li");
  const isAcademic = ev.category === "academic";
  li.className = `event-item ${eventClass(ev)}`;

  const time = document.createElement("span");
  time.className = "event-time";
  time.textContent = ev.allDay || !ev.start ? "종일" : ev.start;
  if (ev.end && !ev.allDay && ev.start) time.append(document.createElement("br"), `~${ev.end}`);

  const info = document.createElement("div");
  info.className = "event-info";
  const title = document.createElement("div");
  title.className = "event-title-txt";
  title.textContent = ev.title;
  info.appendChild(title);
  if (eventEnd(ev) > ev.date) {
    const span = document.createElement("div");
    span.className = "event-desc-txt";
    span.textContent = fmtEventDate(ev);
    info.appendChild(span);
  }
  if (ev.repeat) {
    const rep = document.createElement("div");
    rep.className = "event-desc-txt";
    rep.textContent = ev.repeat === "lunar" ? `매년 · ${lunarText(ev)}` : "매년";
    info.appendChild(rep);
  }
  if (ev.desc) {
    const desc = document.createElement("div");
    desc.className = "event-desc-txt";
    desc.textContent = ev.desc;
    info.appendChild(desc);
  }

  const tag = document.createElement("span");
  const tagKind = isAcademic ? (ev.holiday ? "holiday" : "academic") : ev.category;
  const tagLabel = isAcademic ? (ev.holiday ? "휴일" : "학사") : CATEGORIES[ev.category].label;
  tag.className = `cat-tag ${tagKind}`;
  tag.textContent = tagLabel;

  li.append(time, info, tag);
  if (!ev.readOnly) {
    li.addEventListener("click", () => openEventModal(ev));
  }
  return li;
}

// ============================================================
//  일정 모달
// ============================================================
function openEventModal(shown) {
  // 반복 일정은 펼친 하루가 아니라 저장된 원본을 고친다
  const ev = shown && (savedEvents().find((e) => e.id === shown.id) || shown);
  state.editingEventId = ev ? ev.id : null;
  $("event-modal-title").textContent = ev ? "일정 수정" : "일정 추가";
  $("ev-category").value = ev && CATEGORIES[ev.category] ? ev.category : "work";
  $("ev-title").value = ev ? ev.title : "";
  $("ev-date").value = ev ? ev.date : state.selected || todayStr();
  $("ev-enddate").value = ev && eventEnd(ev) > ev.date ? ev.endDate : "";
  $("ev-enddate").min = $("ev-date").value;
  $("ev-start").value = ev && ev.start ? ev.start : "";
  $("ev-end").value = ev && ev.end ? ev.end : "";
  $("ev-allday").checked = ev ? ev.allDay || !ev.start : false;
  $("ev-desc").value = ev ? ev.desc : "";
  $("ev-delete").classList.toggle("hidden", !ev);
  $("ev-repeat").value = ev?.repeat || "";
  fillLunarInputs(ev);
  toggleTimeInputs();
  toggleRepeatInputs();
  $("event-modal").classList.remove("hidden");
  $("ev-title").focus();
}

function closeEventModal() {
  $("event-modal").classList.add("hidden");
  state.editingEventId = null;
}

function toggleTimeInputs() {
  const allday = $("ev-allday").checked;
  $("ev-start").disabled = allday;
  $("ev-end").disabled = allday;
}

// 음력 칸 채우기: 저장된 음력 날짜가 있으면 그것, 없으면 날짜 칸의 양력을 음력으로 바꿔서
function fillLunarInputs(ev) {
  const opts = (from, to, unit) => Array.from({ length: to - from + 1 }, (_, i) => `<option value="${from + i}">${from + i}${unit}</option>`).join("");
  $("ev-lunar-year").innerHTML = opts(LUNAR_FIRST, LUNAR_LAST, "년");
  $("ev-lunar-month").innerHTML = opts(1, 12, "월");
  $("ev-lunar-day").innerHTML = opts(1, 30, "일") + `<option value="${LUNAR_MONTH_END}">마지막 날</option>`;
  const lunar = solarToLunar($("ev-date").value || todayStr()) || { year: LUNAR_FIRST, month: 1, day: 1 };
  $("ev-lunar-year").value = lunar.year;
  $("ev-lunar-month").value = ev?.lunarMonth || lunar.month;
  $("ev-lunar-day").value = ev?.lunarDay || lunar.day;
}
function lunarInputs() {
  return { year: Number($("ev-lunar-year").value), month: Number($("ev-lunar-month").value), day: Number($("ev-lunar-day").value) };
}
function toggleRepeatInputs() {
  const repeat = $("ev-repeat").value;
  $("ev-date-row").classList.toggle("hidden", repeat === "lunar");
  $("ev-lunar-row").classList.toggle("hidden", repeat !== "lunar");
  $("ev-enddate-label").classList.toggle("hidden", !!repeat);   // 반복 일정은 하루짜리만
  $("ev-repeat-hint").classList.toggle("hidden", !repeat);
  if (repeat === "lunar") {
    const { year, month, day } = lunarInputs();
    const dates = [year, year + 1].map((y) => lunarToSolar(y, month, day)).filter(Boolean);
    $("ev-repeat-hint").textContent = `양력으로 ${dates.map((d) => `${d.slice(0, 4)}년 ${fmtDayTitle(d)}`).join(", ")}…`;
  } else if (repeat) {
    $("ev-repeat-hint").textContent = "고른 날짜부터 해마다 같은 날에 표시합니다.";
  }
}

async function onSaveEvent() {
  const title = $("ev-title").value.trim();
  const repeat = $("ev-repeat").value || null;
  const lunar = lunarInputs();
  const date = repeat === "lunar" ? lunarToSolar(lunar.year, lunar.month, lunar.day) : $("ev-date").value;
  if (!title) return toast("제목을 입력하세요.");
  if (!date) return toast("날짜를 선택하세요.");
  const endDate = repeat ? "" : $("ev-enddate").value;
  if (endDate && endDate < date) return toast("끝나는 날이 시작하는 날보다 빠릅니다.");
  const allDay = $("ev-allday").checked;
  const ev = {
    id: state.editingEventId,
    title,
    date,
    endDate: endDate > date ? endDate : null,
    allDay,
    start: allDay ? null : ($("ev-start").value || null),
    end: allDay ? null : ($("ev-end").value || null),
    desc: $("ev-desc").value.trim(),
    category: $("ev-category").value,
    repeat,
    lunarMonth: repeat === "lunar" ? lunar.month : null,
    lunarDay: repeat === "lunar" ? lunar.day : null,
  };
  try {
    await saveEvent(ev);
    closeEventModal();
    // 반복 일정은 보고 있던 날짜 이후의 첫 날로
    selectDate(expandRepeat(ev).find((e) => e.date >= state.selected)?.date || date);
    refreshEvents();
    toast("일정을 저장했습니다.");
  } catch (e) {
    console.error("일정 저장 오류", e);
    toast("저장에 실패했습니다.");
  }
}

async function onDeleteEvent() {
  if (!state.editingEventId) return;
  if (!confirm($("ev-repeat").value ? "매년 반복되는 일정입니다. 모든 해에서 삭제할까요?" : "이 일정을 삭제할까요?")) return;
  try {
    await deleteEvent({ id: state.editingEventId });
    closeEventModal();
    toast("일정을 삭제했습니다.");
    refreshEvents();
  } catch (e) {
    console.error("일정 삭제 오류", e);
    toast("삭제에 실패했습니다.");
  }
}

// ============================================================
//  메모
// ============================================================
let memoUnsub = null;

// ---------- 메모 항목(카테고리) 관리 ----------
function loadSavedMemoCats() {
  try { return JSON.parse(localStorage.getItem(LOCAL_MEMOCATS_KEY)) || []; }
  catch { return []; }
}
function persistMemoCats() {
  // 기본 항목을 제외한 사용자 추가 항목만 저장
  const extra = state.memoCats.filter((c) => !DEFAULT_MEMO_CATS.includes(c));
  localStorage.setItem(LOCAL_MEMOCATS_KEY, JSON.stringify(extra));
  cloudSet("memocats", extra);
}
function rebuildMemoCats() {
  const fromMemos = state.memos.map((m) => m.category).filter((c) => c && c !== UNCAT);
  state.memoCats = [...new Set([...DEFAULT_MEMO_CATS, ...loadSavedMemoCats(), ...fromMemos])];
}
function currentMemoCat() {
  return $("memo-category").value || state.memoCats[0] || DEFAULT_MEMO_CATS[0];
}
function renderMemoCatSelect() {
  const sel = $("memo-category");
  const prev = sel.value;
  sel.innerHTML = "";
  for (const c of state.memoCats) {
    const opt = document.createElement("option");
    opt.value = c;
    opt.textContent = c;
    sel.appendChild(opt);
  }
  if (prev && state.memoCats.includes(prev)) sel.value = prev;
}
function addMemoCategory() {
  const name = (prompt("새 항목 이름을 입력하세요 (예: 학생상담, 아이디어)") || "").trim();
  if (!name) return;
  if (name === UNCAT) return toast(`"${UNCAT}"는 사용할 수 없는 이름입니다.`);
  if (state.memoCats.includes(name)) {
    $("memo-category").value = name;
    return toast("이미 있는 항목입니다.");
  }
  state.memoCats.push(name);
  persistMemoCats();
  renderMemoCatSelect();
  $("memo-category").value = name;
  $("memo-text").focus();
}

// ---------- 메모 추가/삭제/이동 ----------
// ---------- 메모 속 날짜 인식 → 달력 자동 반영 ----------
// 지원: 2026-07-15 · 7월 15일 · 7/15 · 오늘/내일/모레 (+ 14:00 · 오후 2시 · 2시 30분)
function extractDateFromMemo(text) {
  const now = new Date();
  let date = null, matched = "";
  let m;

  if ((m = /(\d{4})[.\/\-](\d{1,2})[.\/\-](\d{1,2})/.exec(text))) {
    const [, y, mo, d] = m.map(Number);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) { date = `${m[1]}-${pad(mo)}-${pad(d)}`; matched = m[0]; }
  } else if ((m = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/.exec(text))) {
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      let y = now.getFullYear();
      const cand = new Date(y, mo - 1, d);
      if (cand < now && (now - cand) / 86400000 > 120) y++;   // 4달 넘게 지난 날짜면 내년으로
      date = `${y}-${pad(mo)}-${pad(d)}`; matched = m[0];
    }
  } else if ((m = /(?:^|[^\d.\/])(\d{1,2})\/(\d{1,2})(?![\d\/])/.exec(text))) {
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      let y = now.getFullYear();
      const cand = new Date(y, mo - 1, d);
      if (cand < now && (now - cand) / 86400000 > 120) y++;
      date = `${y}-${pad(mo)}-${pad(d)}`; matched = m[1] + "/" + m[2];
    }
  } else if ((m = /오늘|내일|모레/.exec(text))) {
    const offset = { "오늘": 0, "내일": 1, "모레": 2 }[m[0]];
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    date = ymd(d); matched = m[0];
  }
  if (!date) return null;

  // 시간 추출 (선택)
  let time = null, timeMatched = "";
  let t;
  if ((t = /(\d{1,2}):(\d{2})/.exec(text))) {
    const h = Number(t[1]), mi = Number(t[2]);
    if (h <= 23 && mi <= 59) { time = `${pad(h)}:${pad(mi)}`; timeMatched = t[0]; }
  } else if ((t = /(오전|오후)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*(반))?/.exec(text))) {
    let h = Number(t[2]);
    const mi = t[4] ? 30 : Number(t[3] || 0);
    if (h >= 1 && h <= 24 && mi <= 59) {
      if (t[1] === "오후" && h < 12) h += 12;
      if (!t[1] && h <= 8) h += 12;   // 표기 없는 1~8시는 오후로 간주 (학교 일과 기준)
      if (h === 24) h = 0;
      time = `${pad(h)}:${pad(mi)}`; timeMatched = t[0];
    }
  }

  // 일정 제목: 날짜·시간 표현을 뺀 첫 줄
  let title = text.replace(matched, " ");
  if (timeMatched) title = title.replace(timeMatched, " ");
  title = title.split("\n")[0].replace(/\s+/g, " ").replace(/^[\s,.\-~에은는]+|[\s,.\-~에은는]+$/g, "").trim();
  if (title.length > 30) title = title.slice(0, 30) + "…";
  if (!title) title = "메모 일정";

  return { date, time, title };
}

async function addMemo() {
  const text = $("memo-text").value.trim();
  if (!text) return;
  const category = currentMemoCat();
  if (state.synced && fb) {
    const { addDoc, collection, serverTimestamp } = fb.fs;
    await addDoc(collection(fb.db, "users", state.user.uid, "memos"), {
      text, category, color: "default", pinned: false, createdAt: serverTimestamp(),
    });
  } else {
    const memos = loadLocal(LOCAL_MEMOS_KEY);
    memos.push({ id: uid(), text, category, color: "default", pinned: false, createdAt: Date.now() });
    saveLocal(LOCAL_MEMOS_KEY, memos);
    state.memos = loadLocalMemos();
    renderMemos();
  }
  $("memo-text").value = "";
  $("memo-text").style.height = "auto";

  // 날짜가 들어 있으면 달력에도 자동 등록
  try {
    const hit = extractDateFromMemo(text);
    if (hit) {
      await saveEvent({
        id: null,
        title: hit.title,
        date: hit.date,
        allDay: !hit.time,
        start: hit.time || "",
        end: "",
        desc: `메모에서 자동 등록:\n${text}`,
        category: "personal",
      });
      refreshEvents();
      toast(`📅 달력에도 추가했어요 — ${fmtDdayDate(hit.date)}${hit.time ? " " + hit.time : ""} '${hit.title}'`, 6000);
    }
  } catch (e) {
    console.error("메모→달력 자동 등록 실패", e);
  }
}

// 메모 속성 변경(색상/고정) 공통 처리
async function updateMemo(id, patch) {
  if (state.synced && fb) {
    const { updateDoc, doc } = fb.fs;
    await updateDoc(doc(fb.db, "users", state.user.uid, "memos", id), patch);
  } else {
    const memos = loadLocal(LOCAL_MEMOS_KEY);
    const m = memos.find((x) => x.id === id);
    if (m) { Object.assign(m, patch); saveLocal(LOCAL_MEMOS_KEY, memos); }
    state.memos = loadLocalMemos();
    renderMemos();
  }
}
function setMemoColor(id, color) {
  state.paletteFor = null;
  updateMemo(id, { color });
}
function togglePin(id, pinned) {
  updateMemo(id, { pinned: !pinned });
}

async function removeMemo(id) {
  if (state.synced && fb) {
    const { deleteDoc, doc } = fb.fs;
    await deleteDoc(doc(fb.db, "users", state.user.uid, "memos", id));
  } else {
    saveLocal(LOCAL_MEMOS_KEY, loadLocal(LOCAL_MEMOS_KEY).filter((m) => m.id !== id));
    state.memos = loadLocalMemos();
    renderMemos();
  }
}

async function moveMemo(id, category) {
  if (state.synced && fb) {
    const { updateDoc, doc } = fb.fs;
    await updateDoc(doc(fb.db, "users", state.user.uid, "memos", id), { category });
  } else {
    const memos = loadLocal(LOCAL_MEMOS_KEY);
    const m = memos.find((x) => x.id === id);
    if (m) { m.category = category; saveLocal(LOCAL_MEMOS_KEY, memos); }
    state.memos = loadLocalMemos();
    renderMemos();
  }
}

function byPinnedThenDate(a, b) {
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  return (b.createdAt || 0) - (a.createdAt || 0);
}
function emptyNote(text) {
  const p = document.createElement("div");
  p.className = "empty-note";
  p.textContent = text;
  return p;
}

// 홈 대시보드의 최근 메모 카드 (고정 우선 + 최신순 5개)
function renderDashMemos() {
  const box = $("dash-memos");
  if (!box) return;
  const memos = [...state.memos].sort(byPinnedThenDate).slice(0, 5);
  if (!memos.length) {
    box.innerHTML = '<div class="today-timetable-empty">메모가 없습니다. 메모 탭에서 작성해 보세요.</div>';
    return;
  }
  box.innerHTML = memos.map((m) => `
    <div class="dash-memo mc-${m.color || "default"}" title="메모 탭으로 이동">
      ${m.pinned ? '<span class="dash-memo-pin">📌</span>' : ""}
      <span class="dash-memo-text">${escapeHtml(m.text)}</span>
      ${m.category ? `<span class="dash-memo-cat">${escapeHtml(m.category)}</span>` : ""}
    </div>`).join("");
}

// 메모가 특정 항목에 속하는지 (미분류 포함)
function memoInCat(m, cat) {
  return cat === UNCAT
    ? (!m.category || !state.memoCats.includes(m.category))
    : m.category === cat;
}
// 항목 필터 칩 (전체 · 수업 · 업무 · 개인 · … · 미분류)
function renderMemoFilter() {
  const bar = $("memo-filter");
  if (!bar) return;
  const hasUncat = state.memos.some((m) => memoInCat(m, UNCAT));
  const chips = [{ key: "all", label: "전체" }, ...state.memoCats.map((c) => ({ key: c, label: c }))];
  if (hasUncat) chips.push({ key: UNCAT, label: UNCAT });
  if (state.memoFilter !== "all" && !chips.some((c) => c.key === state.memoFilter)) state.memoFilter = "all";
  const countOf = (key) => key === "all" ? state.memos.length : state.memos.filter((m) => memoInCat(m, key)).length;
  bar.innerHTML = chips.map((c) =>
    `<button class="memo-chip${state.memoFilter === c.key ? " active" : ""}" data-cat="${escapeHtml(c.key)}">${escapeHtml(c.label)} ${countOf(c.key)}</button>`
  ).join("");
}

function renderMemos() {
  renderDashMemos();
  rebuildMemoCats();
  renderMemoCatSelect();
  renderMemoFilter();

  const list = $("memo-list");
  list.innerHTML = "";
  $("memo-count").textContent = state.memos.length ? `${state.memos.length}개` : "";

  if (!state.memos.length) {
    list.appendChild(emptyNote("메모가 없습니다. 위에 작성해 보세요."));
    return;
  }

  const term = state.memoSearch.trim().toLowerCase();

  // 검색 중: 그룹 없이 평면 결과
  if (term) {
    const found = state.memos
      .filter((m) => (m.text || "").toLowerCase().includes(term))
      .sort(byPinnedThenDate);
    if (!found.length) {
      list.appendChild(emptyNote(`"${state.memoSearch}" 검색 결과가 없습니다.`));
      return;
    }
    list.appendChild(makeMemoGroup("🔍 검색 결과", found));
    return;
  }

  // 특정 항목 필터 선택 시: 그 항목만 평면 목록(고정 먼저)
  if (state.memoFilter !== "all") {
    const items = state.memos.filter((m) => memoInCat(m, state.memoFilter)).sort(byPinnedThenDate);
    if (!items.length) {
      list.appendChild(emptyNote(`'${state.memoFilter}' 항목의 메모가 없습니다.`));
      return;
    }
    list.appendChild(makeMemoGroup(state.memoFilter, items));
    return;
  }

  // 고정된 메모 먼저 (항목 무관)
  const pinned = state.memos.filter((m) => m.pinned).sort(byPinnedThenDate);
  if (pinned.length) list.appendChild(makeMemoGroup("📌 고정됨", pinned));

  // 나머지: 항목(라벨)별 그룹
  const rest = state.memos.filter((m) => !m.pinned);
  const order = [...state.memoCats];
  const hasUncat = rest.some((m) => !m.category || !state.memoCats.includes(m.category));
  if (hasUncat) order.push(UNCAT);

  for (const cat of order) {
    const items = rest.filter((m) =>
      cat === UNCAT
        ? (!m.category || !state.memoCats.includes(m.category))
        : m.category === cat
    );
    if (items.length) list.appendChild(makeMemoGroup(cat, items));
  }
}

function makeMemoGroup(label, items) {
  const group = document.createElement("div");
  group.className = "memo-group";

  const head = document.createElement("div");
  head.className = "memo-group-head";
  const name = document.createElement("span");
  name.className = "memo-group-name";
  name.textContent = label;
  const count = document.createElement("span");
  count.className = "memo-group-count";
  count.textContent = items.length;
  head.append(name, count);

  const ul = document.createElement("ul");
  ul.className = "memo-group-items";
  for (const m of items) ul.appendChild(makeMemoItem(m));

  group.append(head, ul);
  return group;
}

function iconBtn(label, title) {
  const b = document.createElement("button");
  b.className = "memo-ibtn";
  b.textContent = label;
  b.title = title;
  return b;
}

function makeColorPalette(m) {
  const wrap = document.createElement("div");
  wrap.className = "memo-palette";
  const cur = MEMO_COLORS.includes(m.color) ? m.color : "default";
  for (const c of MEMO_COLORS) {
    const sw = document.createElement("button");
    sw.className = `memo-swatch sw-${c}` + (c === cur ? " sel" : "");
    sw.title = c === "default" ? "기본" : c;
    sw.addEventListener("click", () => setMemoColor(m.id, c));
    wrap.appendChild(sw);
  }
  return wrap;
}

function makeMemoItem(m) {
  const li = document.createElement("li");
  const color = MEMO_COLORS.includes(m.color) ? m.color : "default";
  li.className = `memo-item mc-${color}` + (m.pinned ? " pinned" : "");

  if (m.pinned) {
    const badge = document.createElement("span");
    badge.className = "memo-pin-badge";
    badge.textContent = "📌";
    li.appendChild(badge);
  }

  const content = document.createElement("div");
  content.className = "memo-content";
  content.textContent = m.text;
  content.title = "클릭하여 수정";
  content.addEventListener("click", () => startMemoEdit(li, m));
  li.appendChild(content);

  const foot = document.createElement("div");
  foot.className = "memo-foot";
  const date = document.createElement("span");
  date.className = "memo-date";
  date.textContent = m.createdAt
    ? new Date(m.createdAt).toLocaleDateString("ko-KR", { month: "short", day: "numeric" })
    : "";
  foot.appendChild(date);

  const actions = document.createElement("div");
  actions.className = "memo-actions";

  // 고정
  const pin = iconBtn(m.pinned ? "📌" : "📍", m.pinned ? "고정 해제" : "고정");
  if (m.pinned) pin.classList.add("on");
  pin.addEventListener("click", () => togglePin(m.id, m.pinned));

  // 색상
  const palette = iconBtn("🎨", "색상 바꾸기");
  palette.addEventListener("click", () => {
    state.paletteFor = state.paletteFor === m.id ? null : m.id;
    renderMemos();
  });

  // 항목 이동
  const cat = (m.category && state.memoCats.includes(m.category)) ? m.category : UNCAT;
  const move = document.createElement("select");
  move.className = "memo-move";
  move.title = "항목(라벨) 이동";
  const opts = cat === UNCAT ? [UNCAT, ...state.memoCats] : [...state.memoCats];
  for (const c of opts) {
    const o = document.createElement("option");
    o.value = c;
    o.textContent = c;
    move.appendChild(o);
  }
  move.value = cat;
  move.addEventListener("change", () => {
    if (move.value !== cat && move.value !== UNCAT) moveMemo(m.id, move.value);
  });

  // 수정
  const edit = iconBtn("✏️", "수정");
  edit.addEventListener("click", () => startMemoEdit(li, m));

  // 삭제
  const del = iconBtn("🗑", "삭제");
  del.classList.add("memo-del");
  del.addEventListener("click", () => removeMemo(m.id));

  actions.append(pin, palette, move, edit, del);
  foot.appendChild(actions);
  li.appendChild(foot);

  if (state.paletteFor === m.id) li.appendChild(makeColorPalette(m));

  return li;
}

// 메모 제자리 수정: 본문을 textarea로 바꿔 편집, 블러/Ctrl+Enter 저장, Esc 취소
function startMemoEdit(li, m) {
  if (li.querySelector(".memo-edit")) return;   // 이미 편집 중
  const content = li.querySelector(".memo-content");
  if (!content) return;

  const ta = document.createElement("textarea");
  ta.className = "memo-edit";
  ta.value = m.text;
  content.replaceWith(ta);
  ta.style.height = "auto";
  ta.style.height = ta.scrollHeight + "px";
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.addEventListener("input", () => {
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + "px";
  });

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const text = ta.value.trim();
    if (!save || text === m.text.trim()) { renderMemos(); return; }   // 변경 없음/취소 → 원상복구
    if (!text) {
      if (confirm("내용이 비었습니다. 이 메모를 삭제할까요?")) await removeMemo(m.id);
      else renderMemos();
      return;
    }
    await updateMemo(m.id, { text });
    toast("메모를 수정했습니다");
  };
  ta.addEventListener("blur", () => finish(true));
  ta.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); ta.blur(); }
    if (e.key === "Escape") finish(false);
  });
}

function subscribeMemos() {
  if (!(state.synced && fb)) {
    state.memos = loadLocalMemos();
    renderMemos();
    return;
  }
  const { collection, onSnapshot, query, orderBy } = fb.fs;
  const q = query(
    collection(fb.db, "users", state.user.uid, "memos"),
    orderBy("createdAt", "desc")
  );
  if (memoUnsub) memoUnsub();
  memoUnsub = onSnapshot(q, (snap) => {
    state.memos = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        text: data.text,
        category: data.category || "",
        color: data.color || "default",
        pinned: !!data.pinned,
        createdAt: data.createdAt?.toMillis ? data.createdAt.toMillis() : Date.now(),
      };
    });
    state.cloudReady.memos = true;
    renderMemos();
  });
}

// ============================================================
//  인증 / Firebase 초기화
// ============================================================
async function initFirebase() {
  const appMod = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js");
  const authMod = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js");
  const fsMod = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js");

  const app = appMod.initializeApp(firebaseConfig);
  const auth = authMod.getAuth(app);
  const db = fsMod.getFirestore(app);
  fb = { app, auth, db, authMod, fs: fsMod };

  authMod.onAuthStateChanged(auth, async (user) => {
    state.user = user || null;
    updateAccountUI();
    if (user && !isOwner()) {
      // 허용되지 않은 계정: 어떤 구독도, 어떤 업로드도 하지 않는다.
      // (이 기기의 로컬 자료가 남의 계정 클라우드로 올라가는 것을 막는 핵심 분기)
      state.synced = false;
      migrationChecked = true;   // 업로드 제안이 뜨지 않도록
      if (memoUnsub) { memoUnsub(); memoUnsub = null; }
      if (eventsUnsub) { eventsUnsub(); eventsUnsub = null; }
      if (todosUnsub) { todosUnsub(); todosUnsub = null; }
      unsubscribeState();
      clearPersonalStateInMemory();
    } else if (user) {
      state.synced = true;
      state.cloudReady = { events: false, memos: false, todos: false };
      subscribeMemos();
      subscribeEvents();
      subscribeTodos();
      subscribeState();   // 학생·자리배치·출결·관찰·진도·설정 기기 간 동기화
      refreshEvents();
      if (startedLocked) { startedLocked = false; setView(homeView()); }
      // 로그인/세션복원 어느 경우든, 이 기기의 로컬 데이터가 있으면 1회 업로드 제안
      if (!migrationChecked) {
        migrationChecked = true;
        await maybeMigrateLocal(user);
      }
      // 게시판 공유가 켜져 있으면 로그인 시점에 최신 출결을 한 번 발행
      if (attShare) publishAttendance();
    } else {
      state.synced = false;
      state.allEvents = [];
      migrationChecked = false;
      if (memoUnsub) { memoUnsub(); memoUnsub = null; }
      if (eventsUnsub) { eventsUnsub(); eventsUnsub = null; }
      if (todosUnsub) { todosUnsub(); todosUnsub = null; }
      unsubscribeState();
      subscribeMemos();   // 로컬 메모로 폴백
      subscribeTodos();
      refreshEvents();
    }
    if (state.activeView === "home") renderDashboard();
    if (state.activeView === "settings") renderSyncStatus();
  });

  // 리디렉션 로그인으로 돌아온 경우 환영 메시지
  try {
    const redirectResult = await authMod.getRedirectResult(auth);
    if (redirectResult && redirectResult.user) afterSignIn(redirectResult);
  } catch (e) {
    console.error("리디렉션 결과 오류", e);
    toast(authErrorMessage(e), 7000);
  }
}

// 로그인 오류를 사람이 읽을 수 있게 변환
function authErrorMessage(e) {
  const code = e?.code || "";
  const map = {
    "auth/unauthorized-domain": "이 주소가 Firebase '승인된 도메인'에 없습니다.",
    "auth/operation-not-allowed": "구글 로그인이 Firebase에서 사용 설정되지 않았습니다.",
    "auth/popup-blocked": "브라우저가 로그인 팝업을 차단했습니다.",
    "auth/popup-closed-by-user": "로그인 창이 닫혔습니다. 다시 시도해 주세요.",
    "auth/cancelled-popup-request": "로그인 요청이 취소되었습니다.",
    "auth/network-request-failed": "네트워크 오류입니다. 연결을 확인해 주세요.",
    "auth/internal-error": "인증 처리 중 오류가 발생했습니다.",
    "auth/invalid-api-key": "Firebase API 키가 올바르지 않습니다.",
  };
  const friendly = map[code] || "로그인에 실패했습니다.";
  return code ? `${friendly}  [${code}]` : friendly;
}

// 로그인 성공 환영 메시지 (데이터 로딩/마이그레이션은 onAuthStateChanged에서 처리)
function afterSignIn(result) {
  toast(`${result.user.displayName || "사용자"}님 로그인 완료`);
}

async function login() {
  if (!fb) return;
  const { GoogleAuthProvider, signInWithPopup, signInWithRedirect } = fb.authMod;
  const provider = new GoogleAuthProvider();
  // 구글 캘린더 등 민감한 권한은 요청하지 않음(→ '확인되지 않은 앱' 경고 없음)
  try {
    const result = await signInWithPopup(fb.auth, provider);
    await afterSignIn(result);
  } catch (e) {
    console.error("로그인 오류", e);
    const code = e?.code || "";
    // 팝업이 막히거나 미지원 환경(모바일 등)이면 페이지 이동 방식으로 재시도
    if (["auth/popup-blocked", "auth/cancelled-popup-request",
         "auth/popup-closed-by-user", "auth/operation-not-supported-in-this-environment"].includes(code)) {
      try {
        toast("팝업이 막혀 페이지 이동 방식으로 로그인합니다…");
        await signInWithRedirect(fb.auth, provider);
        return;
      } catch (e2) {
        console.error("리디렉션 로그인 오류", e2);
        toast(authErrorMessage(e2), 7000);
        return;
      }
    }
    toast(authErrorMessage(e), 7000);
  }
}

// 로그인 시, 이 기기에만 있던 로컬 메모·일정·할 일을 클라우드로 올림
async function maybeMigrateLocal(user) {
  const localMemos = loadLocal(LOCAL_MEMOS_KEY);
  const localEvents = loadLocal(LOCAL_EVENTS_KEY);
  const localTodos = loadLocal(LOCAL_TODOS_KEY);
  if (!localMemos.length && !localEvents.length && !localTodos.length) return;

  const ok = confirm(
    `이 기기에만 저장된 메모 ${localMemos.length}개, 일정 ${localEvents.length}개, 할 일 ${localTodos.length}개가 있습니다.\n` +
    `내 계정(클라우드)으로 올려서 다른 기기에서도 보이게 할까요?`
  );
  if (!ok) return;

  const res = await addMissingToCloud(user.uid, { memos: localMemos, events: localEvents, todos: localTodos });

  // 모두 올라간 종류만 이 기기에서 정리(중복 방지)
  if (!res.memos.failed) saveLocal(LOCAL_MEMOS_KEY, []);
  if (!res.events.failed) saveLocal(LOCAL_EVENTS_KEY, []);
  if (!res.todos.failed) saveLocal(LOCAL_TODOS_KEY, []);

  toast(`클라우드로 올렸습니다 (메모 ${res.memos.added}, 일정 ${res.events.added}, 할 일 ${res.todos.added})${describeSkips(res)}`);
}

// 같은 자료인지 가리는 기준과, Firestore에 저장하는 모양
const LIST_KINDS = {
  memos: {
    lk: LOCAL_MEMOS_KEY,
    key: (m) => JSON.stringify([m.text, m.createdAt || 0]),
    toDoc: (m, ts) => ({ text: m.text, category: m.category || "", color: m.color || "default", pinned: !!m.pinned, createdAt: ts(m.createdAt) }),
  },
  events: {
    lk: LOCAL_EVENTS_KEY,
    key: (e) => JSON.stringify([e.title, e.date, eventEnd(e), e.start || "", e.desc || ""]),
    toDoc: (e) => eventDoc(e),
  },
  todos: {
    lk: LOCAL_TODOS_KEY,
    key: (t) => JSON.stringify([t.text, t.createdAt || 0]),
    toDoc: (t, ts) => ({ text: t.text, done: !!t.done, createdAt: ts(t.createdAt) }),
  },
};

// 클라우드에 아직 없는 것만 더한다. 결과: { 종류: {added, skipped, failed} }
async function addMissingToCloud(uidStr, lists) {
  const { addDoc, collection, getDocs, Timestamp } = fb.fs;
  const ts = (ms) => Timestamp.fromMillis(ms || Date.now());
  const out = {};
  for (const [name, kind] of Object.entries(LIST_KINDS)) {
    const items = lists[name] || [];
    const r = out[name] = { added: 0, skipped: 0, failed: 0 };
    if (!items.length) continue;
    const col = collection(fb.db, "users", uidStr, name);
    try {
      const snap = await getDocs(col);
      const have = new Set(snap.docs.map((d) => {
        const x = d.data();
        return kind.key({ ...x, createdAt: x.createdAt?.toMillis ? x.createdAt.toMillis() : x.createdAt });
      }));
      for (const it of items) {
        const k = kind.key(it);
        if (have.has(k)) { r.skipped++; continue; }
        try { await addDoc(col, kind.toDoc(it, ts)); have.add(k); r.added++; }
        catch (e) { r.failed++; console.error("클라우드에 더하기 실패:", name, e); }
      }
    } catch (e) {
      r.failed = items.length;   // 무엇이 있는지 모르면 더하지 않는다 (중복 방지)
      console.error("클라우드 목록 읽기 실패:", name, e);
    }
  }
  return out;
}
function describeSkips(res) {
  const sum = (k) => Object.values(res).reduce((n, r) => n + r[k], 0);
  return (sum("skipped") ? ` · 이미 있는 ${sum("skipped")}개는 건너뜀` : "")
    + (sum("failed") ? ` · ${sum("failed")}개는 실패` : "");
}

async function logout() {
  if (!fb) return;
  // 로그아웃하면 게스트 잠금을 다시 건다 (교실 공용 PC 대비)
  guestUnlocked = false;
  try { sessionStorage.removeItem(SESSION_UNLOCK_KEY); } catch {}
  await fb.authMod.signOut(fb.auth);
  toast("로그아웃 되었습니다.");
}

function updateAccountUI() {
  const badge = $("mode-badge");
  if (state.user && !isOwner()) {
    $("user-name").textContent = state.user.email || "";
    $("login-btn").classList.add("hidden");
    $("logout-btn").classList.remove("hidden");
    badge.textContent = "도구만 사용 가능";
    badge.classList.remove("synced");
  } else if (state.user) {
    $("user-name").textContent = state.user.displayName || state.user.email || "";
    $("login-btn").classList.add("hidden");
    $("logout-btn").classList.remove("hidden");
    badge.textContent = "구글 동기화 중";
    badge.classList.add("synced");
  } else {
    $("user-name").textContent = "";
    $("login-btn").classList.toggle("hidden", !isConfigured);
    $("logout-btn").classList.add("hidden");
    badge.textContent = isConfigured ? "로그인 필요" : "로컬 저장 모드";
    badge.classList.remove("synced");
  }
  applyAuthGate();
}

// ============================================================
//  대시보드 (홈) — D-Day / 오늘 일정 / 요약
// ============================================================
function dateDiffDays(fromStr, toStr) {
  const [y1, m1, d1] = fromStr.split("-").map(Number);
  const [y2, m2, d2] = toStr.split("-").map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}
function fmtDdayDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wd = ["일", "월", "화", "수", "목", "금", "토"][new Date(y, m - 1, d).getDay()];
  return `${m}월 ${d}일 (${wd})`;
}

// 다가오는 일정: 학사일정(제목별 가장 가까운 것 4개) + 내 일정(내일부터 3개)
// 따로 뽑아서 합쳐야 내 일정이 많아도 시험·방학 같은 학사일정이 밀려나지 않는다
function upcomingEvents() {
  const today = todayStr();
  const titles = new Set();
  const academic = academicRanges.filter((e) => {
    if (eventEnd(e) < today || titles.has(e.title)) return false;
    titles.add(e.title);
    return true;
  }).slice(0, 4);
  const mine = oncePerRepeat(userEvents())
    .filter((e) => e.date > today)
    .sort((a, b) => a.date.localeCompare(b.date) || compareInDay(a, b))
    .slice(0, 3);
  return [...academic, ...mine].sort((a, b) => a.date.localeCompare(b.date) || compareInDay(a, b));
}

function renderDday() {
  const box = $("dday-list");
  const today = todayStr();
  const items = upcomingEvents();
  box.replaceChildren(...(items.length ? items.map((ev) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `dday-item ${eventClass(ev)}`;
    const badge = document.createElement("span");
    badge.className = "dday-badge" + (dateDiffDays(today, ev.date) <= 7 ? " soon" : "");
    badge.textContent = ddayText(ev);
    const info = document.createElement("span");
    info.className = "dday-info";
    const t = document.createElement("span"); t.className = "dday-title"; t.textContent = ev.title;
    const d = document.createElement("span"); d.className = "dday-date";
    d.textContent = fmtEventDate(ev) + (ev.start && !ev.allDay ? ` ${ev.start}` : "");
    info.append(t, d);
    row.append(badge, info);
    row.addEventListener("click", () => gotoCalendar(ev.date < today ? today : ev.date));
    return row;
  }) : [emptyNote("다가오는 일정이 없습니다.")]));
}

// 오늘 일정 (학사 + 내 일정)
function todaysEvents() {
  return eventsOn(todayStr(), [...academicRanges, ...userEvents()]);
}

function renderTodayEvents() {
  const ul = $("today-events");
  ul.innerHTML = "";
  const evs = todaysEvents();
  if (!evs.length) { ul.appendChild(emptyNote("오늘 일정이 없습니다.")); return; }
  for (const ev of evs) {
    const li = document.createElement("li");
    li.className = `today-ev ${eventClass(ev)}`;
    const time = document.createElement("span");
    time.className = "t-time";
    time.textContent = (ev.allDay || !ev.start) ? "종일" : ev.start;
    const title = document.createElement("span");
    title.className = "t-title";
    title.textContent = ev.title;
    li.append(time, title);
    ul.appendChild(li);
  }
}

function renderDashboard() {
  const now = new Date();
  const wd = ["일", "월", "화", "수", "목", "금", "토"][now.getDay()];
  const teacher = state.settings?.teacher?.trim();
  const name = teacher || (state.user?.displayName ? state.user.displayName.split(" ")[0] : "");
  $("greeting").textContent = name
    ? `안녕하세요, ${name} 선생님 👋`
    : "안녕하세요, 선생님 👋";
  $("greeting-date").textContent = `${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일 (${wd})`;
  renderDday();
  renderTodayEvents();
  renderTodayTimetable();
  renderTodos();
  renderDashMemos();
}

// ============================================================
//  할 일 (체크리스트)
// ============================================================
let todosUnsub = null;
function loadLocalTodos() {
  return loadLocal(LOCAL_TODOS_KEY).sort((a, b) => (a.done - b.done) || (b.createdAt - a.createdAt));
}

async function addTodo() {
  const input = $("todo-text");
  const text = input.value.trim();
  if (!text) return;
  if (state.synced && fb) {
    const { addDoc, collection, serverTimestamp } = fb.fs;
    await addDoc(collection(fb.db, "users", state.user.uid, "todos"), { text, done: false, createdAt: serverTimestamp() });
  } else {
    const todos = loadLocal(LOCAL_TODOS_KEY);
    todos.push({ id: uid(), text, done: false, createdAt: Date.now() });
    saveLocal(LOCAL_TODOS_KEY, todos);
    state.todos = loadLocalTodos();
    renderTodos();
  }
  input.value = "";
}

async function toggleTodo(id, done) {
  if (state.synced && fb) {
    const { updateDoc, doc } = fb.fs;
    await updateDoc(doc(fb.db, "users", state.user.uid, "todos", id), { done: !done });
  } else {
    const todos = loadLocal(LOCAL_TODOS_KEY);
    const t = todos.find((x) => x.id === id);
    if (t) { t.done = !done; saveLocal(LOCAL_TODOS_KEY, todos); }
    state.todos = loadLocalTodos();
    renderTodos();
  }
}

async function removeTodo(id) {
  if (state.synced && fb) {
    const { deleteDoc, doc } = fb.fs;
    await deleteDoc(doc(fb.db, "users", state.user.uid, "todos", id));
  } else {
    saveLocal(LOCAL_TODOS_KEY, loadLocal(LOCAL_TODOS_KEY).filter((t) => t.id !== id));
    state.todos = loadLocalTodos();
    renderTodos();
  }
}

function subscribeTodos() {
  if (!(state.synced && fb)) {
    state.todos = loadLocalTodos();
    renderTodos();
    return;
  }
  const { collection, onSnapshot } = fb.fs;
  if (todosUnsub) todosUnsub();
  todosUnsub = onSnapshot(collection(fb.db, "users", state.user.uid, "todos"), (snap) => {
    state.todos = snap.docs
      .map((d) => {
        const x = d.data();
        return { id: d.id, text: x.text, done: !!x.done, createdAt: x.createdAt?.toMillis ? x.createdAt.toMillis() : Date.now() };
      })
      .sort((a, b) => (a.done - b.done) || (b.createdAt - a.createdAt));
    state.cloudReady.todos = true;
    renderTodos();
  });
}

// ============================================================
//  기기 간 동기화 — 블롭 상태(학생·자리배치·출결·학생관찰·진도·설정 등)
//  users/{uid}/state/{key} 문서에 JSON 문자열로 저장 (마지막 저장 우선)
//  자리배치 grids가 중첩 배열이라 JSON 문자열로 저장해 타입 제약 회피
// ============================================================
const stateUnsubs = [];
let applyingRemote = false;   // 원격 데이터 적용 중엔 재업로드 방지

function syncRegistry() {
  return {
    students:     { lk: LOCAL_STUDENTS_KEY, get: () => state.students,
      set: (d) => { state.students = Array.isArray(d) ? d : []; if (state.activeView === "students") renderStudents(); if (state.activeView === "seating") renderSeating(); } },
    seating:      { lk: LOCAL_SEATING_KEY, get: () => state.seating,
      set: (d) => { if (d && d.grids) state.seating = d; if (state.activeView === "seating") renderSeating(); } },
    attendance:   { lk: LOCAL_ATTENDANCE_KEY, get: () => attendance,
      set: (d) => { attendance = (d && !Array.isArray(d)) ? d : {}; if (state.activeView === "attendance") renderAttendance(); } },
    observations: { lk: LOCAL_OBS_KEY, get: () => observations,
      set: (d) => { observations = (d && !Array.isArray(d)) ? d : {}; if (state.activeView === "observe") renderObservations(); } },
    progress:     { lk: LOCAL_PROGRESS_KEY, get: () => progress,
      set: (d) => { progress = (d && !Array.isArray(d)) ? d : {}; if (state.activeView === "timetable") renderProgress(); } },
    groupsets:    { lk: LOCAL_GROUPSETS_KEY, get: () => groupSets,
      set: (d) => { groupSets = Array.isArray(d) ? d : []; if (state.activeView === "tools") renderGroupSets(); } },
    picklog:      { lk: LOCAL_PICKLOG_KEY, get: () => pickLog,
      set: (d) => { pickLog = (d && !Array.isArray(d)) ? d : {}; if (state.activeView === "tools") renderPickerHistory(); } },
    settings:     { lk: LOCAL_SETTINGS_KEY, get: () => state.settings,
      set: (d) => { if (d && !Array.isArray(d)) { state.settings = d; if (state.activeView === "settings") loadSettings(); renderDashboard(); loadComci(true); } } },
    memocats:     { lk: LOCAL_MEMOCATS_KEY, get: () => loadLocal(LOCAL_MEMOCATS_KEY),
      set: (d) => { if (Array.isArray(d)) { saveLocal(LOCAL_MEMOCATS_KEY, d); rebuildMemoCats(); if (state.activeView === "memo") renderMemos(); } } },
  };
}

// 로컬 변경을 클라우드로 (해당 키 문서 덮어쓰기)
function cloudSet(key, data) {
  if (!(state.synced && fb) || applyingRemote) return;
  if (!isOwner()) return;   // 다른 계정으로는 절대 올리지 않는다
  try {
    const { doc, setDoc, serverTimestamp } = fb.fs;
    setDoc(doc(fb.db, "users", state.user.uid, "state", key), { json: JSON.stringify(data), at: serverTimestamp() });
  } catch (e) { console.error("클라우드 저장 실패:", key, e); }
}

// 로그인 시 모든 블롭 상태 구독 (없으면 이 기기 데이터로 시드)
function subscribeState() {
  while (stateUnsubs.length) { try { stateUnsubs.pop()(); } catch (e) {} }
  if (!(state.synced && fb)) return;
  const { doc, onSnapshot } = fb.fs;
  const reg = syncRegistry();
  for (const key of Object.keys(reg)) {
    const r = reg[key];
    const ref = doc(fb.db, "users", state.user.uid, "state", key);
    const unsub = onSnapshot(ref, (snap) => {
      if (snap.exists() && snap.data().json != null) {
        let d; try { d = JSON.parse(snap.data().json); } catch (e) { return; }
        applyingRemote = true;
        try { r.set(d); saveLocal(r.lk, d); } finally { applyingRemote = false; }
      } else {
        // 클라우드에 아직 없으면 이 기기 데이터로 최초 업로드
        const local = r.get();
        if (local && (Array.isArray(local) ? local.length : Object.keys(local).length)) cloudSet(key, local);
      }
    }, (err) => console.error("상태 구독 오류:", key, err));
    stateUnsubs.push(unsub);
  }
}
function unsubscribeState() {
  while (stateUnsubs.length) { try { stateUnsubs.pop()(); } catch (e) {} }
}

// ---------- 설정: 동기화 상태 표시 / 수동 올리기·받기 ----------
const SYNC_LABELS = {
  students: "학생 명단", seating: "자리배치", attendance: "출결",
  observations: "학생관찰", progress: "수업진도", picklog: "뽑기 기록",
  settings: "설정", memocats: "메모 항목", groupsets: "저장한 모둠",
};
function countOf(d) {
  if (!d) return 0;
  return Array.isArray(d) ? d.length : Object.keys(d).length;
}
function renderSyncStatus(detail) {
  const box = $("sync-status");
  if (!box) return;
  if (!isConfigured) {
    box.innerHTML = '<span class="sync-badge off">동기화 꺼짐</span> Firebase 설정이 없습니다.';
  } else if (state.synced && state.user) {
    const who = state.user.email || state.user.displayName || "";
    box.innerHTML = `<span class="sync-badge on">동기화 중</span> ${escapeHtml(who)}`;
  } else {
    box.innerHTML = '<span class="sync-badge off">로그인 필요</span> 오른쪽 위 <b>구글 로그인</b>을 눌러 주세요. 두 기기 모두 같은 계정으로 로그인해야 합니다.';
  }
  const det = $("sync-detail");
  if (det) {
    if (detail) det.textContent = detail;
    else {
      const reg = syncRegistry();
      det.textContent = "이 기기: " + Object.keys(reg)
        .map((k) => `${SYNC_LABELS[k] || k} ${countOf(reg[k].get())}`).join(" · ");
    }
  }
}
// 이 기기 내용을 클라우드로 전부 올리기
async function syncPushAll() {
  if (!(state.synced && fb)) { toast("먼저 구글 로그인을 해주세요"); return; }
  const reg = syncRegistry();
  const { doc, setDoc, serverTimestamp } = fb.fs;
  let n = 0;
  for (const key of Object.keys(reg)) {
    const data = reg[key].get();
    if (!countOf(data)) continue;
    try {
      await setDoc(doc(fb.db, "users", state.user.uid, "state", key), { json: JSON.stringify(data), at: serverTimestamp() });
      n++;
    } catch (e) { console.error("올리기 실패:", key, e); }
  }
  renderSyncStatus(`⬆️ ${n}개 항목을 클라우드로 올렸습니다. 다른 기기에서 '클라우드에서 받기'를 누르세요.`);
  toast(`⬆️ ${n}개 항목을 올렸습니다`);
}
// 클라우드 내용을 이 기기로 전부 받기
async function syncPullAll() {
  if (!(state.synced && fb)) { toast("먼저 구글 로그인을 해주세요"); return; }
  const reg = syncRegistry();
  const { doc, getDoc } = fb.fs;
  let n = 0, empty = [];
  for (const key of Object.keys(reg)) {
    try {
      const snap = await getDoc(doc(fb.db, "users", state.user.uid, "state", key));
      if (snap.exists() && snap.data().json != null) {
        const d = JSON.parse(snap.data().json);
        applyingRemote = true;
        try { reg[key].set(d); saveLocal(reg[key].lk, d); } finally { applyingRemote = false; }
        n++;
      } else empty.push(SYNC_LABELS[key] || key);
    } catch (e) { console.error("받기 실패:", key, e); }
  }
  renderSyncStatus(n
    ? `⬇️ ${n}개 항목을 받았습니다.${empty.length ? " (클라우드에 없음: " + empty.join(", ") + ")" : ""}`
    : "클라우드에 저장된 내용이 없습니다. 다른 기기에서 먼저 '이 기기 내용 올리기'를 눌러 주세요.");
  toast(n ? `⬇️ ${n}개 항목을 받았습니다` : "클라우드에 내용이 없습니다");
}

function renderTodos() {
  const ul = $("todo-list");
  if (!ul) return;
  ul.innerHTML = "";
  const total = state.todos.length;
  const done = state.todos.filter((t) => t.done).length;
  $("todo-progress").textContent = total ? `${done}/${total} 완료` : "";
  if (!total) { ul.appendChild(emptyNote("할 일을 추가해 보세요.")); return; }
  for (const t of state.todos) {
    const li = document.createElement("li");
    li.className = "todo-item" + (t.done ? " done" : "");
    const check = document.createElement("button");
    check.className = "todo-check";
    check.textContent = t.done ? "✓" : "";
    check.title = t.done ? "완료 취소" : "완료";
    check.addEventListener("click", () => toggleTodo(t.id, t.done));
    const text = document.createElement("span");
    text.className = "todo-text";
    text.textContent = t.text;
    const del = document.createElement("button");
    del.className = "todo-del";
    del.textContent = "✕";
    del.title = "삭제";
    del.addEventListener("click", () => removeTodo(t.id));
    li.append(check, text, del);
    ul.appendChild(li);
  }
}

// ============================================================
//  탭(뷰) 전환
// ============================================================
function setView(name) {
  state.activeView = name;
  const allViews = ["home", "timetable", "seating", "students", "attendance", "observe", "calendar", "memo", "tools", "settings"];
  for (const v of allViews) {
    const el = $("view-" + v);
    if (el) el.classList.toggle("hidden", v !== name);
  }
  $("tabbar").querySelectorAll(".navbtn").forEach((b) => b.classList.toggle("active", b.dataset.view === name));

  // 각 뷰별 초기화
  if (name === "home") renderDashboard();
  if (name === "timetable") {
    const fr = $("tt-frame");
    const theme = document.documentElement.getAttribute("data-theme") || "light";
    if (fr && !fr.src) fr.src = `${COMCI_BASE}/?theme=${theme}`;   // 최초 진입 시에만 로드
    else if (fr) syncFrameTheme();   // 이미 로드됐으면 테마만 전달
    loadComci();
    renderProgress();
  }
  if (name === "seating") renderSeating();
  if (name === "students") renderStudents();
  if (name === "attendance") renderAttendance();
  if (name === "observe") renderObservations();
  if (name === "settings") {
    loadSettings();
    fillAggYear();
    renderAggSummary($("agg-year")?.value);
    renderSyncStatus();
  }
  if (name === "calendar") { renderCalendar(); if (state.selected) renderDayDetail(); }
  if (name === "memo") renderMemos();
  if (name === "tools") renderToolClassSelects();
  else { if (noiseStream) stopNoise(); stopAlarm(); stopVoiceTool(); }   // 도구 벗어나면 마이크·알람 정리

  window.scrollTo(0, 0);
}

// ============================================================
//  다크 모드
// ============================================================
const THEME_KEY = "myplanner.theme";

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const btn = $("theme-btn");
  if (btn) {
    btn.textContent = theme === "dark" ? "☀️" : "🌙";
    btn.title = theme === "dark" ? "라이트 모드 전환" : "다크 모드 전환";
  }
  syncFrameTheme();   // 임베드된 시간표 뷰어에도 테마 전달
}

// 임베드 시간표 뷰어에 현재 테마 전달 (postMessage)
function syncFrameTheme() {
  const fr = $("tt-frame");
  const theme = document.documentElement.getAttribute("data-theme") || "light";
  if (fr && fr.contentWindow && fr.src) {
    try { fr.contentWindow.postMessage({ type: "theme", theme }, "*"); } catch (e) { /* ignore */ }
  }
}
function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme");
  const next = cur === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
}

// ============================================================
//  이벤트 바인딩 / 시작
// ============================================================
function bindEvents() {
  $("theme-btn").addEventListener("click", toggleTheme);
  $("prev-month").addEventListener("click", () => shiftMonth(-1));
  $("next-month").addEventListener("click", () => shiftMonth(1));
  $("today-btn").addEventListener("click", () => selectDate(todayStr()));
  $("calendar-grid").addEventListener("click", (e) => {
    const cell = e.target.closest(".cal-cell");
    if (cell) selectDate(cell.dataset.date);
  });
  $("calendar-grid").addEventListener("keydown", onCalendarKey);

  // 월 바로 고르기
  $("cal-title").addEventListener("click", () => toggleMonthPicker());
  $("month-picker-prev").addEventListener("click", () => { pickerYear--; renderMonthPicker(); });
  $("month-picker-next").addEventListener("click", () => { pickerYear++; renderMonthPicker(); });
  document.addEventListener("click", (e) => {
    // 누른 버튼이 다시 그려져 사라졌을 수 있으므로 지나온 경로로 판단
    if (!e.composedPath().includes($("cal-nav"))) toggleMonthPicker(false);
  });

  // 일정 검색
  $("cal-search").addEventListener("input", renderCalSearch);
  $("cal-search-clear").addEventListener("click", () => { closeCalSearch(); $("cal-search").focus(); });

  // Esc: 일정 창 → 월 고르기 → 검색 순으로 닫는다
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.isComposing) return;
    if (!$("event-modal").classList.contains("hidden")) closeEventModal();
    else if (!$("month-picker").classList.contains("hidden")) { toggleMonthPicker(false); $("cal-title").focus(); }
    else if (document.activeElement === $("cal-search")) closeCalSearch();
  });

  $("add-event-btn").addEventListener("click", () => openEventModal(null));
  $("add-today-btn").addEventListener("click", () => { state.selected = todayStr(); openEventModal(null); });
  $("today-events").addEventListener("click", () => gotoCalendar(todayStr()));
  $("ev-title").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) onSaveEvent(); });
  $("ev-date").addEventListener("change", (e) => {
    const end = $("ev-enddate");
    end.min = e.target.value;
    if (end.value && end.value < e.target.value) end.value = "";
  });
  $("ev-cancel").addEventListener("click", closeEventModal);
  $("ev-save").addEventListener("click", onSaveEvent);
  $("ev-delete").addEventListener("click", onDeleteEvent);
  $("ev-allday").addEventListener("change", toggleTimeInputs);
  $("ev-repeat").addEventListener("change", () => {
    if ($("ev-repeat").value === "lunar") fillLunarInputs();
    toggleRepeatInputs();
  });
  $("ev-lunar-row").addEventListener("change", toggleRepeatInputs);
  $("event-modal").addEventListener("click", (e) => {
    if (e.target.id === "event-modal") closeEventModal();
  });

  $("legend").querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const cat = chip.dataset.cat;
      state.filters[cat] = !state.filters[cat];
      chip.classList.toggle("active", state.filters[cat]);
      chip.setAttribute("aria-pressed", String(state.filters[cat]));
      renderCalendar();
      if (state.selected) renderDayDetail();
    });
  });

  $("login-btn").addEventListener("click", login);
  $("guest-unlock")?.addEventListener("click", guestUnlock);
  $("guest-roster")?.addEventListener("input", onGuestRosterInput);
  $("guest-roster-upload")?.addEventListener("click", () => $("guest-roster-file")?.click());
  $("guest-roster-file")?.addEventListener("change", (e) => uploadGuestRoster(e.target.files?.[0]));
  $("guest-roster-clear")?.addEventListener("click", clearGuestRoster);
  $("logout-btn").addEventListener("click", logout);

  // 탭 전환
  $("tabbar").querySelectorAll(".navbtn").forEach((b) => {
    b.addEventListener("click", () => setView(b.dataset.view));
  });
  document.querySelectorAll("[data-goto]").forEach((b) => {
    b.addEventListener("click", () => setView(b.dataset.goto));
  });

  // 할 일
  $("add-todo-btn").addEventListener("click", addTodo);
  $("todo-text").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) addTodo(); });

  // 홈의 최근 메모 → 누르면 메모 탭으로
  $("dash-memos")?.addEventListener("click", () => setView("memo"));

  $("add-memo-btn").addEventListener("click", addMemo);
  $("add-memo-cat").addEventListener("click", addMemoCategory);
  $("memo-text").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") addMemo();
  });
  // 작성 박스 자동 높이 조절
  $("memo-text").addEventListener("input", (e) => {
    e.target.style.height = "auto";
    e.target.style.height = e.target.scrollHeight + "px";
  });

  // 메모 검색
  $("memo-search").addEventListener("input", (e) => {
    state.memoSearch = e.target.value;
    $("memo-search-clear").classList.toggle("hidden", !e.target.value);
    renderMemos();
  });
  $("memo-search-clear").addEventListener("click", () => {
    $("memo-search").value = "";
    state.memoSearch = "";
    $("memo-search-clear").classList.add("hidden");
    renderMemos();
    $("memo-search").focus();
  });

  // 메모 항목 필터 칩 (전체/수업/업무/개인/…)
  $("memo-filter").addEventListener("click", (e) => {
    const chip = e.target.closest(".memo-chip");
    if (!chip) return;
    state.memoFilter = chip.dataset.cat;
    renderMemos();
  });
}

// ============================================================
//  시간표 (교사 본인 시간표 — 쌤핀 방식)
// ============================================================
const TT_DAY_KEYS = ["mon", "tue", "wed", "thu", "fri"];
const TT_DAY_LABELS = ["월", "화", "수", "목", "금"];
const PERIOD_MINUTES = 50;   // 한 교시 수업 시간

// 기본 시간표 (올려주신 시간표 이미지 기준 — 편집에서 자유롭게 수정)
const DEFAULT_TIMETABLE = {
  times: ["09:10", "10:10", "11:10", "12:10", "14:00", "15:00", "16:00"],
  cells: {
    mon: ["208 화언", "",         "206 화언", "207 화언", "",         "",         ""],
    tue: ["",         "206 화언", "",         "",         "207 화언", "209 화언", ""],
    wed: ["206 화언", "209 화언", "",         "208 화언", "",         "",         ""],
    thu: ["",         "208 화언", "207 화언", "",         "",         "209 화언", ""],
    fri: ["208 화언", "206 화언", "",         "207 화언", "",         "",         "209 화언"],
  },
};

function loadTimetable() {
  const t = loadLocal(LOCAL_TIMETABLE_KEY);
  // loadLocal은 빈 값일 때 []를 반환 → 객체 형태 검증 필수
  if (t && !Array.isArray(t) && Array.isArray(t.times) && t.cells) {
    state.timetable = t;
  } else {
    state.timetable = JSON.parse(JSON.stringify(DEFAULT_TIMETABLE));
  }
}
function saveTimetable() {
  saveLocal(LOCAL_TIMETABLE_KEY, state.timetable);
}

// "09:10" → 분 단위 숫자
function timeToMin(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((t || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// 지금 진행 중인 교시 index (없으면 -1)
function currentPeriodIndex() {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return state.timetable.times.findIndex((t) => {
    const start = timeToMin(t);
    return start !== null && nowMin >= start && nowMin < start + PERIOD_MINUTES;
  });
}
function todayDayKey() {
  const idx = new Date().getDay() - 1;   // 월=0 … 금=4
  return idx >= 0 && idx < 5 ? TT_DAY_KEYS[idx] : null;
}

// ============================================================
//  컴시간 시간표 데이터 (외부 뷰어와 동일 소스, CORS로 직접 fetch)
// ============================================================
const COMCI_BASE = "https://woorimalsam-lab.github.io/timetable";
const comci = { loaded: false, loading: false, teachers: [], perTeacher: {}, times: [], label: "", school: "" };

// 오늘이 포함된 주 → 없으면 지난 주 중 가장 최신 → 그래도 없으면 가장 이른 주
// (자동 갱신이 밀려 index.json의 current가 옛날일 수 있어 today 기준으로 직접 고름)
function pickComciWeek(idx) {
  const weeks = (idx.weeks || []).map((w) => w.start).filter(Boolean).sort();
  if (!weeks.length) return idx.current;
  const today = todayStr();
  const addDays = (ds, n) => { const [y, m, d] = ds.split("-").map(Number); return ymd(new Date(y, m - 1, d + n)); };
  const containing = weeks.find((s) => s <= today && today <= addDays(s, 6));
  if (containing) return containing;
  const past = weeks.filter((s) => s <= today);
  return past.length ? past[past.length - 1] : weeks[0];
}

async function loadComci(force) {
  if (comci.loading || (comci.loaded && !force)) return comci.loaded;
  comci.loading = true;
  try {
    const idx = await (await fetch(`${COMCI_BASE}/data/index.json?t=${Date.now()}`)).json();
    const code = idx.school.code;
    const week = pickComciWeek(idx);
    const data = await (await fetch(`${COMCI_BASE}/data/${code}_${week}.json?t=${Date.now()}`)).json();
    comci.teachers = data.teachers || [];
    comci.perTeacher = data.per_teacher || {};
    comci.times = data.period_times || [];
    comci.label = data.week_label || "";
    comci.school = idx.school.name || "";
    comci.loaded = true;
  } catch (e) {
    console.error("컴시간 데이터 로드 실패", e);
    comci.loaded = false;
  } finally {
    comci.loading = false;
  }
  // 로드 후 관련 화면 갱신
  if (state.activeView === "home") renderTodayTimetable();
  if (state.activeView === "timetable") renderProgress();
  return comci.loaded;
}

// 설정의 '내 이름'으로 담당 교사 찾기 (마스킹된 이름 대응: 김수* ← 김수연)
function myTeacherName() {
  return (state.settings?.teacher || "김수").replace(/\*/g, "").trim();
}
function myTeacher() {
  const key = myTeacherName();
  if (!key) return null;
  return comci.teachers.find((t) => {
    const n = (t.name || "").replace(/\*/g, "");
    return n && (key.startsWith(n) || n.startsWith(key));
  }) || null;
}
function myOcc() {
  const t = myTeacher();
  return t ? (comci.perTeacher[t.idx] || []) : [];
}
function comciPeriodIndex() {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return comci.times.findIndex((t) => {
    const start = timeToMin(t);
    return start !== null && nowMin >= start && nowMin < start + PERIOD_MINUTES;
  });
}

function renderTimetable() {
  const display = $("timetable-display");
  if (!display) return;
  const tt = state.timetable;
  const todayKey = todayDayKey();
  const nowP = currentPeriodIndex();

  let html = '<table class="timetable-grid"><thead><tr><th>교시</th>';
  TT_DAY_KEYS.forEach((k, i) => {
    html += `<th class="${k === todayKey ? "tt-today" : ""}">${TT_DAY_LABELS[i]}</th>`;
  });
  html += "</tr></thead><tbody>";

  tt.times.forEach((time, p) => {
    html += `<tr><td>${p + 1}<span class="tt-time">${time}</span></td>`;
    TT_DAY_KEYS.forEach((k) => {
      const subj = tt.cells[k]?.[p] || "";
      const isNow = k === todayKey && p === nowP && subj;
      html += `<td class="${isNow ? "tt-now" : ""}">${subj}${isNow ? '<span class="tt-now-badge">지금</span>' : ""}</td>`;
    });
    html += "</tr>";
  });
  html += "</tbody></table>";
  display.innerHTML = html;

  renderTodayTimetable();
}

// 대시보드 카드: 컴시간 데이터에서 내 오늘 수업만 추려 표시 + 현재 교시 강조
function renderTodayTimetable() {
  const box = $("today-timetable");
  if (!box) return;
  const dayIdx = new Date().getDay() - 1;   // 월=0 … 금=4
  if (dayIdx < 0 || dayIdx > 4) {
    box.innerHTML = '<div class="today-timetable-empty">주말입니다 🎉</div>';
    return;
  }
  if (!comci.loaded) {
    box.innerHTML = comci.loading
      ? '<div class="today-timetable-empty">시간표 불러오는 중…</div>'
      : '<div class="today-timetable-empty">시간표를 불러오지 못했습니다</div>';
    if (!comci.loading) loadComci();
    return;
  }
  const t = myTeacher();
  if (!t) {
    box.innerHTML = '<div class="today-timetable-empty">설정에서 \'내 이름\'을 등록하면 오늘 수업이 표시됩니다</div>';
    return;
  }
  const nowP = comciPeriodIndex();
  const todays = myOcc().filter((e) => e.day === dayIdx).sort((a, b) => a.period - b.period);
  if (!todays.length) {
    box.innerHTML = '<div class="today-timetable-empty">오늘은 수업이 없습니다</div>';
    return;
  }
  box.innerHTML = todays.map((e) => {
    const isNow = e.period === nowP;
    const time = comci.times[e.period] || "";
    return `<div class="today-timetable-item${isNow ? " now" : ""}">` +
      `<b>${e.period + 1}교시</b> <span class="tt-time">${time}</span> ${escapeHtml(e.cls)} ${escapeHtml(e.sub)}` +
      `${isNow ? '<span class="tt-now-badge">지금</span>' : ""}</div>`;
  }).join("");
}

function renderTimetableEditor() {
  const grid = $("timetable-grid");
  if (!grid) return;
  const tt = state.timetable;
  const periods = Math.min(Math.max(parseInt($("tt-periods").value) || tt.times.length, 1), 10);

  let html = '<thead><tr><th>교시 (시작 시각)</th>';
  TT_DAY_LABELS.forEach((d) => (html += `<th>${d}</th>`));
  html += "</tr></thead><tbody>";
  for (let p = 0; p < periods; p++) {
    const time = tt.times[p] || "";
    html += `<tr><td>${p + 1} <input type="text" class="tt-time-input" data-period="${p}" value="${time}" placeholder="09:10" /></td>`;
    TT_DAY_KEYS.forEach((d) => {
      const val = tt.cells[d]?.[p] || "";
      html += `<td><input type="text" data-day="${d}" data-period="${p}" value="${val}" placeholder="반·과목" /></td>`;
    });
    html += "</tr>";
  }
  html += "</tbody>";
  grid.innerHTML = html;
}

// 편집 그리드의 입력값을 state.timetable로 수집
function collectTimetableInputs() {
  const grid = $("timetable-grid");
  if (!grid) return;
  const timeInputs = grid.querySelectorAll(".tt-time-input");
  if (!timeInputs.length) return;   // 편집 그리드가 아직 없음

  const periods = timeInputs.length;
  const times = [];
  const cells = { mon: [], tue: [], wed: [], thu: [], fri: [] };
  timeInputs.forEach((inp) => { times[Number(inp.dataset.period)] = inp.value.trim(); });
  grid.querySelectorAll("input[data-day]").forEach((inp) => {
    cells[inp.dataset.day][Number(inp.dataset.period)] = inp.value.trim();
  });
  // 빈 시각은 기본 패턴으로 채움
  for (let p = 0; p < periods; p++) {
    if (!times[p]) times[p] = DEFAULT_TIMETABLE.times[p] || "";
    TT_DAY_KEYS.forEach((d) => { if (cells[d][p] === undefined) cells[d][p] = ""; });
  }
  state.timetable = { times, cells };
}

// ============================================================
//  학급별 수업진도표 (시간표의 학급 라벨 기준)
// ============================================================
const LOCAL_PROGRESS_KEY = "myplanner.progress";
// 저장 구조: { "<학급 라벨>": [ {id, date, content}, ... ] }
let progress = {};

function loadProgress() {
  const p = loadLocal(LOCAL_PROGRESS_KEY);
  progress = (p && !Array.isArray(p)) ? p : {};
}
function saveProgress() {
  saveLocal(LOCAL_PROGRESS_KEY, progress);
  cloudSet("progress", progress);
}
// 진도표 학급 열: 내 시간표(컴시간)에서 담당 학급 + 이미 기록이 있는 학급
function timetableClasses() {
  const set = new Set();
  for (const e of myOcc()) if (e.cls) set.add(e.cls);   // 컴시간에서 내가 가르치는 반
  for (const label of Object.keys(progress)) set.add(label);   // 기존 기록 학급 유지
  return [...set].sort((a, b) => a.localeCompare(b, "ko", { numeric: true }));
}


// (학급, 날짜)에 해당하는 기록 (없으면 null)
function progressCell(cls, date) {
  return (progress[cls] || []).find((r) => r.date === date) || null;
}

// ---------- 주간 이동 ----------
let progWeekStart = "";   // 현재 보는 주의 월요일 (YYYY-MM-DD)
function ymdAdd(ds, n) { const [y, m, d] = ds.split("-").map(Number); return ymd(new Date(y, m - 1, d + n)); }
function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const off = (dt.getDay() + 6) % 7;   // 월=0 … 일=6
  dt.setDate(dt.getDate() - off);
  return ymd(dt);
}
function ensureWeek() { if (!progWeekStart) progWeekStart = mondayOf(todayStr()); }
function shiftProgWeek(n) { ensureWeek(); progWeekStart = ymdAdd(progWeekStart, n * 7); renderProgress(); }
function thisProgWeek() { progWeekStart = mondayOf(todayStr()); renderProgress(); }

// 주간(월~금) 진도표 렌더 — 요일 행 × 학급 열, 즉시 편집·저장
function renderProgress() {
  const list = $("progress-list");
  if (!list) return;
  ensureWeek();

  const classes = timetableClasses();
  const total = Object.values(progress).reduce((n, arr) => n + arr.length, 0);
  $("progress-count").textContent = total ? `총 ${total}건` : "";

  // 주 라벨
  const days = [0, 1, 2, 3, 4].map((i) => ymdAdd(progWeekStart, i));
  const fmt = (ds) => { const [, m, d] = ds.split("-").map(Number); return `${m}/${d}`; };
  const wkEl = $("prog-week");
  if (wkEl) wkEl.textContent = `${fmt(days[0])} ~ ${fmt(days[4])}`;

  if (!classes.length) {
    list.innerHTML = '<p class="muted" style="text-align:center; padding: 18px;">시간표(컴시간)에서 담당 학급을 불러오는 중이거나, 담당 수업이 없습니다.<br>설정에서 \'내 이름\'을 확인해 주세요.</p>';
    return;
  }

  const wdName = (ds) => { const [y, m, d] = ds.split("-").map(Number); return "일월화수목금토"[new Date(y, m - 1, d).getDay()]; };
  const today = todayStr();
  let html = '<table class="progress-matrix"><thead><tr><th class="pm-date-h">요일</th>';
  for (const c of classes) html += `<th>${escapeHtml(c)}</th>`;
  html += "</tr></thead><tbody>";
  for (const ds of days) {
    const [, m, d] = ds.split("-").map(Number);
    const isToday = ds === today;
    html += `<tr class="${isToday ? "pm-today" : ""}"><td class="pm-date"><b>${wdName(ds)}</b><span class="pm-wd">${m}/${d}</span></td>`;
    for (const c of classes) {
      const rec = progressCell(c, ds);
      html += `<td><textarea class="progress-cell" data-cls="${escapeHtml(c)}" data-date="${ds}" data-pid="${rec ? rec.id : ""}" rows="1" placeholder="–">${rec ? escapeHtml(rec.content) : ""}</textarea></td>`;
    }
    html += "</tr>";
  }
  html += "</tbody></table>";
  list.innerHTML = html;

  // 내용에 맞춰 칸 높이 자동
  list.querySelectorAll(".progress-cell").forEach((ta) => {
    ta.style.height = "auto";
    ta.style.height = Math.max(40, ta.scrollHeight) + "px";
  });
}

// 칸 편집 저장: 있으면 수정/삭제, 없으면 생성
function saveProgressCell(cls, date, pid, value) {
  const val = value.trim();
  const arr = (progress[cls] ||= []);
  if (pid) {
    const r = arr.find((x) => x.id === pid);
    if (!r) return false;
    if (!val) {
      progress[cls] = arr.filter((x) => x.id !== pid);
      if (!progress[cls].length) delete progress[cls];
      saveProgress();
      return true;   // 구조 변경 → 재렌더 필요
    }
    if (r.content !== val) { r.content = val; saveProgress(); }
    return false;
  }
  if (val) {
    arr.push({ id: uid(), date, content: val });
    saveProgress();
    return true;   // 새 칸 → 재렌더(칸에 pid 부여)
  }
  return false;
}

// 선택 학급 또는 전체 진도표를 엑셀로
async function exportProgress() {
  const total = Object.values(progress).reduce((n, arr) => n + arr.length, 0);
  if (!total) { toast("내보낼 진도 기록이 없습니다"); return; }
  try { await ensureXLSX(); } catch (e) { toast(e.message); return; }

  const rows = [["학급", "날짜", "진도 내용"]];
  for (const cls of timetableClasses()) {
    const recs = [...(progress[cls] || [])].sort((a, b) => a.date.localeCompare(b.date));
    for (const r of recs) rows.push([cls, r.date, r.content]);
  }
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = [{ wch: 12 }, { wch: 12 }, { wch: 50 }];
  XLSX.utils.book_append_sheet(wb, ws, "수업진도표");
  XLSX.writeFile(wb, `수업진도표_${todayStr()}.xlsx`);
  toast(`📥 진도 기록 ${total}건을 엑셀로 저장했습니다`);
}

// ============================================================
//  자리배치
// ============================================================
let seatPicked = null;   // 자리 바꾸기용 첫 번째 선택 좌석 {r, c}

// 저장 구조: { rows, cols, currentGrade, currentClass, grids: { "학년|반": [[{num,name}|null,...]], ... } }
// 학급(학년+반)마다 배치를 따로 저장.
function emptyGrid(rows, cols) {
  return Array(rows).fill(null).map(() => Array(cols).fill(null));
}
function loadSeating() {
  const s = loadLocal(LOCAL_SEATING_KEY);
  if (s && !Array.isArray(s) && s.rows && s.cols && s.grids) {
    state.seating = s;
  } else if (s && !Array.isArray(s) && s.rows && s.cols && Array.isArray(s.grid)) {
    // 예전 단일 grid(이름 문자열) 형식 → 새 형식으로 이행
    const grid = s.grid.map((row) => row.map((cell) => (cell ? { num: "", name: cell } : null)));
    state.seating = { rows: s.rows, cols: s.cols, currentClass: "all", grids: { all: grid } };
  } else {
    state.seating = { rows: 5, cols: 6, currentClass: "all", grids: {} };
  }
  // 새 옵션 기본값 (구버전 저장분 보완)
  if (state.seating.pair !== 1 && state.seating.pair !== 2) state.seating.pair = 2;
  if (state.seating.view !== "teacher" && state.seating.view !== "student") state.seating.view = "teacher";
}
function saveSeating() {
  saveLocal(LOCAL_SEATING_KEY, state.seating);
  cloudSet("seating", state.seating);
}
// 현재 학급의 grid 키: "학년|반"
function seatKey() {
  return `${state.seating.currentGrade || ""}|${state.seating.currentClass || ""}`;
}
// 현재 학급의 grid (치수가 안 맞거나 없으면 새로 만듦)
function currentGrid() {
  const { rows, cols, grids } = state.seating;
  const key = seatKey();
  // 구버전(반 이름만으로 저장)의 배치를 새 키로 이행
  const legacy = state.seating.currentClass;
  if (!grids[key] && legacy && Array.isArray(grids[legacy])) {
    grids[key] = grids[legacy];
    delete grids[legacy];
  }
  let g = grids[key];
  if (!Array.isArray(g) || g.length !== rows || (g[0] || []).length !== cols) {
    g = emptyGrid(rows, cols);
    grids[key] = g;
  }
  return g;
}
// 선택된 학년·반의 학생들 (번호순)
function seatingStudents() {
  return toolStudents("seating-grade", "seating-class");
}

function renderSeating() {
  const display = $("seating-display");
  if (!display) return;

  // 학년·반 드롭다운 갱신 (저장된 선택 우선 반영)
  const gSel = $("seating-grade"), cSel = $("seating-class");
  if (gSel && cSel) {
    gSel.value = state.seating.currentGrade ?? "";
    cSel.value = state.seating.currentClass ?? "";
    fillGradeClassSelects("seating-grade", "seating-class");
    state.seating.currentGrade = gSel.value;
    state.seating.currentClass = cSel.value;
  }
  const count = $("seating-count");
  if (count) count.textContent = `${seatingStudents().length}명`;
  const pairSel = $("seating-pair"), viewSel = $("seating-view");
  if (pairSel) pairSel.value = String(state.seating.pair);
  if (viewSel) viewSel.value = state.seating.view;

  const { rows, cols, pair, view } = state.seating;
  const grid = currentGrid();
  const teacher = view === "teacher";

  // 교탁에서 본 배치 = 좌우 반전 + 앞줄이 아래(교탁 앞)로 오도록 상하 반전,
  // 교탁은 그림 아래쪽에 배치 → 교탁에 서서 보는 방향과 일치
  const colOrder = [];
  for (let c = 0; c < cols; c++) colOrder.push(teacher ? cols - 1 - c : c);
  const rowOrder = [];
  for (let r = 0; r < rows; r++) rowOrder.push(teacher ? rows - 1 - r : r);

  // 줄 묶음: pair개 열마다 통로(간격) 삽입
  const template = [];
  colOrder.forEach((_, i) => {
    template.push("1fr");
    if ((i + 1) % pair === 0 && i !== cols - 1) template.push("18px");
  });

  const g = state.seating.currentGrade, c2 = state.seating.currentClass;
  let html = `<div class="seating-print-title">${g ? g + "학년 " : ""}${c2 ? c2 + "반 " : ""}좌석표</div>`;
  if (!teacher) html += '<div class="seating-board">칠판 · 교탁</div>';
  html += `<div class="seating-grid" style="grid-template-columns: ${template.join(" ")}">`;
  for (const r of rowOrder) {
    colOrder.forEach((c, i) => {
      const seat = grid[r]?.[c];
      const sel = seatPicked && seatPicked.r === r && seatPicked.c === c;
      const label = seat
        ? `${seat.num ? `<b class="seat-num">${escapeHtml(seat.num)}</b>` : ""}${escapeHtml(seat.name)}`
        : "－";
      html += `<div class="seating-seat${seat ? "" : " empty"}${sel ? " selected" : ""}" data-row="${r}" data-col="${c}">${label}</div>`;
      if ((i + 1) % pair === 0 && i !== cols - 1) html += '<div class="seat-spacer"></div>';
    });
  }
  html += "</div>";
  if (teacher) html += '<div class="seating-board bottom">교탁 (칠판)</div>';
  html += '<p class="seating-hint muted">좌석을 하나 누른 뒤 다른 좌석을 누르면 서로 자리가 바뀝니다. 인쇄는 현재 화면의 방향·묶음 그대로 나갑니다.</p>';
  display.innerHTML = html;
}

// 좌석표 인쇄 (가로 A4, 좌석표만)
function printSeating() {
  if (!seatingStudents().length && !Object.keys(state.seating.grids).length) {
    toast("먼저 자리배치를 만들어 주세요");
    return;
  }
  const style = document.createElement("style");
  style.id = "print-orient-style";
  style.textContent = "@page { size: A4 landscape; margin: 12mm; }";
  document.head.appendChild(style);
  document.body.classList.add("print-seating");
  const cleanup = () => {
    document.body.classList.remove("print-seating");
    $("print-orient-style")?.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  window.print();
  setTimeout(cleanup, 3000);   // afterprint 미지원 브라우저 대비
}
// 좌석 두 개를 차례로 눌러 맞바꾸기 (현재 반의 배치에서)
function onSeatClick(r, c) {
  if (!seatPicked) {
    seatPicked = { r, c };
  } else if (seatPicked.r === r && seatPicked.c === c) {
    seatPicked = null;   // 같은 좌석 다시 누르면 선택 해제
  } else {
    const g = currentGrid();
    [g[seatPicked.r][seatPicked.c], g[r][c]] = [g[r][c], g[seatPicked.r][seatPicked.c]];
    seatPicked = null;
    saveSeating();
  }
  renderSeating();
}
function randomSeating() {
  const pool = seatingStudents();
  if (!pool.length) { toast("이 반에 학생이 없습니다. '학생' 메뉴에서 명렬표를 올려 주세요."); return; }
  const seats = state.seating.rows * state.seating.cols;
  if (pool.length > seats) {
    toast(`좌석(${seats}석)보다 학생(${pool.length}명)이 많습니다. 행·열 설정에서 늘려 주세요.`, 5000);
    return;
  }
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const g = emptyGrid(state.seating.rows, state.seating.cols);
  let idx = 0;
  for (let r = 0; r < state.seating.rows && idx < shuffled.length; r++) {
    for (let c = 0; c < state.seating.cols && idx < shuffled.length; c++) {
      const s = shuffled[idx++];
      g[r][c] = { num: s.number || "", name: s.name };
    }
  }
  state.seating.grids[seatKey()] = g;
  seatPicked = null;
  saveSeating();
  renderSeating();
  const g2 = state.seating.currentGrade, c2 = state.seating.currentClass;
  const label = (g2 ? g2 + "학년 " : "") + (c2 ? c2 + "반 " : "");
  toast(`🔀 ${label}${shuffled.length}명 자리배치 완료`);
}

// ============================================================
//  학생 기록
// ============================================================
function loadStudents() {
  const s = loadLocal(LOCAL_STUDENTS_KEY);
  state.students = Array.isArray(s) ? s : [];
}
function saveStudents() {
  saveLocal(LOCAL_STUDENTS_KEY, state.students);
  cloudSet("students", state.students);
}
function addStudent() {
  const name = $("student-name")?.value?.trim();
  if (!name) return;
  state.students.push({ id: uid(), name, class: "", number: "", notes: "", date: new Date().toISOString() });
  saveStudents();
  renderStudents();
  $("student-name").value = "";
}
function removeStudent(id) {
  state.students = state.students.filter((s) => s.id !== id);
  saveStudents();
  renderStudents();
}
function updateStudentNotes(id, notes) {
  const s = state.students.find((x) => x.id === id);
  if (s) { s.notes = notes; saveStudents(); }
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
// 등록된 반 목록 (숫자 오름차순, 반 미지정은 뒤로)
function studentClasses() {
  const set = new Set(state.students.map((s) => s.class || ""));
  return [...set].sort((a, b) => {
    if (a === "") return 1;
    if (b === "") return -1;
    return (Number(a) || 0) - (Number(b) || 0) || a.localeCompare(b, "ko");
  });
}

// 반 필터 칩 (전체 · 7반 · 8반 · …) — 반이 2개 이상일 때만 표시
function renderClassFilter() {
  const bar = $("student-class-filter");
  if (!bar) return;
  const classes = studentClasses();
  if (classes.length < 2) {
    bar.innerHTML = "";
    state.classFilter = "all";
    return;
  }
  // 현재 필터가 사라진 반이면 전체로 복귀
  if (state.classFilter !== "all" && !classes.includes(state.classFilter)) state.classFilter = "all";

  const countOf = (c) => state.students.filter((s) => (s.class || "") === c).length;
  let html = `<button class="class-chip${state.classFilter === "all" ? " active" : ""}" data-class="all">전체 ${state.students.length}</button>`;
  for (const c of classes) {
    const label = c === "" ? "반 미지정" : `${escapeHtml(c)}반`;
    html += `<button class="class-chip${state.classFilter === c ? " active" : ""}" data-class="${escapeHtml(c)}">${label} ${countOf(c)}</button>`;
  }
  bar.innerHTML = html;
}

function renderStudents() {
  const list = $("students-list");
  if (!list) return;
  renderClassFilter();

  if (!state.students.length) {
    list.innerHTML = '<p style="text-align:center; color: var(--muted); padding: 20px;">학생을 추가하거나 NEIS 명렬표를 업로드해 주세요.</p>';
    return;
  }

  // 반 필터 적용
  const filtered = state.classFilter === "all"
    ? state.students
    : state.students.filter((s) => (s.class || "") === state.classFilter);

  if (!filtered.length) {
    list.innerHTML = '<p style="text-align:center; color: var(--muted); padding: 20px;">이 반에는 학생이 없습니다.</p>';
    return;
  }

  // 반 → 번호 → 이름 순 정렬
  const sorted = [...filtered].sort((a, b) =>
    (Number(a.class) || 0) - (Number(b.class) || 0) ||
    (Number(a.number) || 0) - (Number(b.number) || 0) ||
    a.name.localeCompare(b.name, "ko"));

  const label = state.classFilter === "all" ? "총" : `${state.classFilter}반`;
  let html = `<p class="muted" style="margin: 0 0 10px;">${label} ${sorted.length}명</p>`;
  let lastClass = null;
  for (const s of sorted) {
    if (state.classFilter === "all" && s.class && s.class !== lastClass) {
      html += `<h3 class="student-class-head">${escapeHtml(s.class)}반</h3>`;
      lastClass = s.class;
    }
    html += `
    <div class="student-card" data-id="${s.id}">
      <div class="student-header">
        <span>${s.number ? `<b class="student-num">${escapeHtml(s.number)}번</b> ` : ""}${escapeHtml(s.name)}</span>
        <button class="btn btn-danger btn-sm student-del" data-id="${s.id}">삭제</button>
      </div>
      <textarea class="student-note" data-id="${s.id}" placeholder="메모..." style="width: 100%; padding: 8px; border: 1px solid var(--line); border-radius: 6px; font-family: inherit;">${escapeHtml(s.notes)}</textarea>
    </div>`;
  }
  list.innerHTML = html;
}

// ---------- NEIS 명렬표 파싱 (CSV/Excel) ----------
// 나이스 원본 xlsx 구조: 위쪽 여러 행이 제목/날짜/담당교사이고,
// 헤더 행("학년/학과/반/번호/성 명")이 중간(예: 9행)에 있음. 숫자는 8.0처럼 실수형.

// "8.0" → "8" 정규화
function cellStr(v) {
  const s = String(v ?? "").trim();
  const m = /^(\d+)(\.0+)?$/.exec(s);
  return m ? m[1] : s;
}

// 명렬표 행들을 훑어 학생 목록만 돌려준다 (state를 건드리지 않음 → 게스트 업로드에서도 재사용)
function scanRosterRows(data) {
  if (!Array.isArray(data) || !data.length) return { ok: false, list: [], msg: "파일이 비어있습니다" };

  // 1) 헤더 행 탐색: 위에서 30행 안에서 '성명'/'이름' 칸이 있는 행 ("성 명"처럼 띄어쓰기 허용)
  let headerRow = -1;
  let classIdx = -1, numberIdx = -1, nameIdx = -1, gradeIdx = -1;
  const scanMax = Math.min(data.length, 30);
  for (let r = 0; r < scanMax; r++) {
    const row = data[r] || [];
    let cI = -1, nI = -1, nmI = -1, gI = -1;
    for (let i = 0; i < row.length; i++) {
      const h = cellStr(row[i]).replace(/\s+/g, "").toLowerCase();
      if (!h) continue;
      if (h === "반" || h === "class") cI = i;
      if (h === "번호" || h === "번" || h === "no" || h === "number") nI = i;
      if (h === "성명" || h === "이름" || h === "name") nmI = i;
      if (h === "학년" || h === "grade") gI = i;
    }
    if (nmI !== -1) {
      headerRow = r; classIdx = cI; numberIdx = nI; nameIdx = nmI; gradeIdx = gI;
      break;
    }
  }

  // 2) 제목 행에서 "2학년 8반"/"2-8" 같은 학년·반 정보 추출
  let fallbackClass = "", fallbackGrade = "";
  const titleScan = headerRow > 0 ? headerRow : Math.min(data.length, 10);
  for (let r = 0; r < titleScan; r++) {
    const joined = (data[r] || []).map((v) => String(v ?? "")).join(" ");
    const m = /(\d{1,2})\s*학년\s*(\d{1,2})\s*반/.exec(joined) || /(\d{1,2})\s*-\s*(\d{1,2})/.exec(joined);
    if (m) { fallbackGrade = m[1]; fallbackClass = m[2]; break; }
  }

  const list = [];
  const add = (name, klass, number, grade) => {
    name = (name || "").trim();
    if (!name || /^\d+$/.test(name)) return;
    list.push({
      name,
      class: (klass || "").replace(/반$/, ""),
      number: (number || "").replace(/번$/, ""),
      grade: (grade || "").replace(/학년$/, ""),
    });
  };

  // 2.5) 헤더가 없으면 '사진명렬표' 형식 시도: "1번 ○○" 같은 셀들이 흩어져 있음
  if (headerRow === -1) {
    const found = [];
    for (const row of data) {
      for (const cell of row || []) {
        const m = /^(\d{1,3})\s*번\s*(.+)$/.exec(String(cell ?? "").trim());
        if (m && m[2].trim() && !/^\d+$/.test(m[2].trim())) found.push({ number: m[1], name: m[2].trim() });
      }
    }
    if (found.length >= 3) {
      for (const f of found) add(f.name, fallbackClass, f.number, fallbackGrade);
      return { ok: true, list, msg: "" };
    }
  }

  for (let i = headerRow + 1; i < data.length; i++) {
    const row = (data[i] || []).map(cellStr);
    if (!row.some(Boolean)) continue;   // 빈 행

    let name, klass, number, grade;
    if (nameIdx !== -1) {
      name = row[nameIdx] || "";
      klass = (classIdx !== -1 ? row[classIdx] : "") || fallbackClass;
      number = numberIdx !== -1 ? row[numberIdx] : "";
      grade = (gradeIdx !== -1 ? row[gradeIdx] : "") || fallbackGrade;
    } else {
      // 헤더 없는 단순 형식: 반, 번호, 이름 순 (2칸이면 번호, 이름)
      const vals = row.filter(Boolean);
      if (vals.length >= 3) [klass, number, name] = vals;
      else if (vals.length === 2) { [number, name] = vals; klass = fallbackClass; }
      else { name = vals[0] || ""; klass = fallbackClass; number = ""; }
      grade = fallbackGrade;
    }

    add(name, klass, number, grade);
  }

  return list.length
    ? { ok: true, list, msg: "" }
    : { ok: false, list, msg: "학생 데이터를 찾지 못했습니다. 파일 형식을 확인해 주세요." };
}

// 명렬표 → 내 학생 목록에 추가 (로그인 사용자용)
function parseNEISData(data) {
  const scan = scanRosterRows(data);
  if (!scan.ok) return { success: false, msg: scan.msg };

  let added = 0, skippedDup = 0;
  for (const s of scan.list) {
    if (state.students.find((x) => x.name === s.name && x.class === s.class && x.number === s.number)) {
      skippedDup++;
      continue;
    }
    state.students.push({
      id: uid(), name: s.name, grade: s.grade, class: s.class, number: s.number,
      notes: "", date: new Date().toISOString(),
    });
    added++;
  }

  if (!added && !skippedDup) return { success: false, msg: "학생 데이터를 찾지 못했습니다. 파일 형식을 확인해 주세요." };
  saveStudents();
  const dupMsg = skippedDup ? ` (중복 ${skippedDup}명 제외)` : "";
  return added
    ? { success: true, added, msg: `${added}명의 학생이 추가되었습니다${dupMsg}` }
    : { success: true, added, msg: `추가된 학생이 없습니다${dupMsg} — 이미 모두 등록되어 있어요` };
}

// 엑셀/CSV 파일 → 행 배열 (명렬표 업로드 공통)
async function readRosterFile(file) {
  const lower = file.name.toLowerCase();
  const isExcel = lower.endsWith(".xlsx") || lower.endsWith(".xls");
  if (isExcel) await ensureXLSX();   // CDN 실패 시 2차 소스에서 로드
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("파일을 읽지 못했습니다"));
    reader.onload = (e) => {
      try {
        if (isExcel) {
          const wb = XLSX.read(new Uint8Array(e.target.result), { type: "array" });
          const sheet = wb.Sheets[wb.SheetNames[0]];
          resolve(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" }));
        } else {
          const lines = String(e.target.result).split(/\r?\n/).filter((l) => l.trim());
          resolve(lines.map((l) => l.split(",")));
        }
      } catch (err) { reject(err); }
    };
    if (isExcel) reader.readAsArrayBuffer(file);
    else reader.readAsText(file);
  });
}

function parseNEISFile(content) {
  const lines = content.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { success: false, msg: "파일이 비어있습니다" };
  return parseNEISData(lines.map((line) => line.split(",")));
}

// XLSX 라이브러리 보장 (CDN 차단/로드 실패 대비 2차 소스 폴백)
function ensureXLSX() {
  if (typeof XLSX !== "undefined") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("엑셀 처리 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요."));
    document.head.appendChild(s);
  });
}

// ============================================================
//  설정
// ============================================================
function loadSettings() {
  const s = loadLocal(LOCAL_SETTINGS_KEY);
  // loadLocal은 빈 값일 때 []를 반환 → 객체 형태 검증 필수
  state.settings = (s && !Array.isArray(s)) ? s : { school: "", grade: "", teacher: "", home: "home" };
  $("setting-school").value = state.settings.school || "";
  $("setting-grade").value = state.settings.grade || "";
  $("setting-teacher").value = state.settings.teacher || "";
  if ($("setting-home")) $("setting-home").value = state.settings.home || "home";
  if ($("setting-theme")) $("setting-theme").value = document.documentElement.getAttribute("data-theme") || "light";
}
function saveSettings() {
  state.settings = {
    ...state.settings,
    school: $("setting-school").value,
    grade: $("setting-grade").value,
    teacher: $("setting-teacher").value,
    home: $("setting-home") ? $("setting-home").value : "home",
  };
  saveLocal(LOCAL_SETTINGS_KEY, state.settings);
  cloudSet("settings", state.settings);
  renderDashboard();     // 인사말에 즉시 반영
  loadComci(true);       // 교사명 변경 시 내 수업 다시 매칭
  toast("설정이 저장되었습니다.");
}

// ============================================================
//  연도별 데이터 취합 (엑셀 여러 시트)
// ============================================================
function studentLabel(sid) {
  const s = state.students.find((x) => x.id === sid);
  if (!s) return "(삭제된 학생)";
  return `${s.class ? s.class + "-" : ""}${s.number ? s.number + "번 " : ""}${s.name}`;
}
// 데이터에 존재하는 모든 연도 (+올해)
function dataYears() {
  const set = new Set();
  const addFromDate = (d) => { if (d && d.length >= 4) set.add(d.slice(0, 4)); };
  savedEvents().forEach((e) => addFromDate(e.date));
  Object.keys(attendance || {}).forEach(addFromDate);
  Object.values(observations || {}).forEach((arr) => arr.forEach((o) => addFromDate(o.date)));
  Object.values(progress || {}).forEach((arr) => arr.forEach((p) => addFromDate(p.date)));
  const yearOf = (ms) => { const d = new Date(ms || 0); return isNaN(d) ? null : String(d.getFullYear()); };
  state.memos.forEach((m) => { const y = yearOf(m.createdAt); if (y) set.add(y); });
  state.todos.forEach((t) => { const y = yearOf(t.createdAt); if (y) set.add(y); });
  set.add(String(new Date().getFullYear()));
  return [...set].sort((a, b) => b.localeCompare(a));
}
function fillAggYear() {
  const sel = $("agg-year");
  if (!sel) return;
  const years = dataYears();
  const prev = sel.value;
  sel.innerHTML = years.map((y) => `<option value="${y}">${y}년</option>`).join("");
  if (years.includes(prev)) sel.value = prev;
}
async function exportYearAggregate() {
  const year = $("agg-year")?.value;
  if (!year) { toast("연도를 선택해 주세요"); return; }
  if (!cloudLoaded()) return;
  try { await ensureXLSX(); } catch (e) { toast(e.message); return; }

  const CAT = { personal: "개인", work: "업무", subject: "교과", academic: "학사" };
  const wb = XLSX.utils.book_new();
  const addSheet = (name, rows) => {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, name);
    return rows.length - 1;
  };
  const inYear = (d) => (d || "").startsWith(year + "-");
  const counts = {};

  // 일정
  const evRows = [["날짜", "끝나는 날", "분류", "제목", "시간", "메모"]];
  userEvents().filter((e) => inYear(e.date))
    .sort((a, b) => a.date.localeCompare(b.date))
    .forEach((e) => evRows.push([e.date, eventEnd(e) > e.date ? e.endDate : "", CAT[e.category] || e.category || "", e.title || "", e.allDay ? "종일" : (e.start || ""), e.desc || ""]));
  counts["일정"] = addSheet("일정", evRows);

  // 출결
  const atRows = [["날짜", "학급", "번호", "이름", "상태", "비고"]];
  Object.keys(attendance || {}).filter((d) => d.startsWith(year + "-")).sort()
    .forEach((d) => {
      const byCls = attendance[d];
      Object.keys(byCls).forEach((clsKey) => {
        const recs = byCls[clsKey];
        Object.keys(recs).forEach((sid) => {
          const r = recs[sid];
          const s = state.students.find((x) => x.id === sid);
          atRows.push([d, s ? (s.class || "") : clsKey, s ? (s.number || "") : "", s ? s.name : "(삭제)", (r.t || "") + r.s, r.n || ""]);
        });
      });
    });
  counts["출결"] = addSheet("출결", atRows);

  // 학생관찰
  const obRows = [["학생", "날짜", "관찰 내용"]];
  Object.keys(observations || {}).forEach((sid) => {
    observations[sid].filter((o) => inYear(o.date)).sort((a, b) => a.date.localeCompare(b.date))
      .forEach((o) => obRows.push([studentLabel(sid), o.date, o.text || ""]));
  });
  counts["학생관찰"] = addSheet("학생관찰", obRows);

  // 수업진도
  const prRows = [["학급", "날짜", "진도 내용"]];
  Object.keys(progress || {}).sort().forEach((cls) => {
    progress[cls].filter((p) => inYear(p.date)).sort((a, b) => a.date.localeCompare(b.date))
      .forEach((p) => prRows.push([cls, p.date, p.content || ""]));
  });
  counts["수업진도"] = addSheet("수업진도", prRows);

  // 메모
  const moRows = [["작성일", "항목", "내용"]];
  state.memos.filter((m) => { const d = new Date(m.createdAt || 0); return !isNaN(d) && String(d.getFullYear()) === year; })
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .forEach((m) => { const d = new Date(m.createdAt || 0); moRows.push([`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, m.category || "", m.text || ""]); });
  counts["메모"] = addSheet("메모", moRows);

  // 할 일
  const tdRows = [["작성일", "완료", "내용"]];
  state.todos.filter((t) => { const d = new Date(t.createdAt || 0); return !isNaN(d) && String(d.getFullYear()) === year; })
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .forEach((t) => { const d = new Date(t.createdAt || 0); tdRows.push([`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, t.done ? "완료" : "", t.text || ""]); });
  counts["할일"] = addSheet("할 일", tdRows);

  // 요약 시트 (맨 앞)
  const sumRows = [[`${year}년 데이터 취합`, ""], ["항목", "건수"]];
  Object.keys(counts).forEach((k) => sumRows.push([k, counts[k]]));
  const sumWs = XLSX.utils.aoa_to_sheet(sumRows);
  XLSX.utils.book_append_sheet(wb, sumWs, "요약");
  wb.SheetNames.unshift(wb.SheetNames.pop());   // 요약을 맨 앞으로

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) { toast(`${year}년에 취합할 데이터가 없습니다`); return; }
  XLSX.writeFile(wb, `${(state.settings.school || "김수연샘핀")}_${year}년_전체데이터.xlsx`);
  renderAggSummary(year, counts);
  toast(`📊 ${year}년 데이터 ${total}건을 엑셀로 취합했습니다`);
}
function renderAggSummary(year, counts) {
  const box = $("agg-summary");
  if (!box) return;
  if (!counts) {
    const inYear = (d) => (d || "").startsWith(year + "-");
    counts = {
      "일정": userEvents().filter((e) => inYear(e.date)).length,
      "출결": Object.keys(attendance || {}).filter((d) => d.startsWith(year + "-"))
        .reduce((n, d) => n + Object.values(attendance[d]).reduce((m, c) => m + Object.keys(c).length, 0), 0),
      "학생관찰": Object.values(observations || {}).reduce((n, arr) => n + arr.filter((o) => inYear(o.date)).length, 0),
      "수업진도": Object.values(progress || {}).reduce((n, arr) => n + arr.filter((p) => inYear(p.date)).length, 0),
    };
  }
  box.innerHTML = Object.keys(counts).map((k) => `<span class="agg-chip">${k} <b>${counts[k]}</b></span>`).join("");
}
// 로그인 직후 클라우드 자료를 다 받기 전에 저장하면 빈 파일이 되므로 막는다
function cloudLoaded() {
  if (!state.synced || Object.values(state.cloudReady).every(Boolean)) return true;
  toast("클라우드에서 자료를 불러오는 중입니다. 잠시 뒤에 다시 눌러 주세요.");
  return false;
}
const LIST_LABELS = { events: "일정", memos: "메모", todos: "할 일" };
const backupName = (key) => (key === "memocats" ? "memoCats" : key);   // 예전 백업 파일과 같은 이름

function buildBackup() {
  const data = {
    savedAt: new Date().toISOString(),
    memos: state.memos,
    events: savedEvents(),
    todos: state.todos,
    timetable: loadLocal(LOCAL_TIMETABLE_KEY),
  };
  const reg = syncRegistry();
  for (const key of Object.keys(reg)) data[backupName(key)] = loadLocal(reg[key].lk);
  return data;
}
// "일정 3개 · 메모 5개 · 출결" (비어 있는 항목은 뺀다)
function describeBackup(data) {
  const names = { ...LIST_LABELS, ...SYNC_LABELS };
  return Object.keys(names)
    .filter((k) => countOf(data[backupName(k)]))
    .map((k) => {
      const d = data[backupName(k)];
      return Array.isArray(d) ? `${names[k]} ${d.length}개` : names[k];
    }).join(" · ");
}
function exportData() {
  if (!cloudLoaded()) return;
  const data = buildBackup();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `내교실_${todayStr()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast(`📥 백업했습니다 — ${describeBackup(data) || "저장된 자료가 없습니다"}`, 6000);
}

// 백업 복원: 일정·메모·할 일은 빠진 것만 더하고, 학생 명단·출결 같은 묶음 자료는 백업 내용으로 바꾼다
async function restoreBackup(data) {
  const summary = data && typeof data === "object" ? describeBackup(data) : "";
  if (!summary) { toast("백업 파일이 아니거나 비어 있는 파일입니다"); return; }
  const reg = syncRegistry();
  const blobs = Object.keys(reg).filter((k) => countOf(data[backupName(k)]));
  if (!confirm(
    `백업 파일의 내용: ${summary}\n\n` +
    `· 일정·메모·할 일은 지금 없는 것만 더합니다.\n` +
    (blobs.length ? `· ${blobs.map((k) => SYNC_LABELS[k]).join(", ")}은(는) 백업 파일의 내용으로 바뀝니다.\n` : "") +
    `${state.synced ? "· 같은 계정의 다른 기기에도 똑같이 반영됩니다.\n" : ""}\n복원할까요?`
  )) return;

  const lists = {};
  for (const name of Object.keys(LIST_KINDS)) lists[name] = Array.isArray(data[name]) ? data[name].filter(Boolean) : [];
  let res;
  if (state.synced && fb) {
    res = await addMissingToCloud(state.user.uid, lists);
  } else {
    res = {};
    for (const [name, kind] of Object.entries(LIST_KINDS)) {
      const now = loadLocal(kind.lk);
      const have = new Set(now.map(kind.key));
      const fresh = lists[name].filter((it) => !have.has(kind.key(it)));
      saveLocal(kind.lk, [...now, ...fresh.map((it) => ({ ...it, id: it.id || uid() }))]);
      res[name] = { added: fresh.length, skipped: lists[name].length - fresh.length, failed: 0 };
    }
    subscribeMemos();
    subscribeTodos();
  }

  if (countOf(data.timetable)) { saveLocal(LOCAL_TIMETABLE_KEY, data.timetable); loadTimetable(); }
  for (const key of blobs) {
    const d = data[backupName(key)];
    saveLocal(reg[key].lk, d);
    reg[key].set(d);
    if (key === "seating") loadSeating();   // 예전 모양의 자리배치도 읽을 수 있게
    cloudSet(key, reg[key].get());
  }
  refreshEvents();
  setView(state.activeView);
  toast(`📤 복원했습니다 — ${Object.keys(res).map((k) => `${LIST_LABELS[k]} ${res[k].added}`).join(" · ")}개 더함${describeSkips(res)}`, 7000);
}
function importData() {
  $("import-file").click();
}

// ============================================================
//  도구 — 타이머
// ============================================================
function startTimer() {
  if (state.timerInterval) return;
  stopAlarm();      // 이전 알람이 울리는 중이면 정리
  getAudioCtx();    // 클릭(사용자 제스처) 시점에 오디오 잠금 해제
  const seconds = parseInt($("timer-input").value) || 300;
  // 종료 시각 기준으로 계산 (탭이 백그라운드여도 정확)
  const endAt = Date.now() + seconds * 1000;
  const tick = () => {
    const remain = Math.max(0, Math.round((endAt - Date.now()) / 1000));
    state.timerTime = remain;
    const m = Math.floor(remain / 60), s = remain % 60;
    $("timer-display").textContent = `${pad(m)}:${pad(s)}`;
    if (remain <= 0) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
      playAlarm();                       // 🔔 종료 알람
      toast("⏱️ 시간 완료!", 8000);
      $("timer-start-btn").classList.remove("hidden");
      $("timer-stop-btn").classList.add("hidden");
    }
  };
  tick();
  state.timerInterval = setInterval(tick, 500);
  $("timer-start-btn").classList.add("hidden");
  $("timer-stop-btn").classList.remove("hidden");
}
function stopTimer() {
  stopAlarm();
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  $("timer-start-btn").classList.remove("hidden");
  $("timer-stop-btn").classList.add("hidden");
}
function resetTimer() {
  stopTimer();
  $("timer-display").textContent = "00:00";
  $("timer-input").value = 300;
}

// ============================================================
//  도구 — 스톱워치
// ============================================================
function startStopwatch() {
  if (state.stopwatchInterval) return;
  // 실제 시각 기준으로 계산 (탭이 백그라운드여도 정확)
  const startedAt = Date.now() - state.stopwatchTime * 100;
  state.stopwatchInterval = setInterval(() => {
    state.stopwatchTime = Math.floor((Date.now() - startedAt) / 100);
    const total = state.stopwatchTime;
    const m = Math.floor(total / 600), s = Math.floor((total % 600) / 10), d = total % 10;
    $("stopwatch-display").textContent = `${pad(m)}:${pad(s)}.${d}`;
  }, 100);
  $("stopwatch-start-btn").classList.add("hidden");
  $("stopwatch-stop-btn").classList.remove("hidden");
}
function stopStopwatch() {
  if (state.stopwatchInterval) {
    clearInterval(state.stopwatchInterval);
    state.stopwatchInterval = null;
  }
  $("stopwatch-start-btn").classList.remove("hidden");
  $("stopwatch-stop-btn").classList.add("hidden");
}
function resetStopwatch() {
  stopStopwatch();
  state.stopwatchTime = 0;
  $("stopwatch-display").textContent = "00:00.0";
}

// ============================================================
//  도구 — 주사위, 투표, 번호뽑기, 가위바위보
// ============================================================
let voteState = null;   // { options: [...], counts: [...] }

function createVote() {
  const input = $("vote-option").value.split(",").map((s) => s.trim()).filter(Boolean);
  if (input.length < 2) { toast("선택지를 쉼표로 구분해 2개 이상 입력하세요"); return; }
  voteState = { options: input, counts: input.map(() => 0) };
  renderVote();
  $("vote-option").value = "";
}
function renderVote() {
  const display = $("vote-display");
  if (!display || !voteState) return;
  const total = voteState.counts.reduce((a, b) => a + b, 0);
  display.innerHTML =
    voteState.options.map((opt, i) => {
      const n = voteState.counts[i];
      const pct = total ? Math.round((n / total) * 100) : 0;
      return `
      <button class="vote-option" data-vote="${i}" title="누르면 1표 추가">
        <span class="vote-option-text">${escapeHtml(opt)}</span>
        <span class="vote-option-track"><span class="vote-option-bar" style="width:${pct}%"></span></span>
        <span class="vote-option-count">${n}표</span>
      </button>`;
    }).join("") +
    `<div class="vote-total muted">총 ${total}표 · 선택지를 누르면 표가 올라갑니다 <button class="linkbtn" data-vote-reset>초기화</button></div>`;
}
function castVote(i) {
  if (!voteState) return;
  voteState.counts[i]++;
  renderVote();
}
function pickNumber() {
  const min = parseInt($("numberpick-min").value) || 1;
  const max = parseInt($("numberpick-max").value) || 30;
  const picked = Math.floor(Math.random() * (max - min + 1)) + min;
  $("numberpick-result").innerHTML = `<div style="font-size: 3rem; font-weight: 700; color: var(--primary); text-align: center; padding: 30px;">${picked}</div>`;
  toast(`🎯 ${picked}번이 선택되었습니다`);
}

// ============================================================
//  도구 — 돌림판 / 소음 측정기 / 시계 / 신호등 / 화이트보드
//  (i-Scream 툴킷 참고 보강)
// ============================================================
const WHEEL_COLORS = ["#3a63f0", "#17804f", "#b35a06", "#d13438", "#7c4deb", "#0b7a70", "#b8327f", "#5b677a"];
let wheelItems = [], wheelRotation = 0, wheelSpinning = false;

function polarXY(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.sin(rad), cy - r * Math.cos(rad)];
}
function parseWheelItems() {
  const cls = toolStudents("wheel-grade", "wheel-class");
  const manual = $("wheel-items").value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  if (manual.length) return manual;
  return cls.map((s) => `${s.number ? s.number + " " : ""}${s.name}`);
}
function drawWheel() {
  const svg = $("wheel-svg");
  if (!svg) return;
  wheelItems = parseWheelItems();
  const n = wheelItems.length;
  if (!n) { svg.innerHTML = '<text x="100" y="105" text-anchor="middle" fill="#9aa3b2" font-size="12">항목을 입력하세요</text>'; return; }
  const slice = 360 / n;
  const radial = n > 10;   // 칸이 좁으면 글씨를 바깥쪽으로 눕혀 서로 겹치지 않게
  const fontSize = n > 24 ? 6.5 : radial ? 8 : 9;
  let html = "";
  for (let i = 0; i < n; i++) {
    const a0 = i * slice, a1 = (i + 1) * slice;
    const [x0, y0] = polarXY(100, 100, 95, a0);
    const [x1, y1] = polarXY(100, 100, 95, a1);
    const large = slice > 180 ? 1 : 0;
    html += `<path d="M100 100 L${x0.toFixed(1)} ${y0.toFixed(1)} A95 95 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)} Z" fill="${WHEEL_COLORS[i % WHEEL_COLORS.length]}"/>`;
    const [tx, ty] = polarXY(100, 100, 62, a0 + slice / 2);
    const turn = a0 + slice / 2 - (radial ? 90 : 0);
    const label = wheelItems[i].length > 6 ? wheelItems[i].slice(0, 6) + "…" : wheelItems[i];
    html += `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="#fff" font-size="${fontSize}" font-weight="700" transform="rotate(${turn.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)})">${escapeHtml(label)}</text>`;
  }
  html += '<circle cx="100" cy="100" r="10" fill="#fff" stroke="#d9dde3"/>';
  svg.innerHTML = html;
  svg.style.transform = `rotate(${wheelRotation}deg)`;
}
function spinWheel() {
  if (wheelSpinning) return;
  const n = wheelItems.length;
  if (!n) { toast("항목을 입력하세요"); return; }
  const slice = 360 / n;
  const idx = Math.floor(Math.random() * n);
  const targetMod = (360 - (idx * slice + slice / 2)) % 360;
  const cur = ((wheelRotation % 360) + 360) % 360;
  wheelRotation += 360 * 6 + ((targetMod - cur + 360) % 360);
  const svg = $("wheel-svg");
  svg.style.transition = "transform 3.6s cubic-bezier(.17,.67,.2,1)";
  svg.style.transform = `rotate(${wheelRotation}deg)`;
  wheelSpinning = true;
  $("wheel-result").textContent = "";
  setTimeout(() => {
    wheelSpinning = false;
    $("wheel-result").innerHTML = `🎯 <b>${escapeHtml(wheelItems[idx])}</b>`;
    toast(`🎡 ${wheelItems[idx]}`);
  }, 3700);
}

// ---------- 소음 측정기 ----------
let noiseCtx = null, noiseAnalyser = null, noiseStream = null, noiseRAF = null;
async function toggleNoise() {
  if (noiseStream) { stopNoise(); return; }
  try {
    noiseStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast("마이크 권한이 필요합니다"); return;
  }
  noiseCtx = new (window.AudioContext || window.webkitAudioContext)();
  const src = noiseCtx.createMediaStreamSource(noiseStream);
  noiseAnalyser = noiseCtx.createAnalyser();
  noiseAnalyser.fftSize = 512;
  src.connect(noiseAnalyser);
  $("noise-toggle").textContent = "측정 중지";
  const buf = new Uint8Array(noiseAnalyser.fftSize);
  const tick = () => {
    noiseAnalyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / buf.length);
    const level = Math.min(100, Math.round(rms * 300));
    const fill = $("noise-fill"), val = $("noise-val");
    if (fill) {
      fill.style.width = level + "%";
      fill.style.background = level < 33 ? "#1c9963" : level < 66 ? "#e08a1e" : "#e5484d";
    }
    if (val) val.textContent = level < 33 ? `조용해요 (${level})` : level < 66 ? `보통 (${level})` : `시끄러워요! (${level})`;
    noiseRAF = requestAnimationFrame(tick);
  };
  tick();
}
function stopNoise() {
  if (noiseRAF) cancelAnimationFrame(noiseRAF);
  if (noiseStream) noiseStream.getTracks().forEach((t) => t.stop());
  if (noiseCtx) noiseCtx.close();
  noiseStream = noiseCtx = noiseAnalyser = noiseRAF = null;
  const btn = $("noise-toggle"); if (btn) btn.textContent = "측정 시작";
  const fill = $("noise-fill"); if (fill) fill.style.width = "0%";
  const val = $("noise-val"); if (val) val.textContent = "–";
}

// ---------- 음성 녹음 · 변조 ----------
let recStream = null, recorder = null, recChunks = [], recBuffer = null;
let recTimer = null, recStartAt = 0, recSource = null;

function recSetStatus(msg) { const el = $("rec-status"); if (el) el.textContent = msg; }
function recSetInfo(msg) { const el = $("rec-info"); if (el) el.textContent = msg; }
function recUpdateButtons(ready) {
  const play = $("rec-play"), save = $("rec-save");
  if (play) play.disabled = !ready;
  if (save) save.disabled = !ready;
}

async function toggleRecord() {
  if (recorder && recorder.state === "recording") { stopRecord(); return; }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    toast("마이크 권한이 필요합니다"); recSetStatus("마이크 권한이 거부되었습니다"); return;
  }
  recChunks = [];
  try {
    recorder = new MediaRecorder(recStream);
  } catch (e) {
    toast("이 브라우저는 녹음을 지원하지 않습니다"); stopRecordStream(); return;
  }
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
  recorder.onstop = async () => {
    stopRecordStream();
    try {
      const blob = new Blob(recChunks, { type: recorder.mimeType || "audio/webm" });
      const buf = await blob.arrayBuffer();
      const ctx = getAudioCtx();
      recBuffer = await ctx.decodeAudioData(buf);
      recUpdateButtons(true);
      recSetInfo(`녹음 완료 · ${recBuffer.duration.toFixed(1)}초 — 변조를 골라 재생해 보세요.`);
    } catch (e) {
      console.error("녹음 처리 실패", e);
      recSetInfo("녹음을 처리하지 못했습니다. 다시 시도해 주세요.");
    }
  };
  recorder.start();
  recStartAt = Date.now();
  $("rec-toggle").textContent = "■ 녹음 정지";
  $("rec-toggle").classList.add("btn-danger");
  recSetStatus("● 녹음 중… 0.0초");
  recTimer = setInterval(() => {
    const sec = (Date.now() - recStartAt) / 1000;
    recSetStatus(`● 녹음 중… ${sec.toFixed(1)}초`);
    if (sec >= 60) stopRecord();   // 최대 60초
  }, 100);
}
function stopRecord() {
  const wasRecording = !!(recorder && recorder.state === "recording");
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (wasRecording) recorder.stop();
  const btn = $("rec-toggle");
  if (btn) { btn.textContent = "● 녹음 시작"; btn.classList.remove("btn-danger"); }
  if (wasRecording) recSetStatus("녹음을 마쳤습니다");   // 녹음 중이 아니었으면 안내 문구 유지
}
function stopRecordStream() {
  if (recStream) { recStream.getTracks().forEach((t) => t.stop()); recStream = null; }
}

// 변조 그래프 구성 (실시간 재생·파일 저장 공용)
function buildVoiceGraph(ctx, buffer, effect) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  let node = src;
  if (effect === "high") src.playbackRate.value = 1.5;      // 다람쥐
  if (effect === "low") src.playbackRate.value = 0.72;      // 괴물
  if (effect === "robot") {                                  // 링 모듈레이션
    const rm = ctx.createGain();
    rm.gain.value = 0;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = 50;
    osc.connect(rm.gain);
    node.connect(rm);
    node = rm;
    osc.start();
  }
  if (effect === "echo") {                                   // 동굴 에코
    const delay = ctx.createDelay(1.0);
    delay.delayTime.value = 0.18;
    const fb = ctx.createGain();
    fb.gain.value = 0.38;
    const mix = ctx.createGain();
    node.connect(mix);
    node.connect(delay);
    delay.connect(fb); fb.connect(delay);
    delay.connect(mix);
    node = mix;
  }
  node.connect(ctx.destination);
  return src;
}
function currentEffect() { return $("rec-effect")?.value || "none"; }
function effectDuration(effect) {
  if (!recBuffer) return 0;
  const rate = effect === "high" ? 1.5 : effect === "low" ? 0.72 : 1;
  return recBuffer.duration / rate + (effect === "echo" ? 1.2 : 0.1);
}

function playRecording() {
  if (!recBuffer) return;
  const ctx = getAudioCtx();
  if (!ctx) { toast("이 브라우저에서 재생할 수 없습니다"); return; }
  if (recSource) { try { recSource.stop(); } catch (e) {} recSource = null; }
  recSource = buildVoiceGraph(ctx, recBuffer, currentEffect());
  recSource.start();
  recSetInfo("▶ 재생 중…");
  recSource.onended = () => recSetInfo(`녹음 ${recBuffer.duration.toFixed(1)}초 · 변조를 바꿔 다시 들어보세요.`);
}

// AudioBuffer → WAV(16bit) 파일
function bufferToWav(buffer) {
  const numCh = buffer.numberOfChannels, len = buffer.length;
  const out = new ArrayBuffer(44 + len * numCh * 2);
  const view = new DataView(out);
  const ws = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  ws(0, "RIFF"); view.setUint32(4, 36 + len * numCh * 2, true); ws(8, "WAVE");
  ws(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true); view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * numCh * 2, true); view.setUint16(32, numCh * 2, true);
  view.setUint16(34, 16, true);
  ws(36, "data"); view.setUint32(40, len * numCh * 2, true);
  const chans = [];
  for (let c = 0; c < numCh; c++) chans.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const v = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      off += 2;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

async function saveRecording() {
  if (!recBuffer) return;
  const effect = currentEffect();
  try {
    const dur = effectDuration(effect);
    const off = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(
      recBuffer.numberOfChannels, Math.ceil(dur * recBuffer.sampleRate), recBuffer.sampleRate);
    const src = buildVoiceGraph(off, recBuffer, effect);
    src.start();
    const rendered = await off.startRendering();
    const blob = bufferToWav(rendered);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `녹음_${effect === "none" ? "원본" : effect}_${todayStr()}.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast("📥 음성 파일을 저장했습니다");
  } catch (e) {
    console.error("저장 실패", e);
    toast("저장에 실패했습니다");
  }
}

// 도구 화면을 벗어날 때 정리
function stopVoiceTool() {
  stopLiveVoice();
  stopRecord();
  stopRecordStream();
  if (recSource) { try { recSource.stop(); } catch (e) {} recSource = null; }
}

// ---------- 실시간 음성변조 (마이크 → 스피커) ----------
// 실시간 피치 변환: 두 개의 딜레이 라인을 교차 페이드하는 고전 기법(Chrome Jungle 방식)
const PITCH_BUF = 0.100, PITCH_FADE = 0.050, PITCH_DELAY = 0.100;
function makeFadeBuffer(ctx) {
  const len1 = Math.floor(PITCH_BUF * ctx.sampleRate);
  const len2 = Math.floor((PITCH_BUF - 2 * PITCH_FADE) * ctx.sampleRate);
  const buf = ctx.createBuffer(1, len1 + len2, ctx.sampleRate);
  const p = buf.getChannelData(0);
  const fade = PITCH_FADE * ctx.sampleRate, upTo = len1 - fade;
  for (let i = 0; i < len1; i++) {
    p[i] = i < fade ? Math.sqrt(i / fade) : (i >= upTo ? Math.sqrt(1 - (i - upTo) / fade) : 1);
  }
  return buf;
}
function makeDelayBuffer(ctx, shiftUp) {
  const len1 = Math.floor(PITCH_BUF * ctx.sampleRate);
  const len2 = Math.floor((PITCH_BUF - 2 * PITCH_FADE) * ctx.sampleRate);
  const buf = ctx.createBuffer(1, len1 + len2, ctx.sampleRate);
  const p = buf.getChannelData(0);
  for (let i = 0; i < len1; i++) p[i] = shiftUp ? (len1 - i) / (len1 + len2) : i / len1;
  return buf;
}
// input/output 노드를 가진 피치 시프터 생성 (mult: +위로 / -아래로, 0~1)
function createPitchShifter(ctx, mult) {
  const input = ctx.createGain(), output = ctx.createGain();
  const delay1 = ctx.createDelay(), delay2 = ctx.createDelay();
  const mix1 = ctx.createGain(), mix2 = ctx.createGain();
  mix1.gain.value = 0; mix2.gain.value = 0;

  const up = mult > 0;
  const dBuf = makeDelayBuffer(ctx, up), fBuf = makeFadeBuffer(ctx);
  const mod1 = ctx.createBufferSource(), mod2 = ctx.createBufferSource();
  const fade1 = ctx.createBufferSource(), fade2 = ctx.createBufferSource();
  [mod1, mod2].forEach((m) => { m.buffer = dBuf; m.loop = true; });
  [fade1, fade2].forEach((f) => { f.buffer = fBuf; f.loop = true; });

  const modGain1 = ctx.createGain(), modGain2 = ctx.createGain();
  const amt = 0.5 * PITCH_DELAY * Math.min(1, Math.abs(mult));
  modGain1.gain.value = amt; modGain2.gain.value = amt;
  mod1.connect(modGain1); mod2.connect(modGain2);
  modGain1.connect(delay1.delayTime); modGain2.connect(delay2.delayTime);
  fade1.connect(mix1.gain); fade2.connect(mix2.gain);

  input.connect(delay1); input.connect(delay2);
  delay1.connect(mix1); delay2.connect(mix2);
  mix1.connect(output); mix2.connect(output);

  const t = ctx.currentTime + 0.05, t2 = t + PITCH_BUF - PITCH_FADE;
  mod1.start(t); fade1.start(t); mod2.start(t2); fade2.start(t2);
  return { input, output, _srcs: [mod1, mod2, fade1, fade2] };
}

let liveStream = null, liveSource = null, liveOut = null, liveChain = [];

function liveSetStatus(msg) { const el = $("live-status"); if (el) el.textContent = msg; }
function liveRunning() { return !!liveStream; }

// 현재 선택한 효과로 마이크→스피커 경로를 다시 구성
function rebuildLiveChain() {
  if (!liveSource || !liveOut) return;
  const ctx = getAudioCtx();
  try { liveSource.disconnect(); } catch (e) {}
  liveChain.forEach((n) => { try { n.disconnect(); } catch (e) {} (n._srcs || []).forEach((s) => { try { s.stop(); } catch (e) {} }); });
  liveChain = [];

  const effect = $("live-effect")?.value || "none";
  let node = liveSource;
  if (effect === "high" || effect === "low") {
    const ps = createPitchShifter(ctx, effect === "high" ? 1.0 : -0.85);   // 다람쥐 / 괴물
    node.connect(ps.input); node = ps.output; liveChain.push(ps.input, ps.output, ps);
  } else if (effect === "robot") {
    const rm = ctx.createGain(); rm.gain.value = 0;
    const osc = ctx.createOscillator(); osc.type = "sine"; osc.frequency.value = 50;
    osc.connect(rm.gain); node.connect(rm); node = rm; osc.start();
    liveChain.push(rm, { disconnect() {}, _srcs: [osc] });
  } else if (effect === "echo") {
    const d = ctx.createDelay(1.0); d.delayTime.value = 0.18;
    const fb = ctx.createGain(); fb.gain.value = 0.35;
    const mix = ctx.createGain();
    node.connect(mix); node.connect(d); d.connect(fb); fb.connect(d); d.connect(mix);
    node = mix; liveChain.push(d, fb, mix);
  }
  node.connect(liveOut);
}

async function fillMicList() {
  const sel = $("live-mic");
  if (!sel || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const mics = devs.filter((d) => d.kind === "audioinput");
    const prev = sel.value;
    sel.innerHTML = '<option value="">기본 마이크</option>' +
      mics.map((m, i) => `<option value="${m.deviceId}">${escapeHtml(m.label || "마이크 " + (i + 1))}</option>`).join("");
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  } catch (e) { /* 목록 조회 실패는 무시 */ }
}

async function startLiveVoice() {
  const ctx = getAudioCtx();
  if (!ctx) { toast("이 브라우저에서는 사용할 수 없습니다"); return; }
  const deviceId = $("live-mic")?.value;
  const audio = {
    echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
  try {
    liveStream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (e) {
    liveStream = null;
    toast("마이크 권한이 필요합니다");
    liveSetStatus("마이크를 사용할 수 없습니다 (권한 또는 장치 확인)");
    return;
  }
  await fillMicList();
  liveSource = ctx.createMediaStreamSource(liveStream);
  liveOut = ctx.createGain();
  liveOut.gain.value = (parseInt($("live-volume")?.value) || 70) / 100;
  liveOut.connect(ctx.destination);
  rebuildLiveChain();
  const btn = $("live-toggle");
  if (btn) { btn.textContent = "■ 정지"; btn.classList.add("btn-danger"); }
  const label = $("live-mic")?.selectedOptions?.[0]?.textContent || "기본 마이크";
  liveSetStatus(`🎤 변조 중 — ${label}`);
}
function stopLiveVoice() {
  if (!liveStream && !liveSource) return;   // 실행 중이 아니면 안내 문구 유지
  liveChain.forEach((n) => { try { n.disconnect(); } catch (e) {} (n._srcs || []).forEach((s) => { try { s.stop(); } catch (e) {} }); });
  liveChain = [];
  if (liveSource) { try { liveSource.disconnect(); } catch (e) {} liveSource = null; }
  if (liveOut) { try { liveOut.disconnect(); } catch (e) {} liveOut = null; }
  if (liveStream) { liveStream.getTracks().forEach((t) => t.stop()); liveStream = null; }
  const btn = $("live-toggle");
  if (btn) { btn.textContent = "🎤 시작"; btn.classList.remove("btn-danger"); }
  liveSetStatus("정지했습니다. 시작하면 마이크 소리가 변조되어 나옵니다.");
}
function toggleLiveVoice() { liveRunning() ? stopLiveVoice() : startLiveVoice(); }

// ---------- 시계 ----------
function tickClock() {
  const t = $("clock-time"), d = $("clock-date");
  if (!t) return;
  const now = new Date();
  t.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  if (d) {
    const wd = "일월화수목금토"[now.getDay()];
    d.textContent = `${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일 (${wd})`;
  }
}

// ---------- 신호등 ----------
function setSignal(color) {
  document.querySelectorAll(".signal-light").forEach((b) => b.classList.toggle("active", b.dataset.signal === color));
  const label = { green: "🟢 자유롭게 이야기해요", yellow: "🟡 속삭이며 이야기해요", red: "🔴 조용히 집중해요" }[color];
  const el = $("signal-label"); if (el) el.textContent = label;
}

// ---------- 화이트보드 ----------
let wbCtx = null, wbDrawing = false, wbErase = false;
function initWhiteboard() {
  const cv = $("wb-canvas");
  if (!cv || wbCtx) return;
  wbCtx = cv.getContext("2d");
  wbCtx.lineCap = "round"; wbCtx.lineJoin = "round";
  const pos = (e) => {
    const r = cv.getBoundingClientRect();
    const p = e.touches ? e.touches[0] : e;
    return { x: (p.clientX - r.left) * (cv.width / r.width), y: (p.clientY - r.top) * (cv.height / r.height) };
  };
  const start = (e) => { wbDrawing = true; const { x, y } = pos(e); wbCtx.beginPath(); wbCtx.moveTo(x, y); e.preventDefault(); };
  const move = (e) => {
    if (!wbDrawing) return;
    const { x, y } = pos(e);
    wbCtx.strokeStyle = wbErase ? "#ffffff" : $("wb-color").value;
    wbCtx.lineWidth = wbErase ? 24 : (parseInt($("wb-size").value) || 4);
    wbCtx.lineTo(x, y); wbCtx.stroke(); e.preventDefault();
  };
  const end = () => { wbDrawing = false; };
  cv.addEventListener("mousedown", start); cv.addEventListener("mousemove", move);
  window.addEventListener("mouseup", end);
  cv.addEventListener("touchstart", start, { passive: false });
  cv.addEventListener("touchmove", move, { passive: false });
  cv.addEventListener("touchend", end);
}
function clearWhiteboard() { const cv = $("wb-canvas"); if (wbCtx) wbCtx.clearRect(0, 0, cv.width, cv.height); }
function saveWhiteboard() {
  const cv = $("wb-canvas");
  // 흰 배경 깔아 저장
  const tmp = document.createElement("canvas"); tmp.width = cv.width; tmp.height = cv.height;
  const tc = tmp.getContext("2d"); tc.fillStyle = "#fff"; tc.fillRect(0, 0, tmp.width, tmp.height); tc.drawImage(cv, 0, 0);
  const a = document.createElement("a"); a.href = tmp.toDataURL("image/png"); a.download = `화이트보드_${todayStr()}.png`; a.click();
}
// ============================================================
//  도구 — 발표자 뽑기 · 모둠 편성 (학년·학급 선택, 학생 명단 연동)
// ============================================================
const pickedByClass = {};        // 발표자 뽑기 '중복 제외'용 (학년-반별, 세션 한정)
let groupLeaderIds = new Set();  // 모둠 편성에서 선택한 모둠장들

function distinctGrades() {
  return [...new Set(state.students.map((s) => s.grade || ""))]
    .sort((a, b) => (Number(a) || 99) - (Number(b) || 99));
}
function classesOfGrade(grade) {
  return [...new Set(state.students.filter((s) => (s.grade || "") === grade).map((s) => s.class || ""))]
    .sort((a, b) => (Number(a) || 99) - (Number(b) || 99));
}
// 학년 select + 그 학년의 학급 select 채우기 (선택값 유지)
function fillGradeClassSelects(gradeId, classId) {
  if (appLocked()) return fillGuestClassSelects(gradeId, classId);   // 게스트는 올린 명렬표 기준
  const gSel = $(gradeId), cSel = $(classId);
  if (!gSel || !cSel) return;
  if (!state.students.length) {
    gSel.innerHTML = '<option value="">-</option>';
    cSel.innerHTML = '<option value="">학생 없음</option>';
    return;
  }
  const grades = distinctGrades();
  const prevG = gSel.value;
  gSel.innerHTML = grades.map((g) => `<option value="${g}">${g ? g + "학년" : "학년 미지정"}</option>`).join("");
  if (grades.includes(prevG)) gSel.value = prevG;

  const classes = classesOfGrade(gSel.value);
  const prevC = cSel.value;
  cSel.innerHTML = classes.map((c) => `<option value="${c}">${c ? c + "반" : "반 미지정"}</option>`).join("");
  if (classes.includes(prevC)) cSel.value = prevC;
}
// 선택된 학년·학급의 학생 (번호순)
// ============================================================
//  게스트 모드 — 로그인하지 않으면 '도구' 탭만 보인다
//  개인 자료(일정·메모·학생·출결·자리배치)는 탭 자체가 숨겨지고,
//  도구가 쓰는 명단도 아래 게스트 명단(이 기기 localStorage)으로 바뀐다.
// ============================================================
const LOCAL_GUEST_ROSTER_KEY = "myplanner.guestroster";
const SESSION_UNLOCK_KEY = "myplanner.unlocked";
let guestUnlocked = false;

// 이 앱의 개인 자료를 볼 수 있는 계정 (여기 없는 계정은 '도구'만 사용)
const OWNER_EMAILS = ["woorimalsam@gmail.com"];
function isOwner() {
  const email = (state.user?.email || "").trim().toLowerCase();
  return !!email && OWNER_EMAILS.includes(email);
}
// 잠금 조건: Firebase를 쓰는 배포본인데 소유자로 로그인하지 않았고, 수동 해제도 안 한 상태
function appLocked() {
  return isConfigured && !isOwner() && !guestUnlocked;
}
// 다른 계정으로 로그인한 상태인가 (잠금 해제 링크를 숨기는 조건)
function signedInAsOther() {
  return !!state.user && !isOwner();
}
// 다른 계정이 로그인했을 때 메모리에 남은 개인 자료를 비운다 (localStorage는 건드리지 않음)
function clearPersonalStateInMemory() {
  state.memos = [];
  state.allEvents = [];
  state.todos = [];
  state.students = [];
  state.seating = { rows: 5, cols: 6, currentClass: "all", grids: {}, pair: 2, view: "teacher" };
  observations = {};
  attendance = {};
  progress = {};
  pickLog = {};
  groupSets = groupSets.filter((g) => g.guest);   // 내 모둠 저장본은 메모리에서 제거
}

function guestRosterNames() {
  const raw = $("guest-roster")?.value || "";
  return [...new Set(raw.split(/[,\n\t]/).map((s) => s.trim()).filter(Boolean))];
}
// 업로드한 명렬표(학년·반·번호 포함). 직접 입력보다 우선한다.
const LOCAL_GUEST_UPLOAD_KEY = "myplanner.guestroster.upload";
let guestUploaded = [];   // [{id, name, grade, class, number}]

function loadGuestUpload() {
  const u = loadLocal(LOCAL_GUEST_UPLOAD_KEY);
  guestUploaded = Array.isArray(u) ? u.filter((s) => s && s.name) : [];
}
function saveGuestUpload() {
  saveLocal(LOCAL_GUEST_UPLOAD_KEY, guestUploaded);
}

// toolStudents가 기대하는 모양({id, name, number, grade, class})으로 맞춰 준다
function guestRosterStudents() {
  if (guestUploaded.length) return guestUploaded;
  return guestRosterNames().map((entry, i) => {
    const m = /^(\d{1,3})\s*번?[.\s]\s*(.+)$/.exec(entry);   // "3 김하늘" / "3번 김하늘" / "3. 김하늘"
    return m
      ? { id: "g" + i, name: m[2].trim(), number: m[1], grade: "", class: "" }
      : { id: "g" + i, name: entry, number: "", grade: "", class: "" };
  });
}
// 업로드 명단에 학년·반 구분이 있는가
function guestHasClasses() {
  return guestUploaded.some((s) => s.grade || s.class);
}
// 게스트 명단에서 학년·반 select를 채운다 (선택값 유지)
function fillGuestClassSelects(gradeId, classId) {
  const gSel = $(gradeId), cSel = $(classId);
  if (!gSel || !cSel) return;
  const pool = guestRosterStudents();
  if (!pool.length || !guestHasClasses()) {
    gSel.innerHTML = "";
    cSel.innerHTML = "";
    return;
  }
  const grades = [...new Set(pool.map((s) => s.grade || ""))]
    .sort((a, b) => (Number(a) || 99) - (Number(b) || 99));
  const prevG = gSel.value;
  gSel.innerHTML = grades.map((g) => `<option value="${g}">${g ? g + "학년" : "학년 미지정"}</option>`).join("");
  if (grades.includes(prevG)) gSel.value = prevG;

  const classes = [...new Set(pool.filter((s) => (s.grade || "") === gSel.value).map((s) => s.class || ""))]
    .sort((a, b) => (Number(a) || 99) - (Number(b) || 99));
  const prevC = cSel.value;
  cSel.innerHTML = classes.map((c) => `<option value="${c}">${c ? c + "반" : "반 미지정"}</option>`).join("");
  if (classes.includes(prevC)) cSel.value = prevC;
}
// 업로드 결과 요약: "2학년 8반 24명 · 2학년 9반 25명"
function guestUploadSummary() {
  const byClass = new Map();
  for (const s of guestUploaded) {
    const key = `${s.grade || ""}|${s.class || ""}`;
    byClass.set(key, (byClass.get(key) || 0) + 1);
  }
  return [...byClass.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], "ko", { numeric: true }))
    .map(([key, n]) => {
      const [g, c] = key.split("|");
      const label = `${g ? g + "학년 " : ""}${c ? c + "반" : ""}`.trim();
      return `${label || "반 미지정"} ${n}명`;
    })
    .join(" · ");
}

// 명렬표 파일(.xlsx/.xls/.csv)을 올려 게스트 명단을 채운다.
// 파일은 브라우저 안에서만 열리고, 결과도 이 기기 localStorage에만 남는다.
async function uploadGuestRoster(file) {
  if (!file) return;
  const status = $("guest-roster-status");
  const say = (msg, bad) => {
    if (!status) { toast(msg); return; }
    status.textContent = msg;
    status.classList.toggle("is-error", !!bad);
  };
  say("파일을 읽는 중…");
  try {
    const rows = await readRosterFile(file);
    const scan = scanRosterRows(rows);
    if (!scan.ok) { say(scan.msg, true); return; }
    // 같은 학급의 같은 이름+번호는 한 번만
    const seen = new Set();
    const lines = [];
    for (const s of scan.list) {
      const key = `${s.grade}|${s.class}|${s.number}|${s.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({
        id: "gu" + lines.length, name: s.name,
        grade: s.grade || "", class: s.class || "", number: s.number || "",
      });
    }
    // 엉뚱한 파일이 기존 명단을 말없이 덮어쓰지 않도록 확인
    const had = guestRosterStudents().length;
    if (had && !confirm(`현재 명단 ${had}명을 새로 읽은 ${lines.length}명으로 바꿀까요?`)) {
      say("취소했습니다 — 명단은 그대로입니다");
      return;
    }
    guestUploaded = lines;
    saveGuestUpload();
    $("guest-roster").value = "";                      // 업로드가 직접 입력보다 우선
    saveLocal(LOCAL_GUEST_ROSTER_KEY, "");
    renderGuestRosterCount();
    renderToolClassSelects();
    const summary = guestUploadSummary();
    say(`✅ ${lines.length}명을 불러왔습니다 — ${summary} · 이 기기에만 저장됩니다`);
  } catch (e) {
    console.error(e);
    say(e?.message || "파일을 읽지 못했습니다. .xlsx 또는 .csv인지 확인해 주세요.", true);
  } finally {
    const input = $("guest-roster-file");
    if (input) input.value = "";   // 같은 파일을 다시 올릴 수 있게
  }
}
function renderGuestRosterCount() {
  const el = $("guest-roster-count");
  if (!el) return;
  const n = guestRosterStudents().length;
  const cls = guestUploaded.length && guestHasClasses()
    ? ` · ${new Set(guestUploaded.map((s) => `${s.grade}|${s.class}`)).size}개 학급`
    : "";
  el.textContent = n ? `${n}명${cls}` : "";
}
function loadGuestRoster() {
  const saved = loadLocal(LOCAL_GUEST_ROSTER_KEY);
  if (typeof saved === "string" && $("guest-roster")) $("guest-roster").value = saved;
  loadGuestUpload();
  document.body.classList.toggle("guest-hasclass", guestHasClasses());
  if (guestUploaded.length) {
    const st = $("guest-roster-status");
    if (st) st.textContent = `📋 올린 명단: ${guestUploadSummary()}`;
  }
  renderGuestRosterCount();
}
let guestRosterTimer = null;
// 직접 입력은 따로 저장 버튼 없이 자동 저장한다
function saveGuestRoster() {
  saveLocal(LOCAL_GUEST_ROSTER_KEY, $("guest-roster")?.value || "");
  renderGuestRosterCount();
  renderToolClassSelects();
}
function onGuestRosterInput() {
  // 직접 입력을 시작하면 업로드한 명단은 물러난다 (마지막에 쓴 쪽이 이김)
  if (guestUploaded.length && ($("guest-roster")?.value || "").trim()) {
    guestUploaded = [];
    saveGuestUpload();
    document.body.classList.remove("guest-hasclass");
    const st = $("guest-roster-status");
    if (st) { st.textContent = "직접 입력한 명단을 사용합니다"; st.classList.remove("is-error"); }
  }
  renderGuestRosterCount();
  clearTimeout(guestRosterTimer);
  guestRosterTimer = setTimeout(saveGuestRoster, 600);
}
function clearGuestRoster() {
  if (!confirm("명단을 지울까요?")) return;
  $("guest-roster").value = "";
  saveLocal(LOCAL_GUEST_ROSTER_KEY, "");
  guestUploaded = [];
  saveGuestUpload();
  document.body.classList.remove("guest-hasclass");
  renderGuestRosterCount();
  renderToolClassSelects();
  const status = $("guest-roster-status");
  if (status) { status.textContent = ""; status.classList.remove("is-error"); }
}
// 로그인이 막혔을 때를 위한 탈출구 (이 기기 localStorage 자료 보기)
function guestUnlock() {
  guestUnlocked = true;
  try { sessionStorage.setItem(SESSION_UNLOCK_KEY, "1"); } catch {}
  applyAuthGate();
  toast("이 기기에 저장된 자료를 엽니다. 다른 기기와 동기화하려면 로그인하세요.", 4000);
}

// 탭 표시/숨김 + 도구 뷰 강제
const OWNER_TITLE = document.title;
const OWNER_BRAND = document.querySelector(".brand span")?.textContent || OWNER_TITLE;
const GUEST_TITLE = "수업 도구";

function applyAuthGate() {
  const locked = appLocked();
  document.body.classList.toggle("guest", locked);
  // 비로그인 방문자에게 교사 이름이 들어간 앱 이름을 보이지 않는다
  document.title = locked ? GUEST_TITLE : OWNER_TITLE;
  const brandEl = document.querySelector(".brand span");
  if (brandEl) brandEl.textContent = locked ? GUEST_TITLE : OWNER_BRAND;
  const brandIcon = document.querySelector(".brand");
  if (brandIcon) brandIcon.firstChild.nodeValue = locked ? "🛠️ " : "📌 ";
  $("guest-box")?.classList.toggle("hidden", !locked);
  // 다른 계정으로 로그인한 상태라면 '로그인 없이 보기' 탈출구를 숨긴다
  const other = signedInAsOther();
  $("guest-unlock-hint")?.classList.toggle("hidden", other);
  $("guest-other-account")?.classList.toggle("hidden", !other);
  const otherEmail = $("guest-other-email");
  if (otherEmail && other) otherEmail.textContent = state.user.email || "";
  $("tabbar")?.querySelectorAll(".navbtn").forEach((b) => {
    b.classList.toggle("hidden", locked && b.dataset.view !== "tools");
  });
  if (locked && state.activeView !== "tools") setView("tools");
  if (!locked && state.activeView === "tools") renderToolClassSelects();
}

function toolStudents(gradeId, classId) {
  if (appLocked()) {
    // 비로그인: 내 학생 명단 대신 게스트 명단. 학년·반 정보가 있으면 선택한 학급만.
    const pool = guestRosterStudents();
    if (!guestHasClasses()) return pool;
    const g = $(gradeId)?.value ?? "", c = $(classId)?.value ?? "";
    return pool
      .filter((s) => (s.grade || "") === g && (s.class || "") === c)
      .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
  }
  const g = $(gradeId)?.value ?? "", c = $(classId)?.value ?? "";
  if (!state.students.length) return [];
  return state.students
    .filter((s) => (s.grade || "") === g && (s.class || "") === c)
    .sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
}
function renderToolClassSelects() {
  if (appLocked()) {
    // 게스트: 내 학급이 아니라 올린 명렬표의 학년·반으로 채운다
    fillGuestClassSelects("picker-grade", "picker-class");
    fillGuestClassSelects("group-grade", "group-class");
    fillGuestClassSelects("wheel-grade", "wheel-class");
    document.body.classList.toggle("guest-hasclass", guestHasClasses());
    renderGroupRoster();
    renderGroupSets();
    renderPickerHistory();
    drawWheel();
    return;
  }
  fillGradeClassSelects("picker-grade", "picker-class");
  fillGradeClassSelects("group-grade", "group-class");
  fillGradeClassSelects("wheel-grade", "wheel-class");
  renderGroupRoster();
  renderGroupSets();
  renderPickerHistory();
  drawWheel();
}

// 발표자 뽑기
const LOCAL_PICKLOG_KEY = "myplanner.picklog";
let pickLog = {};   // { "학년-반": [{grade, class, number, name, at}, ...] }  뽑은 순서 기록

function loadPickLog() {
  const p = loadLocal(LOCAL_PICKLOG_KEY);
  pickLog = (p && !Array.isArray(p)) ? p : {};
}
function savePickLog() {
  saveLocal(LOCAL_PICKLOG_KEY, pickLog);
  cloudSet("picklog", pickLog);
}
function pickerKey() {
  if (appLocked()) return "guest";   // 내 학급 기록과 섞이지 않게 분리
  return `${$("picker-grade")?.value ?? ""}-${$("picker-class")?.value ?? ""}`;
}

function pickPresenter() {
  const pool = toolStudents("picker-grade", "picker-class");
  if (!pool.length) { toast("'학생' 메뉴에서 명렬표를 먼저 올려 주세요"); return; }
  const key = pickerKey();

  let candidates = pool;
  if ($("picker-norepeat")?.checked) {
    const picked = (pickedByClass[key] ||= new Set());
    candidates = pool.filter((s) => !picked.has(s.id));
    if (!candidates.length) {
      picked.clear();
      candidates = pool;
      toast("한 바퀴 다 돌았어요! 처음부터 다시 뽑습니다 🔄");
    }
  }
  const s = candidates[Math.floor(Math.random() * candidates.length)];
  if ($("picker-norepeat")?.checked) pickedByClass[key].add(s.id);

  // 기록 저장 (학급별, 시각 포함)
  (pickLog[key] ||= []).push({
    grade: s.grade || "", class: s.class || "", number: s.number || "", name: s.name,
    at: new Date().toISOString(),
  });
  savePickLog();

  const remain = $("picker-norepeat")?.checked ? ` <span class="picker-remain">(남은 인원 ${pool.length - pickedByClass[key].size}명)</span>` : "";
  $("picker-result").innerHTML =
    `<div class="picker-name">${s.number ? `<b>${escapeHtml(s.number)}번</b> ` : ""}${escapeHtml(s.name)}</div>${remain}`;
  renderPickerHistory();
}

// 뽑기 기록 (현재 학급) — 순서대로 한눈에 + 엑셀 저장/지우기
function renderPickerHistory() {
  const box = $("picker-history");
  if (!box) return;
  const log = pickLog[pickerKey()] || [];
  if (!log.length) { box.innerHTML = ""; return; }
  box.innerHTML =
    `<div class="picker-history-head">
       <b>뽑은 순서 (${log.length}회)</b>
       <span class="spacer"></span>
       <button id="picklog-export-btn" class="btn btn-ghost btn-sm">📥 엑셀 저장</button>
       <button id="picklog-clear-btn" class="btn btn-ghost btn-sm">기록 지우기</button>
     </div>
     <ol class="picker-history-list">` +
    log.map((p) =>
      `<li>${p.number ? `<b>${escapeHtml(p.number)}번</b> ` : ""}${escapeHtml(p.name)}</li>`
    ).join("") +
    "</ol>";
}

async function exportPickLog() {
  const key = pickerKey();
  const log = pickLog[key] || [];
  if (!log.length) { toast("내보낼 기록이 없습니다"); return; }
  try {
    await ensureXLSX();
  } catch (e) {
    toast(e.message);
    return;
  }
  const rows = [["순서", "학년", "반", "번호", "이름"]];
  log.forEach((p, i) => {
    rows.push([i + 1, p.grade, p.class, p.number, p.name]);
  });
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = [{ wch: 6 }, { wch: 6 }, { wch: 6 }, { wch: 6 }, { wch: 14 }];
  XLSX.utils.book_append_sheet(wb, ws, "발표자 뽑기");
  const g = $("picker-grade")?.value, c = $("picker-class")?.value;
  const today = todayStr();
  XLSX.writeFile(wb, `발표자뽑기_${g ? g + "학년" : ""}${c ? c + "반" : ""}_${today}.xlsx`);
  toast("📥 엑셀 파일로 저장했습니다");
}
function clearPickLog() {
  const key = pickerKey();
  if (!(pickLog[key] || []).length) return;
  if (!confirm("이 학급의 뽑기 기록을 지울까요? ('중복 제외' 순환도 처음부터 다시 시작합니다)")) return;
  delete pickLog[key];
  pickedByClass[key]?.clear();
  savePickLog();
  renderPickerHistory();
}

// ============================================================
//  출결 관리 — 날짜별 학급 출결부 (학사일정 달력 연동)
// ============================================================
const LOCAL_ATTENDANCE_KEY = "myplanner.attendance";
const ATT_TYPES = ["질병", "인정", "미인정"];      // 사유 유형 (나이스 기준)
const ATT_RESULTS = ["지각", "조퇴", "결석"];      // 결과
// 저장 구조: { "YYYY-MM-DD": { "학년-반": { 학생id: {s: 결과, t: 유형, n: 비고} } } }
// 예: 질병+결석 → {s:"결석", t:"질병"} = 질병결석. 출석(기본값)이고 유형·비고 없으면 저장 안 함
let attendance = {};
let attDate = "";

function loadAttendance() {
  const a = loadLocal(LOCAL_ATTENDANCE_KEY);
  attendance = (a && !Array.isArray(a)) ? a : {};
  attDate = todayStr();
}
function saveAttendance() {
  saveLocal(LOCAL_ATTENDANCE_KEY, attendance);
  cloudSet("attendance", attendance);
  schedulePublishAttendance();
}

// ---- 학급 게시판 공유 ----------------------------------------
// 켜두면 출결 저장 시 Firestore 우리 반 전용 공간(classboard_class/{학급코드}_attendance)에
// 자동 발행되어 학급 게시판(https://woorimalsam-lab.github.io/classroom/)에 표시됩니다.
// 학급 코드는 교사 전용 문서(classboard_teacher/settings)에 있고, 학급 링크를 받은 학생만 압니다.
// 학생 개인정보 보호를 위해 비고(n)는 공유하지 않고 이름은 가려서(김*수) 보냅니다.
const LOCAL_ATT_SHARE_KEY = "myplanner.attShare";
let attShare = false;
let attPublishTimer = null;

function loadAttShare() {
  attShare = localStorage.getItem(LOCAL_ATT_SHARE_KEY) === "1";
  renderAttShareBtn();
}
function renderAttShareBtn() {
  const btn = $("att-share-btn");
  if (!btn) return;
  btn.textContent = attShare ? "🌐 게시판 공유: 켜짐" : "🌐 게시판 공유: 꺼짐";
  btn.classList.toggle("btn-primary", attShare);
  btn.classList.toggle("btn-ghost", !attShare);
}
async function toggleAttShare() {
  if (!attShare && (!fb || !state.user)) {
    toast("게시판 공유는 구글 로그인 후 사용할 수 있습니다");
    return;
  }
  attShare = !attShare;
  localStorage.setItem(LOCAL_ATT_SHARE_KEY, attShare ? "1" : "0");
  renderAttShareBtn();
  if (attShare) {
    await publishAttendance();
    toast("이제 출결을 입력하면 학급 게시판에 자동 반영됩니다 🌐");
  } else {
    toast("게시판 공유를 껐습니다 (이미 공유된 내용은 남아 있습니다)");
  }
}
function schedulePublishAttendance() {
  if (!attShare || !fb || !state.user) return;
  clearTimeout(attPublishTimer);
  attPublishTimer = setTimeout(publishAttendance, 1500);
}
// 학급 게시판과 같은 규칙: ○○ → 김*수, 이수 → 이*, 남궁민수 → 남**수
function maskName(name) {
  const ch = Array.from(String(name ?? "").trim());
  if (ch.length <= 1) return ch.join("");
  if (ch.length === 2) return `${ch[0]}*`;
  return ch[0] + "*".repeat(ch.length - 2) + ch[ch.length - 1];
}
// 학급 코드는 게시판에서 '새 링크로 바꾸기'를 하면 바뀌므로 발행할 때마다 새로 읽음
async function getClassKey() {
  const { doc, getDoc, setDoc } = fb.fs;
  const ref = doc(fb.db, "classboard_teacher", "settings");
  const snap = await getDoc(ref);
  if (snap.exists() && snap.data().classKey) return snap.data().classKey;
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const key = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => abc[b & 63]).join("");
  await setDoc(ref, { classKey: key, createdAt: new Date().toISOString() }, { merge: true });
  return key;
}
async function publishAttendance() {
  if (!fb || !state.user) return;
  try {
    const byId = Object.fromEntries(state.students.map((s) => [s.id, s]));
    const days = {};
    for (const [date, classes] of Object.entries(attendance)) {
      for (const [classKey, recs] of Object.entries(classes)) {
        const list = Object.entries(recs)
          .filter(([, r]) => r.s && r.s !== "출석")   // 지각·조퇴·결석만 공유 (비고만 있는 학생 제외)
          .map(([sid, r]) => ({
            no: Number(byId[sid]?.number) || 0,
            name: byId[sid]?.name ? maskName(byId[sid].name) : "(명단 외)",
            s: r.s,
            label: attLabel(r),
          }));
        if (list.length) (days[date] ||= {})[classKey] = list;
      }
    }
    const { doc, setDoc } = fb.fs;
    const key = await getClassKey();
    await setDoc(doc(fb.db, "classboard_class", `${key}_attendance`), {
      updatedAt: new Date().toISOString(),
      days,
    });
  } catch (e) {
    console.error("출결 게시판 공유 실패", e);
    toast("게시판 공유 실패 — Firestore 규칙 설정을 확인해 주세요", 6000);
  }
}
function attKey() {
  return `${$("att-grade")?.value ?? ""}-${$("att-class")?.value ?? ""}`;
}
function attRecords() {
  return (attendance[attDate] || {})[attKey()] || {};
}
function setAttRecord(sid, patch) {
  const day = (attendance[attDate] ||= {});
  const cls = (day[attKey()] ||= {});
  const rec = { s: "출석", t: "", n: "", ...(cls[sid] || {}), ...patch };
  if (rec.s === "출석" && !rec.t && !rec.n.trim()) delete cls[sid];   // 기본 상태는 저장 안 함
  else cls[sid] = rec;
  if (!Object.keys(cls).length) delete day[attKey()];
  if (!Object.keys(day).length) delete attendance[attDate];
  saveAttendance();
}
// 기록 표시용 라벨: 유형+결과 (예: 질병결석, 인정지각, 유형 없으면 결석)
function attLabel(rec) {
  return rec.s === "출석" ? "출석" : `${rec.t || ""}${rec.s}`;
}
function shiftAttDate(delta) {
  const [y, m, d] = attDate.split("-").map(Number);
  attDate = ymd(new Date(y, m - 1, d + delta));
  renderAttendance();
}
// 학사일정 기준 휴일/주말 여부
function isSchoolOff(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wd = new Date(y, m - 1, d).getDay();
  if (wd === 0 || wd === 6) return "주말";
  if (academicEvents.some((a) => a.date === dateStr && a.holiday)) return "휴일";
  return null;
}

function renderAttendance() {
  const list = $("att-list");
  if (!list) return;
  fillGradeClassSelects("att-grade", "att-class");
  $("att-date").value = attDate;

  // 날짜 정보: 학사일정·휴일 표시 (달력 데이터 연동)
  const [y, m, d] = attDate.split("-").map(Number);
  const wd = "일월화수목금토"[new Date(y, m - 1, d).getDay()];
  const evs = academicEvents.filter((a) => a.date === attDate);
  const off = isSchoolOff(attDate);
  let info = `${m}월 ${d}일 (${wd})`;
  if (evs.length) info += ` · 📌 ${evs.map((a) => a.title).join(" · ")}`;
  $("att-dayinfo").innerHTML = off
    ? `<span class="att-off">⚠️ ${info} — ${off}입니다</span>`
    : info;

  const pool = toolStudents("att-grade", "att-class");
  if (!pool.length) {
    $("att-summary").innerHTML = "";
    list.innerHTML = '<p class="muted" style="text-align:center; padding: 20px;">\'학생\' 메뉴에서 명렬표를 먼저 올려 주세요.</p>';
    return;
  }

  const recs = attRecords();
  const counts = { 출석: 0, 지각: 0, 조퇴: 0, 결석: 0 };
  const rows = pool.map((s) => {
    const r = { s: "출석", t: "", n: "", ...(recs[s.id] || {}) };
    counts[r.s] = (counts[r.s] || 0) + 1;
    return `
    <div class="att-row" data-sid="${s.id}">
      <span class="att-name">${s.number ? `<b>${escapeHtml(s.number)}</b> ` : ""}${escapeHtml(s.name)}</span>
      <div class="att-segwrap">
        <div class="att-seg">
          <button class="att-btn st-출석${r.s === "출석" && !r.t ? " active" : ""}" data-att-ok="1">출석</button>
        </div>
        <div class="att-seg">${ATT_TYPES.map((tp) =>
          `<button class="att-btn tp-${tp}${r.t === tp ? " active" : ""}" data-att-type="${tp}">${tp}</button>`).join("")}</div>
        <div class="att-seg">${ATT_RESULTS.map((st) =>
          `<button class="att-btn st-${st}${r.s === st ? " active" : ""}" data-att-res="${st}">${st}</button>`).join("")}</div>
      </div>
      <input class="att-note" placeholder="비고(사유)" value="${escapeHtml(r.n || "")}" />
    </div>`;
  });

  $("att-summary").innerHTML =
    ["출석", ...ATT_RESULTS].map((st) => `<span class="att-chip st-${st}${st !== "출석" && counts[st] ? " has" : ""}">${st} ${counts[st] || 0}</span>`).join("") +
    `<span class="muted" style="margin-left: 4px;">/ ${pool.length}명</span>`;
  list.innerHTML = rows.join("");
}

// 이번 달 출결부 엑셀 내보내기 — 선택한 상태 그대로(지각/조퇴/결석) + 사유 병기, -=휴일·주말
async function exportAttendanceMonth() {
  const pool = toolStudents("att-grade", "att-class");
  if (!pool.length) { toast("'학생' 메뉴에서 명렬표를 먼저 올려 주세요"); return; }
  try { await ensureXLSX(); } catch (e) { toast(e.message); return; }

  const [y, m] = attDate.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const key = attKey();

  const header = ["번호", "이름"];
  const dayMeta = [];
  for (let d = 1; d <= lastDay; d++) {
    const ds = `${y}-${pad(m)}-${pad(d)}`;
    dayMeta.push({ ds, off: !!isSchoolOff(ds) });
    header.push(`${d}(${"일월화수목금토"[new Date(y, m - 1, d).getDay()]})`);
  }
  header.push("지각", "조퇴", "결석", "비고 모음");

  const rows = [header];
  for (const s of pool) {
    const row = [s.number, s.name];
    let late = 0, early = 0, absent = 0;
    const noteList = [];
    for (const dm of dayMeta) {
      if (dm.off) { row.push("-"); continue; }
      const r = attendance[dm.ds]?.[key]?.[s.id];
      if (!r) { row.push(""); continue; }
      const note = (r.n || "").trim();
      if (r.s === "지각") late++;
      else if (r.s === "조퇴") early++;
      else if (r.s === "결석") absent++;
      // 유형+결과를 그대로 기록(질병결석·인정지각 등), 사유는 괄호 병기
      const label = attLabel(r);
      let cell = r.s === "출석" ? "" : label;
      if (note) cell = cell ? `${cell}(${note})` : `(${note})`;
      row.push(cell);
      if (r.s !== "출석" || note) {
        noteList.push(`${Number(dm.ds.slice(8))}일 ${label}${note ? `(${note})` : ""}`);
      }
    }
    row.push(late, early, absent, noteList.join(", "));
    rows.push(row);
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = [{ wch: 5 }, { wch: 10 }, ...dayMeta.map(() => ({ wch: 9 })), { wch: 5 }, { wch: 5 }, { wch: 5 }, { wch: 40 }];
  XLSX.utils.book_append_sheet(wb, ws, `${m}월 출결`);
  const g = $("att-grade")?.value, c = $("att-class")?.value;
  XLSX.writeFile(wb, `출결_${g ? g + "학년" : ""}${c ? c + "반" : ""}_${y}-${pad(m)}.xlsx`);
  toast("📥 이번 달 출결부를 엑셀로 저장했습니다 (상태·사유 포함)");
}

// ============================================================
//  학생관찰 기록 — 학생별·일자별 누가 기록
// ============================================================
const LOCAL_OBS_KEY = "myplanner.observations";
// 저장 구조: { 학생id: [ {id, date: "YYYY-MM-DD", text}, ... ] }
let observations = {};

function loadObservations() {
  const o = loadLocal(LOCAL_OBS_KEY);
  observations = (o && !Array.isArray(o)) ? o : {};
}
function saveObservations() {
  saveLocal(LOCAL_OBS_KEY, observations);
  cloudSet("observations", observations);
}

// 학생 선택 드롭다운 채우기 (선택 유지, 기록 건수 표시)
function fillObsStudentSelect() {
  const sel = $("obs-student");
  if (!sel) return;
  const pool = toolStudents("obs-grade", "obs-class");
  const prev = sel.value;
  sel.innerHTML = pool.length
    ? pool.map((s) => {
        const n = (observations[s.id] || []).length;
        return `<option value="${s.id}">${s.number ? s.number + "번 " : ""}${escapeHtml(s.name)}${n ? ` (${n})` : ""}</option>`;
      }).join("")
    : '<option value="">학생 없음</option>';
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}

function renderObservations() {
  const list = $("obs-list");
  if (!list) return;
  fillGradeClassSelects("obs-grade", "obs-class");
  fillObsStudentSelect();
  if (!$("obs-date").value) $("obs-date").value = todayStr();

  const sid = $("obs-student")?.value;
  if (!sid) {
    $("obs-count").textContent = "";
    list.innerHTML = '<p class="muted" style="text-align:center; padding: 20px;">\'학생\' 메뉴에서 명렬표를 먼저 올려 주세요.</p>';
    return;
  }

  const recs = [...(observations[sid] || [])].sort((a, b) => b.date.localeCompare(a.date));
  $("obs-count").textContent = recs.length ? `${recs.length}건` : "";
  if (!recs.length) {
    list.innerHTML = '<p class="muted" style="text-align:center; padding: 20px;">아직 기록이 없습니다. 위에 첫 관찰을 기록해 보세요.</p>';
    return;
  }

  list.innerHTML = recs.map((r) => {
    const [y, m, d] = r.date.split("-").map(Number);
    const wd = "일월화수목금토"[new Date(y, m - 1, d).getDay()];
    return `
    <div class="obs-item" data-oid="${r.id}">
      <div class="obs-item-head">
        <span class="obs-date-badge">${m}/${d} (${wd})</span>
        <span class="spacer"></span>
        <button class="obs-del" data-oid="${r.id}" title="삭제">✕</button>
      </div>
      <textarea class="obs-item-text" data-oid="${r.id}" rows="2">${escapeHtml(r.text)}</textarea>
    </div>`;
  }).join("");
}

function addObservation() {
  const sid = $("obs-student")?.value;
  if (!sid) { toast("학생을 먼저 선택해 주세요"); return; }
  const text = $("obs-text").value.trim();
  if (!text) { toast("관찰 내용을 입력해 주세요"); return; }
  const date = $("obs-date").value || todayStr();
  (observations[sid] ||= []).push({ id: uid(), date, text });
  saveObservations();
  $("obs-text").value = "";
  renderObservations();
  toast("👀 관찰 기록을 저장했습니다");
}
function removeObservation(sid, oid) {
  observations[sid] = (observations[sid] || []).filter((r) => r.id !== oid);
  if (!observations[sid].length) delete observations[sid];
  saveObservations();
  renderObservations();
}
function updateObservation(sid, oid, text) {
  const r = (observations[sid] || []).find((x) => x.id === oid);
  if (!r) return;
  if (!text.trim()) { removeObservation(sid, oid); return; }
  r.text = text;
  saveObservations();
}

// 선택한 학급의 관찰 기록 전체를 엑셀로 (번호순 → 날짜순)
async function exportObservations() {
  const pool = toolStudents("obs-grade", "obs-class");
  if (!pool.length) { toast("'학생' 메뉴에서 명렬표를 먼저 올려 주세요"); return; }

  const rows = [["학년", "반", "번호", "이름", "날짜", "관찰 내용"]];
  for (const s of pool) {
    const recs = [...(observations[s.id] || [])].sort((a, b) => a.date.localeCompare(b.date));
    for (const r of recs) {
      rows.push([s.grade || "", s.class || "", s.number || "", s.name, r.date, r.text]);
    }
  }
  if (rows.length === 1) { toast("내보낼 관찰 기록이 없습니다"); return; }

  try { await ensureXLSX(); } catch (e) { toast(e.message); return; }
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = [{ wch: 5 }, { wch: 5 }, { wch: 5 }, { wch: 10 }, { wch: 12 }, { wch: 60 }];
  XLSX.utils.book_append_sheet(wb, ws, "학생관찰");
  const g = $("obs-grade")?.value, c = $("obs-class")?.value;
  XLSX.writeFile(wb, `학생관찰_${g ? g + "학년" : ""}${c ? c + "반" : ""}_${todayStr()}.xlsx`);
  toast(`📥 관찰 기록 ${rows.length - 1}건을 엑셀로 저장했습니다`);
}

// 모둠 편성: 명렬표에서 모둠장을 클릭해 고르면, 나머지는 랜덤 배분
function renderGroupRoster() {
  const box = $("group-roster");
  if (!box) return;
  const pool = toolStudents("group-grade", "group-class");
  // 반이 바뀌어 명단에 없는 모둠장은 선택 해제
  groupLeaderIds = new Set([...groupLeaderIds].filter((id) => pool.some((s) => s.id === id)));

  if (!pool.length) {
    box.innerHTML = '<p class="muted" style="margin:6px 0;">학생이 없습니다. \'학생\' 메뉴에서 명렬표를 올려 주세요.</p>';
    const res = $("group-result"); if (res) res.innerHTML = "";
    return;
  }
  box.innerHTML =
    '<p class="group-roster-hint muted">👑 모둠장이 될 학생을 눌러 선택하세요 — 선택한 수만큼 모둠이 만들어집니다</p>' +
    '<div class="roster-chips">' +
    pool.map((s) =>
      `<button class="roster-chip${groupLeaderIds.has(s.id) ? " leader" : ""}" data-sid="${s.id}">` +
      `${s.number ? `<b>${escapeHtml(s.number)}</b> ` : ""}${escapeHtml(s.name)}</button>`
    ).join("") +
    "</div>";
}
function makeGroups() {
  const pool = toolStudents("group-grade", "group-class");
  if (!pool.length) { toast("'학생' 메뉴에서 명렬표를 먼저 올려 주세요"); return; }
  const leaders = pool.filter((s) => groupLeaderIds.has(s.id));
  if (!leaders.length) { toast("👑 모둠장이 될 학생을 먼저 눌러 선택해 주세요"); return; }

  const rest = pool.filter((s) => !groupLeaderIds.has(s.id));
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const groups = leaders.map((l) => [l]);
  rest.forEach((s, i) => groups[i % groups.length].push(s));

  lastGroups = groups.map((g) => g.map((s) => ({ num: s.number || "", name: s.name })));
  renderGroupResult(lastGroups);
  const save = $("group-save-btn");
  if (save) save.disabled = false;
}

// 모둠 결과 표시 (편성 직후 · 저장본 불러오기 공용)
function renderGroupResult(groups, caption) {
  const box = $("group-result");
  if (!box) return;
  box.innerHTML = (caption ? `<p class="muted" style="margin:0 0 8px;">${escapeHtml(caption)}</p>` : "") +
    groups.map((g, i) => `
    <div class="group-box">
      <div class="group-box-head">${i + 1}모둠 <span class="muted">${g.length}명</span></div>
      ${g.map((s, idx) => `<div class="group-member${idx === 0 ? " is-leader" : ""}">${idx === 0 ? "👑 " : ""}${s.num ? `<b>${escapeHtml(s.num)}</b> ` : ""}${escapeHtml(s.name)}</div>`).join("")}
    </div>`).join("");
}

// ---------- 모둠 저장 / 불러오기 ----------
const LOCAL_GROUPSETS_KEY = "myplanner.groupsets";
let groupSets = [], lastGroups = null;

function loadGroupSets() {
  const g = loadLocal(LOCAL_GROUPSETS_KEY);
  groupSets = Array.isArray(g) ? g : [];
}
function saveGroupSets() {
  saveLocal(LOCAL_GROUPSETS_KEY, groupSets);
  cloudSet("groupsets", groupSets);
}
function renderGroupSets() {
  const sel = $("group-saved");
  if (!sel) return;
  const prev = sel.value;
  // 게스트가 저장한 모둠과 내 모둠은 서로 보이지 않게 분리
  const locked = appLocked();
  const list = groupSets.filter((g) => !!g.guest === locked);
  sel.innerHTML = list.length
    ? list.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join("")
    : '<option value="">저장된 모둠 없음</option>';
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
}
function saveCurrentGroups() {
  if (!lastGroups || !lastGroups.length) { toast("먼저 모둠을 편성해 주세요"); return; }
  const g = $("group-grade")?.value, c = $("group-class")?.value;
  const [, m, d] = todayStr().split("-").map(Number);
  const suggested = appLocked() ? `${m}/${d} 모둠` : `${g ? g + "-" : ""}${c || ""} ${m}/${d} 모둠`;
  const name = (prompt("저장할 이름", suggested) || "").trim();
  if (!name) return;
  groupSets.unshift({
    id: uid(), name, grade: g || "", class: c || "",
    date: todayStr(), groups: lastGroups, guest: appLocked(),
  });
  saveGroupSets();
  renderGroupSets();
  const sel = $("group-saved"); if (sel) sel.value = groupSets[0].id;
  toast(`💾 '${name}' 저장했습니다`);
}
function loadGroupSet() {
  const id = $("group-saved")?.value;
  const set = groupSets.find((g) => g.id === id && !!g.guest === appLocked());
  if (!set) { toast("불러올 모둠을 선택해 주세요"); return; }
  lastGroups = set.groups;
  const total = set.groups.reduce((n, g) => n + g.length, 0);
  renderGroupResult(set.groups, `📂 ${set.name} · ${set.date} · ${set.groups.length}모둠 ${total}명`);
  const save = $("group-save-btn"); if (save) save.disabled = false;
}
function deleteGroupSet() {
  const id = $("group-saved")?.value;
  const set = groupSets.find((g) => g.id === id && !!g.guest === appLocked());
  if (!set) return;
  if (!confirm(`'${set.name}' 저장본을 삭제할까요?`)) return;
  groupSets = groupSets.filter((g) => g.id !== id);
  saveGroupSets();
  renderGroupSets();
  toast("삭제했습니다");
}

// ============================================================
//  도구 — 국어과: 토론 타이머 · 초성 퀴즈 · 낱말 뽑기 · 글자 수
// ============================================================

// ---------- 토론 타이머 ----------
let debate = null;   // { stages: [{name, sec}], idx, endAt, remain, timer, paused }

// ---------- 소리 (타이머 알람 · 토론 단계 전환) ----------
let audioCtx = null;
function getAudioCtx() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();   // 클릭 시점에 잠금 해제
    return audioCtx;
  } catch { return null; }
}
// at(초) 시점에 freq Hz 짧은 음 하나
function tone(ctx, at, freq, dur = 0.25, vol = 0.28) {
  const osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.connect(gain); gain.connect(ctx.destination);
  osc.type = "sine";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(vol, at);
  gain.gain.exponentialRampToValueAtTime(0.01, at + dur);
  osc.start(at); osc.stop(at + dur + 0.02);
}

// 타이머 종료 알람: 멈출 때까지(최대 20초) 반복
let alarmInterval = null, alarmTimeout = null;
function playAlarm(bursts = 2) {
  const ctx = getAudioCtx();
  stopAlarm(true);
  if (ctx) {
    const burst = () => {
      const t = ctx.currentTime;
      tone(ctx, t, 880, 0.15);
      tone(ctx, t + 0.20, 1175, 0.15);
      tone(ctx, t + 0.40, 880, 0.22);
    };
    let n = 1;
    burst();
    alarmInterval = setInterval(() => {
      if (n >= bursts) { stopAlarm(); return; }   // 짧게 2번만 울리고 종료
      burst(); n++;
    }, 900);
    alarmTimeout = setTimeout(() => stopAlarm(), bursts * 900 + 400);
  }
  $("timer-alarm-stop")?.classList.remove("hidden");
  $("timer-display")?.classList.add("timer-ringing");
}
function stopAlarm(keepUI) {
  if (alarmInterval) { clearInterval(alarmInterval); alarmInterval = null; }
  if (alarmTimeout) { clearTimeout(alarmTimeout); alarmTimeout = null; }
  if (!keepUI) {
    $("timer-alarm-stop")?.classList.add("hidden");
    $("timer-display")?.classList.remove("timer-ringing");
  }
}

function beep(times = 2) {
  const ctx = getAudioCtx();
  if (!ctx) return;
  for (let i = 0; i < times; i++) tone(ctx, ctx.currentTime + i * 0.4, 880, 0.3);
}

function parseDebateStages() {
  const stages = [];
  for (const line of $("debate-stages").value.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let m = /^(.*?)\s+(\d{1,2}):(\d{2})$/.exec(t);
    if (m) { stages.push({ name: m[1].trim(), sec: Number(m[2]) * 60 + Number(m[3]) }); continue; }
    m = /^(.*?)\s+(\d+)\s*분$/.exec(t);
    if (m) stages.push({ name: m[1].trim(), sec: Number(m[2]) * 60 });
  }
  return stages.filter((s) => s.name && s.sec > 0);
}
function fmtSec(sec) {
  return `${Math.floor(sec / 60)}:${pad(sec % 60)}`;
}
function renderDebate() {
  if (!debate) return;
  const cur = debate.stages[debate.idx];
  $("debate-stage-label").textContent = `${debate.idx + 1}/${debate.stages.length} · ${cur.name}`;
  const remain = debate.paused ? debate.remain : Math.max(0, Math.round((debate.endAt - Date.now()) / 1000));
  const timerEl = $("debate-timer");
  timerEl.textContent = fmtSec(remain);
  timerEl.classList.toggle("urgent", remain <= 10);
  const next = debate.stages[debate.idx + 1];
  $("debate-next").textContent = next ? `다음: ${next.name} (${fmtSec(next.sec)})` : "마지막 단계입니다";
}
function debateTick() {
  if (!debate || debate.paused) return;
  const remain = Math.round((debate.endAt - Date.now()) / 1000);
  if (remain <= 0) {
    beep();
    if (debate.idx + 1 < debate.stages.length) {
      debate.idx++;
      debate.endAt = Date.now() + debate.stages[debate.idx].sec * 1000;
      toast(`⚖️ ${debate.stages[debate.idx].name} 시작!`);
    } else {
      stopDebate();
      $("debate-stage-label").textContent = "토론 종료 🎉";
      $("debate-timer").textContent = "0:00";
      $("debate-next").textContent = "수고하셨습니다";
      return;
    }
  }
  renderDebate();
}
function startDebate() {
  const stages = parseDebateStages();
  if (!stages.length) { toast("단계를 '이름 분:초' 형식으로 한 줄씩 입력해 주세요"); return; }
  debate = { stages, idx: 0, endAt: Date.now() + stages[0].sec * 1000, remain: 0, paused: false, timer: setInterval(debateTick, 300) };
  $("debate-setup").classList.add("hidden");
  $("debate-run").classList.remove("hidden");
  $("debate-pause-btn").textContent = "⏸ 일시정지";
  renderDebate();
}
function stopDebate() {
  if (debate?.timer) clearInterval(debate.timer);
  if (debate) debate.timer = null;
}
function pauseDebate() {
  if (!debate) return;
  if (debate.paused) {
    debate.endAt = Date.now() + debate.remain * 1000;
    debate.paused = false;
    $("debate-pause-btn").textContent = "⏸ 일시정지";
  } else {
    debate.remain = Math.max(0, Math.round((debate.endAt - Date.now()) / 1000));
    debate.paused = true;
    $("debate-pause-btn").textContent = "▶ 계속";
  }
  renderDebate();
}
function skipDebateStage() {
  if (!debate) return;
  if (debate.idx + 1 >= debate.stages.length) {
    stopDebate();
    $("debate-stage-label").textContent = "토론 종료 🎉";
    $("debate-timer").textContent = "0:00";
    $("debate-next").textContent = "수고하셨습니다";
    return;
  }
  debate.idx++;
  debate.endAt = Date.now() + debate.stages[debate.idx].sec * 1000;
  debate.paused = false;
  $("debate-pause-btn").textContent = "⏸ 일시정지";
  renderDebate();
}
function resetDebate() {
  stopDebate();
  debate = null;
  $("debate-run").classList.add("hidden");
  $("debate-setup").classList.remove("hidden");
}

// ---------- 초성 퀴즈 ----------
const CHOSUNG = ["ㄱ","ㄲ","ㄴ","ㄷ","ㄸ","ㄹ","ㅁ","ㅂ","ㅃ","ㅅ","ㅆ","ㅇ","ㅈ","ㅉ","ㅊ","ㅋ","ㅌ","ㅍ","ㅎ"];
function toChosung(word) {
  return [...word].map((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 0xac00 && c <= 0xd7a3 ? CHOSUNG[Math.floor((c - 0xac00) / 588)] : ch;
  }).join("");
}
function parseWordList(id) {
  return [...new Set($(id).value.split(/[,\n]/).map((w) => w.trim()).filter(Boolean))];
}
let chosungPool = [], chosungSource = "", chosungCurrent = null;

// 퀴즈 목록 파싱: "문제 = 정답" 한 쌍 또는 단어만(→ 초성 문제로 자동 변환)
function parseQuizList() {
  const items = [];
  for (const line of $("chosung-words").value.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const sep = t.indexOf("=") !== -1 ? "=" : (t.indexOf("＝") !== -1 ? "＝" : null);
    if (sep) {
      const i = t.indexOf(sep);
      const q = t.slice(0, i).trim();
      const a = t.slice(i + 1).trim();
      if (q && a) items.push({ q, a, chosung: false });
    } else {
      // 쉼표로 여러 단어를 한 줄에 쓴 경우도 허용
      for (const w of t.split(",").map((x) => x.trim()).filter(Boolean)) {
        items.push({ q: toChosung(w), a: w, chosung: true });
      }
    }
  }
  return items;
}

function nextChosung() {
  const items = parseQuizList();
  if (!items.length) { toast("문제 목록을 먼저 입력해 주세요"); return; }
  const source = items.map((x) => x.q + "=" + x.a).join("|");
  if (source !== chosungSource || !chosungPool.length) {
    if (source === chosungSource) toast("한 바퀴 다 냈어요! 처음부터 다시 섞습니다 🔄");
    chosungSource = source;
    chosungPool = [...items];
    for (let i = chosungPool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [chosungPool[i], chosungPool[j]] = [chosungPool[j], chosungPool[i]];
    }
  }
  chosungCurrent = chosungPool.pop();
  const qClass = chosungCurrent.chosung ? "quiz-word" : "quiz-question";
  $("chosung-display").innerHTML = `<div class="${qClass}">${escapeHtml(chosungCurrent.q)}</div>`;
  $("chosung-remain").textContent = `남은 문제 ${chosungPool.length}개`;
}
function revealChosung() {
  if (!chosungCurrent) { toast("먼저 '문제 내기'를 눌러 주세요"); return; }
  const qClass = chosungCurrent.chosung ? "quiz-word chosung-dim" : "quiz-question chosung-dim";
  $("chosung-display").innerHTML =
    `<div class="${qClass}">${escapeHtml(chosungCurrent.q)}</div>` +
    `<div class="quiz-answer">${escapeHtml(chosungCurrent.a)}</div>`;
}

// ---------- 낱말 뽑기 ----------
let wordPool = [], wordSource = "";
function pickWord() {
  const words = parseWordList("word-list");
  if (!words.length) { toast("낱말 목록을 먼저 입력해 주세요"); return; }
  const source = words.join("|");
  if (source !== wordSource || !wordPool.length) {
    if (source === wordSource) toast("모두 뽑았어요! 처음부터 다시 섞습니다 🔄");
    wordSource = source;
    wordPool = [...words];
    for (let i = wordPool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [wordPool[i], wordPool[j]] = [wordPool[j], wordPool[i]];
    }
  }
  const w = wordPool.pop();
  $("word-display").innerHTML = `<div class="quiz-word">${escapeHtml(w)}</div>`;
  $("word-remain").textContent = `남은 낱말 ${wordPool.length}개`;
}

// ---------- 글자 수·원고지 ----------
// 나이스(NEIS) 바이트 계산: 한글·한자 등 1자 3byte, 영문·숫자·기호·공백 1byte, 줄바꿈 2byte
function neisBytes(text) {
  let bytes = 0;
  for (const ch of String(text)) {
    if (ch === "\r") continue;              // \r\n은 줄바꿈 한 번으로 센다
    if (ch === "\n") { bytes += 2; continue; }
    bytes += ch.charCodeAt(0) > 127 ? 3 : 1;
  }
  return bytes;
}
// 선택한 기준 바이트 (0이면 제한 없음)
function countLimit() {
  const sel = $("count-limit")?.value ?? "1500";
  if (sel === "custom") return Math.max(0, Number($("count-limit-custom")?.value) || 0);
  return Math.max(0, Number(sel) || 0);
}
function renderCharCount() {
  const custom = $("count-limit-custom");
  if (custom) custom.classList.toggle("hidden", $("count-limit")?.value !== "custom");

  const text = $("count-text").value;
  const box = $("count-result");
  if (!text) { box.innerHTML = ""; return; }

  const withSpace = [...text.replace(/\r?\n/g, "")].length;
  const noSpace = [...text.replace(/\s/g, "")].length;
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const pages = Math.ceil(withSpace / 200) || 0;
  const bytes = neisBytes(text);
  const limit = countLimit();

  let head;
  if (limit) {
    const left = limit - bytes;
    const pct = Math.min(100, Math.round((bytes / limit) * 100));
    const over = left < 0;
    head = `
      <div class="count-row count-neis${over ? " is-over" : ""}">
        <span>나이스 바이트</span>
        <b>${bytes.toLocaleString()} / ${limit.toLocaleString()} byte</b>
      </div>
      <div class="count-bar"><span style="width:${pct}%" class="${over ? "is-over" : ""}"></span></div>
      <div class="count-row count-left${over ? " is-over" : ""}">
        <span>${over ? "초과" : "남은 분량"}</span>
        <b>${Math.abs(left).toLocaleString()} byte</b>
      </div>`;
  } else {
    head = `<div class="count-row count-neis"><span>나이스 바이트</span><b>${bytes.toLocaleString()} byte</b></div>`;
  }

  box.innerHTML = head + `
    <div class="count-row"><span>공백 포함</span><b>${withSpace.toLocaleString()}자</b></div>
    <div class="count-row"><span>공백 제외</span><b>${noSpace.toLocaleString()}자</b></div>
    <div class="count-row"><span>어절 수</span><b>${words.toLocaleString()}개</b></div>
    <div class="count-row"><span>원고지(200자)</span><b>약 ${pages}매</b></div>`;
}

// 새로운 이벤트 바인딩 추가
function bindEventsNew() {
  // 시간표
  $("edit-timetable-btn")?.addEventListener("click", () => {
    $("tt-periods").value = state.timetable.times.length;
    $("timetable-editor").classList.toggle("hidden");
    renderTimetableEditor();
  });
  $("tt-periods")?.addEventListener("change", () => {
    // 교시 수를 바꾸기 전에 입력 중이던 값을 보존
    collectTimetableInputs();
    renderTimetableEditor();
  });
  $("save-timetable-btn")?.addEventListener("click", () => {
    collectTimetableInputs();
    saveTimetable();
    $("timetable-editor").classList.add("hidden");
    renderTimetable();
    renderProgress();   // 새 학급이 진도표 목록에 반영되도록
    toast("시간표가 저장되었습니다");
  });

  // 시간표 뷰어 새로고침 (iframe + 컴시간 데이터 최신화)
  $("tt-reload")?.addEventListener("click", () => {
    const fr = $("tt-frame");
    const theme = document.documentElement.getAttribute("data-theme") || "light";
    if (fr) fr.src = `${COMCI_BASE}/?theme=${theme}&t=${Date.now()}`;
    loadComci(true);
    toast("시간표를 최신으로 불러왔습니다");
  });

  // 수업진도표 (주간 매트릭스)
  $("prog-prev")?.addEventListener("click", () => shiftProgWeek(-1));
  $("prog-next")?.addEventListener("click", () => shiftProgWeek(1));
  $("prog-thisweek")?.addEventListener("click", thisProgWeek);
  $("progress-export-btn")?.addEventListener("click", exportProgress);
  // 칸 편집 저장 (blur 시)
  $("progress-list")?.addEventListener("focusout", (e) => {
    const ta = e.target.closest(".progress-cell");
    if (!ta) return;
    const needReRender = saveProgressCell(ta.dataset.cls, ta.dataset.date, ta.dataset.pid, ta.value);
    if (needReRender) renderProgress();
  });
  // 입력 중 높이 자동 조절
  $("progress-list")?.addEventListener("input", (e) => {
    const ta = e.target.closest(".progress-cell");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.max(34, ta.scrollHeight) + "px";
  });
  // Ctrl/Cmd+Enter로 저장(포커스 이탈)
  $("progress-list")?.addEventListener("keydown", (e) => {
    if (e.target.closest(".progress-cell") && (e.ctrlKey || e.metaKey) && e.key === "Enter") e.target.blur();
  });
  $("cancel-timetable-btn")?.addEventListener("click", () => {
    loadTimetable();   // 편집 중 변경 되돌리기
    $("timetable-editor").classList.add("hidden");
  });

  // 자리배치
  $("random-seating-btn")?.addEventListener("click", randomSeating);
  $("seating-grade")?.addEventListener("change", (e) => {
    state.seating.currentGrade = e.target.value;
    fillGradeClassSelects("seating-grade", "seating-class");   // 학년에 맞는 반 목록 갱신
    state.seating.currentClass = $("seating-class").value;
    seatPicked = null;
    saveSeating();
    renderSeating();
  });
  $("seating-class")?.addEventListener("change", (e) => {
    state.seating.currentClass = e.target.value;
    seatPicked = null;
    saveSeating();
    renderSeating();
  });
  $("seating-pair")?.addEventListener("change", (e) => {
    state.seating.pair = Number(e.target.value) === 2 ? 2 : 1;
    saveSeating();
    renderSeating();
  });
  $("seating-view")?.addEventListener("change", (e) => {
    state.seating.view = e.target.value === "student" ? "student" : "teacher";
    saveSeating();
    renderSeating();
  });
  $("print-seating-btn")?.addEventListener("click", printSeating);
  $("edit-seating-btn")?.addEventListener("click", () => {
    $("seating-rows").value = state.seating.rows;
    $("seating-cols").value = state.seating.cols;
    document.querySelector(".seating-config")?.classList.toggle("hidden");
  });
  $("create-seating-btn")?.addEventListener("click", () => {
    state.seating.rows = Math.min(Math.max(parseInt($("seating-rows").value) || 5, 1), 10);
    state.seating.cols = Math.min(Math.max(parseInt($("seating-cols").value) || 6, 1), 10);
    // 치수가 바뀌면 currentGrid()가 학급별로 새 격자를 만들므로 현재 학급만 비움
    delete state.seating.grids[seatKey()];
    seatPicked = null;
    saveSeating();
    renderSeating();
    document.querySelector(".seating-config")?.classList.add("hidden");
  });
  // 좌석 클릭 → 자리 바꾸기 (이벤트 위임)
  $("seating-display")?.addEventListener("click", (e) => {
    const seat = e.target.closest(".seating-seat");
    if (seat) onSeatClick(Number(seat.dataset.row), Number(seat.dataset.col));
  });

  // 학생 - 탭 전환
  document.querySelectorAll(".student-tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".student-tab-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".student-tab-content").forEach(c => c.classList.add("hidden"));
      btn.classList.add("active");
      $("student-tab-" + btn.dataset.tab)?.classList.remove("hidden");
    });
  });

  // 학생 - 수동 추가
  $("add-student-btn")?.addEventListener("click", addStudent);
  $("student-name")?.addEventListener("keydown", (e) => { if (e.key === "Enter") addStudent(); });

  // 학생 - 반 필터 칩
  $("student-class-filter")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".class-chip");
    if (!chip) return;
    state.classFilter = chip.dataset.class;
    renderStudents();
  });

  // 학생 - 삭제/메모 (이벤트 위임 — 카드가 동적으로 생성되므로)
  $("students-list")?.addEventListener("click", (e) => {
    const del = e.target.closest(".student-del");
    if (!del) return;
    const st = state.students.find((s) => s.id === del.dataset.id);
    if (st && confirm(`'${st.name}' 학생을 삭제할까요? 메모도 함께 지워집니다.`)) {
      removeStudent(del.dataset.id);
    }
  });
  $("students-list")?.addEventListener("change", (e) => {
    if (e.target.classList.contains("student-note")) {
      updateStudentNotes(e.target.dataset.id, e.target.value);
    }
  });

  // 학생 - NEIS 파일 업로드 (CSV / Excel)
  $("neis-import-btn")?.addEventListener("click", async () => {
    const file = $("neis-file")?.files?.[0];
    if (!file) { toast("파일을 선택해 주세요"); return; }

    const resultDiv = $("import-result");
    const showResult = (result) => {
      if (resultDiv) {
        resultDiv.classList.remove("hidden", "success", "error");
        resultDiv.classList.add(result.success ? "success" : "error");
        resultDiv.textContent = `${result.success ? "✅" : "❌"} ${result.msg}`;
      }
      if (result.success && result.added) {
        renderStudents();
        toast(result.msg);
        setTimeout(() => { $("neis-file").value = ""; resultDiv?.classList.add("hidden"); }, 3000);
      }
    };

    const lower = file.name.toLowerCase();
    const isExcel = lower.endsWith(".xlsx") || lower.endsWith(".xls");

    if (isExcel) {
      try {
        await ensureXLSX();   // CDN 실패 시 2차 소스에서 로드
      } catch (err) {
        showResult({ success: false, msg: err.message });
        return;
      }
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      let result;
      try {
        if (isExcel) {
          const data = new Uint8Array(e.target.result);
          const workbook = XLSX.read(data, { type: "array" });
          const sheet = workbook.Sheets[workbook.SheetNames[0]];
          const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
          result = parseNEISData(rows);
        } else {
          result = parseNEISFile(e.target.result);
        }
      } catch (err) {
        result = { success: false, msg: `파일 읽기 오류: ${err.message}` };
      }
      showResult(result);
    };
    reader.onerror = () => showResult({ success: false, msg: "파일을 읽을 수 없습니다" });

    if (isExcel) reader.readAsArrayBuffer(file);
    else reader.readAsText(file);
  });

  // 설정
  $("save-settings-btn")?.addEventListener("click", saveSettings);
  // 동기화 수동 올리기·받기
  $("sync-push-btn")?.addEventListener("click", syncPushAll);
  $("sync-pull-btn")?.addEventListener("click", syncPullAll);
  // 테마 즉시 전환 + 저장
  $("setting-theme")?.addEventListener("change", (e) => {
    const t = e.target.value === "dark" ? "dark" : "light";
    localStorage.setItem(THEME_KEY, t);
    applyTheme(t);
  });
  // 연도별 취합
  $("agg-year")?.addEventListener("change", (e) => renderAggSummary(e.target.value));
  $("agg-export-btn")?.addEventListener("click", exportYearAggregate);
  $("export-data-btn")?.addEventListener("click", exportData);
  $("import-data-btn")?.addEventListener("click", importData);
  $("import-file")?.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (evt) => {
      e.target.value = "";   // 같은 파일을 다시 고를 수 있게
      let data;
      try { data = JSON.parse(evt.target.result); }
      catch { toast("파일 형식이 올바르지 않습니다"); return; }
      try { await restoreBackup(data); }
      catch (err) { console.error("복원 실패", err); toast("복원하는 중에 문제가 생겼습니다"); }
    };
    reader.readAsText(file);
  });
  $("clear-local-btn")?.addEventListener("click", () => {
    if (confirm("로컬 데이터를 모두 삭제하시겠습니까?")) {
      localStorage.clear();
      location.reload();
    }
  });

  // 도구 - 타이머
  $("timer-start-btn")?.addEventListener("click", startTimer);
  $("timer-stop-btn")?.addEventListener("click", stopTimer);
  $("timer-reset-btn")?.addEventListener("click", resetTimer);
  $("timer-alarm-stop")?.addEventListener("click", () => stopAlarm());

  // 도구 - 스톱워치
  $("stopwatch-start-btn")?.addEventListener("click", startStopwatch);
  $("stopwatch-stop-btn")?.addEventListener("click", stopStopwatch);
  $("stopwatch-reset-btn")?.addEventListener("click", resetStopwatch);

  // 도구 - 투표 (선택지 클릭 = 1표, 이벤트 위임)
  $("vote-create-btn")?.addEventListener("click", createVote);
  $("vote-option")?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) createVote(); });
  $("vote-display")?.addEventListener("click", (e) => {
    if (e.target.closest("[data-vote-reset]")) {
      if (voteState) { voteState.counts = voteState.options.map(() => 0); renderVote(); }
      return;
    }
    const opt = e.target.closest("[data-vote]");
    if (opt) castVote(Number(opt.dataset.vote));
  });

  // 도구 - 번호뽑기
  $("numberpick-btn")?.addEventListener("click", pickNumber);

  // 도구 - 돌림판
  $("wheel-spin")?.addEventListener("click", spinWheel);
  $("wheel-items")?.addEventListener("input", drawWheel);
  $("wheel-grade")?.addEventListener("change", () => { fillGradeClassSelects("wheel-grade", "wheel-class"); $("wheel-items").value = ""; drawWheel(); });
  $("wheel-class")?.addEventListener("change", () => { $("wheel-items").value = ""; drawWheel(); });
  // 도구 - 소음 측정기
  $("noise-toggle")?.addEventListener("click", toggleNoise);
  // 도구 - 음성 녹음·변조
  $("rec-toggle")?.addEventListener("click", toggleRecord);
  $("rec-play")?.addEventListener("click", playRecording);
  $("rec-save")?.addEventListener("click", saveRecording);
  $("rec-effect")?.addEventListener("change", () => { if (recBuffer) playRecording(); });
  // 도구 - 실시간 음성변조
  $("live-toggle")?.addEventListener("click", toggleLiveVoice);
  $("live-effect")?.addEventListener("change", () => { if (liveRunning()) rebuildLiveChain(); });
  $("live-volume")?.addEventListener("input", (e) => { if (liveOut) liveOut.gain.value = (parseInt(e.target.value) || 0) / 100; });
  $("live-mic")?.addEventListener("change", async () => { if (liveRunning()) { stopLiveVoice(); await startLiveVoice(); } });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => { if (liveRunning()) fillMicList(); });
  // 도구 - 신호등
  $("signal-lights")?.addEventListener("click", (e) => { const b = e.target.closest(".signal-light"); if (b) setSignal(b.dataset.signal); });
  // 도구 - 화이트보드
  initWhiteboard();
  $("wb-eraser")?.addEventListener("click", () => {
    wbErase = !wbErase;
    $("wb-eraser").classList.toggle("btn-primary", wbErase);
    $("wb-eraser").textContent = wbErase ? "그리기" : "지우개";
  });
  $("wb-clear")?.addEventListener("click", clearWhiteboard);
  $("wb-save")?.addEventListener("click", saveWhiteboard);
  // 시계 (매초 갱신)
  tickClock();
  setInterval(tickClock, 1000);

  // 도구 - 토론 타이머
  $("debate-start-btn")?.addEventListener("click", startDebate);
  $("debate-pause-btn")?.addEventListener("click", pauseDebate);
  $("debate-skip-btn")?.addEventListener("click", skipDebateStage);
  $("debate-reset-btn")?.addEventListener("click", resetDebate);

  // 도구 - 초성 퀴즈 / 낱말 뽑기 / 글자 수
  $("chosung-next-btn")?.addEventListener("click", nextChosung);
  $("chosung-reveal-btn")?.addEventListener("click", revealChosung);
  $("word-pick-btn")?.addEventListener("click", pickWord);
  $("count-text")?.addEventListener("input", renderCharCount);
  $("count-limit")?.addEventListener("change", renderCharCount);
  $("count-limit-custom")?.addEventListener("input", renderCharCount);

  // 출결 관리
  $("att-grade")?.addEventListener("change", () => {
    fillGradeClassSelects("att-grade", "att-class");
    renderAttendance();
  });
  $("att-class")?.addEventListener("change", renderAttendance);
  $("att-date")?.addEventListener("change", (e) => {
    if (e.target.value) { attDate = e.target.value; renderAttendance(); }
  });
  $("att-prev")?.addEventListener("click", () => shiftAttDate(-1));
  $("att-next")?.addEventListener("click", () => shiftAttDate(1));
  $("att-today")?.addEventListener("click", () => { attDate = todayStr(); renderAttendance(); });
  // 상태 버튼 (이벤트 위임): 출석 / 유형(질병·인정·미인정) / 결과(지각·조퇴·결석)
  $("att-list")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".att-btn");
    if (!btn) return;
    const sid = btn.closest(".att-row")?.dataset.sid;
    if (!sid) return;
    const cur = { s: "출석", t: "", ...(attRecords()[sid] || {}) };

    if (btn.dataset.attOk) {
      setAttRecord(sid, { s: "출석", t: "" });               // 출석 = 유형·결과 모두 해제
    } else if (btn.dataset.attType) {
      const tp = btn.dataset.attType;
      setAttRecord(sid, { t: cur.t === tp ? "" : tp });      // 같은 유형 다시 누르면 해제
    } else if (btn.dataset.attRes) {
      const st = btn.dataset.attRes;
      setAttRecord(sid, { s: cur.s === st ? "출석" : st });  // 같은 결과 다시 누르면 출석으로
    }
    renderAttendance();
  });
  // 비고 입력 (렌더링하지 않고 저장만 — 입력 포커스 유지)
  $("att-list")?.addEventListener("change", (e) => {
    if (!e.target.classList.contains("att-note")) return;
    const sid = e.target.closest(".att-row")?.dataset.sid;
    if (sid) setAttRecord(sid, { n: e.target.value });
  });
  $("att-allpresent")?.addEventListener("click", () => {
    const key = attKey();
    if (!attendance[attDate]?.[key]) { toast("이미 전원 출석 상태입니다"); return; }
    if (!confirm("이 날짜의 기록(지각·조퇴·결석·비고)을 모두 지우고 전원 출석으로 되돌릴까요?")) return;
    delete attendance[attDate][key];
    if (!Object.keys(attendance[attDate]).length) delete attendance[attDate];
    saveAttendance();
    renderAttendance();
  });
  $("att-export-btn")?.addEventListener("click", exportAttendanceMonth);
  $("att-share-btn")?.addEventListener("click", toggleAttShare);

  // 학생관찰 기록
  $("obs-grade")?.addEventListener("change", () => {
    fillGradeClassSelects("obs-grade", "obs-class");
    renderObservations();
  });
  $("obs-class")?.addEventListener("change", renderObservations);
  $("obs-student")?.addEventListener("change", renderObservations);
  $("obs-add-btn")?.addEventListener("click", addObservation);
  $("obs-export-btn")?.addEventListener("click", exportObservations);
  $("obs-text")?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") addObservation();
  });
  // 기록 삭제/수정 (이벤트 위임)
  $("obs-list")?.addEventListener("click", (e) => {
    const del = e.target.closest(".obs-del");
    if (!del) return;
    const sid = $("obs-student")?.value;
    if (sid && confirm("이 관찰 기록을 삭제할까요?")) removeObservation(sid, del.dataset.oid);
  });
  $("obs-list")?.addEventListener("change", (e) => {
    if (!e.target.classList.contains("obs-item-text")) return;
    const sid = $("obs-student")?.value;
    if (sid) updateObservation(sid, e.target.dataset.oid, e.target.value);
  });

  // 도구 - 발표자 뽑기 (학년 바꾸면 학급 목록도 갱신, 학급 바꾸면 기록 갱신)
  $("picker-btn")?.addEventListener("click", pickPresenter);
  $("picker-grade")?.addEventListener("change", () => {
    fillGradeClassSelects("picker-grade", "picker-class");
    renderPickerHistory();
  });
  $("picker-class")?.addEventListener("change", renderPickerHistory);
  $("picker-history")?.addEventListener("click", (e) => {
    if (e.target.closest("#picklog-export-btn")) exportPickLog();
    if (e.target.closest("#picklog-clear-btn")) clearPickLog();
  });

  // 도구 - 모둠 편성 (학년/학급 변경 시 명렬표 갱신, 모둠장 클릭 선택)
  $("group-grade")?.addEventListener("change", () => {
    fillGradeClassSelects("group-grade", "group-class");
    renderGroupRoster();
  });
  $("group-class")?.addEventListener("change", renderGroupRoster);
  $("group-roster")?.addEventListener("click", (e) => {
    const chip = e.target.closest(".roster-chip");
    if (!chip) return;
    const id = chip.dataset.sid;
    if (groupLeaderIds.has(id)) groupLeaderIds.delete(id);
    else groupLeaderIds.add(id);
    renderGroupRoster();
  });
  $("group-make-btn")?.addEventListener("click", makeGroups);
  $("group-save-btn")?.addEventListener("click", saveCurrentGroups);
  $("group-load-btn")?.addEventListener("click", loadGroupSet);
  $("group-del-btn")?.addEventListener("click", deleteGroupSet);
}

// 로그인 확인이 늦게 끝나 '도구'로 시작했다면, 확인된 뒤 설정한 첫 화면으로 옮긴다
let startedLocked = false;
function homeView() {
  const v = state.settings?.home || "home";
  return $("view-" + v) ? v : "home";
}

async function start() {
  initTheme();
  bindEvents();
  bindEventsNew();
  state.selected = todayStr();
  updateAccountUI();

  // 각 기능 데이터 로드
  loadTimetable();
  loadSeating();
  loadStudents();
  loadSettings();
  loadPickLog();
  loadGroupSets();
  loadAttendance();
  loadAttShare();
  loadObservations();
  loadProgress();
  loadComci();   // 컴시간 시간표 데이터 백그라운드 로드 (대시보드 오늘 수업·진도표 학급)

  // 현재 교시 하이라이트를 1분마다 갱신
  setInterval(() => {
    if (state.activeView === "home") renderTodayTimetable();
  }, 60000);

  if (isConfigured) {
    try {
      await initFirebase();
    } catch (e) {
      console.error("Firebase 초기화 실패:", e);
      toast("Firebase 설정을 확인하세요. 로컬 모드로 전환합니다.");
      state.synced = false;
      subscribeMemos();
      subscribeTodos();
      refreshEvents();
    }
  } else {
    // 로컬 모드
    subscribeMemos();
    subscribeTodos();
    refreshEvents();
  }
  renderDayDetail();
  renderSeating();
  renderStudents();
  try { guestUnlocked = sessionStorage.getItem(SESSION_UNLOCK_KEY) === "1"; } catch {}
  loadGuestRoster();
  startedLocked = appLocked();   // 비로그인은 도구만
  setView(startedLocked ? "tools" : homeView());
  applyAuthGate();
}

start();
