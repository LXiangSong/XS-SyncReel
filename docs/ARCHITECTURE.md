# XS-SyncReel 产品与技术设计记录

原始设计于 2026 年 12 月 16 日

> 本文保留首版的产品方案和技术决策记录。已实现功能和运行配置以仓库根目录的 [README.md](../README.md) 与当前源码为准。调研数据和容量估算不代表最新信息或线上承诺。

## 设计审查修订

- MP4 直链由每位观众自己的浏览器请求外站。同步服务控制时间线，但无法保证外站可用率、成员带宽或设备解码能力。要达到可控的 C 端播放质量，需要托管媒体源和 CDN。
- 「准备完成」表示该设备在当时已加载并成功试播，不能保证开播后绝不缓冲，也不能替其他成员通过浏览器播放授权。
- 本地视频没有上传到房间。所有观众需要各自选择内容完全一致的文件。用完整文件 SHA-256 比较字节级一致性，抽样指纹只作快速预检，不能作为匹配证明。
- 用户提交的外链经房主确认后，由各成员的浏览器直接请求。房主审核代表本房同意使用链接，并不代表外链的内容相同、权限有效或可持续播放。
- 同步偏差和缓冲比例是验收目标，受浏览器、外站、网络和设备影响，不是服务保证。

## 目标

用户以邮箱注册账号后，可以创建和加入多个私人观影室。房间角色单独设置，同一账号可以在自己的房间担任房主，在朋友的房间担任管理员或成员。用户也可以通过游客邀请临时入房。房主或管理员切换片源、播放、暂停或拖动进度时，全房跟随同一条时间线。

首版面向小规模好友观影，以桌面和移动网页交付。后续「C 端」指面向普通消费者的正式产品，是否提供可安装的手机或桌面客户端，待核心观影体验验证后决定。若开发客户端，复用房间、会话和同步协议，并按平台能力适配播放器。

## 使用流程

1. 新用户通过邮箱、密码和邮箱验证码注册，验证完成后登录。已注册用户使用邮箱和密码登录，也可重发验证邮件或重置密码。
2. 登录后进入「我的观影室」，查看自己创建和加入的多个房间，并按房间角色筛选。用户可以创建多个私人房间，创建后成为各房间独立的房主。
3. 房主可以添加可直放的 HTTPS MP4 链接、网盘服务生成的 HTTPS 文件直链，或选择「各自打开本地文件」。其他房内用户也能提交片源，房主确认后可供本房播放。电视剧和动漫可填写集数名称。
4. 房主可分享成员邀请或游客邀请。成员邀请要求使用已有账号登录或先注册邮箱账号，接受邀请后建立该房间的成员身份。游客邀请允许使用昵称临时入房，不创建账号。链接片源由浏览器直接加载，本地片源由每个人选取已有文件。
5. 每位观众在自己的设备点「准备并测试播放」。房主和管理员看到各自状态后开播。浏览器拒绝自动播放时，观众本人点「开始观看」。迟到或缓冲结束的观众从当前房间进度加入。
6. 所有人可以调本机音量、全屏和「暂离／回到同步」。房主和管理员控制全房播放、暂停、进度和换片。房主可以在设置中开启「等大家」模式。

| 页面 | 布局与交互 |
| --- | --- |
| 邮箱注册／登录 | 邮箱、密码和邮箱验证码注册。登录、重发验证邮件、忘记密码和注册成功状态均有独立反馈。 |
| 我的观影室 | 显示账号可访问的房间，支持按「全部／我创建的／我加入的」筛选。每张卡片显示房间名、当前角色、在线人数和最近活动。提供创建房间与输入邀请口令入口。 |
| 邀请加入页 | 显示邀请房间和邀请角色。成员邀请要求登录或注册，游客邀请可输入昵称直接加入。邀请失效、房间已满时显示原因。 |
| 观影室 | 桌面左侧大播放器、右侧成员和文字聊天。手机播放器置顶。游客看到在线人数和自己的状态。按角色显示邀请、进度和管理控件。 |
| 选片面板 | 提供「视频直链」「网盘直链」和「本地文件」三种入口。前两种都要求所有观众可访问、能跳转的 HTTPS MP4 文件地址。包含提交状态及房主的待审核列表。显示哈希计算进度、加载中、格式不兼容、无法拖动、文件不匹配或未验证。 |

视觉采用深色观影区、青绿色同步状态和清晰的触控区域。常见状态包括等待片源、等你准备、正在播放、缓冲中和重新连接。每个房间在线上限暂定 8 个身份，四种角色共用名额。同一账号或游客身份的多个标签页只算一人，离线成员关系继续保留。

### 页面视觉方向

- 首页为「观影大厅」，用夜色背景 `#0C0E14`、橙色操作按钮 `#FF8743` 和全幅场景图。电脑展示左右布局，手机将场景放在标题和按钮上方。主入口为创建房间和加入房间。右上角统一进入账号弹窗。
- 「我的房间」展示场景、身份、在线人数和最近活动日期。加入房间支持完整邀请链接和口令。登录、注册和验证后可继续创建房间或接受邀请。
- 房主创建时选择场景，设置中可切换。旧房间默认采用星落山野。访客在打开邀请时看到房主设定的场景。观影时显示同步状态和设备就绪操作。桌面播放器与聊天、成员、片源侧栏并排，手机改为上下布局。
- 当前交互版本通过 Go 服务提供，入口为 `web/index.html`。早期视觉原型保存在 [early-preview](early-preview/index.html)，不参与正式站点构建。

<details>
<summary>场景插画文件和生成提示词</summary>

使用内置 ImageGen。主视觉「星落山野」保存在 [web/assets/comet.jpg](../web/assets/comet.jpg)。

