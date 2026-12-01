#!/usr/bin/env python3
"""NFC 标签（离线版）的窗口程序。

页面和小助手之间的搬运工：页面发来的一行 JSON 原样送进小助手的 Unix socket，
小助手回的每一行原样交给页面。不联网，不开端口，不碰读卡器。
"""
import json
import os
import sys

# 平板实测：GPU 渲染会卡死，所以用 CPU 画；系统 1.5 倍缩放时 Wayland 下要按 2 倍画
# （2560x1600，一帧 240 毫秒），走 X11 是 1280x800，一帧 32 毫秒
os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
os.environ.setdefault("GDK_BACKEND", "x11,wayland")

import gi  # noqa: E402

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
from gi.repository import Gdk, Gio, GLib, Gtk, WebKit  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SOCK = os.environ.get("NFC_AGENT_SOCKET", "/run/nfc-agent/local.sock")
SCHEME = "nfcapp"
RETRY_MS = 1000


class App(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="com.tiandi.NfcOffline")
        self.window = self.view = self.conn = self.out = None
        self.page_ready = False
        self.last_state = None

    # ---------------- 窗口 ----------------
    def do_activate(self):
        if self.window:
            self.window.present()
            return
        data = os.path.join(GLib.get_user_data_dir(), "nfc-offline")
        session = WebKit.NetworkSession.new(data, os.path.join(data, "cache"))
        context = WebKit.WebContext()
        context.register_uri_scheme(SCHEME, self.serve)
        manager = WebKit.UserContentManager()
        manager.connect("script-message-received::nfc", lambda _m, value: self.from_page(value.to_string()))
        manager.register_script_message_handler("nfc", None)
        self.view = WebKit.WebView(web_context=context, network_session=session, user_content_manager=manager)
        settings = self.view.get_settings()
        settings.set_enable_developer_extras(False)
        settings.set_hardware_acceleration_policy(WebKit.HardwareAccelerationPolicy.NEVER)
        self.view.connect("decide-policy", self.only_our_page)
        self.view.connect("context-menu", lambda *_: True)
        self.view.connect("web-process-terminated", lambda *_: self.reload())
        self.window = Gtk.ApplicationWindow(application=self, title="NFC 标签", child=self.view)
        self.window.set_default_size(1280, 768)
        self.window.fullscreen()
        keys = Gtk.EventControllerKey()
        keys.connect("key-pressed", lambda _c, key, *_: key == Gdk.KEY_Escape and (self.quit() or True))
        self.window.add_controller(keys)
        self.window.present()
        self.reload()
        self.connect_agent()

    def reload(self):
        self.page_ready = False
        self.view.load_uri(f"{SCHEME}://app/index.html")

    def serve(self, request):
        with open(os.path.join(HERE, "index.html"), "rb") as f:
            body = f.read()
        request.finish(Gio.MemoryInputStream.new_from_data(body), len(body), "text/html")

    def only_our_page(self, _view, decision, kind):
        if kind in (WebKit.PolicyDecisionType.NAVIGATION_ACTION, WebKit.PolicyDecisionType.NEW_WINDOW_ACTION):
            uri = decision.get_navigation_action().get_request().get_uri() or ""
            if not uri.startswith(f"{SCHEME}://app/"):
                decision.ignore()
                return True
        return False

    # ---------------- 页面 ----------------
    def call(self, function, value):
        if self.page_ready:
            script = f"window.nfcHost&&window.nfcHost.{function}({json.dumps(value)})"
            self.view.evaluate_javascript(script, -1, None, None, None, None)

    def from_page(self, text):
        try:
            op = json.loads(text).get("op")
        except (ValueError, AttributeError):
            return
        if op == "quit":
            self.quit()
        elif op == "ready":
            self.page_ready = True
            self.call("link", self.out is not None)
            if self.out and self.last_state:
                self.call("receive", self.last_state)
        elif self.out:
            try:
                self.out.write_all((text + "\n").encode(), None)
            except GLib.Error:
                self.lost()

    # ---------------- 小助手 ----------------
    def connect_agent(self):
        client = Gio.SocketClient()
        client.connect_async(Gio.UnixSocketAddress.new(SOCK), None, self.connected)
        return False

    def connected(self, client, result):
        try:
            self.conn = client.connect_finish(result)
        except GLib.Error:
            GLib.timeout_add(RETRY_MS, self.connect_agent)
            return
        self.out = self.conn.get_output_stream()
        self.call("link", True)
        self.read(Gio.DataInputStream.new(self.conn.get_input_stream()))

    def read(self, stream):
        stream.read_line_async(GLib.PRIORITY_DEFAULT, None, self.got_line)

    def got_line(self, stream, result):
        try:
            line, _ = stream.read_line_finish_utf8(result)
        except GLib.Error:
            line = None
        if line is None:
            self.lost()
            return
        if line.startswith('{"ev":"state"'):
            self.last_state = line
        self.call("receive", line)
        self.read(stream)

    def lost(self):
        if self.conn is None:
            return
        try:
            self.conn.close(None)
        except GLib.Error:
            pass
        self.conn = self.out = self.last_state = None
        self.call("link", False)
        GLib.timeout_add(RETRY_MS, self.connect_agent)


if __name__ == "__main__":
    GLib.set_prgname("com.tiandi.NfcOffline")      # 任务栏按它找图标
    sys.exit(App().run(None))
