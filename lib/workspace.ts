import type { SupabaseClient, User } from "@supabase/supabase-js";

/**
 * Résolution du workspace (schema-v2, ADR-0004). En v2 chaque utilisateur a au
 * moins un workspace `personal` ; l'abonnement/pause des sources vit dans
 * `workspace_sources` (fini les préférences par-user). Appelé côté serveur
 * (service_role → bypass RLS) depuis les routes API.
 *
 * Idempotent ET atomique : délégué à la RPC `ensure_personal_workspace`
 * (migration 0012), qui réutilise le membership existant, sinon provisionne le
 * workspace perso + membership + abonnement à TOUTES les sources curatées
 * actives, dans UNE transaction (décision foundation-first : feed plein au 1er
 * login ; l'abo par pack sectoriel viendra avec l'onboarding, backlog).
 * Plus de workspace orphelin sur échec partiel, ni de 500 sur la course du
 * 1er login (feed + sources appelés en parallèle).
 */
export async function resolvePersonalWorkspace(
  sb: SupabaseClient,
  user: User,
): Promise<string> {
  const { data, error } = await sb.rpc("ensure_personal_workspace", { p_user_id: user.id });
  if (error || typeof data !== "string") {
    throw new Error(`workspace_resolve_failed: ${error?.message ?? "réponse vide"}`);
  }
  return data;
}

/**
 * Ids des sources ACTIVES (non en pause) auxquelles un workspace est abonné.
 * C'est le périmètre du feed (masquage #8 = exclusion des sources en pause,
 * par jointure — plus de matching par nom). Renvoie [] si aucune.
 */
export async function subscribedSourceIds(
  sb: SupabaseClient,
  workspaceId: string,
): Promise<string[]> {
  const { data } = await sb
    .from("workspace_sources")
    .select("source_id")
    .eq("workspace_id", workspaceId)
    .eq("paused", false);
  return (data ?? []).map((r: { source_id: string }) => r.source_id);
}

/** Ids des sources curatées actives (périmètre par défaut, sans session). */
export async function curatedSourceIds(sb: SupabaseClient): Promise<string[]> {
  const { data } = await sb
    .from("sources")
    .select("id")
    .is("owner_workspace_id", null)
    .eq("status", "active");
  return (data ?? []).map((r: { id: string }) => r.id);
}
