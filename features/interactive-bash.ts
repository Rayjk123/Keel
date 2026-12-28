import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { openSync, closeSync, readSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ToolDef } from "../tools.ts";
import { ToolError } from "../tools.ts";

// interactive_bash: bash_background / bash_read / bash_send / bash_stop tools.
// Background processes are stored in a module-level map keyed by an integer id.
// All live non-kept processes are killed when cleanupBackgroundProcesses() is called.
// keep_running processes write to a log file and unref from the Node event loop so they
// survive Keel's exit. listKeptProcesses() returns their pids and log paths.

export type BgContext = {
  // Returns {argv, env} for a command. Defaults to no transformation.
  launch?: (argv: string[]) => { argv: string[]; env?: NodeJS.ProcessEnv };
  // Returns an error string if the input should be refused (for bash_send).
  checkInput?: (text: string, procId: number, signal?: AbortSignal) => Promise<string | undefined>;
  // Ask a yes/no question (for keep_running approval).
  checkKeepRunning?: (command: string, signal?: AbortSignal) => Promise<string | undefined>;
  // Records a named trace event.
  record?: (name: string, data?: Record<string, unknown>) => void;
  // Whether the process was started in a sandbox.
  sandboxed?: boolean;
  // Cancellation signal.
  signal?: AbortSignal;
  // Set of process ids started in this run (for issue 9: list only current run's procs).
  runProcs?: Set<number>;
};

type BgProcess = {
  child: ChildProcess;
  buf: string;
  readOffset: number; // chars returned to model so far
  done: boolean;
  exitCode: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  keep: boolean; // keep_running: won't be killed on cleanup
  logPath?: string; // for keep processes
  logOffset: number; // bytes read from log file so far (keep processes)
  waitCount: number; // consecutive bash_reads that returned "(no new output)"
  ptyChildPid?: number; // pid of the bash child inside the PTY relay, for cleanup
};

let nextId = 1;
const procs = new Map<number, BgProcess>();

const MAX_BUF = 2_000_000; // chars; older data is dropped when exceeded
const MAX_READ = 8_000; // max chars per bash_read
const MAX_STOP = 20_000; // max chars from bash_stop

// Python helper for PTY support (allocates a real TTY for the subprocess).
// sys.argv[1] is the command to run.
// - Writes "PTY_PID:{child_pid}\n" to stderr so Node can read the child's group pid.
// - On SIGTERM/SIGINT, kills the child's process group before exiting.
// - On stdin EOF, stops watching stdin but keeps relaying output until the child exits.
const PTY_PYTHON = `import pty,os,sys,select,signal as _sg
m,s=pty.openpty()
pid=os.fork()
if pid==0:
 os.close(m);os.setsid()
 import fcntl,termios
 try:fcntl.ioctl(s,termios.TIOCSCTTY,0)
 except:pass
 for fd in(0,1,2):os.dup2(s,fd)
 os.close(s)
 os.execvp('bash',['bash','-c',sys.argv[1]])
os.close(s)
sys.stderr.write('PTY_PID:'+str(pid)+'\\n')
sys.stderr.flush()
def _term(n,f):
 try:os.kill(-pid,9)
 except:pass
 sys.exit(0)
_sg.signal(_sg.SIGTERM,_term)
_sg.signal(_sg.SIGINT,_term)
watch_stdin=True
while True:
 fds=[m]
 if watch_stdin:fds.append(0)
 try:r=select.select(fds,[],[],0.5)[0]
 except(OSError,ValueError):break
 if m in r:
  try:d=os.read(m,4096)
  except OSError:break
  os.write(1,d)
 if 0 in r:
  try:d=os.read(0,4096)
  except OSError:
   watch_stdin=False
   continue
  if not d:
   watch_stdin=False
   continue
  try:os.write(m,d)
  except OSError:break
_,st=os.waitpid(pid,0)
sys.exit((st>>8)&0xff)`;

function buildPtyArgv(command: string): string[] {
  return ["python3", "-c", PTY_PYTHON, command];
}

