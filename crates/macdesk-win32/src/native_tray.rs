use crate::traybridge::native_tray_name_matches;
use crate::util::to_wide;
use macdesk_core::state::TrayAppItem;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, IsWindowVisible};
use windows::core::{Interface, PCWSTR};

enum Lookup<T> {
    Found(T),
    Missing,
    Ambiguous,
}

trait TrayAccess {
    type Icon;
    fn lookup(&mut self, item: &TrayAppItem) -> Lookup<Self::Icon>;
    fn reveal_overflow(&mut self) -> bool;
    fn invoke(&mut self, icon: Self::Icon, right: bool) -> bool;
    fn settle(&mut self) {}
}

fn dispatch<A: TrayAccess>(access: &mut A, item: &TrayAppItem, right: bool) -> bool {
    match access.lookup(item) {
        Lookup::Found(icon) => return access.invoke(icon, right),
        Lookup::Ambiguous => return false,
        Lookup::Missing => {}
    }
    if !access.reveal_overflow() {
        return false;
    }
    for attempt in 0..6 {
        if attempt > 0 {
            access.settle();
        }
        match access.lookup(item) {
            Lookup::Found(icon) => return access.invoke(icon, right),
            Lookup::Ambiguous => return false,
            Lookup::Missing => {}
        }
    }
    false
}

fn is_chevron(class: &str, id: &str, name: &str) -> bool {
    class == "SystemTray.ChevronIconView"
        || id == "NotificationChevron"
        || ((id == "SystemTrayIcon" || class == "Button")
            && matches!(
                name.trim(),
                "Show hidden icons" | "显示隐藏的图标" | "显示隐藏图标" | "隐藏的图标菜单"
            ))
}

struct UiaTrayAccess {
    automation: IUIAutomation,
    deadline: Instant,
}

impl UiaTrayAccess {
    unsafe fn tray_ancestor(&self, element: &IUIAutomationElement) -> bool {
        unsafe {
            let Ok(walker) = self.automation.RawViewWalker() else {
                return false;
            };
            let mut current = element.clone();
            for _ in 0..16 {
                let class = current
                    .CurrentClassName()
                    .map(|name| name.to_string())
                    .unwrap_or_default();
                if class.starts_with("SystemTray.") || class == "TrayNotifyWnd" {
                    return true;
                }
                let Ok(parent) = walker.GetParentElement(&current) else {
                    return false;
                };
                current = parent;
            }
            false
        }
    }

    unsafe fn find(&self, item: Option<&TrayAppItem>) -> Vec<IUIAutomationElement> {
        unsafe {
            let Ok(condition) = self.automation.CreateTrueCondition() else {
                return Vec::new();
            };
            let Ok(cache) = self.automation.CreateCacheRequest() else {
                return Vec::new();
            };
            for property in [
                UIA_NamePropertyId,
                UIA_ClassNamePropertyId,
                UIA_AutomationIdPropertyId,
                UIA_ControlTypePropertyId,
            ] {
                if cache.AddProperty(property).is_err() {
                    return Vec::new();
                }
            }
            let mut matches: Vec<IUIAutomationElement> = Vec::new();
            for (class, overflow) in [
                ("Shell_TrayWnd", false),
                ("NotifyIconOverflowWindow", true),
                ("TopLevelWindowForOverflowXamlIsland", true),
                ("XamlExplorerHostIslandWindow", false),
                ("XamlExplorerHostIslandWindow_WASDK", false),
            ] {
                let class = to_wide(class);
                let mut previous = None;
                for _ in 0..16 {
                    if Instant::now() >= self.deadline {
                        return Vec::new();
                    }
                    let Ok(hwnd) =
                        FindWindowExW(None, previous, PCWSTR(class.as_ptr()), PCWSTR::null())
                    else {
                        break;
                    };
                    previous = Some(hwnd);
                    if overflow && !IsWindowVisible(hwnd).as_bool() {
                        continue;
                    }
                    let Ok(root) = self.automation.ElementFromHandle(hwnd) else {
                        continue;
                    };
                    let Ok(elements) =
                        root.FindAllBuildCache(TreeScope_Descendants, &condition, &cache)
                    else {
                        continue;
                    };
                    let count = elements.Length().unwrap_or(0);
                    if count > 2048 {
                        continue;
                    }
                    for index in 0..count {
                        if Instant::now() >= self.deadline {
                            return Vec::new();
                        }
                        let Ok(element) = elements.GetElement(index) else {
                            continue;
                        };
                        let control_type = element.CachedControlType().ok();
                        let class = element
                            .CachedClassName()
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        if control_type != Some(UIA_ButtonControlTypeId)
                            && !(control_type == Some(UIA_CustomControlTypeId)
                                && class.starts_with("SystemTray."))
                        {
                            continue;
                        }
                        let name = element
                            .CachedName()
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        let id = element
                            .CachedAutomationId()
                            .map(|s| s.to_string())
                            .unwrap_or_default();
                        let wanted = if let Some(item) = item {
                            native_tray_name_matches(&name, item)
                        } else {
                            is_chevron(&class, &id, &name)
                        };
                        if !wanted || (!overflow && !self.tray_ancestor(&element)) {
                            continue;
                        }
                        if !matches.iter().any(|previous| {
                            self.automation
                                .CompareElements(previous, &element)
                                .is_ok_and(|same| same.as_bool())
                        }) {
                            matches.push(element);
                        }
                    }
                }
            }
            matches
        }
    }
}

