"use client";

import { useActionState, useEffect, useRef, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { submitScheduleAction } from "@/app/schedule/actions";

function SaveButton() {
  const { pending } = useFormStatus();
  return <button className="primary-button" disabled={pending} type="submit">{pending ? "Αποθήκευση και αποστολή..." : "Αποθήκευση ημερήσιου προγράμματος"}</button>;
}

export function ScheduleActionForms({ children, classId, date }: { children: ReactNode; classId: string; date: string }) {
  const [feedback, formAction, pending] = useActionState(submitScheduleAction, null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (feedback?.previews.length && !dialogRef.current?.open) {
      dialogRef.current?.showModal();
    }
  }, [feedback]);

  return (
    <>
      {feedback ? <div className={`admin-notice ${feedback.noticeType}`} role="status">{feedback.notice}</div> : null}
      <form action={formAction} className="daily-schedule-form">
        <input name="intent" type="hidden" value="save" />
        <input name="classId" type="hidden" value={classId} />
        <input name="date" type="hidden" value={date} />
        {children}
        <div className="teacher-actions schedule-notification-actions">
          <label className="check-field">
            <input name="notifyScreenManagerOnly" type="checkbox" />
            Αποστολή μόνο στον διαχειριστή οθόνης, όχι στους γονείς
          </label>
          <SaveButton />
        </div>
      </form>
      <form action={formAction} className="schedule-resend-form">
        <input name="intent" type="hidden" value="resendScreenManager" />
        <input name="classId" type="hidden" value={classId} />
        <input name="date" type="hidden" value={date} />
        <button className="secondary-button" disabled={pending} type="submit">
          {pending ? "Αποστολή..." : "Επαναποστολή τρέχοντος προγράμματος στον διαχειριστή οθόνης"}
        </button>
      </form>
      <dialog aria-labelledby="schedule-email-preview-title" className="schedule-email-preview" ref={dialogRef}>
        <div className="schedule-email-preview-header">
          <h2 id="schedule-email-preview-title">Μήνυμα που στάλθηκε</h2>
          <button aria-label="Κλείσιμο μηνύματος" className="secondary-button" onClick={() => dialogRef.current?.close()} type="button">Κλείσιμο</button>
        </div>
        {feedback?.previews.map((preview) => (
          <section className="schedule-email-preview-section" key={preview.label}>
            <h3>{preview.label}</h3>
            <p><strong>Θέμα:</strong> {preview.subject}</p>
            <pre>{preview.body}</pre>
          </section>
        ))}
      </dialog>
    </>
  );
}
