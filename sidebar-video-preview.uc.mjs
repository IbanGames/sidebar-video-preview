// Sidebar video preview: shows, live, the video playing in a background tab
// inside Zen's sidebar media card, above the title and the controls. It reuses
// Firefox's Picture-in-Picture cloning without opening a PiP window: the page
// is asked for its video (as the card's PiP button does), that request is
// caught before a window opens, and a PiP player <browser> is put in the card.
// Clicking the video selects its tab.
// Hidden while that tab is selected. Only YouTube and Twitch are previewed, and
// only one video at a time: YouTube first, then Twitch.
//
// Parts: shared state, the PiP bridge (hooks into Firefox's PiP module), the
// media card patch (ZenMediaCard), Embed (one video in one card) and
// SidebarPreview (one per window: events, observers, sync, unload).
//
// The hooks and prototype patches are installed once per Firefox session and
// only call shared.handlers; every load of this script (a Sine reload too)
// points shared.handlers at its own functions, so old code never keeps running.

const { PictureInPicture } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/pictureinpicture/PictureInPicture.sys.mjs"
);

const LOG_PREFIX = "[sidebar-video-preview]";
const XHTML_NS = "http://www.w3.org/1999/xhtml";

const REQUEST_TIMEOUT_MS = 3000; // how long the page has to answer with its video
const PIP_MODE_WAIT_MS = 1000; // max wait for our clone to stop before a real PiP
const REAL_PIP_SUPPRESS_MS = 3000; // no re-embedding right after a real PiP request
const PAGE_CLOSE_RECHECK_MS = 1000; // re-check after the page closed our player
const MAX_ATTEMPTS = 3; // failed tries per tab until the next tab switch

// The only sites previewed, by priority (first wins). A tab matches when its
// top-level host is the domain or one of its subdomains.
const SITES = [
  { name: "youtube", domain: "youtube.com" },
  { name: "twitch", domain: "twitch.tv" },
];

// Zen's own rule for presses on the card that are not "go to the tab".
const CARD_CONTROLS_SELECTOR = ":is(toolbarbutton, .zen-media-progress-hbox)";

// Card attributes that change whether a card can show a video.
const CARD_STATE_ATTRIBUTES = ["hidden", "zen-hiding", "zen-removing", "pip", "can-pip"];

// Same process and browsing context group as the video, as player.js does;
// the remoteType and group id are added per video.
const PLAYER_ATTRIBUTES = {
  type: "content",
  remote: "true",
  messagemanagergroup: "pip-player",
  nodefaultsrc: "true",
  tabindex: "-1",
};

function reportError(what, error) {
  console.error(`${LOG_PREFIX} ${what}`, error);
}

class NoVideoError extends Error {
  constructor() {
    super("the page answered with no video");
  }
}

// Shared by every browser window, like the PiP module it lives on.
const shared = (PictureInPicture[Symbol.for("sidebar-video-preview/v1")] ??= {
  pending: new WeakMap(), // source <browser> -> callback waiting for its video
  players: new WeakMap(), // PictureInPictureParent of our players -> stop()
  owned: new WeakSet(), // source <browser>s whose video we are cloning
  cards: new WeakMap(), // card element -> ZenMediaCard
  handlers: {}, // request, close, isVisible, rememberCard: set by each load
  hooked: false,
  patched: false,
});

// ---- PiP bridge ----

// The PiP request our page asked for opens no window: it goes to the card.
// A close asked by our player's page (navigation, video gone) removes it.
// Everything else goes on to Firefox untouched.
function installPipHooks() {
  if (shared.hooked) {
    return;
  }
  shared.hooked = true;
  wrapPipMethod("handlePictureInPictureRequest", "request");
  wrapPipMethod("closeSinglePipWindow", "close");
}

// The wrapper only dispatches to shared.handlers[handlerName]: it returns true
// when it took the call; otherwise the original method runs.
function wrapPipMethod(name, handlerName) {
  const original = PictureInPicture[name];
  PictureInPicture[name] = function (...args) {
    if (dispatch(handlerName, args, false)) {
      return Promise.resolve();
    }
    return original.apply(this, args);
  };
}

// Calls shared.handlers[handlerName]; any failure (even a handler left from a
// closed window) falls back to `fallback`, so Firefox's own path keeps working.
function dispatch(handlerName, args, fallback) {
  try {
    return shared.handlers[handlerName]?.(...args) ?? fallback;
  } catch (error) {
    reportError(`${handlerName} handler failed`, error);
    return fallback;
  }
}

