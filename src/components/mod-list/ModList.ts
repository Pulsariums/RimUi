import { confirmDelete } from "../shared/ConfirmModal";
import { modStore, settingsStore } from "../../store";
import type { ShelfSort, ShelfSource } from "../../store";
import { ModItem, closeCardMenu } from "./ModItem";
import { ModDetailPanel } from "./ModDetailPanel";
import { i18n } from "../../services/i18nService";
import { normalizeModId } from "../../utils/modId";
import type { ModMetadata, ModGroup } from "../../types";
import { promptGroupName } from "../shared/GroupNameModal";

interface DragState {
  type: "mod" | "group";
  id: string;
  sourceContainer: HTMLElement;
}

export class ModList {
  private activeShelf: HTMLElement;
  private inactiveShelf: HTMLElement;
  private detailPanel: ModDetailPanel;

  /** DOM element cache — incremental render için modId → HTMLElement */
  private modElements: Map<string, HTMLElement> = new Map();
  /** Grup header element cache — groupId → HTMLElement */
  private groupHeaderElements: Map<string, HTMLElement> = new Map();
  /** ModItem instance cache — yeniden oluşturmamak için */
  private modItemCache: Map<string, ModItem> = new Map();

  /** Sürükleme durumu */
  private dragState: DragState | null = null;

  /** Ghost element (sürüklenen görsel kopya) */
  private ghostElement: HTMLElement | null = null;

  /** Pointer drag state (touch & mouse ortak) */
  private pointerStartPos = { x: 0, y: 0 };
  private pointerTarget: HTMLElement | null = null;
  private isPointerDragging = false;
  private pointerCaptureTarget: HTMLElement | null = null;
  private activePointerId: number | null = null;

  /** Çoklu seçim — seçili mod ID'leri */
  private selectedMods: Set<string> = new Set();

  /** Shift seçim için ilk tıklanan mod */
  private shiftSelectAnchor: string | null = null;

  /** Sürükleme bittiğinde bir sonraki click'i bloke et (H8 fix) */
  private blockNextClick = false;

  /** Sıralı görünümde sürükleme bastırıldı — pointer hareketinde toast tekrarı olmasın */
  private dragSuppressed = false;

  /** Sürüm select'lerine yazılan seçenek imzası — her render'da DOM yeniden yazılmaz */
  private versionSignature = "";

  /** AnimationService throttle */
  private animFrameId: number | null = null;
  private isRendering = false;

  /** Arama debounce zamanlayıcıları — input anahtarı → timer */
  private searchTimers: Map<string, number> = new Map();
  /** Raf başına uygulanmış ham arama sorgusu (boş durum metni için) */
  private activeQuery = "";
  private libraryQuery = "";

  /** Tüm kalıcı dinleyicileri tek noktadan kaldırmak için */
  private listenerController = new AbortController();

  /** Sürükleme görsel güncellemeleri — pointermove frekansında değil, RAF'da */
  private dragRafId: number | null = null;
  private pendingPointerPos: { x: number; y: number } | null = null;

  /** Drop indicator */
  private dropIndicator: HTMLElement | null = null;

  constructor(activeContainerId: string, inactiveContainerId: string, detailPanel: ModDetailPanel) {
    const activeContainer = document.getElementById(activeContainerId) as HTMLElement;
    const inactiveContainer = document.getElementById(inactiveContainerId) as HTMLElement;
    if (!activeContainer) throw new Error(`Container ${activeContainerId} not found`);
    if (!inactiveContainer) throw new Error(`Container ${inactiveContainerId} not found`);

    // HTML'de mod-shelf class'ı yok, runtime'da ekle (drag-drop tespiti için)
    activeContainer.classList.add('mod-shelf');
    inactiveContainer.classList.add('mod-shelf');

    this.activeShelf = activeContainer;
    this.inactiveShelf = inactiveContainer;
    this.detailPanel = detailPanel;

    // Subscribe'ları throttle et
    modStore.subscribe(() => this.scheduleRender());
    modStore.subscribeActiveMods(() => this.scheduleRender());
    modStore.subscribeGroups(() => this.scheduleRender());

    // Event delegation — RAF seviyesinde tek event listener (her mod için ayrı DEĞİL)
    this.setupPointerDrag();

    // Shelf search input'ları
    this.setupSearchInputs();

    // Sıralama / kaynak / sürüm filtreleri
    this.setupShelfFilters();

    // Klavye kısayolları (Delete/Space/Escape/Enter/ok tuşları)
    this.setupKeyboardShortcuts();

    // Focus yönetimi — Ctrl+A ve ok tuşu navigasyonu için shelf'ler odaklanabilir olmalı
    this.activeShelf.tabIndex = 0;
    this.inactiveShelf.tabIndex = 0;
  }

