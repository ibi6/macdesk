//! One cancellable session per hidden source. The UI owns its request and can stop it
//! immediately, even if the command thread is still processing an earlier action.
use super::{IconBitmap, MacDeskConfig, WorkerCommand, WorkerEvent, dock_live_frame_interval};
use crossbeam_channel::Sender;
use macdesk_win32::window_preview as preview;
use parking_lot::{Condvar, Mutex};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiveKind {
    Dock,
    Stage,
}

#[derive(Default, Debug)]
struct Slot {
    stopped: AtomicBool,
    frame: Mutex<Option<Arc<IconBitmap>>>,
    wake: Condvar,
}

/// The shared slot identifies a single start, even if Windows reuses the HWND and PID.
#[derive(Clone, Debug)]
pub struct LiveRequest {
    pub kind: LiveKind,
    pub hwnd: isize,
    pub pid: u32,
    slot: Arc<Slot>,
}

impl LiveRequest {
    pub fn new(kind: LiveKind, hwnd: isize, pid: u32) -> Self {
        Self {
            kind,
            hwnd,
            pid,
            slot: Arc::default(),
        }
    }

    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.slot, &other.slot)
    }

    fn conflicts(&self, other: &Self) -> bool {
        self.hwnd == other.hwnd || (self.kind == LiveKind::Dock && other.kind == LiveKind::Dock)
    }

    pub fn cancel(&self) {
        let mut frame = self.slot.frame.lock();
        self.slot.stopped.store(true, Ordering::Release);
        *frame = None;
        self.slot.wake.notify_all();
    }

    pub(crate) fn stopped(&self) -> bool {
        self.slot.stopped.load(Ordering::Acquire)
    }

    fn wait(&self, duration: Duration) {
        let mut slot = self.slot.frame.lock();
        if !self.stopped() {
            self.slot.wake.wait_for(&mut slot, duration);
        }
    }

    /// Only the transition from empty to full enqueues a notification. Subsequent
    /// frames replace the bitmap behind that same notification until the UI takes it.
    fn publish(&self, bitmap: IconBitmap) -> bool {
        let mut frame = self.slot.frame.lock();
        !self.stopped() && frame.replace(Arc::new(bitmap)).is_none()
    }

    pub fn take_frame(&self) -> Option<Arc<IconBitmap>> {
        self.slot.frame.lock().take()
    }
}

pub(super) struct Context {
    pub events: Sender<WorkerEvent>,
    pub commands: Sender<WorkerCommand>,
    pub config: Arc<Mutex<Arc<MacDeskConfig>>>,
    pub locked: Arc<AtomicBool>,
    pub fullscreen: Arc<AtomicBool>,
    pub stopping: Arc<AtomicBool>,
    pub wake: Arc<dyn Fn() + Send + Sync>,
}

impl Context {
    fn active(&self, request: &LiveRequest) -> bool {
        !request.stopped()
            && !self.stopping.load(Ordering::Acquire)
            && !self.locked.load(Ordering::Acquire)
            && !self.fullscreen.load(Ordering::Acquire)
    }

    fn send(&self, event: WorkerEvent) {
        if self.events.send(event).is_ok() {
            (self.wake)();
        }
    }

    fn publish(&self, request: &LiveRequest, frame: IconBitmap) {
        if request.publish(frame) {
            self.send(WorkerEvent::LiveFrame(request.clone()));
        }
    }

    fn capture(&self, request: &LiveRequest) {
        let active = || self.active(request);
        let hwnd = request.hwnd;
        if !active() || !preview::begin_offscreen_preview_if(hwnd, request.pid, active) {
            return;
        }
        request.wait(Duration::from_millis(260));
        if !active() {
            return;
        }
        let mut wgc = preview::WgcWindowCapture::new(hwnd);
        let mut print = PrintFallback::default();
        while active() {
            let (enabled, fps) = {
                let cfg = self.config.lock();
                match request.kind {
                    LiveKind::Dock => (
                        cfg.dock.experimental_live_minimized,
                        cfg.dock.experimental_live_fps,
                    ),
                    LiveKind::Stage => (cfg.stage_wall.experimental_live_previews, 10),
                }
            };
            if !enabled
                || preview::offscreen_preview_health(hwnd).action() != preview::LeaseAction::Keep
            {
                break;
            }
            let started = Instant::now();
            let frame = wgc
                .as_mut()
                .and_then(|capture| capture.capture_while((480, 320), active))
                .or_else(|| print.capture(request, active));
            if !active() {
                break;
            }
            if let Some(bitmap) = frame {
                self.publish(request, bitmap);
            }
            let remaining = dock_live_frame_interval(fps).saturating_sub(started.elapsed());
            if !remaining.is_zero() {
                request.wait(remaining);
            }
        }
    }
}

