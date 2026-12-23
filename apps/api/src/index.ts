import tls from "node:tls";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { config } from "./config.js";
import { prisma } from "./db.js";
import { authPlugin } from "./services/auth.js";
import { setupRealtime } from "./services/realtime.js";
import { authRoutes } from "./routes/authRoutes.js";
import { operatorRoutes } from "./routes/operatorRoutes.js";
import { commandRoutes } from "./routes/commandRoutes.js";
import { alertRoutes } from "./routes/alertRoutes.js";
import { floorRoutes } from "./routes/floorRoutes.js";
import { reportRoutes } from "./routes/reportRoutes.js";
import { communicationRoutes } from "./routes/communicationRoutes.js";
import { adminRoutes } from "./routes/adminRoutes.js";
import { pushRoutes } from "./routes/pushRoutes.js";
import { externalRoutes } from "./routes/externalRoutes.js";
import { platformRoutes } from "./routes/platformRoutes.js";
import { startCallReminders } from "./services/push.js";

// Company networks often inspect HTTPS with their own certificate. Windows already trusts it, Node doesn't:
// without this, calls to other https addresses (the work-order app) fail with "self-signed certificate in chain".
try {
  const system = (tls as any).getCACertificates?.("system") as string[] | undefined;
  if (system?.length) (tls as any).setDefaultCACertificates([...(tls as any).getCACertificates("default"), ...system]);
} catch {
  // an older Node: start the service with NODE_OPTIONS=--use-system-ca instead
}


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: true, bodyLimit: 1_000_000, trustProxy: config.trustProxy });

/**
 * The app shell (index.html), service worker and manifest must always be revalidated, or browsers
 * keep running an old build after a deploy. Vite's /assets/* files are fingerprinted, so they can be
 * cached for good.
 */
function webCacheControl(filePath: string, webDist: string) {
  const relative = path.relative(webDist, filePath).split(path.sep).join("/");
  if (relative === "index.html" || relative === "sw.js" || relative === "manifest.webmanifest") return "no-cache";
  if (relative.startsWith("assets/")) return "public, max-age=31536000, immutable";
  return "public, max-age=0";
}

function isAllowedOrigin(origin: string) {
  if (!config.isProduction && config.corsOrigins.includes("*")) return true;
  return config.corsOrigins.includes(origin);
}

app.setErrorHandler((error, request, reply) => {
  const message = error instanceof Error ? error.message : "";
  if ((error as any).code === "P2002") {
    return reply.code(409).send({ success: false, error: "An item with that value already exists." });
  }
  if (message.includes("the URL must start with the protocol `file:`")) {
    return reply.code(500).send({
      success: false,
      error: "Database configuration mismatch. The generated Prisma client is for SQLite, but DATABASE_URL is not a file: URL. Use npm run dev:sqlite/start:sqlite, or regenerate Prisma for PostgreSQL with npm run db:generate."
    });
  }
  if (message.includes("the URL must start with the protocol `postgresql:`") || message.includes("the URL must start with the protocol `postgres:`")) {
    return reply.code(500).send({
      success: false,
      error: "Database configuration mismatch. The generated Prisma client is for PostgreSQL, but DATABASE_URL is not a PostgreSQL URL. Use npm run db:generate:sqlite for SQLite, or fix DATABASE_URL."
    });
  }
  request.log.error(error);
  return reply.code((error as any).statusCode ?? 500).send({
    success: false,
    error: process.env.NODE_ENV === "production" ? "Internal server error." : message || "Internal server error."
  });
});

await app.register(cors, {
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (isAllowedOrigin(origin)) return cb(null, true);
    return cb(new Error("CORS origin not allowed"), false);
  },
  credentials: true
});

await app.register(helmet, {
  contentSecurityPolicy: false
});

await app.register(rateLimit, {
  global: true,
  max: config.rateLimit.globalMax,
  timeWindow: config.rateLimit.timeWindow
});

await app.register(authPlugin);
setupRealtime(app);

app.get("/api/health", async () => ({ success: true, name: "ProcessGuard Andon", now: new Date().toISOString() }));
app.get("/api/ready", async (_request, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { success: true, db: "ok", now: new Date().toISOString() };
  } catch {
    return reply.code(503).send({ success: false, db: "unavailable", now: new Date().toISOString() });
  }
});

await app.register(authRoutes);
await app.register(operatorRoutes);
await app.register(commandRoutes);
await app.register(alertRoutes);
await app.register(floorRoutes);
await app.register(reportRoutes);
await app.register(communicationRoutes);
await app.register(adminRoutes);
await app.register(pushRoutes);
await app.register(externalRoutes);
await app.register(platformRoutes);

if (config.serveWeb) {
  const webDist = path.resolve(__dirname, "../../web/dist");
  if (fs.existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      // Cache headers are set entirely here so the installed app (service worker) picks up deploys.
      cacheControl: false,
      setHeaders(res, filePath) {
        res.setHeader("Cache-Control", webCacheControl(filePath, webDist));
      }
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) {
        reply.code(404).send({ success: false, error: "API route not found." });
        return;
      }
      reply.sendFile("index.html");
    });
  } else {
    app.log.warn(`SERVE_WEB=true but ${webDist} does not exist. Run npm run build first.`);
  }
}

const close = async () => {
  app.log.info("Shutting down...");
  await prisma.$disconnect();
  await app.close();
  process.exit(0);
};
process.on("SIGINT", close);
process.on("SIGTERM", close);

await app.listen({ host: config.host, port: config.port });
app.log.info(`ProcessGuard Andon listening at ${config.publicUrl}`);
startCallReminders();
