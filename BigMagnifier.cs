// BigMagnifier — 按住滑鼠右鍵叫出放大鏡，放開就消失。
// 短按右鍵：照常出現右鍵選單（不影響平常使用）。
// 放大鏡出現時轉動滾輪：調整放大倍率。
// 需求：Windows 10 (2004 以後) / Windows 11，內建 .NET Framework 4.x 即可，不用另外安裝。
// 注意：只能用 C# 5 語法，因為要用 Windows 內建的 csc.exe 編譯。

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace BigMagnifier
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            bool isNew;
            using (var mutex = new System.Threading.Mutex(true, "BigMagnifier_SingleInstance", out isNew))
            {
                if (!isNew)
                {
                    MessageBox.Show("放大鏡已經在執行中了！\n請看螢幕右下角的放大鏡圖示。", "放大鏡");
                    return;
                }
                Native.EnableDpiAwareness();
                CursorHider.Restore();      // 萬一上次當掉時游標還是隱藏的
                AppDomain.CurrentDomain.ProcessExit += delegate { CursorHider.Restore(); };
                AppDomain.CurrentDomain.UnhandledException += delegate { CursorHider.Restore(); };
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MagnifierApp());
            }
        }
    }

    // ───────────────────────── 設定（存在登錄檔 HKCU\Software\BigMagnifier） ─────────────────────────
    static class Settings
    {
        const string KeyPath = @"Software\BigMagnifier";
        const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string RunValueName = "BigMagnifier";

        public const float MinZoom = 1.5f;
        public const float MaxZoom = 8f;

        public static float Zoom = 2.5f;
        public static int SizeIndex = 1;

        // 鏡片寬度 = 螢幕寬度 × 比例；高度 = 寬度 × 0.4
        public static readonly float[] WidthFractions = { 0.30f, 0.45f, 0.65f };
        public static readonly string[] SizeNames = { "小", "中", "大" };
        // 自定義形狀：用滑鼠拖拉出來的寬高（佔螢幕寬高的比例）
        public static float CustomW = 0.3f;
        public static float CustomH = 0.2f;

        // 外框顏色（null＝透明，沒有外框）；固定時一律用綠色，透明除外
        public static int BorderColor = 0;
        public static readonly string[] BorderColorNames = { "橘色", "紅色", "藍色", "黃色", "白色", "黑色", "透明（無外框）" };
        public static readonly Color?[] BorderColors =
        {
            Color.FromArgb(255, 140, 0), Color.FromArgb(230, 25, 25), Color.FromArgb(25, 115, 255),
            Color.FromArgb(255, 217, 0), Color.White, Color.Black, null
        };

        // 形狀：0＝方形，1＝圓形（直徑 = 方形寬度 × 0.6），2＝自定義（拖拉出來的方框）
        public static int Shape = 0;
        public static readonly string[] ShapeNames = { "方形", "圓形", "自定義（拖拉）…" };
        public const int ShapeCircle = 1;
        public const int ShapeCustom = 2;
        public const float CircleRatio = 0.6f;

        public static void Load()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(KeyPath))
                {
                    if (k == null) return;
                    float z;
                    if (float.TryParse(Convert.ToString(k.GetValue("Zoom", "2.5")), NumberStyles.Float, CultureInfo.InvariantCulture, out z))
                        Zoom = z;
                    SizeIndex = Convert.ToInt32(k.GetValue("Size", 1));
                    Shape = Convert.ToInt32(k.GetValue("Shape", 0));
                    BorderColor = Convert.ToInt32(k.GetValue("BorderColor", 0));
                    float f;
                    if (float.TryParse(Convert.ToString(k.GetValue("CustomW", "0.3")), NumberStyles.Float, CultureInfo.InvariantCulture, out f))
                        CustomW = f;
                    if (float.TryParse(Convert.ToString(k.GetValue("CustomH", "0.2")), NumberStyles.Float, CultureInfo.InvariantCulture, out f))
                        CustomH = f;
                }
            }
            catch { }
            Zoom = Math.Max(MinZoom, Math.Min(MaxZoom, Zoom));
            if (SizeIndex < 0 || SizeIndex >= SizeNames.Length) SizeIndex = 1;
            if (BorderColor < 0 || BorderColor >= BorderColors.Length) BorderColor = 0;
            CustomW = Math.Max(0.02f, Math.Min(1f, CustomW));
            CustomH = Math.Max(0.02f, Math.Min(1f, CustomH));
            if (Shape < 0 || Shape >= ShapeNames.Length) Shape = 0;
        }

        public static void Save()
        {
            try
            {
                using (var k = Registry.CurrentUser.CreateSubKey(KeyPath))
                {
                    k.SetValue("Zoom", Zoom.ToString(CultureInfo.InvariantCulture));
                    k.SetValue("Size", SizeIndex, RegistryValueKind.DWord);
                    k.SetValue("Shape", Shape, RegistryValueKind.DWord);
                    k.SetValue("BorderColor", BorderColor, RegistryValueKind.DWord);
                    k.SetValue("CustomW", CustomW.ToString(CultureInfo.InvariantCulture));
                    k.SetValue("CustomH", CustomH.ToString(CultureInfo.InvariantCulture));
                }
            }
            catch { }
        }

        public static bool AutoStart
        {
            get
            {
                try
                {
                    using (var k = Registry.CurrentUser.OpenSubKey(RunKeyPath))
                        return k != null && k.GetValue(RunValueName) != null;
                }
                catch { return false; }
            }
            set
            {
                try
                {
                    using (var k = Registry.CurrentUser.CreateSubKey(RunKeyPath))
                    {
                        if (value) k.SetValue(RunValueName, "\"" + Application.ExecutablePath + "\"");
                        else k.DeleteValue(RunValueName, false);
                    }
                }
                catch { }
            }
        }
    }

    // ───────────────────────── 主程式：滑鼠攔截 + 系統匣圖示 ─────────────────────────
    class MagnifierApp : ApplicationContext
    {
        const int HoldMs = 250;                         // 按住超過這個時間才算「叫出放大鏡」
        static readonly IntPtr Magic = new IntPtr(0x4D41474E); // 標記我們自己補送的右鍵

        enum State { Idle, Pending, Magnifying, Pinned }
        State state = State.Idle;
        bool wasPinned;          // 按下右鍵前是不是「固定」狀態
        bool pinRequested;       // 按住右鍵時按了空白鍵 → 放開後固定
        bool spaceDown;          // 空白鍵按著（忽略自動重複，並吃掉放開）

        readonly Native.LowLevelMouseProc hookProc;     // 必須存成欄位，避免被 GC 回收
        readonly Native.LowLevelMouseProc keyHookProc;
        IntPtr keyHook;
        IntPtr hook;
        readonly Lens lens;
        readonly Timer holdTimer;
        NotifyIcon tray;

        public MagnifierApp()
        {
            Settings.Load();

            lens = new Lens();
            IntPtr forceHandle = lens.Handle;           // 先建立視窗 handle，之後才能 BeginInvoke

            holdTimer = new Timer();
            holdTimer.Interval = HoldMs;
            holdTimer.Tick += OnHoldTimer;

            hookProc = HookCallback;
            hook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, hookProc, Native.GetModuleHandle(null), 0);
            keyHookProc = KeyHookCallback;
            keyHook = Native.SetWindowsHookEx(Native.WH_KEYBOARD_LL, keyHookProc, Native.GetModuleHandle(null), 0);
            if (hook == IntPtr.Zero)
            {
                MessageBox.Show("無法攔截滑鼠，放大鏡無法啟動。", "放大鏡", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }

            BuildTray();
            tray.ShowBalloonTip(5000, "放大鏡已啟動",
                "按住右鍵不放 → 放大鏡出現\n按住時轉滾輪 → 調整倍率\n按住時按空白鍵 → 固定在原地（可拖拉上方把手移動）\n放開右鍵 → 消失（固定時要再長按右鍵）",
                ToolTipIcon.Info);
        }

        void OnHoldTimer(object sender, EventArgs e)
        {
            holdTimer.Stop();
            if (state == State.Pending)
            {
                state = State.Magnifying;
                pinRequested = false;
                lens.ExitMapping();         // 從放大鏡裡長按：回到畫面上箭頭的位置
                lens.SetPinned(false);
                lens.ShowLens();
            }
        }

        IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                var info = (Native.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(Native.MSLLHOOKSTRUCT));
                bool ours = info.dwExtraInfo == Magic;
                int msg = wParam.ToInt32();

                if (!ours)
                {
                    switch (msg)
                    {
                        case Native.WM_RBUTTONDOWN:
                            if (state == State.Idle || state == State.Pinned)
                            {
                                wasPinned = state == State.Pinned;
                                state = State.Pending;
                                holdTimer.Stop();
                                holdTimer.Start();
                            }
                            return new IntPtr(1);       // 先吃掉，等知道是短按還是長按再說

                        case Native.WM_RBUTTONUP:
                            if (state == State.Pending)
                            {
                                // 短按：補送一次正常的右鍵，讓右鍵選單照常出現
                                holdTimer.Stop();
                                state = wasPinned ? State.Pinned : State.Idle;
                                lens.BeginInvoke(new Action(ReplayRightClick));
                                return new IntPtr(1);
                            }
                            if (state == State.Magnifying)
                            {
                                if (pinRequested)
                                {
                                    // 固定：放大鏡留著、跟著滑鼠，滑鼠鍵盤都照常操作底下的程式
                                    state = State.Pinned;
                                    lens.BeginInvoke(new Action(delegate { lens.ShowLabel("已固定\n長按右鍵關閉", 2500); }));
                                }
                                else
                                {
                                    state = State.Idle;
                                    lens.BeginInvoke(new Action(lens.HideLens));
                                }
                                return new IntPtr(1);
                            }
                            break;

                        case Native.WM_MOUSEMOVE:
                            // 固定時游標移進放大鏡：照「放大後的座標」移動真正的滑鼠（自己 SetCursorPos 的不處理）
                            if ((state == State.Pinned || (state == State.Pending && wasPinned)) &&
                                (info.flags & Native.LLMHF_INJECTED) == 0 &&
                                lens.HandlePinnedMove(new Point(info.pt.x, info.pt.y)))
                                return new IntPtr(1);
                            break;

                        case Native.WM_MOUSEWHEEL:
                            if (state == State.Magnifying)
                            {
                                short delta = (short)((info.mouseData >> 16) & 0xFFFF);
                                float step = delta > 0 ? 0.5f : -0.5f;
                                lens.BeginInvoke(new Action(delegate { lens.ChangeZoom(step); }));
                                return new IntPtr(1);
                            }
                            break;
                    }
                }
            }
            return Native.CallNextHookEx(hook, nCode, wParam, lParam);
        }

        // 按住右鍵（放大鏡顯示中）時按空白鍵 → 切換「固定」
        IntPtr KeyHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                int msg = wParam.ToInt32();
                int vk = Marshal.ReadInt32(lParam);     // KBDLLHOOKSTRUCT.vkCode
                if (vk == Native.VK_SPACE)
                {
                    bool isDown = msg == Native.WM_KEYDOWN || msg == Native.WM_SYSKEYDOWN;
                    bool isUp = msg == Native.WM_KEYUP || msg == Native.WM_SYSKEYUP;
                    if (isDown && state == State.Magnifying)
                    {
                        if (!spaceDown)                 // 按著不放的自動重複不算
                        {
                            spaceDown = true;
                            pinRequested = !pinRequested;
                            bool pin = pinRequested;
                            lens.BeginInvoke(new Action(delegate
                            {
                                lens.SetPinned(pin);
                                lens.ShowLabel(pin ? "固定" : "取消固定", 1200);
                            }));
                        }
                        return new IntPtr(1);
                    }
                    if (isDown && spaceDown)
                        return new IntPtr(1);
                    if (isUp && spaceDown)
                    {
                        spaceDown = false;
                        return new IntPtr(1);
                    }
                }
            }
            return Native.CallNextHookEx(keyHook, nCode, wParam, lParam);
        }

        void ReplayRightClick()
        {
            var inputs = new Native.INPUT[2];
            inputs[0].type = Native.INPUT_MOUSE;
            inputs[0].mi.dwFlags = Native.MOUSEEVENTF_RIGHTDOWN;
            inputs[0].mi.dwExtraInfo = Magic;
            inputs[1].type = Native.INPUT_MOUSE;
            inputs[1].mi.dwFlags = Native.MOUSEEVENTF_RIGHTUP;
            inputs[1].mi.dwExtraInfo = Magic;
            Native.SendInput(2, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        void BuildTray()
        {
            var bigFont = new Font("Microsoft JhengHei UI", 14f);
            var menu = new ContextMenuStrip();
            menu.Font = bigFont;

            var help = new ToolStripMenuItem("用法：按住右鍵不放＝放大鏡");
            help.Enabled = false;
            menu.Items.Add(help);
            menu.Items.Add(new ToolStripSeparator());

            // 放大倍率
            var zoomMenu = new ToolStripMenuItem("放大倍率");
            zoomMenu.DropDown.Font = bigFont;
            foreach (float z in new float[] { 1.5f, 2f, 2.5f, 3f, 4f, 5f, 6f })
            {
                float zz = z;
                var item = new ToolStripMenuItem(zz.ToString("0.#", CultureInfo.InvariantCulture) + " 倍");
                item.Tag = zz;
                item.Click += delegate { Settings.Zoom = zz; Settings.Save(); };
                zoomMenu.DropDownItems.Add(item);
            }
            zoomMenu.DropDownOpening += delegate
            {
                foreach (ToolStripMenuItem it in zoomMenu.DropDownItems)
                    it.Checked = Math.Abs((float)it.Tag - Settings.Zoom) < 0.01f;
            };
            menu.Items.Add(zoomMenu);

            // 鏡片大小
            var sizeMenu = new ToolStripMenuItem("放大鏡大小");
            sizeMenu.DropDown.Font = bigFont;
            for (int i = 0; i < Settings.SizeNames.Length; i++)
            {
                int idx = i;
                var item = new ToolStripMenuItem(Settings.SizeNames[i]);
                item.Tag = idx;
                item.Click += delegate { Settings.SizeIndex = idx; Settings.Save(); };
                sizeMenu.DropDownItems.Add(item);
            }
            sizeMenu.DropDownOpening += delegate
            {
                foreach (ToolStripMenuItem it in sizeMenu.DropDownItems)
                    it.Checked = (int)it.Tag == Settings.SizeIndex;
            };
            menu.Items.Add(sizeMenu);

            // 形狀
            var shapeMenu = new ToolStripMenuItem("形狀");
            shapeMenu.DropDown.Font = bigFont;
            for (int i = 0; i < Settings.ShapeNames.Length; i++)
            {
                int idx = i;
                var item = new ToolStripMenuItem("　" + Settings.ShapeNames[i]);   // 往內縮，看得出是「形狀」底下的選項
                item.Tag = idx;
                if (idx == Settings.ShapeCustom)
                    item.Click += delegate { StartDragSize(); };
                else
                    item.Click += delegate { Settings.Shape = idx; Settings.Save(); };
                shapeMenu.DropDownItems.Add(item);
            }
            shapeMenu.DropDownOpening += delegate
            {
                foreach (ToolStripMenuItem it in shapeMenu.DropDownItems)
                    it.Checked = (int)it.Tag == Settings.Shape;
            };
            menu.Items.Add(shapeMenu);

            // 外框顏色
            var colorMenu = new ToolStripMenuItem("外框顏色");
            colorMenu.DropDown.Font = bigFont;
            for (int i = 0; i < Settings.BorderColorNames.Length; i++)
            {
                int idx = i;
                var item = new ToolStripMenuItem(Settings.BorderColorNames[i]);
                item.Tag = idx;
                item.Click += delegate { Settings.BorderColor = idx; Settings.Save(); };
                colorMenu.DropDownItems.Add(item);
            }
            colorMenu.DropDownOpening += delegate
            {
                foreach (ToolStripMenuItem it in colorMenu.DropDownItems)
                    it.Checked = (int)it.Tag == Settings.BorderColor;
            };
            menu.Items.Add(colorMenu);

            // 關閉固定的放大鏡
            var closePinnedItem = new ToolStripMenuItem("關閉固定的放大鏡");
            closePinnedItem.Click += delegate
            {
                if (state == State.Pinned)
                {
                    state = State.Idle;
                    lens.HideLens();
                }
            };
            menu.Items.Add(closePinnedItem);

            // 開機自動啟動
            var autoItem = new ToolStripMenuItem("開機時自動啟動");
            autoItem.Click += delegate { Settings.AutoStart = !Settings.AutoStart; };
            menu.Items.Add(autoItem);

            menu.Items.Add(new ToolStripSeparator());
            var exitItem = new ToolStripMenuItem("結束放大鏡");
            exitItem.Click += delegate { ExitThread(); };
            menu.Items.Add(exitItem);

            menu.Opening += delegate
            {
                autoItem.Checked = Settings.AutoStart;
                closePinnedItem.Enabled = state == State.Pinned;
            };

            tray = new NotifyIcon();
            tray.Icon = MakeIcon();
            tray.Text = "放大鏡（按住右鍵使用）";
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
        }

        // 自定義形狀：用滑鼠拖拉出放大鏡的大小；拖完後放大鏡直接蓋在那塊區域上並固定
        void StartDragSize()
        {
            if (state == State.Pending || state == State.Magnifying) return;
            state = State.Idle;
            lens.HideLens();

            var form = new DragForm();
            form.Completed += delegate(Rectangle r, Rectangle scr)
            {
                Settings.CustomW = (float)r.Width / scr.Width;
                Settings.CustomH = (float)r.Height / scr.Height;
                Settings.Shape = Settings.ShapeCustom;
                Settings.Save();
                // 拖完只記住大小，不自動顯示固定的放大鏡（避免畫面卡住），之後長按右鍵就是這個大小
                state = State.Idle;
                tray.ShowBalloonTip(3000, "已設定自定義大小",
                    "長按右鍵就會用這個大小放大", ToolTipIcon.Info);
            };
            form.Show();
        }

        static Icon MakeIcon()
        {
            using (var bmp = new Bitmap(32, 32))
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.Clear(Color.Transparent);
                    using (var handle = new Pen(Color.FromArgb(90, 60, 30), 6f))
                    {
                        handle.StartCap = LineCap.Round;
                        handle.EndCap = LineCap.Round;
                        g.DrawLine(handle, 20, 20, 29, 29);
                    }
                    using (var glass = new SolidBrush(Color.FromArgb(200, 220, 240, 255)))
                        g.FillEllipse(glass, 2, 2, 22, 22);
                    using (var rim = new Pen(Color.FromArgb(255, 140, 0), 3.5f))
                        g.DrawEllipse(rim, 2, 2, 22, 22);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        protected override void ExitThreadCore()
        {
            if (hook != IntPtr.Zero) { Native.UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
            if (keyHook != IntPtr.Zero) { Native.UnhookWindowsHookEx(keyHook); keyHook = IntPtr.Zero; }
            if (tray != null) { tray.Visible = false; tray.Dispose(); }
            lens.HideLens();
            CursorHider.Restore();
            lens.Close();
            base.ExitThreadCore();
        }
    }

    // ───────────────────────── 放大鏡視窗 ─────────────────────────
    class Lens : Form
    {
        Bitmap shot;
        readonly Timer frameTimer;
        readonly ImageAttributes edgeFix = new ImageAttributes();
        bool excludedFromCapture;
        Point cursorInShot;
        DateTime labelUntil = DateTime.MinValue;
        string labelText = "";
        bool pinned;
        bool frozen;             // 固定：鏡片和放大區域都停在 frozenAt
        Point frozenAt;
        bool cursorVisibleInShot;
        Size regionSize = Size.Empty;
        readonly Font labelFont = new Font("Microsoft JhengHei UI", 28f, FontStyle.Bold);

        // 目前的位置與放大範圍
        int gLx, gLy, gW, gH, gSx, gSy, gSw, gSh;
        bool gCircle;
        // 固定後被拖到別處的鏡片位置
        bool hasLensPos;
        Point lensPos;
        // 游標在固定的放大鏡裡：畫面上的箭頭位置 v、真正的滑鼠位置 mapReal
        bool mapping;
        Point v, mapReal;
        // 拖拉移動用的把手
        readonly HandleForm handle;
        public bool Dragging;

        public Lens()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.Black;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
            edgeFix.SetWrapMode(WrapMode.TileFlipXY);   // 避免放大後邊緣出現一條淡淡的線

            frameTimer = new Timer();
            frameTimer.Interval = 30;
            frameTimer.Tick += delegate { UpdateFrame(); };

            handle = new HandleForm(this);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                // 穿透滑鼠、不搶焦點、不出現在工作列
                cp.ExStyle |= Native.WS_EX_LAYERED | Native.WS_EX_TRANSPARENT | Native.WS_EX_TOOLWINDOW
                            | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOPMOST;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Native.SetLayeredWindowAttributes(Handle, 0, 255, Native.LWA_ALPHA);
            // 讓放大鏡自己不會被截到（Windows 10 2004 以後支援），這樣鏡片可以直接蓋在滑鼠上
            try { excludedFromCapture = Native.SetWindowDisplayAffinity(Handle, Native.WDA_EXCLUDEFROMCAPTURE); }
            catch { excludedFromCapture = false; }
        }

        public void ShowLens()
        {
            UpdateFrame();
            if (!Visible) Show();
            frameTimer.Start();
        }

        public void HideLens()
        {
            ExitMapping();
            frameTimer.Stop();
            Hide();
            handle.Hide();
            Dragging = false;
            hasLensPos = false;
            pinned = false;
            frozen = false;
            if (shot != null) { shot.Dispose(); shot = null; }
        }

        public void ChangeZoom(float delta)
        {
            Settings.Zoom = Math.Max(Settings.MinZoom, Math.Min(Settings.MaxZoom, Settings.Zoom + delta));
            Settings.Save();
            ShowLabel(Settings.Zoom.ToString("0.#", CultureInfo.InvariantCulture) + " 倍", 1200);
            if (Visible) UpdateFrame();
        }

        // 固定在目前滑鼠位置（綠色外框），或取消固定（橘色外框、跟著滑鼠）
        public void SetPinned(bool value)
        {
            pinned = value;
            frozen = value;
            hasLensPos = false;
            if (value) frozenAt = Cursor.Position;
            else handle.Hide();
            if (Visible) UpdateFrame();
            Invalidate();
        }

        // ── 固定時：游標移進放大鏡就照「放大後的座標」操作 ──
        // 回傳 true＝這次滑鼠移動由我們處理（吃掉）
        public bool HandlePinnedMove(Point pt)
        {
            if (!Visible || !pinned || Dragging) return false;
            if (mapping)
            {
                int dx = pt.X - mapReal.X, dy = pt.Y - mapReal.Y;
                if (dx == 0 && dy == 0) return true;
                v = new Point(v.X + dx, v.Y + dy);
                if (!InsideLens(v, 0))
                {
                    ExitMapping();
                    return true;
                }
                WarpMapped();
                return true;
            }
            if (InsideLens(pt, 6) && !(handle.Visible && handle.Bounds.Contains(pt)))
            {
                mapping = true;
                v = pt;
                CursorHider.Hide();
                WarpMapped();
                return true;
            }
            return false;
        }

        void WarpMapped()
        {
            float fx = (float)gW / gSw, fy = (float)gH / gSh;
            mapReal = new Point((int)Math.Round(gSx + (v.X - gLx) / fx), (int)Math.Round(gSy + (v.Y - gLy) / fy));
            Native.SetCursorPos(mapReal.X, mapReal.Y);
            Invalidate();
        }

        // 離開放大鏡：真正的滑鼠回到畫面上箭頭的位置
        public void ExitMapping()
        {
            if (!mapping) return;
            mapping = false;
            Native.SetCursorPos(v.X, v.Y);
            CursorHider.Restore();
            Invalidate();
        }

        bool InsideLens(Point p, int inset)
        {
            if (gW <= 0) return false;
            if (gCircle)
            {
                float rx = gW / 2f - inset, ry = gH / 2f - inset;
                if (rx <= 0 || ry <= 0) return false;
                float nx = (p.X - (gLx + gW / 2f)) / rx, ny = (p.Y - (gLy + gH / 2f)) / ry;
                return nx * nx + ny * ny <= 1;
            }
            return p.X >= gLx + inset && p.X < gLx + gW - inset && p.Y >= gLy + inset && p.Y < gLy + gH - inset;
        }

        // 把手拖拉：移動鏡片，放大的內容也跟著換成鏡片底下的區域
        public Point LensLocation { get { return new Point(gLx, gLy); } }

        public void MoveLensTo(Point p)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            p = new Point(Clamp(p.X, vs.Left, vs.Right - gW), Clamp(p.Y, vs.Top, vs.Bottom - gH));
            hasLensPos = true;
            lensPos = p;
            // 鏡片可以排除在截圖外時，放大的就是鏡片正下方的內容；不行的話維持原本的區域（避免截到自己）
            if (excludedFromCapture) frozenAt = new Point(p.X + gW / 2, p.Y + gH / 2);
            UpdateFrame();
        }

        public void ShowLabel(string text, int ms)
        {
            labelText = text;
            labelUntil = DateTime.Now.AddMilliseconds(ms);
            Invalidate();
        }

        void UpdateFrame()
        {
            Point real = Cursor.Position;
            Point p = frozen ? frozenAt : real;     // 固定時以固定點為中心
            Rectangle scr = Screen.FromPoint(p).Bounds;

            bool circle = Settings.Shape == Settings.ShapeCircle;
            int w, h;
            if (Settings.Shape == Settings.ShapeCustom)
            {
                // 自定義：拖拉出來的大小
                w = Math.Max(50, (int)(scr.Width * Settings.CustomW));
                h = Math.Max(50, (int)(scr.Height * Settings.CustomH));
            }
            else
            {
                w = (int)(scr.Width * Settings.WidthFractions[Settings.SizeIndex]);
                h = (int)(w * 0.4f);
                if (circle) { w = (int)(w * Settings.CircleRatio); h = w; }
            }
            float z = Settings.Zoom;

            // 要截取的原始範圍（以滑鼠為中心）
            int sw = Math.Max(1, (int)Math.Round(w / z));
            int sh = Math.Max(1, (int)Math.Round(h / z));
            int sx = Clamp(p.X - sw / 2, scr.Left, scr.Right - sw);
            int sy = Clamp(p.Y - sh / 2, scr.Top, scr.Bottom - sh);

            // 鏡片位置：能排除截圖就直接蓋在滑鼠上；不行就放在滑鼠上方（避免截到自己）
            int lx = p.X - w / 2;
            int ly;
            if (excludedFromCapture) ly = p.Y - h / 2;
            else
            {
                ly = p.Y - h - 40;
                if (ly < scr.Top) ly = p.Y + 40;
            }
            lx = Clamp(lx, scr.Left, scr.Right - w);
            ly = Clamp(ly, scr.Top, scr.Bottom - h);
            if (pinned && hasLensPos)
            {
                Rectangle vs = SystemInformation.VirtualScreen;
                lx = Clamp(lensPos.X, vs.Left, vs.Right - w);
                ly = Clamp(lensPos.Y, vs.Top, vs.Bottom - h);
            }
            gLx = lx; gLy = ly; gW = w; gH = h; gSx = sx; gSy = sy; gSw = sw; gSh = sh; gCircle = circle;

            if (shot == null || shot.Width != sw || shot.Height != sh)
            {
                if (shot != null) shot.Dispose();
                shot = new Bitmap(sw, sh, PixelFormat.Format32bppRgb);
            }
            try
            {
                using (var g = Graphics.FromImage(shot))
                    g.CopyFromScreen(sx, sy, 0, 0, new Size(sw, sh), CopyPixelOperation.SourceCopy);
            }
            catch { /* 例如 UAC 安全桌面時無法截圖，略過這一格 */ }

            cursorInShot = new Point(real.X - sx, real.Y - sy);
            cursorVisibleInShot = cursorInShot.X >= 0 && cursorInShot.Y >= 0 && cursorInShot.X < sw && cursorInShot.Y < sh;

            // 圓形：用視窗區域把圓外切掉
            Size want = circle ? new Size(w, h) : Size.Empty;
            if (want != regionSize)
            {
                regionSize = want;
                if (circle)
                {
                    using (var path = new GraphicsPath())
                    {
                        path.AddEllipse(0, 0, w, h);
                        Region = new Region(path);
                    }
                }
                else
                {
                    Region = null;
                }
            }

            Native.SetWindowPos(Handle, Native.HWND_TOPMOST, lx, ly, w, h,
                Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
            if (pinned) handle.PlaceAbove(new Rectangle(lx, ly, w, h));
            Invalidate();
        }

        static int Clamp(int v, int min, int max)
        {
            if (max < min) return min;
            return v < min ? min : (v > max ? max : v);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            int W = ClientSize.Width, H = ClientSize.Height;

            if (shot != null)
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(shot, new Rectangle(0, 0, W, H), 0, 0, shot.Width, shot.Height, GraphicsUnit.Pixel, edgeFix);

                // 畫一個小箭頭標出滑鼠位置：游標在固定的放大鏡裡時畫在「放大後的位置」
                if (mapping || cursorVisibleInShot)
                {
                    float sxScale = (float)W / shot.Width, syScale = (float)H / shot.Height;
                    float mx = mapping ? v.X - gLx : cursorInShot.X * sxScale;
                    float my = mapping ? v.Y - gLy : cursorInShot.Y * syScale;
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    PointF[] arrow =
                    {
                        new PointF(mx, my), new PointF(mx, my + 22), new PointF(mx + 6, my + 17),
                        new PointF(mx + 10, my + 26), new PointF(mx + 14, my + 24), new PointF(mx + 10, my + 15),
                        new PointF(mx + 17, my + 15)
                    };
                    g.FillPolygon(Brushes.White, arrow);
                    using (var outline = new Pen(Color.Black, 1.5f)) g.DrawPolygon(outline, arrow);
                }
            }

            Color? chosen = Settings.BorderColors[Settings.BorderColor];
            if (chosen.HasValue)
            using (var border = pinned ? new Pen(Color.FromArgb(0, 200, 83), 6f) : new Pen(chosen.Value, 5f))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                if (Settings.Shape == Settings.ShapeCircle)
                    g.DrawEllipse(border, 3, 3, W - 7, H - 7);
                else
                    g.DrawRectangle(border, 2, 2, W - 5, H - 5);
            }

            if (DateTime.Now < labelUntil)
            {
                string text = labelText;
                SizeF sz = g.MeasureString(text, labelFont);
                float bw = sz.Width + 20, bh = sz.Height + 8;
                var box = Settings.Shape == Settings.ShapeCircle
                    ? new RectangleF((W - bw) / 2, H * 0.15f, bw, bh)   // 圓形：放在上方中間
                    : new RectangleF(14, 14, bw, bh);
                using (var bg = new SolidBrush(Color.FromArgb(220, 0, 0, 0))) g.FillRectangle(bg, box);
                using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                    g.DrawString(text, labelFont, Brushes.Yellow, box, fmt);
            }
        }
    }

    // ───────────────────────── 固定時的拖拉把手 ─────────────────────────
    class HandleForm : Form
    {
        readonly Lens lens;
        bool dragging;
        Point dragStart, lensStart;

        public HandleForm(Lens lens)
        {
            this.lens = lens;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(0, 140, 60);
            ForeColor = Color.White;
            Font = new Font("Microsoft JhengHei UI", 16f, FontStyle.Bold);
            Text = "✥ 拖我移動";
            Size = new Size(190, 44);
            Cursor = Cursors.SizeAll;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TOOLWINDOW | Native.WS_EX_NOACTIVATE | Native.WS_EX_TOPMOST;
                return cp;
            }
        }

        public void PlaceAbove(Rectangle lensRect)
        {
            int x = lensRect.X + (lensRect.Width - Width) / 2;
            int y = lensRect.Y - Height - 6;
            if (y < Screen.FromRectangle(lensRect).Bounds.Top) y = lensRect.Y + 6;
            Location = new Point(x, y);
            if (!Visible) Show();
            Native.SetWindowPos(Handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
                Native.SWP_NOACTIVATE | Native.SWP_NOMOVE | Native.SWP_NOSIZE);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            using (var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
                e.Graphics.DrawString(Text, Font, Brushes.White, ClientRectangle, fmt);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            dragging = true;
            lens.Dragging = true;
            dragStart = Cursor.Position;
            lensStart = lens.LensLocation;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (!dragging) return;
            Point c = Cursor.Position;
            lens.MoveLensTo(new Point(lensStart.X + c.X - dragStart.X, lensStart.Y + c.Y - dragStart.Y));
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (!dragging) return;
            dragging = false;
            lens.Dragging = false;
            Capture = false;
        }
    }

    // ───────────────────────── 暫時隱藏系統游標 ─────────────────────────
    // 游標在固定的放大鏡裡時，真正的滑鼠在「放大後對應的位置」，系統游標要藏起來，
    // 改由放大鏡畫箭頭。用空白游標暫時替換，SPI_SETCURSORS 會還原成使用者的游標設定。
    static class CursorHider
    {
        static readonly uint[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 };
        static bool hidden;

        public static void Hide()
        {
            if (hidden) return;
            hidden = true;
            var andMask = new byte[32 * 4];
            var xorMask = new byte[32 * 4];
            for (int i = 0; i < andMask.Length; i++) andMask[i] = 0xFF;
            foreach (uint id in Ids)
            {
                IntPtr blank = Native.CreateCursor(IntPtr.Zero, 0, 0, 32, 32, andMask, xorMask);
                if (blank != IntPtr.Zero) Native.SetSystemCursor(blank, id);   // SetSystemCursor 會接手並釋放 blank
            }
        }

        public static void Restore()
        {
            hidden = false;
            Native.SystemParametersInfo(Native.SPI_SETCURSORS, 0, IntPtr.Zero, 0);
        }
    }

    // ───────────────────────── 拖拉設定大小的畫面 ─────────────────────────
    class DragForm : Form
    {
        public delegate void CompletedHandler(Rectangle selection, Rectangle screen);
        public event CompletedHandler Completed;

        readonly Rectangle scr;
        readonly Font hintFont = new Font("Microsoft JhengHei UI", 28f, FontStyle.Bold);
        bool dragging;
        Point start;
        Rectangle sel = Rectangle.Empty;

        public DragForm()
        {
            scr = Screen.FromPoint(Cursor.Position).Bounds;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Bounds = scr;
            TopMost = true;
            ShowInTaskbar = false;
            BackColor = Color.Black;
            Opacity = 0.6;
            Cursor = Cursors.Cross;
            KeyPreview = true;
            DoubleBuffered = true;
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Activate();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Escape) Close();
            base.OnKeyDown(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                dragging = true;
                start = e.Location;
                sel = new Rectangle(start, Size.Empty);
                Invalidate();
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (dragging)
            {
                sel = Normalize(start, e.Location);
                Invalidate();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (!dragging || e.Button != MouseButtons.Left) return;
            dragging = false;
            sel = Normalize(start, e.Location);
            var r = new Rectangle(sel.X + scr.X, sel.Y + scr.Y, sel.Width, sel.Height);
            Close();
            if (r.Width >= 40 && r.Height >= 40 && Completed != null)
                Completed(r, scr);
        }

        static Rectangle Normalize(Point a, Point b)
        {
            return Rectangle.FromLTRB(Math.Min(a.X, b.X), Math.Min(a.Y, b.Y), Math.Max(a.X, b.X), Math.Max(a.Y, b.Y));
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            using (var fmt = new StringFormat { Alignment = StringAlignment.Center })
                g.DrawString("用滑鼠左鍵拖拉出放大鏡的大小\n（按 Esc 取消）", hintFont, Brushes.White,
                    new RectangleF(0, scr.Height * 0.12f, scr.Width, scr.Height), fmt);
            if (sel.Width > 0 && sel.Height > 0)
            {
                using (var fill = new SolidBrush(Color.FromArgb(90, 90, 90))) g.FillRectangle(fill, sel);
                using (var pen = new Pen(Color.White, 3f)) g.DrawRectangle(pen, sel);
            }
        }
    }

    // ───────────────────────── Win32 API ─────────────────────────
    static class Native
    {
        public const int WH_MOUSE_LL = 14;
        public const int WH_KEYBOARD_LL = 13;
        public const int WM_KEYDOWN = 0x0100;
        public const int WM_KEYUP = 0x0101;
        public const int WM_SYSKEYDOWN = 0x0104;
        public const int WM_SYSKEYUP = 0x0105;
        public const int VK_SPACE = 0x20;
        public const int WM_RBUTTONDOWN = 0x0204;
        public const int WM_RBUTTONUP = 0x0205;
        public const int WM_MOUSEWHEEL = 0x020A;
        public const int WM_MOUSEMOVE = 0x0200;
        public const uint LLMHF_INJECTED = 0x01;
        public const uint SPI_SETCURSORS = 0x0057;

        public const uint INPUT_MOUSE = 0;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;

        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const uint LWA_ALPHA = 0x2;
        public const uint WDA_EXCLUDEFROMCAPTURE = 0x11;

        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;

        public delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public MOUSEINPUT mi;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

        [DllImport("user32.dll")]
        public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern bool SetCursorPos(int X, int Y);

        [DllImport("user32.dll")]
        public static extern IntPtr CreateCursor(IntPtr hInst, int xHotSpot, int yHotSpot, int nWidth, int nHeight, byte[] pvANDPlane, byte[] pvXORPlane);

        [DllImport("user32.dll")]
        public static extern bool SetSystemCursor(IntPtr hcur, uint id);

        [DllImport("user32.dll")]
        public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, IntPtr pvParam, uint fWinIni);

        [DllImport("user32.dll")]
        static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        public static void EnableDpiAwareness()
        {
            // 讓座標以實際像素計算，在 125%/150% 縮放的螢幕上放大位置才會準
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } // Per-Monitor V2
            catch (EntryPointNotFoundException) { }
            try { SetProcessDPIAware(); } catch { }
        }
    }
}
