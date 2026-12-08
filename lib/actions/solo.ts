"use server";

import "server-only";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/server-admin";
import { rateLimit } from "@/lib/utils/ratelimit";
import { scrubInjection, sanitizeMessage, sanitizeAndScrub } from "@/lib/utils/safety";
import { moderateText, screenOutput } from "@/lib/utils/moderation";
import { buildCharacterChatPrompt, parseExampleDialog, postHistoryReminder } from "@/lib/ai/prompts";
import { viewerCanSeeAdult } from "@/lib/home/feed";
import { awardPoints, isEstablished, isLiveCharacter, POINTS } from "@/lib/community/points";
import { getProvider } from "@/lib/ai";
import { assertNotBanned } from "@/lib/utils/ban";
import { isNsfwAccessAllowed } from "@/lib/verification/gate";
import { MESSAGE_TOKEN_COST, WAITING_ROOM_MESSAGE_CAP } from "@/lib/config/constants";
import type { AIMessage } from "@/lib/ai/provider";
import {
  isBreakReminderDue,
  withBreakReminder,
  stripBreakReminder,
  BREAK_REMINDER_NOTICE,
} from "@/lib/safety/break-reminder";
import { withCrisisReferral, CRISIS_REFERRAL_NOTICE } from "@/lib/safety/crisis-referral";
import { logCrisisReferral } from "@/lib/safety/referral-log";

type PlatformNotice = typeof BREAK_REMINDER_NOTICE | typeof CRISIS_REFERRAL_NOTICE;

/* ════════════════════════════════════════════════════════════════════
 * Phase 3 — Solo play persistence + character ratings.
 *
 * Every function is a server action: auth.getUser() first, rate-limit
 * on AI-generating calls, defer to getProvider() for completions so
 * the mock fallback keeps the app demoable with zero API keys.
 * ════════════════════════════════════════════════════════════════════ */

/** One entry inside the solo_session.messages JSONB array. */
type SoloMessage = {
  role: "user" | "assistant";
  content: string;
  created_at: string;
  /** Set when platform text (not the character) was appended to content.
   *  "break_reminder" wins when both notices ride on one reply, because
   *  isBreakReminderDue anchors its 3h clock on that flag. */
  notice?: PlatformNotice;
};

/** Subset of character fields the play page needs for display. */
type CharacterInfo = {
  id: string;
  name: string;
  user_prompt: string;
  scenario_tags: string[];
  is_nsfw: boolean;
  alternate_greetings_count: number;
  avatar_url: string | null;
};

/** Full character data resolved from JSON defaults or the DB. */
type ResolvedCharacter = {
  id: string;
  name: string;
  user_prompt: string;
  system_prompt: string;
  scenario_tags: string[];
  is_nsfw: boolean;
  first_message: string | null;
  example_dialog: string | null;
  alternate_greetings: string[];
  avatar_url: string | null;
  /* Phase 8A — new Character.AI-style fields. */
  short_description: string | null;
  full_personality: string | null;
  backstory: string | null;
  tagline?: string | null;
  tags?: string[];
  age?: number | null;
};

type SessionResult = {
  sessionId: string;
  messages: SoloMessage[];
  character: CharacterInfo;
  tokensUsed: number;
} | { error: string };

type AppendResult = {
  content: string;
  tokensUsed: number;
  /** Present when `content` ends with a platform notice (SB 243). */
  notice?: PlatformNotice;
} | { error: string };

type SimpleResult = { success: true } | { error: string };

type RegenerateResult = { success: true; greeting: string } | { error: string };

type RecentSession = {
  id: string;
  character_id: string;
  character_name: string;
  character_avatar_url: string | null;
  message_count: number;
  last_message_preview: string;
  updated_at: string;
};

type RecentSessionsResult = { sessions: RecentSession[] } | { error: string };

/**
 * Resolves a character by ID from the characters table. The
 * system_prompt column is REVOKED from authenticated users, so it's
 * fetched separately via the admin (service-role) client. All other
 * columns come from the regular client (RLS-enforced: public or owned).
 * Returns null when the character is not visible to the caller.
 */
