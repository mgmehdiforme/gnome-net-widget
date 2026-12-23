// "Restart the modem?" dialog (GNOME Shell). Asks for the modem sign-in only
// when none is saved in the keyring.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as CheckBox from 'resource:///org/gnome/shell/ui/checkBox.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

export const RestartDialog = GObject.registerClass(
class NetWidgetRestartDialog extends ModalDialog.ModalDialog {
    /** onConfirm({ user, pass, remember }) or onConfirm(null) to use the saved sign-in. */
    _init({ saved, onConfirm }) {
        super._init({ styleClass: 'prompt-dialog' });
        this.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: 'Restart the modem?',
            description: 'Everyone on this modem loses internet for 1–3 minutes.' +
                (saved ? '' : '\nThe modem only restarts for a signed-in user. Use the password of its web page.'),
        }));
        let user, pass, remember;
        if (!saved) {
            const box = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, style: 'spacing: 10px; margin-top: 12px;' });
            user = new St.Entry({ style_class: 'prompt-dialog-password-entry', text: 'admin', hint_text: 'User name', can_focus: true, x_expand: true, accessible_name: 'Modem user name' });
            pass = new St.PasswordEntry({ style_class: 'prompt-dialog-password-entry', hint_text: 'Modem password', can_focus: true, x_expand: true, accessible_name: 'Modem password' });
            remember = new CheckBox.CheckBox('Remember in the GNOME keyring');
            remember.checked = true;
            box.add_child(user);
            box.add_child(pass);
            box.add_child(remember);
            this.contentLayout.add_child(box);
            this.setInitialKeyFocus(pass);
        }
        const go = () => {
            if (saved) { this.close(); onConfirm(null); return; }
            const u = user.get_text().trim(), p = pass.get_text();
            if (!u || !p) { (u ? pass : user).grab_key_focus(); return; }
            this.close();
            onConfirm({ user: u, pass: p, remember: remember.checked });
        };
        pass?.clutter_text.connect('activate', go);
        this.setButtons([
            { label: 'Cancel', action: () => this.close(), key: Clutter.KEY_Escape, default: saved },
            { label: 'Restart', action: go },
        ]);
    }
});
