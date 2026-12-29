import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { groqJSON, getAiStats, resetAiStats, isDailyQuota429, _resetQuotaBreaker, type GroqError } from "./ai";

// Message RÉEL renvoyé par Groq le 2026-12-29 (free tier).
const RPD_BODY = JSON.stringify({
  error: {
    message:
      "Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` " +
      "on requests per day (RPD): Limit 100, Used 100, Requested 1. Please try again in 14m24s.",
  },
});
const TPM_BODY = JSON.stringify({ error: { message: "Rate limit reached ... on tokens per minute (TPM): Limit 8000" } });

const res = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });
const okRes = () => res(200, JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));

describe("Groq — coupe-circuit quota journalier", () => {
  beforeEach(() => {
    process.env.GROQ_API_KEY = "test";
    resetAiStats();
    _resetQuotaBreaker();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reconnaît le plafond journalier, pas le débit par minute", () => {
    expect(isDailyQuota429(RPD_BODY)).toBe(true);
    expect(isDailyQuota429(TPM_BODY)).toBe(false);
  });

  it("quota journalier : AUCUN retry, puis les appels suivants ne touchent plus le réseau", async () => {
    const fetchMock = vi.fn(async () => res(429, RPD_BODY, { "retry-after": "864" }));
    vi.stubGlobal("fetch", fetchMock);

    const e1 = (await groqJSON({ system: "s", user: "u" }).catch((e: unknown) => e)) as GroqError;
    expect(e1.groqFailure).toBe("rate429"); // → pending SANS tentative consommée
    expect(fetchMock).toHaveBeenCalledTimes(1); // pas 5 (1 + 4 retries)

    await groqJSON({ system: "s", user: "u" }).catch(() => {});
    await groqJSON({ system: "s", user: "u" }).catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(1); // coupe-circuit : 0 appel réseau de plus

    const st = getAiStats();
    expect(st.quotaSkipped).toBe(2);
    expect(st.dailyQuotaHit).toBe("openai/gpt-oss-20b");
  });

  it("le blocage est PAR MODÈLE : le modèle smart reste utilisable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => res(429, RPD_BODY, { "retry-after": "864" })));
    await groqJSON({ system: "s", user: "u", model: "openai/gpt-oss-20b" }).catch(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => okRes()));
    await expect(groqJSON({ system: "s", user: "u", model: "openai/gpt-oss-120b" })).resolves.toEqual({ ok: true });
  });

  it("débit par minute (TPM) : on garde le retry existant", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(res(429, TPM_BODY, { "retry-after": "0" }))
      .mockResolvedValueOnce(okRes());
    vi.stubGlobal("fetch", fetchMock);
    await expect(groqJSON({ system: "s", user: "u" })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
