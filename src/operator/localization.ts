import { ContractError, digest, id, list, object, real, reject, unique } from "../contract.js";
import { decide, orderedReasons, roundScore } from "./decision.js";
import type { ChoiceEvidence, QuestionResult, ReviewReason } from "./decision.js";
import { referenceGeometry } from "./geometry.js";
import type { ReferenceWindow } from "./geometry.js";
import { PROBABILITY_SCALE, probabilityUnits } from "./kernels.js";
import type { Budget, PageResult } from "./execute.js";
import type { Layout, Page } from "./layout.js";

/* ------------------------------------------------------------------ */
/* 定位资料契约                                                        */
/* ------------------------------------------------------------------ */

export interface LocalizationPoint {
  id: string;
  /** 版式参考纵向位置（参考行坐标，允许小数；整数时即映射节点）。 */
  y: number;
  /** 热图中的观测区间 [lo, hi]（扫描行坐标）；null/缺省表示该点缺少观测。 */
  observed: [number, number] | null;
}

export interface EncoderStep {
  /** 相邻扫描行的下侧行号 s：约束扫描行 s 与 s+1 之间的走纸位移。 */
  row: number;
  /** 编码器测得的位移范围（参考像素单位）。 */
  min: number;
  max: number;
}

export interface Localization {
  points: LocalizationPoint[];
  encoder: EncoderStep[];
}

export const LOC_COORD_LIMIT = 4096;
export const DEFAULT_LOC_MAPPINGS = 64;
export const RUN_LOC_MAPPINGS = 128;
export const MAX_LOC_MAPPINGS = 256;
const EPS = 1e-7;

/** 形状级解析（不依赖版式高度），readPage 与独立入口共用。 */
export function readLocalizationShape(value: unknown, path: string, pageHeight = 1024): Localization {
  const row = object(value, path, ["points", "encoder"]);
  const points = list(row.points, `${path}.points`, 1, 32).map((item, index) => {
    const pointPath = `${path}.points[${index}]`;
    const entry = object(item, pointPath, ["id", "y", "observed"]);
    const pointId = id(entry.id, `${pointPath}.id`);
    const y = real(entry.y, `${pointPath}.y`, -LOC_COORD_LIMIT, LOC_COORD_LIMIT);
    let observed: [number, number] | null = null;
    if (entry.observed !== undefined && entry.observed !== null) {
      const interval = list(entry.observed, `${pointPath}.observed`, 2, 2);
      const lo = real(interval[0], `${pointPath}.observed[0]`, -LOC_COORD_LIMIT, LOC_COORD_LIMIT);
      const hi = real(interval[1], `${pointPath}.observed[1]`, -LOC_COORD_LIMIT, LOC_COORD_LIMIT);
      if (lo > hi) {
        reject(`${pointPath}.observed 观测区间下界不得大于上界`);
      }
      observed = [lo === 0 ? 0 : lo, hi === 0 ? 0 : hi];
    }
    return { id: pointId, y: y === 0 ? 0 : y, observed };
  });
  unique(points, point => point.id, `${path}.points`);
  const encoderEntries = row.encoder === undefined
    ? []
    : list(row.encoder, `${path}.encoder`, 0, Math.max(1, pageHeight));
  const encoder = encoderEntries.map((item, index) => {
    const stepPath = `${path}.encoder[${index}]`;
    const entry = object(item, stepPath, ["row", "min", "max"]);
    const rowIndex = integerRow(entry.row, `${stepPath}.row`, 0, Math.max(0, pageHeight - 2));
    const min = real(entry.min, `${stepPath}.min`, 0, LOC_COORD_LIMIT);
    const max = real(entry.max, `${stepPath}.max`, min, LOC_COORD_LIMIT);
    return { row: rowIndex, min, max };
  });
  unique(encoder, step => String(step.row), `${path}.encoder`);
  return { points, encoder };
}

function integerRow(value: unknown, path: string, min: number, max: number): number {
  const result = real(value, path, min, max);
  if (!Number.isInteger(result)) {
    reject(`${path} 应为整数`);
  }
  return result;
}

/** 入口处的预算解析：调用方可在服务预算内要求更多映射核查。 */
export interface LocBudget {
  visits: number;
  mappings: number;
}

export function readLocBudget(value: unknown, service: Readonly<Budget>): LocBudget {
  if (value === undefined) {
    return { visits: service.visits, mappings: DEFAULT_LOC_MAPPINGS };
  }
  const row = object(value, "budget", ["visits", "mappings"]);
  const visits = row.visits === undefined
    ? service.visits
    : integerRow(row.visits, "budget.visits", 1, service.visits);
  const mappings = row.mappings === undefined
    ? DEFAULT_LOC_MAPPINGS
    : integerRow(row.mappings, "budget.mappings", 1, MAX_LOC_MAPPINGS);
  return { visits, mappings };
}

