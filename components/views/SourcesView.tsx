"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import type { Article, CategoryId } from "@/lib/types";
import { categoryColor, CATEGORY_MAP } from "@/lib/categories";
import { getSupabaseBrowser } from "@/lib/supabaseBrowser";
import {
  listWorkspaceSources,
  pauseSource,
  removeSource,
  type WorkspaceSource,
} from "@/lib/sourcePrefs";
import { ScanOverlay } from "@/components/ScanOverlay";
import { sourceHealth } from "@/lib/sourceHealth";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

// "rss" + "tech" → "RSS · Tech" (comme le design). Source perso → "· perso".
function prettyType(s: WorkspaceSource) {
  if (s.own) return "Flux RSS · perso";
  const cat = CATEGORY_MAP[s.sector as CategoryId]?.label ?? s.sector;
  const kind =
    s.kind === "rss"
      ? "RSS"
      : s.kind === "producthunt"
        ? "Product Hunt"
        : s.kind === "devto"
          ? "API"
          : s.kind === "hn"
            ? "Hacker News"
            : s.kind.toUpperCase();
  return `${kind} · ${cat}`;
}

export function SourcesView({
  articles = [],
  onSourceAdded,
}: {
  articles?: Article[];
  onSourceAdded?: () => void;
}) {
  const [sources, setSources] = useState<WorkspaceSource[]>([]);
  const [url, setUrl] = useState("");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "active" | "paused">("all");

  async function load() {
    setSources(await listWorkspaceSources());
  }

  useEffect(() => {
    load();
  }, []);

  async function add() {
    const u = url.trim();
    if (!u) return;
    setError(null);
    setNote(null);
    const sb = getSupabaseBrowser();
    const token = (await sb?.auth.getSession())?.data.session?.access_token;
    if (!token) {
      setError("Session expirée — reconnecte-toi.");
      return;
    }
    setScanning(true);
    try {
      const res = await fetch("/api/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ url: u }),
      });
      const d = await res.json();
      if (d.error === "invalid_feed" || d.error === "invalid_url") {
        setError("Ce lien n'est pas un flux RSS valide.");
      } else if (d.error) {
        setError("Ajout impossible. Réessaie.");
      } else {
        setUrl("");
        // Deux chiffres honnêtes (T10) : trouvés vs ajoutés au fil (enrichis `ok`).
        const found = d.count ?? 0;
        const added = d.ok ?? 0;
        const s = (n: number) => (n > 1 ? "s" : "");
        setNote(`« ${d.name} » ajoutée — ${found} trouvé${s(found)}, ${added} ajouté${s(added)} au fil.`);
        toast(
          found > 0
            ? `Source ajoutée · ${found} article${s(found)} trouvé${s(found)}, ${added} ajouté${s(added)} au fil`
            : `Source ajoutée · ${d.name} (aucun article récent)`,
          { icon: "+", color: "#4E8D6E" },
        );
        await load();
        onSourceAdded?.(); // rafraîchit le fil principal (nouveaux articles)
      }
    } catch {
      setError("Ajout impossible. Réessaie.");
    } finally {
      setScanning(false);
    }
  }

  // Volume réel par source (articles du fil chargé venant de cette source, par nom).
  const countBySource = useMemo(() => {
    const m: Record<string, number> = {};
    for (const a of articles) m[a.source] = (m[a.source] ?? 0) + 1;
    return m;
  }, [articles]);

  async function togglePause(s: WorkspaceSource) {
    const willPause = !s.paused;
    setSources((arr) => arr.map((x) => (x.id === s.id ? { ...x, paused: willPause } : x)));
    await pauseSource(s.id, willPause);
    toast(willPause ? "Source mise en pause" : "Source réactivée", {
      icon: willPause ? "⏸" : "▶",
      color: willPause ? "#C8663A" : "#4E8D6E",
    });
    onSourceAdded?.(); // le feed change (pause masque les articles) → rafraîchir
  }

  // Retirer = désabonnement immédiat du workspace (ré-abonnable en ré-ajoutant).
  async function remove(s: WorkspaceSource) {
    setSources((arr) => arr.filter((x) => x.id !== s.id));
    await removeSource(s.id);
    toast("Source retirée", { icon: "🗑", color: "#C8663A" });
    onSourceAdded?.();
  }

  const shown = sources.filter((s) =>
    filter === "active" ? !s.paused : filter === "paused" ? s.paused : true,
  );

  return (
    <div>
      {scanning && <ScanOverlay />}

      <h1 className="mb-1 text-[26px] font-bold tracking-[-0.015em] text-foreground">Sources</h1>
      <p className="mb-6 max-w-[560px] text-[13px] leading-[1.5] text-foreground/55">
        Radar écoute ces sources en continu, dédoublonne, résume avec l'IA — tu décides quelles voix
        comptent.
      </p>

      {/* Ajouter une source */}
      <div className="mb-2.5 font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-foreground/40">
        Ajouter une source
      </div>
      <div className="mb-2 flex gap-2.5">
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
          placeholder="https://…"
          className="min-w-0 flex-1 rounded-full border border-border bg-card px-[18px] py-[11px] text-[13px] text-foreground outline-none placeholder:text-foreground/40"
        />
        <button
          onClick={add}
          disabled={scanning || !url.trim()}
          className="inline-flex shrink-0 items-center gap-2 rounded-full bg-primary px-5 text-[12.5px] font-bold text-white transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {scanning ? <Loader2 size={14} className="animate-spin" /> : null}
          Ajouter →
        </button>
      </div>
      {error && <p className="mb-2 text-[12px] text-destructive">{error}</p>}
      {note && <p className="mb-2 text-[12px] text-[#4E8D6E]">{note}</p>}

      {/* Sources surveillées */}
      <div className="mb-3 mt-6 flex items-center justify-between gap-3">
        <div className="font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] text-foreground/40">
          Sources surveillées · {sources.length}
        </div>
        <div className="flex gap-0.5 rounded-full bg-foreground/[0.06] p-[3px]">
          {(
            [
              { id: "all", label: "Toutes" },
              { id: "active", label: "Actives" },
              { id: "paused", label: "Pause" },
            ] as { id: typeof filter; label: string }[]
          ).map((f) => (
            <button
              key={f.id}
              onClick={() => setFilter(f.id)}
              className={cn(
                "rounded-full px-3 py-[5px] text-[10.5px] font-semibold transition-colors",
                filter === f.id
                  ? "bg-card text-foreground shadow-[0_1px_2px_rgba(26,10,8,.08)]"
                  : "text-foreground/50 hover:text-foreground",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {shown.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-foreground/45">Aucune source dans ce filtre.</p>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {shown.map((s) => {
            const paused = s.paused;
            // Le compte vient du feed CHARGÉ : tant qu'il ne l'est pas, on ne
            // prétend pas « 0 » ni un statut santé (T10 — honnêteté du compteur).
            const feedLoaded = articles.length > 0;
            const count = countBySource[s.name] ?? 0;
            // Santé = DERNIÈRE COLLECTE RÉELLE de la source (plus déduite du fil
            // chargé : l'ancien « Lent » était faux, règle 8).
            const health = sourceHealth(s);
            const NEUTRAL = { color: "rgba(26,10,8,.5)", bg: "rgba(26,10,8,.07)" };
            const healthMeta = {
              label: health.label,
              ...(health.kind === "ok"
                ? { color: "#4E8D6E", bg: "rgba(78,141,110,.14)" }
                : health.kind === "error"
                  ? { color: "#B3261E", bg: "rgba(179,38,30,.12)" }
                  : health.kind === "empty"
                    ? { color: "#C8663A", bg: "rgba(200,102,58,.16)" }
                    : NEUTRAL),
            };
            const color = s.own ? "#FF5A47" : categoryColor(s.sector as CategoryId);
            return (
              <div
                key={s.id}
                className="flex flex-col gap-3 rounded-[13px] border border-border bg-card p-[15px_17px]"
              >
                <div className="flex items-center gap-2.5">
                  <span className="h-[9px] w-[9px] shrink-0 rounded-full" style={{ background: color }} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-semibold leading-[1.2] text-foreground">
                      {s.name}
                    </div>
                    <div className="mt-0.5 truncate text-[10.5px] text-foreground/50">{prettyType(s)}</div>
                  </div>
                  <span
                    className="shrink-0 rounded-full px-2 py-0.5 font-mono text-[9.5px] font-bold uppercase tracking-[0.04em]"
                    style={{ background: healthMeta.bg, color: healthMeta.color }}
                    title={health.detail}
                  >
                    {healthMeta.label}
                  </span>
                </div>

                <div className="font-mono text-[10.5px] tracking-[0.02em] text-foreground/55">
                  {feedLoaded ? `${count} art.` : "—"} · dans le fil
                </div>

                <div className="flex gap-1.5">
                  <button
                    onClick={() => togglePause(s)}
                    className={cn(
                      "flex-1 rounded-2xl border py-[6px] text-[11.5px] font-semibold transition-colors",
                      paused
                        ? "border-border bg-transparent text-foreground/55 hover:text-foreground"
                        : "border-[#4E8D6E]/45 bg-[#4E8D6E]/10 text-[#4E8D6E]",
                    )}
                  >
                    {paused ? "En pause" : "Actif"}
                  </button>
                  <button
                    onClick={() => remove(s)}
                    className="rounded-2xl border border-border bg-transparent px-3 py-[6px] text-[11.5px] font-medium text-foreground/55 transition-colors hover:border-[#C8663A] hover:text-[#C8663A]"
                  >
                    Retirer
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
