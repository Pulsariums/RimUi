/**
 * Mod / atölye açıklamalarını güvenli şekilde DOM parçasına çevirir.
 *
 * Açıklamalar iki biçimde gelebilir:
 * - Steam HTML'i:  <size=20>...</size>, <color=#ff0>...</color>, <br>, <b>...
 * - Steam BBCode'u: [b]...[/b], [url=...]...[/url], [list][*]...[/list], [img]...
 *
 * Akış: özel etiketleri normalize et -> BBCode'u HTML'e çevir -> DOMParser ile
 * ayrıştır -> beyaz listeyle yeni DOM ağacına kopyala. Kullanıcı metni asla
 * innerHTML ile basılmaz; dönen DocumentFragment doğrudan appendChild edilir.
 */

const ALLOWED_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "span",
  "div",
  "p",
  "br",
  "ul",
  "ol",
  "li",
  "a",
  "img",
  "h1",
  "h2",
  "h3",
  "blockquote",
  "code",
  "pre",
  "hr",
]);

/** İçeriğiyle birlikte tamamen atılan etiketler. */
const DROP_WITH_CONTENT = new Set(["script", "style"]);

/** Yalnız bu alan adlarındaki (ve alt alan adlarındaki) görsellere izin verilir. */
const IMAGE_HOSTS = [
  "steamstatic.com",
  "steamusercontent.com",
  "akamai.steamstatic.com",
  "steamuserimages-a.akamaihd.net",
];

const COLOR_NAMES = new Set([
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "white",
  "gray",
  "grey",
  "black",
]);

/** Bu puntodan büyük kısa yazı başlıktır; ara puntolar yok sayılır, metin tek boyda kalır. */
const HEADING_SIZE = 15;
const HEADING_MAX_LENGTH = 120;

/** Öncesindeki ve sonrasındaki satır sonları kendi boşluğuyla çakışan bloklar. */
const BLOCKS = "h1, h2, h3, ul, ol, li, p, div, blockquote, pre, hr, br";

/** HTML öznitelik değeri için kaçış: tırnak kırılmasıyla öznitelik enjeksiyonunu önler. */
function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Steam'in HTML benzeri özel etiketlerini veri öznitelikli span'lere çevirir. */
function normalizeCustomTags(input: string): string {
  return input
    .replace(/<size\s*=\s*(\d+)\s*>/gi, '<span data-size="$1">')
    .replace(/<\/size\s*>/gi, "</span>")
    .replace(
      /<color\s*=\s*(#[0-9a-fA-F]{3,8}|[a-zA-Z]+)\s*>/gi,
      (_match: string, color: string) => `<span data-color="${escapeAttr(color)}">`
    )
    .replace(/<\/color\s*>/gi, "</span>");
}

/**
 * Aynı BBCode etiketinin açılış/kapanışlarını eşleştirir.
 * Eşleşmeyen etiketler metinden silinir; içerikleri metin olarak korunur.
 */
function replaceBalancedTag(
  input: string,
  tag: string,
  renderOpen: (token: string) => string,
  renderClose: string
): string {
  const tokenRe = new RegExp(`\\[/?${tag}(?:=[^\\]]*)?\\]`, "gi");
  const tokens: Array<{ index: number; text: string; close: boolean }> = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(input)) !== null) {
    tokens.push({ index: match.index, text: match[0], close: match[0].startsWith("[/") });
  }
  if (tokens.length === 0) return input;

  const openStack: number[] = [];
  const paired = new Set<number>();
  tokens.forEach((token, i) => {
    if (!token.close) {
      openStack.push(i);
      return;
    }
    const openIndex = openStack.pop();
    if (openIndex !== undefined) {
      paired.add(openIndex);
      paired.add(i);
    }
  });

  let result = "";
  let cursor = 0;
  tokens.forEach((token, i) => {
    result += input.slice(cursor, token.index);
    if (paired.has(i)) result += token.close ? renderClose : renderOpen(token.text);
    cursor = token.index + token.text.length;
  });
  result += input.slice(cursor);
  return result;
}

