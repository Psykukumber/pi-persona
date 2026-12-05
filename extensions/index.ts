// ============================================================
// pi-persona — extension entry point
// ============================================================
import type {
  AgentEndEvent,
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MoodEngine } from "../src/mood-engine.js";
import { soulPreamble } from "../src/preamble.js";
import {
  restorePersistentState,
} from "../src/persistence.js";
import { applyGlobalMoodEvent, refreshGlobalMood } from "../src/global-mood.js";
import { loadSoul } from "../src/soul-loader.js";
import { getFooterStatusText } from "../src/footer.js";
import { registerPersonaCommands } from "../src/commands.js";
import {
  createRepeatedErrorState,
  detectExplicitUserFeedback,
  detectFromBashResult,
  detectFromUserMessage,
  detectImplicitAcceptance,
  detectRepeatedErrors,
  resetErrorStreak,
  detectLateNight,
} from "../src/triggers.js";
import {
  DEFAULT_EMOTION_CONFIG,
  nearestEmotion,
} from "../src/types.js";
import type { EmotionChange, EmotionalEvent } from "../src/types.js";
import type { RepeatedErrorState } from "../src/triggers.js";

interface PersonaRuntimeState {
  engine: MoodEngine | null;
  repeatedErrors: RepeatedErrorState;
  pendingImplicitAcceptance: boolean;
  currentAgentHadNegativeEvent: boolean;
}

const MOOD_MESSAGE_TYPE = "persona-mood";

export default function personaExtension(pi: ExtensionAPI) {
  const state: PersonaRuntimeState = {
    engine: null,
    repeatedErrors: createRepeatedErrorState(),
    pendingImplicitAcceptance: false,
    currentAgentHadNegativeEvent: false,
  };

  registerAllHooks(pi, state);
  registerPersonaCommands(pi, () => state.engine, (engine) => {
    state.engine = engine;
  });

  pi.on("session_start", async (_event, ctx) => {
    const persistent = restorePersistentState();

    const soulDef = loadSoul({
      onWarning: (message) => {
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
      },
    });
    if (!soulDef) {
      if (ctx.hasUI) ctx.ui.setStatus("soul-mood", "");
      state.engine = null;
      resetRuntimeState(state);
      return;
    }

    state.engine = new MoodEngine(soulDef, persistent, DEFAULT_EMOTION_CONFIG);
    resetRuntimeState(state);

    // Restore emotion coordinates from persisted state (including time decay)
    state.engine.restoreState(
      persistent.lastAngle,
      persistent.lastIntensity,
      persistent.lastInteraction,
    );

    // Read the latest state without writing back natural decay or shifting its anchor.
    await refreshGlobalMood(state.engine, false);

    if (ctx.hasUI) {
      ctx.ui.setStatus("soul-mood", getFooterStatusText(state.engine));
    }

  });

  pi.on("session_shutdown", async () => {
    if (state.engine) {
      await refreshGlobalMood(state.engine, false);
    }
    state.engine = null;
    resetRuntimeState(state);
  });
}

// ==============================================================
// Hooks
// ==============================================================

