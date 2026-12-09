// BigMagnifier for GNOME Shell (Ubuntu) — 按住滑鼠右鍵不放叫出放大鏡。
//
// 用法：
//  - 按住右鍵不放          → 放大鏡出現，跟著滑鼠
//  - 按住時按 ↑↓ 或 +−    → 調整倍率（Ubuntu 按住右鍵時滾輪會捲動底下的頁面）
//  - 按住時按空白鍵        → 固定：放大鏡停在原地，一直放大那一塊區域（外框變綠）
//  - 固定時再長按右鍵      → 放大鏡又跟著滑鼠；放開就關閉（長按時再按空白鍵＝固定到新位置）
//  - 固定時游標移進放大鏡  → 游標照「放大後的座標」操作（點擊、選取都作用在看到的地方）
//  - 固定時拖拉上方的把手  → 移動放大鏡（放大的區域不變）
//  - 按住右鍵時點左鍵      → 照常點擊底下的程式
//
// 為什麼按住右鍵時不接管滑鼠：Wayland 在按鍵按住時會把滑鼠綁定在收到按下的程式上，
// 一旦被接管打斷，放開前那個程式都收不到滑鼠事件，左鍵就不能用了。所以改用
// 「只在按住右鍵時」攔截幾個鍵盤按鍵（空白鍵、↑↓、+−）。
//  - 頂端列的放大鏡圖示    → 倍率、大小、形狀（方形／圓形／自定義：用滑鼠拖拉）、外框顏色、關閉固定的放大鏡
//
// 運作方式：
//  - 每 16ms 讀一次滑鼠狀態（GNOME 不讓擴充功能事先攔截應用程式的滑鼠事件）。
//  - 應用程式在右鍵「按下」時就會跳出選單；放大鏡出現時若偵測到剛跳出的選單，
//    會送一個 Esc 把它關掉。

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const POLL_MS = 16;
const FOLLOW_TIMEOUT_MS = 3000;  // 追蹤程式多久沒消息就收起放大鏡
const MIN_ZOOM = 1.5;
const MAX_ZOOM = 8;
const ZOOM_STEP = 0.5;
const ZOOM_CHOICES = [1.5, 2, 2.5, 3, 4, 5, 6];
const SIZE_NAMES = ['小', '中', '大'];
const MIN_DRAG_PX = 40;
const SHAPE_NAMES = ['方形', '圓形', '自定義（拖拉）…'];
const SHAPE_CIRCLE = 1;
const SHAPE_CUSTOM = 2;     // 自定義：用滑鼠拖拉出來的方框大小
const WIDTH_FRACTIONS = [0.30, 0.45, 0.65]; // 方形：寬度佔螢幕寬度的比例
const HEIGHT_RATIO = 0.4;                   // 方形：高度 = 寬度 × 0.4
const CIRCLE_RATIO = 0.6;                   // 圓形：直徑 = 方形寬度 × 0.6
// GNOME 46 (Wayland) 把右鍵回報成 BUTTON2_MASK、中鍵回報成 BUTTON3_MASK，
// 其他版本可能相反，所以兩個都接受（按住中鍵也會出現放大鏡）。
const RIGHT_BUTTON_MASKS = Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK;
const KEY_ESC = 1;          // Linux evdev 鍵碼
// 按住右鍵時才攔截的按鍵
const HOLD_KEYS = [
    ['space', 'pin'],
    ['Up', 'in'], ['plus', 'in'], ['equal', 'in'], ['KP_Add', 'in'],
    ['Down', 'out'], ['minus', 'out'], ['KP_Subtract', 'out'],
];

// 外框顏色（null＝透明，沒有外框）；固定時一律用綠色，透明除外
const BORDER_COLORS = [
    ['橘色', [1.0, 140 / 255, 0.0]],
    ['紅色', [0.9, 0.1, 0.1]],
    ['藍色', [0.1, 0.45, 1.0]],
    ['黃色', [1.0, 0.85, 0.0]],
    ['白色', [1.0, 1.0, 1.0]],
    ['黑色', [0.0, 0.0, 0.0]],
    ['透明（無外框）', null],
];
const COLOR_PINNED = [0.0, 200 / 255, 83 / 255]; // 綠色＝固定
const BORDER_PX = 6;

const POPUP_TYPES = [Meta.WindowType.POPUP_MENU, Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.MENU];
const SNIPPET_HOOK = Shell.SnippetHook.FRAGMENT;

function clamp(v, min, max) {
    if (max < min)
        return min;
    return Math.min(Math.max(v, min), max);
}

function cssColor([r, g, b]) {
    return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
}

