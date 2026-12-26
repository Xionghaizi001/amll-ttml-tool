# 本地模型权重加载器与推理转发 Spec & 路线图

> **状态**：草案（Spec 阶段）——功能完成并通过验收后，再同步汇总到主文档（`goal.md`、`PLUGIN.md`、`docs/plugin-development-guide.md`）。
> **范围定位**：以 **Tauri 桌面端（Rust 后端）** 为设计重心，Web 端不作为优先目标；推理运行在 Rust 侧，编辑器本身仅负责本地模型权重管理、生命周期调度与请求转发，主要通过公开插件接口向外部 `trusted-js` 插件暴露能力。

---

## 1. 项目调研结论与现状约束

### 1.1 架构与工程门禁
- **双端技术栈**：React 19 + TypeScript + Vite 8 + Jotai + Radix UI + i18next，桌面端为 Tauri v2 (`2.13.0`) + Rust edition 2024。
- **强依赖边界**（`pnpm lint:boundaries` / `.dependency-cruiser.cjs` / `biome.json`）：
  - `src/kernel/`：纯接口与纯算法，禁止依赖浏览器全局对象（`window` / `fetch` / `globalThis` 等）或 Tauri API。
  - `src/application/`：业务编排层，依赖 `kernel` / `types` / `plugin-api`。
  - `src/platform/`：Web 与 Tauri 具体适配层。
  - `packages/plugin-api/` 与 `packages/plugin-sdk-js/`：插件公开契约与 SDK，需同步维护 `MockTrustedJsHost` 与宿主契约测试。
- **Rust 代码规范**：`src-tauri/Cargo.toml` 启用了 `clippy::pedantic` 与 `clippy::nursery` 告警，单元测试放在 `src-tauri/tests/unit/`，安全句柄与原子写模式可参考 `src-tauri/src/session_files.rs`。

### 1.2 现有能力对“模型权重与推理”的短板
1. **`files.local` 仅为临时会话态**：切文档、页面刷新、重选文件后即失效，无法持久化登记模型权重，也不支持多文件模型目录（如 `.onnx` + `.onnx_data` + `tokenizer.json` + `config.json`）。
2. **插件容器与浏览器内存不适合大模型**：插件 ZIP 容器上限 48 MiB，浏览器/WebWorker 在数 GB 权重、WebGPU 兼容性和 IPC 拷贝上限制过多。
3. **IPC 序列化瓶颈**：Tauri 普通 JSON IPC 会把大数组膨胀数倍，音频 PCM / 张量数据必须走 `InvokeBody::Raw` 与 `tauri::ipc::Response` 二进制通道。

---

## 2. 核心设计原则与非目标

### 2.1 设计原则
1. **本地权重手动导入为主**：通过原生系统对话框导入本地单文件或模型目录；默认采用**外部只读引用模式**（避免数 GB 模型重复拷贝占满系统盘），可选**托管复制模式**。
2. **权重全程留在 Rust 侧（零 IPC 拷贝）**：前端与插件只拿 `modelId` 和安全元数据，**绝不向前端或插件暴露本机绝对路径**。
3. **统一底座 + 多模态推理端口**：同时覆盖音频模型（人声分离、强制对齐、VAD 等）与文本模型（自动分词、i18n 语义对齐、原稿清洗等）：
   - **统一模型注册表与资源调度器**：一套导入、头探测、元数据索引、权限控制、显存/内存预算与会话生命周期管理。
   - **端口 A：`tensor`（+ `tokenizer`）**：底层 `ort`（ONNX Runtime）+ `tokenizers` crate，面向音频模型与轻量 NLP/序列标注 ONNX 模型。
   - **端口 B：`text-generation`**：底层 `llama.cpp`（推荐 Rust 托管的独立子进程 / Sidecar 隔离），面向 `.gguf` 本地文本模型，原生提供流式输出、取消与 **JSON Schema / GBNF 结构化输出约束**。
   - **端口 C：`embedding`**：底层由 `ort` 或 `llama.cpp` 共同提供，面向跨语言歌词行/词级语义相似度匹配与 i18n 对齐。
