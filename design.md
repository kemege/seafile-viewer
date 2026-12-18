# Seafile 实验数据查看器 · 技术设计

## 架构

在内网运行一个 Node.js 24 服务。它用原生 `node:http` 提供 HTML、CSS、原生 JavaScript 和同源 JSON API，并用 `fetch` 访问 Seafile。浏览器负责交互和 ECharts 渲染，静态文件随应用提供。PPTX 封面插件用 yauzl 和 saxes 读取 ZIP 及包级 XML 关系。

浏览器以应用内仓库 ID 和路径打开文件。服务端从配置解析真实仓库、校验路径边界、向 Seafile 发出只读请求。Repo-Token 和 Seafile 临时下载 URL 只出现在服务端。用户在内网打开同一地址即可使用，生产部署由内网入口控制可达范围。同源 API 也使仓库读取无需调整 Seafile 的浏览器 CORS 设置。

## 仓库配置和读取

`config.json` 保存仓库的 `id`、`name`、`base_url`、`token_env`、`root_path`、`enabled`、`auth_scheme` 和 `refresh_interval`。独立文件域名通过 `download_origins` 配置。实际凭据由环境变量注入。

启动时依次获取 Seafile 版本、仓库信息和指定起始目录。仓库故障单独隔离，可从状态 API 重新检查。每次访问服务端都会验证路径位于配置根目录内，下载重定向逐跳校验目标来源。

## 格式与查看模式

`src/formats/` 负责扩展名注册、大小上限、格式识别和解析。后端生成可用查看模式，前端据此选择默认模式、手工切换并记忆选择。增加新格式时可复用已有的文本、表格和图表查看器。

| 格式 | 查看方式 |
| --- | --- |
| CSV、TSV、结构化 TXT/DAT | 表格、原始文本和数值图表。支持调整编码、分隔符与表头 |
| TXT、LOG、Markdown | 原始文本，Markdown 支持标题、列表和代码块 |
| JSON | 格式化文本、树视图，规则化数组可显示表格和数值图表 |
| PNG、JPEG、GIF、WebP | 内容签名验证、图片预览和缩放 |
| PPTX | 显示文件包自带的 PNG/JPEG 封面缩略图，支持下载原件 |
| PPT 和其他格式 | 下载原件 |

预览原始数据在内存中按仓库、路径和文件版本缓存，容量 48 MiB，旧版本自然淘汰。预览每次验证最新元信息后再命中缓存。文本上限 8 MiB、图片 24 MiB、PPTX 40 MiB、原件下载 128 MiB。下载采用流式读取，预览和解析有并发及数据量上限。PPT 转换和专用数据库留待后续需求决定。

## 多文件对比

对比篮支持跨仓库和目录选取最多 8 个文件。按 Ctrl 点击数据文件可加入对比篮，底栏提供清空按钮。选中至少两个文件后自动进入对比，增减文件时更新图表。界面只显示第一个文件的解析设置，并以它的列名提供 X 和 Y 下拉框。后续文件共用首文件确定的编码、分隔符、表头和列位置。每个文件绘制一条系列，可单独设置颜色、线型和点型。图例显示文件名，可独立开关系列。图表支持折线、散点、线性或对数纵轴，以及公共坐标或分面独立缩放。修改绘图设置后自动重绘，X、Y 轴范围按当前数据调整。

默认保留各文件原始 X 值。共同 X 值模式取所选数据文件的 X 交集，重复坐标保留最后一条，随后按 X 排序。后端按系列限制输出点数。浏览器保存解析及图表配置，直接导出 PNG 或 SVG。插值对齐列入后续扩展。

## 刷新

浏览器默认每 30 秒刷新当前目录。隐藏标签页暂停，恢复可见时主动刷新，临时故障退避重试。刷新对比文件名、版本、大小和修改时间，标记新增、修改和删除，保持列表滚动位置及已打开的预览。文件更新时提示重载，当前文件删除时关闭预览。目录树和文件列表在窗口内独立滚动。

## 应用接口

| 方法与路径 | 用途 |
| --- | --- |
| GET `/api/repositories` | 返回可用仓库及最近一次验证状态 |
| GET `/api/repositories/{id}/status` | 重新验证仓库 |
| GET `/api/repositories/{id}/entries?path=…` | 列出一个目录 |
| GET `/api/repositories/{id}/file-info?path=…` | 获取文件元信息 |
| GET `/api/repositories/{id}/view-modes?path=…` | 判断文件可用查看方式 |
| GET `/api/repositories/{id}/image?path=…` | 获取安全的栅格图片 |
| GET `/api/repositories/{id}/content?path=…` | 下载原件 |
| POST `/api/datasets/inspect`、`/api/datasets/preview` | 获取文本、列信息和表格样本 |
| POST `/api/datasets/compare` | 生成一组或多组绘图坐标 |
| GET `/api/health`、`/api/version`、`/api/capabilities` | 进程存活、版本和能力 |

## 部署

本地用 Node.js 24 直接运行，内网部署用单服务 Docker Compose。默认端口只映射到本机。已有内网反向代理时，由它负责提供 HTTPS 和网络范围控制。服务只需要只读配置文件与环境变量，缓存无需持久卷。
