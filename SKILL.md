---
name: credit-report
description: 对公授信调查报告撰写技能（通用版）。弹出本地交互页面收集业务概况、客户材料文件夹、报告模板和各板块撰写要求；文件夹/模板通过弹窗选择，模板选填；扫描材料缺口并请客户经理确认；调度 16 个板块子智能体撰写草稿；合并生成最终 Word/Markdown 调查报告；内置一键演示示例与教案模式；支持版本检查与 GitHub 自动更新。当用户要求撰写、续写、修改或重跑对公授信调查报告时使用。
---

# 对公授信调查报告智能体技能（通用版）

本技能是“授信报告总控”及全部板块子智能体的共用操作规程与工具集，**不绑定任何特定 AI 客户端**：只要运行环境支持读取技能（SKILL.md）、执行本地 Shell 命令、并可调用子智能体（或由主对话顺序执行），即可使用。所有命令均在**工作区根目录**下执行（下文 `<skill>` 指**本技能所在目录**，即放置 `SKILL.md` 的目录；`<task>` 指 `工作底稿/<runId>/任务包.json`）。

## 0. 怎么调用（任意项目通用）

- **推荐：用户级技能**。把整个 `credit-report` 技能目录安装到所用 AI 助手的 skills 目录（如 `~/.codebuddy/skills/credit-report`、`~/.claude/skills/credit-report` 或项目内 skills 目录，具体以客户端约定为准）。技能自包含：规程、总控指令（`references/orchestrator.md`）、16 份板块提示词（`references/agents/`）、配置、脚本、模板、演示示例全在目录内。**不需要**复制任何 `.codebuddy/agents`、`.codebuddy/manual-agents` 或设置文件。
- **技能被主对话加载后：你就是“授信报告总控”**。先执行版本检查（见 §0.2），再读取 `references/orchestrator.md` 并严格按其执行。
- **子智能体调用方式**：
  1. 若当前客户端提供子智能体工具（常见名 `Agent` / `Task` / `subagent`），优先用 `general-purpose`（或等效通用子智能体）类型运行：总控读取 `<skill>/references/agents/<agent>.md` 全文，连同完整任务书一起作为 prompt 传入。
  2. 若当前客户端不支持子智能体工具，则降级为**顺序撰写模式**：由主对话依次读取每个 `references/agents/<agent>.md` 作为角色提示词，按任务书逐个写入草稿文件（每批仍可按 4 个一组在单个回复中完成），其余流程、文件路径与校验不变。
- **模型选择**：交互页面支持为总控/默认子智能体/每个板块选择模型，可选列表来自 `<skill>/config/models.json` 的 `availableModels`（通用配置，已内置常用模型，不读取任何客户端私有文件）；页面下拉框末尾有“＋ 自定义模型 ID…”可手动输入其他模型 ID；默认“跟随当前会话模型（inherit）”。

### 0.1 版本检查与自动更新（启动时执行一次）

```bash
node "<skill>/scripts/check-update.mjs"
```

- 读取本地 `<skill>/VERSION` 与 `<skill>/config/update.json` 中配置的 GitHub 仓库，远程版本更高且 `autoUpdate=true` 时自动拉取覆盖技能目录（保留本地 `config/models.json`）。
- 输出 `UPDATE_STATUS=up_to_date | update_available | updated | not_configured | disabled | error`。不阻塞主流程：失败或未配置仓库时继续按当前版本工作。
- 仅在 `up_to_date` / `not_configured` / `disabled` 时静默继续；若 `updated`，先向用户说明“技能已从 vX 更新到 vY”，并重新读取 `<skill>/SKILL.md` 与 `references/orchestrator.md` 后再继续；若 `update_available`（仅检查模式），提示用户可运行 `node "<skill>/scripts/check-update.mjs" --force` 更新。
- 用户明确要求“检查技能更新/更新技能”时同样运行该脚本（`--check` 仅检查，`--force` 强制拉取）。

### 0.2 模型分配（页面选择，通用）