// 圓形鏡片：把圓外的部分變透明，並畫出圓形外框
const CircleMaskEffect = GObject.registerClass(
class CircleMaskEffect extends Shell.GLSLEffect {
    _init() {
        super._init();
        this._colorLoc = this.get_uniform_location('ring_color');
        this._widthLoc = this.get_uniform_location('ring_width');
        this._aaLoc = this.get_uniform_location('edge_aa');
    }

    vfunc_build_pipeline() {
        const decl = 'uniform vec3 ring_color; uniform float ring_width; uniform float edge_aa;\n';
        const code = `
            vec2 p = cogl_tex_coord_in[0].xy - vec2(0.5);
            float d = length(p) * 2.0;
            float inside = 1.0 - smoothstep(1.0 - edge_aa, 1.0, d);
            float ring = smoothstep(1.0 - ring_width - edge_aa, 1.0 - ring_width, d);
            ring *= step(0.0001, ring_width);   // 透明：完全不畫外框
            cogl_color_out = vec4(mix(cogl_color_out.rgb, ring_color, ring), 1.0) * inside;
        `;
        this.add_glsl_snippet(SNIPPET_HOOK, decl, code, false);
    }

    // color 為 null 時不畫外框（透明）；寬高不同時是橢圓
    setRing(color, w, h) {
        const d = Math.max(Math.min(w, h), 1);
        this.set_uniform_float(this._colorLoc, 3, color ?? [0, 0, 0]);
        this.set_uniform_float(this._widthLoc, 1, [color ? 2 * BORDER_PX / d : 0]);
        this.set_uniform_float(this._aaLoc, 1, [3 / d]);
        this.queue_repaint();
    }
});

// 游標在固定的放大鏡裡時，系統游標會隱藏，改畫這個箭頭在「放大後的位置」
function drawArrow(area) {
    const cr = area.get_context();
    cr.moveTo(1.5, 1.5);
    cr.lineTo(1.5, 24);
    cr.lineTo(7, 18.5);
    cr.lineTo(11, 28);
    cr.lineTo(15, 26.5);
    cr.lineTo(11, 17);
    cr.lineTo(18.5, 17);
    cr.closePath();
    cr.setSourceRGB(1, 1, 1);
    cr.fillPreserve();
    cr.setSourceRGB(0, 0, 0);
    cr.setLineWidth(1.5);
    cr.stroke();
    cr.$dispose();
}

