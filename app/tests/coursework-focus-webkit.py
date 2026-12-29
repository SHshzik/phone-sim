import argparse
import json
import sys
import ctypes as C
from pathlib import Path
import gi
gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
gi.require_foreign("cairo")
from gi.repository import GLib, Gtk, WebKit2

# Requires an X11 display with XTest and the Vite server running with PHONESIM_PACKAGE=game-coursework.

parser = argparse.ArgumentParser(description="Run the coursework focus regression using native X11 input.")
parser.add_argument("width", type=int)
parser.add_argument("height", type=int)
parser.add_argument("screenshots", type=Path)
parser.add_argument("--url", default="http://127.0.0.1:1420/tests/coursework-focus.html")
args = parser.parse_args()
width, height = args.width, args.height
args.screenshots.mkdir(parents=True, exist_ok=True)
window = Gtk.Window()
window.set_default_size(width, height)
view = WebKit2.WebView.new_with_context(WebKit2.WebContext.new_ephemeral())
window.add(view)
x11 = C.CDLL("libX11.so.6")
xtest = C.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype = C.c_void_p
display = C.c_void_p(x11.XOpenDisplay(None))
assert display.value, "An X11 display is required"
status = 1

def evaluate(script, action):
    def done(widget, task):
        try:
            action(json.loads(widget.evaluate_javascript_finish(task).to_string()))
        except Exception as error:
            finish(str(error))
    view.evaluate_javascript("JSON.stringify((() => {" + script + "})())", -1, None, None, None, done)

def wait(script, action, attempts=100):
    def receive(value):
        if value:
            action(value)
        elif attempts:
            GLib.timeout_add(75, lambda: wait(script, action, attempts-1))
        else:
            finish("Timeout: " + script)
    evaluate(script, receive)

def click(selector, action):
    def send(point):
        _, x, y = view.get_window().get_origin()
        xtest.XTestFakeMotionEvent(display, 0, x + point[0], y + point[1], 0)
        xtest.XTestFakeButtonEvent(display, 1, 1, 0)
        xtest.XTestFakeButtonEvent(display, 1, 0, 0)
        x11.XFlush(display)
        GLib.timeout_add(150, action)
    wait(f"""const el = document.querySelector({json.dumps(selector)});
             if (!el) return false;
             el.scrollIntoView({{block:"nearest"}});
             const r = el.getBoundingClientRect();
             return [Math.floor(r.x + r.width / 2), Math.floor(r.y + r.height / 2)];""", send)

def key(symbol, action, shift=False):
    keycode = x11.XKeysymToKeycode(display, symbol)
    shift_code = x11.XKeysymToKeycode(display, 0xffe1)
    if shift:
        xtest.XTestFakeKeyEvent(display, shift_code, 1, 0)
    xtest.XTestFakeKeyEvent(display, keycode, 1, 0)
    xtest.XTestFakeKeyEvent(display, keycode, 0, 0)
    if shift:
        xtest.XTestFakeKeyEvent(display, shift_code, 0, 0)
    x11.XFlush(display)
    GLib.timeout_add(150, action)

def focus(selector, visible, proceed):
    def verify(state):
        assert state == [True, visible, True], (selector, visible, state)
        print(f"Focus {selector}: {state}", flush=True)
        proceed()
    evaluate(f"""const active = document.activeElement;
      const style = getComputedStyle(active);
      const outlined = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
      const phone = document.querySelector('.game-phone');
      const pointer = phone.hasAttribute('data-pointer-focus');
      const geometry = () => {{
        const {{ x, y, width, height }} = active.getBoundingClientRect();
        return JSON.stringify([x, y, width, height, style.border, style.boxShadow]);
      }};
      const before = geometry();
      phone.toggleAttribute('data-pointer-focus', !pointer);
      const after = geometry();
      phone.toggleAttribute('data-pointer-focus', pointer);
      return [active.matches({json.dumps(selector)}), outlined, before === after];""", verify)

