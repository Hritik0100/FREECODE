import { closeSync, openSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { killCommand, shellCommand } from "./shell";

/**
 * Long-running commands (servers, fuzzers, scans, RE sessions) must not block a
 * turn, and must survive the 10-minute foreground cap. They run detached with
 * their output going to a log file the agent can read whenever it wants.
 */

export type Job = {
  id: string;
  command: string;
  cwd: string;
  logPath: string;
  pid: number;
  startedAt: number;
  exitCode: number | null;
};

const jobs = new Map<string, Job>();
let counter = 0;

export function jobsDir(workspace: string): string {
  return join(workspace, ".freecode", "jobs");
}

export async function startJob(options: { command: string; cwd: string }): Promise<Job> {
  const dir = jobsDir(options.cwd);
  await mkdir(dir, { recursive: true });
  const id = `j${++counter}`;
  const logPath = join(dir, `${id}.log`);

  // An append fd for stdout and stderr keeps the log in real command order.
  const fd = openSync(logPath, "a");
  const proc = Bun.spawn(shellCommand(options.command), {
    cwd: options.cwd,
    stdout: fd,
    stderr: fd,
    env: { ...process.env },
  });
  closeSync(fd);

  const job: Job = {
    id,
    command: options.command,
    cwd: options.cwd,
    logPath,
    pid: proc.pid,
    startedAt: Date.now(),
    exitCode: null,
  };
  jobs.set(id, job);
  proc.unref();
  void proc.exited.then((code) => {
    job.exitCode = code;
  });
  return job;
}

export function listJobs(): Job[] {
  return [...jobs.values()];
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export async function readJobLog(id: string, lines: number): Promise<string> {
  const job = jobs.get(id);
  if (!job) return `error: unknown job ${id} (use jobs {action:"list"})`;
  const text = await readFile(job.logPath, "utf8").catch(() => "");
  const all = text.split(/\r?\n/);
  return all.slice(Math.max(0, all.length - Math.max(1, lines))).join("\n").trim();
}

export function killJob(id: string): string {
  const job = jobs.get(id);
  if (!job) return `error: unknown job ${id}`;
  if (job.exitCode !== null) return `job ${id} already exited with code ${job.exitCode}`;
  const proc = Bun.spawn(killCommand(job.pid), {
    stdout: "ignore",
    stderr: "ignore",
  });
  void proc.exited;
  return `kill sent to job ${id} (pid ${job.pid})`;
}

export function jobStatus(job: Job): string {
  if (job.exitCode === null) return "running";
  return job.exitCode === 0 ? "done" : `exited ${job.exitCode}`;
}