/* ------------------------------------------------------------------ */
/* 可行映射空间：F[r] = 参考行边界 r 在热图中的纵向坐标                  */
/* F 在每个整数参考行带 [r, r+1] 上线性，节点为 F[0..H]。              */
/* ------------------------------------------------------------------ */

export type CandidateKind = "identity" | "mid" | "lower" | "upper" | "grid" | "anchor";

export interface Candidate {
  kind: CandidateKind;
  F: number[];
}

interface CompiledPoint {
  id: string;
  y: number;
  observed: [number, number] | null;
  r: number;
  t: number;
  integer: boolean;
  lo: number;
  hi: number;
}

export interface MappingSpace {
  H: number;
  maxShift: number;
  lb: number[];
  ub: number[];
  points: CompiledPoint[];
  encoder: EncoderStep[];
}

export function interpolateF(F: readonly number[], y: number): number {
  const H = F.length - 1;
  if (y <= 0) {
    return F[0] + (y) * (F[1] - F[0]);
  }
  if (y >= H) {
    return F[H] + (y - H) * (F[H] - F[H - 1]);
  }
  const r = Math.floor(y);
  const t = y - r;
  return F[r] + t * (F[r + 1] - F[r]);
}

function contradiction(message: string): never {
  throw new ContractError("localization_contradiction", `定位资料相互矛盾，已拒收：${message}`, 422);
}

function compilePoints(loc: Localization, layout: Layout): CompiledPoint[] {
  return loc.points.map(point => {
    if (point.y < 0 || point.y > layout.height) {
      reject(`定位点 ${point.id} 的参考纵向位置 ${point.y} 超出版式高度 ${layout.height}`);
    }
    const integer = Number.isInteger(point.y);
    const r = integer ? point.y : Math.floor(point.y);
    const t = integer ? 0 : point.y - r;
    return {
      id: point.id,
      y: point.y,
      observed: point.observed,
      r,
      t,
      integer,
      lo: point.observed?.[0] ?? Number.NaN,
      hi: point.observed?.[1] ?? Number.NaN,
    };
  });
}

/** 区间传播 + 差分次序约束，得到节点上下界；线性约束不相容即矛盾。 */
export function buildSpace(layout: Layout, page: Page, loc: Localization): MappingSpace {
  const H = layout.height;
  const M = layout.maxShift;
  const points = compilePoints(loc, layout);
  const lb = Array.from({ length: H + 1 }, (_, r) => r - M);
  const ub = Array.from({ length: H + 1 }, (_, r) => r + M);

  const tighten = (index: number, low: number, high: number): void => {
    if (low > lb[index]) {
      lb[index] = low;
    }
    if (high < ub[index]) {
      ub[index] = high;
    }
  };

  for (const point of points) {
    if (!point.observed) {
      continue;
    }
    if (point.integer) {
      tighten(point.r, point.lo, point.hi);
    }
  }

  for (let sweep = 0; sweep < 256; sweep++) {
    const before = lb.map((v, i) => v + ub[i]).join(",");
    // 行次序：F[r] <= F[r+1]。
    for (let r = 0; r < H; r++) {
      if (ub[r + 1] < ub[r]) {
        ub[r] = ub[r + 1];
      }
      if (lb[r] > lb[r + 1]) {
        lb[r + 1] = lb[r];
      }
    }
    // 分数参考位置的观测区间：L <= (1-t)F[r] + t F[r+1] <= U。
    for (const point of points) {
      if (!point.observed || point.integer) {
        continue;
      }
      const a = 1 - point.t;
      const b = point.t;
      const { r } = point;
      // u=F[r], v=F[r+1]；由 z ∈ [lo,hi] 反推两个节点的可行区间。
      const uLow = (point.lo - b * ub[r + 1]) / a;
      const uHigh = (point.hi - b * lb[r + 1]) / a;
      tighten(r, uLow, uHigh);
      const vLow = (point.lo - a * ub[r]) / b;
      const vHigh = (point.hi - a * lb[r]) / b;
      tighten(r + 1, vLow, vHigh);
    }
    const after = lb.map((v, i) => v + ub[i]).join(",");
    if (after === before) {
      break;
    }
  }

  for (let r = 0; r <= H; r++) {
    if (lb[r] > ub[r] + 1e-9) {
      contradiction(`参考行边界 ${r} 的位移区间 [${lb[r].toFixed(3)}, ${ub[r].toFixed(3)}] 为空`);
    }
  }
  for (const point of points) {
    if (!point.observed) {
      continue;
    }
    const zLow = interpolateF(lb, point.y);
    const zHigh = interpolateF(ub, point.y);
    // 传播后的包络必须仍与观测区间相交（耦合约束的必要检查）。
    if (zHigh < point.lo - EPS || zLow > point.hi + EPS) {
      contradiction(`定位点 ${point.id} 的观测区间 [${point.lo}, ${point.hi}] 与其他定位约束不相容`);
    }
  }
  void page;
  return { H, maxShift: M, lb, ub, points, encoder: loc.encoder };
}