// PrintWindow has no cancellation mechanism. A hung target must not retain a lease
// or block other commands. Only the isolated read may outlive cancellation. It cannot
// alter a window or deliver a frame directly, and at most four reads may be outstanding.
static PRINTING: LazyLock<Mutex<HashSet<isize>>> = LazyLock::new(Default::default);

struct PrintCall {
    source: LiveRequest,
    reply: Sender<Option<IconBitmap>>,
}

impl Drop for PrintCall {
    fn drop(&mut self) {
        PRINTING.lock().remove(&self.source.hwnd);
    }
}

// Create the fallback reader lazily and reuse it while this session is alive.
// A one-shot reply prevents late results from being mistaken for a later frame.
#[derive(Default)]
struct PrintFallback {
    reader: Option<Sender<PrintCall>>,
}

impl PrintFallback {
    fn capture(&mut self, request: &LiveRequest, active: impl Fn() -> bool) -> Option<IconBitmap> {
        if !active() {
            return None;
        }
        {
            let mut busy = PRINTING.lock();
            if busy.len() >= 4 || !busy.insert(request.hwnd) {
                return None;
            }
        }
        let (reply, rx) = crossbeam_channel::bounded(1);
        let call = PrintCall {
            source: request.clone(),
            reply,
        };
        if self.reader.is_none() {
            let (tx, jobs) = crossbeam_channel::bounded::<PrintCall>(1);
            std::thread::Builder::new()
                .name("macdesk-live-print".into())
                .spawn(move || {
                    for call in jobs {
                        let source = &call.source;
                        let frame = if !source.stopped()
                            && preview::offscreen_preview_still_valid(source.hwnd, source.pid)
                            && !source.stopped()
                        {
                            preview::capture_window_print_fit(source.hwnd, (480, 320))
                        } else {
                            None
                        };
                        let _ = call.reply.send(frame);
                    }
                })
                .ok()?;
            self.reader = Some(tx);
        }
        if self.reader.as_ref()?.try_send(call).is_err() {
            self.reader = None;
            return None;
        }
        let deadline = Instant::now() + Duration::from_millis(550);
        while active() && Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(8)) {
                Ok(frame) => return frame,
                Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
            }
        }
        None
    }
}

/// Owned by the command loop. A new capture can only start after its predecessor
/// has finished settling its lease. Unrelated commands never join a capture thread.
pub(super) struct Controller {
    ctx: Arc<Context>,
    running: Vec<(LiveRequest, JoinHandle<()>)>,
    waiting: Vec<LiveRequest>,
}

impl Controller {
    pub fn new(ctx: Context) -> Self {
        Self {
            ctx: Arc::new(ctx),
            running: Vec::new(),
            waiting: Vec::new(),
        }
    }

    pub fn start(&mut self, request: LiveRequest) {
        if request.stopped() {
            return;
        }
        self.waiting.retain(|queued| !queued.stopped());
        for other in self
            .running
            .iter()
            .map(|(req, _)| req)
            .chain(self.waiting.iter())
        {
            if request.same(other) {
                return;
            }
            if request.conflicts(other) && !other.stopped() {
                if request.kind != other.kind {
                    // Never settle a lease currently owned by the other surface.
                    self.ctx.send(WorkerEvent::LiveEnded(request));
                    return;
                }
                other.cancel();
            }
        }
        self.waiting.push(request);
        self.launch_ready();
    }

    pub fn exited(&mut self, request: &LiveRequest) {
        self.running.retain(|(current, _)| !current.same(request));
        self.launch_ready();
    }

    pub fn cancel_kind(&mut self, kind: LiveKind) {
        for (request, _) in &self.running {
            if request.kind == kind {
                request.cancel();
            }
        }
        self.waiting.retain(|req| {
            if req.kind != kind {
                return true;
            }
            req.cancel();
            self.ctx.send(WorkerEvent::LiveEnded(req.clone()));
            false
        });
    }

