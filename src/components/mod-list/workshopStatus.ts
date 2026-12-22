import { ModService } from "../../services/modService";
import { fetchWorkshopRecords, installedTime, isOutdated, type WorkshopRecord } from "../../services/workshopRecords";
import { modStore } from "../../store";
import type { ModMetadata } from "../../types";
import { downloadMod } from "../../ui/downloadMod";
import { findReplacements, replaceMod, type Replacement } from "../../ui/replaceMod";

/** Ana pencerenin Atölye bilgisi: hangi modun yenisi var, hangisi şu an iniyor. */
class WorkshopStatus {
  private records: Record<string, WorkshopRecord> = {};
  private replacements: Record<string, Replacement> = {};
  private readonly working = new Set<string>();
  private readonly listeners = new Set<() => void>();

  public subscribe(listener: () => void): void {
    this.listeners.add(listener);
  }

  /** Bağlantı yoksa eldeki bilgi kalır; güncelleme düğmesi yalnız bilinen modlarda görünür. */
  public async load(): Promise<void> {
    const ids = modStore.getMods().map(m => m.workshop_id ?? "").filter(Boolean);
    if (ids.length === 0) return;
    void findReplacements(ids).then(found => {
      if (JSON.stringify(found) === JSON.stringify(this.replacements)) return;
      this.replacements = found;
      this.notify();
    });
    try {
      const records = await fetchWorkshopRecords(ids);
      // Pencere her odaklandığında sorulur; değişmeyen bilgi ekranı yeniden çizdirmez.
      if (JSON.stringify(records) === JSON.stringify(this.records)) return;
      this.records = records;
      this.notify();
    } catch (err) {
      console.warn("Atölye bilgisi alınamadı:", err);
    }
  }

  public record(mod: ModMetadata): WorkshopRecord | undefined {
    return mod.workshop_id ? this.records[mod.workshop_id] : undefined;
  }

  public installedAt(mod: ModMetadata): number {
    const record = this.record(mod);
    return record ? installedTime(record, mod.mtime ?? 0) : 0;
  }

  public isOutdated(mod: ModMetadata): boolean {
    return mod.isDead !== true && isOutdated(this.record(mod), mod.mtime ?? 0);
  }

  /** Yazarı bırakmış, yerini başka mod almışsa o mod. */
  public replacement(mod: ModMetadata): Replacement | undefined {
    return mod.workshop_id ? this.replacements[mod.workshop_id] : undefined;
  }

  public async replace(mod: ModMetadata): Promise<void> {
    const next = this.replacement(mod);
    if (!next || !mod.dir_path || this.working.has(mod.package_id)) return;
    this.working.add(mod.package_id);
    this.notify();
    try {
      await replaceMod({ name: mod.name, package_id: mod.package_id, path: mod.dir_path }, next);
    } finally {
      this.working.delete(mod.package_id);
      this.notify();
    }
  }

  public isWorking(mod: ModMetadata): boolean {
    return this.working.has(mod.package_id);
  }

  /** Modu Atölyeden (yeniden) indirir; kimliği bilinmeyen silinmiş mod önce adıyla aranır. */
  public async download(mod: ModMetadata): Promise<void> {
    if (this.working.has(mod.package_id)) return;
    this.working.add(mod.package_id);
    this.notify();
    try {
      const id = mod.workshop_id || await ModService.workshopResolve(mod.package_id, mod.name);
      if (await downloadMod(id, mod.name)) window.dispatchEvent(new CustomEvent("rimui:refresh-library"));
    } catch (err) {
      // Bulunamayan modu komut kendisi bildirir.
      console.error("Atölyede bulunamadı:", mod.package_id, err);
    } finally {
      this.working.delete(mod.package_id);
      this.notify();
    }
  }

  private notify(): void {
    this.listeners.forEach(l => l());
  }
}

export const workshopStatus = new WorkshopStatus();
