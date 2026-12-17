import { timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import basicAuth from "@fastify/basic-auth";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimentRoutes } from "./routes/experiments.js";
import { proposalRoutes } from "./routes/proposals.js";
import { metricsRoutes } from "./routes/metrics.js";
import { agentRoutes } from "./routes/agent.js";
import { ruleRoutes } from "./routes/rules.js";
import { optimizationRoutes } from "./routes/optimization.js";
import { debugRoutes } from "./routes/debug.js";
import { conversionRoutes } from "./routes/conversion.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { productRoutes } from "./routes/products.js";
import { conciergeRoutes } from './routes/concierge.js';
import { listStores } from "../core/tenant.js";
import { getMongo, getRedis } from "../core/db.js";
import { validateProductionConfig } from "../core/production-config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function buildServer() {
  validateProductionConfig();
  const app = Fastify({ logger: { serializers: {
    req: req => ({ method: req.method, url: req.url?.split("?")[0], hostname: req.hostname }),
  } } });

  await app.register(cors, { origin: true });

  const opsPassword = process.env.OPS_PASSWORD;
  if (opsPassword) {
    await app.register(basicAuth, {
      validate: async (username, password) => {
        const a = Buffer.from(String(password ?? ""));
        const b = Buffer.from(opsPassword);
        if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error("Unauthorized");
      },
      authenticate: { realm: "search-optimizer" },
    });
    app.addHook("onRequest", function (req: any, reply: any, done: any) {
      // UI static assets stay open; /api/health stays open too (Render's own
      // health checker hits it without credentials); everything else under
      // /api/* requires auth.
      if (req.url.startsWith("/api/") && req.url !== "/api/health") {
        return (app as any).basicAuth(req, reply, done);
      }
      done();
    } as any);
  } else if (process.env.NODE_ENV === "production") {
    // Fail closed: production without OPS_PASSWORD must not expose the API.
    app.log.error("OPS_PASSWORD not set in production — /api/* is disabled");
    app.addHook("onRequest", function (req: any, reply: any, done: any) {
      if (req.url.startsWith("/api/") && req.url !== "/api/health") {
        reply.code(503).send({ error: "OPS_PASSWORD is not configured" });
        return;
      }
      done();
    } as any);
  } else {
    app.log.warn("OPS_PASSWORD not set — API is unauthenticated (dev only)");
  }

  // Unauthenticated on purpose (Render's health checker hits this with no
  // credentials) — mirrors dashboard-server's /health shape: booleans only,
  // no connection strings or other sensitive detail.
  app.get("/api/health", async (_req, reply) => {
    const [redis, mongoOk] = await Promise.all([
      getRedis(),
      getMongo()
        .then((c) => c.db("admin").command({ ping: 1 }))
        .then(() => true)
        .catch(() => false),
    ]);
    const redisOk = !!redis?.isReady && await redis.ping().then(() => true).catch(() => false);
    const ok = mongoOk && (process.env.NODE_ENV !== 'production' || redisOk);
    return reply.code(ok ? 200 : 503).send({
      ok,
      ts: new Date().toISOString(),
      services: {
        redis: { connected: redisOk },
        mongodb: { connected: mongoOk },
      },
    });
  });
  app.get("/api/tenants", async () => listStores());

  await app.register(experimentRoutes, { prefix: "/api" });
  await app.register(proposalRoutes, { prefix: "/api" });
  await app.register(metricsRoutes, { prefix: "/api" });
  await app.register(agentRoutes, { prefix: "/api" });
  await app.register(ruleRoutes, { prefix: "/api" });
  await app.register(debugRoutes, { prefix: "/api" });

  await app.register(optimizationRoutes, { prefix: "/api" });
  await app.register(conversionRoutes, { prefix: "/api" });
  await app.register(dashboardRoutes, { prefix: "/api" });
  await app.register(productRoutes, { prefix: "/api" });
  await app.register(conciergeRoutes, { prefix: '/api' });

  // Serve built ops UI if present
  const uiDist = path.resolve(__dirname, "../../ui/dist");
  try {
    await app.register(fastifyStatic, { root: uiDist, wildcard: false });
  } catch {
    app.log.warn("ops UI not built (ui/dist missing) — API-only mode");
  }
  app.setNotFoundHandler((req, reply) => {
    if (!req.url.startsWith("/api/")) return (reply as any).sendFile?.("index.html") ?? reply.code(404).send();
    reply.code(404).send({ error: "not found" });
  });

  return app;
}
