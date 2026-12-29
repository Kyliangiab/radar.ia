import { NextResponse } from "next/server";
import { getFeed, computeHeat } from "@/lib/sources";
import { getSupabase } from "@/lib/supabase";
import { resolvePersonalWorkspace, subscribedSourceIds, curatedSourceIds } from "@/lib/workspace";
import type { Article, CategoryId } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID: CategoryId[] = ["all", "tech", "biz", "data", "ux"];

// Ligne DB v2 (jointe) → forme Article de l'app. Le NOM de source vient de la
// jointure article_sources→sources (plus de colonne articles.source). `heat` est
// DÉRIVÉ au read (upvotes/fraîcheur) ; `category` = sector_id (mêmes valeurs).
function mapRow(r: any): Article {
  const src = r.article_sources?.[0]?.sources;
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    source: src?.name ?? "",
    author: r.author ?? undefined,
    points: r.points ?? 0,
    comments: r.comments ?? 0,
    publishedAt: r.published_at,
    category: (r.sector_id ?? "tech") as CategoryId,
    sourceCount: r.stories?.source_count ?? 1,
    storyId: r.story_id ?? undefined,
    tags: r.tags ?? [],
    commentsUrl: r.url,
    snippet: r.snippet ?? undefined,
    image: r.image ?? undefined,
    heat: computeHeat(r.points ?? 0, r.comments ?? 0, r.published_at),
    summary: r.summary ?? undefined,
    keyPoints: r.key_points ?? undefined,
    pullquote: r.pullquote ?? undefined,
    whyItMatters: r.why_it_matters ?? undefined,
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const raw = (searchParams.get("category") ?? "all") as CategoryId;
  const category = VALID.includes(raw) ? raw : "all";

  const supabase = getSupabase();

  // Mode dégradé SANS base uniquement (dev sans Supabase) : fetch live.
  // Avec une base, on ne bascule JAMAIS en live : ce repli servait des articles
  // bruts non enrichis (règle dure n°1 / ADR-0005), ignorait les pauses, et son
  // `catch {}` silencieux masquait les erreurs de requête (leçon T7).
  if (!supabase) {
    try {
      const articles = await getFeed(category);
      return NextResponse.json({ category, source: "live", count: articles.length, articles });
    } catch {
      return NextResponse.json({ category, source: "none", count: 0, articles: [] });
    }
  }

  let workspaceId: string | null = null;
  try {
    // Session serveur (T9) : l'uid vient du Bearer, jamais de `?uid=`.
    const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (token) {
      const {
        data: { user },
      } = await supabase.auth.getUser(token);
      if (user) workspaceId = await resolvePersonalWorkspace(supabase, user);
    }

    // Périmètre du feed = sources ABONNÉES et NON EN PAUSE du workspace (avec
    // session), sinon les curatées actives (anonyme). La pause exclut les
    // articles par jointure d'ids — fin du matching par nom (fix #8).
    const subIds = workspaceId
      ? await subscribedSourceIds(supabase, workspaceId)
      : await curatedSourceIds(supabase);

    if (subIds.length === 0) {
      return NextResponse.json({ category, source: "db", count: 0, articles: [], workspaceId });
    }

    // Gate ADR-0005 : seuls les articles enrichis (enrich_status='ok'). Jointure
    // INNER sur article_sources filtrée par les sources du périmètre.
    let qq = supabase
      .from("articles")
      .select("*, article_sources!inner(source_id, sources(name)), stories(source_count)")
      .eq("enrich_status", "ok")
      .in("article_sources.source_id", subIds)
      .order("published_at", { ascending: false });
    if (category !== "all") qq = qq.eq("sector_id", category);
    const { data, error } = await qq.limit(300);
    if (error) throw error;

    // Dédup par id (un article multi-sources peut sortir en double via la jointure).
    // Base vide (ex. juste après un db reset, avant la 1re ingestion) → liste
    // vide HONNÊTE, pas de repli live.
    const seen = new Set<string>();
    const articles: Article[] = [];
    for (const r of data ?? []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      articles.push(mapRow(r));
    }
    return NextResponse.json({ category, source: "db", count: articles.length, articles, workspaceId });
  } catch (e) {
    // Plus jamais avalée en silence (T7) : on logue et on le dit au client.
    console.error("✗ /api/feed :", (e as { message?: string })?.message ?? e); // PostgrestError ≠ Error
    return NextResponse.json(
      { category, source: "db", count: 0, articles: [], workspaceId, error: "feed_failed" },
      { status: 500 },
    );
  }
}