class MagnifierLens {
    constructor(settings) {
        this._settings = settings;
        this._state = 'idle';           // idle | temp（按住右鍵中） | pinned（固定） | follow（跟著頭／眼睛）
        this._pinRequested = false;
        this._pinPoint = null;          // 固定的位置（固定時鏡片與放大區域都以這點為中心）
        this._pressStart = 0;
        this._recentPopups = [];        // 最近跳出來的選單 {win, t}
        this._keyActions = new Map();   // 按住右鍵時攔截的按鍵 action → 'pin' | 'in' | 'out'
        this._unredirectDisabled = false;
        this._labelTimeoutId = 0;
        this._zoom = clamp(settings.get_double('zoom'), MIN_ZOOM, MAX_ZOOM);
        this._lensW = 1;
        this._lensH = 1;
        this._geom = null;              // 目前的 {lx, ly, w, h, sx, sy, z, circle}
        this._lensPos = null;           // 固定後被拖到別處的鏡片位置
        this._mapping = null;           // 游標在固定放大鏡裡：{v: 箭頭位置, real: 真正的滑鼠位置, skip}
        this._drag = null;              // 正在拖拉移動放大鏡
        this._dragGrab = null;
        this._cursorVisId = 0;
        this._following = false;        // 追蹤程式（webcam）正在控制放大鏡
        this._followPt = null;          // 追蹤程式給的位置（螢幕座標）
        this._followLast = 0;           // 最後一次收到位置的時間

        const seat = Clutter.get_default_backend().get_default_seat();
        this._vkbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._vptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._tracker = Meta.CursorTracker.get_for_display(global.display);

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

        // 方形外框（圓形時由 CircleMaskEffect 畫）
        this._frame = new St.Widget();
        this._root.add_child(this._frame);

        // 提示文字
        this._label = new St.Label({
            style: 'font-size: 28px; font-weight: bold; color: #ffeb3b;' +
                   'background-color: rgba(0,0,0,0.85); padding: 6px 16px; border-radius: 8px; text-align: center;',
            visible: false,
        });
        this._root.add_child(this._label);

        this._circle = new CircleMaskEffect();

        // 放在 stage 上（不放在 uiGroup 裡，否則會複製到自己）
        global.stage.add_child(this._root);

        // 固定時的拖拉把手
        this._handle = new St.Label({
            text: '✥ 拖我移動',
            reactive: true,
            track_hover: true,
            visible: false,
            style: 'font-size: 20px; font-weight: bold; color: white;' +
                   'background-color: rgba(0,140,60,0.92); padding: 6px 18px; border-radius: 10px;',
        });
        this._handle.connect('button-press-event', (_a, event) => this._onHandlePress(event));
        this._handle.connect('captured-event', (_a, event) => this._onHandleEvent(event));
        global.stage.add_child(this._handle);

        // 游標在固定放大鏡裡時畫的箭頭
        this._sprite = new St.DrawingArea({width: 22, height: 30, visible: false});
        this._sprite.connect('repaint', area => drawArrow(area));
        global.stage.add_child(this._sprite);

        this._acceleratorId = global.display.connect('accelerator-activated',
            (_display, action) => this._onHoldKey(action));

        this._windowCreatedId = global.display.connect('window-created', (_display, win) => {
            // 選單可能比我們偵測到「右鍵按下」還早出現，所以一律記下出現時間
            if (POPUP_TYPES.includes(win.get_window_type())) {
                const now = GLib.get_monotonic_time() / 1000;
                this._recentPopups = this._recentPopups.filter(p => now - p.t < 3000);
                this._recentPopups.push({win, t: now});
            }
        });

        // 從選單或設定視窗改了設定 → 立刻套用
        this._settingsChangedId = settings.connect('changed', (_s, key) => {
            if (key === 'zoom')
                this._zoom = clamp(settings.get_double('zoom'), MIN_ZOOM, MAX_ZOOM);
            if (this._state !== 'idle')
                this._relayout();
        });

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    get isPinned() {
        return this._state === 'pinned';
    }

    get isHolding() {
        return this._state === 'temp';
    }

    // 直接在 (x, y) 顯示固定的放大鏡（拖拉設定大小之後用）
    showPinnedAt(x, y) {
        if (this._state === 'temp')
            return;
        this._state = 'pinned';
        this._pinRequested = true;
        this._pinPoint = [x, y];
        this._layout(x, y);
        global.stage.set_child_above_sibling(this._root, null);
        this._lensPos = null;
        this._layout(x, y);
        this._root.show();
        this._raise();
        this._setUnredirect(false);
        this._showLabel('已固定\n長按右鍵關閉', 2500);
    }

    _raise() {
        global.stage.set_child_above_sibling(this._root, null);
        global.stage.set_child_above_sibling(this._handle, null);
        global.stage.set_child_above_sibling(this._sprite, null);
    }

    _tick() {
        const [x, y, mods] = global.get_pointer();
        const down = (mods & RIGHT_BUTTON_MASKS) !== 0;
        const now = GLib.get_monotonic_time() / 1000;

        if (this._drag)
            return;     // 正在拖拉移動放大鏡

        // 追蹤程式 3 秒沒消息（當掉或被關掉）→ 收起放大鏡
        if (this._following && now - this._followLast > FOLLOW_TIMEOUT_MS)
            this.followStop();

        if (this._state === 'temp') {
            if (!down)
                this._endTemp();
            else if (!this._pinPoint)
                this._layout(x, y);
            return;
        }

        if (this._state === 'pinned')
            this._pinnedPointer(x, y);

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
        if (now - this._pressStart >= this._settings.get_int('hold-ms')) {
            if (this._mapping) {
                // 從放大鏡裡長按：放大鏡回到畫面上箭頭的位置
                const [vx, vy] = this._mapping.v;
                this._exitMapping();
                this._beginTemp(vx, vy);
            } else {
                this._beginTemp(x, y);
            }
        }
    }

    // ── 固定時：游標移進放大鏡就照「放大後的座標」操作 ──
    _pinnedPointer(x, y) {
        const m = this._mapping;
        if (m) {
            if (m.skip) {           // 剛移動過滑鼠，等系統更新位置
                m.skip = false;
                return;
            }
            const dx = x - m.real[0];
            const dy = y - m.real[1];
            if (dx === 0 && dy === 0)
                return;
            const v = [m.v[0] + dx, m.v[1] + dy];
            if (!this._insideLens(v, 0)) {
                m.v = v;
                this._exitMapping();
                return;
            }
            m.v = v;
            this._warpMapped();
        } else if (this._insideLens([x, y], 6) && !this._overHandle(x, y)) {
            this._mapping = {v: [x, y], real: [x, y], skip: false};
            this._hideCursor();
            this._sprite.show();
            this._raise();
            this._warpMapped();
        }
    }

    _warpMapped() {
        const g = this._geom;
        const m = this._mapping;
        const rx = Math.round(g.sx + (m.v[0] - g.lx) / g.z);
        const ry = Math.round(g.sy + (m.v[1] - g.ly) / g.z);
        this._warp(rx, ry);
        m.real = [rx, ry];
        m.skip = true;
        this._sprite.set_position(Math.round(m.v[0]), Math.round(m.v[1]));
    }

    // 離開放大鏡：真正的滑鼠回到畫面上箭頭的位置
    _exitMapping() {
        const m = this._mapping;
        if (!m)
            return;
        this._mapping = null;
        this._sprite.hide();
        this._warp(clamp(Math.round(m.v[0]), 0, global.stage.width - 1),
            clamp(Math.round(m.v[1]), 0, global.stage.height - 1));
        this._showCursor();
    }

    // 移動真正的滑鼠（用虛擬滑鼠送出移動事件，程式才會知道新的位置）
    _warp(x, y) {
        this._vptr.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    }

    _insideLens([px, py], inset) {
        const g = this._geom;
        if (!g)
            return false;
        if (g.circle) {
            const rx = g.w / 2 - inset;
            const ry = g.h / 2 - inset;
            if (rx <= 0 || ry <= 0)
                return false;
            const nx = (px - (g.lx + g.w / 2)) / rx;
            const ny = (py - (g.ly + g.h / 2)) / ry;
            return nx * nx + ny * ny <= 1;
        }
        return px >= g.lx + inset && px < g.lx + g.w - inset &&
               py >= g.ly + inset && py < g.ly + g.h - inset;
    }

    _overHandle(x, y) {
        if (!this._handle.visible)
            return false;
        const [hx, hy] = this._handle.get_transformed_position();
        const [hw, hh] = this._handle.get_transformed_size();
        return x >= hx && x < hx + hw && y >= hy && y < hy + hh;
    }

    _hideCursor() {
        if (this._cursorVisId)
            return;
        // 游標隱藏時 GNOME 預設會讓程式失去滑鼠焦點，點擊就送不到；跟內建放大鏡一樣先阻止
        Clutter.get_default_backend().get_default_seat().inhibit_unfocus();
        this._tracker.set_pointer_visible(false);
        this._cursorVisId = this._tracker.connect('visibility-changed', () => {
            if (this._tracker.get_pointer_visible())
                this._tracker.set_pointer_visible(false);
        });
    }

    _showCursor() {
        if (!this._cursorVisId)
            return;
        this._tracker.disconnect(this._cursorVisId);
        this._cursorVisId = 0;
        this._tracker.set_pointer_visible(true);
        Clutter.get_default_backend().get_default_seat().uninhibit_unfocus();
    }

    // ── 固定時：拖拉把手移動放大鏡，放大的內容跟著換成鏡片底下的區域 ──
    _onHandlePress(event) {
        if (this._state !== 'pinned' || event.get_button() !== Clutter.BUTTON_PRIMARY || !this._geom)
            return Clutter.EVENT_PROPAGATE;
        const [px, py] = event.get_coords();
        this._drag = {start: [px, py], lens: [this._geom.lx, this._geom.ly]};
        try {
            this._dragGrab = Main.pushModal(this._handle, {actionMode: Shell.ActionMode.POPUP});
        } catch (e) {
            this._dragGrab = null;
        }
        return Clutter.EVENT_STOP;
    }

    _onHandleEvent(event) {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type === Clutter.EventType.MOTION) {
            const [px, py] = event.get_coords();
            const g = this._geom;
            const lx = clamp(this._drag.lens[0] + px - this._drag.start[0], 0, global.stage.width - g.w);
            const ly = clamp(this._drag.lens[1] + py - this._drag.start[1], 0, global.stage.height - g.h);
            this._lensPos = [lx, ly];
            // 放大的內容跟著鏡片走：改放大鏡片正下方的區域
            this._pinPoint = [lx + g.w / 2, ly + g.h / 2];
            this._relayout();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
            this._endDrag();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _endDrag() {
        this._drag = null;
        if (this._dragGrab) {
            Main.popModal(this._dragGrab);
            this._dragGrab = null;
        }
    }

    _placeHandle() {
        const g = this._geom;
        if (this._state !== 'pinned' || !g) {
            this._handle.hide();
            return;
        }
        const [, hw] = this._handle.get_preferred_width(-1);
        const [, hh] = this._handle.get_preferred_height(-1);
        const hx = Math.round(g.lx + (g.w - hw) / 2);
        let hy = g.ly - hh - 6;
        if (hy < 0)
            hy = g.ly + 6;
        this._handle.set_position(hx, hy);
        this._handle.show();
    }

    // ── 按住右鍵：放大鏡跟著滑鼠 ──
    _beginTemp(x, y) {
        this._state = 'temp';
        this._pinRequested = false;
        this._pinPoint = null;
        this._lensPos = null;
        this._handle.hide();

        this._layout(x, y);
        this._root.show();
        this._raise();
        this._setUnredirect(false);

        // 關掉剛剛因為右鍵跳出來的選單（送 Esc，跟使用者自己按 Esc 一樣）
        const since = this._pressStart - POLL_MS - 50;
        const popups = this._recentPopups.filter(p => p.t >= since && p.win.get_compositor_private() !== null);
        this._recentPopups = [];
        if (popups.length > 0) {
            const t = GLib.get_monotonic_time();
            this._vkbd.notify_key(t, KEY_ESC, Clutter.KeyState.PRESSED);
            this._vkbd.notify_key(t + 1000, KEY_ESC, Clutter.KeyState.RELEASED);
        }

        // 不接管滑鼠（左鍵才能照常點擊）；只攔截幾個按鍵
        this._grabHoldKeys();
    }

    _grabHoldKeys() {
        const flags = Meta.KeyBindingFlags.IGNORE_AUTOREPEAT ?? Meta.KeyBindingFlags.NONE;
        for (const [accel, what] of HOLD_KEYS) {
            const action = global.display.grab_accelerator(accel, flags);
            if (!action)
                continue;
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.ALL);
            this._keyActions.set(action, what);
        }
    }

    _ungrabHoldKeys() {
        for (const action of this._keyActions.keys()) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(Meta.external_binding_name_for_action(action), Shell.ActionMode.NONE);
        }
        this._keyActions.clear();
    }

