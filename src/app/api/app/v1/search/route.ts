import { appRoute } from "@/lib/app-api/http";
import { searchConsole } from "@/lib/search/app-search";
import { searchQuerySchema } from "@/schemas/app/search";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null, query: searchQuerySchema }, ({ query }) => searchConsole(query));
