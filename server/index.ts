import "dotenv/config"; // Must be first to load environment variables
import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import ConnectPgSimple from "connect-pg-simple";
import type { Pool } from "pg";
import fs from "fs";
import path from "path";
import helmet from "helmet";
import compression from "compression";
import { env } from "./config/env";
import { logger } from "./logger";
import { errorHandler } from "./middleware/errorHandler";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import passport from "./auth";
import { pool } from "./db";
import { syncCanonicalData } from "./sync-canonical-data";
import { isEmailConfigured } from "./email";
import { ensureDestinationBloqueoColumns } from "./ensure-destination-bloqueo-columns";
import { ensureDestinationDescriptiveAudioColumn } from "./ensure-destination-descriptive-audio";
import { ensureDestinationRecommendationsColumn } from "./ensure-destination-recommendations";
import { ensureUserApprovalStatusColumn } from "./ensure-user-approval-status";
import { ensureUserDiscountColumn } from "./ensure-user-discount-column";
import { ensureDestinationAgencyColumns } from "./ensure-destination-agency-columns";
import { ensureDestinationPlanTaxesColumn } from "./ensure-destination-plan-taxes-column";
import { ensureCosmosAssistantNotesColumn } from "./ensure-cosmos-assistant-notes-column";
import { ensureCosmosSessionsTables } from "./ensure-cosmos-sessions-tables";
import { ensureCosmosStrategicContextsTable } from "./ensure-cosmos-strategic-contexts";
import { ensureCosmosKnowledgeRevisionsTable } from "./ensure-cosmos-knowledge-revisions";
import { ensureCosmosAssistantRulesTable } from "./ensure-cosmos-assistant-rules";
import { ensureUserRoleRename } from "./ensure-user-role-rename";
import { ensureUserMilesColumns } from "./ensure-user-miles-columns";
import { ensureUserEnabledModulesColumn } from "./ensure-user-enabled-modules";
import { ensureClientsUserIdColumn } from "./ensure-clients-user-id";
import { ensureToolItinerariesTable } from "./ensure-tool-itineraries-table";
import { ensureDestinationAvailabilityTable } from "./ensure-destination-availability";
import { ensureInternalFlightPlacementColumns } from "./ensure-internal-flight-placement";
import { ensureQuoteTransatlanticDayColumn } from "./ensure-quote-transatlantic-day";
import { ensureDropDestinationCommercialContent } from "./ensure-drop-destination-commercial-content";
import { seedDatabaseIfEmpty } from "./seed";
import { startPriceTierExpirationScheduler } from "./services/expirePriceTiers";
import { startCosmosAgentIfNeeded } from "./startCosmosAgent";

/** Aplica migración 0008 (auth tokens, 2FA) si no existe. No bloquea el arranque. */
function runAuthMigrationInBackground(pool: InstanceType<typeof Pool>) {
  const sqlPath = path.join(process.cwd(), "migrations", "0008_auth_tokens_2fa.sql");
  if (!fs.existsSync(sqlPath)) {
    logger.warn("⚠️ migrations/0008_auth_tokens_2fa.sql no encontrado");
    return;
  }
  const sql = fs.readFileSync(sqlPath, "utf-8");
  pool.query(sql).then(() => {
    logger.info("✅ Migración auth (0008) aplicada");
  }).catch((err: unknown) => {
    const e = err as { code?: string };
    if (e?.code === "42701") logger.info("ℹ️ Migración auth ya aplicada");
    else logger.warn("⚠️ Migración auth:", e);
  });
}

const app = express();

// Trust proxy - required for secure cookies behind reverse proxy (Railway, etc.)
app.set("trust proxy", 1);

// Security headers with Helmet
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://static.cloudflareinsights.com"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      mediaSrc: ["'self'", "blob:", "https:", "mediastream:"],
      connectSrc: ["'self'", "wss:", "https://*.livekit.cloud", "https://livekit.cloud"],
      fontSrc: ["'self'"],
      // Sin esto, default-src 'self' bloquea iframes de YouTube (Academia digital, lecciones con video)
      frameSrc: ["'self'", "https://www.youtube.com", "https://www.youtube-nocookie.com"],
    },
  },
  crossOriginEmbedderPolicy: false, // Disable for compatibility
}));

// Compression middleware - deshabilitar para streaming (extract-plan) para que el progreso llegue de inmediato
app.use(compression({
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    if (req.path === "/api/admin/extract-plan") return false; // streaming NDJSON no debe comprimirse
    if (req.path === "/api/cosmos/chat") return false; // SSE Cosmos
    if (req.path.includes("/descriptive-audio-download")) return false; // MP3 ya comprimido
    return compression.filter(req, res);
  },
  level: 3,
  threshold: 1024,
}));