> Original, landscape 2.75:1 ultrawide edge-to-edge cinematic illustration for a private watch party. A breathtaking, richly detailed painted Japanese anime film background, summer blue hour, two young adult friends seen from behind seated beside each other on top of a vintage burnt-orange camper van parked on a high grassy lookout, gazing over a sea of golden city lights under an immense shooting star. Silhouetted human figures, a young woman with short wavy windblown hair in an oversized warm orange hoodie on the left, a young man in a pale hoodie on the right. Lovely casual relaxed poses. A small cat beside them. City by the bay, delicate shimmering reflections and faint mountain layers. Deep indigo star-filled sky with ONE long beautiful bright warm-white comet arcing diagonally from the top right toward the middle, towering painterly deep blue clouds with vibrant peach, coral and golden edges from a sunset on the horizon, tiny illuminated specks of glowing ember fireflies. Strong color and silhouette contrast, graphic shapes, subtle vintage film texture, painterly, nostalgic. Wide establishing shot with important composition for web banner: both people GROUPED TOGETHER near 73 percent from left, their heads about 45% down, van roof at 70%, just upper half of camper visible at bottom. Keep silhouettes substantial, distinct against bright orange sky. Spectacular sky and city fill center and right. Far right framed with a few dark branches. Left 38 percent is very dark inky navy negative space (a silhouetted tree, dark brush and hillside, few details). Entire image is one seamless scene, nothing written anywhere, no border, no graphics, no text, no interface, no watermarks.

四幅场景图取自一张四格场景画，分别保存在 [web/assets/cabin.jpg](../web/assets/cabin.jpg)、[web/assets/coast.jpg](../web/assets/coast.jpg)、[web/assets/neon.jpg](../web/assets/neon.jpg) 和 [web/assets/camp.jpg](../web/assets/camp.jpg)。

> A single high-resolution landscape 16:9 game environment texture atlas, exactly 2 x 2 grid of four equally sized 16:9 gorgeous widescreen full-bleed anime cinema background paintings, touching each other, with NO gutters, margins or borders. Sharp vertical split at 50% width and sharp horizontal split at 50% height. Four different self-contained environments. Polished Japanese animated film background art, extremely richly painted atmospheric scenery, depth, beautiful strong color composition, crisp silhouettes, hand-crafted tiny details and lights, nostalgic, transportive. Upper left quarter: inside an extremely cozy cabin movie den, crackling golden-orange log fire in a brick fireplace, couch with a sleeping cream cat, a mug, a string of tiny golden lights and a tall window to rainy dark forest. Upper right quarter: peaceful bright blue turquoise ocean and a huge white sunlit billowing cloud, blue sky, scenic Japanese seaside railway, foreground blue hydrangeas, a charming small yellow train on the coastal tracks following the cliff to the right. Lower left quarter: luminous fantasy pink and purple cyberpunk metropolitan skyline with glowing towers, neon signs, reflections in rainy rooftop puddles and an atmospheric elevated monorail. Lower right quarter: a gorgeous emerald teal pine forest campsite at night in mountains by a lake, golden lit tent and small orange campfire in a clearing, tiny fireflies, warm hanging string lights. All four pictures in the same high quality anime feature film style, entirely different color palettes. Absolutely no lettering, titles, people, UI elements, watermarks or margin. Artwork extends right through all edges. 2 columns and 2 rows, four panels exact same size.

</details>

## 账号与多房间

- 邮箱注册分为两步。用户提交邮箱、昵称和密码后收到验证码。验证码有效期暂定 10 分钟，重发间隔 60 秒，每次发码最多连续验证 5 次。新验证码取代旧验证码。验证成功后激活账号，之后使用邮箱和密码登录。找回密码通过单次有效的重置链接，成功后撤销旧账号会话，再重新登录。
- 账号用内部 `userId` 标识，规范化邮箱唯一。房间成员关系以 `(roomId, userId)` 唯一，保存角色和加入时间。建房时在同一事务建立房间和房主成员关系。重复接受邀请返回已有成员关系及当前角色。游客使用单独的临时身份。管理员与房主必须关联已验证账号。成员名单只展示昵称，邮箱仅本人可见。
- 房间列表按最近活动排序并分页。「我主持的」展示当前担任房主的房间。「我加入的」展示当前担任管理员或成员的房间。房主转让后，原房主以管理员身份留在该房间，新房主取得全部房主权限。换设备登录后可继续访问原有房间。
- 离开页面只断开当前房间连接。主动退出房间移除成员关系，房主先转让或关闭房间。房间没人时暂停并保留房间、成员关系和最近进度，直到房主关闭。最后一个有效连接离开 24 小时后可清理临时游客身份和在线状态。
- 成员邀请完成登录或注册验证后回到邀请确认页，再检查邀请有效期和房间容量。游客邀请允许临时使用昵称加入。账号成员权限、片源、邀请、聊天和播放状态逐房间检查。换账号或退出时关闭旧账号的当前连接，清理页面上的房间数据，再加载当前账号的列表。因被移出而失去房间访问权时，服务端撤销该房间的成员关系或游客授权。
- 密码以 Argon2id 哈希存储，登录、发码、验证码核验和重置限频。验证码与重置令牌按用途、有效期和使用状态核验。注册、登录和找回密码的公开响应避免泄露邮箱是否存在。邮件使用外部 SMTP 或事务邮件服务，具体服务和费用在部署前确定。认证规则参考 [OWASP 身份认证指南](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)和 [密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)。

## 片源与服务器职责

### 房内提交与房主审核

