import { ContractError, digest, id, list, object } from "../contract.js";
import type { Budget } from "../operator/execute.js";
import {
  analyzeLocalization,
  evaluateWarpMapping,
  MAX_LOC_MAPPINGS,
  planWarp,
  readLocBudget,
} from "../operator/localization.js";
import type { Localization } from "../operator/localization.js";
import { referenceGeometry } from "../operator/geometry.js";
import { compareAreaForensics, forensicMappingQuestions } from "../operator/warpForensics.js";
import type { AreaParity } from "../operator/warpForensics.js";
import type { Layout, LayoutRef } from "../operator/layout.js";
import type { Label, Suite } from "./suite.js";
import { OPERATOR_VERSION } from "./verify.js";

export const LOC_QUALIFICATION_VERSION = "localization-applicability-v1";

export interface LocDisagreement {
  page: string;
  question: string;
  mode: "full" | "masked";
  expected: string;
  actual: string;
  status: string;
}

export interface LocModeStats {
  mode: "full" | "masked";
  samples: number;
  questions: number;
  confirmed: number;
  withheld: number;
  labelMismatches: number;
  unsafeConfirmations: number;
  examples: LocDisagreement[];
}

export interface LocSampleReport {
  page: string;
  group: string;
  observedPoints: number;
  maskedPoints: string[];
  full: LocModeStats;
  masked: LocModeStats | null;
  areaParity: AreaParity | null;
  searchComplete: boolean;
}

export interface LocalizationQualification {
  suite: { id: string; fingerprint: string };
  layout: LayoutRef;
  operatorVersion: string;
  ruleVersion: string;
  budget: { scratchBytes: number; visits: number };
  maskPoints: string[] | null;
  samples: LocSampleReport[];
  full: LocModeStats;
  masked: LocModeStats | null;
  areaParity: AreaParity | null;
  passed: boolean;
  blockers: string[];
  certificate: string;
}

export interface LocQualRequest {
  suite: string;
  maskPoints: string[] | null;
  budget: ReturnType<typeof readLocBudget> | null;
}

export function readLocQualRequest(value: unknown): LocQualRequest {
  const row = object(value, "localization-qualification", ["suite", "maskPoints", "budget"]);
  const suite = id(row.suite, "suite");
  let maskPoints: string[] | null = null;
  if (row.maskPoints !== undefined) {
    maskPoints = list(row.maskPoints, "maskPoints", 1, 32).map((item, index) => id(item, `maskPoints[${index}]`));
    const uniqueSet = new Set(maskPoints);
    if (uniqueSet.size !== maskPoints.length) {
      throw new ContractError("invalid_input", "maskPoints 不得重复");
    }
  }
  const budget = row.budget === undefined ? null : readLocBudget(row.budget, { scratchBytes: 0, visits: 16_000_000 } satisfies Budget);
  return { suite, maskPoints, budget };
}

function labelSignature(label: Label): string {
  return [label.kind, ...[...label.marks].sort()].join(":");
}

function emptyStats(mode: "full" | "masked"): LocModeStats {
  return {
    mode,
    samples: 0,
    questions: 0,
    confirmed: 0,
    withheld: 0,
    labelMismatches: 0,
    unsafeConfirmations: 0,
    examples: [],
  };
}

function maskedLocalization(loc: Localization, mask: readonly string[]): Localization {
  const maskSet = new Set(mask);
  return {
    encoder: loc.encoder.map(step => ({ ...step })),
    points: loc.points.map(point => maskSet.has(point.id) ? { ...point, observed: null } : { ...point }),
  };
}

/**
 * 定位适用条件校验：同一物理热图先按完整定位判读并与独立面积取证对照，
 * 再按请求遮掉部分观测。遮掉后的安全结论只来自共同映射集合的稳健性，
 * 绝不因为真值已知而把无证据推断计为安全确认。
 */
