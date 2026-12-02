# 标记热图工作台

阅卷模型给出每个像素的标记 logit 后，工作台按版式提取选项核心和背景环，判断空白、有效标记或待人工复核。它提供稀疏扫描、整页积分表、低内存条带积分表三条 CPU 路径，同时返回覆盖率计算所需的原始计数、背景均值和分数。版式登记、带真值的候选校验、版本发布和在线批次使用同一套算子契约。

项目自带合成版式和本地验证程序，可以在无网络环境中构建和运行。运行时只使用 Node.js 内置模块。开发和验证使用 Node.js 22 与锁定的 TypeScript 5.9.3。

## 运行

在依赖已准备的工作区执行以下命令。构建输出位于 `dist/`。

```sh
npm test
npm run build
npm run accept
npm start
```

`npm run accept` 使用测试阶段编译的本地驱动，启动构建产物，经过真实 HTTP 入口完成校验、发布、批量判读和人工确认，再重启服务核对历史证据。驱动使用自动分配的回环端口与临时目录。

服务默认在 `127.0.0.1:4310` 监听，仅用于受信的本地调用。可设置 `MARK_PORT`、`MARK_LEDGER`、`MARK_SCRATCH_BYTES`、`MARK_WORK_UNITS`。默认账本目录是当前目录下的 `mark-ledger/`，默认算子临时表预算 4 MiB，单批次工作量上限 400 万单位。账本应放在支持硬链接和目录同步的本地 Linux 文件系统。

## 版式和数值契约

- 版式由标识与正整数修订唯一确定。参考画布最多 262,144 像素。题目和选项保持声明顺序，每题给出允许标记数量。选项核心是半开矩形，扩展后的背景环必须留在参考画布内，且不能包含其他选项的核心。相邻背景环可交叠。
- 页面输入包含宽、高、`dx`、`dy` 和按行展开的 `logits`。坐标在参考位置上加偏移后裁剪到输入页面。超出页面和显式 `null` 都缺少证据。覆盖率的分母是参考窗面积，分别计算核心与背景环，裁剪不会缩小分母。
- 有限 logit 范围为 `[-32, 32]`。先归一到 IEEE 754 单精度，再将 sigmoid 概率舍入到十亿分之一的整数单位。最大页的累加和可由 IEEE 754 双精度精确表示。各路径得到相同的计数和整数和。
- 每个选项的分数取核心均值减去背景环均值，负值置零并四舍五入到小数点后六位。分数等于清空阈值可作为空白候选，等于标记阈值可作为标记候选。核心或环覆盖不足、阈值之间的不确定分数、超限多标记或单选分差太小时，整题进入人工复核。
- 每批最多 32 页，输入累计最多 1,048,576 像素。稀疏路径按窗口访问；整页路径构建整页前缀计数和整数和；条带路径重用较小积分表，只处理有窗口的条带。自动规划按单页工作量和临时表内存选择，按整批累计工作量接纳。工作单位计算像素访问和积分表角点查询，服务进程内存及响应耗时取决于实际请求规模。

## 纵向定位与形变映射

送纸器加减速会把格线沿走纸方向（纵向）拉长或缩短。页面除原有整数 `dx`、`dy` 外，可带可选的 `localization` 定位资料；不带该字段的页面仍走原来的整数偏移契约，计数与判读逐字节不变。

定位资料形如：

```json
{
  "points": [
    { "id": "r-head", "y": 1, "observed": [0.8, 1.4] },
    { "id": "r-tail", "y": 15, "observed": null }
  ],
  "encoder": [ { "row": 12, "min": 0.9, "max": 1.1 } ]
}
```

