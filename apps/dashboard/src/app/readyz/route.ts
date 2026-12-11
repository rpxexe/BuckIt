import { NextResponse } from "next/server";
import { buildDashboardReadinessResponse, responseHeadersWithRequestId } from "@/lib/runtime";
import { REQUEST_ID_HEADER } from "@buckit/logger";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<NextResponse> {
  const result = await buildDashboardReadinessResponse(request.headers.get(REQUEST_ID_HEADER));
  return NextResponse.json(result.body, {
    status: result.status,
    headers: responseHeadersWithRequestId(result.requestId),
  });
}
