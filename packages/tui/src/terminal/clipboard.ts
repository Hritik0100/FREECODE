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

async function capture(command: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(command, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? output : null;
  } catch {
    return null;
  }
}

/**
 * Read text from the OS clipboard. Used as a Ctrl+V fallback on terminals
 * (Windows Terminal, some Linux setups) where Ctrl+V is not a paste shortcut.
 */
export async function readText(): Promise<string | null> {
  if (process.platform === "win32") {
    for (const shell of ["powershell.exe", "pwsh.exe", "powershell", "pwsh"]) {
      const output = await capture([
        shell,
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw",
      ]);
      if (output !== null) return output;
    }
    return null;
  }
  if (process.platform === "darwin") return capture(["pbpaste"]);
  if (process.env.WAYLAND_DISPLAY) {
    const output = await capture(["wl-paste", "--no-newline"]);
    if (output !== null) return output;
  }
  const xclip = await capture(["xclip", "-selection", "clipboard", "-o"]);
  if (xclip !== null) return xclip;
  return capture(["xsel", "--clipboard", "--output"]);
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
    if (!copied) copied = (await run(["xsel", "--clipboard", "--input"], text)) || copied;
  }

  return copied;
}