- `points` 列出版式定位点；`y` 是版式参考纵向位置（允许小数），`observed` 是该点在热图中的观测区间 `[lo, hi]`（扫描行坐标，区间表示定位误差）；`null` 或省略表示缺少观测，但点仍须列出。
- `encoder` 是可选的走纸编码器位移范围；`row` 为相邻扫描行的下侧行号，`min/max` 是该扫描步对应的参考像素位移范围。
- 纵向映射记为 `F(r)`：参考行边界 `r`（整数节点 `0..height`）在热图中的纵向坐标，每个相邻参考行边界之间按线性映射解释；映射必须连续且严格保持行次序。横向仍只用整数 `dx` 平移。
- 定位资料还要受版式 `maxShift` 约束：每个节点的位移 `F(r)-r` 必须落在 `[-maxShift, maxShift]` 内。观测区间、分数参考位置的线性约束、行次序、位移限制与编码器范围共同构成可行映射集合。

约束系统先用区间传播求节点上下界并做线性相容检查。线性约束（含次序与位移包络）互不相容时返回 422、错误码 `localization_contradiction`，整份定位资料被拒收；约束不足时分析照常进行，只是不同题目可能得到不同稳健性结论。

### 面积取证与稳健判读

对集合中每个确定性生成的整页映射（锚点区间中值剖面、锚点区间端点组合、传播包络 α 网格与合法的整数平移恒等映射，全部经过同一套约束核验），按参考像素单元面积加权取证：参考单元 `(x,y)` 映射到扫描列 `x+dx` 与纵向区间 `[F(y), F(y+1)]`，它与每个整数扫描行的交叠长度除以该带高度，就是该扫描像素的参考面积权重；概率单位仍为十亿分之一舍入整数，核心/背景均值、清空/标记阈值、单选边际与覆盖率口径完全不变。单元跨过两个或更多扫描行时按实际覆盖贡献；显式 `null`、超出页面的裁切只减少有效覆盖权重，参考分母（`coreSize`、`ringSize`）绝不缩小。恒等映射（全部节点被零宽区间钉在 `r+dy`）下，加权计数与整数和同原稀疏路径完全一致。

每个映射都对整页所有题目联合判读，因此同一题的核心与背景、两个竞争选项共用同一段扫描行时，分差相关性不会被各窗口独立取极值拆散。跨映射聚合后每题给出四种状态：

- `confirmed`：预算内完成全部规范映射且答案签名（`kind` 与排序后的标记）唯一，自动结论交付；页首被紧锚点钉住的题不必等待卷尾形变唯一即可确认。
- `stable_review`：所有映射一致要求人工复核（通常是持续的低覆盖或阈值问题），沿用原复核原因。
- `ambiguous`：已观测到的合法映射给出两种或更多判读（含最近竞争项换人、部分映射穿过遮挡缺测），题目进入复核，原因为 `localization`，并附各判读与分数包络。
- `budget_limited`：约定映射/工作量预算未完成核查且签名尚未唯一，只给保守复核（原因 `localization_budget`），不假报某一种映射已经发生；调用方可用更大的合规预算重新核查。

页面结果的 `localization` 报告含约束摘要、节点传播边界、预算用量（`visitsLimit/usedVisits`、`mappingsLimit/evaluatedMappings`、`truncated/truncationReason`）、逐题判定、`coverageQuestions`（低覆盖导致的复核）、`localizationQuestions`（定位不足）以及 `suggestions`（值得补量的定位点区间、动作 `measure/tighten` 与受影响题目）。

### 定位案例、补测与适用条件

