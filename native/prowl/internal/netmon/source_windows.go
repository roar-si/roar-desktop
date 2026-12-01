//go:build windows

package netmon

import (
	"context"
	"fmt"
	"log/slog"
	"runtime"
	"sync"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The Windows source watches two things: the IP Helper's change
// notifications, which fire in kernel context for every interface and route
// change the system makes, and the window station's power broadcasts, which
// carry suspend and resume. Both are plain system calls — no cgo, no driver —
// which is what lets this package build for every target the module ships.

var (
	iphlpapi                    = windows.NewLazySystemDLL("iphlpapi.dll")
	procNotifyIpInterfaceChange = iphlpapi.NewProc("NotifyIpInterfaceChange")
	procNotifyRouteChange2      = iphlpapi.NewProc("NotifyRouteChange2")
	procCancelMibChangeNotify2  = iphlpapi.NewProc("CancelMibChangeNotify2")
)

// afUnspec asks the notifications for both address families. The IP Helper
// takes the socket namespace's AF_UNSPEC, which on Windows is zero.
const afUnspec = 0

// windowsSource watches the IP Helper's change notifications and the power
// broadcasts.
type windowsSource struct {
	events      chan Event
	done        chan struct{}
	closed      sync.Once
	wg          sync.WaitGroup
	ifaceHandle uintptr
	routeHandle uintptr
	// notifyContext is the registration handle the callbacks resolve the
	// source by.
	notifyContext uintptr
	// powerThread is the message window's thread, written by the window
	// goroutine once the window exists and read by Close. Atomic because the
	// two need not synchronise.
	powerThread atomic.Uintptr
	dropped     atomic.Int64
}

// newSource registers both change notifications and starts the power window.
// The notification handles are cancelled on failure, so a half-registered
// source is never returned.
func newSource() (Source, error) {
	s := &windowsSource{
		events: make(chan Event, 64),
		done:   make(chan struct{}),
	}
	ifaceCallback := windows.NewCallback(interfaceChangeCallback)
	routeCallback := windows.NewCallback(routeChangeCallback)
	s.notifyContext = s.register()
	r1, _, _ := procNotifyIpInterfaceChange.Call(
		uintptr(afUnspec), ifaceCallback, s.notifyContext, 0,
		uintptr(unsafe.Pointer(&s.ifaceHandle)))
	if r1 != 0 {
		return nil, fmt.Errorf("netmon: registering the interface change notification: %w", windows.Errno(r1))
	}
	r1, _, _ = procNotifyRouteChange2.Call(
		uintptr(afUnspec), routeCallback, s.notifyContext, 0,
		uintptr(unsafe.Pointer(&s.routeHandle)))
	if r1 != 0 {
		procCancelMibChangeNotify2.Call(s.ifaceHandle)
		return nil, fmt.Errorf("netmon: registering the route change notification: %w", windows.Errno(r1))
	}
	s.wg.Add(1)
	go s.runPower()
	return s, nil
}

// Events streams the notification callbacks' events.
func (s *windowsSource) Events(context.Context) <-chan Event { return s.events }

// Close cancels the notifications and stops the power window. It is
// idempotent, and it does not wait for the window thread: PostThreadMessage
// has delivered the quit, and the thread destroys its own window.
func (s *windowsSource) Close() error {
	s.closed.Do(func() {
		close(s.done)
		if s.ifaceHandle != 0 {
			procCancelMibChangeNotify2.Call(s.ifaceHandle)
		}
		if s.routeHandle != 0 {
			procCancelMibChangeNotify2.Call(s.routeHandle)
		}
		if s.notifyContext != 0 {
			s.unregister(s.notifyContext)
		}
		if thread := s.powerThread.Load(); thread != 0 {
			procPostThreadMessageW.Call(thread, wmQuit, 0, 0)
		}
	})
	return nil
}

// deliver hands an event to the monitor, or counts the drop when nobody is
// keeping up. The callbacks run on system threads and must never block on a
// Go channel.
func (s *windowsSource) deliver(event Event) {
	select {
	case <-s.done:
		return
	default:
	}
	select {
	case s.events <- event:
	default:
		s.dropped.Add(1)
	}
}

// The callbacks run on system threads and receive back the context the
// registration was given. The context is a handle from a registry rather
// than a bare pointer, so no uintptr is ever turned back into a
// unsafe.Pointer — what vet would rightly call a misuse.

var (
	notifySourcesMu   sync.Mutex
	notifySources     = map[uintptr]*windowsSource{}
	notifySourcesNext uintptr
)

// register hands the source a handle the callbacks can resolve it by.
func (s *windowsSource) register() uintptr {
	notifySourcesMu.Lock()
	defer notifySourcesMu.Unlock()
	notifySourcesNext++
	notifySources[notifySourcesNext] = s
	return notifySourcesNext
}

// unregister retires a handle; its callbacks are cancelled with it.
func (s *windowsSource) unregister(handle uintptr) {
	notifySourcesMu.Lock()
	defer notifySourcesMu.Unlock()
	delete(notifySources, handle)
}

// notifySource resolves a registration handle, nil when it is retired.
func notifySource(handle uintptr) *windowsSource {
	notifySourcesMu.Lock()
	defer notifySourcesMu.Unlock()
	return notifySources[handle]
}

// interfaceChangeCallback is the IP Helper's interface notification. The row
// it carries names an interface by index and LUID only; resolving the friendly
// name would need another call per event for a reason string, so the event
// says what happened and the monitor's classification reads the table.
func interfaceChangeCallback(context, _, _ uintptr) uintptr {
	if s := notifySource(context); s != nil {
		s.deliver(Event{Kind: KindInterface, Reason: "an interface changed"})
	}
	return 0
}

// routeChangeCallback is the IP Helper's route notification.
func routeChangeCallback(context, _, _ uintptr) uintptr {
	if s := notifySource(context); s != nil {
		s.deliver(Event{Kind: KindRoute, Reason: "the routing table changed"})
	}
	return 0
}

/* ───────────── Power broadcasts ───────────── */

// Suspend and resume arrive as WM_POWERBROADCAST on a window. The window is a
// message-only window on its own thread: no taskbar entry, no visibility, and
// a message loop that is the thread's whole job. This is the one mechanism
// that reports both transitions by name without a driver.

const (
	wmPowerBroadcast      = 0x0218
	pbtApmSuspend         = 4
	pbtApmResumeAutomatic = 18
	pbtApmResumeSuspend   = 7
	// hwndMessage is the message-only parent: (HWND)-3.
	hwndMessage = ^uintptr(2)
	wmQuit      = 0x0012
)

// powerEvent maps a window message to the monitor kind it carries, if any.
// It is pure so the mapping is pinned by test without a suspended machine.
func powerEvent(msg, wParam uintptr) (Kind, bool) {
	if msg != wmPowerBroadcast {
		return KindInterface, false
	}
	switch wParam {
	case pbtApmSuspend:
		return KindSleep, true
	case pbtApmResumeAutomatic, pbtApmResumeSuspend:
		return KindWake, true
	default:
		return KindInterface, false
	}
}

// runPower owns the power window's thread: it creates a message-only window,
// pumps its messages until quit, and delivers the power transitions it
// receives. The thread is locked to the OS because a message loop and its
// window belong together.
func (s *windowsSource) runPower() {
	defer s.wg.Done()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	window, err := newPowerWindow(s)
	if err != nil {
		// A desktop the window cannot be created on — a service session
		// window station in an unusual state — costs the sleep/wake
		// reactions, not the watcher. The gap is in the log, not hidden.
		slog.Warn("netmon: the power notification window could not be created; suspend and resume will not be watched", "error", err)
		return
	}
	s.powerThread.Store(window.thread)
	window.pump()
}

// The user32 surface the power window needs. x/sys carries handles but not
// the window-creation calls, so they are bound directly.
var (
	user32                 = windows.NewLazySystemDLL("user32.dll")
	procRegisterClassW     = user32.NewProc("RegisterClassW")
	procCreateWindowExW    = user32.NewProc("CreateWindowExW")
	procDefWindowProcW     = user32.NewProc("DefWindowProcW")
	procGetMessageW        = user32.NewProc("GetMessageW")
	procDispatchMessageW   = user32.NewProc("DispatchMessageW")
	procDestroyWindow      = user32.NewProc("DestroyWindow")
	procPostThreadMessageW = user32.NewProc("PostThreadMessageW")

	kernel32               = windows.NewLazySystemDLL("kernel32.dll")
	procGetCurrentThreadId = kernel32.NewProc("GetCurrentThreadId")
)

// wndClassW mirrors the system's WNDCLASSW. The layout is the platform's; the
// fields that matter are the class name and the window procedure.
type wndClassW struct {
	style      uint32
	wndProc    uintptr
	clsExtra   int32
	wndExtra   int32
	instance   uintptr
	icon       uintptr
	cursor     uintptr
	background uintptr
	menuName   *uint16
	className  *uint16
}

// msgW mirrors the system's MSG.
type msgW struct {
	hwnd    uintptr
	message uint32
	// The platform pads here on 64-bit; the anonymous padding is spelled out
	// so the layout is never the compiler's guess.
	_pad     [4]byte
	wParam   uintptr
	lParam   uintptr
	time     uint32
	_padTime [4]byte
	point    struct{ x, y int32 }
}

// powerWindow is one message-only window and the thread that pumps it.
type powerWindow struct {
	hwnd   uintptr
	thread uintptr
}

// windowSinks maps a power window's handle to the source its events go to.
// The window procedure is a plain function — syscall callbacks cannot close
// over state — so the handle is the key back to the source.
var windowSinks sync.Map // uintptr -> *windowsSource

// powerClassName is the window class the daemon registers once per process.
var powerClassName, _ = windows.UTF16PtrFromString("RoarProwlNetmonPower")

// registerPowerClass registers the power window's class once per process.
var registerPowerClass = sync.OnceValue(func() bool {
	class := &wndClassW{
		wndProc:   windows.NewCallback(powerWndProc),
		className: powerClassName,
	}
	r1, _, _ := procRegisterClassW.Call(uintptr(unsafe.Pointer(class)))
	return r1 != 0
})

// newPowerWindow creates the message-only window and remembers its thread.
func newPowerWindow(sink *windowsSource) (*powerWindow, error) {
	if !registerPowerClass() {
		return nil, fmt.Errorf("netmon: registering the power window class: %w", windows.GetLastError())
	}
	hwnd, _, _ := procCreateWindowExW.Call(
		0, // no extended style
		uintptr(unsafe.Pointer(powerClassName)),
		0, // no title
		0, // no style
		0, 0, 0, 0,
		hwndMessage, // message-only parent
		0,           // no menu
		0,           // this module
		0)           // no creation parameter
	if hwnd == 0 {
		return nil, fmt.Errorf("netmon: creating the power window: %w", windows.GetLastError())
	}
	thread, _, _ := procGetCurrentThreadId.Call()
	windowSinks.Store(hwnd, sink)
	return &powerWindow{hwnd: hwnd, thread: thread}, nil
}

// pump runs the message loop until the thread is told to quit, then destroys
// the window. DestroyWindow belongs to the window's own thread, which is why
// Close only posts the quit.
func (w *powerWindow) pump() {
	defer procDestroyWindow.Call(w.hwnd)
	var message msgW
	for {
		r1, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		switch r1 {
		case 0, ^uintptr(0):
			windowSinks.Delete(w.hwnd)
			return
		}
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&message)))
	}
}

// powerWndProc is the power window's procedure. It answers the power
// broadcasts and hands everything else to the system.
func powerWndProc(hwnd uintptr, msg uint32, wParam uintptr, lParam uintptr) uintptr {
	if kind, ok := powerEvent(uintptr(msg), wParam); ok {
		if sink, loaded := windowSinks.Load(hwnd); loaded {
			sink.(*windowsSource).deliver(Event{Kind: kind, Reason: powerReason(kind)})
		}
		return 1
	}
	r1, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return r1
}

// powerReason words a power event for the diagnostics.
func powerReason(kind Kind) string {
	if kind == KindSleep {
		return "the machine is going to sleep"
	}
	return "the machine woke from sleep"
}
