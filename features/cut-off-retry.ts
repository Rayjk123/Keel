// cut_off_retry: when a reply hits the output limit, tell the model and let it try again instead of acting on half a reply. Off, the reply is taken as it is.
import { say, type Message } from "../messages.ts";
import { CUT_OFF } from "../prompts.ts";
import type { Features } from "./index.ts";

export function cutOffNote(reply: Message, features: Features): Message | undefined {
  return features.cut_off_retry && reply.finish === "length"
    ? say("user", CUT_OFF, true)
    : undefined;
}
