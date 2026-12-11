import { NextResponse } from "next/server";
import { buildDashboardHealthResponse, responseHeadersWithRequestId } from "@/lib/runtime";
import { REQUEST_ID_HEADER } from "@buckit/logger";

export const dynamic = "force-dynamic";

export function GET(request: Request): NextResponse {
  const result = buildDashboardHealthResponse(request.headers.get(REQUEST_ID_HEADER));
  return NextResponse.json(result.body, {
    status: result.status,
    headers: responseHeadersWithRequestId(result.requestId),
  });
}
