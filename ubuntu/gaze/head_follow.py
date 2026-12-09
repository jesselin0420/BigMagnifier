#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BigMagnifier 頭部追蹤（原型）

用 webcam 偵測你的臉，頭往哪邊轉／移，放大鏡就往哪邊走。
放大鏡本身是 GNOME 擴充功能 BigMagnifier，這支程式只負責告訴它「要去哪裡」。

用法：
    python3 head_follow.py            # 用 webcam
    python3 head_follow.py --demo     # 沒有鏡頭：放大鏡自己繞圈，測試用
    python3 head_follow.py --camera 1 # 用第二支鏡頭

預覽視窗的按鍵：
    C 或 空白鍵  重新校正（先看螢幕正中央再按）
    + / -        靈敏度（頭動一點點就移很多／要動多一點才移）
    Q 或 Esc     結束

需要：python3-opencv（pip install opencv-python），GNOME 上裝好 BigMagnifier 擴充功能。
"""

import argparse
import math
import signal
import sys
import time

from gi.repository import Gio, GLib

BUS_NAME = 'org.gnome.Shell'
OBJ_PATH = '/io/github/jesselin0420/BigMagnifier'
IFACE = 'io.github.jesselin0420.BigMagnifier'


class Magnifier:
    """透過 D-Bus 控制 GNOME 裡的放大鏡"""

    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def _call(self, method, args=None):
        try:
            self.bus.call_sync(BUS_NAME, OBJ_PATH, IFACE, method, args, None,
                               Gio.DBusCallFlags.NONE, 500, None)
            return True
        except GLib.Error as e:
            print('無法連到放大鏡擴充功能：', e.message, file=sys.stderr)
            print('請確認 BigMagnifier 已安裝、已啟用，而且裝完後有登出再登入。', file=sys.stderr)
            return False

    def start(self):
        return self._call('FollowStart')

    def move(self, x, y):
        return self._call('FollowTo', GLib.Variant('(dd)', (x, y)))

    def stop(self):
        self._call('FollowStop')


class Smoother:
    """讓放大鏡平順移動：小抖動不理它，大移動慢慢跟上"""

    def __init__(self, alpha=0.25, deadzone=0.012):
        self.alpha = alpha
        self.deadzone = deadzone
        self.x = self.y = 0.5
        self.tx = self.ty = 0.5

    def update(self, x, y):
        # 跟目前目標差很少就當作沒動（頭本來就會微微晃）
        if math.hypot(x - self.tx, y - self.ty) > self.deadzone:
            self.tx, self.ty = x, y
        self.x += (self.tx - self.x) * self.alpha
        self.y += (self.ty - self.y) * self.alpha
        return self.x, self.y


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def run_demo(mag):
    print('示範模式：放大鏡會繞 8 字 20 秒（按 Ctrl+C 提早結束）')
    if not mag.start():
        return 1
    t0 = time.time()
    while time.time() - t0 < 20:
        t = time.time() - t0
        x = 0.5 + 0.3 * math.sin(t * 0.8)
        y = 0.5 + 0.25 * math.sin(t * 1.6)
        if not mag.move(x, y):
            return 1
        time.sleep(1 / 30)
    mag.stop()
    return 0


def run_camera(mag, camera, gain, preview):
    import cv2

    cap = cv2.VideoCapture(camera)
    if not cap.isOpened():
        print(f'打不開鏡頭 {camera}。請確認 webcam 有接上（ls /dev/video*），或用 --camera 換一支。',
              file=sys.stderr)
        return 1
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)

    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
    if cascade.empty():
        print('找不到 OpenCV 的人臉模型', file=sys.stderr)
        return 1

    if not mag.start():
        return 1

    smooth = Smoother()
    center = None           # 校正時臉的位置（看螢幕正中央）
    calib = []              # 校正中收集的位置
    calib_until = time.time() + 1.5
    face_box = None
    last_seen = 0.0
    print('校正中：請看螢幕正中央，頭不要動…')

    def recalibrate():
        nonlocal center, calib, calib_until
        center = None
        calib = []
        calib_until = time.time() + 1.5
        print('重新校正：請看螢幕正中央…')

    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                print('鏡頭讀取失敗', file=sys.stderr)
                break
            h, w = frame.shape[:2]

            # 縮小一半再找臉，比較快
            small = cv2.resize(frame, (w // 2, h // 2))
            gray = cv2.equalizeHist(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))
            faces = cascade.detectMultiScale(gray, scaleFactor=1.15, minNeighbors=5, minSize=(50, 50))

            if len(faces) > 0:
                fx, fy, fw, fh = max(faces, key=lambda f: f[2] * f[3])     # 最大的那張臉
                face_box = (fx * 2, fy * 2, fw * 2, fh * 2)
                last_seen = time.time()
                # 臉的中心（0～1）；用臉的寬度當尺度，人離鏡頭遠近都差不多靈敏
                cx = (fx + fw / 2) / (w / 2)
                cy = (fy + fh * 0.45) / (h / 2)
                size = fw / (w / 2)

                if center is None:
                    calib.append((cx, cy, size))
                    if time.time() >= calib_until and len(calib) >= 5:
                        n = len(calib)
                        center = (sum(c[0] for c in calib) / n, sum(c[1] for c in calib) / n,
                                  sum(c[2] for c in calib) / n)
                        print('校正完成，開始跟著頭移動')
                else:
                    ccx, ccy, csize = center
                    # 鏡頭畫面左右相反：頭往右移，臉在畫面裡往左
                    dx = -(cx - ccx) / csize
                    dy = (cy - ccy) / csize
                    tx = clamp(0.5 + dx * gain, 0, 1)
                    ty = clamp(0.5 + dy * gain * 1.3, 0, 1)    # 上下動作通常比較小，放大一點
                    sx, sy = smooth.update(tx, ty)
                    if not mag.move(sx, sy):
                        break
            elif time.time() - last_seen > 1.0:
                face_box = None     # 一秒沒看到臉：放大鏡停在原地

            # 臉不見時也要定時告訴擴充功能「我還在」，不然 3 秒後放大鏡會自動收起
            if center is not None and (face_box is None):
                mag.move(smooth.x, smooth.y)

            if preview:
                view = cv2.flip(frame, 1)   # 像鏡子一樣顯示，比較直覺
                if face_box:
                    x, y, bw, bh = face_box
                    cv2.rectangle(view, (w - x - bw, y), (w - x, y + bh), (0, 200, 0), 2)
                status = 'calibrating: look at screen center' if center is None else f'tracking  gain={gain:.1f}'
                if face_box is None:
                    status = 'no face'
                cv2.putText(view, status, (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 255), 2)
                cv2.putText(view, 'C/Space: recalibrate  +/-: gain  Q: quit', (10, h - 15),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1)
                cv2.imshow('BigMagnifier head tracking', view)
                key = cv2.waitKey(1) & 0xFF
                if key in (ord('q'), ord('Q'), 27):
                    break
                if key in (ord('c'), ord('C'), ord(' ')):
                    recalibrate()
                elif key in (ord('+'), ord('=')):
                    gain = min(gain + 0.5, 15)
                elif key in (ord('-'), ord('_')):
                    gain = max(gain - 0.5, 0.5)
    finally:
        mag.stop()
        cap.release()
        if preview:
            cv2.destroyAllWindows()
    return 0


def main():
    ap = argparse.ArgumentParser(description='BigMagnifier 頭部追蹤（原型）')
    ap.add_argument('--demo', action='store_true', help='不用鏡頭，放大鏡自己繞圈（測試用）')
    ap.add_argument('--camera', type=int, default=0, help='鏡頭編號（預設 0）')
    ap.add_argument('--gain', type=float, default=3.0, help='靈敏度（預設 3，越大頭動越少就移越多）')
    ap.add_argument('--no-preview', action='store_true', help='不顯示鏡頭預覽視窗')
    args = ap.parse_args()

    mag = Magnifier()

    def on_signal(*_):
        mag.stop()
        sys.exit(0)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    if args.demo:
        return run_demo(mag)
    return run_camera(mag, args.camera, args.gain, not args.no_preview)


if __name__ == '__main__':
    sys.exit(main())