- 交互页面步骤 3 顶部“模型配置”为可选功能，可选模型来自 `<skill>/config/models.json`。提交后写入任务包 `models` 字段并生成 `工作底稿/<runId>/模型分配.md`：
  - `models.orchestrator`：`inherit` 或模型 ID（仅记录）。
  - `models.defaultSubagent`：`inherit` 或模型 ID。
  - `models.agents[模块ID]`：`""`（未单独指定，使用 `defaultSubagent`）｜`inherit`（跟随当前会话模型）｜模型 ID。
- **派发时解析**：某模块传给子智能体的 `model` = `models.agents[模块ID]` 非空值 → 否则 `models.defaultSubagent` → 否则 `"inherit"`。若子智能体工具不支持 `model` 参数，忽略之并使用默认；若所选模型不可用导致报错，改用 `inherit` 重试一次并在汇报中说明。
- 如需增删可选模型列表：编辑 `<skill>/config/models.json` 的 `availableModels`（例如 `["model-a","model-b"]` 或 `[{"id":"model-a","name":"模型 A"}]`），刷新交互页面即可；也可直接在页面模型下拉框选择“＋ 自定义模型 ID…”输入任意合法模型 ID（字母数字及 `. _ : / @ + -`），同样会写入任务包。

## 1. 文件与数据契约

| 路径 | 作用 |
|---|---|
| `<skill>/VERSION` | 技能版本号（语义化版本，自动更新比对基准） |
| `<skill>/config/modules.json` | 15 章、16 个撰写单元、智能体名、默认要求、主要参考文件夹、适用条件、草稿路径 |
| `<skill>/config/checklist-dirs.json` | 材料清单 74 个标准目录 |
| `<skill>/config/models.json` | 可选模型列表 `availableModels` 与新建任务默认模型分配 |
| `<skill>/config/demo.json` | 演示示例配置（虚构业务概况、16 个板块示例要求、演示材料文件清单） |
| `<skill>/config/update.json` | GitHub 仓库地址、分支、自动更新开关 |
| `<skill>/templates/` | 原始模板：`模版.docx`（同时作为**技能内置默认模板**）、`项目现金流覆盖测算.xlsx`、`流动资金贷款额度测算表.xls`、`流动资金贷款现金流覆盖测算.xlsx`（只读，不修改） |
| `<skill>/scripts/form-server.mjs` | 本地交互表单服务：提交后生成任务包与输出/底稿目录；提供 `/api/models`、`/api/fs/list`（文件夹浏览）、`/api/pick-folder`、`/api/pick-file`（系统选择框）、`/api/demo/materials`（一键生成演示材料）、`/api/checklist-package.zip`、`/api/make-folders` 等 |
| `<skill>/scripts/form-status.mjs` | 读取当前表单会话并检测服务是否存活（JSON 输出），避免复用已失效的会话 |
| `<skill>/scripts/open-browser.mjs` | 跨平台尝试打开默认浏览器显示交互页面（失败时提示手动访问网址） |
| `<skill>/scripts/wait-submit.mjs` | 等待表单提交，打印 `TASK_FILE / RUN_ID / TASK_ID / REVISION / CHANGED_SCOPE`；会话服务已失效时返回退出码 3 |
| `<skill>/scripts/scan-materials.mjs` | 材料扫描与缺口计算（模板为空时回退内置模板） |
| `<skill>/scripts/extract-text.mjs` | 抽取 `.docx/.xlsx/.xls/.pdf/.txt/.md` 文本（`--out` 保存到证据目录） |
| `<skill>/scripts/build-report.mjs` | 读取任务包与各单元草稿，生成最终 `.md/.docx` 和 `生成校验.json` |
| `<skill>/scripts/check-update.mjs` | 版本检查与 GitHub 自动更新 |
| `<skill>/scripts/local-models.mjs` | 读取 `config/models.json` 的可选模型配置（通用，不扫描客户端私有文件） |
| `<skill>/scripts/xls-reader.mjs`、`zip-util.mjs` | 无第三方依赖的 `.xls` 解析与 ZIP/OOXML 读写 |
| `工作底稿/.session/current.json` | 当前表单会话状态：`waiting` 或 `submitted`，含 `formUrl/taskFile/runId/revision/changedScope/sessionId/pid/version` |
| `工作底稿/.session/latest.json` | 最近一次成功提交的任务 |
| `工作底稿/<runId>/` | 任务包、材料清单、模块撰写要求、模型分配、状态、模板副本、测算模板副本、`草稿/`、`证据/`、`质检/`、`测算/` |
| `输出结果/<runId>/` | 最终报告 `.docx`、`.md` 及测算附件 |
| `演示素材/演示客户材料/` | “一键准备演示材料”生成的虚构演示材料（仅演示/教学用） |