    _onHoldKey(action) {
        const what = this._keyActions.get(action);
        if (!what || this._state !== 'temp')
            return;
        if (what === 'in') {
            this._changeZoom(ZOOM_STEP);
        } else if (what === 'out') {
            this._changeZoom(-ZOOM_STEP);
        } else {
            // 空白鍵 → 固定在目前位置／取消固定
            this._pinRequested = !this._pinRequested;
            if (this._pinRequested) {
                const [x, y] = global.get_pointer();
                this._pinPoint = [x, y];
            } else {
                this._pinPoint = null;
            }
            this._relayout();
            this._showLabel(this._pinRequested ? '固定' : '取消固定', 1200);
        }
    }

    _endTemp() {
        this._ungrabHoldKeys();
        this._pressStart = 0;

        if (this._pinRequested && this._pinPoint) {
            // 固定：鏡片停在原地，一直放大那一塊；滑鼠鍵盤照常操作底下的程式
            this._state = 'pinned';
            this._placeHandle();
            this._raise();
            this._showLabel('已固定\n長按右鍵關閉', 2500);
        } else {
            this.hide();
        }
    }

    // ── 跟著頭／眼睛移動（webcam 追蹤程式透過 D-Bus 呼叫） ──
    followStart() {
        this._following = true;
        this._followLast = GLib.get_monotonic_time() / 1000;
        if (!this._followPt)
            this._followPt = [global.stage.width / 2, global.stage.height / 2];
        if (this._state === 'idle')
            this._showFollow();
    }

