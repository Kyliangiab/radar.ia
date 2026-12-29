import { groqJSON, groqModelEnrich, type GroqError, type GroqFailure } from "./ai";
import type { Article, CategoryId } from "./types";

// Cause d'un enrichissement raté (transient, non persisté) : sert à la machine
// à états (ADR-0005) — un échec 429 ne doit PAS compter comme une tentative.
// "none" = succès ; "config" = pas de clé Groq (échec systémique).
export type EnrichFail = GroqFailure | "none" | "config";

const DOMAINS: CategoryId[] = ["tech", "biz", "data", "ux"];
// Libellé envoyé au modèle pour l'indice de rubrique (mêmes termes que le prompt).
const DOMAIN_LABEL: Record<string, string> = {
  tech: "tech",
  biz: "biz (Business)",
  data: "data (Data & IA)",
  ux: "ux (UX & Design)",
};

// Classe + résume + points + punchline, en FRANÇAIS uniquement.
// La VO (summaryOrig/…) n'est plus générée à l'ingestion (régime de tokens,
// ADR-0002) : elle est produite À LA DEMANDE via /api/translate. Tout le reste
// est stocké à l'ingestion → le drawer n'appelle plus l'IA à l'ouverture.
// Classification : les 4 codes étaient donnés SANS définition → le modèle
// rangeait toute l'IA en "tech" (0 article "data" sur 80, constat 2026-12-29).
// On définit chaque domaine + une règle de départage explicite. La rubrique de
// la source est passée en INDICE (pas en vérité : un flux IA publie aussi du
// business). Codes inchangés (= sector_id, mêmes 4 valeurs en foundation).
// Enrichissement PAR LOTS (free tier Groq = 100 requêtes/JOUR, constaté
// 2026-12-29 : 1 requête/article rendait le cron impossible). Une requête traite
// jusqu'à ENRICH_BATCH_SIZE articles numérotés ; la réponse est une liste
// indexée par `i` → un article manquant/incomplet échoue SEUL, pas tout le lot.
const SYSTEM = `Tu enrichis des articles de veille tech. Pour chacun tu n'as que le titre et
parfois une courte description : n'invente pas de faits précis, reste général si
l'info manque. Pour CHAQUE article de la liste :
1) Classe-le dans UN domaine, selon son SUJET PRINCIPAL :
   - "data" = Data & IA : intelligence artificielle, LLM, IA générative, modèles,
     agents, machine learning, données, data engineering, analytics.
   - "biz" = Business : levées de fonds, acquisitions, résultats financiers,
     stratégie d'entreprise, marché, régulation économique, emploi, carrière.
   - "ux" = UX & Design : design d'interface, UX/UI, ergonomie, accessibilité,
     design system, recherche utilisateur.
   - "tech" = le reste de la technologie : développement logiciel, langages,
     infrastructure, cloud, cybersécurité, matériel, appareils, produits grand public.
   Départage : si l'IA ou les données sont le cœur du sujet → "data", même si
   l'acteur est une entreprise tech. Si le cœur est une opération financière ou
   stratégique (levée, rachat, procès, chiffres) → "biz", même dans l'IA.
   Pièges : cyberattaque, fuite ou vol de données = sécurité → "tech" (pas
   "data") ; puces, matériel, appareils → "tech" sauf si le sujet est ce que
   l'IA en fait. Une simple mention de l'IA ne suffit pas : il faut qu'elle
   soit le sujet.
   La rubrique de la source est un indice faible, pas une obligation.
2) Produis une SYNTHÈSE (2-3 phrases, pas une citation ni une reprise du titre).
3) Donne exactement 3 points clés courts, DISTINCTS du résumé.
4) Donne une punchline "à ressortir en réunion", DIFFÉRENTE du résumé, sans guillemets.
Fournis TOUT en français.
Tu reçois une LISTE d'articles numérotés [1], [2]… Traite chacun INDÉPENDAMMENT
(ne mélange jamais deux articles). Réponds UNIQUEMENT en JSON valide, avec
EXACTEMENT un élément par article reçu, chacun portant son numéro "i" :
{
  "items": [
    {
      "i": 1,
      "category": "tech|biz|data|ux",
      "summary": "2-3 phrases (français)",
      "points": ["point 1 (fr)", "point 2 (fr)", "point 3 (fr)"],
      "pullquote": "punchline (français)",
      "whyItMatters": "1 phrase (français) : pourquoi c'est pertinent"
    }
  ]
}`;