`任务包.json` 关键字段：`taskId, runId, revision, mode(new/edit), changedScope(ALL | NONE | [模块ID]), business{...}, paths{effectiveMaterialBase, materialRoot, templatePath, templateSource, workDir, draftDir, evidenceDir, calcDir, qcDir, outputDir, finalDocx, finalMd, taskFile}, modules[{id, cardTitle, agent, enabled, applicable, confirm, requirement, primaryFolders, relatedFolders, folders[], folderWarnings[], draftFile}], confirmations, models{...}, materialScan`。

`confirm` 取值：空（无缺口）｜`missing_continue`（确认缺失，按现有材料写并标【待补充】）｜`not_applicable`（确认该方向不适用）｜`supplement_later`（暂不撰写，成稿保留【待补充】）。

## 2. 标准流程

### 步骤 0：确定新建还是修改

- 用户要写**新的**报告/换客户/换材料 → 新建（不加 `--edit`）。
- 用户要修改**上次任务**的撰写要求或业务概况 → 修改，加 `--edit latest`（或指定任务包路径 `--edit "<路径>"`）。修改前确认 `工作底稿/.session/latest.json` 存在；不存在则按新建处理并告知用户。
- 仅需按现有草稿重新生成 Word/Markdown → 直接跳到步骤 6。
- 意图不明确时问一句“是新建任务，还是修改最近一次任务？”。

### 步骤 1：检查会话并弹出交互页面

先检测是否已有**存活且正在等待**的表单会话：

```bash
node "<skill>/scripts/form-status.mjs" --workspace "<工作区绝对路径>"
```

- 若输出 `status=waiting && alive=true && ageMin <= 15`：不重启服务，直接使用其 `formUrl`，跳到步骤 2 等待提交。
- 否则（无会话/超时/服务已失效/已提交）启动新表单（**后台运行**，不要加 `--no-exit`，提交后服务会自动退出）：

```bash
# 新建
node "<skill>/scripts/form-server.mjs" --workspace "<工作区绝对路径>" --port 4173 --open
# 修改（预填最近一次任务）
node "<skill>/scripts/form-server.mjs" --workspace "<工作区绝对路径>" --port 4173 --edit latest --open
```

启动后等待约 1 秒，读取 `工作底稿/.session/current.json` 的 `formUrl`（端口被占用时会自动递增），并用健康检查确认服务可访问；然后在回复中把该网址告诉用户。为确保页面能弹出，再执行一次：

```bash
node "<skill>/scripts/open-browser.mjs" "<formUrl>"
```

若仍未弹出，明确提示用户在浏览器中手动访问该网址。页面步骤 2 支持“选择文件夹”弹窗（页内文件夹选择器 + 系统选择框）与“一键准备演示材料”。

### 步骤 2：等待提交

**前台**运行（`timeout` 设为 600000 毫秒）：

```bash
node "<skill>/scripts/wait-submit.mjs" --workspace "<工作区绝对路径>" --timeout 580
```

- 成功（退出码 0）：输出 `TASK_FILE=...`、`CHANGED_SCOPE=...` 等，进入步骤 3。
- 会话服务失效（退出码 3，输出 `FORM_DEAD=1`）：重新执行步骤 1 启动表单。
- 超时（退出码 2）：告诉用户“交互页面仍在运行：<formUrl>，请在页面填写并提交后回复‘已提交’”。用户回复后**先执行步骤 1 的 form-status**：若 `status=submitted` 直接进入步骤 3；若仍 `waiting && alive=true`，再次执行步骤 2（不要重启服务）；若服务已不在，重新执行步骤 1 并说明。

### 步骤 3：读取提交结果