    // nx, ny：0～1，螢幕上的相對位置
    followTo(nx, ny) {
        this._followPt = [clamp(nx, 0, 1) * global.stage.width, clamp(ny, 0, 1) * global.stage.height];
        if (!this._following)
            this.followStart();
        this._followLast = GLib.get_monotonic_time() / 1000;
        if (this._state === 'follow')
            this._layout(this._followPt[0], this._followPt[1]);
    }

    followStop() {
        this._following = false;
        this._followPt = null;
        if (this._state === 'follow')
            this.hide();
    }

    _showFollow() {
        this._state = 'follow';
        this._layout(this._followPt[0], this._followPt[1]);
        this._root.show();
        this._raise();
        this._setUnredirect(false);
    }

    hide() {
        this._ungrabHoldKeys();
        this._endDrag();
        this._exitMapping();
        this._handle.hide();
        this._lensPos = null;
        this._state = 'idle';
        this._pinRequested = false;
        this._pinPoint = null;
        this._root.hide();
        this._label.hide();
        this._setUnredirect(true);
        // 追蹤中：長按右鍵用完或關掉固定的放大鏡後，回到跟著頭／眼睛走
        if (this._following && this._followPt)
            this._showFollow();
    }

    _relayout() {
        if (this._pinPoint) {
            this._layout(this._pinPoint[0], this._pinPoint[1]);
        } else {
            const [x, y] = global.get_pointer();
            this._layout(x, y);
        }
    }