// If it throws, the original method runs.
function guarded(failure, handle) {
  return (...args) => {
    try {
      return handle(...args);
    } catch (error) {
      reportError(failure, error);
      return false;
    }
  };
}

const handleRequest = guarded("request hook failed", (wgp, videoData) => {
  if (videoData?.isPipApiRequest) {
    return false; // the page's own requestPictureInPicture(): Firefox's
  }
  const browser = wgp?.browsingContext?.top?.embedderElement;
  const claim = browser && shared.pending.get(browser);
  if (!claim) {
    return false;
  }
  shared.pending.delete(browser);
  claim(wgp, videoData);
  return true;
});

const handleClose = guarded("close hook failed", closeData => {
  const stop = shared.players.get(closeData?.actorRef);
  if (!stop) {
    return false;
  }
  stop();
  return true;
});

// Asks the page for its video as the card's PiP button does; our hook catches
// the answer (the window global and a reference to the <video>).
function requestVideo(browser) {
  let cancel;
  const answer = new Promise((resolve, reject) => {
    const claim = (wgp, videoData) => {
      clearTimeout(timer);
      resolve({ wgp, videoData });
    };
    cancel = reason => {
      clearTimeout(timer);
      if (shared.pending.get(browser) === claim) {
        // The page may still answer: that late request must not open a real
        // PiP window, so a no-op claim swallows it (for as long as it can come).
        const swallow = () => {};
        shared.pending.set(browser, swallow);
        setTimeout(() => {
          if (shared.pending.get(browser) === swallow) {
            shared.pending.delete(browser);
          }
        }, REQUEST_TIMEOUT_MS);
      }
      reject(reason);
    };
    const timer = setTimeout(() => cancel(new NoVideoError()), REQUEST_TIMEOUT_MS);
    shared.pending.set(browser, claim);
    browser.browsingContext.currentWindowGlobal
      .getActor("PictureInPictureLauncher")
      .sendAsyncMessage("PictureInPicture:KeyToggle");
  });
  return { answer, cancel: () => cancel(new Error("cancelled")) };
}

// isOriginatingBrowser can stay stale when a PiP window is closed without
// closeSinglePipWindow, so the open windows are checked instead.
function hasRealPipWindow(browser) {
  for (const win of Services.wm.getEnumerator("Toolkit:PictureInPicture")) {
    if (!win.closed && PictureInPicture.weakWinToBrowser.get(win) === browser) {
      return true;
    }
  }
  return false;
}

// Counts the videos PiP may take. Zen's can-pip attribute is not used: it is
// also set for sites that disabled PiP.
function hasEligibleVideo(browser) {
  return PictureInPicture.getEligiblePipVideoCount(browser).totalPipCount > 0;
}

// Calls `callback` once, when the media's PiP mode changes or after `timeoutMs`.
function onNextPipModeChange(mediaController, timeoutMs, callback) {
  const fire = () => {
    clearTimeout(timer);
    mediaController.removeEventListener("pictureinpicturemodechange", fire);
    callback();
  };
  const timer = setTimeout(fire, timeoutMs);
  mediaController.addEventListener("pictureinpicturemodechange", fire);
}

// ---- Media card patch ----

// ZenMediaCard is not exported, so it is reached through a visible card.
// Returns false until there is one.
function patchMediaCards() {
  if (shared.patched) {
    return true;
  }
  const front = window.gZenMediaController?.frontCard;
  const proto = front && Object.getPrototypeOf(front);
  const visibility = proto && Object.getOwnPropertyDescriptor(proto, "shouldBeVisible");
  if (!visibility?.get || typeof proto.updateMuteState !== "function") {
    return false;
  }
  shared.patched = true;
  keepOwnedCardsVisible(proto, visibility);
  rememberCards(proto);
  return true;
}

// Cloning puts the media in PiP mode, which makes Zen hide the card: ours
// stay, hidden only while their tab is selected. Returns null for other cards.
function isOwnedCardVisible(card) {
  try {
    if (shared.owned.has(card.browser)) {
      return card.window.gBrowser.selectedBrowser.browserId !== card.browser.browserId;
    }
  } catch (error) {
    reportError("visibility patch failed", error);
  }
  return null;
}

// Cards are remembered by element: updateMuteState runs on each new card and
// on every card from onAudioPlaybackStopped.
function rememberCard(card) {
  shared.cards.set(card.element, card);
}

function keepOwnedCardsVisible(proto, visibility) {
  Object.defineProperty(proto, "shouldBeVisible", {
    ...visibility,
    get() {
      return dispatch("isVisible", [this], null) ?? visibility.get.call(this);
    },
  });
}

