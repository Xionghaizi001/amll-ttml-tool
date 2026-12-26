# 本地模型权重加载器与推理转发契约规范（v0 Spec）

> **状态**：阶段 1 契约基线（Spec）
> **对应实现**：
> - Rust 契约：`src-tauri/src/models/{mod,error,metadata,inference,packet,engine}.rs`
> - TypeScript Kernel 契约：`src/kernel/platform/models/{index,errors,metadata,inference,port,tensor-packet}.ts`

---

## 1. 模型元数据与能力模型

### 1.1 模型格式与能力标签
- **`ModelFormat`**：`"onnx" | "gguf"`
- **`ModelCapability`**：
  - `"tensor"`：通用张量推理（音频分离、强制对齐、VAD、轻量 NLP 序列标注等）
  - `"text-generation"`：本地自回归文本生成（原稿清洗、自动分词/断句、i18n 语义对齐与润色）
  - `"embedding"`：文本批量向量化（跨语言歌词行/词级语义相似度匹配）
  - `"tokenizer"`：附带原生分词器配置（`tokenizer.json`），支持高速文本编解码
- **`ModelImportMode`**：
  - `"reference"`：外部路径只读引用（默认，零磁盘冗余复制）
  - `"managed"`：复制到应用数据目录托管
- **`ModelStatus`**：`"ready" | "missing" | "invalid"`

### 1.2 公开模型快照（`ModelRecord`）
所有返回给前端与插件的 `ModelRecord` **严禁包含本机绝对路径**。

```ts
export interface ModelRecord {
	readonly modelId: string;
	readonly name: string;
	readonly format: ModelFormat;
	readonly capabilities: readonly ModelCapability[];
	readonly tags: readonly string[];
	readonly importMode: ModelImportMode;
	readonly isDirectory: boolean;
	readonly totalBytes: number;
	readonly status: ModelStatus;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
	/** 目录模式下可安全读取的附属配置文件相对路径（仅白名单后缀） */
	readonly assets: readonly string[];
	readonly onnx?: OnnxModelSummary;
	readonly gguf?: GgufModelSummary;
}
```

- `OnnxModelSummary`：`inputs: TensorSpec[]`、`outputs: TensorSpec[]`、`hasExternalData: boolean`、`hasTokenizer: boolean`
- `GgufModelSummary`：`architecture?: string`、`quantization?: string`、`contextLength?: number`、`embeddingLength?: number`、`hasChatTemplate: boolean`

---

## 2. 执行后端与错误码契约

### 2.1 硬件加速后端（`ExecutionProvider`）
`"auto" | "directml" | "coreml" | "cuda" | "vulkan" | "cpu"`

### 2.2 错误码（`ModelErrorCode`）与插件错误映射
| `ModelErrorCode` | 含义 | 映射到 `PluginErrorCode` |
| --- | --- | --- |
| `unsupported-platform` | 当前非 Tauri 桌面端或缺少可用推理后端 | `permission-denied` / `internal`（按宿主能力判定） |
| `permission-denied` | 缺少模型推理能力声明或无权访问目标会话 | `permission-denied` |
| `model-not-found` | 指定 `modelId` 不存在 | `not-found` |
| `session-not-found` | 指定 `sessionId` 不存在或已释放 | `not-found` |
| `file-missing` | 外部引用模式下的权重文件已被移动或删除 | `not-found` |
| `invalid-model` | 权重损坏、格式不受支持或路径安全校验失败 | `invalid-params` |
| `capability-mismatch` | 目标模型不支持请求的会话类型（如用 GGUF 打开 Tensor 会话） | `invalid-params` |
| `invalid-input` | 张量 dtype/shape 不匹配、封包格式非法或参数越界 | `invalid-params` |
| `context-overflow` | 文本输入超过模型上下文窗口 | `payload-too-large` |
| `payload-too-large` | 单次输入/输出或附属文本读取超出上限 | `payload-too-large` |
| `resource-limit` | 超过最大并发会话数或内存预算 | `limit-exceeded` |
| `timeout` | 推理或加载超时 | `timeout` |
| `cancelled` | 调用方取消或插件卸载导致中断 | `cancelled` |
| `inference-failed` | 底层推理引擎执行失败或子进程异常退出 | `internal` |

---

## 3. 二进制 Tensor 封包协议（v1）

用于 JS ↔ Rust 之间通过 `InvokeBody::Raw` 与 `tauri::ipc::Response` 高效传递一个或多个命名张量，避免 JSON 数组序列化开销。

### 3.1 帧结构（全部整数字段均为 Little-Endian）

```text
Offset  Size      Field
------  --------  ------------------------------------------------
0       4 bytes   magic       = 0x41 0x4D 0x4C 0x54 ("AMLT")
4       2 bytes   version     = 1 (u16 LE)
6       2 bytes   flags       = 0 (u16 LE，保留位，v1 必须为 0)
8       4 bytes   headerLen   = UTF-8 JSON header 字节数 (u32 LE)
12      headerLen headerJson  = UTF-8 JSON（TensorPacketHeader）
12+H    pad       alignment   = 0..7 个 0x00 填充字节，使 payloadStart 满足 8 字节对齐
P       ...       payload     = 各张量原始二进制数据区（每个张量起始位置 8 字节对齐）
```

### 3.2 `TensorPacketHeader` JSON 结构

```json
{
  "tensors": [
    {
      "name": "audio",
      "dtype": "f32",
      "dims": [1, 2, 44100],
      "byteOffset": 0,
      "byteLength": 352800
    }
  ]
}
```

