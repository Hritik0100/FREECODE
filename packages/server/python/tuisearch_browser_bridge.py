#!/usr/bin/env python3
"""Local browser-use bridge for FREECODE.

Speaks newline-delimited JSON on stdin/stdout. No Browser Use Cloud key, no
gateway model: the browser is a persistent local Chrome profile and the LLM is
one of the provider keys already configured in FREECODE.
"""

import asyncio
import base64
import json
import os
import sys
import threading
import time
import traceback
import urllib.request
from pathlib import Path

os.environ.setdefault("BROWSER_USE_API_KEY", "")
os.environ.setdefault("BROWSER_USE_AUTO_LOGIN", "false")
os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")

from browser_use import Agent, Browser, ChatAnthropic, ChatOpenAI, Tools  # noqa: E402
from browser_use import ActionResult  # noqa: E402

WRITE_LOCK = threading.Lock()
BROWSER = None
HELPERS = None
PROFILE = ""
AGENT = None
# Set when the bridge is driving a Chrome it did not start (the user's own
# browser). Such a browser must never be closed by this process.
ATTACHED = False
CDP_URL = ""
HANDOFF = {"event": None, "answer": True}
TASKS = {}

DEFAULT_PROFILE = os.path.join(
    os.path.expanduser("~"), ".config", "freecode", "coding", "automation-browser-profile"
)
DEFAULT_STATE = os.path.join(
    os.path.expanduser("~"), ".config", "freecode", "coding", "automation-browser-state.json"
)


def env_any(*names, default=""):
    for name in names:
        value = os.environ.get(name)
        if value:
            return value
    return default


def emit(payload):
    line = json.dumps(payload, default=str, ensure_ascii=False)
    with WRITE_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def fail(message):
    return {"success": False, "error": str(message)}


def ok(data=None):
    return {"success": True, "data": data or {}}


class BridgeError(Exception):
    pass


def live_cdp_url(profile: str):
    """Reattach to an already-open agent browser after a backend/bridge restart."""
    port_file = Path(profile) / "DevToolsActivePort"
    try:
        port = port_file.read_text(encoding="utf8").splitlines()[0].strip()
        if not port.isdigit():
            return None
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as response:
            if response.status == 200:
                return f"http://127.0.0.1:{port}"
    except Exception:
        return None
    return None


def set_helpers_from_env(env):
    for key, value in env.items():
        if isinstance(value, str):
            os.environ[key] = value
    # helpers reads BU_NAME at import time, so import only after start().
    from browser_harness import helpers

    helpers.DEFAULT_IPC_RESPONSE_TIMEOUT_SECONDS = 30
    # Default arguments were bound at import time; wrap both primitives so every
    # helper gets the longer bridge timeout, including page_info and page loads.
    original_send = helpers._send

    def send_with_timeout(req, response_timeout=30):
        return original_send(req, response_timeout=response_timeout)

    helpers._send = send_with_timeout
    original_cdp = helpers.cdp

    def cdp_with_timeout(method, session_id=None, _response_timeout=30, **params):
        return original_cdp(method, session_id=session_id, _response_timeout=_response_timeout, **params)

    helpers.cdp = cdp_with_timeout
    return helpers


