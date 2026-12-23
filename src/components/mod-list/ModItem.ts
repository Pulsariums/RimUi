import { gameErrors } from "../../services/gameErrors";
import { favorites, suspects } from "../../services/markStore";
import { windowManager } from "../../services/windowManager";
import { openModPage } from "../../services/libraryService";
import { workshopStatus } from "./workshopStatus";
import { deleteMods } from "./deleteMods";
import { confirmDelete } from "../shared/ConfirmModal";
import { ModMetadata } from "../../types";
import { modStore } from "../../store";
import { ERROR_ICON, favoriteStar, FLAG_ICON, UPDATE_ICON, LINK_ICON, STAR_SVG, setSourceIcon } from "../../ui/sourceIcons";
import { i18n } from "../../services/i18nService";
import { normalizeModId } from "../../utils/modId";
import { promptGroupName } from "../shared/GroupNameModal";

/** Sabit menü ikonları — değişken değer içermez, innerHTML'e güvenle konur. */
const ICON_DOWNLOAD = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_GROUP = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h16" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_NEW_GROUP = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M12 4v16m8-8H4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_DELETE = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_REMOVE_GROUP = `<svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M6 18L18 6M6 6l12 12" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_DOTS = `<svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
  <path d="M12 5v.01M12 12v.01M12 19v.01" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

function createMenuIcon(svg: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = "inline-flex shrink-0";
  span.innerHTML = svg;
  return span;
}

function createDivider(): HTMLDivElement {
  const div = document.createElement("div");
  div.className = "border-t border-slate-700 my-1";
  return div;
}

interface CardMenuContext {
  mod: ModMetadata;
  onToggle: (id: string) => void;
}

/**
 * Tek paylaşılan kart menüsü — her kart kendi gizli menüsünü DOM'da taşımaz.
 * Menü `document.body` üzerinde `position:fixed` durur; açılışta hedef karta
 * göre konumlanır ve içerik o anki karta göre tazelenir.
 */
class ModCardMenu {
  private menu: HTMLElement | null = null;
  private toggleDot: HTMLSpanElement | null = null;
  private favoriteLabel: HTMLSpanElement | null = null;
  private suspectLabel: HTMLSpanElement | null = null;
  private pageItem: HTMLElement | null = null;
  private downloadItem: HTMLElement | null = null;
  private downloadLabel: HTMLSpanElement | null = null;
  private toggleLabel: HTMLSpanElement | null = null;
  private groupList: HTMLElement | null = null;
  private removeGroupItem: HTMLElement | null = null;
  private context: CardMenuContext | null = null;
  private anchor: HTMLElement | null = null;

  private closeHandler: ((ev: MouseEvent) => void) | null = null;
  private wheelHandler: (() => void) | null = null;
  private keyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private openToken = 0;

  /** Menü açık mı ve verilen moda mı ait? */
  public isOpenFor(modId: string): boolean {
    if (!this.menu || this.menu.classList.contains("hidden") || !this.context) return false;
    return normalizeModId(this.context.mod.package_id) === normalizeModId(modId);
  }

  public open(trigger: HTMLElement, ctx: CardMenuContext, clientX?: number, clientY?: number): void {
    this.ensureBuilt();
    const menu = this.menu;
    if (!menu) return;

    this.context = ctx;
    this.anchor = trigger;
    const isActive = modStore
      .getActiveProfileMods()
      .some(id => normalizeModId(id) === normalizeModId(ctx.mod.package_id));

    // Menü etiketi her açılışta güncel aktiflikten yazılır (bayat etiket kalmaz).
    if (this.toggleLabel) {
      this.toggleLabel.textContent = i18n.t(isActive ? "mod_deactivate" : "mod_activate");
      this.toggleLabel.setAttribute("data-i18n", isActive ? "mod_deactivate" : "mod_activate");
    }
    if (this.toggleDot) {
      this.toggleDot.classList.toggle("bg-red-400", isActive);
      this.toggleDot.classList.toggle("bg-emerald-400", !isActive);
    }

    if (this.downloadItem && this.downloadLabel) {
      const { mod } = ctx;
      const outdated = workshopStatus.isOutdated(mod);
      this.downloadItem.style.display = mod.workshop_id || mod.isDead ? "" : "none";
      this.downloadItem.classList.toggle("is-update", outdated);
      this.downloadLabel.textContent = i18n.t(
        workshopStatus.isWorking(mod) ? "validate_downloading" : outdated ? "menu_update_mod" : mod.isDead ? "mod_download" : "menu_redownload"
      );
    }
    if (this.pageItem) this.pageItem.style.display = ctx.mod.workshop_id ? "" : "none";
    if (this.favoriteLabel) {
      this.favoriteLabel.textContent = i18n.t(favorites.has(ctx.mod.package_id) ? "favorite_remove" : "favorite_add");
    }
    if (this.suspectLabel) {
      this.suspectLabel.textContent = i18n.t(suspects.has(ctx.mod.package_id) ? "suspect_unmark" : "suspect_mark");
    }
    this.refreshGroupList(ctx.mod);

    menu.classList.remove("hidden");
    menu.style.display = "block";
    this.position(trigger, clientX, clientY);
    this.attachCloseHandlers();
  }

  public close(): void {
    this.openToken++;
    const menu = this.menu;
    if (menu) {
      menu.classList.add("hidden");
      menu.style.display = "none";
    }
    this.context = null;
    this.anchor = null;
    this.detachCloseHandlers();
  }

  // ------------------------------------------------------------
  // MENÜ KURULUMU (yalnız bir kez)
  // ------------------------------------------------------------

  private ensureBuilt(): void {
    if (this.menu) return;

    const menu = document.createElement("div");
    menu.className = "mod-actions-dropdown fixed min-w-[160px] bg-slate-800 border border-slate-700 rounded-sm shadow-xl z-[1000] py-1 hidden";
    this.menu = menu;

    // Aktif/pasif çevir
    const toggleItem = document.createElement("div");
    toggleItem.className = "action-item-toggle px-3 py-2 text-[10px] font-mono text-slate-300 hover:bg-rust hover:text-slate-50 cursor-pointer transition-colors flex items-center gap-2";
    this.toggleDot = document.createElement("span");
    this.toggleDot.className = "w-1.5 h-1.5 rounded-full";
    this.toggleLabel = document.createElement("span");
    toggleItem.appendChild(this.toggleDot);
    toggleItem.appendChild(this.toggleLabel);
    toggleItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (ctx) ctx.onToggle(ctx.mod.package_id);
    });
    menu.appendChild(toggleItem);

    const favoriteItem = document.createElement("div");
    favoriteItem.className = "action-item-favorite px-3 py-2 text-[10px] font-mono text-slate-300 hover:bg-rust hover:text-slate-50 cursor-pointer transition-colors flex items-center gap-2";
    const star = createMenuIcon(STAR_SVG);
    star.firstElementChild?.classList.add("w-3", "h-3");
    this.favoriteLabel = document.createElement("span");
    favoriteItem.append(star, this.favoriteLabel);
    favoriteItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (ctx) favorites.toggle([ctx.mod.package_id]);
    });
    menu.appendChild(favoriteItem);

    const suspectItem = document.createElement("div");
    suspectItem.className = favoriteItem.className.replace("action-item-favorite", "action-item-suspect");
    const flag = createMenuIcon(FLAG_ICON);
    flag.firstElementChild?.classList.add("w-3", "h-3");
    this.suspectLabel = document.createElement("span");
    suspectItem.append(flag, this.suspectLabel);
    suspectItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (ctx) suspects.toggle([ctx.mod.package_id]);
    });
    menu.appendChild(suspectItem);

    this.pageItem = document.createElement("div");
    this.pageItem.className = favoriteItem.className.replace("action-item-favorite", "action-item-page");
    const pageIcon = createMenuIcon(LINK_ICON);
    pageIcon.firstElementChild?.classList.add("w-3", "h-3");
    const pageLabel = document.createElement("span");
    pageLabel.setAttribute("data-i18n", "workshop_page");
    pageLabel.textContent = i18n.t("workshop_page");
    this.pageItem.append(pageIcon, pageLabel);
    this.pageItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const mod = this.context?.mod;
      this.close();
      if (mod) void openModPage(mod.name, mod.workshop_id);
    });
    menu.appendChild(this.pageItem);
    menu.appendChild(createDivider());

    // İndir
    const downloadItem = document.createElement("div");
    downloadItem.className = "action-item-download px-3 py-2 text-[10px] font-mono text-slate-300 hover:bg-rust hover:text-slate-50 cursor-pointer transition-colors flex items-center gap-2";
    downloadItem.appendChild(createMenuIcon(ICON_DOWNLOAD));
    const downloadLabel = document.createElement("span");
    this.downloadItem = downloadItem;
    this.downloadLabel = downloadLabel;
    downloadItem.appendChild(downloadLabel);
    downloadItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (!ctx) return;
      void workshopStatus.download(ctx.mod);
    });
    menu.appendChild(downloadItem);
    menu.appendChild(createDivider());

    // Grup bölümü
    const groupSection = document.createElement("div");
    groupSection.className = "mod-group-section";

    const groupHeader = document.createElement("div");
    groupHeader.className = "px-3 py-2 text-[9px] font-mono uppercase tracking-wider text-slate-500 select-none flex items-center gap-2";
    groupHeader.appendChild(createMenuIcon(ICON_GROUP));
    const groupHeaderLabel = document.createElement("span");
    groupHeaderLabel.setAttribute("data-i18n", "mod_add_group");
    groupHeaderLabel.textContent = i18n.t("mod_add_group");
    groupHeader.appendChild(groupHeaderLabel);
    groupSection.appendChild(groupHeader);

    this.groupList = document.createElement("div");
    this.groupList.className = "mod-group-list";
    groupSection.appendChild(this.groupList);

    const newGroupItem = document.createElement("div");
    newGroupItem.className = "px-3 py-2 text-[10px] font-mono text-slate-400 hover:bg-rust hover:text-slate-50 cursor-pointer transition-colors flex items-center gap-2 action-item-new-group";
    newGroupItem.appendChild(createMenuIcon(ICON_NEW_GROUP));
    const newGroupLabel = document.createElement("span");
    newGroupLabel.setAttribute("data-i18n", "mod_new_group");
    newGroupLabel.textContent = i18n.t("mod_new_group");
    newGroupItem.appendChild(newGroupLabel);
    newGroupItem.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (!ctx) return;
      const name = await promptGroupName(i18n.t("mod_new_group_prompt"));
      if (name) {
        const groupId = modStore.createGroup(name);
        modStore.addModToGroup(groupId, ctx.mod.package_id);
      }
    });
    groupSection.appendChild(newGroupItem);

    this.removeGroupItem = document.createElement("div");
    this.removeGroupItem.className = "px-3 py-2 text-[10px] font-mono text-slate-400 hover:bg-red-900/20 hover:text-red-300 cursor-pointer transition-colors flex items-center gap-2 action-item-remove-group";
    this.removeGroupItem.appendChild(createMenuIcon(ICON_REMOVE_GROUP));
    const removeGroupLabel = document.createElement("span");
    removeGroupLabel.textContent = i18n.t("mod_remove_group");
    this.removeGroupItem.appendChild(removeGroupLabel);
    this.removeGroupItem.style.display = "none";
    this.removeGroupItem.addEventListener("click", (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (!ctx) return;
      const modId = normalizeModId(ctx.mod.package_id);
      const group = modStore
        .getGroups()
        .find(g => g.modIds.some(id => normalizeModId(id) === modId));
      if (group) modStore.removeModFromGroup(group.id, ctx.mod.package_id);
    });
    groupSection.appendChild(this.removeGroupItem);

    menu.appendChild(groupSection);
    menu.appendChild(createDivider());

    // Sil
    const deleteItem = document.createElement("div");
    deleteItem.className = "action-item-delete px-3 py-2 text-[10px] font-mono text-red-400 hover:bg-red-900 hover:text-red-300 cursor-pointer transition-colors flex items-center gap-2";
    deleteItem.appendChild(createMenuIcon(ICON_DELETE));
    const deleteLabel = document.createElement("span");
    deleteLabel.setAttribute("data-i18n", "mod_delete");
    deleteLabel.textContent = i18n.t("mod_delete");
    deleteItem.appendChild(deleteLabel);
    deleteItem.addEventListener("click", async (e) => {
      e.stopPropagation();
      const ctx = this.context;
      this.close();
      if (!ctx) return;
      const mod = ctx.mod;
      if (await confirmDelete(i18n.t("mod_delete_confirm").replace("{name}", mod.name))) {
        void deleteMods([mod.package_id]);
      }
    });
    menu.appendChild(deleteItem);

    document.body.appendChild(menu);
  }

  /** Grup listesini güncel gruplardan yeniden kur — grup adı textContent ile basılır. */
  private refreshGroupList(mod: ModMetadata): void {
    const list = this.groupList;
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);

    const modId = normalizeModId(mod.package_id);
    const groups = modStore.getGroups();
    const inAnyGroup = groups.some(g => g.modIds.some(id => normalizeModId(id) === modId));
    if (this.removeGroupItem) {
      this.removeGroupItem.style.display = inAnyGroup ? "" : "none";
    }

    groups.forEach(group => {
      const isInGroup = group.modIds.some(id => normalizeModId(id) === modId);
      const groupItem = document.createElement("div");
      groupItem.className = `px-3 py-1.5 text-[10px] font-mono cursor-pointer transition-colors flex items-center gap-2 ${
        isInGroup
          ? "text-white bg-rust hover:bg-rust-light"
          : "text-slate-400 hover:bg-rust hover:text-slate-50"
      }`;
      groupItem.dataset.groupId = group.id;

      const dot = document.createElement("span");
      dot.className = `w-1.5 h-1.5 rounded-sm ${isInGroup ? "bg-rust" : "bg-slate-600"}`;
      const name = document.createElement("span");
      name.className = "flex-1 truncate";
      name.textContent = group.name;
      const check = document.createElement("span");
      check.className = "text-slate-500 ml-auto";
      check.textContent = isInGroup ? "✓" : "";

      groupItem.appendChild(dot);
      groupItem.appendChild(name);
      groupItem.appendChild(check);

      groupItem.addEventListener("click", (e) => {
        e.stopPropagation();
        const ctx = this.context;
        if (!ctx) return;
        if (isInGroup) {
          modStore.removeModFromGroup(group.id, ctx.mod.package_id);
        } else {
          modStore.addModToGroup(group.id, ctx.mod.package_id);
        }
        this.close();
      });
      list.appendChild(groupItem);
    });
  }

  private position(trigger: HTMLElement, clientX?: number, clientY?: number): void {
    const menu = this.menu;
    if (!menu) return;

    const triggerRect = trigger.getBoundingClientRect();
    const menuWidth = 160;
    const menuHeight = menu.offsetHeight || 180;

    // Sağ tık (contextmenu) imleç pozisyonunda, ⋮ ise butonun yanında açılır
    let left = clientX !== undefined ? clientX : triggerRect.right - menuWidth;
    let top = clientY !== undefined ? clientY : triggerRect.bottom + 2;

    if (left + menuWidth > window.innerWidth - 8) {
      left = window.innerWidth - menuWidth - 8;
    }
    if (left < 8) left = 8;

    if (top + menuHeight > window.innerHeight - 8) {
      top = clientY !== undefined ? Math.max(8, clientY - menuHeight - 2) : triggerRect.top - menuHeight - 2;
    }
    if (top < 8) top = 8;

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  private attachCloseHandlers(): void {
    this.detachCloseHandlers();
    const menu = this.menu;
    if (!menu) return;

    const token = ++this.openToken;
    this.closeHandler = (ev: MouseEvent) => {
      const target = ev.target instanceof Node ? ev.target : null;
      if (!target || (!menu.contains(target) && !this.anchor?.contains(target))) this.close();
    };
    this.wheelHandler = () => this.close();
    this.keyHandler = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") this.close();
    };

    window.setTimeout(() => {
      if (token !== this.openToken || !this.menu || this.menu.classList.contains("hidden")) return;
      document.addEventListener("mousedown", this.closeHandler!);
      document.addEventListener("wheel", this.wheelHandler!, { capture: true, passive: true });
      document.addEventListener("keydown", this.keyHandler!);
    }, 0);
  }

  private detachCloseHandlers(): void {
    if (this.closeHandler) {
      document.removeEventListener("mousedown", this.closeHandler);
      this.closeHandler = null;
    }
    if (this.wheelHandler) {
      document.removeEventListener("wheel", this.wheelHandler, true);
      this.wheelHandler = null;
    }
    if (this.keyHandler) {
      document.removeEventListener("keydown", this.keyHandler);
      this.keyHandler = null;
    }
  }
}

const cardMenu = new ModCardMenu();

/** ModList gibi dış çağrılar için paylaşılan menüyü kapatır. */
export const closeCardMenu = (): void => cardMenu.close();

export class ModItem {
  private element: HTMLElement;
  private sourceIcon: HTMLSpanElement;
  private readonly star = favoriteStar();
  private conflictBadge: HTMLSpanElement;
  private readonly errorBadge = document.createElement("button");
  private readonly suspectBadge = document.createElement("span");
  private readonly contentBadge = document.createElement("span");
  private readonly updateBadge = document.createElement("button");
  private depsBadge: HTMLButtonElement;
  private nameEl: HTMLSpanElement;
  private deadBadge: HTMLSpanElement;
  private dependentBadge: HTMLSpanElement;
  private groupBadge: HTMLButtonElement;
  private metaPackage: HTMLSpanElement;
  private metaVersion: HTMLSpanElement;
  private metaAuthor: HTMLSpanElement;
  private downloadBtn: HTMLButtonElement;
  private actionsTrigger: HTMLElement;

  private mod: ModMetadata;
  private onToggle: (id: string) => void;

  constructor(mod: ModMetadata, isActive: boolean, onToggle: (id: string) => void, groupName?: string) {
    this.mod = mod;
    this.onToggle = onToggle;

    this.element = document.createElement("div");
    this.element.className = "mod-card group relative flex items-center justify-between px-3 py-2 mb-px min-h-[44px] bg-slate-800 border-l-2 transition-colors duration-150 cursor-pointer select-none hover:bg-slate-700 focus-visible:border-rust focus-visible:outline focus-visible:outline-1 focus-visible:outline-rust";
    this.element.tabIndex = 0;
    this.element.setAttribute("role", "button");
    this.element.setAttribute("aria-label", mod.name);

    const mainContent = document.createElement("div");
    mainContent.className = "flex items-center gap-2.5 overflow-hidden min-w-0 flex-1";

    this.sourceIcon = document.createElement("span");
    this.sourceIcon.className = "mod-source-icon";

    // Eksik bağımlılık: basınca kütüphanedekiler eklenir, olmayanlar için indirme penceresi açılır.
    this.depsBadge = document.createElement("button");
    this.depsBadge.type = "button";
    this.depsBadge.className = "mod-deps-badge";
    this.depsBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent("add-dependencies", { detail: this.mod.package_id }));
    });

    this.errorBadge.type = "button";
    this.errorBadge.className = "mod-error-badge";
    this.errorBadge.innerHTML = ERROR_ICON;
    this.errorBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      void windowManager.open("settings", `reports:${this.mod.package_id}`);
    });
    this.suspectBadge.className = "mod-suspect-badge";
    this.suspectBadge.innerHTML = FLAG_ICON;
    this.contentBadge.className = "lib-badge";
    this.updateBadge.type = "button";
    this.updateBadge.className = "mod-update-badge";
    this.updateBadge.innerHTML = UPDATE_ICON;
    this.updateBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      void workshopStatus.download(this.mod);
    });
    this.conflictBadge = document.createElement("span");
    this.conflictBadge.className = "mod-conflict-badge";
    this.conflictBadge.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 2.5 20h19zM12 10v4M12 17v.01"/></svg>';

    // Aktif modlar arasında bu moda bağımlı olan sayısı
    this.dependentBadge = document.createElement("span");
    this.dependentBadge.className = "shrink-0 px-1 py-px rounded-sm text-[8px] font-mono tracking-wider bg-slate-700 text-slate-300 border border-slate-600";
    this.dependentBadge.style.display = "none";

    // Bilgi alanı
    const info = document.createElement("div");
    info.className = "flex flex-col overflow-hidden min-w-0 flex-1";

    const nameRow = document.createElement("div");
    nameRow.className = "flex items-center gap-2";

    // Silinen mod badge — her zaman var, duruma göre gizlenir
    this.deadBadge = document.createElement("span");
    this.deadBadge.className = "shrink-0 px-1 py-px rounded-sm text-[8px] font-mono uppercase tracking-wider bg-red-900 text-red-300 border border-red-700";
    this.deadBadge.textContent = i18n.t("badge_deleted");

    const name = document.createElement("span");
    name.className = "text-[11px] truncate";
    this.nameEl = name;

    // Grup badge — her zaman var, grup yoksa gizlenir
    this.groupBadge = document.createElement("button");
    this.groupBadge.type = "button";
    this.groupBadge.title = i18n.t("group_select");
    this.groupBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent("select-group", { detail: this.mod.package_id }));
    });
    this.groupBadge.className = "mod-group-badge cursor-pointer hover:bg-slate-600 max-w-[120px] truncate shrink-0 px-1.5 py-px rounded-sm text-[9px] font-mono uppercase tracking-wider bg-slate-700 text-slate-300 border border-slate-600";

    nameRow.appendChild(this.deadBadge);
    nameRow.appendChild(this.star);
    nameRow.appendChild(name);
    nameRow.appendChild(this.updateBadge);
    nameRow.appendChild(this.errorBadge);
    nameRow.appendChild(this.suspectBadge);
    nameRow.appendChild(this.contentBadge);
    nameRow.appendChild(this.depsBadge);
    nameRow.appendChild(this.conflictBadge);
    nameRow.appendChild(this.dependentBadge);
    nameRow.appendChild(this.groupBadge);

    // Meta satırı — değişkenler textContent ile ayrı düğümlere yazılır
    const meta = document.createElement("div");
    meta.className = "flex items-center gap-2 text-[9px] text-slate-400 font-mono";

    this.metaPackage = document.createElement("span");
    this.metaPackage.className = "truncate max-w-[120px]";
    this.metaVersion = document.createElement("span");
    this.metaVersion.className = "shrink-0";
    this.metaAuthor = document.createElement("span");
    this.metaAuthor.className = "shrink-0 hidden sm:inline";

    meta.appendChild(this.metaPackage);
    meta.appendChild(this.metaVersion);
    meta.appendChild(this.metaAuthor);

    info.appendChild(nameRow);
    info.appendChild(meta);
    mainContent.appendChild(this.sourceIcon);
    mainContent.appendChild(info);

    // Silinmiş mod için görünür yeniden indirme düğmesi (yalnız dead modda).
    this.downloadBtn = document.createElement("button");
    this.downloadBtn.type = "button";
    this.downloadBtn.className = "mod-actions-trigger shrink-0 flex items-center justify-center w-6 h-6 text-rust hover:text-slate-50 rounded-sm hover:bg-slate-700/60 transition-colors duration-100 cursor-pointer";
    this.downloadBtn.innerHTML = ICON_DOWNLOAD;
    this.downloadBtn.title = i18n.t("mod_download");
    this.downloadBtn.setAttribute("aria-label", i18n.t("mod_download"));
    this.downloadBtn.style.display = "none";
    this.downloadBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void workshopStatus.download(this.mod);
    });

    // Actions trigger (⋮) — menünün kendisi kartta taşınmaz
    this.actionsTrigger = document.createElement("div");
    this.actionsTrigger.className = "mod-actions-trigger shrink-0 flex items-center justify-center w-6 h-6 text-slate-500 hover:text-slate-200 rounded-sm hover:bg-slate-700/60 transition-colors duration-100 cursor-pointer";
    this.actionsTrigger.innerHTML = ICON_DOTS;
    this.actionsTrigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (cardMenu.isOpenFor(this.mod.package_id)) {
        cardMenu.close();
      } else {
        cardMenu.open(this.actionsTrigger, { mod: this.mod, onToggle: this.onToggle });
      }
    });

    // Sağ tık → imlecin altında aynı paylaşılan menü
    this.element.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      cardMenu.open(this.actionsTrigger, { mod: this.mod, onToggle: this.onToggle }, e.clientX, e.clientY);
    });

    // Klavye: kart role="button" — Enter detayı açar (click handler ModList'te)
    this.element.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        this.element.click();
      }
    });

    this.element.appendChild(mainContent);
    this.element.appendChild(this.downloadBtn);
    this.element.appendChild(this.actionsTrigger);

    this.update(mod, isActive, groupName);
  }

  /** Kart görünümünü yeni metadata/duruma göre farklılıkla güncelle. */
  public update(mod: ModMetadata, isActive: boolean, groupName?: string): void {
    this.mod = mod;
    this.element.dataset.packageId = mod.package_id;
    this.element.setAttribute("aria-label", mod.name);

    this.element.classList.toggle("border-rust", isActive);
    this.element.classList.toggle("hover:border-rust", isActive);
    this.element.classList.toggle("border-slate-700", !isActive);
    this.element.classList.toggle("hover:border-slate-600", !isActive);
    this.element.classList.toggle("mod-is-dlc", mod.isDlc === true);
    this.element.classList.toggle("mod-is-external", mod.isExternal === true);
    this.element.classList.toggle("mod-is-dead", mod.isDead === true);

    this.nameEl.textContent = mod.name;
    this.nameEl.classList.toggle("text-slate-200", isActive && mod.isDead !== true);
    this.nameEl.classList.toggle("font-medium", isActive && mod.isDead !== true);
    this.nameEl.classList.toggle("text-slate-400", !isActive && mod.isDead !== true);
    this.nameEl.classList.toggle("text-red-400", mod.isDead === true);
    this.nameEl.classList.toggle("line-through", mod.isDead === true);

    this.star.hidden = !favorites.has(mod.package_id);
    this.deadBadge.style.display = mod.isDead === true ? "" : "none";
    this.downloadBtn.style.display = mod.isDead === true ? "" : "none";
    const activeDependentCount = modStore.getActiveDependentCount(mod.package_id);
    this.dependentBadge.textContent = activeDependentCount > 0 ? `↳ ${activeDependentCount}` : "";
    this.dependentBadge.style.display = activeDependentCount > 0 ? "" : "none";
    if (activeDependentCount > 0) {
      this.dependentBadge.title = i18n.t("detail_dependents_badge_title").replace("{n}", String(activeDependentCount));
    } else {
      this.dependentBadge.removeAttribute("title");
    }
    this.groupBadge.textContent = groupName ?? "";
    this.groupBadge.style.display = groupName ? "" : "none";

    const source = modStore.modSource(mod);
    setSourceIcon(this.sourceIcon, mod, source, i18n.t(`source_${source}`));
    this.sourceIcon.classList.toggle("is-active", isActive);

    const missing = isActive && mod.isDead !== true ? modStore.getMissingDependencies(mod) : [];
    const absent = missing.filter(d => !d.installed);
    this.depsBadge.style.display = missing.length > 0 ? "" : "none";
    this.depsBadge.classList.toggle("is-absent", absent.length > 0);
    this.depsBadge.textContent = i18n.t("deps_badge").replace("{n}", String(missing.length));
    this.depsBadge.title = missing
      .map(d => `${d.name}: ${i18n.t(d.installed ? "deps_in_library" : "deps_not_installed")}`)
      .join("\n");

    this.updateBadge.hidden = !workshopStatus.isOutdated(mod);
    this.updateBadge.disabled = workshopStatus.isWorking(mod);
    this.updateBadge.title = i18n.t(workshopStatus.isWorking(mod) ? "validate_downloading" : "badge_update_title");

    // Karta yalnız oynanışı bozan hatalar çıkar; küçükleri filtrede ve sağ panelde görünür.
    const error = gameErrors.of(mod);
    const serious = error?.level === "critical" || error?.level === "important";
    this.errorBadge.hidden = !serious;
    this.errorBadge.dataset.level = error?.level ?? "";
    this.errorBadge.title = error ? `${i18n.t("error_badge_title")}\n${error.kinds.map(k => i18n.t(`issue_${k}`)).join("\n")}` : "";
    this.suspectBadge.hidden = !suspects.has(mod.package_id);
    this.suspectBadge.title = i18n.t("suspect_badge_title");

    const unknown = mod.scenario?.missing ?? [];
    this.contentBadge.style.display = unknown.length > 0 ? "" : "none";
    this.contentBadge.textContent = i18n.t("scenario_missing").replace("{n}", String(unknown.length));
    this.contentBadge.title = unknown.join(", ");

    const conflicts = isActive ? modStore.getConflictsOf(mod.package_id) : [];
    this.conflictBadge.style.display = conflicts.length > 0 ? "" : "none";
    this.conflictBadge.title = conflicts.length > 0 ? `${i18n.t("conflict_badge")}: ${conflicts.join(", ")}` : "";

    const versionText = mod.version && mod.version.trim() ? `v${mod.version}` : "";
    // Senaryonun kimliği RimUI'nin iç adıdır; kullanıcıya özeti bir şey söyler.
    this.metaPackage.textContent = mod.scenario ? mod.description.split("\n")[0] : mod.package_id;
    this.metaPackage.classList.toggle("max-w-[120px]", !mod.scenario);
    this.metaVersion.textContent = versionText;
    this.metaVersion.hidden = !versionText;
    this.metaAuthor.textContent = mod.author;
  }

  public getElement(): HTMLElement {
    return this.element;
  }
}
