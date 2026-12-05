import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadVectorStatus } from "@/lib/rag/vector-index";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ }, () => loadVectorStatus());
