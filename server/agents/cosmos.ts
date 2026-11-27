import "dotenv/config";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  type JobContext,
  type JobProcess,
  ServerOptions,
  cli,
  defineAgent,
  llm,
  voice,
} from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import * as silero from "@livekit/agents-plugin-silero";
import {
  COSMOS_LIVEKIT_AGENT_NAME,
  COSMOS_RPC,
  parseCosmosCaseBrief,
  parseCosmosVoiceJobMetadata,
  type CosmosClientAction,
} from "@shared/cosmosAgent";
import { rememberOpenedPlan } from "@shared/cosmosPlanSheet";
import { ChatMessage } from "@livekit/agents";
import {
  COSMOS_STT_LANGUAGE,
  COSMOS_TTS_INSTRUCTIONS,
  COSMOS_TTS_MODEL,
  COSMOS_TTS_SPEED,
  COSMOS_VOICE_INTERRUPTION_MIN_MS,
} from "@shared/cosmosAssistantConfig";
import { getCosmosAssistantConfig } from "../services/cosmosAssistantConfigService";
import { cosmosTeamRulesText } from "../services/cosmosAssistantRulesService";
import { buildCosmosSystemPrompt } from "../services/cosmosBrain";
import { buildCosmosSystemContext } from "../services/cosmosKnowledge";
import {
  appendCosmosSessionMessage,
  endCosmosSession,
  getCosmosSessionById,
  updateCosmosSessionMetadata,
} from "../services/cosmosSessionService";
import { executeCosmosTool, type CosmosToolContext } from "../services/cosmosTools";
import { resolvePlanSheetTurn } from "../services/cosmosPlanSheet";
import { storage } from "../storage";
import { logger } from "../logger";

function jobMetadataString(ctx: JobContext): string {
  const job = ctx.job as { metadata?: string };
  if (typeof job.metadata === "string" && job.metadata.trim()) return job.metadata;
  const room = ctx.room as { metadata?: string };
  return typeof room.metadata === "string" ? room.metadata : "";
}

async function performClientAction(
  ctx: JobContext,
  userIdentity: string,
  action: CosmosClientAction
): Promise<void> {
  const participant = ctx.room.localParticipant ?? ctx.agent;
  if (!participant) {
    throw new Error("Cosmos no tiene participante local para RPC");
  }
  await participant.performRpc({
    destinationIdentity: userIdentity,
    method: COSMOS_RPC.action,
    payload: JSON.stringify(action),
  });
}

function rememberOpenedPlanOnScreen(ctx: CosmosToolContext, planId: string) {
  if (!ctx.screen) ctx.screen = { path: `/plan/${planId}` };
  const history = rememberOpenedPlan(ctx.screen.planSheetHistory ?? [], ctx.screen.planId, planId);
  ctx.screen.planId = planId;
  ctx.screen.path = `/plan/${planId}`;
  ctx.screen.planSheetHistory = history.length ? history : undefined;
}

function rememberPlanFromAction(ctx: CosmosToolContext, action: CosmosClientAction) {
  if (action.type === "propose_action") return;
  const planId =
    action.type === "open_plan"
      ? action.planId
      : action.type === "navigate"
        ? action.path.match(/^\/plan\/([0-9a-f-]{36})/i)?.[1]
        : undefined;
  if (planId) rememberOpenedPlanOnScreen(ctx, planId);
}

function applyPlanSheetPatch(
  ctx: CosmosToolContext,
  patch: { planId: string; path: string; planSheetHistory: string[] }
) {
  if (!ctx.screen) ctx.screen = { path: patch.path };
  ctx.screen.path = patch.path;
  ctx.screen.planId = patch.planId;
  ctx.screen.planSheetHistory = patch.planSheetHistory.length ? patch.planSheetHistory : undefined;
}

class CosmosVoiceAgent extends voice.Agent {
  private readonly job: JobContext;
  private readonly cosmosCtx: CosmosToolContext;
  private readonly userIdentity: string;

