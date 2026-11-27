# Verification notes (Task 1)

## How it was verified

`python3 dev/test/harness.py [--headless]` does the whole run:

1. Copies your Zen profile (`$SVP_SOURCE_PROFILE`, else auto-detected; the binary is `$SVP_ZEN_BIN`, else found on PATH) to `/tmp/svp-profile` (read-only on the original). It leaves out sessions, cookies, logins, keys, the sync account, extensions and caches. It adds test prefs (Marionette port 2899, audible autoplay allowed) and installs the mod into the copy's `chrome/sine-mods/` + `mods.json`.
2. Generates `/tmp/svp-media/test.webm` with ffmpeg: 90 s, a moving test pattern, a very quiet tone. It serves `dev/test/video.html` at `http://127.0.0.1:8917`, which runs in a `webIsolated` content process.
3. Launches a separate Zen with `--profile /tmp/svp-profile --no-remote --marionette` and `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`. It runs `scenario.js` in the chrome context, then quits the instance and deletes the copy. It only ever kills its own process group.

Other options:
- `SVP_DISABLE_MODS=zia` runs it without Zia.
- `SVP_SCENARIO=<file>` runs another script.

(Task 1 used a test-only stylesheet here. Since Task 2 the harness installs the real CSS, see below.)

It was run green four times: headless with Zia, headless without Zia, once in a real window, and once headless after the last edit. Observed:

| Check | Result |
|---|---|
| Video plays in tab A, tab B selected | Card A gets `svp-active` after about 600 ms. The container is the first child of `.zen-media-main-vbox`. The player `<browser>` is in the same pid, remoteType and BC group as the source. |
| Live video | `drawSnapshot` of the player differs 1 s apart. The PNGs showed the test pattern timecode moving from 2.5 s to 19.9 s after 16 s in the background, so background video is not suspended. |
| Select tab A | The embed is removed at once (0 players). `isBeingUsedInPIPModeOrFullscreen` is back to false within 1.5 s, so the cloning stopped. |
| Select tab B again | Re-embedded in about 600 ms. |
| Two background videos (A, C) | Two cards, two players, both moving. |
| Click | A synthetic `mousedown` on the container selects the tab (a left mousedown anywhere on an embedded card except its buttons and progress bar, Zen's own rule, selects it through `gZenWorkspaces.switchTabIfNeeded`; Zen's own mousedown → `controller.focus()` does not select it on this build). A native mouse click on the front card's video also does; the hit target is `div.svp-video-container` because the browser has `pointer-events: none`. |
| Card PiP button while embedded | The embed is removed, then a real `Toolkit:PictureInPicture` window opens and the tab gets `pictureinpicture`. After that window is closed (through `closeSinglePipWindow`), the embed comes back in about 2 s. |
| Pause | The card and the embed stay, showing a still frame. |
| Tab C navigates away (media gone) | Its card and embed are removed. |
| Tab A closed while embedded | 0 players left, no leak. |
| Sine disables the mod (`manager.removeUnloadListeners`) | Embed removed. No new embeds after tab switches. |
| Without Zia | Same results. The card stays visible and carries no `[pip]` attribute while embedded. |

Console during the runs:
- No `[sidebar-video-preview]` error at all.
- `PictureInPictureChild.sys.mjs:2500 SecurityError ... cross-origin object` and `NS_ERROR_UNEXPECTED` appear when a source page navigates away. A control step (a vanilla PiP window, no embed, same navigation) logs exactly the same two errors, so they are Firefox's own.
- `quickSearch.uc.js` (another mod) logs an error in the scratch profile. It is unrelated.

## Deviations from the design

- **Card visibility.** `cloneElementVisually` puts the tab's MediaController in PiP mode, and Zen then hides the card (`shouldBeVisible`). `ZenMediaCard` is not exported, so its prototype is taken from `gZenMediaController.frontCard`. That is the same trick Zia uses, and it chains with Zia's own patch.
  - `shouldBeVisible` is wrapped: for a card whose video we clone, it only checks the selected tab.
  - `updateMuteState` is wrapped to map card element to card. `onAudioPlaybackStopped()` is called once to register the existing cards.
  - The `[pip]` attribute Zen adds is removed while the clone is ours.
