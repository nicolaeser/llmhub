import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadPlaygroundKnowledge } from "@/lib/rag/playground-knowledge";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PLAYGROUND_USE }, () => loadPlaygroundKnowledge());