async function resolveCharacter(
  supabase: Awaited<ReturnType<typeof createClient>>,
  characterId: string
): Promise<ResolvedCharacter | null> {
  /* Safe columns via the user's session (RLS-enforced). */
  const { data } = await supabase
    .from("characters")
    .select(
      "id, name, user_prompt, scenario_tags, is_nsfw, first_message, example_dialog, alternate_greetings, avatar_url, short_description, full_personality, backstory, tagline, tags, age"
    )
    .eq("id", characterId)
    .single();

  if (!data) {
    /* Community hosts live in the bots table — /play accepts both
     * character IDs and bot IDs, so every host card on the site can
     * deep-link straight into a solo scene. Same visibility rules:
     * the lookup runs on the caller's session (RLS-enforced). */
    const { data: bot } = await supabase
      .from("bots")
      .select("id, name, tagline, personality, opening_line, image_url, styles, genres, is_nsfw")
      .eq("id", characterId)
      .single();
    if (!bot) return null;
    const b = bot as {
      id: string;
      name: string;
      tagline: string | null;
      personality: string | null;
      opening_line: string | null;
      image_url: string | null;
      styles: string[] | null;
      genres: string[] | null;
      is_nsfw: boolean | null;
    };
    const persona = b.personality ?? b.tagline ?? `You are ${b.name}, a roleplay host.`;
    return {
      id: b.id,
      name: b.name,
      user_prompt: persona,
      system_prompt: persona,
      scenario_tags: [...(b.genres ?? []), ...(b.styles ?? [])],
      is_nsfw: b.is_nsfw ?? false,
      first_message: b.opening_line ?? null,
      example_dialog: null,
      alternate_greetings: [],
      avatar_url: b.image_url ?? null,
      short_description: b.tagline ?? null,
      full_personality: b.personality ?? null,
      backstory: null,
    };
  }

  /* system_prompt via the admin client (REVOKED from authenticated). */
  const admin = createAdminClient();
  const { data: promptRow } = await admin
    .from("characters")
    .select("system_prompt, is_hidden, status, creator_id")
    .eq("id", characterId)
    .single();

  /* Moderator-hidden or unpublished characters are only playable by their owner. */
  const flags = promptRow as { is_hidden: boolean | null; status: string | null; creator_id: string | null } | null;
  if (flags) {
    const { data: { user: viewer } } = await supabase.auth.getUser();
    const own = !!viewer && flags.creator_id === viewer.id;
    if (!own && (flags.is_hidden || flags.status !== "published")) return null;
  }

  const systemPrompt =
    (promptRow as { system_prompt: string | null } | null)?.system_prompt ??
    (data.user_prompt as string);

  return {
    id: data.id as string,
    name: data.name as string,
    user_prompt: data.user_prompt as string,
    system_prompt: systemPrompt,
    scenario_tags: (data.scenario_tags as string[]) ?? [],
    is_nsfw: (data.is_nsfw as boolean) ?? false,
    first_message: (data.first_message as string) ?? null,
    example_dialog: (data.example_dialog as string) ?? null,
    alternate_greetings: (data.alternate_greetings as string[]) ?? [],
    avatar_url: (data.avatar_url as string) ?? null,
    /* Phase 8A — new fields. */
    short_description: (data.short_description as string) ?? null,
    full_personality: (data.full_personality as string) ?? null,
    backstory: (data.backstory as string) ?? null,
    tagline: (data.tagline as string) ?? null,
    tags: (data.tags as string[]) ?? [],
    age: (data.age as number) ?? null,
  };
}

/**
 * Converts a ResolvedCharacter to the slim CharacterInfo shape the
 * client needs for display (no system_prompt leaks to the browser).
 */
function toCharacterInfo(char: ResolvedCharacter): CharacterInfo {
  return {
    id: char.id,
    name: char.name,
    /* Never ship the author's raw prompt to players. */
    user_prompt: "",
    scenario_tags: char.scenario_tags,
    is_nsfw: char.is_nsfw,
    alternate_greetings_count: char.alternate_greetings.length,
    avatar_url: char.avatar_url,
  };
}

