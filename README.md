# XS-SyncReel

XS-SyncReel 是一个面向电影、视频、电视剧和动漫的同步观影网站。项目使用 Go、SQLite、浏览器原生播放器和 WebSocket，让同一房间内的观众共享播放状态。

## 项目能力

- 支持邮箱注册、登录和验证码验证，一个账号可以创建或加入多个观影室。
- 支持房主、管理员、成员和游客四种身份，并按房间分别控制权限。
- 房主可以审核成员提交的在线播放链接和本地片源提案，预览后接受、拒绝或切换到全员播放。
- 通过服务端时间线同步播放、暂停、拖动进度、断线重连和中途加入。
- 支持浏览器可以直接访问的 MP4 和 HLS 点播链接。播放流量由观众设备直接向片源获取。
- 支持本地视频文件。每位观众在自己的设备选择文件，应用通过完整 SHA-256 指纹确认文件一致。
- 内置 HLS 播放器和增量 SHA-256 实现，相关许可证文件保存在 `web/assets/`。

系统设计、权限模型、媒体处理和部署约束见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。早期视觉样稿见 [docs/early-preview/index.html](docs/early-preview/index.html)。

## 本地运行

需要 Go 1.27.5 或更高版本，以及用于 SQLite CGO 驱动的 C 编译器。在项目根目录执行：

```sh
XS_DEV_MAIL=true go run .
```

打开 <http://localhost:8080>。开发邮件模式会把验证码和密码重置链接输出到服务端终端，只允许绑定在本机回环地址时使用。默认数据库为 `data/syncreel.sqlite`，该目录已被 Git 忽略。

## 检查和构建

```sh
go test -race ./...
CGO_ENABLED=1 go build -trimpath -o syncreel .
```

## 播放片源

房主可以直接添加片源，其他房间成员可以提交片源等待审核。待审核链接只有提交者和房主可见。房主可以预览、接受、拒绝，或接受后立即切换全员播放。把片源加入播放列表不会打断当前播放，切换是否立即生效由房主决定。

支持以下来源：

- 可直接访问的 HTTPS MP4 或 HLS 点播链接。HLS 清单和分片必须能被每位观众的浏览器访问，暂不支持直播 HLS。
- 文件托管服务提供的 HTTPS 文件链接。分享页、登录页和需要额外跳转的页面不是媒体直链，链接中的访问令牌会被房间观众看到。
- 本地视频文件。每位观众都需要选择相同文件，应用会比较完整 SHA-256 指纹，并始终在本机读取视频。

网络片源由观众浏览器直接加载，因此不会占用应用服务器的转发带宽。实际播放效果取决于片源服务、观众网络和设备能力。房主接受的链接仍可能在其他观众处过期、限流或拒绝访问。

## 部署

在 Linux 服务器安装 Go、GCC，并启用 CGO：

```sh
CGO_ENABLED=1 go build -trimpath -o syncreel .
./syncreel
```

可以在 systemd、容器或其他服务管理器中配置以下环境变量：

| 变量 | 用途 |
| --- | --- |
| `XS_ADDR` | 监听地址，默认 `127.0.0.1:8080`，适合由同机 HTTPS 反向代理转发。 |
| `XS_ORIGIN` | 对外访问的完整来源，例如 `https://watch.example.com`。 |
| `XS_DB` | SQLite 文件路径，默认 `data/syncreel.sqlite`。请放在持久化磁盘，并使用 SQLite 在线备份方式备份。 |
| `XS_SMTP_ADDR` | SMTP 主机和端口。465 端口使用 TLS，其他端口使用 STARTTLS。 |
| `XS_SMTP_USER`、`XS_SMTP_PASSWORD` | SMTP 账号和密码。 |
| `XS_SMTP_FROM` | 邮件服务允许使用的发件人地址。 |
| `XS_TRUST_PROXY` | 只有在可信反向代理后运行时才设置为 `true`。 |

生产环境需要正确的 SMTP 配置，并保持 `XS_DEV_MAIL` 关闭。请使用 HTTPS，反向代理需要转发 WebSocket，应用端口应只对本机或内网开放。健康检查地址为 `/healthz`。SMTP 凭据和数据库备份应放在仓库之外。

## 仓库内容

仓库只保存源代码、前端资源、设计文档和第三方许可证。运行数据库、环境文件、构建产物和本机配置由 `.gitignore` 排除。
