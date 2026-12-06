//! 客户端占用的内存（状态栏右下角）。
//!
//! 要算整个应用：Rust 主进程加上界面所在的 WebView 进程，和活动监视器 / 任务管理器里对得上。
//! - Windows（WebView2）、Linux（WebKitGTK）：WebView 进程是本进程的子孙进程。
//! - macOS（WKWebView）：WebKit 的 GPU / WebContent / Networking 进程由 launchd 启动，父进程是 1，
//!   活动监视器按“责任进程”把它们归到 App 名下。这里用同样的办法：WebKit 进程的责任进程和本进程的相同就算进来。
//!   打包后从访达启动时责任进程就是 App 自己；开发时从终端启动，责任进程是终端。

use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::Serialize;
use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMemory {
    pub total: u64,
    /// Rust 主进程（查询结果缓存在这里）
    pub main: u64,
    /// WebView 的各个进程（界面、GPU、网络）
    pub webview: u64,
    /// WebView 进程个数
    pub webview_processes: u32,
}

/// 进程列表；系统不支持时为 None，只算本进程
fn system() -> Option<&'static Mutex<System>> {
    static SYS: OnceLock<Option<Mutex<System>>> = OnceLock::new();
    SYS.get_or_init(|| System::new().ok().map(Mutex::new)).as_ref()
}

/// 一个进程的内存：macOS 用 phys_footprint（活动监视器“内存”一列），其他系统用工作集
fn mem_of(pid: Pid, p: Option<&Process>) -> u64 {
    #[cfg(target_os = "macos")]
    if let Some(n) = macos::footprint(pid.as_u32()) {
        return n;
    }
    let _ = pid;
    p.map(Process::memory).unwrap_or_default()
}

pub fn read() -> AppMemory {
    read_for(Pid::from_u32(std::process::id()))
}

fn read_for(me: Pid) -> AppMemory {
    let Some(sys) = system() else {
        let main = mem_of(me, None);
        return AppMemory { total: main, main, webview: 0, webview_processes: 0 };
    };
    let mut sys = sys.lock();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_memory());
    let procs = sys.processes();

    let descendant = |pid: Pid| {
        let mut p = pid;
        // 防止异常的父子关系形成环
        for _ in 0..32 {
            match procs.get(&p).and_then(Process::parent) {
                Some(pp) if pp == me => return true,
                Some(pp) if pp != p => p = pp,
                _ => return false,
            }
        }
        false
    };
    #[cfg(target_os = "macos")]
    let owner = macos::responsible(me.as_u32());

    let mut out = AppMemory { total: 0, main: mem_of(me, procs.get(&me)), webview: 0, webview_processes: 0 };
    for (&pid, p) in procs {
        if pid == me {
            continue;
        }
        #[cfg(target_os = "macos")]
        let ours = descendant(pid)
            || (owner.is_some() && p.name().to_string_lossy().starts_with("com.apple.WebKit.") && macos::responsible(pid.as_u32()) == owner);
        #[cfg(not(target_os = "macos"))]
        let ours = descendant(pid);
        if ours {
            out.webview += mem_of(pid, Some(p));
            out.webview_processes += 1;
        }
    }
    out.total = out.main + out.webview;
    out
}

#[cfg(target_os = "macos")]
mod macos {
    use std::sync::OnceLock;

    type ResponsibleFn = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;

    /// 活动监视器归属进程用的系统函数。运行时查找：万一系统去掉了它，只是退回到只算子进程，App 照常启动
    fn responsible_fn() -> Option<ResponsibleFn> {
        static F: OnceLock<Option<ResponsibleFn>> = OnceLock::new();
        *F.get_or_init(|| {
            // SAFETY: 名字是以 NUL 结尾的 C 字符串；RTLD_DEFAULT 在已加载的库里查找
            let sym = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr()) };
            // SAFETY: 这个符号的签名是 pid_t (*)(pid_t)
            (!sym.is_null()).then(|| unsafe { std::mem::transmute::<*mut libc::c_void, ResponsibleFn>(sym) })
        })
    }

    pub fn responsible(pid: u32) -> Option<u32> {
        let f = responsible_fn()?;
        // SAFETY: 只读查询，参数是普通整数
        let r = unsafe { f(pid as libc::pid_t) };
        (r > 0).then_some(r as u32)
    }

    pub fn footprint(pid: u32) -> Option<u64> {
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: buffer 指向一个大小正确、可写的 rusage_info_v2
        let r = unsafe {
            libc::proc_pid_rusage(
                pid as libc::c_int,
                libc::RUSAGE_INFO_V2,
                (&mut info as *mut libc::rusage_info_v2).cast::<libc::rusage_info_t>(),
            )
        };
        (r == 0).then_some(info.ri_phys_footprint)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_own_memory() {
        let m = super::read();
        assert!(m.main > 1 << 20, "{m:?}");
        assert_eq!(m.total, m.main + m.webview);
    }

    /// 手动核对：MOORING_PID=<正在运行的 Mooring 进程号> cargo test --lib mem -- --ignored --nocapture
    #[test]
    #[ignore]
    fn other_process() {
        let pid: u32 = std::env::var("MOORING_PID").unwrap().parse().unwrap();
        println!("{:?}", super::read_for(sysinfo::Pid::from_u32(pid)));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn responsible_of_self() {
        assert!(super::macos::responsible(std::process::id()).is_some());
    }
}
