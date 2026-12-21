"use client";

/**
 * One calm message for anything that went wrong: a failed answer, or no
 * network. Amber, not red: the kiosk never alarms a visitor. With an action it
 * shows a button (e.g. "Try again"). role="alert" makes screen readers read it
 * once when it appears; a banner that stays up (offline) uses "status".
 */
export function ErrorState({
  message,
  action,
  live = "alert",
  className = "",
}: {
  message: string;
  action?: { label: string; onClick: () => void };
  live?: "alert" | "status";
  className?: string;
}) {
  return (
    <div
      dir="auto"
      className={`flex flex-wrap items-center gap-4 rounded-2xl bg-amber-50 p-4 text-xl text-amber-950 ${className}`}
    >
      <p role={live} className="min-w-0 flex-1">
        {message}
      </p>
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="min-h-14 rounded-full bg-amber-900 px-6 text-lg font-semibold text-white active:bg-amber-950 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-amber-900"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
