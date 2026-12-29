"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, Menu, Loader2 } from "lucide-react";
import type { Article } from "@/lib/types";
import type { Notif } from "@/lib/notifications";
import { timeAgo } from "@/lib/format";
import { getSupabaseBrowser } from "@/lib/supabaseBrowser";
import { ThemeToggle } from "./ThemeToggle";

const SEEN_KEY = "radar:seen-notifs";

export function Topbar({
  onResults,
  onClearSearch,
  onBurger,
  notifs = [],
  lastFetchedAt = null,
}: {
  onResults: (articles: Article[], query: string) => void;
  onClearSearch: () => void;
  onBurger: () => void;
  notifs?: Notif[];
  lastFetchedAt?: string | null;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [seen, setSeen] = useState<Set<string>>(new Set());

  // État « déjà vu » persisté (comportement d'une vraie boîte de notifications).
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SEEN_KEY);
      if (raw) setSeen(new Set(JSON.parse(raw) as string[]));
    } catch {}
  }, []);

  const unread = useMemo(() => notifs.filter((n) => !seen.has(n.id)).length, [notifs, seen]);

  function openNotifs() {
    setNotifOpen((v) => {
      const next = !v;
      if (next && notifs.length) {
        const merged = new Set(seen);
        notifs.forEach((n) => merged.add(n.id));
        setSeen(merged);
        try {
          localStorage.setItem(SEEN_KEY, JSON.stringify(Array.from(merged)));
        } catch {}
      }
      return next;
    });
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    }
    const onFocusEvt = () => inputRef.current?.focus();
    window.addEventListener("keydown", onKey);
    window.addEventListener("radar:focus-search", onFocusEvt as EventListener);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("radar:focus-search", onFocusEvt as EventListener);
    };
  }, []);

  async function run() {
    const query = q.trim();
    if (!query) return;
    setLoading(true);
    setNote(null);
    try {
      // Bearer → la recherche est scopée au workspace (respecte les pauses),
      // comme le feed. Sans session, elle retombe sur les curatées actives.
      const token = (await getSupabaseBrowser()?.auth.getSession())?.data.session?.access_token;
      const res = await fetch("/api/search", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ query, mode: "semantic", category: "all" }),
      });
      const data = await res.json();
      if (data?.error === "no_db") {
        setNote("Configure Supabase pour activer la recherche.");
        return;
      }
      if (data?.error) {
        setNote("La recherche a échoué. Réessaie.");
        return;
      }
      onResults(data.articles ?? [], query);
    } catch {
      setNote("La recherche a échoué. Réessaie.");
    } finally {
      setLoading(false);
    }
  }

  function clear() {
    setQ("");
    setNote(null);
    onClearSearch();
  }

  return (
    <header className="sticky top-0 z-20 flex-none border-b border-border bg-background/90 backdrop-blur-md">
      <div className="flex items-center gap-2.5 px-4 py-[13px] sm:gap-4 sm:px-6">
        <button
          onClick={onBurger}
          className="grid h-9 w-9 place-items-center rounded-lg text-foreground/50 hover:text-foreground lg:hidden"
          aria-label="Ouvrir le menu"
        >
          <Menu size={18} />
        </button>

        {/* Recherche unique */}
        <div className="flex w-full max-w-[520px] items-center gap-[10px] rounded-xl border border-border bg-card px-[14px] py-[11px]">
          {loading ? (
            <Loader2 size={15} className="shrink-0 animate-spin text-primary" />
          ) : (
            <Search size={15} className="shrink-0 text-foreground/40" />
          )}
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") run();
              if (e.key === "Escape") clear();
            }}
            placeholder="Rechercher un sujet, une techno, une source…"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-foreground/40"
          />
          {q ? (
            <button
              onClick={clear}
              className="shrink-0 text-[11px] font-semibold text-foreground/40 hover:text-foreground"
            >
              Effacer
            </button>
          ) : (
            <kbd className="hidden shrink-0 rounded-[5px] border border-border px-[5px] py-0.5 font-mono text-[10px] font-semibold text-foreground/35 sm:block">
              ⌘K
            </kbd>
          )}
        </div>

        {/* Thème · Dernière collecte · Notifications */}
        <div className="ml-auto flex items-center gap-2 sm:gap-2.5">
          <ThemeToggle />

          {/* Dernière collecte RÉELLE (max fetched_at). Masqué si inconnu. */}
          {lastFetchedAt && (
            <div className="hidden items-center gap-2 rounded-full bg-[#4E8D6E]/[0.14] px-[14px] py-[7px] md:flex">
              <span className="h-[7px] w-[7px] rounded-full bg-[#4E8D6E]" />
              <span className="whitespace-nowrap text-[11.5px] font-semibold text-[#2F6549] dark:text-[#5FAE8A]">
                Dernière collecte · {timeAgo(lastFetchedAt)}
              </span>
            </div>
          )}

          <div className="relative">
            <button
              onClick={openNotifs}
              aria-label="Notifications"
              className="grid h-9 w-9 place-items-center rounded-[10px] border border-border bg-card transition-colors hover:bg-muted"
            >
              <span className="relative text-[16px] leading-none">
                🔔
                {unread > 0 && (
                  <span className="absolute -right-1.5 -top-1 h-[6px] w-[6px] rounded-full bg-primary ring-2 ring-card" />
                )}
              </span>
            </button>
            {notifOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setNotifOpen(false)} />
                <div className="absolute right-0 top-11 z-40 max-h-[75vh] w-[330px] max-w-[calc(100vw-24px)] origin-top-right overflow-y-auto rounded-[14px] border border-border bg-popover p-2 shadow-[0_24px_48px_-14px_rgba(26,10,8,.3)]">
                  <div className="flex items-center px-3 py-2">
                    <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.12em] text-foreground/55">
                      Notifications
                    </span>
                    <span className="ml-auto font-mono text-[10px] font-semibold text-primary">
                      {unread > 0
                        ? `${String(unread).padStart(2, "0")} nouveau${unread > 1 ? "x" : ""}`
                        : "à jour"}
                    </span>
                  </div>
                  {notifs.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[12px] text-foreground/45">
                      Rien de neuf — reviens après la prochaine synchro.
                    </div>
                  ) : (
                    notifs.map((n) => (
                      <div
                        key={n.id}
                        className="flex items-start gap-2.5 rounded-[10px] px-3 py-2.5 transition-colors hover:bg-foreground/[0.04]"
                      >
                        <span
                          className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full text-[12px] font-bold"
                          style={{ background: `${n.color}22`, color: n.color }}
                        >
                          {n.icon}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[12.5px] font-semibold leading-[1.3] text-foreground">
                            {n.title}
                          </div>
                          <div className="text-[11px] leading-[1.35] text-foreground/55">{n.sub}</div>
                        </div>
                        {n.when && (
                          <span className="whitespace-nowrap pt-0.5 font-mono text-[9.5px] text-foreground/40">
                            {n.when}
                          </span>
                        )}
                      </div>
                    ))
                  )}
                  <div className="mt-1 flex items-center gap-2 border-t border-border px-3 pb-1 pt-2.5 font-mono text-[10px] uppercase tracking-[0.06em] text-foreground/40">
                    <span className="h-[6px] w-[6px] rounded-full bg-[#4E8D6E]" />
                    Notifié 5 min avant chaque brief
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
      {note && (
        <p className="px-4 pb-2 text-[11px] text-[#E0503F] sm:px-6">{note}</p>
      )}
    </header>
  );
}
