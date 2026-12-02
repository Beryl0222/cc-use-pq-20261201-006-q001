import assert from "node:assert/strict";
import test from "node:test";
import { ContractError } from "../../src/contract.js";
import { DEFAULT_BUDGET, planPages, runPage } from "../../src/operator/execute.js";
import { readLayout } from "../../src/operator/layout.js";
import { analyzeLocalization, buildSpace, evaluateWarpMapping, generateCandidates, planWarp, readLocalizationShape, runWarpPage, } from "../../src/operator/localization.js";
import { referenceGeometry } from "../../src/operator/geometry.js";
import { forensicMappingQuestions } from "../../src/operator/warpForensics.js";
function locLayout() {
    return readLayout({
        id: "loc-desk",
        revision: 1,
        width: 24,
        height: 16,
        maxShift: 4,
        rule: { minCoverage: 0.75, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        questions: [
            {
                id: "qHead", maxMarks: 1,
                choices: [
                    { id: "H1", core: { x0: 2, y0: 1, x1: 4, y1: 3 }, border: 1 },
                    { id: "H2", core: { x0: 18, y0: 1, x1: 20, y1: 3 }, border: 1 },
                ],
            },
            {
                id: "qMid", maxMarks: 2,
                choices: [
                    { id: "M1", core: { x0: 2, y0: 6, x1: 4, y1: 8 }, border: 1 },
                    { id: "M2", core: { x0: 18, y0: 6, x1: 20, y1: 8 }, border: 1 },
                ],
            },
            {
                id: "qTail", maxMarks: 1,
                choices: [
                    { id: "T1", core: { x0: 2, y0: 12, x1: 4, y1: 14 }, border: 1 },
                    { id: "T2", core: { x0: 18, y0: 12, x1: 20, y1: 14 }, border: 1 },
                ],
            },
        ],
    });
}
/** 仿射纵向形变 F(y)=y+slope*y，返回节点向量。 */
function affineF(H, slope) {
    return Array.from({ length: H + 1 }, (_, y) => y + slope * y);
}
/** 按真实映射把标记核心泼溅到扫描行（重叠即置高 logit），生成同物理热图。 */
function warpedPage(l, pageId, F, marks, options = {}) {
    const pw = l.width;
    const ph = options.height ?? l.height + 4;
    const background = options.background ?? -6;
    const dx = options.dx ?? 0;
    const logits = new Array(pw * ph).fill(background);
    for (const question of l.questions) {
        for (const choice of question.choices) {
            if (!marks.includes(choice.id)) {
                continue;
            }
            for (let y = choice.core.y0; y < choice.core.y1; y++) {
                const u = F[y];
                const v = F[y + 1];
                for (let x = choice.core.x0; x < choice.core.x1; x++) {
                    const cx = x + dx;
                    if (cx < 0 || cx >= pw) {
                        continue;
                    }
                    for (let s = Math.floor(u); s < Math.ceil(v); s++) {
                        const overlap = Math.min(v, s + 1) - Math.max(u, s);
                        if (overlap > 0 && s >= 0 && s < ph) {
                            logits[s * pw + cx] = 6;
                        }
                    }
                }
            }
        }
    }
    return { id: pageId, width: pw, height: ph, dx, dy: 0, logits };
}
function anchors(F, rows, width = 0.12) {
    return {
        points: rows.map(y => ({
            id: `r${y}`,
            y,
            observed: [Math.round((F[y] - width) * 1e6) / 1e6, Math.round((F[y] + width) * 1e6) / 1e6],
        })),
        encoder: [],
    };
}
test("定位资料形状校验：区间次序、重复点、编码器行与未知字段", () => {
    const l = locLayout();
    assert.throws(() => readLocalizationShape({ points: [{ id: "a", y: 2, observed: [3, 1] }] }, "loc", 20), /下界不得大于/);
    assert.throws(() => readLocalizationShape({ points: [
            { id: "a", y: 2, observed: [1, 2] },
            { id: "a", y: 6, observed: [1, 2] },
        ] }, "loc", 20), /重复标识/);
    assert.throws(() => readLocalizationShape({ points: [{ id: "a", y: 2, observed: [1, 2] }], encoder: [{ row: 19, min: 1, max: 2 }] }, "loc", 20), /encoder\[0\]\.row/);
    assert.throws(() => readLocalizationShape({ points: [{ id: "a", y: 2, observed: [2] }] }, "loc", 20), /长度/);
    assert.throws(() => buildSpace(l, { id: "p", width: 24, height: 20, dx: 0, dy: 0, logits: [] }, {
        points: [{ id: "a", y: 99, observed: [1, 2] }], encoder: [],
    }), /超出版式高度/);
    assert.throws(() => readLocalizationShape({ points: [{ id: "a", y: 2, observed: [1, 2] }], extra: 1 }, "loc", 20), /未知字段/);
});
test("矛盾定位（次序反转/超出位移限制）被拒收为 localization_contradiction", () => {
    const l = locLayout();
    const page = warpedPage(l, "p", affineF(l.height, 0.12), ["H1"]);
    const reversed = {
        points: [
            { id: "top", y: 2, observed: [12, 13] },
            { id: "bottom", y: 14, observed: [0, 1] },
        ],
        encoder: [],
    };
    assert.throws(() => analyzeLocalization(l, page, reversed, { visits: 4_000_000, mappings: 64 }), (error) => {
        assert.ok(error instanceof ContractError);
        assert.equal(error.code, "localization_contradiction");
        assert.equal(error.status, 422);
        return true;
    });
    const beyondShift = {
        points: [{ id: "edge", y: 16, observed: [25, 26] }],
        encoder: [],
    };
    assert.throws(() => analyzeLocalization(l, page, beyondShift, { visits: 4_000_000, mappings: 64 }), /矛盾/);
});
test("零宽度全节点定位退化为整数偏移映射，计数与稀疏路径证据完全一致", () => {
    const l = locLayout();
    // 热图按“恒等纵向 + dy=1”泼溅，与全节点零宽定位 F[r]=r+1 对齐。
    const shiftedIdentity = affineF(l.height, 0).map(value => value + 1);
    const page = warpedPage(l, "identity", shiftedIdentity, ["H1", "M1", "M2", "T1"], { height: 18 });
    page.dy = 1;
    const pinned = {
        points: Array.from({ length: l.height + 1 }, (_, y) => ({ id: `k${y}`, y, observed: [y + 1, y + 1] })),
        encoder: [],
    };
    const localizedPage = { ...page, localization: pinned };
    const warpResult = runPage(l, planPages(l, [localizedPage], "auto", DEFAULT_BUDGET)[0]);
    assert.equal(warpResult.kernel, "warp");
    const plain = runPage(l, planPages(l, [page], "sparse", DEFAULT_BUDGET)[0]);
    for (let q = 0; q < l.questions.length; q++) {
        const warpQuestion = warpResult.questions[q];
        const plainQuestion = plain.questions[q];
        assert.equal(warpQuestion.localization?.status, "confirmed", `q${q} ${warpQuestion.localization?.status} ${warpQuestion.reasons}`);
        assert.deepEqual(warpQuestion.kind, plainQuestion.kind);
        assert.deepEqual(warpQuestion.marks, plainQuestion.marks);
        assert.deepEqual(warpQuestion.reasons, plainQuestion.reasons);
        assert.deepEqual(warpQuestion.choices.map(c => [c.coreValid, c.ringValid, c.coreMean, c.ringMean, c.score]), plainQuestion.choices.map(c => [c.coreValid, c.ringValid, c.coreMean, c.ringMean, c.score]));
    }
});
test("完整密集定位下形变卷面所有题在同一映射集合下确认，且独立面积取证一致", () => {
    const l = locLayout();
    const F = affineF(l.height, 0.12);
    const page = warpedPage(l, "full", F, ["H1", "M1", "M2", "T1"], { height: 20 });
    const loc = anchors(F, Array.from({ length: l.height + 1 }, (_, y) => y), 0.03);
    const result = analyzeLocalization(l, page, loc, { visits: 4_000_000, mappings: 128 });
    assert.equal(result.localization.complete, true);
    const byId = new Map(result.questions.map(q => [q.id, q]));
    assert.deepEqual(byId.get("qHead").marks, ["H1"]);
    assert.equal(byId.get("qHead").localization.status, "confirmed", JSON.stringify(byId.get("qHead").localization?.interpretations));
    assert.deepEqual(byId.get("qMid").marks.sort(), ["M1", "M2"]);
    assert.equal(byId.get("qMid").localization.status, "confirmed");
    assert.deepEqual(byId.get("qTail").marks, ["T1"]);
    assert.equal(byId.get("qTail").localization.status, "confirmed");
    // 交付视图进入批次口径时的计数
    const kinds = result.questions.map(q => q.kind);
    assert.deepEqual(kinds, ["marked", "marked", "marked"]);
    // 独立面积取证对照中点映射
    const plan = planWarp(l, page, loc, { visits: 4_000_000, mappings: 128 });
    const mid = plan.candidates.find(c => c.kind === "mid");
    const refWindows = referenceGeometry(l);
    const engine = evaluateWarpMapping(l, page, refWindows, mid);
    const forensic = forensicMappingQuestions(l, page, mid.F);
    for (let q = 0; q < l.questions.length; q++) {
        assert.deepEqual(engine.questions[q].kind, forensic[q].kind);
        assert.deepEqual(engine.questions[q].marks, forensic[q].marks);
        for (let c = 0; c < l.questions[q].choices.length; c++) {
            const e = engine.questions[q].choices[c];
            const f = forensic[q].choices[c];
            assert.ok(Math.abs(e.coreValid - f.coreValid) < 1e-6, `coreValid ${e.id}`);
            assert.ok(Math.abs(e.ringValid - f.ringValid) < 1e-6, `ringValid ${e.id}`);
            assert.ok(e.coreMean === null || f.coreMean === null || Math.abs(e.coreMean - f.coreMean) < 1e-12);
        }
    }
});
test("约束不足时页首题先确认，卷尾题出现两种判读并被标为 ambiguous", () => {
    const l = locLayout();
    const F = affineF(l.height, 0.12);
    // 热图：页首 H1 按真实形变泼溅；卷尾 T1 的笔迹落在固定扫描行 13-14。
    const page = warpedPage(l, "under", F, ["H1"], { height: 20 });
    // 卷尾额外在扫描行 13-14 放 T1 笔迹（固定位置，不随定位解释变化）。
    for (let y = 13; y < 15; y++) {
        for (let x = 2; x < 4; x++) {
            page.logits[y * page.width + x] = 6;
        }
    }
    // 页首参考行 0..4 全部有紧区间观测（页首答案可直接交付）；卷尾只有一个宽区间锚点。
    const loc = {
        points: [
            ...[0, 1, 2, 3, 4].map(y => ({
                id: `head${y}`,
                y,
                observed: [F[y] - 0.05, F[y] + 0.05],
            })),
            { id: "tail16", y: 16, observed: [13.5, 19.5] },
        ],
        encoder: [],
    };
    const result = analyzeLocalization(l, page, loc, { visits: 4_000_000, mappings: 128 });
    const head = result.questions.find(q => q.id === "qHead");
    const tail = result.questions.find(q => q.id === "qTail");
    assert.equal(head.kind, "marked");
    assert.deepEqual(head.marks, ["H1"]);
    assert.equal(head.localization.status, "confirmed");
    assert.equal(tail.kind, "review");
    assert.ok(tail.reasons.includes("localization"));
    assert.equal(tail.localization.status, "ambiguous");
    const signatures = tail.localization.interpretations.map(i => `${i.kind}:${i.marks.join("|")}`);
    assert.ok(signatures.some(s => s === "marked:T1"), `应存在 T1 判读: ${signatures.join(",")}`);
    assert.ok(signatures.some(s => s !== "marked:T1"), `应存在其他判读: ${signatures.join(",")}`);
    assert.ok(result.localization.localizationQuestions.includes("qTail"));
    assert.ok(result.localization.suggestions.some(s => s.pointId === "tail16" && s.affectedQuestions.includes("qTail")));
});
test("预算不足时只给保守 budget_limited，加预算后可完成核查", () => {
    const l = locLayout();
    const F = affineF(l.height, 0.12);
    const page = warpedPage(l, "budget", F, ["H1", "T1"], { height: 20 });
    const loc = anchors(F, [0, 4, 8, 12, 16], 0.2);
    const tight = analyzeLocalization(l, page, loc, { visits: 4_000_000, mappings: 1 });
    const q = tight.questions[2];
    assert.equal(tight.localization.complete, false);
    assert.equal(tight.localization.budget.truncated, true);
    assert.equal(q.localization.status, "budget_limited");
    assert.ok(q.reasons.includes("localization_budget"));
    assert.equal(q.kind, "review");
    const full = analyzeLocalization(l, page, loc, { visits: 4_000_000, mappings: 128 });
    assert.equal(full.localization.complete, true);
    const tail = full.questions[2];
    assert.notEqual(tail.localization.status, "budget_limited");
});
test("共用扫描行段的两个选项在同一映射下保持恒定分差，联合判读不被拆散", () => {
    const l = locLayout();
    const F = affineF(l.height, 0.1);
    const page = warpedPage(l, "shared", F, ["H1"], { height: 20 });
    const loc = anchors(F, [0, 1, 2, 3, 4], 0.08);
    const plan = planWarp(l, page, loc, { visits: 4_000_000, mappings: 128 });
    const refWindows = referenceGeometry(l);
    const margins = [];
    for (const candidate of plan.candidates) {
        const evaluation = evaluateWarpMapping(l, page, refWindows, candidate);
        const head = evaluation.questions[0];
        const h1 = head.choices.find(c => c.id === "H1");
        const h2 = head.choices.find(c => c.id === "H2");
        if (h1.score !== null && h2.score !== null) {
            margins.push(h1.score - h2.score);
        }
        assert.deepEqual(head.marks, ["H1"]);
        assert.equal(head.kind, "marked");
    }
    // 联合分差始终远大于单选边际，且不随映射换人。
    assert.ok(Math.min(...margins) >= l.rule.singleMargin);
    const result = runWarpPage(l, page, plan);
    const verdict = result.questions[0].localization;
    assert.equal(verdict.status, "confirmed");
    assert.equal(verdict.interpretations.length, 1);
    // 两个选项共用同一组扫描行权重：报告给出各自跨映射分数包络，
    // 但确认结论来自同一映射下的联合判读，而不是各窗口独立取极值。
    assert.equal(verdict.choices.length, 2);
    assert.ok(verdict.choices.every(choice => choice.scoreMin !== null && choice.scoreMax !== null));
});
test("编码器位移范围参与映射核验，不相容编码器在候选耗尽时拒收", () => {
    const l = locLayout();
    const page = warpedPage(l, "enc", affineF(l.height, 0.12), ["H1"], { height: 20 });
    const space = buildSpace(l, page, { points: anchors(affineF(l.height, 0.12), [0, 8, 16], 0.05).points, encoder: [] });
    const candidates = generateCandidates(l, page, space);
    assert.ok(candidates.length > 0);
    // 编码器声称每个扫描行只走 0.01 参考单位（与 ~1.12 的尺度根本不相容）。
    const badLoc = {
        points: anchors(affineF(l.height, 0.12), [0, 8, 16], 0.05).points,
        encoder: Array.from({ length: 19 }, (_, row) => ({ row, min: 0.005, max: 0.02 })),
    };
    assert.throws(() => planWarp(l, page, badLoc, { visits: 4_000_000, mappings: 128 }), /矛盾/);
});
test("缺测与裁切只扣减有效覆盖权重，参考分母始终是参考窗面积", () => {
    const l = locLayout();
    const F = affineF(l.height, 0.1);
    const page = warpedPage(l, "mask-den", F, ["H1"], { height: 20 });
    const loc = anchors(F, [0, 1, 2, 3, 4], 0.05);
    const plan = planWarp(l, page, loc, { visits: 4_000_000, mappings: 8 });
    const mid = plan.candidates.find(candidate => candidate.kind === "mid");
    const refWindows = referenceGeometry(l);
    const before = evaluateWarpMapping(l, page, refWindows, mid);
    const h1Before = before.questions[0].choices[0];
    assert.equal(h1Before.coreSize, 4);
    assert.equal(h1Before.ringSize, 12);
    // 中点映射下扫描行 2、列 2 同时被 H1 两个核心单元按面积覆盖；置为缺测。
    page.logits[2 * page.width + 2] = null;
    const after = evaluateWarpMapping(l, page, refWindows, mid);
    const h1After = after.questions[0].choices[0];
    assert.ok(h1After.coreValid < h1Before.coreValid);
    assert.equal(h1After.coreSize, 4);
    assert.equal(h1After.ringSize, 12);
    // 裁切到 3 行：超出页面的覆盖不贡献权重，但分母不缩小。
    const cropped = { ...page, height: 3, logits: page.logits.slice(0, 3 * page.width) };
    const h1Cropped = evaluateWarpMapping(l, cropped, refWindows, mid).questions[0].choices[0];
    assert.equal(h1Cropped.coreSize, 4);
    assert.ok(h1Cropped.coreValid <= 4 + 1e-9);
    assert.equal(h1Cropped.ringSize, 12);
});
test("密集版式的定位归约同样受累计工作量预算约束，超预算报 operator_budget", () => {
    const questions = Array.from({ length: 40 }, (_, index) => ({
        id: `q${index}`,
        maxMarks: 1,
        choices: [index * 2, index * 2 + 1].map(offset => {
            const x0 = 12 + (offset % 10) * 10;
            const y0 = 12 + Math.floor(offset / 10) * 10;
            return { id: `c${offset}`, core: { x0, y0, x1: x0 + 1, y1: y0 + 1 }, border: 8 };
        }),
    }));
    const dense = readLayout({
        id: "dense-loc", revision: 1, width: 128, height: 128, maxShift: 3,
        rule: { minCoverage: 0.75, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        questions,
    });
    const page = {
        id: "dense-page", width: 128, height: 128, dx: 0, dy: 0,
        logits: new Array(128 * 128).fill(-6),
        localization: {
            points: [
                { id: "a", y: 0, observed: [0, 0] },
                { id: "b", y: 128, observed: [128, 128] },
            ],
            encoder: [],
        },
    };
    assert.throws(() => planPages(dense, [page], "auto", { scratchBytes: 0, visits: 1 }), (error) => error instanceof ContractError && error.code === "operator_budget");
    const planned = planPages(dense, [page], "auto", DEFAULT_BUDGET);
    assert.equal(planned[0].kernel, "warp");
    assert.ok(planned[0].reservedVisits > 0);
});
