import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

/** The three pages and their assets, plain HTML/CSS/JS from public/ with no build step. Read once at startup. */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
// src/web → ../../public and dist/web → ../../public both land on the project's public/ folder.
const publicDir = path.resolve(import.meta.dirname, "../../public");
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function registerPages(app: FastifyInstance): void {
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(publicDir)) {
    if (TYPES[path.extname(name)]) files.set(name, readFileSync(path.join(publicDir, name)));
  }

  const send = (reply: FastifyReply, name: string) => {
    const body = files.get(name);
    if (!body) return reply.code(404).send({ error: "Not found" });
    const type = TYPES[path.extname(name)]!;
    // no-cache: the browser checks every time, so a deploy never pairs a new page with an old script.
    reply.header("content-type", type).header("x-content-type-options", "nosniff").header("cache-control", "no-cache");
    if (name.endsWith(".html")) reply.header("content-security-policy", CSP).header("referrer-policy", "no-referrer");
    return reply.send(body);
  };

  app.get("/", (_req, reply) => send(reply, "index.html"));
  app.get("/console", (_req, reply) => send(reply, "console.html"));
  app.get("/chat/:token", (_req, reply) => send(reply, "chat.html"));
  app.get<{ Params: { name: string } }>("/assets/:name", (req, reply) =>
    req.params.name.endsWith(".html") ? reply.code(404).send({ error: "Not found" }) : send(reply, req.params.name),
  );
}
