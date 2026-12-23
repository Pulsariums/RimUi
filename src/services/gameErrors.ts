import { invoke } from "@tauri-apps/api/core";
import type { ModMetadata } from "../types";
import { normalizeModId } from "../utils/modId";

export interface Report {
  id: string;
  kind: "current" | "previous" | "crash" | "archived";
  modified_ms: number;
  size: number;
}

export interface Issue {
  kind: string;
  message: string;
  detail: string;
  count: number;
  mods: string[];
  /** Sahibi bulunamayan hatanın başladığı oyun ve ondan hemen önce eklenen veya güncellenen modlar. */
  since: { modified_ms: number; mods: string[] } | null;
}

export interface Suspect {
  id: string;
  name: string;
  installed: boolean;
  kinds: string[];
  count: number;
}

export interface Analysis {
  game_version: string | null;
  truncated: boolean;
  suspects: Suspect[];
  issues: Issue[];
}

export interface ModRef {
  package_id: string;
  name: string;
  dir_path: string;
  active: boolean;
}

/** Belleğin neden dolduğu; boyutlar bayt. */
export interface MemoryNeeds {
  mods: { id: string; name: string; files: number; bytes: number }[];
  total: number;
  unpacked: number;
  ram: number;
  page_file: number;
  others: number | null;
  graphics: [used: number, budget: number] | null;
}

export type Level = "critical" | "important" | "minor" | "harmless";
export const LEVELS: Level[] = ["critical", "important", "minor", "harmless"];

/** Hatanın oyuna etkisi. Burada olmayan tür "minor" sayılır: oyun çalışır, modun bir parçası çalışmaz. */
const LEVEL_OF: Record<string, Level> = {
  // Oyun açılmaz veya kapanır.
  mods_reset: "critical", memory: "critical", disk: "critical", graphics: "critical", native_crash: "critical",
  // Oynanışı yavaşlatır, bozar veya kayıttan içerik kaybettirir.
  old_harmony: "important", mod_dead: "important", runtime: "important", save: "important", dlc_files: "important", dlc_blocked: "important",
  // Yapılacak bir şey yok.
  odd_id: "harmless", texture: "harmless", about_note: "harmless"
};
export const levelOf = (kinds: string[]): Level =>
  LEVELS[Math.min(...kinds.map(k => LEVELS.indexOf(LEVEL_OF[k] ?? "minor")))];

export const listReports = async (): Promise<Report[]> => (await invoke<Report[]>("list_game_logs")) ?? [];
export const analyzeReport = (id: string, mods: ModRef[]): Promise<Analysis> => invoke<Analysis>("analyze_game_log", { id, mods });

export const memoryNeeds = (id: string, mods: ModRef[]): Promise<MemoryNeeds> => invoke<MemoryNeeds>("memory_needs", { id, mods });

/** Hatanın oyundan oyuna değişmeyen yüzü. */
const signature = (message: string): string => message.replace(/0x[0-9a-f]+|\d+/gi, "#");

export interface ModError {
  level: Level;
  kinds: string[];
}

/** Son oyunun kaydında hata veren modlar; listelerdeki işaretlerin kaynağı. */
class GameErrors {
  private report: Report | null = null;
  private previousMs = 0;
  private byMod = new Map<string, ModError>();
  private issues: Issue[] = [];
  private working = false;
  private readonly listeners = new Set<() => void>();

  public subscribe(listener: () => void): void {
    this.listeners.add(listener);
  }

  /** Kayıt değişmediyse yeniden okumaz. */
  public async refresh(mods: ModRef[]): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      const reports = await listReports();
      const last = reports.find(r => r.kind === "current");
      if (!last || (last.id === this.report?.id && last.modified_ms === this.report.modified_ms && last.size === this.report.size)) return;
      const result = await analyzeReport(last.id, mods);
      if (!result) return;
      this.report = last;
      this.previousMs = reports.find(r => r.kind === "previous")?.modified_ms ?? 0;
      this.issues = result.issues;
      this.byMod = new Map(result.suspects
        .map((s): [string, ModError] => [normalizeModId(s.id), { level: levelOf(s.kinds), kinds: s.kinds }])
        .filter(([, e]) => e.level !== "harmless"));
      this.listeners.forEach(l => l());
    } catch (err) {
      console.warn("Son oyunun kaydı okunamadı:", err);
    } finally {
      this.working = false;
    }
  }

  /** Oyundan sonra yenilenen modun eski hatası artık söylenmez. */
  public of(mod: ModMetadata): ModError | undefined {
    const error = this.byMod.get(normalizeModId(mod.package_id));
    return error && (mod.mtime ?? 0) <= (this.report?.modified_ms ?? 0) ? error : undefined;
  }

  /** Hatasız mod en sonda. */
  public rank(mod: ModMetadata): number {
    const error = this.of(mod);
    return error ? LEVELS.indexOf(error.level) : LEVELS.length;
  }

  /** Şüpheliler kapatılırken izlenecek hatalar: önce sahibi bilinmeyenler, yoksa şüphelilerinkiler. */
  public watch(ids: string[]): Watch | null {
    if (!this.report) return null;
    const real = this.issues.filter(i => levelOf([i.kind]) !== "harmless");
    const unowned = real.filter(i => i.mods.length === 0);
    const errors = unowned.length > 0 ? unowned : real.filter(i => i.mods.some(m => ids.includes(normalizeModId(m))));
    return errors.length > 0 ? { since: this.report.modified_ms, errors: [...new Set(errors.map(i => signature(i.message)))] } : null;
  }

  /** İzleme başladıktan sonra yeni bir oyun açıldıysa hâlâ görülen hata sayısı. */
  public stillSeen(watch: Watch): number | null {
    // Oyun açılırken eski kaydı "bir önceki" yapar; o kayıt izlemenin başındakinden eskiyse yeni oyun yoktur.
    if (!this.report || this.report.modified_ms <= watch.since || this.previousMs < watch.since) return null;
    const now = new Set(this.issues.map(i => signature(i.message)));
    return watch.errors.filter(e => now.has(e)).length;
  }
}

export interface Watch {
  since: number;
  errors: string[];
}

export const gameErrors = new GameErrors();