async def ensure_browser(profile=None):
    global BROWSER, HELPERS, PROFILE, ATTACHED, CDP_URL
    if BROWSER is not None:
        return HELPERS
    profile = profile or env_any("FREECODE_BROWSER_PROFILE", "TUISEARCH_BROWSER_PROFILE", default=DEFAULT_PROFILE)
    Path(profile).mkdir(parents=True, exist_ok=True)
    PROFILE = profile
    # "Use my browser": the user points FREECODE_BROWSER_CDP at their own
    # running Chrome (--remote-debugging-port). Attach instead of launching, and
    # never fall back silently: they asked for that specific browser.
    requested = env_any("FREECODE_BROWSER_CDP", "TUISEARCH_BROWSER_CDP").strip()
    cdp_url = requested or live_cdp_url(profile)
    try:
        if cdp_url:
            browser = Browser(cdp_url=cdp_url, keep_alive=True)
            env = await browser.start()
            helpers = set_helpers_from_env(env)
            attached = True
            ATTACHED = True
            CDP_URL = cdp_url
        else:
            raise BridgeError("no live browser to attach to")
    except Exception as exc:
        if requested:
            BROWSER = None
            HELPERS = None
            ATTACHED = False
            raise BridgeError(
                f"could not attach to the user's browser at {requested}: {exc}. "
                "Start Chrome with --remote-debugging-port=9222 --user-data-dir=<profile> first."
            )
        cdp_url = None
        # FREECODE shows this browser inside its own pane, so it stays headless by
        # default; set FREECODE_BROWSER_HEADLESS=0 to also open a real window.
        headless = env_any("FREECODE_BROWSER_HEADLESS", "TUISEARCH_BROWSER_HEADLESS", default="1") != "0"
        browser = Browser("chromium", user_data_dir=profile, headless=headless, keep_alive=True)
        env = await browser.start()
        helpers = set_helpers_from_env(env)
        attached = False
        ATTACHED = False
        try:
            CDP_URL = live_cdp_url(profile) or ""
        except Exception:
            CDP_URL = ""
    BROWSER = browser
    HELPERS = helpers
    ATTACHED = attached
    HELPERS.ensure_real_tab()
    import_cookie_state()
    emit(
        {
            "type": "event",
            "event": "ready",
            "profile": profile,
            "attached": attached,
            "cdp": bool(CDP_URL),
        }
    )
    return HELPERS


def cookie_key(cookie):
    return (
        str(cookie.get("name", "")),
        str(cookie.get("domain", "")),
        str(cookie.get("path", "/")),
    )


def import_cookie_state(state_file=None):
    """Restore session cookies that a previous bridge could not write to disk."""
    state_file = state_file or env_any("FREECODE_BROWSER_STATE", "TUISEARCH_BROWSER_STATE", default=DEFAULT_STATE)
    try:
        payload = json.loads(Path(state_file).read_text(encoding="utf8"))
        saved = payload.get("cookies", []) if isinstance(payload, dict) else []
    except Exception:
        return 0
    if not saved:
        return 0
    try:
        existing = {
            cookie_key(c) for c in HELPERS.cdp("Network.getCookies", _response_timeout=10).get("cookies", [])
        }
    except Exception:
        return 0
    imported = 0
    for cookie in saved:
        if not isinstance(cookie, dict) or cookie_key(cookie) in existing:
            continue
        params = {
            "name": str(cookie.get("name", "")),
            "value": str(cookie.get("value", "")),
            "domain": str(cookie.get("domain", "")),
            "path": str(cookie.get("path", "/") or "/"),
        }
        for key in ("secure", "httpOnly"):
            if key in cookie:
                params[key] = bool(cookie[key])
        if cookie.get("expires") is not None:
            params["expires"] = float(cookie["expires"])
        same_site = cookie.get("sameSite")
        if same_site in ("None", "Lax", "Strict"):
            params["sameSite"] = same_site
        try:
            result = HELPERS.cdp("Network.setCookie", _response_timeout=10, **params)
            if result.get("success"):
                imported += 1
        except Exception:
            continue
    if imported:
        emit({"type": "event", "event": "cookies_imported", "count": imported})
    return imported


def save_cookie_state(state_file=None):
    """Keep both persistent and session cookies available after an app restart."""
    if HELPERS is None:
        return 0
    state_file = Path(state_file or env_any("FREECODE_BROWSER_STATE", "TUISEARCH_BROWSER_STATE", default=DEFAULT_STATE))
    try:
        cookies = HELPERS.cdp("Network.getCookies", _response_timeout=10).get("cookies", [])
    except Exception:
        return 0
    try:
        state_file.parent.mkdir(parents=True, exist_ok=True)
        temp = state_file.with_suffix(state_file.suffix + ".tmp")
        temp.write_text(json.dumps({"version": 1, "cookies": cookies}, indent=2) + "\n", encoding="utf8")
        temp.replace(state_file)
        try:
            state_file.chmod(0o600)
        except Exception:
            pass
    except Exception:
        return 0
    return len(cookies)


