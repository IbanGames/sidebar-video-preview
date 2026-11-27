# Sidebar Video Preview

A [Sine](https://github.com/CosmoCreeper/Sine) mod for Zen Browser. When a YouTube or Twitch video plays in a tab you are not looking at, its live picture shows in the sidebar media card: full card width, 16:9, rounded corners, above the title and the controls. Click it to jump to that tab. It goes away when you select the tab; if the video is paused it stays, with a still frame.

Only YouTube (`youtube.com` and its subdomains) and Twitch (`twitch.tv` and its subdomains) are previewed, and only one video at a time. YouTube comes first: with a YouTube and a Twitch video both playing in the background only the YouTube one shows; select the YouTube tab and the Twitch one shows, until you leave it. Between two videos of the same site, the card in front of Zen's stack wins. Other sites are never touched.

<!-- screenshot: add one here -->

## Requirements

- Zen Browser 1.24 or newer (written and tested on 1.24.3b).
- Sine installed, with **Allow unsafe JS** turned on in Sine's settings (the mod has a script).

## Install

In Zen, open Settings, then Sine Mods, paste `IbanGames/sidebar-video-preview` into the install box and install. Restart Zen.

### Development install

To work on the mod, install your local checkout into a profile. Needs Python 3.9 or newer. Close Zen first: Sine rewrites `mods.json` when it exits, which would drop the change, so the script refuses to run while Zen seems to be running with that profile (`--force` overrides this):

```
python3 dev/install.py        # Linux, macOS
py dev\install.py             # Windows
```

It reads `theme.json`, copies the files it names into `<profile>/chrome/sine-mods/sidebar-video-preview/` and registers the mod in `mods.json` (backing it up first, only when it changes). Options: `--profile PATH`, `--zen-dir PATH` (the folder with `profiles.ini`), `--dry-run`, `--uninstall`, `--force`. Without `--profile` it picks the default profile from `profiles.ini`. The entry it writes is `theme.json` plus `origin: "local"`, an empty `homepage` and `no-updates`, so Sine never replaces the local copy with the GitHub one. `--uninstall` refuses to remove an entry that was installed through Sine (origin other than `local`) unless you pass `--force`.

## How it works

1. The script picks the one card to preview (allowed site, best priority, then the front card; the sites are the `SITES` list at the top of the script). It reuses Firefox's Picture-in-Picture machinery without opening a window: it asks the playing tab's page for its main video, the same way Zen's card PiP button does.
2. It puts a `<browser>` (the PiP player) in the card, in the same process as the page, and tells it to clone that video there.
3. The card gets `svp-active` and a `.svp-video-container` as the first child of `.zen-media-main-vbox`; clicking the container selects the tab.
4. The CSS lays the container out above the title and controls, grows the card, and reserves the room above the toolbar so the tabs move up.
5. Selecting the tab, the card going away (media ended, tab closed or navigated), or disabling the mod removes the player and stops the cloning.

## Compatibility

Works on Zen's own media card and with the [Zia](https://github.com/z1n-k/zia) theme (it adopts Zia's variables when Zia's player card is present). It does not depend on Zia or on any other mod.

## Known limitations

- **Sites.** The tests serve a local WebM under the YouTube and Twitch host names; the real sites were not tried and MSE streams were not exercised.
- **Untested contexts.** Private windows, container tabs, videos inside iframes (like Zen's own PiP button, it only looks in the top document) and content-process crashes.
- **Media keys.** While embedded, the media is in PiP mode for Firefox, so the media keys / MPRIS may prefer this tab. Not tested.
- **Side effects of the PiP setup.** Each embed calls `notifyUserGestureActivation()` on the source page and records Firefox's PiP-opening telemetry.
- **Leftovers after disabling.** If the mod is disabled while Zen runs, its hooks stay installed until restart (they only pass calls through).
- **Eligibility.** It follows Zen's PiP button: video of 45 s or more, at least 140 px, with audio, visible.
- **One preview.** Only one card has a video at a time, so a card behind never has one (it gets it when the card chosen before goes away).
- **Hover.** Zen and Zia grow the card upward over the tabs while it is hovered; the video moves up with it.
- **Toolbar room.** The room the video takes above the toolbar is computed from the sidebar's width (a percentage margin). It assumes the media bar is as wide as its parent, which it is in Zen 1.24.

## Testing

`dev/test/harness.py` copies your Zen profile to `/tmp`, installs the mod there, and drives a separate Zen instance through Marionette. Needs Python 3.9+, `ffmpeg` and `rsync` (Linux). The profile to copy is `$SVP_SOURCE_PROFILE`, or else the default one detected like `dev/install.py` does; the Zen binary is `$SVP_ZEN_BIN`, or else `zen` / `zen-browser` on `PATH`, or else `/opt/zen-browser-bin/zen`.

```
python3 dev/test/harness.py --headless
SVP_DISABLE_MODS=zia python3 dev/test/harness.py --headless   # without the Zia theme
SVP_SCENARIO=dev/test/scenario-sites.js python3 dev/test/harness.py --headless   # site filter and priority
```

See `dev/test/NOTES.md` for details.

## Releasing

1. Bump `version` and `updatedAt` in `theme.json`. Sine updates users only when the remote `updatedAt` is newer than theirs.
2. `python3 dev/release-check.py` (no placeholders left, files named in `theme.json` exist, `updatedAt` newer than at the last tag).
3. `python3 dev/test/harness.py --headless` must report 0 failed.
4. Tag `vX.Y.Z`, then push `main` and the tag.

## License

MIT, see `LICENSE`.
