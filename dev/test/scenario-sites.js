// Run with: SVP_SCENARIO=dev/test/scenario-sites.js python3 dev/test/harness.py --headless
// Only YouTube and Twitch are previewed, one at a time, YouTube first. The
// harness resolves these names to the local test server.
const [origin] = arguments;
const at = host => origin.replace("127.0.0.1", host) + "/video.html?id=" + host;
const out = { steps: [], checks: {} };
const gBrowser = window.gBrowser;
const { PictureInPicture } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/pictureinpicture/PictureInPicture.sys.mjs"
);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      if (fn()) {
        return true;
      }
    } catch (e) {}
    await sleep(50);
  }
  return false;
}
const shared = () => PictureInPicture[Symbol.for("sidebar-video-preview/v1")];
const check = (name, ok, detail) => {
  out.checks[name] = ok ? "ok" : `FAIL ${JSON.stringify(detail)}`;
};
const cards = () => [...document.querySelectorAll("#zen-media-controls-toolbar > .zen-media-card")].map(el => shared()?.cards.get(el));
const active = tab => !!cards().find(c => c?.browser === tab.linkedBrowser)?.element.hasAttribute("svp-active");
const players = () => document.querySelectorAll('browser[messagemanagergroup="pip-player"]').length;
const state = () => ({ youtube: active(tabYouTube), twitch: active(tabTwitch), example: active(tabExample), lookalike: active(tabLookalike), players: players() });
await until(() => shared()?.hooked, 30000);

// Every video request the mod makes (the KeyToggle goes out right after pending.set).
const asked = [];
const pending = shared().pending;
pending.set = function (browser, claim) {
  asked.push(browser);
  return WeakMap.prototype.set.call(this, browser, claim);
};

async function play(host) {
  const tab = gBrowser.addTrustedTab(at(host));
  gBrowser.selectedTab = tab;
  await until(() => tab.hasAttribute("soundplaying"), 20000);
  await sleep(1500);
  return tab;
}
const tabYouTube = await play("www.youtube.com");
const tabTwitch = await play("www.twitch.tv");
const tabExample = await play("www.example.com");
const tabLookalike = await play("www.notyoutube.com");
const tabB = gBrowser.addTrustedTab("about:blank");

// 1. YouTube and Twitch in the background: only YouTube, though Twitch is in front.
gBrowser.selectedTab = tabB;
const first = await until(() => active(tabYouTube), 10000);
await sleep(2500);
out.steps.push({ name: "all in background", first, ...state() });
check("background: YouTube is embedded", active(tabYouTube), state());
check("background: Twitch is not", !active(tabTwitch), state());
check("background: one player", players() === 1, state());

// 2. Other sites: no embed, and the page was never asked for its video.
check("other sites: no embed", !active(tabExample) && !active(tabLookalike), state());
check("other sites: never asked for the video", !asked.includes(tabExample.linkedBrowser) && !asked.includes(tabLookalike.linkedBrowser), asked.length);

// 3. Select YouTube: Twitch takes over.
gBrowser.selectedTab = tabYouTube;
const second = await until(() => active(tabTwitch) && !active(tabYouTube), 10000);
await sleep(800);
out.steps.push({ name: "YouTube selected", second, ...state() });
check("YouTube selected: Twitch is embedded", second && players() === 1, state());

// 4. Leave YouTube: back to YouTube only, Twitch's embed stops.
gBrowser.selectedTab = tabB;
const third = await until(() => active(tabYouTube) && !active(tabTwitch), 10000);
await sleep(800);
out.steps.push({ name: "left YouTube", third, ...state() });
check("left YouTube: YouTube only", third && players() === 1, state());
check("left YouTube: other sites still never asked", !asked.includes(tabExample.linkedBrowser) && !asked.includes(tabLookalike.linkedBrowser), asked.length);

out.scriptErrors = Services.console
  .getMessageArray()
  .filter(m => m instanceof Ci.nsIScriptError && !(m.flags & Ci.nsIScriptError.warningFlag) && /sidebar-video-preview/.test(m.errorMessage + m.sourceName))
  .map(m => m.errorMessage.slice(0, 300));
check("no [sidebar-video-preview] errors", out.scriptErrors.length === 0, out.scriptErrors);
delete pending.set;
return out;
