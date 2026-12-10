import { ZodError } from "zod";
import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createConversation, listConversations } from "@/lib/chat/conversations";
import { ApiProblem } from "@/lib/http/problem";
import { chatCreateBodySchema, chatListQuerySchema } from "@/schemas/app/chat";

export const dynamic = "force-dynamic";

function queryRefused(err: unknown): boolean {
  if (err instanceof ZodError) return true;
  if (err instanceof ApiProblem) return err.code === "VALIDATION";
  return err instanceof Error && err.message === "VALIDATION";
}

export const GET = appRoute({ permission: PERMISSIONS.CHAT_USE, query: chatListQuerySchema }, async ({ query }) => {
  try {
    return await listConversations(query);
  } catch (err) {
    if (queryRefused(err)) throw new ApiProblem("INVALID_PARAMETER", "the cursor or the search is invalid");
    throw err;
  }
});

export const POST = appRoute({ permission: PERMISSIONS.CHAT_USE, body: chatCreateBodySchema }, ({ body }) =>
  createConversation(body),
);