```bash
node -e "const fs=require('fs');const s=JSON.parse(fs.readFileSync('工作底稿/.session/current.json','utf8'));if(s.status!=='submitted'){console.log('NOT_SUBMITTED',s.status);process.exit(1)}const t=JSON.parse(fs.readFileSync(s.taskFile,'utf8'));console.log(JSON.stringify({taskFile:s.taskFile,taskId:t.taskId,runId:t.runId,revision:t.revision,mode:t.mode,changedScope:t.changedScope,models:t.models,paths:t.paths,confirmations:t.confirmations,modules:t.modules.map(m=>({id:m.id,title:m.cardTitle,agent:m.agent,enabled:m.enabled,applicable:m.applicable,confirm:m.confirm,reqEdited:m.requirementEdited,draftFile:m.draftFile}))},null,2))"
```

再阅读 `工作底稿/<runId>/材料清单.md`（全部文件、各板块主要文件夹状态）与 `模块撰写要求.md`（最终有效要求）。

### 步骤 4：确定本轮要撰写的模块

对每个 `enabled && applicable` 且 `confirm !== 'supplement_later'` 的模块：

- 新建或 `changedScope` 含 `ALL` → 全部派发。
- `changedScope` 为模块 ID 数组 → 派发列出的模块，以及“已启用、适用、但草稿文件不存在”的模块；其余已有草稿保持不动。联动重跑：
  - `sec01` 或 `sec08` 变化 → 补跑 `sec11`；`sec11` 变化 → 补跑 `sec10、sec12、sec14、sec15`；
  - `sec10`、`sec12`、`sec13`、`sec14` 任一变化 → 补跑 `sec15`（以方案口径与风险判断一致）。
- `changedScope` 为 `["NONE"]` → 不派发，直接进入步骤 6 重新汇总成稿，并告知用户未检测到变更。

不派发：未启用、`applicable=false`、`confirm=supplement_later` 的模块（`build-report.mjs` 会自动生成“不适用/未启用/待补充”占位说明）。

缺口处理：`confirm=missing_continue` 的模块照常派发，但子智能体必须在缺失处写【待补充/待核实】，不能编造；`not_applicable` 视为不适用；`supplement_later` 不派发。任何情况下都不得绕过客户经理在表单中的确认。

### 步骤 5：派发子智能体

若客户端提供子智能体工具：先用 Read 读取 `<skill>/references/agents/<agent>.md` 全文，再把“角色提示词全文 + 下方完整任务书”作为子智能体 prompt 传入（子智能体不继承主对话上下文）；`model` 按 §0.2 解析（默认 `"inherit"`，工具不支持则不传）。若客户端不支持子智能体，则按顺序逐个板块，以“角色提示词全文 + 任务书”为指令直接撰写并写入草稿文件。

任务书必须完整：

```text
【授信报告任务包】
工作区：<绝对路径>
技能目录：<skill 绝对路径>
角色提示词：<skill>/references/agents/<agent>.md（使用子智能体时其全文已附在本任务书之前）
任务包：<taskFile 绝对路径>
任务编号：<taskId>；轮次版本：v<revision>；模式：<new/edit>；变更范围：<ALL/IDs/NONE>
本模块：<id> <cardTitle>
负责智能体：<agent>
草稿输出：<workDir>/<draftFile>（必须写入此路径）
证据目录：<workDir>/证据/<id>/
材料根目录：<paths.effectiveMaterialBase 或 paths.materialRoot>
工作底稿：<workDir>
本次要求：以任务包 modules[id].requirement 与 模块撰写要求.md 为准（客户经理可能在页面中改过默认要求）。
缺口确认：<confirm 或 无>
先阅读 SKILL.md 与 references/writing-rules.md，读取任务包中本模块的 requirement、主要/关联文件夹与文件清单后开始。
```