function rememberCards(proto) {
  const updateMuteState = proto.updateMuteState;
  proto.updateMuteState = function (...args) {
    dispatch("rememberCard", [this], null);
    return updateMuteState.apply(this, args);
  };
}

// ---- Embed: one video in one card ----

class Embed {
  #preview;
  #alive = true;
  #cancelRequest = null;
  #actor = null;
  #container = null;
  #unwatch = null;

  constructor(preview, card) {
    this.#preview = preview;
    this.card = card;
    this.browser = card.browser;
    this.mediaController = card.controller;
    this.windowId = windowIdOf(card.browser); // the page this embed was asked of
  }

  async start() {
    try {
      const request = requestVideo(this.browser);
      this.#cancelRequest = request.cancel;
      const { wgp, videoData } = await request.answer;
      if (!this.#alive) {
        return;
      }
      shared.owned.add(this.browser);
      this.#watch();
      this.#container = this.#createContainer();
      const player = this.#createPlayer(wgp);
      this.#container.append(player);
      await this.#setUpPlayer(player, videoData);
      if (!this.#alive) {
        return;
      }
      this.#preview.embedShown(this);
      this.card.element.setAttribute("svp-active", "");
    } catch (error) {
      this.#fail(error);
    }
  }

  // Removing the player unloads its page, and Firefox then stops the cloning.
  stop() {
    if (!this.#alive) {
      return;
    }
    this.#alive = false;
    try {
      this.#preview.embedStopped(this);
      this.#cancelRequest?.();
      shared.owned.delete(this.browser);
      if (this.#actor) {
        shared.players.delete(this.#actor);
      }
      this.#unwatch?.();
      this.#container?.remove();
      this.card.element.removeAttribute("svp-active");
    } catch (error) {
      reportError("could not remove the video", error);
    }
  }

  #fail(error) {
    if (!this.#alive) {
      return;
    }
    if (error instanceof NoVideoError) {
      console.warn(`${LOG_PREFIX} ${error.message}`);
      this.#preview.noVideo(this);
    } else {
      reportError("could not show the video", error);
    }
    this.stop();
  }

  // An html:div: themes like Zia flatten the card's vbox children.
  #createContainer() {
    const container = document.createElementNS(XHTML_NS, "div");
    container.className = "svp-video-container";
    this.card.element.querySelector(".zen-media-main-vbox").prepend(container);
    return container;
  }

  // Zen's card focuses the media on mousedown, but that does not always select
  // the tab: do it here, through Zen's spaces when they are there.
  #selectTab() {
    const tab = gBrowser.getTabForBrowser(this.browser);
    if (!tab || gBrowser.selectedTab === tab) {
      return;
    }
    const spaces = window.gZenWorkspaces;
    if (spaces?.switchTabIfNeeded) {
      spaces.switchTabIfNeeded(tab).catch(error => reportError("could not select the tab", error));
    } else {
      gBrowser.selectedTab = tab;
    }
  }

  #createPlayer(wgp) {
    const player = document.createXULElement("browser");
    const attributes = {
      ...PLAYER_ATTRIBUTES,
      remoteType: wgp.domProcess.remoteType,
      initialBrowsingContextGroupId: wgp.browsingContext.group.id,
    };
    for (const [name, value] of Object.entries(attributes)) {
      player.setAttribute(name, value);
    }
    player.style.pointerEvents = "none"; // clicks go to the container
    return player;
  }

  #setUpPlayer(player, videoData) {
    const actor = player.browsingContext.currentWindowGlobal.getActor("PictureInPicture");
    this.#actor = actor;
    shared.players.set(actor, () => {
      this.stop();
      this.#preview.syncLater(PAGE_CLOSE_RECHECK_MS); // e.g. the page moved on to another video
    });
    return actor.sendQuery("PictureInPicture:SetupPlayer", {
      videoRef: videoData.videoRef,
      // true: the child then skips notifyUserGestureActivation(), which would
      // give the background page user activation (popups, autoplay).
      isPipApiRequest: true,
      // Only the PiP web API path uses it (height is 0 at this moment).
      initDimension: { width: this.#container.clientWidth, height: this.#container.clientHeight },
    });
  }

  #watch() {
    const { element } = this.card;
    // Zen marks the card [pip] when the media enters PiP mode; ours is no PiP.
    const onPipMode = () => {
      if (shared.owned.has(this.browser)) {
        element.removeAttribute("pip");
      }
    };
    // The card's PiP button still opens a real PiP window: ours goes first.
    const onCommand = event => {
      if (event.target.closest?.(".zen-media-pip-button")) {
        event.stopImmediatePropagation();
        this.#openRealPip();
      }
    };
    // Pressing the card (not a button or the progress bar) goes to the tab,
    // as Zen intends with its own mousedown; on press anywhere on the card,
    // since themes like Zia resize it on hover and move the video.
    const onPress = event => {
      if (event.button === 0 && !event.target.closest?.(CARD_CONTROLS_SELECTOR)) {
        this.#selectTab();
      }
    };
    this.mediaController.addEventListener("pictureinpicturemodechange", onPipMode);
    element.addEventListener("command", onCommand, true);
    element.addEventListener("mousedown", onPress);
    this.#unwatch = () => {
      this.mediaController.removeEventListener("pictureinpicturemodechange", onPipMode);
      element.removeEventListener("command", onCommand, true);
      element.removeEventListener("mousedown", onPress);
    };
  }

  // Waits for our clone to stop (or PIP_MODE_WAIT_MS) before asking for the
  // real one, or the page would take the request as "close PiP".
  #openRealPip() {
    const preview = this.#preview;
    const { card, browser } = this;
    preview.suppress(browser);
    this.stop();
    onNextPipModeChange(this.mediaController, PIP_MODE_WAIT_MS, () => {
      try {
        card.onPip();
      } catch (error) {
        reportError("could not open Picture-in-Picture", error);
      }
      setTimeout(() => preview.unsuppress(browser), REAL_PIP_SUPPRESS_MS);
    });
  }
}

