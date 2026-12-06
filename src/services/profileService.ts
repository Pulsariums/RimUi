import { invoke } from "@tauri-apps/api/core";
import { HistoryEntry, ModGroup, ModProfile, ProfileLibraryFile } from "../types";
import { normalizeModId, normalizeModIdList } from "../utils/modId";

/**
 * Rust `ModProfile` yapısının serileştirilmiş biçimi.
 * Rust tarafı `#[serde(rename_all = "camelCase")]` kullanır; frontend
 * modeli (`ModProfile`) snake_case alan adlarını kullanır. Dönüşüm burada,
 * tek yerde yapılır (IS-13).
 */
interface RustModProfile {
  name?: string;
  activeMods?: string[];
  groups?: ModGroup[];
  deadMods?: string[];
  health?: ModProfile["health"];
  history?: HistoryEntry[];
  isDefault?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Profil kalıcılığı.
 *
 * Tek profil dosyaları (`load_profile` / `save_profile`) preset içe/dışa
 * aktarımında kullanılır. Uygulamanın kendi profil kütüphanesi ise
 * `profiles.json` içinde tek bir zarf olarak tutulur; bu dosya kanonik
 * kaynaktır, localStorage yalnızca açılış önbelleğidir.
 */
export class ProfileService {
  /** Bir profilin kimlik taşıyan bütün alanlarını normalize eder. */
  private static normalizeProfile(profile: ModProfile): ModProfile {
    return {
      ...profile,
      active_mods: normalizeModIdList(profile.active_mods || []),
      dead_mods: (profile.dead_mods || []).map(normalizeModId),
      library_order: profile.library_order
        ? normalizeModIdList(profile.library_order)
        : undefined,
      groups: (profile.groups || []).map((group) => ({
        ...group,
        modIds: normalizeModIdList(group.modIds || [])
      }))
    };
  }

  /** Tauri hatasını okunabilir metne çevirir. */
  private static errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && "message" in error) {
      return String((error as { message?: unknown }).message ?? error);
    }
    return String(error);
  }

  /** Dosya bulunamadı hatası mı? (ilk açılışta normal karşılanır) */
  private static isNotFound(error: unknown): boolean {
    return /Dosya okunamadı|No such file|os error 2/i.test(
      ProfileService.errorMessage(error)
    );
  }

  /**
   * Profil kütüphanesi dosyasını okur.
   * Dosya yoksa `null` döner; parse/erişim hatası fırlatır (sessiz sıfırlama yok).
   */
  static async loadProfileLibrary(path: string): Promise<ProfileLibraryFile | null> {
    let raw: string;
    try {
      raw = await invoke<string>("read_text_file", { path });
    } catch (error) {
      if (ProfileService.isNotFound(error)) return null;
      throw new Error(`Profil dosyası okunamadı: ${ProfileService.errorMessage(error)}`);
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as ProfileLibraryFile).profiles)) {
        return parsed as ProfileLibraryFile;
      }
      // Eski tek-profil dosyası: çağıran taraf göç ettirir.
      return parsed as unknown as ProfileLibraryFile;
    } catch (error) {
      throw new Error(`Profil JSON çözümlenemedi: ${ProfileService.errorMessage(error)}`);
    }
  }

  /**
   * Profil kütüphanesini JSON olarak yazar.
   * `write_text_file` üst dizini oluşturmaz; ilk kurulumda Rust'ın
   * `save_profile` komutu (dizin oluşturur) ile dosya açılır, sonra
   * gerçek kütüphane içeriği yazılır.
   */
  static async saveProfileLibrary(path: string, library: ProfileLibraryFile): Promise<void> {
    const content = JSON.stringify(
      {
        ...library,
        profiles: library.profiles.map((p) => ProfileService.normalizeProfile(p))
      },
      null,
      2
    );

    try {
      await invoke<void>("write_text_file", { path, content });
    } catch (error) {
      const message = ProfileService.errorMessage(error);
      // Üst dizin yoksa (temiz kurulum) veya guard kökü henüz oluşmamışsa
      // önce save_profile ile dizin oluştur, sonra kütüphane zarfını yaz.
      if (/Dosya yazılamadı|Bu konuma yazma izni yok|No such file|os error 2/i.test(message) && library.profiles.length > 0) {
        try {
          await invoke<void>("save_profile", { path, profile: library.profiles[0] });
          await invoke<void>("write_text_file", { path, content });
          return;
        } catch (retryError) {
          throw new Error(`Profil dosyası yazılamadı: ${ProfileService.errorMessage(retryError)}`);
        }
      }
      throw new Error(`Profil dosyası yazılamadı: ${message}`);
    }
  }

  /**
   * Tek bir mod profilini JSON dosyasından yükler.
   * Not: modStore'a yan etki YAPMAZ; grup enjeksiyonu çağıranın işidir.
   */
  static async loadProfile(path: string): Promise<ModProfile> {
    const raw = await invoke<RustModProfile>("load_profile", { path });
    return ProfileService.normalizeProfile({
      name: raw.name ?? "",
      active_mods: raw.activeMods || [],
      groups: raw.groups || [],
      dead_mods: raw.deadMods || [],
      health: raw.health,
      history: raw.history || [],
      isDefault: raw.isDefault,
      created_at: raw.createdAt,
      updated_at: raw.updatedAt
    });
  }

  /**
   * Tek bir mod profilini JSON dosyasına yazar.
   * Profilin kendi grupları yazılır; aktif çalışma alanının grupları
   * buraya enjekte edilmez.
   */
  static async saveProfile(path: string, profile: ModProfile): Promise<void> {
    const normalized = ProfileService.normalizeProfile(profile);
    // Rust camelCase bekler; snake_case gönderilirse alanlar sessizce boş yazılır.
    const payload: RustModProfile = {
      name: normalized.name,
      activeMods: normalized.active_mods,
      groups: normalized.groups,
      deadMods: normalized.dead_mods,
      health: normalized.health,
      history: normalized.history,
      isDefault: normalized.isDefault,
      createdAt: normalized.created_at,
      updatedAt: normalized.updated_at
    };
    await invoke<void>("save_profile", { path, profile: payload });
  }
}