1. 房内成员、游客和管理员都可以提交资源。表单收集影片或集数名、片源类型和可选说明。链接提交 HTTPS URL。本地文件由提交者选择后计算完整文件 SHA-256，并提交哈希、文件大小和时长。视频内容和磁盘路径留在本机。房主接受本地提案后，哈希提供给本房观众用于核对文件是否逐字节相同。
2. 提交先进入「待审核」，房主可以查看待审队列，提交者只看自己的提案和状态。其他成员无权读取待审核链接。房主选择「试播」后，先检查并确认将向哪个站点请求视频。候选只在房主的隔离试播区加载，不进入观影室播放器。
3. 只有房主能接受、拒绝或撤回资源。接受后进入「已接受」列表，当前影片继续播放。房主可以选择「接受并切换」，也可以稍后切换。管理员可以查看已接受的片源并切换到其中一项。普通成员和游客只收到当前片源信息；若当前片源是本地文件，信息包含用于核对的 SHA-256、文件大小和时长。换片走统一流程，置为暂停并让观众重新准备。撤回当前片源前显示影响，确认后停止本轮播放。房主发布自己的链接也需明确确认。
4. 本地提案只上传文件 SHA-256、大小、时长和用户填写的影片或集数名称，不上传视频或磁盘路径。哈希由提交者设备计算，房主无法独立验证来源，也无法远程试播提交者的本地文件。接受本地提案表示接受这组文件标识。房主切换到它后，每位观众都须自行选取文件、完成本机播放检查并计算完整哈希。哈希相同表示文件字节相同，不代表文件名称或内容描述真实。没有匹配文件的成员不能确认同步片源，应改用已接受的 HTTPS 直链。
5. 服务端保存 `proposalId`、提交者、片源描述、审核状态和处理时间。提案可由提交者在审核前撤回，修改资源须重新提交。审核和换片串行处理，重试不重复变更。管理员切换时服务端重新确认目标仍已接受。房主可以关闭提交入口。试用默认每人最多 2 条待审核、全房最多 10 条，并限制提交频率。

### 识别和可播检查

| 首版片源 | 用法与条件 |
| --- | --- |
| HTTPS 视频直链 | 支持可随机访问的 MP4 点播，视频 H.264、音频如有则优先 AAC。保留原始签名和查询参数，允许文件名无 `.mp4` 后缀。以浏览器读取有效时长、实际出画面、跳到一个远离片头的位置后恢复播放作为检查依据。普通网页、需要队员登录的链接、仅能从头下载且无法随机跳转的链接不进入同步播放。 |
| HLS 视频直链 | 支持 `.m3u8` 点播清单。浏览器使用本地内嵌的 hls.js 播放，支持原生 HLS 的设备继续使用原生播放器。播放清单、变体清单和媒体分段都需能从每位观众的浏览器访问，并返回允许该站点跨域读取的响应。预检确认 VOD 时长、画面和中途跳转。对游客返回 401 或 403 时，提示房主重新生成成员可访问的播放地址。 |
| 网盘 HTTPS 文件直链 | 使用网盘或 OpenList 等服务生成的文件播放地址，随后运行与 MP4 或 HLS 相同的本机预检。普通分享页或登录页不是播放直链。地址可能过期或含有访问令牌，提交前需向用户说明该地址会提供给房间成员。视频仍由观众设备从媒体来源加载，观影服务不代理流量。 |
| 各自打开本地文件 | 每个人自行选择视频。浏览器用对象 URL 播放，先检查时长、实际出画面和可跳转性，再计算完整文件 SHA-256 并与已接受提案比对。文件名允许不同，同名也不能代替版本比对。哈希不符时提示重新选文件；不能完成哈希时标记为「未验证」，不得显示「片源一致」。换集或刷新后需要重新绑定本机文件。 |

- 片源识别分三层。第一层检查格式和时长，第二层核对版本，第三层检查当前设备能否解码、跳转和起播。`canPlayType`、扩展名和格式提示只代表可能支持，不代表实测可播。以本机出画面、读出时长及跳转成功作为依据。
- 本地文件的快速预检可先比对大小、时长和首、中、尾采样指纹，以尽早发现明显不匹配；只有完整文件 SHA-256 一致才显示「文件一致」。逐块读取整份文件，在 Web Worker 中通过支持增量更新的 SHA-256 实现累计摘要，避免把整个视频一次性放入内存。显示计算进度并允许取消，取消或失败后标记「未验证」，不阻止用户继续本机试播，但不得把该设备标为片源已验证。完整计算会读取全文件，可能耗时并消耗设备电量。完整哈希属于文件指纹，会向房间服务及房内成员公开，用于版本比对；服务端不得据此推断或声称已检查视频内容。浏览器 Web Crypto `digest()` 本身不接收流式输入，分块分别调用 `digest()` 也不能得到整份文件哈希。
- 外链优先使用内容固定的版本化地址。签名有效期应覆盖预计观影、迟到加入和重连时间。预检记录站点、时间和探测结果。每台设备独立检查并显示「可播」「加载中」「无法访问」「无法跳转」或「版本未知」。相同片长不能证明影片内容相同。
- 直链由每位观众的浏览器直接向外站请求视频。接受界面显示外站域名，并说明所有当前和之后加入的观众都会请求该站点。房主确认仅表示同意该房间使用，不代表已验证链接内容、访问权限或版权。服务器不抓取待审链接。浏览器会跟随重定向，因此前端无法仅靠 URL 检查所有跳转目标。外链和重定向会经过成员自己的浏览器网络环境。首版限 HTTPS，拒绝 URL 凭据和明显的本机、私网地址；这不能完全识别 DNS 重绑定或外站重定向。不得声称这项检查能完整防止用户浏览器访问内网。需要 Cookie、Referer 或用户私有账号才能访问的链接不支持。
- 房主试播链接成功后可接受，或直接接受并切换。所有观众仍需在本机检查并看到自己的实际错误。已接受链接失效时，房主可提交新的片源链接并重新审核，再按需切换。原生 `<video>` 可以请求跨站媒体。本项目不以脚本 `fetch` 预检外站视频，也不支持依赖成员私有 Cookie、Referer 或账号权限的链接。

