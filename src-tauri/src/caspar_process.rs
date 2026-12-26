//! caspar_process.rs — Dynamic CasparCG Lifecycle & Multi-Instance Process Supervision
//!
//! Provides:
//! 1. Dynamic executable and working directory (CWD) resolution.
//! 2. Channel-scoped Named Mutex Guard (`InstanceLock`) preventing multi-instance split-brain.
//! 3. Broadcast-grade 7-state Lifecycle Finite State Machine (FSM).
//! 4. Non-blocking async stdout/stderr streaming into the diagnostic logger.
//! 5. Windows Job Object supervision (configurable kill-on-close vs 24/7 broadcast persistence).

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::Mutex;

use crate::runtime_settings::{RuntimeSettings, RuntimeSettingsState};

pub const DEFAULT_AMCP_PORT: u16 = 5250;

/// How long a graceful stop waits for the engine to exit after `EXIT`
/// before it terminates the process.
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// A console command line as the engine's stdin expects it. On Windows the
/// engine puts stdin in `_O_U16TEXT` mode, so a pipe must carry UTF-16LE.
fn console_command_bytes(command: &str) -> Vec<u8> {
    format!("{}\n", command)
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub enum InstanceRole {
    Primary,
    Monitor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CasparProcessState {
    Unconfigured,
    Stopped,
    Starting,
    Operational,
    ExternalRunning,
    Disconnected,
    Crashed,
}

impl CasparProcessState {
    pub fn as_str(&self) -> &'static str {
        match self {
            CasparProcessState::Unconfigured => "unconfigured",
            CasparProcessState::Stopped => "stopped",
            CasparProcessState::Starting => "starting",
            CasparProcessState::Operational => "operational",
            CasparProcessState::ExternalRunning => "external_running",
            CasparProcessState::Disconnected => "disconnected",
            CasparProcessState::Crashed => "crashed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasparProcessStatus {
    pub state: String,
    pub role: String,
    pub pid: Option<u32>,
    pub executable_path: String,
    pub resolved_executable_path: Option<String>,
    pub working_dir: Option<String>,
    pub config_filename: String,
    pub exit_code: Option<i32>,
    pub last_error: Option<String>,
    pub amcp_port: u16,
    pub is_port_open: bool,
    pub keep_alive_on_exit: bool,
    pub auto_relaunch_on_crash: bool,
    pub circuit_breaker_tripped: bool,
    pub can_control: bool,
    /// Engines relaunched by the supervisor after an unexpected exit, this
    /// session. Lets the operator see a flapping engine at a glance.
    #[serde(default)]
    pub auto_relaunch_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CasparValidationInfo {
    pub is_valid: bool,
    pub resolved_path: String,
    pub parent_dir: String,
    pub config_exists: bool,
    pub config_path: Option<String>,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Named Mutex Guard (Channel/Port-Scoped)
// ---------------------------------------------------------------------------

pub struct InstanceLock {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
    is_primary: bool,
    identifier: String,
}

#[cfg(windows)]
unsafe impl Send for InstanceLock {}
#[cfg(windows)]
unsafe impl Sync for InstanceLock {}

impl InstanceLock {
    #[cfg(windows)]
    pub fn acquire(port: u16) -> Self {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;

        let name = format!("Local\\PlayOutVue_Instance_Port_{}\0", port);
        let wide: Vec<u16> = OsStr::new(&name).encode_wide().collect();

        unsafe {
            // bInitialOwner = 1 (TRUE): Request immediate ownership of the mutex
            let handle = CreateMutexW(std::ptr::null_mut(), 1, wide.as_ptr());
            if handle.is_null() {
                log::warn!("[InstanceLock] Failed to create mutex: {}", name);
                return Self {
                    handle: std::ptr::null_mut(),
                    is_primary: false,
                    identifier: format!("port_{}", port),
                };
            }

            let last_error = GetLastError();
            let is_primary = last_error != ERROR_ALREADY_EXISTS;

            if !is_primary {
                log::warn!(
                    "[InstanceLock] Mutex '{}' already held by another instance. Running in MONITOR mode.",
                    name
                );
            } else {
                log::warn!(
                    "[InstanceLock] Primary lock acquired for '{}'. Full supervision enabled.",
                    name
                );
            }

            Self {
                handle,
                is_primary,
                identifier: format!("port_{}", port),
            }
        }
    }

    #[cfg(not(windows))]
    pub fn acquire(port: u16) -> Self {
        Self {
            is_primary: true,
            identifier: format!("port_{}", port),
        }
    }

    pub fn is_primary(&self) -> bool {
        self.is_primary
    }

    #[allow(dead_code)]
    pub fn role(&self) -> InstanceRole {
        if self.is_primary {
            InstanceRole::Primary
        } else {
            InstanceRole::Monitor
        }
    }

    #[allow(dead_code)]
    pub fn identifier(&self) -> &str {
        &self.identifier
    }
}

#[cfg(windows)]
impl Drop for InstanceLock {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Windows Job Object Supervisor
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub struct JobObjectGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for JobObjectGuard {}
#[cfg(windows)]
unsafe impl Sync for JobObjectGuard {}

#[cfg(windows)]
impl JobObjectGuard {
    pub fn new() -> Option<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, SetInformationJobObject, JobObjectExtendedLimitInformation,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if handle.is_null() || handle == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
                log::warn!("[JobObjectGuard] CreateJobObjectW failed");
                return None;
            }

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );

            if ok == 0 {
                log::warn!("[JobObjectGuard] SetInformationJobObject failed");
                windows_sys::Win32::Foundation::CloseHandle(handle);
                return None;
            }

            Some(Self { handle })
        }
    }

    pub fn assign_pid(&self, pid: u32) -> bool {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

        unsafe {
            let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc_handle.is_null() || proc_handle == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
                log::warn!("[JobObjectGuard] OpenProcess failed for PID {}", pid);
                return false;
            }

            let ok = AssignProcessToJobObject(self.handle, proc_handle) != 0;
            windows_sys::Win32::Foundation::CloseHandle(proc_handle);
            if !ok {
                log::warn!("[JobObjectGuard] AssignProcessToJobObject failed for PID {}", pid);
            }
            ok
        }
    }
}

#[cfg(windows)]
impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() && self.handle != windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(not(windows))]
pub struct JobObjectGuard;
#[cfg(not(windows))]
impl JobObjectGuard {
    pub fn new() -> Option<Self> {
        None
    }
    pub fn assign_pid(&self, _pid: u32) -> bool {
        true
    }
}

// ---------------------------------------------------------------------------
// Process Scanning & External Process Control
// ---------------------------------------------------------------------------

/// One `casparcg.exe` in the process table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CasparProcEntry {
    pub pid: u32,
    pub parent_pid: u32,
}

#[cfg(windows)]
pub fn enumerate_caspar_processes() -> Vec<CasparProcEntry> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};

    let mut found = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return found;
        }

        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let name = String::from_utf16_lossy(&entry.szExeFile);
                let clean_name = name.trim_matches('\0').to_lowercase();
                if clean_name == "casparcg.exe" {
                    found.push(CasparProcEntry {
                        pid: entry.th32ProcessID,
                        parent_pid: entry.th32ParentProcessID,
                    });
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }

        CloseHandle(snapshot);
    }
    still_running(found, |pid| get_process_exit_code(pid).is_some())
}

/// Windows can list a process for hours after it ended, when one of its threads is stuck in
/// a driver. A CEF helper that ended so was taken for the engine at every Restart and after
/// every crash, and none was started. One that cannot be asked counts as running.
fn still_running(procs: Vec<CasparProcEntry>, has_ended: impl Fn(u32) -> bool) -> Vec<CasparProcEntry> {
    procs.into_iter().filter(|p| !has_ended(p.pid)).collect()
}

#[cfg(not(windows))]
pub fn enumerate_caspar_processes() -> Vec<CasparProcEntry> {
    Vec::new()
}

/// The engine among the `casparcg.exe` processes. CasparCG's HTML producer
/// runs CEF, whose renderer/GPU helpers are the same `casparcg.exe` image
/// parented by the engine. Picking "the first casparcg.exe" used to return a
/// helper, so the supervisor watched the wrong PID, and after a crash an
/// orphaned helper was adopted as a "booting" engine that then "exited" --
/// the Starting -> Crashed flash with no relaunch.
pub fn select_engine_pid(procs: &[CasparProcEntry]) -> Option<u32> {
    procs
        .iter()
        .find(|p| !procs.iter().any(|q| q.pid == p.parent_pid))
        .map(|p| p.pid)
}

/// `casparcg.exe` helpers whose parent is `parent_pid`.
pub fn caspar_children_of(procs: &[CasparProcEntry], parent_pid: u32) -> Vec<u32> {
    procs
        .iter()
        .filter(|p| p.parent_pid == parent_pid && p.pid != parent_pid)
        .map(|p| p.pid)
        .collect()
}

/// The processes that can be *our* engine. One started from another folder (a
/// second channel, a test engine) is not: taking it for ours left this
/// channel without an engine after Restart, and the next Stop ended the other.
fn from_our_install(
    procs: Vec<CasparProcEntry>,
    configured: Option<&Path>,
    image_of: impl Fn(u32) -> Option<PathBuf>,
) -> Vec<CasparProcEntry> {
    let Some(configured) = configured else { return procs };
    procs
        .into_iter()
        // A path that cannot be read says nothing: keep it, as before.
        .filter(|p| image_of(p.pid).map(|image| same_executable(&image, configured)).unwrap_or(true))
        .collect()
}

/// The engine serving `port`: the `casparcg.exe` that owns the AMCP listener,
/// else (still booting) the root `casparcg.exe` of our install.
pub fn find_engine_pid(port: u16, executable: &str) -> Option<u32> {
    find_pid_listening_on_port(port).filter(is_casparcg_pid).or_else(|| {
        let configured = resolve_caspar_executable(executable);
        select_engine_pid(&from_our_install(
            enumerate_caspar_processes(),
            configured.as_deref(),
            process_image_path,
        ))
    })
}

