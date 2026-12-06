import { ModGroup, HistoryEntry } from "./mod";

export interface ModProfile {
  /** Kalıcı kimlik — isim değişse de referans kararlı kalır */
  id?: string;
  name: string;
  /** İsteğe bağlı açıklama — preset modalından girilir */
  description?: string;
  active_mods: string[];
  groups?: ModGroup[];
  dead_mods?: string[];
  health?: "normal" | "has_kayip" | "bozuk";
  history?: HistoryEntry[];
  /** Kalıcı redo yığını — uygulama kapanınca da korunur */
  redo_history?: HistoryEntry[];
  /** Kütüphane (pasif) rafının kanonik görsel sırası */
  library_order?: string[];
  isDefault?: boolean;
  created_at?: number;
  updated_at?: number;
}

/**
 * Rust tarafındaki kanonik profil dosyasının biçimi.
 * localStorage yalnızca açılış önbelleğidir; asıl kaynak bu dosyadır.
 */
export interface ProfileLibraryFile {
  schemaVersion: number;
  profiles: ModProfile[];
  lastSelected: string | null;
}
