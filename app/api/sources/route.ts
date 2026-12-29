import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { collectUserFeed } from "@/lib/sources";
import { enrichOutcomesBatched } from "@/lib/enrich";
import { embedDocumentHosted } from "@/lib/embeddings";
import { persistArticle, findExistingByCanonical } from "@/lib/ingestWrite";
import { requireUser } from "@/lib/apiGuard";
import { resolvePersonalWorkspace } from "@/lib/workspace";
import { canonicalUrl } from "@/lib/url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Marge pour enrichir + embedder jusqu'à MAX_USER_FEED_ARTICLES dans la foulée.
export const maxDuration = 60;

// Cap d'articles enrichis en direct à l'ajout (timeouts Vercel ; le reste, s'il
// y en avait, serait de toute façon repris par le cron via enrich_status).
const MAX_USER_FEED_ARTICLES = 10;

// GET : sources du WORKSPACE courant (curatées abonnées + perso) avec leur état
// (pause). Authentifié (v2, ADR-0004) — plus de liste publique (les sources
// sont scopées workspace ; RLS bloque les lectures client directes).
export async function GET(request: Request) {
  const supabase = getSupabase();
  if (!supabase) return NextResponse.json({ sources: [] });
  const auth = await requireUser(request, supabase);
  if (auth instanceof NextResponse) return auth;

  const workspaceId = await resolvePersonalWorkspace(supabase, auth.user);
  const { data } = await supabase
    .from("workspace_sources")
    .select(
      "paused, sources(id, name, kind, url, sector_id, owner_workspace_id, last_fetch_at, last_fetch_count, last_error)",
    )
    .eq("workspace_id", workspaceId);

  const sources = (data ?? [])
    .map((r: any) => {
      const s = r.sources;
      if (!s) return null;
      return {
        id: s.id,
        name: s.name,
        kind: s.kind,
        url: s.url,
        sector: s.sector_id, // = category (mêmes valeurs, foundation-first)
        own: s.owner_workspace_id != null, // source perso de ce workspace
        paused: r.paused,
        // Santé RÉELLE de la dernière collecte (écrite par l'ingest / l'ajout).
        lastFetchAt: s.last_fetch_at ?? null,
        lastFetchCount: s.last_fetch_count ?? null,
        lastError: s.last_error ?? null,
      };
    })
    .filter(Boolean);

  return NextResponse.json({ sources });
}