/// Terminate the CEF helpers a dead engine left behind. They hold GPU and
/// DeckLink resources, and while they linger the next start would take one
/// of them for a booting engine.
pub fn terminate_orphaned_helpers(dead_engine_pid: u32) -> usize {
    let orphans = caspar_children_of(&enumerate_caspar_processes(), dead_engine_pid);
    for pid in &orphans {
        terminate_process_by_pid(*pid);
    }
    if !orphans.is_empty() {
        crate::diagnostics::push_caspar_process_log(
            "WARN",
            &format!(
                "Terminated {} orphaned CasparCG helper process(es) of dead engine PID {}",
                orphans.len(),
                dead_engine_pid
            ),
        );
    }
    orphans.len()
}

/// Full image path of a live process.
#[cfg(windows)]
pub fn process_image_path(pid: u32) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32_768];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buffer.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 || size == 0 {
            return None;
        }
        Some(PathBuf::from(OsString::from_wide(&buffer[..size as usize])))
    }
}

#[cfg(not(windows))]
pub fn process_image_path(_pid: u32) -> Option<PathBuf> {
    None
}

/// Whether two executable paths name the same file (case-insensitive on the
/// canonical form, so `/` vs `\` and `C:` vs `c:` do not matter).
pub fn same_executable(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        std::fs::canonicalize(p)
            .unwrap_or_else(|_| p.to_path_buf())
            .to_string_lossy()
            .replace('/', "\\")
            .trim_start_matches(r"\\?\")
            .to_lowercase()
    };
    norm(a) == norm(b)
}

/// An adopted engine is *ours to supervise* when it runs the executable
/// PlayOut is configured to launch. That is the normal 24/7 case: the engine
/// PlayOut started in an earlier session and left running on exit. An engine
/// started from some other install stays external and is never relaunched.
pub fn is_configured_engine(image: &Path, settings: &RuntimeSettings) -> bool {
    resolve_caspar_executable(&settings.casparcg_executable_path)
        .map(|configured| same_executable(image, &configured))
        .unwrap_or(false)
}

/// Image name (lower-case, e.g. `casparcg.exe`) of a live process, if any.
#[cfg(windows)]
pub fn process_image_name(pid: u32) -> Option<String> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = None;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID == pid {
                    let name = String::from_utf16_lossy(&entry.szExeFile);
                    found = Some(name.trim_matches('\0').to_lowercase());
                    break;
                }
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
        found
    }
}

#[cfg(not(windows))]
pub fn process_image_name(_pid: u32) -> Option<String> {
    None
}

pub fn is_casparcg_pid(pid: &u32) -> bool {
    process_image_name(*pid)
        .map(|name| name == "casparcg.exe")
        .unwrap_or(false)
}

/// PID of the process that owns the IPv4 TCP listener on `port`, via
/// `GetExtendedTcpTable`. Audit T1-2: this lets `stop()` terminate exactly the
/// CasparCG instance bound to *our* AMCP port instead of the first
/// `casparcg.exe` in the process table (or every one of them).
#[cfg(windows)]
pub fn find_pid_listening_on_port(port: u16) -> Option<u32> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    unsafe {
        let mut size: u32 = 0;
        let _ = GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        );
        if size == 0 {
            return None;
        }
        // Over-allocate slightly: the table can grow between the two calls.
        let mut buffer = vec![0u8; size as usize + 4096];
        let mut size = buffer.len() as u32;
        let result = GetExtendedTcpTable(
            buffer.as_mut_ptr() as *mut _,
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        );
        if result != 0 || (size as usize) < std::mem::size_of::<u32>() {
            return None;
        }
        let table = buffer.as_ptr() as *const MIB_TCPTABLE_OWNER_PID;
        let count = (*table).dwNumEntries as usize;
        let rows_ptr = std::ptr::addr_of!((*table).table) as *const MIB_TCPROW_OWNER_PID;
        let max_rows = (size as usize).saturating_sub(std::mem::size_of::<u32>())
            / std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        let rows = std::slice::from_raw_parts(rows_ptr, count.min(max_rows));
        rows.iter()
            .find(|row| u16::from_be(row.dwLocalPort as u16) == port)
            .map(|row| row.dwOwningPid)
    }
}

#[cfg(not(windows))]
pub fn find_pid_listening_on_port(_port: u16) -> Option<u32> {
    None
}

#[cfg(windows)]
pub fn terminate_process_by_pid(pid: u32) -> bool {
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    use windows_sys::Win32::Foundation::CloseHandle;

    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !handle.is_null() {
            let ok = TerminateProcess(handle, 1);
            CloseHandle(handle);
            if ok != 0 {
                return true;
            }
        }
        let output = std::process::Command::new(crate::proc_util::windows_system_tool("taskkill.exe"))
            .args(["/F", "/PID", &pid.to_string()])
            .output();
        output.map(|o| o.status.success()).unwrap_or(false)
    }
}

#[cfg(not(windows))]
pub fn terminate_process_by_pid(_pid: u32) -> bool {
    true
}

#[cfg(windows)]
pub fn is_process_alive_by_pid(pid: u32) -> bool {
    use windows_sys::Win32::System::Threading::{OpenProcess, GetExitCodeProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::Foundation::CloseHandle;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        if ok == 0 {
            return false;
        }
        // STILL_ACTIVE = 259
        exit_code == 259
    }
}

#[cfg(not(windows))]
pub fn is_process_alive_by_pid(_pid: u32) -> bool {
    true
}

#[cfg(windows)]
pub fn get_process_exit_code(pid: u32) -> Option<i32> {
    use windows_sys::Win32::System::Threading::{OpenProcess, GetExitCodeProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::Foundation::CloseHandle;

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        if ok != 0 && exit_code != 259 {
            Some(exit_code as i32)
        } else {
            None
        }
    }
}

#[cfg(not(windows))]
pub fn get_process_exit_code(_pid: u32) -> Option<i32> {
    None
}

/// A killed process has its exit code at once, but keeps its port and its files until its last
/// thread has gone, which can take seconds.
#[cfg(windows)]
fn has_gone(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return true;
        }
        let waited = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        waited != WAIT_TIMEOUT
    }
}

#[cfg(not(windows))]
fn has_gone(_pid: u32) -> bool {
    true
}

/// Gone, or its id belongs to another program since. An engine that still runs has not left: it can
/// have closed its port on a `KILL` and be on its way out.
fn has_left(pid: u32, is_engine: impl Fn(u32) -> bool) -> bool {
    has_gone(pid) || (is_process_alive_by_pid(pid) && !is_engine(pid))
}

/// An engine that starts while the last one still holds the CEF cache runs without any graphics.
async fn wait_until_gone(pid: u32, limit: Duration, has_gone: impl Fn(u32) -> bool) -> bool {
    let since = Instant::now();
    while !has_gone(pid) {
        if since.elapsed() >= limit {
            crate::diagnostics::push_caspar_process_log(
                "WARN",
                &format!("CasparCG (PID {pid}) ended, but Windows still holds it after {limit:?}. The next one may start without graphics."),
            );
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

// ---------------------------------------------------------------------------
// Path & CWD Resolution
// ---------------------------------------------------------------------------

pub fn resolve_caspar_executable(configured: &str) -> Option<PathBuf> {
    let trimmed = configured.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if p.is_file() {
            return Some(p);
        }
    }

    // Dynamic search candidates
    let mut candidates: Vec<PathBuf> = Vec::new();

    // 1. App executable parent
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("Requirements").join("casparcg").join("casparcg.exe"));
            candidates.push(parent.join("casparcg").join("casparcg.exe"));
            candidates.push(parent.join("casparcg.exe"));
        }
    }

    // 2. Working directory
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("Requirements").join("casparcg").join("casparcg.exe"));
        candidates.push(cwd.join("casparcg").join("casparcg.exe"));
        candidates.push(cwd.join("casparcg.exe"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("casparcg").join("casparcg.exe"));
        }
    }

    // Audit T2-5: the Desktop and Downloads folders were searched here too.
    // Anything a browser saves lands in Downloads, so a file named
    // `casparcg.exe` dropped there would have been launched as the on-air
    // engine on the next start. Only installation-style locations remain;
    // anything else must be configured explicitly in Settings.

    // 3. Program Files
    for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(dir) = std::env::var_os(var) {
            let dir = PathBuf::from(dir);
            candidates.push(dir.join("CasparCG").join("casparcg.exe"));
            candidates.push(dir.join("CasparCG Server").join("casparcg.exe"));
        }
    }

    // 4. Common broadcast drives
    candidates.push(PathBuf::from("C:/CasparCG/casparcg.exe"));
    candidates.push(PathBuf::from("C:/CasparLauncher/casparcg.exe"));
    candidates.push(PathBuf::from("D:/CasparCG/casparcg.exe"));

    let resolved = candidates.into_iter().find(|p| p.is_file());
    if let Some(ref p) = resolved {
        if trimmed.is_empty() {
            crate::diagnostics::push_caspar_process_log(
                "WARN",
                &format!(
                    "CasparCG executable path is not configured; auto-discovered '{}'. Set it explicitly in Settings.",
                    p.display()
                ),
            );
        }
    }
    resolved
}

