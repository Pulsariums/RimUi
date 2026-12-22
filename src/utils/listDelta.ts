/**
 * Sıralı kimlik listesinde iki hâl arasındaki fark.
 * Tarihçe tam liste yerine bunu saklar: 1.300 modluk listede tek mod taşımak iki kayıt tutar.
 */
export type ListOp = [index: number, id: string];
export interface ListDelta {
  /** Eski listedeki konumlarıyla çıkanlar (artan sırada). */
  removed: ListOp[];
  /** Yeni listedeki konumlarıyla girenler (artan sırada). */
  added: ListOp[];
}

/** `values` içindeki en uzun artan alt dizinin konumları: yeri göreli olarak değişmeyen öğeler. */
function longestIncreasing(values: number[]): Set<number> {
  const tails: number[] = [];
  const previous: number[] = new Array(values.length).fill(-1);
  values.forEach((value, i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[tails[mid]] < value) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[i] = tails[low - 1];
    tails[low] = i;
  });
  const kept = new Set<number>();
  for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = previous[i]) kept.add(i);
  return kept;
}

/** Listeler tekrar içermez. Taşınan öğe hem `removed` hem `added` içinde bulunur. */
export function diffLists(before: readonly string[], after: readonly string[]): ListDelta {
  const target = new Map(after.map((id, i) => [id, i]));
  const common: number[] = [];
  const positions: number[] = [];
  before.forEach((id, i) => {
    const at = target.get(id);
    if (at !== undefined) {
      common.push(i);
      positions.push(at);
    }
  });
  const kept = longestIncreasing(positions);
  const keptBefore = new Set<number>();
  const keptAfter = new Set<number>();
  for (const k of kept) {
    keptBefore.add(common[k]);
    keptAfter.add(positions[k]);
  }
  const pick = (list: readonly string[], keep: Set<number>): ListOp[] =>
    list.flatMap((id, i): ListOp[] => (keep.has(i) ? [] : [[i, id]]));
  return { removed: pick(before, keptBefore), added: pick(after, keptAfter) };
}

export const isEmptyDelta = (d: ListDelta): boolean => d.removed.length === 0 && d.added.length === 0;

export const invertDelta = (d: ListDelta): ListDelta => ({ removed: d.added, added: d.removed });

/** Farkı uygular. Liste farkın beklediği hâlde değilse `null` döner; yanlış liste üretilmez. */
export function applyDelta(list: readonly string[], delta: ListDelta): string[] | null {
  const drop = new Set<number>();
  for (const [index, id] of delta.removed) {
    if (list[index] !== id) return null;
    drop.add(index);
  }
  const rest = list.filter((_, i) => !drop.has(i));
  const out: string[] = [];
  let next = 0;
  for (const [index, id] of delta.added) {
    while (out.length < index) {
      if (next >= rest.length) return null;
      out.push(rest[next++]);
    }
    out.push(id);
  }
  while (next < rest.length) out.push(rest[next++]);
  return new Set(out).size === out.length ? out : null;
}

export const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);