/** BBCode'u HTML'e çevirir (ham metin üzerinde, DOM ayrıştırmasından önce). */
function bbcodeToHtml(input: string): string {
  let out = input;

  // Listeler: [list][*]madde[*]madde[/list] -> <ul><li>...</li></ul>
  out = out.replace(
    /\[list(?:=([^\]]*))?\]([\s\S]*?)\[\/list\]/gi,
    (_match: string, kind: string | undefined, body: string) => {
      const ordered = typeof kind === "string" && kind.trim() === "1";
      const tag = ordered ? "ol" : "ul";
      const items = body
        .split(/\[\*\]/i)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      return `<${tag}>${items.map((item) => `<li>${item}</li>`).join("")}</${tag}>`;
    }
  );

  // Bağlantılar
  out = out.replace(
    /\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi,
    (_match: string, href: string, label: string) => {
      const clean = href.trim().replace(/^["']|["']$/g, "");
      return `<a href="${escapeAttr(clean)}">${label}</a>`;
    }
  );
  out = out.replace(/\[url\]([\s\S]*?)\[\/url\]/gi, (_match: string, href: string) => {
    const clean = href.trim();
    return `<a href="${escapeAttr(clean)}">${clean}</a>`;
  });

  // Görseller
  out = out.replace(/\[img\]([\s\S]*?)\[\/img\]/gi, (_match: string, src: string) => {
    return `<img src="${escapeAttr(src.trim())}" />`;
  });

  // Basit etiketler: yalnız eşleşen çiftler HTML'e çevrilir, tek kalanlar silinir.
  const simpleTags: Array<[string, string]> = [
    ["b", "b"],
    ["i", "i"],
    ["u", "u"],
    ["s", "s"],
    ["quote", "blockquote"],
    ["code", "code"],
    ["h1", "h1"],
    ["h2", "h2"],
    ["h3", "h3"],
  ];
  for (const [bb, html] of simpleTags) {
    out = replaceBalancedTag(out, bb, () => `<${html}>`, `</${html}>`);
  }

  out = replaceBalancedTag(
    out,
    "size",
    (token: string) => {
      const value = /^\[size=(\d+)\]$/i.exec(token);
      return value ? `<span data-size="${value[1]}">` : "<span>";
    },
    "</span>"
  );
  out = replaceBalancedTag(
    out,
    "color",
    (token: string) => {
      const value = /^\[color=([^\]]+)\]$/i.exec(token);
      return value ? `<span data-color="${escapeAttr(value[1].trim())}">` : "<span>";
    },
    "</span>"
  );
  out = out.replace(/\[hr\]/gi, "<hr>");
  out = out.replace(/\[\*\]/gi, "");

  // Eşleşmeyen BBCode etiketlerini temizle; içerikleri metin olarak kalır.
  out = out.replace(
    /\[\/?(?:b|i|u|s|url|img|quote|code|h[1-3]|hr|list|size|color|\*)(?:=[^\]]*)?\]/gi,
    ""
  );

  return out;
}

