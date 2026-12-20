# Vendored from https://github.com/afrozthalam/perchance-api (fetched 2026-12-10)
# for FREECODE's generate_image tool. Local change: port via PERCHANCE_API_PORT env.
# Upstream repo ships no LICENSE file; kept for local/personal use.
import sys
import atexit
import signal
import subprocess
import ctypes
import json
import os
import uuid
import time
import base64
import threading
import urllib.request
import re
from datetime import datetime
from typing import Optional, Dict, Any, List, Union
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException, Request, Response, Query
from fastapi.responses import HTMLResponse, FileResponse, StreamingResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
import socket

# ---------------------------------------------------------------------------
# Directories & Static Storage
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
GENS_DIR = os.path.join(BASE_DIR, "gens")
if not os.path.exists(GENS_DIR):
    os.makedirs(GENS_DIR, exist_ok=True)

STYLES_FILE = os.path.join(BASE_DIR, "all_styles.json")
STYLES_LIST: List[Dict[str, str]] = []
STYLE_KEY_LOOKUP: Dict[str, str] = {}

if os.path.exists(STYLES_FILE):
    try:
        with open(STYLES_FILE, "r", encoding="utf-8") as f:
            STYLES_LIST = json.load(f)
            for item in STYLES_LIST:
                name_clean = item["text"].strip().lower()
                val = item["value"].strip()
                STYLE_KEY_LOOKUP[name_clean] = val
                STYLE_KEY_LOOKUP[val.lower()] = val
    except Exception as e:
        print("[INIT] Warning: Could not load styles list:", e)

def resolve_style_value(user_style: Optional[str]) -> str:
    """
    Resolves a user-provided style (e.g. 'Painted Anime Plus' or 'Cinematic')
    into Perchance's internal format (e.g. 'ref:optionKeyName:Painted Anime Plus').
    """
    if not user_style or not user_style.strip():
        return "ref:optionKeyName:Painted Anime Plus"
    
    cleaned = user_style.strip().lower()
    if cleaned in STYLE_KEY_LOOKUP:
        return STYLE_KEY_LOOKUP[cleaned]
    
    # Check if already prefixed
    if user_style.startswith("ref:optionKeyName:"):
        return user_style
    
    # Default prefix format
    return f"ref:optionKeyName:{user_style.strip()}"

def resolve_aspect_ratio(ratio: Optional[str]) -> str:
    """
    Resolves various ratio strings (portrait, landscape, square, sizes) to 
    Perchance supported dimensions.
    """
    if not ratio:
        return "512x768"
    r = ratio.lower().strip()
    if "square" in r or "512x512" in r or "1024x1024" in r:
        return "512x512"
    elif "landscape" in r or "768x512" in r or "1792x1024" in r:
        return "768x512"
    elif "portrait" in r or "512x768" in r or "1024x1792" in r:
        return "512x768"
    return ratio.strip()


# ---------------------------------------------------------------------------
# Network & System Helper Utilities
# ---------------------------------------------------------------------------
def is_internet_available() -> bool:
    try:
        socket.setdefaulttimeout(2)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.connect(("8.8.8.8", 53))
        s.close()
        return True
    except Exception:
        return False

# Global variables for perchancy Client, active browser PIDs, and persistent page reference
client_instance = None
active_browser_pids = set()
_cleanup_lock = threading.Lock()
_cleaned_up = False

def cleanup_all_browsers():
    global client_instance, _cleaned_up
    with _cleanup_lock:
        if _cleaned_up:
            return
        _cleaned_up = True
        print("[SHUTDOWN] Terminating all background Chrome instances...")
        if client_instance:
            try:
                client_instance.close()
            except Exception:
                pass
            client_instance = None

        # Forcefully terminate any remaining tracked Chrome processes
        for pid in list(active_browser_pids):
            try:
                if os.name == 'nt':
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                else:
                    os.kill(pid, signal.SIGKILL)
            except Exception:
                pass
        active_browser_pids.clear()
        print("[SHUTDOWN] All background browser instances successfully terminated.")

# Register atexit and signal handlers
atexit.register(cleanup_all_browsers)

def _signal_handler(sig, frame):
    cleanup_all_browsers()
    sys.exit(0)

try:
    signal.signal(signal.SIGINT, _signal_handler)
    signal.signal(signal.SIGTERM, _signal_handler)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, _signal_handler)
except Exception:
    pass

# Windows console close handler (catches clicking 'X' on terminal)
if os.name == 'nt':
    try:
        _PHANDLER_ROUTINE = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_ulong)
        def _console_ctrl_handler(dwCtrlType):
            cleanup_all_browsers()
            return False
        _ctrl_handler_ref = _PHANDLER_ROUTINE(_console_ctrl_handler)
        ctypes.windll.kernel32.SetConsoleCtrlHandler(_ctrl_handler_ref, True)
    except Exception as e:
        print("[SHUTDOWN-HOOK] Could not register console handler:", e)


# ---------------------------------------------------------------------------
# Perchancy / DrissionPage Core Driver Monkeypatch
# ---------------------------------------------------------------------------
import perchancy
from DrissionPage import ChromiumOptions

original_init_driver = perchancy.core.BrowserCore.init_driver