可在试用时配置一段可分享的 MP4 示例，让新用户直接试一次建房和同步。如果只有一人有片源，先把文件放到观众有权访问的外部存储，再将链接作为本房待审提案。后续可在观影室接入对象存储直传和临时下载链接。任何外链播放体验都取决于所有观众的访问权限。

首版范围为邮箱账号注册与登录、个人多房间列表、私人观影室、成员账号和游客两种加入方式、四种房间角色、邀请链接、MP4 和 HLS 片源、用户提交与房主审核、同步播放、成员状态与短文字聊天。弱网画质自适应取决于片源自身是否提供合适的变体清单。多集片单和自动下一集放在体验验证之后。视频网站页面、会员流媒体、直播、语音、云端转码和公开视频库不在首版范围。

## 架构与部署

```mermaid
flowchart LR
    Web["桌面 / 手机网页"] -->|HTTPS / WSS| Edge["反向代理"]
    Apps["后续手机 / 桌面客户端"] -.-> Edge
    Edge --> Go["XS-SyncReel · 单 Go 服务"]
    Go --> Db["本地 SQLite"]
    Web -->|视频直连| Media["外部媒体源"]
    Web -->|本机播放| File["本地视频文件"]
    Web -.->|C 端质量目标 · 未来接入| CDN["对象存储 / CDN / HLS"]
```

- 前端使用原生 JavaScript 和 HTML 视频播放器。Go 服务嵌入前端静态文件并通过同源 API 提供页面，无需前端构建工具。
- Go 单进程处理 HTTP、WebSocket 和房间状态，SQLite 使用本地磁盘及 WAL。持久化账号（规范化邮箱、密码哈希、验证状态）、验证与密码重置令牌、登录会话、房间、账号与房间的成员关系及角色、游客身份、邀请、片源（本地片源包含文件 SHA-256）、控制与管理变更及活跃房间每 30 秒的播放检查点。在线、时钟探测、缓冲和聊天放内存，聊天仅保留当前房间最近 50 条。删除房间或过期提案时一并删除哈希元数据。
- 部署环境的系统、CPU、内存、磁盘、带宽和并发容量取决于所选实例，公开运行前应在目标环境测量。
- 首版房间服务不转发、录制或转码媒体。若产品需要对 C 端承诺流畅播放，可采用对象存储和 CDN 分发，并将转码交给媒体托管服务。
- 生产环境通过 HTTPS 反向代理提供服务，SQLite 文件使用持久化磁盘单独保存。上线前核对域名和代理配置，验证新旧站点和数据库备份。
- 记录 WebSocket 连接数、房间数、控制消息延迟和进程 CPU / 内存，日志过滤邀请密钥、会话令牌和签名片源地址。定时备份 SQLite，并验证能够从快照恢复。

## 播放同步

### 同一个片源、同一条时间线

- 服务端保存当前片源 `mediaId`、时长、播放状态、锚点位置 `positionMs`、锚点对应的服务端时间 `effectiveAtMs` 和递增的 `playbackRevision`。播放时，目标位置等于锚点位置加上自生效时刻经过的时间，并限制在片长内。暂停时使用固定位置。服务端用单调时间计算本次进程内的时间线，重启时发出新的 `clockEpoch`。
- WebSocket 连上后做 5 次四时间戳探测，记录客户端发送、服务端收到、服务端发出和客户端收到的时间。从往返耗时最低的 3 个样本取偏移中位数，客户端用单调时钟估算服务端时间。播放期间每 10 秒刷新，重连、从后台返回或 `clockEpoch` 改变时重新探测。浏览器本地系统时间变化不影响进度。
- 一次成功的播放、暂停或拖动会产生一个待生效状态。服务端根据当前观众控制连接的高分位 RTT 估算共同生效时间。首版建议用 `max(500 毫秒, 2 × 活跃连接 p95 RTT + 余量)`，将上限暂定 3 秒。上限并非送达保证，超过上限的成员按收到时的最新位置追赶，并报告晚到状态。播放命令按服务端未来时刻锚定；若在生效后收到，按该时刻以来经过的时间追赶。暂停锚点由服务端按生效时刻计算。生效时间只提高尽量同时起播的概率，不能保证不同设备同一瞬间呈现同一画面。
- 生效前继续沿用当前状态。快照同时带当前状态和待生效状态。房间同一时刻只保留一条待生效播放命令，普通后续请求收到「控制处理中」，暂停可用最新版本替换未生效命令。换片立即取消旧计划，生成新 `mediaId`，将所有客户端置为暂停并重新准备。客户端丢弃旧版本、取消旧定时器，并忽略来自旧片源的异步播放器回调。
- 客户端将同步计算与播放器操作分开。对同一个播放器，通过一个队列串行执行 `play`、`pause` 和 `seek`，等待期间只保留最新的待执行状态。每次异步操作返回后检查 `mediaId` 和 `playbackRevision`，如果状态已更新，终止旧操作的后续步骤并应用最新状态。换片时解除旧播放器的事件绑定。该适配层方便桌面和手机客户端接入系统播放器。
- 命令携带 `commandId`、`mediaId` 和 `expectedPlaybackRevision`。服务端按房间串行检查当前权限及版本，持久化成功后确认并广播。相同发送者重复提交同一命令时返回原结果。不同控制者同时操作时，先获确认的操作生效，使用旧版本的操作刷新状态；客户端只在滑块松手时提交拖动。程序触发的播放器事件用于本机状态和诊断。