| 模块 | 智能体名 | 草稿 | 适用条件 |
|---|---|---|---|
| sec01 | `credit-sec01-overview` | `草稿/01_业务概况.md` | 固定 |
| sec02 | `credit-sec02-profile` | `草稿/02_申请人基本信息.md` | 固定 |
| sec03 | `credit-sec03-operations` | `草稿/03_经营情况分析.md` | 固定 |
| sec04 | `credit-sec04-management` | `草稿/04_管理能力分析.md` | 固定 |
| sec05 | `credit-sec05-financials` | `草稿/05_财务分析.md` | 固定 |
| sec06a | `credit-sec06-collateral` | `草稿/06A_抵押方式.md` | 担保方式含“抵押” |
| sec06b | `credit-sec06-guarantor` | `草稿/06B_保证方式.md` | 担保方式含“保证” |
| sec07 | `credit-sec07-rating` | `草稿/07_信用评级与授信限额.md` | 固定 |
| sec08 | `credit-sec08-purpose` | `草稿/08_授信申请用途.md` | 固定（流贷须做额度测算） |
| sec09 | `credit-sec09-project` | `草稿/09_项目情况.md` | 房地产开发贷款/其他类项目贷款 |
| sec10 | `credit-sec10-repayment` | `草稿/10_还款来源和还款能力分析.md` | 固定 |
| sec11 | `credit-sec11-scheme` | `草稿/11_授信方案制定.md` | 固定 |
| sec12 | `credit-sec12-conditions` | `草稿/12_前提条件和贷后监控要求.md` | 固定 |
| sec13 | `credit-sec13-risk` | `草稿/13_风险分析和控制措施.md` | 固定 |
| sec14 | `credit-sec14-benefits` | `草稿/14_综合效益分析.md` | 固定 |
| sec15 | `credit-sec15-conclusion` | `草稿/15_调查结论和意见.md` | 固定 |

派发批次（每批并行不超过 4 个，降低超时风险；顺序模式同样按此分批）：
1. 基础批次：`sec01–sec05`，再 `sec06a/sec06b/sec07/sec08/sec09`（仅本轮需重跑且适用的）。
2. 方案批次：`sec10、sec11、sec12、sec13、sec14`（本轮需重跑的）。
3. 收口批次：`sec15`（须在 `sec10–sec14` 最新草稿完成后派发）。

任一子智能体失败/未写出草稿：可重试一次；仍失败则记录失败模块与原因，不要伪造草稿，继续汇总并在最终回复中明确列出缺失板块，建议重试或补写。

### 步骤 6：汇总成稿与校验

```bash
node "<skill>/scripts/build-report.mjs" --task "<taskFile 绝对路径>"
```

读取 `工作底稿/<runId>/生成校验.json`，检查：`sectionCount=15`、`missingOrEmptySections`、`placeholderCounts`、最终 `.docx` 字节数。随后向用户汇报：

1. 最终报告：`输出结果/<runId>/<简称>-对公授信调查报告.docx`（同时有同名 `.md`）；用编辑器打开检查表格、标题和红字高亮占位符。
2. 任务编号、版本 `v<revision>`、处理范围（`changedScope` 及联动重跑模块）。
3. 本轮实际生成/跳过的板块列表；模型分配简述。
4. 仍为【待补充/待核实/待确认】的事项清单（从 `生成校验.json` 的 `placeholderCounts` 和各子智能体返回的“需确认事项”整理），提示需客户经理人工核实补充。
5. 重要提醒：不得把未验证的草稿说成已核实结论；本报告不替代有权审批机构意见。

## 3. 交互页面要点（客户经理视角）

1. **步骤 1 业务概况**：填写/核对业务要素。提供“**填入演示示例**”按钮，一键填入 `config/demo.json` 中的虚构业务数据（仅演示/教学）。
2. **步骤 2 材料与模板**：
   - 点击“**选择文件夹**”弹出文件夹选择窗口（页内目录浏览器；窗口右上角“系统选择框”可调用操作系统原生对话框），无需手动输入路径；也支持直接粘贴路径。
   - **模板为选填**：不选择时自动使用技能内置模板 `templates/模版.docx`；也可点击“选择模板”选择外部 `.docx`（只读复制，不改原文件），或点击“改用内置模板”。
   - “**一键准备演示材料**”会在工作区生成虚构演示客户材料（74 个标准文件夹 + 示例文件）并自动填入、扫描，适合教学演示。
   - 保留“空白客户材料文件夹包”：可下载 ZIP 或在本机一键创建 74 个标准文件夹（支持弹窗选择创建位置）。
