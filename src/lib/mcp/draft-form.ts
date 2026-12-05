import "server-only";
import { ApiProblem } from "@/lib/http/problem";
import { draftMcpServer } from "@/lib/mcp/builder";
import { McpSourceError } from "@/lib/mcp/errors";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { ProblemCode } from "@/types/errors";
import type { McpBuilderUpload, McpDraft } from "@/types/mcp";

async function uploadsOf(form: FormData): Promise<McpBuilderUpload[]> {
  const files = form.getAll("file").filter((entry): entry is File => entry instanceof File);
  return Promise.all(
    files.map(async (file) => ({ name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) })),
  );
}

export async function draftMcpServerFromForm(form: FormData): Promise<McpDraft> {
  const request = form.get("request");
  try {
    return await draftMcpServer(typeof request === "string" ? parseJsonOrNull(request) : null, await uploadsOf(form));
  } catch (err) {
    if (err instanceof McpSourceError) {
      throw new ApiProblem(err.message as ProblemCode, undefined, {
        errors: [{ pointer: err.pointer, detail: err.message }],
      });
    }
    throw err;
  }
}
