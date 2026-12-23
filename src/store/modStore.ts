import { gameErrors } from "../services/gameErrors";
import { favorites, suspects } from "../services/markStore";
import type { ScenarioContent } from "../services/scenarioService";
import { ModMetadata, ModGroup, ModProfile, HistoryType, Incompatibility } from "../types";
import { profileStore } from "./profileStore";
import { DLC_PACKAGE_IDS, isCoreModId, isScenarioId, normalizeModId, normalizeModIdList, sameModId, toModList } from "../utils/modId";
import { i18n } from "../services/i18nService";

type Listener<T> = (data: T) => void;

/**
 * SteamCMD penceresi gibi aynı origin'i paylaşan diğer webview'ların
 * mod listesini okuyabilmesi için localStorage önbellek anahtarı.
 */
export const MODS_CACHE_KEY = "rimwordl_mods_cache";

/** Aktif listede eksik bağımlılık; `installed` kütüphanedeki karşılığıdır, yoksa indirilmesi gerekir. */
export interface MissingDependency {
  id: string;
  installed?: string;
  name: string;
  workshopId?: string;
}

/** Bırakma yeri: bu modun hemen öncesi veya sonrası. */
export type DropPlace = { id: string; after: boolean };

/** `ids` listeden çıkarılıp verilen yere konur; yer `ids` içindeyse o noktanın kendisi geçerlidir. */
function placeInList(list: string[], ids: string[], place?: DropPlace): string[] {
  const moving = new Set(ids);
  const rest = list.filter(id => !moving.has(id));
  const anchor = place ? list.indexOf(normalizeModId(place.id)) : -1;
  if (!place || anchor < 0) return [...rest, ...ids];
  const at = list.slice(0, anchor + (place.after ? 1 : 0)).filter(id => !moving.has(id)).length;
  return [...rest.slice(0, at), ...ids, ...rest.slice(at)];
}

/** Raf kaynak filtresi — "all" dışındaki değerler modSource() ile eşleşir. */
export type ShelfSource = "all" | "favorite" | "error" | "suspect" | "workshop" | "local" | "external" | "scenario" | "dlc" | "dead";
/** Raf görünüm sıralaması — "load" kanonik yükleme sırasıdır. */
export type ShelfSort = "load" | "game" | "favorite" | "error" | "name" | "author" | "updated" | "deps";

export const SCENARIO_GROUP = "__scenarios__";

const SHELF_COLLATOR = new Intl.Collator("tr", { sensitivity: "base" });

/**
 * Tek sıra modeli:
 *  - `activeMods`   : oyun sırası = aktif rafın DOM sırası (tek kanonik dizi)
 *  - `libraryOrder` : pasif rafın DOM sırası (tek kanonik dizi)
 *
 * Ayrı "workspace" / "görsel sıra" dizileri YOKTUR. Sürükleme, toplu taşıma
 * ve tek mod taşıma aynı `placeActiveMods` yolunu kullanır; her mutasyon
 * aktif profile `commit` ile yazılır.
 */
class ModStore {
  constructor() {
    // Gruplar profil-specific'tir; kanonik kaynak profile.groups'tur
    // ve profil seçildiğinde loadWorkspaceFromProfile ile yüklenir.
    // Harici ve ölü kayıtlar taramada görünmediği için önbellekten geri yüklenir.
    this.hydratePersistentMods();
    favorites.subscribe(() => this.notifyMods());
    suspects.subscribe(() => this.notifyMods());
    gameErrors.subscribe(() => this.notifyMods());
  }

