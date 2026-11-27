#!/usr/bin/env python3
"""Local development installer for the "Sidebar Video Preview" Sine mod (Zen Browser).

    python3 dev/install.py [--profile PATH] [--zen-dir PATH] [--uninstall] [--dry-run] [--force]

Users install the mod from GitHub through Sine; this script is for working on
it. It copies the files named in ../theme.json (the style and the scripts) into
<profile>/chrome/sine-mods/<id>/ and registers the mod in
<profile>/chrome/sine-mods/mods.json, the way Sine's own local mods are
registered. theme.json is the single source of truth for the id, name,
description, author, version, style and scripts. Python 3.9+ standard library
only; works on Linux, Windows and macOS.

Without --profile, the default profile is read from profiles.ini. Folders that
are tried (the first one holding a profiles.ini with a Sine profile wins):

    Linux    ~/.config/zen   ~/.zen   ~/.var/app/app.zen_browser.zen/.zen
             ~/.var/app/app.zen_browser.zen/config/zen   (Flatpak)
    Windows  %APPDATA%\\zen
    macOS    ~/Library/Application Support/zen

--zen-dir replaces that list with one folder (the one holding profiles.ini).
"""

from __future__ import annotations

import argparse
import configparser
import datetime
import json
import os
import platform
import shutil
import sys
from pathlib import Path
from typing import Any, NoReturn, Optional

ROOT = Path(__file__).resolve().parent.parent
THEME_FILE = ROOT / "theme.json"
# Fields that override theme.json in a local install. theme.json now has a real
# homepage, but a LOCAL install keeps it empty (and no-updates on) so Sine never
# auto-updates the mod from GitHub over the development copy.
LOCAL_FIELDS: dict[str, Any] = {"homepage": "", "no-updates": True, "origin": "local"}
SINE_DIR = Path("chrome") / "sine-mods"
MODS_JSON = "mods.json"


# ---------------------------------------------------------------- profile lookup

def default_zen_dirs(system: Optional[str] = None, env: Optional[dict[str, str]] = None,
                     home: Optional[Path] = None) -> list[Path]:
    """Folders that may hold Zen's profiles.ini, most likely first."""
    system = system or platform.system()
    env = os.environ if env is None else env
    home = Path(home) if home else Path.home()
    if system == "Windows":
        appdata = env.get("APPDATA")
        base = Path(appdata) if appdata else home / "AppData" / "Roaming"
        return [base / "zen"]
    if system == "Darwin":
        return [home / "Library" / "Application Support" / "zen"]
    config = Path(env.get("XDG_CONFIG_HOME") or home / ".config")
    flatpak = home / ".var" / "app" / "app.zen_browser.zen"
    return [config / "zen", home / ".zen", flatpak / ".zen", flatpak / "config" / "zen"]


def _resolve(base: Path, value: str, is_relative: bool) -> Path:
    value = value.strip()
    if is_relative:
        # profiles.ini always uses "/" (also on Windows), tolerate a stray "\".
        return base.joinpath(*[p for p in value.replace("\\", "/").split("/") if p])
    return Path(value)


def read_profiles_ini(zen_dir: Path) -> tuple[list[Path], Optional[Path]]:
    """Return (install_defaults, flagged_default) from <zen_dir>/profiles.ini.

    install_defaults: profile folders named by [Install<hash>] Default=, the
    ones Zen actually starts with. flagged_default: the [ProfileN] with
    Default=1, used when there is no [Install...] section. Either may be empty.
    """
    ini = zen_dir / "profiles.ini"
    if not ini.is_file():
        return [], None
    parser = configparser.RawConfigParser(strict=False)
    parser.optionxform = str  # keep keys case-sensitive
    try:
        parser.read(ini, encoding="utf-8-sig")  # tolerate a BOM
    except (configparser.Error, OSError, UnicodeDecodeError) as error:
        fail(f"cannot read {ini}: {error}")

    installs = []
    flagged = None
    for name in parser.sections():
        section = parser[name]
        if name.startswith("Install"):
            value = section.get("Default")
            if value:
                # [Install] paths are written relative to the profiles.ini folder.
                installs.append(_resolve(zen_dir, value, not Path(value).is_absolute()))
        elif name.startswith("Profile") and section.get("Default", "0").strip() == "1":
            value = section.get("Path")
            if value and flagged is None:
                flagged = _resolve(zen_dir, value, section.get("IsRelative", "1").strip() == "1")
    return installs, flagged


def has_sine(profile: Path) -> bool:
    return (profile / "chrome" / "sine-mods" / "mods.json").is_file()


