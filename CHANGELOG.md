## [1.3.12.9] - 2026-12-31

### 中文
- 修复自然语言砍树指令识别不完整：支持“我叫你去砍树”“我让你现在砍树”“你应该去砍树”“把附近的树砍掉”等常见表达。
- 明确区分祈使任务与“你会砍树吗 / 我不会砍树”等疑问或否定语句，避免把聊天误判为动作。
- 对明确砍树/收集原木指令优先走本地 gather_wood 执行器，不再依赖模型自行猜测动作类型。
- 补充自然语言回归测试，并升级至 1.3.12.9 / versionCode 13129。

### English
- Expand local natural-language parsing for tree-chopping requests, including indirect imperatives and common Chinese phrasing.
- Keep questions and negative statements from being misclassified as executable tasks.
- Route clear wood-gathering commands directly to the local gather_wood executor instead of relying on the model to infer the action.
- Add regression tests and bump to 1.3.12.9 / versionCode 13129.

---

## [1.3.12.8] - 2026-12-31

### 中文
- 为 Mineflayer 引擎补齐天然树识别与原木采集任务：检查树叶树冠、树干与土壤支撑，排除去皮装饰木和疑似大型木墙。
- 复用 mineflayer-collectblock 完成寻路、工具选择、破坏树干方块与掉落物拾取；通过背包原木实际增量验证结果，无法抵达的树会临时加入避让列表。
- 在游戏聊天中识别“砍树 / 去砍树 / 收集原木”等明确指令，本地直接启动任务，不额外消耗一次模型请求。
- 新加入世界时，如果背包原木少于 8 个且附近存在确认的天然树，自动开始有限的木材收集阶段；完成后再请求 AI 决定下一阶段。
- 扩展 AI 规划 schema、提示词、Android 任务校验及单元测试。
- 升级至 1.3.12.8 / versionCode 13128。

### English
- Add natural-tree detection and bounded log collection to the Mineflayer engine, checking canopy, trunk and soil support while excluding stripped decorative logs and suspicious large log clusters.
- Reuse mineflayer-collectblock for navigation, tool selection, digging and drop pickup; verify the actual inventory increase and temporarily avoid repeatedly unreachable trees.
- Route explicit in-game requests such as “chop trees” to the local executor without an LLM request.
- Start a bounded starter-wood task when fewer than eight logs are held and a nearby natural tree is confirmed.
- Extend the planner schema, prompt, Android validation and unit tests.
- Bump to 1.3.12.8 / versionCode 13128.

---

## [1.3.12.7] - 2026-12-31

### 中文
- 修复 Android 端 Mineflayer 自主引擎解压失败：将解压安全上限调整为 768 MiB，并在解压前检查 ZIP 展开体积和设备剩余空间。
- 保留 SHA-256 校验、ZIP 路径越界防护及解压过程中的实时体积上限检查。
- 升级至 1.3.12.7 / versionCode 13127。

### English
- Fix Android Mineflayer runtime extraction by raising the guarded expanded-size cap to 768 MiB and checking available storage before extraction.
- Preserve SHA-256 verification, ZIP path traversal protection and streaming size guards.
- Bump to 1.3.12.7 / versionCode 13127.

---

