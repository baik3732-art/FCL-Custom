# SYN AI Agent — implementation status (2026-12-27)

> **Superseded for the 1.3.11.3 Agent phase (2026-12-30):** This file records the earlier 1.3.9.x bounded assistant design and is retained as historical implementation context. Its old 4-round / 6-call and other planned limits are not the current Work Mode target. Use [SYN_AI_AGENT_2_PLAN.md](SYN_AI_AGENT_2_PLAN.md) and PR #30 for the current unified ChatGPT-like Agent direction: one ungrouped tool registry, shared reasoning configuration, no fixed Work Mode tool-call budget, and reversible multi-resource mod JAR editing (up to 32 text entries per JAR operation). Provider and Android OS limits still apply.


> Latest implementation: version 1.3.9.2 / versionCode 1392 on PR #29. The native AI chat now streams assistant text, reassembles streamed tool calls, offers a collapsed vertical plus menu, supports image/common-text attachments, and exposes a persistent deep-thinking toggle. Provider-specific thinking parameters are only sent for recognized model families. Actual Xishu gateway/model compatibility and HONOR Android 15 device validation remain outstanding until tested.

## Implemented in the current branch

- Native multi-turn chat UI replaces the old ChatGPT WebView shortcut.
- Uses the Xishu OpenAI-compatible `/chat/completions` endpoint and standard `tools` / `tool_calls` request loop.
- The connected model can be selected from the `/models` list; selection is stored using the existing local API settings.
- Tool allow-list currently contains:
  - `search_mods`: Mod, modpack, resource pack, shader pack and world search.
  - `list_mod_versions`: query actual file versions, Minecraft versions and loaders.
  - `open_resource_in_syn`: hand the selected project to the launcher's native details page.
  - `download_resource_file`: request a specific cached file version; SYN displays a native confirmation dialog and only submits it to the existing download queue after the user confirms.
- Default mod aggregation reuses the existing SYN source order: Modrinth first, MC百科's verified installable author-linked fallback second, CurseForge last.
- The agent can query versions and request a specific file download. The user must confirm in SYN's native dialog before the existing download callback submits it; checksum verification and install remain in the launcher. No arbitrary shell or filesystem tool is exposed to the model.
- Explicit local-mod diagnosis requests scan all configured FCL profiles and their real version run directories, normalize JAR metadata locally, then attach the inventory to one model completion without Tool Calling. Absolute file paths are not sent; ordinary online searches do not trigger scanning.
- Local-scan intent matching is isolated in `SynLocalModScanIntent` and regression-tested against natural Chinese prompts and ordinary online search wording.
- The locally generated scan inventory is now a dedicated system context immediately before the active user turn; the model is explicitly instructed to analyze the supplied data and not claim the launcher lacks local scanning.
- The chat shows a native scan summary (profile count, discovered mods directories, JAR count, unreadable count, storage-access state and per-profile directory discovery) even if the API request fails.
- The scan summary explicitly identifies the current application package and scope: configured profiles in this install, the shared FCL root and this package's private root. It does not claim access to another app's `Android/data` private directory; the Debug (`.debug`) and production package IDs have separate profile data.
- Before scanning, the code ensures `ConfigHolder` and `Profiles` are initialized.
- The API key remains encrypted locally through Android Keystore AES-GCM.

- Assistant completions use SSE when available, render content deltas in the existing native transcript, and reassemble streamed tool-call fragments before continuing the allow-listed tool loop. Gateways that reject streaming are retried once without the stream flag.
- The plus menu is collapsed by default and expands vertically above the composer as a normal layout child; it reduces the transcript viewport rather than overlaying messages.
- The plus menu exposes native photo and document pickers, a summary of built-in SYN tools, and a persistent deep-thinking toggle. Images are sent as image URL data parts; common text files are inlined. Unsupported binary files are rejected clearly.
- Deep-thinking request mapping: DeepSeek uses thinking.type=enabled plus reasoning_effort=high when enabled, and is explicitly set to thinking.type=disabled / reasoning_effort=none in standard mode because its API defaults to thinking; Qwen3/Qwen4/GLM-5 use enable_thinking=true when enabled; OpenAI o-series and GPT-5 use reasoning_effort=high. Unknown model IDs are not treated as supported.
- DeepSeek reasoning_content chunks are preserved only in API conversation messages for tool-round continuity and are not rendered as user-visible text. Attachment persistence strips image data so large Base64 payloads are not written to preferences.
- Photo attachments are limited to 5 MiB and common text attachments to 1 MiB.

