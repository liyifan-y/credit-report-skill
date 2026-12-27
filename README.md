# Credit Report Skill · 对公授信调查报告智能体技能（通用版）

一个可跨 AI 助手使用的 **Agent Skill**：通过本地交互页面收集业务概况、客户材料文件夹、报告模板和各板块撰写要求，调度 16 个板块子智能体（或主对话顺序撰写）依据客户材料生成 15 章对公授信调查报告，输出 Word / Markdown，并支持缺口确认、增量重跑、教学演示与 GitHub 自动更新。

> 仅依据客户提供的材料与页面填写的业务概况撰写；缺失处保留【待补充/待核实/待确认】标记，不编造数据。生成结果不替代有权审批机构意见。

## 特性

- **零第三方依赖**：仅使用 Node.js 18+ 内置模块，无需 `npm install`。
- **通用、不绑定客户端**：不读取任何 AI 客户端的私有配置或安装目录；模型列表由技能内 `config/models.json` 自行配置（已内置常用模型，页面下拉框支持选择模型或“＋ 自定义模型 ID…”手动输入，也可全部跟随当前会话模型）。兼容子智能体工具（Agent/Task/subagent）与不支持子智能体时的顺序撰写降级模式。
- **文件夹弹窗选择**：步骤 2 点击“选择文件夹/选择模板”弹出选择窗口（页内目录浏览器 + 可选操作系统原生选择框），不需要手动输入路径。
- **模板选填**：不选模板时自动使用技能内置模板 `templates/模版.docx`。
- **材料扫描与缺口确认**：74 个标准清单目录覆盖统计、各板块主要参考文件夹状态、缺口逐项确认（缺失继续/不适用/暂缓撰写）；可下载空白文件夹包 ZIP 或一键在本机创建。
- **16 板块协同**：15 章、16 个撰写单元，独立角色提示词（`references/agents/`），支持按板块自定义要求与启用/停用。
- **修改与增量重跑**：`--edit latest` 预填历史任务，自动比较变更范围并联动重跑依赖章节。
- **教学演示模式**：每板块“填入示例”、步骤 1“填入演示示例”、步骤 2“一键准备演示材料”，几秒钟完成演示环境搭建（全部为虚构数据）。
- **版本检查与自动更新**：启动时对比 GitHub 仓库 `VERSION`，如非最新版自动拉取更新（保留本地模型配置）。

## 安装

1. 将整个 `credit-report` 目录复制到你所使用 AI 助手的 skills 目录（不同客户端路径不同，例如 `~/.codebuddy/skills/credit-report`、`~/.claude/skills/credit-report`，或项目内的 skills 目录）。
2. 确保本机已安装 Node.js 18+。
3. 在任意项目中对该助手说：`用 credit-report 技能帮我撰写对公授信调查报告`。

## 使用流程

1. 技能加载后，主对话扮演“授信报告总控”，先检查版本，再后台启动本地表单服务 `http://127.0.0.1:4173/` 并尝试自动打开浏览器；未弹出时手动复制网址访问。
2. 页面四步：业务概况 → 材料与模板 → 分板块撰写要求（含可选模型配置）→ 确认并提交。
3. 提交后回到对话回复“已提交”，总控读取任务包并调度各板块撰写草稿，最后合并生成：
   - `输出结果/<客户简称>-<日期>/<客户简称>-对公授信调查报告.docx`（及同名 `.md`）
   - `工作底稿/<客户简称>-<日期>/`（任务包、材料清单、各板块草稿、证据、测算、校验报告等）
4. 修改：对助手说“修改上次报告的要求”，表单以 `--edit latest` 预填上一次任务。

## 演示 / 教学

1. 步骤 1 点击“填入演示示例”；步骤 2 点击“一键准备演示材料”（自动生成虚构的演示客户材料并扫描）。
2. 步骤 3 可点击“全部填入示例”或单个板块的“填入示例”；步骤 4 确认并提交。
3. 演示数据来自 `config/demo.json`，全部为虚构，仅用于功能演示与教学，不得用于真实授信业务。

## 自动更新

- 版本记录在 `VERSION`，仓库地址在 `config/update.json`。
- 启动时总控执行 `node scripts/check-update.mjs`：远程版本更新且 `autoUpdate=true` 时自动拉取覆盖技能文件（保留 `config/models.json`）。
- 网络适配：自动识别 Windows 系统代理与 `HTTPS_PROXY` 环境变量，版本文件按 `raw.githubusercontent.com` → `cdn.jsdelivr.net` → `api.github.com` 顺序回退；下载按 `git clone` → `codeload` ZIP → API tarball 回退，任一通道可用即可完成更新。
- 手动命令：
  ```bash
  node scripts/check-update.mjs --check   # 仅检查
  node scripts/check-update.mjs --force   # 强制更新
  ```

## 目录结构

```
credit-report/
├── SKILL.md                     # 技能入口与总控操作规程
├── VERSION                      # 技能版本
├── README.md
├── config/
│   ├── modules.json             # 15 章 / 16 单元配置与默认撰写要求
│   ├── checklist-dirs.json      # 74 个标准材料目录
│   ├── models.json              # 可选模型列表与默认模型分配
│   ├── demo.json                # 演示示例数据
│   └── update.json              # GitHub 仓库地址与更新开关
├── public/                      # 本地交互页面（HTML/CSS/JS）
├── references/
│   ├── orchestrator.md          # 总控执行指令
│   ├── writing-rules.md         # 全部智能体通用撰写规则
│   ├── 使用说明.md
│   └── agents/                  # 16 个板块角色提示词
├── scripts/
│   ├── form-server.mjs          # 本地表单服务
│   ├── form-status.mjs          # 会话健康检查
│   ├── open-browser.mjs         # 打开默认浏览器
│   ├── wait-submit.mjs          # 等待提交
│   ├── scan-materials.mjs       # 材料扫描
│   ├── extract-text.mjs         # 文档文本抽取
│   ├── build-report.mjs         # 生成最终 Word / Markdown 与校验
│   ├── check-update.mjs         # 版本检查与自动更新
│   ├── local-models.mjs         # 读取模型配置
│   ├── xls-reader.mjs / zip-util.mjs
└── templates/                   # 报告模板与三份测算附件（只读）
```

## 边界与免责

- 报告由智能体依据客户材料辅助撰写，带占位符或需确认事项须由客户经理核实补充后方可正式上报。
- 本技能不联网检索客户信息；仅版本检查/自动更新会访问配置的 GitHub 仓库。
