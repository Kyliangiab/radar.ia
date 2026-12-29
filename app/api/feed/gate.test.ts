/**
 * Tests du feed v2 (schema-v2) sans DB réelle : on mocke `@/lib/supabase` avec
 * un query-builder chaînable qui (a) APPLIQUE les filtres `.eq` sur les lignes
 * (comportemental) et (b) enregistre les appels `.eq`/`.in`. On prouve :
 *  1. Le gate ADR-0005 : `enrich_status='ok'` toujours appliqué.
 *  2. Fix #8 : une source EN PAUSE est exclue du périmètre → son id n'atteint
 *     jamais le filtre `.in("article_sources.source_id", …)` du feed.
 *  3. Le NOM de source est exposé via la jointure article_sources→sources
 *     (sinon "N art. dans le fil" de SourcesView retombe à 0).
 *  4. Avec une base, JAMAIS de repli live (articles bruts non enrichis) : base
 *     vide → liste vide ; erreur de requête → 500 explicite, pas avalée.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

type Call = [string, string, unknown];

const h = vi.hoisted(() => {
  const calls: Call[] = [];
  // Données par table. workspace_sources : une source active + une EN PAUSE.
  const tables: Record<string, any[]> = {
    memberships: [{ user_id: "session-uid", workspace_id: "ws1" }],
    workspace_sources: [
      { workspace_id: "ws1", source_id: "s-active", paused: false },
      { workspace_id: "ws1", source_id: "s-paused", paused: true },
    ],
    articles: [
      {
        id: "a1",
        title: "Titre",
        url: "https://x/a",
        sector_id: "tech",
        enrich_status: "ok",
        published_at: "2026-01-01T00:00:00Z",
        points: 0,
        comments: 0,
        story_id: "st1",
        article_sources: [{ source_id: "s-active", sources: { name: "Active Source" } }],
        stories: { source_count: 1 },
      },
    ],
  };
  let user: { id: string } | null = null;
  // Tables vidées / en erreur pour un test donné (restaurées par reset()).
  const empty = new Set<string>();
  const failing = new Set<string>();

  const builder = (table: string) => {
    const eqs: Array<[string, unknown]> = [];
    const rows = () =>
      (empty.has(table) ? [] : tables[table] ?? []).filter((row) =>
        eqs.every(([c, v]) => (c in row ? row[c] === v : true)),
      );
    const result = () =>
      failing.has(table)
        ? { data: null, error: { message: `boom ${table}` } }
        : { data: rows(), error: null };
    const b: any = {
      select: () => b,
      order: () => b,
      is: () => b,
      limit: () => b, // chaînable ET thenable (voir then) → sert de terminal aussi
      eq: (c: string, v: unknown) => {
        calls.push(["eq", c, v]);
        eqs.push([c, v]);
        return b;
      },
      in: (c: string, v: unknown) => {
        calls.push(["in", c, v]);
        return b;
      },
      not: (c: string, op: string, v: unknown) => {
        calls.push(["not", `${c}.${op}`, v]);
        return b;
      },
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      single: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (r: ReturnType<typeof result>) => unknown) => resolve(result()),
    };
    return b;
  };
  const client = {
    from: (t: string) => builder(t),
    // RPC atomique de provisionnement (0012) : renvoie le workspace du membership.
    rpc: async (fn: string, args: { p_user_id: string }) => {
      calls.push(["rpc", fn, args]);
      const m = tables.memberships.find((r) => r.user_id === args.p_user_id);
      return { data: m?.workspace_id ?? null, error: null };
    },
    auth: { getUser: async () => ({ data: { user } }) },
  };
  return {
    calls,
    client,
    setUser: (u: { id: string } | null) => (user = u),
    empty,
    failing,
    getFeed: vi.fn(async () => [{ id: "live-brut" }]),
    reset: () => {
      calls.length = 0;
      user = null;
      empty.clear();
      failing.clear();
    },
  };
});

vi.mock("@/lib/supabase", () => ({ getSupabase: () => h.client }));
vi.mock("@/lib/sources", () => ({ getFeed: h.getFeed, computeHeat: () => 0 }));

import { GET } from "./route";

describe("GET /api/feed — gate + workspace + fix #8 (schema-v2)", () => {
  beforeEach(() => {
    h.reset();
    h.getFeed.mockClear();
  });

  it("applique toujours enrich_status='ok' (gate ADR-0005)", async () => {
    h.setUser({ id: "session-uid" });
    await GET(new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }));
    expect(h.calls).toContainEqual(["eq", "enrich_status", "ok"]);
  });

  it("fix #8 : une source EN PAUSE est exclue du périmètre du feed", async () => {
    h.setUser({ id: "session-uid" });
    await GET(new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }));
    // Le feed filtre par les sources abonnées ET actives → seulement 's-active'.
    const inCall = h.calls.find((c) => c[0] === "in" && c[1] === "article_sources.source_id");
    expect(inCall).toBeTruthy();
    expect(inCall![2]).toEqual(["s-active"]); // 's-paused' ABSENT → ses articles ne peuvent pas être servis
  });

  it("expose le NOM de source via la jointure (SourcesView compte par nom)", async () => {
    h.setUser({ id: "session-uid" });
    const res = await GET(
      new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }),
    );
    const json = await res.json();
    expect(json.source).toBe("db");
    expect(json.articles[0].source).toBe("Active Source");
    expect(json.workspaceId).toBe("ws1");
  });

  it("base vide (après db reset) → liste vide, PAS de repli live non enrichi", async () => {
    h.setUser({ id: "session-uid" });
    h.empty.add("articles");
    const res = await GET(
      new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }),
    );
    const json = await res.json();
    expect(h.getFeed).not.toHaveBeenCalled();
    expect(json.source).toBe("db");
    expect(json.articles).toEqual([]);
    expect(json.workspaceId).toBe("ws1"); // favoris/lu restent possibles
  });

  it("erreur de requête → 500 explicite, jamais masquée par un repli live", async () => {
    h.setUser({ id: "session-uid" });
    h.failing.add("articles");
    const res = await GET(
      new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }),
    );
    expect(res.status).toBe(500);
    expect(h.getFeed).not.toHaveBeenCalled();
    expect((await res.json()).error).toBe("feed_failed");
  });

  it("résout le workspace via la RPC atomique (plus d'inserts JS séparés)", async () => {
    h.setUser({ id: "session-uid" });
    await GET(new Request("http://t/api/feed?category=all", { headers: { Authorization: "Bearer tok" } }));
    expect(h.calls).toContainEqual(["rpc", "ensure_personal_workspace", { p_user_id: "session-uid" }]);
  });
});