3. **步骤 3 分板块撰写要求**：每个模块卡片提供“**填入示例**”按钮（一键写入“默认要求 + 演示补充示例”），工具栏提供“**全部填入示例**”与“恢复默认要求”；顶部“模型配置（可选）”用于读取 `config/models.json` 中的可选模型并为各板块指定模型。
4. **步骤 4 确认并提交**：展示业务概况、路径、板块、模型与目录预览；材料缺口逐项确认（材料缺失继续 / 方向不适用 / 暂缓撰写）；提交后返回任务编号与路径。

## 4. 修改重跑（`--edit`）要点

- 表单以 `--edit latest`（或指定任务包路径）启动时会预填历史任务；提交后 `revision` 递增，旧任务包保存为 `任务包.rev<旧版本>.json`，`工作底稿/.session/revision-log.jsonl` 追加记录，最终报告覆盖输出目录同名文件。
- `changedScope`：`["ALL"]`（业务概况/材料路径/模板变化，或勾选全量重跑）、`["NONE"]`（无变化）、变更模块 ID 数组（仅模块开关或要求文字变化）。
- 修改后务必把 `changedScope`（含联动模块）告知用户，避免误以为全部板块都重写了。
- 仅修改模型分配（`models`）不计入 `changedScope`：会更新任务包与 `模型分配.md`，但默认按 `NONE` 处理、不自动重跑草稿；如需按新模型重写，请勾选“本次修改后全量重跑所有已启用板块”。

## 5. 硬性边界（所有智能体必须遵守）

详见 `references/writing-rules.md`，核心：
- **只依据客户提供的材料与任务包业务概况**；主要参考文件夹只是主要方向，必须通盘查看其他文件夹；不得引用清单外材料、公开记忆或模板中的其他客户示例。
- 材料缺失或相互矛盾：留空并写【待补充/待核实/待确认】，不得编造、外推、用模板示例数字填充。
- 子智能体只写自己模块的草稿到规定路径；不得修改 `任务包.json`、原始材料、原始模板或其他模块草稿。
- 旧版 `.doc` 无法解析时在草稿/证据说明中标注“旧版 .doc，需人工核验”，不得猜测内容；扫描件/PDF 无可提取文本同理。
- 演示示例数据（`config/demo.json`、`演示素材/`）全部为虚构，仅用于功能演示与教学；演示任务生成的内容不得当作真实授信结论或正式上报。

## 6. 常见故障处理

| 现象 | 处理 |
|---|---|
| 交互页面未自动弹出 | 先确认 `form-status.mjs` 显示 `alive=true`；运行 `open-browser.mjs "<formUrl>"` 再试；仍不出来时把 `formUrl` 明确告诉用户手动访问 |
| `wait-submit` 退出码 3（`FORM_DEAD=1`） | 之前等待的表单服务已失效，重新执行步骤 1 启动新表单 |
| `wait-submit` 退出码 2 | 页面仍在运行，告诉用户网址；用户回复已提交后再读 `current.json` 或继续等待，勿重启服务 |
| 表单提交返回校验错误 | 读取 `current.json` 确认仍是 `waiting`，根据错误在对话中告知用户缺项，请其回页面修正；不要伪造任务包 |
| `EADDRINUSE` / 端口变化 | 服务自动换端口并写入 `current.json.formUrl`，以该地址为准 |
| 需要修改但无 `latest.json` | 告知用户无历史任务，改按新建流程 |
| 子智能体缺少 `.doc`/PDF 文本 | 在草稿标注【待核实】，并在证据目录写说明；不阻断其他可写内容 |
| 页面“选择文件夹”弹窗打不开 | 刷新页面；页内选择器不依赖系统弹窗；也可在“系统选择框”按钮重试或手动粘贴路径 |
| build 报错 | 先看 stderr 与 `生成校验.json`；检查草稿路径是否正确、是否误删任务包/配置 |
| 自动更新失败 | 不影响使用；查看 `check-update.mjs` 输出中的 `UPDATE_MESSAGE`（常见原因：离线、仓库地址未配置、git 不可用） |