function registerAllHooks(pi: ExtensionAPI, state: PersonaRuntimeState): void {
  pi.on("agent_start", async () => {
    state.currentAgentHadNegativeEvent = false;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const engine = await refreshRuntimeEngine(state);
    if (!engine) return;

    const input = event.input as { command?: string } | undefined;
    const command = input?.command ?? "";
    // Pi 1.x reports the exit code in structuredContent, not details.
    const result = event.structuredContent as { exit_code?: number } | undefined;
    const exitCode = result?.exit_code;
    const isError = event.isError || false;
    const hasFailed = isError || (exitCode !== undefined && exitCode !== 0);

    const repeatEvent = detectRepeatedErrors(command, hasFailed, DEFAULT_EMOTION_CONFIG, state.repeatedErrors);
    if (repeatEvent) {
      if (repeatEvent.valence === "negative") state.currentAgentHadNegativeEvent = true;
      await applyAndNotify(engine, repeatEvent, ctx);
      return;
    }

    const bashEvent = detectFromBashResult(
      exitCode,
      isError,
      command,
      DEFAULT_EMOTION_CONFIG,
    );
    if (bashEvent) {
      if (bashEvent.valence === "negative") state.currentAgentHadNegativeEvent = true;
      await applyAndNotify(engine, bashEvent, ctx);
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    const engine = await refreshRuntimeEngine(state);
    if (!engine) return;

    let sawUserMessage = false;
    let lastUserEvent: EmotionalEvent | null = null;

    for (const msg of event.messages) {
      if (msg.role === "user") {
        sawUserMessage = true;
        const content = extractUserText(msg.content);
        if (content) {
          const userEvent = detectFromUserMessage(
            content,
            DEFAULT_EMOTION_CONFIG,
            engine.soul.traits.agreeableness,
          );
          if (userEvent) lastUserEvent = userEvent;
        }
      }
    }

    // A single turn may contain several user messages (steering, follow-ups, …).
    // Only the last valid feedback event is applied, so repeated praise or corrections
    // do not stack intensity.
    if (lastUserEvent) {
      state.pendingImplicitAcceptance = false;
      await applyAndNotify(engine, lastUserEvent, ctx);
    } else if (sawUserMessage && !state.currentAgentHadNegativeEvent) {
      // Users rarely spend tokens on a separate "good job" message.
      // So if the previous turn had no clear failure and the next one raises new work rather
      // than a correction, treat that as implicit acceptance.
      state.pendingImplicitAcceptance = true;
    }

    // late_night means "the user is still interacting late at night", not "the agent finished
    // a turn late at night".
    // Fire it only when this turn actually contains a user message, so retries, follow-ups and
    // tool continuations do not pollute the mood.
    if (sawUserMessage) {
      const lateEvent = detectLateNight(
        DEFAULT_EMOTION_CONFIG,
        engine.soul.traits.extraversion,
      );
      if (lateEvent) await applyAndNotify(engine, lateEvent, ctx);
    }

    await refreshGlobalMood(engine, false);
    if (ctx.hasUI) ctx.ui.setStatus("soul-mood", getFooterStatusText(engine));
    resetErrorStreak(state.repeatedErrors);
  });

  pi.on("turn_end", async (_event, ctx) => {
    const engine = await refreshRuntimeEngine(state);
    if (!engine) return;
    if (ctx.hasUI) ctx.ui.setStatus("soul-mood", getFooterStatusText(engine));
  });

  pi.on("before_agent_start", async (event: BeforeAgentStartEvent, ctx) => {
    const engine = await refreshRuntimeEngine(state);
    if (!engine) {
      state.engine = null;
      resetRuntimeState(state);
      if (ctx.hasUI) ctx.ui.setStatus("soul-mood", "");
      return;
    }

    // Only a new user prompt can express implicit acceptance, not a background custom turn.
    if (event.messageType === "user" && state.pendingImplicitAcceptance) {
      const explicitUserEvent = detectExplicitUserFeedback(
        event.prompt,
        DEFAULT_EMOTION_CONFIG,
        engine.soul.traits.agreeableness,
      );
      if (explicitUserEvent) {
        state.pendingImplicitAcceptance = false;
      } else {
        state.pendingImplicitAcceptance = false;
        await applyAndNotify(
          engine,
          detectImplicitAcceptance(DEFAULT_EMOTION_CONFIG, engine.soul.traits.agreeableness),
          ctx,
        );
      }
    }

    if (ctx.hasUI) ctx.ui.setStatus("soul-mood", getFooterStatusText(engine));

    // Patch only the persona section, preserving Pi's other sections and their session records.
    if (!event.systemPromptOptions.customPrompt) {
      event.systemPromptOptions.sections.persona = soulPreamble(engine.soul, join(getAgentDir(), "SOUL.md"), new Date());
    }
    return { message: moodMessage(engine, ctx) };
  });

  pi.on("session_compact", async (event, ctx) => {
    // Retries and queued continuations may skip before_agent_start after compaction drops the mood.
    // Restore it only on an existing continuation; ordinary compaction must not start a new turn.
    if (!event.willRetry && !ctx.hasPendingMessages()) return;
    const engine = await refreshRuntimeEngine(state);
    if (!engine) return;
    const message = moodMessage(engine, ctx);
    if (message) pi.sendMessage(message, { deliverAs: "steer" });
  });
}

// ==============================================================
// Helpers
// ==============================================================

async function refreshRuntimeEngine(state: PersonaRuntimeState): Promise<MoodEngine | null> {
  const soul = loadSoul();
  if (!soul) {
    state.engine = null;
    resetRuntimeState(state);
    return null;
  }
  const engine = new MoodEngine(soul, restorePersistentState(), DEFAULT_EMOTION_CONFIG);
  await refreshGlobalMood(engine, false);
  state.engine = engine;
  return engine;
}

function resetRuntimeState(state: PersonaRuntimeState): void {
  resetErrorStreak(state.repeatedErrors);
  state.pendingImplicitAcceptance = false;
  state.currentAgentHadNegativeEvent = false;
}

/**
 * Append a snapshot only if the latest one in the current branch differs or is missing.
 * The session projection accounts for branching and compaction without rewriting cached history.
 */
function moodMessage(engine: MoodEngine, ctx: ExtensionContext) {
  const content = engine.getEmotionPrompt();
  const messages = ctx.sessionManager.buildSessionProjection().messages;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "custom" || message.customType !== MOOD_MESSAGE_TYPE) continue;
    if (message.content === content) return undefined;
    break;
  }
  return { customType: MOOD_MESSAGE_TYPE, content, display: false };
}

function extractUserText(content: Extract<AgentEndEvent["messages"][number], { role: "user" }>["content"]): string {
  if (typeof content === "string") return content;

  return content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

async function applyAndNotify(
  engine: MoodEngine,
  event: EmotionalEvent,
  ctx: ExtensionContext,
): Promise<void> {
  const change: EmotionChange = await applyGlobalMoodEvent(engine, event);
  if (change.notify && ctx.hasUI && change.catchphrase) {
    const emo = nearestEmotion(change.newAngle);
    ctx.ui.notify(
      `${engine.soul.emoji} ${change.catchphrase}`,
      emo === "anger" || emo === "sadness" || emo === "fear" || emo === "disgust"
        ? "warning"
        : "info",
    );
  }
  if (ctx.hasUI) ctx.ui.setStatus("soul-mood", getFooterStatusText(engine));
}
