import { Halt } from "../trajectory.ts";
export function proxyResponse(result: string, editing: boolean, answers: string[]) {
  let msg;
  try {
    msg = JSON.parse(result);
  } catch {
    throw new Halt("proxy_format");
  }
  if (editing && ["read", "edit"].includes(msg?.action)) {
    const { action, path, old_string, new_string } = msg;
    if (path !== "range.js") throw new Halt("guard_blocked");
    if (
      action === "edit" &&
      (!old_string || typeof old_string !== "string" || typeof new_string !== "string")
    )
      throw new Halt("proxy_format");
    const args = action === "read" ? { path } : { path, old_string, new_string };
    return Response.json({
      choices: [
        {
          message: {
            tool_calls: [{ function: { name: action, arguments: JSON.stringify(args) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
  }
  if (editing && msg?.action !== "reply") throw new Halt("proxy_format");
  if (typeof msg?.content !== "string" || msg.tool_calls) throw new Halt("proxy_format");
  answers.push(msg.content.trim());
  return Response.json({ choices: [{ message: { content: msg.content }, finish_reason: "stop" }] });
}
