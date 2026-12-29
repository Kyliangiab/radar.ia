import { NextResponse } from "next/server";
import { getSupabase } from "@/lib/supabase";
import { embedQuery } from "@/lib/embeddings";
import { computeHeat } from "@/lib/sources";
import { resolvePersonalWorkspace, subscribedSourceIds, curatedSourceIds } from "@/lib/workspace";
import type { Article, CategoryId } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID: CategoryId[] = ["all", "tech", "biz", "data", "ux"];

// Ligne renvoyée par match_articles v2 (uuid, source via jointure, DISTINCT
// story). `category` = sector_id ; `heat` dérivé au read.
function mapRow(r: any): Article & { similarity?: number } {
  return {
    id: r.id, title: r.title, url: r.url, source: r.source ?? "",
    author: r.author ?? undefined, points: 0, comments: 0,
    publishedAt: r.published_at, category: (r.sector_id ?? "tech") as CategoryId, tags: [],
    commentsUrl: r.url, snippet: r.snippet ?? undefined, image: r.image ?? undefined,
    sourceCount: r.source_count ?? 1, storyId: r.story_id ?? undefined,
    heat: computeHeat(0, 0, r.published_at),
    summary: r.summary ?? undefined, whyItMatters: r.why_it_matters ?? undefined,
    similarity: typeof r.similarity === "number" ? r.similarity : undefined,
  };
}

export async function POST(request: Request) {
  const supabase = getSupabase();
  if (!supabase) {
    return NextResponse.json({ error: "no_db", articles: [] }, { status: 200 });
  }

  let query = "";
  let category: CategoryId = "all";
  try {
    const body = await request.json();
    query = String(body.query ?? "").trim();
    if (VALID.includes(body.category)) category = body.category;
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (!query) return NextResponse.json({ articles: [] }, { status: 200 });

  // Périmètre = mêmes sources que le feed : abonnées & non-pausées du workspace
  // (session), sinon curatées actives (anonyme). Une source en pause disparaît
  // donc AUSSI de la recherche (cohérence #8, par ids — jamais par nom).
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  let sourceIds: string[];
  if (token) {
    const {
      data: { user },
    } = await supabase.auth.getUser(token);
    sourceIds = user
      ? await subscribedSourceIds(supabase, await resolvePersonalWorkspace(supabase, user))
      : await curatedSourceIds(supabase);
  } else {
    sourceIds = await curatedSourceIds(supabase);
  }
  if (sourceIds.length === 0) return NextResponse.json({ count: 0, articles: [] }, { status: 200 });

  // Recherche sémantique : embedding de la requête (HF) → match_articles (cosinus).
  try {
    const embedding = await embedQuery(query);
    // `filter_sector` (v2, ex-filter_category) + `filter_source_ids` (périmètre).
    // La RPC collapse déjà par story (DISTINCT ON) ; on demande 24 stories.
    const { data, error } = await supabase.rpc("match_articles", {
      query_embedding: embedding,
      match_count: 24,
      filter_sector: category === "all" ? null : category,
      filter_source_ids: sourceIds,
    });
    if (error) throw error;
    return NextResponse.json({ count: data?.length ?? 0, articles: (data ?? []).map(mapRow) });
  } catch (e: any) {
    return NextResponse.json({ error: "search_failed", detail: e?.message ?? null, articles: [] }, { status: 200 });
  }
}