function checkPythonPty(): boolean {
  try {
    const r = spawnSync("python3", ["-c", "import pty"], { stdio: "ignore", timeout: 3000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

function killProc(p: BgProcess, sig: NodeJS.Signals = "SIGTERM") {
  if (p.done) return;
  try {
    if (p.child.pid && process.platform !== "win32") process.kill(-p.child.pid, sig);
    else p.child.kill(sig);
  } catch {}
  // For PTY processes, also kill the child's own process group (child called setsid).
  if (p.ptyChildPid) {
    try {
      process.kill(-p.ptyChildPid, "SIGKILL");
    } catch {}
  }
}

function get(id: number): BgProcess {
  const p = procs.get(id);
  if (!p) throw new ToolError(`no background process with id ${id}`);
  return p;
}

function destroyChild(p: BgProcess) {
  try {
    p.child.stdout?.destroy();
  } catch {}
  try {
    p.child.stderr?.destroy();
  } catch {}
  try {
    p.child.stdin?.destroy();
  } catch {}
  if (p.timer) {
    clearTimeout(p.timer);
    p.timer = null;
  }
}

export function cleanupBackgroundProcesses(keepRunning = false, runProcs?: Set<number>) {
  for (const [id, p] of procs) {
    if (runProcs && !runProcs.has(id)) continue; // skip processes from other runs
    if (p.keep && keepRunning) continue; // leave keep processes alive when requested
    killProc(p, "SIGKILL");
    destroyChild(p);
    procs.delete(id);
  }
}

export type KeptProcess = { id: number; pid: number; logPath: string };
export function listKeptProcesses(runProcs?: Set<number>): KeptProcess[] {
  const out: KeptProcess[] = [];
  for (const [id, p] of procs) {
    if (runProcs && !runProcs.has(id)) continue;
    if (p.keep && p.child.pid && p.logPath) {
      out.push({ id, pid: p.child.pid, logPath: p.logPath });
    }
  }
  return out;
}

function logDir(): string {
  const d = join(tmpdir(), "keel-bg");
  mkdirSync(d, { recursive: true });
  return d;
}

function appendBuf(p: BgProcess, data: Buffer) {
  if (!p.keep) {
    const newText = data.toString();
    if (p.buf.length + newText.length > MAX_BUF) {
      // Drop from front; adjust readOffset so it still points to valid data.
      const drop = Math.min(newText.length, p.buf.length);
      p.buf = p.buf.slice(drop) + newText;
      p.readOffset = Math.max(0, p.readOffset - drop);
    } else {
      p.buf += newText;
    }
  }
}

function waitForOutput(p: BgProcess, maxMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const startOffset = p.readOffset;
    const deadline = Date.now() + Math.min(maxMs, 60_000);
    const check = () => {
      if (signal?.aborted || p.done || p.buf.length > startOffset) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

function waitForKeepOutput(p: BgProcess, maxMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const initialLogOffset = p.logOffset;
    const deadline = Date.now() + Math.min(maxMs, 60_000);
    const check = () => {
      if (signal?.aborted || p.done) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        resolve();
        return;
      }
      try {
        const stat = statSync(p.logPath!);
        if (stat.size > initialLogOffset) {
          resolve();
          return;
        }
      } catch {}
      setTimeout(check, 100);
    };
    check();
  });
}

async function spawnBg(
  command: string,
  timeoutS: number,
  ctx: BgContext,
  keepRunning: boolean,
  useTerminal: boolean,
): Promise<number> {
  const id = nextId++;

  // Build argv
  let argv: string[];
  if (useTerminal) {
    if (!checkPythonPty()) {
      throw new ToolError(
        "terminal support requires python3 with the pty module; it is not available. Run without terminal: true.",
      );
    }
    argv = buildPtyArgv(command);
  } else {
    argv = ["bash", "-c", command];
  }

  // Apply sandbox/guard launch
  const { argv: launchArgv, env } = ctx.launch ? ctx.launch(argv) : { argv, env: undefined };

  let logPath: string | undefined;
  let logFd: number | undefined;

  if (keepRunning) {
    logPath = join(logDir(), `${id}-${Date.now()}.log`);
    logFd = openSync(logPath, "w");
  }

  // For keep_running + terminal, stderr is a pipe so the relay's "PTY_PID:..." line
  // goes to the listener below instead of appearing in the log file the model reads.
  const keepTerminalStderr = keepRunning && useTerminal;
  const child = spawn(launchArgv[0], launchArgv.slice(1), {
    stdio: keepRunning
      ? ["pipe", logFd!, keepTerminalStderr ? "pipe" : logFd!]
      : ["pipe", "pipe", "pipe"],
    detached: keepRunning || process.platform !== "win32",
    env: env ?? undefined,
  });

  if (logFd !== undefined) closeSync(logFd);

  const p: BgProcess = {
    child,
    buf: "",
    readOffset: 0,
    done: false,
    exitCode: null,
    timer: null,
    keep: keepRunning,
    logPath,
    logOffset: 0,
    waitCount: 0,
  };
  procs.set(id, p);
  ctx.runProcs?.add(id);

  if (!keepRunning) {
    child.stdout!.on("data", (b: Buffer) => appendBuf(p, b));
    if (useTerminal) {
      // Relay writes "PTY_PID:{pid}\n" to its stderr; parse it to track the child's group.
      // Child's own stderr arrives via the PTY master on stdout, not here.
      let stderrBuf = "";
      child.stderr!.on("data", (b: Buffer) => {
        stderrBuf += b.toString();
        const m = stderrBuf.match(/PTY_PID:(\d+)/);
        if (m) p.ptyChildPid = Number(m[1]);
      });
    } else {
      child.stderr!.on("data", (b: Buffer) => appendBuf(p, b));
    }
    if (timeoutS > 0) {
      p.timer = setTimeout(() => {
        if (!p.done) killProc(p, "SIGKILL");
      }, Math.min(timeoutS, 3600) * 1000);
      child.on("close", () => {
        if (p.timer) {
          clearTimeout(p.timer);
          p.timer = null;
        }
      });
    }
  } else {
    // Unref so we don't hold the Node event loop open.
    // For keep_running + terminal, also capture PTY_PID from the relay's stderr pipe.
    if (keepTerminalStderr) {
      let stderrBuf = "";
      child.stderr!.on("data", (b: Buffer) => {
        stderrBuf += b.toString();
        const m = stderrBuf.match(/PTY_PID:(\d+)/);
        if (m) p.ptyChildPid = Number(m[1]);
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (child.stderr as any)?.unref();
    }
    child.unref();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (child.stdout as any)?.unref();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (child.stdin as any)?.unref();
  }

  child.on("close", (code) => {
    p.done = true;
    p.exitCode = code;
  });

  ctx.record?.("tool.interactive_bash.start", {
    id,
    keep: keepRunning,
    terminal: useTerminal,
  });

  return id;
}

export const BACKGROUND_TOOLS: ToolDef[] = [
  {
    name: "bash_background",
    description:
      "Start a bash command in the background and return its process id. " +
      "Use bash_read to fetch output, bash_send to send input, and bash_stop to end it. " +
      "Useful for dev servers, test watchers, or any long-running command. " +
      "Set keep_running to leave the process alive after you finish (output goes to a log file). " +
      "Set terminal to run the command with a real TTY (requires python3).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The bash command to run" },
        timeout: {
          type: "number",
          description:
            "Seconds before the process is auto-killed (default 300, at most 3600; ignored when keep_running is true)",
        },
        keep_running: {
          type: "boolean",
          description:
            "Leave this running after you finish, for when the task asks for a running service. " +
            "The process is not auto-killed. Output goes to a log file; use bash_read to tail it.",
        },
        terminal: {
          type: "boolean",
          description:
            "Run with a real TTY attached, for programs that check isatty(). Requires python3. " +
            "Set this only when the program refuses to run without a terminal.",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "bash_read",
    description:
      "Read new output from a background process since the last call to bash_read. " +
      "Pass wait_ms to block until new output arrives or the timeout expires.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "number", description: "Process id returned by bash_background" },
        wait_ms: {
          type: "number",
          description:
            "Wait up to this many milliseconds for new output before returning. " +
            "Useful when waiting on a build or server startup. At most 60000.",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "bash_send",
    description: "Send text to the standard input of a background process.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "number", description: "Process id returned by bash_background" },
        text: {
          type: "string",
          description: "Text to send (a newline is appended automatically)",
        },
      },
      required: ["id", "text"],
    },
  },
  {
    name: "bash_stop",
    description: "Stop a background process and return any remaining output.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "number", description: "Process id returned by bash_background" },
      },
      required: ["id"],
    },
  },
];

function numArg(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n))
    throw new ToolError(`argument "${key}" must be a number`);
  return n;
}

