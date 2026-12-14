// Placeholder kiosk screen for M1. The real kiosk (mic, answers, sources) comes in M6.
export default function KioskPage() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-16 px-8 py-16 text-center">
      <section lang="en" dir="ltr" className="flex flex-col gap-3">
        <p className="text-sm font-semibold uppercase tracking-widest text-zinc-500">
          Event concierge
        </p>
        <h1 className="text-5xl font-semibold tracking-tight">Dunebridge Tech Summit 2027</h1>
        <p className="text-xl text-zinc-600 dark:text-zinc-400">17 and 18 March 2027</p>
        <p className="text-lg">Ask me anything about the event. Coming soon.</p>
      </section>

      <div aria-hidden="true" className="h-px w-24 bg-zinc-300 dark:bg-zinc-700" />

      <section lang="ar" dir="rtl" className="flex flex-col gap-3">
        <p className="text-sm font-semibold text-zinc-500">مساعد الفعالية</p>
        <h1 className="text-5xl font-semibold leading-tight">قمة ديونبريدج للتقنية 2027</h1>
        <p className="text-xl text-zinc-600 dark:text-zinc-400">17 و18 مارس 2027</p>
        <p className="text-lg">اسألني أي سؤال عن الفعالية. قريباً.</p>
      </section>
    </main>
  );
}