    // 鏡片和放大區域都以 (x, y) 為中心
    _layout(x, y) {
        const m = this._monitorAt(x, y);
        const sizeIdx = this._settings.get_uint('lens-size');
        const shape = this._settings.get_uint('shape');
        const circle = shape === SHAPE_CIRCLE;
        let w, h;
        if (shape === SHAPE_CUSTOM) {
            // 自定義：用滑鼠拖拉出來的大小（存成螢幕寬高的比例）
            w = Math.round(m.width * clamp(this._settings.get_double('custom-w'), 0.02, 1));
            h = Math.round(m.height * clamp(this._settings.get_double('custom-h'), 0.02, 1));
        } else {
            const frac = WIDTH_FRACTIONS[sizeIdx < WIDTH_FRACTIONS.length ? sizeIdx : 1];
            if (circle) {
                w = h = Math.round(m.width * frac * CIRCLE_RATIO);
            } else {
                w = Math.round(m.width * frac);
                h = Math.round(w * HEIGHT_RATIO);
            }
        }
        const z = this._zoom;

        // 要放大的原始範圍
        const sw = w / z;
        const sh = h / z;
        const sx = clamp(x - sw / 2, m.x, m.x + m.width - sw);
        const sy = clamp(y - sh / 2, m.y, m.y + m.height - sh);

        // 鏡片位置（固定後被拖走的話用拖到的位置）
        let lx, ly;
        if (this._lensPos && this._state === 'pinned') {
            lx = clamp(Math.round(this._lensPos[0]), 0, global.stage.width - w);
            ly = clamp(Math.round(this._lensPos[1]), 0, global.stage.height - h);
        } else {
            lx = clamp(Math.round(x - w / 2), m.x, m.x + m.width - w);
            ly = clamp(Math.round(y - h / 2), m.y, m.y + m.height - h);
        }
        this._geom = {lx, ly, w, h, sx, sy, z, circle};

        this._root.set_position(lx, ly);
        this._root.set_size(w, h);
        this._viewport.set_size(w, h);
        this._frame.set_size(w, h);
        this._lensW = w;
        this._lensH = h;

        this._clone.set_scale(z, z);
        this._clone.set_position(Math.round(-sx * z), Math.round(-sy * z));

        this._applyShape(circle);
        this._placeHandle();
    }

    _applyShape(circle) {
        const ci = this._settings.get_uint('border-color');
        const chosen = (BORDER_COLORS[ci] ?? BORDER_COLORS[0])[1];
        const pinned = this._pinRequested || this._state === 'pinned';
        const color = chosen && pinned ? COLOR_PINNED : chosen;
        const hasEffect = this._root.get_effects().includes(this._circle);
        if (circle) {
            if (!hasEffect)
                this._root.add_effect(this._circle);
            this._circle.setRing(color, this._lensW, this._lensH);
            this._frame.hide();
        } else {
            if (hasEffect)
                this._root.remove_effect(this._circle);
            if (color) {
                this._frame.style = `border: ${BORDER_PX}px solid ${cssColor(color)}; border-radius: 4px;`;
                this._frame.show();
            } else {
                this._frame.hide();
            }
        }
        this._placeLabel();
    }

    _placeLabel() {
        const [, natW] = this._label.get_preferred_width(-1);
        if (this._settings.get_uint('shape') === SHAPE_CIRCLE)
            this._label.set_position(Math.round((this._lensW - natW) / 2), Math.round(this._lensH * 0.15));
        else
            this._label.set_position(16, 16);
    }

