import { emit, listen } from "@tauri-apps/api/event";
import { normalizeModId } from "../utils/modId";

/** Kullanıcının modlara koyduğu işaret. Presete değil kullanıcıya aittir; mod silinse de kalır, bütün pencerelerde aynıdır. */
class MarkStore {
  private ids: Set<string>;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly key: string, private readonly event: string) {
    this.ids = this.read();
    void listen(event, () => {
      this.ids = this.read();
      this.notify();
    }).catch(() => {});
  }

  private read(): Set<string> {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(this.key) ?? "[]");
      return new Set(Array.isArray(saved) ? saved.map(id => normalizeModId(String(id))) : []);
    } catch {
      return new Set();
    }
  }

  public has(id: string): boolean {
    return this.ids.has(normalizeModId(id));
  }

  public all(): string[] {
    return [...this.ids];
  }

  /** Hepsi işaretliyse kaldırır, değilse hepsini işaretler. */
  public toggle(ids: string[]): void {
    const list = ids.map(normalizeModId).filter(Boolean);
    this.set(list, !list.every(id => this.has(id)));
  }

  public set(ids: string[], marked: boolean): void {
    // Diğer pencerenin son yazdığı ezilmesin.
    this.ids = this.read();
    for (const id of ids.map(normalizeModId).filter(Boolean)) {
      if (marked) this.ids.add(id);
      else this.ids.delete(id);
    }
    localStorage.setItem(this.key, JSON.stringify([...this.ids]));
    this.notify();
    void emit(this.event, {}).catch(() => {});
  }

  public subscribe(listener: () => void): void {
    this.listeners.add(listener);
  }

  private notify(): void {
    this.listeners.forEach(l => l());
  }
}

export const favorites = new MarkStore("rimui_favorites", "favorites-changed");
/** Sorun çıkardığından şüphelenilen modlar. */
export const suspects = new MarkStore("rimui_suspects", "suspects-changed");
