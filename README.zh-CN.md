<p align="center">
  <img src="assets/icon.svg" width="128" height="128" alt="Mooring">
</p>

<h1 align="center">Mooring</h1>

<p align="center">
  安静、快速的 PostgreSQL、MySQL、Redis、MongoDB 桌面客户端。<br>
  免费使用，基于 Apache-2.0 协议开源。
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

---

Mooring 是用 Rust 和 Tauri 写的桌面数据库客户端。查询结果放在 Rust 进程里，表格只取屏幕上看得到的行，结果再大也能顺畅滚动，不会把整份数据塞进窗口。

<p align="center"><img src="assets/screenshots/main-zh.png" alt="Mooring 主窗口：连接树、SQL 编辑器和查询结果"></p>

## 功能

**数据库**

- PostgreSQL、MySQL / MariaDB、Redis / Valkey、MongoDB（支持 SRV 地址、副本集和 Atlas）
- 密码存在系统钥匙串里，不写进配置文件
- 可以把 1Password 里的「数据库」条目当连接用：单独添加条目，或关联整个保险库并保持同步（见下文）
- 只读连接：适合生产库，写入语句会被拒绝
- 对生产、预发布连接的写入操作，执行前先确认
- 环境标记（本地 / 开发 / 测试 / 预发布 / 生产）带颜色，随时知道自己连的是哪个库
- 闲置的连接再用之前先探活，断了自动重连（比如 VPN 断开又连上之后）

**查询与结果**

- SQL 编辑器带语法高亮；可以运行整个脚本，也可以只运行选中的部分
- 多条语句按顺序逐条执行，每条单独显示结果，编辑器左侧标出每条成功还是失败；`BEGIN … COMMIT` 可以分几次运行，事务没结束前别的标签插不进来
- 查询还在跑时结果就开始显示，随时可以取消
- 出错时直接定位到 SQL 里的出错位置
- 查询历史（⌘Y）：可搜索，可按状态、连接筛选，常用的查询可以保存

**表**

- 浏览数据：筛选、排序、分页
- 直接改单元格，新增、复制、删除行；提交前预览将执行的 SQL，在一个事务里提交
- 表结构：字段、索引、外键、统计信息
- DDL 支持「初始化用」模式，去掉 OWNER、GRANT、SET 头等杂项，拿来就能建表
- 表设计器：新建表、修改表，执行前能看到完整的 DDL，并检查有风险的修改（删字段要输入表名确认）

**导出**

- CSV、JSON、Excel、SQL INSERT、Markdown
- 可以导出当前结果、选中的行或整张表；整张表边读边写，不占内存
- 也可以直接复制到剪贴板，粘贴到表格或聊天里

**Redis**

- 键浏览：按类型筛选，查看和编辑值，显示 TTL
- 内置命令行

**MongoDB**

- 数据库和集合树；文档查询支持 mongosh 写法的筛选、投影和排序
- 树形、JSON、EJSON、表格几种视图；编辑时只发送改动的字段，提交前可以看差异
- 聚合管道构建器，每一步都能预览，可以导出成 Java（Spring Data）和 Node.js 代码
- 索引使用统计；抽样分析集合结构

**1Password**

<p align="center"><img src="assets/screenshots/onepassword-zh.png" alt="从 1Password 添加数据库连接"></p>

