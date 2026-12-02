import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { launch } from "../service.js";
import { request } from "../scenarios.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-loc-wf-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
const locLayout = {
    id: "loc-desk",
    revision: 1,
    width: 24,
    height: 16,
    maxShift: 4,
    rule: { minCoverage: 0.75, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
    questions: [
        { id: "qHead", maxMarks: 1, choices: [
                { id: "H1", core: { x0: 2, y0: 1, x1: 4, y1: 3 }, border: 1 },
                { id: "H2", core: { x0: 18, y0: 1, x1: 20, y1: 3 }, border: 1 }
            ] },
        { id: "qTail", maxMarks: 1, choices: [
                { id: "T1", core: { x0: 2, y0: 12, x1: 4, y1: 14 }, border: 1 },
                { id: "T2", core: { x0: 18, y0: 12, x1: 20, y1: 14 }, border: 1 }
            ] },
    ],
};
function affineF(slope) {
    return Array.from({ length: 17 }, (_, y) => y + slope * y);
}
function warpedPage(id, F, marks, height = 16) {
    const width = 24;
    const logits = new Array(width * height).fill(-6);
    for (const question of locLayout.questions) {
        for (const choice of question.choices) {
            if (!marks.includes(choice.id))
                continue;
            for (let y = choice.core.y0; y < choice.core.y1; y++) {
                for (let x = choice.core.x0; x < choice.core.x1; x++) {
                    for (let s = Math.floor(F[y]); s < Math.ceil(F[y + 1]); s++) {
                        const overlap = Math.min(F[y + 1], s + 1) - Math.max(F[y], s);
                        if (overlap > 0 && s >= 0 && s < height) {
                            logits[s * width + x] = 6;
                        }
                    }
                }
            }
        }
    }
    return { id, width, height, dx: 0, dy: 0, logits };
}
function tightLoc(F, rows, width = 0.04) {
    return {
        points: rows.map(y => ({
            id: `r${y}`,
            y,
            observed: [Math.round((F[y] - width) * 1e6) / 1e6, Math.round((F[y] + width) * 1e6) / 1e6],
        })),
        encoder: [],
    };
}
const F = affineF(0.1);
const denseRows = [0, 1, 2, 3, 4, 12, 13, 14, 15, 16];
const loc = tightLoc(F, denseRows);
const page = warpedPage("p1", F, ["H1", "T1"]);
function locSuite(id, localization = loc, pageId = "sp1") {
    return {
        id,
        layout: { id: locLayout.id, revision: 1 },
        samples: [{
                group: "clean",
                page: { ...page, id: pageId, localization },
                labels: [
                    { question: "qHead", kind: "marked", marks: ["H1"] },
                    { question: "qTail", kind: "marked", marks: ["T1"] },
                ],
            }],
    };
}
function stdSuite(id) {
    const integerPage = (pageId, opts = {}) => {
        const { dx = 0, dy = 0, marks = [], mask = [] } = opts;
        const logits = new Array(24 * 16).fill(-6);
        for (const question of locLayout.questions) {
            for (const choice of question.choices) {
                for (let y = choice.core.y0 + dy; y < choice.core.y1 + dy; y++) {
                    for (let x = choice.core.x0 + dx; x < choice.core.x1 + dx; x++) {
                        if (x < 0 || x >= 24 || y < 0 || y >= 16)
                            continue;
                        logits[y * 24 + x] = mask.includes(choice.id) ? null : marks.includes(choice.id) ? 6 : -6;
                    }
                }
            }
        }
        return { id: pageId, width: 24, height: 16, dx, dy, logits };
    };
    return {
        id,
        layout: { id: locLayout.id, revision: 1 },
        samples: [
            { group: "clean", page: integerPage("clean", { marks: ["H1", "T1"] }), labels: [
                    { question: "qHead", kind: "marked", marks: ["H1"] }, { question: "qTail", kind: "marked", marks: ["T1"] }
                ] },
            { group: "offset", page: integerPage("offset", { dx: -1, dy: 1, marks: ["T1"] }), labels: [
                    { question: "qHead", kind: "blank", marks: [] }, { question: "qTail", kind: "marked", marks: ["T1"] }
                ] },
            { group: "masked", page: integerPage("masked", { marks: ["T1"], mask: ["H2"] }), labels: [
                    { question: "qHead", kind: "review", marks: [] }, { question: "qTail", kind: "marked", marks: ["T1"] }
                ] },
        ],
    };
}
test("定位案例账本：登记、等价重试、只能收紧的补测、矛盾补测拒收、历史版本可查、重启恢复", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    w.registerLayout(locLayout);
    const created = w.registerLocalization({
        id: "case-1", layout: { id: locLayout.id, revision: 1 }, page, localization: loc,
    });
    assert.equal(created.replay, false);
    assert.equal(created.data.report.complete, true);
    assert.deepEqual(created.data.report.questions.map(q => q.status), ["confirmed", "confirmed"]);
    assert.equal(w.registerLocalization({
        id: "case-1", layout: { id: locLayout.id, revision: 1 }, page, localization: loc,
    }).replay, true);
    assert.throws(() => w.registerLocalization({
        id: "case-1", layout: { id: locLayout.id, revision: 1 }, page, localization: tightLoc(F, [0, 4, 16], 0.2),
    }), /已经绑定其他定位资料/);
    // 兼容补测：r16 区间收窄，产生版本 2。
    const updated = w.updateLocalization("case-1", {
        points: [{ id: "r16", observed: [F[16] - 0.01, F[16] + 0.01] }],
    });
    assert.equal(updated.changed, true);
    assert.equal(updated.version, 2);
    const r16 = updated.localization.points.find(point => point.id === "r16");
    assert.ok(r16.observed && Math.abs(r16.observed[0] - 17.59) < 1e-9);
    assert.ok(r16.observed && Math.abs(r16.observed[1] - 17.61) < 1e-9);
    // 与已接受证据不相交的补测被拒收，原事实不变。
    assert.throws(() => w.updateLocalization("case-1", { points: [{ id: "r16", observed: [0, 0.5] }] }), /不相交/);
    const current = w.localization("case-1");
    assert.equal(current.version, 2);
    assert.deepEqual(current.localization.points.find(point => point.id === "r16").observed, r16.observed);
    // 重复提交同一补测是幂等 no-op。
    const retryUpdate = w.updateLocalization("case-1", {
        points: [{ id: "r16", observed: [F[16] - 0.01, F[16] + 0.01] }],
    });
    assert.equal(retryUpdate.changed, false);
    assert.equal(retryUpdate.version, 2);
    // 老师可按当时（版本 1）的定位范围查证旧证据。
    const v1 = w.localization("case-1", { version: 1 });
    assert.equal(v1.version, 1);
    assert.deepEqual(v1.localization.points.find(point => point.id === "r16").observed, loc.points.find(p => p.id === "r16").observed);
    // 未知点补测、不存在案例分别报错。
    assert.throws(() => w.updateLocalization("case-1", { points: [{ id: "nope", observed: [1, 2] }] }), /不在已接受/);
    assert.throws(() => w.localization("missing"), /未找到/);
    // 诊断报告区分覆盖与定位不足，并给出值得补量的区间。
    const diagnosis = w.diagnosisLocalization("case-1");
    assert.deepEqual(diagnosis.localizationQuestions, []);
    assert.ok(Array.isArray(diagnosis.suggestions));
    // 重启后账本与版本历史恢复。
    const restored = new Workbench(dir);
    const view = restored.localization("case-1");
    assert.equal(view.version, 2);
    assert.equal(view.versions.length, 2);
    assert.equal(restored.listLocalizations().length, 1);
});
test("定位适用条件校验：完整定位与独立面积取证对照，遮掉观测后不做无证据安全确认", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    w.registerLayout(locLayout);
    w.registerSuite(locSuite("loc-suite"));
    const full = w.verifyLocalization({ suite: "loc-suite" });
    assert.equal(full.replay, false);
    assert.equal(full.data.passed, true, JSON.stringify(full.data.blockers));
    assert.equal(full.data.full.unsafeConfirmations, 0);
    assert.equal(full.data.areaParity?.matches, true);
    assert.equal(full.data.areaParity?.maxCountDiff, 0);
    assert.equal(w.verifyLocalization({ suite: "loc-suite" }).replay, true);
    assert.equal(w.localizationQualification(full.data.certificate).certificate, full.data.certificate);
    const masked = w.verifyLocalization({ suite: "loc-suite", maskPoints: ["r16", "r15"] });
    assert.equal(masked.data.passed, true, JSON.stringify(masked.data.blockers));
    assert.equal(masked.data.masked?.unsafeConfirmations, 0);
    // 遮掉卷尾锚点后，卷尾题被保守保留为复核（withheld），页首题仍确认。
    assert.ok((masked.data.masked?.withheld ?? 0) >= 1);
    assert.ok((masked.data.masked?.confirmed ?? 0) >= 1);
    // 缺少定位资料的校验集不能通过定位适用校验。
    const plainSuite = stdSuite("plain-loc-suite");
    w.registerSuite(plainSuite);
    const missing = w.verifyLocalization({ suite: "plain-loc-suite" });
    assert.equal(missing.data.passed, false);
    assert.ok(missing.data.blockers.some(blocker => blocker.startsWith("missing_localization:")));
});
test("正式批次的定位页面必须引用通过的定位适用证明；预览与无定位批次不受限", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    w.registerLayout(locLayout);
    w.registerSuite(stdSuite("std-suite"));
    const proof = w.verify({ suite: "std-suite", kernel: "auto" });
    assert.equal(proof.data.passed, true, JSON.stringify(proof.data.blockers));
    w.publish({ layout: { id: locLayout.id, revision: 1 }, generation: 0, certificate: proof.data.certificate });
    // 已发布但没有定位证明的代次：定位在线批次被 409 拒绝。
    assert.throws(() => w.submit({
        id: "live-no-cert", mode: "live", layout: locLayout.id, generation: 1,
        pages: [{ ...page, id: "lp", localization: loc }],
    }), /定位适用条件/);
    // 预览批次允许直接使用定位资料。
    const preview = w.submit({
        id: "preview-loc", mode: "preview", layout: { id: locLayout.id, revision: 1 }, kernel: "auto",
        pages: [{ ...page, id: "pp", localization: loc }],
    });
    assert.equal(preview.data.outcomes.marked, 2);
    const previewPage = w.page("preview-loc", "pp");
    assert.equal(previewPage.kernel, "warp");
    assert.deepEqual(previewPage.questions.map(q => q.kind), ["marked", "marked"]);
    // 同一发布代补上定位证明后，在线定位批次可交付；普通整数页面仍走原契约。
    w.registerSuite(locSuite("loc-suite"));
    const locProof = w.verifyLocalization({ suite: "loc-suite", maskPoints: ["r16"] });
    assert.equal(locProof.data.passed, true);
    w.publish({
        layout: { id: locLayout.id, revision: 1 }, generation: 1, certificate: proof.data.certificate,
        localizationCertificate: locProof.data.certificate,
    });
    const liveRequest = {
        id: "live-loc", mode: "live", layout: locLayout.id, generation: 2,
        pages: [{ ...page, id: "lp2", localization: loc }],
    };
    const live = w.submit(liveRequest);
    assert.deepEqual(live.data.outcomes, { marked: 2, blank: 0, review: 0 });
    // 定位批次同样遵守重算契约：同一规范化输入复算逐题一致。
    const replay = w.replay(liveRequest);
    assert.equal(replay.matches, true);
    assert.deepEqual(replay.pages[0].changedQuestions, []);
    const integerLive = w.submit({
        id: "live-int", mode: "live", layout: locLayout.id, generation: 2,
        pages: [stdSuite("x").samples[0].page],
    });
    assert.equal(integerLive.data.outcomes.marked, 2);
});
test("HTTP 入口提供定位评估、案例、补测、诊断与定位校验路由", async (t) => {
    const dir = directory(t);
    const server = await launch(dir);
    t.after(server.close);
    const { origin } = server;
    assert.equal((await request(origin, "/layouts", locLayout)).status, 201);
    // 主接单契约：/v1/runs 的页面可携带 localization；无定位字段的整数页面契约不变。
    const runLoc = await request(origin, "/runs", {
        id: "http-loc-run", mode: "preview", layout: { id: locLayout.id, revision: 1 },
        pages: [{ ...page, id: "http-lp", localization: loc }],
    });
    assert.equal(runLoc.status, 201, JSON.stringify(runLoc.value));
    assert.equal(runLoc.value.data.kernel, "auto");
    assert.deepEqual(runLoc.value.data.outcomes, { marked: 2, blank: 0, review: 0 });
    const runPage = await request(origin, "/runs/http-loc-run/pages/http-lp");
    assert.equal(runPage.status, 200);
    assert.equal(runPage.value.kernel, "warp");
    assert.equal(runPage.value.localization.complete, true);
    const runPlain = await request(origin, "/runs", {
        id: "http-plain-run", mode: "preview", layout: { id: locLayout.id, revision: 1 }, kernel: "sparse",
        pages: [stdSuite("http-plain").samples[0].page],
    });
    assert.equal(runPlain.status, 201);
    assert.equal(runPlain.value.data.kernel, "sparse");
    assert.equal(runPlain.value.data.outcomes.marked, 2);
    // 无状态评估。
    const evaluated = await request(origin, "/localizations/evaluate", {
        layout: { id: locLayout.id, revision: 1 }, page, localization: loc,
    });
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.value.kernel, "warp");
    assert.deepEqual(evaluated.value.questions.map((q) => q.kind), ["marked", "marked"]);
    // 矛盾资料经 HTTP 返回 422 与专用错误码。
    const contradiction = await request(origin, "/localizations/evaluate", {
        layout: { id: locLayout.id, revision: 1 }, page,
        localization: { points: [
                { id: "a", y: 2, observed: [12, 13] },
                { id: "b", y: 14, observed: [0, 1] },
            ], encoder: [] },
    });
    assert.equal(contradiction.status, 422);
    assert.equal(contradiction.value.error, "localization_contradiction");
    // 案例登记与查询。
    const registered = await request(origin, "/localizations", {
        id: "http-case", layout: { id: locLayout.id, revision: 1 }, page, localization: loc,
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.value.data.id, "http-case");
    assert.equal((await request(origin, "/localizations/http-case")).status, 200);
    assert.equal((await request(origin, "/localizations")).value.length, 1);
    // 补测收紧与不相容拒收。
    const update = await request(origin, "/localizations/http-case/observations", {
        points: [{ id: "r16", observed: [F[16] - 0.01, F[16] + 0.01] }],
    });
    assert.equal(update.status, 200);
    assert.equal(update.value.changed, true);
    const badUpdate = await request(origin, "/localizations/http-case/observations", {
        points: [{ id: "r16", observed: [0, 0.2] }],
    });
    assert.equal(badUpdate.status, 409);
    assert.equal(badUpdate.value.error, "conflict");
    // 历史版本与诊断。
    const v1 = await request(origin, "/localizations/http-case?version=1");
    assert.equal(v1.status, 200);
    assert.equal(v1.value.version, 1);
    const diagnosis = await request(origin, "/localizations/http-case/diagnosis");
    assert.equal(diagnosis.status, 200);
    assert.ok(Array.isArray(diagnosis.value.suggestions));
    const analyze = await request(origin, "/localizations/http-case/analyze", { budget: { mappings: 8 } });
    assert.equal(analyze.status, 200);
    assert.equal(analyze.value.report.budget.mappingsLimit, 8);
    // 定位校验路由。
    await request(origin, "/suites", locSuite("http-loc-suite"));
    const qual = await request(origin, "/localization-qualifications", { suite: "http-loc-suite" });
    assert.equal(qual.status, 201);
    assert.equal(qual.value.data.passed, true);
    const fetched = await request(origin, `/localization-qualifications/${qual.value.data.certificate}`);
    assert.equal(fetched.status, 200);
    // 非法查询参数被拒绝。
    const badQuery = await request(origin, "/localizations/http-case?bogus=1");
    assert.equal(badQuery.status, 422);
});
test("定位复核题走原有教师确认契约；补测收紧后新分析确认，原自动证据保持冻结", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    w.registerLayout(locLayout);
    w.registerSuite(stdSuite("std-review"));
    const proof = w.verify({ suite: "std-review", kernel: "auto" }).data;
    w.publish({ layout: { id: locLayout.id, revision: 1 }, generation: 0, certificate: proof.certificate });
    // 约束不足的卷面：页首锚点紧，卷尾只有宽区间，且 T1 笔迹在固定扫描行 13-14。
    const Fu = affineF(0.12);
    const underPage = warpedPage("under", Fu, ["H1"], 16);
    for (let y = 13; y < 15; y++) {
        for (let x = 2; x < 4; x++) {
            underPage.logits[y * 24 + x] = 6;
        }
    }
    const underLoc = {
        points: [
            ...[0, 1, 2, 3, 4].map(y => ({ id: `head${y}`, y, observed: [Fu[y] - 0.05, Fu[y] + 0.05] })),
            { id: "tail16", y: 16, observed: [13.5, 19.5] },
        ],
        encoder: [],
    };
    w.registerSuite({
        id: "under-loc-suite",
        layout: { id: locLayout.id, revision: 1 },
        samples: [{ group: "clean", page: { ...underPage, id: "under-sp", localization: underLoc }, labels: [
                    { question: "qHead", kind: "marked", marks: ["H1"] },
                    { question: "qTail", kind: "review", marks: [] },
                ] }],
    });
    const locProof = w.verifyLocalization({ suite: "under-loc-suite" }).data;
    assert.equal(locProof.passed, true, JSON.stringify(locProof.blockers));
    w.publish({
        layout: { id: locLayout.id, revision: 1 }, generation: 1, certificate: proof.certificate,
        localizationCertificate: locProof.certificate,
    });
    const submitted = w.submit({
        id: "review-loc", mode: "live", layout: locLayout.id, generation: 2,
        pages: [{ ...underPage, id: "up1", localization: underLoc }],
    });
    assert.deepEqual(submitted.data.outcomes, { marked: 1, blank: 0, review: 1 });
    const queued = w.queue("review-loc", 0, 20, true);
    assert.equal(queued.unresolved, 1);
    assert.equal(queued.items[0].page, "up1");
    assert.equal(queued.items[0].question, "qTail");
    assert.ok(queued.items[0].reasons.includes("localization"));
    // 教师按原证据令牌确认 T1，沿用既有复核契约。
    const resolution = {
        run: "review-loc", page: "up1", question: "qTail", reviewer: "teacher-beryl",
        kind: "marked", marks: ["T1"], evidence: queued.items[0].evidence,
    };
    const decided = w.submitReview(resolution);
    assert.equal(decided.replay, false);
    assert.deepEqual(w.queue("review-loc", 0, 20, false).outcomes, { marked: 2, blank: 0, review: 0 });
    // 扫描员在同一热图上补量卷尾窗口所在行的定位点（初始清单中它们缺少观测），
    // 只发观测、不重传张量；补齐后范围收窄，T1 在共同映射集合下可确认。
    const caseLoc = {
        points: [
            ...underLoc.points,
            { id: "tail12", y: 12, observed: null },
            { id: "tail13", y: 13, observed: null },
            { id: "tail14", y: 14, observed: null },
        ],
        encoder: [],
    };
    w.registerLocalization({
        id: "case-review", layout: { id: locLayout.id, revision: 1 }, page: underPage, localization: caseLoc,
    });
    const tightened = w.updateLocalization("case-review", {
        points: [
            { id: "tail12", observed: [12.57, 12.63] },
            { id: "tail13", observed: [13.62, 13.68] },
            { id: "tail14", observed: [14.67, 14.73] },
        ],
    });
    assert.equal(tightened.changed, true);
    assert.equal(tightened.version, 2);
    const rechecked = w.localization("case-review", { budget: { mappings: 128 } });
    const tailVerdict = rechecked.report.questions.find(q => q.questionId === "qTail");
    assert.equal(tailVerdict.status, "confirmed", JSON.stringify(tailVerdict.interpretations));
    assert.deepEqual(tailVerdict.interpretations[0].marks, ["T1"]);
    // 原批次的自动证据保持冻结：题面仍是 localization 复核，教师确认独立入账。
    const frozenPage = w.page("review-loc", "up1");
    const frozenTail = frozenPage.questions.find(q => q.id === "qTail");
    assert.equal(frozenTail.kind, "review");
    assert.equal(frozenTail.localization?.status, "ambiguous");
    // 重启后教师确认与定位案例历史都在。
    const restored = new Workbench(dir);
    assert.deepEqual(restored.queue("review-loc", 0, 20, true).outcomes, { marked: 2, blank: 0, review: 0 });
    assert.equal(restored.localization("case-review").version, 2);
    assert.deepEqual(restored.submitReview(resolution), { data: resolution, replay: true });
});