impl TrayAccess for UiaTrayAccess {
    type Icon = IUIAutomationElement;
    fn lookup(&mut self, item: &TrayAppItem) -> Lookup<Self::Icon> {
        let mut matches = unsafe { self.find(Some(item)) };
        match matches.len() {
            0 => Lookup::Missing,
            1 => Lookup::Found(matches.pop().unwrap()),
            _ => Lookup::Ambiguous,
        }
    }
    fn reveal_overflow(&mut self) -> bool {
        if Instant::now() >= self.deadline {
            return false;
        }
        unsafe {
            for class in [
                "NotifyIconOverflowWindow",
                "TopLevelWindowForOverflowXamlIsland",
            ] {
                let class = to_wide(class);
                if let Ok(hwnd) = FindWindowExW(None, None, PCWSTR(class.as_ptr()), PCWSTR::null())
                {
                    if IsWindowVisible(hwnd).as_bool() {
                        return true;
                    }
                }
            }
            let mut matches = self.find(None);
            if matches.len() != 1 {
                return false;
            }
            let chevron = matches.pop().unwrap();
            if Instant::now() >= self.deadline {
                return false;
            }
            if let Ok(pattern) = chevron.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            ) {
                if pattern.CurrentExpandCollapseState().ok() == Some(ExpandCollapseState_Expanded) {
                    return true;
                }
                return pattern.Expand().is_ok();
            }
            // Invoke only once: repeated toggles would close an overflow that just opened.
            chevron
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .is_ok_and(|pattern| pattern.Invoke().is_ok())
        }
    }
    fn invoke(&mut self, icon: Self::Icon, right: bool) -> bool {
        if Instant::now() >= self.deadline {
            return false;
        }
        unsafe {
            if right {
                return icon
                    .cast::<IUIAutomationElement3>()
                    .is_ok_and(|element| element.ShowContextMenu().is_ok());
            }
            if let Ok(pattern) =
                icon.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            {
                return pattern.Invoke().is_ok();
            }
            icon.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                UIA_LegacyIAccessiblePatternId,
            )
            .is_ok_and(|pattern| pattern.DoDefaultAction().is_ok())
        }
    }
    fn settle(&mut self) {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

// UI Automation belongs on a dedicated MTA thread. The command worker is STA and also
// owns disk/audio commands; an unresponsive Explorer provider must not stall that queue.
static UIA_BUSY: AtomicBool = AtomicBool::new(false);

fn on_uia_thread(action: impl FnOnce() -> bool + Send + 'static) -> bool {
    if UIA_BUSY
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return false;
    }
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new()
        .name("macdesk-native-tray".into())
        .spawn(move || {
            struct ResetBusy;
            impl Drop for ResetBusy {
                fn drop(&mut self) {
                    UIA_BUSY.store(false, Ordering::Release);
                }
            }
            let _reset = ResetBusy;
            unsafe {
                if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                    let _ = sender.send(false);
                    return;
                }
                let result = action();
                CoUninitialize();
                let _ = sender.send(result);
            }
        });
    if spawned.is_err() {
        UIA_BUSY.store(false, Ordering::Release);
        return false;
    }
    // A single in-flight request also bounds abandoned threads if a provider ignores
    // its COM timeouts. Subsequent requests fail safely instead of creating more workers.
    receiver
        .recv_timeout(Duration::from_secs(3))
        .unwrap_or(false)
}