4. **崩溃与显存隔离**：重型 LLM（`llama.cpp`）推荐通过托管子进程运行，GPU OOM 或损坏权重不拖垮编辑器主进程，卸载时直接回收进程 100% 归还显存，且避免将庞大的 C++/GPU 编译链绑死在主程序日常构建上。
5. **Web 端清晰降级**：在 `src/kernel/platform/` 定义统一端口，Web 端返回 `available: false` 与 `unsupported-platform`。

### 2.2 非目标（首期不做）
- 不内置远端模型商店、断点续传下载器、HuggingFace/ModelScope 镜像源与 CDN 重定向管理。
- 不在浏览器/WebWorker 侧实现完整模型推理回退。
- 不向插件暴露通用文件系统读写或任意绝对路径访问。

---

## 3. 分步实施 Checklist

详细的数据结构、二进制帧协议与错误码规范见 [model-loader-contract-v0.md](./model-loader-contract-v0.md)。

### 阶段 1：统一契约与二进制协议定稿
- [x] 定稿模型元数据、多模态能力标签（`tensor` / `text-generation` / `embedding` / `tokenizer`）、错误码与资源预算规则（见 `docs/specs/model-loader-contract-v0.md`）。
- [x] 落地 Rust 端契约类型、可插拔后端 Trait 抽象与二进制 Tensor 编解码器（`src-tauri/src/models/`）及 Rust 单元测试。
- [x] 落地 TypeScript `kernel` 层纯端口与字节级兼容的二进制 Tensor 编解码器（`src/kernel/platform/models/`）及跨语言黄金向量 Vitest 单元测试。
- [x] 通过 `cargo test`、`cargo clippy --tests`（`src/models/` 零告警）、`pnpm test`、`pnpm lint:boundaries`、`biome check`。

### 阶段 2：Rust 后端——统一本地模型注册表与格式探测
- [x] 实现 `src-tauri/src/models/registry.rs`：`app_data_dir()/models/registry.json` 原子读写，支持外部引用（默认）与托管复制（可选）。
- [x] 支持原生对话框单文件（`.onnx` / `.gguf`）与目录导入（主权重 + `.onnx_data` + `tokenizer.json` / `config.json`），禁止路径穿越与符号链接逃逸。
- [x] 实现轻量格式头探测（纯 Rust 读取 GGUF 头 KV 提取架构/量化/上下文长度；目录扫描附属文件）。
- [x] 注册管理类 Tauri Commands：`models_list`、`models_get`、`models_import_file`、`models_import_dir`、`models_update_meta`、`models_relink`、`models_remove`、`models_read_asset`。
- [x] 编写 Rust 单元测试覆盖路径安全、头探测、外部文件丢失检测与原子更新。

### 阶段 3：Rust 后端——共享会话调度器 + 端口 A（`ort` Tensor & `tokenizers`）
- [x] 实现统一 `ModelSessionManager`（`tauri::State`），管理活跃会话归属（`owner`）、预算/LRU 清理、`on_page_load` 自动释放及 `models_release_owner_sessions`。
- [x] 集成 `ort`（ONNX Runtime），支持 Execution Provider 探测与自动回退（DirectML / CoreML / CUDA / CPU）。
- [x] 注册并实现二进制 Tensor 推理转发（`InvokeBody::Raw` → `spawn_blocking` / 推理线程池 → `tauri::ipc::Response`），支持排队取消与超时。
- [x] 集成 `tokenizers` crate，为附带 `tokenizer.json` 的模型暴露 `models_tokenize` / `models_detokenize`。
- [x] 用极小 `.onnx` 测试图编写 Rust 集成测试。

### 阶段 4：Rust 后端——端口 B（本地 LLM 文本生成）与端口 C（Embedding）
- [x] 落地 `llama.cpp` 托管子进程 / Sidecar 运行时（回环随机端口 + 随机令牌或管道通信），实现健康检查、崩溃隔离回收与卸载即释放显存。
- [x] 实现 `text-generation` 转发：`chat` / `complete`、**`responseFormat: json_schema` 结构化输出约束**、Tauri `Channel` 流式增量推送、`AbortSignal` 中断、`countTokens`。
- [x] 实现 `embedding` 转发：批量文本向量化（支持 `ort` 与 `llama.cpp` 统一适配，支持 L2 归一化）。
- [x] 编写文本生成与 Embedding 集成测试（验证结构化 JSON 输出、流式取消与子进程崩溃恢复）。