// Limit request body size to prevent DoS attacks
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false, limit: '5mb' }));

const PgSession = ConnectPgSimple(session);
const sessionMiddleware = session({
  store: new PgSession({
    pool,
    tableName: "sessions",
    createTableIfMissing: true,
  }),
  secret: env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: env.NODE_ENV === "production",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000,
  },
  proxy: env.NODE_ENV === "production",
});

function apiOnly(middleware: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith("/api")) return next();
    return middleware(req, res, next);
  };
}

app.use(apiOnly(sessionMiddleware));
app.use(apiOnly(passport.initialize()));
app.use(apiOnly(passport.session()));

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  try {
    // Migración en background (no bloquea arranque; evita 502 si la BD tarda)
    if (env.NODE_ENV === "production" || process.env.RAILWAY_ENVIRONMENT) {
      runAuthMigrationInBackground(pool);
    }

    await ensureDestinationBloqueoColumns(pool);
    await ensureDestinationDescriptiveAudioColumn(pool);
    await ensureDestinationRecommendationsColumn(pool);
    await ensureUserApprovalStatusColumn(pool);
    await ensureUserDiscountColumn(pool);
    await ensureDestinationAgencyColumns(pool);
    await ensureDestinationPlanTaxesColumn(pool);
    await ensureCosmosAssistantNotesColumn(pool);
    await ensureCosmosSessionsTables(pool);
    await ensureCosmosStrategicContextsTable(pool);
    await ensureCosmosKnowledgeRevisionsTable(pool);
    await ensureCosmosAssistantRulesTable(pool);
    await ensureUserRoleRename(pool);
    await ensureUserMilesColumns(pool);
    await ensureUserEnabledModulesColumn(pool);
    await ensureClientsUserIdColumn(pool);
    await ensureToolItinerariesTable(pool);
    await ensureDestinationAvailabilityTable(pool);
    await ensureInternalFlightPlacementColumns(pool);
    await ensureQuoteTransatlanticDayColumn(pool);
    await ensureDropDestinationCommercialContent(pool);

    const server = await registerRoutes(app);
    startPriceTierExpirationScheduler();

    // Error handler middleware (must be last)
    app.use(errorHandler);

    // En producción: solo seed si BD está vacía. NUNCA sincronizar datos canónicos
    // para no sobrescribir los planes que ya están en la base de datos.
    // Regla: los planes en producción son la fuente de verdad.
    if (env.NODE_ENV === "production" || process.env.RAILWAY_ENVIRONMENT) {
      (async () => {
        await new Promise((r) => setTimeout(r, 30_000));
        try {
          const allowSync = process.env.ALLOW_DATA_SYNC === "true";
          if (allowSync) {
            logger.info("🌱 ALLOW_DATA_SYNC=true: ejecutando sincronización...");
            await seedDatabaseIfEmpty();
            await syncCanonicalData();
            logger.info("✅ Sincronización completada");
          } else {
            await seedDatabaseIfEmpty(); // Solo seed si BD vacía (usuarios + SQL si existe)
            logger.info("ℹ️ Sincronización de planes deshabilitada (protege planes en producción)");
          }
        } catch (error) {
          logger.error("❌ Error durante la sincronización", { error });
        }
      })();
    }

    // importantly only setup vite in development and after
    // setting up all the other routes so the catch-all route
    // doesn't interfere with the other routes
    if (app.get("env") === "development") {
      await setupVite(app, server);
    } else {
      serveStatic(app);
    }

    // ALWAYS serve the app on the port specified in the environment variable PORT
    // Other ports are firewalled. Default to 5000 if not specified.
    // this serves both the API and the client.
    // It is the only port that is not firewalled.
    server.listen(env.PORT, "0.0.0.0", () => {
      const dbUrl = process.env.DATABASE_URL || "";
      const dbSource = dbUrl.includes("supabase.co") ? "Supabase" : dbUrl.includes("neon.tech") ? "Neon" : "PostgreSQL";
      const emailStatus = isEmailConfigured() ? "Email: ✓" : "Email: ✗ (BREVO_API_KEY en .env)";
      logger.info(`🚀 Server running on port ${env.PORT} in ${env.NODE_ENV} mode | BD: ${dbSource} | ${emailStatus}`);
      startCosmosAgentIfNeeded();
    });
  } catch (err) {
    logger.error("❌ Error fatal al iniciar el servidor", { err });
    process.exit(1);
  }
})();
