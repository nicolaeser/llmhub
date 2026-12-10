import "server-only";
import type { Sharp, SharpOptions } from "sharp";

export async function imageOf(input: Uint8Array, options: SharpOptions): Promise<Sharp> {
  const { default: sharp } = await import("sharp");
  return sharp(input, options);
}
