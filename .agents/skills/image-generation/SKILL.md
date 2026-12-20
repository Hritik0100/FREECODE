---
name: image-generation
description: Generate free AI images (heroes, backgrounds, logos, illustrations, anime, 3D, video frames) with the built-in generate_image tool — no API key or extra install needed.
---

# Image generation skill

Use the built-in `generate_image` tool whenever a task needs real artwork instead of CSS/SVG placeholders.
It runs locally through the free Perchance api-gen backend (no key, no token cost) and saves the images
inside the workspace so you can reference them from code.

## When to use
- Website hero images, backgrounds, logos, thumbnails, illustrations and icons.
- Anime / 3D / photorealistic characters, props, scenes and video frames.
- Any style that declares `needs: ["image-generation"]` (✦) — those REQUIRE generated images.

## How to call
- Single image: `generate_image { prompt, path, style, shape }`.
- Batch frames: `generate_image { prompts: [...], style, shape }` (up to 6 prompts per call).
- Styles: `anime`, `3d`, `photorealistic`, `cinematic`, `pixel`, `oil`, `watercolor`, `comic`,
  `fantasy`, `sci-fi`, `cyberpunk`, `minimalist`, `logo`, `background`.
- Shapes: `landscape` (16:9), `portrait`, `square`.
- Write detailed prompts: subject, setting, lighting, mood, composition, color palette.

## Requirements
- First use auto-installs the Python backend into `~/.config/freecode/coding/perchance-venv`
  and needs a local Chrome/Chromium install (already on most desktops).
- If generation reports a missing backend, run the install hint it prints, or install Chrome.
- Reference the saved relative file path in your HTML/JS/CSS/README; never hotlink stock images.
- Do not draw code stand-ins for images when `generate_image` can produce the real asset.