### 阶段 4.5：运行时管理与动态加载
- [ ] 保留宿主内的模型注册表、会话调度和 `ModelBackend` 接口。将 ONNX Runtime、llama.cpp 与 GPU 加速依赖拆为可独立分发的运行时包，模型权重仍由用户导入。
- [ ] 定义运行时包清单，记录版本、宿主接口兼容范围、操作系统、CPU 架构、加速后端、依赖和校验信息。由宿主验证签名与文件完整性，插件只能声明能力需求。
- [ ] 实现按需安装、离线导入、升级、回滚与卸载。按版本隔离安装目录，安装失败保留可用版本，使用中的版本延迟清理。
- [ ] ORT 改为按需加载指定版本的动态库，llama.cpp 由宿主按需启动对应版本的 Sidecar。验证原生库切换限制，必要时提示重启。
- [ ] 提供运行时状态查询，区分未安装、版本不兼容、初始化失败和可用，按运行时报告实际可用的能力与加速后端。缺少运行时不影响编辑器启动和模型登记。
- [ ] 在干净系统验收精简安装包，记录主包及各运行时包体积，验证无运行时启动、单独安装、加速失败回退、升级回滚和卸载后权重保留。

### 阶段 5：前端 Platform 适配层
- [ ] 实现 `src/platform/models/TauriModelRuntime.ts` 与 `UnsupportedModelRuntime.ts`，按 `isTauri()` 导出统一实例。
- [ ] 补齐 `Channel` 流式桥接与取消转发，验证 `pnpm lint:boundaries`。

### 阶段 6：插件公开 API / SDK 与权限门禁
- [ ] 在 `packages/plugin-api/src/capabilities.ts` 新增模型推理能力声明，并在 `TrustedJsConsentDialog.tsx` 补充授权提示。
- [ ] 在 `packages/plugin-sdk-js/src/host.ts` 的 `TrustedJsHostV0` 增加 `host.models`（`getRuntimeInfo`、`list`、`promptImport`、`openTensorSession`、`openTextSession`、`openEmbeddingSession`）。
- [ ] 将插件打开的会话绑定到插件 `lifecycle` `AbortSignal`，停用/卸载/崩溃自动回收 Rust 侧会话。
- [ ] 更新 `MockTrustedJsHost` 与宿主契约测试，通过 `pnpm plugin:api:check`、`pnpm plugin:sdk:check` 与 `pnpm test`。

### 阶段 7：宿主极简模型管理 UI（设置页）
- [ ] 在 `src/modules/settings/modals/` 新增“本地模型”管理页（非 Tauri 环境隐藏或提示仅桌面版可用）。
- [ ] 展示模型列表、格式与能力徽章、GGUF 量化/上下文或 ONNX Tensor 签名、文件状态、用途标签与当前驻留状态。
- [ ] 支持导入文件/目录、编辑名称/标签、失效路径重定位、手动卸载活跃 Session、移除记录与全局硬件加速设置。
- [ ] 补全多语言词条并通过 `pnpm locale:gen` 校验。

### 阶段 8：双模态 Demo 联调、打包验收与主文档回填
- [ ] 音频/Tensor Demo 插件联调：验证大 Float32 张量推理性能与卸载释放。
- [ ] 文本 Demo 插件联调：验证 `json_schema` 约束下的原稿清洗 / 自动分词 / i18n 语义对齐与 `host.document.applyEdit` 写回。
- [ ] 桌面端真机与安装包验证（`cargo test`、`pnpm lint`、`pnpm test`、`pnpm build:tsc`、`pnpm tauri build`）。
- [ ] 全部验收通过后，将正式能力与开发文档回填至主文档（`goal.md`、`PLUGIN.md`、`docs/plugin-development-guide.md`）。
