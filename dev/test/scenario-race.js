// Run with: SVP_SCENARIO=dev/test/scenario-race.js python3 dev/test/harness.py --headless
// 1. Race: the source tab is selected right after the script asked its page for
//    the video; the late answer must not open a real PiP window.
// 2. Activation: an embed must not give the background page user activation.
const [origin] = arguments;
// Test pages load under an allowed site (the harness resolves the name to 127.0.0.1).
const base = origin.replace("127.0.0.1", "www.youtube.com");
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
const pipWindows = () => [...Services.wm.getEnumerator("Toolkit:PictureInPicture")].filter(w => !w.closed).length;
await until(() => shared()?.hooked, 30000);

// 1. Race
const tabA = gBrowser.addTrustedTab(base + "/video.html?id=a");
gBrowser.selectedTab = tabA;
await until(() => tabA.hasAttribute("soundplaying"), 20000);
await sleep(1500);
let fired = false;
const pending = shared().pending;
pending.set = function (k, v) {
  WeakMap.prototype.set.call(this, k, v);
  if (k === tabA.linkedBrowser && !fired) {
    fired = true;
    Promise.resolve().then(() => {
      gBrowser.selectedTab = tabA;
    });
  }
  return this;
};
const tabB = gBrowser.addTrustedTab("about:blank");
gBrowser.selectedTab = tabB;
await until(() => fired, 10000);
await sleep(4000);
delete pending.set;
out.steps.push({ fired, pipWindows: pipWindows(), tabAttr: tabA.hasAttribute("pictureinpicture"), selectedIsA: gBrowser.selectedTab === tabA });
out.checks["race: request was made"] = fired ? "ok" : "FAIL no request";
out.checks["race: no real PiP window after a cancelled request"] = pipWindows() === 0 ? "ok" : `FAIL ${pipWindows()} PiP window(s)`;
out.checks["race: tab has no pictureinpicture attribute"] = !tabA.hasAttribute("pictureinpicture") ? "ok" : "FAIL attribute set";

// 2. Activation
gBrowser.selectedTab = tabB;
await sleep(500);
const tabC = gBrowser.addTrustedTab(base + "/video.html?id=act&act");
gBrowser.selectedTab = tabC;
await until(() => tabC.hasAttribute("soundplaying"), 20000);
await sleep(1500);
gBrowser.selectedTab = tabB;
const embedded = await until(() => [...document.querySelectorAll(".zen-media-card[svp-active]")].length > 0, 10000);
await sleep(500);
out.steps.push({ embedded, title: tabC.label });
out.checks["activation: an embed was shown"] = embedded ? "ok" : "FAIL no embed";
out.checks["activation: page gets no user activation from the embed"] = /act=false\/false/.test(tabC.label) ? "ok" : `FAIL ${tabC.label}`;

// Console errors from this mod
out.scriptErrors = Services.console
  .getMessageArray()
  .filter(m => m instanceof Ci.nsIScriptError && !(m.flags & Ci.nsIScriptError.warningFlag) && /sidebar-video-preview/.test(m.errorMessage + m.sourceName))
  .map(m => m.errorMessage.slice(0, 300));
out.checks["no [sidebar-video-preview] errors"] = out.scriptErrors.length === 0 ? "ok" : `FAIL ${out.scriptErrors.join(" | ")}`;
return out;
