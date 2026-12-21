import path from "node:path";
import { API } from "typescript/async";
import type { SourceFile } from "typescript/ast";

const IDLE_CLOSE_MS = 100;

type Session = { api: API; users: number; idle: ReturnType<typeof setTimeout> | null };

let session: Session | null = null;
let parsed = 0;

function closeWhenIdle(current: Session): void {
  current.idle = setTimeout(() => {
    if (session !== current || current.users) return;
    session = null;
    void current.api.close();
  }, IDLE_CLOSE_MS);
}

export async function parseTsx(text: string, fileName = "policy"): Promise<SourceFile> {
  const current = (session ??= { api: new API(), users: 0, idle: null });
  if (current.idle) clearTimeout(current.idle);
  current.idle = null;
  current.users += 1;
  parsed += 1;
  try {
    return (await current.api.createSourceFile(`${path.resolve(fileName)}.${parsed}.tsx`, text)).sourceFile;
  } finally {
    current.users -= 1;
    if (!current.users) closeWhenIdle(current);
  }
}
