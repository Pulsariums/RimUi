//! Yükleme sırası. Kurallar tek grafta toplanır ve mevcut sıraya en yakın geçerli sıra üretilir:
//! zaten doğru olan liste değişmez, elle verilen sıra yalnız bir kural gerektiriyorsa bozulur.

use super::community_rules::CommunityRules;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

const CORE: &str = "ludeon.rimworld";
/// Resmî içerik kendi arasında çıkış sırasıyla yüklenir.
const OFFICIAL: [&str; 6] = [
    CORE,
    "ludeon.rimworld.royalty",
    "ludeon.rimworld.ideology",
    "ludeon.rimworld.biotech",
    "ludeon.rimworld.anomaly",
    "ludeon.rimworld.odyssey",
];
/// Core ile birlikte en başta durması gerekenler.
const BASE: [&str; 3] = ["brrainz.harmony", "zetrith.prepatcher", "brrainz.visualexceptions"];
/// Başka modların üzerine kurulduğu altyapılar.
const FRAMEWORKS: [&str; 7] = [
    "unlimitedhugs.hugslib",
    "oskarpotocki.vanillafactionsexpanded.core",
    "smashphil.vehicleframework",
    "adaptive.storage.framework",
    "aoba.framework",
    "ebsg.framework",
    "imranfish.xmlextensions",
];

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortMod {
    pub id: String,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub load_before: Vec<String>,
    #[serde(default)]
    pub load_after: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct SortResult {
    pub order: Vec<String>,
    /// Daha güçlü kurallarla döngü kurduğu için uygulanamayan (önce, sonra) çiftleri.
    pub ignored: Vec<(String, String)>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Tier {
    Base,
    Framework,
    Normal,
    Last,
}

/// Oyun, aynı modun Workshop kopyasını listede `_steam` ekiyle yazar.
fn key(id: &str) -> String {
    let id = id.trim().to_lowercase();
    id.strip_suffix("_steam").map(str::to_string).unwrap_or(id)
}

struct Graph {
    next: Vec<Vec<usize>>,
    ignored: Vec<(usize, usize)>,
}

impl Graph {
    fn reaches(&self, from: usize, to: usize) -> bool {
        let mut seen = vec![false; self.next.len()];
        let mut stack = vec![from];
        while let Some(n) = stack.pop() {
            if n == to {
                return true;
            }
            if !std::mem::replace(&mut seen[n], true) {
                stack.extend(&self.next[n]);
            }
        }
        false
    }

    /// Güçlü kurallar önce eklenir; döngü kuran zayıf kural atlanır.
    fn add(&mut self, before: usize, after: usize) {
        if before == after || self.next[before].contains(&after) {
            return;
        }
        if self.reaches(after, before) {
            self.ignored.push((before, after));
        } else {
            self.next[before].push(after);
        }
    }

    /// En küçük `priority` önce çekilir; sıra her çalıştırmada aynıdır.
    fn order<P: Ord + Copy>(&self, priority: &[P]) -> Vec<usize> {
        let mut waiting = vec![0usize; self.next.len()];
        for &to in self.next.iter().flatten() {
            waiting[to] += 1;
        }
        let mut ready: BinaryHeap<_> =
            (0..self.next.len()).filter(|&n| waiting[n] == 0).map(|n| Reverse((priority[n], n))).collect();
        let mut out = Vec::with_capacity(self.next.len());
        while let Some(Reverse((_, n))) = ready.pop() {
            out.push(n);
            for &to in &self.next[n] {
                waiting[to] -= 1;
                if waiting[to] == 0 {
                    ready.push(Reverse((priority[to], to)));
                }
            }
        }
        out
    }
}

pub fn sort(mods: &[SortMod], community: &CommunityRules) -> SortResult {
    let keys: Vec<String> = mods.iter().map(|m| key(&m.id)).collect();
    let index: HashMap<&str, usize> = keys.iter().enumerate().rev().map(|(i, k)| (k.as_str(), i)).collect();
    let find = |id: &str| index.get(key(id).as_str()).copied();

    let mut graph = Graph { next: vec![Vec::new(); mods.len()], ignored: Vec::new() };

    // Güç sırası: bağımlılık > modun kendi kuralları > topluluk kuralları > resmî içerik sırası.
    for (i, m) in mods.iter().enumerate() {
        for dep in m.dependencies.iter().filter_map(|d| find(d)) {
            graph.add(dep, i);
        }
    }
    for (i, m) in mods.iter().enumerate() {
        for other in m.load_after.iter().filter_map(|d| find(d)) {
            graph.add(other, i);
        }
        for other in m.load_before.iter().filter_map(|d| find(d)) {
            graph.add(i, other);
        }
    }
    for (i, k) in keys.iter().enumerate() {
        let Some(rule) = community.get(k) else { continue };
        for other in rule.load_after.iter().filter_map(|d| find(d)) {
            graph.add(other, i);
        }
        for other in rule.load_before.iter().filter_map(|d| find(d)) {
            graph.add(i, other);
        }
    }
    let official: Vec<usize> = OFFICIAL.iter().filter_map(|id| find(id)).collect();
    for pair in official.windows(2) {
        graph.add(pair[0], pair[1]);
    }

    let mut tier: Vec<Tier> = keys
        .iter()
        .map(|k| {
            let rule = community.get(k);
            if OFFICIAL.contains(&k.as_str()) || BASE.contains(&k.as_str()) {
                Tier::Base
            } else if FRAMEWORKS.contains(&k.as_str()) || rule.is_some_and(|r| r.load_top) {
                Tier::Framework
            } else if rule.is_some_and(|r| r.load_bottom) {
                Tier::Last
            } else {
                Tier::Normal
            }
        })
        .collect();
    let topological = graph.order(&(0..mods.len()).collect::<Vec<_>>());
    // En sona konan modun ardılları da sona gider.
    for &n in &topological {
        for &to in &graph.next[n] {
            if tier[n] == Tier::Last && tier[to] == Tier::Normal {
                tier[to] = Tier::Last;
            }
        }
    }
    // Öne konan bir modun öncesinde yüklenmesi gerekenler onunla birlikte öne gelir.
    for &n in topological.iter().rev() {
        for &to in &graph.next[n] {
            tier[n] = tier[n].min(tier[to]);
        }
    }

    let priority: Vec<(Tier, usize)> = tier.into_iter().enumerate().map(|(i, t)| (t, i)).collect();
    let name = |n: usize| mods[n].id.trim().to_lowercase();
    SortResult {
        order: graph.order(&priority).into_iter().map(name).collect(),
        ignored: graph.ignored.iter().map(|&(a, b)| (name(a), name(b))).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mod_engine::community_rules::Rule;

    fn m(id: &str, deps: &[&str], after: &[&str], before: &[&str]) -> SortMod {
        let v = |x: &[&str]| x.iter().map(|s| s.to_string()).collect();
        SortMod { id: id.into(), dependencies: v(deps), load_after: v(after), load_before: v(before) }
    }

    fn order(mods: &[SortMod], rules: &CommunityRules) -> Vec<String> {
        sort(mods, rules).order
    }

    #[test]
    fn dogru_liste_degismez_ve_kurallar_uygulanir() {
        let mods = [
            m("brrainz.harmony", &[], &[], &["ludeon.rimworld"]),
            m("ludeon.rimworld", &[], &[], &[]),
            m("z.mod", &["brrainz.harmony"], &[], &[]),
            m("a.mod", &[], &["z.mod"], &[]),
        ];
        let ids: Vec<_> = mods.iter().map(|m| m.id.clone()).collect();
        assert_eq!(order(&mods, &Default::default()), ids);

        let shuffled = [mods[3].clone(), mods[2].clone(), mods[1].clone(), mods[0].clone()];
        assert_eq!(order(&shuffled, &Default::default()), ids);
    }

    #[test]
    fn core_oncesi_mod_ilgisiz_modlari_core_onune_gecirmez() {
        let mods = [
            m("rastgele.mod", &[], &[], &[]),
            m("ludeon.rimworld", &[], &[], &[]),
            m("hizli.yukleme", &[], &[], &["ludeon.rimworld"]),
        ];
        assert_eq!(order(&mods, &Default::default()), ["hizli.yukleme", "ludeon.rimworld", "rastgele.mod"]);
    }

    #[test]
    fn dongude_zayif_kural_atlanir() {
        let mods = [m("a", &["b"], &[], &[]), m("b", &[], &["a"], &[])];
        let r = sort(&mods, &Default::default());
        assert_eq!(r.order, ["b", "a"]);
        assert_eq!(r.ignored, [("a".to_string(), "b".to_string())]);
    }

    #[test]
    fn topluluk_kurali_ve_sona_yukleme() {
        let mut rules = CommunityRules::new();
        rules.insert("rocketman".into(), Rule { load_bottom: true, ..Default::default() });
        rules.insert("x".into(), Rule { load_after: vec!["y".into()], ..Default::default() });
        let mods = [m("rocketman_steam", &[], &[], &[]), m("x", &[], &[], &[]), m("y", &[], &[], &[])];
        assert_eq!(order(&mods, &rules), ["y", "x", "rocketman_steam"]);
    }

    #[test]
    fn rastgele_listeler_kurallara_uyar_ve_ikinci_siralama_degistirmez() {
        let mut seed = 42u64;
        let mut rnd = |n: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        for _ in 0..300 {
            let n = 2 + rnd(40);
            let mods: Vec<SortMod> = (0..n)
                .map(|i| {
                    let mut pick = || (0..rnd(3)).map(|_| format!("m{}", rnd(n))).collect::<Vec<_>>();
                    SortMod { id: format!("m{i}"), dependencies: pick(), load_before: pick(), load_after: pick() }
                })
                .collect();
            let first = sort(&mods, &Default::default());
            assert_eq!(first.order.len(), n);
            let at: HashMap<_, _> = first.order.iter().enumerate().map(|(i, id)| (id.clone(), i)).collect();
            let check = |before: &String, after: &String| {
                let skipped = before == after || first.ignored.contains(&(before.clone(), after.clone()));
                assert!(skipped || at[before] < at[after]);
            };
            for m in &mods {
                m.dependencies.iter().chain(&m.load_after).for_each(|d| check(d, &m.id));
                m.load_before.iter().for_each(|b| check(&m.id, b));
            }
            let again: Vec<SortMod> = first.order.iter().map(|id| mods.iter().find(|m| &m.id == id).unwrap().clone()).collect();
            let second = sort(&again, &Default::default());
            // Döngü varsa hangi zayıf kuralın atlanacağı sıraya bağlıdır.
            if first.ignored.is_empty() {
                assert_eq!(second.order, first.order);
            }
        }
    }
}
