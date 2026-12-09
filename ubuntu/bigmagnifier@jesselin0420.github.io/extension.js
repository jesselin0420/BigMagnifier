// BigMagnifier for GNOME Shell (Ubuntu) — 按住滑鼠右鍵不放叫出放大鏡。
//
// 用法：
//  - 按住右鍵不放          → 放大鏡出現（暫時）
//  - 按住時轉滾輪          → 調整倍率
//  - 按住時按空白鍵        → 固定（外框變綠）；放開右鍵後放大鏡留著、跟著滑鼠，可以正常點選打字
//  - 固定時再長按右鍵放開  → 關閉
//
// 運作方式：
//  - 每 16ms 讀一次滑鼠狀態（GNOME 不讓擴充功能事先攔截應用程式的滑鼠事件）。
//  - 應用程式在右鍵「按下」時就會跳出選單；放大鏡出現時若偵測到剛跳出的選單，
//    會送一個 Esc 把它關掉，然後暫時接管滑鼠，放開右鍵也不會點到東西。

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const POLL_MS = 16;
const MIN_ZOOM = 1.5;
const MAX_ZOOM = 8;
const ZOOM_STEP = 0.5;
const WIDTH_FRACTIONS = [0.30, 0.45, 0.65]; // 小／中／大：鏡片寬度佔螢幕寬度的比例
const HEIGHT_RATIO = 0.4;
// GNOME 46 (Wayland) 把右鍵回報成 BUTTON2_MASK、中鍵回報成 BUTTON3_MASK，
// 其他版本可能相反，所以兩個都接受（按住中鍵也會出現放大鏡）。
const RIGHT_BUTTON_MASKS = Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;
const KEY_ESC = 1;          // Linux evdev 鍵碼
const ESC_SETTLE_MS = 80;   // 送出 Esc 後等選單關掉，再接管滑鼠

const FRAME_TEMP = 'border: 5px solid rgb(255,140,0); border-radius: 4px;';
const FRAME_PINNED = 'border: 6px solid rgb(0,200,83); border-radius: 4px;';

const POPUP_TYPES = [Meta.WindowType.POPUP_MENU, Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.MENU];

function clamp(v, min, max) {
    if (max < min)
        return min;
    return Math.min(Math.max(v, min), max);
}

class MagnifierLens {
    constructor(settings) {
        this._settings = settings;
        this._state = 'idle';           // idle | temp（按住右鍵中） | pinned（固定）
        this._pinRequested = false;
        this._pressStart = 0;
        this._recentPopups = [];        // 最近跳出來的選單 {win, t}
        this._grab = null;
        this._grabTimeoutId = 0;
        this._unredirectDisabled = false;
        this._scrollAccum = 0;
        this._labelTimeoutId = 0;
        this._zoom = clamp(settings.get_double('zoom'), MIN_ZOOM, MAX_ZOOM);

        const seat = Clutter.get_default_backend().get_default_seat();
        this._vkbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);

        // 外層
        this._root = new St.Widget({
            reactive: false,
            visible: false,
            style: 'background-color: black;',
        });

        // 放大畫面：複製整個桌面（Main.uiGroup），再放大、位移
        this._viewport = new St.Widget({clip_to_allocation: true});
        this._clone = new Clutter.Clone({source: Main.uiGroup});
        this._viewport.add_child(this._clone);
        this._root.add_child(this._viewport);

        // 外框：橘色＝暫時，綠色＝固定
        this._frame = new St.Widget({style: FRAME_TEMP});
        this._root.add_child(this._frame);

        // 提示文字
        this._label = new St.Label({
            style: 'font-size: 28px; font-weight: bold; color: #ffeb3b;' +
                   'background-color: rgba(0,0,0,0.85); padding: 6px 16px; border-radius: 8px;',
            visible: false,
            x: 16,
            y: 16,
        });
        this._root.add_child(this._label);

        // 放在 stage 上（不放在 uiGroup 裡，否則會複製到自己）
        global.stage.add_child(this._root);

        this._root.connect('captured-event', (_actor, event) => this._onEvent(event));

