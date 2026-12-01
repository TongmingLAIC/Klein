"""Log in the way the application defines, not the way the caller guesses.

An application records how it logs in: `features.json` has a `setup` block
with the login URL, the credential selectors, the submit selector and what the
URL looks like afterwards. Reading it means the compiler needs no bespoke
per-app knowledge — and no hand-captured session cookie.

Two forms are supported here:

* **form login** — fill the fields and submit;
* **injected session** — `cookies`/`local_storage` values, which the caller
  supplies; there is nothing to drive, only something to verify.
"""

from __future__ import annotations

import time
from typing import Any

from .cdp import CDP, WebSocketError


class LoginFailed(RuntimeError):
    """The application did not reach the signed-in state."""


def _first_present(cdp: CDP, selectors: list[str], timeout_s: float) -> str | None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        for selector in selectors:
            try:
                found = cdp.evaluate(
                    f"!!document.querySelector({selector!r})")
            except WebSocketError:
                found = False
            if found:
                return selector
        time.sleep(0.1)
    return None


def _set_value(cdp: CDP, selector: str, value: str) -> None:
    cdp.evaluate(f"""(function () {{
      var el = document.querySelector({selector!r});
      if (!el) return false;
      var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, "value");
      if (setter && setter.set) setter.set.call(el, {value!r}); else el.value = {value!r};
      el.dispatchEvent(new Event("input", {{ bubbles: true }}));
      el.dispatchEvent(new Event("change", {{ bubbles: true }}));
      return true;
    }})()""")


def _wait_signed_in(cdp: CDP, login_url: str, success_contains: str,
                    timeout_s: float) -> bool:
    """Signed in = the URL left the login page *and* matches what the app promised.

    One warning applies here: `success_url_contains` set to something the
    login page also matches turns every failed login into a pass.
    """
    login_path = login_url.split("?")[0]
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            current = cdp.evaluate("location.href") or ""
        except WebSocketError:
            current = ""
        if current and current.split("?")[0] != login_path:
            if not success_contains or success_contains in current:
                return True
        time.sleep(0.2)
    return False


def login_with_setup(
    cdp: CDP,
    setup: dict[str, Any],
    *,
    username: str,
    password: str,
    timeout_s: float = 25.0,
) -> dict[str, Any]:
    """Drive the app's own login form. Returns a small report."""
    login_url = str(setup.get("login_url") or "")
    if not login_url:
        raise LoginFailed("setup 块里没有 login_url")
    username_selectors = list(setup.get("username_selector") or ["input[type='email']"])
    password_selectors = list(setup.get("password_selector") or ["input[type='password']"])
    submit_selectors = list(setup.get("submit_selector") or ["button[type='submit']"])
    success_contains = str(setup.get("success_url_contains") or "")

    cdp.call("Page.navigate", {"url": login_url}, timeout=20)
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            if cdp.evaluate("document.readyState") == "complete":
                break
        except WebSocketError:
            pass
        time.sleep(0.1)

    user_selector = _first_present(cdp, username_selectors, min(10.0, timeout_s))
    if user_selector is None:
        raise LoginFailed(f"登录页没有匹配到用户名输入框：{username_selectors}")
    _set_value(cdp, user_selector, username)

    password_selector = _first_present(cdp, password_selectors, 5.0)
    if password_selector is None:
        raise LoginFailed(f"登录页没有匹配到密码输入框：{password_selectors}")
    _set_value(cdp, password_selector, password)

    submit_selector = _first_present(cdp, submit_selectors, 5.0)
    if submit_selector is None:
        raise LoginFailed(f"登录页没有匹配到提交按钮：{submit_selectors}")
    cdp.evaluate(f"""document.querySelector({submit_selector!r}).click()""")

    if not _wait_signed_in(cdp, login_url, success_contains, timeout_s):
        raise LoginFailed(
            f"提交后没有离开登录页（期望 URL 含 {success_contains!r}）——"
            "凭据错误，或 success_url_contains 与登录页也匹配"
        )
    return {
        "logged_in": True,
        "username_selector": user_selector,
        "password_selector": password_selector,
        "submit_selector": submit_selector,
        "url": cdp.evaluate("location.href"),
    }