// ---- SidebarPreview: one per window ----

class SidebarPreview {
  #toolbar;
  #embeds = new Map(); // card element -> Embed
  #attempts = new WeakMap(); // source <browser> -> tries since the last success
  #noVideo = new WeakMap(); // source <browser> -> innerWindowId that had no video
  #suppressed = new WeakSet(); // source <browser>s handed to a real PiP window
  #observers = [];
  #cardsKnown = false;
  #unloaded = false;

  constructor(toolbar) {
    this.#toolbar = toolbar;
  }

  start() {
    // Cards come and go as children; they show/hide through attributes.
    this.#observe({ childList: true });
    this.#observe({ subtree: true, attributes: true, attributeFilter: CARD_STATE_ATTRIBUTES });
    window.addEventListener("TabSelect", this.#onTabSelect);
    window.addEventListener("TabClose", this.#onTabClose);
    window.addUnloadListener?.(this.#unload); // Sine: disabling the mod
    window.addEventListener("unload", this.#unload, { once: true });
    this.sync();
  }

  sync = () => {
    try {
      if (this.#unloaded || !patchMediaCards()) {
        return;
      }
      this.#registerExistingCards();
      for (const [element, embed] of this.#embeds) {
        if (!element.isConnected) {
          embed.stop();
        }
      }
      // Zen puts the newest card in front, and cards are appended in that order.
      const elements = [...this.#toolbar.querySelectorAll(":scope > .zen-media-card")].reverse();
      const chosen = this.#chooseCard(elements);
      // Stops first, so the previous embed is gone before the next one starts.
      for (const element of elements) {
        if (element !== chosen) {
          this.#embeds.get(element)?.stop();
        }
      }
      if (chosen && !this.#embeds.has(chosen)) {
        this.#startEmbed(shared.cards.get(chosen));
      }
    } catch (error) {
      reportError("sync failed", error);
    }
  };

  syncLater(delayMs) {
    setTimeout(this.sync, delayMs);
  }

  embedShown(embed) {
    this.#attempts.delete(embed.browser);
  }

  // The page has no video KeyToggle can find (e.g. only in an iframe): no
  // retry until it navigates.
  noVideo(embed) {
    this.#noVideo.set(embed.browser, embed.windowId);
  }

  embedStopped(embed) {
    if (this.#embeds.get(embed.card.element) === embed) {
      this.#embeds.delete(embed.card.element);
    }
  }

  suppress(browser) {
    this.#suppressed.add(browser);
  }

  unsuppress(browser) {
    this.#suppressed.delete(browser);
    this.sync();
  }

  #observe(options) {
    const observer = new MutationObserver(this.sync);
    observer.observe(this.#toolbar, options);
    this.#observers.push(observer);
  }

  // Cards that existed before the patch get mapped through updateMuteState.
  #registerExistingCards() {
    if (this.#cardsKnown) {
      return;
    }
    this.#cardsKnown = true;
    window.gZenMediaController.onAudioPlaybackStopped();
  }

  // The element of the one card that gets the video: the best site wins, and
  // among equals the one in front (`elements` is front first).
  #chooseCard(elements) {
    let chosen = null;
    let chosenRank = Infinity;
    for (const element of elements) {
      const card = shared.cards.get(element);
      const rank = card ? this.#rankIfWanted(card) : -1;
      if (rank >= 0 && rank < chosenRank) {
        chosen = element;
        chosenRank = rank;
      }
    }
    return chosen;
  }

  // The card's site rank if it may show a video now, else -1.
  #rankIfWanted(card) {
    try {
      const rank = siteRank(card.browser);
      return rank >= 0 && this.#wants(card) ? rank : -1;
    } catch (error) {
      reportError("could not check a card", error);
      return -1;
    }
  }

  #startEmbed(card) {
    const embed = new Embed(this, card);
    this.#embeds.set(card.element, embed);
    this.#attempts.set(card.browser, this.#attemptsFor(card.browser) + 1);
    embed.start();
  }

  #wants(card) {
    return (
      isCardShowing(card) &&
      !!card.element.querySelector(".zen-media-main-vbox") &&
      this.#isBackground(card.browser) &&
      this.#mayTry(card.browser) &&
      !isVideoElsewhere(card) &&
      hasEligibleVideo(card.browser)
    );
  }

