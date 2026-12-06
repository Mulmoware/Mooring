<p align="center">
  <img src="assets/icon.svg" width="128" height="128" alt="Mooring">
</p>

<h1 align="center">Mooring</h1>

<p align="center">
  安静、快速的 PostgreSQL、MySQL、Redis 桌面客户端。<br>
  免费使用，基于 Apache-2.0 协议开源。
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
</p>

---

Mooring 是用 Rust 和 Tauri 写的桌面数据库客户端。查询结果放在 Rust 进程里，表格只取屏幕上看得到的行，结果再大也能顺畅滚动，不会把整份数据塞进窗口。

## 功能

**数据库**

- PostgreSQL、MySQL / MariaDB、Redis / Valkey
- 密码存在系统钥匙串里，不写进配置文件
- 只读连接：适合生产库，写入语句会被拒绝
- 环境标记（本地 / 测试 / 生产）带颜色，随时知道自己连的是哪个库

**查询与结果**

- SQL 编辑器带语法高亮；可以运行整个脚本，也可以只运行选中的部分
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

**外观**

- 亮色、暗色主题，可换强调色；macOS 上侧边栏可以开毛玻璃效果
- 界面支持简体中文、繁體中文和 English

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
- MongoDB
- AI 助手（使用你自己的 API Key）

## 协议

Mooring 基于 [Apache License 2.0](LICENSE) 开源。你可以免费使用（包括工作中使用），也可以按协议条款阅读、修改和再分发源码。

「Mooring」名称和 logo 是 MULMOWARE PTE. LTD. 的商标，不在协议授权范围内。如果你发布修改后的版本，请换一个名字和图标。