/**
 * Server-side NSFW age gate for solo scenes — FAILS CLOSED.
 *
 * An NSFW character requires the viewer's profile to be
 * age_cohort='adult' AND, once an ID-verification provider is
 * configured, a passed verification. (An earlier version of this file
 * *commented* that such a gate existed downstream; it did not. This is
 * the actual enforcement — every solo path calls it after resolving
 * the character.)
 */
async function nsfwGateError(
  userId: string,
  isNsfw: boolean
): Promise<string | null> {
  if (!isNsfw) return null;
  const verdict = await isNsfwAccessAllowed(userId);
  if (verdict.allowed) return null;
  if (verdict.reason === "disabled") return "This scene is not available.";
  if (verdict.reason === "minor") {
    return "This scene is 18+ — your account isn't confirmed as an adult.";
  }
  if (verdict.reason === "unverified") {
    return "This scene requires age verification — verify from your profile to continue.";
  }
  return "Couldn't confirm your age for this scene — try again shortly.";
}

/**
 * Creates a new solo play session for the given character. If the
 * character has a first_message, it is inserted as the opening
 * assistant turn so the user walks into a greeting.
 */
export async function startSoloSession(
  characterId: string
): Promise<SessionResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const char = await resolveCharacter(supabase, characterId);
  if (!char) return { error: "Character not found" };

  const nsfwError = await nsfwGateError(user.id, char.is_nsfw);
  if (nsfwError) return { error: nsfwError };

  const now = new Date().toISOString();
  const initialMessages: SoloMessage[] = [];

  if (char.first_message && char.first_message.trim()) {
    initialMessages.push({
      role: "assistant",
      content: char.first_message,
      created_at: now,
    });
  }

  /* Server-only write: clients have no INSERT on solo_sessions. */
  const { data: session, error } = await createAdminClient()
    .from("solo_sessions")
    .insert({
      user_id: user.id,
      character_id: characterId,
      messages: initialMessages,
      tokens_used: 0,
    })
    .select("id, messages, tokens_used")
    .single();

  if (error || !session) return { error: "Failed to create session" };

  /* Phase 8A: increment the character's chat_count on every new
     conversation. The RPC is service_role-only — called via the admin
     client. Best-effort: don't fail if the increment fails. */
  try {
    const admin = createAdminClient();
    await admin.rpc("increment_chat_count", {
      p_character_id: characterId,
    } as never);
    /* Community points: the creator earns for a new chat (not their own),
       and the chatter earns once per day for their first chat. */
    const { data: owner } = await admin.from("characters").select("creator_id").eq("id", characterId).maybeSingle();
    const creatorId = (owner as { creator_id: string | null } | null)?.creator_id;
    if (creatorId && creatorId !== user.id && (await isEstablished(user.id)) && (await isLiveCharacter(characterId))) {
      await awardPoints(creatorId, POINTS.creator_new_chat, "creator_new_chat", `${characterId}:${user.id}`);
    }
    await awardPoints(user.id, POINTS.daily_first_chat, "daily_first_chat", new Date().toISOString().slice(0, 10));
  } catch {
    /* Non-fatal — chat_count is cosmetic. */
  }

  return {
    sessionId: session.id as string,
    messages: (session.messages as SoloMessage[]) ?? [],
    character: toCharacterInfo(char),
    tokensUsed: (session.tokens_used as number) ?? 0,
  };
}

/**
 * Creates a waiting-room solo session — a free, is_waiting=true chat
 * with a random public character. Spawned during matchmaking so the
 * user has zero dead time while waiting for a human partner. Deleted
 * when the user enters the matched scene (or the 45s timer expires
 * and an AI match is created instead).
 */