  #isBackground(browser) {
    // docShellIsActive: the visible panel of a split view is not selectedBrowser
    return (
      browser !== gBrowser.selectedBrowser && !browser.docShellIsActive && !!gBrowser.getTabForBrowser(browser)
    );
  }

  #mayTry(browser) {
    return (
      !this.#suppressed.has(browser) &&
      this.#attemptsFor(browser) < MAX_ATTEMPTS &&
      this.#noVideo.get(browser) !== windowIdOf(browser)
    );
  }

  #attemptsFor(browser) {
    return this.#attempts.get(browser) ?? 0;
  }

  #onTabSelect = () => {
    for (const tab of gBrowser.tabs) {
      this.#attempts.delete(tab.linkedBrowser);
    }
    this.sync();
  };

  #onTabClose = event => {
    for (const embed of [...this.#embeds.values()]) {
      if (embed.browser === event.target.linkedBrowser) {
        embed.stop();
      }
    }
  };

  #unload = () => {
    if (this.#unloaded) {
      return;
    }
    this.#unloaded = true;
    this.#observers.forEach(observer => observer.disconnect());
    window.removeEventListener("TabSelect", this.#onTabSelect);
    window.removeEventListener("TabClose", this.#onTabClose);
    window.removeEventListener("unload", this.#unload);
    [...this.#embeds.values()].forEach(embed => embed.stop());
  };
}

// Index in SITES of the tab's site, or -1 (not allowed, or no host: about:blank).
function siteRank(browser) {
  let host;
  try {
    host = browser.currentURI.host.toLowerCase();
  } catch {
    return -1;
  }
  return SITES.findIndex(({ domain }) => host === domain || host.endsWith(`.${domain}`));
}

function windowIdOf(browser) {
  return browser.browsingContext?.currentWindowGlobal?.innerWindowId;
}

function isCardShowing(card) {
  const { element } = card;
  return !card.isSharing && !!card.controller && !element.hidden && !element.matches("[zen-removing], [zen-hiding]");
}

// A real PiP window (or fullscreen) has the video.
function isVideoElsewhere(card) {
  const { browser } = card;
  return hasRealPipWindow(browser) || (card.controller.isBeingUsedInPIPModeOrFullscreen && !shared.owned.has(browser));
}

// ---- Start ----

// Returns false while the toolbar or Zen's media controller is not there yet.
function startPreview() {
  const toolbar = document.getElementById("zen-media-controls-toolbar");
  if (!toolbar || !window.gZenMediaController) {
    return false;
  }
  try {
    shared.handlers = {
      request: handleRequest,
      close: handleClose,
      isVisible: isOwnedCardVisible,
      rememberCard,
    };
    installPipHooks();
    new SidebarPreview(toolbar).start();
  } catch (error) {
    reportError("could not start", error);
  }
  return true;
}

// Sine can run this before the window finished starting: try once more then.
if (!startPreview()) {
  const retry = () => startPreview();
  if (window.delayedStartupPromise) {
    window.delayedStartupPromise.then(retry);
  } else {
    window.addEventListener("load", retry, { once: true });
  }
}
