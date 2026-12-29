"use client";

import { getSupabaseBrowser } from "./supabaseBrowser";

/**
 * Favoris persistés en base (table `saved`, RLS par auth.uid()).
 * v2 : l'engagement est au niveau STORY → clé `story_id` (+ `workspace_id`
 * informatif). En foundation-first (stories 1-membre) c'est 1:1 avec l'article.
 */

export async function listSaved(): Promise<Set<string>> {
  const sb = getSupabaseBrowser();
  if (!sb) return new Set();
  const { data, error } = await sb.from("saved").select("story_id");
  if (error) return new Set();
  return new Set((data ?? []).map((r) => r.story_id as string));
}

export async function addSaved(
  userId: string,
  workspaceId: string,
  storyId: string,
): Promise<void> {
  const sb = getSupabaseBrowser();
  if (!sb) return;
  await sb.from("saved").insert({ user_id: userId, workspace_id: workspaceId, story_id: storyId });
}

export async function removeSaved(storyId: string): Promise<void> {
  const sb = getSupabaseBrowser();
  if (!sb) return;
  await sb.from("saved").delete().eq("story_id", storyId);
}
