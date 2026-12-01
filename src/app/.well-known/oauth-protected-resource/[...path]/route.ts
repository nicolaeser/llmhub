import { corsPreflight } from "@/lib/oauth/errors";
import { protectedResourceResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  return protectedResourceResponse(path.join("/"));
}

export function OPTIONS() {
  return corsPreflight();
}
