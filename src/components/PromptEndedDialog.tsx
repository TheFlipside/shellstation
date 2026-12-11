import React, { useId } from "react";
import { Trans, useTranslation } from "react-i18next";
import { hostAsWritten } from "../displayText";
import { DialogKeys } from "./DialogKeys";

interface PromptEndedDialogProps {
  /** What was asked: whether to trust a host's key, or for a login. */
  asked: "hostKey" | "login";
  host: string;
  port: number;
  onClose: () => void;
}

/**
 * Takes the place of a prompt that the backend no longer waits for, so that
 * nothing more is entered into it, and says so.
 *
 * Enter does not close it: one that ends a password typed for the prompt
 * would, and what is typed on would go to the prompt that comes next.
 */
export function PromptEndedDialog({
  asked,
  host,
  port,
  onClose,
}: PromptEndedDialogProps): React.JSX.Element {
  const { t } = useTranslation();
  // One for a host key and one for a login can be open at the same time.
  const id = useId();
  return (
    <div className="dialog-overlay" role="presentation">
      <DialogKeys onEscape={onClose} />
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-text`}
      >
        <h3 className="dialog-title" id={`${id}-title`}>
          {t("promptEnded.title")}
        </h3>
        <div id={`${id}-text`}>
          <p className="dialog-text dialog-quoted-value">
            {/* Escaped and unescaped as in the host key prompt: a host name
                cannot add markup. */}
            <Trans
              i18nKey="promptEnded.host"
              values={{ host: hostAsWritten(host), port }}
              components={{ 1: <strong /> }}
              tOptions={{ interpolation: { escapeValue: true } }}
              shouldUnescape
            />
          </p>
          <p className="dialog-text">
            {t(asked === "hostKey" ? "promptEnded.hostKey" : "promptEnded.login")}
          </p>
        </div>
        <div className="dialog-actions">
          <button type="button" className="dialog-btn dialog-btn-cancel" onClick={onClose}>
            {t("dialog.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
