function missingWrapper(text: string): boolean {
  return (
    !text.includes("\x3ctool_call>") &&
    /\x3cfunction=[a-zA-Z0-9_-]+>/.test(text) &&
    /\x3c\/function>\s*\x3c\/tool_call>\s*$/.test(text)
  );
}

export function correction(text: string): string | undefined {
  if (!missingWrapper(text)) return;
  return "No tool ran. The previous function request was missing its opening tool_call wrapper. Start the native call with <tool_call> before the function tag, close it with </tool_call>, then wait for the result. No prose.";
}
