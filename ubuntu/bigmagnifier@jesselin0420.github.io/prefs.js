import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class BigMagnifierPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: '放大鏡設定',
            description: '按住右鍵 → 放大鏡出現；按住時轉滾輪 → 倍率；按住時按空白鍵 → 固定在原地',
        });

        const zoomRow = new Adw.SpinRow({
            title: '放大倍率',
            digits: 1,
            adjustment: new Gtk.Adjustment({lower: 1.5, upper: 8, step_increment: 0.5, page_increment: 1}),
        });
        settings.bind('zoom', zoomRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(zoomRow);

        const sizeRow = new Adw.ComboRow({
            title: '放大鏡大小',
            subtitle: '方形和圓形用；自定義形狀的大小由拖拉決定',
            model: Gtk.StringList.new(['小', '中', '大']),
        });
        settings.bind('lens-size', sizeRow, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(sizeRow);

        const shapeRow = new Adw.ComboRow({
            title: '形狀',
            model: Gtk.StringList.new(['方形', '圓形', '自定義']),
        });
        settings.bind('shape', shapeRow, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(shapeRow);

        const dragRow = new Adw.ActionRow({
            title: '自定義形狀：用滑鼠拖拉',
            subtitle: '按下後螢幕會變暗，用左鍵拖拉出放大鏡的大小（Esc 取消）',
        });
        const dragButton = new Gtk.Button({label: '開始拖拉', valign: Gtk.Align.CENTER});
        dragButton.connect('clicked', () => settings.set_boolean('drag-request', true));
        dragRow.add_suffix(dragButton);
        group.add(dragRow);

        const colorRow = new Adw.ComboRow({
            title: '外框顏色',
            subtitle: '固定時外框會變綠色（選「透明」則一直沒有外框）',
            model: Gtk.StringList.new(['橘色', '紅色', '藍色', '黃色', '白色', '黑色', '透明（無外框）']),
        });
        settings.bind('border-color', colorRow, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(colorRow);

        const holdRow = new Adw.SpinRow({
            title: '按住多久才出現（毫秒）',
            subtitle: '數字越小越快出現，太小容易跟一般右鍵搞混',
            adjustment: new Gtk.Adjustment({lower: 100, upper: 1000, step_increment: 50, page_increment: 100}),
        });
        settings.bind('hold-ms', holdRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(holdRow);

        page.add(group);
        window.add(page);
    }
}
