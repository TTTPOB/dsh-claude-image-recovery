# dsh-claude-image-recovery

为 DeepSeek Harness 增加显式启用的 Claude gateway 图片尺寸错误恢复。收到可验证的机器错误后，只把服务器指认的图片出现位置标为原生 offload，再让当前 Agent 请求重试。原始会话事件、图片附件与消息身份保持不变。

## 启用

1. Profile 必须挂载 @deepseek-ai/dsh-compaction-image-offload；这个原生插件注册持久的 image/offload message projection。只安装依赖包而未挂载插件不够。已有挂载时不要重复注册。
2. 将本插件的构建包安装到同一 profile，并在用户维护的 patch 中使用 [配置示例](examples/cordis.patch.yml)。providers 必须显式配置；空数组禁用恢复。示例只启用 klaude-cl。
3. Gateway 和中间代理必须完整保留下面的机器错误。先在隔离 profile 验证，再自行部署到日常 profile。

插件声明 agents、sessions、llm、attachments 注入依赖。恢复监听使用 Cordis prepend 优先级，先于普通 llm-retry 处理匹配的机器错误；不依赖 Pi 从自然文案推断出的 failure.code。没有发生修复时调用 next()，其他恢复策略仍可自行决策。

## 接受的错误

主要路径是 Pi 接收 SSE response.failed 后产生的完整文本：

~~~text
image_repair_required: CGW_IMAGE_REPAIR_V1:{"version":1,"reason":"image_dimensions_exceeded","max_dimension_px":8192,"images":[{"sha256":"<64 lowercase hex digits>","mime_type":"image/jpeg","width":9000,"height":500}],"identity_scope":"gateway_input_bytes"}
~~~

也支持直连 SDK 的完整 JSON error envelope（可有精确的 422 空格前缀），要求 error.type=invalid_request_error、error.code=image_repair_required、error.message 以 CGW_IMAGE_REPAIR_V1: 开头。解析仅接受完整 JSON，不从混杂文字中搜索片段。输入上限 65,536 字符，最多 256 个非空目标；版本、身份域、正整数尺寸、超过上限的图片、MIME 和 SHA256 均验证。错误缺少 marker、unavailable、空目标或被截断时不修复。

经 sub2api 等代理时优先使用 SSE：response.error.message 必须保留，且不能有自定义错误透传规则命中并改写此失败响应。规则即使保留 message，也可能改成缺少原 code 的 upstream_error JSON，不在本插件的主要 SSE 接入保证内。直接 HTTP 422 可能被代理净化成通用错误；本插件不承诺被净化后的非流请求可恢复。Gateway 的 marker 消息应保持在其约定的 3500 ASCII 字符内，以避开 Pi 的错误截断。

## 图片选择与持久性

provider 来自失败请求事件，model 来自已经写入的 session.requestHeader().config；provider 不一致或缺失 model 时停止恢复，不使用 Agent 当前的另一条路由。插件调用 ctx.llm.imageRequestTarget(provider, model, attachment)，再用 AttachmentStore.readImageRequest 读取实际请求版本，对 image.data 的编码图片字节计算 SHA256，并与服务器的 sha256 + mime_type 精确匹配。这里的字节是从传输 base64 解码得到的图片文件字节，不是解码后的像素，也不是附件 ID 或 variantId。

选择范围限当前 surface 的 user/message 与 tool/result，排除已 offloaded、assistant 和被替换的历史节点。相同图片在多个消息中的每个匹配出现位置都会写入 targets: [{seq,imageIndexes}]。插件只追加一次 image/offload，使用原生投影的原子校验和回放；不维护私有删图表，不改写原始日志或附件。原生 provider 在后续 outgoing 请求中把这些位置变为占位文字。

读取或请求投影失败、缺原生投影、没有新目标、摘要不匹配、取消均不由本插件请求重试。读取失败会记录固定类别的安全诊断，原始失败消息交回原 waterfall；不输出本地路径、附件字节或 gateway 错误正文。当前配置改变导致请求版本摘要不同，也不会选择原图兜底。

## 开发与验证

本仓库使用 pnpm。devDependencies 的 link: 指向相邻 DeepSeek Harness checkout，仅供本工作区开发；不要把这些开发链接或整个源码目录复制到 profile。运行时依赖通过 peerDependencies 解析，要求具备 image/offload 投影、messageProjections、imageRequestTarget 与 readImageRequest API；版本范围不替代 API 检查。已验证的 checkout 包版本：Session/Agent 0.2.1-rc.1-fork1，其他相关 DSH 包 0.2.1-rc.1，Cordis 4.0.5。插件不要求安装 fork 版本 Session，也未对所有 peer 范围版本逐一验证。

~~~sh
NODE_OPTIONS=--max-old-space-size=4096 pnpm install --ignore-scripts
NODE_OPTIONS=--max-old-space-size=4096 pnpm test
NODE_OPTIONS=--max-old-space-size=4096 pnpm typecheck
NODE_OPTIONS=--max-old-space-size=4096 pnpm build
~~~

测试借用相邻 checkout 的只读源码 aliases 与 Vitest，DSH_SOURCE_ROOT 可覆盖测试源码根路径；开发依赖链接仍指向相邻 checkout。只运行本包测试，缓存和隔离附件目录位于本包忽略的 .scratch。测试含真实 Loader YAML、AgentLoop waterfall、Session 和原生 image/offload 投影；使用模拟模型而不访问真实模型。attachment-local 测试保存真实 PNG、生成实际请求版本、验证原文件不变，并从磁盘序列化的事件日志重放 offload。其他用例覆盖转码 MIME/摘要、多处相同图、非匹配图保留、取消、读失败和插件卸载。

构建导出 ESM dist/index.js 和类型声明；发布清单仅含 dist、README 和 examples。本项目不自动安装或修改真实 profile。

## Model Experience

- 成功修复后，同一轮请求重新构建；被指认的图片变为原生占位文字，其他图片仍发送。
- 图片 token 成本通常下降；请求内容变化可能改变 prompt/KV cache 命中。
- 模型不能再直接查看被 offload 的图片像素，但原始附件仍可由现有附件能力访问。

## 已知限制

只处理 agent/request-error，未挂接 compaction summary 错误。无可靠机器 marker、服务器只给自然文案、传输链改写了图片字节、或配置改变导致重投影不一致时，不自动删除图片。摘要匹配只选择服务器提供的目标，不推断其他超限图片；后续不同目标可通过另一次明确机器错误处理。没有在真实 profile、真实模型或真实网络链路运行验收。
