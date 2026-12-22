import { createElement } from "../../utils/dom";
import { i18n } from "../../services/i18nService";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_DURATION = 3000;

export class Toast {
  private static container: HTMLElement | null = null;
  private static errorCenterHandler: ((message: string) => void) | null = null;

  /**
   * Hata merkezine (kalıcı hata kaydı) bağlanır. Bağlı değilse hata toast'ında
   * "Ayrıntı" düğmesi gizli kalır.
   */
  public static setErrorCenter(handler: ((message: string) => void) | null) {
    this.errorCenterHandler = handler;
  }

  private static getContainer() {
    if (!this.container) {
      this.container = document.getElementById("toast-container");
      if (!this.container) {
        // This fallback should ideally not be hit if index.html is properly set up
        this.container = createElement("div", "fixed bottom-8 right-8 flex flex-col space-y-3 z-[1100]", "toast-container");
        document.body.appendChild(this.container);
      }
    }
    return this.container;
  }

  /** Toast tipine göre inline SVG ikon üretir (16×16, stroke=currentColor). */
  private static createIcon(type: "success" | "error" | "info" | "warning"): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("class", "w-4 h-4 shrink-0");
    svg.setAttribute("aria-hidden", "true");

    const shape = (tag: "circle" | "path", attrs: Record<string, string>) => {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
      return el;
    };

    if (type === "warning") {
      svg.appendChild(shape("path", { d: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" }));
      svg.appendChild(shape("path", { d: "M12 9v4" }));
      svg.appendChild(shape("path", { d: "M12 17h.01" }));
      return svg;
    }

    svg.appendChild(shape("circle", { cx: "12", cy: "12", r: "9" }));

    switch (type) {
      case "success":
        svg.appendChild(shape("path", { d: "M8 12l3 3 5-6" }));
        break;
      case "error":
        svg.appendChild(shape("path", { d: "M15 9l-6 6M9 9l6 6" }));
        break;
      case "info":
        svg.appendChild(shape("path", { d: "M12 16v-5" }));
        svg.appendChild(shape("path", { d: "M12 8h.01" }));
        break;
    }

    return svg;
  }

  public static show(message: string, type: "success" | "error" | "info" | "warning" = "info", duration?: number) {
    const container = this.getContainer();

    // Aynı mesaj üst üste yığılmaz; eskisi yenisiyle değişir.
    for (const shown of [...container.children]) {
      if ((shown as HTMLElement).dataset.message === message) shown.remove();
    }

    // Aynı anda en fazla 3 toast tutulur; sınır aşılırsa en eski kaldırılır.
    while (container.childElementCount >= MAX_VISIBLE_TOASTS) {
      container.firstElementChild?.remove();
    }

    // Hata toast'ı varsayılan olarak kendiliğinden kapanmaz (süre 0 = kullanıcı kapatana kadar).
    const resolvedDuration = duration ?? (type === "error" ? 0 : DEFAULT_DURATION);

    const typeClasses = {
      success: "bg-steel border-iron border-l-4 border-l-success",
      error: "bg-steel border-iron border-l-4 border-l-danger",
      info: "bg-steel border-iron border-l-4 border-l-text-muted",
      warning: "bg-steel border-iron border-l-4 border-l-rust",
    };

    const toast = createElement("div", `relative flex items-center space-x-3 p-4 rounded-[var(--radius-industrial)] shadow-[0_8px_24px_rgba(0,0,0,0.45)] text-text-main text-sm opacity-0 transform translate-y-2 transition-all duration-300 ease-out ${typeClasses[type]}`);
    toast.dataset.message = message;
    toast.setAttribute("role", type === "error" ? "alert" : "status");
    toast.setAttribute("aria-live", type === "error" ? "assertive" : "polite");

    // Gövde güvenli biçimde DOM API ile kurulur; mesaj asla HTML olarak yorumlanmaz.
    toast.appendChild(this.createIcon(type));

    const text = createElement("span", "font-medium flex-1 min-w-0 break-words");
    text.textContent = message;
    toast.appendChild(text);

    let dismissed = false;
    let autoTimer: number | null = null;

    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      if (autoTimer !== null) {
        clearTimeout(autoTimer);
        autoTimer = null;
      }
      toast.classList.remove("opacity-100", "translate-y-0");
      toast.classList.add("opacity-0", "translate-y-2");
      setTimeout(() => toast.remove(), 300);
    };

    // Hata merkezi varsa "Ayrıntı" düğmesi kalıcı kayda bağlanır; yoksa görünmez.
    if (type === "error" && this.errorCenterHandler) {
      const detail = createElement("button", "shrink-0 text-xs font-semibold underline text-text-main hover:text-rust-light focus:outline-none focus:ring-2 focus:ring-rust/50 rounded-sm");
      detail.setAttribute("type", "button");
      detail.textContent = i18n.t("toast_details");
      detail.addEventListener("click", () => {
        this.errorCenterHandler?.(message);
        dismiss();
      });
      toast.appendChild(detail);
    }

    const close = createElement("button", "shrink-0 p-1 -mr-1 leading-none text-base text-text-muted hover:text-text-main focus:outline-none focus:ring-2 focus:ring-rust/50 rounded-sm");
    close.setAttribute("type", "button");
    close.setAttribute("aria-label", i18n.t("toast_close_aria"));
    close.textContent = "×";
    close.addEventListener("click", dismiss);
    toast.appendChild(close);

    container.appendChild(toast);

    // Animate in
    setTimeout(() => {
      if (dismissed) return;
      toast.classList.remove("opacity-0", "translate-y-2");
      toast.classList.add("opacity-100", "translate-y-0");
    }, 10);

    // Süre 0 ise kendiliğinden kapanmaz; kullanıcı kapatma düğmesini bekler.
    if (resolvedDuration > 0) {
      autoTimer = window.setTimeout(dismiss, resolvedDuration);
    }
  }
}
