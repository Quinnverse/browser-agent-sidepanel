# Browser Agent R2 · Chrome 页面助手

作者：Quinnverse · <https://quinnverse.tech>

Chrome MV3 + React + TypeScript + Vite 扩展。用户在真实 Side Panel 输入自然语言，OpenRouter 生成结构化计划；用户确认后，扩展逐步查找、滚动、点击普通同源链接，或在单独预览确认后填写普通文本框。每步重新观察，最终结果必须附最新页面的真实文字依据。

## 安装构建目录

在桌面 Chrome 打开 `chrome://extensions`，开启右上角“开发者模式”，点击“加载已解压的扩展程序”，选择本工程的 **`outputs/chrome-agent`** 目录。不要选择工程根或仅选择 HTML 文件。

打开普通 HTTP(S) 页面，点击工具栏扩展图标（如未显示，先在扩展菜单固定“Browser Agent · 页面助手”）。R2使用显式action监听，在真实点击手势中同步打开Side Panel；不启用原生openPanelOnActionClick toggle。Chrome的临时访问由实际URL可见性与脚本注入结果验证，不把面板打开或action回调本身当作授权证明。点击面板“授权当前网站并读取”确认页面。如果页面权限不足，将只针对当前来源请求可选权限；拒绝后不读取页面。切换标签后要重新点击扩展图标，不将面板打开视为对所有标签永久授权。若出现“当前标签未获得可读访问权限”，请回到目标普通网页真实点击扩展图标；若出现“当前标签与工具栏入口不同”，不得继续用旧快照，必须在新目标页重新点击工具栏。

Chrome 最低版本声明为116；R2实际测试版本、首次授权及复现结果见与ZIP并列交付的 `R2-Final-Acceptance.md` 和 `R2-Regression-Matrix.md`。构建成功不等于 Chrome 验收通过。

## 从源码构建

需要 Node.js 和 npm；开发时已使用 Node 24.13.0 / npm 11.6.2。依赖版本由 `package-lock.json` 固定。无需安装全局 CLI。

```sh
# 先进入你实际解压的 Browser-Agent-R2 工程根目录
npm ci
npm run build
npm test
```

`npm run build` 先做 TypeScript 检查，再用 Vite 构建面板和 Worker，用 esbuild 构建隔离世界 Content Script，最终复制 Manifest。输出是可加载的 `outputs/chrome-agent`。重新构建后，在 Chrome 扩展管理页点击“重新加载”，并刷新要测试的网页。**重载扩展会清除会话 API Key，需要重新配置。**

`npm run test:session` 会启动R2独立Profile及默认本地4387端口受控页；在该浏览器的真实Side Panel本地配置Key，保持该命令运行，再于第二个终端执行 `npm run test:live`。`npm run test:e2e` 和 `npm run test:faults` 使用各自独立测试配置，无有效Key也可运行；后者用Chrome原生Fetch域故障注入，不代表真实模型推理。

`npm run dev` 只是前端开发辅助，不是扩展权限或真实 Side Panel 的替代品；实际验收必须加载构建目录。

## OpenRouter 本地配置

展开“模型与隐私设置”，在密码型输入框填写自己的 OpenRouter API Key。密钥不写入代码、`.env`、日志、快照或报告；只存于 `chrome.storage.session`，仅可信扩展上下文访问。非敏感模型选项存于 `chrome.storage.local`。浏览器退出、扩展重载、更新或禁用后，会话密钥可能被清除。

勾选数据外发同意，再点击刷新图标获取实时模型目录。模型按结构化输出支持和参考价格排序，价格显示为输入/输出每百万 Token 的美元参考价。**目录来自 OpenRouter，不等于账户一定能调用该模型。**选择模型后点击“测试鉴权与连接”；测试会验证 `/key`，并进行一次不含页面数据的最小模型调用，因此可能产生模型费用。

必要页面内容将发送到 **OpenRouter，并可能由外部模型提供商处理**。本地过滤不是通用 DLP 保证，不应在含账户秘密、支付或认证信息的页面使用。无需将账户 Key 发给开发者或写进交付文件。

默认请求超时 30 秒，最大输出 3072 Token，每任务最多 6 次模型调用、预算 $0.05。可在设置中调整输出、预算、次数和模式。每次付费请求前，根据实时价格、输入 UTF-8 字节保守估算、输出上限与每请求费用预留预算，并使用 provider.max_price 限制路由价格。未知结果或错误请求按预留额保守记账；不自动重复付费请求。预算是本应用的请求约束，不是对第三方最终账单的保证；生产使用可同时设置 OpenRouter Key 的服务端额度上限。

自动模式优先使用 `response_format: json_schema`、`strict: true` 和 `provider.require_parameters`。如果模型不支持严格 Schema，用户可以选择“验证后解析”；此模式也只接受一个完整 JSON 文档，经过本地 Schema 校验、动作策略校验后才能执行。不会从解释文字中截取代码或直接执行模型原文。严格请求失败不偷偷重发付费降级请求。

界面区分鉴权失败、额度不足、访问拒绝、模型不存在、限流、超时、网络错误、输出截断与结构不合法，不显示服务原始错误正文。

## 使用流程

