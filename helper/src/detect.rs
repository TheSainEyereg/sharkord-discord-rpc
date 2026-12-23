use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use crate::activity::detected_activity;
use crate::api::Api;
use crate::detectable::{self, DetectableDb, DetectedGame, ProcessInfo};
use crate::discord::Discord;
use crate::ipc::{self, Live};

const SCAN: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(60);

pub fn start(api: Api, discord: Discord, live: Arc<Mutex<Live>>) {
    thread::spawn(move || watch(api, discord, live));
}

fn watch(api: Api, discord: Discord, live: Arc<Mutex<Live>>) {
    let mut db = None;
    let mut started: HashMap<String, i64> = HashMap::new();
    let mut last_ids = HashSet::new();
    let mut next_fetch = std::time::Instant::now();

    loop {
        if std::time::Instant::now() >= next_fetch {
            match load_db(&discord, db.is_none()) {
                Ok((loaded, refresh_after)) => {
                    db = Some(loaded);
                    next_fetch = std::time::Instant::now() + refresh_after;
                }
                Err(error) => {
                    eprintln!("detectable list unavailable: {error}");
                    if db.is_none() {
                        clear_scanned(&api, &live, &mut started, &mut last_ids);
                    }
                    next_fetch = std::time::Instant::now() + RETRY;
                }
            }
        }

        if let Some(db) = db.as_ref() {
            let games = db.detect(&list_processes());
            publish(&api, &live, &games, &mut started, &mut last_ids);
        }

        thread::sleep(SCAN);
    }
}

fn load_db(discord: &Discord, allow_cache: bool) -> Result<(DetectableDb, Duration), String> {
    if allow_cache {
        if let Some((cached, stale)) = detectable::load_cache() {
            if !stale {
                return Ok((cached, Duration::from_secs(24 * 60 * 60)));
            }
        }
    }

    match discord.fetch_detectable_or_server() {
        Ok(db) => {
            if let Err(error) = detectable::save_cache(&db) {
                eprintln!("cannot save detectable cache: {error}");
            }
            Ok((db, Duration::from_secs(24 * 60 * 60)))
        }
        Err(error) => {
            if let Some((cached, _)) = detectable::load_cache() {
                eprintln!("detectable refresh failed, using cache: {error}");
                Ok((cached, RETRY))
            } else {
                Err(error)
            }
        }
    }
}

fn publish(
    api: &Api,
    live: &Arc<Mutex<Live>>,
    games: &[DetectedGame],
    started: &mut HashMap<String, i64>,
    last_ids: &mut HashSet<String>,
) {
    let ids = detectable::detected_ids(games);
    started.retain(|id, _| ids.contains(id));

    let mut scanned = HashMap::new();
    for game in games {
        let start = *started.entry(game.id.clone()).or_insert_with(activity_now);
        scanned.insert(
            game.id.clone(),
            detected_activity(&game.id, &game.name, start),
        );
    }

    let snapshot = {
        let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
        let changed = ids != *last_ids;
        state.scanned = scanned;
        if !changed {
            return;
        }
        ipc::activity_list(&state)
    };

    *last_ids = ids;
    if let Err(error) = api.post_activities(&snapshot) {
        eprintln!("detected activity post failed: {error}");
    }
}

fn clear_scanned(
    api: &Api,
    live: &Arc<Mutex<Live>>,
    started: &mut HashMap<String, i64>,
    last_ids: &mut HashSet<String>,
) {
    if last_ids.is_empty() {
        return;
    }

    started.clear();
    last_ids.clear();
    let snapshot = {
        let mut state = live.lock().unwrap_or_else(|error| error.into_inner());
        state.scanned.clear();
        ipc::activity_list(&state)
    };
    if let Err(error) = api.post_activities(&snapshot) {
        eprintln!("detected activity clear failed: {error}");
    }
}

fn activity_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn list_processes() -> Vec<ProcessInfo> {
    #[cfg(target_os = "linux")]
    {
        linux_processes()
    }
    #[cfg(target_os = "macos")]
    {
        macos_processes()
    }
    #[cfg(target_os = "windows")]
    {
        windows_processes()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        Vec::new()
    }
}

