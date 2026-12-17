# FCL-Custom 统一资源中心 / 模组下载器规划

状态：规划文档（尚未实现全部功能）
目标分支：`ui-redesign`
范围：Android 版 FCL-Custom；不修改 `main`，不自动合并 PR。

## 1. 产品目标

把 Modrinth、CurseForge 与受支持的 GitHub Releases 统一到启动器内的资源中心。用户只需输入模组名称并选择目标实例，启动器负责跨来源搜索、版本/加载器筛选、依赖检查、批量下载、文件校验和安装。

首期以 Minecraft Java 模组（JAR）为主；材质包、光影、数据包和整合包沿用现有 FCL 对应资源流程，后续再统一体验。

## 2. 当前源码盘点（基于 ui-redesign 分支）

仓库已经包含相当一部分基础能力，不应重复造轮子：

- `com.tungsten.fclcore.mod.modrinth.ModrinthRemoteModRepository`：Modrinth 远程模组仓库实现。
- `com.tungsten.fclcore.mod.curse.CurseForgeRemoteModRepository`：CurseForge 远程模组仓库实现；代码通过应用资源配置 API Key。
- `RemoteModDownloadPage`：已有依赖展示与下载入口。
- `RemoteModRepository`、`RemoteMod`：已有远程项目、版本和依赖抽象。
- `DownloadProviders`：已有下载源候选机制。
- `ModrinthInstallTask` / `CurseInstallTask` 等：已有 Modrinth/CurseForge 整合包安装相关逻辑。

因此主要工作是整合现有来源和 UI、增强批量安装与依赖计划、补充 GitHub Releases 适配器，而不是重新实现 Modrinth/CurseForge 客户端。

## 3. 统一搜索体验

资源中心提供统一搜索框和来源筛选：

- 默认同时搜索 Modrinth 与 CurseForge；GitHub Releases 仅搜索明确支持的仓库/发布项目。
- 搜索结果标注来源、作者、下载量/更新时间（来源提供时）、项目类型。
- 支持筛选 Minecraft 版本、加载器（Fabric、Forge、NeoForge、Quilt、LiteLoader 等）、项目类型。
- 支持排序、分页、收藏、最近搜索。
- 合并重复结果时保留来源信息和原始项目链接，不将不同来源的项目错误合并。

## 4. 版本与加载器自动识别

优先从当前选中的 FCL 实例读取：

1. Minecraft 游戏版本。
2. 已安装的模组加载器及其版本。
3. Java 运行时/架构等必要环境信息。
4. 当前实例的 mods 目录。

默认筛选严格匹配游戏版本和加载器。无法确认兼容性的文件标记为“未验证”，不得静默当作兼容版本安装。用户可在详情页切换目标实例或手动覆盖筛选条件。

## 5. 依赖解析与安装计划

使用来源 API 返回的依赖元数据构建依赖图：

- 自动递归解析必需依赖。
- 可选依赖由用户勾选，嵌入依赖按来源语义处理。
- 不兼容/冲突依赖明确警告并阻止默认一键安装。
- 检测循环依赖、重复项目、版本冲突和加载器冲突。
- 生成安装计划清单，显示每个文件的来源、版本、大小、目标路径和依赖关系。
- 批量安装前展示最终清单，用户确认后开始下载。

不能假定所有平台的依赖语义完全一致；每个来源适配器必须把平台字段映射到统一依赖模型，并保留原始类型。

## 6. GitHub Releases 来源适配

GitHub Releases 不等同于专门的 Minecraft 模组目录，不能把所有 Release 附件都当作模组。

首期采取安全的显式来源模式：

- 只搜索/读取配置过的可信仓库，或用户提供的 GitHub 仓库 URL。
- 读取公开 Release、tag、说明和附件列表。
- 仅在附件名称/元数据符合 JAR 规则且项目明确声明支持目标 Minecraft/加载器时列为候选。
- 对缺少兼容性元数据的附件标记“需人工确认”。
- 不自动执行仓库脚本、不安装 APK/EXE、不运行下载文件。
- 遵守 GitHub API 限流；公开读取优先匿名，只有确实需要更高限额时才由用户自行授权。

## 7. 下载、校验与安全安装

- 下载到实例外的临时目录，下载完成后再进入安装阶段。
- 优先验证平台提供的 SHA-512/SHA-1 等摘要；GitHub 资产若没有可信摘要，则计算本地 SHA-256 并标注为“本地计算，非发布者签名证明”。
- 校验文件大小、HTTP 状态、JAR/ZIP 结构；不把哈希校验误称为恶意软件扫描。
- 安装前检查目标目录、重复文件名和覆盖冲突。
- 覆盖现有文件前提供备份/保留旧版本选项。
- 下载失败可重试/续传（服务器支持时）；单个文件失败不应导致已下载文件被静默安装。
- 安装完成后刷新 FCL 模组列表，并提供撤销/回滚入口。

## 8. UI 结构建议

资源中心增加“模组”主页面：