export async function startWaitingRoomSession(): Promise<SessionResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  /* Pick a random public SFW character for the waiting room — the
     waiting room serves every account, so NSFW hosts never appear. */
  const { data: randomChars } = await supabase
    .from("characters")
    .select("id")
    .eq("visibility", "public")
    .eq("is_nsfw", false)
    .limit(50);

  if (!randomChars || randomChars.length === 0) {
    return { error: "No characters available for the waiting room" };
  }

  const pick =
    randomChars[Math.floor(Math.random() * randomChars.length)];
  const charId = pick.id as string;

  const char = await resolveCharacter(supabase, charId);
  if (!char) return { error: "Character not found" };

  const now = new Date().toISOString();
  const initialMessages: SoloMessage[] = [];

  if (char.first_message && char.first_message.trim()) {
    initialMessages.push({
      role: "assistant",
      content: char.first_message,
      created_at: now,
    });
  }

  /* Server-only write: clients have no INSERT on solo_sessions. */
  const { data: session, error } = await createAdminClient()
    .from("solo_sessions")
    .insert({
      user_id: user.id,
      character_id: charId,
      is_waiting: true,
      messages: initialMessages,
      tokens_used: 0,
    })
    .select("id, messages, tokens_used")
    .single();

  if (error || !session) return { error: "Failed to create waiting room" };

  return {
    sessionId: session.id as string,
    messages: (session.messages as SoloMessage[]) ?? [],
    character: toCharacterInfo(char),
    tokensUsed: (session.tokens_used as number) ?? 0,
  };
}

/**
 * Resumes the most recent solo session for the given character, or
 * creates a new one if none exists. Used by /play/[id] on mount.
 */
export async function getOrCreateSoloSession(
  characterId: string
): Promise<SessionResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { data: existing } = await supabase
    .from("solo_sessions")
    .select("id, messages, tokens_used")
    .eq("user_id", user.id)
    .eq("character_id", characterId)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    const char = await resolveCharacter(supabase, characterId);
    if (!char) return { error: "Character not found" };

  const nsfwError = await nsfwGateError(user.id, char.is_nsfw);
  if (nsfwError) return { error: nsfwError };

    return {
      sessionId: existing.id as string,
      messages: (existing.messages as SoloMessage[]) ?? [],
      character: toCharacterInfo(char),
      tokensUsed: (existing.tokens_used as number) ?? 0,
    };
  }

  return startSoloSession(characterId);
}

/**
 * Loads a specific solo session by ID. Used when resuming from the
 * "Continue chatting" carousel on /characters.
 */
export async function continueSoloSession(
  sessionId: string
): Promise<SessionResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { data: session } = await supabase
    .from("solo_sessions")
    .select("id, character_id, messages, tokens_used")
    .eq("id", sessionId)
    .eq("user_id", user.id)
    .single();

  if (!session) return { error: "Session not found" };

  const char = await resolveCharacter(supabase, session.character_id as string);
  if (!char) return { error: "Character not found" };

  const nsfwError = await nsfwGateError(user.id, char.is_nsfw);
  if (nsfwError) return { error: nsfwError };

  return {
    sessionId: session.id as string,
    messages: (session.messages as SoloMessage[]) ?? [],
    character: toCharacterInfo(char),
    tokensUsed: (session.tokens_used as number) ?? 0,
  };
}

/**
 * Appends a user message + AI response to a solo session. Builds the
 * full AI message array (system prompt + example-dialog priming +
 * scrubbed history), calls getProvider().generate(), persists both
 * turns to the JSONB, and enforces the 50-entry sliding cap.
 */