pub fn resolve_caspar_cwd(exe_path: &Path) -> PathBuf {
    exe_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

/// PERF R-1: the Toolhelp snapshot walk is a blocking Win32 call; keep it
/// off the async runtime worker so a slow process table cannot stall AMCP or
/// OSC handling that shares the executor.
pub async fn find_engine_pid_async(port: u16, settings: &RuntimeSettings) -> Option<u32> {
    let executable = settings.casparcg_executable_path.clone();
    match tauri::async_runtime::spawn_blocking(move || find_engine_pid(port, &executable)).await {
        Ok(pid) => pid,
        Err(_) => find_engine_pid(port, &settings.casparcg_executable_path),
    }
}

/// Any `casparcg.exe`, also from another folder: it may be about to open our port.
async fn any_engine_process() -> bool {
    tauri::async_runtime::spawn_blocking(|| !enumerate_caspar_processes().is_empty())
        .await
        .unwrap_or(false)
}

/// Crash-loop protection: more than this many unexpected exits inside
/// `CRASH_WINDOW` trips the breaker and pauses auto-relaunch.
const MAX_CRASHES_BEFORE_TRIP: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(60);
/// Settle delay before relaunch attempt N (1-based). The first relaunch is
/// fast because every second is dead air; later ones back off so a fault that
/// kills the engine on boot (a bad config, a missing DeckLink) is not hammered.
const RELAUNCH_BACKOFF_MS: [u64; MAX_CRASHES_BEFORE_TRIP] = [500, 2_000, 5_000];
/// A `casparcg.exe` without an open AMCP port is either an engine still
/// booting or a CEF helper outliving its engine. Wait this long for one or
/// the other before deciding whether to adopt it or spawn a new engine.
const ADOPT_BOOT_GRACE: Duration = Duration::from_secs(8);
/// After an adopted engine exits, give an external launcher (CasparCG
/// Launcher, a service wrapper) this long to bring it back before PlayOut
/// relaunches it itself, so the two never race to start a second engine.
const EXTERNAL_RELAUNCH_GRACE: Duration = Duration::from_millis(1_500);
/// How long the next engine waits for one that ended to let go of its port and its files.
const LEAVE_LIMIT: Duration = Duration::from_secs(10);
/// `kill()` returns when the last thread of the engine has gone, and a thread inside a driver may never go.
/// The next Stop and Start wait behind this one.
const KILL_TIMEOUT: Duration = Duration::from_secs(3);

pub fn relaunch_backoff(attempt: usize) -> Duration {
    let index = attempt.clamp(1, RELAUNCH_BACKOFF_MS.len()) - 1;
    Duration::from_millis(RELAUNCH_BACKOFF_MS[index])
}

pub async fn is_port_listening(port: u16) -> bool {
    tokio::time::timeout(
        Duration::from_millis(500),
        tokio::net::TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Supervisor State & Process Control
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Supervisor State & Process Control
// ---------------------------------------------------------------------------

/// What the supervisor needs from the app. The tests have one without a window.
pub trait Host: Clone + Send + Sync + 'static {
    /// The settings as they are now.
    fn settings(&self) -> Option<RuntimeSettings>;
    fn engine_changed(&self, status: CasparProcessStatus);
}

impl<R: Runtime> Host for AppHandle<R> {
    fn settings(&self) -> Option<RuntimeSettings> {
        self.try_state::<RuntimeSettingsState>().map(|state| state.snapshot())
    }
    fn engine_changed(&self, status: CasparProcessStatus) {
        let _ = self.emit("caspar://process-state-changed", status);
    }
}

struct SupervisorInner {
    state: CasparProcessState,
    child: Option<tokio::process::Child>,
    /// The engine's stdin, kept open while it runs. At end-of-file the stock
    /// engine's console thread retries without pause and uses a whole core.
    /// `stop()` writes `EXIT` here, then closes it.
    stdin: Option<tokio::process::ChildStdin>,
    pid: Option<u32>,
    /// The last engine that Aether watched without being its parent, until Windows lets go of it.
    leaving: Option<u32>,
    /// When the last Stop was done. Its engine can still answer on the port for a while.
    stopped_at: Option<Instant>,
    /// Counts the Stops. A Restart or a relaunch that finds another number than its own gives way.
    stops: u64,
    exit_code: Option<i32>,
    last_error: Option<String>,
    expected_stop: bool,
    circuit_breaker_tripped: bool,
    auto_relaunch_count: u32,
    #[allow(dead_code)]
    job_guard: Option<JobObjectGuard>,
    adopted_watchdog: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl SupervisorInner {
    /// A Stop came after the one that `stops` counted, also if a Start came after it.
    fn was_stopped_since(&self, stops: u64) -> bool {
        self.expected_stop || self.stops != stops
    }
}

#[derive(Clone)]
pub struct CasparProcessSupervisor {
    instance_lock: Arc<InstanceLock>,
    amcp_port: u16,
    inner: Arc<Mutex<SupervisorInner>>,
    /// One start at a time: a relaunch and a Restart can wait for the same engine to leave.
    starting: Arc<Mutex<()>>,
    /// One stop at a time: the second one would kill the engine that is closing in order.
    stopping: Arc<Mutex<()>>,
    crash_history: Arc<parking_lot::Mutex<VecDeque<Instant>>>,
}

impl CasparProcessSupervisor {
    pub fn new(amcp_port: u16) -> Self {
        let lock = InstanceLock::acquire(amcp_port);
        Self {
            instance_lock: Arc::new(lock),
            amcp_port,
            inner: Arc::new(Mutex::new(SupervisorInner {
                state: CasparProcessState::Stopped,
                child: None,
                stdin: None,
                pid: None,
                leaving: None,
                stopped_at: None,
                stops: 0,
                exit_code: None,
                last_error: None,
                expected_stop: false,
                circuit_breaker_tripped: false,
                auto_relaunch_count: 0,
                job_guard: None,
                adopted_watchdog: None,
            })),
            starting: Arc::default(),
            stopping: Arc::default(),
            crash_history: Arc::new(parking_lot::Mutex::new(VecDeque::new())),
        }
    }

    pub fn is_primary(&self) -> bool {
        self.instance_lock.is_primary()
    }

    #[allow(dead_code)]
    pub fn role(&self) -> InstanceRole {
        self.instance_lock.role()
    }

    /// Whether the AMCP port answers, and the engine that is there. The one that was just stopped
    /// does not count: it can hold the port for some seconds, and would show as a running engine.
    async fn probe(&self, settings: &RuntimeSettings) -> (bool, Option<u32>) {
        let port_open = is_port_listening(self.amcp_port).await;
        let pid = find_engine_pid_async(self.amcp_port, settings).await;
        let inner = self.inner.lock().await;
        let was_just_stopped = inner.expected_stop
            && inner.child.is_none()
            && inner.stopped_at.is_some_and(|at| at.elapsed() < LEAVE_LIMIT);
        if was_just_stopped && (pid.is_none() || pid == inner.leaving) {
            return (false, None);
        }
        (port_open, pid)
    }

    pub async fn get_status(&self, settings: &RuntimeSettings) -> CasparProcessStatus {
        let (port_open, detected_pid) = self.probe(settings).await;
        self.get_status_with(settings, port_open, detected_pid).await
    }

    /// Build the status from probe results the caller already has, so a
    /// command that probed the port/process table does not repeat the walk.
    pub async fn get_status_with(
        &self,
        settings: &RuntimeSettings,
        port_open: bool,
        detected_pid: Option<u32>,
    ) -> CasparProcessStatus {
        let resolved = resolve_caspar_executable(&settings.casparcg_executable_path);
        let port = self.amcp_port;

        let mut inner = self.inner.lock().await;

        // Dynamically reconcile state
        if resolved.is_none() && !port_open && detected_pid.is_none() {
            inner.state = CasparProcessState::Unconfigured;
        } else if inner.child.is_none() {
            if port_open || detected_pid.is_some() {
                if inner.pid.is_none() {
                    inner.pid = detected_pid;
                }
                if port_open {
                    inner.state = CasparProcessState::Operational;
                } else if inner.state != CasparProcessState::Crashed
                    && inner.state != CasparProcessState::Starting
                {
                    inner.state = CasparProcessState::Starting;
                }
            } else if inner.state != CasparProcessState::Crashed
                && inner.state != CasparProcessState::Starting
            {
                inner.state = CasparProcessState::Stopped;
                inner.pid = None;
            }
        }

        let working_dir = resolved.as_ref().map(|p| resolve_caspar_cwd(p).to_string_lossy().into_owned());
        let can_control = self.instance_lock.is_primary();

        CasparProcessStatus {
            state: inner.state.as_str().to_string(),
            role: if self.instance_lock.is_primary() { "primary" } else { "monitor" }.to_string(),
            pid: inner.pid,
            executable_path: settings.casparcg_executable_path.clone(),
            resolved_executable_path: resolved.map(|p| p.to_string_lossy().into_owned()),
            working_dir,
            config_filename: settings.casparcg_config_filename.clone(),
            exit_code: inner.exit_code,
            last_error: inner.last_error.clone(),
            amcp_port: port,
            is_port_open: port_open,
            keep_alive_on_exit: settings.caspar_keep_alive_on_exit,
            auto_relaunch_on_crash: settings.caspar_auto_relaunch_on_crash,
            circuit_breaker_tripped: inner.circuit_breaker_tripped,
            can_control,
            auto_relaunch_count: inner.auto_relaunch_count,
        }
    }

    pub fn start<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'static>> {
        let app = app.clone();
        let settings = settings.clone();
        let supervisor = self.clone();
        Box::pin(async move {
            supervisor.start_internal(&app, &settings, None).await.map(|_| ())
        })
    }

    /// The second half of a Restart or of a relaunch. `false`: a Stop came after `stops`, and this gave way.
    fn start_unless_stopped<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        stops: u64,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'static>> {
        let app = app.clone();
        let settings = settings.clone();
        let supervisor = self.clone();
        Box::pin(async move {
            supervisor.start_internal(&app, &settings, Some(stops)).await
        })
    }

    /// Boxed like `start()`: the adopted watchdog re-adopts an engine that
    /// came back on its own, and that recursion needs a nameable `Send` future.
    fn ensure_adopted_watchdog<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        port: u16,
        pid: Option<u32>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'static>> {
        let app = app.clone();
        let settings = settings.clone();
        let supervisor = self.clone();
        Box::pin(async move {
            supervisor.ensure_adopted_watchdog_internal(&app, &settings, port, pid).await
        })
    }

    async fn ensure_adopted_watchdog_internal<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        port: u16,
        pid: Option<u32>,
    ) {
        let mut inner = self.inner.lock().await;
        // While an engine closes there is nothing to watch: the watchdog would end at once, and its
        // place would be taken when the next engine needs one.
        if inner.child.is_some() || inner.expected_stop {
            return;
        }
        // Keep the existing watchdog when it already tracks this identity. For
        // a port-only adoption (no PID) the old condition was always false, so
        // every 500 ms status poll aborted and respawned the task.
        if inner.adopted_watchdog.is_some() && inner.pid == pid {
            return;
        }
        if let Some(w) = inner.adopted_watchdog.take() {
            w.abort();
        }

        let supervisor_clone = self.clone();
        let app_clone = app.clone();
        let settings_clone = settings.clone();
        // Captured now: once the engine is dead its image path is gone too.
        let image = pid.and_then(process_image_path);

        let handle = tauri::async_runtime::spawn(async move {
            run_adopted_process_watchdog(supervisor_clone, app_clone, settings_clone, port, pid, image).await;
        });

        inner.adopted_watchdog = Some(handle);
    }

    async fn start_internal<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        after_stop: Option<u64>,
    ) -> Result<bool, String> {
        if !self.is_primary() {
            return Err("Cannot start server: This instance is in MONITOR MODE (Read-Only).".to_string());
        }

        // Reset manual stop and circuit breaker on explicit start
        {
            let mut inner = self.inner.lock().await;
            if after_stop.is_some_and(|stops| stops != inner.stops) {
                return Ok(false);
            }
            inner.expected_stop = false;
            inner.circuit_breaker_tripped = false;
        }
        let gives_way = |inner: &SupervisorInner| inner.was_stopped_since(after_stop.unwrap_or(inner.stops));
        let _one_at_a_time = self.starting.lock().await;
        // An engine that is being closed would still answer, and be taken for a running one.
        drop(self.stopping.lock().await);
        let leaving = self.inner.lock().await.leaving;
        if let Some(pid) = leaving {
            wait_until_gone(pid, LEAVE_LIMIT, |pid| has_left(pid, |pid| is_casparcg_pid(&pid))).await;
            self.inner.lock().await.leaving = None;
        }
        // An operator Stop during the wait wins.
        if gives_way(&*self.inner.lock().await) {
            return Ok(false);
        }

        let port = self.amcp_port;
        let mut port_open = is_port_listening(port).await;
        let mut detected_pid = find_engine_pid_async(port, settings).await;

        // A casparcg.exe without the AMCP port is an engine still booting or a
        // CEF helper outliving a dead engine. Adopting a helper "succeeds",
        // then reports a crash a moment later when the helper exits, and no
        // engine is ever started. Wait until the port opens or the process
        // goes away before choosing between adopt and spawn.
        // One from another folder is waited for too, but not adopted without the port.
        if !port_open && any_engine_process().await {
            let waited_since = Instant::now();
            while waited_since.elapsed() < ADOPT_BOOT_GRACE {
                tokio::time::sleep(Duration::from_millis(250)).await;
                port_open = is_port_listening(port).await;
                detected_pid = find_engine_pid_async(port, settings).await;
                if port_open || !any_engine_process().await {
                    break;
                }
            }
        }

        // If port is listening or process is already running, adopt it seamlessly
        if port_open || detected_pid.is_some() {
            let pid = detected_pid;
            {
                let mut inner = self.inner.lock().await;
                if gives_way(&inner) {
                    return Ok(false);
                }
                inner.state = if port_open {
                    CasparProcessState::Operational
                } else {
                    CasparProcessState::Starting
                };
                inner.pid = pid;
                inner.last_error = None;
            }
            emit_state_change(app, self, settings).await;

            crate::diagnostics::push_caspar_process_log(
                "INFO",
                &format!("Adopted active CasparCG instance (PID: {:?}, Port 5250 open: {})", pid, port_open),
            );

            // Spawn adopted watchdog to monitor process health and crashes
            self.ensure_adopted_watchdog(app, settings, port, pid).await;

            return Ok(true);
        }

        let exe_path = resolve_caspar_executable(&settings.casparcg_executable_path)
            .ok_or_else(|| "CasparCG executable not found. Please configure path in Settings.".to_string())?;

        let cwd = resolve_caspar_cwd(&exe_path);

        let mut cmd = tokio::process::Command::new(&exe_path);
        cmd.current_dir(&cwd);

        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: suppresses black console popup while capturing stdout/stderr
            cmd.creation_flags(0x08000000);
        }

        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());

        let cfg = settings.casparcg_config_filename.trim();
        if !cfg.is_empty() && cfg != "casparcg.config" {
            cmd.arg(cfg);
        }

        // Held until the engine is on record: a Stop comes before it, or finds it.
        let mut inner = self.inner.lock().await;
        if gives_way(&inner) {
            return Ok(false);
        }
        let mut child = cmd.spawn().map_err(|e| {
            format!("Failed to spawn CasparCG process '{}': {}", exe_path.display(), e)
        })?;

        let pid = child.id();
        crate::diagnostics::push_caspar_process_log(
            "INFO",
            &format!("CasparCG spawned successfully (PID: {:?}, CWD: '{}')", pid, cwd.display()),
        );

        // Windows Job Object limit if keep_alive_on_exit is false
        let job_guard = if !settings.caspar_keep_alive_on_exit {
            #[cfg(windows)]
            {
                if let Some(guard) = JobObjectGuard::new() {
                    if let Some(p) = pid {
                        if !guard.assign_pid(p) {
                            crate::diagnostics::push_caspar_process_log(
                                "WARN",
                                &format!("Failed to assign CasparCG PID {} to Windows Job Object guard", p),
                            );
                        }
                    } else {
                        crate::diagnostics::push_caspar_process_log(
                            "WARN",
                            "CasparCG child process has no PID; skipping Windows Job Object assignment",
                        );
                    }
                    Some(guard)
                } else {
                    crate::diagnostics::push_caspar_process_log(
                        "WARN",
                        "Failed to create Windows Job Object for process supervision (processes may persist if PlayOut terminates unexpectedly)",
                    );
                    None
                }
            }
            #[cfg(not(windows))]
            {
                None
            }
        } else {
            None
        };

        // Async non-blocking stdout pipe draining to prevent deadlock
        if let Some(stdout) = child.stdout.take() {
            tauri::async_runtime::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    crate::diagnostics::push_caspar_process_log("INFO", &line);
                }
            });
        }

        // Async non-blocking stderr pipe draining
        if let Some(stderr) = child.stderr.take() {
            tauri::async_runtime::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    crate::diagnostics::push_caspar_process_log("WARN", &line);
                }
            });
        }

        let stdin = child.stdin.take();

        inner.state = CasparProcessState::Starting;
        inner.child = Some(child);
        inner.stdin = stdin;
        inner.pid = pid;
        inner.exit_code = None;
        inner.last_error = None;
        inner.job_guard = job_guard;
        if let Some(w) = inner.adopted_watchdog.take() {
            w.abort();
        }
        drop(inner);

        emit_state_change(app, self, settings).await;

        // Background monitor for child termination, port readiness & steady-state lifecycle
        let supervisor_clone = self.clone();
        let app_handle = app.clone();
        let settings_clone = settings.clone();

        tauri::async_runtime::spawn(async move {
            run_process_watchdog(supervisor_clone, app_handle, settings_clone, port).await;
        });

        Ok(true)
    }

    pub async fn stop<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        force: bool,
    ) -> Result<(), String> {
        self.stop_counted(app, settings, force).await.map(|_| ())
    }

    /// Stop, and its number in `stops`.
    async fn stop_counted<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
        force: bool,
    ) -> Result<u64, String> {
        if !self.is_primary() {
            return Err("Cannot stop server: This instance is in MONITOR MODE (Read-Only).".to_string());
        }

        let stops = {
            let mut inner = self.inner.lock().await;
            inner.expected_stop = true;
            inner.stops += 1;
            inner.circuit_breaker_tripped = false;
            if let Some(w) = inner.adopted_watchdog.take() {
                w.abort();
            }
            inner.stops
        };
        let _one_at_a_time = if force { None } else { Some(self.stopping.lock().await) };

        let (child, stdin, adopted_pid) = {
            let mut inner = self.inner.lock().await;
            (inner.child.take(), inner.stdin.take(), inner.pid.take())
        };

        let port = self.amcp_port;
        // Resolve the PID that actually owns our AMCP port; only ever kill a
        // process that is both bound to that port and named casparcg.exe.
        let pid_to_terminate = adopted_pid
            .or_else(|| find_pid_listening_on_port(port).filter(is_casparcg_pid));

        if let Some(mut c) = child {
            if !force {
                crate::diagnostics::push_caspar_process_log("INFO", "Initiating graceful shutdown for CasparCG...");
                // The console command EXIT shuts the engine down in order, so the
                // outputs close cleanly. Closing stdin then also ends the
                // "press any key" pause a stock engine runs after EXIT.
                if let Some(mut stdin) = stdin {
                    use tokio::io::AsyncWriteExt;
                    let _ = tokio::time::timeout(Duration::from_millis(500), async {
                        let _ = stdin.write_all(&console_command_bytes("EXIT")).await;
                        let _ = stdin.flush().await;
                    })
                    .await;
                }
                let exit = tokio::time::timeout(GRACEFUL_STOP_TIMEOUT, c.wait()).await;
                if exit.is_err() {
                    crate::diagnostics::push_caspar_process_log(
                        "WARN",
                        "CasparCG did not exit after EXIT; terminating it.",
                    );
                    let _ = tokio::time::timeout(KILL_TIMEOUT, c.kill()).await;
                }
            } else {
                drop(stdin);
                let _ = tokio::time::timeout(KILL_TIMEOUT, c.kill()).await;
            }
        } else if let Some(pid) = pid_to_terminate {
            crate::diagnostics::push_caspar_process_log(
                "INFO",
                &format!("Terminating CasparCG instance (PID: {})...", pid),
            );
            terminate_process_by_pid(pid);
        }

        // If force is requested or if port is still listening, terminate CasparCG
        if is_port_listening(port).await {
            crate::diagnostics::push_caspar_process_log("INFO", "Terminating active CasparCG instance on port...");
            if let Ok(Ok(mut stream)) = tokio::time::timeout(
                Duration::from_millis(600),
                tokio::net::TcpStream::connect(("127.0.0.1", port)),
            ).await {
                use tokio::io::AsyncWriteExt;
                let _ = stream.write_all(b"KILL\r\n").await;
                let _ = stream.flush().await;
            }

            if force || is_port_listening(port).await {
                // Audit T1-2: never `taskkill /IM casparcg.exe`. That took down
                // every CasparCG on the machine (second channel, backup,
                // monitor instance). Terminate only the port owner.
                match pid_to_terminate.or_else(|| find_pid_listening_on_port(port).filter(is_casparcg_pid)) {
                    Some(pid) => {
                        terminate_process_by_pid(pid);
                    }
                    None => {
                        crate::diagnostics::push_caspar_process_log(
                            "WARN",
                            &format!(
                                "Port {} still open but no casparcg.exe owner could be resolved; refusing machine-wide kill",
                                port
                            ),
                        );
                    }
                }
            }
        }

        // Wait up to 3 seconds for port to actually close
        let start_wait = Instant::now();
        while is_port_listening(port).await && start_wait.elapsed() < Duration::from_secs(3) {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        let closed = self.note_stopped(pid_to_terminate).await;
        emit_state_change(app, self, settings).await;
        closed.map(|()| stops)
    }

    /// The end of a Stop. `pid` is the engine that was told to close, if it is known.
    async fn note_stopped(&self, pid: Option<u32>) -> Result<(), String> {
        // Windows may refuse to end it, for example one that was started as administrator. One that
        // was ended and still closes has its exit code already, so it does not count.
        let refused = match pid.filter(|pid| is_process_alive_by_pid(*pid)) {
            Some(pid) if is_port_listening(self.amcp_port).await => {
                Some(format!("CasparCG (PID {pid}) did not stop: Windows did not let Aether end it. It is still running."))
            }
            _ => None,
        };
        let mut inner = self.inner.lock().await;
        inner.state = CasparProcessState::Stopped;
        inner.pid = None;
        inner.leaving = pid.or(inner.leaving);
        // Without a time it shows as running, and Stop can be pressed again.
        inner.stopped_at = refused.is_none().then(Instant::now);
        inner.exit_code = None;
        inner.last_error = refused.clone();
        inner.job_guard = None;
        refused.map_or(Ok(()), Err)
    }

    pub async fn restart<H: Host>(
        &self,
        app: &H,
        settings: &RuntimeSettings,
    ) -> Result<(), String> {
        // EXIT first, as with Stop; an engine that does not answer is ended
        // after GRACEFUL_STOP_TIMEOUT.
        let stops = self.stop_counted(app, settings, false).await?;
        tokio::time::sleep(Duration::from_millis(1000)).await;
        self.crash_history.lock().clear();
        self.start_unless_stopped(app, settings, stops).await.map(|_| ())
    }
}

