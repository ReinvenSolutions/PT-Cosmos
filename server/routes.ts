import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import express from "express";
import { generatePublicQuotePDF } from "./publicPdfGenerator";
import passport from "./auth";
import { requireAuth, requireRole, requireRoles, requirePlanManagers, requireModule, requireCosmosVoice } from "./middleware";
import { ROLES, QUOTE_USER_ROLES } from "@shared/roles";
import { toolItinerarySchema } from "@shared/toolItinerary";
import { z } from "zod";
import {
  assertCanEditPlan,
  assertCanDeletePlan,
  canEditPlan,
  resolveAgencyDisplayName,
} from "./utils/planAccess";
import { ForbiddenError } from "./errors/AppError";
import { authLimiter, publicPdfLimiter, apiLimiter, cosmosChatLimiter, cosmosVoiceLimiter } from "./rateLimiter";
import { handleCosmosChat } from "./handlers/cosmosChat";
import { handleCosmosVoiceToken } from "./handlers/cosmosVoiceToken";
import {
  handleCosmosSessionStats,
  handleGetCosmosSessionMessages,
  handleListCosmosSessions,
} from "./handlers/cosmosSessions";
import { isOpenAIConfigured } from "./services/openaiClient";
import { isLiveKitConfigured } from "./services/livekit";
import { probeCosmosAgentHealth } from "./startCosmosAgent";
import {
  getCosmosAssistantConfig,
  setCosmosAssistantConfig,
} from "./services/cosmosAssistantConfigService";
import { cosmosAssistantConfigSchema } from "@shared/cosmosAssistantConfig";
import { cosmosStrategicContextWriteSchema } from "@shared/cosmosStrategicContexts";
import {
  clampInternalFlightAfterDay,
  planNeedsInternalFlightAfterDay,
} from "@shared/internalFlightPlacement";
import { resolveTransatlanticExtraDay } from "@shared/transatlanticDay";
import {
  createCosmosStrategicContext,
  deleteCosmosStrategicContext,
  listCosmosStrategicContexts,
  updateCosmosStrategicContext,
} from "./services/cosmosStrategicContextService";
import {
  createCosmosAssistantRule,
  deleteCosmosAssistantRule,
  listCosmosAssistantRules,
  listDeletedCosmosAssistantRules,
  updateCosmosAssistantRule,
  cosmosAssistantRuleWriteSchema,
} from "./services/cosmosAssistantRulesService";
import {
  listCosmosConfigHistory,
  listCosmosContextHistory,
  listCosmosContextTrash,
  restoreCosmosRevision,
} from "./services/cosmosRevisionService";
import { userRateLimiter } from "./middleware/userRateLimiter";
import { asyncHandler } from "./utils/asyncHandler";
import { logger } from "./logger";
import { quoteService } from "./services/quoteService";
import { ValidationError, NotFoundError } from "./errors/AppError";
import { getOrSetCache, CacheKeys, clearDestinationCache, warmHotCaches } from "./utils/cache";
import { pruneExpiredPriceTiers, todayYmdInColombia } from "@shared/priceTiers";
import { expirePriceTiers } from "./services/expirePriceTiers";
import { stripInternalDestinationFields, stripInternalFieldsFromQuoteDestinations, toPublicQuoteCatalogList } from "./utils/destinationPublic";
import { sanitizeCosmosAssistantNotes } from "./utils/sanitize";
import { db } from "./db";
import { sql, eq, and, ne } from "drizzle-orm";
import { users as usersTable } from "@shared/schema";
import bcrypt from "bcrypt";
import { insertUserSchema, insertClientSchema, insertQuoteSchema, insertDestinationSchema, insertQuoteDestinationSchema, type User } from "@shared/schema";
import { effectiveTrmFromBase, TRM_EFFECTIVE_SURCHARGE_COP } from "@shared/trm";
import { MILES_MARKUP_TYPES, MILES_PROGRAMS_ALLOWED, canUseLifeMiles, canUseMilesCalculator, canUseSmiles, normalizeMilesProgramsAllowed } from "@shared/milesCalculator";
import {
  canAccessCosmos,
  canAccessCosmosVoice,
  defaultEnabledModulesForRole,
  normalizeEnabledModules,
  reconcileMilesModuleAccess,
  USER_MODULES,
} from "@shared/modules";
import validator from "validator";
import multer from "multer";
import { handleFileUpload, getImageBuffer, handlePlanDescriptiveAudioUpload, destinationNameToBucketSlug } from "./upload";
import { handleExtractPlanFromDocument } from "./handlers/extractPlanFromDocument";
import { registerTutorialRoutes } from "./tutorialRoutes";
import { reorderPlanImages, reorderPlanHotelsImages, reorderPlanAdicionalesImages, deletePlanBucket, deleteOrphanPlanBuckets, listBucketFiles, listBucketFilesInFolder, getPublicUrl, removeFromBucket, getMedicalAssistanceBucketName, getItineraryMapsBucketName, ITINERARY_MAP_STORAGE_PREFIX, parseSupabaseStorageUrl, ensureBucketExists, getPlanBucketName, getPlanHotelsBucketName, getPlanAdicionalesBucketName } from "./supabaseStorage";
import { useSupabaseStorage, localToSupabaseUrl } from "./utils/imageUrls";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import type { DestinationInput } from "./types";
import { getLoginBlockMessage, USER_APPROVAL_APPROVED, USER_APPROVAL_DENIED, USER_APPROVAL_PENDING } from "./utils/userAccess";
import {
  sendEmail,
  sendEmailResult,
  isEmailConfigured,
  generateNewUserNotificationHtml,
  generateWelcomeEmailHtml,
  generatePendingApprovalEmailHtml,
  generateAccountApprovedEmailHtml,
  generatePasswordResetEmailHtml,
  generate2FACodeEmailHtml,
  generate2FACodeEmailText,
  generateRoleChangeNotificationHtml,
} from "./email";
import {
  resolveTwoFactorEmail,
  maskEmail,
  canExposeDevTwoFactorCode,
  twoFactorSendFailureMessage,
  TWO_FACTOR_CODE_EXPIRY_MINUTES,
} from "./utils/twoFactorEmail";

// Validation schemas
const registerSchema = z.object({
  name: z.string().min(1, "El nombre es requerido").max(255),
  email: z.string()
    .email("El correo electrónico no es válido")
    .max(255)
    .refine((email) => {
      // Validate domain
      const domain = email.split('@')[1];
      return domain && domain.includes('.') && validator.isEmail(email);
    }, "Dominio de email inválido"),
  password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(255),
});

const publicQuotePdfSchema = z.object({
  destinations: z.array(z.object({
    id: z.string().uuid("ID de destino inválido"),
  })).min(1, "Al menos un destino es requerido"),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  flightsAndExtras: z.union([z.number(), z.string()]).optional(),
  landPortionTotal: z.union([z.number(), z.string()]).optional(),
  grandTotal: z.union([z.number(), z.string()]).optional(),
  originCity: z.string().optional(),
  outboundFlightImages: z.array(z.string()).optional(),
  returnFlightImages: z.array(z.string()).optional(),
  includeFlights: z.boolean().optional(),
  outboundCabinBaggage: z.boolean().optional(),
  outboundHoldBaggage: z.boolean().optional(),
  returnCabinBaggage: z.boolean().optional(),
  returnHoldBaggage: z.boolean().optional(),
  domesticFlightImages: z.array(z.string()).optional(),
  domesticCabinBaggage: z.boolean().optional(),
  domesticHoldBaggage: z.boolean().optional(),
  domesticFlightImagesByDestination: z.record(z.string(), z.array(z.string())).optional(),
  connectionFlightImages: z.array(z.string()).optional(),
  connectionFlightSegments: z
    .array(z.object({ images: z.array(z.string()) }))
    .optional(),
  connectionCabinBaggage: z.boolean().optional(),
  connectionHoldBaggage: z.boolean().optional(),
  turkeyUpgrade: z.string().nullable().optional(),
  italiaUpgrade: z.string().nullable().optional(),
  granTourUpgrade: z.string().nullable().optional(),
  selectedUpgrades: z
    .record(z.string(), z.union([z.string(), z.array(z.string()).max(12)]))
    .nullable()
    .optional(),
  trm: z.union([z.number(), z.string()]).nullable().optional(),
  grandTotalCOP: z.union([z.number(), z.string()]).nullable().optional(),
  finalPrice: z.union([z.number(), z.string()]).nullable().optional(),
  finalPriceCOP: z.union([z.number(), z.string()]).nullable().optional(),
  finalPriceCurrency: z.string().optional(),
  customFilename: z.string().nullable().optional(),
  minPayment: z.union([z.number(), z.string()]).nullable().optional(),
  minPaymentCOP: z.union([z.number(), z.string()]).nullable().optional(),
  transatlanticExtraDay: z.boolean().nullable().optional(),
});

const createQuoteSchema = z.object({
  clientId: z.string().uuid("ID de cliente inválido"),
  totalPrice: z.union([z.number(), z.string()]),
  destinations: z.array(insertQuoteDestinationSchema).min(1, "Al menos un destino es requerido"),
  originCity: z.string().nullable().optional(),
  flightsAndExtras: z.union([z.number(), z.string()]).nullable().optional(),
  outboundFlightImages: z.array(z.string()).nullable().optional(),
  returnFlightImages: z.array(z.string()).nullable().optional(),
  domesticFlightImages: z.array(z.string()).nullable().optional(),
  includeFlights: z.boolean().optional(),
  outboundCabinBaggage: z.boolean().optional(),
  outboundHoldBaggage: z.boolean().optional(),
  returnCabinBaggage: z.boolean().optional(),
  returnHoldBaggage: z.boolean().optional(),
  domesticCabinBaggage: z.boolean().optional(),
  domesticHoldBaggage: z.boolean().optional(),
  domesticFlightImagesByDestination: z.record(z.string(), z.array(z.string())).nullable().optional(),
  connectionFlightImages: z.array(z.string()).nullable().optional(),
  connectionCabinBaggage: z.boolean().optional(),
  connectionHoldBaggage: z.boolean().optional(),
  connectionFlightSegments: z
    .array(z.object({ images: z.array(z.string()) }))
    .nullable()
    .optional(),
  turkeyUpgrade: z.string().nullable().optional(),
  italiaUpgrade: z.string().nullable().optional(),
  granTourUpgrade: z.string().nullable().optional(),
  selectedUpgrades: z
    .record(z.string(), z.union([z.string(), z.array(z.string()).max(12)]))
    .nullable()
    .optional(),
  trm: z.union([z.number(), z.string()]).nullable().optional(),
  customFilename: z.string().nullable().optional(),
  minPayment: z.union([z.number(), z.string()]).nullable().optional(),
  minPaymentCOP: z.union([z.number(), z.string()]).nullable().optional(),
  finalPrice: z.union([z.number(), z.string()]).nullable().optional(),
  finalPriceCOP: z.union([z.number(), z.string()]).nullable().optional(),
  finalPriceCurrency: z.string().optional(),
  taxesAndFees: z
    .object({
      cardFeeEnabled: z.boolean(),
      cardFeePercent: z.number().min(0).max(100).optional(),
    })
    .nullable()
    .optional(),
  transatlanticExtraDay: z.boolean().nullable().optional(),
});