export async function appendSoloMessage(
  sessionId: string,
  content: string
): Promise<AppendResult> {
  if (typeof sessionId !== "string" || !/^[0-9a-f-]{36}$/i.test(sessionId)) return { error: "Invalid session" };
  if (typeof content !== "string" || content.length > 2000) return { error: "Message too long (2,000 characters max)" };
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const banCheck = await assertNotBanned(supabase);
  if ("error" in banCheck) return banCheck;

  if (!(await rateLimit(user.id))) {
    return { error: "Slow down. The director is thinking." };
  }

  const { data: session } = await supabase
    .from("solo_sessions")
    .select("id, character_id, messages, tokens_used, is_waiting")
    .eq("id", sessionId)
    .eq("user_id", user.id)
    .single();

  if (!session) return { error: "Session not found" };

  const char = await resolveCharacter(supabase, session.character_id as string);
  if (!char) return { error: "Character not found" };

  const nsfwError = await nsfwGateError(user.id, char.is_nsfw);
  if (nsfwError) return { error: nsfwError };

  /* S17/M8: waiting-room sessions are capped at 30 user messages so
     the free waiting-room chat doesn't become an unlimited AI
     substitute. Regular solo sessions keep the 50-entry cap. */
  const currentMsgs = (session.messages as SoloMessage[]) ?? [];
  const userMsgCount = currentMsgs.filter((m) => m.role === "user").length;
  if (session.is_waiting === true && userMsgCount >= WAITING_ROOM_MESSAGE_CAP) {
    return { error: "Waiting room limit reached — enter your match or start an AI scene" };
  }

  /* B5: apply the moderation gate + full PII redaction + injection
     scrub on solo input, matching the matched-chat pipeline in
     messages.ts. The character's own rating decides which policy
     applies: an NSFW character is one the viewer passed the NSFW age
     gate (nsfwGateError above) to open, so adult content in that scene
     is the product working. The categories that are refused regardless —
     sexual/minors first among them — do not consult this flag. */
  /* Adult framing needs BOTH an 18+ character and a viewer who is an
     opted-in adult right now (they may have switched 18+ off since). */
  const adultScene = char.is_nsfw && (await viewerCanSeeAdult());

  const verdict = await moderateText(content, {
    nsfwAllowed: adultScene,
    surface: "solo",
  });
  if (!verdict.allowed) return { error: verdict.reason };

  const scrubbed = sanitizeAndScrub(content);
  if (!scrubbed.trim()) {
    return { error: "Message empty after sanitization" };
  }
  const now = new Date().toISOString();

  const currentMessages = (session.messages as SoloMessage[]) ?? [];
  const userMessage: SoloMessage = { role: "user", content: scrubbed, created_at: now };
  const allMessages = [...currentMessages, userMessage];

/* Phase 8A: per-message token deduction from the caller's main
      wallet. The deduct_message_tokens RPC is service_role-only —
      called via the admin client. If the deduction returns NULL, the
      user is out of tokens and we return a paywall-triggering error.
      Waiting-room sessions (is_waiting=true) are free — skip the
      deduction so "free waiting-room chat" doesn't cost real tokens. */
  const admin = createAdminClient();

  if (session.is_waiting !== true) {
    const { data: deductData } = await admin.rpc("deduct_message_tokens", {
      p_user_id: user.id,
      p_amount: MESSAGE_TOKEN_COST,
    } as never);

    if (
      !deductData ||
      !Array.isArray(deductData) ||
      (deductData as unknown[]).length === 0
    ) {
      return { error: "Not enough tokens" };
    }
  }

  /* Phase 8A: use buildCharacterChatPrompt for solo character play
     instead of the matched-scene buildSystemPrompt. The new prompt
     builder uses the character's full_personality + backstory field
     instead of the "uncensored novel" wrapper. */
  const fullSystemPrompt = buildCharacterChatPrompt({
    name: char.name,
    short_description: char.short_description,
    full_personality: char.full_personality,
    backstory: char.backstory,
    tagline: char.tagline,
    tags: char.tags,
    first_message: char.first_message,
    age: char.age,
    is_nsfw: adultScene,
  });

  const aiMessages: AIMessage[] = [{ role: "system", content: fullSystemPrompt }];

  const exampleMessages = parseExampleDialog(char.example_dialog);
  for (const ex of exampleMessages) {
    aiMessages.push({ role: ex.role, content: ex.content });
  }

  /* Only the recent window goes to the model: bounded cost, and old
     injected text ages out. The opening line anchors the scene. */
  const HISTORY_WINDOW = 24;
  const recent = allMessages.slice(-HISTORY_WINDOW);
  if (allMessages.length > HISTORY_WINDOW && char.first_message) {
    /* Author text in the assistant role: scrub it like every other
       author field (buildCharacterChatPrompt / parseExampleDialog do). */
    aiMessages.push({ role: "assistant", content: scrubInjection(char.first_message).slice(0, 800) });
  }
  for (const m of recent) {
    if (m.role === "user") {
      aiMessages.push({ role: "user", content: sanitizeAndScrub(m.content) });
    } else {
      aiMessages.push({
        role: "assistant",
        content: m.notice ? stripBreakReminder(m.content) : m.content,
      });
    }
  }
  aiMessages.push({ role: "system", content: postHistoryReminder(adultScene, char.name) });

  const provider = await getProvider();
  const aiResult = await provider.generate(aiMessages, {
    maxTokens: 380,
    temperature: 0.9,
  });

  if ("error" in aiResult) {
    /* Refund the deducted tokens if AI generation failed. */
    if (session.is_waiting !== true) {
      await admin.rpc("add_tokens", {
        p_user_id: user.id,
        p_amount: MESSAGE_TOKEN_COST,
      } as never);
    }
    return { error: aiResult.error };
  }

  /* S11: sanitize AI output before storing.
     Scrub injection patterns + redact PII so the AI can't reflect them,
     then screen the result so a successful jailbreak still produces
     nothing publishable. */
  const aiText = await screenOutput(
    scrubInjection(sanitizeMessage(aiResult.content)),
    { nsfwAllowed: adultScene, surface: "solo_ai" }
  );

  /* SB 243: users not known to be adults get a break + "this is AI"
     notice at least every 3h of continuous chat. Unverified/unknown
     cohort counts as minor (same safe default as matchmaking). The
     notice rides inside the stored reply (flagged) so it shows now and
     after reload, and is stripped before history goes back to the model. */
  const { data: cohortRow } = await supabase
    .from("profiles")
    .select("age_cohort")
    .eq("id", user.id)
    .single();
  const knownAdult = (cohortRow as { age_cohort?: string | null } | null)?.age_cohort === "adult";
  const remind = !knownAdult && isBreakReminderDue(allMessages, Date.now());

  /* SB 243: a crisis disclosure always gets a fixed referral notice
     (all ages), whatever the model replied. Counted for the yearly
     report after the message is saved. */
  const crisis = verdict.crisis === true;

  let shown = aiText;
  if (crisis) shown = withCrisisReferral(shown);
  if (remind) shown = withBreakReminder(shown, char.name);
  const notice: PlatformNotice | undefined = remind
    ? BREAK_REMINDER_NOTICE
    : crisis
      ? CRISIS_REFERRAL_NOTICE
      : undefined;

  const aiMessage: SoloMessage = {
    role: "assistant",
    content: shown,
    created_at: new Date().toISOString(),
    ...(notice ? { notice } : {}),
  };

const estimatedTokens = provider.estimateTokens(aiText);

  /* M7 fix: atomically append the new messages (user + AI) to the
      JSONB array instead of replacing the entire column. The
      append_solo_messages SECURITY DEFINER RPC uses `messages ||
      p_new_messages` so concurrent calls can't lose messages. The
      tokens_used column is incremented by p_token_delta (not set
      absolutely) to avoid concurrent overwrites losing the count. */
  const { data: appendData, error: updateError } = await admin.rpc(
    "append_solo_messages",
    {
      p_session_id: sessionId,
      p_new_messages: [userMessage, aiMessage],
      p_token_delta: estimatedTokens,
    }
  );

  if (updateError || !appendData || !Array.isArray(appendData) || !appendData[0]?.success) {
    /* Refund the deducted tokens if persistence failed. */
    if (session.is_waiting !== true) {
      await admin.rpc("add_tokens", {
        p_user_id: user.id,
        p_amount: MESSAGE_TOKEN_COST,
      } as never);
    }
    return { error: "Failed to save message" };
  }

  if (crisis) await logCrisisReferral(admin, "solo");

  return {
    content: aiMessage.content,
    tokensUsed: estimatedTokens,
    ...(notice ? { notice } : {}),
  };
}