async fn run_adopted_process_watchdog<H: Host>(
    supervisor: CasparProcessSupervisor,
    app: H,
    settings: RuntimeSettings,
    port: u16,
    pid: Option<u32>,
    image: Option<PathBuf>,
) {
    // A port-only probe opens an AMCP session on the engine every second and
    // a loaded engine can miss one 500 ms connect; only a run of misses is an
    // exit. A PID answers without touching the engine, so it is preferred.
    const PORT_MISSES_FOR_EXIT: u32 = 3;
    let mut healthy_seconds = 0u32;
    let mut port_misses = 0u32;
    loop {
        tokio::time::sleep(Duration::from_millis(1000)).await;
        healthy_seconds += 1;
        if healthy_seconds == 60 {
            supervisor.crash_history.lock().clear();
        }

        let (expected_stop, has_child) = {
            let inner = supervisor.inner.lock().await;
            (inner.expected_stop, inner.child.is_some())
        };

        if expected_stop || has_child {
            return;
        }

        let is_alive = if let Some(p) = pid {
            is_process_alive_by_pid(p)
        } else if is_port_listening(port).await {
            port_misses = 0;
            true
        } else {
            port_misses += 1;
            port_misses < PORT_MISSES_FOR_EXIT
        };

        if is_alive {
            continue;
        }

        let exit_code = pid.and_then(get_process_exit_code).unwrap_or(-1);
        let live_settings = app.settings().unwrap_or_else(|| settings.clone());
        // The Stop that comes after this moment wins, also with a Start right behind it.
        let (expected, stops) = {
            let inner = supervisor.inner.lock().await;
            (inner.expected_stop, inner.stops)
        };
        let ours = image
            .as_deref()
            .map(|img| is_configured_engine(img, &live_settings))
            .unwrap_or(false);

        if !expected && ours && live_settings.caspar_auto_relaunch_on_crash && supervisor.is_primary() {
            // The engine runs the executable PlayOut is configured to launch:
            // normally the one PlayOut itself started in an earlier session and
            // kept running on exit (24/7 continuity). It gets the same crash
            // handling as a child, after a short grace in which an external
            // launcher may bring it back first (Audit T2-13: never race one).
            {
                let mut inner = supervisor.inner.lock().await;
                if inner.was_stopped_since(stops) {
                    return;
                }
                inner.pid = None;
                inner.leaving = pid;
                inner.exit_code = Some(exit_code);
                inner.state = CasparProcessState::Starting;
                inner.last_error = Some(format!(
                    "CasparCG (PID {:?}) exited unexpectedly with code {}; recovering",
                    pid, exit_code
                ));
                // Detach (not abort) this task's own handle: the re-adoption
                // below must not cancel the task that is running it.
                inner.adopted_watchdog = None;
            }
            emit_state_change(&app, &supervisor, &live_settings).await;
            if let Some(dead) = pid {
                terminate_orphaned_helpers(dead);
                // Until it has gone its port can still answer, and would pass for a new engine.
                wait_until_gone(dead, LEAVE_LIMIT, has_gone).await;
                // The start below does not wait for it a second time.
                let mut inner = supervisor.inner.lock().await;
                if inner.was_stopped_since(stops) {
                    return;
                }
                inner.leaving = None;
            }

            let grace_started = Instant::now();
            while grace_started.elapsed() < EXTERNAL_RELAUNCH_GRACE {
                tokio::time::sleep(Duration::from_millis(250)).await;
                if supervisor.inner.lock().await.was_stopped_since(stops) {
                    return;
                }
                let port_open = is_port_listening(port).await;
                let revived = find_engine_pid_async(port, &live_settings).await;
                if port_open || revived.is_some() {
                    {
                        let mut inner = supervisor.inner.lock().await;
                        if inner.was_stopped_since(stops) {
                            return;
                        }
                        inner.pid = revived;
                        inner.state = if port_open {
                            CasparProcessState::Operational
                        } else {
                            CasparProcessState::Starting
                        };
                        inner.last_error = None;
                    }
                    crate::diagnostics::push_caspar_process_log(
                        "INFO",
                        &format!(
                            "CasparCG came back on its own (PID {:?}, port open: {}); adopting it instead of relaunching",
                            revived, port_open
                        ),
                    );
                    supervisor
                        .ensure_adopted_watchdog(&app, &live_settings, port, revived)
                        .await;
                    emit_state_change(&app, &supervisor, &live_settings).await;
                    return;
                }
            }

            handle_crash(&supervisor, &app, exit_code, None, &live_settings, stops).await;
            return;
        }

        // Audit T2-13: an engine PlayOut would not have launched (another
        // install, a different build) is external. An operator closing that
        // window, or a launcher restarting it, must not trigger our
        // crash-relaunch logic: we would race the external launcher and could
        // start a second engine. Report the exit and stop here.
        {
            let mut inner = supervisor.inner.lock().await;
            inner.pid = None;
            inner.leaving = pid;
            inner.exit_code = Some(exit_code);
            inner.adopted_watchdog = None;
            inner.state = if inner.expected_stop {
                CasparProcessState::Stopped
            } else {
                CasparProcessState::Crashed
            };
            if !inner.expected_stop {
                inner.last_error = Some(if ours {
                    format!("Server crashed with exit code {} (auto-relaunch is off)", exit_code)
                } else {
                    format!(
                        "External CasparCG instance exited (code {}). Not relaunching an instance PlayOut is not configured to launch.",
                        exit_code
                    )
                });
            }
        }
        crate::diagnostics::push_caspar_process_log(
            "WARN",
            &format!(
                "Adopted CasparCG instance (PID: {:?}, image: {:?}) exited with code {}; not relaunched ({})",
                pid,
                image,
                exit_code,
                if expected { "expected stop" } else if ours { "auto-relaunch off" } else { "external instance" }
            ),
        );
        emit_state_change(&app, &supervisor, &live_settings).await;
        return;
    }
}