### 中途加入

1. 先拿到房间快照、当前已接受片源和时钟校准结果。播放中显示「加入当前进度」。本地模式先请用户选同版本文件。快照与接受列表都会隐藏待审核片源。房间暂停时加载到固定的暂停位置，等待全房继续。
2. 观众设备加载视频后按此刻的服务端时间计算目标，跳到目标附近并在那里预缓冲。第一次具备画面前再计算一次目标。如果加载期间房间继续向前，用最新位置或现有的漂移校正接入。浏览器要求点击时，点「跟上进度」会按点击当时的最新位置继续。
3. 设备就绪后再读取一次最新房间快照。只有片源 ID 和播放版本仍匹配时，才排程播放。等待期间如果房间换片、暂停或跳转，使用最新状态。旧加载任务不会覆盖新状态。若目标不可跳转、片源无法访问或暂时缓冲失败，只影响迟到成员本机。迟到者加入后不暂停已开播观众，即使启用了「等大家」。

例如观众进房时房间在 `35:20`，本机 4 秒后具备播放条件，就按约 `35:24` 接入；如果这 4 秒期间全房暂停在 `35:22`，则在 `35:22` 等待。

### 播放中的校准与重连

| 客户端状态 | 同步动作 |
| --- | --- |
| 稳定播放，偏差 ≤ 200 毫秒 | 保持 1×，避免因轻微抖动频繁调整。 |
| 偏差在 200–800 毫秒且连续两次出现 | 以 0.96× 或 1.04× 短暂校正，进入 150 毫秒内恢复 1×。播放器每约 500 毫秒检查一次。轻微调速最多持续 15 秒，偏差仍明显时在缓冲条件允许时做一次跳转。 |
| 偏差 > 800 毫秒，或刚拖动、重连、回前台 | 依据最新房间状态跳转。只在播放器可跳转时执行，等 `seeked` 和可播放后再核对一次，普通漂移触发的强制跳转之间至少间隔 3 秒。 |
| 缓冲、暂离或浏览器拦截播放 | 显示真实状态。缓冲时暂停漂移校准；恢复可播后按最新进度继续。暂离后点「回到同步」。浏览器拒绝 `play()` 时显示「点一下跟上进度」。 |

状态区只有在新片已加载、播放器确实开始播放、检测到呈现画面且本机位置偏差 ≤ 500 毫秒时才显示「播放已同步」。它只表示本机刚刚对上房间时间线，不承诺设备的扬声器输出或别人的屏幕已同时呈现。WebSocket 断开时显示「重连中」，本机可沿已知时间线短暂继续，失联超过 10 秒即本机暂停。恢复后重新鉴权、取完整快照并校准，不补发断线期间的播放命令。会话失效或被移出时立即退出播放器。

房主掉线后在线管理员可以继续控制。没有房主或管理员的有效控制连接满 60 秒，服务端暂停一次。最后一名观众离开时记录暂停进度。任何控制者上线后可以继续。服务重启时恢复最近一个已经生效的检查点并保持暂停，由房主或管理员继续。

## 播放流畅度与等待策略

- MP4 由用户浏览器从片源直接加载。选片时在本机检查时长、出画面和实际跳转，优先验收 H.264 + AAC、支持字节范围请求的直链。每个人独立下载和解码，本地文件直接从设备读取。外部源提供固定内容版本，避免同一地址在观影中被替换成另一剪辑。媒体带宽和转码均留在媒体源一侧。
- 准备阶段先读元数据并在目标位置附近预缓冲。客户端根据目标位置周围的 `buffered` 范围和本地试播判断，约 3 秒是首版测试目标，浏览器可以自行调整预加载量，不能保证每次拿到 3 秒数据。`seekable` 仅说明浏览器报告的可跳转范围。播放器出现 `waiting`、`stalled` 或画面持续未推进时检查实际播放状态。若设备支持 Media Capabilities API，可将解码能力估算显示为辅助信息，不作为播放结果保证。
- 每位观众需要在自己的设备点击「准备并测试播放」。此用户手势中尝试实际播放，再暂停、跳到当前目标并等待附近数据缓冲，用于发现自动播放限制、设备解码和源站跳转问题。房主的点击无法替观众解锁其浏览器。即便准备成功，浏览器也可能在开播时要求观众再点「开始观看」。对已经接受但未设为当前的资源不预加载，以免链接过期、占用观众流量，或提前向外站暴露观看者访问。
- **默认「流畅优先」**。房主或管理员按当前准备人数开播。单人卡顿只影响该人的播放器，其他人继续。卡顿结束后重新计算当前房间位置，跳到当前进度再恢复。持续缓冲约 5 秒时提供「重试片源」和当前状态，不反复刷新同一链接或跳转到未可播位置。
- **可选「等大家」**。开播前显示参与同步的房主、管理员和成员的准备情况，全部报告准备后才允许开始。开播时锁定这批等待对象，迟到者先跟随播放，从下一次开播加入名单。服务端根据成员连接上的卡顿报告和心跳状态，检查至少 2 秒后再触发一次全房暂停。浏览器端的准备和缓冲信息由客户端报告，服务端无法证明用户屏幕实际出画面，须标记为报告状态。游客和主动暂离者不占等待条件，恢复后从下一轮开播纳入。房主或管理员可把当前无法准备的人移出本轮等待名单，该用户仍留在房内并可跟上。
- 服务端为每个身份记录一个当前播放连接。准备、暂离和卡顿事件携带 `mediaId`，只采信当前播放连接的最新事件。用户可在另一个标签页点「在此观看」切换当前连接，切换后重新准备并对齐。实时状态变更立即发送，连续卡顿检查与心跳均合并发送，避免向每个连接频繁广播进度。
- 外链过期、不可跳转、格式不兼容或弱网持续下载不及时，分别显示可执行的处理提示。首版 MP4 直链无法保证媒体流稳定，表现取决于源站、路由、每位观众的带宽和设备解码能力。选片预检只证明某台设备当时可以播放。C 端如果要求可控的播放质量，后续应让房主将有权分享的视频上传至对象存储并经 CDN 分发。视频流量、转码和自适应码率留在托管媒体服务，同步服务仅负责房间状态、鉴权和元数据。由外部存储或 CDN 提供预转码 HLS 后，可以按各观众带宽选择码率；HLS 不能保证避免所有卡顿，切换后的时间线仍须实测对齐。

