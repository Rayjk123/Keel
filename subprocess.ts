// A separate POSIX process group lets cancellation reach the shell's children.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
export type Output = {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: NodeJS.ErrnoException;
};
export function command(
  argv: string[],
  timeout: number,
  signal?: AbortSignal,
  input?: string,
  extra: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    onData?: () => void;
    onOutput?: (bytes: Buffer) => void;
    grace?: number;
  } = {},
): Promise<Output> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const group = process.platform !== "win32";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(argv[0], argv.slice(1), {
        stdio: ["pipe", "pipe", "pipe"],
        detached: group,
        env: extra.env,
        cwd: extra.cwd,
      });
    } catch (e) {
      // Node throws for some of these, such as a path that runs through a file, instead of sending an error event.
      return resolve({
        stdout: "",
        stderr: "",
        status: null,
        signal: null,
        error: e as NodeJS.ErrnoException,
      });
    }
    child.stdin.on("error", () => {}); // Commands are allowed to exit without reading stdin.
    child.stdin.end(input);
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let size = 0,
      error: NodeJS.ErrnoException | undefined;
    let release: NodeJS.Timeout | undefined;
    let forced: NodeJS.Timeout | undefined;
    // A program that starts others in groups of their own can ask for time to stop them.
    function kill() {
      if (!extra.grace) return force();
      child.kill("SIGTERM");
      forced ??= setTimeout(force, extra.grace);
    }
    function force() {
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
      // A process that left the group can hold the output open. Stop waiting for it.
      release ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 500);
    }
    const timer = setTimeout(() => {
      error = Object.assign(Error("command timed out"), { code: "ETIMEDOUT" });
      kill();
    }, timeout);
    signal?.addEventListener("abort", kill, { once: true });
    for (const [stream, chunks] of [
      [child.stdout, stdout],
      [child.stderr, stderr],
    ] as const) {
      stream.on("data", (b: Buffer) => {
        size += b.length;
        extra.onData?.();
        if (stream === child.stdout) extra.onOutput?.(b);
        if (size > 50 * 1024 * 1024) {
          error = Error("command output too large");
          kill();
        } else chunks.push(b);
      });
    }
    child.on("error", (e) => {
      error = e;
    });
    child.on("close", (status, why) => {
      clearTimeout(timer);
      clearTimeout(release);
      clearTimeout(forced);
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) return reject(signal.reason);
      resolve({
        status,
        signal: why,
        error,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
      });
    });
  });
}