## Not yet verified / not claimed

- The actual Xishu account/model must be tested for Chat Completions Tool Calling. A successful `/models` request does not guarantee the selected model accepts `tools`.
- The 1.3.8.9 CI artifact did compile, but the user's screenshot showed the model still denying local scan capability. The 1.3.9.0 follow-up specifically addresses that broken handoff; its CI run and ARM64 APK checks are pending.
- Real HONOR Android 15 validation must confirm the displayed scan summary shows the expected profiles, mods directories and JAR count.
- To inspect a production installation's package-private profile, the scan must run inside that same production package. An independently installed Debug APK cannot directly read it under Android's app-specific storage isolation.
- The native chat UI and result handoff must be tested on HONOR Android 15.
- Conversation history is persisted locally; verify resume behavior on device.
- The agent does not silently download or install. A selected version must be confirmed in SYN's native dialog before it enters the download queue.

---

# SYN Chat Assistant and Resource Agent Plan

**Status:** Planned implementation; not a release-ready feature  
**Target branch:** `work/syn-chat-agent-rebrand-plan-20261226`  
**Base:** API credential setup on PR #27

## Goal

Turn the Xishu API integration into a native, conversational SYN assistant. The assistant should support ordinary multi-turn chat and, when useful, call SYN's existing resource tools to search, inspect projects, compare versions and resolve dependencies. SYN—not the model—remains responsible for validating resources and carrying out downloads and installation.

This replaces the earlier PR #28 concept that only converted natural-language input into search keywords. That keyword-conversion implementation is not the target design and must not be merged as the final AI feature.

## Proposed user experience

- A native chat screen inside SYN, not a ChatGPT WebView and not a browser redirect.
- User and assistant message bubbles, a typing/thinking state, and visible tool-activity rows such as “Searching Modrinth” or “Checking versions”.
- Contextual follow-up questions: the assistant remembers the current conversation, so “only Fabric”, “what about 1.21.1?” and “does it need dependencies?” can refer to earlier turns.
- Each conversation remains separate; local history can be reopened and deleted.
- Search results are presented as structured resource cards with source, title, author, project ID, game-version compatibility and available version information.
- A result can be handed to SYN's existing detail/download/install flow. The final download action requires the user to confirm in SYN.

## Architecture

### 1. Native chat UI

Use the launcher's existing Android Activity/View/RecyclerView stack and theme components. Do not introduce a second UI framework or copy a complete chatbot application into the launcher. Keep the existing embedded ChatGPT web page separate; this feature is a SYN-native assistant powered by the configured API.

### 2. Xishu chat client

- Reuse the API key already encrypted with Android Keystore in `ApiKeyStore`.
- Use the configured model ID and Xishu's OpenAI-compatible Chat Completions endpoint.
- Support multi-turn `messages`, assistant `tool_calls`, and tool-result messages.
- Add clear handling for unsupported models, HTTP errors, timeouts, cancelled requests and malformed tool-call payloads.
- Keep API credentials out of logs, UI diagnostics, crash reports and Git history.
- Add a capability probe for tool calling. A successful `/models` request proves only that model discovery works; it does not prove that a particular model/account group supports tool calls.

### 3. Bounded Agent runtime

Implement a small in-app tool registry and ReAct-style loop rather than importing a large general-purpose agent framework:

1. Send the conversation and the allowed tool schemas to the model.
2. Parse the returned assistant message.
3. Validate every tool name and argument against a local allowlist and typed schema.
4. Execute only the matching SYN tool.
5. Add the tool result to the conversation as a `role: tool` message.
6. Ask the model to continue, until it returns a normal answer or a strict round/call limit is reached.

Initial guardrails:
- Maximum 4 tool rounds per user turn.
- Maximum 6 tool calls per user turn.
- Bound result counts and response sizes; return concise structured data rather than full HTML or large descriptions.
- No shell, arbitrary HTTP fetch, arbitrary URL download, file-system browsing or direct file writes exposed to the model.
- Tool errors are returned as structured failures; the agent may retry with a corrected query but cannot loop indefinitely.

