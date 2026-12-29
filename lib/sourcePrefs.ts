"use client";

import { getSupabaseBrowser } from "./supabaseBrowser";

/**
 * Client des sources d'un WORKSPACE (schema-v2). En v2 l'abonnement/pause vit
 * dans `workspace_sources`, dont la RLS n'autorise AUCUNE lecture/écriture
 * client directe → tout passe par les routes API service_role (`/api/sources`).
 * (Remplace les ex-`user_source_prefs` par-user.)
 */
export type WorkspaceSource = {
  id: string;
  name: string;
  kind: string;
  url: string | null;
  sector: string;
  own: boolean; // source perso de ce workspace (vs curatée)
  paused: boolean;
  lastFetchAt: string | null; // dernière collecte réelle (null = jamais collectée)
  lastFetchCount: number | null; // articles récents renvoyés à cette collecte
  lastError: string | null; // erreur de la dernière collecte (null = succès)
};

async function authHeaders(json = false): Promise<Record<string, string>> {
  const sb = getSupabaseBrowser();
  const token = (await sb?.auth.getSession())?.data.session?.access_token;
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

export async function listWorkspaceSources(): Promise<WorkspaceSource[]> {
  try {
    const res = await fetch("/api/sources", { headers: await authHeaders() });
    if (!res.ok) return [];
    const d = await res.json();
    return (d.sources ?? []) as WorkspaceSource[];
  } catch {
    return [];
  }
}

/** Met en pause / réactive une source (pause = masque aussi ses articles du feed). */
export async function pauseSource(id: string, paused: boolean): Promise<void> {
  await fetch("/api/sources", {
    method: "PATCH",
    headers: await authHeaders(true),
    body: JSON.stringify({ id, paused }),
  });
}

/** Retire (désabonne) une source du workspace. Ré-abonnable. */
export async function removeSource(id: string): Promise<void> {
  await fetch(`/api/sources?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: await authHeaders(),
  });
}
