//! Whether the computer runs on battery. A window without focus then draws
//! terminal output at most about 30 times a second, to save power.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Whether the computer runs on battery, read again at most every 10 s.
pub fn on_battery() -> bool {
    static LAST: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((at, on_battery)) = *last
        && at.elapsed() < Duration::from_secs(10)
    {
        return on_battery;
    }
    let on_battery = read();
    *last = Some((Instant::now(), on_battery));
    on_battery
}

/// Linux, and WSL, which shows the laptop's adapter and battery: the power supplies
/// in `/sys/class/power_supply`.
#[cfg(target_os = "linux")]
fn read() -> bool {
    let attribute = |dir: &std::path::Path, name: &str| {
        std::fs::read_to_string(dir.join(name)).map(|text| text.trim().to_owned()).unwrap_or_default()
    };
    let supplies = std::fs::read_dir("/sys/class/power_supply")
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .map(|dir| Supply {
            kind: attribute(&dir, "type"),
            online: attribute(&dir, "online"),
            status: attribute(&dir, "status"),
            scope: attribute(&dir, "scope"),
        });
    linux_on_battery(supplies)
}

/// A power supply in `/sys/class/power_supply`: its `type`, `online`, `status` and
/// `scope` files.
#[cfg(any(target_os = "linux", test))]
struct Supply {
    kind: String,
    online: String,
    status: String,
    scope: String,
}

/// On battery: a battery of the computer discharges, and no adapter (mains or USB) is
/// online. The battery of a wireless mouse, keyboard or game controller has the
/// scope `Device`: it does not count.
#[cfg(any(target_os = "linux", test))]
fn linux_on_battery(supplies: impl IntoIterator<Item = Supply>) -> bool {
    let mut discharging = false;
    for supply in supplies {
        if supply.scope == "Device" {
            continue;
        }
        match supply.kind.as_str() {
            "Mains" | "USB" if supply.online == "1" => return false,
            "Battery" if supply.status == "Discharging" => discharging = true,
            _ => {}
        }
    }
    discharging
}

#[cfg(target_os = "macos")]
fn read() -> bool {
    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOPSGetTimeRemainingEstimate() -> f64;
    }
    // kIOPSTimeRemainingUnlimited (-2.0): on a power adapter, or a Mac without battery.
    // SAFETY: a plain IOKit query without arguments.
    unsafe { IOPSGetTimeRemainingEstimate() != -2.0 }
}

#[cfg(windows)]
fn read() -> bool {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    // SAFETY: GetSystemPowerStatus fills the plain struct it gets.
    let mut status: SYSTEM_POWER_STATUS = unsafe { std::mem::zeroed() };
    // ACLineStatus: 0 on battery, 1 on the adapter, 255 unknown.
    unsafe { GetSystemPowerStatus(&mut status) != 0 && status.ACLineStatus == 0 }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::{Supply, linux_on_battery};

    fn supply(kind: &str, online: &str, status: &str) -> Supply {
        Supply { kind: kind.into(), online: online.into(), status: status.into(), scope: String::new() }
    }

    #[test]
    fn only_a_discharging_battery_without_an_adapter_is_on_battery() {
        assert!(!linux_on_battery([supply("Mains", "1", ""), supply("Battery", "", "Full")]));
        assert!(!linux_on_battery([supply("Mains", "1", ""), supply("Battery", "", "Discharging")]));
        assert!(linux_on_battery([supply("Mains", "0", ""), supply("Battery", "", "Discharging")]));
        assert!(linux_on_battery([supply("Battery", "", "Discharging")]));
        assert!(!linux_on_battery([supply("USB", "1", ""), supply("Battery", "", "Discharging")]));
        assert!(!linux_on_battery([]), "a desktop has no battery");
    }

    #[test]
    fn a_wireless_mouse_battery_is_not_the_computers() {
        let mouse = Supply { scope: "Device".into(), ..supply("Battery", "", "Discharging") };
        assert!(!linux_on_battery([mouse]), "a desktop with a wireless mouse");
        let mouse = Supply { scope: "Device".into(), ..supply("Battery", "", "Discharging") };
        assert!(linux_on_battery([mouse, supply("Battery", "", "Discharging")]));
    }

    /// macOS and Windows: the platform answers, and the same way twice in a row.
    #[test]
    #[cfg(any(target_os = "macos", windows))]
    fn the_platform_reports_its_power_source() {
        assert_eq!(super::read(), super::read());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn this_machine_reports_its_power_source() {
        assert_eq!(super::read(), super::read());
    }
}
