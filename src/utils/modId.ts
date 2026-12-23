/**
 * Tek mod kimliği normalizasyonu.
 *
 * RimWorld `packageId` değerleri katmanlar arasında (Rust taraması, profil
 * JSON'u, ModsConfig.xml, kullanıcı girdisi) farklı harf kalıplarıyla
 * gelebilir. Tüm karşılaştırmalar bu fonksiyondan geçer; başka yerde ham
 * `toLowerCase()` ile kimlik karşılaştırması yapılmaz.
 */

/** Bilinen resmî RimWorld DLC package ID'leri. */
export const DLC_PACKAGE_IDS: readonly string[] = [
  "ludeon.rimworld.royalty",
  "ludeon.rimworld.ideology",
  "ludeon.rimworld.biotech",
  "ludeon.rimworld.anomaly",
  "ludeon.rimworld.odyssey",
  // Geriye dönük uyumluluk: eski/kısa kimlikler de DLC sayılsın
  "ludeon.royalty",
  "ludeon.ideology",
  "ludeon.biotech",
  "ludeon.anomaly",
  "ludeon.odyssey"
];

/** Mod kimliğini kanonik biçime indirger: kırpılmış, küçük harf. */
export const normalizeModId = (id: string): string => (id ?? "").trim().toLowerCase();

/** Verilen kimlik bilinen bir DLC mi? */
export const isDlcModId = (id: string): boolean => DLC_PACKAGE_IDS.includes(normalizeModId(id));

/**
 * Oyunun kendisi. Mod değildir: listelerde, arayüzde ve profillerde yer almaz;
 * yalnız oyunun dosyasına yazılırken eklenir (`ModService.withCore`).
 */
export const CORE_PACKAGE_ID = "ludeon.rimworld";

/** Verilen kimlik çekirdek paketi mi? */
export const isCoreModId = (id: string): boolean => normalizeModId(id) === CORE_PACKAGE_ID;

/** İki mod kimliği aynı mı? */
export const sameModId = (a: string, b: string): boolean => normalizeModId(a) === normalizeModId(b);

/**
 * Kimlik listesini normalize eder, boşları atar ve sırayı koruyarak
 * tekrarları kaldırır.
 */
export function normalizeModIdList(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = normalizeModId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Senaryolar listelerde mod gibi durur; kimlikleri oyunun mod listesine asla yazılmaz (`ModService`). */
const SCENARIO_PREFIX = "rimui.scenario.";
export const isScenarioId = (id: string): boolean => normalizeModId(id).startsWith(SCENARIO_PREFIX);

/** Atölyeden gelen senaryonun numarası; dosyası olmasa da kimliğinden okunur. */
export const scenarioWorkshopId = (id: string): string | undefined =>
  new RegExp(`^${SCENARIO_PREFIX.replace(/\./g, "\\.")}(\\d+)$`).exec(normalizeModId(id))?.[1];

/**
 * Çalışma listesi: normalize edilmiş, tekrarsız ve oyunun kendisi hariç. Senaryoların yükleme sırası
 * yoktur; hep sonda ve aynı düzende dururlar ki yerleri fark sayılmasın.
 */
export function toModList(ids: readonly string[]): string[] {
  const list = normalizeModIdList(ids).filter((id) => !isCoreModId(id));
  return [...list.filter((id) => !isScenarioId(id)), ...list.filter(isScenarioId).sort()];
}