/** http/https URL'lerini kabul eder; javascript:, data: ve göreli yollar reddedilir. */
function isSafeHttpUrl(value: string | null): boolean {
  if (!value || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Yalnız https ve beyaz listedeki Steam görsel alan adlarını kabul eder. */
function isSafeSteamImage(value: string | null): boolean {
  if (!value || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return IMAGE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

/** #rgb / #rrggbb / #rrggbbaa veya izinli renk adı. */
function isSafeColor(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(v)) return true;
  return COLOR_NAMES.has(v);
}

/** Mod yazarının puntosu yerine programın başlık stili kullanılır. */
function isHeading(source: Element): boolean {
  const size = Number.parseInt(source.getAttribute("data-size") ?? "", 10);
  const text = source.textContent?.trim() ?? "";
  return size >= HEADING_SIZE && text.length > 0 && text.length <= HEADING_MAX_LENGTH && !text.includes("\n");
}

/** Blokların çevresindeki satır sonlarını siler; aradaki boşluğu blokların kendisi verir. */
function trimAroundBlocks(root: DocumentFragment): void {
  for (const block of root.querySelectorAll(BLOCKS)) {
    const before = block.previousSibling;
    if (before?.nodeType === Node.TEXT_NODE) before.nodeValue = (before.nodeValue ?? "").replace(/\s*\n\s*$/, "");
    const after = block.nextSibling;
    if (after?.nodeType === Node.TEXT_NODE) after.nodeValue = (after.nodeValue ?? "").replace(/^\s*\n\s*/, "");
  }
}

/** Kaynak düğümleri beyaz listeyle hedef düğüme kopyalar; izinsiz etiketleri açar. */
function copyNode(node: Node, target: Node): void {
  if (node.nodeType === Node.TEXT_NODE) {
    target.appendChild(document.createTextNode(node.nodeValue ?? ""));
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;

  const element = node as Element;
  const tag = element.tagName.toLowerCase();

  if (DROP_WITH_CONTENT.has(tag)) return;

  if (!ALLOWED_TAGS.has(tag)) {
    copyChildren(element, target);
    return;
  }

  if (tag === "a") {
    const href = element.getAttribute("href");
    if (!isSafeHttpUrl(href)) {
      copyChildren(element, target);
      return;
    }
    const link = document.createElement("a");
    link.setAttribute("href", (href as string).trim());
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
    copyChildren(element, link);
    target.appendChild(link);
    return;
  }

  if (tag === "img") {
    const src = element.getAttribute("src");
    if (!isSafeSteamImage(src)) return;
    const image = document.createElement("img");
    image.setAttribute("src", (src as string).trim());
    image.setAttribute("alt", "");
    image.setAttribute("loading", "lazy");
    image.setAttribute("referrerpolicy", "no-referrer");
    target.appendChild(image);
    return;
  }

  if (tag === "span") {
    const span = document.createElement(isHeading(element) ? "h2" : "span");
    const color = element.getAttribute("data-color");
    if (color !== null && isSafeColor(color)) span.style.color = color.trim();
    copyChildren(element, span);
    target.appendChild(span);
    return;
  }

  const clean = document.createElement(tag);
  copyChildren(element, clean);
  target.appendChild(clean);
}

function copyChildren(source: Node, target: Node): void {
  source.childNodes.forEach((child) => copyNode(child, target));
}

/** Çeviriye gönderilecek düz metin: görseller/URL'ler ve biçim etiketleri ayıklanır. */
export function modDescriptionToPlainText(raw: string): string {
  if (!raw || !raw.trim()) return "";
  const fragment = renderModDescription(raw);
  const holder = document.createElement("div");
  holder.appendChild(fragment);
  holder.querySelectorAll("img, script, style").forEach((el) => el.remove());
  // Blok elemanları arasına satır sonu koy; metin düğümleri aynen kalsın.
  holder.querySelectorAll("p, div, li, br, h1, h2, h3, blockquote, pre").forEach((el) => {
    el.appendChild(document.createTextNode("\n"));
  });
  return (holder.textContent || "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Ham açıklamayı güvenli bir DocumentFragment'e çevirir.
 * Boş/whitespace metin için boş fragment döner.
 */
export function renderModDescription(raw: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  if (!raw || !raw.trim()) return fragment;

  // Bazı About.xml dosyaları satır sonunu düz metin olarak yazar.
  const text = raw.replace(/\r\n?/g, "\n").replace(/\\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  const html = bbcodeToHtml(normalizeCustomTags(text));
  const parsed = new DOMParser().parseFromString(html, "text/html");
  copyChildren(parsed.body, fragment);
  trimAroundBlocks(fragment);
  return fragment;
}