### 4. Resource tools

Initial read-only tools:
- `search_resources`: search by resource type, keywords, Minecraft version, loader and source.
- `get_project_details`: retrieve a real project by source and project ID.
- `get_project_versions`: list compatible versions/files for a validated project.
- `get_version_dependencies`: inspect required/optional dependencies for a selected version.

Source rules:
- Modrinth and CurseForge use their existing SYN repository implementations and mirror/fallback logic where applicable.
- MC百科 is treated as an index/reference source, not a file host. Its page can be used to resolve a linked project on a supported download source; it must never be turned into a guessed download URL.
- Do not change the current API-key/access policy for CurseForge as part of the chat feature.
- Keep existing normal search available and independent of AI usage.

### 5. Native download handoff

The model may recommend a project/version, but the app must independently re-fetch or validate the project and file using the existing repository interfaces. It then presents a native confirmation action. Only the existing SYN download/install code may perform the transfer and installation. No model-supplied raw URL is accepted as a download target.

### 6. Conversation and token controls

- Store conversations locally; no server-side conversation history is required.
- Keep a bounded recent context window and provide a “new chat” action.
- Avoid resending unbounded history. Summarize or trim older turns only after tests prove references needed for follow-up searches are retained.
- Cap tool result payloads and allow the user to choose a lower-cost model manually.
- Ordinary resource search continues to use the normal search engine without calling the model. API usage occurs only inside the assistant chat.

## Reusable research

The Android projects [Synapse](https://github.com/cannibal3004/Synapse) and [Kortex](https://github.com/vijay-kartik/Kortex) demonstrate useful patterns: conversation management, streaming, tool activity in the transcript, a tool registry, bounded orchestration and approval gates. Their UI stacks do not match this launcher, so the implementation should reuse the patterns rather than transplant either app wholesale. No third-party source files are copied in this plan.

## Delivery phases

### Phase 0 — API compatibility gate
- Verify the selected Xishu model accepts Chat Completions with a `tools` array.
- Verify a response containing `tool_calls` can be parsed and a corresponding `role: tool` result can be sent back.
- Record model ID, endpoint shape and failure behavior without recording the user's API key.
- If the selected model cannot call tools, clearly report that and let the user choose another model; do not silently fall back to keyword-only pseudo-agent behavior.

### Phase 1 — Conversation MVP
- Build the native chat screen and local conversation state/history.
- Implement non-streaming multi-turn chat first for protocol compatibility; add SSE streaming after the basic flow is stable.
- Test send, cancel, retry, new conversation, resume and delete.

### Phase 2 — Read-only resource tools
- Add search, project details, compatible versions and dependency tools.
- Route through the existing repositories and normalize only the fields required by the chat UI.
- Add tests for argument validation, source routing, result limits, malformed responses and tool-loop termination.

### Phase 3 — Native download handoff
- Show validated resource/version cards in the conversation.
- Connect a confirmation action to SYN's existing detail/download/install path.
- Test that no arbitrary or model-invented download URL can reach the downloader.

### Phase 4 — Validation and cleanup
- Run focused JVM tests, existing search regression tests, ARM64 Debug build and APK contents checks.
- Verify the configured Xishu model on a real account and the target Android device.
- Remove temporary diagnostics before a clean release build.
- Do not merge/release until tool calling, resource search and the download handoff pass device validation.

## Acceptance criteria

- It behaves like a real multi-turn chat, not a one-shot search form.
- The assistant can autonomously call at least one real SYN resource tool, receive its output and explain the results.
- A failed/unsupported tool call cannot silently produce fabricated project IDs or download links.
- The user can explicitly confirm a result and complete the download through SYN's existing flow.
- Ordinary non-AI search does not consume API tokens.
- The API key remains locally encrypted and never appears in logs or the APK.
- The launcher is branded as **SYN** in the app label, splash and About copy.

## Branding and compatibility

- User-facing launcher name: **SYN**.
- Gradle root project name: **SYN**.
- Keep `applicationId = "com.tungsten.fcl"` and existing internal FCL package/class names for update-in-place compatibility.
- Keep the existing `Music/SYN 2IR` folder path during this rename so users' local music files are not stranded. A later folder migration, if ever needed, must support the old path.
