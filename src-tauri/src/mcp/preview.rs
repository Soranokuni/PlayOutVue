//! A picture of a graphic, drawn by the page that draws it on air.
//!
//! The page runs in a browser of its own that nobody sees. It starts when a picture is asked for and
//! ends with it, one at a time. Whatever the page asks for comes from the program itself: there is no
//! way to the network or to the disk. The engine has nothing to do with it.

use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, Instant};

const WIDTH: i32 = 1920;
const HEIGHT: i32 = 1080;
/// It takes about 1.3 s here. After this whoever asked hears that it did not work.
const LIMIT: Duration = Duration::from_secs(12);
/// For a browser that was told to close. Then its process is ended.
const CLOSE_LIMIT: Duration = Duration::from_secs(3);
/// No name that anybody could have: only `WebResourceRequested` answers for it.
const ORIGIN: &str = "https://preview.invalid/";

/// PNG, 1920x1080, transparent where the graphic is not. `data` is what the page would get on air.
pub async fn draw(folder: PathBuf, data: Value) -> Result<Vec<u8>, String> {
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let turn = tokio::time::timeout(LIMIT, ONE_AT_A_TIME.lock()).await.map_err(|_| "Another preview takes too long. Try again.")?;
    let (done, picture) = tokio::sync::oneshot::channel();
    // A thread of its own: the browser wants its messages from the thread that made it, and the
    // one of the window has other work. The turn goes with it, so that a second browser never
    // starts while the first one is still closing.
    std::thread::Builder::new()
        .name("preview".into())
        .spawn(move || {
            let _turn = turn;
            let _ = done.send(browser::draw(&folder, &data, Instant::now() + LIMIT));
        })
        .map_err(|why| why.to_string())?;
    picture.await.map_err(|_| "The preview stopped by itself.".to_string())?
}

/// What the page may ask for.
fn file(url: &str) -> Option<(&'static [u8], &'static str)> {
    use crate::caspar_config::{TEMPLATE_FONTS, TEMPLATE_GSAP, TEMPLATE_OVERLAY};
    match url.strip_prefix(ORIGIN)? {
        "overlay.html" => Some((TEMPLATE_OVERLAY.as_bytes(), "text/html; charset=utf-8")),
        "vendor/gsap.min.js" => Some((TEMPLATE_GSAP.as_bytes(), "text/javascript; charset=utf-8")),
        path => {
            let name = path.strip_prefix("fonts/")?;
            TEMPLATE_FONTS.iter().find(|font| font.0 == name).map(|font| (font.1, "font/woff2"))
        }
    }
}

/// The page takes its data as text, as CasparCG gives them.
fn script(data: &Value) -> String {
    format!("window.update({})", Value::String(data.to_string()))
}

