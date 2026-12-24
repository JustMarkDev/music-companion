use objc2::ffi::class_addMethod;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{msg_send, sel};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_liquid_glass::{GlassMaterialVariant, LiquidGlassConfig, LiquidGlassExt};

const OVERLAY_CORNER_RADIUS: f64 = 12.0;

pub fn apply(window: &WebviewWindow, intensity: u8, material: &str) -> Result<(), String> {
    let config = LiquidGlassConfig {
        enabled: intensity > 0,
        corner_radius: OVERLAY_CORNER_RADIUS,
        tint_color: tint_for(intensity),
        variant: variant_for(material),
    };

    window
        .app_handle()
        .liquid_glass()
        .set_effect(window, config)
        .map_err(|error| error.to_string())?;

    keep_glass_active(window);
    set_glass_style(window, material);
    Ok(())
}

fn set_glass_style(window: &WebviewWindow, material: &str) {
    let style = variant_for(material) as isize;
    let window = window.clone();
    let target = window.clone();
    let _ = target.run_on_main_thread(move || {
        let (Ok(handle), Some(glass_class)) =
            (window.ns_window(), AnyClass::get(c"NSGlassEffectView"))
        else {
            return;
        };
        unsafe {
            let ns_window = handle.cast::<AnyObject>();
            let content: *mut AnyObject = msg_send![ns_window, contentView];
            if content.is_null() {
                return;
            }
            let subviews: *mut AnyObject = msg_send![content, subviews];
            let count: usize = msg_send![subviews, count];
            for index in 0..count {
                let view: *mut AnyObject = msg_send![subviews, objectAtIndex: index];
                let is_glass: Bool = msg_send![view, isKindOfClass: glass_class];
                if is_glass.as_bool() {
                    let _: () = msg_send![view, setStyle: style];
                }
            }
        }
    });
}

extern "C-unwind" fn always_active(_this: &AnyObject, _cmd: Sel) -> Bool {
    Bool::YES
}

fn keep_glass_active(window: &WebviewWindow) {
    let window = window.clone();
    let target = window.clone();
    let _ = target.run_on_main_thread(move || {
        let Ok(handle) = window.ns_window() else {
            return;
        };
        let class: &AnyClass = unsafe { (*handle.cast::<AnyObject>()).class() };
        unsafe {
            class_addMethod(
                class as *const AnyClass as *mut AnyClass,
                sel!(_hasActiveAppearance),
                std::mem::transmute::<extern "C-unwind" fn(&AnyObject, Sel) -> Bool, Imp>(
                    always_active,
                ),
                c"B@:".as_ptr(),
            );
        }
    });
}

fn variant_for(material: &str) -> GlassMaterialVariant {
    if material == "mica" {
        GlassMaterialVariant::Regular
    } else {
        GlassMaterialVariant::Clear
    }
}

fn tint_for(intensity: u8) -> Option<String> {
    if intensity == 0 {
        return None;
    }

    Some(format!("#000000{:02X}", intensity.min(100)))
}

#[cfg(test)]
mod tests {
    use super::{tint_for, variant_for};
    use tauri_plugin_liquid_glass::GlassMaterialVariant;

    #[test]
    fn maps_the_windows_materials_onto_glass_variants() {
        assert_eq!(variant_for("mica"), GlassMaterialVariant::Regular);
        assert_eq!(variant_for("acrylic"), GlassMaterialVariant::Clear);
    }

    #[test]
    fn uses_the_blur_intensity_as_the_tint_alpha_like_windows() {
        assert_eq!(tint_for(0), None);
        assert_eq!(tint_for(100).as_deref(), Some("#00000064"));
        assert_eq!(tint_for(50).as_deref(), Some("#00000032"));
    }

    #[test]
    fn clamps_an_out_of_range_intensity() {
        assert_eq!(tint_for(200).as_deref(), Some("#00000064"));
    }
}
