use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::MacosLauncher;
use window_vibrancy::{apply_acrylic, apply_mica};

/// 给主窗口上原生材质（2026-11-11）。
///
/// 为什么放在 Rust 侧：Windows 的亚克力是 DWM 合成的真实材质，WebView 里用
/// `backdrop-filter: blur()` 模拟会让每一帧滚动都重新采样背景，抄表页那种长列表
/// 一滑就掉帧。系统材质只付一次合成成本。
///
/// 顺序：先亚克力（Win10 1803+ 都支持，带色调），失败再云母（Win11 22H2+）。
/// 两者都不支持时什么都不做 —— 前端有兜底底色，不会变白。
fn paint_window_material(window: &tauri::WebviewWindow) -> &'static str {
    #[cfg(target_os = "windows")]
    {
        // 参数是 RGBA 色调：微微偏冷的中性灰，让底层壁纸/桌面透上来但不脏。
        if apply_acrylic(window, Some((24, 24, 28, 150))).is_ok() {
            return "acrylic";
        }
        if apply_mica(window, Some(true)).is_ok() {
            return "mica";
        }
        "none"
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        "none"
    }
}

/// 材质状态（2026-11-12）。
///
/// 为什么要把结果告诉前端：亚克力在个别机器/显卡上会申请失败，窗口就变成"透穿"——
/// 桌面图标清清楚楚地透上来，文字压在杂色上，比不透明还难看。前端拿到 "none"
/// 就把纸面转成实色，宁可少一点通透，也不能让字看不清。
struct MaterialState(Mutex<String>);

/// 用系统默认浏览器打开 http(s) 链接（2026-11-17）。
///
/// 为什么要这个命令：桌面版页面跑在 `tauri.localhost` 里，`<a target="_blank">`
/// 会被 WebView2 拦掉 —— 点了**一点反应都没有**（用户反馈的「点击不能跳转」）。
/// 为什么不用 opener 插件：本机拉 crates.io 经常卡死，系统自带的 rundll32
/// 就是「交给默认程序打开」，而且它是 GUI 程序，不会闪黑框。
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let raw = url.trim();
    let lower = raw.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("只允许打开 http/https 链接".into());
    }
    // 交给系统前先挡掉空白和引号，别让参数串成第二个参数
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'') {
        return Err("链接里有非法字符".into());
    }
    std::process::Command::new("rundll32")
        .arg("url.dll,FileProtocolHandler")
        .arg(raw)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("打开失败：{e}"))
}

#[tauri::command]
fn window_material(state: tauri::State<MaterialState>) -> String {
    state.0.lock().map(|v| v.clone()).unwrap_or_else(|_| "none".into())
}

/// 把主窗口叫回前台（托盘左键、托盘菜单「打开主界面」都走这里）。
fn focus_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/*
 * 单实例（2026-11-30，变更-289）。
 *
 * 用户反馈「托盘里怎么有 2 个 H」：点 ✕ 默认收进托盘、不退出（见
 * src/desktop/closeBehavior.js），再双击一次桌面图标就又起一个进程、
 * 再注册一个托盘图标；托盘右键「退出」只退当前那一个。
 *
 * 做法：进程最前面抢一个 Windows 命名互斥（Local\ 只作用于当前登录会话）。
 * 抢不到说明已经有一个在跑 —— 把它已有的主窗口叫到前台，然后自己立刻退出，
 * 不初始化 WebView、不建第二个托盘。
 *
 * 为什么不用 tauri-plugin-single-instance：本机拉 crates.io 经常卡死；
 * windows-sys 本来就是 tauri 的传递依赖，直接用系统 API，零新增下载。
 */