  /** Bileşeni bırak — arama zamanlayıcıları, RAF, sürükleme ve dinleyiciler temizlenir. */
  public destroy(): void {
    this.clearSearchTimers();
    this.listenerController.abort();
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
      this.animFrameId = null;
    }
    closeCardMenu();
    this.finishDrag(true);
    this.isRendering = false;
  }

  /** Shelf search input'larına event listener bağla — 150 ms debounce */
  private setupSearchInputs(): void {
    const activeSearch = document.getElementById('active-search') as HTMLInputElement;
    const librarySearch = document.getElementById('library-search') as HTMLInputElement;
    const globalSearch = document.getElementById('mod-search') as HTMLInputElement;
    const signal = this.listenerController.signal;

    if (activeSearch) {
      activeSearch.addEventListener('input', () => {
        this.scheduleSearch('active', () => {
          const raw = activeSearch.value;
          this.activeQuery = raw;
          modStore.setActiveFilter(normalizeModId(raw));
        });
      }, { signal });
    }

    if (librarySearch) {
      librarySearch.addEventListener('input', () => {
        this.scheduleSearch('library', () => {
          const raw = librarySearch.value;
          this.libraryQuery = raw;
          modStore.setLibraryFilter(normalizeModId(raw));
        });
      }, { signal });
    }

    // Komut merkezindeki global arama — tek normalize sorgu, iki raf aynı geçişte
    if (globalSearch) {
      globalSearch.addEventListener('input', () => {
        this.scheduleSearch('global', () => {
          const raw = globalSearch.value;
          this.activeQuery = raw;
          this.libraryQuery = raw;
          const q = normalizeModId(raw);
          modStore.setActiveFilter(q);
          modStore.setLibraryFilter(q);
          if (activeSearch) activeSearch.value = raw;
          if (librarySearch) librarySearch.value = raw;
        });
      }, { signal });
    }
  }

  /** Debounce'lu arama uygulaması — aynı anahtarın önceki zamanlayıcısı iptal edilir. */
  private scheduleSearch(key: string, apply: () => void): void {
    const prev = this.searchTimers.get(key);
    if (prev !== undefined) window.clearTimeout(prev);
    const timer = window.setTimeout(() => {
      this.searchTimers.delete(key);
      apply();
    }, 150);
    this.searchTimers.set(key, timer);
  }

  private clearSearchTimers(): void {
    for (const timer of this.searchTimers.values()) {
      window.clearTimeout(timer);
    }
    this.searchTimers.clear();
  }

  // ============================================================
  // SIRALAMA / KAYNAK / SÜRÜM FİLTRELERİ
  // ============================================================

  /** Her rafın sort/source/version select'lerini store setter'larına bağlar. */
  private setupShelfFilters(): void {
    const signal = this.listenerController.signal;

    const bindShelf = (key: "active" | "library", isActive: boolean) => {
      const sort = document.getElementById(`${key}-sort`) as HTMLSelectElement | null;
      const source = document.getElementById(`${key}-source`) as HTMLSelectElement | null;
      const version = document.getElementById(`${key}-version`) as HTMLSelectElement | null;

      sort?.addEventListener('change', () => {
        modStore.setShelfSort(isActive, sort.value as ShelfSort);
        this.updateActiveViewBadge();
      }, { signal });

      source?.addEventListener('change', () => {
        modStore.setShelfSource(isActive, source.value as ShelfSource);
      }, { signal });

      version?.addEventListener('change', () => {
        modStore.setShelfVersion(isActive, version.value);
      }, { signal });
    };

    bindShelf("library", false);
    bindShelf("active", true);

    this.populateVersionOptions();
    this.updateActiveViewBadge();
  }

  /**
   * Tüm modların desteklediği sürümlerin birleşimini iki sürüm select'ine
   * yazar. Seçenek kümesi değişmediyse DOM'a dokunmaz; seçili değeri korur.
   */
  private populateVersionOptions(): void {
    const versions = new Set<string>();
    for (const mod of modStore.getMods()) {
      for (const v of mod.supported_versions || []) {
        if (v) versions.add(v);
      }
    }
    const sorted = Array.from(versions).sort((a, b) => {
      const na = parseFloat(a);
      const nb = parseFloat(b);
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return nb - na;
      return a.localeCompare(b, "tr");
    });

    const signature = sorted.join("|");
    if (signature === this.versionSignature) return;
    this.versionSignature = signature;

    (["library", "active"] as const).forEach(key => {
      const select = document.getElementById(`${key}-version`) as HTMLSelectElement | null;
      if (!select) return;
      const isActive = key === "active";
      const previous = select.value;

      while (select.options.length > 1) select.remove(1);
      for (const version of sorted) {
        const option = document.createElement("option");
        option.value = version;
        option.textContent = version;
        select.appendChild(option);
      }

      if (sorted.includes(previous)) {
        select.value = previous;
      } else {
        select.value = "all";
        if (previous !== "all") modStore.setShelfVersion(isActive, "all");
      }
    });
  }

  /** Aktif raf yükleme sırası dışında sıralanıyorsa rozeti göster, ipucunu yaz. */
  private updateActiveViewBadge(): void {
    const badge = document.getElementById("active-view-badge");
    if (!badge) return;
    const sorting = modStore.getShelfSort(true) !== "load";
    badge.classList.toggle("hidden", !sorting);
    const hint = i18n.t("shelf_view_badge_title");
    badge.setAttribute("title", hint);
    badge.setAttribute("aria-label", hint);
  }

  /** Rafta metin dışında kaynak/sürüm filtresi etkin mi? */
  private hasShelfFilter(targetActive: boolean): boolean {
    const prefix = targetActive ? "active" : "library";
    const source = document.getElementById(`${prefix}-source`) as HTMLSelectElement | null;
    const version = document.getElementById(`${prefix}-version`) as HTMLSelectElement | null;
    return (source?.value || "all") !== "all" || (version?.value || "all") !== "all";
  }

  // ============================================================
  // RENDER THROTTLE
  // ============================================================

  private scheduleRender(): void {
    if (this.isRendering) return;
    this.isRendering = true;
    if (this.animFrameId !== null) {
      cancelAnimationFrame(this.animFrameId);
    }
    this.animFrameId = requestAnimationFrame(() => {
      this.animFrameId = null;
      try {
        this.render();
      } catch (err) {
        // render kendi içinde de yakalar; burada yalnız kilit sızmasını engelle
        this.reportRenderError(err);
      } finally {
        this.isRendering = false;
      }
    });
  }

  /** Render hatasını kullanıcıya ilet — kilit `finally` ile her durumda bırakılır. */
  private reportRenderError(err: unknown): void {
    console.error("[ModList] Render hatası:", err);
    const message = err instanceof Error ? err.message : String(err);
    import("../shared/Toast")
      .then(({ Toast }) => Toast.show(i18n.t("toast_list_render_failed") + " " + message, "error"))
      .catch(() => { /* Toast yüklenemezse konsol kaydı yeterli */ });
  }

  // ============================================================
  // EVENT DELEGATION — SADECE POINTER EVENTS
  // (HTML5 Drag & Drop kullanılmıyor — pointer events her platformda çalışır)
  // ============================================================

  // ============================================================
  // GHOST ELEMENT
  // ============================================================

  private createGhostElement(source: HTMLElement): void {
    this.ghostElement = source.cloneNode(true) as HTMLElement;
    this.ghostElement.style.position = 'fixed';
    this.ghostElement.style.pointerEvents = 'none';
    this.ghostElement.style.width = source.offsetWidth + 'px';
    this.ghostElement.style.zIndex = '100';
    // left/top 0 — hareket transform ile (compositor) yapılır, layout yok
    this.ghostElement.style.left = '0px';
    this.ghostElement.style.top = '0px';
    this.ghostElement.classList.add('mod-drag-ghost');
    document.body.appendChild(this.ghostElement);

    // Çoklu seçim sürükleniyorsa ghost üzerinde adet rozeti göster
    if (this.selectedMods.size > 1) {
      const badge = document.createElement('div');
      badge.className = 'absolute -top-2 -right-2 bg-rust text-white text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-full shadow-lg border border-slate-900/60';
      badge.textContent = `${this.selectedMods.size}`;
      this.ghostElement.appendChild(badge);
    }
  }

  private removeGhost(): void {
    if (this.ghostElement) {
      if (this.ghostElement.parentNode) {
        this.ghostElement.parentNode.removeChild(this.ghostElement);
      }
      this.ghostElement = null;
    }
  }

  // ============================================================
  // DROP INDICATOR
  // ============================================================

  private moveDropIndicator(clientX: number, clientY: number, precomputed?: Element[]): void {
    if (!this.dropIndicator) return;

    // Client koordinatlarına göre en yakın mod-card veya group-header'ı bul.
    // precomputed verilirse (RAF içinde tek hit-test) yeniden elementsFromPoint YAPMA.
    const elementsUnder = precomputed ?? document.elementsFromPoint(clientX, clientY);
    let target: HTMLElement | null = null;
    for (const el of elementsUnder) {
      const card = (el as HTMLElement).closest('.mod-card, .group-header') as HTMLElement;
      if (card) { target = card; break; }
    }

    // Doğrudan hedef yoksa (kart arası boşluk / listenin altı) imlecin içinde
    // bulunduğu raftaki kartlardan Y'ye göre hedef seç — çizgi kaybolmasın.
    if (!target) {
      let shelf: HTMLElement | null = null;
      for (const el of elementsUnder) {
        const s = (el as HTMLElement).closest('.mod-shelf') as HTMLElement | null;
        if (s) { shelf = s; break; }
      }
      if (!shelf) {
        this.clearDropIndicator();
        return;
      }

      const shelfChildren = Array.from(
        shelf.querySelectorAll('.mod-card, .group-header')
      ) as HTMLElement[];

      // İlk orta noktası imlecin altında kalan kart hedef olur
      for (const child of shelfChildren) {
        const childRect = child.getBoundingClientRect();
        if (clientY < childRect.top + childRect.height / 2) {
          target = child;
          break;
        }
      }
      // Hiçbiri imlecin altında değilse son kart
      if (!target && shelfChildren.length > 0) {
        target = shelfChildren[shelfChildren.length - 1];
      }
      if (!target) {
        this.clearDropIndicator();
        return;
      }
    }

    const rect = target.getBoundingClientRect();
    const parent = target.parentElement;
    if (!parent) {
      this.clearDropIndicator();
      return;
    }

    // Farklı parent'a taşınacaksa önce çıkar
    if (this.dropIndicator.parentNode && this.dropIndicator.parentNode !== parent) {
      this.dropIndicator.remove();
    }

    // Her zaman bir çizgi konumu var: hedefin dikey orta noktasına göre üst/alt
    if (clientY < rect.top + rect.height / 2) {
      parent.insertBefore(this.dropIndicator, target);
    } else {
      parent.insertBefore(this.dropIndicator, target.nextSibling);
    }
  }

  // ============================================================
  // POINTER EVENTS (TOUCH + MOUSE ORTAK)
  // ============================================================

  private setupPointerDrag(): void {
    const signal = this.listenerController.signal;
    [this.activeShelf, this.inactiveShelf].forEach(shelf => {
      if (!shelf) return;
      shelf.addEventListener('pointerdown', (e) => this.handlePointerDown(e as PointerEvent), { signal });
      shelf.addEventListener('dblclick', (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('button')) return;
        const packageId = target.closest<HTMLElement>('[data-package-id]')?.dataset.packageId;
        if (packageId) modStore.toggleMod(packageId);
      }, { signal });
    });

    // Ctrl+A — yalnız GÖRÜNÜR modları seç (input odaktayken devre dışı)
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        const activeEl = document.activeElement as HTMLElement | null;
        if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')) return;
        e.preventDefault();
        // Odak hangi raftaysa onu seç; hiçbiri odakta değilse iki rafın da görünürlerini seç
        const focusedShelf = (activeEl?.closest?.('.mod-shelf') as HTMLElement | null) ?? null;
        const targetMods =
          focusedShelf === this.activeShelf ? modStore.getModsForShelf(true) :
          focusedShelf === this.inactiveShelf ? modStore.getModsForShelf(false) :
          [...modStore.getModsForShelf(true), ...modStore.getModsForShelf(false)];

        const visibleIds = new Set(targetMods.map(m => normalizeModId(m.package_id)));
        this.selectedMods.clear();
        visibleIds.forEach(id => this.selectedMods.add(id));
        this.shiftSelectAnchor = targetMods.length > 0 ? normalizeModId(targetMods[0].package_id) : null;
        this.scheduleRender();
      }
    }, { signal });
  }

  /** Klavye kısayolları — uygulama hissi (Escape/Delete/Space/Enter/ok tuşları) */
  private setupKeyboardShortcuts(): void {
    document.addEventListener('keydown', (e) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const inInput = !!activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT' || activeEl.isContentEditable);

      // Escape
      if (e.key === 'Escape') {
        // Arama kutusu odaktaysa önce onu temizle/kapat
        if (inInput) {
          (activeEl as HTMLInputElement).blur();
          const elId = activeEl.id;
          if (elId === 'active-search' || elId === 'library-search' || elId === 'mod-search') {
            (activeEl as HTMLInputElement).value = '';
            this.clearSearchTimers();
            this.activeQuery = '';
            this.libraryQuery = '';
            modStore.setActiveFilter('');
            modStore.setLibraryFilter('');
            const activeSearch = document.getElementById('active-search') as HTMLInputElement | null;
            const librarySearch = document.getElementById('library-search') as HTMLInputElement | null;
            if (activeSearch) activeSearch.value = '';
            if (librarySearch) librarySearch.value = '';
          }
          this.clearSelection();
          return;
        }

        // Aktif sürüklemeyi iptal et — pointercancel ile aynı temizlik yolu
        if (this.isPointerDragging || this.dragState) {
          this.finishDrag(true);
          return;
        }

        // Açık menüleri kapat + seçimi temizle
        closeCardMenu();
        document.querySelectorAll<HTMLElement>('.group-context-menu, .industrial-context-menu').forEach(m => m.remove());
        this.clearSelection();
        return;
      }

      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;

      // Delete/Backspace → seçili modları işle
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.selectedMods.size === 0) return;
        e.preventDefault();
        this.handleDeleteSelected();
        return;
      }

      // Space → seçili modları toggle et
      if (e.key === ' ' || e.code === 'Space') {
        if (this.selectedMods.size === 0) return;
        e.preventDefault();
        this.handleSpaceToggle();
        return;
      }

      // Enter → seçili ilk modun detayını göster
      if (e.key === 'Enter') {
        if (this.selectedMods.size === 0) return;
        e.preventDefault();
        const first = this.selectedMods.values().next().value as string;
        const meta = modStore.findMod(first);
        if (meta) this.detailPanel.showMod(meta);
        return;
      }

      // Ok tuşları → seçim navigasyonu (Shift ile aralık genişletme)
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.handleArrowSelection(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey);
        return;
      }
    }, { signal: this.listenerController.signal });
  }

  /** Delete: seçili aktif modları pasifleştir, kütüphane modlarını onay sorarak sil */
  private handleDeleteSelected(): void {
    const selected = Array.from(this.selectedMods);
    const activeSet = new Set(modStore.getActiveProfileMods().map(id => normalizeModId(id)));
    const toDeactivate = selected.filter(id => activeSet.has(id));
    const toDelete = selected.filter(id => !activeSet.has(id));

    if (toDeactivate.length > 0) {
      modStore.moveModsBetweenShelves(toDeactivate, false);
      this.detailPanel.clear();
      import("../shared/Toast").then(({ Toast }) => {
        Toast.show(i18n.t("toast_mods_deactivated").replace("{n}", String(toDeactivate.length)), "info");
      });
    }

    if (toDelete.length > 0) {
      import("../../services/modService").then(async ({ ModService }) => {
        const { Toast } = await import("../shared/Toast");
        if (await confirmDelete(i18n.t('mod_delete_multi_confirm').replace('{n}', String(toDelete.length)))) {
          let ok = 0;
          for (const id of toDelete) {
            try {
              await ModService.deleteMod(id);
              modStore.removeMod(id);
              ok++;
            } catch (err) {
              Toast.show(i18n.t("toast_mod_delete_failed").replace("{id}", id) + " " + err, "error");
            }
          }
          if (ok > 0) Toast.show(i18n.t("toast_mods_deleted").replace("{n}", String(ok)), "success");
        } else {
          Toast.show(i18n.t("toast_delete_cancelled"), "info");
        }
      });
    }

    this.clearSelection();
  }

  /** Space: seçili tüm modları aktif/pasif çevir (tek history adımı) */
  private handleSpaceToggle(): void {
    const selected = Array.from(this.selectedMods);
    if (selected.length === 0) return;
    modStore.toggleMods(selected);
    this.detailPanel.clear();
    import("../shared/Toast").then(({ Toast }) => {
      Toast.show(i18n.t("toast_mods_toggled").replace("{n}", String(selected.length)), "info");
    });
  }

  /** Ok tuşları ile seçim navigasyonu */
  private handleArrowSelection(direction: 1 | -1, extend: boolean): void {
    const activeEl = document.activeElement as HTMLElement | null;
    const shelf = (activeEl?.closest?.('.mod-shelf') as HTMLElement) || this.activeShelf;
    const isActive = shelf === this.activeShelf;
    const shelfMods = modStore.getModsForShelf(isActive);
    if (shelfMods.length === 0) return;
    const ids = shelfMods.map(m => normalizeModId(m.package_id));

    // Mevcut konum: anchor veya son seçili
    let currentIdx = this.shiftSelectAnchor ? ids.indexOf(this.shiftSelectAnchor) : -1;
    if (currentIdx === -1) {
      for (let i = ids.length - 1; i >= 0; i--) {
        if (this.selectedMods.has(ids[i])) { currentIdx = i; break; }
      }
    }
    if (currentIdx === -1) currentIdx = 0;

    const nextIdx = Math.max(0, Math.min(ids.length - 1, currentIdx + direction));

    if (extend) {
      // Shift+ok: anchor → yeni konum aralığını seç
      const anchorIdx = this.shiftSelectAnchor ? ids.indexOf(this.shiftSelectAnchor) : currentIdx;
      if (anchorIdx === -1) return;
      const start = Math.min(anchorIdx, nextIdx);
      const end = Math.max(anchorIdx, nextIdx);
      this.selectedMods.clear();
      for (let i = start; i <= end; i++) this.selectedMods.add(ids[i]);
    } else {
      // Düz ok: tek seçim, anchor'ı güncelle
      this.selectedMods.clear();
      this.selectedMods.add(ids[nextIdx]);
      this.shiftSelectAnchor = ids[nextIdx];
    }

    const meta = modStore.findMod(ids[nextIdx]);
    if (meta) this.detailPanel.showMod(meta);

    const el = this.modElements.get(ids[nextIdx]);
    el?.scrollIntoView({ block: 'nearest' });

    this.scheduleRender();
  }

  // Tüm seçimi temizle
  private clearSelection(): void {
    this.selectedMods.clear();
    this.shiftSelectAnchor = null;
    this.scheduleRender();
  }

  private handlePointerDown(e: PointerEvent): void {
    // Sadece sol tık (mouse) veya dokunma (touch)
    if (e.button !== 0) return;
    this.dragSuppressed = false;

    // ⋮ menü gibi elementlerde sürükleme başlatma
    if ((e.target as HTMLElement).closest('.mod-actions-dropdown, .mod-actions-trigger, .group-context-menu')) return;

    const target = (e.target as HTMLElement).closest('.mod-card, .group-header') as HTMLElement;
    if (!target) {
      // Boş raf alanı tıklaması → seçimi temizle (toolbar düğmeleri hariç)
      const inToolbar = !!(e.target as HTMLElement).closest('.shelf-toolbar');
      if (!inToolbar) this.clearSelection();
      return;
    }

    const isGroupTarget = target.classList.contains('group-header');
    const targetGroupId = isGroupTarget ? (target.dataset.groupId ?? '') : '';

    // Sistem grupları (__dead__, __dlc__ …) hiç sürüklenemez
    if (isGroupTarget && (targetGroupId.startsWith('__') || modStore.getSystemGroups().some(g => g.id === targetGroupId))) {
      return;
    }

    const targetModId = isGroupTarget ? null : normalizeModId(target.dataset.packageId ?? '');

    // Ctrl+Click: seçime ekle/çıkar
    if ((e.ctrlKey || e.metaKey) && targetModId) {
      e.preventDefault();
      if (this.selectedMods.has(targetModId)) {
        this.selectedMods.delete(targetModId);
      } else {
        this.selectedMods.add(targetModId);
      }
      this.shiftSelectAnchor = targetModId;
      this.scheduleRender();
      return; // sürükleme başlatma
    }

    // Shift+Click: aralık seç — hem aktif hem pasif rafta çalışır
    if (e.shiftKey && this.shiftSelectAnchor && targetModId) {
      e.preventDefault();
      // İçinde bulunulan raftaki sırayı al
      const shelf = target.closest('.mod-shelf');
      const isActiveShelf = shelf === this.activeShelf;
      const shelfMods = modStore.getModsForShelf(isActiveShelf);
      const shelfIds = shelfMods.map(m => normalizeModId(m.package_id));
      const anchorIdx = shelfIds.indexOf(this.shiftSelectAnchor);
      const targetIdx = shelfIds.indexOf(targetModId);
      if (anchorIdx > -1 && targetIdx > -1) {
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        this.selectedMods.clear();
        for (let i = start; i <= end; i++) {
          this.selectedMods.add(shelfIds[i]);
        }
        this.scheduleRender();
      }
      return;
    }

    // Normal tık: seçili olmayan moda tıklandıysa seçimi temizle,
    // her normal tıkta Shift anchor'ını o moda sabitle
    if (!e.ctrlKey && !e.shiftKey && targetModId) {
      if (!this.selectedMods.has(targetModId)) {
        this.clearSelection();
      }
      this.shiftSelectAnchor = targetModId;
    }

    this.pointerStartPos = { x: e.clientX, y: e.clientY };
    this.pointerTarget = target;

    // Pointer capture — pencere dışına çıkılsa bile bitiş olayı yakalanır
    this.pointerCaptureTarget = target;
    this.activePointerId = e.pointerId;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // Sentetik olaylarda capture desteklenmeyebilir; document dinleyicileri yedek
    }

    document.addEventListener('pointermove', this.handlePointerMove);
    document.addEventListener('pointerup', this.handlePointerUp);
    document.addEventListener('pointercancel', this.handlePointerCancel);
    document.addEventListener('lostpointercapture', this.handleLostPointerCapture);
  }

  private handlePointerMove = (e: PointerEvent): void => {
    if (!this.pointerTarget) return;

    const dx = e.clientX - this.pointerStartPos.x;
    const dy = e.clientY - this.pointerStartPos.y;
    const distance = Math.sqrt(dx * dx + dy * dy);

    // 10px'den fazla hareket = sürükleme başladı (anında, RAF'sız — gecikme hissi olmaz)
    if (distance > 10 && !this.isPointerDragging && !this.dragSuppressed) {
      this.beginDrag();
    }

    if (this.isPointerDragging) {
      // Görsel güncellemeleri RAF'a al — pointermove 60-120Hz'de koşar,
      // elementsFromPoint+layout her event'te çalışırsa jank olur.
      this.pendingPointerPos = { x: e.clientX, y: e.clientY };
      if (this.dragRafId === null) {
        this.dragRafId = requestAnimationFrame(() => this.processDragFrame());
      }
    }
  };

  /** Sürükleme başlangıcı — ghost + dragState + drop indicator kurulumu */
  private beginDrag(): void {
    if (!this.pointerTarget) return;

    // Kaynak rafın görünüm sıralaması yükleme sırası değilse taşıma kapalıdır.
    const sourceShelf = this.pointerTarget.closest('.mod-shelf') as HTMLElement | null;
    const onActiveShelf = sourceShelf === this.activeShelf;
    if (modStore.getShelfSort(onActiveShelf) !== "load") {
      if (!this.dragSuppressed) {
        this.dragSuppressed = true;
        import("../shared/Toast").then(({ Toast }) => {
          Toast.show(i18n.t("toast_reorder_disabled"), "info");
        });
      }
      return;
    }

    const isGroup = this.pointerTarget.classList.contains('group-header');
    const groupId = this.pointerTarget.dataset.groupId ?? '';
    const packageId = this.pointerTarget.dataset.packageId ?? '';

    // Sistem grupları ve kimliksiz hedefler sürüklenmez
    if (isGroup) {
      if (!groupId || groupId.startsWith('__') || modStore.getSystemGroups().some(g => g.id === groupId)) return;
    } else if (!packageId) {
      return;
    }

    this.isPointerDragging = true;
    this.pointerTarget.classList.add('mod-being-dragged');

    // Ghost element oluştur
    this.createGhostElement(this.pointerTarget);

    // DragState'i ayarla — closest('.mod-shelf') ile güvenilir shelf tespiti
    this.dragState = {
      type: isGroup ? 'group' : 'mod',
      id: isGroup ? groupId : normalizeModId(packageId),
      sourceContainer: sourceShelf || this.activeShelf
    };

    // Drop indicator oluştur — hemen DOM'a ekle ki ilk pointermove'u beklemesin
    this.dropIndicator = document.createElement('div');
    this.dropIndicator.className = 'drop-indicator';
    const initialParent = this.pointerTarget.parentElement;
    if (initialParent) initialParent.insertBefore(this.dropIndicator, this.pointerTarget);
  }

  /** RAF'ta çalışan sürükleme görsel güncellemesi — frame başına TEK elementsFromPoint */
  private processDragFrame(): void {
    this.dragRafId = null;
    const pos = this.pendingPointerPos;
    if (!pos) return;

    // Ghost element'in pozisyonunu güncelle — transform (compositor-only, layout YOK)
    if (this.ghostElement) {
      this.ghostElement.style.transform = `translate(${pos.x - 20}px, ${pos.y - 20}px) rotate(2deg) scale(1.02)`;
    }

    // H5: Auto-scroll — fare görünür alanın alt/üst %5'ine yaklaşınca scroll et
    const scrollSpeed = 12;
    const scrollZone = 50; // px
    const shelves = [this.activeShelf, this.inactiveShelf];
    for (const shelf of shelves) {
      if (!shelf) continue;
      const sRect = shelf.getBoundingClientRect();
      if (pos.y < sRect.top + scrollZone) {
        shelf.scrollTop -= scrollSpeed;
      } else if (pos.y > sRect.bottom - scrollZone) {
        shelf.scrollTop += scrollSpeed;
      }
    }

    // Tek hit-test — hem drop zone highlight hem drop indicator için paylaşılır
    const elementsUnder = document.elementsFromPoint(pos.x, pos.y);

    // Drop zone highlight (önceki highlight'ı temizle — çoklu highlight olmasın)
    this.clearDragHighlights();
    for (const el of elementsUnder) {
      const shelf = (el as HTMLElement).closest('.mod-shelf') as HTMLElement;
      if (shelf) {
        shelf.classList.add('shelf-drag-over');
        break;
      }
    }

    // Drop indicator'ı tek hit-test sonucuyla taşı
    this.moveDropIndicator(pos.x, pos.y, elementsUnder);
  }

  private handlePointerUp = (e: PointerEvent): void => {
    // 🔥 H8 FIX: Sürükleme gerçekten başlamışsa (distance > 10px) bir sonraki click'i bloke et
    if (this.pointerTarget) {
      const dx = e.clientX - this.pointerStartPos.x;
      const dy = e.clientY - this.pointerStartPos.y;
      if (Math.sqrt(dx * dx + dy * dy) > 10) {
        this.blockNextClick = true;
        // 200ms sonra kilidi kaldır (click event'i bu sürede gelir)
        window.setTimeout(() => { this.blockNextClick = false; }, 200);
      }
    }
    this.finishDrag(false, e);
  };

  /** Dokunmatik iptal / sistem kesintisi → bırakma uygulanmaz. */
  private handlePointerCancel = (): void => {
    this.finishDrag(true);
  };

  /** Capture kaybı sürükleme açıkken iptal sayılır. */
  private handleLostPointerCapture = (): void => {
    if (this.pointerTarget || this.isPointerDragging || this.dragState) {
      this.finishDrag(true);
    }
  };

  /**
   * Sürüklemeyi tek yoldan bitirir: pointerup, pointercancel, lostpointercapture
   * ve Escape aynı temizlikten geçer. `cancelled` true ise bırakma uygulanmaz.
   */
  private finishDrag(cancelled: boolean, e?: PointerEvent): void {
    const dragState = this.dragState;

    if (!cancelled && this.isPointerDragging && dragState && e) {
      // Drop işlemini gerçekleştir — pointer'ın gerçek konumundan hedef tespiti
      const elementsUnder = document.elementsFromPoint(e.clientX, e.clientY);

      let targetShelf: HTMLElement | null = null;
      let targetMod: HTMLElement | null = null;
      let targetGroupHeader: HTMLElement | null = null;

      for (const el of elementsUnder) {
        const shelf = (el as HTMLElement).closest('.mod-shelf') as HTMLElement | null;
        if (shelf && !targetShelf) targetShelf = shelf;
        const modCard = (el as HTMLElement).closest('.mod-card') as HTMLElement | null;
        if (modCard && !targetMod) targetMod = modCard;
        const groupHeader = (el as HTMLElement).closest('.group-header') as HTMLElement | null;
        if (groupHeader && !targetGroupHeader) targetGroupHeader = groupHeader;
      }

      // Hedef shelf bulunamazsa, görünürdeki tüm shelf'leri dene (fallback)
      if (!targetShelf) {
        const allShelves = document.querySelectorAll('.mod-shelf');
        for (const shelf of allShelves) {
          const rect = shelf.getBoundingClientRect();
          if (
            e.clientX >= rect.left && e.clientX <= rect.right &&
            e.clientY >= rect.top && e.clientY <= rect.bottom
          ) {
            targetShelf = shelf as HTMLElement;
            break;
          }
        }
      }

      if (targetShelf) {
        const targetShelfIsActive = targetShelf === this.activeShelf;
        const sourceShelfIsActive = dragState.sourceContainer === this.activeShelf;
        const sameShelf = targetShelfIsActive === sourceShelfIsActive;
        const targetModId = targetMod?.dataset.packageId ? normalizeModId(targetMod.dataset.packageId) : null;
        const isGroupDrag = dragState.type === 'group';

        const targetGroupId = targetGroupHeader?.dataset.groupId ?? '';
        const isSystemTargetGroup =
          !!targetGroupId &&
          (targetGroupId.startsWith('__') || modStore.getSystemGroups().some(g => g.id === targetGroupId));

        // Grup sürüklemesi yalnız grup kimliğini taşır; mod sürüklemesi seçimi taşır.
        const idsToMove = isGroupDrag
          ? [dragState.id]
          : (this.selectedMods.size > 1 ? Array.from(this.selectedMods) : [dragState.id]);

        if (isGroupDrag) {
          // Aynı raf içinde grup sırası modelde tutulmaz; yalnız raf değişimi uygulanır.
          if (!sameShelf) {
            modStore.moveGroupBetweenShelves(dragState.id, targetShelfIsActive);
          }
        } else if (targetGroupId && !isSystemTargetGroup) {
          // Grup başlığına bırakma = modu gruba üye yap (raf sonuna taşıma değil)
          idsToMove.forEach(id => modStore.addModToGroup(targetGroupId, id));
          if (!sameShelf) {
            modStore.moveModsBetweenShelves(idsToMove, targetShelfIsActive);
          }
        } else if (sameShelf) {
          // Aynı rafın boş alanına bırakma "farklı raf" dalına düşmez; sıra değişmez.
          if (targetModId && targetModId !== dragState.id) {
            if (targetShelfIsActive) {
              if (idsToMove.length > 1) {
                modStore.reorderActiveVisualBatch(idsToMove, targetModId);
              } else {
                modStore.reorderActiveVisual(idsToMove[0], targetModId);
              }
            } else {
              // Kütüphane sırası: her mod hedef kartın önüne yerleştirilir
              idsToMove.forEach(id => modStore.reorderLibraryMods(id, targetModId));
            }
          }
        } else {
          // Farklı raf — çoklu seçim TEK history adımı
          modStore.moveModsBetweenShelves(idsToMove, targetShelfIsActive, targetModId ?? undefined);
        }

        // Detay panelini güncelle (sadece tek mod için)
        if (!isGroupDrag && idsToMove.length === 1) {
          const targetMeta = modStore.findMod(dragState.id);
          if (targetMeta) this.detailPanel.showMod(targetMeta);
        }
      }
    }

    // Pointer state'i temizle
    this.isPointerDragging = false;
    this.dragSuppressed = false;
    if (this.pointerTarget) {
      this.pointerTarget.classList.remove('mod-being-dragged');
    }
    this.pointerTarget = null;

    // Dinleyicileri önce kaldır, sonra capture'ı bırak (lostpointercapture tekrar işlenmesin)
    this.detachPointerListeners();
    this.releasePointerCapture();
    this.clearDragState();
  }

  private detachPointerListeners(): void {
    document.removeEventListener('pointermove', this.handlePointerMove);
    document.removeEventListener('pointerup', this.handlePointerUp);
    document.removeEventListener('pointercancel', this.handlePointerCancel);
    document.removeEventListener('lostpointercapture', this.handleLostPointerCapture);
  }

  private releasePointerCapture(): void {
    const target = this.pointerCaptureTarget;
    const pointerId = this.activePointerId;
    this.pointerCaptureTarget = null;
    this.activePointerId = null;
    if (!target || pointerId === null) return;
    try {
      if (target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture zaten bırakılmış olabilir
    }
  }

  // ============================================================
  // DRAG STATE CLEANUP
  // ============================================================

  private clearDragState(): void {
    if (this.dragRafId !== null) {
      cancelAnimationFrame(this.dragRafId);
      this.dragRafId = null;
    }
    this.pendingPointerPos = null;
    document.querySelectorAll('.mod-being-dragged').forEach(el => el.classList.remove('mod-being-dragged'));
    this.removeGhost();
    this.clearDragHighlights();
    this.clearDropIndicator();
    this.dragState = null;
  }

  private clearDragHighlights(): void {
    document.querySelectorAll('.shelf-drag-over').forEach(el => el.classList.remove('shelf-drag-over'));
  }

  private clearDropIndicator(): void {
    document.querySelectorAll('.drop-indicator').forEach(el => el.remove());
    this.dropIndicator = null;
  }

  // ============================================================
  // INCREMENTAL RENDER — innerHTML = "" KULLANMA
  // ============================================================

  public render(): void {
    try {
      this.populateVersionOptions();
      this.updateActiveViewBadge();

      const allMods = modStore.getMods(); // tüm modlar (önbellek temizliği ve toplam için)
      const activeIds = modStore.getActiveProfileMods();
      const userGroups = modStore.getGroups();
      const systemGroups = modStore.getSystemGroups();

      // Per-shelf filtrelenmiş+sıralanmış mod listeleri
      const activeMods = modStore.getModsForShelf(true);
      const libraryMods = modStore.getModsForShelf(false);

      // Sistem grupları + kullanıcı grupları birleştir (sistem grupları önce)
      const allGroups = [...systemGroups, ...userGroups];

      // Önbellek temizliği
      this.cleanupCache(allMods, allGroups);

      // Seçimi görünür kimliklerle kesiştir — tek Set, iki raf birlikte
      const visibleIds = new Set<string>();
      for (const m of activeMods) visibleIds.add(normalizeModId(m.package_id));
      for (const m of libraryMods) visibleIds.add(normalizeModId(m.package_id));
      for (const id of Array.from(this.selectedMods)) {
        if (!visibleIds.has(id)) this.selectedMods.delete(id);
      }
      if (this.shiftSelectAnchor && !visibleIds.has(this.shiftSelectAnchor)) {
        this.shiftSelectAnchor = null;
      }

      // Incremental render — her shelf kendi filtrelenmiş+sıralanmış listesini kullanır
      this.renderShelf(this.activeShelf, true, activeMods, allGroups, this.activeQuery);
      this.renderShelf(this.inactiveShelf, false, libraryMods, allGroups, this.libraryQuery);

      // Sayıları güncelle — "görünür / toplam"
      const selCount = this.selectedMods.size;
      const selSuffix = selCount > 0 ? ` · ${i18n.t("shelf_selected_suffix").replace("{n}", String(selCount))}` : '';
      const activeIdSet = new Set(activeIds.map(id => normalizeModId(id)));
      const libraryTotal = allMods.filter(m => !activeIdSet.has(normalizeModId(m.package_id))).length;
      const libEl = document.getElementById('library-count');
      if (libEl) {
        libEl.innerText = `${libraryMods.length} / ${libraryTotal} MOD${selSuffix}`;
      }
      const actEl = document.getElementById('active-count');
      if (actEl) {
        actEl.innerText = `${activeMods.length} / ${activeIds.length} MOD${selSuffix}`;
      }

      // Seçim durum çubuğu (aktif raf toolbar'ı) — toplu işlem butonları
      this.renderSelectionToolbar();
    } catch (err) {
      this.reportRenderError(err);
    } finally {
      // Hata olsa da kilit bırakılır; sonraki render çalışabilir.
      this.isRendering = false;
    }
  }

  /** Seçili modlar için toplu işlem butonlarını raf toolbar'ına çizer */
  private renderSelectionToolbar(): void {
    const selCount = this.selectedMods.size;
    document.querySelectorAll('.shelf-toolbar').forEach(tb => {
      tb.innerHTML = '';
      // Seçim yokken boş toolbar satırı görünmesin (turuncu sol çizgi dahil)
      (tb as HTMLElement).style.display = selCount === 0 ? "none" : "";
      if (selCount === 0) return;

      const hint = document.createElement('span');
      hint.className = 'text-[9px] font-mono uppercase tracking-wider text-rust-light';
      hint.textContent = i18n.t('selected_count').replace('{n}', String(selCount));
      tb.appendChild(hint);

      const ids = [...this.selectedMods];

      // Gruba Ekle
      const grpBtn = this.selectionActionButton(i18n.t('batch_add_group'));
      grpBtn.addEventListener('click', () => this.batchAddToGroup(ids));
      tb.appendChild(grpBtn);

      // Güncelle (yalnızca aktif raftaki seçimler)
      const activeSel = ids.filter(id => modStore.getActiveProfileMods().includes(id));
      if (activeSel.length > 0) {
        const updBtn = this.selectionActionButton(i18n.t('batch_update'));
        updBtn.addEventListener('click', async () => {
          try {
            await import("../../services/modService").then(({ ModService }) => ModService.updateMods(activeSel));
            const { Toast } = await import("../shared/Toast");
            Toast.show(i18n.t('toast_batch_updated').replace('{n}', String(activeSel.length)), "success");
          } catch (err: any) {
            const { Toast } = await import("../shared/Toast");
            Toast.show(err.toString(), "error");
          }
        });
        tb.appendChild(updBtn);
      }

      // Sil
      const delBtn = this.selectionActionButton(i18n.t('batch_delete'), true);
      delBtn.addEventListener('click', () => this.batchDelete(ids));
      tb.appendChild(delBtn);
    });
  }

  private selectionActionButton(label: string, danger = false): HTMLElement {
    const btn = document.createElement('button');
    btn.className = `px-2 py-1 text-[9px] font-mono uppercase tracking-wider rounded-sm border transition-colors ${
      danger
        ? 'text-red-400 border-red-800 hover:bg-red-900 hover:text-red-200'
        : 'text-slate-300 border-slate-600 hover:bg-rust hover:text-white hover:border-rust'
    }`;
    btn.textContent = label;
    return btn;
  }

  /** Seçili modları yeni/belirtilen bir gruba ekler */
  private async batchAddToGroup(ids: string[]): Promise<void> {
    const name = await promptGroupName(i18n.t('batch_add_group_prompt'));
    if (!name) return;
    const groupId = modStore.createGroup(name);
    ids.forEach(id => modStore.addModToGroup(groupId, id));
    this.clearSelection();
  }

  /** Seçili modları diskten siler; dosya yoksa yalnızca kayıtlardan kaldırır */
  private async batchDelete(ids: string[]): Promise<void> {
    const { Toast } = await import("../shared/Toast");
    if (!(await confirmDelete(i18n.t('mod_delete_multi_confirm').replace('{n}', String(ids.length))))) return;
    const { ModService } = await import("../../services/modService");
    let removed = 0;
    for (const id of ids) {
      try {
        await ModService.deleteMod(id);
        removed++;
      } catch (err: any) {
        // Dosya zaten yoksa (dead mod) sadece kayıtlardan kaldır
        const msg = String(err)
          .toLowerCase()
          .replace(/ı/g, "i")
          .replace(/ş/g, "s")
          .replace(/ğ/g, "g")
          .replace(/ü/g, "u")
          .replace(/ö/g, "o")
          .replace(/ç/g, "c");
        if (msg.includes('bulunamad') || msg.includes('not found')) {
          removed++;
        } else {
          console.warn("Mod silinemedi:", id, err);
        }
      }
      modStore.removeMod(id);
    }
    this.clearSelection();
    Toast.show(i18n.t('toast_batch_deleted').replace('{n}', String(removed)), "success");
  }

  /** Store'da artık olmayan modları ve grupları cache'ten temizle */
  private cleanupCache(mods: ModMetadata[], groups: ModGroup[]): void {
    const validModIds = new Set(mods.map(m => normalizeModId(m.package_id)));
    const validGroupKeys = new Set<string>();
    for (const group of groups) {
      // Grup başlığı önbelleği raf + grup kimliği ile anahtarlanır
      validGroupKeys.add(`active:${group.id}`);
      validGroupKeys.add(`library:${group.id}`);
    }

    for (const [modId] of this.modElements) {
      if (!validModIds.has(modId)) {
        this.modElements.delete(modId);
        this.modItemCache.delete(modId);
      }
    }

    for (const [groupKey] of this.groupHeaderElements) {
      if (!validGroupKeys.has(groupKey)) {
        this.groupHeaderElements.delete(groupKey);
      }
    }
  }

  private renderShelf(
    container: HTMLElement,
    targetActive: boolean,
    shelfMods: ModMetadata[],  // zaten filtrelenmiş+sıralanmış (getModsForShelf ile)
    groups: ModGroup[],
    query: string
  ): void {
    // Empty state kontrol — filtreden kalan mod yoksa "Sonuç yok" gösterilir
    if (shelfMods.length === 0) {
      this.renderEmptyState(container, targetActive, query);
      return;
    }

    // 2. Olması gereken tüm element'leri sıralı şekilde belirle
    const orderedElements: Array<{ type: 'mod' | 'group' | 'other-header' | 'toolbar'; id: string; el: HTMLElement }> = [];

    // Toolbar (sadece aktif raf)
    if (targetActive) {
      const toolbar = container.querySelector('.shelf-toolbar') as HTMLElement;
      if (toolbar) {
        orderedElements.push({ type: 'toolbar', id: '__toolbar__', el: toolbar });
      } else {
        const newToolbar = this.createToolbar();
        orderedElements.push({ type: 'toolbar', id: '__toolbar__', el: newToolbar });
      }
    }

    // Grupları işle — modId → grup eşlemesini ve raftaki mod map'ini BİR KEZ kur.
    const groupedIds = new Set<string>();
    const modToGroup = new Map<string, ModGroup>();
    const groupNameById = new Map<string, string>();
    for (const group of groups) {
      for (const rawId of group.modIds) {
        const id = normalizeModId(rawId);
        if (!modToGroup.has(id)) modToGroup.set(id, group);
        // Grup rozeti yalnız kullanıcı gruplarını gösterir (sistem grupları hariç)
        if (group.isSystem !== true && !groupNameById.has(id)) groupNameById.set(id, group.name);
        groupedIds.add(id);
      }
    }
    const shelfModById = new Map<string, ModMetadata>();
    for (const m of shelfMods) shelfModById.set(normalizeModId(m.package_id), m);

    let renderedGroupCount = 0;
    groups.forEach(group => {
      // Bu gruba ait VE bu rafta görünen modlar
      const groupMods: ModMetadata[] = [];
      for (const rawId of group.modIds) {
        const id = normalizeModId(rawId);
        if (modToGroup.get(id) !== group) continue; // bir mod birden çok gruba yazılamaz
        const mod = shelfModById.get(id);
        if (mod) groupMods.push(mod);
      }
      if (groupMods.length === 0) {
        return;
      }
      renderedGroupCount++;

      // Sistem gruplarında aç-kapa durumu raf başınadır (aktif/kütüphane ayrı)
      const expanded = group.isSystem === true
        ? modStore.isGroupExpanded(group.id, targetActive)
        : group.expanded;

      // Grup header elementi — önbellek anahtarı raf + grup kimliği.
      // Aynı grup iki rafta iki ayrı başlık öğesi üretir.
      const headerKey = `${targetActive ? 'active' : 'library'}:${group.id}`;
      let groupEl = this.groupHeaderElements.get(headerKey);
      if (!groupEl) {
        groupEl = this.createGroupHeaderElement(group, targetActive, expanded);
        this.groupHeaderElements.set(headerKey, groupEl);
      } else {
        // Cache'ten alınan header'ın chevron yönünü güncelle
        const arrow = groupEl.querySelector(".group-arrow") as SVGElement | null;
        if (arrow) {
          arrow.classList.toggle("group-arrow-open", expanded);
        }
      }
      // Sayaç raf başına görünen mod sayısını gösterir (kütüphanede 3, aktif rafta 1)
      const countEl = groupEl.querySelector(".group-count") as HTMLElement | null;
      if (countEl) countEl.textContent = String(groupMods.length);
      orderedElements.push({ type: 'group', id: group.id, el: groupEl });

      // Grup içi modlar (genişletilmişse) — sıra içeride korunur (zaten getModsForShelf ile sıralı)
      if (expanded) {
        // Görünüm sıralaması açıkken grup içi modlar shelf sonuç sırasını izler;
        // grup başlıklarının sırası değişmez.
        if (modStore.getShelfSort(targetActive) !== "load" && groupMods.length > 1) {
          const shelfOrder = new Map<string, number>();
          shelfMods.forEach((m, i) => shelfOrder.set(normalizeModId(m.package_id), i));
          groupMods.sort((a, b) =>
            (shelfOrder.get(normalizeModId(a.package_id)) ?? 0) -
            (shelfOrder.get(normalizeModId(b.package_id)) ?? 0)
          );
        }
        groupMods.forEach(m => {
          const modId = normalizeModId(m.package_id);
          const modEl = this.getOrCreateModElement(m, targetActive, groupNameById);
          orderedElements.push({ type: 'mod', id: modId, el: modEl });
          groupedIds.add(modId);
        });
      }
    });

    // Grup dışı modlar — sıra zaten korunuyor
    const ungroupedMods = shelfMods.filter(m => !groupedIds.has(normalizeModId(m.package_id)));

    if (renderedGroupCount > 0 && ungroupedMods.length > 0) {
      // "Diğer Modlar" başlığı
      const existingOtherHeader = container.querySelector('.other-header') as HTMLElement;
      if (existingOtherHeader) {
        orderedElements.push({ type: 'other-header', id: '__other__', el: existingOtherHeader });
        const countSpan = existingOtherHeader.querySelector('span:last-child');
        if (countSpan) countSpan.textContent = `(${ungroupedMods.length})`;
      } else {
        const otherHeader = this.createOtherHeader(ungroupedMods.length);
        orderedElements.push({ type: 'other-header', id: '__other__', el: otherHeader });
      }
    }

    ungroupedMods.forEach(m => {
      const modEl = this.getOrCreateModElement(m, targetActive, groupNameById);
      orderedElements.push({ type: 'mod', id: normalizeModId(m.package_id), el: modEl });
    });

    // 3. DOM'u sıraya göre senkronize et — yalnız farklılıklar uygulanır
    this.syncDOM(container, orderedElements);
  }

  /**
   * DOM'u olması gereken sıraya getirir. Silme turundan sonra sıra turu
   * soldan sağa yürür; öğe zaten doğru indekste değilse tek `insertBefore`
   * ile taşınır. Grup başlığı ve toolbar da aynı sıraya dahildir.
   */
  private syncDOM(
    container: HTMLElement,
    orderedElements: Array<{ type: string; id: string; el: HTMLElement }>
  ): void {
    // Olması gereken key'lerin Set'i
    const requiredKeySet = new Set(orderedElements.map(o => `${o.type}:${o.id}`));

    // Gereksiz elementleri kaldır (ters sırada)
    const existing = Array.from(container.children);
    for (let i = existing.length - 1; i >= 0; i--) {
      const child = existing[i] as HTMLElement;
      // Drop indicator'ı sürükleme sırasında silme (key'i yok, açık koruma)
      if (child.classList.contains('drop-indicator')) continue;
      const key =
        child.dataset.packageId ? `mod:${normalizeModId(child.dataset.packageId)}` :
        child.dataset.groupId ? `group:${child.dataset.groupId}` :
        child.classList.contains('shelf-toolbar') ? 'toolbar:__toolbar__' :
        child.classList.contains('other-header') ? 'other-header:__other__' :
        child.classList.contains('shelf-empty-state') ? '__empty__' :
        null;

      if (key && !requiredKeySet.has(key)) {
        container.removeChild(child);
      }
    }

    // Sıra turu — doğru yerdeyse dokunma, değilse insertBefore ile taşı
    for (let i = 0; i < orderedElements.length; i++) {
      const el = orderedElements[i].el;
      const current = container.children[i] as HTMLElement | undefined;
      if (current === el) continue;
      container.insertBefore(el, current ?? null);
    }
  }

  /** Cache'ten mod elementi al, yoksa oluştur; varsa yalnız değişen düğümleri güncelle */
  private getOrCreateModElement(mod: ModMetadata, isActive: boolean, groupNameById: Map<string, string>): HTMLElement {
    const modId = normalizeModId(mod.package_id);
    let el = this.modElements.get(modId);

    if (!el) {
      // Yeni ModItem oluştur
      const modItem = new ModItem(mod, isActive, (id) => this.handleToggle(id), groupNameById.get(modId));
      const modElement = modItem.getElement();
      modElement.dataset.packageId = mod.package_id;

      // Click → detay paneli
      modElement.addEventListener('click', (e) => {
        // Sağ tık click'ini yok say (contextmenu ayrıca açılır)
        if ((e as MouseEvent).button !== 0) return;
        // H8: Sürükleme sonrası click'i bloke et
        if (this.blockNextClick) {
          this.blockNextClick = false;
          return;
        }
        if (this.isPointerDragging || this.dragState !== null) return;
        e.stopPropagation();
        const meta = modStore.findMod(mod.package_id);
        if (meta) this.detailPanel.showMod(meta);
      });

      this.modElements.set(modId, modElement);
      this.modItemCache.set(modId, modItem);
      el = modElement;
    } else {
      // Mevcut kart: diff güncellemesi — className regex yok, referans düğümler kullanılır
      const modItem = this.modItemCache.get(modId);
      if (modItem) {
        modItem.update(mod, isActive, groupNameById.get(modId));
      } else {
        this.updateModElementVisuals(el, mod, isActive);
      }
    }

    // Seçili durum göstergesi
    el.classList.toggle('mod-is-selected', this.selectedMods.has(modId));

    return el;
  }

  /**
   * Yalnız ModItem örneği bulunamazsa kullanılan yedek görünüm güncellemesi.
   * Kartın className'i regex ile yeniden yazılmaz; tek tek `classList.toggle`.
   */
  private updateModElementVisuals(el: HTMLElement, _mod: ModMetadata, isActive: boolean): void {
    el.classList.toggle('border-rust', isActive);
    el.classList.toggle('hover:border-rust', isActive);
    el.classList.toggle('border-slate-700', !isActive);
    el.classList.toggle('hover:border-slate-600', !isActive);

    const badge = el.querySelector('.mod-status-badge') as HTMLElement | null;
    if (badge) {
      badge.textContent = isActive ? i18n.t('badge_active') : i18n.t('badge_inactive');
      badge.setAttribute('data-i18n', isActive ? 'badge_active' : 'badge_inactive');
      badge.classList.toggle('bg-rust', isActive);
      badge.classList.toggle('text-white', isActive);
      badge.classList.toggle('border-rust', isActive);
      badge.classList.toggle('bg-slate-700', !isActive);
      badge.classList.toggle('text-slate-300', !isActive);
      badge.classList.toggle('border-slate-600', !isActive);
    }
  }

  // ============================================================
  // STATIC ELEMENT CREATORS
  // ============================================================

  private renderEmptyState(container: HTMLElement, targetActive: boolean, query: string): void {
    const trimmedQuery = query.trim();
    const message = trimmedQuery
      ? i18n.t("shelf_no_search_results").replace("{q}", trimmedQuery)
      : this.hasShelfFilter(targetActive)
        ? i18n.t('shelf_filter_no_results')
        : targetActive
          ? i18n.t('drag_hint')
          : i18n.t('empty_library');

    // Önce container'da empty state var mı kontrol et — varsa yalnız metni tazele
    const existingEmpty = container.querySelector('.shelf-empty-state') as HTMLElement | null;
    if (existingEmpty) {
      const text = existingEmpty.querySelector('p');
      if (text) text.textContent = message;
      return;
    }

    // Toolbar'ı koru (aktif rafta seçim butonları kaybolmasın)
    const toolbar = container.querySelector('.shelf-toolbar') as HTMLElement | null;

    // Tüm mevcut child'ları temizle (sadece ilk empty state oluşumunda)
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
    if (toolbar) container.appendChild(toolbar);

    const emptyEl = document.createElement('div');
    emptyEl.className = 'shelf-empty-state flex flex-col items-center justify-center p-12 text-gray-500 h-full border-2 border-dashed border-slate-700 rounded-sm bg-slate-900';

    const text = document.createElement('p');
    text.className = 'text-[10px] font-mono tracking-wider text-center uppercase';
    text.textContent = message;

    emptyEl.appendChild(text);
    container.appendChild(emptyEl);
  }

  private createToolbar(): HTMLElement {
    // Grup Oluştur butonu kaldırıldı — boş toolbar sadece layout dengesi için
    const toolbarDiv = document.createElement('div');
    toolbarDiv.className = 'shelf-toolbar flex items-center gap-2 px-3 py-2 mb-1 bg-slate-900 border-l-2 border-rust';
    return toolbarDiv;
  }

  private createGroupHeaderElement(group: ModGroup, targetActive: boolean, expanded: boolean): HTMLElement {
    const isSystem = group.isSystem === true;
    const borderColor = targetActive ? 'border-rust/60' : 'border-blue-500/40';
    
    // Sistem grupları farklı renk
    const bgColor = isSystem
      ? (group.id === '__dead__' ? 'bg-red-900' : 'bg-blue-900')
      : 'bg-slate-800';
    const cursorClass = isSystem ? 'cursor-default' : 'cursor-pointer';

    const groupHeader = document.createElement('div');
    groupHeader.className = `group-header flex items-center gap-2 px-3 py-2 mb-px ${bgColor} border-l-2 ${borderColor} ${cursorClass} select-none transition-colors duration-150 ${isSystem ? '' : 'hover:bg-slate-700'}`;
    groupHeader.dataset.groupId = group.id;
    
    // Sistem grupları sürüklenemez
    if (isSystem) {
      groupHeader.style.cursor = 'default';
    }

    // Aç/kapa oku — metin glifi yerine net ölçeklenen SVG chevron
    const ICON_CHEVRON = `<svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>`;
    const arrow = document.createElement("span");
    arrow.className = `group-arrow shrink-0 inline-flex text-slate-500 ${expanded ? "group-arrow-open" : ""}`;
    arrow.innerHTML = ICON_CHEVRON;

    // Grup adı
    const nameSpan = document.createElement('span');
    nameSpan.className = 'text-[10px] font-mono font-bold uppercase tracking-widest text-slate-300 flex-1';
    nameSpan.innerText = group.name;

    // Sistem grubu badge
    if (isSystem) {
      const badge = document.createElement('span');
      badge.className = 'text-[8px] font-mono uppercase px-1 py-px rounded-sm bg-slate-700/50 text-slate-500 border border-slate-600/20';
      badge.textContent = i18n.t("system_badge");
      nameSpan.appendChild(badge);
    }

    // Sayı
    const countSpan = document.createElement('span');
    countSpan.className = 'group-count text-[9px] font-mono text-slate-500';
    countSpan.innerText = `${group.modIds.length}`;

    groupHeader.appendChild(arrow);
    groupHeader.appendChild(nameSpan);
    groupHeader.appendChild(countSpan);

    // Tıkla — genişlet/daralt
    groupHeader.addEventListener('click', (e) => {
      if ((e as MouseEvent).button !== 0) return; // Sağ tık click'ini yok say
      if (this.blockNextClick) {
        // Sürükleme sonrası click — genişlet/daralt yapma
        this.blockNextClick = false;
        return;
      }
      if (this.dragState && this.dragState.id === group.id) return;
      e.stopPropagation();
      modStore.toggleGroupExpand(group.id, targetActive);
    });

    // Sağ tık — menü (sadece kullanıcı grupları için)
    if (!isSystem) {
      groupHeader.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showGroupContextMenu(e, group);
      });
    }

    return groupHeader;
  }

  private createOtherHeader(count: number): HTMLElement {
    const otherHeader = document.createElement('div');
    otherHeader.className = 'other-header flex items-center gap-2 px-3 py-2 mb-px bg-slate-800 border-l-2 border-slate-600 cursor-default select-none';

    const label = document.createElement('span');
    label.className = 'text-[9px] font-mono font-bold uppercase tracking-widest text-slate-500';
    label.setAttribute('data-i18n', 'other_mods');
    label.textContent = i18n.t('other_mods');

    const countSpan = document.createElement('span');
    countSpan.className = 'text-[9px] font-mono text-slate-500';
    countSpan.textContent = `(${count})`;

    otherHeader.appendChild(label);
    otherHeader.appendChild(countSpan);
    return otherHeader;
  }

  // ============================================================
  // GROUP CONTEXT MENU
  // ============================================================

  private showGroupContextMenu(e: MouseEvent, group: ModGroup): void {
    document.querySelectorAll('.group-context-menu').forEach(el => el.remove());

    const menu = document.createElement('div');
    menu.className = 'group-context-menu fixed min-w-[150px] bg-slate-800 border border-slate-700 rounded-sm shadow-xl z-[1000] py-1';
    menu.style.left = `${Math.min(e.clientX, window.innerWidth - 160)}px`;
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - 100)}px`;

    // Yeniden adlandır
    const renameItem = document.createElement('div');
    renameItem.className = 'px-3 py-2 text-[10px] font-mono text-slate-300 hover:bg-rust hover:text-white cursor-pointer transition-colors flex items-center gap-2';
    renameItem.innerHTML = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" stroke-linecap="round" stroke-linejoin="round"/></svg> ${i18n.t('menu_rename_group')}`;
    renameItem.addEventListener('click', async () => {
      menu.remove();
      const name = await promptGroupName(i18n.t('group_rename_prompt'), group.name);
      if (name) {
        modStore.updateGroupName(group.id, name);
      }
    });

    // Sil
    const deleteItem = document.createElement('div');
    deleteItem.className = 'px-3 py-2 text-[10px] font-mono text-red-400 hover:bg-red-900 hover:text-red-300 cursor-pointer transition-colors flex items-center gap-2';
    deleteItem.innerHTML = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" stroke-linecap="round" stroke-linejoin="round"/></svg> ${i18n.t('menu_delete_group')}`;
    deleteItem.addEventListener('click', async () => {
      menu.remove();
      if (await confirmDelete(i18n.t('group_delete_confirm').replace('{name}', group.name))) {
        modStore.deleteGroup(group.id);
      }
    });

    menu.appendChild(renameItem);
    menu.appendChild(deleteItem);
    document.body.appendChild(menu);

    const closeHandler = (ev: MouseEvent) => {
      if (!menu.contains(ev.target as Node)) {
        menu.remove();
        document.removeEventListener('mousedown', closeHandler);
      }
    };
    setTimeout(() => document.addEventListener('mousedown', closeHandler), 10);
  }

  // ============================================================
  // UTILITY
  // ============================================================

  private async handleToggle(packageId: string): Promise<void> {
    const mod = modStore.findMod(packageId);
    
    // Harici mod aktifleştiriliyor → dosyayı RimWorld/Mods klasörüne taşı
    if (mod?.isExternal) {
      const isCurrentlyActive = modStore.getActiveProfileMods().some(id => normalizeModId(id) === normalizeModId(packageId));
      
      // Sadece pasifken aktifleştiriliyorsa (library → active) taşı
      if (!isCurrentlyActive) {
        try {
          const { ModService } = await import("../../services/modService");
          const rimworldModsPath = settingsStore.getSettings().rimworld_mods_path;
          if (!rimworldModsPath) {
            throw new Error(i18n.t("toast_mods_path_missing"));
          }

          // Modun geçerli bir path'i var mı kontrol et
          if (!mod.dir_path || mod.dir_path.trim() === '') {
            console.error("[ModList] Harici modun yolu boş:", mod.package_id);
            return;
          }

          const newPath = await ModService.moveModToRimworld(mod.dir_path, rimworldModsPath);

          // Modun path'ini güncelle ve harici bayrağını kaldır
          modStore.updateModPath(packageId, newPath);
          
          // Toast göster
          const { Toast } = await import("../shared/Toast");
          Toast.show(i18n.t("toast_mod_moved").replace("{name}", mod.name), "success");
        } catch (err) {
          console.error("[ModList] Harici mod taşınamadı:", err);
          const { Toast } = await import("../shared/Toast");
          const errMsg = err instanceof Error ? err.message : String(err);
          Toast.show(i18n.t("toast_mod_move_failed").replace("{name}", mod.name) + " " + errMsg, "error");
          return; // Taşıma başarısız → toggle'ı iptal et
        }
      }
    }

    // Normal toggle
    modStore.toggleMod(packageId);
  }
}