fn steam_app_id(environ: &HashMap<String, String>) -> Option<String> {
    environ
        .get("SteamAppId")
        .cloned()
        .or_else(|| environ.get("SteamGameId").cloned())
        .filter(|value| !value.is_empty() && value != "0")
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn parse_environ_block(bytes: &[u8]) -> HashMap<String, String> {
    let mut environ = HashMap::new();
    for entry in bytes.split(|byte| *byte == 0) {
        if entry.is_empty() {
            continue;
        }
        let Ok(text) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((key, value)) = text.split_once('=') else {
            continue;
        };
        environ.insert(key.to_string(), value.to_string());
    }
    environ
}

#[cfg(target_os = "linux")]
fn linux_processes() -> Vec<ProcessInfo> {
    use std::fs;
    use std::path::PathBuf;

    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };

    let mut processes = Vec::new();
    for entry in entries.flatten() {
        let pid = entry.file_name();
        let Some(pid) = pid.to_str() else {
            continue;
        };
        if !pid.chars().all(|ch| ch.is_ascii_digit()) {
            continue;
        }

        let proc_dir = PathBuf::from("/proc").join(pid);
        let args = read_linux_args(&proc_dir.join("cmdline"));
        let Some(argv0) = args.first().cloned() else {
            continue;
        };
        let environ = fs::read(proc_dir.join("environ"))
            .ok()
            .map(|bytes| parse_environ_block(&bytes))
            .unwrap_or_default();
        let wine = environ
            .get("WINEPREFIX")
            .is_some_and(|value| !value.is_empty())
            || argv0.to_ascii_lowercase().ends_with(".exe");

        processes.push(ProcessInfo {
            argv0,
            args: args.join(" "),
            steam_app_id: steam_app_id(&environ),
            wine,
        });
    }

    processes
}