def js_value(expression, timeout=30):
    result = HELPERS.cdp(
        "Runtime.evaluate",
        expression=expression,
        returnByValue=True,
        awaitPromise=True,
        _response_timeout=timeout,
    )
    if "exceptionDetails" in result:
        detail = result["exceptionDetails"]
        raise BridgeError(str(detail.get("text") or detail.get("exception", {}).get("description") or "evaluation failed"))
    return result.get("result", {}).get("value")


# @e refs are implemented as a temporary data attribute. Snapshot assigns them
# to interactive/visible elements; the rest of the actions resolve @eN to a CSS
# selector. This keeps the existing browser tool API stable while using CDP.
REF_JS = """
(() => {
  const all = [...document.querySelectorAll('*')];
  all.forEach(el => { if (el.hasAttribute('data-bu-ref')) el.removeAttribute('data-bu-ref'); });
  const seen = new Set();
  const candidates = all.filter(el => {
    const tag = el.tagName.toLowerCase();
    const interactive = ['a','button','input','select','textarea','label','option'].includes(tag)
      || el.isContentEditable || el.hasAttribute('role') || el.onclick;
    const heading = ['h1','h2','h3','h4','h5','h6'].includes(tag);
    if (!interactive && !heading) return false;
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  });
  const out = [];
  for (const el of candidates) {
    const ref = 'e' + (out.length + 1);
    el.setAttribute('data-bu-ref', ref);
    const r = el.getBoundingClientRect();
    const text = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim().replace(/\\s+/g, ' ').slice(0, 100);
    out.push({
      ref, tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      name: text,
      type: el.getAttribute('type') || '',
      href: el.getAttribute('href') || '',
      placeholder: el.getAttribute('placeholder') || '',
      x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
    });
  }
  return out;
})()
"""


def resolve_selector(selector):
    s = str(selector or "").strip()
    if s.startswith("@e") and s[2:].isdigit():
        return f'[data-bu-ref="{s[1:]}"]'
    return s


def format_snapshot(rows, selector=None):
    lines = []
    for row in rows or []:
        if selector and selector not in (row.get("ref"), row.get("tag"), row.get("name")):
            continue
        bits = [f"@{row.get('ref', '?')}", row.get("tag", "?")]
        if row.get("role"):
            bits.append(f"role={row['role']}")
        if row.get("type"):
            bits.append(f"type={row['type']}")
        if row.get("name"):
            bits.append(f'"{row["name"]}"')
        if row.get("href"):
            bits.append(f"href={row['href']}")
        if row.get("placeholder"):
            bits.append(f"placeholder={row['placeholder']}")
        lines.append(" ".join(bits))
    return "\n".join(lines) or "(no interactive elements)"


def element_box(selector):
    sel = resolve_selector(selector)
    expr = f"""(() => {{
      const el = document.querySelector({json.dumps(sel)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {{x: r.x + r.width/2, y: r.y + r.height/2, width: r.width, height: r.height}};
    }})()"""
    return js_value(expr)


def action_open(args):
    if args:
        HELPERS.cdp("Page.navigate", url=args[0], _response_timeout=30)
        HELPERS.wait_for_load(15)
        info = HELPERS.page_info()
        return {"url": info.get("url", args[0]), "title": info.get("title", "")}
    HELPERS.ensure_real_tab()
    return {"opened": True}


