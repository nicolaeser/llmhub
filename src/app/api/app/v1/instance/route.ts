import { publicAppRoute } from "@/lib/app-api/http";
import { instanceMetadata } from "@/lib/app-api/instance";

export const dynamic = "force-dynamic";

export const GET = publicAppRoute({ allowDisabled: true }, () => instanceMetadata());