    fn launch_ready(&mut self) {
        let mut index = 0;
        while index < self.waiting.len() {
            let req = &self.waiting[index];
            if req.stopped() {
                self.waiting.remove(index);
                continue;
            }
            if self.running.iter().any(|(active, _)| active.conflicts(req)) {
                index += 1;
                continue;
            }
            let request = self.waiting.remove(index);
            let ctx = self.ctx.clone();
            let worker = request.clone();
            let spawned = std::thread::Builder::new()
                .name(format!("macdesk-live-{:?}", request.kind))
                .spawn(move || {
                    ctx.capture(&worker);
                    // Also handles a partial rollback during begin. No new session for
                    // this HWND can start until the command loop receives LiveExited.
                    let _ = preview::settle_offscreen_preview(worker.hwnd);
                    ctx.send(WorkerEvent::LiveEnded(worker.clone()));
                    let _ = ctx.commands.send(WorkerCommand::LiveExited(worker));
                });
            match spawned {
                Ok(handle) => self.running.push((request, handle)),
                Err(_) => self.ctx.send(WorkerEvent::LiveEnded(request)),
            }
        }
    }
}

impl Drop for Controller {
    fn drop(&mut self) {
        for (request, _) in &self.running {
            request.cancel();
        }
        for (_, handle) in self.running.drain(..) {
            let _ = handle.join();
        }
        preview::restore_all_offscreen_previews();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossbeam_channel::{Receiver, bounded, unbounded};
    use std::sync::atomic::AtomicUsize;

    fn fixture() -> (Context, Receiver<WorkerEvent>, Arc<AtomicUsize>) {
        let (events, rx) = unbounded();
        let (commands, _) = unbounded();
        let wakes = Arc::new(AtomicUsize::new(0));
        let count = wakes.clone();
        let ctx = Context {
            events,
            commands,
            config: Arc::new(Mutex::new(Arc::new(serde_json::from_str("{}").unwrap()))),
            locked: Arc::default(),
            fullscreen: Arc::default(),
            stopping: Arc::default(),
            wake: Arc::new(move || {
                count.fetch_add(1, Ordering::Relaxed);
            }),
        };
        (ctx, rx, wakes)
    }

    fn frame(value: u8) -> IconBitmap {
        IconBitmap {
            width: 480,
            height: 320,
            pixels: vec![value; 480 * 320 * 4],
        }
    }

    #[test]
    fn one_pending_frame_per_session_and_end_wakes_even_if_no_frame_is_read() {
        let (ctx, events, wakes) = fixture();
        for kind in [LiveKind::Dock, LiveKind::Stage] {
            let request = LiveRequest::new(kind, 42, 12);
            for i in 1..=20 {
                ctx.publish(&request, frame(i));
            }
            assert_eq!(events.len(), 1);
            assert_eq!(wakes.swap(0, Ordering::Relaxed), 1);
            let WorkerEvent::LiveFrame(event) = events.recv().unwrap() else {
                panic!()
            };
            assert!(request.same(&event));
            let last = event.take_frame().unwrap();
            assert_eq!(last.pixels.len(), 614_400);
            assert_eq!(last.pixels[0], 20);
            assert!(event.take_frame().is_none());
            ctx.publish(&request, frame(21));
            request.cancel();
            ctx.publish(&request, frame(22));
            ctx.send(WorkerEvent::LiveEnded(request.clone()));
            assert_eq!(wakes.swap(0, Ordering::Relaxed), 2);
            assert!(
                matches!(events.recv(), Ok(WorkerEvent::LiveFrame(r)) if r.take_frame().is_none())
            );
            assert!(matches!(events.recv(), Ok(WorkerEvent::LiveEnded(r)) if request.same(&r)));
            assert!(events.is_empty());
        }
    }

    #[test]
    fn stalled_print_does_not_delay_stop_or_deliver_to_a_new_session() {
        let old = LiveRequest::new(LiveKind::Dock, 314, 159);
        let source = old.clone();
        let (tx, jobs) = bounded(1);
        let (tx_done, done) = bounded(1);
        let mut print = PrintFallback { reader: Some(tx) };
        std::thread::spawn(move || {
            let result = print.capture(&source, || !source.stopped());
            tx_done.send(result.is_none()).unwrap();
        });
        let blocked = jobs.recv_timeout(Duration::from_secs(2)).unwrap();
        old.cancel();
        assert!(done.recv_timeout(Duration::from_millis(250)).unwrap());
        assert!(blocked.reply.send(Some(frame(1))).is_err());
        assert!(PRINTING.lock().contains(&old.hwnd));
        drop(blocked);
        assert!(!PRINTING.lock().contains(&old.hwnd));
        assert!(old.take_frame().is_none());
    }

    #[test]
    #[ignore = "requires isolated desktop"]
    fn rapid_hover_restores_minimized_window_before_next_capture() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::*;
        assert!(preview::install_test_lease_harness());
        // A real owner thread must pump messages for cross-thread SetWindowPlacement
        // and PrintWindow, even while this test is waiting for the worker.
        let (send_window, window) = bounded(1);
        let (close, closed) = bounded::<()>(1);
        let owner = std::thread::spawn(move || unsafe {
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                windows::core::w!("STATIC"),
                windows::core::w!("MacDesk preview fixture"),
                WS_POPUP | WS_VISIBLE,
                140,
                140,
                400,
                240,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            let _ = ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
            send_window
                .send((hwnd.0 as isize, GetWindowLongPtrW(hwnd, GWL_EXSTYLE)))
                .unwrap();
            let mut msg = MSG::default();
            while matches!(
                closed.recv_timeout(Duration::from_millis(2)),
                Err(crossbeam_channel::RecvTimeoutError::Timeout)
            ) {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            DestroyWindow(hwnd).unwrap();
        });
        let (hwnd, style) = window.recv_timeout(Duration::from_secs(3)).unwrap();
        let pid = std::process::id();
        let (mut ctx, events, _) = fixture();
        let (tx, commands) = unbounded();
        ctx.commands = tx;
        Arc::make_mut(&mut ctx.config.lock())
            .dock
            .experimental_live_minimized = true;
        let mut controller = Controller::new(ctx);
        let first = LiveRequest::new(LiveKind::Dock, hwnd, pid);
        let second = LiveRequest::new(LiveKind::Dock, hwnd, pid);
        let verify_restored = || {
            assert!(!preview::offscreen_preview_active(hwnd));
            assert!(macdesk_win32::windows::is_window_minimized(hwnd));
            assert_eq!(
                unsafe { GetWindowLongPtrW(HWND(hwnd as _), GWL_EXSTYLE) },
                style
            );
        };
        assert!(!preview::begin_offscreen_preview_if(hwnd, pid, || false));
        verify_restored();
        controller.start(first.clone());
        let deadline = Instant::now() + Duration::from_secs(3);
        while !preview::offscreen_preview_active(hwnd) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(preview::offscreen_preview_still_valid(hwnd, pid));
        first.cancel();
        controller.start(second.clone());
        let exit = |expected: &LiveRequest| {
            let WorkerCommand::LiveExited(req) =
                commands.recv_timeout(Duration::from_secs(4)).unwrap()
            else {
                panic!()
            };
            assert!(expected.same(&req));
            verify_restored();
        };
        exit(&first);
        controller.exited(&first);
        // Consume the first completion only after the replacement has started.
        assert!(matches!(events.recv().unwrap(), WorkerEvent::LiveEnded(r) if first.same(&r)));
        let WorkerEvent::LiveFrame(event) = events.recv_timeout(Duration::from_secs(6)).unwrap()
        else {
            panic!()
        };
        assert!(second.same(&event));
        assert!(!event.take_frame().unwrap().pixels.is_empty());
        second.cancel();
        exit(&second);
        controller.exited(&second);
        assert!(controller.running.is_empty() && controller.waiting.is_empty());
        assert!(
            events
                .try_iter()
                .any(|e| matches!(e, WorkerEvent::LiveEnded(r) if second.same(&r)))
        );
        drop(close);
        owner.join().unwrap();
    }

    #[test]
    fn cancelling_wakes_waiter_and_queued_restart_cannot_overlap_previous_lease() {
        let (ctx, _, _) = fixture();
        let mut controller = Controller::new(ctx);
        let old = LiveRequest::new(LiveKind::Dock, 42, 12);
        let new = LiveRequest::new(LiveKind::Dock, 42, 12);
        let thread_req = old.clone();
        let (ready, started) = bounded(1);
        let (released, done) = bounded(1);
        let handle = std::thread::spawn(move || {
            ready.send(()).unwrap();
            thread_req.wait(Duration::from_secs(10));
            released.send(()).unwrap();
        });
        started.recv_timeout(Duration::from_secs(2)).unwrap();
        controller.running.push((old.clone(), handle));
        controller.start(new.clone());
        assert!(old.stopped());
        assert_eq!(controller.running.len(), 1);
        assert!(controller.waiting[0].same(&new));
        done.recv_timeout(Duration::from_secs(1))
            .expect("stop must interrupt the wait");
        new.cancel();
        controller.exited(&old);
        assert!(controller.waiting.is_empty() && controller.running.is_empty());
    }
}
