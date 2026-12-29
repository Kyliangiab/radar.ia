import type { WorkspaceSource } from "./sourcePrefs";

/**
 * Badge de santé d'une source, dérivé de sa DERNIÈRE COLLECTE RÉELLE
 * (`last_fetch_*`, écrits par l'ingest et par l'ajout de flux). Fonction pure.
 *
 * Remplace l'ancien « Lent », déduit du feed CHARGÉ (0 article dans le fil ⇒
 * « Lent ») : faux — une source en panne ou vide n'est pas « lente », et une
 * source saine pouvait l'afficher si ses articles n'étaient pas encore
 * enrichis (règle 8 : un indicateur qui ne peut pas dire la vérité dit « — »).
 */
export type HealthKind = "paused" | "error" | "empty" | "ok" | "unknown";

export type Health = {
  kind: HealthKind;
  label: string;
  /** Détail affiché au survol : ce que l'on sait réellement. */
  detail: string;
};

/** « il y a 3 h » / « il y a 2 j » / « à l'instant ». */
export function ago(iso: string, now: number = Date.now()): string {
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (min < 1) return "à l'instant";
  if (min < 60) return `il y a ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

export function sourceHealth(
  s: Pick<WorkspaceSource, "paused" | "lastFetchAt" | "lastFetchCount" | "lastError">,
  now: number = Date.now(),
): Health {
  if (s.paused) {
    return { kind: "paused", label: "En pause", detail: "Ses articles sont masqués de ton fil." };
  }
  if (!s.lastFetchAt) {
    return { kind: "unknown", label: "—", detail: "Pas encore collectée." };
  }
  const when = ago(s.lastFetchAt, now);
  if (s.lastError) {
    return { kind: "error", label: "Erreur", detail: `Dernière collecte ${when} : ${s.lastError}` };
  }
  if (!s.lastFetchCount) {
    return {
      kind: "empty",
      label: "Vide",
      detail: `Dernière collecte ${when} : aucun article récent (7 derniers jours).`,
    };
  }
  const n = s.lastFetchCount;
  return {
    kind: "ok",
    label: "OK",
    detail: `Dernière collecte ${when} : ${n} article${n > 1 ? "s" : ""} récent${n > 1 ? "s" : ""}.`,
  };
}