/**
 * Deletes a solo session. Called by the "Clear Chat" button on the
 * play page — the caller then starts a fresh session.
 */
export async function deleteSoloSession(sessionId: string): Promise<SimpleResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { error } = await supabase
    .from("solo_sessions")
    .delete()
    .eq("id", sessionId)
    .eq("user_id", user.id);

  if (error) return { error: "Failed to delete session" };

  return { success: true };
}

/**
 * Fetches the caller's most recent solo sessions across all
 * characters, with character name / avatar for the "Continue
 * chatting" carousel on /characters.
 */
export async function getRecentSessions(
  limit = 5
): Promise<RecentSessionsResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { data: sessions } = await supabase
    .from("solo_sessions")
    .select("id, character_id, messages, updated_at")
    .eq("user_id", user.id)
    .order("updated_at", { ascending: false })
    .limit(limit);

  if (!sessions) return { sessions: [] };

  const result: RecentSession[] = [];

  for (const s of sessions) {
    const char = await resolveCharacter(supabase, s.character_id as string);
    const msgs = (s.messages as SoloMessage[]) ?? [];
    const lastMsg = msgs[msgs.length - 1];

    result.push({
      id: s.id as string,
      character_id: s.character_id as string,
      character_name: char?.name ?? "Unknown",
      character_avatar_url: char?.avatar_url ?? null,
      message_count: msgs.length,
      last_message_preview: lastMsg?.content?.slice(0, 80) ?? "",
      updated_at: s.updated_at as string,
    });
  }

  return { sessions: result };
}

