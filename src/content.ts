// Runs on every churchofjesuschrist.org/study page. Marks the paragraph
// crossing the reading line, tracks how far through it the reader is, and
// reports that to the background worker for the paired tab.
import type { PingMessage, PositionMessage, WhereMessage } from "./messages";

// ---------- Settings ----------
const READING_LINE_PERCENT = 30; // % down the screen; must match content.css
// Title, headings, and paragraphs (data-aid), plus illustrations in manuals
// like Book of Mormon Stories (<img id="img1">, which have no data-aid).
// Anything inside an <aside> is skipped: that's the site's side panel, which
// can show a whole linked talk. Older talks reuse IDs like p1, p2, so its
// paragraphs would otherwise be mistaken for the page's own.
const ANCHORS = "[data-aid][id]:not(article):not(aside *), img[id^='img']:not(aside *)";
const MARK_CLASS = "sbs-current"; // styled in content.css
const DEBUG = false; // show the magenta line and log positions
const PARAGRAPH_NUMBERS = true; // number talk paragraphs like the app (content.css)

// The CSS only numbers paragraphs while this class is on <html>, so a future
// settings popup can switch numbers on and off by toggling it.
document.documentElement.classList.toggle("sbs-numbers", PARAGRAPH_NUMBERS);

// Paragraphs inside numbered lists are indented, and the purple bar and
// paragraph number would move in with them. Measure how much further right
// each one starts than a normal paragraph, and hand that to the CSS as
// --sbs-indent to pull both back out to the margin.
function measureListIndents(): void {
  for (const body of document.querySelectorAll(".body-block")) {
    const normal = body.querySelector("p[data-aid]:not(li p)");
    if (!normal) continue;
    const normalLeft = normal.getBoundingClientRect().left;
    for (const p of body.querySelectorAll<HTMLElement>("li p[data-aid]")) {
      const indent = Math.round(p.getBoundingClientRect().left - normalLeft);
      p.style.setProperty("--sbs-indent", `${indent}px`);
    }
  }
}
// The indent can change when the window (or a Split View pane) is resized.
window.addEventListener("resize", measureListIndents);

// ---------- Tracking the current paragraph ----------
let current: Element | null = null;

function setCurrent(el: Element): void {
  if (el === current) return;
  current?.classList.remove(MARK_CLASS);
  el.classList.add(MARK_CLASS);
  current = el;
}

// Watches a 1%-tall strip at the reading line.
const readingLineObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) setCurrent(entry.target);
    }
  },
  { rootMargin: `-${READING_LINE_PERCENT}% 0px -${100 - READING_LINE_PERCENT - 1}% 0px` },
);

// Elements we've already handed to the observer, so we never add one twice.
const observed = new WeakSet<Element>();

function observeAnchors(): void {
  for (const el of document.querySelectorAll(ANCHORS)) {
    if (observed.has(el)) continue;
    observed.add(el);
    readingLineObserver.observe(el);
  }
}

// The site can add content after this script runs (and swaps content when
// you navigate between talks without a reload), so re-scan when the page
// changes. Batched to at most one scan per frame.
let scanQueued = false;
new MutationObserver(() => {
  if (scanQueued) return;
  scanQueued = true;
  requestAnimationFrame(() => {
    scanQueued = false;
    observeAnchors();
    measureListIndents();
    tryCatchUp(); // the paragraph we're waiting for may have just arrived
  });
}).observe(document.body, { childList: true, subtree: true });

observeAnchors();
measureListIndents();

// ---------- How far through the current paragraph ----------
function fractionRead(el: Element): number {
  const rect = el.getBoundingClientRect();
  const lineY = window.innerHeight * (READING_LINE_PERCENT / 100);
  const f = (lineY - rect.top) / rect.height;
  return Math.min(Math.max(f, 0), 1);
}

// ---------- Who is leading? ----------
// The tab the reader is actually scrolling leads; the other one follows.
// Scrolling we do from code doesn't fire these input events, so a follower
// never mistakes a synced scroll for the reader and sends it back.
const LEAD_WINDOW_MS = 500; // grace period after the last input or (while leading) scroll
let lastInputTime = -Infinity;
let touching = false; // a finger is on the screen
let pressing = false; // a mouse button or pen is held down

function markInput(): void {
  lastInputTime = performance.now();
}

function listen<K extends keyof DocumentEventMap>(
  type: K,
  handler: (event: DocumentEventMap[K]) => void,
): void {
  document.addEventListener(type, handler, { capture: true, passive: true });
}

listen("wheel", markInput);
listen("keydown", markInput);

// A long drag fires touchstart once and nothing else until the finger lifts,
// so treat the whole time the finger is down as input.
listen("touchstart", () => {
  touching = true;
  markInput();
});
for (const type of ["touchend", "touchcancel"] as const) {
  listen(type, (event) => {
    touching = event.touches.length > 0; // other fingers may still be down
    markInput();
  });
}

// Same idea for mouse and pen. Touch is skipped here because Chrome sends
// pointercancel as soon as a touch starts scrolling, while the finger is
// still down. The touch events above handle it instead.
listen("pointerdown", (event) => {
  if (event.pointerType === "touch") return;
  pressing = true;
  markInput();
});
for (const type of ["pointerup", "pointercancel"] as const) {
  listen(type, (event) => {
    if (event.pointerType === "touch") return;
    pressing = false;
    markInput();
  });
}

