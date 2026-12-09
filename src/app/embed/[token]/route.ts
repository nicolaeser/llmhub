import { serveEmbed } from "@/lib/embed/serve";

export const dynamic = "force-dynamic";

export async function GET(req: Request, context: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await context.params;
  return serveEmbed(req, token, "document");
}
