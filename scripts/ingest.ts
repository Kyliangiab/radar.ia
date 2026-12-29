/**
 * Pipeline d'ingestion — LA commande qui auto-alimente la plateforme.
 *   npm run ingest
 * Étapes : collecte (sources actives en DB, large) → dédoublonnage → enrichissement
 * IA concurrent (domaine + résumé + pourquoi) → embedding local (e5-base) → upsert
 * (articles + article_embeddings).
 *
 * Nécessite Supabase configuré (on ingère DANS la base). Sans clé Groq :
 * la classification retombe sur la catégorie d'origine de la source.
 */
import { config } from "dotenv";
config({ path: ".env.local" }); // même fichier que l'app Next
config(); // repli sur .env si présent (n'écrase pas)
import { collectAll } from "../lib/sources";
import { enrichOutcome } from "../lib/enrich";
import { embedDocument } from "../lib/embeddings";
import { getSupabase } from "../lib/supabase";
import { getAiStats, resetAiStats } from "../lib/ai";
import { persistArticle, findExistingByCanonical, repairOrphans } from "../lib/ingestWrite";
import type { Article, CategoryId } from "../lib/types";

// Appels Groq en parallèle (réseau). Réglable en env (défaut 5) ; le tuning
// effectif + l'instrumentation des 429 relèvent de T7 (ADR-0002).
const ENRICH_CONCURRENCY = Number(process.env.ENRICH_CONCURRENCY) || 5;

// Plafond du backlog de retry par run (ADR-0005 révisé). La Phase A ne retente
// que les N plus anciens `pending` → le backlog se draine sur plusieurs runs au
// lieu de saturer le rate limit Groq d'un seul coup.
const MAX_RETRY_PER_RUN = Number(process.env.MAX_RETRY_PER_RUN) || 30;

// map concurrent borné, sans dépendance.
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Ligne DB `articles` (v2) → forme Article (pour ré-enrichir les `pending`).
// Le nom/uuid de source vient de la jointure article_sources (plus de colonne
// `articles.source`) ; sert au prompt d'enrichissement.
function rowToArticle(r: any): Article {
  const src = r.article_sources?.[0];
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    source: src?.sources?.name ?? "",
    sourceId: src?.source_id,
    author: r.author ?? undefined,
    points: r.points ?? 0,
    comments: r.comments ?? 0,
    publishedAt: r.published_at,
    category: (r.sector_id ?? "tech") as CategoryId,
    tags: r.tags ?? [],
    snippet: r.snippet ?? undefined,
    image: r.image ?? undefined,
    heat: 0,
  };
}

// Check de démarrage (T7) : un secret requis manquant doit échouer À LA
// SECONDE 0 avec un message net — pas planter obscurément 3 min plus tard.
// Les optionnelles vides retombent sur les défauts du code (simple warning).
function checkEnv(): void {
  // Requises : sans elles, le run n'a aucun sens (DB + enrichissement).
  const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "GROQ_API_KEY"];
  const missing = required.filter((k) => !process.env[k]?.trim());
  if (missing.length) {
    console.error(`✗ Variables requises manquantes ou vides : ${missing.join(", ")}.`);
    console.error(
      "  En CI : Settings → Secrets and variables → Actions. En local : .env / .env.local.",
    );
    process.exit(1);
  }
  // Optionnelles à défaut code : on signale qu'on utilise le défaut.
  const withDefault: Array<[string, string]> = [
    ["GROQ_MODEL_ENRICH", "openai/gpt-oss-20b"],
    ["GROQ_MODEL_SMART", "openai/gpt-oss-120b"],
  ];
  for (const [k, def] of withDefault) {
    if (!process.env[k]?.trim()) console.warn(`⚠ ${k} vide → défaut code « ${def} ».`);
  }
}