export function qualifyLocalization(
  suite: Suite,
  fingerprint: string,
  layout: Layout,
  request: LocQualRequest,
  serviceBudget: Readonly<Budget>,
): LocalizationQualification {
  const visits = Math.min(request.budget?.visits ?? serviceBudget.visits, serviceBudget.visits);
  const mappings = request.budget?.mappings ?? MAX_LOC_MAPPINGS;
  const runBudget = { visits, mappings: Math.min(mappings, MAX_LOC_MAPPINGS) };
  const blockers: string[] = [];
  const sampleReports: LocSampleReport[] = [];
  const fullTotals = emptyStats("full");
  const maskedTotals = request.maskPoints ? emptyStats("masked") : null;
  let worstParity: AreaParity | null = null;

  const accumulate = (
    stats: LocModeStats,
    sample: Suite["samples"][number],
    loc: Localization,
    mode: "full" | "masked",
    parity: AreaParity | null,
  ): { complete: boolean } => {
    stats.samples++;
    const result = analyzeLocalization(layout, sample.page, loc, runBudget);
    const labels = new Map(sample.labels.map(label => [label.question, label]));
    stats.questions += result.questions.length;
    let complete = true;
    for (const question of result.questions) {
      const verdict = question.localization;
      if (verdict && !verdict.complete) {
        complete = false;
      }
      const label = labels.get(question.id);
      if (!label) {
        blockers.push(`missing_label:${sample.page.id}:${question.id}`);
        continue;
      }
      const wanted = labelSignature(label);
      const actual = `${question.kind}:${[...question.marks].sort().join("|")}`;
      if (question.kind === "review") {
        stats.withheld++;
      } else {
        stats.confirmed++;
      }
      if (actual !== wanted) {
        stats.labelMismatches++;
        if (stats.examples.length < 24) {
          stats.examples.push({ page: sample.page.id, question: question.id, mode, expected: wanted, actual, status: verdict?.status ?? question.kind });
        }
        if (question.kind !== "review") {
          stats.unsafeConfirmations++;
          blockers.push(`${mode}_unsafe:${sample.page.id}:${question.id}:expected:${wanted}:actual:${actual}`);
        }
      }
    }
    if (mode === "full" && parity && !parity.matches) {
      blockers.push(`area_forensics_mismatch:${sample.page.id}`);
    }
    return { complete };
  };

  for (const sample of suite.samples) {
    const loc = sample.page.localization;
    if (!loc) {
      blockers.push(`missing_localization:${sample.page.id}`);
      sampleReports.push({
        page: sample.page.id,
        group: sample.group,
        observedPoints: 0,
        maskedPoints: [],
        full: emptyStats("full"),
        masked: null,
        areaParity: null,
        searchComplete: false,
      });
      continue;
    }

    // 完整定位：主路径中点映射与独立面积取证对照。
    const plan = planWarp(layout, sample.page, loc, runBudget);
    const midCandidate = plan.candidates.find(candidate => candidate.kind === "mid") ?? plan.candidates[0];
    const refWindows = referenceGeometry(layout);
    const engineSingle = evaluateWarpMapping(layout, sample.page, refWindows, midCandidate);
    const forensic = forensicMappingQuestions(layout, sample.page, midCandidate.F);
    const parity = compareAreaForensics(engineSingle.questions, forensic);
    if (!worstParity || worstParity.maxCountDiff < parity.maxCountDiff) {
      worstParity = parity;
    }

    const fullStats = emptyStats("full");
    const fullState = accumulate(fullStats, sample, loc, "full", parity);
    for (const key of ["samples", "questions", "confirmed", "withheld", "labelMismatches", "unsafeConfirmations"] as const) {
      fullTotals[key] += fullStats[key];
    }
    fullTotals.examples.push(...fullStats.examples);

    let maskedStats: LocModeStats | null = null;
    let maskedApplied: string[] = [];
    let maskedComplete = true;
    if (request.maskPoints) {
      const maskSet = new Set(request.maskPoints);
      maskedApplied = loc.points.filter(point => maskSet.has(point.id) && point.observed !== null).map(point => point.id);
      const maskedLoc = maskedLocalization(loc, request.maskPoints);
      maskedStats = emptyStats("masked");
      const maskedState = accumulate(maskedStats, sample, maskedLoc, "masked", null);
      maskedComplete = maskedState.complete;
      if (maskedTotals && maskedStats) {
        for (const key of ["samples", "questions", "confirmed", "withheld", "labelMismatches", "unsafeConfirmations"] as const) {
          maskedTotals[key] += maskedStats[key];
        }
        maskedTotals.examples.push(...maskedStats.examples);
      }
    }

    sampleReports.push({
      page: sample.page.id,
      group: sample.group,
      observedPoints: loc.points.filter(point => point.observed !== null).length,
      maskedPoints: maskedApplied,
      full: fullStats,
      masked: maskedStats,
      areaParity: parity,
      searchComplete: fullState.complete && maskedComplete,
    });
  }

  if (!suite.samples.length) {
    blockers.push("empty_suite");
  }
  const passed = blockers.length === 0;
  const verified: LocalizationQualification = {
    suite: { id: suite.id, fingerprint },
    layout: { id: layout.id, revision: layout.revision },
    operatorVersion: OPERATOR_VERSION,
    ruleVersion: LOC_QUALIFICATION_VERSION,
    budget: { scratchBytes: serviceBudget.scratchBytes, visits: serviceBudget.visits },
    maskPoints: request.maskPoints ?? null,
    samples: sampleReports,
    full: fullTotals,
    masked: maskedTotals,
    areaParity: worstParity,
    passed,
    blockers,
    certificate: "",
  };
  return { ...verified, certificate: digest(verified) };
}

/** 供工作台复算/查询使用的轻量重放入口（与正式提交同一函数）。 */
export function rerunLocQualification(
  suite: Suite,
  fingerprint: string,
  layout: Layout,
  request: LocQualRequest,
  budget: Readonly<Budget>,
): LocalizationQualification {
  return qualifyLocalization(suite, fingerprint, layout, request, budget);
}
