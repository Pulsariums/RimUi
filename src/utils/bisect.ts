/** Bozuk modu bulma: şüphelilerin yarısı kapatılır, yanıta göre şüpheli kümesi yarıya iner. */
export interface BisectState {
  /** Arama başladığında oyuna yazılan listenin tamamı. */
  full: string[];
  /** Bağımlılar, bağımlı olduklarından sonra gelir; yarıyı sondan kapatmak kimseyi bağımlılıksız bırakmaz. */
  suspects: string[];
  /** Kapalıyken de sorunun sürdüğü görülen modlar; bir daha açılmazlar. */
  cleared: string[];
  /** Bir kez "sorun yok" denildiyse suçlu kesinlikle şüpheliler arasındadır. */
  confirmed: boolean;
  step: number;
}

export type BisectResult = { kind: "testing" } | { kind: "found"; id: string } | { kind: "none" };
type DependsOn = (id: string) => string[];

export function startBisect(full: string[], canDisable: (id: string) => boolean, dependsOn: DependsOn): BisectState {
  const inList = new Set(full);
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    dependsOn(id).filter(d => inList.has(d)).forEach(visit);
    order.push(id);
  };
  full.forEach(visit);
  return { full, suspects: order.filter(canDisable), cleared: [], confirmed: false, step: 1 };
}

export function bisectResult(s: BisectState): BisectResult {
  if (s.suspects.length === 0) return { kind: "none" };
  if (s.suspects.length === 1 && s.confirmed) return { kind: "found", id: s.suspects[0] };
  return { kind: "testing" };
}

/** Bu denemede kapatılan şüpheliler; tek şüpheli kaldıysa o da kapatılıp sınanır. */
const halfOff = (s: BisectState): string[] => s.suspects.slice(Math.floor(s.suspects.length / 2));

/** Kapalı modlara bağımlı olanlar da kapanır. */
function withDependents(off: string[], s: BisectState, dependsOn: DependsOn): Set<string> {
  const closed = new Set([...s.cleared, ...off]);
  for (let grew = true; grew;) {
    grew = false;
    for (const id of s.full) {
      if (!closed.has(id) && dependsOn(id).some(d => closed.has(d))) {
        closed.add(id);
        grew = true;
      }
    }
  }
  return closed;
}

export function testList(s: BisectState, dependsOn: DependsOn): string[] {
  const off = withDependents(halfOff(s), s, dependsOn);
  return s.full.filter(id => !off.has(id));
}

export function answerBisect(s: BisectState, stillBroken: boolean): BisectState {
  const off = halfOff(s);
  return stillBroken
    ? { ...s, suspects: s.suspects.filter(id => !off.includes(id)), cleared: [...s.cleared, ...off], step: s.step + 1 }
    : { ...s, suspects: off, confirmed: true, step: s.step + 1 };
}

/** En kötü durumda kalan deneme sayısı. */
export function stepsLeft(s: BisectState): number {
  if (bisectResult(s).kind !== "testing") return 0;
  return Math.max(...[true, false].map(a => 1 + stepsLeftFast(answerBisect(s, a))));
}
const stepsLeftFast = (s: BisectState): number =>
  bisectResult(s).kind !== "testing" ? 0 : Math.ceil(Math.log2(s.suspects.length)) + (s.confirmed ? 0 : 1);
