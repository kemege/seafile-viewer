# Seafile 实验数据查看器

原生 JS + ECharts 前端和 Node.js 24 服务端。浏览器访问同源应用，后端用只读 Repo-Token 请求 Seafile。架构见 [design.md](design.md)。

## Origin OPJU 项目预览

在文件列表打开 `.opju` 即可查看 Origin 版本、工作簿、工作表、图页、列名候选和内嵌 PNG。图像可单击打开原始缩略图。展开「文件结构与可读片段」可查看字节偏移和 UTF-8 文本线索。对象识别和预览归属基于样本中的记录模式。若索引损坏，页面仍会显示可读取的项目信息。该插件读取项目所保存的静态预览，完整单元格和重新绘图仍需 Origin。OPJU 预览文件上限为 24 MiB。

## PowerPoint 封面

打开 `.pptx` 会显示文件中保存的 PNG 或 JPEG 封面缩略图。文件没有封面时会显示提示，可下载原件。封面预览支持 40 MiB 以内的 PPTX，只读取包级关系和封面图片。

## 本地运行

1. 将 `config.example.json` 复制为 `config.json`，为每个仓库填写 `base_url` 等字段，设置对应的 `token_env`。
2. 将 `.env.example` 复制为 `.env`，为每个已启用仓库填入只读 Repo-Token。也可以从系统环境直接注入。
3. 执行 `npm ci` 和 `npm start`，打开服务输出的地址。默认地址为 `http://127.0.0.1:8080`。运行 `npm test` 可验证配置、接口和数据解析。

用 `VIEWER_CONFIG` 指定其它配置文件路径。 `HOST` 和 `PORT` 控制监听地址和端口。仓库的 `base_url` 和额外的文件服务 `download_origins` 均支持 HTTP 和 HTTPS，Seafile 自身的 Origin 自动加入。选择 HTTP 时，Repo-Token 会在查看器与 Seafile 之间明文传输。

## Docker Compose

准备同样的 `config.json` 和 `.env`，执行 `docker compose up -d --build`。默认绑定宿主机回环地址。需要从内网其他主机访问时，在 `.env` 设置 `VIEWER_BIND_IP` 为对应内网 IP，可通过 `VIEWER_PORT` 修改映射端口。

应用免登录，访问范围由内网、VPN 或已有反向代理控制。 `root_path` 同时是后端强制校验的路径边界。 `/api/health` 表示服务存活，具体仓库连通情况见 `/api/repositories` 和各仓库的状态接口。仓库配置和凭据在进程启动时加载，修改后重启服务。
