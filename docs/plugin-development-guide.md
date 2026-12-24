# 插件开发指南

本文以宿主和 Toolkit 的当前实现为准。功能插件 API、主题 API 和主题 token 的协议版本均为 **0**。开发时应选用与目标宿主匹配的 API/SDK 构建，同为 v0 的旧 tarball 可能缺少本文所列接口。各插件的业务命令和数据合同见对应插件仓库。

## 1. 选择插件类型

| 类型 | Manifest | 当前能力 |
| --- | --- | --- |
| 功能插件 | `kind: "function"`、`runtime: "trusted-js"`、`apiVersion: 0` | 单文件 ESM，运行 `activate()`，通过 SDK 注册命令、菜单、视图、格式并访问宿主服务 |
| 主题插件 | `kind: "theme"`、`runtime: "none"`、`themeApiVersion: 0` | 通过 token、受限 CSS、包内图片和字体为全局或指定插件提供样式 |

`builtin` 是宿主内部运行档，不是第三方包的运行档。当前没有供外部插件使用的 Worker/RPC 沙箱运行档。trusted-js 在应用上下文中运行，用户在加载前确认信任；SDK 的命名空间和生命周期管理不是安全沙箱。开发模式具有相同权限。

事实来源：[公开数据类型](../packages/plugin-api/src/types.ts)、[SDK 接口](../packages/plugin-sdk-js/src/host.ts)、[真实宿主实现](../src/plugins/trusted/trusted-js-host-api.ts)。维护宿主请阅读 [Agent 指南](./plugin-agent-guide.md)。

## 2. 创建、构建、安装

