import type { BuckItAuth } from "@buckit/identity";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { ManagementApiInstance } from "./types.js";

function toWebHeaders(rawHeaders: FastifyRequest["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function serializeRequestBody(request: FastifyRequest): string | undefined {
  if (request.method === "GET" || request.method === "HEAD") {
    return undefined;
  }
  if (request.body === undefined || request.body === null) {
    return undefined;
  }
  if (typeof request.body === "string") {
    return request.body;
  }
  return JSON.stringify(request.body);
}

/**
 * Mounts better-auth's Web Request handler onto Fastify under /api/auth/*.
 */
export function registerAuthRoutes(app: ManagementApiInstance, auth: BuckItAuth): void {
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const protocol = request.protocol;
    const host = request.headers.host ?? "localhost";
    const url = `${protocol}://${host}${request.url}`;
    const headers = toWebHeaders(request.headers);
    const body = serializeRequestBody(request);

    const webRequest = new Request(url, {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });

    const response = await auth.handler(webRequest);

    reply.status(response.status);
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const cookie of setCookies) {
      void reply.header("set-cookie", cookie);
    }
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") {
        void reply.header(key, value);
      }
    });

    const text = await response.text();
    return reply.send(text.length > 0 ? text : null);
  };

  app.all("/api/auth/*", handler);
  app.all("/api/auth", handler);
}
