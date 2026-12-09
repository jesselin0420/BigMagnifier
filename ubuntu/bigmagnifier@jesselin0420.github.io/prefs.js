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
            model: Gtk.StringList.new(['小', '中', '大']),
        });
        settings.bind('lens-size', sizeRow, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(sizeRow);

        const shapeRow = new Adw.ComboRow({
            title: '形狀',
            model: Gtk.StringList.new(['方形', '圓形']),
        });
        settings.bind('shape', shapeRow, 'selected', Gio.SettingsBindFlags.DEFAULT);
        group.add(shapeRow);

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