## 房间角色与权限

角色以房间为范围。每个私人房间有一个房主。账号通过成员邀请加入时，将 `userId` 与 `roomId` 关联并记录本房角色，同一账号可以在不同房间拥有不同角色。游客邀请创建临时身份，通过原游客会话恢复。房主可指定本房正式成员为管理员。用户退出登录后仍保留所有房间成员关系。

| 能力 | 房主 | 管理员 | 成员 | 游客 |
| --- | :---: | :---: | :---: | :---: |
| 同步观影、本机音量／全屏、准备／暂离／跟上进度 | ✓ | ✓ | ✓ | ✓ |
| 查看在线人数 | ✓ | ✓ | ✓ | ✓ |
| 查看成员名单、参与房间聊天 | ✓ | ✓ | ✓ | — |
| 提交片源、查看及撤回自己的待审核提案 | ✓ | ✓ | ✓ | ✓ |
| 审核片源、管理提交设置或撤回已接受资源 | ✓ | — | — | — |
| 控制全房播放、暂停、拖动、切换到已接受的片源，管理当轮等待名单 | ✓ | ✓ | — | — |
| 创建和撤销游客邀请 | ✓ | ✓ | — | — |
| 创建和撤销成员邀请 | ✓ | — | — | — |
| 移出游客或成员、限制成员发言 | ✓ | ✓ | — | — |
| 移出或降级管理员、调整房间角色及房间设置 | ✓ | — | — | — |
| 转让房主、关闭房间 | ✓ | — | — | — |

- 权限依据已验证的账号会话或游客会话，再按该房间的成员关系和实时角色鉴权。每条 HTTP 请求和 WebSocket 指令执行前检查账号状态、房间关系及角色，按权限过滤快照、成员名单和聊天事件。用已经打开的旧连接也无法保留已撤销的权限。客户端收到角色变更后立即更新界面；由被撤销控制权的身份发布、尚未生效的命令一并取消。
- 房主转让必须由当前房主确认，并在同一事务中更换唯一房主，原房主成为管理员。管理员只能管理低于自身的角色。管理操作记录操作者、目标、时间和动作，禁言和移出自服务端提交时起生效。
- 移出时撤销该身份在本房的访问权，停止发送房间状态并关闭该身份在本房的所有连接。若需阻止持有原邀请的人再次加入，可撤销对应邀请。已发给浏览器的外部媒体地址仍由媒体源控制，媒体源可通过短期签名和到期时间限制访问。

## Web 和未来客户端共用的接口

| 接口 | 职责 |
| --- | --- |
| `POST /api/v1/auth/register` | 接收邮箱、密码和昵称，保存待验证注册记录并发送验证码。 |
| `POST /api/v1/auth/resend-verification` | 限频重发验证码，轮换待验证记录的验证码。 |
| `POST /api/v1/auth/verify-email` | 校验邮箱验证码并激活账号。 |
| `POST /api/v1/auth/login` | 校验邮箱、密码与账号状态，创建账号会话。 |
| `POST /api/v1/auth/logout` | 撤销当前登录会话及对应的 WebSocket 连接。 |
| `POST /api/v1/auth/password-reset` | 发起限频的密码重置邮件流程，不泄露邮箱是否已注册。 |
| `POST /api/v1/auth/password-reset/confirm` | 消耗单次重置令牌，更新密码哈希并撤销此前的账号会话。 |
| `GET /api/v1/me/rooms` | 按当前账号和筛选条件分页返回房间、房间内角色和最近活动。 |
| `POST /api/v1/rooms` | 登录账号建房并创建对应房间的房主成员关系。 |
| `POST /api/v1/rooms/{roomId}/join` | 校验成员邀请并将登录账号加入房间，或校验游客邀请并创建游客身份。 |
| `GET /api/v1/rooms/{roomId}` | 对有效账号或游客房间会话返回对应角色可见的房间快照。普通观众只看到当前片源。房主和管理员可另行查看已接受列表。 |
| `POST /api/v1/rooms/{roomId}/invites` | 按角色创建成员或游客邀请，单独的撤销操作立即停止新加入。 |
| `GET /api/v1/rooms/{roomId}/source-proposals` | 房主查看完整待审核队列，提交者查看自己的提交状态。访客不得查询其他人的提案。 |
| `GET /api/v1/rooms/{roomId}/media` | 只对房主和管理员返回已接受列表。观众通过房间快照取得当前正在播放的片源信息。 |
| `POST /api/v1/rooms/{roomId}/source-proposals` | 提交片源，返回提案 ID 和当前状态。本地片源字段包含 SHA-256、文件大小和时长，服务端只校验字段格式，不读取或验证本地文件。 |
| `PATCH /api/v1/rooms/{roomId}/source-proposals/{proposalId}` | 提交者可撤回待审核提案。房主可接受、拒绝或撤回已接受资源。 |
| `PATCH /api/v1/rooms/{roomId}/members/{memberId}` | 按权限变更角色或禁言状态，移出和转让操作使用各自的管理接口。 |
| `GET /api/v1/ws?roomId=…` | 房间观众订阅授权范围内的事件，交换同步控制、就绪状态、时钟探测和聊天消息。 |

