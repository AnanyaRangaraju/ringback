// Netlify function: POST /api/agent (see netlify.toml redirect)
import { handle } from "../../lib/core.mjs";

export default async (req) => {
  if (req.method !== "POST") return Response.json({ error: "POST only" }, { status: 405 });
  const ip = (req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
  const body = await req.json().catch(() => ({}));
  const { status, json } = await handle(body, ip);
  return Response.json(json, { status });
};

export const config = { path: "/api/agent" };
