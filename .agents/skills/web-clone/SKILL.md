---
name: web-clone
description: "Study a website or screenshot and rebuild its UI from scratch. Use for 'clone/make it look like this site' — inspect structure, styles and interactions, then write original code. Offline archiving only when the user explicitly asks to save/download the site."
---

# Rebuild a site from scratch (default)

Do not crawl or mirror the site. Look at it fully, understand how it is built,
then write new code in the project's own stack. The goal is a faithful
recreation, not a copy of someone else's files.

## 1. Study the real page

1. Open the URL in the browser pane (`/agent-browser`, or `browser { action: "open", url }`). Wait for the page to render.
2. Capture structure and copy: `browser { action: "snapshot" }`, plus `browser { action: "text" }` for the readable page.
3. Capture the look: `mcp__chrome-devtools__take_screenshot` (hero + full page) and read the image visually. Read computed styles for the key elements (`browser { action: "eval" }` with `getComputedStyle`): font-family, font-size, line-height, colors, radii, gaps, paddings, container widths, shadow.
4. Map the interactions: nav, tabs, dropdowns, sticky header, hover states, modals, forms. Note empty/loading/error states if you can see them.
5. Write a short brief in `.tuisearch-research/<site>-brief.md`: sections, layout grid, type scale, palette, spacing rhythm, assets, what will be adapted.

If the user gave a **screenshot** instead of a URL, skip the fetching: read the
image fully, extract the same tokens, and rebuild. Never crawl for a screenshot.

## 2. Rebuild from scratch

- Use the repo's existing framework and component conventions. If the repo is empty, pick the stack the user asked for (or a simple Vite + React + CSS app) and say so.
- Build the page as real components: layout shell, header/nav, hero, content sections, footer. Use semantic HTML and accessible controls.
- Recreate the design with your own CSS/tokens: custom properties for the palette, spacing scale, type scale. Responsive breakpoints based on the observed layout, not guesses.
- Use placeholder or licensed assets. Do not hotlink or copy proprietary images, fonts or brand marks into a shipped product.
- For a JS-rendered app, rebuild the rendered result (what the user sees), not the server's empty `<div id="root">`.

## 3. Compare and iterate

- Run the app and compare section by section with the reference: widths, spacing, type size/weight, colors, borders, alignment, responsive behavior.
- Check console/network for missing assets and broken routes.
- Keep the recreation in the user's project, not a throwaway folder, unless they asked for a standalone demo.

## 4. Offline archive (only when explicitly asked)

If — and only if — the user says "save/download/mirror this site for offline use",
use `clone_site { url, directory, max_pages: 1 }`. It saves served HTML plus
same-origin assets and rewrites links. Verify by serving the folder locally.
This is an archive, not the recreation workflow above.

## 5. Rules

- Study first, code second. Never write a page before you have looked at the reference.
- Do not bulk-download a site to "learn" it; snapshots, screenshots and computed styles are enough.
- Do not reuse third-party trademarks or proprietary content in a shipped product without checking.
- Long installs/builds go to `bash { background: true }` and `jobs`.
