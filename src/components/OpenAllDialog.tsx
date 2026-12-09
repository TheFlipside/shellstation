import React, { useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom";
import { useTranslation } from "react-i18next";
import { nameForNotice } from "../sessionLogNotice";
import { DialogKeys } from "./DialogKeys";

interface OpenAllDialogProps {
  /** The folder's name, as the tree shows it. */
  folderName: string;
  /** How many sessions would be opened. */
  count: number;
  /**
   * Open them. `warnAgain` is false where the user checked that they do
   * not want to be asked again.
   */
  onConfirm: (warnAgain: boolean) => void;
  onCancel: () => void;
}

/**
 * Asks before **Open All Sessions** opens more sessions than the warning is
 * set to start above. Its box takes the user's word that they do not want to
 * be asked again, which counts only with Open: Cancel leaves the setting as
 * it is.
 *
 * Enter is not bound, and the first focus is on Cancel, as in the dialog
 * that confirms a paste of many lines: the dialog is there to keep many
 * connections from being opened by mistake, so a stray Enter, as from the
 * key that picked the menu item, must not open them. Open takes a click, or
 * Tab to it and Space or Enter there; Escape cancels.
 *
 * The folder's name can be another user's in PostgreSQL mode, so it is
 * quoted as a notice quotes a session's (`nameForNotice`): without the
 * characters that change how text displays, and cut short.
 */
export function OpenAllDialog({
  folderName,
  count,
  onConfirm,
  onCancel,
}: OpenAllDialogProps): React.JSX.Element {
  const { t } = useTranslation();
  const [dontWarn, setDontWarn] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const confirm = (): void => {
    onConfirm(!dontWarn);
  };

  return ReactDOM.createPortal(
    <div className="dialog-overlay" role="presentation">
      <DialogKeys onEscape={onCancel} />
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="open-all-title">
        <h3 id="open-all-title" className="dialog-title">
          {t("openAll.title")}
        </h3>
        <p className="dialog-text">{t("openAll.message", { name: nameForNotice(folderName) })}</p>
        <p className="dialog-text">{t("openAll.count", { count: String(count) })}</p>
        <div className="dialog-field dialog-field-row">
          <input
            type="checkbox"
            id="open-all-dont-warn"
            checked={dontWarn}
            onChange={(e) => {
              setDontWarn(e.target.checked);
            }}
          />
          <label htmlFor="open-all-dont-warn">{t("openAll.dontWarnAgain")}</label>
        </div>
        <p className="dialog-text">{t("openAll.settingsHint")}</p>
        <div className="dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="dialog-btn dialog-btn-cancel"
            onClick={onCancel}
          >
            {t("dialog.cancel")}
          </button>
          <button type="button" className="dialog-btn dialog-btn-primary" onClick={confirm}>
            {t("openAll.confirm")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
