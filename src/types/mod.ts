import type { ListDelta } from "../utils/listDelta";

export interface ModMetadata {
  package_id: string;
  name: string;
  author: string;
  version: string;
  description: string;
  url: string;
  preview_path: string;
  supported_versions: string[];
  dependencies: string[];
  dependency_workshop_ids?: Record<string, string>;
  dependency_names?: Record<string, string>;
  load_before: string[];
  load_after: string[];
  incompatible_with?: string[];
  /** Bağımlılık -> onun yerine geçebilen paketler. */
  dependency_alternatives?: Record<string, string[]>;
  dir_path: string;
  /** Steam Workshop ID (varsa) — silinen modu yeniden indirmek için saklanır. */
  workshop_id?: string;
  mtime?: number;
  isDlc?: boolean;      // Bu mod bir DLC mi? (ludeon.royalty, ludeon.biotech vs.)
  isExternal?: boolean;  // Harici kaynaktan mı geldi? (FAZ 4 için)
  isDead?: boolean;      // Fiziksel klasörü yok, silinmiş mod
  /** Senaryoysa: yapıldığı oyun sürümü ve hiçbir kurulu modda bulunmayan içerikleri. */
  scenario?: { gameVersion: string; missing: string[] };
}

export interface ModsConfig {
  active_mods: string[];
  version?: string;
  known_expansions: string[];
}

export interface ModGroup {
  id: string;
  name: string;
  modIds: string[];
  expanded: boolean;
  isSystem?: boolean;  // Sistem grubu (silinemez, sürüklenemez)
}

export type HistoryType =
  | 'toggle' | 'reorder' | 'batch_toggle' | 'group_move' | 'import' | 'sort' | 'dependency' | 'clean'
  /** Liste oyunun dosyasından geldi (oyun içinde değişti veya bir preset oyuna yazıldı). */
  | 'game';

/** Tarihçe adımı: tam liste değil, yalnız önceki hâle göre fark. */
export interface HistoryEntry extends ListDelta {
  type: HistoryType;
  timestamp: number;
}

/** Sıralama sonucu; `ignored` döngü kurduğu için uygulanamayan (önce, sonra) kurallardır. */
export interface SortResult {
  order: string[];
  /** Oyunun kendisinden önce yüklenmesi gerekenler. */
  beforeCore: string[];
  ignored: [string, string][];
}

/** Topluluğun bildirdiği uyumsuzluk; `note` boş olabilir. */
export interface Incompatibility {
  a: string;
  b: string;
  note: string;
}
