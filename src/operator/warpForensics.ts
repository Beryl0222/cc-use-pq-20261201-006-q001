import { decide } from "./decision.js";
import type { ChoiceEvidence, QuestionResult } from "./decision.js";
import { referenceGeometry } from "./geometry.js";
import type { ReferenceWindow } from "./geometry.js";
import { PROBABILITY_SCALE, probabilityUnits } from "./kernels.js";
import type { Layout, Page, Rect } from "./layout.js";
import { interpolateF } from "./localization.js";

/**
 * 独立面积取证：与 localization.ts 的单元覆盖累加不同，这里按“参考条带 ×
 * 扫描行”的结构直接求区间交叠，并先汇总每个条带的权重再归并，用于校验
 * 形变映射下的计数、整数概率和与阈值判读是否一致。
 */

interface ForensicPool {
  count: number;
  sum: number;
}

function intervalOverlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.min(a1, b1) - Math.max(a0, b0);
}

/** 对一个参考矩形按参考行带逐带积分；每个扫描列独立计权。 */
function forensicRect(page: Page, rect: Rect, F: readonly number[], dx: number, pool: ForensicPool): void {
  for (let y = rect.y0; y < rect.y1; y++) {
    const top = F[y];
    const bottom = F[y + 1];
    const height = bottom - top;
    if (!(height > 1e-12)) {
      continue;
    }
    const firstRow = Math.floor(top);
    const lastRow = Math.ceil(bottom);
    for (let sx = rect.x0 + dx; sx < rect.x1 + dx; sx++) {
      if (sx < 0 || sx >= page.width) {
        continue;
      }
      for (let s = firstRow; s < lastRow; s++) {
        const overlap = intervalOverlap(top, bottom, s, s + 1);
        if (overlap <= 0 || s < 0 || s >= page.height) {
          continue;
        }
        const weight = overlap / height;
        const logit = page.logits[s * page.width + sx];
        if (logit === null) {
          continue;
        }
        // 与主路径相同的概率单位，但累加顺序按条带-列-行重排。
        pool.count += weight;
        pool.sum += weight * probabilityUnits(logit);
      }
    }
  }
}

function forensicEvidence(choiceId: string, window: ReferenceWindow, core: ForensicPool, ring: ForensicPool): ChoiceEvidence {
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
      : Math.round(Math.max(0, coreMean - ringMean) * 1_000_000) / 1_000_000,
  };
}

/** 给定单个映射的独立取证判读（不经过映射集合聚合）。 */
export function forensicMappingQuestions(layout: Layout, page: Page, F: readonly number[]): QuestionResult[] {
  const windows = referenceGeometry(layout);
  return layout.questions.map((question, questionIndex) => {
    const choices = question.choices.map((choice, choiceIndex) => {
      const window = windows[questionIndex][choiceIndex];
      const core: ForensicPool = { count: 0, sum: 0 };
      const ring: ForensicPool = { count: 0, sum: 0 };
      forensicRect(page, window.core, F, page.dx, core);
      for (const part of window.ring) {
        forensicRect(page, part, F, page.dx, ring);
      }
      return forensicEvidence(choice.id, window, core, ring);
    });
    return decide(question, layout.rule, choices);
  });
}

/** 逐题逐选项对照主路径证据，返回最大数值偏差与判读一致性。 */
export interface AreaParity {
  checkedChoices: number;
  maxCountDiff: number;
  maxMeanDiff: number;
  decisionsMatch: boolean;
  matches: boolean;
}

export function compareAreaForensics(
  engineQuestions: readonly QuestionResult[],
  forensicQuestions: readonly QuestionResult[],
): AreaParity {
  let checkedChoices = 0;
  let maxCountDiff = 0;
  let maxMeanDiff = 0;
  let decisionsMatch = engineQuestions.length === forensicQuestions.length;
  for (let q = 0; q < engineQuestions.length; q++) {
    const engine = engineQuestions[q];
    const forensic = forensicQuestions[q];
    if (engine.id !== forensic.id || engine.kind !== forensic.kind
        || JSON.stringify(engine.marks) !== JSON.stringify(forensic.marks)) {
      decisionsMatch = false;
    }
    for (let c = 0; c < engine.choices.length; c++) {
      const e = engine.choices[c];
      const f = forensic.choices[c];
      checkedChoices++;
      maxCountDiff = Math.max(maxCountDiff,
        Math.abs(e.coreValid - f.coreValid), Math.abs(e.ringValid - f.ringValid));
      if (e.coreMean !== null && f.coreMean !== null) {
        maxMeanDiff = Math.max(maxMeanDiff, Math.abs(e.coreMean - f.coreMean));
      }
      if (e.ringMean !== null && f.ringMean !== null) {
        maxMeanDiff = Math.max(maxMeanDiff, Math.abs(e.ringMean - f.ringMean));
      }
    }
  }
  const matches = decisionsMatch
    && maxCountDiff <= 1e-7 * Math.max(1, maxCountDiff) + 1e-9
    && maxMeanDiff <= 1e-10;
  return { checkedChoices, maxCountDiff, maxMeanDiff, decisionsMatch, matches };
}

export { interpolateF };