// If the window loses focus mid-drag, the "end" event may never arrive.
window.addEventListener("blur", () => {
  touching = false;
  pressing = false;
});

function readerIsScrollingHere(): boolean {
  return touching || pressing || performance.now() - lastInputTime < LEAD_WINDOW_MS;
}

// ---------- Sending our position to the paired tab ----------
// Where the reader is in this tab, or null before any paragraph has
// reached the reading line.
function currentPosition(): PositionMessage | null {
  if (!current) return null;
  return {
    type: "position",
    id: current.id,
    fraction: Math.round(fractionRead(current) * 100) / 100,
  };
}

let lastSent = "";

async function reportPosition(): Promise<void> {
  if (!readerIsScrollingHere()) return;
  const message = currentPosition();
  if (!message) return;

  // Only send when something changed (scrolling past a margin, for example,
  // would otherwise repeat the same position many times).
  const key = `${message.id} ${message.fraction}`;
  if (key === lastSent) return;
  lastSent = key;

  if (DEBUG) console.log("sent", key);
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // The extension was reloaded, so this old copy of the script can't reach
    // it anymore. Reloading the tab fixes it.
  }
}

let ticking = false;
document.addEventListener(
  "scroll",
  () => {
    // A flick keeps coasting long after the finger lifts. While we're
    // leading, every scroll extends the lead, so we lead until the page
    // stops moving. A follower isn't leading, so its synced scrolls never
    // extend anything.
    if (readerIsScrollingHere()) markInput();

    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      void reportPosition();
    });
  },
  { capture: true, passive: true },
);

// ---------- Following the paired tab ----------
// The element that actually scrolls: either an inner box the site set up
// with overflow, or the page itself.
function scrollContainerOf(el: Element): Element {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

// Scroll so that `fraction` of the way through paragraph `id` sits on our
// reading line, the same spot the reader is at in the other tab.
// Returns false if this page has no such paragraph (yet).
function alignTo(id: string, fraction: number): boolean {
  // Not getElementById: a side panel may hold a second element with this ID.
  const el = [...document.querySelectorAll(`[id="${CSS.escape(id)}"]`)].find((e) => e.matches(ANCHORS));
  if (!el) return false; // no counterpart in this language, or not loaded yet
  const rect = el.getBoundingClientRect();
  const lineY = window.innerHeight * (READING_LINE_PERCENT / 100);
  const pointY = rect.top + fraction * rect.height; // that spot, on screen right now
  scrollContainerOf(el).scrollBy({ top: pointY - lineY, behavior: "instant" });
  return true;
}

chrome.runtime.onMessage.addListener((message: PositionMessage | PingMessage | WhereMessage, _sender, sendResponse) => {
  if (message.type === "ping") {
    sendResponse(true); // "yes, I'm here"
    return;
  }
  if (message.type === "where") {
    sendResponse(currentPosition()); // the partner tab just loaded and wants to catch up
    return;
  }
  if (message.type !== "position") return;
  if (readerIsScrollingHere()) return; // the reader is in control of this tab
  if (DEBUG) console.log("received", message.id, message.fraction);
  alignTo(message.id, message.fraction);
});

// ---------- Catching up when this tab opens ----------
// A tab that just loaded (opened by the toolbar button, or reloaded) asks
// its partner where the reader is and jumps there, instead of sitting at the
// top of the page until the next scroll.
const CATCH_UP_GIVE_UP_MS = 5000; // after the partner answers; don't jump around later
let catchUpDeadline = 0;
let catchUp: PositionMessage | null = null; // where to go, until we've got there

// Try to jump to the partner's position. If that paragraph hasn't loaded yet,
// keep it and try again when the page changes (from the MutationObserver).
function tryCatchUp(): void {
  if (!catchUp) return;
  // Give up once the reader starts scrolling here, or it's taking too long.
  // (Counted from the answer, not from page load: on a slow machine the page
  // can take most of 5 seconds before this script even runs.)
  if (readerIsScrollingHere() || performance.now() > catchUpDeadline) {
    catchUp = null;
    return;
  }
  if (alignTo(catchUp.id, catchUp.fraction)) catchUp = null;
}

async function askPartnerWhereTheReaderIs(): Promise<void> {
  const where: WhereMessage = { type: "where" };
  try {
    const answer: PositionMessage | null = await chrome.runtime.sendMessage(where);
    if (DEBUG) console.log("catch up to", answer);
    if (!answer) return; // no partner, or it isn't on a paragraph yet
    catchUp = answer;
    catchUpDeadline = performance.now() + CATCH_UP_GIVE_UP_MS;
    tryCatchUp();
  } catch {
    // The extension was reloaded; reloading the tab fixes it.
  }
}

void askPartnerWhereTheReaderIs();

// ---------- Debug ----------
if (DEBUG) {
  const debugLine = document.createElement("div");
  debugLine.id = "sbs-debug-line";
  document.body.append(debugLine);
}
