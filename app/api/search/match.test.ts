/**
 * Contrat de la recherche v2 (route → RPC `match_articles`). Sans DB : on mocke
 * l'embedding, `@/lib/workspace` (périmètre de sources) et `supabase.rpc` pour
 * capturer les paramètres et vérifier le mapping des lignes v2.
 *
 * Prouve : (1) signature `filter_sector` ; (2) `filter_source_ids` = périmètre
 * du workspace → une source EN PAUSE (absente de subscribedSourceIds) ne peut
 * pas remonter en recherche (cohérence #8 côté search, pas juste feed) ;
 * (3) mapping uuid/story/source. Le DISTINCT ON + la clause exists sont dans le
 * SQL (0012), exercés au cutover local.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  let rpcArgs: any = null;
  const rows = [
    {
      id: "11111111-1111-1111-1111-111111111111",
      story_id: "22222222-2222-2222-2222-222222222222",
      source: "Le Monde IA",
      source_count: 2,
      title: "Une IA",
      url: "https://x/ia",
      published_at: "2026-01-01T00:00:00Z",
      sector_id: "data",
      snippet: "…",
      summary: "résumé",
      why_it_matters: "pertinent",
      similarity: 0.87,
    },
  ];
  const client = {
    rpc: async (name: string, args: any) => {
      rpcArgs = { name, args };
      return { data: rows, error: null };
    },
    auth: { getUser: async () => ({ data: { user: { id: "u1" } } }) },
  };
  return { client, getArgs: () => rpcArgs, reset: () => (rpcArgs = null) };
});

vi.mock("@/lib/supabase", () => ({ getSupabase: () => h.client }));
vi.mock("@/lib/embeddings", () => ({ embedQuery: async () => new Array(768).fill(0.01) }));
vi.mock("@/lib/sources", () => ({ computeHeat: () => 42 }));
// Périmètre : la source active est abonnée ; la source en pause n'est PAS dans
// subscribedSourceIds → on prouve qu'elle ne peut pas passer par la recherche.
vi.mock("@/lib/workspace", () => ({
  resolvePersonalWorkspace: async () => "ws1",
  subscribedSourceIds: async () => ["s-active"], // 's-paused' absente exprès
  curatedSourceIds: async () => ["s-curated"],
}));

import { POST } from "./route";

const call = (body: unknown, bearer?: string) =>
  POST(
    new Request("http://t/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }),
  );

describe("POST /api/search — RPC match_articles v2 + scoping pause", () => {
  beforeEach(() => h.reset());

  it("avec session : filter_source_ids = sources abonnées (pause exclue) + mapping v2", async () => {
    const res = await call({ query: "ia", category: "data" }, "tok");
    const json = await res.json();
    expect(h.getArgs().name).toBe("match_articles");
    expect(h.getArgs().args.filter_sector).toBe("data");
    expect(h.getArgs().args.match_count).toBe(24);
    // Cœur du fix #8 côté recherche : seules les sources abonnées non-pausées.
    expect(h.getArgs().args.filter_source_ids).toEqual(["s-active"]);
    const a = json.articles[0];
    expect(a.category).toBe("data");
    expect(a.source).toBe("Le Monde IA");
    expect(a.storyId).toBe("22222222-2222-2222-2222-222222222222");
    expect(a.sourceCount).toBe(2);
    expect(a.similarity).toBeCloseTo(0.87);
  });

  it("sans session : périmètre = curatées actives", async () => {
    await call({ query: "cloud", category: "all" });
    expect(h.getArgs().args.filter_sector).toBeNull();
    expect(h.getArgs().args.filter_source_ids).toEqual(["s-curated"]);
  });

  it("requête vide → pas d'appel RPC, résultats vides", async () => {
    const res = await call({ query: "  ", category: "all" });
    const json = await res.json();
    expect(h.getArgs()).toBeNull();
    expect(json.articles).toEqual([]);
  });
});
