import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { extname } from "node:path";
import type { ToolDef } from "../tools.ts";

// image_view: view_image tool. Returns the image as a base64 data payload
// that callers attach to the tool_result Part as `image: { mediaType, data }`.
// The native-tools wire format then emits it as an image_url content block so
// vision-capable models can inspect it.
// Callers must run guard.check on the tool call before invoking runImageView.

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB

export const IMAGE_VIEW_TOOL: ToolDef = {
  name: "view_image",
  description:
    "Read an image file and return it so you can see its contents. " +
    "Supported formats: JPEG, PNG, GIF, WebP, BMP. File must be under 5 MiB.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the image file, absolute or relative to the working directory",
      },
    },
    required: ["path"],
  },
};

// Approximate token cost of an image at OpenAI-compatible "auto" detail.
// Real cost depends on dimensions; 1500 is a conservative estimate for a medium image.
export const IMAGE_TOKEN_ESTIMATE = 1500;

export function runImageView(
  args: Record<string, unknown>,
  record?: (name: string, data?: Record<string, unknown>) => void,
): {
  output: string;
  image?: { mediaType: string; data: string };
  isError: boolean;
} {
  const p = args.path;
  if (typeof p !== "string" || !p) {
    return { output: 'error: argument "path" must be a non-empty string', isError: true };
  }
  const absPath = resolve(process.cwd(), p);
  const ext = extname(absPath).toLowerCase();
  const mediaType = MIME[ext];
  if (!mediaType) {
    return {
      output: `error: unsupported image format "${ext}". Supported: ${Object.keys(MIME).join(", ")}`,
      isError: true,
    };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(absPath);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    return { output: `error: ${err.code ? `${err.code} ` : ""}${err.message}`, isError: true };
  }
  if (buf.length > MAX_IMAGE_BYTES) {
    // Return error result instead of throwing so the run doesn't crash
    return {
      output: `error: image file is ${(buf.length / 1024 / 1024).toFixed(1)} MiB; maximum is 5 MiB`,
      isError: true,
    };
  }
  record?.("tool.image_view.view_image", { path: p, bytes: buf.length, mediaType });
  return {
    output: `Image: ${p} (${mediaType}, ${buf.length} bytes)`,
    image: { mediaType, data: buf.toString("base64") },
    isError: false,
  };
}