def detect_profile(zen_dirs: list[Path]) -> Path:
    """Pick the profile Zen uses. Exits with an error if there is none or it is ambiguous."""
    found = []
    for zen_dir in zen_dirs:
        installs, flagged = read_profiles_ini(zen_dir)
        for path in installs or ([flagged] if flagged else []):
            if path.is_dir() and path not in found:
                found.append(path)
    if not found:
        tried = "\n  ".join(str(d / "profiles.ini") for d in zen_dirs)
        fail(f"no Zen profile found. Looked for:\n  {tried}\nUse --profile PATH or --zen-dir PATH.")
    with_sine = [p for p in found if has_sine(p)]
    if len(with_sine) > 1:
        listing = "\n  ".join(str(p) for p in with_sine)
        fail(f"several Zen profiles have Sine, say which with --profile:\n  {listing}")
    return (with_sine or found)[0]


# ---------------------------------------------------------------- helpers

def fail(message: str) -> NoReturn:
    print(f"error: {message}", file=sys.stderr)
    raise SystemExit(1)


def zen_is_running(profile: Path) -> bool:
    """Best effort: True if a Zen process seems to hold this profile open."""
    try:
        if os.name == "nt":
            lock = profile / "parent.lock"
            if lock.exists():
                try:
                    with open(lock, "r+b"):
                        return False
                except OSError:
                    return True  # Zen holds parent.lock with an exclusive lock
            return False
        lock = profile / "lock"  # symlink "<ip>:+<pid>" while Zen runs (dangling)
        if os.path.lexists(lock):
            try:
                pid = int(os.readlink(lock).rsplit("+", 1)[1])
                os.kill(pid, 0)
                return True
            except PermissionError:
                return True  # EPERM: the process exists, it is just not ours
            except (OSError, ValueError, IndexError):
                pass  # unreadable or the process is gone: stale
        parentlock = profile / ".parentlock"
        if parentlock.exists():
            import fcntl
            with open(parentlock, "rb") as handle:
                try:
                    fcntl.lockf(handle, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except OSError:
                    return True
    except Exception:
        pass
    return False


def write_file_atomic(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)  # only still there if something failed


def write_json_atomic(path: Path, data: Any) -> None:
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    write_file_atomic(path, text.encode("utf-8"))


def backup_mods_json(mods_json: Path) -> Path:
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    backup = mods_json.with_name(f"mods.json.bak-{stamp}")
    counter = 1
    while backup.exists():  # never overwrite an existing backup
        backup = mods_json.with_name(f"mods.json.bak-{stamp}-{counter}")
        counter += 1
    shutil.copy2(mods_json, backup)
    return backup


def say(dry_run: bool, text: str) -> None:
    print(("[dry-run] would " if dry_run else "") + text)


def load_theme() -> dict[str, Any]:
    """Read theme.json from the repo root."""
    try:
        return json.loads(THEME_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        fail(f"cannot read {THEME_FILE}: {error}")


def files_to_copy(theme: dict[str, Any]) -> list[str]:
    """Names (relative to the repo root and to the mod folder) of the files theme.json uses."""
    names = list(theme.get("scripts", {}))
    style = theme.get("style")
    chrome = style.get("chrome") if isinstance(style, dict) else style
    if chrome:
        names.append(chrome)
    return names


def mod_entry(theme: dict[str, Any], existing: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """The mods.json entry for this mod: theme.json as is, plus the local-only fields."""
    entry = {**theme, **LOCAL_FIELDS, "enabled": True}
    if existing and "enabled" in existing:
        entry["enabled"] = existing["enabled"]  # keep what the user chose in Sine
    return entry


# ---------------------------------------------------------------- install / uninstall

def read_registry(mods_json: Path) -> dict[str, Any]:
    try:
        registry = json.loads(mods_json.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        fail(f"cannot read {mods_json}: {error}")
    if not isinstance(registry, dict):
        fail(f"{mods_json} is not a JSON object, refusing to touch it")
    return registry


def sync_files(theme: dict[str, Any], mod_dir: Path, dry_run: bool) -> bool:
    """Copy the files theme.json names into the mod folder. True if any changed."""
    changed = False
    for name in files_to_copy(theme):
        source = ROOT / name
        if not source.is_file():
            fail(f"missing source file {source}")
        data = source.read_bytes()
        target = mod_dir / name
        if target.is_file() and target.read_bytes() == data:
            continue
        changed = True
        say(dry_run, f"{'update' if target.exists() else 'copy'} {name} -> {target}")
        if not dry_run:
            write_file_atomic(target, data)
    return changed


def save_registry(mods_json: Path, registry: dict[str, Any]) -> None:
    backup = backup_mods_json(mods_json)
    print(f"backup of {MODS_JSON}: {backup}")
    write_json_atomic(mods_json, registry)


def report(changed: bool, dry_run: bool, nothing_to_do: str) -> None:
    if not changed:
        print(nothing_to_do)
    elif not dry_run:
        print("done")


def install(profile: Path, dry_run: bool) -> bool:
    theme = load_theme()
    mod_id = theme["id"]
    mods_json = profile / SINE_DIR / MODS_JSON
    registry = read_registry(mods_json)  # validate before copying anything
    existing = registry.get(mod_id)
    if existing is not None and not isinstance(existing, dict):
        fail(f"the \"{mod_id}\" entry in {mods_json} is not an object, refusing to touch it")

    changed = sync_files(theme, profile / SINE_DIR / mod_id, dry_run)

    entry = mod_entry(theme, existing)
    if existing != entry:
        changed = True
        say(dry_run, f"{'update' if mod_id in registry else 'add'} the \"{mod_id}\" entry in {mods_json}")
        if not dry_run:
            registry[mod_id] = entry
            save_registry(mods_json, registry)

    report(changed, dry_run, "already installed and up to date, nothing changed")
    return changed


def uninstall(profile: Path, dry_run: bool, force: bool) -> bool:
    mod_id = load_theme()["id"]
    mod_dir = profile / SINE_DIR / mod_id
    mods_json = profile / SINE_DIR / MODS_JSON
    registry = read_registry(mods_json)
    entry = registry.get(mod_id)
    if isinstance(entry, dict) and entry.get("origin") != LOCAL_FIELDS["origin"] and not force:
        fail(
            f"the \"{mod_id}\" entry has origin \"{entry.get('origin')}\", so it was installed "
            "through Sine, not by this script. Remove it from Sine's settings, or use --force to remove it here."
        )
    changed = False

    if mod_dir.exists():
        changed = True
        say(dry_run, f"remove {mod_dir}")
        if not dry_run:
            shutil.rmtree(mod_dir)

    if mod_id in registry:
        changed = True
        say(dry_run, f"remove the \"{mod_id}\" entry from {mods_json}")
        if not dry_run:
            del registry[mod_id]
            save_registry(mods_json, registry)

    report(changed, dry_run, "not installed, nothing changed")
    return changed


# ---------------------------------------------------------------- command line

def parse_args(argv: Optional[list[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Install the Sidebar Video Preview mod into a Zen profile.")
    parser.add_argument("--profile", type=Path, help="Zen profile folder (default: read from profiles.ini)")
    parser.add_argument("--zen-dir", type=Path, help="folder holding profiles.ini, instead of the usual places")
    parser.add_argument("--uninstall", action="store_true", help="remove the mod and its mods.json entry")
    parser.add_argument("--dry-run", action="store_true", help="show what would change, change nothing")
    parser.add_argument("--force", action="store_true",
                        help="go ahead although Zen seems to be running, or when uninstalling an entry that "
                             "was installed through Sine")
    return parser.parse_args(argv)


def choose_profile(args: argparse.Namespace) -> Path:
    if args.profile:
        profile = args.profile.expanduser().resolve()
        if not profile.is_dir():
            fail(f"{profile} is not a folder")
        return profile
    return detect_profile([args.zen_dir.expanduser()] if args.zen_dir else default_zen_dirs())


def check_not_running(profile: Path, args: argparse.Namespace) -> None:
    if not zen_is_running(profile):
        return
    message = (
        "Zen seems to be running with this profile. Sine rewrites mods.json when it exits, "
        "which would undo this change: close Zen first"
    )
    if args.force:
        print(f"warning: {message} (continuing because of --force).", file=sys.stderr)
    elif args.dry_run:
        print(f"warning: {message}.", file=sys.stderr)
    else:
        fail(f"{message}, or use --force.")


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    profile = choose_profile(args)
    print(f"profile: {profile}")

    if not has_sine(profile):
        fail(
            f"{profile / SINE_DIR / MODS_JSON} does not exist: Sine is not installed in this "
            "profile. Install Sine first (https://github.com/CosmoCreeper/Sine), start Zen once, then run this again."
        )
    check_not_running(profile, args)

    if args.uninstall:
        changed = uninstall(profile, args.dry_run, args.force)
    else:
        changed = install(profile, args.dry_run)
    if changed and not args.dry_run:
        print("Restart Zen (all windows) for the change to take effect.")
        if not args.uninstall:
            print('Sine needs "Allow unsafe JS" on in its settings for local mods with scripts.')
    return 0


if __name__ == "__main__":
    sys.exit(main())
