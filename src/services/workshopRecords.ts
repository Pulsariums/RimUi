import { invoke } from "@tauri-apps/api/core";

/** Steam'in bir Atölye öğesi için bildirdikleri; Rust tarafında dosyada saklanır. */
export interface WorkshopRecord {
  title: string;
  preview_url: string;
  file_size: number;
  /** Desteklenen oyun sürümleri ve öğenin türü (Mod, Scenario…). */
  tags: string[] | null;
  time_created: number;
  time_updated: number;
  /** Öğe yayından kalktıysa false. */
  available: boolean;
  checked_at: number;
  /** RimUI'nin indirdiği içeriğin Steam'deki zamanı; başka yolla kurulduysa 0. */
  installed_version: number;
}

const HOUR = 3600;

export const fetchWorkshopRecords = (ids: string[], maxAge = 6 * HOUR): Promise<Record<string, WorkshopRecord>> =>
  invoke("workshop_records", { ids: [...new Set(ids.filter(Boolean))], maxAge });

/** Kurulu içeriğin zamanı: biliniyorsa Steam'deki sürümü, bilinmiyorsa klasörün indirilme zamanı. */
export const installedTime = (record: WorkshopRecord, folderMs: number): number =>
  record.installed_version || Math.floor(folderMs / 1000);

export const isOutdated = (record: WorkshopRecord | undefined, folderMs: number): boolean =>
  !!record?.available && record.time_updated > installedTime(record, folderMs);

export const recordVersions = (record: WorkshopRecord): string[] => (record.tags ?? []).filter(t => /^\d+\.\d+$/.test(t));

/** Atölyede senaryolar da vardır; Mods klasöründe işe yaramazlar. */
export const isScenario = (record: WorkshopRecord | undefined): boolean =>
  !!record?.tags?.includes("Scenario") && !record.tags.includes("Mod");

export const workshopUrl = (id: string): string =>
  `https://steamcommunity.com/sharedfiles/filedetails/?id=${encodeURIComponent(id)}`;

export const formatDate = (seconds: number, lang: string): string =>
  seconds > 0 ? new Date(seconds * 1000).toLocaleDateString(lang, { day: "numeric", month: "short", year: "numeric" }) : "—";