- `POST /v1/localizations` 登记定位案例（`{id, layout, page, localization, budget?}`）；案例绑定同一热图的张量摘要，首次登记随附原热图，等价重试返回 200，同标识不同资料返回 409。
- `GET /v1/localizations` 列出案例；`GET /v1/localizations/:id?version=n` 查询当前或历史版本的报告（老师可按当时定位范围查证旧不确定证据）。
- `POST /v1/localizations/:id/observations` 只提交一组点的新观测（或编码器范围），不重传张量。补测区间与已接受区间取交集，只能缩小可行范围；缺少观测的点可由补测首次补上。与原证据不相交或合并后矛盾的补测返回 409（错误码 `conflict`），已接受的定位事实与版本历史不变；重复等价补测为 `changed:false` 的幂等 no-op。
- `POST /v1/localizations/:id/analyze` 以 `{version?, budget?}` 在更充足的合规预算下重新核查未证实题目；`GET /v1/localizations/:id/diagnosis` 返回覆盖/定位分类与补量建议。
- `POST /v1/localizations/evaluate` 是无状态评估入口（`{layout, page, localization, budget?}`），返回带 `localization` 报告的页面结果。
- `POST /v1/localization-qualifications` 提交 `{suite, maskPoints?}` 做定位适用条件校验：套件样本的页面可带 `localization`；完整定位时主路径中点映射与独立面积取证（`src/operator/warpForensics.ts`）对照计数、均值与判读；给定 `maskPoints` 时遮掉部分观测重算，遮掉后的安全确认只来自共同映射集合的稳健性，任何与真值不符的自动交付都计为 `unsafeConfirmations` 并阻止证明通过，保守保留为复核不算安全确认。`GET /v1/localization-qualifications/:certificate` 查询证明。
- `POST /v1/releases` 的激活报文可带 `localizationCertificate`；正式（live）批次中任一页带定位资料时，当前发布代必须引用通过且版式匹配的定位适用证明，否则返回 409。预览批次不受此限。定位页面的批次仍走 `/v1/runs` 与 `/v1/replays` 的同一接单和复算契约，复核队列与 `POST /v1/reviews` 对新增的 `localization`、`localization_budget` 原因同样有效。

## HTTP 工作流

创建请求接受 UTF-8 JSON。普通标识符使用 1 至 64 位英数字、下划线、点或连字符，首位为英数字。创建成功返回 HTTP 201，等价重试返回 HTTP 200，响应含 `data` 和 `replay`。参数不合格返回 422，状态冲突返回 409。请求体上限为 16 MiB。

| 入口 | 请求与结果 |
| --- | --- |
| `POST /v1/layouts` | 直接登记版式对象。可从 `fixtures/layout.json` 查看本地合成格式。 |
| `GET /v1/layouts/:id/:revision` | 查询不可变的指定修订。 |
| `POST /v1/suites` | 登记 `{id, layout:{id,revision}, samples:[{group,page,labels}]}`，每页每题给出 `{question,kind,marks}`。 |
| `GET /v1/suites/:id` | 查询校验集指纹、分组计数和真值计数。 |
| `POST /v1/qualifications` | 提交 `{suite,kernel}`；服务重算参考核、候选核和分组结果，返回证明。 |
| `GET /v1/qualifications/:certificate` | 查看已保存的校验结果与失败原因。 |
| `POST /v1/releases` | 提交 `{layout,generation,certificate}`，其中 `generation` 是当前发布代，首次为 0。 |
| `GET /v1/releases/:id?limit=20&before=2` | 按发布代逆序翻页，`before` 为排他的上界。 |
| `POST /v1/profiles` | 提交 `{layout:{id,revision},pages}` 比较各路径的工作量、临时表内存和判读证据。稀疏参考超预算时，差异字段为 `null`。 |
| `POST /v1/localizations/evaluate` | 无状态定位判读：`{layout:{id,revision},page,localization,budget?}`，返回带 `localization` 报告的页面结果；矛盾资料 422 `localization_contradiction`。 |
| `POST /v1/localizations` | 登记定位案例 `{id,layout,page,localization,budget?}`，绑定热图摘要并立即做可行性接纳；201/等价重试 200。 |
| `GET /v1/localizations` / `GET /v1/localizations/:id?version=n` | 列出案例；查询案例当前或历史定位版本的完整报告。 |
| `POST /v1/localizations/:id/observations` | 提交一组点的补测区间或编码器范围；只收紧不放宽，不相容补测 409 且原事实不变。 |
| `POST /v1/localizations/:id/analyze` | 用 `{version?,budget?}` 的更充足预算重新核查。 |
| `GET /v1/localizations/:id/diagnosis` | 返回低覆盖复核与定位不足的分类、分数包络和值得补量的区间建议。 |
| `POST /v1/localization-qualifications` | 提交 `{suite,maskPoints?}`，做完整定位面积取证对照与遮观测稳健性校验，返回定位适用证明。 |
| `GET /v1/localization-qualifications/:certificate` | 查询定位适用证明与失败原因。 |
| `POST /v1/runs` | 提交 `{id,mode,layout,pages}`。`preview` 用指定修订和可选 `kernel`，`live` 用版式标识和可选预期 `generation`。 |
| `GET /v1/runs/:id` | 查询批次固定的修订、发布代、原始判读计数和运行成本。 |
| `GET /v1/runs/:id/pages/:page` | 查询原始算子判读、覆盖计数和复核原因。 |
| `GET /v1/runs/:id/reviews?state=pending&offset=0&limit=20` | 查看在线批次的人工复核队列及合并确认后的判读计数。默认 `state=all`。 |
| `POST /v1/reviews` | 提交 `{run,page,question,reviewer,kind,marks,evidence}`。`evidence` 来自复核队列，标记选项依批次固定的版式确认。 |
| `POST /v1/replays` | 重送原请求，使用原版式、算子路径和预算重算，对照已保存结果。实际复算仍受当前服务预算约束。 |