def snapshot(stage, proceed):
    def done(widget, task):
        try:
            path = args.screenshots / f"after-{width}x{height}-{stage}.png"
            view.get_snapshot_finish(task).write_to_png(str(path))
            proceed()
        except Exception as error:
            finish(str(error))
    def report(info):
        print(stage, info, flush=True)
        view.get_snapshot(WebKit2.SnapshotRegion.VISIBLE, WebKit2.SnapshotOptions.NONE, None, done)
    evaluate("""const a=document.activeElement, s=getComputedStyle(a);
      return [a.className,a.textContent.slice(0,40),a.matches(':focus-visible'),s.outlineStyle,s.outlineWidth,s.borderColor,s.boxShadow];""", report)

def settings():
    def check_controls():
        wait("""const selected = document.querySelector('.game-settings input[type=radio]:checked');
                const disabled = document.querySelector('.game-save-actions button:disabled');
                return Boolean(selected && disabled);""",
             lambda _: click(".game-settings-row input[type=checkbox]", lambda:
                 focus(".game-settings-row input:checked", False, lambda:
                     click(".game-save-actions button:not(:disabled)", lambda:
                         wait("return !!document.querySelector('.game-save-slot[data-state=saved]')",
                              lambda _: finish("Coursework focus checks passed", True))))))
    click(".game-home-button", lambda: click(".game-app-tile:last-child", check_controls))

def tap_viewer():
    # XTest supplies native mouse and keyboard events. Simulate the touch
    # pointer event at the DOM boundary to exercise the touch modality.
    selector = ".game-chat-history .game-media-button"
    evaluate(f"""const opener = document.querySelector({json.dumps(selector)});
                 opener.dispatchEvent(new PointerEvent("pointerdown", {{
                   bubbles: true, isPrimary: true, pointerType: "touch"
                 }}));
                 opener.click();
                 return true;""",
             lambda _: wait("return !!document.querySelector('.game-viewer:modal')", lambda _:
                 focus(".game-viewer-header button", False, lambda:
                     click(".game-viewer-header button", lambda: focus(selector, False, settings)))))

def keyboard_viewer():
    focus(".game-viewer-header button", True, lambda:
        snapshot("viewer-keyboard", lambda: key(0x20, lambda:
            focus(".game-chat-history .game-media-button", True, lambda:
                snapshot("returned-keyboard", enter_and_escape)))))

def enter_and_escape():
    opener = ".game-chat-history .game-media-button"
    close = ".game-viewer-header button"

    def reopen():
        key(0xff0d, lambda: focus(close, True, lambda:
            key(0xff1b, lambda: focus(opener, True, tap_viewer))))

    key(0xff0d, lambda: focus(close, True, lambda:
        key(0xff0d, lambda: focus(opener, True, reopen))))

def keyboard_navigation():
    focus(".game-chat-history .game-media-button", False, lambda:
        snapshot("returned-pointer", lambda: key(0xff09, lambda:
            focus("button", True, lambda: key(0xff09, lambda:
                focus(".game-chat-history .game-media-button", True, lambda:
                    key(0xff0d, keyboard_viewer)), shift=True)))))

def pointer_viewer():
    focus(".game-viewer-header button", False, lambda:
        snapshot("viewer-pointer", lambda: click(".game-viewer-header button", keyboard_navigation)))

def step():
    wait("""return document.querySelector('.game-chat-history .game-media-button') ? 'photo'
              : document.querySelector('.game-replies button') ? 'reply' : false""",
         lambda what: click(".game-replies button", step) if what == "reply" else
           click(".game-chat-history .game-media-button", pointer_viewer))

def finish(message, passed=False):
    global status
    print(message, flush=True)
    status = 0 if passed else 1
    Gtk.main_quit()
    return False

window.show_all()
view.grab_focus()
view.load_uri(args.url)

def start(_):
    click(".game-app-tile", lambda: click(".game-chat-list button", step))

wait(f"return !!document.querySelector('.game-app-tile') && innerWidth === {width} && innerHeight === {height}", start)
GLib.timeout_add_seconds(45, finish, "Timeout")
Gtk.main()
sys.exit(status)
