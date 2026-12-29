import { describe, it, expect } from "vitest";
import { sourceHealth, ago } from "./sourceHealth";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const base = { paused: false, lastFetchAt: "2026-12-29T09:00:00Z", lastFetchCount: 12, lastError: null };

describe("sourceHealth — badge = dernière collecte RÉELLE (règle 8)", () => {
  it("collecte avec articles → OK + détail chiffré", () => {
    const h = sourceHealth(base, NOW);
    expect(h).toMatchObject({ kind: "ok", label: "OK" });
    expect(h.detail).toContain("il y a 3 h");
    expect(h.detail).toContain("12 articles");
  });
  it("0 article récent → « Vide », plus jamais « Lent »", () => {
    const h = sourceHealth({ ...base, lastFetchCount: 0 }, NOW);
    expect(h.kind).toBe("empty");
    expect(h.label).toBe("Vide");
  });
  it("erreur de collecte → « Erreur » avec le message", () => {
    const h = sourceHealth({ ...base, lastFetchCount: 0, lastError: "Status code 403" }, NOW);
    expect(h.kind).toBe("error");
    expect(h.detail).toContain("Status code 403");
  });
  it("jamais collectée → « — » (on ne prétend rien)", () => {
    expect(sourceHealth({ ...base, lastFetchAt: null, lastFetchCount: null }, NOW).label).toBe("—");
  });
  it("la pause prime sur tout", () => {
    expect(sourceHealth({ ...base, paused: true, lastError: "x" }, NOW).kind).toBe("paused");
  });
  it("ago : minutes / heures / jours", () => {
    expect(ago("2026-12-29T11:59:50Z", NOW)).toBe("à l'instant");
    expect(ago("2026-12-29T11:15:00Z", NOW)).toBe("il y a 45 min");
    expect(ago("2026-12-25T12:00:00Z", NOW)).toBe("il y a 4 j");
  });
});