校验集类别为 `clean`、`offset`、`masked`。只有覆盖三组及空白、标记、人工复核三种真值类别，逐题标签及算子证据都一致，证明才可发布。自动路径的证明需要在同一批校验样本上额外验证整页与条带路径。常用 `kernel` 值为 `auto`、`sparse`、`integral` 和 `striped`。

在线提交在写入账本时锁定发布代。重送相同批次标识及等价输入会读回原结果。标识重用但张量或条件变化时返回冲突。人工确认独立写入账本，保留当次算子原始判读；改版后仍依当次题目和选项确认。工作台记录校验张量、业务结果以及在线输入摘要，在线原始张量由调用方保留。审计复算须重新提供原始输入。

### 紧凑批次报文

`/v1/runs` 和 `/v1/replays` 也接受 `application/vnd.mark-heatmap.batch`。报文依次是 ASCII 魔数 `MHP1`、四字节小端无符号 JSON 头长度、UTF-8 JSON 头、逐页连续的四字节小端 IEEE 754 单精度像素。头与 JSON 批次请求字段保持一致，各页描述只带 `id`、`width`、`height`、`dx`、`dy`。头上限 32 KiB。约定比特模式 `0x7fc00000` 表示缺测，其他非有限值和尾部多余字节均会拒收。两种编码的等价热图共享批次输入摘要。

## 实现位置

- `src/operator/` 处理版式坐标、掩码证据、CPU 路径和业务判读；`localization.ts` 实现纵向映射约束空间、整页映射集合、面积加权形变取证与稳健判定，`warpForensics.ts` 是独立面积取证对照。
- `src/release/` 管理真值样本、跨路径核验及版本准入；`localizeVerify.ts` 管理定位适用条件的完整/遮观测校验。
- `src/workbench/` 管理批次锁定、证据复算、人工确认与账本恢复；`localizations.ts` 管理定位案例、版本与只收紧的补测合并。
- `src/transport/` 提供本地服务和二进制协议解码。
- `tests/operator/` 用独立逐像素参考校验计数和数值语义（含 `localization.test.ts` 的形变映射、矛盾/不足、预算与分母契约）。`tests/workflow/` 覆盖版本并发、拒绝路径、重启、两种客户端格式、实际服务入口，以及 `localization.test.ts` 的定位账本、补测、定位校验、发布门与 HTTP 路由。
