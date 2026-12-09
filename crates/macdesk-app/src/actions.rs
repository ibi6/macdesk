use macdesk_core::state::{DockAppEntry, TrayAppItem};
use macdesk_win32::windows::SnapLayout;

/// Every user interaction across MenuBar, Dock, Island, Widgets, Popovers, Overlays, and Settings
/// emits a clean typed `AppAction` handled centrally by the app controller.
#[derive(Debug, Clone)]
pub enum AppAction {
    // Window & shell toggles
    OpenSettings(usize),
    ToggleControlCenter(f32),
    ToggleCalendar(f32),
    ToggleNotifications(f32),
    ToggleTrayPopover(f32),
    ToggleBatteryPopover(f32),
    ToggleAiQuotaPopover(f32),
    ToggleDownloadsPopover(f32),
    ToggleFolderBox { title: String, path: String, anchor_x: f32 },
    TogglePowerMenu { centered: bool },
    ToggleLaunchpad,
    ToggleSwitcher,
    ToggleStageWall,
    StartColorPicker,
    ShowDockPreview {
        source_uid: String,
        anchor_x: f32,
        app_name: String,
        hwnds: Vec<(isize, String, bool)>,
    },
    ShowDockContextMenu { anchor_x: f32, entry: Option<DockAppEntry> },
    ClosePopovers,

    // Tray interaction
    TrayClick { item: TrayAppItem, right_click: bool },
    SetTrayViewMode(String),
    TogglePinTrayItem(String),
    ClearPinnedTrayItems,
    OpenNativeTray,

    // First-launch onboarding & quick presets
    ApplyStylePreset(String),
    SetIconStyle(String),
    CompleteOnboarding,

    // Wallpaper & Launchpad Studio
    ApplyWallpaper(String),
    PickLocalWallpaper,
    RestoreOriginalWallpaper,
    OpenWallpapersFolder,
    PickCustomAppForDock,
    PickFolderBoxForDock,
    AddDockBox(String),
    RemoveDockBox(String),
    ToggleDockSystemIcon(&'static str),
    RequestCatalogIcons(Vec<String>),
    LaunchpadCreateCategory(String),
    LaunchpadDeleteCategory(String),
    LaunchpadRenameCategory { id: String, name: String },
    LaunchpadToggleAppCategory { cat_id: String, app_path: String },

    // Customizable Desktop Widgets
    OpenWidgetGallery,
    OpenWidgetEditor(String),
    WidgetAdd { kind: String, size: String, title: String, subtitle: String },
    WidgetUpdateContent { id: String, title: String, subtitle: String },
    WidgetRemove(String),
    WidgetMove { id: String, delta: i32 },
    WidgetToggleSize(String),
    WidgetCycleAccent(String),
    WidgetToggleTodo { id: String, bit: u32 },
    WidgetTodoDeleteItem { id: String, index: usize },
    WidgetTodoClearDone(String),
    WidgetUpdateTodo { id: String, title: String, subtitle: String, checked_mask: u32 },
    WidgetResetPosition,

    // Dock & app actions
    OpenFinder,
    OpenDownloadsFolder,
    OpenRecycleBin,
    EmptyRecycleBin,
    LaunchPath(String),
    ShowInFolder(String),
    FocusWindow(isize),
    MinimizeWindow(isize),
    MinimizeAllWindows(Vec<isize>),
    CloseWindow(isize),
    CloseAllWindows(Vec<isize>),
    CycleAppWindow { hwnds: Vec<isize>, delta: i32 },
    PinFileToDock(String),
    UnpinDockItem(String),
    HideAppFromDock(String),
    UnhideAppFromDock(String),
    MoveDockPin { uid: String, to_index: usize },
    RestoreRecommendedPins,
    ToggleDockAutoHide,

    // Media & Audio & Brightness
    MediaControl(&'static str),
    SetMasterVolume(u8),
    StepMasterVolume(i32),
    ToggleMasterMute,
    SetAudioDevice(String),
    SetAppVolume { key: String, volume: u8 },
    ToggleAppMute { key: String, muted: bool },
    SetBrightness(u8),

    // System tweaks & shortcuts
    ToggleDarkMode,
    SetThemeMode(String),
    ToggleGlassStyle,
    SetGlassBlur(u8),
    SetGlassOpacity(u8),
    RestartAsAdmin,
    ToggleNightShift,
    SetNightShiftWarmth(u8),
    ToggleKeepAwake,
    ToggleDnd,
    ToggleDesktopIcons,
    SetTaskbarMode(String),
    ToggleTaskbarTemp,
    ShowDesktop,
    SnapWindow(SnapLayout),
    PinActiveTop,
    PowerAction(&'static str),
    StageSendReply { hwnd: isize, text: String, restore_hwnd: Option<isize> },

    // Island features
    IslandTimerToggle,
    IslandTimerReset(u32),
    IslandShelfAdd(Vec<String>),
    IslandShelfDragOut(String),
    IslandShelfRemove(usize),
    IslandShelfClear,
    CopyText(String),

    // Notifications
    NotifDismiss(i64),
    NotifClearAll,

    // AI Quota & Relay Billing
    ToggleAiShowUsedPct,
    OpenRelayEditor(Option<String>),
    SaveRelayConfig { id: Option<String>, name: String, base_url: String, api_key: String },
    ToggleRelayEnabled(String),
    DeleteRelayConfig(String),
    AutoDiscoverRelays,

    // GitHub, Updater & Diagnostic Logs
    OpenUrl(String),
    CheckUpdate,
    DownloadUpdate,
    OpenLogFolder,
    ClearLogs,
    CopyDiagnosticReport,
    ToggleDebugLogging,

    // Config & lifecycle
    OsSettingChanged,
    DisplayMetricsChanged,
    ExplorerRestarted,
    SessionLocked(bool),
    PowerResume,
    PowerStatusChanged,
    DevicesChanged,
    RefreshPeripherals,
    EndSession,
    SaveConfig,
    RestoreWindowsDefaults,
    RefreshAll,
    Quit,
}