- 顶部：搜索框、当前实例、来源筛选。
- 筛选栏：Minecraft 版本、加载器、分类、排序。
- 结果列表：图标、名称、作者、来源标识、兼容性状态。
- 详情页：简介、版本列表、文件信息、依赖、来源链接。
- 批量安装页：依赖树、冲突提示、文件清单、总大小、确认安装。
- 下载队列：进度、速度、暂停/继续/重试、失败原因。
- 已安装页：来源、版本、更新检查、卸载/回滚。

遵循现有 FCL 页面体系和主题，不引入新的重型 UI 框架。

## 9. 实施阶段

### Phase 0：架构盘点与设计
- 复用现有 RemoteModRepository / RemoteMod / DownloadTask。
- 明确当前 Modrinth 与 CurseForge 单模组搜索、版本与依赖能力的覆盖范围。
- 定义 GitHub Release 适配器接口和统一安装计划模型。

### Phase 1：统一搜索 MVP
- 将 Modrinth、CurseForge 结果放入统一列表。
- 添加来源标识、游戏版本和加载器筛选。
- 保留现有详情与单模组下载流程。
- 完成单元测试和 Android 构建。

### Phase 2：批量依赖安装
- 依赖图、冲突检测、安装计划确认。
- 多文件下载队列、进度和失败重试。
- 文件摘要校验、临时目录和安全安装。

### Phase 3：GitHub Releases
- 用户指定仓库/可信仓库列表。
- Release/asset 解析、兼容性元数据和哈希校验。
- 无法确认兼容性的附件必须人工确认。

### Phase 4：体验完善
- 收藏、更新检查、批量更新、版本回滚。
- 网络错误、限流、无 API Key 等场景的清晰提示。
- 低内存/弱网络 Android 设备优化。

## 10. 验收标准

- 可以从统一入口搜索 Modrinth 和 CurseForge 模组。
- 当前实例的游戏版本/加载器可自动识别并用于筛选。
- 详情页能准确显示来源版本和依赖类型。
- 必需依赖可进入可审查的安装计划；冲突会阻止默认安装。
- 批量下载有独立进度和失败状态。
- 安装前完成摘要/文件结构校验，覆盖文件有明确确认与备份策略。
- GitHub Release 附件仅在兼容性可确认或用户明确确认后安装。
- 不需要用户为 Modrinth 的公开内容逐个登录；CurseForge API 按其官方授权和 API Key 条款使用。
- Android 真机上完成安装、启动和回滚测试。

## 11. 安全、隐私与合规

- 不绕过 CAPTCHA、登录墙、访问控制或平台限流。
- 不将 API Key、GitHub Token 或其他密钥写入仓库、日志或客户端明文资源。
- CurseForge 接口必须遵循其 API 使用条款；密钥配置方式需在实现阶段审查，不能把私有密钥硬编码进公开 APK。
- 对下载内容显示来源和原始项目链接。
- 遵守 FCL 项目 GPL-3.0 及各平台 API/内容分发规则。

## 12. 当前状态说明

本文件只记录产品和技术规划，不代表上述功能已经实现。下一步应先实现 Phase 1，并在每个阶段通过 GitHub Actions 与 Android 真机测试后再推进。


## Search-first resource center UI update (2026-12-10)

The resource center is being redesigned around a single Google-style search entry rather than the original FCL filter-column layout:

- One prominent in-app search field; no user-facing search-engine selector.
- Popular quick-search chips: Sodium, Iris Shaders, Create, JEI, Xaero's Minimap, Distant Horizons, EMF, ETF. Selecting a chip reuses the active resource type, version, loader, and existing repository search flow.
- Compact horizontal filters retain source, Minecraft version, loader (for mods), category, and sort controls.
- Search results occupy the full remaining width; existing result details, favorites, dependency resolution, and download/install callbacks remain the intended backend.
- Current code path aggregates Modrinth and CurseForge through FCL's existing repository abstractions. Bing web discovery and strict site/page filtering remain a separate follow-up implementation; they are not claimed as implemented by this UI change.

This UI change is a search-first presentation layer over existing FCL repository APIs. It does not yet add a Bing API or guarantee that all arbitrary web results are classified as mods.

## DeepSeek external AI search handoff (2026-12-13)

- The visible Bing web-search button in the download search row is replaced by a compact `AI` entry.
- Tapping it opens the official DeepSeek chat website through Android's external `ACTION_VIEW` browser intent; the launcher does not embed the chat page or any model.
- The current resource name is turned into a Chinese prompt for Minecraft Java mods, modpacks, resource packs, shaders, or worlds, then copied to the clipboard. The user pastes it into DeepSeek and can enable its own web-search mode there.
- No DeepSeek API key or paid developer API is required by this handoff. Availability and free-use limits are governed by DeepSeek's consumer website and account policy.
- DeepSeek's consumer website does not currently document a stable URL parameter for pre-filling a prompt, so the launcher deliberately avoids relying on an unverified query parameter.
- The in-app Modrinth / CurseForge repositories remain the actual resource search and download providers. The previous Bing button was a foreground web search link, not a background Bing search service; this replacement does not claim to add hidden Bing indexing or retrieval.