def action_get(args):
    if not args:
        raise BridgeError("get needs a field")
    field = args[0]
    if field == "url":
        return {"url": HELPERS.page_info().get("url", "")}
    if field == "title":
        return {"title": HELPERS.page_info().get("title", "")}
    if field == "text":
        sel = resolve_selector(args[1]) if len(args) > 1 else "body"
        return {"text": js_value(f"document.querySelector({json.dumps(sel)})?.innerText || ''") or ""}
    if field == "html":
        sel = resolve_selector(args[1]) if len(args) > 1 else "body"
        return {"html": js_value(f"document.querySelector({json.dumps(sel)})?.outerHTML || ''") or ""}
    if field == "value":
        sel = resolve_selector(args[1])
        return {"value": js_value(f"document.querySelector({json.dumps(sel)})?.value ?? ''")}
    if field == "count":
        sel = resolve_selector(args[1])
        return {"count": js_value(f"document.querySelectorAll({json.dumps(sel)}).length")}
    if field == "box":
        return {"box": element_box(args[1])}
    if field == "styles":
        sel = resolve_selector(args[1])
        expr = f"""(() => {{
          const el = document.querySelector({json.dumps(sel)}); if (!el) return {{}};
          const s = getComputedStyle(el);
          return {{display:s.display, visibility:s.visibility, color:s.color, background:s.backgroundColor,
                   font:s.fontFamily, fontSize:s.fontSize, opacity:s.opacity}};
        }})()"""
        return {"styles": js_value(expr)}
    if field == "attr" and len(args) >= 3:
        sel, name = resolve_selector(args[1]), args[2]
        return {"value": js_value(f"document.querySelector({json.dumps(sel)})?.getAttribute({json.dumps(name)}) ?? null")}
    raise BridgeError(f"unknown get field: {field}")


def action_snapshot(args):
    rows = js_value(REF_JS) or []
    selector = None
    if "-s" in args:
        i = args.index("-s")
        selector = args[i + 1] if i + 1 < len(args) else None
    info = HELPERS.page_info()
    return {"snapshot": format_snapshot(rows, selector), "origin": info.get("url", "")}


def action_click(args, clicks=1):
    selector = resolve_selector(args[0])
    box = element_box(selector)
    if box and box.get("width") and box.get("height"):
        HELPERS.click_at_xy(int(box["x"]), int(box["y"]), clicks=clicks)
    else:
        js_value(f"document.querySelector({json.dumps(selector)})?.click()")
    return {"clicked": selector, "clicks": clicks}


def action_fill(args, clear=True):
    selector, text = resolve_selector(args[0]), args[1] if len(args) > 1 else ""
    if selector.startswith('[data-bu-ref="'):
        expr = f"""(() => {{
          const el = document.querySelector({json.dumps(selector)}); if (!el) return false;
          el.focus();
          {'' if not clear else 'if ("value" in el) el.value = "";'}
          if ("value" in el) el.value = {json.dumps(text)};
          el.dispatchEvent(new Event('input', {{bubbles:true}}));
          el.dispatchEvent(new Event('change', {{bubbles:true}}));
          return true;
        }})()"""
        if not js_value(expr):
            raise BridgeError(f"element not found: {selector}")
    else:
        HELPERS.fill_input(selector, text, clear_first=clear)
    return {"filled": selector}


def action_press(args):
    key = args[0] if args else ""
    HELPERS.press_key(key)
    return {"pressed": key}


def action_select(args):
    selector, value = resolve_selector(args[0]), args[1] if len(args) > 1 else ""
    expr = f"""(() => {{
      const el = document.querySelector({json.dumps(selector)}); if (!el) return false;
      el.value = {json.dumps(value)};
      el.dispatchEvent(new Event('input', {{bubbles:true}}));
      el.dispatchEvent(new Event('change', {{bubbles:true}}));
      return true;
    }})()"""
    if not js_value(expr):
        raise BridgeError(f"element not found: {selector}")
    return {"selected": value}


def action_scroll(args):
    direction = args[0] if args else "down"
    amount = int(args[1]) if len(args) > 1 and str(args[1]).lstrip("-").isdigit() else 600
    info = HELPERS.page_info()
    size = js_value("({w: innerWidth, h: innerHeight})") or {"w": 1280, "h": 720}
    x, y = size["w"] / 2, size["h"] / 2
    dy = amount if direction == "down" else -amount if direction == "up" else 0
    dx = amount if direction == "right" else -amount if direction == "left" else 0
    HELPERS.scroll(int(x), int(y), dy=dy, dx=dx)
    return {"scrolled": direction, "amount": amount}


