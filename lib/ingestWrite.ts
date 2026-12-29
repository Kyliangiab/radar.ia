import type { SupabaseClient } from "@supabase/supabase-js";
import type { Article } from "./types";
import type { Enrichment } from "./enrich";
import { canonicalUrl } from "./url";

// Budget de caractères (URL-encodés) par requête `in.(…)`. PostgREST passe le
// filtre dans l'URL : 80 URLs ≈ 11 000 car. → 414 « URI too long » (constaté
// 2026-12-29). Marge large sous les ~8 Ko usuels des proxys.
const IN_FILTER_BUDGET = 4000;

/**
 * Lignes `articles` déjà présentes pour ces URL canoniques, par lots bornés en
 * LONGUEUR (pas en nombre : les URL varient de 40 à 300 car.). Lève sur la
 * moindre erreur : un lookup raté qui renverrait [] ferait passer tout le
 * corpus pour « nouveau » → ré-enrichissement + écrasement d'articles `ok`
 * (bug du 2026-12-29, jamais plus silencieux).
 */
export async function findExistingByCanonical<T>(
  sb: SupabaseClient,
  urls: string[],
  columns: string,
): Promise<T[]> {
  const batches: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const u of urls) {
    const l = encodeURIComponent(u).length + 3; // guillemets + virgule
    if (cur.length && len + l > IN_FILTER_BUDGET) {
      batches.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(u);
    len += l;
  }
  if (cur.length) batches.push(cur);

  const out: T[] = [];
  for (const batch of batches) {
    const { data, error } = await sb.from("articles").select(columns).in("url_canonical", batch);
    if (error) throw new Error(`lookup url_canonical KO : ${error.message}`);
    out.push(...((data ?? []) as T[]));
  }
  return out;
}

/**
 * Écriture d'un article dans le schéma v2 (E). SEULE voie d'insertion du corpus,
 * partagée par le cron (`scripts/ingest.ts`) et l'ajout de flux perso
 * (`/api/sources`). Garantit les invariants v2 :
 *  1. Dédoublonnage sur `url_canonical` (unique) — jamais onConflict:"id" (T4).
 *  2. Lien article→source via `article_sources` (n:n) — plus AUCUNE colonne
 *     `articles.source` (fin du matching par nom, fix #8).
 *  3. Une story 1-membre par nouvel article (clustering OFF, foundation-first) ;
 *     le merge multi-sources viendra après calibration (ADR-0003).
 *  4. `sector_id` = `e.category` (mêmes 4 valeurs en foundation) ; `heat`,
 *     `points/comments/tags` : voir plus bas.
 *
 * `embed` : fonction d'embedding (locale en cron, hébergée en route) ; null pour
 * sauter (best-effort — un embed raté laisse l'article visible mais non
 * cherchable). N'embed que si `ok` (rien à indexer tant que non enrichi).
 *
 * Renvoie l'id v2 (uuid) de l'article, ou null si l'upsert a échoué.
 */
export async function persistArticle(
  sb: SupabaseClient,
  a: Article,
  e: Enrichment,
  status: string,
  attempts: number,
  sourceId: string,
  embed: ((text: string) => Promise<number[]>) | null,
): Promise<{ articleId: string | null; ok: boolean }> {
  const canon = canonicalUrl(a.url);
  const ok = status === "ok";
  const nowIso = new Date().toISOString();

  const row = {
    url: a.url,
    url_canonical: canon,
    title: a.title,
    author: a.author ?? null,
    published_at: a.publishedAt,
    snippet: a.snippet ?? null,
    image: a.image ?? null,
    // Signal secondaire conservé (RSS sans votes → null, pas 0 factice).
    points: a.points ? a.points : null,
    comments: a.comments ? a.comments : null,
    tags: a.tags?.length ? a.tags : null,
    sector_id: e.category, // sector = ex-category (4 valeurs identiques)
    summary: e.summary,
    key_points: e.keyPoints,
    pullquote: e.pullquote,
    why_it_matters: e.whyItMatters,
    enrich_status: status,
    enrich_attempts: attempts,
    enriched_at: ok ? nowIso : null,
    fetched_at: nowIso,
  };

  // Ligne AVANT tout (FK article_sources/embeddings → articles). Dédup url_canonical.
  const { data: art, error } = await sb
    .from("articles")
    .upsert(row, { onConflict: "url_canonical" })
    .select("id, story_id")
    .single();
  if (error || !art) return { articleId: null, ok: false };
  const articleId = art.id as string;

  // Lien source (n:n) — remplace articles.source.
  await sb
    .from("article_sources")
    .upsert(
      { article_id: articleId, source_id: sourceId },
      { onConflict: "article_id,source_id" },
    );

  // Story 1-membre si l'article n'en a pas encore (clustering OFF).
  if (!art.story_id) {
    const { data: story } = await sb
      .from("stories")
      .insert({
        sector_id: e.category,
        title: a.title,
        source_count: 1,
        article_count: 1,
        first_seen_at: a.publishedAt,
        last_seen_at: a.publishedAt,
      })
      .select("id")
      .single();
    if (story) await sb.from("articles").update({ story_id: story.id }).eq("id", articleId);
  }

  // Embedding (best-effort) — uniquement pour les articles servis (`ok`).
  if (ok && embed) {
    try {
      const v = await embed([a.title, a.snippet].filter(Boolean).join(". "));
      await sb
        .from("article_embeddings")
        .upsert({ article_id: articleId, embedding: v }, { onConflict: "article_id" });
    } catch {
      /* embed best-effort : article visible, non cherchable jusqu'à re-embed */
    }
  }

  return { articleId, ok };
}
