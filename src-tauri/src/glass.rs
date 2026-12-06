//! macOS 毛玻璃：只保留系统 vibrancy 的模糊层，去掉材质自带的灰白着色。
//!
//! 设计稿的毛玻璃是 CSS `blur(28px) saturate(1.3)` 加 66% 米色着色；系统材质
//! （sidebar / popover 等）会在模糊上再叠一层自己的灰白，桌面颜色几乎全被盖掉。
//! NSVisualEffectView 的图层里，CABackdropLayer 负责采样并模糊窗口后方内容，
//! 其余图层是着色。把着色图层隐藏后，效果就等于设计稿里的 backdrop-filter，
//! 着色交给前端的 --chrome-bg。
//!
//! 系统在外观变化、窗口激活状态变化时可能重建图层，所以这些时机要重新处理。

use std::ffi::c_void;

use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject, Bool};

/// 返回处理过的图层描述，便于调试日志
pub fn strip_tint(ns_window: *mut c_void) -> Vec<String> {
    let mut log = Vec::new();
    if ns_window.is_null() {
        return log;
    }
    unsafe {
        let win = ns_window as *mut AnyObject;
        let content: *mut AnyObject = msg_send![win, contentView];
        if content.is_null() {
            return log;
        }
        // window-vibrancy 把效果视图加在 contentView 里；保险起见从它的父视图开始找
        let parent: *mut AnyObject = msg_send![content, superview];
        visit_view(if parent.is_null() { content } else { parent }, &mut log);
    }
    log
}

unsafe fn class_name(obj: *mut AnyObject) -> String {
    unsafe { (*obj).class().name().to_string_lossy().into_owned() }
}

unsafe fn visit_view(view: *mut AnyObject, log: &mut Vec<String>) {
    unsafe {
        if class_name(view).contains("NSVisualEffectView") {
            let layer: *mut AnyObject = msg_send![view, layer];
            if !layer.is_null() {
                strip_layer(layer, 0, log);
            }
        }
        let subviews: *mut AnyObject = msg_send![view, subviews];
        if subviews.is_null() {
            return;
        }
        let n: usize = msg_send![subviews, count];
        for i in 0..n {
            let sub: *mut AnyObject = msg_send![subviews, objectAtIndex: i];
            visit_view(sub, log);
        }
    }
}

/// 递归：含 backdrop 的图层保留（它的子图层继续检查），其余叶子着色层隐藏
unsafe fn strip_layer(layer: *mut AnyObject, depth: usize, log: &mut Vec<String>) {
    unsafe {
        let sublayers: *mut AnyObject = msg_send![layer, sublayers];
        let n: usize = if sublayers.is_null() { 0 } else { msg_send![sublayers, count] };
        for i in 0..n {
            let sub: *mut AnyObject = msg_send![sublayers, objectAtIndex: i];
            let name = class_name(sub);
            let is_backdrop = name.contains("Backdrop");
            let has_backdrop = is_backdrop || contains_backdrop(sub);
            if has_backdrop {
                log.push(format!("{}keep {name}", "  ".repeat(depth)));
                if is_backdrop {
                    tune_backdrop(sub, log);
                }
                if !is_backdrop {
                    strip_layer(sub, depth + 1, log);
                }
            } else {
                log.push(format!("{}hide {name}", "  ".repeat(depth)));
                let _: () = msg_send![sub, setHidden: Bool::YES];
            }
        }
    }
}

unsafe fn contains_backdrop(layer: *mut AnyObject) -> bool {
    unsafe {
        let sublayers: *mut AnyObject = msg_send![layer, sublayers];
        if sublayers.is_null() {
            return false;
        }
        let n: usize = msg_send![sublayers, count];
        (0..n).any(|i| {
            let sub: *mut AnyObject = msg_send![sublayers, objectAtIndex: i];
            class_name(sub).contains("Backdrop") || contains_backdrop(sub)
        })
    }
}

/// 设计稿：blur(28px) saturate(1.3)
const BLUR_RADIUS: f64 = 28.0;
const SATURATION: f64 = 1.3;

unsafe fn ns_string(s: &std::ffi::CStr) -> *mut AnyObject {
    unsafe {
        let cls = AnyClass::get(c"NSString").expect("NSString");
        msg_send![cls, stringWithUTF8String: s.as_ptr()]
    }
}

unsafe fn ns_number(v: f64) -> *mut AnyObject {
    unsafe {
        let cls = AnyClass::get(c"NSNumber").expect("NSNumber");
        msg_send![cls, numberWithDouble: v]
    }
}

/// 改 CABackdropLayer 的滤镜参数；滤镜名不存在时 KVC 会抛异常，所以先确认名字
unsafe fn tune_backdrop(layer: *mut AnyObject, log: &mut Vec<String>) {
    unsafe {
        let filters: *mut AnyObject = msg_send![layer, filters];
        if filters.is_null() {
            return;
        }
        let n: usize = msg_send![filters, count];
        let mut names = Vec::new();
        for i in 0..n {
            let f: *mut AnyObject = msg_send![filters, objectAtIndex: i];
            if !(*f).class().responds_to(objc2::sel!(name)) {
                continue;
            }
            let name: *mut AnyObject = msg_send![f, name];
            if name.is_null() {
                continue;
            }
            let c: *const std::ffi::c_char = msg_send![name, UTF8String];
            names.push(std::ffi::CStr::from_ptr(c).to_string_lossy().into_owned());
        }
        let set = |path: &std::ffi::CStr, v: f64| {
            let _: () = msg_send![layer, setValue: ns_number(v), forKeyPath: ns_string(path)];
        };
        if names.iter().any(|n| n == "gaussianBlur") {
            set(c"filters.gaussianBlur.inputRadius", BLUR_RADIUS);
        }
        if names.iter().any(|n| n == "colorSaturate") {
            set(c"filters.colorSaturate.inputAmount", SATURATION);
        }
        log.push(format!("filters {names:?}"));
    }
}