Mooring 通过官方的 [1Password CLI](https://developer.1password.com/docs/cli/get-started/)（`op`）读取 1Password 里的「数据库」条目，需要在 1Password 桌面版里打开 CLI 集成。

- 可以单独添加条目，也可以关联整个保险库：新条目自动成为连接，条目改名跟着改，条目删了连接也移除
- 主机、端口、用户名、数据库和 TLS 设置都从条目读取，服务器一栏填完整的连接地址（URI）也能识别
- 取消关联保险库时可以选：保留为普通连接（不带密码）、改为逐个关联条目，或一起删除；已打开的会话会立即断开

**AI（MCP）**

Claude Code、Claude Desktop、Cursor 等支持 [MCP](https://modelcontextprotocol.io) 的 AI 工具可以通过 Mooring 只读访问你允许的数据库，在「设置 → AI」里复制一行配置即可接入。

<p align="center"><img src="assets/screenshots/claude-zh.png" alt="在终端里让 AI 通过 Mooring 找慢查询（示意）"></p>

- 默认关闭，每个连接要单独允许；AI 看不到密码，连接列表里也只有名字、数据库类型和环境
- 看表结构、执行只读查询和 `EXPLAIN`、查 MongoDB 和 Redis，以及从 `pg_stat_statements` / `performance_schema` 找出最慢的语句
- 每张表可以设为「可查」「只给结构」或「隐藏」
- 敏感字段（密码、手机号、邮箱、证件号、银行卡等）会按字段名和注释自动标出；遮蔽后，密钥类返回 `[hidden]`，其他返回固定的令牌（同一个值得到同一个令牌，AI 仍然可以计数、分组、关联），不能拿来筛选或计算
- AI 发现结果里有没遮的敏感数据时，会先问你要不要遮蔽；AI 只能加遮蔽，取消要你自己在 Mooring 里操作
- AI 执行的查询会记进查询历史并标上「AI」，可以关掉
- 目前支持 macOS；Linux 上需要先打开 Mooring，Windows 暂不支持

<p align="center"><img src="assets/screenshots/ai-zh.png" alt="设置 → AI：允许的连接、敏感字段和受限的表"></p>

**外观**

- 亮色、暗色主题，可换强调色；macOS 上侧边栏可以开毛玻璃效果
- 界面支持简体中文、繁體中文和 English
- 自动更新（安装包有签名），分稳定版和测试版两个通道

## 安全

- **密码**存在系统钥匙串里。配置文件里只有主机、端口、用户名和连接参数。
- **1Password 的密码默认不保存在任何地方。**打开连接时向 1Password 要（通常是 Touch ID）；密码只在连接使用期间留在内存里，超过 12 小时或电脑睡眠过就重新取。在本机钥匙串保存一份是可选的，默认关闭。
- **1Password 条目里的敏感参数不会被复制。**看起来像密码、令牌、密钥的参数会丢掉，关闭证书校验的参数也会丢掉，只保留已知安全的参数。
- **1Password 条目换了主机**，连接会跟着换。本机钥匙串里的副本会在连新主机之前删掉；原来要求 TLS 的连接，换主机后仍然要求 TLS。
- **只读尽量由服务端保证**：PostgreSQL 和 MySQL 的会话设为只读事务，Redis 按服务端自己的命令标记判断是否写入，MongoDB 拒绝编辑。
- **CSV 导出防公式注入**：以 `=`、`+`、`-`、`@` 开头的单元格会加前缀，表格软件只把它当文本显示（默认打开，每次导出可以关掉）。
- **导出先写临时文件**，完成后再换到目标位置，导出失败不会留下写了一半的文件，也不会覆盖掉原来的文件。
- **AI 只能读。**AI 用的会话强制只读，每次最多返回 1000 行；只接受一条查询（或它的 `EXPLAIN`），设了规则的连接上，视图、自定义函数和系统表都不让查，免得绕过规则。存凭据或别人原始 SQL 的系统表（比如 `pg_authid`、`pg_stat_activity`、`mysql.user`、`performance_schema`）不管有没有规则都不给；Redis 只开放读键值的命令。AI 工具和 Mooring 之间通过只有你能读写的本地 socket 通信，不经过网络。
- **没有统计上报。**除了你自己的数据库，唯一的网络请求是向 GitHub 检查更新，可以在「设置 → 关于」里关掉。更新包在安装前会校验签名。

## 下载

到 [Releases](https://github.com/Mulmoware/Mooring/releases) 下载最新的 `.dmg`。

macOS 版本支持 Apple 芯片，已经过 Apple 签名和公证，打开时不会有安全警告。其他平台可以自己从源码编译，目前还没有测试过。

## 从源码编译

需要：

- [mise](https://mise.jdx.dev)：管理 Node.js 和 pnpm（版本写在 `mise.toml` 里）
- [rustup](https://rustup.rs)：Rust 版本写在 `rust-toolchain.toml` 里
- macOS 上需要 Xcode 命令行工具

```sh
mise install
pnpm install
pnpm tauri dev      # 开发模式运行
pnpm tauri build    # 打包（不签名）
```

`scripts/release-mac.sh` 会完成 macOS 正式版的打包、签名和公证，需要钥匙串里有 Developer ID 证书和公证用的凭据，详见脚本开头的说明。

## 计划中

- 连接的导入和导出，密码可以用口令加密后一起导出
- SSH 隧道、自定义 CA 证书
- Redis Cluster 和 Sentinel；编辑 list、set、zset
- 数据库体检：连接、缓存、锁、索引、维护状态等，界面里能看，AI 也能读

## 协议

Mooring 基于 [Apache License 2.0](LICENSE) 开源。你可以免费使用（包括工作中使用），也可以按协议条款阅读、修改和再分发源码。

「Mooring」名称和 logo 是 MULMOWARE PTE. LTD. 的商标，不在协议授权范围内。如果你发布修改后的版本，请换一个名字和图标。