pub(crate) fn invoke_native_tray_icon(item: &TrayAppItem, right: bool) -> bool {
    let item = item.clone();
    on_uia_thread(move || invoke_on_uia_thread(&item, right))
}

fn invoke_on_uia_thread(item: &TrayAppItem, right: bool) -> bool {
    unsafe {
        let deadline = Instant::now() + Duration::from_millis(2500);
        let Ok(automation) =
            CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        else {
            return false;
        };
        if let Ok(options) = automation.cast::<IUIAutomation2>() {
            let _ = options.SetConnectionTimeout(300);
            let _ = options.SetTransactionTimeout(500);
            let _ = options.SetAutoSetFocus(false);
        }
        dispatch(
            &mut UiaTrayAccess {
                automation,
                deadline,
            },
            item,
            right,
        )
    }
}

pub(crate) fn reveal_native_tray_overflow() -> bool {
    on_uia_thread(reveal_on_uia_thread)
}

fn reveal_on_uia_thread() -> bool {
    unsafe {
        let deadline = Instant::now() + Duration::from_millis(2500);
        let Ok(automation) =
            CoCreateInstance::<_, IUIAutomation>(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
        else {
            return false;
        };
        if let Ok(options) = automation.cast::<IUIAutomation2>() {
            let _ = options.SetConnectionTimeout(300);
            let _ = options.SetTransactionTimeout(500);
            let _ = options.SetAutoSetFocus(false);
        }
        let mut access = UiaTrayAccess {
            automation,
            deadline,
        };
        if !access.reveal_overflow() {
            return false;
        }
        for attempt in 0..6 {
            if attempt > 0 {
                access.settle();
            }
            for class in [
                "NotifyIconOverflowWindow",
                "TopLevelWindowForOverflowXamlIsland",
            ] {
                let class = to_wide(class);
                if let Ok(hwnd) = FindWindowExW(None, None, PCWSTR(class.as_ptr()), PCWSTR::null())
                {
                    if IsWindowVisible(hwnd).as_bool() {
                        return true;
                    }
                }
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    struct Fake {
        responses: VecDeque<Lookup<u32>>,
        events: Vec<&'static str>,
    }
    impl TrayAccess for Fake {
        type Icon = u32;
        fn lookup(&mut self, _: &TrayAppItem) -> Lookup<u32> {
            self.events.push("find");
            self.responses.pop_front().unwrap_or(Lookup::Missing)
        }
        fn reveal_overflow(&mut self) -> bool {
            self.events.push("expand");
            true
        }
        fn invoke(&mut self, icon: u32, right: bool) -> bool {
            assert_eq!(icon, 7);
            self.events.push(if right { "right" } else { "left" });
            true
        }
    }

    #[test]
    fn hidden_icon_expands_once_then_invokes_the_exact_icon_once() {
        let mut fake = Fake {
            responses: [Lookup::Missing, Lookup::Missing, Lookup::Found(7)].into(),
            events: vec![],
        };
        assert!(dispatch(&mut fake, &TrayAppItem::default(), true));
        assert_eq!(fake.events, ["find", "expand", "find", "find", "right"]);
    }
    #[test]
    fn visible_or_ambiguous_icon_never_toggles_overflow_or_launches_an_application() {
        let mut fake = Fake {
            responses: [Lookup::Found(7)].into(),
            events: vec![],
        };
        assert!(dispatch(&mut fake, &TrayAppItem::default(), false));
        assert_eq!(fake.events, ["find", "left"]);
        let mut fake = Fake {
            responses: [Lookup::Ambiguous].into(),
            events: vec![],
        };
        assert!(!dispatch(&mut fake, &TrayAppItem::default(), false));
        assert_eq!(fake.events, ["find"]);
    }
    #[test]
    fn missing_icon_stops_after_bounded_refreshes_without_guessing_a_target() {
        let mut fake = Fake {
            responses: VecDeque::new(),
            events: vec![],
        };
        assert!(!dispatch(&mut fake, &TrayAppItem::default(), false));
        assert_eq!(
            fake.events
                .iter()
                .filter(|&&event| event == "expand")
                .count(),
            1
        );
        assert!(fake.events.len() <= 8);
        assert!(!is_chevron("Button", "SystemTrayIcon", "PixPin"));
        assert!(is_chevron("SystemTray.ChevronIconView", "", ""));
    }
}
