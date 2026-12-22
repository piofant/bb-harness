import { z } from "zod";
export const preferencesSchema = z
  .object({
    language: z.enum(["ru", "en"]),
    enabled: z.boolean(),
    chatEnabled: z.boolean(),
    richReplies: z.boolean(),
    confirmNewChat: z.boolean().optional(),
    layout: z.enum(["topics", "single"]).optional(),
    doneOnlyMine: z.boolean().optional(),
    pinnedChat: z.boolean().optional(),
    extraUsers: z.string().max(500).optional(),
    deleteTopics: z.boolean(),
    hideWithFolders: z.boolean(),
    reportMode: z.enum(["full", "summary"]),
    summaryProvider: z.string().max(120),
    summaryModel: z.string().max(250),
    summaryReasoning: z.string().max(40),
    summaryServiceTier: z.string().max(40),
    timeZone: z.string().max(64),
    smsTopic: z.boolean(),
    companionDir: z.string().max(500),
    appUrl: z
      .string()
      .url()
      .refine((v) => new URL(v).protocol === "https:", "https_required"),
  })
  .strict();
/** «Доп. пользователи»: Telegram ids separated by commas or spaces; anything else is dropped. */
export function parseExtraUsers(value: unknown): number[] {
  if (typeof value !== "string") return [];
  return [
    ...new Set(
      value
        .split(/[\s,;]+/)
        .filter((x) => /^\d{1,15}$/.test(x))
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    ),
  ];
}
export const diagnosisSchema = z.object({
  valid: z.boolean(),
  sameBot: z.boolean(),
  username: z.string(),
  topics: z.boolean(),
  userTopics: z.boolean(),
  webhook: z.boolean(),
  error: z.string().nullable(),
});
export type Diagnosis = z.infer<typeof diagnosisSchema>;
export async function diagnose(
  token: string,
  request: typeof fetch = fetch,
  expectedBot?: number,
  /** The Bot API the bot works through: the cloud or a local server. */
  base = "https://api.telegram.org",
): Promise<Diagnosis> {
  const d: Diagnosis = {
    valid: false,
    sameBot: false,
    username: "",
    topics: false,
    userTopics: false,
    webhook: false,
    error: null,
  };
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token))
    return { ...d, error: "invalid_token" };
  async function call(method: string) {
    try {
      const r = await request(
        `${base}/bot${token}/${method}`,
        { method: "POST", signal: AbortSignal.timeout(15000) },
      );
      const data = (await r.json()) as any;
      if (!data.ok) throw 0;
      return data.result;
    } catch {
      throw new Error("telegram_check_failed");
    }
  }
  try {
    const me = await call("getMe");
    d.valid = true;
    d.sameBot = !expectedBot || me.id === expectedBot;
    d.username = String(me.username ?? "");
    d.topics = me.has_topics_enabled === true;
    d.userTopics = me.allows_users_to_create_topics === true;
    const wh = await call("getWebhookInfo");
    d.webhook = Boolean(wh.url);
  } catch {
    d.error = "telegram_check_failed";
  }
  return d;
}