#[cfg(windows)]
mod browser {
    use super::*;
    use std::path::Path;
    use std::sync::mpsc::{channel, Receiver, TryRecvError};
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{
        take_pwstr, BrowserProcessExitedEventHandler, CapturePreviewCompletedHandler, CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler,
        CreateCoreWebView2EnvironmentCompletedHandler, ExecuteScriptCompletedHandler, NavigationCompletedEventHandler,
        WebResourceRequestedEventHandler,
    };
    use windows::core::{w, Interface, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, ERROR_BUSY, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, IStream, COINIT_APARTMENTTHREADED, STREAM_SEEK_END, STREAM_SEEK_SET};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{
        OpenProcess, SetPriorityClass, TerminateProcess, BELOW_NORMAL_PRIORITY_CLASS, PROCESS_SET_INFORMATION, PROCESS_TERMINATE,
    };
    use windows::Win32::UI::Shell::SHCreateMemStream;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW, RegisterClassW, TranslateMessage, MSG, PM_REMOVE,
        WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
    };

    type Done<T> = std::result::Result<T, String>;

    fn say(what: &str) -> impl Fn(windows::core::Error) -> String + '_ {
        move |why| format!("The preview could not be drawn ({what}: {})", why.message())
    }

    struct Failed {
        why: String,
        is_busy: bool,
    }
    impl From<windows::core::Error> for Failed {
        fn from(why: windows::core::Error) -> Self {
            Self { is_busy: why.code() == ERROR_BUSY.to_hresult(), why: say("browser")(why) }
        }
    }
    impl From<String> for Failed {
        fn from(why: String) -> Self {
            Self { why, is_busy: false }
        }
    }

    unsafe extern "system" fn window_proc(window: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        // SAFETY: called by Windows with the arguments of a message for this window.
        unsafe { DefWindowProcW(window, message, w, l) }
    }

    /// Handles the messages of this thread for a moment.
    fn pump() {
        let mut message = MSG::default();
        // SAFETY: `message` lives for the whole loop, and the windows are of this thread.
        unsafe {
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        std::thread::sleep(Duration::from_millis(2));
    }

    fn wait<T>(what: &str, answer: &Receiver<T>, until: Instant) -> Done<T> {
        loop {
            match answer.try_recv() {
                Ok(answer) => return Ok(answer),
                Err(TryRecvError::Disconnected) => return Err(format!("The preview could not be drawn ({what} gave no answer).")),
                Err(TryRecvError::Empty) if Instant::now() >= until => return Err(format!("The preview took too long ({what}).")),
                Err(TryRecvError::Empty) => pump(),
            }
        }
    }

    /// COM of this thread, until it ends.
    struct Com;
    impl Drop for Com {
        fn drop(&mut self) {
            // SAFETY: only made after `CoInitializeEx` of this thread went well.
            unsafe { CoUninitialize() }
        }
    }

    struct Window(HWND);
    impl Drop for Window {
        fn drop(&mut self) {
            // SAFETY: the window was made by this thread and nobody else destroys it.
            let _ = unsafe { DestroyWindow(self.0) };
        }
    }

    /// The browser, and what is sure to end it.
    struct Browser {
        controller: ICoreWebView2Controller,
        pid: u32,
        /// Every process of it has ended and let go of its folder.
        gone: Receiver<()>,
    }
    impl Drop for Browser {
        fn drop(&mut self) {
            // SAFETY: the process is opened by its number while the controller still holds it, and the
            // handle is closed at the end.
            unsafe {
                let process = OpenProcess(PROCESS_TERMINATE, false, self.pid);
                let _ = self.controller.Close();
                if wait("close", &self.gone, Instant::now() + CLOSE_LIMIT).is_err() {
                    log::warn!("[Preview] The browser did not close, and is ended.");
                    if let Ok(process) = &process {
                        let _ = TerminateProcess(*process, 1);
                    }
                }
                if let Ok(process) = process {
                    let _ = CloseHandle(process);
                }
            }
        }
    }

    pub fn draw(folder: &Path, data: &Value, until: Instant) -> Done<Vec<u8>> {
        // SAFETY: every COM object is made and used on this thread only, and falls before `_com`.
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(say("COM"))?;
            let _com = Com;
            let window = Window(hidden_window().map_err(say("window"))?);
            let (environment, browser) = loop {
                match environment(folder, until).and_then(|environment| open(&environment, window.0, until).map(|browser| (environment, browser))) {
                    // The browser of the picture before this one has ended, and Windows still
                    // lets go of its folder.
                    Err(Failed { is_busy: true, .. }) if Instant::now() < until => std::thread::sleep(Duration::from_millis(50)),
                    other => break other.map_err(|failed| failed.why)?,
                }
            };
            let page = browser.controller.CoreWebView2().map_err(say("page"))?;
            only_from_here(&environment, &page).map_err(say("page"))?;

            let (tell, loaded) = channel();
            let mut token = 0;
            let on_end = NavigationCompletedEventHandler::create(Box::new(move |_, _| {
                let _ = tell.send(());
                Ok(())
            }));
            page.add_NavigationCompleted(&on_end, &mut token).map_err(say("page"))?;
            page.Navigate(&HSTRING::from(format!("{ORIGIN}overlay.html"))).map_err(say("page"))?;
            wait("page", &loaded, until)?;
            run(&page, &script(data), until)?;
            // With its letters, its entrance put to the end, and two frames later: what the operator
            // will see for as long as it is up.
            const AT_REST: &str = "(() => {
                const s = document.getElementById('stage');
                if (!s.firstChild || document.fonts.status !== 'loaded') return false;
                if (!window.rest) { window.rest = 1; gsap.getTweensOf(s).forEach((t) => t.progress(1)); requestAnimationFrame(() => requestAnimationFrame(() => { window.rest = 2 })); }
                return window.rest === 2;
            })()";
            while run(&page, AT_REST, until)? != "true" {
                std::thread::sleep(Duration::from_millis(30));
            }
            picture(&page, until)
        }
    }

    unsafe fn hidden_window() -> windows::core::Result<HWND> {
        // SAFETY: the class name and the procedure live as long as the program.
        unsafe {
            let instance = GetModuleHandleW(None)?.into();
            let class = w!("aether_preview");
            // The second time it is there already.
            RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(window_proc), hInstance: instance, lpszClassName: class, ..Default::default() });
            CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, class, w!(""), WS_POPUP, 0, 0, WIDTH, HEIGHT, None, None, Some(instance), None)
        }
    }

    unsafe fn environment(folder: &Path, until: Instant) -> std::result::Result<ICoreWebView2Environment, Failed> {
        let options = CoreWebView2EnvironmentOptions::default();
        // SAFETY: called before the options are shared.
        unsafe {
            // Nothing leaves this PC, whatever a page tries. And the graphics card is for CasparCG.
            options.set_additional_browser_arguments("--host-resolver-rules=\"MAP * ~NOTFOUND\" --disable-gpu --disable-background-networking --mute-audio --no-first-run".into());
        }
        let options: ICoreWebView2EnvironmentOptions = options.into();
        let (tell, made) = channel();
        let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, environment| {
            let _ = tell.send(result.and_then(|()| environment.ok_or_else(windows::core::Error::empty)));
            Ok(())
        }));
        // SAFETY: the strings live until the call returns, which copies them.
        unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(folder.as_os_str()), &options, &handler) }?;
        Ok(wait("browser", &made, until)??)
    }

    unsafe fn open(environment: &ICoreWebView2Environment, window: HWND, until: Instant) -> std::result::Result<Browser, Failed> {
        let (tell, made) = channel();
        let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, controller| {
            let _ = tell.send(result.and_then(|()| controller.ok_or_else(windows::core::Error::empty)));
            Ok(())
        }));
        // SAFETY: the window lives longer than the browser in it.
        unsafe {
            environment.CreateCoreWebView2Controller(window, &handler)?;
            let controller = wait("browser", &made, until)??;
            let mut pid = 0;
            controller.CoreWebView2().and_then(|page| page.BrowserProcessId(&mut pid))?;
            // From here on it is closed whatever happens.
            let (tell, gone) = channel();
            let browser = Browser { controller, pid, gone };
            let on_exit = BrowserProcessExitedEventHandler::create(Box::new(move |_, _| {
                let _ = tell.send(());
                Ok(())
            }));
            environment.cast::<ICoreWebView2Environment5>()?.add_BrowserProcessExited(&on_exit, &mut 0)?;
            let set_up = || {
                let controller = &browser.controller;
                controller.SetBounds(RECT { left: 0, top: 0, right: WIDTH, bottom: HEIGHT })?;
                controller.cast::<ICoreWebView2Controller2>()?.SetDefaultBackgroundColor(COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 })?;
                let scale = controller.cast::<ICoreWebView2Controller3>()?;
                scale.SetShouldDetectMonitorScaleChanges(false)?;
                scale.SetRasterizationScale(1.0)?;
                // Without this it draws nothing. The window around it is never shown.
                controller.SetIsVisible(true)
            };
            set_up()?;
            if let Err(why) = stand_back(environment) {
                log::warn!("[Preview] It runs with the priority of other programs: {why}");
            }
            Ok(browser)
        }
    }

    /// What plays goes first on a busy PC. The last failure, after all of them were tried.
    unsafe fn stand_back(environment: &ICoreWebView2Environment) -> windows::core::Result<()> {
        // SAFETY: the list is ours, and each process is opened and closed here.
        unsafe {
            let all = environment.cast::<ICoreWebView2Environment8>()?.GetProcessInfos()?;
            let mut count = 0;
            all.Count(&mut count)?;
            let lower = |index| {
                let mut pid = 0;
                all.GetValueAtIndex(index)?.ProcessId(&mut pid)?;
                let process = OpenProcess(PROCESS_SET_INFORMATION, false, u32::try_from(pid).unwrap_or_default())?;
                let is_set = SetPriorityClass(process, BELOW_NORMAL_PRIORITY_CLASS);
                let _ = CloseHandle(process);
                is_set
            };
            let mut last = Ok(());
            for index in 0..count {
                if let Err(why) = lower(index) {
                    last = Err(why);
                }
            }
            last
        }
    }

    unsafe fn only_from_here(environment: &ICoreWebView2Environment, page: &ICoreWebView2) -> windows::core::Result<()> {
        let answers = environment.clone();
        let on_request = WebResourceRequestedEventHandler::create(Box::new(move |_, request| {
            let Some(request) = request else { return Ok(()) };
            // SAFETY: the pointers come from the event and are used before it returns.
            unsafe {
                let mut url = PWSTR::null();
                request.Request()?.Uri(&mut url)?;
                let found = file(&take_pwstr(url));
                let body: Option<IStream> = found.and_then(|(bytes, _)| SHCreateMemStream(Some(bytes)));
                let (code, reason) = if body.is_some() { (200, w!("OK")) } else { (403, w!("Forbidden")) };
                let kind = HSTRING::from(format!("Content-Type: {}", found.map_or("text/plain", |(_, kind)| kind)));
                request.SetResponse(&answers.CreateWebResourceResponse(body.as_ref(), code, reason, &kind)?)
            }
        }));
        let mut token = 0;
        // SAFETY: the handler keeps what it uses.
        unsafe {
            page.AddWebResourceRequestedFilter(w!("*"), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)?;
            page.add_WebResourceRequested(&on_request, &mut token)
        }
    }

    /// The answer as JSON.
    unsafe fn run(page: &ICoreWebView2, script: &str, until: Instant) -> Done<String> {
        let (tell, done) = channel();
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |result, answer| {
            let _ = tell.send(result.map(|()| answer));
            Ok(())
        }));
        // SAFETY: the text lives until the call returns, which copies it.
        unsafe { page.ExecuteScript(&HSTRING::from(script), &handler) }.map_err(say("page"))?;
        wait("page", &done, until)?.map_err(say("page"))
    }

    unsafe fn picture(page: &ICoreWebView2, until: Instant) -> Done<Vec<u8>> {
        // SAFETY: `bytes` has room for the whole stream, which nobody else writes to any more.
        unsafe {
            let stream = SHCreateMemStream(None).ok_or("The preview could not be drawn (no memory).")?;
            let (tell, done) = channel();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                let _ = tell.send(result);
                Ok(())
            }));
            page.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler).map_err(say("picture"))?;
            wait("picture", &done, until)?.map_err(say("picture"))?;
            let mut size = 0;
            stream.Seek(0, STREAM_SEEK_END, Some(&mut size)).map_err(say("picture"))?;
            stream.Seek(0, STREAM_SEEK_SET, None).map_err(say("picture"))?;
            let mut bytes = vec![0; usize::try_from(size).unwrap_or_default()];
            let mut read = 0;
            stream.Read(bytes.as_mut_ptr().cast(), u32::try_from(bytes.len()).unwrap_or(u32::MAX), Some(&mut read)).ok().map_err(say("picture"))?;
            bytes.truncate(read as usize);
            Ok(bytes)
        }
    }
}

