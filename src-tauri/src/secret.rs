//! 密码只存在系统钥匙串（macOS Keychain / Windows Credential Manager / Secret Service），
//! 不写入任何配置文件。条目：service = "Mooring"（系统授权弹窗和「钥匙串访问」里显示这个名字），account = 连接 id。
//! 发版后不要再改 service，否则要给所有用户迁移一次密码。
//!
//! 读到的密码在进程内缓存：一个连接会开元数据、查询等多个会话，每次都读钥匙串的话，
//! 没被「始终允许」的程序（比如每次重新编译的开发版）会连续弹好几次授权框。

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use crate::error::AppResult;

/// 连接 id → 密码（None 表示钥匙串里没有）
static CACHE: LazyLock<Mutex<HashMap<String, Option<String>>>> = LazyLock::new(Default::default);

fn cache_put(conn_id: &str, v: Option<String>) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(conn_id.to_string(), v);
}

const SERVICE: &str = "Mooring";
/// 开发期间用过的 service：早期 identifier（app.mooring），以及改名前的 com.mulmoware.mooring
const LEGACY_SERVICES: [&str; 2] = ["com.mulmoware.mooring", crate::config::LEGACY_ID];

fn entry(conn_id: &str) -> AppResult<keyring::Entry> {
    Ok(keyring::Entry::new(SERVICE, conn_id)?)
}

/// 连接删掉了：缓存里这一项也去掉（id 不会再用）
pub fn forget(conn_id: &str) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove(conn_id);
}

pub fn set_password(conn_id: &str, password: &str) -> AppResult<()> {
    entry(conn_id)?.set_password(password)?;
    cache_put(conn_id, Some(password.to_string()));
    Ok(())
}

pub fn get_password(conn_id: &str) -> AppResult<Option<String>> {
    if let Some(v) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(conn_id) {
        return Ok(v.clone());
    }
    // 读失败（比如用户点了拒绝）不缓存，下次连接还会再问
    let v = match entry(conn_id)?.get_password() {
        Ok(p) => Some(p),
        Err(keyring::Error::NoEntry) => legacy_password(conn_id)?,
        Err(e) => return Err(e.into()),
    };
    cache_put(conn_id, v.clone());
    Ok(v)
}

/// 新位置没有时，去旧的钥匙串条目里找；找到后存一份到新位置（旧条目保留）。
/// macOS 可能弹一次授权框（旧条目是别的程序签名建的），点「始终允许」后不再问。
fn legacy_password(conn_id: &str) -> AppResult<Option<String>> {
    for service in LEGACY_SERVICES {
        match keyring::Entry::new(service, conn_id)?.get_password() {
            Ok(p) => {
                // 存不进新位置也不影响这次连接
                let _ = entry(conn_id)?.set_password(&p);
                return Ok(Some(p));
            }
            Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(None)
}

/// 删除连接、清空密码时调用：新位置和所有旧位置都删。
/// 旧位置不删的话，下次读不到新位置时会从旧位置把密码“找回来”。
pub fn delete_password(conn_id: &str) -> AppResult<()> {
    match entry(conn_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(e.into()),
    }
    cache_put(conn_id, None);
    // 旧条目可能需要授权。失败时交给调用方保留重试入口。
    for service in LEGACY_SERVICES {
        match keyring::Entry::new(service, conn_id).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