- **Close hook.** `PictureInPicture.closeSinglePipWindow` is also wrapped. When the request comes from one of our players (the page navigated, the video was removed, or setup failed), the embed is removed instead.
- **PiP button.** If the clone is already running, `togglePictureInPicture` in the child treats the button's KeyToggle as "stop PiP". While embedded, the card's PiP button is therefore caught: the embed is removed, the script waits for `pictureinpicturemodechange` (or 1 s), then calls `card.onPip()`. The browser is kept out of re-embedding for 3 s.
- **Container is an `html:div`, not a XUL box.** Zia sets `.zen-media-main-vbox > vbox { display: contents !important }`.
- **Real PiP check.** `isOriginatingBrowser` can stay stale when a PiP window is closed without `closeSinglePipWindow`. The script checks the open PiP windows instead, plus `isBeingUsedInPIPModeOrFullscreen` when the clone is not ours.
- **Eligibility.** A card is tried only if `getEligiblePipVideoCount(browser).totalPipCount > 0` (video of 45 s or more, at least 140 px, with audio, visible). Zen's `can-pip` attribute is not used: it is also set for sites that disabled PiP.
- **Retries.** If the page sends no video within 3 s, a `console.warn` is logged. There are at most 3 tries per tab, and the count resets on every tab switch. After that no-video answer the tab is not retried until its `innerWindowId` changes (navigation). When our player is closed by the page, there is one re-check after 1 s.

## Notes for Task 2 (CSS)

- The card has `svp-active` while showing; the container is the first child of `.zen-media-main-vbox`.
- With Zia, `.zen-media-main-vbox` is a CSS grid and the card has a fixed `height: var(--zia-media-card-height) !important`. The container needs a grid placement (e.g. `grid-column: 1 / -1`), and the card height must be released while `[svp-active]`.
- `--zen-media-collapsed-height` on the toolbar is measured from the front card when the bar appears.
- The player `<browser>` needs an explicit width/height (it has `pointer-events: none` inline).

## Not verified / risks