- `byteOffset` 为**相对于 `payloadStart` 的字节偏移量**，且必须是 **8 的倍数**（确保直接用 `Float32Array` / `BigInt64Array` 视图访问时满足对齐要求）。
- `dims` 每维必须为非负整数；允许 0 维标量（`dims: []`，元素个数 = 1）或含 0 的空张量（元素个数 = 0，`byteLength = 0`）。
- 同一包内禁止重复 `name`；禁止不同张量引用越界区域。

### 3.3 支持的 `TensorDType` 与字节宽度
| `dtype` | 字节宽度 | 字节序 | TypeScript 视图 | Rust 侧映射 |
| --- | --- | --- | --- | --- |
| `f32` | 4 | LE | `Float32Array` | `f32` |
| `f16` | 2 | LE (IEEE 754 binary16) | `Uint16Array` | `u16` / `half::f16` |
| `i64` | 8 | LE | `BigInt64Array` | `i64` |
| `i32` | 4 | LE | `Int32Array` | `i32` |
| `u8` | 1 | - | `Uint8Array` | `u8` |
| `bool` | 1 | 0=`false`, 非0=`true`（编码统一写 0/1） | `Uint8Array` | `bool` |

### 3.4 校验与安全上限（v0 默认值）
- `MAX_TENSOR_PACKET_BYTES = 256 * 1024 * 1024`（256 MiB）
- `MAX_TENSOR_HEADER_BYTES = 1 * 1024 * 1024`（1 MiB）
- `MAX_TENSORS_PER_PACKET = 256`
- `MAX_TENSOR_RANK = 16`
- 解码时必须严格校验：
  1. `magic`、`version == 1`、`flags == 0`；
  2. `headerLen <= MAX_TENSOR_HEADER_BYTES` 且不越界；
  3. 填充字节区间不越界且全为 `0`；
  4. 每个张量的 `checked_mul(dims) * elemSize == byteLength`；
  5. `byteOffset % 8 == 0` 且 `payloadStart + byteOffset + byteLength <= packet.len()`。

---

## 4. 文本生成、Embedding 与 Tokenizer 契约

### 统一 JSON 推理入口
- 应用层通过 `InferencePort.inferJson(target, request, options)` 请求 JSON。目标为已打开的本地会话 `{ source: "local", modelId }` 或宿主授权的云端连接 `{ source: "cloud", connectionId, modelId }`。本地调用失败时不会自动上传内容。
- 本地复用文本生成会话，要求 JSON 输出，拒绝截断结果。云端由宿主配置地址、鉴权和请求体映射，通过 `NetworkService` 发起一次 POST，返回完整响应 JSON。云端无需加载权重、创建会话或维护推理进程。
- 调用方在本地提取业务字段、验证数据并发起编辑事务。JSON 解析成功不代表符合业务结构，推理入口不会执行返回内容或直接修改文档。

### 4.1 文本生成（`text-generation`）
- **输入（`TextGenerateRequest`）**：
  - `mode`：
    - `{ kind: "chat"; messages: TextChatMessage[] }`（角色：`system` / `user` / `assistant`）
    - `{ kind: "complete"; prompt: string }`
  - `maxTokens?: number`（受宿主上限裁剪）
  - `temperature?: number`、`topP?: number`、`topK?: number`、`repeatPenalty?: number`、`seed?: number`
  - `stop?: readonly string[]`
  - `responseFormat?: { type: "text" } | { type: "json_object" } | { type: "json_schema"; schema: JsonValue; name?: string }`
- **流式增量（`TextGenerateChunk`）**：
  - `{ delta: string; tokenCount: number }`
- **结果（`TextGenerateResult`）**：
  - `{ text: string; finishReason: "stop" | "length" | "cancelled"; usage: { promptTokens: number; completionTokens: number } }`

### 4.2 Embedding（`embedding`）
- **输入（`EmbedRequest`）**：`{ texts: readonly string[]; normalize?: boolean }`
- ONNX 每次请求最多 4096 条文本，单条 UTF-8 编码不超过 64 KiB，合计不超过 4 MiB。分词后总计最多 262144 个 token，空序列按一个填充位置计。
- ONNX 按输入顺序分批，每批填充后最多 8192 个 token。选中的输出张量与最终向量数据各限 64 MiB，逐 token 输出会根据向量宽度进一步缩小批次。单条超限时返回 `resource-limit`，不自动截断。上述限制不覆盖 ORT 内部工作内存。
- **结果（`EmbedResult`）**：`{ dimensions: number; vectors: readonly Float32Array[] }`（跨 IPC 时同样复用二进制封包，以二维 `f32` 张量 `[batch, dimensions]` 传输，避免 JSON 浮点数组膨胀）。

### 4.3 Tokenizer（`tokenizer`）
- `encode(text, { addSpecialTokens?: boolean })` → `{ ids: Int32Array; attentionMask: Uint8Array; tokens?: string[] }`，省略选项或传入空对象时 `addSpecialTokens` 默认为 `true`。
- `decode(ids, { skipSpecialTokens?: boolean })` → `string`

---

## 5. 资源预算与安全不变量

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 最大同时驻留 Tensor 会话数 | `4` | 超出时优先 LRU 淘汰空闲会话，均忙碌则返回 `resource-limit` |
| 最大同时驻留 LLM 文本会话数 | `1` | 重型 GGUF 默认独占，切换模型时自动卸载旧空闲 LLM |
| 默认空闲会话自动卸载时间 | `300_000 ms`（5 分钟） | 防止闲置模型长期占用显存 |
| 单次附属配置文件读取上限 | `16 MiB` | `models_read_asset` 仅允许白名单后缀（`.json`, `.txt`, `.vocab`, `.merges`, `.model`, `.spm`, `.tiktoken`） |
| 生命周期强制回收 | 页面重载 / 插件停用 / 卸载 / 崩溃 | 自动释放归属该 `owner` 的全部会话并取消运行中任务 |