// Troncature de l'input envoyé à Groq (régime de tokens, ADR-0002).
const ENRICH_INPUT_MAX_CHARS = Number(process.env.ENRICH_INPUT_MAX_CHARS) || 800;
// Taille de lot (articles par requête). Défaut 8 : ~6 000 tokens/requête
// (entrée + sortie), sous la limite free tier de 8 000 tokens/MINUTE.
// Lecture paresseuse (dotenv chargé après les imports dans scripts/ingest.ts).
export function enrichBatchSize(): number {
  const n = Math.floor(Number(process.env.ENRICH_BATCH_SIZE));
  return n > 0 ? Math.min(n, 20) : 8;
}
// Budget de sortie (max_tokens) PAR ARTICLE du lot, + une part fixe pour le
// raisonnement de gpt-oss (qui consomme le budget AVANT d'émettre le JSON → si
// trop bas, finish_reason="length" et TOUT le lot est perdu). Réglable (T7).
const ENRICH_TOKENS_PER_ITEM = Number(process.env.ENRICH_MAX_TOKENS) || 350;
const ENRICH_REASONING_TOKENS = 800;

export interface Enrichment {
  category: CategoryId;
  summary: string | null;
  summaryOrig: string | null;
  keyPoints: string[] | null;
  keyPointsOrig: string[] | null;
  pullquote: string | null;
  pullquoteOrig: string | null;
  whyItMatters: string | null;
  failReason: EnrichFail; // "none" si succès ; cause de l'échec sinon
}

type Raw = {
  category: CategoryId;
  summary?: string;
  points?: unknown;
  pullquote?: string;
  whyItMatters?: string;
};

const arr3 = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out = v.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 3);
  return out.length ? out : null;
};

/**
 * Mappe la réponse JSON de Groq (`Raw`) → `Enrichment`. Fonction PURE (sans
 * réseau) → testable. `parsed=null` ⇒ pas de clé Groq (`failReason="config"`).
 * La VO (*Orig) n'est plus générée ici (ADR-0002) : null.
 */
export function parseEnrichment(parsed: Raw | null, fallbackCategory: CategoryId): Enrichment {
  const empty = (failReason: EnrichFail): Enrichment => ({
    category: fallbackCategory,
    summary: null,
    summaryOrig: null,
    keyPoints: null,
    keyPointsOrig: null,
    pullquote: null,
    pullquoteOrig: null,
    whyItMatters: null,
    failReason,
  });
  if (!parsed) return empty("config");
  return {
    category: DOMAINS.includes(parsed.category) ? parsed.category : fallbackCategory,
    summary: parsed.summary ?? null,
    summaryOrig: null,
    keyPoints: arr3(parsed.points),
    keyPointsOrig: null,
    pullquote: parsed.pullquote ?? null,
    pullquoteOrig: null,
    whyItMatters: parsed.whyItMatters ?? null,
    failReason: "none",
  };
}

type BatchRaw = { items?: Array<Raw & { i?: unknown }> };

/**
 * Mappe la réponse d'un LOT → un Enrichment par article, dans l'ordre reçu.
 * Fonction PURE → testable. Robuste aux réponses partielles du modèle :
 *  · item absent, sans résumé, ou `i` hors bornes → cet article seul échoue
 *    ("parse" : imputable, compte une tentative) ;
 *  · doublon de `i` → le premier gagne ;
 *  · `parsed=null` (pas de clé) → tous en "config".
 */
export function parseBatchEnrichment(parsed: BatchRaw | null, fallbacks: CategoryId[]): Enrichment[] {
  if (!parsed) return fallbacks.map((c) => parseEnrichment(null, c));
  const byIndex = new Map<number, Raw>();
  for (const it of Array.isArray(parsed.items) ? parsed.items : []) {
    const i = Number(it?.i);
    if (Number.isInteger(i) && i >= 1 && i <= fallbacks.length && !byIndex.has(i)) byIndex.set(i, it);
  }
  return fallbacks.map((fb, k) => {
    const raw = byIndex.get(k + 1);
    if (!raw || !String(raw.summary ?? "").trim()) {
      return { ...parseEnrichment(null, fb), failReason: "parse" as const };
    }
    return parseEnrichment(raw, fb);
  });
}

