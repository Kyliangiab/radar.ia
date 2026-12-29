"use client";

import { getSupabaseBrowser } from "./supabaseBrowser";

/**
 * Stories lues persistées en base (table `story_reads`, RLS par auth.uid()).
 * v2 : engagement au niveau STORY → clé `story_id` (+ `workspace_id`). L'état
 * "lu" (grisé) survit au rechargement. 1:1 avec l'article en foundation-first.
 */

export async function listReads(): Promise<Set<string>> {
  const sb = getSupabaseBrowser();
  if (!sb) return new Set();
  const { data, error } = await sb.from("story_reads").select("story_id");
  if (error) return new Set();
  return new Set((data ?? []).map((r) => r.story_id as string));
}

export async function addRead(
  userId: string,
  workspaceId: string,
  storyId: string,
): Promise<void> {
  const sb = getSupabaseBrowser();
  if (!sb) return;
  // Idempotent : ne casse pas si la story est déjà marquée lue.
  await sb
    .from("story_reads")
    .upsert(
      { user_id: userId, workspace_id: workspaceId, story_id: storyId },
      { onConflict: "user_id,story_id" },
    );
}
