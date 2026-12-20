import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ChatMessage } from "../providers/groq";
import { resolveWorkspacePath } from "./fsutils";
import {
  loadSession,
  saveSession,
  type CodingSession,
  type TurnFile,
  type TurnSnapshot,
} from "./context";

const MAX_SNAPSHOTS = 10;
const MAX_SNAPSHOT_MESSAGE_CHARS = 4_000;

/** Shrink tool output before it is stored in a session snapshot. */
export function compactTurnMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.role !== "tool" || !message.content || message.content.length <= MAX_SNAPSHOT_MESSAGE_CHARS) {
      return message;
    }
    return { ...message, content: `${message.content.slice(0, MAX_SNAPSHOT_MESSAGE_CHARS)}\n…[snapshot truncated]` };
  });
}

async function restoreFiles(files: TurnFile[], side: "before" | "after", workspace: string): Promise<number> {
  let restored = 0;
  for (const file of files) {
    const resolved = resolveWorkspacePath(file.path, workspace, false);
    if (!resolved.ok) continue;
    const value = side === "before" ? file.before : file.after;
    try {
      if (value === null) {
        await unlink(resolved.absolute).catch(() => {});
      } else {
        await mkdir(dirname(resolved.absolute), { recursive: true });
        await writeFile(resolved.absolute, value, "utf8");
      }
      restored++;
    } catch {
      // Keep restoring the remaining files.
    }
  }
  return restored;
}

export type UndoResult = {
  ok: boolean;
  reason?: string;
  files: number;
  messages: ChatMessage[];
  title: string;
};

function trimSnapshot(snapshot: TurnSnapshot, session: CodingSession): TurnSnapshot {
  return {
    ...snapshot,
    startIndex: Math.max(0, Math.min(snapshot.startIndex, session.messages.length)),
    messages: compactTurnMessages(snapshot.messages),
  };
}

/** Roll the last turn back: restore file contents and drop the turn from the transcript. */
export async function undoLastTurn(workspace: string, sessionId: string): Promise<UndoResult> {
  const session = await loadSession(workspace, sessionId);
  if (!session) return { ok: false, reason: "session not found", files: 0, messages: [], title: "" };
  const snapshot = session.undo?.pop();
  if (!snapshot) {
    return { ok: false, reason: "nothing to undo", files: 0, messages: session.messages, title: session.title };
  }

  const files = await restoreFiles(snapshot.files, "before", session.workspace);
  session.messages = session.messages.slice(0, snapshot.startIndex);
  session.redo = [...(session.redo ?? []), trimSnapshot(snapshot, session)].slice(-MAX_SNAPSHOTS);
  await saveSession(session);
  return { ok: true, files, messages: session.messages, title: session.title };
}

/** Re-apply the turn that was undone last. */
export async function redoLastTurn(workspace: string, sessionId: string): Promise<UndoResult> {
  const session = await loadSession(workspace, sessionId);
  if (!session) return { ok: false, reason: "session not found", files: 0, messages: [], title: "" };
  const snapshot = session.redo?.pop();
  if (!snapshot) {
    return { ok: false, reason: "nothing to redo", files: 0, messages: session.messages, title: session.title };
  }

  const files = await restoreFiles(snapshot.files, "after", session.workspace);
  session.messages = [...session.messages.slice(0, snapshot.startIndex), ...snapshot.messages];
  session.undo = [...(session.undo ?? []), trimSnapshot(snapshot, session)].slice(-MAX_SNAPSHOTS);
  await saveSession(session);
  return { ok: true, files, messages: session.messages, title: session.title };
}

export { MAX_SNAPSHOTS };