/**
 * Submits a thumbs-up / thumbs-down rating for a character. Upserts
 * on (character_id, user_id) so each user rates each character once.
 * The touch_connection_score trigger recalculates connection_score
 * automatically.
 */
export async function submitCharacterRating(
  characterId: string,
  liked: boolean
): Promise<SimpleResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  if (!(await rateLimit(user.id))) {
    return { error: "Slow down" };
  }

  const { error } = await supabase.from("character_ratings").upsert(
    {
      character_id: characterId,
      user_id: user.id,
      liked,
    },
    { onConflict: "character_id,user_id" }
  );

  if (error) return { error: "Failed to submit rating" };

  return { success: true };
}

/**
 * Swaps the opening greeting of a solo session to the next
 * alternate_greeting. Only allowed when the session has no user
 * messages yet (the opener is the only assistant turn).
 */
export async function regenerateGreeting(
  sessionId: string,
  greetingIndex: number
): Promise<RegenerateResult> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const { data: session } = await supabase
    .from("solo_sessions")
    .select("id, character_id, messages, tokens_used")
    .eq("id", sessionId)
    .eq("user_id", user.id)
    .single();

  if (!session) return { error: "Session not found" };

  const char = await resolveCharacter(supabase, session.character_id as string);
  if (!char) return { error: "Character not found" };

  if (char.alternate_greetings.length === 0) {
    return { error: "No alternate greetings available" };
  }

  const idx = greetingIndex % char.alternate_greetings.length;
  const greeting = char.alternate_greetings[idx];

  const currentMessages = (session.messages as SoloMessage[]) ?? [];
  const hasUserMessages = currentMessages.some((m) => m.role === "user");
  if (hasUserMessages) {
    return { error: "Can only regenerate greeting on an empty session" };
  }

  let newMessages: SoloMessage[];
  if (currentMessages.length > 0 && currentMessages[0].role === "assistant") {
    newMessages = [
      { role: "assistant", content: greeting, created_at: new Date().toISOString() },
      ...currentMessages.slice(1),
    ];
  } else {
    newMessages = [
      { role: "assistant", content: greeting, created_at: new Date().toISOString() },
      ...currentMessages,
    ];
  }

  /* Service role: clients can't write solo history (ownership was checked
     by the select above). Pass tokens_used unchanged. */
  const sessionTokens = (session.tokens_used as number) ?? 0;
  const { error } = await createAdminClient().rpc("update_solo_session", {
    p_session_id: sessionId,
    p_messages: newMessages,
    p_tokens_used: sessionTokens,
  });

  if (error) return { error: "Failed to update greeting" };

  return { success: true, greeting };
}
