/**
 * Tests unitaires de l'enrichissement (vitest) : parsing pur + machine à états
 * ADR-0005. Aucune fonction réseau exercée.
 */
import { describe, it, expect } from "vitest";
import { parseEnrichment, decideOutcome } from "./enrich";

describe("parseEnrichment", () => {
  it("mappe un JSON valide (VO à null, ADR-0002)", () => {
    const e = parseEnrichment(
      {
        category: "data",
        summary: "Un résumé.",
        points: ["a", "b", "c", "d"],
        pullquote: "Une punchline",
        whyItMatters: "Pertinent.",
      },
      "tech",
    );
    expect(e.category).toBe("data");
    expect(e.summary).toBe("Un résumé.");
    expect(e.keyPoints).toEqual(["a", "b", "c"]); // arr3 : max 3
    expect(e.pullquote).toBe("Une punchline");
    expect(e.summaryOrig).toBeNull();
    expect(e.keyPointsOrig).toBeNull();
    expect(e.failReason).toBe("none");
  });

  it("catégorie invalide → fallback", () => {
    const e = parseEnrichment({ category: "sport" as never, summary: "x" }, "biz");
    expect(e.category).toBe("biz");
  });

  it("points non-tableau → keyPoints null", () => {
    const e = parseEnrichment({ category: "tech", points: "pas un tableau" }, "tech");
    expect(e.keyPoints).toBeNull();
  });

  it("parsed=null (pas de clé Groq) → failReason 'config', champs null", () => {
    const e = parseEnrichment(null, "ux");
    expect(e.category).toBe("ux");
    expect(e.summary).toBeNull();
    expect(e.failReason).toBe("config");
  });
});

describe("decideOutcome (machine à états ADR-0005)", () => {
  it("succès → ok, attempts inchangé", () => {
    expect(decideOutcome("résumé", "none", 1)).toEqual({ ok: true, attempts: 1, status: "ok" });
  });

  it("échec parse depuis 0 → pending, attempts 1", () => {
    expect(decideOutcome(null, "parse", 0)).toEqual({ ok: false, attempts: 1, status: "pending" });
  });

  it("échec http depuis 2 → failed (attempts 3)", () => {
    expect(decideOutcome(null, "http", 2)).toEqual({ ok: false, attempts: 3, status: "failed" });
  });

  it("429 ne consomme PAS de tentative (depuis 2 → reste pending 2)", () => {
    expect(decideOutcome(null, "rate429", 2)).toEqual({
      ok: false,
      attempts: 2,
      status: "pending",
    });
  });

  it("résumé fait d'espaces → traité comme échec", () => {
    expect(decideOutcome("   ", "none", 0)).toEqual({ ok: false, attempts: 1, status: "pending" });
  });
});

// ── Enrichissement PAR LOTS ──
import { parseBatchEnrichment, enrichOutcomesBatched } from "./enrich";
import { resetAiStats, _resetQuotaBreaker } from "./ai";
import { afterEach, beforeEach, vi } from "vitest";
import type { Article } from "./types";

const item = (i: number, extra: { summary?: string } = {}) => ({
  i, category: "data" as const, summary: `résumé ${i}`, points: ["a", "b", "c"], pullquote: "p", whyItMatters: "w", ...extra,
});

describe("parseBatchEnrichment (réponse d'un lot)", () => {
  it("aligne par `i`, même si le modèle renvoie dans le désordre", () => {
    const es = parseBatchEnrichment({ items: [item(2), item(1)] }, ["tech", "tech"]);
    expect(es.map((e) => e.summary)).toEqual(["résumé 1", "résumé 2"]);
    expect(es.every((e) => e.failReason === "none")).toBe(true);
  });

  it("réponse PARTIELLE : seul l'article manquant échoue (parse), pas tout le lot", () => {
    const es = parseBatchEnrichment({ items: [item(1), item(3)] }, ["tech", "biz", "ux"]);
    expect(es[0].failReason).toBe("none");
    expect(es[1]).toMatchObject({ failReason: "parse", summary: null, category: "biz" }); // repli = rubrique source
    expect(es[2].failReason).toBe("none");
  });

  it("résumé vide, `i` hors bornes ou en doublon → ignorés proprement", () => {
    const es = parseBatchEnrichment(
      { items: [item(1, { summary: "  " }), item(9), item(2), item(2, { summary: "doublon" })] },
      ["tech", "tech"],
    );
    expect(es[0].failReason).toBe("parse");
    expect(es[1].summary).toBe("résumé 2"); // le premier `i=2` gagne
  });

  it("items absent / pas un tableau → tout le lot en parse", () => {
    expect(parseBatchEnrichment({ items: "x" as never }, ["tech"])[0].failReason).toBe("parse");
    expect(parseBatchEnrichment({}, ["tech"])[0].failReason).toBe("parse");
  });
});

const art = (n: number): Article =>
  ({ id: `a${n}`, title: `Titre ${n}`, url: `https://x/${n}`, source: "S", points: 0, comments: 0,
     publishedAt: "2026-12-29T00:00:00Z", category: "tech", tags: [], heat: 0 }) as Article;

// Faux Groq : répond pour chaque article reçu ("[n] …") sauf ceux listés dans `skip`.
function groqAnswering(skip: number[] = []) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const user = JSON.parse(String(init.body)).messages[1].content as string;
    const ns = Array.from(user.matchAll(/^\[(\d+)\]/gm)).map((m) => Number(m[1]));
    const items = ns.filter((n) => !skip.includes(n)).map((n) => item(n));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
  });
}

describe("enrichOutcomesBatched (lots séquentiels + machine à états)", () => {
  beforeEach(() => {
    process.env.GROQ_API_KEY = "test";
    process.env.ENRICH_BATCH_SIZE = "8";
    resetAiStats();
    _resetQuotaBreaker();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.ENRICH_BATCH_SIZE;
  });

  it("20 articles → 3 requêtes (8+8+4), sortie alignée sur l'entrée", async () => {
    const f = groqAnswering();
    vi.stubGlobal("fetch", f);
    const out = await enrichOutcomesBatched(Array.from({ length: 20 }, (_, k) => ({ a: art(k), prior: 0 })));
    expect(f).toHaveBeenCalledTimes(3);
    expect(out).toHaveLength(20);
    expect(out.every((o) => o.status === "ok")).toBe(true);
  });

  it("article oublié par le modèle → pending + 1 tentative, les autres ok", async () => {
    vi.stubGlobal("fetch", groqAnswering([2]));
    const out = await enrichOutcomesBatched([0, 1, 2].map((k) => ({ a: art(k), prior: 0 })));
    expect(out.map((o) => o.status)).toEqual(["ok", "pending", "ok"]);
    expect(out[1].attempts).toBe(1);
  });

  it("quota journalier : tout le lot reste pending SANS tentative consommée", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response('{"error":{"message":"... requests per day (RPD): Limit 100"}}', {
          status: 429, headers: { "retry-after": "864" },
        }),
      ),
    );
    const out = await enrichOutcomesBatched([0, 1].map((k) => ({ a: art(k), prior: 2 })));
    expect(out.map((o) => [o.status, o.attempts])).toEqual([["pending", 2], ["pending", 2]]);
  });
});
