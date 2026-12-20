import type { CliRenderer } from "@opentui/core";

async function run(command: string[], text: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(command, {
      stdin: Buffer.from(text),
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/**
 * Copy selected text to the clipboard. OSC 52 works over SSH and in most terminals;
 * the native helper keeps it working in terminals that ignore OSC 52.
 */
export async function copyText(renderer: CliRenderer, text: string): Promise<boolean> {
  let copied = false;
  try {
    copied = renderer.copyToClipboardOSC52(text) || copied;
  } catch {
    copied = false;
  }

  if (process.platform === "darwin") {
    copied = (await run(["pbcopy"], text)) || copied;
  } else if (process.platform === "win32") {
    copied = (await run(["clip"], text)) || copied;
  } else if (process.env.WAYLAND_DISPLAY) {
    copied = (await run(["wl-copy"], text)) || copied;
  } else {
    copied = (await run(["xclip", "-selection", "clipboard"], text)) || copied;
  }

  return copied;
}
