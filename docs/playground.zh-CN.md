---
doc-kind: reference
authority: supporting
---

# 浏览器演示页

**简体中文** · [English](playground.md) · [在线体验](https://script-vm-next.vercel.app/) · [GitHub Pages](https://momeak9.github.io/script-vm-next/)

演示页使用 Vite 和 TypeScript 构建，和 `@momeak/script-vm-next/core` 使用同一个编译器。页脚显示包版本和 Git 提交号，报告问题时请附上这两项。

## 第一次运行

1. 打开「闭包与词法作用域」。示例会自动编译，点击「运行产物」才执行。观察两次计数和最后的 `hello, vm: 42`。
2. 将初始值从 `40` 改为 `8`。旧产物此时不可运行。点击「编译」或按 ⌘/Ctrl + Enter，再运行，应得到 `hello, vm: 10`。
3. 在右侧查看生成的 IIFE，下方显示编译耗时、文件大小、字节码长度和函数数量。展开「运行时已按需组装」可查看执行方式和指令种类。参阅[运行时设计](runtime-assembly.zh-CN.md)。
4. 试试「ES6 兼容」，比较可迭代对象解构、默认参数的作用域、静态继承与标签模板行为。无需配置 Babel。示例只能说明相应用例，支持范围见[兼容性指南](compatibility.zh-CN.md)。

「停止」可中断编译或执行。「重置」会覆盖当前修改，恢复选中的示例。发生编译错误时，可根据错误码与位置排查，编译器提供行列号时还可以点击「定位源码」。复制和下载得到的是同一份 JavaScript 产物。

## 切换语言

根路径是简体中文，`en/` 是[英文版](https://script-vm-next.vercel.app/en/)。页眉的语言链接可以直接分享。两种语言都提供静态说明、常见问题和文档链接，关闭 JavaScript 仍可阅读。

在同一标签页点击语言链接时，网页通过 `sessionStorage` 临时传递所选示例和修改过的源码。目标页读取后即删除这份临时数据。源码不会写进 URL，也不会上传到编译服务器。新页面会重新编译，不会自动执行，也不保留上次运行日志。禁用浏览器存储时，请按提示先复制修改过的源码。编译器原始诊断、程序输出及用户输入保留原文。

## 隔离与限制

演示页仅接受单文件脚本，没有文件系统、安装依赖、模块导入导出、`require`、动态 `import()` 或 DOM。需要打包本地依赖时，请使用 [Node.js 文件 API](../README.zh-CN.md#文件-apinodejs)。

编译在可终止的独立 Worker 内完成。每次运行都会创建新的 Worker，位于仅允许脚本的沙箱 iframe 中。该 iframe 使用不透明来源，内容安全策略限制脚本并禁止联网。父页面校验消息来源、令牌与结构，以纯文本显示日志。

源码上限 64 KiB，编译限时 15 秒。运行产物上限 8 MiB，执行限时 3 秒，最多显示 200 条程序日志，超出后给出提示。超时或停止后会释放本次环境。异步任务受同样的生命周期限制。浏览器进程的内存并没有完全隔离，请只运行可信代码。

**下载的产物不带这些隔离措施。** 它使用目标环境的全局对象和执行权限。不要在有敏感权限的 Node.js 进程中运行来源不明的代码。

## 本地开发与验收

使用 Node.js 20.19+、22.13+ 或 24，以及 pnpm 10.34.6。在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile --ignore-scripts --registry=https://registry.npmjs.org
pnpm demo:dev
```

打开 Vite 打印的地址。预览生产构建时运行以下命令。

```sh
pnpm demo:build
pnpm demo:preview
```

静态网站输出到 `demo-dist/`，编译器库输出到 `dist/`。停止预览后运行浏览器测试，Playwright 会自行构建并启动预览服务。

```sh
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

测试使用 `http://127.0.0.1:4173/script-vm-next/`，单线程运行，失败时保存跟踪和截图。本机可用 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定 Chromium。修改 Worker、消息校验、iframe 或内容安全策略后，应复验超时恢复、日志上限、网络与 DOM 隔离。

## 发布和搜索

- **GitHub Pages** 在仓库 Settings → Pages 选择 GitHub Actions，允许官方 Pages 操作和 `github-pages` 环境从 `main` 或授权的 `demo-v*` 标签部署。也可手动运行[发布工作流](../.github/workflows/pages.yml)。它先调用 CI，验证通过后原样部署 `verified-playground`。npm 的 `v*` 标签另有用途。
- **Vercel** 从 `main` 部署，根路径构建使用 `pnpm demo:build --base /`，输出目录为 `demo-dist`。切换域名或子路径后，请在中英文页分别测试编译、执行、图片和文档链接。用页脚提交号核对版本，主分支可能领先于 npm。
- **页面维护** 两种语言共用 `demo/index.html`。静态文案和交互文案分别在 `demo/locales/` 的语言文件及 `*.ui.json` 中。修改 FAQ 时同步检查可见内容和 JSON-LD。GitHub Pages 为规范地址，站点地图列出两个入口，`llms.txt` 提供摘要。内部 `runner.html` 禁止索引。项目子目录的 robots.txt 无法设置整个域名的抓取规则。
- **分享与交流** 社交图为 `images/social-preview.png`，修改同目录 SVG 后按 1200 × 630 重新导出。公众号二维码位于 `demo/public/images/wechat-qrcode.jpg`，更换时保留四周留白并实际扫码确认。图片随网站托管，关注公众号完全自愿。
