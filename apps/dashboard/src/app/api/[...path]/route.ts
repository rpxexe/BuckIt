import { resolveRequestId, REQUEST_ID_HEADER } from "@buckit/logger";
import { NextResponse, type NextRequest } from "next/server";

const ALLOWED_PREFIXES = new Set(["auth", "v1"]);

export function getManagementApiBaseUrl(): string {
  const raw = process.env["MANAGEMENT_API_URL"]?.trim();
  return raw && raw.length > 0 ? raw.replace(/\/+$/, "") : "http://localhost:3001";
}

export function buildAllowedUpstreamUrl(
  segments: readonly string[],
  search: string,
  baseUrl = getManagementApiBaseUrl(),
): string | null {
  if (segments.length === 0) {
    return null;
  }
  const first = segments[0];
  if (!first || !ALLOWED_PREFIXES.has(first)) {
    return null;
  }
  for (const segment of segments) {
    if (segment === ".." || segment === "." || segment.includes("\\")) {
      return null;
    }
  }
  const encodedPath = segments.map((seg) => encodeURIComponent(seg)).join("/");
  return `${baseUrl}/api/${encodedPath}${search}`;
}

async function proxyRequest(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<NextResponse> {
  const { path } = await context.params;
  const targetUrl = buildAllowedUpstreamUrl(path, request.nextUrl.search);
  const requestId = resolveRequestId(request.headers.get(REQUEST_ID_HEADER) ?? undefined);

  if (!targetUrl) {
    return NextResponse.json(
      { error: "NOT_FOUND", message: "Unsupported API proxy path", requestId },
      { status: 404 },
    );
  }

  const forwardHeaders = new Headers();
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader) {
    forwardHeaders.set("cookie", cookieHeader);
  }
  const contentType = request.headers.get("content-type");
  if (contentType) {
    forwardHeaders.set("content-type", contentType);
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey) {
    forwardHeaders.set("idempotency-key", idempotencyKey);
  }
  const originHeader = request.headers.get("origin");
  if (originHeader) {
    forwardHeaders.set("origin", originHeader);
  }
  const userAgent = request.headers.get("user-agent");
  if (userAgent) {
    forwardHeaders.set("user-agent", userAgent);
  }
  forwardHeaders.set(REQUEST_ID_HEADER, requestId);

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : undefined;

  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers: forwardHeaders,
      ...(body !== undefined && body.byteLength > 0 ? { body } : {}),
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    return NextResponse.json(
      {
        error: "UPSTREAM_UNAVAILABLE",
        message: "Management API service is unreachable",
        requestId,
      },
      { status: 502 },
    );
  }

  const responseHeaders = new Headers();
  const upstreamType = upstream.headers.get("content-type");
  if (upstreamType) {
    responseHeaders.set("content-type", upstreamType);
  }
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.set(REQUEST_ID_HEADER, upstream.headers.get(REQUEST_ID_HEADER) ?? requestId);

  const setCookies = upstream.headers.getSetCookie?.() ?? [];
  for (const cookie of setCookies) {
    responseHeaders.append("set-cookie", cookie);
  }

  if (upstream.status === 204 || upstream.status === 304) {
    return new NextResponse(null, {
      status: upstream.status,
      headers: responseHeaders,
    });
  }

  const responseBody = await upstream.arrayBuffer();
  return new NextResponse(responseBody, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export {
  proxyRequest as GET,
  proxyRequest as POST,
  proxyRequest as PUT,
  proxyRequest as PATCH,
  proxyRequest as DELETE,
};
