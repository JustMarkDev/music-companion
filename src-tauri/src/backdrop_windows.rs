use std::{ffi::c_void, mem};
use tauri::WebviewWindow;
use windows::{
    Win32::{
        Foundation::HWND,
        Graphics::Dwm::{
            DWM_SYSTEMBACKDROP_TYPE, DWMSBT_NONE, DWMWA_SYSTEMBACKDROP_TYPE, DwmSetWindowAttribute,
        },
        System::LibraryLoader::{GetProcAddress, LoadLibraryA},
    },
    core::{BOOL, PCSTR},
};

const WCA_ACCENT_POLICY: u32 = 0x13;
const ACCENT_DISABLED: u32 = 0;
const ACCENT_ENABLE_ACRYLIC_BLUR_BEHIND: u32 = 4;

#[repr(C)]
struct AccentPolicy {
    state: u32,
    flags: u32,
    gradient_color: u32,
    animation_id: u32,
}

#[repr(C)]
struct WindowCompositionAttributeData {
    attribute: u32,
    data: *mut c_void,
    size: usize,
}

type SetWindowCompositionAttribute =
    unsafe extern "system" fn(HWND, *mut WindowCompositionAttributeData) -> BOOL;

pub fn apply(window: &WebviewWindow, intensity: u8, _material: &str) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let _ = unsafe {
        DwmSetWindowAttribute(
            HWND(hwnd.0),
            DWMWA_SYSTEMBACKDROP_TYPE,
            &DWMSBT_NONE as *const _ as *const c_void,
            mem::size_of::<DWM_SYSTEMBACKDROP_TYPE>() as u32,
        )
    };
    set_acrylic(HWND(hwnd.0), intensity)
}

fn set_acrylic(hwnd: HWND, intensity: u8) -> Result<(), String> {
    unsafe {
        let user32 = LoadLibraryA(PCSTR(c"user32.dll".as_ptr().cast()))
            .map_err(|error| error.to_string())?;
        let procedure = GetProcAddress(
            user32,
            PCSTR(c"SetWindowCompositionAttribute".as_ptr().cast()),
        )
        .ok_or_else(|| "SetWindowCompositionAttribute is unavailable".to_string())?;
        let set_window_composition_attribute: SetWindowCompositionAttribute =
            mem::transmute(procedure);

        let mut policy = AccentPolicy {
            state: if intensity == 0 {
                ACCENT_DISABLED
            } else {
                ACCENT_ENABLE_ACRYLIC_BLUR_BEHIND
            },
            flags: 0,
            gradient_color: u32::from(intensity.max(1)) << 24,
            animation_id: 0,
        };
        let mut data = WindowCompositionAttributeData {
            attribute: WCA_ACCENT_POLICY,
            data: &mut policy as *mut _ as *mut c_void,
            size: mem::size_of::<AccentPolicy>(),
        };

        if !set_window_composition_attribute(hwnd, &mut data).as_bool() {
            return Err("SetWindowCompositionAttribute rejected the backdrop".to_string());
        }
    }

    Ok(())
}