def action_wait(args):
    if not args:
        HELPERS.wait(2)
        return {"waited": 2}
    if args[0] == "--url":
        pattern = args[1] if len(args) > 1 else ""
        for _ in range(60):
            if pattern in (HELPERS.page_info().get("url") or ""):
                return {"url": HELPERS.page_info().get("url")}
            time.sleep(0.5)
        raise BridgeError(f"URL did not contain {pattern}")
    if args[0] == "--text":
        text = args[1] if len(args) > 1 else ""
        for _ in range(60):
            if text in (js_value("document.body.innerText") or ""):
                return {"text": text}
            time.sleep(0.5)
        raise BridgeError(f"text not found: {text}")
    if args[0] == "--load":
        HELPERS.wait_for_load(30)
        if len(args) > 1 and args[1] == "networkidle":
            HELPERS.wait_for_network_idle(15)
        return {"loaded": True}
    if args[0].startswith("@") or not str(args[0]).replace(".", "", 1).isdigit():
        HELPERS.wait_for_element(resolve_selector(args[0]), timeout=15)
        return {"found": args[0]}
    seconds = min(float(args[0]), 60)
    HELPERS.wait(seconds)
    return {"waited": seconds}


def action_history(which):
    js_value(f"history.{which}()")
    time.sleep(0.6)
    return {which: True, "url": HELPERS.page_info().get("url", "")}


def action_screenshot(args):
    path = args[0]
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    full = "--full" in args
    HELPERS.capture_screenshot(path, full=full)
    return {"path": path, "full": full}


def action_pdf(args):
    path = args[0]
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    result = HELPERS.cdp("Page.printToPDF", printBackground=True, _response_timeout=60)
    data = result.get("data", "")
    Path(path).write_bytes(base64.b64decode(data))
    return {"path": path}


def action_eval(args):
    script = " ".join(args)
    return {"value": js_value(script)}


def action_tab(args):
    op = args[0] if args else "list"
    if op == "list":
        return {"tabs": HELPERS.list_tabs(include_chrome=False)}
    if op == "new":
        url = args[1] if len(args) > 1 else "about:blank"
        HELPERS.new_tab(url)
        return {"new": url}
    if op in ("close", "activate", "switch"):
        target = args[1] if len(args) > 1 else None
        if op == "close":
            HELPERS.close_tab(target)
            return {"closed": target}
        HELPERS.activate_tab(target)
        return {"activated": target}
    raise BridgeError(f"unknown tab operation: {op}")


def action_upload(args):
    selector, path = resolve_selector(args[0]), args[1]
    HELPERS.upload_file(selector, path)
    return {"uploaded": path}


def action_download(args):
    selector, path = resolve_selector(args[0]), args[1]
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    downloads = Path(os.path.expanduser("~")) / ".config" / "freecode" / "coding" / "automation-browser-downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    HELPERS.cdp(
        "Browser.setDownloadBehavior",
        behavior="allow",
        downloadPath=str(downloads),
        eventsEnabled=True,
        _response_timeout=30,
    )
    box = element_box(selector)
    if box:
        HELPERS.click_at_xy(int(box["x"]), int(box["y"]))
    else:
        js_value(f"document.querySelector({json.dumps(selector)})?.click()")
    for _ in range(60):
        files = [p for p in downloads.iterdir() if p.is_file() and not p.name.endswith(".crdownload")]
        if files:
            newest = max(files, key=lambda p: p.stat().st_mtime)
            newest.replace(out)
            return {"path": path, "from": newest.name}
        time.sleep(0.5)
    raise BridgeError("download did not complete")


def action_cookies(args):
    sub = args[0] if args else "get"
    if sub == "get":
        result = HELPERS.cdp("Network.getCookies", _response_timeout=30)
        return {"cookies": result.get("cookies", [])}
    if sub == "clear":
        HELPERS.cdp("Network.deleteCookies", _response_timeout=30)
        return {"cleared": True}
    raise BridgeError(f"unknown cookies operation: {sub}")


