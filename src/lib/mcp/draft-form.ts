import "server-only";
import { ApiProblem } from "@/lib/http/problem";
import { draftMcpServer } from "@/lib/mcp/builder";
import { startMcpBuild } from "@/lib/mcp/docs-build";
import { McpSourceError } from "@/lib/mcp/errors";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { ProblemCode } from "@/types/errors";
import type { McpBuilderUpload, McpDraft } from "@/types/mcp";
import type { McpBuildView } from "@/types/mcp-build";

async function uploadsOf(form: FormData): Promise<McpBuilderUpload[]> {
  const files = form.getAll("file").filter((entry): entry is File => entry instanceof File);
  return Promise.all(
    files.map(async (file) => ({ name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) })),
  );
}

async function withSourceProblems<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof McpSourceError) {
      throw new ApiProblem(err.message as ProblemCode, undefined, {
        errors: [{ pointer: err.pointer, detail: err.message }],
      });
    }
    throw err;
  }
}

function requestOf(form: FormData): unknown {
  const request = form.get("request");
  return typeof request === "string" ? parseJsonOrNull(request) : null;
}

export async function draftMcpServerFromForm(form: FormData): Promise<McpDraft> {
  return withSourceProblems(async () => draftMcpServer(requestOf(form), await uploadsOf(form)));
}

export async function startMcpBuildFromForm(form: FormData): Promise<{ build: McpBuildView }> {
  return withSourceProblems(async () => startMcpBuild(requestOf(form), await uploadsOf(form)));
}