先读取当前页面，再输入任务并点击“生成安全计划”。规划本身不执行页面副作用。查看目标、步骤和填写预览，点击“开始执行”。每次 FILL_TEXT 还会停在“确认填写”，只有再次确认才填写，并真实回读；Agent 不执行提交动作。

取消会阻止后续步骤和迟到模型响应，但不能撤销已经发生的滚动、导航或填写。面板关闭会中断本次执行；重开后重新观察和规划，不自动重放未知动作。检查点只保留任务状态、标签绑定及步骤状态，不持久保存页面正文或用户任务全文。

普通填写仅支持非敏感的 text/search 输入和 textarea，使用原生 value setter 与输入事件。禁止密码、验证码、支付、个人身份等字段，禁止自动提交。**网页自身的输入监听可能触发自动保存，扩展不能保证所有网页不会产生这类副作用；填写确认会提示此风险。**

## 建议真实场景

MDN 起点：`https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array`

> 找到 Array.prototype.map()，滚动到对应链接并打开详情，告诉我它返回什么，并引用页面示例。

W3Schools 起点：`https://www.w3schools.com/jsref/jsref_obj_array.asp`

> 找到 map() 条目并打开详情，告诉我返回值类型，引用详情页的依据。

独立受控表单是 `tests/fixtures/form.html`；Chrome测试会通过本地 HTTP 服务访问它，而不是以受限 file URL 加载。该页面用于填写回读、无提交、歧义和敏感字段测试，**不能替代真实网站验收**。

## 权限与明确边界

使用 sidePanel、activeTab、scripting、storage。OpenRouter 主机权限仅用于 API；网页访问依靠 activeTab 或用户对精确来源的可选授权。可选主机范围预声明 HTTP(S)，但不在安装时全部授予。没有 cookies、debugger、downloads 或广泛常驻网页权限。

仅顶层普通 HTTP(S) 页面；跨来源后停止。拒绝新标签、下载、javascript/data URL、支付、删除、发送、发布、授权和提交类动作。网页内容是低信任数据，不能改变用户任务、权限、动作白名单或让模型执行任意 JS/CSS/XPath。目标不存在、同名歧义、遮挡或页面变化时停止，不选第一个猜测执行。

不支持 Chrome 内部页面、Web Store、file URL、跨域 iframe、复杂 Shadow DOM、验证码、登录自动化和要求可信用户输入事件的控件。DOM 合成点击不是 OS 鼠标输入；只有观察到预期页面结果才算成功。不承诺所有网站兼容。

## 文件和测试

架构详见 `outputs/架构说明.md`；R2结果详见与ZIP并列交付的 `R2-Regression-Matrix.md` 和 `R2-Final-Acceptance.md`；已知产品边界仍见 `outputs/已知限制.md`。R2真实截图及结构化记录在 `outputs/r2-evidence/`。Phase 1结果不是R2验收证据。

`npm test` 是单元测试。`npm run test:e2e` 运行真实 Chrome 页面动作测试，但**不含真实 LLM 规划**；`npm run test:live` 才运行 UI → OpenRouter → 真实页面的完整闭环，必须先在本地R2验收浏览器配置Key。测试不修改生产默认的入口策略。`npm run test:fresh` 会打开一个全新Profile且不预先触发扩展action或授予站点权限，用于用户真实工具栏点击验收。两类结果分开记录。

自动化需要官方 Chrome for Testing 放在 `.work/tools/` 的默认位置，或通过 `CHROME_EXECUTABLE` 指向可用测试浏览器；绝不自动修改日常 Chrome 配置。测试会自行创建`.work/debug`和R2证据目录；可通过`AGENT_FIXTURE_PORT`指定闲置本地受控页端口，通过`AGENT_SESSION_PROFILE`指定验收Profile名称。首次真实工具栏点击不能由CDP结果替代；源码不包含浏览器二进制、个人浏览器配置或模型凭据。

## 官方接口依据

模型和请求字段以 [OpenRouter结构化输出](https://openrouter.ai/docs/guides/features/structured-outputs)、[模型目录](https://openrouter.ai/docs/api-reference/models/get-models)、[Chat Completions](https://openrouter.ai/docs/api-reference/chat-completion)、[Key与额度接口](https://openrouter.ai/docs/api/reference/limits)、[Provider Routing](https://openrouter.ai/docs/guides/routing/provider-selection) 为准。Chrome测试方法依据 [Playwright扩展文档](https://playwright.dev/docs/chrome-extensions) 和 [Chrome调试协议Extensions域](https://chromedevtools.github.io/devtools-protocol/tot/Extensions/)。

## R2五文件分发与冻结验收

最终交付为Browser-Agent-R2-Final.zip，以及并列的R2-Root-Cause.md、R2-Regression-Matrix.md、R2-Final-Acceptance.md和R2-SHA256.txt。三个报告不放入ZIP：这样先冻结最终ZIP，再从它全新解压做Gate D并记录确切哈希，不会为了加入最后的验收结论而改变已测试ZIP。ZIP含完整源码、构建、安装说明、测试及打包前的R2真实证据；最终Gate D结果见外置报告。报告不是扩展或测试的运行依赖。正式考试是否接受外置报告或要求另一个提交形态尚无正式说明，不自行猜测。