async fn run_process_watchdog<H: Host>(
    supervisor: CasparProcessSupervisor,
    app: H,
    settings: RuntimeSettings,
    port: u16,
) {
    // Audit T2-12: the boot phase used to *return* after 15 s without the
    // AMCP port opening, abandoning supervision entirely. A slow DeckLink or
    // CEF initialisation then left the UI stuck in `Starting` and a later
    // crash was never detected or relaunched. Boot monitoring now only
    // decides when to report `Operational`; supervision continues regardless.
    const BOOT_WARNING_AFTER: Duration = Duration::from_secs(15);
    let boot_started = Instant::now();
    let mut is_operational = false;
    let mut boot_warning_issued = false;

    // Phase 1: Boot monitoring (500 ms cadence until the port opens)
    while !is_operational {
        tokio::time::sleep(Duration::from_millis(500)).await;

        // Poll the child without holding the mutex across the port probe
        // (the probe opens a TCP connection and can take up to 500 ms).
        let poll = {
            let mut inner = supervisor.inner.lock().await;
            match inner.child {
                Some(ref mut child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        let code = status.code().unwrap_or(-1);
                        let was_expected = inner.expected_stop;
                        let stops = inner.stops;
                        let dead_pid = inner.pid.take();
                        inner.child = None;
                        inner.stdin = None;
                        inner.exit_code = Some(code);
                        Some((code, was_expected, stops, dead_pid))
                    }
                    Ok(None) => None,
                    Err(e) => {
                        log::warn!("[CasparProcess] Error polling child during boot: {}", e);
                        return;
                    }
                },
                None => return, // taken by stop()
            }
        };

        if let Some((code, was_expected, stops, dead_pid)) = poll {
            if !was_expected {
                handle_crash(&supervisor, &app, code, dead_pid, &settings, stops).await;
            } else {
                let mut inner = supervisor.inner.lock().await;
                inner.state = CasparProcessState::Stopped;
                drop(inner);
                emit_state_change(&app, &supervisor, &settings).await;
            }
            return;
        }

        if is_port_listening(port).await {
            is_operational = true;
            let mut inner = supervisor.inner.lock().await;
            inner.state = CasparProcessState::Operational;
            inner.last_error = None;
            drop(inner);
            crate::diagnostics::push_caspar_process_log(
                "INFO",
                &format!("CasparCG AMCP port {} is open. Engine operational.", port),
            );
            emit_state_change(&app, &supervisor, &settings).await;
        } else if !boot_warning_issued && boot_started.elapsed() >= BOOT_WARNING_AFTER {
            boot_warning_issued = true;
            let mut inner = supervisor.inner.lock().await;
            if inner.state == CasparProcessState::Starting {
                inner.last_error = Some(format!(
                    "Startup is slow: AMCP port {} not responding after {} s (still supervising)",
                    port,
                    BOOT_WARNING_AFTER.as_secs()
                ));
            }
            drop(inner);
            crate::diagnostics::push_caspar_process_log(
                "WARN",
                &format!(
                    "CasparCG has not opened AMCP port {} after {} s; continuing to supervise the process.",
                    port,
                    BOOT_WARNING_AFTER.as_secs()
                ),
            );
            emit_state_change(&app, &supervisor, &settings).await;
        }
    }

    // Phase 2: Continuous steady-state supervision
    let mut healthy_seconds = 0u32;
    loop {
        tokio::time::sleep(Duration::from_millis(1000)).await;
        healthy_seconds += 1;

        // Reset crash counter after 60s of uninterrupted healthy operation
        if healthy_seconds == 60 {
            {
                supervisor.crash_history.lock().clear();
            }
        }

        let mut inner = supervisor.inner.lock().await;
        if let Some(ref mut child) = inner.child {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code().unwrap_or(-1);
                    let was_expected = inner.expected_stop;
                    let stops = inner.stops;
                    let dead_pid = inner.pid.take();
                    inner.child = None;
                    inner.stdin = None;
                    inner.exit_code = Some(code);
                    drop(inner);

                    if !was_expected {
                        handle_crash(&supervisor, &app, code, dead_pid, &settings, stops).await;
                    } else {
                        let mut inner = supervisor.inner.lock().await;
                        inner.state = CasparProcessState::Stopped;
                        drop(inner);
                        emit_state_change(&app, &supervisor, &settings).await;
                    }
                    return;
                }
                Ok(None) => {
                    // Still running healthy
                }
                Err(e) => {
                    log::warn!("[CasparProcess] Error polling child in steady state: {}", e);
                    return;
                }
            }
        } else {
            // Child was taken by stop()
            return;
        }
    }
}