        this._windowCreatedId = global.display.connect('window-created', (_display, win) => {
            // 選單可能比我們偵測到「右鍵按下」還早出現，所以一律記下出現時間
            if (POPUP_TYPES.includes(win.get_window_type())) {
                const now = GLib.get_monotonic_time() / 1000;
                this._recentPopups = this._recentPopups.filter(p => now - p.t < 3000);
                this._recentPopups.push({win, t: now});
            }
        });

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _tick() {
        const [x, y, mods] = global.get_pointer();
        const down = (mods & RIGHT_BUTTON_MASKS) !== 0;
        const now = GLib.get_monotonic_time() / 1000;

        if (this._state === 'temp') {
            if (down)
                this._update(x, y);
            else
                this._endTemp();
            return;
        }

        if (this._state === 'pinned')
            this._update(x, y);

        // 偵測長按右鍵（idle 或 pinned 時）
        if (!down) {
            this._pressStart = 0;
            return;
        }
        if (this._pressStart === 0) {
            // 輪詢有延遲，把按下時間往前抓一點
            this._pressStart = now - POLL_MS;
            return;
        }
        if (now - this._pressStart >= this._settings.get_int('hold-ms'))
            this._beginTemp(x, y);
    }

    // ── 按住右鍵：暫時放大 ──
    _beginTemp(x, y) {
        this._state = 'temp';
        this._pinRequested = false;
        this._scrollAccum = 0;
        this._frame.style = FRAME_TEMP;
        this._root.reactive = true;

        this._update(x, y);
        global.stage.set_child_above_sibling(this._root, null);
        this._root.show();
        this._setUnredirect(false);

        // 關掉剛剛因為右鍵跳出來的選單（送 Esc，跟使用者自己按 Esc 一樣）
        const since = this._pressStart - POLL_MS - 50;
        const popups = this._recentPopups.filter(p => p.t >= since && p.win.get_compositor_private() !== null);
        this._recentPopups = [];
        if (popups.length > 0) {
            const t = GLib.get_monotonic_time();
            this._vkbd.notify_key(t, KEY_ESC, Clutter.KeyState.PRESSED);
            this._vkbd.notify_key(t + 1000, KEY_ESC, Clutter.KeyState.RELEASED);
            this._grabTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ESC_SETTLE_MS, () => {
                this._grabTimeoutId = 0;
                if (this._state === 'temp')
                    this._takeGrab();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._takeGrab();
        }
    }

    _takeGrab() {
        // 接管滑鼠鍵盤：放開右鍵不會點到東西、滾輪只調倍率、空白鍵切換固定
        try {
            this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.POPUP});
            if ((this._grab.get_seat_state() & Clutter.GrabState.POINTER) === 0) {
                Main.popModal(this._grab);
                this._grab = null;
            }
        } catch (e) {
            this._grab = null;
        }
    }

    _releaseGrab() {
        if (this._grabTimeoutId) {
            GLib.source_remove(this._grabTimeoutId);
            this._grabTimeoutId = 0;
        }
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
    }

    _endTemp() {
        this._releaseGrab();
        this._pressStart = 0;
        this._root.reactive = false;

        if (this._pinRequested) {
            // 固定：放大鏡留著，滑鼠和鍵盤都照常操作底下的程式
            this._state = 'pinned';
            this._frame.style = FRAME_PINNED;
            this._showLabel('已固定｜長按右鍵關閉', 2500);
        } else {
            this._hide();
        }
    }

    _hide() {
        this._state = 'idle';
        this._root.hide();
        this._label.hide();
        this._setUnredirect(true);
    }

    _update(x, y) {
        const m = this._monitorAt(x, y);
        const w = Math.round(m.width * WIDTH_FRACTIONS[this._sizeIndex()]);
        const h = Math.round(w * HEIGHT_RATIO);
        const z = this._zoom;

        // 要放大的原始範圍（以滑鼠為中心）
        const sw = w / z;
        const sh = h / z;
        const sx = clamp(x - sw / 2, m.x, m.x + m.width - sw);
        const sy = clamp(y - sh / 2, m.y, m.y + m.height - sh);

        // 鏡片蓋在滑鼠上
        const lx = clamp(Math.round(x - w / 2), m.x, m.x + m.width - w);
        const ly = clamp(Math.round(y - h / 2), m.y, m.y + m.height - h);

        this._root.set_position(lx, ly);
        this._root.set_size(w, h);
        this._viewport.set_size(w, h);
        this._frame.set_size(w, h);

        this._clone.set_scale(z, z);
        this._clone.set_position(Math.round(-sx * z), Math.round(-sy * z));
    }

    _sizeIndex() {
        const i = this._settings.get_uint('lens-size');
        return i < WIDTH_FRACTIONS.length ? i : 1;
    }

    _monitorAt(x, y) {
        for (const m of Main.layoutManager.monitors) {
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _onEvent(event) {
        if (this._state !== 'temp')
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();

        // 按住右鍵時按空白鍵 → 切換「固定」（按著不放的自動重複不算）
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_space) {
            if (event.get_flags() & Clutter.EventFlags.FLAG_REPEATED)
                return Clutter.EVENT_STOP;
            this._pinRequested = !this._pinRequested;
            this._frame.style = this._pinRequested ? FRAME_PINNED : FRAME_TEMP;
            this._showLabel(this._pinRequested ? '固定' : '取消固定', 1200);
            return Clutter.EVENT_STOP;
        }

        // 滾輪每格會同時送出「平滑」和「模擬的單格」兩個事件，只算一個
        const emulated = (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED) !== 0;
        if (type === Clutter.EventType.SCROLL && !emulated) {
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.UP) {
                this._changeZoom(ZOOM_STEP);
            } else if (dir === Clutter.ScrollDirection.DOWN) {
                this._changeZoom(-ZOOM_STEP);
            } else if (dir === Clutter.ScrollDirection.SMOOTH) {
                // 觸控板或高解析滾輪
                const [, dy] = event.get_scroll_delta();
                this._scrollAccum += dy;
                while (this._scrollAccum <= -1) {
                    this._changeZoom(ZOOM_STEP);
                    this._scrollAccum += 1;
                }
                while (this._scrollAccum >= 1) {
                    this._changeZoom(-ZOOM_STEP);
                    this._scrollAccum -= 1;
                }
            }
        }
        // 按住右鍵期間，所有滑鼠/鍵盤事件都不傳給應用程式
        return Clutter.EVENT_STOP;
    }

    _changeZoom(delta) {
        this._zoom = clamp(this._zoom + delta, MIN_ZOOM, MAX_ZOOM);
        this._settings.set_double('zoom', this._zoom);

        const [x, y] = global.get_pointer();
        this._update(x, y);
        this._showLabel(`${Number(this._zoom.toFixed(1))} 倍`, 1200);
    }

    _showLabel(text, ms) {
        this._label.text = text;
        this._label.show();
        if (this._labelTimeoutId)
            GLib.source_remove(this._labelTimeoutId);
        this._labelTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._label.hide();
            this._labelTimeoutId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _setUnredirect(enable) {
        if (!enable === this._unredirectDisabled)
            return;
        this._unredirectDisabled = !enable;
        try {
            if (global.compositor && global.compositor.disable_unredirect) {
                if (enable)
                    global.compositor.enable_unredirect();
                else
                    global.compositor.disable_unredirect();
                return;
            }
        } catch (e) {}
        try {
            if (enable)
                Meta.enable_unredirect_for_display(global.display);
            else
                Meta.disable_unredirect_for_display(global.display);
        } catch (e) {}
    }

    destroy() {
        this._releaseGrab();
        if (this._state !== 'idle')
            this._hide();
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._labelTimeoutId) {
            GLib.source_remove(this._labelTimeoutId);
            this._labelTimeoutId = 0;
        }
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }
        this._vkbd = null;
        this._root.destroy();
        this._root = null;
    }
}

export default class BigMagnifierExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._lens = new MagnifierLens(this._settings);
    }

    disable() {
        this._lens.destroy();
        this._lens = null;
        this._settings = null;
    }
}