使用独立的 Toolkit，要求 Node 24+。在 Toolkit 仓库运行以下命令即可创建并打包插件。[AMLL Plugin Toolkit](https://github.com/Xionghaizi001/amll-ttml-tool-plugin-toolkit)

```sh
pnpm install --frozen-lockfile
node bin/cli.mjs create ../my-plugin trusted-js
cd ../my-plugin
pnpm install
pnpm test
pnpm run pack
```

主题模板把 `create` 的最后一个参数改成 `theme`。脚手架将 Toolkit 锁定的 API/SDK tarball 复制到新项目的 `vendor/`，并在 `package.json` 中使用本地 Toolkit 路径。独立 CI 可将该路径换成固定版本的 Toolkit tarball。更新 API/SDK tarball 时一并更新 lockfile。

工具链命令：

| 命令 | 用途 |
| --- | --- |
| `pnpm exec amll-plugin build` | 构建功能插件的单文件 ESM，默认输出 `dist/module/`。对主题只校验清单 |
| `pnpm exec amll-plugin dev` | 监听功能插件的 `src/` 和根 manifest，输出带内联 source map 的模块 |
| `pnpm test` | 模板中的构建及 Vitest 测试 |
| `pnpm run pack` | 生成安装包和 catalog，默认写到 `dist/plugins/` |
| `pnpm serve` | 在 `127.0.0.1:4174` 提供本地发布目录并打印 catalog URL，可用 `PORT` 改端口 |

`build`、`dev`、`test`、`pack` 和 `serve` 支持 `--out-dir <目录>`，相对于插件项目解析。指定后，功能插件的模块目录为 `<目录>/<项目目录名>-<manifest 版本>/`，ZIP 和 catalog 在同一父目录，分别以 `.zip` 和 `.catalog.json` 结尾。文件名里的版本构建元数据分隔符 `+` 会替换为 `_`。

在「首选项 → 常规 → 管理插件 → 可用插件」使用「本地导入」导入 ZIP，或从已配置的商店源安装。支持 `showDirectoryPicker` 的环境可在「插件设置 → 开发模式」选择默认的 `dist/module/` 或自定义模块输出目录并确认授权。热重载默认开启，也可手动重载。刷新应用或修改插件 ID 后需要重新选择目录。编译失败时 Toolkit 保留上一次成功产物，激活失败时宿主尝试恢复上一个模块。开发授权只在当前会话内有效。带字符串表或覆盖资源的功能插件，以及主题插件，使用正式 ZIP 验证。

源码入口是 `src/plugin.ts`，可以导入自己的 `.tsx`/其他模块，最终必须打包为一个 ESM。可保留的共享导入只有 `react`、`react/jsx-runtime`、`react/jsx-dev-runtime`、`react/compiler-runtime`、`react-dom`、`react-dom/client` 和 `@radix-ui/themes`。使用宿主共享的 React/Radix，不能打包私有副本；API/SDK 随插件打包。禁止依赖宿主 `$/` 别名或未打包的任意模块导入。

## 3. 最小可用功能插件

`definePlugin()` 为模块定义提供类型检查。项目根目录未提供 `manifest.json` 时，Toolkit 从 `src/plugin.ts` 的 `definePlugin` 调用提取字面量元数据生成清单。

```ts
import { definePlugin, type TrustedJsActivationContextV0 } from "@amll-ttml-tool/plugin-sdk-js";

export function activate({ host, pluginId }: TrustedJsActivationContextV0) {
  host.commands.register({
    id: `${pluginId}.hello`,
    title: "打个招呼",
    handler: () => host.ui.notify({ level: "info", message: "你好" }),
  });
  host.menus.register({ command: `${pluginId}.hello`, menu: "menu.tool" });
}

export default definePlugin({
  id: "example.plugin",
  name: "示例插件",
  version: "1.0.0",
  apiVersion: 0,
  capabilities: ["ui.notify"],
  activate,
});
```

也可以提供完整的根 `manifest.json` 并导出 `activate`（toolkit 优先读取根 manifest）：

```json
{
  "id": "example.plugin",
  "name": "示例插件",
  "version": "1.0.0",
  "kind": "function",
  "runtime": "trusted-js",
  "apiVersion": 0,
  "entry": "index.js",
  "capabilities": ["lyrics.core", "ui.form", "storage.kv"]
}
```

ID 区分大小写，命令、视图、模式和格式 ID 必须以自己的 `<pluginId>.` 开头。版本使用 SemVer。依赖、覆盖、图标、`networkDomains` 和 `contributes` 等声明使用根 `manifest.json`。

核心 capability 为 `lyrics.core`、`lyrics.ruby`、`lyrics.format`、`ui.notify`、`ui.form`、`storage.kv`、`files.local`、`network.http`，也允许符合协议的 `extensions.*` 名称。声明 `network.http` 时，清单须同时声明 `storage.kv` 和非空 `networkDomains`。通知和本地文件 API 会单独检查 `ui.notify` 和 `files.local`。

**声明不等于运行时注册。** 当前 trusted-js 加载器直接调用 `activate()`；命令、菜单、标题栏按钮、格式和设置页应在其中调用对应注册方法。manifest 的 `contributes` 可描述贡献、提供字符串表和覆盖表面，但不能代替实际 handler/view/provider 注册。`activationEvents` 虽在协议中接受，当前加载链路不按它提供延迟激活；需要事件处理时显式订阅。

## 4. 调用约定与生命周期

后续 snippet 均放在 `activate({ host, pluginId, signal })` 或其回调中；`pluginId` 为 `example.plugin`。各代码块独立，不要按顺序一次性执行全部示例。TSX 示例位于独立组件文件，组件通过闭包或 props 获得 host。

- `host.sdkVersion`、`host.document.revision`、`host.i18n.locale` 是只读属性，不是方法。
- `document.applyEdit` 同步返回 `HostResult`；`project.importDocument`、`network.request`、专用桥接 `github.post` 异步返回 `HostResult`。先判断 `ok`，失败读取 `error.code/message`。
- 其他接口按签名返回普通值，可能抛异常或拒绝 Promise；不要把所有返回值都当作 `HostResult`。
- 注册、连接和订阅通常返回 `DisposableV0`：`const sub = host.selection.onChanged(console.log); sub.dispose();`。宿主停用时自动清理；React 组件应在自己的卸载回调中提前释放订阅。
- `activate` 可以返回同步或异步 cleanup，用于自己创建的定时器、监听器、DOM 等资源。停用会中止 signal；cleanup 不应再提交宿主操作。不要在模块顶层执行注册或修改数据。

```ts
const timer = setInterval(() => {
  if (!signal.aborted) console.log(host.document.revision);
}, 1000);
return () => clearInterval(timer);
```

## 5. 文档、选区与项目

### `host.document`

| 方法 | 作用与最短调用 |
| --- | --- |
| `readSnapshot()` | 读取公开投影：`const snapshot = host.document.readSnapshot();` |
| `applyEdit(ops, label, options?)` | 一批操作作为一次可撤销事务：见下例 |
| `onChanged(listener)` | 监听事务：`const sub = host.document.onChanged(e => console.log(e.revision, e.sourcePluginId));` |

投影的行/词使用稳定 ID；歌词、词、Ruby 的 `startTime/endTime` 单位为**毫秒**。新行和新词不传 ID，由宿主分配。快照不包含全部宿主内部字段；修改快照本身不会写回。

`line.localized` 可保存 `translation`、`romanization`、`wordRomanization` 三类多语言轨道。每条轨道包含可选的 `activeLanguage` 和 `alternatives: [{ language, value }]`，用 `und` 表示未标记语言。当前语言的内容仍通过行的 `translation`、`romanization` 或词的 `romanText` 读写。逐词罗马音的备选值为 `{ text, startTime, endTime }[]`，时间单位为毫秒。`updateLine` 的 `patch.localized` 会整组替换该字段，更新单条轨道时先合并快照中要保留的轨道。

```ts
const snapshot = host.document.readSnapshot();
const line = snapshot.lines[0];
if (line) {
  const result = host.document.applyEdit(
    [{ op: "updateLine", lineId: line.id, patch: { translation: "译文" } }],
    "修改译文",
    { expectedRevision: snapshot.revision },
  );
  if (!result.ok) host.ui.notify({ level: "error", message: result.error.message });
}
```

`expectedRevision` 可省略，但任何基于旧快照计算的修改，尤其跨 `await` 后的修改，都应传入。冲突时重新读取/重新计算或提示用户，不应盲目覆盖。失败的事务不部分提交。订阅中若要写回，检查 `event.sourcePluginId === pluginId`，避免自身事件循环。

### 全部 `DocumentOpV0`

下面是传给 `applyEdit` 的单个操作示例；`lineId`、`wordId` 必须来自当前快照，`newLine`、`newWord` 为下方结构，示例不应整组同时执行。

| 操作 | snippet |
| --- | --- |
| 更新行 | `{ op: "updateLine", lineId, patch: { isDuet: true } }` |
| 更新词 | `{ op: "updateWord", wordId, patch: { text: "你好" } }` |
| 插入行 | `{ op: "insertLine", afterLineId: null, line: newLine }` |
| 删除行 | `{ op: "removeLine", lineId }` |
| 移动行 | `{ op: "moveLine", lineId, afterLineId: null }` |
| 插入词 | `{ op: "insertWord", lineId, afterWordId: null, word: newWord }` |
| 删除词 | `{ op: "removeWord", wordId }` |
| 替换全部元数据 | `{ op: "setMetadata", entries: [{ key: "musicName", values: ["示例歌曲"] }] }` |
| 替换文档内容 | `{ op: "replaceDocument", lines: [newLine], metadata: [] }` |

```ts
import type { NewLineV0, NewWordV0 } from "@amll-ttml-tool/plugin-api";
const newWord: NewWordV0 = {
  text: "你好", startTime: 0, endTime: 1000, emptyBeat: 0, romanText: "",
};
const newLine: NewLineV0 = {
  words: [newWord], translation: "", romanization: "",
  isBackground: false, isDuet: false, ignoreSync: false,
  startTime: 0, endTime: 1000,
};
```

`afterLineId/afterWordId: null` 表示插入或移动到开头。`updateLine` 不替换整组 words，需使用词操作。`updateWord` 的 `ruby: null` 删除 Ruby，`ruby: []` 保留启用但为空的 Ruby 结构；省略字段表示不修改。`setMetadata` 是全量替换，保留其他键时先合并当前 metadata。`replaceDocument` 只修改文档内容，不等同于打开新项目。

### `host.selection`

| 方法 | snippet |
| --- | --- |
| `get()` | `const { lineIds, wordIds } = host.selection.get();` |
| `onChanged(listener)` | `const sub = host.selection.onChanged(selection => console.log(selection.lineIds));` |

没有公开的任意 `selection.set()`；定位并选择单行可用 `editor.revealLine()`。

### `host.project`

| 方法 | snippet |
| --- | --- |
| `getInfo()` | `const { projectId, fileName } = host.project.getInfo();` |
| `importDocument(document, label)` | `const result = await host.project.importDocument({ lines: [newLine], metadata: [] }, "导入歌词");` |

`newLine` 使用前面的无 ID 结构。导入经过未保存修改确认、文档事务、项目身份/文件名和默认作者处理，并清空选区；用户保留当前文档时返回 `cancelled`。需要检查 `result.ok`，并捕获可能的异常。插件可通过 `host.files` 访问用户单独选择的文件。

## 6. 命令、菜单与标题栏

### `host.commands`

```ts
// register(input)：返回 DisposableV0；handler 可同步或异步。
const command = host.commands.register({
  id: `${pluginId}.run`, title: "执行示例", category: "示例",
  enablement: "hasLineSelection",
  handler: args => console.log(args),
});
// execute(id, args?)：返回 Promise<unknown>；提供方不可用/命令禁用时拒绝。
await host.commands.execute(`${pluginId}.run`, { source: "button" });
```

跨插件调用的返回值必须由调用者按目标合同校验；宿主不提供业务结果的通用类型保证。不要猜测其他插件的命令 ID。

### `host.menus.register(input)`

```ts
host.menus.register({
  command: `${pluginId}.run`, menu: "menu.tool",
  group: "example", order: 10, when: "hasLineSelection",
});
```

宿主会在 `menu.file`、`menu.edit`、`menu.tool`、`menu.help`、`context.lyricLine` 和 `context.lyricWord` 渲染菜单贡献。菜单文案取自命令的 `title`，显示受当前视图和 `when` 条件影响。Ribbon Bar 和侧栏分别使用 `views.registerRibbonBar` 与 `views.registerView`。

执行 `audio.fetch`、`audio.acquire` 或 `audio.load` 的命令禁止挂入菜单。音源通过 [提供者注册](#8-音频与-bpm) 接入左下角的统一入口。只读取音频状态的命令不受此限制。

`when` / `enablement` 支持 `!`、`&&`、`||`、`==`、`!=`、括号、单引号字符串、数字、布尔值。上下文包括 `mode`、`hasSelection`、`hasLineSelection`、`hasWordSelection`、`documentEmpty`、`audioLoaded`、`canUndo`、`canRedo`。未知标识符按不满足处理。

### `host.titleBarActions.register(input)`

```ts
host.titleBarActions.register({
  id: `${pluginId}.action`, command: `${pluginId}.run`,
  icon: { source: "@fluentui/react-icons", name: "InfoRegular" },
  tooltip: "执行示例", order: 10,
});
```

每插件最多 3 个声明式标题栏操作；图标必须来自 `ACTION_FLUENT_ICON_NAMES_V0` 白名单，tooltip 为纯文本或 `LocalizedText`。菜单和按钮引用本插件已经注册的命令。

## 7. 表单、通知与视图

### `host.ui`

```ts
// showForm(schema)：普通 FormResultV0，不是 HostResult。
const form = await host.ui.showForm({
  title: "设置偏移", size: "small",
  fields: [{ kind: "number", key: "offset", label: "毫秒", default: 0, step: 1 }],
});
if (form.submitted) console.log(form.values.offset);

// notify(params)：level 为 info / success / warning / error。
host.ui.notify({ level: "success", message: "操作完成", detail: "示例详情", timeoutMs: 3000 });

// openView(viewId) / closeView(viewId)：只能打开自己的已注册 dialog-view。
host.ui.openView(`${pluginId}.dialog`);
host.ui.closeView(`${pluginId}.dialog`);
```

表单字段支持 `text`（可设 `multiline`）、`number`、`boolean`、`select`、`radio`、`note` 和嵌套 `group`。用 `visibleWhen: { field, equals }` 控制显示。自定义 `actions` 支持 `submit` 和 `cancel`，点击按钮时结果的 `action` 为按钮 ID。配置 `actions` 后，宿主忽略 `submitLabel` 和 `cancelLabel`。取消、表单被替换或插件卸载时 `submitted` 为 `false`。无效 schema 会拒绝 Promise，业务校验由插件负责。

### 通知与操作按钮

`host.ui.notify` 要求在 manifest 的 `capabilities` 中声明 `"ui.notify"`。缺少权限时通知会被丢弃，开发加载的插件会收到提示。普通通知默认一次性弹出，也可在一级“通知”设置中改为收纳到通知中心。带按钮、进度或常驻属性的通知会直接进入通知中心。关闭通知来源同时影响两种显示方式。通知中心插件未加载或处理失败时，宿主回退到弹窗。

宿主用发送插件的 ID 标记通知来源。通知设置依次使用字符串表的 `source.title`、`title` 或 manifest 名称显示插件来源。

```ts
host.ui.notify({
  id: "import-job",
  level: "info",
  message: "正在导入",
  progress: 0.4,
  persistent: true,
  clearOnComplete: true,
  actions: [
    { label: "查看详情", commandId: `${pluginId}.openDetails` },
    { label: "重试", icon: "↻", commandId: `${pluginId}.retry`, args: { job: 1 } },
  ],
});
```

- 一条通知最多有三个按钮。传入 `icon` 字符时显示图标，`label` 同时提供可访问名称。点击会执行已注册的应用或插件命令，沿用发送方调用 `host.commands.execute` 的依赖、启用状态与生命周期规则。
- `progress` 取值为 0 到 1。同一来源以相同 `id` 再次发送时，会用新参数替换原条目，因此每次更新都要带上希望保留的选项。
- `persistent: true` 可搭配任意级别、按钮和进度。常驻通知只在本次会话内保留，默认无法清除。若同时设置 `clearOnComplete: true`，进度达到 1 后可以手动清除。

SDK 中的 `host.notificationCenter.getSources()`、`onSourcesChanged()` 和 `registerHandler()` 均为通知中心提供方专用接口。

### `host.views.registerView(input)`

注册返回 `DisposableV0`。面板类型包括 `sidebar`、`settings-view`、`dialog-view` 和 `titlebar-group`。设置视图默认显示在插件管理侧栏。一级设置位置 `settingsPlacement: "root"` 仅保留给内置通知中心插件 `builtin.notification-center`，其他插件注册时会被 SDK 拒绝。`host.ui.openSettings(viewId)` 打开自己的已注册设置页。对话框的 `size` 可为 `small`、`medium`、`large` 或 `full`。

标题栏 React 视图使用通用 SDK 槽位接口（任何已获准运行的 trusted-js 插件均可使用）：

```tsx
host.titleBarActions.registerView({
  id: `${pluginId}.titlebar`, title: "示例入口",
  slot: "after-title", // before-title 或 after-title，默认 after-title
  order: 100,          // 同槽位按 order 升序，再按 id 排序
  view: () => <button type="button">打开面板</button>,
});
host.views.registerView({
  id: `${pluginId}.settings`, kind: "settings-view", title: "示例设置",
  settingsPlacement: "root", view: Settings,
});
host.ui.openSettings(`${pluginId}.settings`);
```

槽位位于应用标题的前后。桌面隐藏内联应用标题时仍保留两组槽位。注册 ID 必须属于插件命名空间，注册随插件卸载自动释放，也可手动调用 `dispose()`。

```tsx
host.views.registerView({
  id: `${pluginId}.dialog`, kind: "dialog-view", title: "示例对话框", size: "medium",
  view: () => <p>你好</p>,
});
```

Ribbon Bar 注册点按视图 ID 命名，内置的 `edit`、`sync`、`preview` 三个视图都提供注册点。其他 trusted-js mode 或宿主视图也可使用自己的视图 ID。宿主显示本地化标题，按注册顺序挂载视图，插件卸载时自动移除区块。

```tsx
const ribbon = host.views.registerRibbonBar("edit");
ribbon.register({
  id: `${pluginId}.ribbon`, title: "示例工具",
  view: () => <button type="button" onClick={run}>执行</button>,
});
```

`registerRibbonBar(viewId)` 返回带有 `viewId` 和 `register(item)` 的注册点。宿主在对应视图挂载时显示已注册的项目，注册返回的 `DisposableV0` 可单独移除该项目。

自定义 trusted-js mode 使用自己的 `modeId` 作为注册点名称。注册点不需要和 mode 在同一个调用中创建，贡献会随插件卸载自动移除。

```tsx
const modeId = `${pluginId}.review`;
const ribbon = host.views.registerRibbonBar(modeId);
host.views.registerMode({
  modeId,
  title: "审阅",
  mainView: ReviewView,
  ribbonView: ReviewRibbon,
});
ribbon.register({
  id: `${pluginId}.review-tools`,
  title: "审阅工具",
  view: ReviewTools,
});
```

同一个方法也支持词编辑器与只读附加标记：

```tsx
host.views.registerView({
  id: `${pluginId}.wordEditor`, kind: "word-editor", title: "词编辑器",
  view: ({ word, layout }) => <span>{layout}: {word.text}</span>,
  // 同步钩子，处于宿主原有输入事务内；返回 undefined 表示不处理。
  transformTextInput: (text, word, context) =>
    text === "示例快捷输入" ? { text: "示例" } : undefined,
});
host.views.registerView({
  id: `${pluginId}.badge`, kind: "line-adornment", title: "行标记",
  view: ({ targetId }) => <small>{targetId}</small>,
});
// word-adornment 使用相同的 { targetId } props。
```

词编辑器收到 `word`、`layout: "simple" | "advanced"`。`word-adornment` / `line-adornment` 收到 targetId，需自行读取快照并订阅变化。多个文本输入转换器中首个返回 patch 的贡献生效；钩子不能异步等待，也不要在其中再次提交事务。

### `host.views.Preview`

在有明确高度的容器中渲染 `<host.views.Preview />`，即可显示当前文档的实时歌词预览。它与宿主共享播放进度和预览设置，点击歌词也会跳转宿主播放位置。

同一进程只有一个预览播放器。宿主进入预览页时立即收回播放器，退出后交给最早挂载且仍未卸载的插件预览。等待期间组件显示为空白，隐藏组件仍会占位，不再使用时请卸载。

### `host.views.registerMode(input)`

```tsx
host.views.registerMode({
  modeId: `${pluginId}.mode`, title: "示例模式", order: 50,
  mainView: () => <main>模式内容</main>,
  ribbonView: () => <span>模式工具栏</span>, hideSidebar: false,
});
```

可选字段还包括 `when`、`titleBarActions`（React 组件）、`mainViewKey`（共享相同 key 的模式保留主视图挂载）。模式/视图属于 trusted-js 动态注册能力，不要虚构 manifest 的 `contributes.modes/views` 字段。

### `host.editor`

```ts
// revealLine(lineId)：选中存在的行、清空词选区并滚动；未知 ID 抛错。
const line = host.document.readSnapshot().lines[0];
if (line) host.editor.revealLine(line.id);
```

`useLineList(containerRef)` 是 React hook；`LineContextMenu` 是 React 组件，不是普通命令。以下组件放在 activate 内定义或通过 props 注入 host：

```tsx
import { useRef } from "react";
function LineList() {
  const ref = useRef<HTMLDivElement>(null);
  const drag = host.editor.useLineList(ref);
  const Menu = host.editor.LineContextMenu;
  const lines = host.document.readSnapshot().lines;
  return <div ref={ref} style={{ position: "relative" }}>
    {lines.map((line, index) => <Menu key={line.id} lineId={line.id}>
      <div data-line-id={line.id} data-absolute-index={index}
        onPointerDown={event => drag.onPointerDown(event, line.id)}>
        {line.words.map(word => word.text).join("")}
      </div>
    </Menu>)}
    <div style={{ position: "absolute", left: 0, right: 0, height: 2,
      pointerEvents: "none", background: "currentColor",
      display: "var(--drop-indicator-display, none)",
      top: "var(--drop-indicator-y, 0px)" }} />
  </div>;
}
```

hook 还返回 `isDragging`、`isDraggingSource`。绝对索引必须对应完整文档顺序（虚拟列表不可使用窗口内索引）。编辑模式外只提供选择，不进行拖拽编辑；右键菜单也仅在编辑模式可用。组件卸载时取消手势。上述示例仅展示手势接线，实际列表还需订阅 `document.onChanged` 触发重渲染，例如：

```tsx
import { useEffect, useState } from "react";
const [snapshot, setSnapshot] = useState(() => host.document.readSnapshot());
useEffect(() => {
  const sub = host.document.onChanged(() => setSnapshot(host.document.readSnapshot()));
  setSnapshot(host.document.readSnapshot());
  return () => sub.dispose();
}, [host]);
// 在组件中使用 snapshot.lines 渲染。
```

## 8. 音频与 BPM

### `host.audio`

| 方法 | snippet |
| --- | --- |
| `getState()` | `const audio = host.audio.getState();` |
| `onChanged(listener)` | `const sub = host.audio.onChanged(state => console.log(state.currentTimeMs));` |
| `registerProvider(provider)` | `const sub = host.audio.registerProvider(provider);` |
| `registerProcessor(processor)` | `const sub = host.audio.registerProcessor(processor);` |
| `registerTrack?(options)` | `const track = host.audio.registerTrack?.({ trackId: `${pluginId}.vocals`, name: "人声", volume: 0.8 });` |
| `getTracks?()` | `const tracks = host.audio.getTracks?.() ?? [];` |
| `fetch(request)` | `const r = await host.audio.fetch({ source, quality: "标准", signal });` |
| `acquire?(request)` | `const r = await host.audio.acquire?.({ source, steps: ["fetch", "load"], signal });` |
| `load(file)` | `const r = await host.audio.load({ name: "song.flac", data: bytes, type: "audio/flac" });` |

状态字段为 engineState、loaded、durationMs、currentTimeMs、playbackRate。时间字段单位为毫秒。没有 `audio.play/pause/seek` 或音频采样读取方法。

`load` 与打开音频文件相同：替换当前音频，并把音频标签合并进文档元数据（作为宿主事务）。`name` 必须带宿主支持的音频后缀，`data` 为非空 `ArrayBuffer`，`type` 可选。解码完成后返回 `HostResult<null>`：参数不合法为 `invalid-params`，解码失败为 `internal`，插件卸载为 `cancelled`。不需要额外 capability。音频字节通常来自 `host.network.download` 或 `host.files`。

#### 注册和选择音源

在 `activate` 中注册音源提供者。`providerId` 须稳定且唯一，调用 `sub.dispose()` 可提前注销。下例中的 `downloadTrack` 由插件实现，接收 `{ source, quality, options, signal }`，异步返回 `TrustedJsAudioFetchResultV0`。

```ts
const sub = host.audio.registerProvider({
  providerId: `${pluginId}.music`,
  name: "示例音源",
  supports: {
    platformIds: ["com.example.music"],
    links: [{ host: "music.example.com", pathPrefix: "/song/" }],
    quality: ["省流", "标准", "高质量", "无损", "Hi-Res"],
  },
  options: [{ id: "cache", label: "使用缓存", type: "boolean", defaultValue: true }],
  fetch: downloadTrack,
});
```

`source` 可传 `{ kind: "platform-track", platformId: "com.example.music", trackId: "001" }` 或 `{ kind: "link", url: "https://music.example.com/song/001" }`。歌曲 ID 保留为字符串。HTTPS 链接按主机精确匹配，`pathPrefix` 可选。指定 `quality` 时只匹配支持该音质的提供者，指定 `providerId` 时只尝试该提供者。

`options` 支持布尔项（`boolean`）和单选项（`select`，另传 `choices: [{ value, label }]`）。宿主按选项 ID 依次取本次有效覆盖值、用户保存值、声明的 `defaultValue`。`options: { cache: false }` 仅覆盖本次的缓存选项。音质依次使用本次指定值、宿主偏好、提供者默认值。凭证由插件自行管理，文件名和错误信息不得包含带鉴权参数的 URL。

`fetch` 只获取音频。成功后用 `await host.audio.load(r.file)` 加载，实际来源和提供者见 `r.source`、`r.providerId`。失败时读取 `r.error.category` 和 `r.error.retryable`，取消时类别为 `cancelled`。

提供者成功时返回 `{ ok: true, source, providerId, file, attribution? }`，失败时返回 `{ ok: false, error: { category, message, retryable } }`。宿主排除禁用和不匹配的提供者，按用户首选、用户排序、`priority` 降序、ID 升序选择。同一请求中每个提供者最多尝试一次。

- 只有未指定 `providerId`，且错误为 `unavailable`、`network`、`rate-limited` 或 `provider-error` 并标记 `retryable: true`，才会尝试下一候选。
- `unsupported-source`、`not-found`、`authentication-required`、`invalid-audio` 和 `cancelled` 均停止获取。所有候选都失败时返回最后一次错误。

#### 注册处理器和执行多步骤路由

下例在激活时注册两个处理器。插件自行实现 `toWav` 和 `normalizeWav`，两者均按 `TrustedJsAudioProcessorV0["process"]` 签名返回完整的 WAV 文件。仅在用户发起操作时调用 `openTrack`。

```ts
const convert = `${pluginId}.convert`;
const normalize = `${pluginId}.normalize`;
host.audio.registerProcessor({
  processorId: convert,
  name: "转换为 WAV",
  supports: { inputExtensions: ["flac", "mp3"], outputExtensions: ["wav"] },
  process: toWav,
});
host.audio.registerProcessor({
  processorId: normalize,
  name: "音量归一化",
  supports: { inputExtensions: ["wav"], outputExtensions: ["wav"] },
  process: normalizeWav,
});

async function openTrack(signal: AbortSignal) {
  if (!host.audio.acquire) throw new Error("当前宿主不支持指定音频处理路由");
  const result = await host.audio.acquire({
    source: { kind: "platform-track", platformId: "com.example.music", trackId: "001" },
    steps: ["fetch", "process", "load"],
    route: [convert, normalize],
    signal,
  });
  if (!result.ok && result.failedStep === "process") {
    console.warn(result.processorId, result.error.category, result.completedSteps);
  }
  return result;
}
```

处理器 ID 稳定且唯一。输入、输出扩展名各至少一个，使用不带点的小写字符串。处理器选项沿用布尔和单选声明，ID 在处理器内唯一，单选默认值必须在候选中。当前路由传入 `kind: "file"` 的 `input.file` 和选项默认值。SDK 另定义了 `kind: "host-stream"`，用 `name`、可选 `type` 和一次性 `stream` 表示从头读取的编码音频。处理器应按 `kind` 区分输入。

成功返回 `{ ok: true, file, metadata? }`。下一步接收上一步输出和原始 `source`、`providerId`（本地文件可缺省）。宿主不保存中间文件，也不向下一步传递处理器的 `metadata`。失败返回与提供者同形的错误，类别为 `unsupported-input`、`invalid-options`、`invalid-audio`、`cancelled` 或 `processor-error`。

| `acquire` 的 `steps` | 行为 |
| --- | --- |
| 省略或 `["fetch"]` | 只获取文件，不处理、不加载 |
| `["fetch", "load"]` | 按宿主处理范围应用默认路由，再加载 |
| `["fetch", "process"]` | 返回路由的最终文件，保留当前会话 |
| `["fetch", "process", "load"]` | 执行路由并加载最终文件 |

只有包含 `"process"` 才能传入 `route`。显式数组覆盖本次顺序，重复 ID 逐次执行，空数组跳过处理。省略时按请求开始时的宿主设置执行。默认处理范围包括打开文件、插件 `load` 和提供者音频。用户将范围缩至「打开文件」后，仅拖放和文件选择器自动应用默认路由。单次显式路由仍然有效。

`completedSteps` 只记录成功步骤。例如上例归一化失败时，记录为 `["fetch", { processorId: convert }]`。失败时按 `failedStep` 区分参数（`steps`）、获取（`fetch`）、处理（`process`）和加载（`load`）。参数和加载错误读取 `error.code`，获取和处理错误读取 `error.category`。处理器缺失、抛错或输出无效会停止路由，不自动重试或加载原文件。加载前失败不会替换会话。

提供者和处理器均在插件卸载或注册句柄释放时注销。收到 `input.signal` 的中止事件后应停止下载或计算，取消未读完的流。取消会阻止后续回退、处理和加载，已开始的 `load` 不支持中断。

#### 注册和混音多条音轨

插件可在运行时动态注册多条命名音轨，通过宿主内置混音器将它们与主音轨各自经过独立 `GainNode` 合并到主输出。已注册的音轨会自动出现在左下角音频入口面板（音符图标的悬停卡片）中，并附带独立的实时音量滑块。

```ts
const vocals = host.audio.registerTrack?.({
  trackId: `${pluginId}.vocals`,
  name: "人声",
  volume: 0.8,
});
if (vocals) {
  vocals.setName("主唱人声");
  vocals.setVolume(0.6);
  const result = await vocals.load({
    name: "vocals.flac",
    data: bytes,
    type: "audio/flac",
  });
  if (!result.ok) console.warn(result.error.code, result.error.message);
  // 可选：为该音轨生成频谱图并叠加到宿主频谱图视图
  const spec = await vocals.generateSpectrogram?.({ name: "人声频谱" });
  if (spec && !spec.ok) console.warn(spec.error.code, spec.error.message);
  console.log(vocals.getState());
  // 提前注销并释放解码器、混音节点与对应频谱图叠加层
  vocals.dispose();
}
```

- **参数与校验**：`trackId` 须为非空、全局唯一字符串，且不能使用保留 ID `"main"`；`name` 须为非空字符串（宿主会裁剪首尾空白）；`volume` 默认为 `1`，有效范围 `[0, 1]`。
- **句柄方法**：`id`、`getState()`（返回 `{ id, name, volume, loaded, durationMs }`）、`setName(name)`、`setVolume(volume)`、`load(file)`（返回 `HostResult<null>`，错误码同 `host.audio.load`）、`generateSpectrogram?(options)`（`options.name` 指定叠加频谱图显示名称，默认沿用音轨名；`options.file` 可选，默认使用该音轨最近 `load` 的音频文件）和 `dispose()`。
- **播放与混音行为**：各音轨共享主音轨的播放、暂停、跳转、倍速与拉伸算法；主音量滑块控制合并后的总输出音量，单轨滑块控制对应音轨的独立增益。
- **频谱图叠加**：当存在插件生成的音轨频谱图时，宿主频谱图组件右侧栏会在原有按钮上方以分隔线隔开，为每份频谱图显示独立的开关按钮（悬停显示自定义名称），点击可在轨道上叠加或取消叠加显示。
- **生命周期**：调用 `track.dispose()` 或插件卸载时，宿主会自动停止并销毁该音轨对应的解码引擎、断开混音节点、清理对应的频谱图叠加层，并将其从左下角面板与频谱图右侧栏移除。

#### 迁移旧音源菜单

1. 将旧命令中的来源解析、授权检查和下载逻辑提取到提供者的 `fetch`。返回文件，由宿主负责处理与加载。保留独立的登录、退出和元数据功能。
2. 在同一版本注册提供者并删除对应的 `host.menus.register` 与 `contributes.menus` 条目。仍需复用的内部命令可以调用 `acquire`。旧宿主缺少该方法时，若只需获取再加载，可在 `fetch` 成功且未取消后调用 `load`。
3. 在统一入口检查来源匹配、音质、取消和加载，禁用插件后确认音源消失。逐个迁移其余插件。开发加载时检查菜单警告，正式构建和打包会拒绝可静态识别的违规菜单命令。

### `host.bpm`

| 方法 | snippet |
| --- | --- |
| `connect(sidebarViewId, onTap)` | ``const connection = host.bpm.connect(`${pluginId}.beats`, seconds => console.log(seconds));`` |
| `setTapMode(mode)` | `host.bpm.setTapMode("key");`，可选 off/key/spectrogram |
| `getTapKeyLabel()` | `const label = host.bpm.getTapKeyLabel();` |
| `applyCalibration(result)` | `host.bpm.applyCalibration({ bpm: 120, baseBpm: 120, anchorTick: 0, confidence: 1, ticks: [0, 0.5, 1] });` |
| `getState()` | `const state = host.bpm.getState();` |
| `onChanged(listener)` | `const sub = host.bpm.onChanged(state => console.log(state.status));` |
| `setScale(scale)` | `host.bpm.setScale(2);` |
| `setFollowPlaybackRate(value)` | `host.bpm.setFollowPlaybackRate(true);` |
| `setShowBeatLines(value)` | `host.bpm.setShowBeatLines(true);` |
| `tap(timeSeconds?)` | `host.bpm.tap();` 或 `host.bpm.tap(1.5);` |
| `reset()` | `host.bpm.reset();` |

先用 `views.registerView` 注册自己的侧栏，再调用 `connect`。同一时间只能连接一个提供者。启用 `key` 或 `spectrogram` 输入前须建立连接。调用 `connection.dispose()` 可提前释放连接。

BPM 的 ticks、anchorTick、onTap 与 tap 参数单位为**秒**，不要与歌词毫秒混用。无参 tap 使用宿主校准过的音频时钟。scale 范围为 1/64–64，校准 bpm 范围为 20–400、baseBpm > 0、confidence 为 0–1；anchorTick 非负，ticks 非负且严格递增，数量不超过 100000。状态为 idle/analyzing/completed/error，只有 completed 有 bpm/ticks 等结果字段。reset 恢复当前音频的原分析；校准属于音频会话，不是项目文档内容。

## 9. 分词与罗马音预测

### `host.segmentation`

```ts
// isKanaOnly(text)
const kana = host.segmentation.isKanaOnly("かな");
// getConfig?() / setConfig?(config)：SDK 中为可选成员，当前真实宿主已接通。
const config = host.segmentation.getConfig?.();
if (config) host.segmentation.setConfig?.({ ...config, splitEnglish: true });
// segmentText(input, segments?)：省略 segments 自动分词；提供时按显式片段分配时间。
const automatic = await host.segmentation.segmentText({ text: "你好", startTime: 0, endTime: 1000 });
const explicit = await host.segmentation.segmentText(
  { text: "你好", startTime: 0, endTime: 1000 }, ["你", "好"],
);
```

配置包含 splitCJK、splitEnglish、punctuationMode（merge/standalone）、punctuationWeight、removeEmptySegments、ignoreListText、customRules、lang。`setConfig` 修改宿主共享分词偏好，不能当作仅当前调用的局部配置。segmentText 返回 `{ text, startTime, endTime }[]`，不写文档；时间为毫秒。需要应用结果时自行构造文档操作并保留 revision 保护。

### `host.romanization.registerPredictor(predict)`

```ts
const provider = host.romanization.registerPredictor((words, romanization) => {
  const parts = romanization.trim().split(/\s+/);
  return words.map((_, index) => parts[index] ?? "");
});
```

这是最简单的按空白分配示例，并非语言算法。回调同步返回与 words 索引对齐的字符串数组；最近的活动注册生效，dispose 后恢复上一提供者。它为编辑器提供建议，不直接改文档。

## 10. 格式转换

### `host.formats.register(provider)`

```ts
host.formats.register({
  formatId: `${pluginId}.plain`, title: "示例纯文本", extensions: ["txt"],
  mimeType: "text/plain", order: 100,
  importer: ({ text }) => ({
    lines: text.split(/\r?\n/).map(text => ({
      words: [{ text, startTime: 0, endTime: 0, emptyBeat: 0, romanText: "" }],
      translation: "", romanization: "", isBackground: false, isDuet: false,
      ignoreSync: false, startTime: 0, endTime: 0,
    })), metadata: [],
  }),
  exporter: ({ document }) =>
    document.lines.map(line => line.words.map(word => word.text).join("")).join("\n"),
});
```

至少提供 `importer` 或 `exporter`，两者都支持异步。扩展名使用不带点的小写字符串，首个用于导出。`importer` 返回无 ID 的行和元数据。`exporter` 收到公开文档与 `fileName`，返回字符串。宿主根据注册生成文件菜单入口，并负责文件选择、未保存确认、文件名和导入事务。此处的纯文本示例只保留原文。

### `host.formats.enableLocalizedTtml()`

原生 TTML 导入会读取多语言轨道。调用 `host.formats.enableLocalizedTtml()` 后，原生 TTML 导出包含 `line.localized` 中的备选轨道。只要仍有活动注册，该行为就会持续。返回的 `DisposableV0` 可提前释放，停用插件时宿主会自动释放注册。

## 11. 存储、网络与专用桥接

### `host.storage.kv`

| 方法 | snippet |
| --- | --- |
| `get(key)` | `const value = await host.storage.kv.get("preferences");` |
| `set(key, value)` | `await host.storage.kv.set("preferences", { enabled: true });` |
| `delete(key)` | `await host.storage.kv.delete("preferences");` |
| `keys()` | `const keys = await host.storage.kv.keys();` |

值为 `JsonValue`，缺失时 `get` 返回 `null`。读取后验证业务结构，写入和删除需要等待 Promise。IndexedDB 按插件 ID 隔离，停用保留数据，卸载删除数据。

### `host.files`

在清单中声明 `files.local`，从按钮点击等用户操作调用 `host.files.open()`。宿主打开文件选择器，用户取消时返回 `null`。默认以只读方式打开，返回的句柄只提供文件名和操作方法。

清单可用 `fileExtensions: ["onnx", ".safetensors"]` 声明默认可选后缀。单次请求可用 `host.files.open({ mode: "read", extensions: ["gguf"] })` 替换默认列表。省略 `extensions` 时使用清单默认值，两处都省略时允许所有文件。`open("read")` 和 `open("readwrite")` 同样使用清单默认值。

列表须包含 1 至 64 个条目。后缀可带前导点，忽略大小写。去掉点后长度最多为 15 个字符，须以 ASCII 字母或数字开头，其余也可使用 `+`。`*.*` 允许选择任何文件。开发模式下，清单默认值或单次请求显式使用 `*.*` 会先显示全屏确认。

`readChunk(offset, length)` 按字节偏移读取，单次最多 4 MiB。在文件末尾返回短块或空块。大型文件可逐块交给支持分段输入的加载器，宿主只读取每次请求的范围。

```ts
const file = await host.files.open();
if (!file) return;
try {
  const chunkSize = 4 * 1024 * 1024;
  for (let offset = 0; ; offset += chunkSize) {
    const chunk = await file.readChunk(offset, chunkSize);
    if (chunk.byteLength) await consumeModelChunk(chunk);
    if (chunk.byteLength < chunkSize) break;
  }
} finally {
  await file.close();
}
```

`host.files.open("readwrite")` 会先请用户确认可覆盖所选文件。取得句柄后，`file.write(data)` 可用 UTF-8 字符串或 `ArrayBuffer` 原子替换文件内容。Web 端需要浏览器支持 File System Access，首次写入应由用户操作触发，以便浏览器请求授权。句柄在显式关闭、插件成功选择另一文件、编辑器新建或切换文档、页面刷新或插件停用时失效。取消选择会保留已有句柄。

### `host.network`

`host.network.request` 发送匿名 HTTP 请求并返回完整的 UTF-8 文本；`host.network.download` 发送匿名 GET 并返回完整的二进制 `ArrayBuffer`，可报告下载进度。插件可将需要离线复用的结果存入 `host.storage.kv`。重试属于宿主内部能力。

在清单中填写实际请求的主机名，例如 `"networkDomains": ["api.example.com"]`。宿主用 `VITE_NETWORK_PROXY_DOMAINS` 对照清单并提示 Web 兼容性。Web 端使用浏览器的 `fetch`，跨域请求仍受 CORS 约束。Tauri 桌面端通过原生 HTTP 传输。

SDK 0.1.4 新增可选方法 `host.network.requestWithAuthorization(request, authorization)`。插件可把其自己取得的授权值（例如 `Bearer …` 或 `Key …`）作为第二个参数传入。宿主要求 `network.http`，仅向清单中精确声明的 HTTPS 主机默认端口发送，并拒绝重定向。普通请求的 `headers` 仍拒绝 `Authorization`。Web 端要求目标服务的 CORS 预检允许 `Authorization` 请求头。若网关没有开启对应许可，插件应在文档中注明使用 Tauri 桌面版，并在调用前检测该方法是否存在。

```ts
// isOffline()
const offline = host.network.isOffline();
// request(request)
const result = await host.network.request({
  url: "https://api.example.com/data.json", method: "GET", timeoutMs: 10000,
});
if (!result.ok) {
  host.ui.notify({ level: "error", message: result.error.message });
} else if (!result.value.ok) {
  host.ui.notify({ level: "error", message: `HTTP ${result.value.status}` });
} else {
  console.log(result.value.body); // UTF-8 文本；JSON 仍需自行解析和校验。
}
```

```ts
// download(request, options?)
const audio = await host.network.download(
  { url: "https://cdn.example.com/song.mp3", timeoutMs: 120000 },
  { onProgress: (received, total) => total && host.ui.notify({
    id: "download", level: "info", message: "下载中", progress: received / total, persistent: true,
  }) },
);
if (audio.ok && audio.value.ok)
  await host.audio.load({ name: "song.mp3", data: audio.value.body });
```

`method` 支持 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`。请求体为 UTF-8 文本，上限 1 MiB，响应上限 8 MiB。`download` 只接受不带请求体的 `GET`（否则 `invalid-params`），响应上限为 `HTTP_DOWNLOAD_MAX_BYTES_V0`（256 MiB），其余 URL、请求头、超时、离线与错误规则同 `request`。整个响应在内存中缓冲；`onProgress(received, total)` 在收到数据时调用，无 Content-Length 时 `total` 为 `undefined`，回调抛错不会中断下载。URL 须为绝对 HTTPS 地址，本地环回地址也支持 HTTP。`Authorization`、`Cookie` 等保留请求头会被拒绝。离线模式、超时和取消返回 `network-unavailable`，超大响应返回 `payload-too-large`。HTTP 4xx/5xx 仍返回 `HostResult.ok: true`，检查 `result.value.ok` 判断 HTTP 是否成功。

### `host.github`：受限宿主桥接

`authenticate(token)`、`getIdentity()`、`logout()` 和 `post(path, body)` 是 `github.auth` 提供方专用接口。普通插件通过声明依赖并使用 `host.commands.execute` 调用该提供方公开的命令，命令合同以提供方文档为准。

## 12. 国际化、依赖与覆盖

### `host.i18n`

在 manifest 添加 `"contributes": { "strings": ["strings/ui.json"] }`，对应文件内容：

```json
{
  "hello": { "default": "Hello {name}", "zh-CN": "你好，{name}" }
}
```

```ts
// t(key, params?)：缺失 key 时返回 key；支持 {name} 插值。
const greeting = host.i18n.t("hello", { name: "读者" });
// onLocaleChanged(listener)：语言或覆盖层改变后重新读取文案。
const sub = host.i18n.onLocaleChanged(locale => console.log(locale, host.i18n.t("hello")));
const locale = host.i18n.locale;
```

字符串表按当前 locale、基础语言、`default` 回退。条目支持纯字符串或 `{ default: "Run", "zh-CN": "执行" }`。同一个 key 可分布在多个已声明文件中，合并后须有 `default`，每种语言只能声明一次。ZIP 中的文件路径为 `resources/<entry>`。需要由语言包替换的 React 文案，通过字符串表和 `host.i18n.t` 提供。

依赖写在完整 manifest，最多 16 项：

```json
{ "dependencies": [{ "id": "example.provider", "version": "^1.0.0", "optional": false }] }
```

默认按 `"dependencyFailureMode": "block"` 处理。必需依赖缺失、禁用、未就绪或版本不匹配时，插件保持已启用状态，依赖补齐后才激活。声明 `"dependencyFailureMode": "partial"` 可以先激活，把依赖调用放到对应功能里，并处理 `host.commands.execute` 返回的拒绝。宿主会提供打开插件商店或已安装列表的入口。可选依赖不可用时插件仍可激活。

局部覆盖是声明式资源，不执行目标代码。例如语言包 manifest 片段：

```json
{
  "dependencies": [{ "id": "example.provider", "version": "^1.0.0" }],
  "overrides": [{ "pluginId": "example.provider", "kind": "localization", "entry": "overrides/zh.json" }]
}
```

资源 `overrides/zh.json` 示例：

```json
{ "/strings/hello": { "default": "Hello", "zh-CN": "你好" } }
```

覆盖类型为 localization/icons，目标必须是必要依赖。仅允许目标发布的文本表面和白名单图标；不能覆盖 handler、ID、capability、激活行为等。未知表面会被过滤并产生诊断。运行时按启用顺序叠加，停用后回退。声明的字符串表/覆盖资源必须存在于包中，不能携带未声明资源。

## 13. 主题能力

主题没有 activate，也没有可调用的 host 方法。完整 manifest 最小例：

```json
{
  "id": "example.theme", "name": "示例主题", "version": "1.0.0",
  "kind": "theme", "runtime": "none", "themeApiVersion": 0,
  "appearance": "both", "tokens": "tokens.json"
}
```

`tokens.json`：

```json
{
  "tokenVersion": 0,
  "color": { "accent": "#8064ee", "textPrimary": "#222222" },
  "dark": { "color": { "textPrimary": "#eeeeee" } }
}
```

token 组：color、font、spacing、lyrics、spectrogram、background、surfaces；light/dark 可覆盖颜色、歌词、频谱、背景和表面组。合法键：

| 组 | 可用键 |
| --- | --- |
| color | panelBackground、textPrimary、textSecondary、accent、border、danger |
| font | family、monoFamily、scale |
| spacing | scale、radius |
| lyrics | lineBackground、lineSelectedBackground、lineHoverBackground、wordText、wordSecondaryText、wordHighlight |
| spectrogram | background、playhead、lineSegment、wordSegment、gapSegment、waveform |
| surfaces | appRoot、titleBar、ribbonBar、dropdownMenu、playControls、modalLarge、modalMedium、modalSmall |

`background.kind` 支持 `solid`、`gradient` 和 `none`。`surfaces` 还支持 `kind: "image"` 和可选的 `scrim` 叠色。图片用 `value: "asset:cover.png"` 引用包内资源。设置 `modalSmall` 或 `modalMedium` 背景前须提供 `modalLarge` 回退。`light` 或 `dark` 覆盖 `color.accent` 或某个 surface 时，基础 token 须定义对应项。

把图片和字体平铺在主题项目根目录的 `assets/` 下，例如 `assets/cover.png`。运行 `pnpm run pack` 后，ZIP 的 `manifest.json` 顶层会生成 `"assets": { "cover.png": { "mime": "image/png" } }`，图片原始字节位于 `assets/cover.png`。资源名区分大小写，最多 64 个字符，以 ASCII 字母或数字开头，其余字符可用字母、数字、点、下划线和连字符。图片支持 PNG、JPG/JPEG、WebP、GIF 和 SVG，每个文件最多 3 MiB。字体支持 WOFF2、WOFF、TTF 和 OTF，每个文件最多 50 MiB。每个主题最多 30 个图片和字体文件，ZIP 解压后的总大小上限为 64 MiB。

可通过 `styles: ["theme.css"]` 引入受校验的 CSS，包内资源使用 `url(asset:cover.png)` 或对应的字体文件名。

```css
[data-slot="lyric-editor"] [data-part="lyric-word"] { color: #8064ee; }
```

宿主 slot：app-root、background-layer、title-bar、ribbon-bar、sidebar、lyric-editor、preview、audio-controls、spectrogram、plugin-form。part：lyric-line、lyric-word、form-field、form-group、form-note、form-footer。只能使用协议允许的选择器、属性和资源引用，不能覆盖 `data-amll-protected` 区域。

`scope` 默认为 `global`。限定插件时使用 `"scope": { "pluginId": "example.provider" }`，并声明目标为必需依赖。目标可通过 `contributes.themeParts` 发布以 `<pluginId>.` 开头的 part。插件作用域主题由宿主添加样式锚点，须省略全局 `color.accent`、`surfaces` 和 `:root` 样式。用户在宿主主题界面应用、预览或恢复主题。

## 14. 验证与发布

先运行插件自己的 `pnpm test`、`pnpm run pack`，再在目标宿主安装生成的 ZIP，验证触发入口、正常操作、取消/冲突/错误、禁用、启用、刷新和卸载。React 视图、编辑手势、主题效果、文件选择和桌面 WebView 必须用实际界面验收。

示例测试可使用 SDK 的 `@amll-ttml-tool/plugin-sdk-js/testing` 导出的 `MockTrustedJsHost` 与 `createTrustedJsHostUnderTest`；API 的 `runHostContractTests` 位于 `@amll-ttml-tool/plugin-api/testing`。这些是测试工具，不是运行时 host 方法；mock 不能证明真实 DOM、持久化或网络可用。

本地验证商店安装时，给 `pack` 和 `serve` 传入同一个输出目录，让 catalog 和 ZIP 位于同一目录。

```sh
pnpm run pack --out-dir dist/store
pnpm serve --out-dir dist/store
```

把 `serve` 打印的 catalog URL 添加到「管理插件 → 插件设置」的第三方提供者列表，再到「可用插件 → 在线」刷新。宿主以 catalog URL 为基准解析每条 `entry`。Toolkit 的默认输出将 catalog 写入 `dist/plugins/`，而生成的 `entry` 以 `plugins/store/` 开头。若发布默认输出，须将 catalog 放在站点根目录，或将条目的相对路径改为 `store/<sha256>.zip` 后继续在 `/plugins/` 提供 catalog。

商店支持 ZIP 和 JSON 包。每条 catalog 记录须带 64 位小写十六进制 `sha256`。宿主先校验下载包的字节摘要，再核对包的 ID、版本和 API 版本。发布时保留包的原始字节。Web 商店的 catalog 和安装包须能通过浏览器跨域读取。刷新目录只更新可用版本信息，已安装的功能插件继续使用本地已验证的模块。
