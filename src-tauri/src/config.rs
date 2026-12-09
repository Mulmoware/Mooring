//! 连接配置：除密码外的所有字段存在 app_config_dir/connections.json。
//! 密码只存系统钥匙串（见 secret.rs）。

use std::path::PathBuf;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult, Reason};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Env {
    Local,
    Dev,
    Test,
    Pre,
    Prod,
}

/// 数据库类型。旧配置文件没有这个字段，按 PostgreSQL 读入。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    #[default]
    Postgres,
    Mysql,
    Redis,
    Mongo,
}

impl Engine {
    pub fn default_port(self) -> u16 {
        match self {
            Self::Postgres => 5432,
            Self::Mysql => 3306,
            Self::Redis => 6379,
            Self::Mongo => 27017,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyFull,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub id: String,
    #[serde(default)]
    pub engine: Engine,
    pub name: String,
    pub group: String,
    pub env: Env,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: String,
    pub ssl_mode: SslMode,
    /// 连接超时（秒）
    pub connect_timeout: u32,
    /// 查询超时（秒），0 表示不限
    pub query_timeout: u32,
    /// 单次最多读取行数
    pub max_rows: u32,
    pub read_only: bool,
    /// URI 里除 sslmode 外的其他参数，例如 application_name
    #[serde(default)]
    pub params: Vec<(String, String)>,
    /// MongoDB：主机是 SRV 地址（mongodb+srv://，Atlas 常用），从 DNS 取节点列表，不用端口
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub srv: bool,
    /// 写操作执行前二次确认；没设置过时按环境：生产、预发布确认（由界面判断）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirm_writes: Option<bool>,
    /// 来自 1Password 的连接：主机、端口、用户名、数据库、密码以条目为准（见 onepass.rs），
    /// 这里的主机等字段只是显示用的副本
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op: Option<crate::onepass::OpRef>,
}

impl ConnectionConfig {
    pub fn validate(&self) -> AppResult<()> {
        if self.name.trim().is_empty() {
            return Err(AppError::Invalid(Reason::NameRequired));
        }
        if self.host.trim().is_empty() {
            return Err(AppError::Invalid(Reason::HostRequired));
        }
        // Redis 的用户名（ACL）可选；MongoDB 可以不开认证
        if !matches!(self.engine, Engine::Redis | Engine::Mongo) && self.user.trim().is_empty() {
            return Err(AppError::Invalid(Reason::UserRequired));
        }
        if self.max_rows == 0 {
            return Err(AppError::Invalid(Reason::MaxRowsZero));
        }
        Ok(())
    }
}

pub struct ConfigStore {
    path: PathBuf,
    groups_path: PathBuf,
    items: Mutex<Vec<ConnectionConfig>>,
    /// 分组顺序（包括还没有连接的空分组），存在 groups.json
    groups: Mutex<Vec<String>>,
    /// 关联的 1Password 保险库，存在 op_vaults.json
    vaults_path: PathBuf,
    vaults: Mutex<Vec<crate::onepass::LinkedVault>>,
}

fn read_json<T: serde::de::DeserializeOwned + Default>(path: &std::path::Path) -> AppResult<T> {
    if path.exists() {
        Ok(serde_json::from_slice(&std::fs::read(path)?)?)
    } else {
        Ok(T::default())
    }
}

/// 早期版本的 identifier。改成 com.mulmoware.mooring 之后，配置目录和钥匙串条目都换了位置。
/// 注意：identifier 决定了用户数据放在哪里，发布之后不能再改，否则用户会“丢”连接。
pub const LEGACY_ID: &str = "app.mooring";

/// 新目录里还没有连接时，把旧目录（app.mooring）里的连接、分组和查询历史复制过来；旧文件保留不删。
/// 返回是否做了迁移。
pub fn migrate_legacy(dir: &std::path::Path) -> AppResult<bool> {
    if dir.join("connections.json").exists() {
        return Ok(false);
    }
    let Some(old_dir) = dir.parent().map(|p| p.join(LEGACY_ID)) else { return Ok(false) };
    if !old_dir.join("connections.json").exists() {
        return Ok(false);
    }
    std::fs::create_dir_all(dir)?;
    // connections.json 最后复制：它在不在就是“迁移过没有”的标志；先写临时文件再改名，中途崩溃也不会留下半个文件
    for f in ["groups.json", "history.jsonl", "connections.json"] {
        let (src, dst) = (old_dir.join(f), dir.join(f));
        if src.exists() && !dst.exists() {
            let tmp = dst.with_extension("migrating");
            std::fs::copy(&src, &tmp)?;
            std::fs::rename(&tmp, &dst)?;
        }
    }
    Ok(true)
}

/// 先写临时文件再改名，避免写到一半崩溃导致配置损坏。
fn write_json<T: Serialize + ?Sized>(path: &std::path::Path, value: &T) -> AppResult<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(value)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

impl ConnectionConfig {
    /// 连到哪里、怎么连：地址和传输设置
    #[allow(clippy::type_complexity)]
    pub fn target(&self) -> (&str, u16, &str, &str, SslMode, bool, &[(String, String)]) {
        (&self.host, self.port, &self.user, &self.database, self.ssl_mode, self.srv, &self.params)
    }
}

impl ConfigStore {
    pub fn load(dir: PathBuf) -> AppResult<Self> {
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("connections.json");
        let groups_path = dir.join("groups.json");
        let mut items: Vec<ConnectionConfig> = read_json(&path)?;
        // 旧版本导入 1Password 连接时会把条目里的连接选项原样存下来（可能含凭据）：按名单清掉
        let mut cleaned = false;
        for c in items.iter_mut().filter(|c| c.op.is_some()) {
            let safe = crate::onepass::safe_params(c.engine, &c.params);
            if safe != c.params {
                c.params = safe;
                cleaned = true;
            }
        }
        if cleaned {
            write_json(&path, &items)?;
        }
        let groups: Vec<String> = read_json(&groups_path)?;
        let vaults_path = dir.join("op_vaults.json");
        let mut vaults: Vec<crate::onepass::LinkedVault> = read_json(&vaults_path)?;
        let mut recovered = false;
        for c in &items {
            let Some(source) = c.op.as_ref().filter(|o| o.linked_vault) else { continue };
            if !vaults.iter().any(|v| v.account == source.account && v.vault == source.vault) {
                vaults.push(crate::onepass::LinkedVault {
                    account: source.account.clone(),
                    vault: source.vault.clone(),
                    vault_name: source.vault_name.clone(),
                    group: c.group.clone(),
                    persist: source.persist,
                    created_group: false,
                    pending_unlink: Some(crate::onepass::UnlinkMode::Detach),
                });
                recovered = true;
            }
        }
        if recovered {
            write_json(&vaults_path, &vaults)?;
        }
        Ok(Self {
            path,
            groups_path,
            items: Mutex::new(items),
            groups: Mutex::new(groups),
            vaults_path,
            vaults: Mutex::new(vaults),
        })
    }

    pub fn list(&self) -> Vec<ConnectionConfig> {
        self.items.lock().clone()
    }

    /// 分组列表：groups.json 里的顺序在前，连接里出现但未登记的分组按出现顺序补在后面。
    pub fn groups(&self) -> Vec<String> {
        let mut out = self.groups.lock().clone();
        for c in self.items.lock().iter() {
            if !out.contains(&c.group) {
                out.push(c.group.clone());
            }
        }
        out
    }

    pub fn add_group(&self, name: &str) -> AppResult<()> {
        let name = name.trim();
        if name.is_empty() {
            return Err(AppError::Invalid(Reason::GroupNameRequired));
        }
        let mut all = self.groups();
        if !all.iter().any(|g| g == name) {
            all.push(name.to_string());
        }
        *self.groups.lock() = all.clone();
        write_json(&self.groups_path, &all)
    }

    pub fn remove_group(&self, name: &str) -> AppResult<()> {
        if self.items.lock().iter().any(|c| c.group == name) {
            return Err(AppError::Invalid(Reason::GroupNotEmpty));
        }
        let all: Vec<String> = self.groups().into_iter().filter(|g| g != name).collect();
        *self.groups.lock() = all.clone();
        write_json(&self.groups_path, &all)
    }

    pub fn get(&self, id: &str) -> AppResult<ConnectionConfig> {
        self.items
            .lock()
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or_else(|| AppError::UnknownConnection(id.to_string()))
    }

    pub fn upsert(&self, cfg: ConnectionConfig) -> AppResult<()> {
        let group = cfg.group.clone();
        self.add_group(&group)?;
        self.update_connections(|items| {
            match items.iter_mut().find(|c| c.id == cfg.id) {
                Some(slot) => *slot = cfg,
                None => items.push(cfg),
            }
        })
    }

    fn update_connections(&self, update: impl FnOnce(&mut Vec<ConnectionConfig>)) -> AppResult<()> {
        let mut items = self.items.lock();
        let mut next = items.clone();
        update(&mut next);
        write_json(&self.path, &next)?;
        *items = next;
        Ok(())
    }

    /// 只改分组（拖动连接到另一个分组），不影响已建立的会话。
    pub fn set_group(&self, id: &str, group: &str) -> AppResult<()> {
        let group = group.trim();
        if group.is_empty() {
            return Err(AppError::Invalid(Reason::GroupNameRequired));
        }
        {
            let mut items = self.items.lock();
            let c = items
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| AppError::UnknownConnection(id.to_string()))?;
            c.group = group.to_string();
            write_json(&self.path, &*items)?;
        }
        self.add_group(group)
    }

    /// 1Password 条目里的主机等信息变了：更新本地显示用的副本，没变就不写文件
    /// 地址和传输设置（加密、SRV、参数）作为一组更新：用本地副本快速重连时不会拿新地址配旧的加密设置
    pub fn sync_endpoint(&self, cfg: &ConnectionConfig) -> AppResult<()> {
        let mut items = self.items.lock();
        let mut next = items.clone();
        let Some(c) = next.iter_mut().find(|c| c.id == cfg.id) else { return Ok(()) };
        if c.target() == cfg.target() {
            return Ok(());
        }
        c.host.clone_from(&cfg.host);
        c.port = cfg.port;
        c.user.clone_from(&cfg.user);
        c.database.clone_from(&cfg.database);
        c.ssl_mode = cfg.ssl_mode;
        c.srv = cfg.srv;
        c.params.clone_from(&cfg.params);
        write_json(&self.path, &next)?;
        *items = next;
        Ok(())
    }

    /// 分组改名：分组列表、组里的连接、关联保险库的目标分组一起改。新名字已存在时拒绝（不悄悄合并）
    pub fn rename_group(&self, from: &str, to: &str) -> AppResult<()> {
        let to = to.trim();
        if to.is_empty() {
            return Err(AppError::Invalid(Reason::GroupNameRequired));
        }
        let all = self.groups();
        if !all.iter().any(|g| g == from) {
            return Err(AppError::Invalid(Reason::GroupNotFound));
        }
        if from == to {
            return Ok(());
        }
        if all.iter().any(|g| g == to) {
            return Err(AppError::Invalid(Reason::GroupExists));
        }
        self.update_connections(|items| {
            for c in items.iter_mut().filter(|c| c.group == from) {
                c.group = to.to_string();
            }
        })?;
        self.update_vaults(|vaults| {
            for v in vaults.iter_mut().filter(|v| v.group == from) {
                v.group = to.to_string();
            }
        })?;
        let all: Vec<String> = all.into_iter().map(|g| if g == from { to.to_string() } else { g }).collect();
        *self.groups.lock() = all.clone();
        write_json(&self.groups_path, &all)
    }

    pub fn linked_vaults(&self) -> Vec<crate::onepass::LinkedVault> {
        self.vaults.lock().clone()
    }

    /// 关联保险库；已经关联过的只更新设置
    pub fn link_vault(&self, v: crate::onepass::LinkedVault) -> AppResult<()> {
        self.add_group(&v.group)?;
        self.update_vaults(|vaults| {
            match vaults.iter_mut().find(|x| x.account == v.account && x.vault == v.vault) {
                Some(slot) => *slot = v.clone(),
                None => vaults.push(v),
            }
        })
    }

    pub fn begin_unlink_vault(&self, account: &str, vault: &str, mode: crate::onepass::UnlinkMode) -> AppResult<()> {
        self.update_vaults(|vaults| {
            if let Some(v) = vaults.iter_mut().find(|v| v.account == account && v.vault == vault) {
                v.pending_unlink = Some(mode);
            }
        })
    }

    pub fn vault_unlink_pending(&self, source: &crate::onepass::OpRef) -> bool {
        source.linked_vault && self.vaults.lock().iter().any(|v| {
            v.account == source.account && v.vault == source.vault && v.pending_unlink.is_some()
        })
    }

    pub fn unlink_vault(&self, account: &str, vault: &str) -> AppResult<()> {
        self.update_vaults(|vaults| vaults.retain(|v| !(v.account == account && v.vault == vault)))
    }

    fn update_vaults(&self, update: impl FnOnce(&mut Vec<crate::onepass::LinkedVault>)) -> AppResult<()> {
        let mut vaults = self.vaults.lock();
        let mut next = vaults.clone();
        update(&mut next);
        write_json(&self.vaults_path, &next)?;
        *vaults = next;
        Ok(())
    }

    pub fn remove(&self, id: &str) -> AppResult<()> {
        self.update_connections(|items| items.retain(|c| c.id != id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(id: &str, group: &str) -> ConnectionConfig {
        ConnectionConfig {
            id: id.into(),
            engine: Engine::Postgres,
            name: id.into(),
            group: group.into(),
            env: Env::Local,
            host: "h".into(),
            port: 5432,
            user: "u".into(),
            database: String::new(),
            ssl_mode: SslMode::Disable,
            connect_timeout: 5,
            query_timeout: 0,
            max_rows: 10,
            read_only: false,
            params: vec![],
            srv: false,
            confirm_writes: None,
            op: None,
        }
    }

    #[test]
    fn renames_groups_with_their_connections() {
        let dir = std::env::temp_dir().join(format!("mooring-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = ConfigStore::load(dir.clone()).unwrap();
        store.upsert(conn("a", "Old")).unwrap();
        store.add_group("Other").unwrap();
        assert!(store.rename_group("Old", "Other").is_err());
        store.rename_group("Old", "New").unwrap();
        assert_eq!(store.get("a").unwrap().group, "New");
        assert!(store.groups().contains(&"New".to_string()));
        assert!(!store.groups().contains(&"Old".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn groups_persist_including_empty_ones() {
        let dir = std::env::temp_dir().join(format!("mooring-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = ConfigStore::load(dir.clone()).unwrap();
        store.upsert(conn("a", "支付项目")).unwrap();
        store.add_group("KP").unwrap();
        store.add_group("KP").unwrap();
        assert!(matches!(
            store.add_group("  "),
            Err(AppError::Invalid(Reason::GroupNameRequired))
        ));
        store.set_group("a", "KP").unwrap();
        assert_eq!(store.groups(), vec!["支付项目", "KP"]);
        assert!(matches!(
            store.remove_group("KP"),
            Err(AppError::Invalid(Reason::GroupNotEmpty))
        ));
        store.remove_group("支付项目").unwrap();

        let reloaded = ConfigStore::load(dir.clone()).unwrap();
        assert_eq!(reloaded.groups(), vec!["KP"]);
        assert_eq!(reloaded.get("a").unwrap().group, "KP");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unfinished_unlink_is_recovered_and_keeps_the_retry_mode() {
        use crate::onepass::{OpRef, UnlinkMode};
        let dir = tempfile::tempdir().unwrap();
        let mut item = conn("test", "Team");
        let source = OpRef {
            account: "account".into(),
            vault: "vault".into(),
            item: "item".into(),
            title: "DB".into(),
            vault_name: "Team".into(),
            persist: true,
            linked_vault: true,
        };
        item.op = Some(source.clone());
        ConfigStore::load(dir.path().into()).unwrap().upsert(item).unwrap();

        // 旧版本可能只留下连接记录。
        let recovered = ConfigStore::load(dir.path().into()).unwrap();
        assert!(recovered.vault_unlink_pending(&source));
        recovered.begin_unlink_vault("account", "vault", UnlinkMode::Delete).unwrap();
        let reloaded = ConfigStore::load(dir.path().into()).unwrap();
        assert_eq!(reloaded.linked_vaults()[0].pending_unlink, Some(UnlinkMode::Delete));
        assert!(reloaded.vault_unlink_pending(&source));

        reloaded.remove("test").unwrap();
        reloaded.unlink_vault("account", "vault").unwrap();
        assert!(ConfigStore::load(dir.path().into()).unwrap().linked_vaults().is_empty());
    }
}

#[cfg(test)]
mod migrate_tests {
    #[test]
    fn copies_legacy_once() {
        let root = std::env::temp_dir().join(format!("mooring-migrate-{}", uuid::Uuid::new_v4()));
        let old = root.join(super::LEGACY_ID);
        let new = root.join("com.mulmoware.mooring");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("connections.json"), "[]").unwrap();
        std::fs::write(old.join("groups.json"), "[\"Default\"]").unwrap();
        assert!(super::migrate_legacy(&new).unwrap());
        assert_eq!(std::fs::read_to_string(new.join("groups.json")).unwrap(), "[\"Default\"]");
        assert!(old.join("connections.json").exists(), "old files are kept");
        // 新目录已经有连接：不再覆盖
        std::fs::write(new.join("connections.json"), "[1]").unwrap();
        assert!(!super::migrate_legacy(&new).unwrap());
        assert_eq!(std::fs::read_to_string(new.join("connections.json")).unwrap(), "[1]");
        std::fs::remove_dir_all(root).unwrap();
    }
}