#[cfg(target_os = "windows")]
mod single_instance {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HWND};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetForegroundWindow, IsIconic, MessageBoxW, SetForegroundWindow, SetWindowPos,
        ShowWindow, HWND_NOTOPMOST, HWND_TOPMOST, MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND,
        SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
    };

    /// 必须和 tauri.conf.json → app.windows[0].title 一致（前端不改窗口标题）。
    const WINDOW_TITLE: &str = "HND生产助手";
    /// Local\ 前缀 = 只在当前登录会话内唯一（远程桌面另开会话互不影响）。
    const MUTEX_NAME: &str = "Local\\hnd-factory-desktop-single-instance";

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// true = 已经有实例在跑，本进程应当退出。
    pub fn already_running() -> bool {
        let name = wide(MUTEX_NAME);
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() {
                // 互斥都建不出来时宁可放行：不能让用户「点不开程序」。
                return false;
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                true
            } else {
                // 互斥靠句柄存活，句柄一关锁就没了 —— 所以这里故意不 CloseHandle。
                // （raw 句柄不是 Rust 所有权对象，不存在泄漏问题，进程退出系统自动回收。）
                let _ = handle;
                false
            }
        }
    }

    /// 把已经开着的窗口叫回前台（可能被 hide() 收进托盘，也可能被最小化）。
    ///
    /// SetForegroundWindow 经常被 Windows 的前台锁拒绝（新进程没有前台权限时），
    /// 所以失败后补一手「置顶 → 取消置顶」：这两步不受前台锁限制，用户一定能看见窗口。
    pub fn focus_existing() -> bool {
        let title = wide(WINDOW_TITLE);
        unsafe {
            let hwnd: HWND = FindWindowW(std::ptr::null(), title.as_ptr());
            if hwnd.is_null() {
                return false;
            }
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            } else {
                ShowWindow(hwnd, SW_SHOW);
            }
            SetForegroundWindow(hwnd);
            if GetForegroundWindow() != hwnd {
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
                SetWindowPos(
                    hwnd,
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
                SetForegroundWindow(hwnd);
            }
            true
        }
    }

    /// 极端兜底：窗口一时找不到也要给一句人话，不能「点了没反应」。
    pub fn tell_user_already_running() {
        let text = wide(
            "HND 生产助手已经在运行了。\n\n右下角托盘里的 H 图标，左键点一下就能把窗口叫回来。",
        );
        let caption = wide("已经在运行");
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND,
            );
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    /*
     * 单实例：第二个进程在这里就掉头，不要走到 Builder ——
     * 一旦 build 起来就又会开一个窗口、再注册一个托盘图标。
     */
    #[cfg(target_os = "windows")]
    {
        if single_instance::already_running() {
            // 第一个实例刚被拉起时窗口还没建好，最多等 3 秒。
            let mut focused = false;
            for _ in 0..30 {
                if single_instance::focus_existing() {
                    focused = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            if !focused {
                single_instance::tell_user_already_running();
            }
            std::process::exit(0);
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        /*
         * 桌面版的请求通道（2026-11-11）。
         *
         * 网页版走浏览器 XHR；桌面版的页面在 tauri.localhost 下，请求 hbhnd.cloud 属于跨域，
         * 线上后端的 CORS 预检会 403。改由 Rust 发请求就没有同源策略这回事。
         * 前端见 src/api/desktopHttp.js，域名白名单见 capabilities/default.json。
         */
        .plugin(tauri_plugin_http::init())
        /*
         * 开机自启：往注册表 HKCU\...\Run 写一条，不需要管理员权限。
         * 第二个参数是 macOS 的启动方式（本项目只发 Windows，留着不影响）。
         * 真正"开/关"由前端调用 enable()/disable() 决定，见 src/desktop/autostart.js。
         */
        /*
         * 自动更新（2026-11-11）：启动后由前端调用 check() 询问
         * https://hbhnd.cloud/desktop/latest.json，有新版就下载并重启。
         * 公钥写在 tauri.conf.json 的 plugins.updater.pubkey，私钥不进仓。
         */
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        /*
         * 关闭按钮的含义（用户要求）：点 ✕ 不退出，先问「退出程序 / 最小化到托盘」。
         * 这里只负责拦下关闭并通知前端，选择由 src/desktop/closeBehavior.js 决定。
         */
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("app://close-requested", ());
            }
        })
        .setup(|app| {
            /*
             * 托盘：程序收起来之后，任务栏右下角留一个图标。
             * 左键 = 回到主界面；右键菜单 = 打开主界面 / 退出。
             */
            let open_item = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;

            let mut builder = TrayIconBuilder::with_id("main-tray")
                .tooltip("HND 生产助手")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => focus_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }
            builder.build(app)?;

            // 无边框窗口 + 原生亚克力：前端画标题栏与页面，窗口背景是系统材质。
            let material = match app.get_webview_window("main") {
                Some(window) => paint_window_material(&window).to_string(),
                None => "none".to_string(),
            };
            app.manage(MaterialState(Mutex::new(material)));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![window_material, open_external])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