/// `stops` is from the moment the crash was seen: a Stop after it wins, and what the Stop, or a
/// Start behind it, says about the engine stays.
async fn handle_crash<H: Host>(
    supervisor: &CasparProcessSupervisor,
    app: &H,
    exit_code: i32,
    dead_pid: Option<u32>,
    fallback_settings: &RuntimeSettings,
    stops: u64,
) {
    log::warn!("[CasparProcess] Process exited unexpectedly with code {}", exit_code);
    crate::diagnostics::push_caspar_process_log(
        "ERROR",
        &format!("CasparCG process exited unexpectedly with code {}", exit_code),
    );

    // The dead engine's CEF helpers would otherwise be taken for a booting
    // engine by the relaunch below (and they hold GPU/DeckLink resources).
    if let Some(pid) = dead_pid {
        terminate_orphaned_helpers(pid);
    }

    let crash_count_in_window = {
        let now = Instant::now();
        let mut history = supervisor.crash_history.lock();
        while let Some(&front) = history.front() {
            if now.duration_since(front) > CRASH_WINDOW {
                history.pop_front();
            } else {
                break;
            }
        }
        history.push_back(now);
        history.len()
    };

    // Read live runtime settings if available
    let settings = app.settings().unwrap_or_else(|| fallback_settings.clone());

    // Check sliding window circuit breaker
    if crash_count_in_window > MAX_CRASHES_BEFORE_TRIP {
        let mut inner = supervisor.inner.lock().await;
        if inner.was_stopped_since(stops) {
            return;
        }
        inner.state = CasparProcessState::Crashed;
        inner.circuit_breaker_tripped = true;
        inner.last_error = Some(format!(
            "Circuit breaker tripped: CasparCG crashed {} times in {}s. Auto-relaunch paused to prevent crash loop.",
            crash_count_in_window,
            CRASH_WINDOW.as_secs()
        ));
        drop(inner);

        crate::diagnostics::push_caspar_process_log(
            "ERROR",
            &format!(
                "Circuit breaker TRIPPED ({} crashes in {}s). Auto-relaunch paused. Check logs and configuration.",
                crash_count_in_window,
                CRASH_WINDOW.as_secs()
            ),
        );
        emit_state_change(app, supervisor, &settings).await;
        return;
    }

    if !settings.caspar_auto_relaunch_on_crash || !supervisor.is_primary() {
        let mut inner = supervisor.inner.lock().await;
        if inner.was_stopped_since(stops) {
            return;
        }
        inner.state = CasparProcessState::Crashed;
        inner.last_error = Some(format!("Server crashed with exit code {}", exit_code));
        drop(inner);
        emit_state_change(app, supervisor, &settings).await;
        return;
    }

    // Auto-relaunch allowed!
    let backoff = relaunch_backoff(crash_count_in_window);
    {
        let mut inner = supervisor.inner.lock().await;
        if inner.was_stopped_since(stops) {
            return;
        }
        inner.state = CasparProcessState::Starting;
        inner.last_error = Some(format!(
            "Server crashed (code {}). Auto-relaunching in {} ms (attempt {} of {})...",
            exit_code,
            backoff.as_millis(),
            crash_count_in_window,
            MAX_CRASHES_BEFORE_TRIP
        ));
    }
    emit_state_change(app, supervisor, &settings).await;

    crate::diagnostics::push_caspar_process_log(
        "WARN",
        &format!(
            "Auto-relaunch active. Waiting {} ms before restart (attempt {} of {})...",
            backoff.as_millis(),
            crash_count_in_window,
            MAX_CRASHES_BEFORE_TRIP
        ),
    );

    tokio::time::sleep(backoff).await;

    // An operator Stop during the backoff wins over the relaunch: `start_unless_stopped` looks.
    let settings_now = app.settings().unwrap_or(settings);

    let supervisor_restart = supervisor.clone();
    let app_restart = app.clone();
    tauri::async_runtime::spawn(async move {
        match supervisor_restart.start_unless_stopped(&app_restart, &settings_now, stops).await {
            Ok(false) => {
                crate::diagnostics::push_caspar_process_log("INFO", "Auto-relaunch gave way to a Stop.");
            }
            Ok(true) => {
                let mut inner = supervisor_restart.inner.lock().await;
                inner.auto_relaunch_count = inner.auto_relaunch_count.saturating_add(1);
                drop(inner);
                crate::diagnostics::push_caspar_process_log(
                    "INFO",
                    "Auto-relaunch issued; waiting for the AMCP port before playout recovery",
                );
            }
            Err(e) => {
                crate::diagnostics::push_caspar_process_log(
                    "ERROR",
                    &format!("Auto-relaunch failed to spawn CasparCG: {}", e),
                );
                let mut inner = supervisor_restart.inner.lock().await;
                if inner.was_stopped_since(stops) {
                    return;
                }
                inner.state = CasparProcessState::Crashed;
                inner.last_error = Some(format!("Auto-relaunch failed: {}", e));
                drop(inner);
                emit_state_change(&app_restart, &supervisor_restart, &settings_now).await;
            }
        }
    });
}

async fn emit_state_change<H: Host>(
    app: &H,
    supervisor: &CasparProcessSupervisor,
    settings: &RuntimeSettings,
) {
    let status = supervisor.get_status(settings).await;
    app.engine_changed(status);
}

// ---------------------------------------------------------------------------
// Tauri IPC Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn caspar_process_get_status<R: Runtime>(
    app: AppHandle<R>,
    supervisor: State<'_, CasparProcessSupervisor>,
    settings_state: State<'_, RuntimeSettingsState>,
) -> Result<CasparProcessStatus, String> {
    let settings = settings_state.snapshot();
    let port = supervisor.amcp_port;
    let (port_open, detected_pid) = supervisor.probe(&settings).await;
    if (port_open || detected_pid.is_some()) && supervisor.is_primary() {
        supervisor.ensure_adopted_watchdog(&app, &settings, port, detected_pid).await;
    }
    Ok(supervisor.get_status_with(&settings, port_open, detected_pid).await)
}

#[tauri::command]
pub async fn caspar_process_adopt<R: Runtime>(
    app: AppHandle<R>,
    supervisor: State<'_, CasparProcessSupervisor>,
    settings_state: State<'_, RuntimeSettingsState>,
) -> Result<CasparProcessStatus, String> {
    let settings = settings_state.snapshot();
    let port = supervisor.amcp_port;
    let (port_open, detected_pid) = supervisor.probe(&settings).await;
    if port_open || detected_pid.is_some() {
        {
            let mut inner = supervisor.inner.lock().await;
            if inner.child.is_none() {
                inner.pid = detected_pid;
                inner.state = if port_open {
                    CasparProcessState::Operational
                } else {
                    CasparProcessState::Starting
                };
                inner.last_error = None;
            }
        }
        if supervisor.is_primary() {
            supervisor.ensure_adopted_watchdog(&app, &settings, port, detected_pid).await;
        }
        emit_state_change(&app, &supervisor, &settings).await;
    }
    Ok(supervisor.get_status_with(&settings, port_open, detected_pid).await)
}

#[tauri::command]
pub async fn caspar_process_start(
    app: AppHandle,
    supervisor: State<'_, CasparProcessSupervisor>,
    settings_state: State<'_, RuntimeSettingsState>,
) -> Result<(), String> {
    let settings = settings_state.snapshot();
    supervisor.start(&app, &settings).await
}