/** 反演 F：扫描行坐标 q 对应的参考纵向坐标（端部按边段线性外推）。 */
export function inverseY(F: readonly number[], q: number): number {
  const H = F.length - 1;
  if (q <= F[0]) {
    const slope = F[1] - F[0];
    return slope > 1e-12 ? (q - F[0]) / slope : 0;
  }
  if (q >= F[H]) {
    const slope = F[H] - F[H - 1];
    return H + (slope > 1e-12 ? (q - F[H]) / slope : 0);
  }
  let lo = 0;
  let hi = H;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (F[mid] <= q) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const span = F[hi] - F[lo];
  const t = span > 1e-12 ? (q - F[lo]) / span : 0;
  return lo + t;
}

/** 编码器位移范围对单个映射的精确核验（按 PL 逆映射计算相邻扫描行的参考跨度）。 */
export function encoderSatisfied(F: readonly number[], encoder: readonly EncoderStep[]): boolean {
  for (const step of encoder) {
    const span = inverseY(F, step.row + 1) - inverseY(F, step.row);
    if (!Number.isFinite(span) || span < step.min - EPS || span > step.max + EPS) {
      return false;
    }
  }
  return true;
}

export function satisfiesSpace(F: readonly number[], space: MappingSpace): boolean {
  if (F.length !== space.H + 1 || F.some(value => !Number.isFinite(value))) {
    return false;
  }
  for (let r = 0; r <= space.H; r++) {
    if (F[r] < space.lb[r] - 1e-6 || F[r] > space.ub[r] + 1e-6) {
      return false;
    }
  }
  for (let r = 0; r < space.H; r++) {
    // 保持行次序要求相邻参考行边界严格分离；塌缩成同一条扫描行的角点不是合法映射。
    if (F[r + 1] <= F[r] + 1e-12) {
      return false;
    }
  }
  for (const point of space.points) {
    if (!point.observed) {
      continue;
    }
    const z = interpolateF(F, point.y);
    if (z < point.lo - 1e-6 || z > point.hi + 1e-6) {
      return false;
    }
  }
  return encoderSatisfied(F, space.encoder);
}