def custom_init_driver(self, proxy=None):
    if self.page is not None:
        try:
            self.page.quit()
        except Exception:
            pass
        self.page = None
    
    print("[PROXY-PATCH] Initializing custom Chromium browser with auto_port...")
    options = ChromiumOptions()
    options.auto_port()  # Allocate an available port automatically
    
    if self.headless:
        options.headless(True)
        options.set_argument("--headless=new")
        options.set_argument("--use-gl=angle")
        options.set_argument("--use-angle=swiftshader")
        options.set_argument("--enable-webgl")
        options.set_argument("--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
    else:
        options.headless(False)
        options.set_argument("--window-size=1024,768")
        options.set_argument("--window-position=-2000,-2000")
        
    options.set_argument("--disable-blink-features=AutomationControlled")
    options.set_pref('profile.default_content_setting_values.popups', 2)
    options.set_argument("--no-sandbox")
    options.set_argument("--disable-dev-shm-usage")
    options.set_argument("--mute-audio")
    
    # Disable background / occlusion throttling to prevent off-screen tab suspends
    options.set_argument("--disable-backgrounding-occluded-windows")
    options.set_argument("--disable-background-timer-throttling")
    options.set_argument("--disable-renderer-backgrounding")
    
    if proxy:
        options.set_proxy(proxy)

    self.page = perchancy.core.ChromiumPage(options)
    if hasattr(self.page, 'process_id') and self.page.process_id:
        active_browser_pids.add(self.page.process_id)
        print(f"[PROXY-PATCH] Tracked background browser PID: {self.page.process_id}")
    self.page.get("about:blank")
    
    if not self.headless:
        try:
            print("[PROXY-PATCH] Ensuring browser window is placed off-screen...")
            self.page.set.window.size(1024, 768)
            self.page.set.window.location(-2000, -2000)
        except Exception as e:
            print("[PROXY-PATCH] Could not size/move window:", e)
            
    print("[PROXY-PATCH] Browser initialized successfully.")

# Patch the library
perchancy.core.BrowserCore.init_driver = custom_init_driver


# ---------------------------------------------------------------------------
# Background Browser Pool Manager
# ---------------------------------------------------------------------------
pool_initialized = threading.Event()
pool_error = None
tab_pool = []

def initialize_browser_client():
    global client_instance, tab_pool, pool_error, _cleaned_up
    try:
        _cleaned_up = False
        print("[STARTUP-THREAD] Starting persistent Perchance headful client...")
        pool_initialized.clear()
        pool_error = None
        tab_pool = []
        
        client_instance = perchancy.Client(headless=False)
        print("[STARTUP-THREAD] Initializing core driver instance...")
        client_instance.core.init_driver()
        
        # Warm up exactly 1 tab on startup by navigating the primary page
        print("[STARTUP-THREAD] Warming up primary generator tab...")
        tab = client_instance.core.page
        tab.get("https://perchance.org/ufsykzlant")
        
        # Automatically bypass Content Warning / Preference wall immediately
        time.sleep(1)
        handle_tab_content_warning(tab)

        # Wait briefly and verify generator frame is ready
        generator_frame = None
        js_check = """
        try {
            let hasIn = document.querySelector('textarea.paragraph-input') !== null || document.querySelector('textarea[data-name="description"]') !== null;
            let hasBtn = document.getElementById('generateButtonEl') !== null || document.querySelector('[data-name="generateButton"]') !== null || document.querySelector('button[id*="generate" i]') !== null;
            return hasIn && hasBtn;
        } catch(e) { return false; }
        """
        for _ in range(30):
            handle_tab_content_warning(tab)
            for f in client_instance.core._get_all_frames(tab):
                try:
                    if f.run_js(js_check):
                        generator_frame = f
                        break
                except Exception:
                    pass
            if generator_frame:
                break
            time.sleep(0.5)

        tab_pool.append({
            "id": 0,
            "tab": tab,
            "lock": threading.Lock(),
            "current_gen_id": None,
            "is_extra": False
        })
        print(f"[STARTUP-THREAD] Primary tab ready (generator ready: {generator_frame is not None}). Signaling server ready.")
        pool_initialized.set()
    except Exception as e:
        pool_error = str(e)
        print("[STARTUP-THREAD] Error initializing browser client pool:", e)

@asynccontextmanager
async def lifespan(app: FastAPI):
    print("[STARTUP] Spawning browser pool initialization thread...")
    thread = threading.Thread(target=initialize_browser_client, daemon=True)
    thread.start()
    
    yield  # Let the FastAPI app run
    
    cleanup_all_browsers()


# ---------------------------------------------------------------------------
# Active Content Warning & NSFW Bypass JavaScript
# ---------------------------------------------------------------------------
BYPASS_NSFW_JS = """
try {
    // A. Set localStorage preferences upfront
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.sensitiveContentVisibility = 'warn';
            if (typeof window !== 'undefined' && window.location) {
                if (window.location.pathname) {
                    localStorage['acceptedContentWarningForPage:' + window.location.pathname] = '1';
                }
                localStorage['acceptedContentWarningForPage:/ufsykzlant'] = '1';
            }
        }
    } catch(e) {}

    // B. Handle Perchance Content Warning / Preference Wall
    let facade = document.getElementById('contentWarningFacadeEl');
    let prefPanel = document.getElementById('contentWarningPreferencesPanelEl');
    let warnPanel = document.getElementById('contentWarningPanelEl');
    let prefLink = document.getElementById('changePreferencesLinkEl');
    let showBtn = document.getElementById('showContentBtn');
    let sel = document.getElementById('sensitiveContentVisibilityEl');
    let cb = document.getElementById('ageVerificationCheckboxEl');
    let ctn = document.getElementById('contentWarningAgeVerificationCtn');

    if (facade || prefPanel || warnPanel || prefLink || showBtn || sel) {
        if (typeof showPreferences === 'function') {
            try { showPreferences(); } catch(e) {}
        } else if (prefLink) {
            prefLink.click();
        }

        if (sel) {
            sel.value = 'warn';
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            sel.dispatchEvent(new Event('input', { bubbles: true }));
        }

        if (ctn) ctn.hidden = false;
        if (cb) {
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
            cb.dispatchEvent(new Event('click', { bubbles: true }));
        }

        if (typeof savePreferences === 'function') {
            try { savePreferences(); } catch(e) {}
        } else {
            let saveBtn = document.querySelector('#contentWarningPreferencesPanelEl button, button[onclick*="savePreferences"]');
            if (saveBtn) saveBtn.click();
        }

        if (showBtn) {
            showBtn.hidden = false;
            showBtn.click();
        }

        if (typeof showPageTitle === 'function') {
            try { showPageTitle(); } catch(e) {}
        }
        if (facade && facade.parentNode) {
            facade.remove();
        }
    }

    // Helper functions for React synthetic inputs
    function setReactVal(el, val) {
        if (!el) return;
        let prototype = Object.getPrototypeOf(el);
        let nativeSetter = Object.getOwnPropertyDescriptor(prototype, "value");
        if (!nativeSetter && el.tagName === 'SELECT') {
            prototype = window.HTMLSelectElement.prototype;
            nativeSetter = Object.getOwnPropertyDescriptor(prototype, "value");
        }
        if (nativeSetter && nativeSetter.set) {
            nativeSetter.set.call(el, val);
        } else {
            el.value = val;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function setReactChecked(el, checked) {
        if (!el) return;
        let prototype = Object.getPrototypeOf(el);
        let nativeSetter = Object.getOwnPropertyDescriptor(prototype, "checked");
        if (!nativeSetter) {
            prototype = window.HTMLInputElement.prototype;
            nativeSetter = Object.getOwnPropertyDescriptor(prototype, "checked");
        }
        if (nativeSetter && nativeSetter.set) {
            nativeSetter.set.call(el, checked);
        } else {
            el.checked = checked;
        }
        el.dispatchEvent(new Event('click', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // C. Detect standard safety blocked text and click change settings / warning button
    let contentGuard = document.querySelector('#contentGuardEl, [class*="contentGuard"], .nsfw-warning');
    if (contentGuard && (contentGuard.offsetWidth > 0 || contentGuard.getBoundingClientRect().width > 0)) {
        let btn = contentGuard.querySelector('button, .button, [role="button"]');
        if (btn) {
            btn.click();
        }
    }
    
    // D. Locate Settings modal container and check 18+ boxes
    let selects = document.querySelectorAll('select');
    for (let s of selects) {
        if (s.id === 'sensitiveContentVisibilityEl') continue;
        if (s.innerText.toLowerCase().includes('pg-13') || s.innerText.toLowerCase().includes('disable filter')) {
            if (s.value !== 'disable filter permanently' && s.value !== 'ref:optionKeyName:Disable filter permanently') {
                for (let i = 0; i < s.options.length; i++) {
                    let optText = s.options[i].text.toLowerCase();
                    if (optText.includes('permanently')) {
                        setReactVal(s, s.options[i].value);
                        break;
                    }
                }
            }
        }
    }
    
    // E. Find check box for over 18 years old
    let checkboxes = document.querySelectorAll('input[type="checkbox"]');
    for (let c of checkboxes) {
        if (c.id === 'ageVerificationCheckboxEl') continue;
        let labelText = '';
        if (c.parentNode) labelText = c.parentNode.innerText.toLowerCase();
        if (labelText.includes('18') || labelText.includes('over') || labelText.includes('adult') || labelText.includes('old') || labelText.includes('age')) {
            if (!c.checked) {
                setReactChecked(c, true);
            }
        }
    }
    
    // F. Click Save button on the warning
    let btns = document.querySelectorAll('button, .button, [role="button"], input[type="button"]');
    for (let b of btns) {
        let t = (b.innerText || b.value || '').toLowerCase();
        if (t === 'save' || t.includes('confirm') || t.includes('agree')) {
            b.click();
        }
    }
} catch(e) {}
"""

def handle_tab_content_warning(tab):
    """
    Executes content warning and preference bypass on the tab and all reachable frames.
    """
    try:
        tab.run_js(BYPASS_NSFW_JS)
        if client_instance and hasattr(client_instance, 'core'):
            for f in client_instance.core._get_all_frames(tab):
                try:
                    f.run_js(BYPASS_NSFW_JS)
                except Exception:
                    pass
    except Exception as e:
        print("[BYPASS] Error executing bypass:", e)


def detect_image_type(data: bytes) -> tuple[str, str]:
    """
    Detects MIME type and file extension based on magic bytes.
    Returns (mime_type, extension).
    """
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return "image/png", ".png"
    elif data.startswith(b'\xff\xd8\xff'):
        return "image/jpeg", ".jpg"
    elif data.startswith(b'RIFF') and b'WEBP' in data[:12]:
        return "image/webp", ".webp"
    return "image/jpeg", ".jpg"

def save_image_locally(base64_data: str, prompt: str, index: int) -> tuple[str, str]:
    """
    Decodes base64 data and writes image into GENS_DIR.
    Returns (filename, filepath).
    """
    try:
        sanitized_prompt = re.sub(r'[^a-zA-Z0-9_\-]', '_', prompt)[:40].strip('_')
        if not sanitized_prompt:
            sanitized_prompt = "generated"
            
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        unique_suffix = uuid.uuid4().hex[:6]
        
        image_bytes = base64.b64decode(base64_data)
        mime_type, ext = detect_image_type(image_bytes)
        filename = f"{timestamp}_{unique_suffix}_idx{index}_{sanitized_prompt}{ext}"
        filepath = os.path.join(GENS_DIR, filename)
        
        with open(filepath, "wb") as f:
            f.write(image_bytes)
            
        print(f"[LOCAL-SAVE] Saved {mime_type} image to {filepath}")
        return filename, filepath
    except Exception as e:
        print("[LOCAL-SAVE] Error saving image:", e)
        filename = f"gen_error_{uuid.uuid4().hex[:6]}.jpg"
        return filename, os.path.join(GENS_DIR, filename)


# ---------------------------------------------------------------------------
# Internal Core Image Generation Engine
# ---------------------------------------------------------------------------
def execute_generation_job(
    prompt: str,
    negative_prompt: str = "",
    aspect_ratio: str = "512x768",
    style: str = "Painted Anime Plus",
    style_mix: str = "Not Mix",
    guidance_scale: int = 7,
    seed: str = "",
    num_images: int = 1,
    event_callback = None
) -> List[Dict[str, Any]]:
    """
    Synchronous generation worker that controls the background browser tab,
    injects prompts & settings, triggers generation, and scrapes rendered images.
    If event_callback is provided, yields step and image updates progressively.
    """
    global client_instance, tab_pool

    # Wait for the browser pool thread to finish initialization (up to 45 seconds)
    if not pool_initialized.is_set():
        if pool_error:
            raise HTTPException(status_code=500, detail=f"Browser pool initialization failed: {pool_error}")
        print("[ENGINE] Browser pool is warming up. Waiting for readiness...")
        ready = pool_initialized.wait(timeout=45.0)
        if not ready:
            if pool_error:
                raise HTTPException(status_code=500, detail=f"Browser pool initialization failed: {pool_error}")
            raise HTTPException(status_code=503, detail="Browser pool is still warming up. Please retry in a few seconds.")

    if not client_instance or not tab_pool:
        raise HTTPException(status_code=500, detail="Browser pool is not available.")

    prompt_selector = "textarea.paragraph-input:not([placeholder*='store']):not([placeholder*='dont want']), textarea[placeholder*='You can use this text box'], textarea.paragraph-input"
    negative_selector = "textarea.paragraph-input[placeholder*='dont want'], textarea[placeholder*='dont want']"

    # Style and Aspect Ratio Resolution
    resolved_style = resolve_style_value(style)
    resolved_ratio = resolve_aspect_ratio(aspect_ratio)
    resolved_mix = resolve_style_value(style_mix) if style_mix and "not mix" not in style_mix.lower() else "ref:optionKeyName:Not Mix"

    # Search for an available tab or dynamically allocate an extra tab
    allocated_tab_info = None
    wait_start = time.time()
    while time.time() - wait_start < 60.0:
        for item in tab_pool:
            if item.get("id") == 0:
                if item["lock"].acquire(blocking=False):
                    allocated_tab_info = item
                    break
        if allocated_tab_info:
            break
            
        if len(tab_pool) < 5:
            try:
                new_id = int(time.time() * 1000)
                print(f"[DYNAMIC-SPAWN] Main tab busy. Spawning temporary tab {new_id}...")
                new_tab = client_instance.core.page.new_tab("https://perchance.org/ufsykzlant")
                time.sleep(1)
                handle_tab_content_warning(new_tab)
                item = {
                    "id": new_id,
                    "tab": new_tab,
                    "lock": threading.Lock(),
                    "current_gen_id": None,
                    "is_extra": True
                }
                item["lock"].acquire()
                tab_pool.append(item)
                allocated_tab_info = item
                break
            except Exception as e:
                print(f"[DYNAMIC-SPAWN] Error spawning extra tab: {e}")
                
        time.sleep(0.5)

    if not allocated_tab_info:
        raise HTTPException(status_code=503, detail="All generation tabs are currently busy. Please try again in a few moments.")

    this_gen_id = str(uuid.uuid4())
    allocated_tab_info["current_gen_id"] = this_gen_id
    active_tab = allocated_tab_info["tab"]
    results = []

    try:
        if event_callback:
            event_callback("stage", {"step": 1, "text": f"Slot acquired on session tab {allocated_tab_info['id']}..."})
            event_callback("stage", {"step": 2, "text": "Securing sandbox connection node..."})

        # Internet recovery check
        if not is_internet_available():
            if event_callback:
                event_callback("stage", {"step": 2, "text": "Internet connection lost. Waiting for recovery..."})
            recovery_start = time.time()
            while not is_internet_available():
                if time.time() - recovery_start > 60.0:
                    raise HTTPException(status_code=504, detail="Internet connection could not be restored within 60s.")
                time.sleep(2)
            try:
                active_tab.get("https://perchance.org/ufsykzlant")
                handle_tab_content_warning(active_tab)
            except Exception:
                pass
            time.sleep(4)

        # Check for generator frame
        generator_frame = None
        js_check = """
        try {
            let hasIn = document.querySelector('textarea.paragraph-input') !== null || document.querySelector('textarea[data-name="description"]') !== null;
            let hasBtn = document.getElementById('generateButtonEl') !== null || document.querySelector('[data-name="generateButton"]') !== null || document.querySelector('button[id*="generate" i]') !== null;
            return hasIn && hasBtn;
        } catch(e) { return false; }
        """
        for _ in range(10):
            handle_tab_content_warning(active_tab)
            for f in client_instance.core._get_all_frames(active_tab):
                try:
                    if f.run_js(js_check):
                        generator_frame = f
                        break
                except Exception:
                    pass
            if generator_frame:
                break
            time.sleep(0.5)

        if not generator_frame:
            try:
                if not allocated_tab_info.get("is_extra"):
                    active_tab = client_instance.core.page
                    active_tab.get("https://perchance.org/ufsykzlant")
                else:
                    active_tab = client_instance.core.page.new_tab("https://perchance.org/ufsykzlant")
                handle_tab_content_warning(active_tab)
                allocated_tab_info["tab"] = active_tab
            except Exception:
                client_instance.core.init_driver()
                active_tab = client_instance.core.page
                active_tab.get("https://perchance.org/ufsykzlant")
                handle_tab_content_warning(active_tab)
                allocated_tab_info["tab"] = active_tab

            time.sleep(4)
            for _ in range(10):
                handle_tab_content_warning(active_tab)
                for f in client_instance.core._get_all_frames(active_tab):
                    try:
                        if f.run_js(js_check):
                            generator_frame = f
                            break
                    except Exception:
                        pass
                if generator_frame:
                    break
                time.sleep(0.5)

        if not generator_frame:
            raise HTTPException(status_code=500, detail="Failed to locate generator canvas frame.")

        handle_tab_content_warning(active_tab)

        if event_callback:
            event_callback("stage", {"step": 3, "text": "Injecting multi-prompt styles..."})

        # Stop previous run if currently running
        js_stop_gen = """
        try {
            let btn = document.getElementById('generateButtonEl');
            if (btn && (btn.innerText.toLowerCase().includes('stop') || btn.innerText.toLowerCase().includes('cancel'))) {
                btn.focus();
                btn.click();
                return "stopped";
            }
            return "ready";
        } catch(e) { return "error"; }
        """
        if generator_frame.run_js(js_stop_gen) == "stopped":
            time.sleep(1.2)

        # React Synthetic Event Injector
        js_fill_everything = f"""
        try {{
            function setReactValue(el, value) {{
                if (!el) return;
                el.focus();
                let nativeSetter = null;
                let tag = el.tagName.toLowerCase();
                if (tag === 'textarea') {{
                    nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
                }} else if (tag === 'input') {{
                    nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
                }} else if (tag === 'select') {{
                    nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value");
                }}
                
                if (nativeSetter && nativeSetter.set) {{
                    nativeSetter.set.call(el, value);
                }} else {{
                    el.value = value;
                }}
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                if (tag === 'textarea' || tag === 'input') {{
                    el.dispatchEvent(new KeyboardEvent('keyup', {{ bubbles: true, key: 'Enter' }}));
                }}
            }}

            let promptEl = document.querySelector('textarea[data-name="description"]');
            let negEl = document.querySelector('textarea[data-name="negative"]');

            if (!promptEl || !negEl) {{
                let textAreas = document.querySelectorAll('textarea');
                for (let ta of textAreas) {{
                    let placeholder = (ta.placeholder || "").toLowerCase();
                    if (placeholder.includes("dont want") || placeholder.includes("don't want") || placeholder.includes("things you")) {{
                        if (!negEl) negEl = ta;
                    }} else if (!placeholder.includes("store") && !placeholder.includes("use this text box")) {{
                        if (!promptEl) promptEl = ta;
                    }}
                }}
            }}

            if (!promptEl) promptEl = document.querySelector("{prompt_selector}");
            if (!negEl) negEl = document.querySelector("{negative_selector}");

            if (promptEl) {{
                setReactValue(promptEl, {json.dumps(prompt)});
            }}
            if (negEl) {{
                setReactValue(negEl, {json.dumps(negative_prompt or '')});
            }}

            let numImagesSel = document.querySelector('select[data-name="numImages"]');
            let styleSel = document.querySelector('select[data-name="artStyle"]');
            let mixSel = document.querySelector('select[data-name="artStyleMix"]');
            let ratioSel = document.querySelector('select[data-name="shape"]');
            let guidanceSel = document.querySelector('select[data-name="Gscale"]');

            let selects = document.querySelectorAll('select');
            if (!styleSel) {{
                for (let s of selects) {{
                    let html = s.innerHTML || "";
                    let dataName = s.getAttribute("data-name") || "";
                    if (dataName !== "artStyleMix" && (html.includes("ref:optionKeyName:Painted Anime") || html.includes("ref:optionKeyName:Casual Photo"))) {{
                        styleSel = s;
                        break;
                    }}
                }}
            }}
            if (!mixSel) {{
                for (let s of selects) {{
                    let html = s.innerHTML || "";
                    let dataName = s.getAttribute("data-name") || "";
                    if (dataName === "artStyleMix" || (html.includes("ref:optionKeyName:Not Mix") && dataName !== "artStyle")) {{
                        mixSel = s;
                        break;
                    }}
                }}
            }}
            if (!ratioSel) {{
                for (let s of selects) {{
                    let text = s.innerText.toLowerCase();
                    if (text.includes("512x768") || text.includes("portrait(")) {{
                        ratioSel = s;
                        break;
                    }}
                }}
            }}
            if (!guidanceSel) {{
                for (let s of selects) {{
                    let text = s.innerText.toLowerCase();
                    if (text.includes("guidance") || text.includes("default(")) {{
                        guidanceSel = s;
                        break;
                    }}
                }}
            }}
            if (!numImagesSel) {{
                for (let s of selects) {{
                    let text = s.innerText.toLowerCase();
                    if (text.includes("1") && text.includes("2") && text.includes("3") && s.options.length < 40) {{
                        numImagesSel = s;
                        break;
                    }}
                }}
            }}

            if (numImagesSel) {{
                setReactValue(numImagesSel, "{num_images or 1}");
            }}
            if (styleSel) {{
                setReactValue(styleSel, {json.dumps(resolved_style)});
            }}
            if (ratioSel) {{
                let ratio_val = {json.dumps(resolved_ratio)};
                let found = false;
                for (let i = 0; i < ratioSel.options.length; i++) {{
                    let opt = ratioSel.options[i];
                    if (opt.value.includes(ratio_val) || opt.text.includes(ratio_val)) {{
                        setReactValue(ratioSel, opt.value);
                        found = true;
                        break;
                    }}
                }}
                if (!found) {{
                    setReactValue(ratioSel, ratio_val);
                }}
            }}
            if (guidanceSel) {{
                setReactValue(guidanceSel, "{guidance_scale or 7}");
            }}
            if (mixSel) {{
                setReactValue(mixSel, {json.dumps(resolved_mix)});
            }}

            let seedEl = document.querySelector('input[data-name="seed"]') || document.getElementById('imageSeed') || document.querySelector('input[id*="seed" i]');
            if (seedEl) {{
                setReactValue(seedEl, {json.dumps(seed or '')});
            }}

            return "filled_ok";
        }} catch(e) {{
            return "error: " + e.message;
        }}
        """
        generator_frame.run_js(js_fill_everything)

        # Baseline images scrape
        baseline_srcs = set()
        js_get_srcs = """
        try {
            let list = [];
            let imgs = document.querySelectorAll('img, canvas');
            for (let el of imgs) {
                let tag = el.tagName.toLowerCase();
                if (tag === 'img') {
                    let src = el.src || el.getAttribute('src') || '';
                    if (src.length > 1000) list.push(src);
                } else if (tag === 'canvas') {
                    try {
                        let data = el.toDataURL('image/png');
                        if (data.length > 20000) list.push(data);
                    } catch(e) {}
                }
            }
            return list;
        } catch(e) { return []; }
        """
        for f in client_instance.core._get_all_frames(active_tab):
            try:
                srcs = f.run_js(js_get_srcs)
                if srcs:
                    baseline_srcs.update(srcs)
            except Exception:
                pass

        # Trigger Generate Click
        click_and_verify_js = """
        try {
            function isVis(el) {
                if (!el || el.disabled) return false;
                if (el.offsetWidth > 0 && el.offsetHeight > 0) return true;
                let rect = el.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
            }
            function trigger(el) {
                el.focus();
                el.click();
                ['mousedown', 'mouseup', 'click'].forEach(evt => {
                    el.dispatchEvent(new MouseEvent(evt, {bubbles: true, cancelable: true, view: window}));
                });
            }
            
            let btn = document.getElementById('generateButtonEl');
            if (btn && isVis(btn)) {
                trigger(btn);
                return "id_click";
            }
            
            let selectors = ['[data-name="generateButton"]', 'button[id*="generate" i]', '.generate-btn', 'button'];
            for (let sel of selectors) {
                let els = document.querySelectorAll(sel);
                for (let el of els) {
                    if (isVis(el)) {
                        let text = (el.innerText || el.value || '').toLowerCase();
                        if (text.includes('generate') || text.includes('create') || text.includes('submit') || text.includes('draw')) {
                            trigger(el);
                            return "selector_click";
                        }
                    }
                }
            }
            return "not_found";
        } catch(e) { return "error: " + e.message; }
        """
        click_res = generator_frame.run_js(click_and_verify_js)
        print(f"[ENGINE] Triggered generate button: {click_res}")

        if event_callback:
            event_callback("stage", {"step": 4, "text": f"Generating {num_images} image(s)..."})

        # Polling Loop
        yielded_srcs = set()
        max_timeout = 180
        start_poll = time.time()

        while len(yielded_srcs) < num_images:
            if allocated_tab_info["current_gen_id"] != this_gen_id:
                print(f"[ENGINE] Newer request on tab {allocated_tab_info['id']}. Safely aborting.")
                break

            # Handle content safety modals dynamically
            for f in client_instance.core._get_all_frames(active_tab):
                try:
                    f.run_js(BYPASS_NSFW_JS)
                except Exception:
                    pass

            # Scrape new images
            current_scrapes = []
            js_extract = """
            try {
                let results = [];
                let imgs = document.querySelectorAll('img, canvas');
                for (let el of imgs) {
                    let tag = el.tagName.toLowerCase();
                    if (tag === 'img') {
                        let src = el.src || el.getAttribute('src') || '';
                        if (src.length > 1000) results.push(src);
                    } else if (tag === 'canvas') {
                        try {
                            let data = el.toDataURL('image/png');
                            if (data.length > 20000) results.push(data);
                        } catch(e) {}
                    }
                }
                return results;
            } catch(e) { return []; }
            """
            for f in client_instance.core._get_all_frames(active_tab):
                try:
                    srcs = f.run_js(js_extract)
                    if srcs:
                        current_scrapes.extend(srcs)
                except Exception:
                    pass

            for src in current_scrapes:
                if src not in baseline_srcs and src not in yielded_srcs:
                    yielded_srcs.add(src)
                    
                    clean_b64 = ""
                    if src.startswith("data:image/"):
                        clean_b64 = src.split(",", 1)[1]
                    elif src.startswith("http"):
                        try:
                            req = urllib.request.Request(src, headers={'User-Agent': 'Mozilla/5.0'})
                            with urllib.request.urlopen(req, timeout=10) as response:
                                clean_b64 = base64.b64encode(response.read()).decode('utf-8')
                        except Exception as e:
                            print("[ENGINE] Failed to download HTTP src:", e)
                            clean_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
                    else:
                        clean_b64 = src

                    curr_idx = len(yielded_srcs) - 1
                    filename, filepath = save_image_locally(clean_b64, prompt, curr_idx)
                    
                    item_data = {
                        "index": curr_idx,
                        "filename": filename,
                        "filepath": filepath,
                        "b64": clean_b64
                    }
                    results.append(item_data)

                    if event_callback:
                        event_callback("image", {
                            "index": curr_idx,
                            "total": num_images,
                            "filename": filename,
                            "b64": clean_b64
                        })

            if len(yielded_srcs) >= num_images:
                break

            if (time.time() - start_poll) > max_timeout:
                print(f"[ENGINE] Polling timeout triggered after {max_timeout}s.")
                break

            time.sleep(0.4)

        if event_callback:
            event_callback("complete", {"count": len(results)})

        return results

    finally:
        is_extra = allocated_tab_info.get("is_extra", False)
        if is_extra:
            try:
                if allocated_tab_info in tab_pool:
                    tab_pool.remove(allocated_tab_info)
            except Exception:
                pass
            try:
                allocated_tab_info["tab"].close()
            except Exception:
                pass
            try:
                allocated_tab_info["lock"].release()
            except Exception:
                pass
        else:
            allocated_tab_info["lock"].release()


# ---------------------------------------------------------------------------
# FastAPI Application Initialization
# ---------------------------------------------------------------------------
app = FastAPI(
    title="Perchance AI Image Proxy API",
    description="High-performance headless Proxy API and OpenAI-compatible Image Generation backend for Perchance.",
    version="2.0.0",
    lifespan=lifespan,
    docs_url="/docs",
    redoc_url="/redoc"
)

# Enable CORS for universal integration
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Mount local generated images directory
app.mount("/gens", StaticFiles(directory=GENS_DIR), name="gens")


# ---------------------------------------------------------------------------
# Request & Response Schemas
# ---------------------------------------------------------------------------
class OpenAIImageRequest(BaseModel):
    prompt: str = Field(..., description="A text description of the desired image(s).")
    n: Optional[int] = Field(1, description="The number of images to generate (1 to 6).", ge=1, le=6)
    size: Optional[str] = Field("512x768", description="Dimensions: '512x512', '512x768', '768x512', 'square', 'portrait', 'landscape'.")
    response_format: Optional[str] = Field("url", description="The format in which the generated images are returned: 'url' or 'b64_json'.")
    model: Optional[str] = Field("perchance-image", description="Model identifier (e.g. 'perchance-image', 'dall-e-3').")
    style: Optional[str] = Field("Painted Anime Plus", description="Art style preset or name (e.g. 'Painted Anime Plus', 'Cinematic', 'Digital Painting').")
    negative_prompt: Optional[str] = Field("", description="Things to avoid in the generated image.")
    guidance_scale: Optional[int] = Field(7, description="Guidance scale / CFG prompt strength (1 to 20).", ge=1, le=20)
    seed: Optional[str] = Field("", description="Random seed for reproducibility.")

class NativeGenerateRequest(BaseModel):
    prompt: str = Field(..., description="Prompt describing the scene to generate.")
    negative_prompt: Optional[str] = Field("", description="Negative prompt / elements to avoid.")
    aspect_ratio: Optional[str] = Field("512x768", description="Shape / aspect ratio ('512x768', '512x512', '768x512', 'portrait', 'landscape', 'square').")
    style: Optional[str] = Field("Painted Anime Plus", description="Art style preset name from all_styles.json.")
    style_mix: Optional[str] = Field("Not Mix", description="Style mixing setting ('Not Mix' or style name).")
    guidance_scale: Optional[int] = Field(7, description="Guidance scale (CFG) (1-20).", ge=1, le=20)
    seed: Optional[str] = Field("", description="Specific seed number or leave empty for random.")
    num_images: Optional[int] = Field(1, description="Number of images to generate (1 to 6).", ge=1, le=6)
    response_format: Optional[str] = Field("both", description="Return format: 'url', 'b64', or 'both'.")


def sse_pack(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------

@app.get("/", summary="API Root & Overview")
def root(request: Request):
    base_url = str(request.base_url).rstrip("/")
    return {
        "name": "Perchance AI Image Proxy API",
        "version": "2.0.0",
        "status": "online",
        "ready": pool_initialized.is_set(),
        "documentation": f"{base_url}/docs",
        "redoc": f"{base_url}/redoc",
        "endpoints": {
            "openai_compatible": {
                "method": "POST",
                "path": "/v1/images/generations",
                "description": "Standard OpenAI DALL-E compatible endpoint"
            },
            "native_json": {
                "method": "POST",
                "path": "/api/v1/generate",
                "description": "Extended JSON generation endpoint with full Perchance controls"
            },
            "raw_binary": {
                "method": "POST",
                "path": "/api/v1/generate/raw",
                "description": "Direct binary PNG image endpoint (ideal for terminal curl & bots)"
            },
            "sse_stream": {
                "method": "POST",
                "path": "/api/v1/generate/stream",
                "description": "Server-Sent Events streaming endpoint with real-time stage updates"
            },
            "styles_list": {
                "method": "GET",
                "path": "/v1/styles",
                "description": "List all 100+ available art style presets"
            },
            "health_check": {
                "method": "GET",
                "path": "/v1/health",
                "description": "Service readiness and background pool health status"
            }
        }
    }


# --- 1. OpenAI-Compatible Image Generation API ---
@app.post("/v1/images/generations", summary="OpenAI-Compatible Image Generation")
def openai_generate_images(payload: OpenAIImageRequest, request: Request):
    """
    Standard OpenAI DALL-E image generation endpoint.
    Compatible with OpenAI Python/Node SDK, LangChain, LibreChat, NextChat, Dify, etc.
    """
    base_url = str(request.base_url).rstrip("/")
    results = execute_generation_job(
        prompt=payload.prompt,
        negative_prompt=payload.negative_prompt or "",
        aspect_ratio=payload.size or "512x768",
        style=payload.style or "Painted Anime Plus",
        guidance_scale=payload.guidance_scale or 7,
        seed=payload.seed or "",
        num_images=payload.n or 1
    )

    data = []
    return_b64 = payload.response_format == "b64_json"
    
    for item in results:
        entry = {}
        entry["url"] = f"{base_url}/gens/{item['filename']}"
        if return_b64:
            entry["b64_json"] = item["b64"]
        data.append(entry)

    return {
        "created": int(time.time()),
        "data": data
    }


# --- 2. Extended Native REST API ---
@app.post("/api/v1/generate", summary="Native Extended Image Generation")
@app.post("/api/generate", include_in_schema=False)
def native_generate_images(payload: NativeGenerateRequest, request: Request):
    """
    Rich Perchance image generation endpoint with negative prompts, styles, and seeds.
    """
    base_url = str(request.base_url).rstrip("/")
    results = execute_generation_job(
        prompt=payload.prompt,
        negative_prompt=payload.negative_prompt or "",
        aspect_ratio=payload.aspect_ratio or "512x768",
        style=payload.style or "Painted Anime Plus",
        style_mix=payload.style_mix or "Not Mix",
        guidance_scale=payload.guidance_scale or 7,
        seed=payload.seed or "",
        num_images=payload.num_images or 1
    )

    fmt = (payload.response_format or "both").lower()
    include_url = fmt in ("url", "both")
    include_b64 = fmt in ("b64", "both")

    images = []
    for item in results:
        img_dict = {"index": item["index"], "filename": item["filename"]}
        if include_url:
            img_dict["url"] = f"{base_url}/gens/{item['filename']}"
        if include_b64:
            img_dict["b64"] = item["b64"]
        images.append(img_dict)

    return {
        "status": "success",
        "created": int(time.time()),
        "prompt": payload.prompt,
        "style": payload.style,
        "aspect_ratio": payload.aspect_ratio,
        "count": len(images),
        "images": images
    }


# --- 3. Direct Binary Raw Image Endpoint ---
@app.post("/api/v1/generate/raw", summary="Direct Binary Image (POST)")
@app.post("/api/generate/raw", include_in_schema=False)
def generate_raw_post(payload: NativeGenerateRequest):
    """
    Returns raw image/png bytes directly.
    Ideal for terminal pipe usage: curl -X POST ... --output image.png
    """
    results = execute_generation_job(
        prompt=payload.prompt,
        negative_prompt=payload.negative_prompt or "",
        aspect_ratio=payload.aspect_ratio or "512x768",
        style=payload.style or "Painted Anime Plus",
        style_mix=payload.style_mix or "Not Mix",
        guidance_scale=payload.guidance_scale or 7,
        seed=payload.seed or "",
        num_images=1
    )

    if not results:
        raise HTTPException(status_code=500, detail="Generation completed but no image was produced.")

    img_bytes = base64.b64decode(results[0]["b64"])
    mime_type, _ = detect_image_type(img_bytes)
    return Response(
        content=img_bytes,
        media_type=mime_type,
        headers={"Content-Disposition": f"inline; filename={results[0]['filename']}"}
    )

@app.get("/api/v1/generate/raw", summary="Direct Binary Image (GET)")
@app.get("/api/generate/raw", include_in_schema=False)
def generate_raw_get(
    prompt: str = Query(..., description="Prompt describing the image"),
    style: Optional[str] = Query("Painted Anime Plus", description="Art style preset"),
    aspect_ratio: Optional[str] = Query("512x768", description="Shape: 512x768, 512x512, 768x512"),
    negative_prompt: Optional[str] = Query("", description="Negative prompt"),
    guidance_scale: Optional[int] = Query(7, description="Guidance scale 1-20"),
    seed: Optional[str] = Query("", description="Seed value")
):
    """
    Quick GET endpoint returning raw image bytes for instant browser/terminal checks.
    """
    results = execute_generation_job(
        prompt=prompt,
        negative_prompt=negative_prompt,
        aspect_ratio=aspect_ratio,
        style=style,
        guidance_scale=guidance_scale,
        seed=seed,
        num_images=1
    )

    if not results:
        raise HTTPException(status_code=500, detail="Generation failed.")

    img_bytes = base64.b64decode(results[0]["b64"])
    mime_type, _ = detect_image_type(img_bytes)
    return Response(
        content=img_bytes,
        media_type=mime_type,
        headers={"Content-Disposition": f"inline; filename={results[0]['filename']}"}
    )



# --- 4. Server-Sent Events (SSE) Streaming API ---
@app.post("/api/v1/generate/stream", summary="Real-Time SSE Stream")
@app.post("/api/generate/stream", include_in_schema=False)
def generate_image_stream_endpoint(payload: NativeGenerateRequest, request: Request):
    """
    Streams live generation stages and image base64 chunks progressively via SSE.
    """
    base_url = str(request.base_url).rstrip("/")

    def stream_generator():
        import queue
        q = queue.Queue()

        def event_cb(event_type, event_data):
            if event_type == "image" and "filename" in event_data:
                event_data["url"] = f"{base_url}/gens/{event_data['filename']}"
            q.put((event_type, event_data))

        def worker():
            try:
                execute_generation_job(
                    prompt=payload.prompt,
                    negative_prompt=payload.negative_prompt or "",
                    aspect_ratio=payload.aspect_ratio or "512x768",
                    style=payload.style or "Painted Anime Plus",
                    style_mix=payload.style_mix or "Not Mix",
                    guidance_scale=payload.guidance_scale or 7,
                    seed=payload.seed or "",
                    num_images=payload.num_images or 1,
                    event_callback=event_cb
                )
            except Exception as e:
                q.put(("error", str(e)))
            finally:
                q.put(("EOF", None))

        t = threading.Thread(target=worker, daemon=True)
        t.start()

        while True:
            try:
                ev_type, ev_data = q.get(timeout=200)
                if ev_type == "EOF":
                    break
                yield sse_pack(ev_type, ev_data)
            except Exception:
                yield sse_pack("error", "Stream timeout or worker disconnect")
                break

    return StreamingResponse(stream_generator(), media_type="text/event-stream")


# --- 5. Styles, Models & Health Endpoints ---
@app.get("/v1/models", summary="OpenAI Models List")
@app.get("/api/v1/models", include_in_schema=False)
def get_models():
    return {
        "object": "list",
        "data": [
            {"id": "perchance-image", "object": "model", "created": 1700000000, "owned_by": "perchance"},
            {"id": "dall-e-3", "object": "model", "created": 1700000000, "owned_by": "perchance"},
            {"id": "dall-e-2", "object": "model", "created": 1700000000, "owned_by": "perchance"}
        ]
    }

@app.get("/v1/styles", summary="List All Art Styles")
@app.get("/api/v1/styles", include_in_schema=False)
def get_styles():
    return {
        "count": len(STYLES_LIST),
        "styles": STYLES_LIST
    }

@app.get("/v1/health", summary="Health Check")
@app.get("/api/v1/status", summary="Browser Pool Status")
@app.get("/api/status", include_in_schema=False)
def get_health():
    return {
        "status": "online",
        "ready": pool_initialized.is_set(),
        "error": pool_error,
        "active_tabs": len(tab_pool),
        "gens_directory": GENS_DIR
    }


# ---------------------------------------------------------------------------
# Direct CLI Runner
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    import uvicorn
    print("\n" + "=" * 60)
    print("   Perchance AI Image Generator Proxy API Server")
    print("=" * 60)
    print(" * Local API URL:     http://127.0.0.1:8000")
    print(" * Swagger Docs:      http://127.0.0.1:8000/docs")
    print(" * ReDoc:             http://127.0.0.1:8000/redoc")
    print(" * OpenAI Endpoint:   http://127.0.0.1:8000/v1/images/generations")
    print(" * Raw Image Stream:  http://127.0.0.1:8000/api/v1/generate/raw")

    print("=" * 60 + "\n")
    uvicorn.run("app:app", host="127.0.0.1", port=int(os.environ.get("PERCHANCE_API_PORT", "8000")), reload=False)
