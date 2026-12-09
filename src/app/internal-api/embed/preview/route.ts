import { serveEmbedPreview } from "@/lib/embed/serve";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return serveEmbedPreview(req);
}
