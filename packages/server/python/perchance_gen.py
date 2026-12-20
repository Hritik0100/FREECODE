#!/usr/bin/env python3
"""Perchance image generation harness (no LLM, no API key).

Perchance's official image API (https://perchance.org/api-gen, the same
backend as https://perchance.org/perchance-ai-api) only works inside a
browser: an <iframe> of the embed page generates the image and posts the
result back with postMessage ({type: "finished", dataUrl, seed}).

This script drives that flow with Playwright + the system Chrome:
  1. warm the perchance.org origin (Cloudflare) in a real page visit,
  2. load a tiny parent page embedding
     https://image-generation.perchance.org/embed#{...job...},
  3. wait for the "finished" postMessage, save the dataUrl bytes to disk.

Input (stdin, one JSON object):
  {"jobs": [{"prompt": str, "resolution": "768x512", "seed": 7,
              "negativePrompt": "", "out": "/abs/path.jpg"}, ...],
   "timeoutPerJob": 120}
Output (stdout, ONE JSON line):
  {"results": [{"ok": true, "out": path, "seed": 7, "bytes": 12345} |
                {"ok": false, "out": path, "error": "..."}]}
Nothing else is ever printed to stdout; diagnostics go to stderr.
"""

import base64
import json
import os
import sys
import time
import urllib.parse

EMBED = "https://image-generation.perchance.org/embed"
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
)

PARENT_HTML = """<html><body style="margin:0">
<iframe id="f" width="640" height="640" style="border:0" src="{embed}"></iframe>
<script>
window.__result = null;
window.addEventListener('message', function (e) {{
  var d = e.data || {{}};
  if (d.type === 'finished' && d.dataUrl) {{
    window.__result = {{ dataUrl: d.dataUrl, seed: (d.seedUsed !== undefined ? d.seedUsed : d.seed) }};
  }}
}});
</script></body></html>"""


def log(*args):
    print("[perchance]", *args, file=sys.stderr, flush=True)


async def generate_one(page, job, timeout_s):
    payload = {
        "prompt": job["prompt"],
        "negativePrompt": job.get("negativePrompt") or "",
        "seed": job.get("seed") if job.get("seed") is not None else -1,
        "resolution": job.get("resolution") or "768x768",
        "guidanceScale": job.get("guidanceScale") or 7.0,
        "channel": "stable-diffusion-ai",
        "subChannel": "public",
        "requestId": "0." + str(int(time.time() * 1000) % 10**16),
        "iframeId": "tuirag-" + str(int(time.time() * 1000) % 10**8),
    }
    embed_url = EMBED + "#" + urllib.parse.quote(json.dumps(payload))
    await page.set_content(PARENT_HTML.format(embed=embed_url))
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        await page.wait_for_timeout(1000)
        result = await page.evaluate("() => window.__result")
        if result and result.get("dataUrl"):
            return result
    return None


def save_data_url(data_url, out_path):
    header, _, b64 = data_url.partition(",")
    raw = base64.b64decode(b64)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(raw)
    return len(raw)


async def main():
    spec = json.load(sys.stdin)
    jobs = spec.get("jobs") or []
    timeout_per_job = int(spec.get("timeoutPerJob") or 120)

    from playwright.async_api import async_playwright

    results = []
    async with async_playwright() as p:
        launch_kwargs = {
            "headless": True,
            "args": ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
        }
        try:
            browser = await p.chromium.launch(channel="chrome", **launch_kwargs)
        except Exception:
            browser = await p.chromium.launch(**launch_kwargs)
        try:
            ctx = await browser.new_context(
                user_agent=UA, viewport={"width": 900, "height": 900}
            )
            await ctx.add_init_script(
                "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});"
            )
            page = await ctx.new_page()
            # Warm the perchance.org origin so Cloudflare lets the embed through.
            try:
                await page.goto("https://perchance.org/", wait_until="domcontentloaded", timeout=60_000)
            except Exception as e:  # warm-up is best-effort; embed may still work
                log("warm-up failed (continuing):", e)
            for job in jobs:
                out = job.get("out") or ""
                try:
                    result = await generate_one(page, job, timeout_per_job)
                    if not result:
                        results.append({
                            "ok": False, "out": out,
                            "error": f"timed out after {timeout_per_job}s waiting for Perchance to finish the image",
                        })
                        continue
                    nbytes = save_data_url(result["dataUrl"], out)
                    results.append({
                        "ok": True, "out": out,
                        "seed": result.get("seed"), "bytes": nbytes,
                    })
                except Exception as e:
                    results.append({"ok": False, "out": out, "error": str(e)[:300]})
        finally:
            await browser.close()
    print(json.dumps({"results": results}), flush=True)


if __name__ == "__main__":
    import asyncio

    asyncio.run(main())