// POST : ajoute un flux RSS perso au workspace. Registre unifié : insère (ou
// réutilise) la ligne `sources` (owner_workspace_id = workspace) puis abonne via
// `workspace_sources`. Enrichit + embed en direct (cap), même machine à états
// que le cron (ADR-0005), via le writer partagé.
export async function POST(request: Request) {
  const supabase = getSupabase();
  if (!supabase) return NextResponse.json({ error: "no_db" }, { status: 200 });
  const auth = await requireUser(request, supabase);
  if (auth instanceof NextResponse) return auth;
  const user = auth.user;
  const workspaceId = await resolvePersonalWorkspace(supabase, user);

  let url = "";
  try {
    const body = await request.json();
    url = String(body.url ?? "").trim();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (!/^https?:\/\//i.test(url)) return NextResponse.json({ error: "invalid_url" }, { status: 200 });

  const feed = await collectUserFeed(url);
  if (!feed) return NextResponse.json({ error: "invalid_feed" }, { status: 200 });

  // Registre unifié : réutilise la source si déjà présente pour ce workspace,
  // sinon l'insère (kind rss, secteur par défaut 'tech').
  // Comparaison sur la forme CANONIQUE (`…/feed` ≡ `…/feed/` ≡ `…?utm_x`) :
  // sinon un même flux collé deux fois créait deux sources. On garde l'URL
  // brute en base (c'est elle qu'on fetch : certains serveurs exigent le slash).
  const { data: ownSources, error: ownErr } = await supabase
    .from("sources")
    .select("id, url")
    .eq("owner_workspace_id", workspaceId);
  if (ownErr) return NextResponse.json({ error: "save_failed", detail: ownErr.message }, { status: 200 });
  const canonFeed = canonicalUrl(url);
  const existingSrc = (ownSources ?? []).find(
    (s: { id: string; url: string | null }) => s.url && canonicalUrl(s.url) === canonFeed,
  );
  let sourceId = existingSrc?.id as string | undefined;
  if (!sourceId) {
    const { data: src, error: sErr } = await supabase
      .from("sources")
      .insert({
        kind: "rss",
        name: feed.name,
        url,
        sector_id: "tech",
        owner_workspace_id: workspaceId,
        status: "active",
      })
      .select("id")
      .single();
    if (sErr || !src) return NextResponse.json({ error: "save_failed", detail: sErr?.message }, { status: 200 });
    sourceId = src.id as string;
  }
  // Santé : l'ajout EST une collecte réussie (le flux vient d'être parsé).
  // NB : les flux perso ne sont pas re-collectés par le cron → cette date reste
  // celle de l'ajout (affichée telle quelle, sans prétendre plus).
  await supabase
    .from("sources")
    .update({
      last_fetch_at: new Date().toISOString(),
      last_fetch_count: feed.articles.length,
      last_error: null,
      error_count: 0,
    })
    .eq("id", sourceId);

  // Abonnement du workspace à cette source (idempotent).
  await supabase
    .from("workspace_sources")
    .upsert(
      { workspace_id: workspaceId, source_id: sourceId, added_by: user.id, paused: false },
      { onConflict: "workspace_id,source_id" },
    );

  // Dédup par URL canonique (collectUserFeed renvoie déjà la forme canonique ;
  // on la recalcule par sûreté, c'est la clé de `articles.url_canonical`).
  const seen = new Set<string>();
  const unique = feed.articles.filter((a) => {
    a.url = canonicalUrl(a.url);
    return seen.has(a.url) ? false : (seen.add(a.url), true);
  });

  // Articles DÉJÀ au corpus (ex. un flux qui recoupe une source curatée) : on ne
  // les ré-enrichit PAS. Les repasser dans persistArticle écrasait un article
  // `ok` et, si l'enrichissement échouait (429…), remettait summary=null +
  // pending → l'article sortait du feed (règle dure n°2, ADR-0005). On se
  // contente de les LIER à la nouvelle source (corpus partagé, enrichi 1 fois).
  // Lookup par lots (un flux de 50 items dépasserait la longueur d'URL max → 414).
  type Known = { id: string; url_canonical: string; enrich_status: string };
  let existingRows: Known[];
  try {
    existingRows = await findExistingByCanonical<Known>(
      supabase,
      unique.map((a) => a.url),
      "id, url_canonical, enrich_status",
    );
  } catch (e) {
    return NextResponse.json({ error: "save_failed", detail: (e as Error).message }, { status: 200 });
  }
  const known = new Map(existingRows.map((r) => [r.url_canonical, r]));

  let okCount = 0;
  let pendingCount = 0;
  let linkedCount = 0;
  if (known.size) {
    const { error: linkErr } = await supabase.from("article_sources").upsert(
      Array.from(known.values()).map((r) => ({ article_id: r.id, source_id: sourceId })),
      { onConflict: "article_id,source_id", ignoreDuplicates: true },
    );
    if (!linkErr) {
      linkedCount = known.size;
      // Déjà servis au fil s'ils sont enrichis : comptés comme « ajoutés au fil ».
      okCount += Array.from(known.values()).filter((r) => r.enrich_status === "ok").length;
    }
  }

  // Seuls les NOUVEAUX sont enrichis, dans la limite du cap (coût + timeouts).
  const candidates = unique.filter((a) => !known.has(a.url)).slice(0, MAX_USER_FEED_ARTICLES);
  // Enrichissement PAR LOTS (≤ 2 requêtes Groq pour le cap de 10), puis écriture.
  const outcomes = await enrichOutcomesBatched(candidates.map((a) => ({ a, prior: 0 })));
  for (let k = 0; k < candidates.length; k++) {
    const a = candidates[k];
    const { e, ok, attempts, status } = outcomes[k];
    const { articleId } = await persistArticle(supabase, a, e, status, attempts, sourceId!, embedDocumentHosted);
    if (!articleId) continue; // une ligne en échec ne casse pas tout l'ajout
    if (ok) okCount++;
    else pendingCount++;
  }

  return NextResponse.json({
    name: feed.name,
    count: feed.articles.length,
    fresh: candidates.length,
    linked: linkedCount, // déjà au corpus, simplement rattachés à cette source
    ok: okCount,
    pending: pendingCount,
  });
}

// PATCH : met en pause / réactive une source du workspace. Pause = réversible ET
// masque les articles du feed (cohérence #8, appliquée par la requête feed).
export async function PATCH(request: Request) {
  const supabase = getSupabase();
  if (!supabase) return NextResponse.json({ error: "no_db" }, { status: 200 });
  const auth = await requireUser(request, supabase);
  if (auth instanceof NextResponse) return auth;
  const workspaceId = await resolvePersonalWorkspace(supabase, auth.user);

  let sourceId = "";
  let paused = false;
  try {
    const body = await request.json();
    sourceId = String(body.id ?? "");
    paused = Boolean(body.paused);
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (!sourceId) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = await supabase
    .from("workspace_sources")
    .update({ paused })
    .eq("workspace_id", workspaceId)
    .eq("source_id", sourceId);
  if (error) return NextResponse.json({ error: "update_failed" }, { status: 200 });
  return NextResponse.json({ ok: true, paused });
}

// DELETE : retire (désabonne) une source du workspace. ?id=<uuid>. Ré-abonnable.
// La source perso reste dans le registre (le corpus n'est pas touché).
export async function DELETE(request: Request) {
  const supabase = getSupabase();
  if (!supabase) return NextResponse.json({ error: "no_db" }, { status: 200 });
  const auth = await requireUser(request, supabase);
  if (auth instanceof NextResponse) return auth;
  const workspaceId = await resolvePersonalWorkspace(supabase, auth.user);

  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!id) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { error } = await supabase
    .from("workspace_sources")
    .delete()
    .eq("workspace_id", workspaceId)
    .eq("source_id", id);
  if (error) return NextResponse.json({ error: "delete_failed" }, { status: 200 });
  return NextResponse.json({ ok: true });
}