    _monitorAt(x, y) {
        for (const m of Main.layoutManager.monitors) {
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _changeZoom(delta) {
        this._zoom = clamp(this._zoom + delta, MIN_ZOOM, MAX_ZOOM);
        this._settings.set_double('zoom', this._zoom);   // 會觸發 changed → _relayout
        this._showLabel(`${Number(this._zoom.toFixed(1))} 倍`, 1200);
    }

    _showLabel(text, ms) {
        this._label.text = text;
        this._label.show();
        this._placeLabel();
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
        this._following = false;
        if (this._state !== 'idle')
            this.hide();
        this._ungrabHoldKeys();
        if (this._acceleratorId) {
            global.display.disconnect(this._acceleratorId);
            this._acceleratorId = 0;
        }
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
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        this._vkbd = null;
        this._vptr = null;
        this._handle.destroy();
        this._sprite.destroy();
        this._root.destroy();
        this._root = null;
    }
}

// ── 用滑鼠拖拉設定放大鏡大小 ──
class DragSelector {
    constructor(settings, lens) {
        this._settings = settings;
        this._lens = lens;
        this._overlay = null;
        this._grab = null;
        this._start = null;
    }

    get active() {
        return this._overlay !== null;
    }

    start() {
        if (this._overlay || this._lens.isHolding)
            return;
        this._lens.hide();

        this._overlay = new St.Widget({
            reactive: true,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
            style: 'background-color: rgba(0,0,0,0.35);',
        });
        this._rect = new St.Widget({
            visible: false,
            style: 'border: 3px solid white; background-color: rgba(255,255,255,0.15);',
        });
        this._overlay.add_child(this._rect);

        const [px, py] = global.get_pointer();
        const m = this._lens._monitorAt(px, py);
        const hint = new St.Label({
            text: '用滑鼠左鍵拖拉出放大鏡的大小\n（按 Esc 取消）',
            style: 'font-size: 32px; font-weight: bold; color: white; text-align: center;' +
                   'background-color: rgba(0,0,0,0.8); padding: 16px 28px; border-radius: 12px;',
        });
        this._overlay.add_child(hint);
        const [, hw] = hint.get_preferred_width(-1);
        hint.set_position(Math.round(m.x + (m.width - hw) / 2), m.y + Math.round(m.height * 0.12));

        global.stage.add_child(this._overlay);
        this._overlay.connect('captured-event', (_a, event) => this._onEvent(event));
        try {
            this._grab = Main.pushModal(this._overlay, {actionMode: Shell.ActionMode.POPUP});
        } catch (e) {
            this._grab = null;
        }
        try {
            global.display.set_cursor(Meta.Cursor.CROSSHAIR);
        } catch (e) {}
    }

    _onEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this.stop();
        } else if (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY) {
            this._start = event.get_coords();
            this._update(this._start);
            this._rect.show();
        } else if (type === Clutter.EventType.MOTION && this._start) {
            this._update(event.get_coords());
        } else if (type === Clutter.EventType.BUTTON_RELEASE && this._start &&
                   event.get_button() === Clutter.BUTTON_PRIMARY) {
            const r = this._update(event.get_coords());
            this.stop();
            if (r.w >= MIN_DRAG_PX && r.h >= MIN_DRAG_PX)
                this._apply(r);
        }
        return Clutter.EVENT_STOP;
    }

    _update([x2, y2]) {
        const [x1, y1] = this._start;
        const r = {
            x: Math.round(Math.min(x1, x2)),
            y: Math.round(Math.min(y1, y2)),
            w: Math.round(Math.abs(x2 - x1)),
            h: Math.round(Math.abs(y2 - y1)),
        };
        this._rect.set_position(r.x, r.y);
        this._rect.set_size(Math.max(r.w, 1), Math.max(r.h, 1));
        return r;
    }

    _apply(r) {
        const cx = r.x + r.w / 2;
        const cy = r.y + r.h / 2;
        const m = this._lens._monitorAt(cx, cy);
        this._settings.set_double('custom-w', Math.min(r.w / m.width, 1));
        this._settings.set_double('custom-h', Math.min(r.h / m.height, 1));
        this._settings.set_uint('shape', SHAPE_CUSTOM);
        // 放大鏡直接蓋在拖拉出來的區域上
        this._lens.showPinnedAt(cx, cy);
    }

    stop() {
        if (!this._overlay)
            return;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        try {
            global.display.set_cursor(Meta.Cursor.DEFAULT);
        } catch (e) {}
        this._overlay.destroy();
        this._overlay = null;
        this._start = null;
    }
}

