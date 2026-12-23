// Lines from the keyboard or a pipe. Text typed while Keel works waits its turn, and a question takes only what is typed after it.
import readline from "node:readline";

const PASTE_MS = 40;

export class Input {
  private rl: readline.Interface;
  private queue: string[] = [];
  private lines: string[] = [];
  private timer?: NodeJS.Timeout;
  private waiting?: (text: string | undefined) => void;
  private asking?: (text: string | undefined) => void;
  private terminal: boolean;
  closed = false;

  constructor(
    onInterrupt: () => void,
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stderr,
    terminal = !!process.stdin.isTTY,
  ) {
    this.terminal = terminal;
    this.rl = readline.createInterface({ input, output, terminal, prompt: "› ", historySize: 200 });
    this.rl.on("line", (line) => this.line(line));
    this.rl.on("SIGINT", onInterrupt);
    this.rl.on("close", () => {
      this.closed = true;
      this.flush();
      this.asking?.(undefined);
      this.waiting?.(undefined);
    });
  }
  get waitingLines() {
    return this.queue.length;
  }
  get typed() {
    return this.rl.line ?? "";
  }
  private line(line: string) {
    if (this.asking) {
      const answer = this.asking;
      this.asking = undefined;
      return answer(line);
    }
    this.lines.push(line);
    if (line.endsWith("\\")) return clearTimeout(this.timer);
    // A paste arrives as many lines at once. Send it as one message, and wait for Enter if the last one has no end yet.
    clearTimeout(this.timer);
    if (this.terminal) this.timer = setTimeout(() => !this.typed && this.flush(), PASTE_MS);
    else this.flush();
  }
  private flush() {
    clearTimeout(this.timer);
    const text = this.lines
      .map((l) => l.replace(/\\$/, ""))
      .join("\n")
      .trim();
    this.lines = [];
    if (!text) {
      if (this.waiting && !this.closed) this.rl.prompt();
      return;
    }
    const next = this.waiting;
    this.waiting = undefined;
    if (next) next(text);
    else this.queue.push(text);
  }
  // Undefined means there is no more input.
  next(): Promise<string | undefined> {
    const queued = this.queue.shift();
    if (queued !== undefined || this.closed) return Promise.resolve(queued);
    return new Promise((resolve) => {
      this.waiting = resolve;
      this.rl.setPrompt("› ");
      this.rl.prompt();
    });
  }
  ask(question: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.closed || signal?.aborted) return Promise.resolve(undefined);
    // Anything already typed was not an answer to this.
    this.flush();
    this.rl.setPrompt(question);
    if (this.typed) this.clear();
    return new Promise((resolve) => {
      const done = (answer: string | undefined) => {
        signal?.removeEventListener("abort", stop);
        this.asking = undefined;
        resolve(answer);
      };
      const stop = () => done(undefined);
      signal?.addEventListener("abort", stop, { once: true });
      this.asking = done;
      this.rl.prompt();
    });
  }
  // Forget lines still waiting for the rest of a message.
  drop() {
    this.lines = [];
    clearTimeout(this.timer);
  }
  // Drop a half-typed line. True when there was one.
  clear() {
    const pending = this.lines.length > 0;
    this.lines = [];
    clearTimeout(this.timer);
    if (!this.typed) {
      if (pending) this.rl.prompt();
      return pending;
    }
    this.rl.write(null, { ctrl: true, name: "e" });
    this.rl.write(null, { ctrl: true, name: "u" });
    return true;
  }
  prompt() {
    this.rl.prompt();
  }
  close() {
    this.rl.close();
  }
}