  constructor(
    instructions: string,
    tools: ReturnType<typeof createTools>,
    job: JobContext,
    cosmosCtx: CosmosToolContext,
    userIdentity: string
  ) {
    super({ instructions, tools });
    this.job = job;
    this.cosmosCtx = cosmosCtx;
    this.userIdentity = userIdentity;
  }

  override async onUserTurnCompleted(_chatCtx: llm.ChatContext, newMessage: ChatMessage): Promise<void> {
    const text = newMessage.textContent?.trim() ?? "";
    if (!text) return;
    try {
      const turn = await resolvePlanSheetTurn(text, this.cosmosCtx.screen);
      if (!turn) return;
      if (turn.action) await performClientAction(this.job, this.userIdentity, turn.action);
      if (turn.screenPatch) applyPlanSheetPatch(this.cosmosCtx, turn.screenPatch);
      this.session.say(turn.reply);
      throw new voice.StopResponse();
    } catch (err) {
      if (err instanceof voice.StopResponse) throw err;
      logger.warn("No pude abrir la ficha técnica por voz", { err });
    }
  }
}

function createTools(job: JobContext, toolCtx: CosmosToolContext, userIdentity: string) {
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const { result, action } = await executeCosmosTool(name, args, toolCtx);
    if (action) {
      try {
        await performClientAction(job, userIdentity, action);
        rememberPlanFromAction(toolCtx, action);
      } catch (err) {
        logger.warn("RPC cosmos_action falló", { err, name });
        return `${result} (no pude aplicar el cambio en pantalla)`;
      }
    }
    if (toolCtx.sessionId) {
      await appendCosmosSessionMessage({
        sessionId: toolCtx.sessionId,
        role: "tool",
        content: result.slice(0, 4000),
        toolName: name,
      });
    }
    return result;
  };

  return [
    llm.tool({
      name: "search_plans",
      description: "Busca planes activos del catálogo.",
      parameters: z.object({ query: z.string() }),
      execute: async ({ query }) => run("search_plans", { query }),
    }),
    llm.tool({
      name: "search_activities",
      description:
        "Actividades y recomendaciones de cualquier plan, aunque no esté abierto. Úsala si preguntan qué hacer, un lugar o recomendaciones.",
      parameters: z.object({ query: z.string(), plan: z.string().optional() }),
      execute: async ({ query, plan }) => run("search_activities", { query, plan }),
    }),
    llm.tool({
      name: "get_plan_details",
      description: "Detalle de un plan, esté o no en pantalla.",
      parameters: z.object({ plan: z.string() }),
      execute: async ({ plan }) => run("get_plan_details", { plan }),
    }),
    llm.tool({
      name: "get_trm",
      description: "TRM del cotizador.",
      execute: async () => run("get_trm"),
    }),
    llm.tool({
      name: "open_plan",
      description:
        "Abre la ficha técnica. Plan, programa, ficha técnica e itinerario son esa pantalla. immediate=true si pidió que lo lleves o se lo muestres.",
      parameters: z.object({ plan: z.string(), immediate: z.boolean().optional() }),
      execute: async (args) => run("open_plan", args),
    }),
    llm.tool({
      name: "start_quote",
      description: "Prellena cotización y propone ir a esa pantalla. replace=true empieza limpio.",
      parameters: z.object({
        plans: z.array(z.string()).min(1),
        startDate: z.string().optional(),
        replace: z.boolean().optional(),
        immediate: z.boolean().optional(),
      }),
      execute: async (args) => run("start_quote", args),
    }),
    llm.tool({
      name: "resume_quote",
      description: "Vuelve a la cotización en curso con los datos que ya estaban.",
      execute: async () => run("resume_quote"),
    }),
    llm.tool({
      name: "save_quote",
      description: "Guarda el borrador. thenReset=true guarda y empieza una nueva.",
      parameters: z.object({
        clientId: z.string().optional(),
        clientName: z.string().optional(),
        clientEmail: z.string().optional(),
        thenReset: z.boolean().optional(),
      }),
      execute: async (args) => run("save_quote", args),
    }),
    llm.tool({
      name: "reset_quote",
      description: "Descarta el borrador y empieza una cotización limpia.",
      execute: async () => run("reset_quote"),
    }),
    llm.tool({
      name: "navigate_to",
      description: "Propone llevar al asesor a una pantalla de la plataforma.",
      parameters: z.object({
        place: z.string(),
        plan: z.string().optional(),
        quoteId: z.string().optional(),
        courseId: z.string().optional(),
        lessonId: z.string().optional(),
        immediate: z.boolean().optional(),
      }),
      execute: async (args) => run("navigate_to", args),
    }),
    llm.tool({
      name: "highlight_ui",
      description: "Señala el input concreto (quote.flightsCost, quote.dates, quote.pvp, etc.).",
      parameters: z.object({ target: z.string(), query: z.string().optional() }),
      execute: async (args) => run("highlight_ui", args),
    }),
    llm.tool({
      name: "patch_quote",
      description:
        "Rellena SOLO el campo dictado: planes, fecha, pax, ciudad, vuelos, asistencia, PVP, pago mínimo, nombre del PDF y mejoras. No metas PVP si no lo pidió. No genera PDF.",
      parameters: z.object({
        plans: z.array(z.string()).optional(),
        startDate: z.string().optional(),
        passengers: z.number().optional(),
        originCity: z.string().optional(),
        flightsCost: z.union([z.number(), z.string()]).optional(),
        flightsCurrency: z.enum(["USD", "COP"]).optional(),
        assistanceCost: z.union([z.number(), z.string()]).optional(),
        assistanceCurrency: z.enum(["USD", "COP"]).optional(),
        finalPrice: z.union([z.number(), z.string()]).optional(),
        finalPriceCurrency: z.enum(["USD", "COP"]).optional(),
        minPayment: z.union([z.number(), z.string()]).optional(),
        minPaymentPercent: z.number().int().min(1).max(100).optional(),
        customFilename: z.string().optional(),
        upgrades: z
          .array(
            z.object({
              plan: z.string().optional(),
              code: z.string().optional(),
              name: z.string().optional(),
              upgrade: z.string().optional(),
              clear: z.boolean().optional(),
            })
          )
          .optional(),
      }),
      execute: async (args) => run("patch_quote", args),
    }),
    llm.tool({
      name: "validate_quote_draft",
      description: "Valida combinación, bloqueos y fechas.",
      parameters: z.object({
        plans: z.array(z.string()).optional(),
        startDate: z.string().optional(),
        passengers: z.number().optional(),
      }),
      execute: async (args) => run("validate_quote_draft", args),
    }),
    llm.tool({
      name: "estimate_quote",
      description: "Estima terrestre × pasajeros con TRM.",
      parameters: z.object({
        plans: z.array(z.string()).optional(),
        passengers: z.number().optional(),
      }),
      execute: async (args) => run("estimate_quote", args),
    }),
    llm.tool({
      name: "search_quotes",
      description: "Busca cotizaciones del asesor.",
      parameters: z.object({ query: z.string().optional() }),
      execute: async (args) => run("search_quotes", args),
    }),
    llm.tool({
      name: "get_quote_detail",
      description: "Detalle de una cotización guardada.",
      parameters: z.object({ quoteId: z.string() }),
      execute: async (args) => run("get_quote_detail", args),
    }),
    llm.tool({
      name: "search_clients",
      description: "Busca clientes del asesor.",
      parameters: z.object({ query: z.string() }),
      execute: async (args) => run("search_clients", args),
    }),
    llm.tool({
      name: "compare_plans",
      description: "Compara 2 o 3 planes.",
      parameters: z.object({ plans: z.array(z.string()).min(2).max(3) }),
      execute: async (args) => run("compare_plans", args),
    }),
    llm.tool({
      name: "get_bloqueo_availability",
      description: "Cupos de bloqueos activos.",
      execute: async () => run("get_bloqueo_availability"),
    }),
    llm.tool({
      name: "search_academy",
      description: "Busca cursos de la academia.",
      parameters: z.object({ query: z.string() }),
      execute: async (args) => run("search_academy", args),
    }),
    llm.tool({
      name: "get_academy_lesson",
      description: "Extracto de una lección.",
      parameters: z.object({ courseId: z.string(), lessonId: z.string().optional() }),
      execute: async (args) => run("get_academy_lesson", args),
    }),
    llm.tool({
      name: "update_case_brief",
      description: "Guarda el brief del caso.",
      parameters: z.object({
        clientName: z.string().optional(),
        clientId: z.string().optional(),
        passengers: z.number().optional(),
        budgetUsd: z.number().optional(),
        dates: z.string().optional(),
        destinations: z.array(z.string()).optional(),
        notes: z.string().optional(),
      }),
      execute: async (args) => run("update_case_brief", args),
    }),
    llm.tool({
      name: "get_case_brief",
      description: "Lee el brief de la sesión.",
      execute: async () => run("get_case_brief"),
    }),
    llm.tool({
      name: "confirm_pending_action",
      description: "Ejecuta la última propuesta cuando el usuario confirma.",
      execute: async () => run("confirm_pending_action"),
    }),
    llm.tool({
      name: "inspect_my_plans",
      description: "Inventario de planes (proveedor/admin).",
      execute: async () => run("inspect_my_plans"),
    }),
    llm.tool({
      name: "get_workspace_snapshot",
      description: "Resumen operativo solo admin.",
      execute: async () => run("get_workspace_snapshot"),
    }),
    llm.tool({
      name: "get_dashboard_stats",
      description: "KPIs del dashboard admin.",
      execute: async () => run("get_dashboard_stats"),
    }),
    llm.tool({
      name: "get_quote_advisor_stats",
      description: "Cotizaciones por agencia.",
      parameters: z.object({ limit: z.number().optional() }),
      execute: async (args) => run("get_quote_advisor_stats", args),
    }),
    llm.tool({
      name: "get_top_destinations",
      description: "Destinos más cotizados.",
      parameters: z.object({
        sortBy: z.enum(["count", "amount"]).optional(),
        limit: z.number().optional(),
      }),
      execute: async (args) => run("get_top_destinations", args),
    }),
    llm.tool({
      name: "get_quotes_trend",
      description: "Tendencia de cotizaciones.",
      parameters: z.object({ days: z.number().optional() }),
      execute: async (args) => run("get_quotes_trend", args),
    }),
    llm.tool({
      name: "search_admin_users",
      description: "Busca usuarios de la plataforma.",
      parameters: z.object({
        query: z.string().optional(),
        filter: z.enum(["all", "pending", "inactive", "agency", "provider"]).optional(),
        limit: z.number().optional(),
      }),
      execute: async (args) => run("search_admin_users", args),
    }),
    llm.tool({
      name: "get_user_access",
      description: "Módulos habilitados de un usuario.",
      parameters: z.object({ user: z.string() }),
      execute: async (args) => run("get_user_access", args),
    }),
    llm.tool({
      name: "set_user_modules",
      description: "Enciende o apaga módulos de un usuario, con confirmación.",
      parameters: z.object({
        user: z.string(),
        enable: z.array(z.string()).optional(),
        disable: z.array(z.string()).optional(),
        milesProgramsAllowed: z.enum(["none", "lifemiles", "smiles", "both"]).optional(),
        confirm: z.boolean().optional(),
      }),
      execute: async (args) => run("set_user_modules", args),
    }),
    llm.tool({
      name: "search_managed_plans",
      description: "Busca planes del inventario, incluidos inactivos.",
      parameters: z.object({
        query: z.string().optional(),
        status: z.enum(["all", "active", "inactive"]).optional(),
        limit: z.number().optional(),
      }),
      execute: async (args) => run("search_managed_plans", args),
    }),
    llm.tool({
      name: "set_plan_active",
      description: "Activa o desactiva un plan, con confirmación.",
      parameters: z.object({
        plan: z.string(),
        active: z.boolean(),
        confirm: z.boolean().optional(),
      }),
      execute: async (args) => run("set_plan_active", args),
    }),
  ];
}

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    try {
      proc.userData.vad = await silero.VAD.load();
    } catch (err) {
      logger.error("Cosmos voice: falló la carga de VAD en prewarm", {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      throw err;
    }
  },
  entry: async (ctx: JobContext) => {
    const step = (name: string) => logger.info(`Cosmos voice: ${name}`);
    try {
      step("job iniciado");
      if (!process.env.OPENAI_API_KEY?.trim()) {
        throw new Error("Falta OPENAI_API_KEY en el worker de voz");
      }
      if (!ctx.proc.userData.vad) {
        step("cargando VAD");
        ctx.proc.userData.vad = await silero.VAD.load();
      }
      step("conectando a la sala");
      await ctx.connect();
      step("conectado a la sala");

      const rawMetadata = jobMetadataString(ctx);
      const metadata = parseCosmosVoiceJobMetadata(rawMetadata);
      if (!metadata) {
        logger.error("Cosmos voice: metadata de job inválida", {
          raw: rawMetadata.slice(0, 800),
        });
        ctx.shutdown("metadata inválida");
        return;
      }

      const user = await storage.findUserById(metadata.userId);
      const toolCtx: CosmosToolContext = {
        userId: metadata.userId,
        userRole: metadata.userRole,
        userName: metadata.userName,
        sessionId: metadata.sessionId,
        screen: metadata.screen,
        enabledModules: user?.enabledModules,
        milesProgramsAllowed: user?.milesProgramsAllowed,
      };
      step("cargando contexto");
      const [knowledge, cosmosConfig, sessionRow, teamRules] = await Promise.all([
        buildCosmosSystemContext({
          userMessage: metadata.currentPlanId || metadata.screen?.planId ? "plan en pantalla" : "hola",
          history: [],
          currentPlanId: metadata.currentPlanId ?? metadata.screen?.planId,
          userRole: metadata.userRole,
          screen: metadata.screen,
        }),
        getCosmosAssistantConfig(),
        getCosmosSessionById(metadata.sessionId),
        cosmosTeamRulesText(),
      ]);
      const sessionBrief = parseCosmosCaseBrief(
        (sessionRow?.metadata as Record<string, unknown> | null)?.brief
      );
      const knowledgeWithBrief = sessionBrief
        ? `${knowledge}\n\n## Brief del caso (sesión)\n${JSON.stringify(sessionBrief)}`
        : knowledge;

      const instructions = buildCosmosSystemPrompt({
        user: { name: metadata.userName, username: metadata.userName, role: metadata.userRole },
        knowledge: knowledgeWithBrief,
        config: cosmosConfig,
        channel: metadata.channel,
        teamRules,
      });

      const session = new voice.AgentSession({
        stt: new openai.STT({
          language: COSMOS_STT_LANGUAGE,
          detectLanguage: false,
        }),
        llm: new openai.LLM({
          model: "gpt-4o-mini",
          temperature: cosmosConfig.temperature,
        }),
        tts: new openai.TTS({
          model: COSMOS_TTS_MODEL,
          voice: cosmosConfig.voice,
          instructions: COSMOS_TTS_INSTRUCTIONS,
          speed: COSMOS_TTS_SPEED,
        }),
        vad: ctx.proc.userData.vad as InstanceType<typeof silero.VAD>,
        // El valor por defecto (3 s) tapa el saludo entero. 1 s basta para que el
        // cancelador de eco arranque y después ya se puede interrumpir.
        aecWarmupDuration: 1000,
        // En producción la detección adaptativa está apagada y, con el valor por
        // defecto, Cosmos solo pausa y retoma la frase. Con VAD corta de verdad.
        turnHandling: {
          interruption: {
            enabled: true,
            mode: "vad",
            minDuration: COSMOS_VOICE_INTERRUPTION_MIN_MS,
            minWords: 0,
            resumeFalseInterruption: false,
          },
        },
      });

      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
        if (!(event.item instanceof ChatMessage)) return;
        const content = event.item.textContent?.trim();
        if (!content) return;
        const role = event.item.role === "assistant" ? "assistant" : "user";
        void appendCosmosSessionMessage({
          sessionId: metadata.sessionId,
          role,
          content,
        });
      });

      session.on(voice.AgentSessionEventTypes.SessionUsageUpdated, (ev) => {
        void updateCosmosSessionMetadata(metadata.sessionId, {
          usage: JSON.parse(JSON.stringify(ev.usage)),
        });
      });

      ctx.addShutdownCallback(async () => {
        await endCosmosSession(metadata.sessionId);
      });

      const voiceHistory: { role: "user" | "assistant"; content: string }[] = [];
      const agent = new CosmosVoiceAgent(
        instructions,
        createTools(ctx, toolCtx, metadata.userIdentity),
        ctx,
        toolCtx,
        metadata.userIdentity
      );

      session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (event) => {
        if (!event.isFinal) return;
        const text = event.transcript?.trim();
        if (!text) return;
        void (async () => {
          const knowledge = await buildCosmosSystemContext({
            userMessage: text,
            history: voiceHistory,
            currentPlanId: toolCtx.screen?.planId ?? metadata.currentPlanId,
            userRole: metadata.userRole,
            screen: toolCtx.screen ?? metadata.screen,
            brief: sessionBrief,
          });
          voiceHistory.push({ role: "user", content: text });
          if (voiceHistory.length > 8) voiceHistory.shift();
          await agent.updateInstructions(
            buildCosmosSystemPrompt({
              user: { name: metadata.userName, username: metadata.userName, role: metadata.userRole },
              knowledge,
              config: cosmosConfig,
              channel: metadata.channel,
              teamRules,
            })
          );
        })();
      });

      step("iniciando AgentSession");
      await session.start({
        agent,
        room: ctx.room,
      });

      step("saludando");
      await session.generateReply({
        instructions: `Saluda a ${metadata.userName} en español latino de Colombia, en una frase corta, y ofrece ayuda con planes o cotizaciones. No uses inglés.`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      console.error("COSMOS_VOICE_ENTRY_ERROR", message, stack);
      logger.error("Cosmos voice: error en entry", { message, stack });
      throw err;
    }
  },
});

/** El job worker importa este archivo; no debe volver a parsear el CLI ni salir. */
const invokedAsJobWorker = /job_proc/.test(process.argv[1] ?? "");

function cosmosAgentHealthPort(): number {
  const explicit = Number(process.env.COSMOS_AGENT_PORT);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const webPort = Number(process.env.PORT);
  return webPort === 8091 ? 8092 : 8091;
}

if (!invokedAsJobWorker) {
  cli.runApp(
    new ServerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: COSMOS_LIVEKIT_AGENT_NAME,
      wsURL: process.env.LIVEKIT_URL,
      apiKey: process.env.LIVEKIT_API_KEY,
      apiSecret: process.env.LIVEKIT_API_SECRET,
      // Mismo contenedor que Express: 1 idle, health solo en localhost, nunca marcar FULL por CPU.
      numIdleProcesses: 1,
      initializeProcessTimeout: 60_000,
      loadFunc: async () => 0.1,
      loadThreshold: 0.9,
      host: "127.0.0.1",
      port: cosmosAgentHealthPort(),
    })
  );
}