#[tauri::command]
pub async fn caspar_process_stop(
    app: AppHandle,
    force: Option<bool>,
    supervisor: State<'_, CasparProcessSupervisor>,
    settings_state: State<'_, RuntimeSettingsState>,
) -> Result<(), String> {
    let settings = settings_state.snapshot();
    supervisor.stop(&app, &settings, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn caspar_process_restart(
    app: AppHandle,
    supervisor: State<'_, CasparProcessSupervisor>,
    settings_state: State<'_, RuntimeSettingsState>,
) -> Result<(), String> {
    let settings = settings_state.snapshot();
    supervisor.restart(&app, &settings).await
}

/// PERF-PLAN PR F: Settings calls this while the operator types the path. As
/// a sync command it ran on the main thread, and a half-typed UNC path
/// (`\\host\...`) blocked the WebView for the SMB timeout on `exists()`.
#[tauri::command]
pub async fn caspar_process_validate_path(path: String) -> Result<CasparValidationInfo, String> {
    tauri::async_runtime::spawn_blocking(move || validate_caspar_path(&path))
        .await
        .map_err(|e| format!("path validation task failed: {}", e))?
}

fn validate_caspar_path(path: &str) -> Result<CasparValidationInfo, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(CasparValidationInfo {
            is_valid: false,
            resolved_path: String::new(),
            parent_dir: String::new(),
            config_exists: false,
            config_path: None,
            message: "Path is empty".to_string(),
        });
    }

    let p = PathBuf::from(trimmed);
    if !p.exists() {
        return Ok(CasparValidationInfo {
            is_valid: false,
            resolved_path: p.to_string_lossy().into_owned(),
            parent_dir: String::new(),
            config_exists: false,
            config_path: None,
            message: "File does not exist".to_string(),
        });
    }

    if !p.is_file() {
        return Ok(CasparValidationInfo {
            is_valid: false,
            resolved_path: p.to_string_lossy().into_owned(),
            parent_dir: String::new(),
            config_exists: false,
            config_path: None,
            message: "Path is a directory, not an executable binary".to_string(),
        });
    }

    let parent = resolve_caspar_cwd(&p);
    let cfg = parent.join("casparcg.config");
    let cfg_exists = cfg.is_file();

    Ok(CasparValidationInfo {
        is_valid: true,
        resolved_path: p.to_string_lossy().into_owned(),
        parent_dir: parent.to_string_lossy().into_owned(),
        config_exists: cfg_exists,
        config_path: if cfg_exists {
            Some(cfg.to_string_lossy().into_owned())
        } else {
            None
        },
        message: if cfg_exists {
            "Executable and localized casparcg.config found".to_string()
        } else {
            "Executable found (default casparcg.config missing in folder)".to_string()
        },
    })
}

