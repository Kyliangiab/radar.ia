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

/** Crée la story 1-membre d'un article et l'y rattache. Renvoie son id, ou
 *  null (erreur loguée) si l'une des deux écritures échoue. */
async function createSoloStory(
  sb: SupabaseClient,
  articleId: string,
  title: string,
  sectorId: string,
  publishedAt: string,
): Promise<string | null> {
  const { data: story, error } = await sb
    .from("stories")
    .insert({
      sector_id: sectorId,
      title,
      source_count: 1,
      article_count: 1,
      first_seen_at: publishedAt,
      last_seen_at: publishedAt,
    })
    .select("id")
    .single();
  if (error || !story) {
    console.error(`✗ création story pour ${articleId} : ${error?.message ?? "aucune ligne"}`);
    return null;
  }
  const { error: upErr } = await sb.from("articles").update({ story_id: story.id }).eq("id", articleId);
  if (upErr) {
    console.error(`✗ rattachement story ${story.id} → ${articleId} : ${upErr.message}`);
    return null;
  }
  return story.id as string;
}

/**
 * Réparation en début d'ingest (idempotente) :
 *  · articles SANS story (écriture interrompue) → story 1-membre créée ;
 *  · articles SANS lien source → seulement COMPTÉS : invisibles du feed et
 *    impossibles à recâbler (source d'origine inconnue) — à investiguer.
 * Renvoie les compteurs pour le récap de run (jamais silencieux, T7).
 */
export async function repairOrphans(
  sb: SupabaseClient,
): Promise<{ storiesCreated: number; storyFailed: number; unlinked: number }> {
  const { data: noStory, error } = await sb
    .from("articles")
    .select("id, title, sector_id, published_at")
    .is("story_id", null)
    .limit(200);
  if (error) throw new Error(`repairOrphans (stories) : ${error.message}`);
  let storiesCreated = 0;
  let storyFailed = 0;
  for (const r of noStory ?? []) {
    const id = await createSoloStory(sb, r.id, r.title, r.sector_id ?? "tech", r.published_at);
    if (id) storiesCreated++;
    else storyFailed++;
  }
  // Anti-jointure PostgREST : articles dont l'embed article_sources est vide.
  const { count, error: cErr } = await sb
    .from("articles")
    .select("id, article_sources!left(article_id)", { count: "exact", head: true })
    .is("article_sources", null);
  if (cErr) throw new Error(`repairOrphans (liens) : ${cErr.message}`);
  return { storiesCreated, storyFailed, unlinked: count ?? 0 };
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
  if (error || !art) {
    console.error(`✗ upsert article « ${a.title.slice(0, 60)} » : ${error?.message ?? "aucune ligne"}`);
    return { articleId: null, ok: false };
  }
  const articleId = art.id as string;

  // Lien source (n:n) — remplace articles.source. Sans lui, l'article est
  // INVISIBLE (le feed joint en INNER) : un échec est une erreur, pas un détail.
  // L'article reste en base (orphelin) : `repairOrphans` le COMPTE et le
  // signale à chaque run (sa source d'origine n'est plus connue).
  const { error: linkErr } = await sb
    .from("article_sources")
    .upsert(
      { article_id: articleId, source_id: sourceId },
      { onConflict: "article_id,source_id" },
    );
  if (linkErr) {
    console.error(`✗ lien article_sources ${articleId} : ${linkErr.message}`);
    return { articleId: null, ok: false };
  }

  // Story 1-membre si l'article n'en a pas encore (clustering OFF). Sans story,
  // favoris/lu retombent sur l'id article → FK story_id violée en silence.
  if (!art.story_id) {
    const storyId = await createSoloStory(sb, articleId, a.title, e.category, a.publishedAt);
    if (!storyId) return { articleId: null, ok: false };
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