  /**
   * Tarama dışında kalan kalıcı kayıtları (harici kaynak, ölü işaretli)
   * localStorage önbelleğinden geri yükler. Taze tarama bunları
   * `setMods`/`addModsChunk` ile günceller; diskte geri gelen ölü mod
   * `normalizeMod` sayesinde canlanır.
   */
  private hydratePersistentMods(): void {
    try {
      const raw = localStorage.getItem(MODS_CACHE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      this.mods = (parsed as ModMetadata[])
        .filter(m => m && typeof m === "object" && (m.isExternal === true || m.isDead === true) && !isCoreModId(m.package_id))
        .map(m => this.normalizeMod(m));
      this.syncLibraryOrder();
      this.buildCache();
    } catch (err) {
      console.warn("[modStore] Mod önbelleği geri yüklenemedi:", err);
    }
  }

  /** Mod listesi önbelleğini debounce'lu yazar (chunk'lı yüklemede tek seferlik). */
  private persistTimer: number | null = null;
  private schedulePersistMods(): void {
    if (this.persistTimer !== null) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      try {
        localStorage.setItem(MODS_CACHE_KEY, JSON.stringify(this.mods));
      } catch (err) {
        console.error("[modStore] Mod önbelleği kaydedilemedi:", err);
      }
    }, 800);
  }

  /**
   * Gelen modları frontend modeline normalize eder.
   * `isDead` taze tarama sonucundan gelir (eski durum ezilmez, sıfırlanır);
   * `isExternal` daha önce işaretlenmişse korunur.
   */
  private normalizeMod(mod: ModMetadata): ModMetadata {
    const id = normalizeModId(mod.package_id);
    const existing = this.modIdMap[id];
    const content = mod.scenario ? this.scenarioContent[id] : undefined;
    if (mod.scenario && content) {
      // Kullandığı mod, bağımlılığıdır; aynı içeriği birden çok mod tanımlıyorsa biri yeter.
      mod = {
        ...mod,
        scenario: { ...mod.scenario, missing: content.missing },
        dependencies: content.needs.map(n => normalizeModId(n[0])),
        dependency_alternatives: Object.fromEntries(content.needs.map(n => [normalizeModId(n[0]), n.slice(1).map(normalizeModId)]))
      };
    }
    return {
      ...mod,
      package_id: id,
      // Oyunun kendisi her zaman vardır; eksik bağımlılık sayılmaz.
      dependencies: (mod.dependencies || []).filter(id => !isCoreModId(id)),
      isDlc: mod.isDlc === true || DLC_PACKAGE_IDS.includes(id),
      isDead: mod.isDead === true,
      isExternal: mod.isExternal === true || existing?.isExternal === true
    };
  }

  private mods: ModMetadata[] = [];
  private scenarioContent: Record<string, ScenarioContent> = {};

  /** Senaryoların gerçekten kullandığı içerikler; listeden sonra gelir. */
  public setScenarioContent(content: Record<string, ScenarioContent>): void {
    if (JSON.stringify(content) === JSON.stringify(this.scenarioContent)) return;
    this.scenarioContent = content;
    this.mods = this.mods.map(m => (m.scenario ? this.normalizeMod(m) : m));
    this.buildCache();
    this.notifyMods();
  }

  private loading: boolean = false;

  /** Kanonik aktif mod listesi — oyun sırası ve aktif rafın DOM sırası. */
  private activeMods: string[] = [];
  /** Kanonik kütüphane (pasif) raf sırası. */
  private libraryOrder: string[] = [];
  /** Profil-specific gruplar - aktif profil değişince yeniden yüklenir */
  private groups: ModGroup[] = [];
  /** Sistem grupları expand state */
  private systemExpanded: Map<string, boolean> = new Map();

  /** package_id → ModMetadata hızlı lookup Map'i (normalize kimlik) */
  private modIdMap: Record<string, ModMetadata> = {};
  /** packageId → bu moda bağımlı olan modların kimlikleri (ters bağımlılık). */
  private reverseDeps: Map<string, Set<string>> = new Map();
  /** Yalnız aktif modlar arasındaki ters bağımlılık sayıları. */
  private activeDepCounts: Map<string, number> = new Map();
  private activeDepCacheVersion = -1;
  /** Aktif mod ID'leri Set'i (hızlı includes kontrolü) */
  private activeIdSet: Set<string> = new Set();

  /** Shelf sonuçları + sistem grupları memoize — her render'da yeniden hesaplama yok. */
  private cacheVersion = 0;
  private shelfCacheVersion = -1;
  private shelfCacheActive: ModMetadata[] = [];
  private shelfCacheLibrary: ModMetadata[] = [];
  private systemGroupsCacheVersion = -1;
  private systemGroupsCache: ModGroup[] = [];

  // ============================================================
  // PER-SHELF FİLTRE — her rafın kendi araması
  // ============================================================
  private activeFilter: string = "";
  private libraryFilter: string = "";

  // ============================================================
  // PER-SHELF KAYNAK / SÜRÜM FİLTRESİ VE GÖRÜNÜM SIRASI
  // ============================================================
  private activeSource: ShelfSource = "all";
  private librarySource: ShelfSource = "all";
  private activeVersion = "all";
  private libraryVersion = "all";
  private activeSort: ShelfSort = "load";
  private gameRank = new Map<string, number>();
  private librarySort: ShelfSort = "load";

  private listeners: Listener<ModMetadata[]>[] = [];
  private activeModsListeners: Listener<string[]>[] = [];

  // Subscriptions
  public subscribe(listener: Listener<ModMetadata[]>) {
    this.listeners.push(listener);
    return () => { this.listeners = this.listeners.filter(l => l !== listener); };
  }

  public subscribeActiveMods(listener: Listener<string[]>) {
    this.activeModsListeners.push(listener);
    return () => { this.activeModsListeners = this.activeModsListeners.filter(l => l !== listener); };
  }

  private groupsListeners: Listener<ModGroup[]>[] = [];
  public subscribeGroups(listener: Listener<ModGroup[]>) {
    this.groupsListeners.push(listener);
    return () => { this.groupsListeners = this.groupsListeners.filter(l => l !== listener); };
  }

  /** Önbellekleri yeniden oluştur (mods/activeMods değişince çağrılır) */
  private buildCache(): void {
    const map: Record<string, ModMetadata> = {};
    for (let i = 0; i < this.mods.length; i++) {
      const m = this.mods[i];
      map[normalizeModId(m.package_id)] = m;
    }
    this.modIdMap = map;
    this.activeIdSet = new Set(this.activeMods);

    // Ters bağımlılık indeksi: "bu modu kimler kullanıyor?"
    this.reverseDeps = new Map();
    for (const mod of this.mods) {
      if (mod.isDead === true) continue;
      const dependentId = normalizeModId(mod.package_id);
      for (const rawDep of mod.dependencies || []) {
        const depId = normalizeModId(rawDep);
        if (!depId || depId === dependentId) continue;
        let set = this.reverseDeps.get(depId);
        if (!set) {
          set = new Set();
          this.reverseDeps.set(depId, set);
        }
        set.add(dependentId);
      }
    }
  }

  public setMods(newMods: ModMetadata[]) {
    const normalized = newMods.map(mod => this.normalizeMod(mod));
    const incoming = new Set(normalized.map(m => normalizeModId(m.package_id)));
    // Tam tarama listesinde olmayan harici/ölü kayıtları koru.
    const preserved = this.mods.filter(m => {
      const id = normalizeModId(m.package_id);
      return !incoming.has(id) && (m.isExternal === true || m.isDead === true);
    });

    this.mods = [...normalized, ...preserved.map(m => this.normalizeMod(m))];
    this.syncLibraryOrder();
    this.buildCache();
    this.notifyMods();
    this.schedulePersistMods();
  }

  /** Chunked loading için: modları ekle/güncelle (aynı kimlik ikilenmez). */
  public addModsChunk(newMods: ModMetadata[]) {
    const index = new Map<string, number>();
    this.mods.forEach((m, i) => index.set(normalizeModId(m.package_id), i));

    for (const mod of newMods) {
      const normalized = this.normalizeMod(mod);
      const id = normalizeModId(normalized.package_id);
      const existingIdx = index.get(id);
      if (existingIdx !== undefined) {
        // Önbellekten gelen ölü/harici kayıt tazelenir (isDead sıfırlanır,
        // isExternal korunur) — aynı mod ikinci kez eklenmez.
        this.mods[existingIdx] = normalized;
      } else {
        index.set(id, this.mods.length);
        this.mods.push(normalized);
      }
    }
    this.syncLibraryOrder();
    this.buildCache();
    this.notifyMods();
    this.schedulePersistMods();
  }

  /**
   * Arka plan senkronizasyonu (SteamCMD indirmesi sonrası):
   * - Diskte yeni beliren modları ekler
   * - Mevcutların ad/sürüm/yol gibi verilerini tazeler
   * - Diskten kaldırılmış olanları (harici kaynaklar ve ölü işaretliler hariç) düşer
   * - Diskten geri gelen ölü modların işaretini TEMİZLER
   * Workspace sırası, profil ve grup düzenini BOZMAZ.
   */
  public syncMods(fresh: ModMetadata[]): { added: number; updated: number; removed: number } {
    const freshMap = new Map(fresh.map(m => [normalizeModId(m.package_id), m]));
    let added = 0;
    let updated = 0;
    let removed = 0;

    // 1) Yeni modlar
    const currentIds = new Set(this.mods.map(m => normalizeModId(m.package_id)));
    const toAdd: ModMetadata[] = [];
    for (const [id, mod] of freshMap) {
      if (!currentIds.has(id)) {
        toAdd.push(mod);
        added++;
      }
    }

    // 2) Silinenler (disken gitmiş, harici kaynak ve ölü işaretli olmayan)
    this.mods = this.mods.filter(mod => {
      const id = normalizeModId(mod.package_id);
      if (mod.isExternal || mod.isDead) return true;
      if (freshMap.has(id)) return true;
      removed++;
      return false;
    });

    // 3) Güncellenenler — ölü mod diskte geri geldiyse işareti temizle
    this.mods = this.mods.map(mod => {
      const freshMod = freshMap.get(normalizeModId(mod.package_id));
      if (!freshMod) return mod;
      const revived = mod.isDead === true;
      const changed =
        revived ||
        mod.name !== freshMod.name ||
        mod.version !== freshMod.version ||
        mod.dir_path !== freshMod.dir_path ||
        // Güncellenen modun adı ve sürümü çoğu zaman aynı kalır; klasörün zamanı değişir.
        mod.mtime !== freshMod.mtime ||
        mod.workshop_id !== freshMod.workshop_id ||
        JSON.stringify(mod.supported_versions) !== JSON.stringify(freshMod.supported_versions);
      if (changed) {
        updated++;
        return this.normalizeMod({ ...freshMod, isDead: false });
      }
      return mod;
    });

    if (toAdd.length > 0) {
      this.mods.push(...toAdd.map(m => this.normalizeMod(m)));
    }

    if (added > 0 || updated > 0 || removed > 0) {
      this.syncLibraryOrder();
      this.buildCache();
      this.notifyMods();
      this.schedulePersistMods();
    }
    return { added, updated, removed };
  }

  /** Modu listeden tamamen kaldır (diskten silme sonrası) */
  public removeMod(packageId: string): void {
    const id = normalizeModId(packageId);
    this.mods = this.mods.filter(m => normalizeModId(m.package_id) !== id);
    this.activeMods = this.activeMods.filter(x => x !== id);
    this.libraryOrder = this.libraryOrder.filter(x => x !== id);
    this.activeIdSet = new Set(this.activeMods);
    // Gruplardan da çıkar
    for (const g of this.groups) {
      g.modIds = g.modIds.filter(x => normalizeModId(x) !== id);
    }
    this.syncLibraryOrder();
    this.buildCache();
    this.notifyMods();
    this.commit("clean");
    this.notifyGroups();
    this.persistGroups();
    this.schedulePersistMods();
  }

  /** Bir modu ölü olarak işaretle (fiziksel dosyası yok) ve kalıcılaştır */
  public markModAsDead(packageId: string, displayName?: string, workshopId?: string) {
    const id = normalizeModId(packageId);
    const existing = this.mods.find(m => normalizeModId(m.package_id) === id);
    if (existing) {
      existing.isDead = true;
      if (displayName?.trim()) existing.name = displayName.trim();
      if (workshopId?.trim()) existing.workshop_id = workshopId.trim();
    } else {
      this.mods.push({
        package_id: id,
        name: displayName?.trim() || id,
        author: "Bilinmiyor",
        version: "",
        description: "Bu mod fiziksel olarak silinmiş.",
        url: "",
        preview_path: "",
        supported_versions: [],
        dependencies: [],
        load_before: [],
        load_after: [],
        dir_path: "",
        workshop_id: workshopId?.trim() || undefined,
        isDead: true
      });
    }
    this.buildCache();
    this.notifyMods();
    this.commit();
    this.schedulePersistMods();
  }

  /** Listeyi bütün olarak değiştirir (sıralama, bağımlılık ekleme); tek geçmiş adımı. */
  public replaceActiveMods(mods: string[], type: HistoryType) {
    this.activeMods = toModList(mods);
    this.activeIdSet = new Set(this.activeMods);
    this.syncLibraryOrder();
    this.commit(type);
  }

  /** Kayıp mod ve sağlık bilgisini listeye göre yeniden yazar; liste değişmez. */
  public refreshHealth(): void {
    this.commit();
  }

  /** Profilden çalışma alanını yükle */
  public loadWorkspaceFromProfile(profile: ModProfile) {
    this.activeMods = toModList(profile.active_mods || []);
    this.activeIdSet = new Set(this.activeMods);
    this.libraryOrder = normalizeModIdList(profile.library_order || []);
    if (this.libraryOrder.length === 0) {
      // Eski profillerde kütüphane sırası yok: mevcut mod listesinden türet.
      this.libraryOrder = this.mods
        .map(m => normalizeModId(m.package_id))
        .filter(id => !this.activeIdSet.has(id));
    }
    this.syncLibraryOrder();
    this.loadGroupsFromProfile(profile);
    this.notifyActiveMods();
  }

  // ============================================================
  // KÜTÜPHANE SIRASI — aktif modlardan türetilir, ayrı localStorage yok
  // ============================================================

  /** libraryOrder'ı güncel mod/aktif kümesiyle hizalar (sırayı korur). */
  private syncLibraryOrder(): void {
    const activeSet = new Set(this.activeMods);
    const known = new Set(this.mods.map(m => normalizeModId(m.package_id)));
    const next = this.libraryOrder.filter(id => known.has(id) && !activeSet.has(id));
    const present = new Set(next);
    for (const m of this.mods) {
      const id = normalizeModId(m.package_id);
      if (!activeSet.has(id) && !present.has(id)) {
        next.push(id);
        present.add(id);
      }
    }
    this.libraryOrder = next;
  }

  /** Çalışma alanını seçili profile yazar, sonra arayüze haber verir. */
  private commit(historyType?: HistoryType): void {
    this.conflictCache = null;
    const profile = profileStore.getActiveProfile();
    if (profile) {
      profileStore.commitWorkspace(profile.id || profile.name, {
        activeMods: this.activeMods,
        deadMods: this.getMissingModIds(this.activeMods),
        health: this.computeHealth(this.activeMods),
        libraryOrder: this.libraryOrder,
        historyType
      });
    }
    if (historyType) this.notifyActiveMods();
  }

  /**
   * Modları aktif listeye verilen yere koyar (raf içi taşıma ve kütüphaneden ekleme);
   * yer verilmezse sona. Tek geçmiş adımı.
   */
  public placeActiveMods(modIds: string[], place?: DropPlace): void {
    const ids = normalizeModIdList(modIds);
    if (ids.length === 0) return;
    const type: HistoryType = ids.every(id => this.activeIdSet.has(id)) ? "reorder" : ids.length > 1 ? "batch_toggle" : "toggle";
    this.replaceActiveMods(placeInList(this.activeMods, ids, place), type);
  }

  /** Kütüphane sırasını değiştirir; aktif olan modlar önce pasifleşir. */
  public placeLibraryMods(modIds: string[], place?: DropPlace): void {
    const ids = normalizeModIdList(modIds);
    const leaving = ids.filter(id => this.activeIdSet.has(id));
    if (leaving.length > 0) this.moveModsBetweenShelves(leaving, false);
    if (!place) return;
    this.libraryOrder = placeInList(this.libraryOrder, ids, place);
    this.notifyMods();
    this.commit();
  }

  // ============================================================
  // UYUMSUZLUKLAR — About.xml ve topluluk kuralları
  // ============================================================

  private communityConflicts: Incompatibility[] = [];
  private conflictCache: { active: string[]; mods: ModMetadata[]; list: Incompatibility[] } | null = null;

  public setCommunityConflicts(list: Incompatibility[]): void {
    this.communityConflicts = list;
    this.conflictCache = null;
    this.notifyMods();
  }

  /** Modun aktif listede olmayan doğrudan bağımlılıkları. */
  public getMissingDependencies(mod: ModMetadata): MissingDependency[] {
    const out: MissingDependency[] = [];
    for (const raw of mod.dependencies || []) {
      const id = normalizeModId(raw);
      const options = [id, ...(mod.dependency_alternatives?.[id] || [])];
      if (!id || sameModId(id, mod.package_id) || options.some(o => this.activeIdSet.has(o))) continue;
      const installed = options.map(o => this.findMod(o)).find(m => m && !m.isDead);
      out.push({
        id,
        installed: installed ? normalizeModId(installed.package_id) : undefined,
        name: installed?.name || mod.dependency_names?.[id] || id,
        workshopId: mod.dependency_workshop_ids?.[id]
      });
    }
    return out;
  }

  /**
   * Kütüphanedeki bağımlılıkları listeye ekler; tek geçmiş adımı. Preset'te sona,
   * sıranın gerçek olduğu Default'ta (`beforeUsers`) onları isteyen ilk modun önüne konur.
   */
  public addDependencies(ids: string[], beforeUsers: boolean): void {
    const list = [...this.activeMods];
    for (const id of normalizeModIdList(ids)) {
      if (list.includes(id)) continue;
      const user = beforeUsers
        ? list.findIndex(other => {
            const m = this.findMod(other);
            return !!m?.dependencies.some(d => d === id || m.dependency_alternatives?.[d]?.includes(id));
          })
        : -1;
      list.splice(user < 0 ? list.length : user, 0, id);
    }
    this.replaceActiveMods(list, "dependency");
  }

  /** Modun aktif listede çakıştığı modların adları. */
  public getConflictsOf(packageId: string): string[] {
    const id = normalizeModId(packageId);
    return this.getActiveConflicts()
      .filter(c => c.a === id || c.b === id)
      .map(c => {
        const other = c.a === id ? c.b : c.a;
        return this.findMod(other)?.name || other;
      });
  }

  /** İkisi de aktif olan uyumsuz çiftler; her çift bir kez. */
  public getActiveConflicts(): Incompatibility[] {
    if (this.conflictCache?.active === this.activeMods && this.conflictCache.mods === this.mods) {
      return this.conflictCache.list;
    }
    const found = new Map<string, Incompatibility>();
    const add = (c: Incompatibility) => {
      if (c.a === c.b || !this.activeIdSet.has(c.a) || !this.activeIdSet.has(c.b)) return;
      const key = [c.a, c.b].sort().join("|");
      if (!found.get(key)?.note) found.set(key, c);
    };
    for (const id of this.activeMods) {
      for (const other of this.findMod(id)?.incompatible_with || []) add({ a: id, b: normalizeModId(other), note: "" });
    }
    this.communityConflicts.forEach(add);
    const list = [...found.values()];
    this.conflictCache = { active: this.activeMods, mods: this.mods, list };
    return list;
  }


  // ============================================================
  // PER-SHELF FİLTRE
  // ============================================================

  public setActiveFilter(query: string): void {
    this.activeFilter = normalizeModId(query);
    this.notifyMods();
  }

  public setLibraryFilter(query: string): void {
    this.libraryFilter = normalizeModId(query);
    this.notifyMods();
  }

  /** Raf kaynak filtresini ayarla ("all" = filtre yok). */
  public setShelfSource(active: boolean, source: ShelfSource): void {
    if (active) this.activeSource = source;
    else this.librarySource = source;
    this.notifyMods();
  }

  /** Raf RimWorld sürüm filtresini ayarla ("all" = filtre yok). */
  public setShelfVersion(active: boolean, version: string): void {
    if (active) this.activeVersion = version;
    else this.libraryVersion = version;
    this.notifyMods();
  }

  /** Raf görünüm sıralamasını ayarla; "load" kanonik sırayı korur. */
  /** Preset'in oyuna yazılacak sırası; aktif rafın "game" görünümü kullanır. */
  public setGameOrder(order: string[]): void {
    if (order.length === this.gameRank.size && order.every((id, i) => this.gameRank.get(id) === i)) return;
    this.gameRank = new Map(order.map((id, i) => [id, i]));
    if (this.activeSort === "game") this.notifyMods();
  }

  private gameVersion = "";
  public setGameVersion(version: string): void {
    if (version === this.gameVersion) return;
    this.gameVersion = version;
    this.notifyMods();
  }

  /** Kartların dış bilgisi (Atölye durumu) değişti. */
  public refreshView(): void {
    this.notifyMods();
  }

  public getGameVersion(): string {
    return this.gameVersion;
  }

  public setShelfSort(active: boolean, sort: ShelfSort): void {
    if (active) this.activeSort = sort;
    else this.librarySort = sort;
    this.notifyMods();
  }

  public getShelfSort(active: boolean): ShelfSort {
    return active ? this.activeSort : this.librarySort;
  }

  /** Belirtilen shelf için filtrelenmiş modları döndür (memoize) */
  public getModsForShelf(targetActive: boolean): ModMetadata[] {
    if (this.shelfCacheVersion !== this.cacheVersion) {
      this.shelfCacheActive = this.computeShelfMods(true);
      this.shelfCacheLibrary = this.computeShelfMods(false);
      this.shelfCacheVersion = this.cacheVersion;
    }
    return targetActive ? this.shelfCacheActive : this.shelfCacheLibrary;
  }

  /** Shelf hesabı — sıra doğrudan kanonik dizilerden gelir. */
  private computeShelfMods(targetActive: boolean): ModMetadata[] {
    const filterQ = targetActive ? this.activeFilter : this.libraryFilter;
    const source = targetActive ? this.activeSource : this.librarySource;
    const version = targetActive ? this.activeVersion : this.libraryVersion;
    const sort = targetActive ? this.activeSort : this.librarySort;
    const ids = targetActive ? this.activeMods : this.libraryOrder;
    const out: ModMetadata[] = [];
    const seen = new Set<string>();

    const passesShelfFilters = (mod: ModMetadata): boolean => {
      if (source === "favorite") {
        if (!favorites.has(mod.package_id)) return false;
      } else if (source === "suspect") {
        if (!suspects.has(mod.package_id)) return false;
      } else if (source === "error") {
        if (!gameErrors.of(mod)) return false;
      } else if (source !== "all" && this.modSource(mod) !== source) return false;
      if (version !== "all" && !(mod.supported_versions || []).includes(version)) return false;
      return true;
    };

    for (const rawId of ids) {
      const id = normalizeModId(rawId);
      if (seen.has(id)) continue;
      const mod = this.modIdMap[id];
      if (!mod) continue;
      if (!targetActive && this.activeIdSet.has(id)) continue;
      if (filterQ && !this.matchesFilter(mod, filterQ)) continue;
      if (!passesShelfFilters(mod)) continue;
      seen.add(id);
      out.push(mod);
    }

    // libraryOrder'da yer almayan pasif modları (yeni eklenen vb.) sona ekle.
    if (!targetActive) {
      for (const mod of this.mods) {
        const id = normalizeModId(mod.package_id);
        if (this.activeIdSet.has(id) || seen.has(id)) continue;
        if (filterQ && !this.matchesFilter(mod, filterQ)) continue;
        if (!passesShelfFilters(mod)) continue;
        seen.add(id);
        out.push(mod);
      }
    }

    // Görünüm sıralaması yalnız kopyalanan sonuç dizisini etkiler;
    // kanonik activeMods / libraryOrder dizilerine dokunulmaz.
    if (sort !== "load") {
      out.sort((a, b) => this.compareShelfMods(sort, a, b));
    }

    return out;
  }

  /** Kaynak sınıflandırması — ölü > senaryo > DLC > harici > Steam atölye yolu > yerel. */
  public modSource(mod: ModMetadata): Exclude<ShelfSource, "all" | "favorite" | "error" | "suspect"> {
    if (mod.isDead === true) return "dead";
    if (mod.scenario) return "scenario";
    if (mod.isDlc === true) return "dlc";
    if (mod.isExternal === true) return "external";
    if (mod.workshop_id) return "workshop";
    return "local";
  }

  /** Görünüm sıralaması karşılaştırıcısı ("load" için çağrılmaz). */
  private compareShelfMods(sort: ShelfSort, a: ModMetadata, b: ModMetadata): number {
    switch (sort) {
      // Favoriler öne geçer, kendi aralarındaki sıra değişmez.
      case "favorite":
        return Number(favorites.has(b.package_id)) - Number(favorites.has(a.package_id));
      case "error":
        return gameErrors.rank(a) - gameErrors.rank(b);
      case "game": {
        const rank = (m: ModMetadata) => this.gameRank.get(normalizeModId(m.package_id)) ?? Infinity;
        return rank(a) - rank(b) || 0;
      }
      case "name":
        return SHELF_COLLATOR.compare(a.name, b.name);
      case "author": {
        const byAuthor = SHELF_COLLATOR.compare(a.author, b.author);
        return byAuthor !== 0 ? byAuthor : SHELF_COLLATOR.compare(a.name, b.name);
      }
      case "updated":
        return (b.mtime || 0) - (a.mtime || 0);
      case "deps": {
        const byDeps = (b.dependencies?.length || 0) - (a.dependencies?.length || 0);
        return byDeps !== 0 ? byDeps : SHELF_COLLATOR.compare(a.name, b.name);
      }
      default:
        return 0;
    }
  }

  private matchesFilter(mod: ModMetadata, query: string): boolean {
    return (
      normalizeModId(mod.name).includes(query) ||
      normalizeModId(mod.package_id).includes(query) ||
      normalizeModId(mod.author).includes(query) ||
      normalizeModId(mod.version).includes(query) ||
      normalizeModId((mod.supported_versions || []).join(" ")).includes(query)
    );
  }

  /** Profilden grup yükle (profil-specific gruplar) */
  public loadGroupsFromProfile(profile: ModProfile | null) {
    if (profile && profile.groups && profile.groups.length > 0) {
      this.groups = profile.groups;
    } else {
      this.groups = [];
    }
    this.notifyGroups();
  }

  /** Mevcut grupları profile-specific formatta döndür (kaydetmek için) */
  public getGroupsForProfile(): ModGroup[] {
    return this.groups;
  }

  /**
   * Grupları hedef profilin kendisine yazar (kanonik kaynak: profile.groups).
   * Aktif çalışma alanının grupları başka profile enjekte edilmez.
   */
  private persistGroups(): void {
    const profile = profileStore.getActiveProfile();
    if (!profile) return;
    profileStore.saveGroupsToProfile(
      profile.id || profile.name,
      this.groups.map(g => ({ ...g, modIds: [...g.modIds] }))
    );
  }

  public createGroup(name: string) {
    const newGroup: ModGroup = {
      id: crypto.randomUUID(),
      name,
      modIds: [],
      expanded: true
    };
    this.groups.push(newGroup);
    this.notifyGroups();
    this.persistGroups();
    return newGroup.id;
  }

  public deleteGroup(groupId: string) {
    this.groups = this.groups.filter(g => g.id !== groupId);
    this.notifyGroups();
    this.persistGroups();
  }

  public updateGroupName(groupId: string, name: string) {
    const group = this.groups.find(g => g.id === groupId);
    if (group) {
      group.name = name;
      this.notifyGroups();
      this.persistGroups();
    }
  }

  public addModToGroup(groupId: string, modId: string) {
    const group = this.groups.find(g => g.id === groupId);
    const normalized = normalizeModId(modId);
    if (group && !group.modIds.some(id => normalizeModId(id) === normalized)) {
      group.modIds.push(normalized);
      this.notifyGroups();
      this.persistGroups();
    }
  }

  public removeModFromGroup(groupId: string, modId: string) {
    const group = this.groups.find(g => g.id === groupId);
    const normalized = normalizeModId(modId);
    if (group) {
      group.modIds = group.modIds.filter(id => normalizeModId(id) !== normalized);
      this.notifyGroups();
      this.persistGroups();
    }
  }

  /** Sistem grubu aç-kapa anahtarı — raf başına ayrı durum. */
  private systemExpandKey(groupId: string, targetActive: boolean): string {
    return `${groupId}:${targetActive ? "active" : "library"}`;
  }

  /** Grup genişletilmiş mi? Sistem gruplarında raf (aktif/kütüphane) ayrıdır. */
  public isGroupExpanded(groupId: string, targetActive: boolean): boolean {
    if (groupId === "__dead__" || groupId === "__dlc__") {
      return this.systemExpanded.get(this.systemExpandKey(groupId, targetActive)) ?? true;
    }
    return this.groups.find(g => g.id === groupId)?.expanded ?? true;
  }

  public toggleGroupExpand(groupId: string, targetActive: boolean = true) {
    // Sistem grupları — raf başına bağımsız durum
    if (groupId === '__dead__' || groupId === '__dlc__') {
      const key = this.systemExpandKey(groupId, targetActive);
      const current = this.isGroupExpanded(groupId, targetActive);
      this.systemExpanded.set(key, !current);
      this.notifyGroups();
      return;
    }
    // Kullanıcı grupları
    const group = this.groups.find(g => g.id === groupId);
    if (group) {
      group.expanded = !group.expanded;
      this.notifyGroups();
      this.persistGroups();
    }
  }

  /** Toggle mod (tek mod — batch versiyonunu kullanır) */
  public toggleMod(packageId: string) {
    this.toggleMods([packageId]);
  }

  /** Birden çok modu TEK history adımı olarak toggle et (30 mod = 1 adım) */
  public toggleMods(packageIds: string[]) {
    if (packageIds.length === 0) return;
    const ids = normalizeModIdList(packageIds);
    if (ids.length === 0) return;

    for (const normalizedId of ids) {
      const idx = this.activeMods.indexOf(normalizedId);
      if (idx > -1) {
        this.activeMods.splice(idx, 1);
      } else {
        this.activeMods.push(normalizedId);
      }
    }
    this.activeMods = toModList(this.activeMods);
    this.activeIdSet = new Set(this.activeMods);
    this.syncLibraryOrder();
    this.commit(ids.length > 1 ? "batch_toggle" : "toggle");
  }

  /** Tek modu raflar arası taşı (batch versiyonunu kullanır) */
  public moveModBetweenShelves(modId: string, targetActive: boolean, targetModId?: string) {
    this.moveModsBetweenShelves([modId], targetActive, targetModId);
  }

  /** Birden çok modu TEK history adımı olarak raflar arası taşı */
  public moveModsBetweenShelves(modIds: string[], targetActive: boolean, targetModId?: string) {
    if (modIds.length === 0) return;
    const ids = normalizeModIdList(modIds);
    if (ids.length === 0) return;

    this.activeMods = this.activeMods.filter(id => !ids.includes(id));
    if (targetActive) {
      let insertIdx = -1;
      if (targetModId) {
        insertIdx = this.activeMods.indexOf(normalizeModId(targetModId));
      }
      if (insertIdx > -1) {
        this.activeMods.splice(insertIdx, 0, ...ids);
      } else {
        this.activeMods.push(...ids);
      }
      this.activeMods = toModList(this.activeMods);
    }
    this.activeIdSet = new Set(this.activeMods);
    this.syncLibraryOrder();
    this.commit(ids.length > 1 ? "batch_toggle" : "toggle");
  }

  public moveGroupBetweenShelves(groupId: string, targetActive: boolean) {
    const group = this.groups.find(g => g.id === groupId);
    if (!group) return;

    const members = new Set(group.modIds.map(normalizeModId));
    this.activeMods = targetActive
      ? toModList([...this.activeMods, ...members])
      : this.activeMods.filter(id => !members.has(id));
    this.activeIdSet = new Set(this.activeMods);
    this.syncLibraryOrder();
    this.commit("group_move");
  }

  /** Sistem gruplarını döndür (otomatik) — memoize edilmiş */
  public getSystemGroups(): ModGroup[] {
    if (this.systemGroupsCacheVersion !== this.cacheVersion) {
      this.systemGroupsCache = this.computeSystemGroups();
      this.systemGroupsCacheVersion = this.cacheVersion;
    }
    return this.systemGroupsCache;
  }

  /**
   * Verilen aktif mod listesinin sağlık durumunu hesaplar.
   * - 'bozuk': aktif modların HİÇBİRİ diskte mevcut değil (hepsi kayıp/ölü)
   * - 'has_kayip': en az bir aktif mod kayıp (dead)
   * - 'normal': tümü mevcut
   */
  public computeHealth(modIds: string[]): "normal" | "has_kayip" | "bozuk" {
    if (!modIds || modIds.length === 0) return "normal";
    let found = 0;
    let missing = 0;
    for (const id of modIds) {
      const m = this.modIdMap[normalizeModId(id)];
      if (!m || m.isDead) missing++;
      else found++;
    }
    if (found === 0) return "bozuk";
    if (missing > 0) return "has_kayip";
    return "normal";
  }

  /** Kayıp (dead) mod ID'lerini döndür */
  public getMissingModIds(modIds: string[]): string[] {
    return modIds.filter(id => {
      const m = this.modIdMap[normalizeModId(id)];
      return !m || m.isDead;
    }).map(normalizeModId);
  }

  private computeSystemGroups(): ModGroup[] {
    const systemGroups: ModGroup[] = [];

    // DLC'ler grubu — her iki rafta da en üstte görünür
    const dlcMods = this.mods.filter(m => m.isDlc);
    if (dlcMods.length > 0) {
      systemGroups.push({
        id: '__dlc__',
        name: i18n.t('dlc_group'),
        modIds: dlcMods.map(m => normalizeModId(m.package_id)),
        expanded: true,
        isSystem: true
      });
    }

    // Senaryolar: yükleme sırasının dışındadır. Aktif raftaki kayıp senaryo da bu gruptadır.
    const scenarios = this.mods.filter(m => isScenarioId(m.package_id) && (!m.isDead || this.activeIdSet.has(normalizeModId(m.package_id))));
    if (scenarios.length > 0) {
      systemGroups.push({
        id: SCENARIO_GROUP,
        name: i18n.t('scenario_group'),
        modIds: scenarios.map(m => normalizeModId(m.package_id)),
        expanded: true,
        isSystem: true
      });
    }

    // Silinen modlar grubu — aktif rafta hayaleti gösterilenler buraya tekrar düşmez.
    const deadMods = this.mods.filter(m => m.isDead && !this.activeIdSet.has(normalizeModId(m.package_id)));
    if (deadMods.length > 0) {
      systemGroups.push({
        id: '__dead__',
        name: i18n.t('dead_group'),
        modIds: deadMods.map(m => normalizeModId(m.package_id)),
        expanded: true,
        isSystem: true
      });
    }

    return systemGroups;
  }

  // Getters
  public getMods(): ModMetadata[] {
    return [...this.mods].sort((a, b) => a.name.localeCompare(b.name));
  }

  public findMod(modId: string): ModMetadata | undefined {
    return this.modIdMap[normalizeModId(modId)];
  }

  /** Verilen moda bağımlı olan canlı modları ada göre sıralı döndürür. */
  public getDependents(packageId: string): ModMetadata[] {
    const ids = this.reverseDeps.get(normalizeModId(packageId));
    if (!ids || ids.size === 0) return [];
    const out: ModMetadata[] = [];
    for (const id of ids) {
      const mod = this.modIdMap[id];
      if (mod && mod.isDead !== true) out.push(mod);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Yalnız aktif yükleme sırasındaki bağımlı modlar. */
  public getActiveDependents(packageId: string): ModMetadata[] {
    const key = normalizeModId(packageId);
    const ids = this.reverseDeps.get(key);
    if (!ids || ids.size === 0) return [];
    const out: ModMetadata[] = [];
    for (const id of ids) {
      if (!this.activeIdSet.has(id)) continue;
      const mod = this.modIdMap[id];
      if (mod && mod.isDead !== true) out.push(mod);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Aktif modlar arasında bu moda bağımlı olanların sayısı (kart rozeti). */
  public getActiveDependentCount(packageId: string): number {
    this.ensureActiveDepCounts();
    return this.activeDepCounts.get(normalizeModId(packageId)) ?? 0;
  }

  private ensureActiveDepCounts(): void {
    if (this.activeDepCacheVersion === this.cacheVersion) return;
    const counts = new Map<string, number>();
    for (const [depId, dependentIds] of this.reverseDeps) {
      let count = 0;
      for (const id of dependentIds) {
        if (this.activeIdSet.has(id)) count++;
      }
      if (count > 0) counts.set(depId, count);
    }
    this.activeDepCounts = counts;
    this.activeDepCacheVersion = this.cacheVersion;
  }

  public getActiveProfileMods(): string[] { return this.activeMods; }
  public getGroups(): ModGroup[] { return this.groups; }
  public isLoading(): boolean { return this.loading; }

  // ============================================================
  // External Mod (Harici Kaynak) Yönetimi
  // ============================================================

  public addExternalMods(externalMods: ModMetadata[]): void {
    let changed = false;
    for (const external of externalMods) {
      const id = normalizeModId(external.package_id);
      if (!id) continue;
      const existing = this.mods.find(m => normalizeModId(m.package_id) === id);
      if (existing) {
        const wasDead = existing.isDead === true;
        existing.isExternal = true;
        existing.isDead = false;
        if (external.dir_path) existing.dir_path = external.dir_path;
        changed = changed || wasDead;
      } else {
        this.mods.push(this.normalizeMod({ ...external, isExternal: true, isDead: false }));
        changed = true;
      }
    }

    this.syncLibraryOrder();
    this.buildCache();
    if (changed) {
      this.notifyMods();
    }
    // Harici mod eklendikten sonra önbellek ve kalıcılık MUTLAKA çalışır.
    this.schedulePersistMods();
  }

  public updateModPath(modId: string, newPath: string): void {
    const mod = this.findMod(modId);
    if (mod) {
      mod.dir_path = newPath;
      mod.isExternal = false;
      this.notifyMods();
      this.schedulePersistMods();
    }
  }

  // Notifications
  private notifyMods() {
    this.cacheVersion++;
    this.listeners.forEach(l => l(this.mods));
  }
  private notifyActiveMods() {
    this.cacheVersion++;
    this.activeModsListeners.forEach(l => l(this.activeMods));
  }
  private notifyGroups() {
    this.cacheVersion++;
    this.groupsListeners.forEach(l => l(this.groups));
  }
}

export const modStore = new ModStore();