- **Sites.** YouTube and other real sites were not tried: no network accounts in the scratch profile, and MSE was not exercised. Only a local WebM over HTTP was used.
- **Untested contexts.** Private windows, container tabs, videos inside iframes (KeyToggle, like Zen's button, only searches the top document) and content-process crashes were not tried.
- **Media keys.** While embedded, the media is in PiP mode for Firefox. MediaControlService may then prefer this tab for media keys / MPRIS. Not tested.
- **Side effects of PiP setup.** `SetupPlayer` is sent with `isPipApiRequest: true`, so the child does not call `notifyUserGestureActivation()` on the background page (checked by `scenario-race.js`: `navigator.userActivation.isActive` stays false). With `true` the child only looks up `gVideoToPipWindow` (empty here) and `initDimension` is unused. The request hook ignores real `isPipApiRequest` requests (the page's own `requestPictureInPicture()`). Late answers to a cancelled request are swallowed by a no-op claim for 3 s, so they never open a real PiP window (`scenario-race.js`).
- **Leftovers after disabling.** When the mod is disabled at runtime (`supportsUnload: true`), the hooks and prototype wrappers stay installed until restart. They are versioned (`Symbol.for("sidebar-video-preview/v1")`) and only dispatch to `shared.handlers`, which each script load reassigns, so a reload never runs old code and a disabled mod leaves pass-through wrappers.
- **Start.** If the toolbar or `gZenMediaController` is missing at load, the start is retried once after `delayedStartupPromise` (or `load`). Split view: a browser with `docShellIsActive` counts as foreground. A card without `.zen-media-main-vbox` is not asked for its video.

# Task 2 (CSS, installer, README)

## How Sine loads a mod (read in `chrome/JS`)

- **Entry in `mods.json`.** Sine reads `<profile>/chrome/sine-mods/mods.json` with `IOUtils.readJSON`. A local mod needs `id`, `name`, `enabled`, `origin: "local"` and, for the script, `scripts: { "<file relative to the mod folder>": { include: [...] } }` (as `middle-click-space-new-window`). For CSS it needs `style: { chrome: "<file>" }`, as the Sine mods in the profile that have a `chrome.css` (e.g. `71e76bfd-...`). `no-updates: true` and no `homepage` keep it out of the update checks (`manager.sys.mjs:640`).
- **Scripts.** `utils.getScripts` (`utils.sys.mjs:343`) only keeps a mod's scripts if `sine.allow-unsafe-js` is true or the mod's `origin` is `"store"`. The key is `<id>/<path>`, so the file must be in `sine-mods/<id>/`.
- **CSS.** `stylesheets.sys.mjs` `#rebuildStylesheets` writes `sine-mods/chrome.css` (and `content.css`) as a list of `@import "file:///.../sine-mods/<id>/<style.chrome>";`, one per enabled mod, **sorted by id**. `sidebar-video-preview` therefore comes after `new-icons` and **before `zia`**: on equal specificity Zia wins, so the rules that override Zia are more specific. The combined sheet is loaded as a USER_SHEET into every chrome window.
- **When it is rebuilt.** `sine.sys.mjs` `Sine.init()` calls `manager.rebuildMods()` at every startup, which rewrites `chrome.css` and re-injects the scripts. It is also rebuilt when mods are toggled/removed in Sine's settings. So the installer only has to write `mods.json` and the files; the user restarts Zen. (`manager.rebuildMods()` is also in Sine's command palette; not needed.)
- **`theme.json`.** Only used by the marketplace and by update checks of mods with a `homepage` or `origin: "store"` (`manager.sys.mjs:563`, `:697`). A local mod with `no-updates` needs none; `middle-click-space-new-window` has none.

## CSS design notes

- **Origin.** The sheet is a USER sheet, and Zen's own CSS is author: user normal rules lose to author ones. Everything that overrides Zen or Zia is `!important` (user `!important` beats author `!important`), with specificity above Zia's (Zia's are `#zen-media-controls-toolbar .zen-media-card` and the same with `:hover`).
- **Zia detection.** `@container style(--zia-media-card-height)`: Zia sets that variable on the toolbar only when its player card is on, so it is also right when Zia is installed but disabled with its pref left on. (First attempt: `@media -moz-pref("zia.features.media-player")`; replaced for that reason.) Firefox in Zen 1.24.3b supports boolean style queries.
- **Race with Zen's measure.** The script adds the container ~10 ms after the bar appears, and Zen measures the front card in a `requestAnimationFrame` after un-hiding the bar to set `--zen-media-collapsed-height`. A card that had already grown then made the toolbar too tall (seen once: 850 px, because `cqw` has no container size before the first layout). So the container takes no room until `svp-active` is set (hundreds of ms later), and nothing else depends on that measure.
- **Room for the video.** The toolbar keeps its measured height; the video's height is reserved as `margin-top: 56.25%` (a percentage of the parent's width, which equals the toolbar's) so the tabs move up. The card grows upward over that margin.
- **Zia.** The container is placed in an implicit grid row before the three explicit ones (`grid-row: -5 / -4`, `grid-column: 1 / -1`). The card's fixed `height` (64 px; 124 px on hover) gets `56.25cqw` added (the toolbar is an inline-size container), so Zia's height spring keeps working. `align-content: start` on the grid, because `center` left 1 px above the video on hover. The video's bottom margin equals the card's padding and the top and side margins are minus the padding, so the extra height is exactly the video's.
- **Behind cards.** A card with `stacked-behind` keeps the container at height 0 (width kept, as the player is sized with it). It then peeks 8 px as before. When it comes to the front its player resizes and moves again (checked).

## Verification (Task 2)

`python3 dev/test/harness.py --headless` (and with `SVP_DISABLE_MODS=zia`, with `SVP_DISABLE_MODS=zia,71e76bfd-9563-4a66-87e2-cb3800a3381e` for Zen's own collapsed/expanded card, and with `SVP_PREFS='{"zia.features.media-player": true}' SVP_DISABLE_MODS=zia` for Zia disabled with its pref on). The harness installs the mod into the copy with `dev/install.py` itself. The scenario now:

- measures with a baseline taken every frame until `svp-active` (card height and toolbar margin: unchanged), and again with `svp-active` removed (Zia: exactly 64 px, no margin);
- checks 16:9, full card width, player filling the container, nothing of the title/controls above the video's bottom, same corner radius as the card, pointer cursor, tabs ending above the card;
- hovers the card (native mouse move), a sidebar of 230 px and of 160 px, a stack of two cards (front 16:9, behind with no video room, peek above not below, stack hover), and checks that the behind card's player is full size and moving once the other card is gone;
- saves PNGs in `/tmp/svp-shots/` (`zia-*`, `nozia-*`) and exits 1 if a check fails.

Results: 28 checks pass with Zia, 27 without Zia, 27 for Zen's own card with Zia's pref on, 27 for Zen's own card without the always-expanded mod. The console shows only the errors listed in Task 1 (plus `quickSearch.uc.js`).

`dev/install.py` was tested with an ad-hoc script (not in the repo) on a copy of the real profile's `chrome/` folder under `/tmp`, in a profile folder with spaces and parentheses: dry run, install, install again (no change, no new backup), changed file and entry restored (a user's `enabled: false` is kept), stale and live `lock`, no Sine, uninstall, uninstall again. Windows and macOS layouts were checked as logic only (fake `profiles.ini` with CRLF, `Profiles/` subfolder, `[Install]` over `Default=1`, absolute paths, `%APPDATA%`); they were not run on those systems.

# Task 3 (only YouTube and Twitch, one preview at a time)

## Behavior

- `SITES` (top of the script) lists the allowed sites by priority. `siteRank(browser)` gives the index of the source tab's top-level host (`browser.currentURI.host`, lowercased) when it is the domain or a `.domain` subdomain, else -1 (so `notyoutube.com` and pages without a host, like `about:blank` or `data:`, never match).
- `SidebarPreview.sync` gathers the cards front first, picks one with `#chooseCard` (lowest site rank among the cards that pass `#wants`; ties go to the card nearer the front) and stops every other embed before starting the chosen one. A card on another site is never asked for its video: no `KeyToggle`.
- Front first: Zen keeps its cards in a private map and puts the newest in front (`#orderedCards` is the map reversed); the toolbar's children are appended in the same order, so the DOM order reversed is the same order. Zen's `stacked-behind` attribute was not used: it is only set for visible cards when the stack is updated, so it can be stale.
- The per-browser attempts, suppression and no-video state is unchanged. A chosen card that fails (no video, too many attempts) drops out of `#wants`, and the next sync chooses the next one.

## Tests

- The harness adds prefs so `www.youtube.com`, `www.twitch.tv`, `www.example.com` and `www.notyoutube.com` resolve to the local server (`network.dns.localDomains`) and are not upgraded to https (`network.stricttransportsecurity.preloadlist`, `dom.security.https_first`, `dom.security.https_only_mode`). The copied profile leaves out `SiteSecurityServiceState*`: a real profile has HSTS entries for youtube.com, and they upgraded the test pages to https (a certificate error page).
- `scenario.js` and `scenario-race.js` load their pages under `www.youtube.com`. The old "two background videos -> two embeds" step is now "two videos of one site -> one embed, the front one" (a check). Later steps that needed the front card use tab C; when C navigates away, A (behind until then) gets the embed. The race scenario's activation page is `video.html?act` (served over http, because `data:` pages have no host).
- `scenario-sites.js`: YouTube, Twitch, example.com and notyoutube.com videos playing; in the background only YouTube is embedded (Twitch is in front but loses); example.com and notyoutube.com are never asked for their video (`shared.pending.set` is watched); selecting YouTube embeds Twitch; leaving YouTube goes back to YouTube only. `siteRank` is module-private, so the look-alike host is tested through a real tab instead of a unit check.
- Click: relying only on Zen's mousedown → `controller.focus()` did not select the tab on this build, so the card selects it itself again (left mousedown, outside buttons and progress bar); both the synthetic and the native click are now hard checks in `scenario.js`.
