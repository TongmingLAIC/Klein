"""Run a page in headless Chrome and read the DOM back.

There is deliberately no CDP client here. The probe/verify stage needs one thing
from a browser — "load this page, let its own JavaScript run, then give me the
DOM" — and `--dump-dom --virtual-time-budget` does exactly that, with no
dependency and no protocol handshake to keep in sync with a Chrome version.

The consequence is that a driver page must be servable from the *same origin* as
the app (so it can include the compiled workflows and reach the DOM). That is
fine for local verification and fixtures; scripting a third-party deployment
still needs CDP, which is the M2 work.
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

RESULT_ID = "__fc_result__"
RESULT_RE = re.compile(
    rf'<pre[^>]*id="{RESULT_ID}"[^>]*>(.*?)</pre>', re.S | re.I
)

IS_WINDOWS = sys.platform == "win32"
IS_MACOS = sys.platform == "darwin"

# Looked up on PATH. Windows resolves these through PATHEXT, so the bare names
# cover chrome.exe / msedge.exe there as well.
PATH_NAMES = (
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
    "chrome", "headless_shell", "msedge",
)

# Where Playwright and Puppeteer unpack the browsers they download. The layout is
# per-platform, and the directory name changes between versions (chrome-linux vs
# chrome-linux64), so every variant is listed instead of being inferred.
PLAYWRIGHT_GLOBS = (
    "chromium-*/chrome-linux/chrome",
    "chromium-*/chrome-linux64/chrome",
    "chromium-*/chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chromium-*/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
    "chromium-*/chrome-win/chrome.exe",
    "chromium-*/chrome-win64/chrome.exe",
    # headless_shell last: it is smaller, but the full build is what the
    # probe/verify stage is validated against.
    "chromium_headless_shell-*/chrome-linux/headless_shell",
    "chromium_headless_shell-*/chrome-linux64/headless_shell",
    "chromium_headless_shell-*/chrome-mac/headless_shell",
    "chromium_headless_shell-*/chrome-mac-arm64/headless_shell",
    "chromium_headless_shell-*/chrome-win/headless_shell.exe",
    "chromium_headless_shell-*/chrome-win64/headless_shell.exe",
)
PUPPETEER_GLOBS = (
    "chrome/*/chrome-linux64/chrome",
    "chrome/*/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome/*/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome/*/chrome-win64/chrome.exe",
    "chrome/*/chrome-win32/chrome.exe",
)


class BrowserUnavailable(RuntimeError):
    """No Chrome/Chromium binary could be found."""


def _cache_roots() -> list[Path]:
    """Per-user browser download caches, in the layout this platform uses."""
    home = Path.home()
    if IS_WINDOWS:
        local = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")
        roots = [local / "ms-playwright", local / "puppeteer"]
    elif IS_MACOS:
        roots = [home / "Library" / "Caches" / "ms-playwright",
                 home / ".cache" / "puppeteer"]
    else:
        roots = [home / ".cache" / "ms-playwright", home / ".cache" / "puppeteer"]
    override = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if override:
        roots.insert(0, Path(override))
    return roots


def _installed_browsers() -> list[str]:
    """System-wide installs, which on mac/Windows never show up on PATH."""
    if IS_WINDOWS:
        bases = [os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"),
                 os.environ.get("LOCALAPPDATA")]
        rels = [
            r"Google\Chrome\Application\chrome.exe",
            r"Google\Chrome Beta\Application\chrome.exe",
            r"Chromium\Application\chrome.exe",
            r"Microsoft\Edge\Application\msedge.exe",
        ]
    elif IS_MACOS:
        bases = ["/Applications", str(Path.home() / "Applications")]
        rels = [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "Chromium.app/Contents/MacOS/Chromium",
            "Brave Browser.app/Contents/MacOS/Brave Browser",
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
    else:
        return []
    return [str(Path(base) / rel) for base in bases if base for rel in rels]


def _is_executable(path: Path) -> bool:
    # Windows has no execute bit, so existence is the whole test there.
    return path.is_file() and (IS_WINDOWS or os.access(path, os.X_OK))


def find_chrome(explicit: str | None = None) -> str:
    """Explicit binary/environment first, then PATH, installs and download caches."""
    explicit = explicit or os.environ.get('FCOMPILER_CHROME_BIN')
    if explicit:
        if Path(explicit).exists():
            return explicit
        raise BrowserUnavailable(f"指定的浏览器不存在：{explicit}")
    for name in PATH_NAMES:
        found = shutil.which(name)
        if found:
            return found
    for candidate in _installed_browsers():
        if Path(candidate).exists():
            return candidate
    for cache in _cache_roots():
        if not cache.exists():
            continue
        for pattern in PLAYWRIGHT_GLOBS + PUPPETEER_GLOBS:
            for candidate in sorted(cache.glob(pattern), reverse=True):
                if _is_executable(candidate):
                    return str(candidate)
    raise BrowserUnavailable(
        "找不到 Chrome/Chromium；用 --chrome 指定，或安装 playwright 的 chromium"
    )


def dump_dom(
    url: str,
    *,
    chrome: str | None = None,
    virtual_time_ms: int = 8000,
    timeout_s: float = 60.0,
    extra_args: tuple[str, ...] = (),
) -> str:
    """Load `url`, let its timers/network run for `virtual_time_ms`, return the DOM."""
    binary = find_chrome(chrome)
    # A throwaway profile keeps this launch out of the desktop browser's session.
    # Without it, a Chrome already running on a developer's mac/Windows box
    # absorbs the command, prints nothing, and the run fails with an empty DOM.
    profile = tempfile.mkdtemp(prefix="fcompiler-chrome-")
    # `--headless` (legacy), not `--headless=new`: on older Chromium builds
    # the new headless mode can exit 21 without loading the URL.
    args = [
        binary, "--headless", "--no-sandbox", "--disable-gpu",
        "--disable-dev-shm-usage", "--disable-dbus", "--hide-scrollbars",
        f"--user-data-dir={profile}",
        f"--virtual-time-budget={int(virtual_time_ms)}",
        "--dump-dom", url, *extra_args,
    ]
    try:
        try:
            proc = subprocess.run(
                args, capture_output=True, text=True,
                # Chrome dumps UTF-8; decoding with the locale codec would mangle
                # it on a non-UTF-8 Windows console.
                encoding="utf-8", errors="replace", timeout=timeout_s,
            )
        except subprocess.TimeoutExpired as exc:
            raise TimeoutError(f"浏览器在 {timeout_s}s 内没有返回 {url}") from exc
        if proc.returncode != 0 and not proc.stdout.strip():
            raise RuntimeError(
                f"浏览器退出码 {proc.returncode}：{(proc.stderr or '').strip()[:400]}"
            )
        return proc.stdout
    finally:
        # Best effort: on Windows Chrome's helper processes can hold the profile
        # directory for a moment after the parent exits.
        shutil.rmtree(profile, ignore_errors=True)


def parse_result(dom: str) -> dict:
    """Pull the driver's JSON verdict out of the dumped DOM."""
    match = RESULT_RE.search(dom)
    if not match:
        raise ValueError(
            f"页面里没有 #{RESULT_ID}（驱动页没加载，或工作流在写出结果前就崩溃了）"
        )
    raw = html.unescape(match.group(1)).strip()
    if not raw:
        raise ValueError("结果节点是空的：工作流启动了但没有写回任何内容")
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"结果不是 JSON：{raw[:200]!r}") from exc


def run_driver(url: str, **kwargs) -> dict:
    """Convenience: dump the DOM of a driver page and decode its verdict."""
    return parse_result(dump_dom(url, **kwargs))
