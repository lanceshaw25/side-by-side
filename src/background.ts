// Relays reading positions between paired tabs: the same talk open in two
// languages. Pairs are worked out fresh from the open tabs on every message,
// so nothing is lost when Chrome shuts this worker down between uses.
import type { PingMessage, PositionMessage, WhereMessage } from "./messages";

// The regular site and the beta preview of upcoming site changes. Must match
// the content_scripts matches in manifest.json.
const STUDY_PAGES = [
  "https://www.churchofjesuschrist.org/study/*",
  "https://beta.churchofjesuschrist.org/study/*",
];

// The talk a URL shows, and in which language. A URL without ?lang= is English.
// The host is ignored, so a beta tab and a www tab of the same page still
// pair (their paragraph IDs match).
function describe(url: string): { path: string; lang: string } {
  const parsed = new URL(url);
  return {
    path: parsed.pathname,
    lang: parsed.searchParams.get("lang") ?? "eng",
  };
}

// Other tabs showing the same talk in a different language.
async function findPartners(from: chrome.tabs.Tab): Promise<chrome.tabs.Tab[]> {
  if (!from.url) return [];
  const me = describe(from.url);
  const tabs = await chrome.tabs.query({ url: STUDY_PAGES });
  return tabs.filter((tab) => {
    if (tab.id === from.id || !tab.url) return false;
    const other = describe(tab.url);
    return other.path === me.path && other.lang !== me.lang;
  });
}

async function relay(message: PositionMessage, from: chrome.tabs.Tab): Promise<void> {
  for (const partner of await findPartners(from)) {
    if (partner.id === undefined) continue;
    try {
      await chrome.tabs.sendMessage(partner.id, message);
    } catch {
      // The partner tab has no content script right now (still loading,
      // or opened before the extension was reloaded). Skip it.
    }
  }
}

// Ask the partner tab where the reader is, for a tab that just loaded.
async function askPartners(from: chrome.tabs.Tab): Promise<PositionMessage | null> {
  const where: WhereMessage = { type: "where" };
  for (const partner of await findPartners(from)) {
    if (partner.id === undefined) continue;
    try {
      const answer: PositionMessage | null = await chrome.tabs.sendMessage(partner.id, where);
      if (answer) return answer;
    } catch {
      // No content script there right now. Try the next partner.
    }
  }
  return null;
}

chrome.runtime.onMessage.addListener((message: PositionMessage | WhereMessage, sender, sendResponse) => {
  if (!sender.tab) return;
  if (message.type === "position") {
    void relay(message, sender.tab);
  } else if (message.type === "where") {
    void askPartners(sender.tab).then(sendResponse);
    return true; // tells Chrome the answer will come later (sendResponse)
  }
});

// ---------- Opening the other language side by side ----------
// Clicking (or tapping) the toolbar icon on a study page opens the same page
// in the other language, in a Split View with the current tab.

// The two languages you read in. A page in one opens the other. A page in
// any other language opens the first one. (A settings popup can make this
// configurable later.)
const LANGUAGES = ["por", "eng"] as const;

function isStudyPage(url: string): boolean {
  const { hostname, pathname } = new URL(url);
  return (
    (hostname === "www.churchofjesuschrist.org" || hostname === "beta.churchofjesuschrist.org") &&
    pathname.startsWith("/study/")
  );
}

// The same URL with ?lang= swapped, keeping everything else (like a verse
// range, ?id=p12-p17, or a #p12 jump).
function inOtherLanguage(url: string): string {
  const parsed = new URL(url);
  const current = parsed.searchParams.get("lang") ?? "eng";
  const other = LANGUAGES.find((lang) => lang !== current) ?? LANGUAGES[0];
  parsed.searchParams.set("lang", other);
  return parsed.toString();
}

// Whether the tab's content script is connected to this copy of the
// extension. After the extension is reloaded, tabs that were already open
// keep running the old script, which can't send or receive anymore.
async function hasLiveContentScript(tabId: number): Promise<boolean> {
  const ping: PingMessage = { type: "ping" };
  try {
    return (await chrome.tabs.sendMessage(tabId, ping)) === true;
  } catch {
    return false; // nothing answered
  }
}

const RELOAD_WAIT_MS = 15000; // stop waiting on a tab that never finishes

// Reload a tab and resolve once it has finished loading (or after
// RELOAD_WAIT_MS, so a stuck page can't block the button forever).
function reloadAndWait(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id: number, info: { status?: string }): void => {
      if (id === tabId && info.status === "complete") done();
    };
    const timer = setTimeout(done, RELOAD_WAIT_MS);
    // Listen before reloading, so a fast reload can't finish unnoticed.
    chrome.tabs.onUpdated.addListener(onUpdated);
    void chrome.tabs.reload(tabId);
  });
}

async function openSideBySide(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !tab.url || !isStudyPage(tab.url)) return;

  // Reload a tab with a stale script so it can sync with the new one, and
  // wait for it to finish, so it can tell the new tab where the reader is.
  if (!(await hasLiveContentScript(tab.id))) await reloadAndWait(tab.id);

  // Already open in another language? Just switch to it instead of opening
  // another copy.
  const [partner] = await findPartners(tab);
  if (partner?.id !== undefined) {
    await chrome.tabs.update(partner.id, { active: true });
    return;
  }

  const url = inOtherLanguage(tab.url);
  try {
    // Chrome 155+: open the new tab in a Split View with this one.
    await chrome.tabs.create({ url, splitWithTabId: tab.id });
  } catch {
    // Older Chrome doesn't know splitWithTabId, and Chrome refuses it if this
    // tab is already in a Split View. Open the tab right next to this one
    // instead; you can put the two side by side yourself.
    await chrome.tabs.create({ url, index: tab.index + 1 });
  }
}

chrome.action.onClicked.addListener((tab) => {
  void openSideBySide(tab);
});