#[tauri::command]
pub async fn caspar_process_check_port(port: Option<u16>) -> Result<bool, String> {
    let p = port.unwrap_or(DEFAULT_AMCP_PORT);
    Ok(is_port_listening(p).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn console_commands_are_utf16le_lines() {
        assert_eq!(
            console_command_bytes("EXIT"),
            vec![b'E', 0, b'X', 0, b'I', 0, b'T', 0, b'\n', 0]
        );
    }

    #[test]
    fn test_cwd_resolution() {
        let exe = PathBuf::from("C:\\CasparCG\\casparcg.exe");
        let cwd = resolve_caspar_cwd(&exe);
        assert_eq!(cwd, PathBuf::from("C:\\CasparCG"));
    }

    #[test]
    fn engine_is_the_root_casparcg_not_a_cef_helper() {
        // Engine 100 (parent: explorer 4) with CEF helpers 200/201 under it.
        // The table order puts a helper first, as Toolhelp often does.
        let procs = [
            CasparProcEntry { pid: 200, parent_pid: 100 },
            CasparProcEntry { pid: 100, parent_pid: 4 },
            CasparProcEntry { pid: 201, parent_pid: 100 },
        ];
        assert_eq!(select_engine_pid(&procs), Some(100));
        assert_eq!(caspar_children_of(&procs, 100), vec![200, 201]);
        assert!(caspar_children_of(&procs, 200).is_empty());
    }

    #[test]
    fn orphaned_helpers_are_found_by_their_dead_parent() {
        // The engine (100) is gone; its helpers still name it as parent.
        let procs = [
            CasparProcEntry { pid: 200, parent_pid: 100 },
            CasparProcEntry { pid: 201, parent_pid: 100 },
        ];
        assert_eq!(caspar_children_of(&procs, 100), vec![200, 201]);
        assert_eq!(select_engine_pid(&[]), None);
    }

    #[test]
    fn a_process_that_has_ended_is_not_an_engine() {
        // The helper (300) of an earlier engine ended long ago and is still in the list.
        let ended = CasparProcEntry { pid: 300, parent_pid: 90 };
        let engine = CasparProcEntry { pid: 100, parent_pid: 1 };
        let helper = CasparProcEntry { pid: 200, parent_pid: 100 };
        let running = |procs: &[CasparProcEntry]| still_running(procs.to_vec(), |pid| pid == 300);
        assert_eq!(select_engine_pid(&running(&[ended])), None, "Restart starts an engine");
        assert_eq!(select_engine_pid(&running(&[ended, helper, engine])), Some(100));
    }

    #[test]
    #[cfg(windows)]
    fn a_process_that_ended_says_so_while_somebody_holds_it() {
        let mut child = std::process::Command::new(crate::proc_util::windows_system_tool("ping.exe"))
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        assert_eq!(get_process_exit_code(child.id()), None);
        child.kill().unwrap();
        child.wait().unwrap();
        // `child` still holds it, so its id can be asked.
        assert!(get_process_exit_code(child.id()).is_some());
    }

    #[test]
    fn an_engine_of_another_folder_is_not_ours() {
        let image_of = |pid: u32| match pid {
            100 | 101 => Some(PathBuf::from(r"D:\second-channel\casparcg.exe")),
            200 => Some(PathBuf::from("c:/casparcg/CasparCG.exe")),
            _ => None,
        };
        let entry = |pid, parent_pid| CasparProcEntry { pid, parent_pid };
        let other = vec![entry(100, 4), entry(101, 100)];
        let ours = Path::new(r"C:\CasparCG\casparcg.exe");

        let only_other = from_our_install(other.clone(), Some(ours), image_of);
        assert_eq!(select_engine_pid(&only_other), None);

        let mut both = other.clone();
        both.push(entry(200, 4));
        assert_eq!(select_engine_pid(&from_our_install(both, Some(ours), image_of)), Some(200));

        // Nothing configured, or a path Windows does not give us: as before.
        assert_eq!(select_engine_pid(&from_our_install(other, None, image_of)), Some(100));
        assert_eq!(select_engine_pid(&from_our_install(vec![entry(300, 4)], Some(ours), image_of)), Some(300));
    }

    #[cfg(windows)]
    #[test]
    fn a_killed_process_has_an_exit_code_before_it_has_gone() {
        #[link(name = "kernel32")]
        extern "system" {
            fn DebugActiveProcess(pid: u32) -> i32;
            fn DebugActiveProcessStop(pid: u32) -> i32;
        }
        let mut child = std::process::Command::new(crate::proc_util::windows_system_tool("ping.exe"))
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        assert!(!has_gone(pid));
        assert!(!has_left(pid, |_| true), "an engine that still closes");
        assert!(has_left(pid, |_| false), "another program with the same id");
        // A debugger that does not answer keeps its last thread, as a slow driver does.
        assert_ne!(unsafe { DebugActiveProcess(pid) }, 0, "{}", std::io::Error::last_os_error());
        child.kill().unwrap();
        assert!(!is_process_alive_by_pid(pid));
        assert!(!has_gone(pid));
        assert!(!has_left(pid, |_| false), "Windows may not give the name of one that ended");

        assert_ne!(unsafe { DebugActiveProcessStop(pid) }, 0);
        child.wait().unwrap();
        // The handle that `child` still holds keeps the process in the list.
        assert!(has_gone(pid));
    }

    #[tokio::test]
    async fn the_next_engine_waits_for_the_last_one_but_not_for_ever() {
        let asked = std::cell::Cell::new(0);
        let leaves_late = |_| asked.replace(asked.get() + 1) == 3;
        assert!(wait_until_gone(7, Duration::from_secs(5), leaves_late).await);
        assert_eq!(asked.get(), 4);
        assert!(!wait_until_gone(7, Duration::from_millis(150), |_| false).await);
    }

    #[test]
    fn relaunch_backs_off_and_saturates() {
        assert_eq!(relaunch_backoff(0), Duration::from_millis(500));
        assert_eq!(relaunch_backoff(1), Duration::from_millis(500));
        assert_eq!(relaunch_backoff(2), Duration::from_millis(2_000));
        assert_eq!(relaunch_backoff(3), Duration::from_millis(5_000));
        assert_eq!(relaunch_backoff(9), Duration::from_millis(5_000));
    }

    #[test]
    fn same_executable_ignores_case_and_separators() {
        assert!(same_executable(
            Path::new("C:/CasparCG/casparcg.exe"),
            Path::new("c:\\casparcg\\CASPARCG.EXE")
        ));
        assert!(!same_executable(
            Path::new("C:/CasparCG/casparcg.exe"),
            Path::new("D:/CasparCG/casparcg.exe")
        ));
    }

    #[test]
    fn test_process_state_serialization() {
        assert_eq!(CasparProcessState::Unconfigured.as_str(), "unconfigured");
        assert_eq!(CasparProcessState::Stopped.as_str(), "stopped");
        assert_eq!(CasparProcessState::Starting.as_str(), "starting");
        assert_eq!(CasparProcessState::Operational.as_str(), "operational");
        assert_eq!(CasparProcessState::ExternalRunning.as_str(), "external_running");
        assert_eq!(CasparProcessState::Disconnected.as_str(), "disconnected");
        assert_eq!(CasparProcessState::Crashed.as_str(), "crashed");
    }

    #[test]
    fn test_instance_lock_scoping() {
        let lock1 = InstanceLock::acquire(5250);
        let lock2 = InstanceLock::acquire(5251);
        assert_eq!(lock1.identifier(), "port_5250");
        assert_eq!(lock2.identifier(), "port_5251");
    }

    #[test]
    fn test_caspar_status_auto_relaunch_fields() {
        let status = CasparProcessStatus {
            state: "crashed".to_string(),
            role: "primary".to_string(),
            pid: None,
            executable_path: "C:\\CasparCG\\casparcg.exe".to_string(),
            resolved_executable_path: Some("C:\\CasparCG\\casparcg.exe".to_string()),
            working_dir: Some("C:\\CasparCG".to_string()),
            config_filename: "casparcg.config".to_string(),
            exit_code: Some(-1073741819),
            last_error: Some("Access violation".to_string()),
            amcp_port: 5250,
            is_port_open: false,
            keep_alive_on_exit: true,
            auto_relaunch_on_crash: true,
            circuit_breaker_tripped: false,
            can_control: true,
            auto_relaunch_count: 0,
        };

        let json = serde_json::to_string(&status).unwrap();
        assert!(json.contains("\"autoRelaunchOnCrash\":true"));
        assert!(json.contains("\"circuitBreakerTripped\":false"));
    }

    #[test]
    fn test_circuit_breaker_sliding_window() {
        let mut history: VecDeque<Instant> = VecDeque::new();
        let now = Instant::now();

        // 4 crashes within 10 seconds
        history.push_back(now - Duration::from_secs(8));
        history.push_back(now - Duration::from_secs(5));
        history.push_back(now - Duration::from_secs(2));
        history.push_back(now);

        // Prune older than 60s
        while let Some(&front) = history.front() {
            if now.duration_since(front) > Duration::from_secs(60) {
                history.pop_front();
            } else {
                break;
            }
        }

        assert_eq!(history.len(), 4);
        assert!(history.len() > 3); // Trip breaker
    }

    #[test]
    #[cfg(windows)]
    fn test_job_object_guard_lifecycle() {
        let guard = JobObjectGuard::new();
        assert!(guard.is_some(), "JobObjectGuard::new should succeed on Windows");
        let guard = guard.unwrap();

        // Spawn a child process to verify PID assignment without affecting test runner
        let mut child = std::process::Command::new("cmd")
            .args(["/c", "ping", "127.0.0.1", "-n", "3"])
            .spawn()
            .expect("Failed to spawn test child process");

        let child_pid = child.id();
        let assigned = guard.assign_pid(child_pid);
        assert!(assigned, "JobObjectGuard should successfully assign child process PID");

        // Explicit drop to verify CloseHandle execution terminates/cleans up the child without panic
        drop(guard);

        // Cleanup child process
        let _ = child.kill();
        let _ = child.wait();
    }

    #[derive(Clone)]
    struct NoWindow;
    impl Host for NoWindow {
        fn settings(&self) -> Option<RuntimeSettings> {
            None
        }
        fn engine_changed(&self, _: CasparProcessStatus) {}
    }

    /// A program that runs until its console closes, named like the engine.
    #[cfg(windows)]
    struct FakeInstall {
        folder: PathBuf,
        settings: RuntimeSettings,
        supervisor: CasparProcessSupervisor,
    }
    #[cfg(windows)]
    impl FakeInstall {
        fn new(name: &str, port: u16) -> Self {
            let folder = std::env::temp_dir().join(format!("aether-engine-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&folder).unwrap();
            let exe = folder.join("casparcg.exe");
            std::fs::copy(crate::proc_util::windows_system_tool("sort.exe"), &exe).unwrap();
            let mut settings = RuntimeSettings::default();
            settings.casparcg_executable_path = exe.to_string_lossy().into_owned();
            Self {
                settings,
                folder,
                supervisor: CasparProcessSupervisor::new(port),
            }
        }
        async fn state(&self) -> String {
            self.supervisor.get_status(&self.settings).await.state
        }
        async fn has_engine(&self) -> bool {
            self.supervisor.inner.lock().await.child.is_some()
        }
    }
    #[cfg(windows)]
    impl Drop for FakeInstall {
        fn drop(&mut self) {
            for _ in 0..40 {
                if std::fs::remove_dir_all(&self.folder).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    /// Both look at every casparcg.exe of the PC.
    #[cfg(windows)]
    static ONE_ENGINE_TEST: Mutex<()> = Mutex::const_new(());

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_stop_during_a_restart_is_not_lost() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let pc = FakeInstall::new("restart", 45_671);
        let (engine, app, settings) = (&pc.supervisor, &NoWindow, &pc.settings);
        for after_ms in [0, 200, 1_800] {
            engine.start(app, settings).await.unwrap();
            assert!(pc.has_engine().await);
            let restart = engine.restart(app, settings);
            let stop = async {
                tokio::time::sleep(Duration::from_millis(after_ms)).await;
                engine.stop(app, settings, false).await
            };
            let (restart, stop) = tokio::join!(restart, stop);
            restart.unwrap();
            stop.unwrap();
            assert!(!pc.has_engine().await, "Stop {after_ms} ms into a Restart, while the old engine closes");
            assert_eq!(pc.state().await, "stopped");
        }
        // Without a Stop it still brings an engine, and a Start after the Stop does too.
        engine.start(app, settings).await.unwrap();
        engine.restart(app, settings).await.unwrap();
        assert!(pc.has_engine().await);
        let (_, _, start) = tokio::join!(engine.restart(app, settings), engine.stop(app, settings, false), async {
            tokio::time::sleep(Duration::from_millis(300)).await;
            engine.start(app, settings).await
        });
        start.unwrap();
        assert!(pc.has_engine().await, "Start after Stop, inside a Restart");
        engine.stop(app, settings, false).await.unwrap();
    }

    /// Stop, and Start right after it, while a relaunch waits: the engine is that of the Start, and
    /// the relaunch says and counts nothing.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_relaunch_gives_way_to_a_stop_also_with_a_start_behind_it() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let pc = FakeInstall::new("relaunch", 45_675);
        let (engine, app, settings) = (&pc.supervisor, &NoWindow, &pc.settings);
        assert!(settings.caspar_auto_relaunch_on_crash);
        for starts in [true, false] {
            // The third crash in a row: 5 s until the relaunch.
            engine.crash_history.lock().extend([Instant::now(); 2]);
            engine.inner.lock().await.expected_stop = false;
            let stops = engine.inner.lock().await.stops;
            let by_hand = async {
                tokio::time::sleep(Duration::from_millis(500)).await;
                assert_eq!(engine.inner.lock().await.state, CasparProcessState::Starting);
                engine.stop(app, settings, false).await.unwrap();
                if starts {
                    engine.start(app, settings).await.unwrap();
                }
                engine.inner.lock().await.pid
            };
            let ((), pid) = tokio::join!(handle_crash(engine, app, 1, None, settings, stops), by_hand);
            // What a relaunch would still do.
            tokio::time::sleep(Duration::from_millis(2_500)).await;
            assert_eq!((pc.has_engine().await, pid.is_some()), (starts, starts));
            assert_eq!(engine.inner.lock().await.pid, pid);
            let status = engine.get_status(settings).await;
            assert_eq!((status.auto_relaunch_count, status.last_error), (0, None));
            engine.stop(app, settings, false).await.unwrap();
            engine.crash_history.lock().clear();
        }
        // Without a Stop it brings one, and counts it.
        let stops = engine.inner.lock().await.stops;
        engine.inner.lock().await.expected_stop = false;
        handle_crash(engine, app, 1, None, settings, stops).await;
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        assert!(pc.has_engine().await);
        assert_eq!(engine.get_status(settings).await.auto_relaunch_count, 1);
        engine.stop(app, settings, false).await.unwrap();
    }

    /// The screen asks for the state every half second, also while the old engine closes. A watchdog
    /// from then would end at once, and the engine of the next Start would have none.
    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn an_engine_that_closes_gets_no_watchdog() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let port = 45_676;
        let pc = FakeInstall::new("closing", port);
        let (engine, app, settings) = (&pc.supervisor, &NoWindow, &pc.settings);
        engine.stop(app, settings, false).await.unwrap();
        engine.ensure_adopted_watchdog(app, settings, port, None).await;
        assert!(engine.inner.lock().await.adopted_watchdog.is_none());
        // One that runs already, and Start: it is watched, and its end is seen.
        let old = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        engine.start(app, settings).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        assert!(engine.inner.lock().await.adopted_watchdog.is_some());
        assert_eq!(engine.inner.lock().await.state, CasparProcessState::Operational);
        drop(old);
        tokio::time::sleep(Duration::from_millis(6_000)).await;
        assert_eq!(engine.inner.lock().await.state, CasparProcessState::Crashed);
        engine.stop(app, settings, false).await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_stop_while_the_next_engine_is_awaited_is_not_lost() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let pc = FakeInstall::new("next", 45_672);
        let (engine, app, settings) = (&pc.supervisor, &NoWindow, &pc.settings);
        // Another casparcg.exe, from another folder: a start waits to see what it is.
        let other = FakeInstall::new("other", 45_673);
        let mut helper = std::process::Command::new(&other.settings.casparcg_executable_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let start = engine.start(app, settings);
        let stop = async {
            tokio::time::sleep(Duration::from_millis(600)).await;
            let stopped = engine.stop(app, settings, false).await;
            helper.kill().unwrap();
            helper.wait().unwrap();
            stopped
        };
        let (start, stop) = tokio::join!(start, stop);
        start.unwrap();
        stop.unwrap();
        assert!(!pc.has_engine().await);
        assert_eq!(pc.state().await, "stopped");
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn an_engine_that_was_stopped_does_not_show_as_running_while_it_closes() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let port = 45_674;
        let pc = FakeInstall::new("slow", port);
        let old = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        assert_eq!(pc.state().await, "operational");
        pc.supervisor.stop(&NoWindow, &pc.settings, false).await.unwrap();
        let status = pc.supervisor.get_status(&pc.settings).await;
        assert_eq!(status.state, "stopped", "its port still answers");
        assert!(!status.is_port_open);
        // One that somebody starts by hand in the meantime shows.
        let mut by_hand = std::process::Command::new(&pc.settings.casparcg_executable_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        assert_eq!(pc.state().await, "operational");
        by_hand.kill().unwrap();
        by_hand.wait().unwrap();
        // One that is still there after that is running.
        pc.supervisor.inner.lock().await.stopped_at = Instant::now().checked_sub(LEAVE_LIMIT);
        assert_eq!(pc.state().await, "operational");
        drop(old);
        assert_eq!(pc.state().await, "stopped");
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread")]
    async fn an_engine_that_cannot_be_ended_shows_as_running_and_stop_says_so() {
        let _one = ONE_ENGINE_TEST.lock().await;
        let port = 45_676;
        let pc = FakeInstall::new("refuses", port);
        let _port = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        let mut engine = std::process::Command::new(&pc.settings.casparcg_executable_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        pc.supervisor.inner.lock().await.expected_stop = true;
        // What a Stop finds after it has tried everything.
        let why = pc.supervisor.note_stopped(Some(engine.id())).await.unwrap_err();
        let status = pc.supervisor.get_status(&pc.settings).await;
        assert_eq!((status.state.as_str(), status.last_error), ("operational", Some(why)));
        // The same one after it was ended, while its port still answers.
        engine.kill().unwrap();
        engine.wait().unwrap();
        pc.supervisor.note_stopped(Some(engine.id())).await.unwrap();
        assert_eq!(pc.state().await, "stopped");
    }
}
