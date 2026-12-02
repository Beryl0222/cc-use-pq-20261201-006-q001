import { conflict, digest, id, object } from "../contract.js";
import { readPage, readRef } from "../operator/layout.js";
import { analyzeLocalization, readLocBudget, readLocalizationShape, } from "../operator/localization.js";
export function readRegisterLocalization(value) {
    const row = object(value, "localization", ["id", "layout", "page", "source", "localization", "budget"]);
    const layout = readRef(row.layout);
    // 定位案例是独立账本：首次登记随附原热图张量，之后补测只需案例标识与观测。
    const page = readPage(row.page, "page");
    let source;
    if (row.source !== undefined) {
        const sourceRow = object(row.source, "source", ["run", "page"]);
        source = { run: id(sourceRow.run, "source.run"), page: id(sourceRow.page, "source.page") };
    }
    const localization = readLocalizationShape(row.localization, "localization", page.height);
    const request = {
        id: id(row.id, "localization.id"),
        layout,
        page,
        localization,
    };
    if (source) {
        request.source = source;
    }
    if (row.budget !== undefined) {
        request.budget = row.budget;
    }
    return request;
}
export function readEvaluateLocalization(value) {
    const row = object(value, "localization-evaluate", ["layout", "page", "localization", "budget"]);
    const layout = readRef(row.layout);
    const page = readPage(row.page, "page");
    const localization = readLocalizationShape(row.localization, "localization", page.height);
    return { layout, page, localization, budget: row.budget };
}
export function readUpdateLocalization(value) {
    const row = object(value, "localization-update", ["points", "encoder", "budget"]);
    const points = row.points === undefined ? undefined : Array.isArray(row.points) && row.points.length > 0 && row.points.length <= 32
        ? row.points.map((item, index) => {
            const path = `points[${index}]`;
            const entry = object(item, path, ["id", "observed"]);
            const pointId = id(entry.id, `${path}.id`);
            const interval = Array.isArray(entry.observed) && entry.observed.length === 2 ? entry.observed : null;
            if (!interval) {
                throw conflict(`${path}.observed 必须是 [lo, hi] 区间；缺少观测应在初始定位中列出`);
            }
            const lo = Number(interval[0]);
            const hi = Number(interval[1]);
            if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
                throw conflict(`${path}.observed 区间无效`);
            }
            return { id: pointId, observed: [lo, hi] };
        })
        : (() => { throw conflict("points 应为 1 至 32 项的数组"); })();
    const encoder = row.encoder === undefined ? undefined : (Array.isArray(row.encoder) && row.encoder.length <= 1024
        ? row.encoder.map((item, index) => {
            const path = `encoder[${index}]`;
            const entry = object(item, path, ["row", "min", "max"]);
            const rowIndex = Number(entry.row);
            const min = Number(entry.min);
            const max = Number(entry.max);
            if (!Number.isInteger(rowIndex) || rowIndex < 0 || !Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
                throw conflict(`${path} 编码器位移范围无效`);
            }
            return { row: rowIndex, min, max };
        })
        : (() => { throw conflict("encoder 应为数组"); })());
    return { points, encoder, ...(row.budget !== undefined ? { budget: row.budget } : {}) };
}
function intersectIntervals(current, next) {
    if (current === null) {
        return [next[0], next[1]];
    }
    const lo = Math.max(current[0], next[0]);
    const hi = Math.min(current[1], next[1]);
    if (lo > hi + 1e-9) {
        return null;
    }
    return [lo, hi];
}
/**
 * 合并补测：只能缩小可行范围。与已接受证据不相交的补测返回 null，
 * 调用方据此拒收整次补测，已接受的定位事实保持不变。
 */
export function mergeObservations(caseState, update) {
    const points = caseState.points.map(point => ({ ...point }));
    const addedPoints = [];
    const tightenedPoints = [];
    if (update.points) {
        for (const supplement of update.points) {
            const target = points.find(point => point.id === supplement.id);
            if (!target) {
                throw conflict(`补测定位点 ${supplement.id} 不在已接受的定位点清单中`);
            }
            const merged = intersectIntervals(target.observed, supplement.observed);
            if (merged === null) {
                return null;
            }
            if (target.observed === null) {
                addedPoints.push(target.id);
            }
            else if (merged[0] !== target.observed[0] || merged[1] !== target.observed[1]) {
                tightenedPoints.push(target.id);
            }
            target.observed = merged;
        }
    }
    const encoder = caseState.encoder.map(step => ({ ...step }));
    const addedEncoderRows = [];
    const tightenedEncoderRows = [];
    if (update.encoder) {
        for (const supplement of update.encoder) {
            const existing = encoder.find(step => step.row === supplement.row);
            if (!existing) {
                encoder.push({ ...supplement });
                addedEncoderRows.push(supplement.row);
                continue;
            }
            const lo = Math.max(existing.min, supplement.min);
            const hi = Math.min(existing.max, supplement.max);
            if (lo > hi + 1e-9) {
                return null;
            }
            if (lo !== existing.min || hi !== existing.max) {
                tightenedEncoderRows.push(existing.row);
            }
            existing.min = lo;
            existing.max = hi;
        }
        encoder.sort((a, b) => a.row - b.row);
    }
    if (!addedPoints.length && !tightenedPoints.length && !addedEncoderRows.length && !tightenedEncoderRows.length) {
        return { localization: { points, encoder }, change: { addedPoints, tightenedPoints, addedEncoderRows, tightenedEncoderRows } };
    }
    return {
        localization: { points, encoder },
        change: { addedPoints, tightenedPoints, addedEncoderRows, tightenedEncoderRows },
    };
}
export function caseLocalization(caseState, version) {
    if (version === undefined) {
        return { points: caseState.points.map(point => ({ ...point, observed: point.observed ? [...point.observed] : null })),
            encoder: caseState.encoder.map(step => ({ ...step })) };
    }
    if (!Number.isInteger(version) || version < 1 || version > caseState.versions.length) {
        throw conflict(`定位版本 ${version} 不存在`);
    }
    return caseState.versions[version - 1].localization;
}
export function buildView(caseState, layout, budget, options = {}) {
    const localization = caseLocalization(caseState, options.version);
    const locBudget = options.locBudget ?? readLocBudget(undefined, budget);
    const page = caseState.page;
    const result = analyzeLocalization(layout, page, localization, locBudget);
    const report = result.localization;
    const effectiveVersion = options.version ?? caseState.versions.length;
    return {
        id: caseState.id,
        ...(options.replay !== undefined ? { replay: options.replay } : {}),
        ...(options.changed !== undefined ? { changed: options.changed } : {}),
        layout: caseState.layout,
        heatmap: caseState.heatmap,
        version: effectiveVersion,
        versions: caseState.versions.map(entry => ({
            version: entry.version,
            change: entry.change,
            constraintDigest: digest(entry.localization),
        })),
        localization,
        report,
    };
}
export function heatmapRefFromPage(page, run, pageId) {
    return {
        digest: digest({ width: page.width, height: page.height, dx: page.dx, dy: page.dy, logits: page.logits }),
        width: page.width,
        height: page.height,
        dx: page.dx,
        dy: page.dy,
        ...(run && pageId ? { run: run.id, page: pageId } : {}),
    };
}