function strArg(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new ToolError(`argument "${key}" must be a string`);
  return v;
}

function boolArg(args: Record<string, unknown>, key: string): boolean {
  const v = args[key];
  if (v === undefined || v === null) return false;
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  throw new ToolError(`argument "${key}" must be true or false`);
}

export async function runBackgroundTool(
  name: string,
  args: Record<string, unknown>,
  ctx: BgContext = {},
): Promise<{ output: string; isError: boolean }> {
  try {
    switch (name) {
      case "bash_background": {
        const command = strArg(args, "command");
        if (!command) throw new ToolError('argument "command" must not be empty');
        const keepRunning = boolArg(args, "keep_running");
        const useTerminal = boolArg(args, "terminal");
        const timeoutS = keepRunning
          ? 0 // no auto-kill for kept processes
          : typeof args.timeout === "number"
            ? (args.timeout as number)
            : args.timeout
              ? Number(args.timeout)
              : 300;

        // Always ask before keep_running since the process outlives the session.
        if (keepRunning && ctx.checkKeepRunning) {
          const refused = await ctx.checkKeepRunning(command, ctx.signal);
          if (refused) return { output: refused, isError: true };
        }

        const id = await spawnBg(
          command,
          Number.isFinite(timeoutS) ? timeoutS : 300,
          ctx,
          keepRunning,
          useTerminal,
        );
        ctx.record?.("tool.interactive_bash.bash_background", { id, keep: keepRunning });
        return { output: `pid:${id}`, isError: false };
      }

      case "bash_read": {
        const id = numArg(args, "id");
        const p = get(id);
        const waitMs =
          typeof args.wait_ms === "number" ? args.wait_ms : args.wait_ms ? Number(args.wait_ms) : 0;

        if (p.keep && p.logPath) {
          // For keep_running processes: read from log file with 8KB cap and wait_ms support.
          if (waitMs > 0 && !p.done) await waitForKeepOutput(p, waitMs, ctx.signal);

          // Read only new bytes from log file, up to MAX_READ bytes.
          let newText = "";
          try {
            const stat = statSync(p.logPath);
            const fileSize = stat.size;
            if (fileSize > p.logOffset) {
              const toRead = Math.min(fileSize - p.logOffset, MAX_READ * 4); // read up to 4× cap in bytes
              const buf = Buffer.alloc(toRead);
              const fd = openSync(p.logPath, "r");
              try {
                const bytesRead = readSync(fd, buf, 0, toRead, p.logOffset);
                p.logOffset += bytesRead;
                newText = buf.slice(0, bytesRead).toString();
              } finally {
                closeSync(fd);
              }
            }
          } catch {}

          // Apply MAX_READ cap to the text
          const chunk =
            newText.length > MAX_READ
              ? `[... ${newText.length - MAX_READ} chars omitted ...]\n` +
                newText.slice(newText.length - MAX_READ)
              : newText;

          const status = p.done ? `\n[process ${id} exited: ${p.exitCode ?? "signal"}]` : "";
          ctx.record?.("tool.interactive_bash.bash_read", { id, bytes: newText.length });

          if (!chunk) {
            p.waitCount++;
            return {
              output: `(no new output; still running, check ${p.waitCount})` + status,
              isError: false,
            };
          }
          p.waitCount = 0;
          return { output: chunk + status, isError: false };
        }

        if (waitMs > 0) await waitForOutput(p, waitMs, ctx.signal);

        const unread = p.buf.slice(p.readOffset);
        let chunk: string;
        if (unread.length > MAX_READ) {
          const dropped = unread.length - MAX_READ;
          chunk =
            `[... ${dropped} chars omitted ...]\n` + unread.slice(unread.length - (MAX_READ - 40));
        } else {
          chunk = unread;
        }
        p.readOffset = p.buf.length;
        const status = p.done ? `\n[process ${id} exited: ${p.exitCode ?? "signal"}]` : "";
        ctx.record?.("tool.interactive_bash.bash_read", { id, chars: unread.length });

        if (!chunk && !p.done) {
          // Make each consecutive "no new output" response unique to avoid loop detection.
          p.waitCount++;
          return { output: `(no new output; check ${p.waitCount})` + status, isError: false };
        }
        p.waitCount = 0;
        return { output: (chunk || "(no remaining output)") + status, isError: false };
      }

      case "bash_send": {
        const id = numArg(args, "id");
        const text = strArg(args, "text");
        const p = get(id);
        if (p.done) throw new ToolError(`process ${id} has already exited`);

        if (ctx.checkInput) {
          const refused = await ctx.checkInput(text, id, ctx.signal);
          if (refused) return { output: refused, isError: true };
        }

        p.child.stdin!.write(text + "\n");
        ctx.record?.("tool.interactive_bash.bash_send", { id });
        return { output: "sent", isError: false };
      }

      case "bash_stop": {
        const id = numArg(args, "id");
        const p = get(id);
        killProc(p, "SIGTERM");
        setTimeout(() => killProc(p, "SIGKILL"), 2000);
        destroyChild(p);
        procs.delete(id);
        const remaining = p.buf.slice(p.readOffset);
        const capped =
          remaining.length > MAX_STOP
            ? `[... ${remaining.length - MAX_STOP} chars omitted ...]\n` +
              remaining.slice(remaining.length - MAX_STOP)
            : remaining;
        ctx.record?.("tool.interactive_bash.bash_stop", { id });
        return { output: capped || "(no remaining output)", isError: false };
      }

      default:
        return { output: `unknown background tool: ${name}`, isError: true };
    }
  } catch (e) {
    if (e instanceof ToolError) return { output: `error: ${e.message}`, isError: true };
    throw e;
  }
}
