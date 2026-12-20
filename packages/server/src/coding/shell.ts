/**
 * One place for platform-specific process details. The coding tools must behave
 * the same when FREECODE is launched from Windows cmd.exe, macOS zsh or Linux sh.
 */

export function shellCommand(command: string): string[] {
  if (process.platform === "win32") {
    // cmd.exe is present on every Windows install and supports &&, pipes and
    // the package-manager commands the agent uses most.
    return [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", command];
  }
  return ["/bin/sh", "-c", command];
}

export function killCommand(pid: number): string[] {
  if (process.platform === "win32") {
    return ["taskkill", "/pid", String(pid), "/T", "/F"];
  }
  // SIGTERM first, then SIGKILL so grandchildren holding pipes cannot hang us.
  return ["/bin/sh", "-c", `kill ${pid} 2>/dev/null; sleep 1; kill -9 ${pid} 2>/dev/null; true`];
}

export function pythonBinary(): string {
  return process.env.TUISEARCH_PYTHON || (process.platform === "win32" ? "python" : "python3");
}