// ── 頂端列的放大鏡圖示選單 ──
const MagnifierIndicator = GObject.registerClass(
class MagnifierIndicator extends PanelMenu.Button {
    _init(extension, settings, lens, dragger) {
        super._init(0.0, 'BigMagnifier');
        this._extension = extension;
        this._settings = settings;
        this._lens = lens;
        this._dragger = dragger;

        this.add_child(new St.Icon({
            icon_name: 'zoom-in-symbolic',
            style_class: 'system-status-icon',
        }));
        this.menu.box.style = 'font-size: 1.25em;';

        const help = new PopupMenu.PopupMenuItem('按住右鍵＝放大鏡｜按住時按空白鍵＝固定', {reactive: false});
        this.menu.addMenuItem(help);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._zoomSub = this._addChoices('放大倍率', ZOOM_CHOICES.map(z => [`${z} 倍`, z]),
            () => this._settings.get_double('zoom'),
            v => this._settings.set_double('zoom', v),
            (a, b) => Math.abs(a - b) < 0.01);
        this._sizeSub = this._addChoices('放大鏡大小', SIZE_NAMES.map((n, i) => [n, i]),
            () => this._settings.get_uint('lens-size'),
            v => this._settings.set_uint('lens-size', v));
        this._shapeSub = this._addChoices('形狀', SHAPE_NAMES.map((n, i) => [n, i]),
            () => this._settings.get_uint('shape'),
            v => {
                if (v === SHAPE_CUSTOM)
                    this._startDragSoon();   // 等選單關掉再開始拖拉
                else
                    this._settings.set_uint('shape', v);
            });
        this._colorSub = this._addChoices('外框顏色', BORDER_COLORS.map(([n], i) => [n, i]),
            () => this._settings.get_uint('border-color'),
            v => this._settings.set_uint('border-color', v));

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._closeItem = this.menu.addAction('關閉固定的放大鏡', () => this._lens.hide());
        this.menu.addAction('更多設定…', () => this._extension.openPreferences());

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._refresh();
        });
        this._refresh();
    }

    _addChoices(title, choices, getter, setter, eq = (a, b) => a === b) {
        const sub = new PopupMenu.PopupSubMenuMenuItem(title);
        sub._title = title;
        sub._choices = [];
        sub._getter = getter;
        sub._eq = eq;
        for (const [label, value] of choices) {
            const item = new PopupMenu.PopupMenuItem(label);
            item.style = 'padding-left: 2.5em;';   // 往內縮，看得出是這個分類底下的選項
            item.connect('activate', () => {
                setter(value);
                this._refresh();
            });
            sub.menu.addMenuItem(item);
            sub._choices.push([item, label, value]);
        }
        this.menu.addMenuItem(sub);
        return sub;
    }

    _refresh() {
        for (const sub of [this._zoomSub, this._sizeSub, this._shapeSub, this._colorSub]) {
            const current = sub._getter();
            let currentLabel = '';
            for (const [item, label, value] of sub._choices) {
                const on = sub._eq(current, value);
                item.setOrnament(on ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
                if (on)
                    currentLabel = label;
            }
            currentLabel = currentLabel.replace('（拖拉）…', '');
            sub.label.text = currentLabel ? `${sub._title}：${currentLabel}` : sub._title;
        }
        this._closeItem.setSensitive(this._lens.isPinned);
    }

    _startDragSoon() {
        if (this._dragTimeoutId)
            GLib.source_remove(this._dragTimeoutId);
        this._dragTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._dragTimeoutId = 0;
            this._dragger.start();
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._dragTimeoutId) {
            GLib.source_remove(this._dragTimeoutId);
            this._dragTimeoutId = 0;
        }
        super.destroy();
    }
});

// 給 webcam 追蹤程式用的 D-Bus 介面（在 org.gnome.Shell 上，路徑 /io/github/jesselin0420/BigMagnifier）
const DBUS_IFACE = `<node>
  <interface name="io.github.jesselin0420.BigMagnifier">
    <method name="FollowStart"/>
    <method name="FollowTo">
      <arg type="d" direction="in" name="x"/>
      <arg type="d" direction="in" name="y"/>
    </method>
    <method name="FollowStop"/>
  </interface>
</node>`;

export default class BigMagnifierExtension extends Extension {
    FollowStart() {
        this._lens?.followStart();
    }

    FollowTo(x, y) {
        this._lens?.followTo(x, y);
    }

    FollowStop() {
        this._lens?.followStop();
    }

    enable() {
        this._settings = this.getSettings();
        this._lens = new MagnifierLens(this._settings);
        this._dragger = new DragSelector(this._settings, this._lens);
        this._indicator = new MagnifierIndicator(this, this._settings, this._lens, this._dragger);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // 設定視窗按下「用滑鼠拖拉設定大小」
        this._dragRequestId = this._settings.connect('changed::drag-request', () => {
            if (!this._settings.get_boolean('drag-request'))
                return;
            this._settings.set_boolean('drag-request', false);
            this._indicator._startDragSoon();
        });

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, this);
        this._dbus.export(Gio.DBus.session, '/io/github/jesselin0420/BigMagnifier');
    }

    disable() {
        this._dbus.unexport();
        this._dbus = null;
        this._settings.disconnect(this._dragRequestId);
        this._dragger.stop();
        this._dragger = null;
        this._indicator.destroy();
        this._indicator = null;
        this._lens.destroy();
        this._lens = null;
        this._settings = null;
    }
}