function assertInternalFlightAfterDay(validated: {
  hasInternalOrConnectionFlight?: boolean | null;
  isBloqueo?: boolean | null;
  internalFlights?: Array<{ flightRole?: string; imageUrl?: string }> | null;
  itinerary?: unknown[] | null;
  internalFlightAfterDay?: number | null;
}) {
  if (!planNeedsInternalFlightAfterDay(validated)) return;
  const itineraryLen = validated.itinerary?.length ?? 0;
  if (itineraryLen === 0) {
    throw new ValidationError(
      "Define el itinerario para indicar después de qué día va el vuelo interno en el PDF.",
    );
  }
  const day = clampInternalFlightAfterDay(validated.internalFlightAfterDay, itineraryLen);
  if (
    validated.internalFlightAfterDay == null ||
    day !== validated.internalFlightAfterDay
  ) {
    throw new ValidationError(
      `Indica después de qué día del itinerario (1 a ${itineraryLen}) se muestra el vuelo interno en el PDF.`,
    );
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Health check endpoint (before rate limiting)
  app.get("/health", asyncHandler(async (req, res) => {
    try {
      // Check database connection
      await db.execute(sql`SELECT 1`);
      res.json({
        status: "healthy",
        database: "connected",
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
      });
    } catch (error) {
      logger.error("Health check failed", { error });
      res.status(503).json({
        status: "unhealthy",
        database: "disconnected",
        timestamp: new Date().toISOString(),
      });
    }
  }));

  // Servir archivos estáticos de uploads
  app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));
  // Imagen por defecto de asistencia médica (server/assets) - antes del static para que tenga prioridad
  app.get("/images/default/medical-assistance.png", (req, res) => {
    res.sendFile(path.join(process.cwd(), "server", "assets", "medical-assistance.png"));
  });
  // Servir imágenes estáticas de public/images
  app.use("/images", express.static(path.join(process.cwd(), "public", "images")));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
  });

  // Multer para extract-plan: hasta 50 MB (PDFs grandes)
  const extractPlanUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 },
  });

  const planAudioUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 40 * 1024 * 1024 },
  });

  // extract-plan PRIMERO (antes de apiLimiter) para máxima prioridad
  app.post("/api/admin/extract-plan", requirePlanManagers, extractPlanUpload.single("file"), asyncHandler(handleExtractPlanFromDocument));
  logger.info("Route POST /api/admin/extract-plan registered (first in API stack)");

  // Test email (super_admin): verificar Brevo SMTP
  app.post("/api/admin/test-email", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const schema = z.object({ to: z.string().email() });
    const { to } = schema.parse(req.body);
    if (!isEmailConfigured()) {
      return res.status(400).json({ message: "Brevo API no configurada. Define BREVO_API_KEY en Railway." });
    }
    const ok = await sendEmail({
      to,
      subject: "Prueba de correo - Cosmos Viajes",
      html: `<p>Si recibes este correo, Brevo SMTP está configurado correctamente.</p><p>Enviado desde Cosmos Viajes.</p>`,
    });
    return res.json({ success: ok, message: ok ? "Correo enviado. Revisa en " + to : "Error al enviar. Revisa logs en Railway." });
  }));

  // Apply general API rate limiting
  app.use("/api", apiLimiter);

  app.post("/api/auth/login", authLimiter, asyncHandler(async (req, res) => {
    const schema = z.object({ username: z.string(), password: z.string() });
    const { username, password } = schema.parse(req.body);

    const user = await storage.findUserByUsernameOrEmail(username);
    if (!user) {
      return res.status(401).json({ message: "Usuario o contraseña incorrectos" });
    }
    const loginBlock = getLoginBlockMessage(user);
    if (loginBlock) {
      return res.status(401).json({ message: loginBlock });
    }

    const isValidPassword = await bcrypt.compare(password, user.passwordHash);
    if (!isValidPassword) {
      return res.status(401).json({ message: "Usuario o contraseña incorrectos" });
    }

    // 2FA: activado por defecto. Solo se salta si el admin lo desactivó explícitamente (twoFactorEnabled === false)
    const twoFactorEnabled = (user as User & { twoFactorEnabled?: boolean }).twoFactorEnabled !== false;
    if (twoFactorEnabled) {
      const emailTo = resolveTwoFactorEmail(user, username);
      const emailConfigured = isEmailConfigured();

      if (!emailTo || !validator.isEmail(emailTo)) {
        return res.status(400).json({
          message: "Tu cuenta no tiene un correo electrónico válido configurado. Contacta al administrador para añadir tu correo y poder recibir el código de verificación.",
        });
      }

      if (!emailConfigured) {
        return res.status(503).json({
          message: "El envío de correos no está configurado. Contacta al administrador.",
        });
      }

      const code = String(crypto.randomInt(100000, 999999));
      const expiresAt = new Date(Date.now() + TWO_FACTOR_CODE_EXPIRY_MINUTES * 60 * 1000);
      const tempToken = await storage.createTwoFactorSession(user.id, code, expiresAt);
      const emailMasked = maskEmail(emailTo);

      logger.info("[2FA] Enviando código", {
        userId: user.id,
        emailTo,
        emailMasked,
        loginIdentifier: username,
        expiresMinutes: TWO_FACTOR_CODE_EXPIRY_MINUTES,
      });

      const emailSent = await sendEmailResult({
        to: emailTo,
        subject: "Código de verificación - Cosmos Viajes",
        html: generate2FACodeEmailHtml(code, user.name ?? undefined, TWO_FACTOR_CODE_EXPIRY_MINUTES),
        text: generate2FACodeEmailText(code, user.name ?? undefined, TWO_FACTOR_CODE_EXPIRY_MINUTES),
      });

      if (!emailSent.ok) {
        logger.error("[2FA] No se pudo enviar el correo", {
          userId: user.id,
          emailTo,
          status: emailSent.status,
          code: emailSent.code,
          message: emailSent.message,
        });
        if (canExposeDevTwoFactorCode()) {
          logger.warn("[2FA] Fallback de desarrollo: código visible en la UI", { userId: user.id, code });
          return res.json({
            needs2FA: true,
            tempToken,
            emailMasked,
            devCode: code,
            message: `Brevo bloqueó el envío desde esta IP. En desarrollo puedes usar este código: ${code}`,
          });
        }
        return res.status(503).json({
          message: twoFactorSendFailureMessage(emailMasked, emailSent),
        });
      }

      logger.info("[2FA] Correo enviado OK", { userId: user.id, emailTo });

      return res.json({
        needs2FA: true,
        tempToken,
        emailMasked,
        message: `Enviamos un código de 6 dígitos a ${emailMasked}. Revisa tu bandeja de entrada y la carpeta de spam. El código vence en ${TWO_FACTOR_CODE_EXPIRY_MINUTES} minutos.`,
      });
    }

    req.logIn(user, (err: unknown) => {
      if (err) {
        logger.error("Login req.logIn error", { err, path: "/api/auth/login" });
        return res.status(500).json({ message: "Error al iniciar sesión" });
      }
      const { passwordHash, ...userWithoutPassword } = user;
      req.session.save((saveErr: unknown) => {
        if (saveErr) {
          logger.error("Login session.save error", { err: saveErr });
          return res.status(500).json({ message: "Error al iniciar sesión" });
        }
        return res.json({ user: userWithoutPassword });
      });
    });
  }));

  app.post("/api/auth/2fa/resend", authLimiter, asyncHandler(async (req, res) => {
    const schema = z.object({
      tempToken: z.string(),
      loginIdentifier: z.string().optional(),
    });
    const { tempToken, loginIdentifier } = schema.parse(req.body);

    const session = await storage.getTwoFactorSession(tempToken);
    if (!session || session.expiresAt < new Date()) {
      return res.status(401).json({ message: "La sesión expiró. Inicia sesión de nuevo." });
    }

    const user = await storage.findUserById(session.userId);
    if (!user) {
      return res.status(401).json({ message: "Sesión inválida. Inicia sesión de nuevo." });
    }

    const loginBlock = getLoginBlockMessage(user);
    if (loginBlock) {
      return res.status(401).json({ message: loginBlock });
    }

    const emailTo = resolveTwoFactorEmail(user, loginIdentifier?.trim() || user.username);
    if (!emailTo || !validator.isEmail(emailTo)) {
      return res.status(400).json({
        message: "Tu cuenta no tiene un correo electrónico válido configurado. Contacta al administrador.",
      });
    }

    if (!isEmailConfigured()) {
      return res.status(503).json({ message: "El envío de correos no está configurado. Contacta al administrador." });
    }

    await storage.deleteTwoFactorSession(tempToken);

    const code = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + TWO_FACTOR_CODE_EXPIRY_MINUTES * 60 * 1000);
    const newTempToken = await storage.createTwoFactorSession(user.id, code, expiresAt);
    const emailMasked = maskEmail(emailTo);

    logger.info("[2FA] Reenviando código", { userId: user.id, emailTo, emailMasked });

    const emailSent = await sendEmailResult({
      to: emailTo,
      subject: "Código de verificación - Cosmos Viajes",
      html: generate2FACodeEmailHtml(code, user.name ?? undefined, TWO_FACTOR_CODE_EXPIRY_MINUTES),
      text: generate2FACodeEmailText(code, user.name ?? undefined, TWO_FACTOR_CODE_EXPIRY_MINUTES),
    });

    if (!emailSent.ok) {
      logger.error("[2FA] No se pudo reenviar el correo", {
        userId: user.id,
        emailTo,
        status: emailSent.status,
        code: emailSent.code,
        message: emailSent.message,
      });
      if (canExposeDevTwoFactorCode()) {
        logger.warn("[2FA] Fallback de desarrollo (reenvío): código visible en la UI", { userId: user.id, code });
        return res.json({
          tempToken: newTempToken,
          emailMasked,
          devCode: code,
          message: `Brevo bloqueó el envío desde esta IP. En desarrollo puedes usar este código: ${code}`,
        });
      }
      return res.status(503).json({
        message: twoFactorSendFailureMessage(emailMasked, emailSent),
      });
    }

    return res.json({
      tempToken: newTempToken,
      emailMasked,
      message: `Enviamos un nuevo código a ${emailMasked}. Revisa bandeja de entrada y spam.`,
    });
  }));

  app.post("/api/auth/2fa/verify", authLimiter, asyncHandler(async (req, res) => {
    const schema = z.object({ tempToken: z.string(), code: z.string().length(6) });
    const { tempToken, code } = schema.parse(req.body);

    const user = await storage.verifyTwoFactorSession(tempToken, code);
    if (!user) {
      return res.status(401).json({ message: "Código inválido o expirado. Intenta iniciar sesión de nuevo." });
    }

    const loginBlock2fa = getLoginBlockMessage(user);
    if (loginBlock2fa) {
      return res.status(401).json({ message: loginBlock2fa });
    }

    req.logIn(user, (err: unknown) => {
      if (err) {
        logger.error("2FA verify req.logIn error", { err, path: "/api/auth/2fa/verify" });
        return res.status(500).json({ message: "Error al iniciar sesión" });
      }
      const { passwordHash, ...userWithoutPassword } = user;
      // Guardar sesión en BD antes de responder (evita que el cliente llegue antes de que la sesión exista)
      req.session.save((saveErr: unknown) => {
        if (saveErr) {
          logger.error("2FA verify session.save error", { err: saveErr });
          return res.status(500).json({ message: "Error al iniciar sesión" });
        }
        return res.json({ user: userWithoutPassword });
      });
    });
  }));

  app.post("/api/auth/logout", (req, res, next) => {
    req.logout((err) => {
      if (err) {
        return next(err);
      }
      res.json({ message: "Sesión cerrada" });
    });
  });

  app.post("/api/auth/register", authLimiter, asyncHandler(async (req, res) => {
    // Validate input with Zod
    const validatedData = registerSchema.parse(req.body);
    const { name, email, password } = validatedData;

    const existingUser = await storage.findUserByUsername(email);
    if (existingUser) {
      throw new ValidationError("El correo ya está registrado");
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Use insertUserSchema for additional validation
    const userData = insertUserSchema.parse({
      name,
      username: email,
      email,
      passwordHash: hashedPassword,
      role: "agency",
      approvalStatus: USER_APPROVAL_PENDING,
      twoFactorEnabled: true,
      enabledModules: defaultEnabledModulesForRole("agency"),
    });

    const newUser = await storage.createUser(userData);

    if (isEmailConfigured()) {
      await sendEmail({
        to: email,
        subject: "Registro recibido - Cosmos Viajes",
        html: generatePendingApprovalEmailHtml(name),
      });
      const superAdmins = await storage.findSuperAdmins();
      const notificationHtml = generateNewUserNotificationHtml({
        name: newUser.name,
        email: newUser.email,
        username: newUser.username,
        role: newUser.role,
        createdAt: String(newUser.createdAt),
        pendingApproval: true,
      });
      for (const admin of superAdmins) {
        const to = admin.email || admin.username;
        if (to) {
          await sendEmail({
            to,
            subject: "Nuevo usuario pendiente de aprobación - Cosmos Viajes",
            html: notificationHtml,
          });
        }
      }
    }

    logger.info("User registered (pending approval)", { userId: newUser.id, email });
    res.status(201).json({
      message: "Tu registro fue exitoso. Estás pendiente de aprobación por un administrador antes de poder acceder.",
      pendingApproval: true,
    });
  }));

  app.post("/api/auth/forgot-password", authLimiter, asyncHandler(async (req, res) => {
    const schema = z.object({ email: z.string().email("Correo inválido") });
    const { email } = schema.parse(req.body);

    const user = await storage.findUserByUsername(email);
    if (!user) {
      return res.json({ message: "Si el correo existe, recibirás un enlace para restablecer tu contraseña." });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await storage.createPasswordResetToken(user.id, token, expiresAt);

    const baseUrl = process.env.APP_URL || (req.protocol + "://" + req.get("host"));
    const resetUrl = `${baseUrl.replace(/\/$/, "")}/reset-password?token=${token}`;

    if (isEmailConfigured()) {
      await sendEmail({
        to: user.email || user.username,
        subject: "Recuperar contraseña - Cosmos Viajes",
        html: generatePasswordResetEmailHtml(resetUrl, 60),
      });
    }

    res.json({ message: "Si el correo existe, recibirás un enlace para restablecer tu contraseña." });
  }));

  app.post("/api/auth/reset-password", authLimiter, asyncHandler(async (req, res) => {
    const schema = z.object({
      token: z.string().min(1, "Token requerido"),
      password: z.string().min(8, "La contraseña debe tener al menos 8 caracteres")
        .regex(/[A-Z]/, "Debe incluir al menos una mayúscula")
        .regex(/[a-z]/, "Debe incluir al menos una minúscula")
        .regex(/[0-9]/, "Debe incluir al menos un número"),
      confirmPassword: z.string(),
    }).refine((d) => d.password === d.confirmPassword, { message: "Las contraseñas no coinciden", path: ["confirmPassword"] });
    const { token, password } = schema.parse(req.body);

    const result = await storage.consumePasswordResetToken(token);
    if (!result) {
      return res.status(400).json({ message: "El enlace ha expirado o no es válido. Solicita uno nuevo." });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await storage.updateUserPassword(result.userId, hashedPassword);

    res.json({ message: "Contraseña actualizada. Ya puedes iniciar sesión." });
  }));

  app.get("/api/auth/me", (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "No autenticado" });
    }
    const user = req.user as User;
    const { passwordHash, ...userWithoutPassword } = user;
    res.json({ user: userWithoutPassword });
  });

  const profileSchema = z.object({
    name: z.string().max(255).optional(),
    avatarUrl: z.union([z.string().url(), z.null()]).optional(),
  });
  app.patch("/api/auth/profile", requireAuth, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const validated = profileSchema.parse(req.body);
    const updates: { name?: string | null; avatarUrl?: string | null } = {};
    if (validated.name !== undefined) updates.name = validated.name?.trim() || null;
    if (validated.avatarUrl !== undefined) updates.avatarUrl = validated.avatarUrl;
    if (Object.keys(updates).length === 0) {
      const { passwordHash, ...rest } = user;
      return res.json({ user: rest });
    }
    const updated = await storage.updateUser(user.id, updates);
    const { passwordHash, ...userWithoutPassword } = updated;
    res.json({ user: userWithoutPassword });
  }));

  app.post("/api/upload", requireAuth, upload.single("file"), handleFileUpload);

  app.post(
    "/api/admin/upload/plan-descriptive-audio",
    requirePlanManagers,
    planAudioUpload.single("file"),
    asyncHandler(handlePlanDescriptiveAudioUpload),
  );

  app.post("/api/admin/reorder-plan-images", requirePlanManagers, asyncHandler(async (req, res) => {
    const schema = z.object({
      planName: z.string().min(1, "planName requerido"),
      imageUrls: z.array(z.string().url()).min(1, "imageUrls requerido"),
    });
    const { planName, imageUrls } = schema.parse(req.body);
    const result = await reorderPlanImages(planName, imageUrls);
    if (result.error) {
      return res.status(500).json({ message: result.error });
    }
    res.json({ urls: result.urls });
  }));

  app.post("/api/admin/reorder-plan-hotel-images", requirePlanManagers, asyncHandler(async (req, res) => {
    const schema = z.object({
      planName: z.string().min(1, "planName requerido"),
      imageUrls: z.array(z.string().url()).min(1, "imageUrls requerido"),
    });
    const { planName, imageUrls } = schema.parse(req.body);
    const result = await reorderPlanHotelsImages(planName, imageUrls);
    if (result.error) {
      return res.status(500).json({ message: result.error });
    }
    res.json({ urls: result.urls });
  }));

  app.post("/api/admin/reorder-plan-adicionales-images", requirePlanManagers, asyncHandler(async (req, res) => {
    const schema = z.object({
      planName: z.string().min(1, "planName requerido"),
      imageUrls: z.array(z.string().url()).min(1, "imageUrls requerido"),
    });
    const { planName, imageUrls } = schema.parse(req.body);
    const result = await reorderPlanAdicionalesImages(planName, imageUrls);
    if (result.error) {
      return res.status(500).json({ message: result.error });
    }
    res.json({ urls: result.urls });
  }));

  const MEDICAL_IMAGE_EXT = /\.(jpg|jpeg|png|gif|webp)$/i;

  app.get("/api/admin/medical-assistance-images", requirePlanManagers, asyncHandler(async (req, res) => {
    const bucketName = getMedicalAssistanceBucketName();
    const files = await listBucketFiles(bucketName);
    const images = files
      .filter((f) => MEDICAL_IMAGE_EXT.test(f))
      .map((path) => ({ path, url: getPublicUrl(bucketName, path) }));
    res.json({ images });
  }));

  app.delete("/api/admin/medical-assistance-images", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const path = (req.query.path ?? req.body?.path) as string | undefined;
    if (!path || typeof path !== "string" || path.trim() === "") {
      return res.status(400).json({ message: "path requerido (query o body)" });
    }
    if (path.includes("..") || path.includes("/")) {
      return res.status(400).json({ message: "Path inválido" });
    }
    const bucketName = getMedicalAssistanceBucketName();
    const ok = await removeFromBucket(bucketName, [path]);
    if (!ok) return res.status(500).json({ message: "Error al eliminar la imagen" });
    res.json({ success: true });
  }));

  app.get("/api/admin/itinerary-map-images", requirePlanManagers, asyncHandler(async (req, res) => {
    const planName = String(req.query.planName ?? "").trim();
    if (!planName) {
      return res.json({ images: [] });
    }
    const bucketName = getPlanBucketName(planName);
    const paths = await listBucketFilesInFolder(bucketName, ITINERARY_MAP_STORAGE_PREFIX);
    const images = paths
      .filter((p) => MEDICAL_IMAGE_EXT.test(p.split("/").pop() || ""))
      .map((storagePath) => ({ path: storagePath, url: getPublicUrl(bucketName, storagePath) }));
    res.json({ images });
  }));

  app.delete("/api/admin/itinerary-map-images", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const fileUrl = (req.query.url ?? req.body?.url) as string | undefined;
    if (!fileUrl || typeof fileUrl !== "string" || !fileUrl.startsWith("https://")) {
      return res.status(400).json({ message: "url requerido (URL pública de la imagen en Supabase)" });
    }
    const parsed = parseSupabaseStorageUrl(fileUrl);
    if (!parsed || parsed.path.includes("..")) {
      return res.status(400).json({ message: "URL de almacenamiento inválida" });
    }
    const { bucket, path: storagePath } = parsed;
    const legacyMapsBucket = getItineraryMapsBucketName();
    const mapFileName = storagePath.split("/").pop() || "";
    const isLegacyRoot =
      bucket === legacyMapsBucket && !storagePath.includes("/") && MEDICAL_IMAGE_EXT.test(mapFileName);
    const isPlanMap =
      bucket.startsWith("plan-") &&
      storagePath.startsWith(`${ITINERARY_MAP_STORAGE_PREFIX}/`) &&
      storagePath.indexOf("/", ITINERARY_MAP_STORAGE_PREFIX.length + 1) === -1 &&
      MEDICAL_IMAGE_EXT.test(mapFileName);
    if (!isLegacyRoot && !isPlanMap) {
      return res.status(400).json({
        message: "Solo se pueden eliminar mapas del itinerario en la carpeta del plan o en el bucket legado.",
      });
    }
    const ok = await removeFromBucket(bucket, [storagePath]);
    if (!ok) return res.status(500).json({ message: "Error al eliminar la imagen" });
    res.json({ success: true });
  }));

  /** Elimina una imagen del bucket de un plan (galería o vuelos internos). Solo buckets plan-* */
  app.delete("/api/admin/plan-image", requirePlanManagers, asyncHandler(async (req, res) => {
    const url = (req.query.url ?? req.body?.url) as string | undefined;
    if (!url || typeof url !== "string" || !url.startsWith("https://")) {
      return res.status(400).json({ message: "url requerido (query o body, debe ser URL Supabase)" });
    }
    const parsed = parseSupabaseStorageUrl(url);
    if (!parsed || !parsed.bucket.startsWith("plan-")) {
      return res.status(400).json({ message: "Solo se pueden eliminar imágenes de buckets de planes (plan-*)" });
    }
    const ok = await removeFromBucket(parsed.bucket, [parsed.path]);
    if (!ok) return res.status(500).json({ message: "Error al eliminar la imagen del bucket" });
    res.json({ success: true });
  }));

  // Imágenes de destinos: redirigir a Supabase CDN (rápido) o servir local como fallback
  app.get("/images/destinations/:folder/:filename", async (req, res) => {
    const { folder, filename } = req.params;
    try {
      if (!folder || !filename || folder.includes("..") || filename.includes("..") || folder.includes("/") || filename.includes("/")) {
        return res.status(400).json({ message: "Invalid path" });
      }

      // Prioridad: redirigir a Supabase (CDN, más eficiente)
      if (useSupabaseStorage()) {
        const supabaseUrl = localToSupabaseUrl(`/images/destinations/${folder}/${filename}`);
        if (supabaseUrl) {
          return res.redirect(302, supabaseUrl);
        }
      }

      // Fallback: servir desde disco local
      const imagePath = path.join(process.cwd(), "public", "images", "destinations", folder, filename);
      if (!fs.existsSync(imagePath)) {
        return res.status(404).json({ message: "Image not found" });
      }

      const ext = filename.split(".").pop()?.toLowerCase();
      const contentTypes: Record<string, string> = {
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        gif: "image/gif",
        webp: "image/webp",
      };
      res.set("Content-Type", contentTypes[ext || ""] || "application/octet-stream");
      res.set("Cache-Control", "public, max-age=31536000");
      res.sendFile(imagePath);
    } catch (error) {
      logger.error("Error serving destination image", { error, folder, filename });
      res.status(404).json({ message: "Image not found" });
    }
  });

  // Endpoint to serve images from Object Storage with authentication
  app.get("/api/images/:filename", requireAuth, async (req, res) => {
    const { filename } = req.params;
    try {

      // Security: validate filename to prevent directory traversal
      if (!filename || filename.includes("..") || filename.includes("/")) {
        return res.status(400).json({ message: "Invalid filename" });
      }

      // Get image buffer from Object Storage or local filesystem
      const imageBuffer = await getImageBuffer(filename);

      // Determine content type based on extension
      const ext = filename.split('.').pop()?.toLowerCase();
      const contentTypes: Record<string, string> = {
        'jpg': 'image/jpeg',
        'jpeg': 'image/jpeg',
        'png': 'image/png',
        'gif': 'image/gif',
        'webp': 'image/webp'
      };

      const contentType = contentTypes[ext || ''] || 'application/octet-stream';

      res.set('Content-Type', contentType);
      res.set('Cache-Control', 'public, max-age=31536000'); // Cache for 1 year
      res.send(imageBuffer);
    } catch (error) {
      logger.error("Error serving image", { error, filename });
      res.status(404).json({ message: "Image not found" });
    }
  });

  app.post("/api/public/quote-pdf", publicPdfLimiter, asyncHandler(async (req, res) => {
    // Validate input with Zod
    let validatedData;
    try {
      validatedData = publicQuotePdfSchema.parse(req.body);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new ValidationError("Datos inválidos", error.errors.map(e => ({
          field: e.path.join('.'),
          message: e.message
        })));
      }
      throw error;
    }

    const {
      destinations, startDate, endDate, flightsAndExtras, landPortionTotal, grandTotal,
      originCity, outboundFlightImages, returnFlightImages, includeFlights,
      outboundCabinBaggage, outboundHoldBaggage, returnCabinBaggage, returnHoldBaggage,
      domesticFlightImages, domesticCabinBaggage, domesticHoldBaggage,
      domesticFlightImagesByDestination,
      connectionFlightImages, connectionFlightSegments, connectionCabinBaggage, connectionHoldBaggage,
      turkeyUpgrade, italiaUpgrade, granTourUpgrade, selectedUpgrades: reqSelectedUpgrades, trm, grandTotalCOP, finalPrice, finalPriceCOP, finalPriceCurrency,
      customFilename, minPayment, minPaymentCOP, transatlanticExtraDay
    } = validatedData;

    const destinationDetails = await Promise.all(
      destinations.map(async (dest: { id: string }) => {
        // Use cache for destination data
        const destination = await getOrSetCache(
          CacheKeys.destination(dest.id),
          () => storage.getDestination(dest.id)
        );

        const itinerary = await getOrSetCache(
          CacheKeys.itinerary(dest.id),
          () => storage.getItineraryDays(dest.id)
        );

        const hotels = await getOrSetCache(
          CacheKeys.hotels(dest.id),
          () => storage.getHotels(dest.id)
        );

        const inclusionsList = await getOrSetCache(
          CacheKeys.inclusions(dest.id),
          () => storage.getInclusions(dest.id)
        );

        const exclusionsList = await getOrSetCache(
          CacheKeys.exclusions(dest.id),
          () => storage.getExclusions(dest.id)
        );

        const images = await getOrSetCache(
          CacheKeys.images(dest.id),
          () => storage.getDestinationImages(dest.id)
        );

        return {
          id: dest.id,
          name: destination?.name || "",
          country: destination?.country || "",
          duration: destination?.duration || 0,
          nights: destination?.nights || 0,
          basePrice: destination?.basePrice || "0",
          destination: destination ? stripInternalDestinationFields(destination) : undefined,
          itinerary,
          hotels,
          inclusions: inclusionsList,
          exclusions: exclusionsList,
          images,
        };
      })
    );

    // Calculate grandTotalCOP if TRM is provided but grandTotalCOP is not
    const trmValue = Number(trm) || 0;
    const grandTotalValue = Number(grandTotal) || 0;
    let calculatedGrandTotalCOP = Number(grandTotalCOP) || null;

    if (trmValue > 0 && !calculatedGrandTotalCOP) {
      calculatedGrandTotalCOP = grandTotalValue * trmValue;
    }

    logger.info("PDF Generation Request", {
      startDate,
      endDate,
      grandTotal: grandTotalValue,
      grandTotalCOP: calculatedGrandTotalCOP,
      finalPrice: finalPrice,
      finalPriceCOP: finalPriceCOP,
      finalPriceCurrency: finalPriceCurrency,
      destinationsCount: destinations.length,
    });

    const pdfDoc = await generatePublicQuotePDF({
      destinations: destinationDetails,
      startDate: startDate || new Date().toISOString(),
      endDate: endDate || new Date().toISOString(),
      flightsAndExtras: Number(flightsAndExtras) || 0,
      landPortionTotal: Number(landPortionTotal) || 0,
      grandTotal: grandTotalValue,
      originCity: originCity || "",
      outboundFlightImages: outboundFlightImages || undefined,
      returnFlightImages: returnFlightImages || undefined,
      includeFlights: includeFlights ?? false,
      outboundCabinBaggage: outboundCabinBaggage ?? false,
      outboundHoldBaggage: outboundHoldBaggage ?? false,
      returnCabinBaggage: returnCabinBaggage ?? false,
      returnHoldBaggage: returnHoldBaggage ?? false,
      domesticFlightImages: domesticFlightImages || undefined,
      domesticCabinBaggage: domesticCabinBaggage ?? false,
      domesticHoldBaggage: domesticHoldBaggage ?? false,
      domesticFlightImagesByDestination: domesticFlightImagesByDestination || undefined,
      connectionFlightImages: connectionFlightImages || undefined,
      connectionFlightSegments: connectionFlightSegments?.length
        ? connectionFlightSegments
        : undefined,
      connectionCabinBaggage: connectionCabinBaggage ?? false,
      connectionHoldBaggage: connectionHoldBaggage ?? false,
      turkeyUpgrade: turkeyUpgrade || null,
      italiaUpgrade: italiaUpgrade || null,
      granTourUpgrade: granTourUpgrade || null,
      selectedUpgrades: (() => {
        const map: Record<string, string | string[]> = { ...(reqSelectedUpgrades || {}) };
        for (const d of destinationDetails) {
          if (!map[d.id] && d.name) {
            const n = d.name.toLowerCase();
            if ((n.includes("turquía esencial") || n.includes("turquia esencial")) && turkeyUpgrade) map[d.id] = turkeyUpgrade;
            else if ((n.includes("italia turística") || n.includes("italia turistica")) && italiaUpgrade) map[d.id] = italiaUpgrade;
            else if (d.name === "Gran Tour de Europa" && granTourUpgrade) map[d.id] = granTourUpgrade;
          }
        }
        return Object.keys(map).length > 0 ? map : null;
      })(),
      trm: trmValue > 0 ? trmValue : null,
      grandTotalCOP: calculatedGrandTotalCOP,
      finalPrice: (finalPrice !== undefined && finalPrice !== null) ? Number(finalPrice) : null,
      finalPriceCOP: (finalPriceCOP !== undefined && finalPriceCOP !== null) ? Number(finalPriceCOP) : null,
      finalPriceCurrency: (finalPriceCurrency as "USD" | "COP" | undefined) || "USD",
      minPayment: (minPayment !== undefined && minPayment !== null) ? Number(minPayment) : null,
      minPaymentCOP: (minPaymentCOP !== undefined && minPaymentCOP !== null) ? Number(minPaymentCOP) : null,
      transatlanticExtraDay,
    });

    res.setHeader('Content-Type', 'application/pdf');

    let filename = `cotizacion-${new Date().toISOString().split('T')[0]}.pdf`;
    if (customFilename && typeof customFilename === 'string' && customFilename.trim() !== '') {
      filename = customFilename.trim();
      if (!filename.toLowerCase().endsWith('.pdf')) {
        filename += '.pdf';
      }
      // Sanitize filename to prevent header injection or invalid characters
      filename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    }

    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);

    pdfDoc.pipe(res);
    pdfDoc.end();
  }));

  // Config pública para el cliente (Supabase storage base, etc.)
  app.get("/api/config", (_req, res) => {
    const supabaseUrl = process.env.SUPABASE_URL;
    res.json({
      supabaseStorageBase: supabaseUrl ? `${supabaseUrl.replace(/\/$/, "")}/storage/v1/object/public` : null,
    });
  });

  app.get("/api/destinations", asyncHandler(async (req, res) => {
    const isActive = req.query.isActive === "true" ? true : req.query.isActive === "false" ? false : undefined;
    const cacheKey = CacheKeys.destinations(isActive);
    const destinations = await getOrSetCache(cacheKey, async () =>
      attachAvailability(toPublicQuoteCatalogList(await storage.getDestinations({ isActive }))),
    );
    res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=120");
    res.json(destinations);
  }));

  app.get("/api/destinations-previews", asyncHandler(async (req, res) => {
    const isActive = req.query.isActive === "true" ? true : req.query.isActive === "false" ? false : undefined;
    const cacheKey = CacheKeys.destinationsPreviews(isActive);
    const data = await getOrSetCache(cacheKey, () => storage.getDestinationsWithPreviews({ isActive }));
    res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=120");
    res.json(data);
  }));

  app.get("/api/destinations/:id", asyncHandler(async (req, res) => {
    const destination = await getOrSetCache(
      CacheKeys.destination(req.params.id),
      () => storage.getDestination(req.params.id)
    );

    if (!destination) {
      throw new NotFoundError("Destination");
    }

    const [itinerary, hotels, inclusions, exclusions, images, availability] = await Promise.all([
      getOrSetCache(CacheKeys.itinerary(req.params.id), () => storage.getItineraryDays(req.params.id)),
      getOrSetCache(CacheKeys.hotels(req.params.id), () => storage.getHotels(req.params.id)),
      getOrSetCache(CacheKeys.inclusions(req.params.id), () => storage.getInclusions(req.params.id)),
      getOrSetCache(CacheKeys.exclusions(req.params.id), () => storage.getExclusions(req.params.id)),
      getOrSetCache(CacheKeys.images(req.params.id), () => storage.getDestinationImages(req.params.id)),
      storage.getDestinationAvailability(req.params.id),
    ]);

    res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
    res.json({
      ...stripInternalDestinationFields(destination),
      itinerary,
      hotels,
      inclusions,
      exclusions,
      images,
      availability: toPublicAvailability(availability),
    });
  }));

  /** Descarga forzada del MP3 descriptivo (evita abrir pestaña por CORS en URL de Supabase). */
  app.get(
    "/api/destinations/:id/descriptive-audio-download",
    requireRoles(["super_admin", "agency", "provider"]),
    asyncHandler(async (req, res) => {
      const dest = await storage.getDestination(req.params.id);
      if (!dest) throw new NotFoundError("Destination");
      const audioUrl = dest.descriptiveAudioUrl?.trim();
      if (!audioUrl) throw new NotFoundError("Audio descriptivo");
      if (!audioUrl.startsWith("https://")) {
        throw new ValidationError("URL de audio no permitida");
      }
      let buffer: Buffer;
      try {
        buffer = await getImageBuffer(audioUrl);
      } catch {
        throw new NotFoundError("Audio descriptivo");
      }
      const filenameBase = destinationNameToBucketSlug(dest.name) || "programa";
      const safeFilename = `${filenameBase}.mp3`.replace(/[^a-zA-Z0-9._-]/g, "_");
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFilename}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.send(buffer);
    }),
  );

  app.post("/api/admin/clients", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const validatedData = insertClientSchema.parse(req.body);
    const ownerUserId =
      user.role === ROLES.SUPER_ADMIN ? null : user.id;
    try {
      const client = await storage.createClient({ ...validatedData, userId: ownerUserId });
      logger.info("Client created", { clientId: client.id, userId: user.id });
      res.json(client);
    } catch (error: any) {
      if (error.code === '23505') {
        throw new ValidationError("Ya existe un cliente con este email");
      }
      throw error;
    }
  }));

  app.get("/api/admin/clients", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const clients =
      user.role === ROLES.SUPER_ADMIN
        ? await storage.listClients()
        : await storage.listClients(user.id);
    res.json(clients);
  }));

  // Admin Users - solo super_admin
  const adminCreateUserSchema = z.object({
    name: z.string().min(1, "El nombre es requerido").max(255),
    username: z.string().min(1, "El usuario es requerido").max(255).regex(/^[a-zA-Z0-9._@+\-]+$/, "Usuario: letras, números, puntos, @, guiones"),
    email: z.string().email("Email inválido").max(255).optional().nullable(),
    password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(255),
    role: z.enum(["super_admin", "agency", "provider"]),
  });
  const adminUpdateUserSchema = z.object({
    name: z.string().min(1).max(255).optional().nullable().transform((v) => (v && String(v).trim()) || undefined),
    username: z.string().min(1).max(255).regex(/^[a-zA-Z0-9._@+\-]+$/, "Usuario: letras, números, puntos, @, guiones").optional().nullable().transform((v) => (v && String(v).trim()) || undefined),
    email: z.union([z.string().email("Email inválido").max(255), z.literal(""), z.null()]).optional().transform((v) => (v && String(v).trim()) || null),
    role: z.enum(["super_admin", "agency", "provider"]).optional(),
    isActive: z.boolean().optional(),
    twoFactorEnabled: z.boolean().optional(),
    password: z.union([z.string().min(6, "Mínimo 6 caracteres").max(255), z.literal("")]).optional().transform((v) => (v && v.length >= 6 ? v : undefined)),
  });

  app.get("/api/admin/users", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const usersList = await storage.listUsers();
    res.json(usersList);
  }));

  app.get("/api/admin/users/pending-approval-count", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    const count = await storage.countPendingApprovalUsers();
    res.json({ count });
  }));

  app.post("/api/admin/users/:id/approve", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    if (existing.approvalStatus !== USER_APPROVAL_PENDING) {
      throw new ValidationError("Este usuario no está pendiente de aprobación");
    }
    const updated = await storage.updateUserByAdmin(req.params.id, {
      approvalStatus: USER_APPROVAL_APPROVED,
      isActive: true,
    });
    const { passwordHash, ...rest } = updated;
    const emailTo = updated.email || updated.username;
    if (isEmailConfigured() && emailTo && validator.isEmail(emailTo)) {
      await sendEmail({
        to: emailTo,
        subject: "Tu cuenta fue aprobada - Cosmos Viajes",
        html: generateAccountApprovedEmailHtml(updated.name ?? undefined),
      });
    }
    logger.info("Admin approved user", { userId: req.params.id });
    res.json(rest);
  }));

  app.post("/api/admin/users/:id/deny", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    if (existing.approvalStatus !== USER_APPROVAL_PENDING) {
      throw new ValidationError("Este usuario no está pendiente de aprobación");
    }
    const updated = await storage.updateUserByAdmin(req.params.id, {
      approvalStatus: USER_APPROVAL_DENIED,
      isActive: false,
    });
    const { passwordHash, ...rest } = updated;
    logger.info("Admin denied user registration", { userId: req.params.id });
    res.json(rest);
  }));

  app.post("/api/admin/users", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const validated = adminCreateUserSchema.parse(req.body);
    const existing = await storage.findUserByUsername(validated.username);
    if (existing) {
      throw new ValidationError("Ya existe un usuario con ese nombre de usuario");
    }
    if (validated.email) {
      const byEmail = await db.select().from(usersTable).where(eq(usersTable.email, validated.email)).limit(1);
      if (byEmail.length > 0) throw new ValidationError("Ya existe un usuario con ese email");
    }
    const hashedPassword = await bcrypt.hash(validated.password, 10);
    const userData = insertUserSchema.parse({
      name: validated.name,
      username: validated.username,
      email: validated.email ?? null,
      passwordHash: hashedPassword,
      role: validated.role,
      isActive: true,
      approvalStatus: USER_APPROVAL_APPROVED,
      twoFactorEnabled: true,
      enabledModules: defaultEnabledModulesForRole(validated.role),
    });
    const newUser = await storage.createUser(userData);
    const { passwordHash, ...rest } = newUser;
    logger.info("Admin created user", { userId: newUser.id, username: newUser.username });
    res.status(201).json(rest);
  }));

  app.put("/api/admin/users/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const validated = adminUpdateUserSchema.parse(req.body);
    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    const updates: Record<string, unknown> = {};
    if (validated.name !== undefined) updates.name = validated.name;
    if (validated.username !== undefined) {
      if (validated.username !== existing.username) {
        const dup = await storage.findUserByUsername(validated.username);
        if (dup) throw new ValidationError("Ya existe un usuario con ese nombre de usuario");
        updates.username = validated.username;
      }
    }
    if (validated.email !== undefined && validated.email !== existing.email) {
      if (validated.email) {
        const byEmail = await db.select().from(usersTable).where(and(eq(usersTable.email, validated.email), ne(usersTable.id, req.params.id))).limit(1);
        if (byEmail.length > 0) throw new ValidationError("Ya existe un usuario con ese email");
      }
      updates.email = validated.email;
    }
    if (validated.role !== undefined) updates.role = validated.role;
    if (validated.isActive !== undefined) updates.isActive = validated.isActive;
    if (validated.twoFactorEnabled !== undefined) updates.twoFactorEnabled = validated.twoFactorEnabled;
    if (validated.password) {
      updates.passwordHash = await bcrypt.hash(validated.password, 10);
    }
    if (Object.keys(updates).length === 0) {
      const { passwordHash, ...rest } = existing;
      return res.json(rest);
    }
    const roleChanged = validated.role !== undefined && validated.role !== existing.role;
    const newRole = (validated.role ?? existing.role) as string;

    const updated = await storage.updateUserByAdmin(req.params.id, updates as any);
    const { passwordHash, ...rest } = updated;

    if (roleChanged && isEmailConfigured() && validated.role) {
      const emailTo = updated.email || updated.username;
      await sendEmail({
        to: emailTo,
        subject: "Tu rol ha sido actualizado - Cosmos Viajes",
        html: generateRoleChangeNotificationHtml(updated.name ?? undefined, validated.role),
      });
    }

    logger.info("Admin updated user", { userId: req.params.id });
    res.json(rest);
  }));

  app.patch("/api/admin/users/:id/active", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const schema = z.object({ isActive: z.boolean() });
    const { isActive } = schema.parse(req.body);
    const currentUser = req.user as User;
    if (currentUser.id === req.params.id) {
      throw new ValidationError("No puedes desactivar tu propia cuenta");
    }
    const updated = await storage.updateUserByAdmin(req.params.id, { isActive });
    const { passwordHash, ...rest } = updated;
    logger.info("Admin toggled user active", { userId: req.params.id, isActive });
    res.json(rest);
  }));

  app.patch("/api/admin/users/:id/discount", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const schema = z.object({
      discountPercentage: z
        .number({ invalid_type_error: "El porcentaje debe ser un número" })
        .min(0, "El descuento no puede ser negativo")
        .max(100, "El descuento no puede superar 100%"),
    });
    const { discountPercentage } = schema.parse(req.body);
    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    if (existing.role !== ROLES.AGENCY && existing.role !== ROLES.PROVIDER) {
      throw new ValidationError("Solo se puede asignar descuento a agencias y proveedores");
    }
    const updated = await storage.updateUserByAdmin(req.params.id, {
      discountPercentage: discountPercentage.toFixed(2),
    });
    const { passwordHash, ...rest } = updated;
    logger.info("Admin updated user discount", { userId: req.params.id, discountPercentage });
    res.json(rest);
  }));

  app.patch("/api/admin/users/:id/miles-settings", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const schema = z.object({
      milesProgramsAllowed: z.enum(MILES_PROGRAMS_ALLOWED),
      milesMarkupTypeLifemiles: z.enum(MILES_MARKUP_TYPES).optional(),
      milesMarkupValueLifemiles: z
        .number({ invalid_type_error: "El valor de LifeMiles debe ser un número" })
        .min(0, "El valor de LifeMiles no puede ser negativo")
        .optional(),
      milesMarkupTypeSmiles: z.enum(MILES_MARKUP_TYPES).optional(),
      milesMarkupValueSmiles: z
        .number({ invalid_type_error: "El valor de Smiles debe ser un número" })
        .min(0, "El valor de Smiles no puede ser negativo")
        .optional(),
    });
    const parsed = schema.parse(req.body);
    const { milesProgramsAllowed } = parsed;

    let milesMarkupTypeLifemiles = parsed.milesMarkupTypeLifemiles ?? "none";
    let milesMarkupValueLifemiles = parsed.milesMarkupValueLifemiles ?? 0;
    let milesMarkupTypeSmiles = parsed.milesMarkupTypeSmiles ?? "none";
    let milesMarkupValueSmiles = parsed.milesMarkupValueSmiles ?? 0;

    if (!canUseLifeMiles(milesProgramsAllowed)) {
      milesMarkupTypeLifemiles = "none";
      milesMarkupValueLifemiles = 0;
    }
    if (!canUseSmiles(milesProgramsAllowed)) {
      milesMarkupTypeSmiles = "none";
      milesMarkupValueSmiles = 0;
    }

    if (milesMarkupTypeLifemiles === "percentage" && milesMarkupValueLifemiles > 100) {
      throw new ValidationError("El porcentaje de LifeMiles no puede superar 100%");
    }
    if (milesMarkupTypeSmiles === "percentage" && milesMarkupValueSmiles > 100) {
      throw new ValidationError("El porcentaje de Smiles no puede superar 100%");
    }

    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    if (existing.role !== ROLES.AGENCY && existing.role !== ROLES.PROVIDER) {
      throw new ValidationError("Solo se puede configurar el cotizador de millas para agencias y proveedores");
    }
    const updated = await storage.updateUserByAdmin(req.params.id, {
      milesProgramsAllowed,
      milesMarkupTypeLifemiles,
      milesMarkupValueLifemiles: milesMarkupValueLifemiles.toFixed(2),
      milesMarkupTypeSmiles,
      milesMarkupValueSmiles: milesMarkupValueSmiles.toFixed(2),
      milesMarkupType: "none",
      milesMarkupValue: "0.00",
      enabledModules: {
        ...normalizeEnabledModules(existing.enabledModules),
        milesCalculator: canUseMilesCalculator(milesProgramsAllowed),
      },
    });
    const { passwordHash, ...rest } = updated;
    logger.info("Admin updated user miles settings", {
      userId: req.params.id,
      milesProgramsAllowed,
      milesMarkupTypeLifemiles,
      milesMarkupValueLifemiles,
      milesMarkupTypeSmiles,
      milesMarkupValueSmiles,
    });
    res.json(rest);
  }));

  app.patch("/api/admin/users/:id/modules", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const schema = z.object({
      enabledModules: z.object({
        quote: z.boolean(),
        quoteExpress: z.boolean(),
        dayCounter: z.boolean(),
        milesCalculator: z.boolean(),
        academy: z.boolean(),
        cosmos: z.boolean(),
        cosmosVoice: z.boolean(),
      }),
      milesProgramsAllowed: z.enum(MILES_PROGRAMS_ALLOWED).optional(),
    });
    const parsed = schema.parse(req.body);
    const existing = await storage.findUserById(req.params.id);
    if (!existing) throw new NotFoundError("Usuario");
    if (existing.role === ROLES.SUPER_ADMIN) {
      throw new ValidationError("El super admin siempre tiene acceso a todos los módulos");
    }

    const milesProgramsAllowed =
      parsed.milesProgramsAllowed ??
      normalizeMilesProgramsAllowed(existing.milesProgramsAllowed);
    const { enabledModules } = reconcileMilesModuleAccess(
      normalizeEnabledModules(parsed.enabledModules),
      milesProgramsAllowed,
    );
    const updates: {
      enabledModules: typeof enabledModules;
      milesProgramsAllowed?: string;
    } = { enabledModules };

    if (parsed.milesProgramsAllowed !== undefined) {
      updates.milesProgramsAllowed = milesProgramsAllowed;
    }

    const updated = await storage.updateUserByAdmin(req.params.id, updates);
    const { passwordHash, ...rest } = updated;
    logger.info("Admin updated user modules", {
      userId: req.params.id,
      enabledModules,
      milesProgramsAllowed: updates.milesProgramsAllowed,
    });
    res.json(rest);
  }));

  app.delete("/api/admin/users/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const currentUser = req.user as User;
    if (currentUser.id === req.params.id) {
      throw new ValidationError("No puedes eliminar tu propia cuenta");
    }
    await storage.deleteUser(req.params.id);
    logger.info("Admin deleted user", { userId: req.params.id });
    res.json({ message: "Usuario eliminado correctamente" });
  }));

  // Schema para plan completo (destino + entidades relacionadas)
  const availabilityDaySchema = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    slots: z.number().int().min(0),
    price: z.union([z.string(), z.number(), z.null()]).optional(),
  });
  const normalizeAvailabilityDays = (days: z.infer<typeof availabilityDaySchema>[]) => {
    const byDate = new Map<string, { date: string; slots: number; price: string | null }>();
    for (const day of days) {
      let price: string | null = null;
      if (day.price != null && String(day.price).trim() !== "") {
        const amount = Number(day.price);
        if (!Number.isFinite(amount) || amount < 0) {
          throw new ValidationError(`Precio inválido para la fecha ${day.date}`);
        }
        price = amount.toFixed(2);
      }
      byDate.set(day.date, { date: day.date, slots: day.slots, price });
    }
    return Array.from(byDate.values());
  };
  const toPublicAvailability = (
    rows: { date: string; slots: number; price: string | null }[],
  ) => rows.map((row) => ({ date: row.date, slots: row.slots, price: row.price }));
  const attachAvailability = async <T extends { id: string }>(items: T[]) => {
    const rows = await storage.getAvailabilityForDestinations(items.map((item) => item.id));
    const byId = new Map<string, { date: string; slots: number; price: string | null }[]>();
    for (const row of rows) {
      const list = byId.get(row.destinationId) ?? [];
      list.push({ date: row.date, slots: row.slots, price: row.price });
      byId.set(row.destinationId, list);
    }
    return items.map((item) => ({ ...item, availability: byId.get(item.id) ?? [] }));
  };

  const priceTierSchema = z.object({
    startDate: z.string().optional(),
    endDate: z.string(),
    price: z.string(),
    isFlightDay: z.boolean().optional(),
    flightLabel: z.string().optional(),
  });
  const resolvePriceTiersForSave = (
    tiers: z.infer<typeof priceTierSchema>[] | null | undefined,
    isBloqueo: boolean,
  ) => {
    if (isBloqueo) return null;
    return pruneExpiredPriceTiers(tiers, todayYmdInColombia()) ?? null;
  };
  const upgradeSchema = z.object({
    code: z.string(),
    name: z.string(),
    description: z.string().optional(),
    price: z.number(),
  });
  const fullDestinationSchema = z.object({
    name: z.string().min(1, "El nombre es requerido"),
    country: z.string().min(1, "El país es requerido"),
    duration: z.number().int().min(1),
    nights: z.number().int().min(0),
    description: z.string().nullable().optional(),
    imageUrl: z.string().nullable().optional(),
    basePrice: z.union([z.string(), z.number()]).nullable().optional(),
    category: z.string().default("internacional"),
    isPromotion: z.boolean().optional(),
    isBloqueo: z.boolean().optional(),
    bloqueoSalidaFecha: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha bloqueo: usar YYYY-MM-DD")
      .nullable()
      .optional(),
    bloqueoCuposDisponibles: z.number().int().min(0).nullable().optional(),
    displayOrder: z.number().optional(),
    isActive: z.boolean().optional(),
    requiresTuesday: z.boolean().optional(),
    requiresExtraDay: z.boolean().optional(),
    allowedDays: z.array(z.string()).nullable().optional(),
    priceTiers: z.array(priceTierSchema).nullable().optional(),
    availability: z.array(availabilityDaySchema).optional(),
    upgrades: z.array(upgradeSchema).nullable().optional(),
    itinerary: z.array(z.object({
      dayNumber: z.number().int().min(1),
      title: z.string(),
      location: z.string().nullable().optional(),
      description: z.string(),
      activities: z.array(z.string()).nullable().optional(),
      meals: z.array(z.string()).nullable().optional(),
      accommodation: z.string().nullable().optional(),
    })).optional(),
    hotels: z.array(z.object({
      name: z.string(),
      category: z.string().nullable().optional(),
      location: z.string().nullable().optional(),
      imageUrl: z.string().nullable().optional(),
      nights: z.number().int().nullable().optional(),
    })).optional(),
    inclusions: z.array(z.object({ item: z.string(), displayOrder: z.number().optional() })).optional(),
    exclusions: z.array(z.object({ item: z.string(), displayOrder: z.number().optional() })).optional(),
    images: z.array(z.object({ imageUrl: z.string(), displayOrder: z.number().optional() })).optional(),
    internalFlights: z.array(z.object({
      imageUrl: z.string(),
      label: z.string().optional(),
      cabinBaggage: z.boolean().optional(),
      holdBaggage: z.boolean().optional(),
      flightRole: z.enum(["outbound", "return", "domestic"]).optional(),
    })).nullable().optional(),
    medicalAssistanceInfo: z.string().nullable().optional(),
    medicalAssistanceImageUrl: z.string().nullable().optional(),
    firstPageComments: z.string().nullable().optional(),
    cardTooltip: z.string().nullable().optional(),
    itineraryMapImageUrl: z.string().nullable().optional(),
    flightTerms: z.string().nullable().optional(),
    termsConditions: z.string().nullable().optional(),
    recommendations: z.string().nullable().optional(),
    cosmosAssistantNotes: z.string().max(50000).nullable().optional(),
    hasInternalOrConnectionFlight: z.boolean().optional(),
    internalFlightAfterDay: z.number().int().nullable().optional(),
    hotelGalleryImageUrls: z.array(z.string().url()).nullable().optional(),
    adicionalesGalleryImageUrls: z.array(z.string().url()).nullable().optional(),
    descriptiveAudioUrl: z.union([z.string().url(), z.literal(""), z.null()]).optional(),
    planTaxes: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          amount: z.string(),
          currency: z.enum(["USD", "COP"]),
          perPassenger: z.boolean().optional(),
        }),
      )
      .nullable()
      .optional(),
  });

  app.get("/api/admin/destinations", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const dests =
      user.role === ROLES.PROVIDER
        ? await storage.getDestinations({ createdByUserId: user.id })
        : await storage.getDestinations();
    res.json(dests);
  }));

  app.get("/api/admin/destinations/:id", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const dest = await storage.getDestination(req.params.id);
    if (!dest) throw new NotFoundError("Destination");
    if (!canEditPlan(user, dest)) throw new ForbiddenError("No tienes permiso para ver este plan");
    const [itinerary, hotels, inclusions, exclusions, images, availability] = await Promise.all([
      storage.getItineraryDays(req.params.id),
      storage.getHotels(req.params.id),
      storage.getInclusions(req.params.id),
      storage.getExclusions(req.params.id),
      storage.getDestinationImages(req.params.id),
      storage.getDestinationAvailability(req.params.id),
    ]);
    res.json({
      ...dest,
      itinerary,
      hotels,
      inclusions,
      exclusions,
      images,
      availability: toPublicAvailability(availability),
    });
  }));

  app.get("/api/admin/destinations/:id/availability", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const dest = await storage.getDestination(req.params.id);
    if (!dest) throw new NotFoundError("Destination");
    if (!canEditPlan(user, dest)) throw new ForbiddenError("No tienes permiso para ver este plan");
    const rows = await storage.getDestinationAvailability(req.params.id);
    res.json(toPublicAvailability(rows));
  }));

  app.put("/api/admin/destinations/:id/availability", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const dest = await storage.getDestination(req.params.id);
    if (!dest) throw new NotFoundError("Destination");
    assertCanEditPlan(user, dest);
    if (dest.isBloqueo) {
      throw new ValidationError("Los planes bloqueo usan la fecha y los cupos del bloqueo.");
    }
    const body = z.object({ days: z.array(availabilityDaySchema) }).parse(req.body);
    const days = normalizeAvailabilityDays(body.days);
    await storage.replaceDestinationAvailability(req.params.id, days);
    clearDestinationCache(req.params.id);
    res.json(days);
  }));

  app.post("/api/admin/destinations", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const validated = fullDestinationSchema.parse(req.body);
    const isBloqueo = validated.isBloqueo ?? false;
    if (isBloqueo) {
      if (validated.basePrice == null || validated.basePrice === "") {
        throw new ValidationError("Un bloqueo requiere precio fijo (porción terrestre / USD).");
      }
      if (!validated.bloqueoSalidaFecha) {
        throw new ValidationError("Un bloqueo requiere fecha de salida.");
      }
      if (validated.bloqueoCuposDisponibles == null) {
        throw new ValidationError("Un bloqueo requiere cupos disponibles (0 = agotado).");
      }
      if (!validated.internalFlights?.length) {
        throw new ValidationError("Un bloqueo requiere al menos un vuelo cargado (pestaña con vuelos internos/conexión).");
      }
    }
    assertInternalFlightAfterDay(validated);
    const destData = {
      name: validated.name,
      country: validated.country,
      duration: validated.duration,
      nights: validated.nights,
      description: validated.description ?? null,
      imageUrl: validated.imageUrl ?? null,
      basePrice: validated.basePrice != null ? String(validated.basePrice) : null,
      category: validated.category,
      isPromotion: isBloqueo || (validated.isPromotion ?? false),
      isBloqueo,
      bloqueoSalidaFecha: isBloqueo ? validated.bloqueoSalidaFecha ?? null : null,
      bloqueoCuposDisponibles: isBloqueo ? validated.bloqueoCuposDisponibles ?? null : null,
      displayOrder: validated.displayOrder ?? 999,
      isActive: validated.isActive ?? true,
      requiresTuesday: validated.requiresTuesday ?? false,
      ...(validated.requiresExtraDay !== undefined ? { requiresExtraDay: validated.requiresExtraDay } : {}),
      allowedDays: validated.allowedDays ?? null,
      priceTiers: resolvePriceTiersForSave(validated.priceTiers, isBloqueo),
      upgrades: validated.upgrades ?? null,
      hasInternalOrConnectionFlight: validated.hasInternalOrConnectionFlight ?? false,
      internalFlightAfterDay: planNeedsInternalFlightAfterDay(validated)
        ? validated.internalFlightAfterDay ?? null
        : null,
      internalFlights: validated.internalFlights ?? null,
      medicalAssistanceInfo: validated.medicalAssistanceInfo ?? null,
      medicalAssistanceImageUrl: validated.medicalAssistanceImageUrl ?? null,
      firstPageComments: validated.firstPageComments ?? null,
      cardTooltip: validated.cardTooltip ?? null,
      itineraryMapImageUrl: validated.itineraryMapImageUrl ?? null,
      flightTerms: validated.flightTerms ?? null,
      termsConditions: validated.termsConditions ?? null,
      recommendations: validated.recommendations ?? null,
      cosmosAssistantNotes: sanitizeCosmosAssistantNotes(validated.cosmosAssistantNotes),
      hotelGalleryImageUrls: validated.hotelGalleryImageUrls?.length
        ? validated.hotelGalleryImageUrls
        : null,
      adicionalesGalleryImageUrls: validated.adicionalesGalleryImageUrls?.length
        ? validated.adicionalesGalleryImageUrls
        : null,
      descriptiveAudioUrl:
        typeof validated.descriptiveAudioUrl === "string" && validated.descriptiveAudioUrl.trim() !== ""
          ? validated.descriptiveAudioUrl.trim()
          : null,
      createdByUserId: user.role === ROLES.PROVIDER ? user.id : null,
      agencyDisplayName: user.role === ROLES.PROVIDER ? resolveAgencyDisplayName(user) : null,
      planTaxes: validated.planTaxes?.length ? validated.planTaxes : null,
    };
    try {
      const destination = await storage.createDestination(destData);
      const destId = destination.id;

      // Filtrar imágenes con URL válida (evitar errores de BD por URLs vacías)
      const validImages = validated.images?.filter((img) => img?.imageUrl && String(img.imageUrl).trim().length > 0) ?? [];

      // Asegurar que el bucket del plan existe (crítico para planes nuevos: las imágenes se subieron antes de guardar)
      if (validImages.length > 0 && useSupabaseStorage()) {
        await ensureBucketExists(getPlanBucketName(validated.name));
      }
      const validHotelGallery =
        validated.hotelGalleryImageUrls?.filter((u) => u && String(u).trim().length > 0) ?? [];
      if (validHotelGallery.length > 0 && useSupabaseStorage()) {
        await ensureBucketExists(getPlanHotelsBucketName(validated.name));
      }
      const validAdicionalesGallery =
        validated.adicionalesGalleryImageUrls?.filter((u) => u && String(u).trim().length > 0) ?? [];
      if (validAdicionalesGallery.length > 0 && useSupabaseStorage()) {
        await ensureBucketExists(getPlanAdicionalesBucketName(validated.name));
      }

      // Ejecutar todas las operaciones de reemplazo en paralelo para mayor velocidad
      await Promise.all([
        validated.itinerary?.length ? storage.replaceItineraryDays(destId, validated.itinerary) : Promise.resolve(),
        validated.hotels?.length ? storage.replaceHotels(destId, validated.hotels) : Promise.resolve(),
        validated.inclusions?.length ? storage.replaceInclusions(destId, validated.inclusions) : Promise.resolve(),
        validated.exclusions?.length ? storage.replaceExclusions(destId, validated.exclusions) : Promise.resolve(),
        validImages.length > 0 ? storage.replaceDestinationImages(destId, validImages) : Promise.resolve(),
        !isBloqueo && validated.availability
          ? storage.replaceDestinationAvailability(destId, normalizeAvailabilityDays(validated.availability))
          : Promise.resolve(),
      ]);

      clearDestinationCache(destId);
      logger.info("Destination created", { destinationId: destId, name: destination.name });

      // Obtener datos completos en paralelo
      const [full, itinerary, hotels, inclusions, exclusions, images, availability] = await Promise.all([
        storage.getDestination(destId),
        storage.getItineraryDays(destId),
        storage.getHotels(destId),
        storage.getInclusions(destId),
        storage.getExclusions(destId),
        storage.getDestinationImages(destId),
        storage.getDestinationAvailability(destId),
      ]);

      if (!full) throw new NotFoundError("Destination");
      res.status(201).json({
        ...full,
        itinerary,
        hotels,
        inclusions,
        exclusions,
        images,
        availability: toPublicAvailability(availability),
      });
    } catch (error: any) {
      logger.error("Error creating destination", { error: error?.message, stack: error?.stack });
      if (error.code === "23505") {
        throw new ValidationError("Ya existe un destino con este nombre y país");
      }
      throw error;
    }
  }));

  app.put("/api/admin/destinations/:id", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const id = req.params.id;
    const existing = await storage.getDestination(id);
    if (!existing) throw new NotFoundError("Destination");
    assertCanEditPlan(user, existing);

    const validated = fullDestinationSchema.parse(req.body);
    const isBloqueo = validated.isBloqueo ?? false;
    if (isBloqueo) {
      if (validated.basePrice == null || validated.basePrice === "") {
        throw new ValidationError("Un bloqueo requiere precio fijo (porción terrestre / USD).");
      }
      if (!validated.bloqueoSalidaFecha) {
        throw new ValidationError("Un bloqueo requiere fecha de salida.");
      }
      if (validated.bloqueoCuposDisponibles == null) {
        throw new ValidationError("Un bloqueo requiere cupos disponibles (0 = agotado).");
      }
      if (!validated.internalFlights?.length) {
        throw new ValidationError("Un bloqueo requiere al menos un vuelo cargado (pestaña con vuelos internos/conexión).");
      }
    }
    if (
      existing.bloqueoSalidaFecha &&
      validated.bloqueoSalidaFecha &&
      validated.bloqueoSalidaFecha !== existing.bloqueoSalidaFecha
    ) {
      throw new ValidationError("La fecha de salida del bloqueo no se puede modificar una vez definida.");
    }
    assertInternalFlightAfterDay(validated);
    const validImages = validated.images?.filter((img) => img?.imageUrl && String(img.imageUrl).trim().length > 0) ?? [];

    // Asegurar que el bucket del plan existe antes de guardar imágenes
    if (validImages.length > 0 && useSupabaseStorage()) {
      await ensureBucketExists(getPlanBucketName(validated.name));
    }
    const validHotelGalleryPut =
      validated.hotelGalleryImageUrls?.filter((u) => u && String(u).trim().length > 0) ?? [];
    if (validHotelGalleryPut.length > 0 && useSupabaseStorage()) {
      await ensureBucketExists(getPlanHotelsBucketName(validated.name));
    }
    const validAdicionalesGalleryPut =
      validated.adicionalesGalleryImageUrls?.filter((u) => u && String(u).trim().length > 0) ?? [];
    if (validAdicionalesGalleryPut.length > 0 && useSupabaseStorage()) {
      await ensureBucketExists(getPlanAdicionalesBucketName(validated.name));
    }

    // Obtener URLs antiguas para eliminar del bucket las que ya no se usan
    const [oldImages, oldInternalFlights] = await Promise.all([
      storage.getDestinationImages(id),
      Promise.resolve((existing as { internalFlights?: Array<{ imageUrl?: string }> }).internalFlights ?? []),
    ]);
    const oldHotelGallery = (existing as { hotelGalleryImageUrls?: string[] | null }).hotelGalleryImageUrls ?? [];
    const oldAdicionalesGallery = (existing as { adicionalesGalleryImageUrls?: string[] | null })
      .adicionalesGalleryImageUrls ?? [];
    const oldImageUrls = new Set((oldImages ?? []).map((img) => img.imageUrl));
    const newImageUrls = new Set(validImages.map((img) => img.imageUrl));
    const oldInternalUrls = new Set(
      (Array.isArray(oldInternalFlights) ? oldInternalFlights : []).flatMap((f) => (f?.imageUrl ? [f.imageUrl] : []))
    );
    const newInternalUrls = new Set(
      (validated.internalFlights ?? []).flatMap((f: { imageUrl?: string }) => (f?.imageUrl ? [f.imageUrl] : []))
    );
    const oldHotelUrls = new Set((Array.isArray(oldHotelGallery) ? oldHotelGallery : []).filter(Boolean) as string[]);
    const newHotelUrls = new Set(validHotelGalleryPut);
    const oldAdicionalesUrls = new Set(
      (Array.isArray(oldAdicionalesGallery) ? oldAdicionalesGallery : []).filter(Boolean) as string[]
    );
    const newAdicionalesUrls = new Set(validAdicionalesGalleryPut);
    const removedUrls = [
      ...Array.from(oldImageUrls),
      ...Array.from(oldInternalUrls),
      ...Array.from(oldHotelUrls),
      ...Array.from(oldAdicionalesUrls),
    ].filter(
      (url) =>
        !newImageUrls.has(url) &&
        !newInternalUrls.has(url) &&
        !newHotelUrls.has(url) &&
        !newAdicionalesUrls.has(url)
    );

    // Eliminar del bucket Supabase las imágenes que ya no están en el plan (solo buckets plan-*)
    const toDeleteByBucket = new Map<string, string[]>();
    for (const url of removedUrls) {
      if (!url || typeof url !== "string" || !url.startsWith("https://")) continue;
      const parsed = parseSupabaseStorageUrl(url);
      if (parsed && parsed.bucket.startsWith("plan-")) {
        const list = toDeleteByBucket.get(parsed.bucket) ?? [];
        list.push(parsed.path);
        toDeleteByBucket.set(parsed.bucket, list);
      }
    }
    for (const [bucket, paths] of Array.from(toDeleteByBucket.entries())) {
      const ok = await removeFromBucket(bucket, paths);
      if (ok) logger.info("Removed orphan images from bucket", { bucket, count: paths.length });
    }

    const oldDescriptiveAudio = (existing as { descriptiveAudioUrl?: string | null }).descriptiveAudioUrl?.trim() || null;
    const newDescriptiveAudio =
      typeof validated.descriptiveAudioUrl === "string" && validated.descriptiveAudioUrl.trim() !== ""
        ? validated.descriptiveAudioUrl.trim()
        : null;
    if (
      oldDescriptiveAudio &&
      oldDescriptiveAudio !== newDescriptiveAudio &&
      oldDescriptiveAudio.startsWith("https://")
    ) {
      const parsedAudio = parseSupabaseStorageUrl(oldDescriptiveAudio);
      if (parsedAudio?.bucket.startsWith("plan-")) {
        const okAudio = await removeFromBucket(parsedAudio.bucket, [parsedAudio.path]);
        if (okAudio) {
          logger.info("Removed previous plan descriptive audio from storage", {
            bucket: parsedAudio.bucket,
            path: parsedAudio.path,
          });
        }
      }
    }

    const destData = {
      name: validated.name,
      country: validated.country,
      duration: validated.duration,
      nights: validated.nights,
      description: validated.description ?? null,
      imageUrl: validated.imageUrl ?? null,
      basePrice: validated.basePrice != null ? String(validated.basePrice) : null,
      category: validated.category,
      isPromotion: isBloqueo || (validated.isPromotion ?? false),
      isBloqueo,
      bloqueoSalidaFecha: isBloqueo ? validated.bloqueoSalidaFecha ?? null : null,
      bloqueoCuposDisponibles: isBloqueo ? validated.bloqueoCuposDisponibles ?? null : null,
      displayOrder: validated.displayOrder ?? 999,
      isActive: validated.isActive ?? true,
      requiresTuesday: validated.requiresTuesday ?? false,
      ...(validated.requiresExtraDay !== undefined ? { requiresExtraDay: validated.requiresExtraDay } : {}),
      allowedDays: validated.allowedDays ?? null,
      priceTiers: resolvePriceTiersForSave(validated.priceTiers, isBloqueo),
      upgrades: validated.upgrades ?? null,
      hasInternalOrConnectionFlight: validated.hasInternalOrConnectionFlight ?? false,
      internalFlightAfterDay: planNeedsInternalFlightAfterDay(validated)
        ? validated.internalFlightAfterDay ?? null
        : null,
      internalFlights: validated.internalFlights ?? null,
      medicalAssistanceInfo: validated.medicalAssistanceInfo ?? null,
      medicalAssistanceImageUrl: validated.medicalAssistanceImageUrl ?? null,
      firstPageComments: validated.firstPageComments ?? null,
      cardTooltip: validated.cardTooltip ?? null,
      itineraryMapImageUrl: validated.itineraryMapImageUrl ?? null,
      flightTerms: validated.flightTerms ?? null,
      termsConditions: validated.termsConditions ?? null,
      recommendations: validated.recommendations ?? null,
      cosmosAssistantNotes: sanitizeCosmosAssistantNotes(validated.cosmosAssistantNotes),
      hotelGalleryImageUrls: validHotelGalleryPut.length ? validHotelGalleryPut : null,
      adicionalesGalleryImageUrls: validAdicionalesGalleryPut.length ? validAdicionalesGalleryPut : null,
      descriptiveAudioUrl: newDescriptiveAudio,
      planTaxes: validated.planTaxes?.length ? validated.planTaxes : null,
      ...(user.role === ROLES.PROVIDER
        ? {
            createdByUserId: existing.createdByUserId,
            agencyDisplayName: existing.agencyDisplayName,
          }
        : {}),
    };
    await storage.updateDestination(id, destData);

    // Ejecutar reemplazos en paralelo
    await Promise.all([
      storage.replaceItineraryDays(id, validated.itinerary ?? []),
      storage.replaceHotels(id, validated.hotels ?? []),
      storage.replaceInclusions(id, validated.inclusions ?? []),
      storage.replaceExclusions(id, validated.exclusions ?? []),
      storage.replaceDestinationImages(id, validImages),
      !isBloqueo && validated.availability
        ? storage.replaceDestinationAvailability(id, normalizeAvailabilityDays(validated.availability))
        : Promise.resolve(),
    ]);

    clearDestinationCache(id);
    logger.info("Destination updated", { destinationId: id });

    const [full, itinerary, hotels, inclusions, exclusions, images, availability] = await Promise.all([
      storage.getDestination(id),
      storage.getItineraryDays(id),
      storage.getHotels(id),
      storage.getInclusions(id),
      storage.getExclusions(id),
      storage.getDestinationImages(id),
      storage.getDestinationAvailability(id),
    ]);

    if (!full) throw new NotFoundError("Destination");
    res.json({
      ...full,
      itinerary,
      hotels,
      inclusions,
      exclusions,
      images,
      availability: toPublicAvailability(availability),
    });
  }));

  const reorderDestinationsSchema = z.object({
    items: z.array(z.object({ id: z.string().uuid(), displayOrder: z.number() })).min(1),
  });
  app.patch("/api/admin/destinations/reorder", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const validated = reorderDestinationsSchema.parse(req.body);
    for (const item of validated.items) {
      const dest = await storage.getDestination(item.id);
      if (!dest) throw new NotFoundError("Destination");
      if (!canEditPlan(user, dest)) {
        throw new ForbiddenError("No puedes reordenar planes que no te pertenecen");
      }
      await storage.updateDestination(item.id, { displayOrder: item.displayOrder });
      clearDestinationCache(item.id);
    }
    logger.info("Destinations reordered", { count: validated.items.length });
    const dests =
      user.role === ROLES.PROVIDER
        ? await storage.getDestinations({ createdByUserId: user.id })
        : await storage.getDestinations();
    res.json(dests);
  }));

  const patchDestinationSchema = z.object({ isActive: z.boolean() });
  app.patch("/api/admin/destinations/:id", requirePlanManagers, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const id = req.params.id;
    const existing = await storage.getDestination(id);
    if (!existing) throw new NotFoundError("Destination");
    assertCanEditPlan(user, existing);
    const validated = patchDestinationSchema.parse(req.body);
    await storage.updateDestination(id, { isActive: validated.isActive });
    clearDestinationCache(id);
    logger.info("Destination isActive updated", { destinationId: id, isActive: validated.isActive });
    const updated = await storage.getDestination(id);
    res.json(updated);
  }));

  app.delete("/api/admin/destinations/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const user = req.user as User;
    assertCanDeletePlan(user);
    const id = req.params.id;
    const existing = await storage.getDestination(id);
    if (!existing) throw new NotFoundError("Destination");

    // 1. Eliminar bucket e imágenes del plan en Supabase (antes de borrar de BD)
    const bucketResult = await deletePlanBucket(existing.name);
    if (!bucketResult.deleted && bucketResult.error && !bucketResult.error.includes("no configurado")) {
      logger.warn("Bucket del plan no se pudo eliminar, continuando con BD", {
        destinationId: id,
        name: existing.name,
        error: bucketResult.error,
      });
      // No fallamos: si Supabase falla, igual eliminamos de BD para no dejar datos huérfanos
    }

    // 2. Eliminar destino y datos relacionados de la BD (cascade limpia itinerary, hotels, inclusions, exclusions, destination_images)
    await storage.deleteDestination(id);
    clearDestinationCache(id);
    logger.info("Destination deleted", { destinationId: id, name: existing.name });
    res.json({ message: "Plan eliminado correctamente" });
  }));

  app.post("/api/admin/cleanup-orphan-buckets", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const dests = await storage.getDestinations();
    const destinationNames = dests.map((d) => d.name);
    const result = await deleteOrphanPlanBuckets(destinationNames);
    logger.info("Orphan buckets cleanup", { deleted: result.deleted.length, errors: result.errors.length });
    res.json({ deleted: result.deleted, errors: result.errors });
  }));

  app.post("/api/admin/cleanup-expired-price-tiers", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    const result = await expirePriceTiers();
    logger.info("Manual expired price tiers cleanup", {
      plansUpdated: result.plansUpdated,
      tiersRemoved: result.tiersRemoved,
    });
    res.json(result);
  }));

  app.get("/api/admin/quotes", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const quotes = await storage.listAllQuotes();
    res.json(quotes);
  }));

  app.get("/api/admin/quotes/recent", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const limit = parseInt(req.query.limit as string) || 10;
    const quotes = await storage.getRecentQuotes(limit);
    res.json(quotes);
  }));

  app.get("/api/admin/analytics/top-destinations", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const limit = parseInt(req.query.limit as string) || 8;
    const top = await storage.getTopDestinations(limit);
    res.json(top);
  }));

  app.get("/api/admin/analytics/top-destinations-by-amount", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const limit = parseInt(req.query.limit as string) || 8;
    const top = await storage.getTopDestinationsByAmount(limit);
    res.json(top);
  }));

  app.get("/api/admin/quotes/stats", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const stats = await storage.getQuoteStats();
    res.json(stats);
  }));

  app.get("/api/cosmos/status", requireRoles([...QUOTE_USER_ROLES]), async (req, res) => {
    const user = req.user as User;
    const hasCosmos = canAccessCosmos(user);
    const hasVoice = canAccessCosmosVoice(user);
    const openai = isOpenAIConfigured();
    const livekit = isLiveKitConfigured();
    let voiceDisabledReason: "openai" | "livekit" | "module" | null = null;
    if (!openai) voiceDisabledReason = "openai";
    else if (!hasVoice) voiceDisabledReason = "module";
    else if (!livekit) voiceDisabledReason = "livekit";
    const voiceWorker = livekit
      ? await probeCosmosAgentHealth()
      : { ok: false, detail: "livekit off", port: 0 };
    res.json({
      available: hasCosmos && openai,
      voiceAvailable: hasCosmos && hasVoice && openai && livekit,
      voiceDisabledReason,
      voiceWorker,
      name: "Cosmos",
    });
  });

  app.post(
    "/api/cosmos/chat",
    requireRoles([...QUOTE_USER_ROLES]),
    requireModule(USER_MODULES.COSMOS),
    cosmosChatLimiter,
    asyncHandler(handleCosmosChat)
  );

  app.post(
    "/api/cosmos/voice/token",
    requireRoles([...QUOTE_USER_ROLES]),
    requireModule(USER_MODULES.COSMOS),
    requireCosmosVoice,
    cosmosVoiceLimiter,
    asyncHandler(handleCosmosVoiceToken)
  );

  app.get(
    "/api/admin/cosmos-sessions/stats",
    requireRole("super_admin"),
    asyncHandler(handleCosmosSessionStats)
  );
  app.get(
    "/api/admin/cosmos-sessions",
    requireRole("super_admin"),
    asyncHandler(handleListCosmosSessions)
  );
  app.get(
    "/api/admin/cosmos-sessions/:id",
    requireRole("super_admin"),
    asyncHandler(handleGetCosmosSessionMessages)
  );

  app.get("/api/settings/global-trm", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const [baseTrm, usdPer1000LifeMiles, usdPer1000Smiles, brlPerUsd] = await Promise.all([
      storage.getGlobalTrmBase(),
      storage.getGlobalUsdPer1000LifeMiles(),
      storage.getGlobalUsdPer1000Smiles(),
      storage.getGlobalBrlPerUsd(),
    ]);
    res.json({
      baseTrm,
      effectiveTrm: effectiveTrmFromBase(baseTrm),
      surchargeCop: TRM_EFFECTIVE_SURCHARGE_COP,
      usdPer1000LifeMiles,
      usdPer1000Smiles,
      brlPerUsd,
    });
  }));

  app.get("/api/admin/cosmos-config", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    const config = await getCosmosAssistantConfig();
    res.json(config);
  }));

  app.put("/api/admin/cosmos-config", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const body = cosmosAssistantConfigSchema.parse(req.body);
    const contexts = await listCosmosStrategicContexts();
    const saved = await setCosmosAssistantConfig(
      contexts.length > 0 ? { ...body, strategicContext: "" } : body
    );
    res.json(saved);
  }));

  app.get("/api/admin/cosmos-contexts", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    res.json(await listCosmosStrategicContexts());
  }));

  app.post("/api/admin/cosmos-contexts", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const body = cosmosStrategicContextWriteSchema.parse(req.body);
    const created = await createCosmosStrategicContext(body);
    res.status(201).json(created);
  }));

  app.get("/api/admin/cosmos-contexts/:id/revisions", requireRole("super_admin"), asyncHandler(async (req, res) => {
    res.json(await listCosmosContextHistory(req.params.id));
  }));

  app.put("/api/admin/cosmos-contexts/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const body = cosmosStrategicContextWriteSchema.parse(req.body);
    const updated = await updateCosmosStrategicContext(req.params.id, body);
    res.json(updated);
  }));

  app.delete("/api/admin/cosmos-contexts/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    await deleteCosmosStrategicContext(req.params.id);
    res.json({ ok: true });
  }));

  app.get("/api/admin/cosmos-config-revisions", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    res.json(await listCosmosConfigHistory());
  }));

  app.get("/api/admin/cosmos-context-trash", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    res.json(await listCosmosContextTrash());
  }));

  app.post("/api/admin/cosmos-revisions/:id/restore", requireRole("super_admin"), asyncHandler(async (req, res) => {
    res.json(await restoreCosmosRevision(req.params.id));
  }));

  app.get("/api/admin/cosmos-rules", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    res.json(await listCosmosAssistantRules());
  }));

  app.get("/api/admin/cosmos-rules-trash", requireRole("super_admin"), asyncHandler(async (_req, res) => {
    res.json(await listDeletedCosmosAssistantRules());
  }));

  app.post("/api/admin/cosmos-rules", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const created = await createCosmosAssistantRule(cosmosAssistantRuleWriteSchema.parse(req.body));
    res.status(201).json(created);
  }));

  app.put("/api/admin/cosmos-rules/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const updated = await updateCosmosAssistantRule(req.params.id, cosmosAssistantRuleWriteSchema.parse(req.body));
    res.json(updated);
  }));

  app.delete("/api/admin/cosmos-rules/:id", requireRole("super_admin"), asyncHandler(async (req, res) => {
    await deleteCosmosAssistantRule(req.params.id);
    res.json({ ok: true });
  }));

  app.put("/api/admin/settings/global-trm", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const bodySchema = z.object({
      baseTrm: z.union([z.number(), z.string()]).nullable().optional(),
      usdPer1000LifeMiles: z.union([z.number(), z.string()]).optional(),
      usdPer1000Smiles: z.union([z.number(), z.string()]).optional(),
      brlPerUsd: z.union([z.number(), z.string()]).optional(),
    });
    const { baseTrm: rawBaseTrm, usdPer1000LifeMiles: rawLifeMiles, usdPer1000Smiles: rawSmiles, brlPerUsd: rawBrlPerUsd } =
      bodySchema.parse(req.body);

    if (rawBaseTrm !== undefined) {
      if (rawBaseTrm === null || rawBaseTrm === "") {
        await storage.setGlobalTrmBase(null);
      } else {
        const n = typeof rawBaseTrm === "string" ? parseFloat(rawBaseTrm) : rawBaseTrm;
        if (!Number.isFinite(n) || n <= 0) {
          return res.status(400).json({ message: "La TRM base debe ser un número mayor que cero." });
        }
        await storage.setGlobalTrmBase(n);
      }
    }

    if (rawLifeMiles !== undefined) {
      const n = typeof rawLifeMiles === "string" ? parseFloat(rawLifeMiles) : rawLifeMiles;
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ message: "La tasa LifeMiles debe ser un número mayor que cero." });
      }
      await storage.setGlobalUsdPer1000LifeMiles(n);
    }

    if (rawSmiles !== undefined) {
      const n = typeof rawSmiles === "string" ? parseFloat(rawSmiles) : rawSmiles;
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ message: "La tasa Smiles debe ser un número mayor que cero." });
      }
      await storage.setGlobalUsdPer1000Smiles(n);
    }

    if (rawBrlPerUsd !== undefined) {
      const n = typeof rawBrlPerUsd === "string" ? parseFloat(rawBrlPerUsd) : rawBrlPerUsd;
      if (!Number.isFinite(n) || n <= 0) {
        return res.status(400).json({ message: "La tasa BRL/USD debe ser un número mayor que cero." });
      }
      await storage.setGlobalBrlPerUsd(n);
    }

    const [baseTrm, usdPer1000LifeMiles, usdPer1000Smiles, brlPerUsd] = await Promise.all([
      storage.getGlobalTrmBase(),
      storage.getGlobalUsdPer1000LifeMiles(),
      storage.getGlobalUsdPer1000Smiles(),
      storage.getGlobalBrlPerUsd(),
    ]);
    res.json({
      baseTrm,
      effectiveTrm: effectiveTrmFromBase(baseTrm),
      surchargeCop: TRM_EFFECTIVE_SURCHARGE_COP,
      usdPer1000LifeMiles,
      usdPer1000Smiles,
      brlPerUsd,
    });
  }));

  app.post("/api/quotes", requireRoles([...QUOTE_USER_ROLES]), userRateLimiter, asyncHandler(async (req, res) => {
    const user = req.user as User;

    // Validate input with Zod
    const validatedData = createQuoteSchema.parse(req.body);

    const quote = await quoteService.createQuote(validatedData, user);

    logger.info("Quote created", { quoteId: quote.id, userId: user.id });
    res.json(quote);
  }));

  app.put("/api/quotes/:id", requireRoles([...QUOTE_USER_ROLES]), userRateLimiter, asyncHandler(async (req, res) => {
    const user = req.user as User;

    // Validate input with Zod
    const validatedData = createQuoteSchema.parse(req.body);

    const quote = await quoteService.updateQuote(req.params.id, validatedData, user);

    logger.info("Quote updated", { quoteId: quote.id, userId: user.id });
    res.json(quote);
  }));

  app.get("/api/quotes", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const quotes = await storage.listQuotesByUser(user.id);
    res.json(quotes);
  }));

  app.get("/api/quotes/:id", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const quote = await storage.getQuote(req.params.id, user.id);

    if (!quote) {
      throw new NotFoundError("Quote");
    }

    res.json({
      ...quote,
      destinations: stripInternalFieldsFromQuoteDestinations(quote.destinations),
    });
  }));

  app.get("/api/quotes/:id/pdf", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const quote = await storage.getQuote(req.params.id, user.id);

    if (!quote) {
      throw new NotFoundError("Quote");
    }

    const destinationsWithDetails = await Promise.all(
      quote.destinations.map(async (qd) => {
        const itinerary = await storage.getItineraryDays(qd.destinationId);
        const hotels = await storage.getHotels(qd.destinationId);
        const inclusions = await storage.getInclusions(qd.destinationId);
        const exclusions = await storage.getExclusions(qd.destinationId);
        const images = await storage.getDestinationImages(qd.destinationId);

        return {
          id: qd.destination.id,
          name: qd.destination.name,
          country: qd.destination.country,
          duration: qd.destination.duration,
          nights: qd.destination.nights,
          basePrice: qd.price ? qd.price.toString() : qd.destination.basePrice || "0",
          startDate: qd.startDate.toISOString(),
          passengers: qd.passengers,
          destination: stripInternalDestinationFields(qd.destination),
          itinerary,
          hotels,
          inclusions,
          exclusions,
          images,
        };
      })
    );

    const startDate = destinationsWithDetails[0]?.startDate || new Date().toISOString();

    const legacyExtraDay = destinationsWithDetails.some(
      (d) => (d.destination as { requiresExtraDay?: boolean })?.requiresExtraDay === true,
    );
    const addTransatlanticDay = resolveTransatlanticExtraDay(quote.transatlanticExtraDay, legacyExtraDay);
    let totalDuration = destinationsWithDetails.reduce((sum, d) => sum + (d.duration || 0), 0);
    if (addTransatlanticDay) totalDuration += 1;
    const start = new Date(startDate);
    const end = new Date(start);
    end.setDate(end.getDate() + totalDuration - 1);
    const endDate = end.toISOString();

    const landPortionTotal = destinationsWithDetails.reduce((sum, d) => sum + parseFloat(d.basePrice), 0);
    const flightsAndExtras = quote.flightsAndExtras ? parseFloat(quote.flightsAndExtras.toString()) : 0;

    // Calculate grandTotalCOP if TRM exists in the saved quote
    const trmValue = quote.trm ? parseFloat(quote.trm.toString()) : 0;
    const grandTotalValue = Number(quote.totalPrice);
    const calculatedGrandTotalCOP = trmValue > 0 ? grandTotalValue * trmValue : null;

    const pdfDoc = await generatePublicQuotePDF({
      destinations: destinationsWithDetails,
      startDate,
      endDate,
      flightsAndExtras,
      landPortionTotal,
      grandTotal: grandTotalValue,
      originCity: quote.originCity || "",
      outboundFlightImages: quote.outboundFlightImages || undefined,
      returnFlightImages: quote.returnFlightImages || undefined,
      includeFlights: quote.includeFlights ?? false,
      outboundCabinBaggage: quote.outboundCabinBaggage ?? false,
      outboundHoldBaggage: quote.outboundHoldBaggage ?? false,
      returnCabinBaggage: quote.returnCabinBaggage ?? false,
      returnHoldBaggage: quote.returnHoldBaggage ?? false,
      domesticFlightImages: quote.domesticFlightImages || undefined,
      domesticCabinBaggage: quote.domesticCabinBaggage ?? false,
      domesticHoldBaggage: quote.domesticHoldBaggage ?? false,
      domesticFlightImagesByDestination: quote.domesticFlightImagesByDestination || undefined,
      connectionFlightImages: quote.connectionFlightImages || undefined,
      connectionFlightSegments: (quote.connectionFlightSegments as Array<{ images: string[] }> | null) || undefined,
      connectionCabinBaggage: quote.connectionCabinBaggage ?? false,
      connectionHoldBaggage: quote.connectionHoldBaggage ?? false,
      turkeyUpgrade: quote.turkeyUpgrade || null,
      italiaUpgrade: quote.italiaUpgrade || null,
      granTourUpgrade: quote.granTourUpgrade || null,
      selectedUpgrades: (() => {
        const map: Record<string, string | string[]> = {
          ...((quote.selectedUpgrades as Record<string, string | string[]> | null) || {}),
        };
        for (const d of destinationsWithDetails) {
          if (!map[d.id] && d.name) {
            const n = d.name.toLowerCase();
            if ((n.includes("turquía esencial") || n.includes("turquia esencial")) && quote.turkeyUpgrade) map[d.id] = quote.turkeyUpgrade;
            else if ((n.includes("italia turística") || n.includes("italia turistica")) && quote.italiaUpgrade) map[d.id] = quote.italiaUpgrade;
            else if (d.name === "Gran Tour de Europa" && quote.granTourUpgrade) map[d.id] = quote.granTourUpgrade;
          }
        }
        return Object.keys(map).length > 0 ? map : null;
      })(),
      trm: trmValue > 0 ? trmValue : null,
      grandTotalCOP: calculatedGrandTotalCOP,
      minPayment: quote.minPayment ? Number(quote.minPayment) : undefined,
      minPaymentCOP: quote.minPaymentCOP ? Number(quote.minPaymentCOP) : undefined,
      finalPrice: quote.finalPrice ? Number(quote.finalPrice) : undefined,
      finalPriceCOP: quote.finalPriceCOP ? Number(quote.finalPriceCOP) : undefined,
      finalPriceCurrency: (quote.finalPriceCurrency as "USD" | "COP") || "USD",
      transatlanticExtraDay: quote.transatlanticExtraDay,
    });

    res.setHeader('Content-Type', 'application/pdf');
    const filename = quote.customFilename
      ? (quote.customFilename.endsWith('.pdf') ? quote.customFilename : `${quote.customFilename}.pdf`)
      : `cotizacion-${quote.id}.pdf`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    pdfDoc.pipe(res);
    pdfDoc.end();
  }));

  app.delete("/api/quotes/:id", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const quote = await storage.getQuote(req.params.id, user.id);

    if (!quote) {
      throw new NotFoundError("Quote");
    }

    await storage.deleteQuote(req.params.id, user.id);
    logger.info("Quote deleted", { quoteId: req.params.id, userId: user.id });
    res.json({ message: "Quote deleted successfully" });
  }));

  // Analytics routes
  app.get("/api/admin/analytics/summary", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const metrics = await storage.getDashboardMetrics();
    res.json(metrics);
  }));

  app.get("/api/admin/analytics/quotes-over-time", requireRole("super_admin"), asyncHandler(async (req, res) => {
    const days = parseInt(req.query.days as string) || 30;
    const stats = await storage.getQuotesByDateRange(days);
    res.json(stats);
  }));

  app.get("/api/admin/quotes/client/:clientId", requireRoles([...QUOTE_USER_ROLES]), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const { clientId } = req.params;
    if (user.role !== ROLES.SUPER_ADMIN) {
      const client = await storage.findClientById(clientId);
      if (!client || client.userId !== user.id) {
        throw new ForbiddenError("No autorizado para ver este cliente");
      }
    }
    const quotes = await storage.getQuotesByClient(
      clientId,
      user.role === ROLES.SUPER_ADMIN ? undefined : user.id,
    );
    res.json(quotes);
  }));

  app.post("/api/quotes/track", requireAuth, asyncHandler(async (req, res) => {
    const user = req.user as User;
    const data = req.body;

    const log = await storage.createQuoteLog({
      userId: user.id,
      clientId: data.clientId,
      totalPrice: data.totalPrice?.toString(),
      destinationId: data.destinationId,
      passengers: data.passengers,
      startDate: data.startDate ? new Date(data.startDate) : null,
      isSaved: data.isSaved || false,
      metadata: data.metadata || {},
    });

    res.status(201).json(log);
  }));

  // Herramientas: contador de días (itinerario 25 días por usuario)
  app.get("/api/tools/itinerary", requireAuth, requireModule(USER_MODULES.DAY_COUNTER), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const itinerary = await storage.getToolItinerary(user.id);

    if (!itinerary) {
      return res.json({ startDate: "", days: {} });
    }

    res.json(itinerary);
  }));

  app.post("/api/tools/itinerary", requireAuth, requireModule(USER_MODULES.DAY_COUNTER), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const validated = toolItinerarySchema.parse(req.body);
    const saved = await storage.saveToolItinerary(user.id, validated);
    res.json(saved);
  }));

  app.delete("/api/tools/itinerary", requireAuth, requireModule(USER_MODULES.DAY_COUNTER), asyncHandler(async (req, res) => {
    const user = req.user as User;
    const deleted = await storage.deleteToolItinerary(user.id);

    if (!deleted) {
      throw new NotFoundError("No hay itinerario para eliminar");
    }

    res.json({ success: true, message: "Itinerario eliminado" });
  }));

  registerTutorialRoutes(app);

  warmHotCaches(
    () => storage.getDestinationsWithPreviews({ isActive: true }),
    async () => attachAvailability(toPublicQuoteCatalogList(await storage.getDestinations({ isActive: true }))),
  );

  const httpServer = createServer(app);
  return httpServer;
}