def action_console(args):
    events = HELPERS.drain_events()
    rows = []
    for event in events:
        method = event.get("method", "")
        if method == "Runtime.consoleAPICalled":
            params = event.get("params", {})
            rows.append(
                f"{params.get('type', 'log')}: " + " ".join(str(a.get("value", a.get("description", ""))) for a in params.get("args", []))
            )
        elif method == "Runtime.exceptionThrown":
            rows.append("error: " + str(event.get("params", {}).get("exceptionDetails", {}).get("text", "exception")))
    return {"console": "\n".join(rows) or "(no console messages)"}


def run_action(args):
    if not args:
        raise BridgeError("empty action")
    cmd = args[0]
    rest = args[1:]
    if cmd == "open":
        return action_open(rest)
    if cmd == "close":
        return {"closed": True}
    if cmd == "get":
        return action_get(rest)
    if cmd == "snapshot":
        return action_snapshot(rest)
    if cmd == "click":
        return action_click(rest)
    if cmd == "dblclick":
        return action_click(rest, clicks=2)
    if cmd in ("hover", "focus", "scrollintoview"):
        selector = resolve_selector(rest[0])
        expr = f"""(() => {{
          const el = document.querySelector({json.dumps(selector)}); if (!el) return false;
          {'el.focus();' if cmd == 'focus' else ''}
          el.scrollIntoView({{block:'center', inline:'center'}});
          return true;
        }})()"""
        if not js_value(expr):
            raise BridgeError(f"element not found: {selector}")
        return {cmd: selector}
    if cmd in ("check", "uncheck"):
        selector = resolve_selector(rest[0])
        checked = "true" if cmd == "check" else "false"
        expr = f"""(() => {{
          const el = document.querySelector({json.dumps(selector)}); if (!el) return false;
          el.checked = {checked}; el.dispatchEvent(new Event('change', {{bubbles:true}})); return true;
        }})()"""
        if not js_value(expr):
            raise BridgeError(f"element not found: {selector}")
        return {cmd: selector}
    if cmd == "fill":
        return action_fill(rest, clear=True)
    if cmd == "type":
        return action_fill(rest, clear=False)
    if cmd == "press":
        return action_press(rest)
    if cmd == "select":
        return action_select(rest)
    if cmd == "scroll":
        return action_scroll(rest)
    if cmd == "wait":
        return action_wait(rest)
    if cmd in ("back", "forward", "reload"):
        return action_history(cmd)
    if cmd == "console" or cmd == "errors":
        return action_console(rest)
    if cmd == "screenshot":
        return action_screenshot(rest)
    if cmd == "pdf":
        return action_pdf(rest)
    if cmd == "eval":
        return action_eval(rest)
    if cmd == "tab":
        return action_tab(rest)
    if cmd == "upload":
        return action_upload(rest)
    if cmd == "download":
        return action_download(rest)
    if cmd == "cookies":
        return action_cookies(rest)
    raise BridgeError(f"unknown action: {cmd}")


def build_llm(config):
    provider = (config.get("provider") or "openai").lower()
    model = config.get("model") or ""
    api_key = config.get("apiKey") or ""
    base_url = (config.get("baseUrl") or "").strip().rstrip("/")
    if not model:
        raise BridgeError("no model configured for browser task")
    # Local browser-use only: never send a provider key to the Browser Use cloud gateway.
    if "browser-use.com" in base_url.lower() or api_key.startswith("bu_"):
        raise BridgeError("Browser Use Cloud is disabled; configure an OpenAI-compatible provider or Anthropic key")
    if provider == "anthropic":
        return ChatAnthropic(model, api_key=api_key or None)
    return ChatOpenAI(model, base_url=base_url or None, api_key=api_key or "dummy")