#[cfg(not(windows))]
mod browser {
    use super::*;
    pub fn draw(_: &std::path::Path, _: &Value, _: Instant) -> Result<Vec<u8>, String> {
        Err("There is no preview on this system.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_page_gets_its_own_files_and_nothing_else() {
        let page = file("https://preview.invalid/overlay.html").unwrap().0;
        let page = std::str::from_utf8(page).unwrap();
        for asked in page.split("url('").skip(1).filter_map(|rest| rest.split('\'').next()).chain(["vendor/gsap.min.js"]) {
            assert!(file(&format!("{ORIGIN}{asked}")).is_some(), "{asked}");
        }
        for other in ["https://example.com/", "file:///C:/Windows/win.ini", "https://preview.invalid/fonts/../x", "https://preview.invalid/", "http://127.0.0.1:4383/mcp"] {
            assert!(file(other).is_none(), "{other}");
        }
    }

    #[test]
    fn a_text_cannot_leave_its_quotes() {
        let text = script(&json!({ "title": "\"');alert(1)//</script>\u{2028}" }));
        let inside = text.strip_prefix("window.update(").unwrap().strip_suffix(')').unwrap();
        let back: Value = serde_json::from_str(&serde_json::from_str::<String>(inside).unwrap()).unwrap();
        assert_eq!(back["title"], "\"');alert(1)//</script>\u{2028}");
    }

    /// Draws for real: needs WebView2, which the runner of GitHub and every PC with Aether has.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_title_is_drawn_and_the_rest_is_transparent() {
        let data = json!({ "kind": "lower_third", "title": "Δοκιμή", "subtitle": "κάτω", "color": "#ff0000", "version": 1, "look": {} });
        // The first browser of a busy runner can need longer than `LIMIT`: the caller tries again, so does this.
        let mut tries = 0;
        let (folder, one, two) = loop {
            tries += 1;
            let folder = std::env::temp_dir().join(format!("aether-preview-{}-{tries}", std::process::id()));
            let (one, two) = tokio::join!(draw(folder.clone(), data.clone()), draw(folder.clone(), data.clone()));
            let is_late = [&one, &two].iter().any(|png| png.as_ref().is_err_and(|why| why.contains("too long")));
            if !is_late || tries == 4 {
                break (folder, one, two);
            }
            let _ = std::fs::remove_dir_all(&folder);
        };
        for png in [one.unwrap(), two.unwrap()] {
            let picture = image::load_from_memory(&png).unwrap().to_rgba8();
            assert_eq!(picture.dimensions(), (1920, 1080));
            assert_eq!(picture.get_pixel(960, 100).0[3], 0);
            let count = |is: fn(&[u8; 4]) -> bool| picture.pixels().filter(|p| is(&p.0)).count();
            let (red, white) = (count(|p| p[3] == 255 && p[0] > 140 && p[1] < 60), count(|p| p[3] == 255 && p[1] > 240));
            assert!(red > 50_000 && white > 5_000, "{red} of the ground, {white} of the letters");
        }
        // Every process of the browser has let go of it.
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