/** 迭代投影：把种子向量修复为满足全部线性约束与次序的映射。 */
function projectVector(seed: number[], space: MappingSpace): number[] | null {
  const F = seed.slice();
  const { H, lb, ub, points } = space;
  for (let iter = 0; iter < 96; iter++) {
    let moved = false;
    for (let r = 0; r <= H; r++) {
      const clamped = Math.max(lb[r], Math.min(ub[r], F[r]));
      if (clamped !== F[r]) {
        F[r] = clamped;
        moved = true;
      }
    }
    for (let r = 0; r < H; r++) {
      if (F[r + 1] < F[r]) {
        F[r + 1] = F[r];
        moved = true;
      }
    }
    for (const point of points) {
      if (!point.observed || point.integer) {
        if (point.integer) {
          const r = point.r;
          if (F[r] < point.lo) {
            F[r] = Math.min(point.hi, Math.max(lb[r], point.lo));
            moved = true;
          } else if (F[r] > point.hi) {
            F[r] = Math.max(point.lo, Math.min(ub[r], point.hi));
            moved = true;
          }
        }
        continue;
      }
      const a = 1 - point.t;
      const b = point.t;
      const { r } = point;
      let z = a * F[r] + b * F[r + 1];
      if (z < point.lo) {
        let delta = point.lo - z;
        let raise = delta / a;
        const room = ub[r] - F[r];
        if (raise <= room) {
          F[r] += raise;
        } else {
          F[r] = ub[r];
          delta -= a * room;
          raise = delta / b;
          F[r + 1] = Math.min(ub[r + 1], F[r + 1] + raise);
        }
        moved = true;
      } else if (z > point.hi) {
        let delta = z - point.hi;
        let lower = delta / a;
        const room = F[r] - lb[r];
        if (lower <= room) {
          F[r] -= lower;
        } else {
          F[r] = lb[r];
          delta -= a * room;
          lower = delta / b;
          F[r + 1] = Math.max(lb[r + 1], F[r + 1] - lower);
        }
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }
  return satisfiesSpace(F, space) ? F : null;
}

function dedupKey(F: readonly number[]): string {
  return F.map(value => value.toFixed(6)).join(",");
}

interface Node {
  y: number;
  value: number;
}

/** 把锚点节点折线插值到每个整数参考行边界（端部按边段斜率外推）。 */
export function knotsFromNodes(nodes: readonly Node[], H: number): number[] {
  const sorted = [...nodes].sort((a, b) => a.y - b.y);
  const result: number[] = [];
  for (let r = 0; r <= H; r++) {
    if (r <= sorted[0].y) {
      const a = sorted[0];
      const b = sorted[1] ?? a;
      const slope = b.y === a.y ? 0 : (b.value - a.value) / (b.y - a.y);
      result.push(a.value + (r - a.y) * slope);
    } else if (r >= sorted[sorted.length - 1].y) {
      const b = sorted[sorted.length - 1];
      const a = sorted[sorted.length - 2] ?? b;
      const slope = b.y === a.y ? 0 : (b.value - a.value) / (b.y - a.y);
      result.push(b.value + (r - b.y) * slope);
    } else {
      for (let i = 0; i < sorted.length - 1; i++) {
        const left = sorted[i];
        const right = sorted[i + 1];
        if (r >= left.y && r <= right.y) {
          const span = right.y - left.y;
          result.push(span <= 0 ? left.value : left.value + ((r - left.y) / span) * (right.value - left.value));
          break;
        }
      }
    }
  }
  return result;
}

/**
 * 生成确定性的整页映射集合。每个候选都是同时满足全部定位约束的整页映射，
 * 因而同一题的核心/背景/竞争选项共用同一映射，分差相关性不被拆散。
 *
 * 优先级：锚点区间中值剖面（代表映射）→ 锚点区间端点组合（每个合法角点
 * 都是一种可能映射）→ 传播包络的下/上/中与 α 网格 → 原始整数平移恒等映射。
 */
export function generateCandidates(layout: Layout, page: Page, space: MappingSpace): Candidate[] {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (kind: CandidateKind, F: number[] | null): void => {
    if (!F || !satisfiesSpace(F, space)) {
      return;
    }
    const key = dedupKey(F);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push({ kind, F });
  };

  const observed = space.points.filter(point => point.observed !== null);
  const H = layout.height;

  // 1) 锚点折线族：每个有观测的定位点取区间中值或端点，组合成连续 PL 映射。
  const midNodes: Node[] = observed.map(point => ({ y: point.y, value: (point.lo + point.hi) / 2 }));
  if (midNodes.length) {
    add("mid", knotsFromNodes(midNodes, H));
  }

  if (observed.length > 0 && observed.length <= 6) {
    const combinations = 2 ** observed.length;
    for (let mask = 0; mask < combinations; mask++) {
      const nodes: Node[] = observed.map((point, index) => {
        const useHigh = (mask >> index) & 1;
        return { y: point.y, value: useHigh ? point.hi : point.lo };
      });
      add("anchor", knotsFromNodes(nodes, H));
    }
  } else if (observed.length > 6) {
    // 锚点过多时用确定性的单点翻转与全极端组合覆盖角点。
    add("anchor", knotsFromNodes(observed.map(point => ({ y: point.y, value: point.lo })), H));
    add("anchor", knotsFromNodes(observed.map(point => ({ y: point.y, value: point.hi })), H));
    for (const point of observed) {
      add("anchor", knotsFromNodes(observed.map(other => ({
        y: other.y,
        value: other.id === point.id ? point.hi : (other.lo + other.hi) / 2,
      })), H));
      add("anchor", knotsFromNodes(observed.map(other => ({
        y: other.y,
        value: other.id === point.id ? point.lo : (other.lo + other.hi) / 2,
      })), H));
    }
  }

  // 2) 传播包络剖面与 α 网格，覆盖锚点之间未被观测钉住的行带。
  const boundMid = space.lb.map((low, r) => (low + space.ub[r]) / 2);
  if (!midNodes.length) {
    add("mid", projectVector(boundMid, space) ?? boundMid);
  }
  add("lower", projectVector(space.lb.slice(), space) ?? space.lb.slice());
  add("upper", projectVector(space.ub.slice(), space) ?? space.ub.slice());
  const lowerF = candidates.find(candidate => candidate.kind === "lower")?.F ?? space.lb;
  const upperF = candidates.find(candidate => candidate.kind === "upper")?.F ?? space.ub;
  for (let k = 1; k < 16; k++) {
    const alpha = k / 16;
    const combo = lowerF.map((low, r) => (1 - alpha) * low + alpha * upperF[r]);
    add("grid", projectVector(combo, space) ?? combo);
  }

  // 3) 原有整数平移假设：定位资料允许它时它本身也是合法映射。
  const identity = Array.from({ length: H + 1 }, (_, r) => r + page.dy);
  add("identity", identity);

  if (candidates.length === 0) {
    contradiction("编码器位移范围或观测区间无法由任何连续行序保持的映射同时满足");
  }
  return candidates;
}

/* ------------------------------------------------------------------ */
/* 按参考像素单元面积的加权取证                                          */
/* ------------------------------------------------------------------ */

interface FractionalPool {
  count: number;
  sum: number;
}

interface RowWeight {
  s: number;
  weight: number;
}

/** 参考行带 y（F[y]→F[y+1]）与整数扫描行的实际覆盖权重。 */
export function rowWeights(F: readonly number[], y: number): RowWeight[] {
  const u = F[y];
  const v = F[y + 1];
  const height = v - u;
  if (!(height > 1e-12)) {
    return [];
  }
  const weights: RowWeight[] = [];
  const first = Math.floor(u);
  const last = Math.ceil(v);
  for (let s = first; s < last; s++) {
    const overlap = Math.min(v, s + 1) - Math.max(u, s);
    if (overlap > 0) {
      weights.push({ s, weight: overlap / height });
    }
  }
  return weights;
}

/** 累积一个参考矩形；返回实际访问的扫描像素对数（工作单位）。 */
export function accumulateWarpRect(
  page: Page,
  rect: { x0: number; y0: number; x1: number; y1: number },
  F: readonly number[],
  dx: number,
  pool: FractionalPool,
): number {
  let visits = 0;
  for (let y = rect.y0; y < rect.y1; y++) {
    const weights = rowWeights(F, y);
    for (let x = rect.x0; x < rect.x1; x++) {
      const cx = x + dx;
      if (cx < 0 || cx >= page.width) {
        continue;
      }
      for (const { s, weight } of weights) {
        if (s < 0 || s >= page.height) {
          continue;
        }
        visits++;
        const logit = page.logits[s * page.width + cx];
        if (logit === null) {
          continue;
        }
        pool.count += weight;
        pool.sum += weight * probabilityUnits(logit);
      }
    }
  }
  return visits;
}

function warpEvidence(choiceId: string, window: ReferenceWindow, core: FractionalPool, ring: FractionalPool): ChoiceEvidence {
  const coreMean = core.count > 0 ? core.sum / core.count / PROBABILITY_SCALE : null;
  const ringMean = ring.count > 0 ? ring.sum / ring.count / PROBABILITY_SCALE : null;
  return {
    id: choiceId,
    coreValid: core.count,
    coreSize: window.coreSize,
    ringValid: ring.count,
    ringSize: window.ringSize,
    coreMean,
    ringMean,
    score: coreMean === null || ringMean === null
      ? null
      : roundScore(Math.max(0, coreMean - ringMean)),
  };
}

export interface MappingEvaluation {
  kind: CandidateKind;
  F: number[];
  visits: number;
  questions: QuestionResult[];
}

/** 单个整页映射下的全部题目判读（所有窗口共用同一 F，保留分差相关性）。 */
export function evaluateWarpMapping(
  layout: Layout,
  page: Page,
  refWindows: readonly ReferenceWindow[][],
  candidate: Candidate,
): MappingEvaluation {
  const F = candidate.F;
  let visits = 0;
  const questions = layout.questions.map((question, questionIndex) => {
    const choices = question.choices.map((choice, choiceIndex) => {
      const window = refWindows[questionIndex][choiceIndex];
      const core: FractionalPool = { count: 0, sum: 0 };
      const ring: FractionalPool = { count: 0, sum: 0 };
      visits += accumulateWarpRect(page, window.core, F, page.dx, core);
      for (const part of window.ring) {
        visits += accumulateWarpRect(page, part, F, page.dx, ring);
      }
      return warpEvidence(choice.id, window, core, ring);
    });
    return decide(question, layout.rule, choices);
  });
  return { kind: candidate.kind, F: F.slice(), visits, questions };
}

export function warpCost(layout: Layout, page: Page, refWindows: readonly ReferenceWindow[][], F: readonly number[]): number {
  let visits = 0;
  for (const windows of refWindows) {
    for (const window of windows) {
      visits += accumulateWarpRect(page, window.core, F, page.dx, { count: 0, sum: 0 });
      for (const part of window.ring) {
        visits += accumulateWarpRect(page, part, F, page.dx, { count: 0, sum: 0 });
      }
    }
  }
  void layout;
  return visits;
}

/* ------------------------------------------------------------------ */
/* 稳健判读聚合与报告                                                  */
/* ------------------------------------------------------------------ */

export type VerdictStatus = "confirmed" | "stable_review" | "ambiguous" | "budget_limited";

export interface Interpretation {
  kind: QuestionResult["kind"];
  marks: string[];
  reasons: ReviewReason[];
  mappings: number;
  example: CandidateKind;
}

export interface ChoiceEnvelope {
  id: string;
  scoreMin: number | null;
  scoreMax: number | null;
  scoreMid: number | null;
}

export interface QuestionVerdict {
  questionId: string;
  status: VerdictStatus;
  signature: string;
  interpretations: Interpretation[];
  choices: ChoiceEnvelope[];
  mappingCount: number;
  complete: boolean;
  reasons: ReviewReason[];
  coverageBlocked: boolean;
}

export interface PointReport {
  id: string;
  refY: number;
  observed: [number, number] | null;
  feasible: [number, number] | null;
  ensemble: [number, number] | null;
}

export interface LocSuggestion {
  pointId: string;
  refY: number;
  observed: [number, number] | null;
  feasible: [number, number];
  action: "measure" | "tighten";
  affectedQuestions: string[];
}

export interface LocalizationBudgetReport {
  visitsLimit: number;
  usedVisits: number;
  mappingsLimit: number;
  generatedMappings: number;
  evaluatedMappings: number;
  truncated: boolean;
  truncationReason: "visits" | "mappings" | null;
}

export interface LocalizationReport {
  path: "localization";
  constraintDigest: string;
  layout: { id: string; revision: number };
  heatmap: { width: number; height: number; dx: number; dy: number; digest: string };
  points: PointReport[];
  encoderRows: number;
  lb: number[];
  ub: number[];
  budget: LocalizationBudgetReport;
  complete: boolean;
  questions: QuestionVerdict[];
  coverageQuestions: string[];
  localizationQuestions: string[];
  suggestions: LocSuggestion[];
}

export interface WarpPlan {
  loc: Localization;
  space: MappingSpace;
  candidates: Candidate[];
  generated: number;
  truncated: boolean;
  truncationReason: "visits" | "mappings" | null;
  visits: number;
  budget: LocBudget;
}

export function heatmapDigest(page: Page): string {
  return digest({ width: page.width, height: page.height, dx: page.dx, dy: page.dy, logits: page.logits });
}

/** 预算接纳：按优先级保留能在工作量内完成的映射前缀。 */
export function planWarp(layout: Layout, page: Page, loc: Localization, budget: LocBudget): WarpPlan {
  const space = buildSpace(layout, page, loc);
  const refWindows = referenceGeometry(layout);
  const raw = generateCandidates(layout, page, space);
  const priced = raw.map(candidate => ({ candidate, cost: warpCost(layout, page, refWindows, candidate.F) }));
  const kept: Candidate[] = [];
  let visits = 0;
  let truncated = false;
  let truncationReason: "visits" | "mappings" | null = null;
  for (const entry of priced) {
    if (kept.length >= budget.mappings) {
      truncated = true;
      truncationReason = "mappings";
      break;
    }
    if (visits + entry.cost > budget.visits) {
      if (kept.length === 0) {
        throw new ContractError(
          "operator_budget",
          `页面 ${page.id} 的定位归约在约定预算内连一个映射都无法完成`,
          422,
        );
      }
      truncated = true;
      truncationReason = "visits";
      break;
    }
    kept.push(entry.candidate);
    visits += entry.cost;
  }
  return {
    loc,
    space,
    candidates: kept,
    generated: priced.length,
    truncated,
    truncationReason,
    visits,
    budget: { ...budget },
  };
}

function signatureOf(question: QuestionResult): string {
  return `${question.kind}:${[...question.marks].sort().join("|")}`;
}

function questionRowSpan(questionIndex: number, refWindows: readonly ReferenceWindow[][]): [number, number] {
  let y0 = Number.POSITIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const window of refWindows[questionIndex]) {
    y0 = Math.min(y0, window.outer.y0);
    y1 = Math.max(y1, window.outer.y1);
  }
  return [y0, y1];
}

/** 执行整页映射集合并聚合出每题的稳健判读与报告。 */
export function runWarpPage(layout: Layout, page: Page, plan: WarpPlan): PageResult {
  const refWindows = referenceGeometry(layout);
  const evaluations = plan.candidates.map(candidate => evaluateWarpMapping(layout, page, refWindows, candidate));
  const midEvaluation = evaluations.find(item => item.kind === "mid") ?? evaluations[0];
  const complete = !plan.truncated;

  const verdicts: QuestionVerdict[] = layout.questions.map((question, questionIndex) => {
    const perMapping = evaluations.map(evaluation => evaluation.questions[questionIndex]);
    const signatureGroups = new Map<string, { question: QuestionResult; count: number; kinds: Set<ReviewReason>; example: CandidateKind }>();
    for (const evaluation of evaluations) {
      const current = evaluation.questions[questionIndex];
      const signature = signatureOf(current);
      let group = signatureGroups.get(signature);
      if (!group) {
        group = { question: current, count: 0, kinds: new Set<ReviewReason>(), example: evaluation.kind };
        signatureGroups.set(signature, group);
      }
      group.count++;
      for (const reason of current.reasons) {
        group.kinds.add(reason);
      }
    }
    const interpretations: Interpretation[] = [...signatureGroups.values()].map(group => ({
      kind: group.question.kind,
      marks: [...group.question.marks].sort(),
      reasons: orderedReasons(group.kinds),
      mappings: group.count,
      example: group.example,
    })).sort((a, b) => b.mappings - a.mappings || a.kind.localeCompare(b.kind) || a.marks.join("|").localeCompare(b.marks.join("|")));

    const choices: ChoiceEnvelope[] = question.choices.map((choice, choiceIndex) => {
      const scores = evaluations
        .map(evaluation => evaluation.questions[questionIndex].choices[choiceIndex].score)
        .filter((score): score is number => score !== null);
      const midScore = midEvaluation.questions[questionIndex].choices[choiceIndex].score;
      return {
        id: choice.id,
        scoreMin: scores.length ? Math.min(...scores) : null,
        scoreMax: scores.length ? Math.max(...scores) : null,
        scoreMid: midScore,
      };
    });

    const unionReasons = new Set<ReviewReason>();
    let coverageBlocked = false;
    for (const current of perMapping) {
      for (const reason of current.reasons) {
        unionReasons.add(reason);
        if (reason === "coverage") {
          coverageBlocked = true;
        }
      }
    }

    const representativeSignature = signatureOf(midEvaluation.questions[questionIndex]);
    let status: VerdictStatus;
    let reasons: ReviewReason[];
    if (interpretations.length > 1) {
      status = "ambiguous";
      reasons = orderedReasons([...unionReasons, "localization"]);
    } else if (!complete) {
      status = "budget_limited";
      reasons = orderedReasons([...unionReasons, "localization_budget"]);
    } else {
      const only = interpretations[0];
      if (only.kind === "review") {
        status = "stable_review";
        reasons = orderedReasons(unionReasons);
      } else {
        status = "confirmed";
        reasons = [];
      }
    }

    return {
      questionId: question.id,
      status,
      signature: interpretations.length === 1
        ? representativeSignature
        : interpretations.map(item => `${item.kind}:${item.marks.join("|")}`).join(" vs "),
      interpretations,
      choices,
      mappingCount: evaluations.length,
      complete,
      reasons,
      coverageBlocked,
    };
  });

  const deliveredQuestions: QuestionResult[] = layout.questions.map((question, questionIndex) => {
    const verdict = verdicts[questionIndex];
    const representative = midEvaluation.questions[questionIndex];
    if (verdict.status === "confirmed") {
      const result: QuestionResult = { ...representative, choices: representative.choices.map(choice => ({ ...choice })) };
      result.localization = verdict;
      return result;
    }
    if (verdict.status === "stable_review") {
      const result: QuestionResult = { ...representative, reasons: verdict.reasons, choices: representative.choices.map(choice => ({ ...choice })) };
      result.localization = verdict;
      return result;
    }
    return {
      id: question.id,
      kind: "review",
      reasons: verdict.reasons,
      marks: [],
      choices: representative.choices.map(choice => ({ ...choice })),
      localization: verdict,
    };
  });

  // 诊断：把未证实题目与值得补量的定位区间对应起来。
  const localizationQuestions = verdicts.filter(v => v.status === "ambiguous" || v.status === "budget_limited").map(v => v.questionId);
  const coverageQuestions = verdicts.filter(v => v.coverageBlocked).map(v => v.questionId);
  const suggestions = buildSuggestions(layout, page, plan, evaluations, verdicts, refWindows);

  const pointReports: PointReport[] = plan.space.points.map(point => {
    const values = evaluations.map(evaluation => interpolateF(evaluation.F, point.y));
    return {
      id: point.id,
      refY: point.y,
      observed: point.observed ? [point.lo, point.hi] : null,
      feasible: null,
      ensemble: values.length ? [Math.min(...values), Math.max(...values)] : null,
    };
  });
  // 节点传播包络对整数定位点是精确区间；分数点用传播边界做线性包络。
  for (const report of pointReports) {
    const point = plan.space.points.find(item => item.id === report.id)!;
    if (point.integer) {
      report.feasible = [plan.space.lb[point.r], plan.space.ub[point.r]];
    } else {
      const low = interpolateF(plan.space.lb, point.y);
      const high = interpolateF(plan.space.ub, point.y);
      report.feasible = [Math.min(low, high), Math.max(low, high)];
    }
  }

  const usedVisits = evaluations.reduce((sum, evaluation) => sum + evaluation.visits, 0);
  const report: LocalizationReport = {
    path: "localization",
    constraintDigest: digest({ layout: layoutKeyOf(layout), localization: plan.loc }),
    layout: { id: layout.id, revision: layout.revision },
    heatmap: {
      width: page.width,
      height: page.height,
      dx: page.dx,
      dy: page.dy,
      digest: heatmapDigest(page),
    },
    points: pointReports,
    encoderRows: plan.loc.encoder.length,
    lb: plan.space.lb,
    ub: plan.space.ub,
    budget: {
      visitsLimit: plan.budget.visits,
      usedVisits,
      mappingsLimit: plan.budget.mappings,
      generatedMappings: plan.generated,
      evaluatedMappings: evaluations.length,
      truncated: plan.truncated,
      truncationReason: plan.truncationReason,
    },
    complete,
    questions: verdicts,
    coverageQuestions,
    localizationQuestions,
    suggestions,
  };

  return {
    id: page.id,
    kernel: "warp",
    scratchBytes: 0,
    reservedVisits: plan.visits,
    pixelVisits: usedVisits,
    questions: deliveredQuestions,
    localization: report,
  };
}

function layoutKeyOf(layout: Layout): string {
  return `${layout.id}:${layout.revision}`;
}

function buildSuggestions(
  layout: Layout,
  page: Page,
  plan: WarpPlan,
  evaluations: MappingEvaluation[],
  verdicts: QuestionVerdict[],
  refWindows: readonly ReferenceWindow[][],
): LocSuggestion[] {
  void page;
  const unresolved = verdicts.filter(v => v.status === "ambiguous" || v.status === "budget_limited");
  if (!unresolved.length) {
    return [];
  }
  const spans = new Map<string, [number, number]>();
  unresolved.forEach(verdict => {
    const questionIndex = layout.questions.findIndex(question => question.id === verdict.questionId);
    spans.set(verdict.questionId, questionRowSpan(questionIndex, refWindows));
  });
  interface MutableSuggestion extends LocSuggestion {
    questions: Set<string>;
  }
  const byPoint = new Map<string, MutableSuggestion>();
  for (const point of plan.space.points) {
    const affected = [...spans.entries()]
      .filter(([, [y0, y1]]) => point.y >= y0 - 1 && point.y <= y1 + 1)
      .map(([questionId]) => questionId);
    if (!affected.length) {
      continue;
    }
    const values = evaluations.map(evaluation => interpolateF(evaluation.F, point.y));
    const feasible: [number, number] = values.length
      ? [Math.min(...values), Math.max(...values)]
      : [point.lo || 0, point.hi || 0];
    const existing = byPoint.get(point.id);
    if (existing) {
      affected.forEach(questionId => existing.questions.add(questionId));
    } else {
      byPoint.set(point.id, {
        pointId: point.id,
        refY: point.y,
        observed: point.observed ? [point.lo, point.hi] : null,
        feasible,
        action: point.observed ? "tighten" : "measure",
        affectedQuestions: affected,
        questions: new Set(affected),
      });
    }
  }
  return [...byPoint.values()]
    .map(({ questions, ...suggestion }) => ({ ...suggestion, affectedQuestions: [...questions].sort() }))
    .sort((a, b) => b.affectedQuestions.length - a.affectedQuestions.length
      || a.refY - b.refY || a.pointId.localeCompare(b.pointId));
}

/** 无状态入口：在给定预算下完成定位分析。 */
export function analyzeLocalization(layout: Layout, page: Page, loc: Localization, budget: LocBudget): PageResult {
  return runWarpPage(layout, page, planWarp(layout, page, loc, budget));
}