async def run_task(request):
    global AGENT
    started = time.monotonic()

    def stage(text):
        emit({"type": "event", "event": "progress", "elapsed": round(time.monotonic() - started, 1), "stage": text})

    stage("browser-use is starting (local browser + provider model)")
    helpers = await ensure_browser(request.get("profile"))
    stage("browser is ready; preparing browser-use agent")
    tools = Tools()

    @tools.action("Ask the human to finish a browser step (login, OTP, CAPTCHA, payment confirmation, or personal choice), then continue after they press y.")
    async def request_human_handoff(note: str) -> ActionResult:
        event = asyncio.Event()
        HANDOFF["event"] = event
        HANDOFF["answer"] = True
        emit({"type": "event", "event": "handoff", "note": note})
        try:
            timeout = max(1.0, float(request.get("handoffTimeoutMs", 600_000)) / 1000.0)
            await asyncio.wait_for(event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return ActionResult(error="The human did not finish the handoff in time. Stop and report what remains.")
        finally:
            HANDOFF["event"] = None
        if HANDOFF["answer"]:
            return ActionResult(extracted_content="The human completed the step in the browser. Continue the task from the current page.")
        return ActionResult(error="The human cancelled the handoff. Stop and report what remains.")

    llm = build_llm(request.get("llm") or {})
    stage("provider model ready")
    task = str(request.get("task") or "").strip()
    if not task:
        raise BridgeError("task is required")
    extension = (
        "You are driving the user's own persistent browser. Never ask the user for passwords, OTPs, or card details, "
        "and never type them yourself. If a login, OTP, CAPTCHA, payment confirmation, or personal choice is required, "
        "call request_human_handoff(note) first; the user acts in the same browser window and you resume afterwards. "
        "Finish by reporting the concrete outcome, including any order or booking reference shown on the page."
    )
    agent = Agent(
        task,
        llm=llm,
        browser=BROWSER,
        tools=tools,
        extend_system_message=extension,
        judge=False,
        highlight_actions=False,
        workspace=request.get("workspace"),
    )
    AGENT = agent
    stage("agent ready; starting browser-use run")
    stop = asyncio.Event()

    async def heartbeat():
        while not stop.is_set():
            try:
                await asyncio.wait_for(stop.wait(), timeout=5)
            except asyncio.TimeoutError:
                emit(
                    {
                        "type": "event",
                        "event": "progress",
                        "elapsed": round(time.monotonic() - started, 1),
                        "stage": "browser-use agent is working (model + browser steps)",
                    }
                )

    beat = asyncio.create_task(heartbeat())
    try:
        run_timeout = float(request.get("timeoutSeconds", 600))
        result = await asyncio.wait_for(
            agent.run(max_steps=int(request.get("maxSteps", 60)), timeout=run_timeout),
            timeout=run_timeout + 30,
        )
        emit(
            {
                "type": "event",
                "event": "progress",
                "elapsed": round(time.monotonic() - started, 1),
                "stage": "finished",
            }
        )
        downloads = [str(p) for p in getattr(result, "downloads", []) or []]
        save_cookie_state()
        return {
            "status": str(getattr(result, "status", "")),
            "success": getattr(result, "success", None),
            "result": result.final_result(),
            "error": getattr(result, "error", None),
            "steps": getattr(result, "steps", None),
            "duration_s": getattr(result, "duration_s", round(time.monotonic() - started, 1)),
            "downloads": downloads,
            "url": helpers.page_info().get("url", ""),
            "cookies_saved": True,
        }
    finally:
        stop.set()
        beat.cancel()
        AGENT = None
        HANDOFF["event"] = None


def compact(value, limit=400):
    if isinstance(value, dict):
        text = json.dumps(value, ensure_ascii=False, default=str)
    else:
        text = str(value)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def run_batch(steps, snapshot=True):
    """Run many actions in one round trip (one Chrome session, one reply)."""
    results = []
    for index, step in enumerate(steps or []):
        argv = [str(x) for x in (step if isinstance(step, list) else (step or {}).get("args", []))]
        label = " ".join(argv[:2]) if argv else "(empty step)"
        try:
            result = run_action(argv)
            results.append({"step": index + 1, "action": label, "ok": True, "result": compact(result)})
        except Exception as exc:
            results.append({"step": index + 1, "action": label, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    payload = {"steps": results, "url": HELPERS.page_info().get("url", "")}
    if snapshot:
        payload["snapshot"] = format_snapshot(js_value(REF_JS) or [])
    return payload


def run_action_and_save(args):
    try:
        return run_action(args)
    finally:
        save_cookie_state()


def run_batch_and_save(steps, snapshot):
    try:
        return run_batch(steps, snapshot=snapshot)
    finally:
        save_cookie_state()


async def handle(request):
    global BROWSER, HELPERS
    method = request.get("method")
    params = request.get("params") or {}
    if method == "start":
        await ensure_browser(params.get("profile"))
        return ok({"started": True, "profile": PROFILE})
    if method == "action":
        await ensure_browser(params.get("profile"))
        # Run browser actions off the event loop: a slow action or wait must
        # never block ping/status/approval replies on the same bridge.
        result = await asyncio.to_thread(run_action_and_save, [str(x) for x in params.get("args", [])])
        return ok(result)
    if method == "batch":
        await ensure_browser(params.get("profile"))
        result = await asyncio.to_thread(
            run_batch_and_save,
            params.get("steps") or [],
            params.get("snapshot") is not False,
        )
        return ok(result)
    if method == "resume":
        HANDOFF["answer"] = bool(params.get("approved", True))
        event = HANDOFF["event"]
        if event is not None:
            event.set()
        return ok({"resumed": event is not None})
    if method == "cancel":
        cancelled = False
        for task in list(TASKS.values()):
            if not task.done():
                task.cancel()
                cancelled = True
        return ok({"cancelled": cancelled})
    if method == "status":
        profile = params.get("profile") or PROFILE or env_any(
            "FREECODE_BROWSER_PROFILE", "TUISEARCH_BROWSER_PROFILE", default=DEFAULT_PROFILE
        )
        cdp = CDP_URL or (live_cdp_url(profile) or "")
        if BROWSER is None:
            return ok({"open": False, "profile": profile, "cdp": cdp})

        def read_status():
            info = HELPERS.page_info()
            return {
                "open": True,
                "profile": PROFILE,
                "url": info.get("url", ""),
                "title": info.get("title", ""),
                "cdp": cdp,
                "attached": ATTACHED,
                "backend": "browser-use 1.0.9 (local)",
            }

        return ok(await asyncio.to_thread(read_status))
    if method == "stop":
        await asyncio.to_thread(save_cookie_state)
        # Never close a Chrome we merely attached to (the user's own browser).
        if BROWSER is not None and not ATTACHED:
            await BROWSER.stop()
        BROWSER = None
        HELPERS = None
        return ok({"stopped": True})
    if method == "ping":
        return ok(
            {
                "pong": True,
                "browser": BROWSER is not None,
                "profile": PROFILE,
                "attached": ATTACHED,
                "cdp": CDP_URL,
            }
        )
    raise BridgeError(f"unknown method: {method}")


async def main():
    # A blocking `for line in sys.stdin` would freeze the event loop and stop
    # long-running browser-use tasks from being scheduled after they are queued.
    while True:
        line = await asyncio.to_thread(sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            if env_any("FREECODE_BROWSER_DEBUG", "TUISEARCH_BROWSER_DEBUG"):
                emit({"type": "event", "event": "debug", "method": request.get("method"), "id": request_id})
            if request.get("method") == "task":
                task = asyncio.create_task(run_task(request.get("params") or {}))

                def finished(done, rid=request_id):
                    try:
                        payload = ok(done.result())
                    except asyncio.CancelledError:
                        payload = fail("task cancelled")
                    except Exception as exc:
                        payload = fail(f"{type(exc).__name__}: {exc}")
                    emit({"type": "task_result", "id": rid, **payload})
                    TASKS.pop(rid, None)

                TASKS[request_id] = task
                task.add_done_callback(finished)
                continue
            result = await handle(request)
        except asyncio.CancelledError:
            result = fail("cancelled")
        except Exception as exc:
            frames = traceback.format_exc(limit=4).strip().splitlines()
            detail = "\n".join(frames[-4:])
            result = fail(f"{type(exc).__name__}: {exc}\n{detail}")
        emit({"type": "result", "id": request_id, **result})


if __name__ == "__main__":
    asyncio.run(main())
