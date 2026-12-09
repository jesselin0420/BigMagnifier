// BigMagnifier for GNOME Shell (Ubuntu) — 按住滑鼠右鍵不放叫出放大鏡。
//
// 運作方式：
//  - 每 16ms 讀一次滑鼠狀態；右鍵按住超過設定時間，就顯示放大鏡。
//  - 放大鏡出現時會暫時「接管」滑鼠（跟打開系統選單一樣），
//    所以應用程式剛跳出的右鍵選單會自動關閉，放開右鍵也不會誤點到選單項目。
//  - 放大鏡出現時轉滾輪 = 調整倍率。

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
const RIGHT_BUTTON_MASKS = Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;

function clamp(v, min, max) {
    if (max < min)
        return min;
    return Math.min(Math.max(v, min), max);
}

class MagnifierLens {
    constructor(settings) {
        this._settings = settings;
        this._active = false;
        this._pressStart = 0;
        this._grab = null;
        this._unredirectDisabled = false;
        this._scrollAccum = 0;
        this._labelTimeoutId = 0;

        // 外層：接收滑鼠事件（接管期間）
        this._root = new St.Widget({
            reactive: true,
            visible: false,
            style: 'background-color: black;',
        });

        // 放大畫面：複製整個桌面（Main.uiGroup），再放大、位移
        this._viewport = new St.Widget({clip_to_allocation: true});
        this._clone = new Clutter.Clone({source: Main.uiGroup});
        this._viewport.add_child(this._clone);
        this._root.add_child(this._viewport);

        // 橘色外框
        this._frame = new St.Widget({
            style: 'border: 5px solid rgb(255,140,0); border-radius: 4px;',
        });
        this._root.add_child(this._frame);

        // 倍率提示文字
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

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _tick() {
        const [x, y, mods] = global.get_pointer();
        // GNOME 46 (Wayland) 把右鍵回報成 BUTTON2_MASK、中鍵回報成 BUTTON3_MASK，
        // 其他版本可能相反，所以兩個都接受（按住中鍵也會出現放大鏡）。
        const down = (mods & RIGHT_BUTTON_MASKS) !== 0;
        const now = GLib.get_monotonic_time() / 1000;

        if (this._active) {
            if (down)
                this._update(x, y);
            else
                this._deactivate();
            return;
        }

        if (!down) {
            this._pressStart = 0;
            return;
        }
        if (this._pressStart === 0) {
            this._pressStart = now;
            return;
        }
        if (now - this._pressStart >= this._settings.get_int('hold-ms'))
            this._activate(x, y);
    }

    _activate(x, y) {
        this._active = true;
        this._zoom = clamp(this._settings.get_double('zoom'), MIN_ZOOM, MAX_ZOOM);
        this._scrollAccum = 0;

        this._update(x, y);
        global.stage.set_child_above_sibling(this._root, null);
        this._root.show();

        // 接管滑鼠：關掉應用程式的右鍵選單、讓放開右鍵不會點到東西、讓滾輪只調倍率
        try {
            this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.POPUP});
            if ((this._grab.get_seat_state() & Clutter.GrabState.POINTER) === 0) {
                Main.popModal(this._grab);
                this._grab = null;
            }
        } catch (e) {
            this._grab = null;
        }

        // 全螢幕程式（影片、遊戲）可能繞過合成器，要暫時關掉才放大得到
        this._setUnredirect(false);
    }

    _deactivate() {
        this._active = false;
        this._pressStart = 0;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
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
        if (!this._active)
            return Clutter.EVENT_PROPAGATE;

        // 滾輪每格會同時送出「平滑」和「模擬的單格」兩個事件，只算一個
        const emulated = (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED) !== 0;
        if (event.type() === Clutter.EventType.SCROLL && !emulated) {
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
        // 放大鏡出現期間，所有滑鼠/鍵盤事件都不傳給應用程式
        return Clutter.EVENT_STOP;
    }

    _changeZoom(delta) {
        this._zoom = clamp(this._zoom + delta, MIN_ZOOM, MAX_ZOOM);
        this._settings.set_double('zoom', this._zoom);

        const [x, y] = global.get_pointer();
        this._update(x, y);

        this._label.text = `${Number(this._zoom.toFixed(1))} 倍`;
        this._label.show();
        if (this._labelTimeoutId)
            GLib.source_remove(this._labelTimeoutId);
        this._labelTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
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
        if (this._active)
            this._deactivate();
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._labelTimeoutId) {
            GLib.source_remove(this._labelTimeoutId);
            this._labelTimeoutId = 0;
        }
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
