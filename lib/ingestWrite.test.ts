import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { findExistingByCanonical } from "./ingestWrite";

// Faux client : enregistre la taille de chaque lot `.in()` ; `fail` → erreur PostgREST.
function fakeSb(known: Set<string>, fail = false) {
  const batches: string[][] = [];
  const sb = {
    from: () => ({
      select: () => ({
        in: async (_c: string, urls: string[]) => {
          batches.push(urls);
          return fail
            ? { data: null, error: { message: "URI too long" } }
            : { data: urls.filter((u) => known.has(u)).map((u) => ({ url_canonical: u })), error: null };
        },
      }),
    }),
  } as unknown as SupabaseClient;
  return { sb, batches };
}

const urls = Array.from({ length: 80 }, (_, i) => `https://exemple.fr/actualites/2026/12/un-titre-assez-long-${i}`);

describe("findExistingByCanonical — lookup par lots (fix 414)", () => {
  it("découpe en lots bornés en longueur et retrouve toutes les existantes", async () => {
    const { sb, batches } = fakeSb(new Set(urls));
    const rows = await findExistingByCanonical<{ url_canonical: string }>(sb, urls, "url_canonical");
    expect(rows).toHaveLength(80);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) {
      const len = b.reduce((n, u) => n + encodeURIComponent(u).length + 3, 0);
      expect(len).toBeLessThanOrEqual(4000);
    }
  });

  it("LÈVE sur erreur au lieu de renvoyer [] (sinon tout passe pour nouveau)", async () => {
    const { sb } = fakeSb(new Set(), true);
    await expect(findExistingByCanonical(sb, urls, "url_canonical")).rejects.toThrow(/URI too long/);
  });

  it("liste vide → aucun appel", async () => {
    const { sb, batches } = fakeSb(new Set());
    expect(await findExistingByCanonical(sb, [], "url_canonical")).toEqual([]);
    expect(batches).toHaveLength(0);
  });
});