账号会话、游客会话、邀请密钥彼此独立。网页账号会话使用 `Secure`、`HttpOnly` Cookie，支持退出登录和会话撤销。邮箱验证、登录和密码重置均需限频，错误反馈避免泄露邮箱注册状态。验证邮件由外部 SMTP 或邮件服务发送，相关密钥放在服务端环境配置中。成员邀请只能绑定已登录账号，游客邀请只创建临时身份。同源 API 和 WebSocket 校验来源、会话和房间权限，加入、聊天和控制消息分别限流。为每个连接设置有限的发送队列，积压时断开该连接并从最新快照恢复。链接片源仅允许 HTTPS，并直接交给用户浏览器加载。页面通过 `no-referrer` 策略避免把房间地址发送给媒体源。片源地址对所有成功加入的观众可见，页面需要在发布前明确告知发布者。

`/api/v1` 和 WebSocket 消息使用独立于界面的 JSON 协议。将前端代码中的房间 API、时钟同步及播放器适配分离。安装版客户端沿用协议，换用系统播放器和各平台的凭证存储。支持更多编码的职责放在客户端播放器或外部媒体服务中。

## 待细化的设计

以下是首版实施前仍需定下的规则。表中的做法是建议起点。

| 优先级 | 设计项 | 需要定下的规则 |
| --- | --- | --- |
| 开发前 | 账号与邮箱验证 | 确定密码规则、重置链接有效期、登录限速与会话有效期。选择邮件服务并验证送达。账号注销流程需确认房间转交和删除规则。 |
| 开发前 | 邀请与房间生命周期 | 确定邀请有效期、是否可重复使用及短线重连的名额预留时间。明确关闭房间后的数据保留时长。 |
| 开发前 | 片源与字幕体验 | 用一支真实样片跑通端到端。若首批用户常只有房主有文件，需把「如何生成可分享的外部片源」纳入试用入口，继续由外部存储承担视频流量。确定首版是否支持每人单独加载 `.vtt` 字幕，以及换片、字幕偏移和片尾结束后的界面行为。 |
| 开发前 | 页面和权限状态 | 补齐首页、邀请加入页、房主／管理员管理界面、成员／游客观影界面。明确管理员降级、邀请失效、移出或片源加载失败时的提示和可用操作。手机重点验证全屏返回后恢复和点播授权流程。 |
| 开发前 | 数据模型与协议合同 | 列出房间、身份、会话、邀请、影片和播放检查点的数据结构。定下 WebSocket 消息、错误码、版本兼容、幂等记录及清理时间。明确区分「单设备相对房间时间线误差」和「任意两台设备之间的误差」，分别用于界面提示和验收。 |
| 开放试用前 | 隐私、媒体托管与维护 | 定下建房及加入频率、聊天和管理记录保留期、过期数据清理、邀请和片源链接的日志脱敏规则。选择试用可分享片源以及观众能访问的托管来源，测量真实下行带宽和媒体流量。若面向 C 端承诺播放稳定性，先确定对象存储／CDN、签名链接有效期及上传费用。另选备份位置、恢复演练、升级和回滚方式，并为部署主机设置可观察的 CPU、内存和连接预算。 |

优先把「邮箱注册并验证 → 账号创建多个房间 → 朋友通过成员邀请注册或登录加入 → 双设备同步播放 → 断线后恢复」落实成具体页面、状态和消息。游客邀请保留快速试看片的入口。片单、自动下一集、自适应画质和原生客户端沿用首版接口，在核心观影流程验证后再细化。

## 实施次序与首版验收

1. **核心闭环**　用两个邮箱账号验证注册、重复注册、过期验证码、重发、登录与找回密码。让账号 A 创建两间房并加入账号 B 的房间，验证三间房的角色、片源、邀请和播放进度各自独立，账号切换和房间移出后旧连接失去对应访问权。通过成员和游客邀请分别加入，用两台设备验证直链播放、暂停、拖动、换集、并发操作和播放中转让房主。覆盖空房恢复、重开后成员关系保留，以及注册完成后邀请已被撤销的情况。
2. **角色与异常状态**　加入片源审核、本地文件、准备状态、聊天、重连和两种等待策略。核对 Chrome、Firefox、桌面 Safari、iOS Safari 和 Android Chrome。验证管理员无法审核提案、房主接受后不会意外打断现片、重复审核只生效一次、未审核链接不发给其他观众。覆盖同名不同剪辑、完整哈希相同和不相同、哈希中断或失败、无扩展名直链、签名过期、不可跳转、需登录的源、恶意长地址和浏览器 `play()` 被拒绝。确认本机媒体错误不会错报成全房同步失败。
3. **同步验收**　用含可读画面时间码的同一支测试视频和 2–8 台前台设备。测试期间确认各设备使用相同内容和网络稳定。控制连接 RTT ≤ 120 毫秒时，每次播放、拖动生效或重连成功后 5 秒内，各台已准备并可实际播放的设备回到房间时间线误差 500 毫秒内。连续播放 30 分钟，以同一服务端时间轴采样每台设备的媒体时间，并逐次计算设备间最大偏差，目标 p95 ≤ 500 毫秒。优先用 `requestVideoFrameCallback()` 的 `mediaTime`，将 `now`／`expectedDisplayTime` 按已测时钟偏差换算至服务端时间。此回调与显示器实际呈现之间仍有调度误差，不作为绝对显示同步证明。API 不支持时用 `currentTime` 作更粗略的测量并注明。迟到者从加载成功且用户允许播放时开始计时，另记进房至首次画面的总耗时。自动播放被拒绝、后台挂起、缓冲、片源版本不匹配等均归入故障和播放中断，不从指标中删除。
4. **流畅度与服务器验收**　对可控片源，在可用吞吐持续至少为视频平均码率 2 倍且控制连接 RTT ≤ 120 毫秒时，以 30 分钟观影中的再缓冲时长占比 ≤ 1% 为目标。分别做单人限速、断网和恢复测试，确认默认模式其他观众继续，等大家模式按规则只暂停一次。接入现有 Caddy 后压测 20 间房、每房 8 连接持续 30 分钟，记录服务内存、CPU、SQLite 写入延迟和控制消息延迟 p95。阈值和人数均为设计验收目标，实际容量和表现以测试为准。

