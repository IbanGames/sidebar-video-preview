// Runs in the scratch Zen's chrome context through Marionette (see harness.py).
// Returns a JSON report of every step. Polling here is test-only.
const [origin] = arguments;
// Test pages load under an allowed site (the harness resolves the name to 127.0.0.1).
const base = origin.replace("127.0.0.1", "www.youtube.com");
const started = Date.now();
const out = { steps: [] };
const gBrowser = window.gBrowser;
const { PictureInPicture } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/pictureinpicture/PictureInPicture.sys.mjs"
);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = fn();
      if (v) {
        return { ok: true, ms: Date.now() - t0 };
      }
    } catch (e) {}
    await sleep(100);
  }
  return { ok: false, ms: timeout };
}
const step = (name, data) => out.steps.push({ name, ...data });
const shared = () => PictureInPicture[Symbol.for("sidebar-video-preview/v1")];
const cardEls = () => [...document.querySelectorAll("#zen-media-controls-toolbar > .zen-media-card")];
const card = tab => cardEls().map(el => shared()?.cards.get(el)).find(c => c?.browser === tab.linkedBrowser);
const players = () => document.querySelectorAll('browser[messagemanagergroup="pip-player"]').length;
const active = tab => !!card(tab)?.element.hasAttribute("svp-active");
const player = tab => card(tab)?.element.querySelector(".svp-video-container > browser");
const describe = tab => {
  const c = card(tab);
  if (!c) {
    return { card: false };
  }
  const p = player(tab);
  const wg = tab.linkedBrowser.browsingContext.currentWindowGlobal;
  return {
    card: true,
    hidden: c.element.hidden,
    attrs: c.element.getAttributeNames().join(" "),
    container: !!c.element.querySelector(".svp-video-container"),
    containerIsFirstInMainVbox: c.element.querySelector(".zen-media-main-vbox")?.firstElementChild?.classList.contains("svp-video-container"),
    player: !!p,
    playerRemoteType: p?.remoteType,
    sourceRemoteType: wg?.domProcess?.remoteType,
    sameGroup: p ? p.browsingContext.group.id === tab.linkedBrowser.browsingContext.group.id : null,
    samePid: p ? p.browsingContext.currentWindowGlobal?.osPid === wg?.osPid : null,
    pipMode: c.controller?.isBeingUsedInPIPModeOrFullscreen,
    owned: shared()?.owned.has(tab.linkedBrowser),
    playerSize: p ? `${p.clientWidth}x${p.clientHeight}` : null,
  };
};
async function snap(browser, file) {
  const w = browser.clientWidth;
  const h = browser.clientHeight;
  const bmp = await browser.drawSnapshot(0, 0, w, h, 1, "rgb(255,0,255)");
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bmp, 0, 0);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let hash = 0;
  let magenta = 0;
  let black = 0;
  for (let i = 0; i < data.length; i += 4) {
    hash = (hash * 31 + data[i] + data[i + 1] * 7 + data[i + 2] * 13) >>> 0;
    if (data[i] == 255 && data[i + 1] == 0 && data[i + 2] == 255) {
      magenta++;
    }
    if (data[i] < 10 && data[i + 1] < 10 && data[i + 2] < 10) {
      black++;
    }
  }
  if (file) {
    const blob = await new Promise(r => canvas.toBlob(r));
    await IOUtils.write(file, new Uint8Array(await blob.arrayBuffer()));
  }
  const px = data.length / 4;
  return { w, h, hash, magenta: +(magenta / px).toFixed(3), black: +(black / px).toFixed(3) };
}
async function snapChrome(el, file) {
  const r = el.getBoundingClientRect();
  const bmp = await window.browsingContext.currentWindowGlobal.drawSnapshot(
    new DOMRect(r.x, r.y, Math.max(1, r.width), Math.max(1, r.height)), 1, "white"
  );
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  canvas.getContext("2d").drawImage(bmp, 0, 0);
  const blob = await new Promise(res => canvas.toBlob(res));
  await IOUtils.write(file, new Uint8Array(await blob.arrayBuffer()));
  return { rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}` };
}
async function guard(name, fn) {
  try {
    await fn();
  } catch (e) {
    step(name, { exception: String(e), stack: e?.stack?.split("\n").slice(0, 4).join(" | ") });
  }
}

// Layout helpers (the real CSS, chrome.css, is installed by install.py).
const $ = id => document.getElementById(id);
const SHOTS = "/tmp/svp-shots";
const mode = () => (getComputedStyle($("zen-media-controls-toolbar")).getPropertyValue("--zia-media-card-height").trim() ? "zia" : "nozia");
const R = el => {
  const b = el.getBoundingClientRect();
  return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1), bottom: +b.bottom.toFixed(1) };
};
const sidebarShot = name => snapChrome($("navigator-toolbox"), `${SHOTS}/${mode()}-${name}.png`);
const checks = (out.checks = {});
const check = (name, ok, detail) => {
  checks[name] = ok ? "ok" : `FAIL ${JSON.stringify(detail)}`;
};
// Native (widget-level) mouse events, in CSS px of the window.
function nativeMouse(x, y, msg) {
  const wu = window.windowUtils;
  const sx = (window.mozInnerScreenX + x) * window.devicePixelRatio;
  const sy = (window.mozInnerScreenY + y) * window.devicePixelRatio;
  return Promise.race([
    new Promise(res => wu.sendNativeMouseEvent(sx, sy, msg, 0, 0, document.documentElement, { observe: res })),
    sleep(1500),
  ]);
}
const hoverAt = (x, y) => nativeMouse(x, y, window.windowUtils.NATIVE_MOUSE_MESSAGE_MOVE);
// What the card looks like right now, and whether it makes sense.
function measure(el) {
  const bar = $("zen-media-controls-toolbar");
  const cont = el.querySelector(".svp-video-container");
  const c = R(el);
  const v = R(cont);
  const parts = [".zen-media-title", ".zen-media-artist", ".zen-media-playpause-button", ".zen-media-progress-hbox", ".zen-media-mute-button", ".zen-media-pip-button"]
    .map(sel => [sel, el.querySelector(sel)])
    .filter(([, e]) => e && e.getBoundingClientRect().height > 1 && getComputedStyle(e).opacity !== "0")
    .map(([sel, e]) => [sel, R(e)]);
  const below = Math.min(...parts.map(([, r]) => r.y));
  const style = getComputedStyle(cont);
  return {
    card: c, video: v, player: R(cont.querySelector("browser")), bar: R(bar), barMargin: getComputedStyle(bar).marginTop,
    ratio: +(v.w / v.h).toFixed(3), sameWidth: Math.abs(v.w - c.w) < 1, insideTop: v.y >= c.y - 0.5,
    firstControlTop: below, noOverlap: below >= v.bottom - 0.5, radius: style.borderTopLeftRadius,
    cardRadius: getComputedStyle(el).borderTopLeftRadius, cursor: style.cursor,
  };
}
const frame = () => new Promise(r => setTimeout(r, 8));

let tabA, tabB, tabC;
window.resizeTo(1400, 900);
await sleep(500);
step("layout", {
  win: `${window.outerWidth}x${window.outerHeight}`,
  toolbox: Math.round(document.getElementById("navigator-toolbox")?.getBoundingClientRect().width),
  mediaBar: Math.round(document.getElementById("zen-media-controls-toolbar")?.getBoundingClientRect().width),
  expanded: Services.prefs.getBoolPref("zen.view.sidebar-expanded", null),
  compact: Services.prefs.getBoolPref("zen.view.compact.should-enable-at-startup", null),
  singleToolbar: Services.prefs.getBoolPref("zen.view.use-single-toolbar", null),
});
await guard("load", async () => {
  const r = await until(() => shared()?.hooked && window.gZenMediaController, 30000);
  step("script loaded (hooks installed)", { ...r, mediaControlsPref: Services.prefs.getBoolPref("zen.mediacontrols.enabled", true) });
});

await guard("A plays", async () => {
  tabA = gBrowser.addTrustedTab(base + "/video.html?id=a");
  gBrowser.selectedTab = tabA;
  const r = await until(() => tabA.hasAttribute("soundplaying"), 20000);
  await sleep(1500);
  step("tab A playing (soundplaying)", { ...r, card: describe(tabA), eligible: PictureInPicture.getEligiblePipVideoCount(tabA.linkedBrowser) });
});

await guard("B selected", async () => {
  tabB = gBrowser.addTrustedTab("about:blank");
  // Every frame until the video shows: how tall is the card and the toolbar's margin?
  const baseline = (out.baseline = { heights: new Set(), margins: new Set() });
  let polling = true;
  (async () => {
    while (polling) {
      const el = card(tabA)?.element;
      if (el && !el.hidden && !el.hasAttribute("svp-active")) {
        baseline.heights.add(el.offsetHeight);
        baseline.margins.add(getComputedStyle($("zen-media-controls-toolbar")).marginTop);
      }
      await frame();
    }
  })();
  gBrowser.selectedTab = tabB;
  const r = await until(() => active(tabA), 10000);
  polling = false;
  baseline.heights = [...baseline.heights];
  baseline.margins = [...baseline.margins];
  await sleep(800);
  step("select B -> A embedded", { ...r, a: describe(tabA), players: players() });
});

await guard("css normal", async () => {
  const el = card(tabA).element;
  const m = measure(el);
  step("css: normal state", { mode: mode(), ...m });
  await sidebarShot("normal");
  check("normal: 16:9", Math.abs(m.ratio - 16 / 9) < 0.02, m.ratio);
  check("normal: full card width", m.sameWidth, [m.video.w, m.card.w]);
  check("normal: player fills the container", Math.abs(m.player.w - m.video.w) < 1 && Math.abs(m.player.h - m.video.h) < 1, [m.player, m.video]);
  check("normal: above the title and controls", m.noOverlap, [m.video.bottom, m.firstControlTop]);
  check("normal: card contains the video", m.insideTop, [m.video.y, m.card.y]);
  check("normal: video corners match the card's", m.radius === m.cardRadius, [m.radius, m.cardRadius]);
  check("normal: pointer cursor", m.cursor === "pointer", m.cursor);
  check("normal: bar bottom unchanged by the video", Math.abs(m.bar.bottom - m.card.bottom) < 1.5, [m.bar.bottom, m.card.bottom]);
  // The tabs must stay clear of the card (the toolbar reserves the video's height).
  const tabsBottom = Math.max(...[...document.querySelectorAll("#tabbrowser-arrowscrollbox tab, .zen-workspace-tabs-section tab")].map(t => t.getBoundingClientRect().bottom), 0);
  step("tabs vs card", { tabsBottom, cardTop: m.card.y });
  check("normal: tabs end above the card", tabsBottom <= m.card.y + 0.5, [tabsBottom, m.card.y]);

  // Without svp-active the card is what it was before the mod.
  el.removeAttribute("svp-active");
  await sleep(900);
  const idle = { cardH: el.offsetHeight, barMargin: getComputedStyle($("zen-media-controls-toolbar")).marginTop, containerH: el.querySelector(".svp-video-container").offsetHeight };
  el.setAttribute("svp-active", "");
  await sleep(900);
  step("css: svp-active removed (container still there)", { idle, baseline: out.baseline });
  check("idle: card as before (vs the frames before svp-active)", out.baseline.heights.length > 0 && out.baseline.heights.every(h => h === idle.cardH), [out.baseline.heights, idle.cardH]);
  check("idle: no toolbar margin", idle.barMargin === "0px" && out.baseline.margins.every(x => x === "0px"), [idle.barMargin, out.baseline.margins]);
  check("idle: container takes no room", idle.containerH === 0, idle.containerH);
  if (mode() === "zia") {
    check("idle: Zia's 64px card", idle.cardH === 64, idle.cardH);
  }
});

await guard("css hover", async () => {
  const el = card(tabA).element;
  const r = R(el);
  await hoverAt(r.x + r.w / 2, r.y + r.h - 12);
  await sleep(1200);
  const m = measure(el);
  step("css: hovered", { mode: mode(), ...m });
  await sidebarShot("hover");
  check("hover: 16:9 and full width", Math.abs(m.ratio - 16 / 9) < 0.02 && m.sameWidth, [m.ratio, m.sameWidth]);
  check("hover: above the title and controls", m.noOverlap, [m.video.bottom, m.firstControlTop]);
  check("hover: card holds the video and the controls", m.card.bottom >= m.firstControlTop && m.card.y <= m.video.y + 0.5, [m.card, m.firstControlTop]);
  await hoverAt(900, 400);
  await sleep(1000);
});

await guard("css narrow", async () => {
  const tb = $("navigator-toolbox");
  const old = tb.style.width;
  for (const width of [230, 160]) {
    tb.style.setProperty("width", `${width}px`, "important");
    await sleep(1200);
    const el = card(tabA).element;
    const m = measure(el);
    step(`css: sidebar ${width}px`, { mode: mode(), bar: m.bar.w, ...m });
    await sidebarShot(`narrow-${width}`);
    check(`narrow ${width}: 16:9 and full width`, Math.abs(m.ratio - 16 / 9) < 0.02 && m.sameWidth, [m.ratio, m.sameWidth, m.video.w, m.card.w]);
    check(`narrow ${width}: above the title and controls`, m.noOverlap, [m.video.bottom, m.firstControlTop]);
    check(`narrow ${width}: player fills the container`, Math.abs(m.player.w - m.video.w) < 1 && Math.abs(m.player.h - m.video.h) < 1, [m.player, m.video]);
  }
  tb.style.width = old;
  await sleep(800);
});

await guard("frames", async () => {
  const p = player(tabA);
  const s1 = await snap(p, `${SHOTS}/${mode()}-player-1.png`);
  await sleep(1000);
  const s2 = await snap(p, `${SHOTS}/${mode()}-player-2.png`);
  step("player paints moving frames", { s1, s2, moving: s1.hash !== s2.hash });
  const front = card(tabA).element;
  step("card screenshot", await snapChrome(front, `${SHOTS}/${mode()}-card.png`));
  const pos1 = card(tabA).controller.getPositionState().position;
  await sleep(15000);
  const s3 = await snap(p);
  await sleep(1000);
  const s4 = await snap(p, `${SHOTS}/${mode()}-player-late.png`);
  const pos2 = card(tabA).controller.getPositionState().position;
  step("still moving after 16 s in background", { s3, s4, moving: s3.hash !== s4.hash, position: [pos1, pos2], a: describe(tabA) });
});

await guard("select A", async () => {
  gBrowser.selectedTab = tabA;
  const immediate = { a: describe(tabA), players: players() };
  await sleep(1500);
  step("select A -> embed removed", { immediate, after1500: { a: describe(tabA), players: players() } });
});

await guard("back to B", async () => {
  gBrowser.selectedTab = tabB;
  const r = await until(() => active(tabA), 10000);
  step("select B again -> A embedded again", { ...r, a: describe(tabA), players: players() });
});

await guard("two cards", async () => {
  tabC = gBrowser.addTrustedTab(base + "/video.html?id=c");
  gBrowser.selectedTab = tabC;
  await until(() => tabC.hasAttribute("soundplaying"), 20000);
  const whileC = { a: describe(tabA), c: describe(tabC), players: players() };
  await sleep(1500);
  gBrowser.selectedTab = tabB;
  const r = await until(() => active(tabC) && !active(tabA), 10000);
  await sleep(800);
  const front = cardEls().find(el => !el.hidden && !el.hasAttribute("stacked-behind"));
  const behind = cardEls().find(el => !el.hidden && el.hasAttribute("stacked-behind"));
  const frontTab = gBrowser.getTabForBrowser(shared().cards.get(front).browser);
  const sc1 = await snap(front.querySelector(".svp-video-container > browser"), `${SHOTS}/${mode()}-player-front.png`);
  await sleep(700);
  const sc2 = await snap(front.querySelector(".svp-video-container > browser"));
  step("two background videos of one site -> one embed, the front one", { whileC, ...r, a: describe(tabA), c: describe(tabC), players: players(), frontIs: frontTab === tabC ? "C" : "A", frontMoving: sc1.hash !== sc2.hash });
  check("two videos: only the front card (C) is embedded", frontTab === tabC && active(tabC) && !active(tabA) && players() === 1, [frontTab === tabC, active(tabC), active(tabA), players()]);
  const m = measure(front);
  const bm = { card: R(behind), container: !!behind.querySelector(".svp-video-container"), h: behind.offsetHeight };
  step("css: stack of two cards", { mode: mode(), front: m, behind: bm, toolbar: R($("zen-media-controls-toolbar")), tbStyle: $("zen-media-controls-toolbar").getAttribute("style") });
  await sidebarShot("stack");
  check("stack: front card 16:9, full width, above the controls", Math.abs(m.ratio - 16 / 9) < 0.02 && m.sameWidth && m.noOverlap, [m.ratio, m.sameWidth, m.noOverlap]);
  check("stack: card behind has no video", !bm.container, bm);
  check("stack: card behind peeks above the front card, not below", bm.card.y < m.card.y && bm.card.bottom <= m.card.bottom + 0.5, [bm.card, m.card]);
  const fr = R(front);
  await hoverAt(fr.x + fr.w / 2, fr.y + fr.h - 12);
  await sleep(1400);
  const hf = measure(front);
  const hb = { card: R(behind) };
  step("css: stack hovered", { mode: mode(), front: hf, behind: hb });
  await sidebarShot("stack-hover");
  check("stack hover: front above the controls, 16:9", hf.noOverlap && Math.abs(hf.ratio - 16 / 9) < 0.02, [hf.noOverlap, hf.ratio]);
  check("stack hover: cards do not overlap", hb.card.bottom <= hf.card.y + 12.5 || hb.card.y + hb.card.h <= hf.card.y + 12.5, [hb.card, hf.card]);
  await hoverAt(900, 400);
  await sleep(1000);
});

await guard("click", async () => {
  const container = card(tabC).element.querySelector(".svp-video-container");
  container.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  await until(() => gBrowser.selectedTab === tabC, 3000);
  const synthetic = gBrowser.selectedTab === tabC;
  gBrowser.selectedTab = tabB;
  await until(() => active(tabC), 10000);
  // A real mouse click on the front card's video.
  const front = cardEls().find(el => !el.hidden && !el.hasAttribute("stacked-behind"));
  const frontTab = gBrowser.getTabForBrowser(shared().cards.get(front).browser);
  const rect = front.querySelector(".svp-video-container").getBoundingClientRect();
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  // Native (widget-level) events, in device pixels on the screen.
  const wu = window.windowUtils;
  const sx = (window.mozInnerScreenX + x) * window.devicePixelRatio;
  const sy = (window.mozInnerScreenY + y) * window.devicePixelRatio;
  const native = msg => Promise.race([
    new Promise(res => wu.sendNativeMouseEvent(sx, sy, msg, 0, 0, document.documentElement, { observe: res })),
    sleep(1500),
  ]);
  await native(wu.NATIVE_MOUSE_MESSAGE_MOVE);
  await native(wu.NATIVE_MOUSE_MESSAGE_BUTTON_DOWN);
  await native(wu.NATIVE_MOUSE_MESSAGE_BUTTON_UP);
  await sleep(500);
  check("click selects the video's tab (synthetic)", synthetic, synthetic);
  check("click selects the video's tab (native)", gBrowser.selectedTab === frontTab, gBrowser.selectedTab === frontTab);
  step("click selects the video's tab", {
    synthetic,
    real: gBrowser.selectedTab === frontTab,
    frontIs: frontTab === tabC ? "C" : frontTab === tabA ? "A" : "?",
    rect: `${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}x${Math.round(rect.height)}`,
    hit: hit ? `${hit.localName}.${hit.className}` : null,
  });
  gBrowser.selectedTab = tabB;
  await until(() => active(tabC), 10000);
});

await guard("real pip", async () => {
  const before = { c: describe(tabC), players: players() };
  card(tabC).element.querySelector(".zen-media-pip-button").doCommand();
  const r = await until(() => Services.wm.getMostRecentWindow("Toolkit:PictureInPicture"), 8000);
  await sleep(1000);
  const pipWin = Services.wm.getMostRecentWindow("Toolkit:PictureInPicture");
  const during = { c: describe(tabC), players: players(), tabPipAttr: tabC.hasAttribute("pictureinpicture") };
  step("card PiP button opens a real PiP window", { before, opened: r, during });
  if (pipWin) {
    pipWin.closeFromForeground(); // as Firefox's own close paths do (closeSinglePipWindow)
  }
  const back = await until(() => active(tabC), 12000);
  step("PiP closed -> embed comes back", { ...back, c: describe(tabC), players: players() });
});

await guard("pause", async () => {
  // The player of a card stacked behind another has no height: use the front one.
  const front = cardEls().find(el => !el.hidden && !el.hasAttribute("stacked-behind"));
  const fc = shared().cards.get(front);
  fc.controller.pause("user");
  await sleep(1500);
  const p = front.querySelector(".svp-video-container > browser");
  const s1 = p && (await snap(p));
  await sleep(700);
  const s2 = p && (await snap(p));
  step("paused -> still frame stays", { c: describe(tabC), still: s1 && s2 ? s1.hash === s2.hash : null });
  fc.controller.play();
  await sleep(1000);
});

const errorsSince = t => Services.console.getMessageArray()
  .filter(m => m instanceof Ci.nsIScriptError && m.timeStamp >= t && !(m.flags & Ci.nsIScriptError.warningFlag))
  .map(m => `${m.sourceName?.split("/").pop()}:${m.lineNumber} ${m.errorMessage}`.slice(0, 300));
let navStart;
await guard("navigate C away", async () => {
  navStart = Date.now();
  tabC.linkedBrowser.fixupAndLoadURIString("about:blank", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  const r = await until(() => !card(tabC) && active(tabA) && players() === 1, 8000);
  await sleep(1000);
  const pa = player(tabA);
  const m1 = await snap(pa, `${SHOTS}/${mode()}-player-a-after-c.png`);
  await sleep(700);
  const m2 = await snap(pa);
  step("C navigates away (media gone) -> its embed removed, A's takes over", { ...r, c: describe(tabC), a: describe(tabA), players: players(), errors: errorsSince(navStart), aAfter: { size: `${pa.clientWidth}x${pa.clientHeight}`, moving: m1.hash !== m2.hash } });
  check("C gone: A's player (was behind) is full size and moving", pa.clientHeight > 50 && m1.hash !== m2.hash, [pa.clientWidth, pa.clientHeight, m1.hash !== m2.hash]);
});

await guard("close A", async () => {
  gBrowser.removeTab(tabA, { animate: false });
  const r = await until(() => players() === 0, 5000);
  step("close A while embedded -> no leaked player", { ...r, players: players(), cards: cardEls().length });
});

// Control: the same navigation with a real PiP window and no embed (D selected).
await guard("control", async () => {
  const tabD = gBrowser.addTrustedTab(base + "/video.html?id=d");
  gBrowser.selectedTab = tabD;
  await until(() => tabD.hasAttribute("soundplaying"), 20000);
  await sleep(1500);
  const t = Date.now();
  tabD.linkedBrowser.browsingContext.currentWindowGlobal.getActor("PictureInPictureLauncher").sendAsyncMessage("PictureInPicture:KeyToggle");
  const opened = await until(() => Services.wm.getMostRecentWindow("Toolkit:PictureInPicture"), 8000);
  await sleep(1000);
  const t2 = Date.now();
  tabD.linkedBrowser.fixupAndLoadURIString("about:blank", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
  const closed = await until(() => !Services.wm.getMostRecentWindow("Toolkit:PictureInPicture"), 8000);
  await sleep(1000);
  step("control: vanilla PiP, source navigates away", { opened, closed, players: players(), errorsOpening: errorsSince(t).filter(e => !errorsSince(t2).includes(e)), errorsAfterNav: errorsSince(t2) });
});

// Disabling the mod (Sine's unload path) removes the embeds and stops reacting.
await guard("sine unload", async () => {
  const tabE = gBrowser.addTrustedTab(base + "/video.html?id=e");
  gBrowser.selectedTab = tabE;
  await until(() => tabE.hasAttribute("soundplaying"), 20000);
  await sleep(1500);
  gBrowser.selectedTab = tabB;
  const r = await until(() => active(tabE), 10000);
  const manager = ChromeUtils.importESModule("chrome://userscripts/content/core/manager.sys.mjs").default;
  await manager.removeUnloadListeners("sidebar-video-preview");
  const after = { players: players(), active: active(tabE) };
  gBrowser.selectedTab = tabE;
  await sleep(800);
  gBrowser.selectedTab = tabB;
  await sleep(2500);
  step("Sine disables the mod -> embed removed, no new embeds", { embeddedBefore: r, after, afterTabSwitch: { players: players(), active: active(tabE), cardVisible: !card(tabE)?.element.hidden } });
});

// Console: our messages, and errors mentioning PiP / media / this mod.
const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
const str = a => {
  try {
    return typeof a === "string" ? a : a?.message ? `${a.name}: ${a.message} @${a.fileName}:${a.lineNumber}` : JSON.stringify(a);
  } catch (e) {
    return String(a);
  }
};
out.consoleApi = storage
  .getEvents()
  .filter(e => e.timeStamp >= started && (e.level == "error" || e.level == "warn"))
  .map(e => `${e.level} ${e.filename?.split("/").pop()}:${e.lineNumber} ${e.arguments.map(str).join(" ")}`.slice(0, 400));
out.scriptErrors = Services.console
  .getMessageArray()
  .filter(m => m instanceof Ci.nsIScriptError && m.timeStamp >= started && !(m.flags & Ci.nsIScriptError.warningFlag))
  .map(m => `${m.sourceName?.split("/").pop()}:${m.lineNumber} ${m.errorMessage}`.slice(0, 400));
return out;
