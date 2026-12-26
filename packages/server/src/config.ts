// Bun auto-loads .env from the process cwd (packages/server); also load the repo-root .env
if (!process.env.FREECODE_DOTENV_LOADED && !process.env.TUISEARCH_DOTENV_LOADED) {
  let dir = new URL("../..", import.meta.url);
  for (let i = 0; i < 3; i++) {
    const file = new URL(".env", dir);
    if (await Bun.file(file).exists()) {
      const text = await Bun.file(file).text();
      for (const line of text.split(/\n/)) {
        const m = line.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
        if (!m) continue;
        const key = m[1];
        if (process.env[key] === undefined) process.env[key] = m[2].replace(/^["']|["']$/g, "");
      }
      break;
    }
    dir = new URL("..", dir);
  }
  process.env.FREECODE_DOTENV_LOADED = "1";
  process.env.TUISEARCH_DOTENV_LOADED = "1";
}

// FREECODE_* is the public env prefix; mirror it onto the legacy TUISEARCH_*
// names every internal module still reads, so both spellings work.
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith("FREECODE_") || value === undefined) continue;
  const legacy = `TUISEARCH_${key.slice("FREECODE_".length)}`;
  if (process.env[legacy] === undefined) process.env[legacy] = value;
}

/** Read FREECODE_<NAME> first, falling back to legacy TUISEARCH_<NAME>, then the default. */
const str = (k: string, d: string = ""): string => {
  const modern = k.startsWith("TUISEARCH_") ? `FREECODE_${k.slice("TUISEARCH_".length)}` : k;
  return process.env[modern] ?? process.env[k] ?? d;
};

export const config = {
  dbUrl: str("TUISEARCH_DB_URL", "postgres://freecode:freecode@localhost:15432/freecode"),
  port: Number(str("TUISEARCH_PORT", "4876")),
  groqKey: str("GROQ_API_KEY", ""),
  groqModel: str("TUISEARCH_GROQ_MODEL", "openai/gpt-oss-120b"),
  groqBaseUrl: str("GROQ_BASE_URL", "https://api.groq.com/openai/v1"),
  freeLlmBaseUrl: str("TUISEARCH_FREE_LLM_BASE_URL", ""),
  freeLlmKey: str("TUISEARCH_FREE_LLM_KEY", ""),
  freeLlmModel: str("TUISEARCH_FREE_LLM_MODEL", ""),
  embeddingProvider: (str("TUISEARCH_EMBEDDING", "hash") as "hash" | "local"),
  groqTemperature: Number(str("TUISEARCH_GROQ_TEMPERATURE", "0.2")),
  groqMaxCompletionTokens: Number(str("TUISEARCH_GROQ_MAX_COMPLETION_TOKENS", "12288")),
  groqReasoningEffort: (str("TUISEARCH_GROQ_REASONING_EFFORT", "low") as "minimal" | "low" | "medium" | "high"),
  embeddingModel: str("TUISEARCH_EMBEDDING_MODEL", "Xenova/all-MiniLM-L6-v2"),
  maxFileSizeBytes: 20 * 1024 * 1024,
  chunkTargetChars: 800,
  chunkOverlapChars: 100,
  agentMaxSteps: Number(str("TUISEARCH_AGENT_MAX_STEPS", "20")),
  // Token-lean defaults: every step re-sends system prompt + tool specs + history,
  // so these caps are multipliers on cost. Raise them only for giant repos.
  codingMaxSteps: Number(str("TUISEARCH_CODING_MAX_STEPS", "100")),
  codingContextChars: Number(str("TUISEARCH_CODING_CONTEXT_CHARS", "160000")),
  codingToolOutputChars: Number(str("TUISEARCH_CODING_TOOL_OUTPUT_CHARS", "6000")),
  perchanceTimeoutMs: Number(str("TUISEARCH_PERCHANCE_TIMEOUT_MS", "150000")),
  // Total wait budget for transient provider capacity/overload retries (429/5xx)
  // in the generic OpenAI-compatible path. Default 30 minutes: gateway 502/503/504/524
  // outages should retry automatically instead of ending the turn. Daily quota
  // refusals always fail fast regardless of this budget. Override with
  // FREECODE_PROVIDER_RETRY_WAIT_MS (or legacy TUISEARCH_PROVIDER_RETRY_WAIT_MS).
  providerRetryWaitMs: Number(str("TUISEARCH_PROVIDER_RETRY_WAIT_MS", "1800000")),
  providerMaxRetries: Number(str("TUISEARCH_PROVIDER_MAX_RETRIES", "120")),
  codingBashTimeoutMs: Number(str("TUISEARCH_CODING_BASH_TIMEOUT_MS", "120000")),
  codingApprovalTimeoutMs: Number(str("TUISEARCH_CODING_APPROVAL_TIMEOUT_MS", "120000")),
  codingPermissionsFile: str("TUISEARCH_CODING_PERMISSIONS_FILE", ""),
  codingSessionsDir: str("TUISEARCH_CODING_SESSIONS_DIR", ""),
  groqFallbacks: str("TUISEARCH_GROQ_FALLBACKS", "openai/gpt-oss-120b,openai/gpt-oss-20b")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean),
  retrievalK: 6,
} as const;

export const EMBEDDING_DIM = 384;