## GitHub 项目参考

2026 年 12 月 16 日核对以下仓库的发布记录、文档或源码。各项目尚未在目标部署环境中运行或压测。

| 项目 | 已核实的实现与 XS-SyncReel 的用法 | 上游资料 |
| --- | --- | --- |
| SyncTV | 产品最接近，区分 `creator`、`admin`、`member`、`guest`。参考房间角色和客户端异步同步检查。XS-SyncReel 的游客邀请明确授予观影权，上游默认游客的授权范围是基础房间实时状态等，媒体资源受限。核对到服务端 `v1.0.19`，于 2026-11-27 发布。该版使用 Rust 和 PostgreSQL，Redis 可选，官方 Compose 包含 Redis。 | [发行版说明](https://github.com/synctv-org/synctv/releases/tag/v1.0.19)、[同版 README](https://github.com/synctv-org/synctv/blob/v1.0.19/README.md)、[角色文档](https://github.com/synctv-org/synctv/blob/main/docs/src/content/docs/admin/permissions.mdx)、[客户端同步执行](https://github.com/synctv-org/synctv-app/blob/main/lib/features/room/domain/playback_sync_executor.dart) |
| Jellyfin SyncPlay | 组状态显式区分播放、暂停和等待。播放状态会调度在将来某个时刻恢复播放，等待状态依据缓冲和就绪决定能否继续。参考全房统一生效时间，以及「等大家」模式的等待状态和恢复条件。 | [播放组状态](https://github.com/jellyfin/jellyfin/blob/master/MediaBrowser.Controller/SyncPlay/GroupStates/PlayingGroupState.cs#L62)、[等待组状态](https://github.com/jellyfin/jellyfin/blob/master/MediaBrowser.Controller/SyncPlay/GroupStates/WaitingGroupState.cs) |
| Syncplay | 桌面播放器之间同步，支持客户端调速、回跳和追赶。参考不同等级的偏差处理、退出校正的回差，以及每人持有同一片源的使用方式。浏览器端阈值按自身测试校准。 | [项目介绍](https://github.com/Syncplay/syncplay)、[客户端校正源码](https://github.com/Syncplay/syncplay/blob/master/syncplay/client.py#L381) |
| OpenTogetherTube | 浏览器端无需注册即可加入，支持 MP4、HLS 点播及聊天。权限以 `playback.seek`、`chat` 等动作定义。参考加入流程和服务端按动作鉴权。仓库使用 AGPL-3.0。 | [项目说明与许可证](https://github.com/dyc3/opentogethertube)、[权限源码](https://github.com/dyc3/opentogethertube/blob/master/common/permissions.ts) |
| SyncTube | 单频道网页服务，提供 Docker 示例、MP4 直链、聊天和领播者控制。适合作为低门槛入房和观影体验的对照。XS-SyncReel 仍需实现多房间和四级权限。 | [项目说明](https://github.com/RblSb/SyncTube) |

XS-SyncReel 首版沿用 Go 单服务、SQLite 和浏览器直连媒体的部署设计。播放器适配、房间等待和权限判断各自根据上游实现建立验收场景。同步精度和资源预算以 XS-SyncReel 的真机及服务器测试为准。

## 技术资料

- [MDN Web video codec guide](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Video_codecs)
- [MDN HTTP 范围请求](https://developer.mozilla.org/zh-CN/docs/Web/HTTP/Guides/Range_requests)
- [MDN HTMLMediaElement.play() 和自动播放限制](https://developer.mozilla.org/zh-CN/docs/Web/API/HTMLMediaElement/play)
- [MDN HTMLMediaElement.buffered](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/buffered)
- [MDN MediaCapabilities.decodingInfo()](https://developer.mozilla.org/en-US/docs/Web/API/MediaCapabilities/decodingInfo)
- [MDN CORS 指南](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS)
- [MDN SubtleCrypto.digest()](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest)
- [MDN 媒体缓冲和跳转范围](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Audio_and_video_delivery/buffering_seeking_time_ranges)
- [MDN File API](https://developer.mozilla.org/en-US/docs/Web/API/File_API)
- [MDN HTMLVideoElement.requestVideoFrameCallback()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)
- [RFC 5905 时钟偏移估算](https://www.rfc-editor.org/rfc/rfc5905.html#section-8)
- [Apple HTTP Live Streaming](https://developer.apple.com/streaming/)
- [OWASP WebSocket 安全指南](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)
- [Caddy reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
- [SQLite Write-Ahead Logging](https://sqlite.org/wal.html)
