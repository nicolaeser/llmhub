import { appRoute } from "@/lib/app-api/http";
import { ApiProblem } from "@/lib/http/problem";

export const dynamic = "force-dynamic";

const unknownEndpoint = appRoute({ permission: null, anyRole: true }, async () => {
  throw new ApiProblem("NOT_FOUND", "this endpoint does not exist in the app API");
});

export const GET = unknownEndpoint;
export const POST = unknownEndpoint;
export const PUT = unknownEndpoint;
export const PATCH = unknownEndpoint;
export const DELETE = unknownEndpoint;
