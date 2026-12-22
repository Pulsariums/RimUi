import type { ModMetadata } from "../types";
import { normalizeModId } from "../utils/modId";

export interface ModRef {
  name: string;
  workshop_id?: string;
}

type RefMap = Record<string, ModRef>;

const STORAGE_KEY = "rimui_mod_refs";

/** Steam atölye klasöründen veya sayısal klasör adından workshop ID çıkarır. */
export function workshopIdFromPath(dirPath?: string): string | undefined {
  const normalized = (dirPath || "").replace(/\\/g, "/");
  const inWorkshop = normalized.match(/workshop\/content\/294100\/(\d{5,})/i);
  if (inWorkshop) return inWorkshop[1];
  const base = normalized.split("/").filter(Boolean).pop();
  return base && /^\d{5,}$/.test(base) ? base : undefined;
}

function load(): RefMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as RefMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

class ModRefStore {
  private refs: RefMap = load();

  public get(packageId: string): ModRef | undefined {
    return this.refs[normalizeModId(packageId)];
  }

  public saveFromMod(mod: ModMetadata): void {
    const id = normalizeModId(mod.package_id);
    const workshopId = mod.workshop_id || workshopIdFromPath(mod.dir_path);
    this.refs[id] = {
      name: mod.name?.trim() || id,
      ...(workshopId ? { workshop_id: workshopId } : {})
    };
  }

  /** Dışarıdan gelen paketin bildirdiği ad ve Atölye kimliği; bilinen kayıt ezilmez. */
  public addFromPack(info: Record<string, { name: string; workshop_id: string }>): void {
    for (const [rawId, { name, workshop_id }] of Object.entries(info)) {
      const id = normalizeModId(rawId);
      this.refs[id] ??= { name: name || id, ...(/^\d+$/.test(workshop_id) ? { workshop_id } : {}) };
    }
    this.persist();
  }

  /** Yalnız aktif modlar için tek localStorage yazımı. */
  public saveMany(mods: ModMetadata[]): void {
    for (const mod of mods) this.saveFromMod(mod);
    this.persist();
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.refs));
    } catch {
      // Kota/ağ hatası: kimlikler bellekte kalır, sonraki yazımda tekrar denenir.
    }
  }
}

export const modRefStore = new ModRefStore();