const fallbackOf = (a: Article): CategoryId => (DOMAINS.includes(a.category) ? a.category : "tech");

/** Rendu d'un article dans le message utilisateur du lot. */
function renderItem(a: Article, n: number): string {
  const snippet = (a.snippet || "").slice(0, ENRICH_INPUT_MAX_CHARS);
  return (
    `[${n}] Source : ${a.source}\n` +
    `Rubrique de la source (indice) : ${DOMAIN_LABEL[fallbackOf(a)]}\n` +
    `Titre : ${a.title}\nDescription : ${snippet || "(aucune)"}`
  );
}

/** Enrichit UN lot d'articles en UNE requête Groq. Échec de la requête → même
 *  cause pour tout le lot (429 = sans tentative consommée, ADR-0005). */
export async function enrichBatch(articles: Article[]): Promise<Enrichment[]> {
  const fallbacks = articles.map(fallbackOf);
  if (!articles.length) return [];
  try {
    const parsed = await groqJSON<BatchRaw>({
      system: SYSTEM,
      user: articles.map((a, k) => renderItem(a, k + 1)).join("\n\n"),
      model: groqModelEnrich(),
      maxTokens: ENRICH_REASONING_TOKENS + ENRICH_TOKENS_PER_ITEM * articles.length,
    });
    return parseBatchEnrichment(parsed, fallbacks);
  } catch (err) {
    // Cause portée par l'erreur (429 / http / parse). Défaut prudent : "http".
    const cause = (err as GroqError).groqFailure ?? "http";
    return fallbacks.map((fb) => ({ ...parseEnrichment(null, fb), failReason: cause }));
  }
}

// ── Machine à états d'enrichissement (ADR-0005) — source unique ──
// Utilisée par l'ingest (cron) ET par /api/sources (flux perso) : tout chemin
// d'ingestion DOIT passer par cet état. Un enrichissement raté ne produit
// JAMAIS de ligne "vide et servie" : la ligne reste `pending` (métadonnées
// brutes conservées) et `enrich_attempts` grimpe ; à 3 tentatives → `failed`.
// Seul `ok` est servi au feed.
export type EnrichStatus = "ok" | "pending" | "failed";

export interface EnrichOutcome {
  e: Enrichment;
  ok: boolean;
  attempts: number;
  status: EnrichStatus;
}

/**
 * Décision PURE de la machine à états (ADR-0005) → testable sans réseau.
 * `rate429` = surcharge de charge, PAS la faute de l'article : ne consomme PAS
 * de tentative (sinon un pic de 429 condamnerait des articles valides). Les
 * échecs imputables (parse / http / clé absente) incrémentent ; à 3 → failed.
 */
export function decideOutcome(
  summary: string | null | undefined,
  failReason: EnrichFail,
  priorAttempts: number,
): { ok: boolean; attempts: number; status: EnrichStatus } {
  const ok = !!summary?.trim();
  const consumesAttempt = !ok && failReason !== "rate429";
  const attempts = consumesAttempt ? priorAttempts + 1 : priorAttempts;
  const status: EnrichStatus = ok ? "ok" : attempts >= 3 ? "failed" : "pending";
  return { ok, attempts, status };
}

/**
 * Enrichit une liste d'articles PAR LOTS SÉQUENTIELS (pas de parallélisme :
 * un lot ≈ 6 000 tokens, la limite free tier est 8 000 tokens/minute) et
 * applique la machine à états à chacun. Sortie alignée sur l'entrée.
 * Si le quota journalier saute en cours de route, le coupe-circuit de
 * `groqJSON` fait échouer les lots restants SANS réseau (→ pending).
 */
export async function enrichOutcomesBatched(
  items: Array<{ a: Article; prior: number }>,
  onBatch?: (done: number, total: number) => void,
): Promise<EnrichOutcome[]> {
  const size = enrichBatchSize();
  const out: EnrichOutcome[] = [];
  for (let k = 0; k < items.length; k += size) {
    const chunk = items.slice(k, k + size);
    const es = await enrichBatch(chunk.map((x) => x.a));
    chunk.forEach(({ prior }, idx) => {
      const e = es[idx];
      const { ok, attempts, status } = decideOutcome(e.summary, e.failReason, prior);
      out.push({ e, ok, attempts, status });
    });
    onBatch?.(out.length, items.length);
  }
  return out;
}
