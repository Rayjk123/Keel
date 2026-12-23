// When the model server rejects a tool call it could not parse, tell the model what was wrong instead of sending the same request again.
import { ModelError } from "../errors.ts";
import { say, type Message } from "../messages.ts";

const REJECTED_CALLS = 4;

export class RejectedCall extends ModelError {
  problem: string;
  constructor(message: string, problem: string) {
    super(message);
    this.problem = problem;
  }
}

export function rejectedCall(body: string): string | undefined {
  let said: unknown = body;
  try {
    const error = JSON.parse(body)?.error;
    said = error?.message ?? error;
  } catch {}
  if (typeof said !== "string" || !/^\s*error parsing tool call\b/i.test(said)) return;
  const at = said.lastIndexOf("err=");
  if (at < 0) return "it could not be parsed";
  const reason = said
    .slice(at + 4)
    .trim()
    .slice(0, 200);
  const raw = /raw='([\s\S]*)'/.exec(said.slice(0, at))?.[1];
  return raw ? `${reason}. It began with ${raw.slice(0, 40).replaceAll("err=", "err =")}` : reason;
}

const NATIVE =
  "Arguments must be one JSON object, with quotes, backslashes and line breaks escaped inside strings.";
export const TEXT = "Do not call tools. Write the command in one ```bash block in your reply.";

export class RejectedCalls {
  private fix: string;
  private streak = 0;
  private note?: Message;
  constructor(fix = NATIVE) {
    this.fix = fix;
  }
  clear() {
    this.streak = 0;
    this.note = undefined;
  }
  answer(error: unknown, messages: Message[]) {
    if (!(error instanceof RejectedCall) || ++this.streak >= REJECTED_CALLS) throw error;
    if (this.note && messages.at(-1) === this.note) messages.pop();
    this.note = say(
      "user",
      `Your last tool call was not valid JSON, so nothing ran: ${error.problem}\n${this.fix}` +
        (this.streak > 1
          ? ` This has now failed ${this.streak} times in a row. Do not send that call again. Do the step another way, with a different command or several short calls.`
          : " Correct it, or do the step another way."),
    );
    messages.push(this.note);
  }
}
