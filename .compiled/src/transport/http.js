import { createServer } from "node:http";
import { ContractError, integer, missing, reject } from "../contract.js";
import { decodeJson, decodePacked, PACKED_CONTENT_TYPE } from "./packed.js";
const BODY_LIMIT = 16 * 1024 * 1024;
function readParts(url) {
    const parts = url.pathname.split("/").slice(1);
    try {
        return parts.map(part => {
            const decoded = decodeURIComponent(part);
            if (!/^[A-Za-z0-9_.-]+$/.test(decoded)) {
                missing("未知服务路径");
            }
            return decoded;
        });
    }
    catch {
        missing("未知服务路径");
    }
}
function decimal(text, path, min, max) {
    if (!text || !/^(0|[1-9]\d*)$/.test(text)) {
        reject(`${path} 应为十进制整数`);
    }
    return integer(Number(text), path, min, max);
}
function reply(payload, status = 200) {
    return { payload, status };
}
function registered(value) {
    return reply(value, value.replay ? 200 : 201);
}
function readContent(request) {
    const declared = request.headers["content-length"];
    if (declared && Number(declared) > BODY_LIMIT) {
        request.resume();
        throw new ContractError("body_limit", "请求体超过 16 MiB", 413);
    }
    return new Promise((resolve, rejectPromise) => {
        const parts = [];
        let size = 0;
        let tooLarge = false;
        request.on("data", (chunk) => {
            if (tooLarge) {
                return;
            }
            size += chunk.length;
            if (size > BODY_LIMIT) {
                tooLarge = true;
                parts.length = 0;
                rejectPromise(new ContractError("body_limit", "请求体超过 16 MiB", 413));
                return;
            }
            parts.push(chunk);
        });
        request.once("error", rejectPromise);
        request.once("end", () => {
            if (!tooLarge) {
                resolve(Buffer.concat(parts, size));
            }
        });
    });
}
async function body(request, acceptsPacked) {
    const header = request.headers["content-type"] ?? "";
    const media = header.split(";", 1)[0].trim().toLowerCase();
    if (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity") {
        request.resume();
        throw new ContractError("bad_media", "请求体应直接发送，内容编码仅支持 identity", 415);
    }
    if (media === "application/json") {
        return decodeJson(await readContent(request));
    }
    if (media === PACKED_CONTENT_TYPE && acceptsPacked) {
        return decodePacked(await readContent(request));
    }
    request.resume();
    throw new ContractError("bad_media", "该入口不支持请求的媒体类型", 415);
}
function noQuery(url) {
    if (url.search) {
        reject("该入口没有查询参数");
    }
}
function history(url, service, layout) {
    const options = url.searchParams;
    const keys = [...options.keys()];
    if (keys.some(key => key !== "before" && key !== "limit") || new Set(keys).size !== keys.length) {
        reject("发布历史仅接受各一个 limit 与 before");
    }
    const limit = options.has("limit") ? decimal(options.get("limit"), "limit", 1, 100) : 20;
    const before = options.has("before") ? decimal(options.get("before"), "before", 1, Number.MAX_SAFE_INTEGER) : null;
    const releases = service.releaseHistory(layout, limit, before);
    const oldest = releases.at(-1);
    return reply({ releases, nextBefore: oldest && oldest.generation > 1 ? oldest.generation : null });
}
function queue(url, service, run) {
    const options = url.searchParams;
    const keys = [...options.keys()];
    if (keys.some(key => !["offset", "limit", "state"].includes(key)) || new Set(keys).size !== keys.length) {
        reject("复核队列仅接受各一个 offset、limit 与 state");
    }
    const offset = options.has("offset") ? decimal(options.get("offset"), "offset", 0, 2048) : 0;
    const limit = options.has("limit") ? decimal(options.get("limit"), "limit", 1, 100) : 20;
    const state = options.get("state") ?? "all";
    if (state !== "all" && state !== "pending") {
        reject("复核队列 state 应为 all 或 pending");
    }
    return reply(service.queue(run, offset, limit, state === "pending"));
}
function localizationQuery(url) {
    const options = url.searchParams;
    const keys = [...options.keys()];
    if (keys.some(key => key !== "version") || new Set(keys).size !== keys.length) {
        reject("定位查询仅接受一个 version");
    }
    if (!options.has("version")) {
        return {};
    }
    return { version: decimal(options.get("version"), "version", 1, 1_000_000_000) };
}
function localizationGet(url, service, id) {
    return reply(service.localization(id, localizationQuery(url)));
}
function localizationDiagnosis(url, service, id) {
    return reply(service.diagnosisLocalization(id, localizationQuery(url)));
}
async function route(request, service) {
    const url = new URL(request.url ?? "/", "http://localhost");
    const [prefix, collection, key, segment, item] = readParts(url);
    const count = url.pathname.split("/").length - 1;
    if (prefix !== "v1") {
        missing("未知服务路径");
    }
    if (request.method === "GET" && collection === "releases" && count === 3) {
        return history(url, service, key);
    }
    if (request.method === "GET" && collection === "runs" && segment === "reviews" && count === 4) {
        return queue(url, service, key);
    }
    if (request.method === "GET" && collection === "localizations" && count === 3) {
        return localizationGet(url, service, key);
    }
    if (request.method === "GET" && collection === "localizations" && segment === "diagnosis" && count === 4) {
        return localizationDiagnosis(url, service, key);
    }
    noQuery(url);
    if (request.method === "POST" && count === 2) {
        switch (collection) {
            case "layouts":
                return registered(service.registerLayout(await body(request, false)));
            case "suites":
                return registered(service.registerSuite(await body(request, false)));
            case "qualifications":
                return registered(service.verify(await body(request, false)));
            case "localization-qualifications":
                return registered(service.verifyLocalization(await body(request, false)));
            case "releases":
                return registered(service.publish(await body(request, false)));
            case "runs":
                return registered(service.submit(await body(request, true)));
            case "replays":
                return reply(service.replay(await body(request, true)));
            case "reviews":
                return registered(service.submitReview(await body(request, false)));
            case "profiles":
                return reply(service.profile(await body(request, false)));
            case "localizations":
                return registered(service.registerLocalization(await body(request, false)));
        }
    }
    if (request.method === "POST" && collection === "localizations" && count === 3 && key === "evaluate") {
        return reply(service.evaluateLocalization(await body(request, false)));
    }
    if (request.method === "POST" && collection === "localizations" && count === 4) {
        if (segment === "observations") {
            return reply(service.updateLocalization(key, await body(request, false)));
        }
        if (segment === "analyze") {
            const payload = await body(request, false);
            const options = payload && typeof payload === "object" ? payload : {};
            return reply(service.localization(key, options));
        }
    }
    if (request.method === "GET") {
        if (collection === "localizations" && count === 2) {
            return reply(service.listLocalizations());
        }
        if (collection === "layouts" && count === 4) {
            return reply(service.layout(key, decimal(segment, "revision", 1, 2_147_483_647)));
        }
        if (collection === "runs" && segment === "pages" && count === 5) {
            return reply(service.page(key, item));
        }
        if (count === 3) {
            switch (collection) {
                case "suites":
                    return reply(service.suite(key));
                case "qualifications":
                    return reply(service.qualification(key));
                case "localization-qualifications":
                    return reply(service.localizationQualification(key));
                case "runs":
                    return reply(service.run(key));
            }
        }
    }
    missing("未知服务路径或方法");
}
function write(response, result) {
    if (response.destroyed) {
        return;
    }
    const serialized = JSON.stringify(result.payload);
    response.writeHead(result.status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(serialized),
        "cache-control": "no-store",
    });
    response.end(serialized);
}
export function createHttpService(service) {
    const server = createServer({
        requestTimeout: 30_000,
        headersTimeout: 10_000,
        keepAliveTimeout: 2_000,
        maxHeaderSize: 8_192,
    }, async (request, response) => {
        try {
            write(response, await route(request, service));
        }
        catch (error) {
            request.resume();
            if (error instanceof ContractError) {
                write(response, reply({ error: error.code, message: error.message }, error.status));
            }
            else {
                console.error("服务异常", error);
                write(response, reply({ error: "service_error", message: "服务未能处理请求" }, 500));
            }
        }
    });
    server.maxConnections = 32;
    return server;
}
