import { emit, listen } from "@tauri-apps/api/event";
import { normalizeModId } from "../utils/modId";

const STORAGE_KEY = "rimui_favorites";
const CHANGED = "favorites-changed";

/** Favoriler presete değil kullanıcıya aittir; mod silinse de kalır. */
class FavoritesStore {
  private ids = FavoritesStore.read();
  private readonly listeners = new Set<() => void>();

  constructor() {
    // Diğer pencerede yapılan değişiklik
    void listen(CHANGED, () => {
      this.ids = FavoritesStore.read();
      this.notify();
    }).catch(() => {});
  }

  private static read(): Set<string> {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      return new Set(Array.isArray(saved) ? saved.map(id => normalizeModId(String(id))) : []);
    } catch {
      return new Set();
    }
  }

  public has(id: string): boolean {
    return this.ids.has(normalizeModId(id));
  }

  /** Hepsi favoriyse çıkarır, değilse hepsini ekler. */
  public toggle(ids: string[]): void {
    // Diğer pencerenin son yazdığı ezilmesin.
    this.ids = FavoritesStore.read();
    const list = ids.map(normalizeModId).filter(Boolean);
    const remove = list.every(id => this.ids.has(id));
    for (const id of list) {
      if (remove) this.ids.delete(id);
      else this.ids.add(id);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...this.ids]));
    this.notify();
    void emit(CHANGED, {}).catch(() => {});
  }

  public subscribe(listener: () => void): void {
    this.listeners.add(listener);
  }

  private notify(): void {
    this.listeners.forEach(l => l());
  }
}

export const favorites = new FavoritesStore();