#[cfg(target_os = "linux")]
fn read_linux_args(path: &std::path::Path) -> Vec<String> {
    std::fs::read(path)
        .ok()
        .map(|bytes| {
            bytes
                .split(|byte| *byte == 0)
                .filter(|part| !part.is_empty())
                .map(|part| String::from_utf8_lossy(part).into_owned())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn macos_processes() -> Vec<ProcessInfo> {
    let mut processes = Vec::new();
    for pid in macos_pids() {
        let args = macos_args(pid);
        let argv0 = args
            .first()
            .cloned()
            .or_else(|| macos_pid_path(pid))
            .unwrap_or_default();
        if argv0.is_empty() {
            continue;
        }
        let environ = macos_environ(pid);
        let wine = argv0.to_ascii_lowercase().ends_with(".exe");
        processes.push(ProcessInfo {
            argv0,
            args: args.join(" "),
            steam_app_id: steam_app_id(&environ),
            wine,
        });
    }
    processes
}

#[cfg(target_os = "macos")]
fn macos_pids() -> Vec<i32> {
    let mut pids = vec![0; 4096];
    let count = unsafe { proc_listallpids(pids.as_mut_ptr(), (pids.len() * 4) as i32) };
    if count <= 0 {
        return Vec::new();
    }
    pids.truncate(count as usize);
    pids.into_iter().filter(|pid| *pid > 0).collect()
}

#[cfg(target_os = "macos")]
fn macos_pid_path(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; 4096];
    let len = unsafe { proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if len <= 0 {
        return None;
    }
    buf.truncate(len as usize);
    String::from_utf8(buf).ok()
}

#[cfg(target_os = "macos")]
fn macos_args(pid: i32) -> Vec<String> {
    macos_procargs(pid)
        .map(|(args, _)| args)
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn macos_environ(pid: i32) -> HashMap<String, String> {
    macos_procargs(pid)
        .map(|(_, environ)| environ)
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn macos_procargs(pid: i32) -> Option<(Vec<String>, HashMap<String, String>)> {
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;

    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid];
    let mut size = 0usize;
    let rc = unsafe {
        sysctl(
            mib.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || size < 4 {
        return None;
    }

    let mut buf = vec![0u8; size];
    let rc = unsafe {
        sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if rc != 0 || size < 4 {
        return None;
    }
    buf.truncate(size);
    parse_macos_procargs(&buf)
}

#[cfg(target_os = "macos")]
fn parse_macos_procargs(buf: &[u8]) -> Option<(Vec<String>, HashMap<String, String>)> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes(buf[0..4].try_into().ok()?);
    if argc <= 0 {
        return None;
    }

    let mut rest = &buf[4..];
    // Skip the executable path and the padding NULs after it.
    while rest.first() == Some(&0) {
        rest = &rest[1..];
    }
    if let Some(end) = rest.iter().position(|byte| *byte == 0) {
        rest = &rest[end..];
    }
    while rest.first() == Some(&0) {
        rest = &rest[1..];
    }

    let mut args = Vec::new();
    for _ in 0..argc {
        if rest.is_empty() {
            break;
        }
        let end = rest
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(rest.len());
        args.push(String::from_utf8_lossy(&rest[..end]).into_owned());
        rest = if end < rest.len() {
            &rest[end + 1..]
        } else {
            &[]
        };
    }

    while rest.first() == Some(&0) {
        rest = &rest[1..];
    }

    Some((args, parse_environ_block(rest)))
}

#[cfg(target_os = "macos")]
extern "C" {
    fn proc_listallpids(buffer: *mut i32, buffersize: i32) -> i32;
    fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
    fn sysctl(
        name: *mut i32,
        namelen: u32,
        oldp: *mut std::ffi::c_void,
        oldlenp: *mut usize,
        newp: *mut std::ffi::c_void,
        newlen: usize,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn windows_processes() -> Vec<ProcessInfo> {
    let mut processes = Vec::new();
    for pid in windows_pids() {
        let Some(argv0) = windows_image_path(pid) else {
            continue;
        };
        let args = windows_command_line(pid).unwrap_or_else(|| argv0.clone());
        let environ = windows_environ(pid);
        processes.push(ProcessInfo {
            argv0,
            args,
            steam_app_id: steam_app_id(&environ),
            wine: false,
        });
    }
    processes
}

#[cfg(target_os = "windows")]
fn windows_pids() -> Vec<u32> {
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == -1 {
        return Vec::new();
    }

    let mut entry = PROCESSENTRY32W {
        dw_size: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..PROCESSENTRY32W::default()
    };
    let mut pids = Vec::new();
    let mut ok = unsafe { Process32FirstW(snapshot, &mut entry) };
    while ok != 0 {
        if entry.th32_process_id != 0 {
            pids.push(entry.th32_process_id);
        }
        ok = unsafe { Process32NextW(snapshot, &mut entry) };
    }
    unsafe {
        CloseHandle(snapshot);
    }
    pids
}

#[cfg(target_os = "windows")]
fn windows_image_path(pid: u32) -> Option<String> {
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle == 0 {
        return None;
    }

    let mut buf = vec![0u16; 32768];
    let mut size = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut size) };
    unsafe {
        CloseHandle(handle);
    }
    if ok == 0 || size == 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&buf[..size as usize]))
}

#[cfg(target_os = "windows")]
fn windows_command_line(pid: u32) -> Option<String> {
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle == 0 {
        return None;
    }

    let mut size = 0u32;
    unsafe {
        NtQueryInformationProcess(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut size,
        );
    }
    if size == 0 {
        unsafe {
            CloseHandle(handle);
        }
        return None;
    }

    let mut buf = vec![0u8; size as usize];
    let status = unsafe {
        NtQueryInformationProcess(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    };
    unsafe {
        CloseHandle(handle);
    }
    if status != 0 {
        return None;
    }

    let unicode = unsafe { &*(buf.as_ptr() as *const UNICODE_STRING) };
    if unicode.buffer.is_null() || unicode.length == 0 {
        return None;
    }
    let chars = unicode.length as usize / 2;
    let slice = unsafe { std::slice::from_raw_parts(unicode.buffer, chars) };
    Some(String::from_utf16_lossy(slice))
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn windows_environ(pid: u32) -> HashMap<String, String> {
    const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
    const PROCESS_VM_READ: u32 = 0x0010;
    const PROCESS_BASIC_INFORMATION: u32 = 0;

    let handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
    if handle == 0 {
        return HashMap::new();
    }

    let mut info = PROCESS_BASIC_INFORMATION::default();
    let mut size = 0u32;
    let status = unsafe {
        NtQueryInformationProcess(
            handle,
            PROCESS_BASIC_INFORMATION,
            (&mut info as *mut PROCESS_BASIC_INFORMATION).cast(),
            std::mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            &mut size,
        )
    };
    if status != 0 || info.peb_base_address.is_null() {
        unsafe {
            CloseHandle(handle);
        }
        return HashMap::new();
    }

    let mut process_parameters = 0usize;
    if !read_process(
        handle,
        info.peb_base_address as usize + 0x20,
        &mut process_parameters,
    ) || process_parameters == 0
    {
        unsafe {
            CloseHandle(handle);
        }
        return HashMap::new();
    }

    let mut environment = 0usize;
    if !read_process(handle, process_parameters + 0x80, &mut environment) || environment == 0 {
        unsafe {
            CloseHandle(handle);
        }
        return HashMap::new();
    }

    let mut bytes = Vec::new();
    let mut offset = 0usize;
    loop {
        let mut chunk = [0u8; 512];
        if !read_process_bytes(handle, environment + offset, &mut chunk) {
            break;
        }
        bytes.extend_from_slice(&chunk);
        if bytes.windows(4).any(|window| window == [0, 0, 0, 0]) || bytes.len() >= 1024 * 1024 {
            break;
        }
        offset += chunk.len();
    }
    unsafe {
        CloseHandle(handle);
    }

    parse_windows_environ(&bytes)
}

#[cfg(all(target_os = "windows", not(target_arch = "x86_64")))]
fn windows_environ(_pid: u32) -> HashMap<String, String> {
    HashMap::new()
}

#[cfg(target_os = "windows")]
fn parse_windows_environ(bytes: &[u8]) -> HashMap<String, String> {
    let mut utf16 = Vec::new();
    let mut index = 0;
    while index + 1 < bytes.len() {
        let value = u16::from_le_bytes([bytes[index], bytes[index + 1]]);
        utf16.push(value);
        index += 2;
        if utf16.len() >= 2 && utf16[utf16.len() - 1] == 0 && utf16[utf16.len() - 2] == 0 {
            break;
        }
    }

    let mut environ = HashMap::new();
    for entry in utf16.split(|unit| *unit == 0) {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf16_lossy(entry);
        let Some((key, value)) = text.split_once('=') else {
            continue;
        };
        environ.insert(key.to_string(), value.to_string());
    }
    environ
}

#[cfg(target_os = "windows")]
fn read_process<T: Copy>(handle: isize, address: usize, value: &mut T) -> bool {
    let mut bytes = vec![0u8; std::mem::size_of::<T>()];
    if !read_process_bytes(handle, address, &mut bytes) {
        return false;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), (value as *mut T).cast(), bytes.len());
    }
    true
}

#[cfg(target_os = "windows")]
fn read_process_bytes(handle: isize, address: usize, buf: &mut [u8]) -> bool {
    let mut read = 0usize;
    let ok = unsafe {
        ReadProcessMemory(
            handle,
            address as *const std::ffi::c_void,
            buf.as_mut_ptr().cast(),
            buf.len(),
            &mut read,
        )
    };
    ok != 0 && read == buf.len()
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct PROCESSENTRY32W {
    dw_size: u32,
    cnt_usage: u32,
    th32_process_id: u32,
    th32_default_heap_id: usize,
    th32_module_id: u32,
    cnt_threads: u32,
    th32_parent_process_id: u32,
    pc_pri_class_base: i32,
    dw_flags: u32,
    sz_exe_file: [u16; 260],
}

#[cfg(target_os = "windows")]
impl Default for PROCESSENTRY32W {
    fn default() -> Self {
        Self {
            dw_size: 0,
            cnt_usage: 0,
            th32_process_id: 0,
            th32_default_heap_id: 0,
            th32_module_id: 0,
            cnt_threads: 0,
            th32_parent_process_id: 0,
            pc_pri_class_base: 0,
            dw_flags: 0,
            sz_exe_file: [0; 260],
        }
    }
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct UNICODE_STRING {
    length: u16,
    maximum_length: u16,
    buffer: *mut u16,
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
#[repr(C)]
#[derive(Default)]
struct PROCESS_BASIC_INFORMATION {
    exit_status: i32,
    _pad: i32,
    peb_base_address: *mut std::ffi::c_void,
    affinity_mask: usize,
    base_priority: i32,
    _pad2: i32,
    unique_process_id: usize,
    inherited_from_unique_process_id: usize,
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> isize;
    fn Process32FirstW(snapshot: isize, entry: *mut PROCESSENTRY32W) -> i32;
    fn Process32NextW(snapshot: isize, entry: *mut PROCESSENTRY32W) -> i32;
    fn CloseHandle(handle: isize) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn QueryFullProcessImageNameW(
        process: isize,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn ReadProcessMemory(
        process: isize,
        address: *const std::ffi::c_void,
        buffer: *mut std::ffi::c_void,
        size: usize,
        read: *mut usize,
    ) -> i32;
}

#[cfg(target_os = "windows")]
#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process: isize,
        class: u32,
        info: *mut std::ffi::c_void,
        info_len: u32,
        ret_len: *mut u32,
    ) -> i32;
}