async function main() {
  checkEnv();

  const supabase = getSupabase();
  if (!supabase) {
    console.error("✗ Supabase non configuré (SUPABASE_URL / SERVICE_ROLE_KEY). Rien à ingérer.");
    process.exit(1);
  }

  resetAiStats(); // compteurs Groq de ce run (429 / http_err / parse_err)

  // Réparation des écritures interrompues des runs précédents (story manquante)
  // + comptage des articles sans source (invisibles du feed).
  const orphans = await repairOrphans(supabase);
  if (orphans.storiesCreated || orphans.storyFailed || orphans.unlinked) {
    console.log(
      `Réparation : stories créées=${orphans.storiesCreated}` +
        `${orphans.storyFailed ? ` · ÉCHECS=${orphans.storyFailed}` : ""}` +
        `${orphans.unlinked ? ` · ⚠ ${orphans.unlinked} article(s) SANS source (invisibles du feed)` : ""}`,
    );
  }

  console.log("→ Collecte des sources actives…");
  const { articles, health } = await collectAll();

  // Santé des sources (règle 8 — UI honnête) : on persiste le résultat RÉEL de
  // la collecte, lu par SourcesView (badge OK / Vide / Erreur / —).
  const fetchedAt = new Date().toISOString();
  for (const h of health) {
    const { error } = await supabase
      .from("sources")
      .update({
        last_fetch_at: fetchedAt,
        last_fetch_count: h.count,
        last_error: h.error,
        error_count: h.errorCount,
      })
      .eq("id", h.id);
    if (error) console.warn(`⚠ santé source « ${h.name} » non enregistrée : ${error.message}`);
  }
  const broken = health.filter((h) => h.error || h.count === 0);
  if (broken.length) {
    console.log(
      "Sources sans article : " +
        broken.map((h) => `${h.name} (${h.error ? `erreur : ${h.error}` : "vide"})`).join(" · "),
    );
  }

  // Compte par source (visibilité)
  const bySource = articles.reduce<Record<string, number>>((acc, a) => {
    acc[a.source] = (acc[a.source] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    "Par source : " +
      Object.entries(bySource)
        .sort((a, b) => b[1] - a[1])
        .map(([s, n]) => `${s}=${n}`)
        .join("  "),
  );
  console.log(`Collectés : ${articles.length} articles uniques`);

  // Compteurs de run (récap ADR-0005). Le comptage 429 / durée est T7.
  let okCount = 0;
  let pendingCount = 0;
  let failedCount = 0;
  let storeErr = 0;

  // Calcule + stocke l'embedding d'un article (SÉQUENTIEL : le runtime onnx
  // n'est pas réentrant). N'est appelé que pour les articles `ok`.
  async function embedAndStore(a: Article): Promise<void> {
    const embedding = await embedDocument([a.title, a.snippet].filter(Boolean).join(". "));
    const { error } = await supabase!
      .from("article_embeddings")
      .upsert({ article_id: a.id, embedding }, { onConflict: "article_id" });
    if (error) throw error;
  }

  // ── PHASE A — retry PRIORITAIRE des `pending` (ADR-0005) ──
  // Avant de traiter les nouveaux, on retente les articles laissés en `pending`
  // par les runs précédents (attempts < 3). On ne bump PAS `fetched_at` ici.
  const { data: pendingRows } = await supabase
    .from("articles")
    .select("*, article_sources(source_id, sources(name))")
    .eq("enrich_status", "pending")
    .lt("enrich_attempts", 3)
    .order("created_at", { ascending: true }) // les plus anciens d'abord
    .limit(MAX_RETRY_PER_RUN);
  // Taille réelle du backlog (honnêteté du log : on n'en traite qu'une part).
  const { count: backlog } = await supabase
    .from("articles")
    .select("id", { count: "exact", head: true })
    .eq("enrich_status", "pending")
    .lt("enrich_attempts", 3);
  const pendingWork = (pendingRows ?? []).map((r: any) => ({
    a: rowToArticle(r),
    prior: (r.enrich_attempts as number) ?? 0,
  }));
  console.log(
    `\nÀ retenter (pending) : ${pendingWork.length}` +
      ` (backlog total ${backlog ?? pendingWork.length}, cap ${MAX_RETRY_PER_RUN}/run)`,
  );
  if (pendingWork.length) {
    const outcomes = await mapLimit(pendingWork, ENRICH_CONCURRENCY, ({ a, prior }) =>
      enrichOutcome(a, prior),
    );
    for (let k = 0; k < pendingWork.length; k++) {
      const { a } = pendingWork[k];
      const { e, ok, attempts, status } = outcomes[k];
      try {
        if (ok) await embedAndStore(a);
        // Update PARTIEL : on ne touche ni les métadonnées brutes ni fetched_at.
        const patch: Record<string, unknown> = ok
          ? {
              sector_id: e.category,
              summary: e.summary,
              key_points: e.keyPoints,
              pullquote: e.pullquote,
              why_it_matters: e.whyItMatters,
              enrich_status: status,
              enrich_attempts: attempts,
              enriched_at: new Date().toISOString(),
            }
          : { enrich_status: status, enrich_attempts: attempts };
        // Lignes déjà existantes → UPDATE ciblé par id (jamais onConflict:"id", T4).
        const { error } = await supabase.from("articles").update(patch).eq("id", a.id);
        if (error) throw error;
        if (ok) okCount++;
        else if (status === "failed") failedCount++;
        else pendingCount++;
      } catch {
        storeErr++;
      }
    }
    console.log(`  … retentés : ${okCount} ok jusqu'ici`);
  }

  // ── PHASE B — nouveaux articles ──
  // On n'enrichit/embed que les nouveaux (économie tokens + temps).
  // a.url est déjà canonique (collectAll) → dédup/existence sur url_canonical (T4).
  // Lookup PAR LOTS et qui lève : un seul `.in()` sur ~80 URLs dépassait la
  // longueur d'URL max (414) et, l'erreur étant ignorée, tout passait pour neuf.
  const existingRows = await findExistingByCanonical<{ url_canonical: string }>(
    supabase,
    articles.map((a) => a.url),
    "url_canonical",
  );
  const existing = new Set(existingRows.map((r) => r.url_canonical));
  const fresh = articles.filter((a) => !existing.has(a.url));
  console.log(`Nouveaux à traiter : ${fresh.length}\n`);

  // 1) Enrich concurrent (réseau) — phase longue (bridée par le tokens/min Groq).
  console.log(`Enrichissement IA (classe + résume) de ${fresh.length} articles…`);
  let enriched = 0;
  const outcomes = await mapLimit(fresh, ENRICH_CONCURRENCY, async (a) => {
    const o = await enrichOutcome(a, 0); // nouveaux → 0 tentative préalable
    if (++enriched % 20 === 0 || enriched === fresh.length) {
      console.log(`  … enrichis ${enriched}/${fresh.length}`);
    }
    return o;
  });

  // 2) Stockage v2 SÉQUENTIEL via le writer partagé : upsert (dédup
  //    url_canonical) → lien article_sources → story 1-membre → embedding si
  //    `ok`. On stocke TOUJOURS la ligne (même `pending`) pour garder les
  //    métadonnées brutes (ADR-0005).
  console.log(`Stockage v2 (article_sources + story) + embedding local…`);
  let stored = 0;
  for (let k = 0; k < fresh.length; k++) {
    const a = fresh[k];
    const { e, ok, attempts, status } = outcomes[k];
    if (!a.sourceId) {
      storeErr++; // sans source d'origine, pas de lien article_sources possible
    } else {
      const { articleId } = await persistArticle(supabase, a, e, status, attempts, a.sourceId, embedDocument);
      if (!articleId) {
        storeErr++;
      } else {
        if (ok) okCount++;
        else if (status === "failed") failedCount++;
        else pendingCount++;
        stored++;
      }
    }
    if (stored % 10 === 0 || stored + storeErr === fresh.length) {
      console.log(`  … stockés ${stored}/${fresh.length}${storeErr ? ` (${storeErr} erreurs DB)` : ""}`);
    }
  }

  // Récap honnête de fin de run (ADR-0005 + observabilité T7).
  const ai = getAiStats();
  console.log(
    `\nRécap : retentés=${pendingWork.length} · nouveaux=${fresh.length} · ` +
      `ok=${okCount} · pending=${pendingCount} · failed=${failedCount}` +
      `${storeErr ? ` · erreurs DB=${storeErr}` : ""}.`,
  );
  console.log(
    `Groq : appels=${ai.calls} · ok=${ai.ok} · 429=${ai.rate429} · ` +
      `http_err=${ai.httpErr} · parse_err=${ai.parseErr}` +
      `${ai.quotaSkipped ? ` · non envoyés (quota)=${ai.quotaSkipped}` : ""}.`,
  );
  if (ai.dailyQuotaHit) {
    console.log(
      `⚠ Quota JOURNALIER Groq atteint (${ai.dailyQuotaHit}) : les articles non enrichis restent ` +
        `\`pending\` sans consommer de tentative et seront repris au prochain run.`,
    );
  }

  // 3) Snapshot du VOLUME DU JOUR par SECTEUR → daily_volume (v2).
  //    Idempotent : recompte le volume collecté aujourd'hui à chaque passage
  //    (upsert sur (day, sector_id)). Alimente les vraies variations des Tendances.
  const today = new Date().toISOString().slice(0, 10); // AAAA-MM-JJ (UTC)
  const SECTORS = ["tech", "biz", "data", "ux"];
  console.log(`\nSnapshot volume du ${today}…`);
  for (const sector of SECTORS) {
    const { count } = await supabase
      .from("articles")
      .select("id", { count: "exact", head: true })
      .eq("sector_id", sector)
      .gte("fetched_at", `${today}T00:00:00Z`);
    await supabase
      .from("daily_volume")
      .upsert({ day: today, sector_id: sector, count: count ?? 0 }, { onConflict: "day,sector_id" });
  }
  console.log("Snapshot enregistré.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
