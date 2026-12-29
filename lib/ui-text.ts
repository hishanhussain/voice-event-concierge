import type { ConfirmErrorCode, UnavailableReason } from "@/lib/booking";
import type { Lang } from "@/lib/lang";
import { arabicSeconds } from "@/lib/limits";

/**
 * Every piece of kiosk UI text, in both languages. Answers come from the
 * server; this is only the screen around them.
 */
export const UI_TEXT = {
  en: {
    eventName: "Dunebridge Tech Summit 2027",
    eventDates: "17–18 March 2027 · Gulf Standard Time",
    concierge: "Concierge",
    languageLabel: "Language",
    fullscreenEnter: "Full screen",
    fullscreenExit: "Exit full screen",
    speaking: "Speaking",
    attract: {
      title: "Ask me anything about the summit",
      hint: "Tap the microphone and speak, or tap a question.",
      start: "Start in English",
      examples: "For example",
    },
    handoff: {
      title: "Continue on your phone",
      body: "Scan to see your last question and its answer on your phone.",
      qrAlt: "QR code that opens this chat on your phone",
    },
    startOver: "Start over",
    welcomeTitle: "How can I help you today?",
    welcomeBody: "Ask about sessions, speakers, exhibitors, rooms or services. Tap a suggested question or type your own.",
    suggestionsTitle: "Try asking",
    inputPlaceholder: "Type your question…",
    inputLabel: "Your question",
    send: "Ask",
    searching: "Searching the event guide…",
    writing: "Writing the answer…",
    sources: "Sources",
    openSource: (n: number) => `Open source ${n}`,
    close: "Close",
    tryAgain: "Try again",
    listen: "Listen",
    networkError: "I can't reach the concierge service right now. Please try again, or ask the Help Desk in the Entrance 1 lobby.",
    cutOff: "The answer was cut off. Please try again.",
    requestError: "Sorry, something went wrong with that question. Please try again.",
    rateLimited: "Lots of questions at once. Please wait a moment, then try again.",
    offline: "No network connection right now. I'll be ready again as soon as it's back. The Help Desk in the Entrance 1 lobby can help meanwhile.",
    tooLong: (max: number) => `Please keep your question under ${max} characters.`,
    you: "You asked",
    limits: {
      dailyTitle: "Daily free limit reached",
      minuteTitle: "Per-minute free limit reached",
      watchVideo: "Watch the 90-second demo video",
      countdown: (s: number) => `You can ask again in ${s} s`,
      keywordNote: "Answered with keyword search: the free plan allows 3 searches a minute.",
      quotaLeft: (remaining: number, limit: number) => `Free demo: ${remaining} of ${limit} answers left today`,
      quotaEmpty: (time: string) => `Daily free limit reached, more answers in ${time}`,
      perMinute: (used: number, limit: number, unit: "requests" | "tokens") =>
        unit === "tokens" ? `${used} of ${limit} AI tokens this minute` : `${used} of ${limit} questions this minute`,
    },
    voice: {
      start: "Talk: hold the button, or tap it and speak",
      recording: "Listening… let go when you finish, or tap to cancel",
      recordingTap: "Listening… I'll send when you stop talking. Tap to cancel.",
      listening: "Listening… tap to cancel",
      transcribing: "Getting your words…",
      cancel: "Cancel",
      noSpeech: "I didn't catch that. Please try again, a little closer to the microphone.",
      sayAgain: "Please say your question again.",
      tooLong: "That was too long. Please keep your question under 15 seconds.",
      micBlocked: "The microphone is blocked. Allow it in the browser, or type your question.",
      noMic: "No microphone was found. Please type your question.",
      unavailable: "Voice isn't working right now. Please type your question.",
    },
    booking: {
      title: "Book a seat",
      day: (n: number) => `Day ${n}`,
      room: "Room",
      time: "Time",
      seatsLeft: (left: number, total: number) => `${left} of ${total} seats left`,
      expiresIn: "Offer open for",
      notYet: "Nothing is booked until you confirm.",
      sayYesNo: "Say “yes” to book this seat, or “no” to cancel. You can also tap the buttons.",
      sayYesNoHint: "Say “yes” or tap Confirm to book.",
      spokenBooked: (code: string) => `You're booked. Your booking code is ${code}.`,
      spokenCancelled: "Cancelled. Nothing was booked.",
      confirm: "Confirm booking",
      cancel: "Cancel",
      confirming: "Booking your seat…",
      cancelled: "Cancelled. Nothing was booked.",
      bookedTitle: "You're booked",
      codeLabel: "Your booking code",
      codeHint: (room: string) => `Show this code or the QR code at the door of the ${room}.`,
      qrAlt: (code: string) => `QR code for booking ${code}`,
      unavailableTitle: "No booking card",
      unavailable: {
        full: "This session is full. All seats are booked, so it can't be booked now.",
        not_needed: "This session doesn't take bookings, so there is no seat to reserve.",
      } satisfies Record<UnavailableReason, string>,
      errors: {
        invalid: "This booking offer is no longer valid. Please ask me to book again.",
        not_found: "This booking offer is no longer valid. Please ask me to book again.",
        expired: "This booking offer timed out after 2 minutes, so nothing was booked. Please ask me to book again.",
        already_confirmed: "This booking is already confirmed. You don't need to confirm it again.",
        full: "Sorry, this session filled up, so nothing was booked. The Help Desk in the Entrance 1 lobby can help.",
        not_needed: "This session doesn't take bookings, so there is no seat to reserve.",
        rate_limited: "Too many tries. Please wait a moment, then tap Confirm again.",
        failed: "The booking couldn't be saved. Please try again, or ask the Help Desk in the Entrance 1 lobby.",
      } satisfies Record<ConfirmErrorCode, string>,
    },
  },
  ar: {
    eventName: "قمة ديونبريدج للتقنية 2027",
    eventDates: "17 و18 مارس 2027 · توقيت الخليج",
    concierge: "المساعد",
    languageLabel: "اللغة",
    fullscreenEnter: "ملء الشاشة",
    fullscreenExit: "الخروج من ملء الشاشة",
    speaking: "يتحدث",
    attract: {
      title: "اسألني أي شيء عن القمة",
      hint: "اضغط على الميكروفون وتكلّم، أو اختر سؤالًا.",
      start: "ابدأ بالعربية",
      examples: "مثلًا",
    },
    handoff: {
      title: "تابع على هاتفك",
      body: "امسح الرمز لرؤية سؤالك الأخير وإجابته على هاتفك.",
      qrAlt: "رمز QR يفتح هذه المحادثة على هاتفك",
    },
    startOver: "ابدأ من جديد",
    welcomeTitle: "كيف يمكنني مساعدتك اليوم؟",
    welcomeBody: "اسأل عن الجلسات أو المتحدثين أو العارضين أو القاعات أو الخدمات. اختر سؤالًا مقترحًا أو اكتب سؤالك.",
    suggestionsTitle: "جرّب أن تسأل",
    inputPlaceholder: "اكتب سؤالك…",
    inputLabel: "سؤالك",
    send: "اسأل",
    searching: "أبحث في دليل الفعالية…",
    writing: "أكتب الإجابة…",
    sources: "المصادر",
    openSource: (n: number) => `افتح المصدر ${n}`,
    close: "إغلاق",
    tryAgain: "حاول مرة أخرى",
    listen: "استمع",
    networkError: "لا يمكنني الوصول إلى خدمة المساعد الآن. يرجى المحاولة مرة أخرى أو السؤال في مكتب المساعدة في ردهة المدخل 1.",
    cutOff: "انقطعت الإجابة. يرجى المحاولة مرة أخرى.",
    requestError: "عذرًا، حدث خطأ في هذا السؤال. يرجى المحاولة مرة أخرى.",
    rateLimited: "أسئلة كثيرة في وقت قصير. يرجى الانتظار لحظة ثم المحاولة مرة أخرى.",
    offline: "لا يوجد اتصال بالشبكة الآن. سأكون جاهزًا فور عودته. يمكن لمكتب المساعدة في ردهة المدخل 1 مساعدتك في الأثناء.",
    tooLong: (max: number) => `يرجى ألا يزيد سؤالك عن ${max} حرف.`,
    you: "سألت",
    limits: {
      dailyTitle: "تم بلوغ الحد اليومي المجاني",
      minuteTitle: "تم بلوغ حد الدقيقة المجاني",
      watchVideo: "شاهد فيديو العرض (90 ثانية)",
      countdown: (s: number) => `يمكنك السؤال مرة أخرى بعد ${arabicSeconds(s)}`,
      keywordNote: "تمت الإجابة بالبحث بالكلمات: تسمح الخطة المجانية بثلاث عمليات بحث في الدقيقة.",
      quotaLeft: (remaining: number, limit: number) => `عرض مجاني: بقيت ${remaining} من ${limit} إجابة اليوم`,
      quotaEmpty: (time: string) => `تم بلوغ الحد اليومي المجاني، ستتوفر إجابات أخرى بعد ${time}`,
      perMinute: (used: number, limit: number, unit: "requests" | "tokens") =>
        unit === "tokens" ? `${used} من ${limit} رمز ذكاء اصطناعي هذه الدقيقة` : `${used} من ${limit} أسئلة هذه الدقيقة`,
    },
    voice: {
      start: "تحدّث: اضغط مع الاستمرار، أو اضغط مرة وتكلّم",
      recording: "أستمع… اترك الزر عند الانتهاء، أو اضغط للإلغاء",
      recordingTap: "أستمع… سأرسل سؤالك عندما تتوقف عن الكلام. اضغط للإلغاء.",
      listening: "أستمع… اضغط للإلغاء",
      transcribing: "أكتب كلامك…",
      cancel: "إلغاء",
      noSpeech: "لم أسمعك جيدًا. حاول مرة أخرى واقترب قليلًا من الميكروفون.",
      sayAgain: "من فضلك أعد قول سؤالك.",
      tooLong: "السؤال طويل جدًا. يرجى ألا يزيد عن 15 ثانية.",
      micBlocked: "الميكروفون محظور. اسمح به في المتصفح أو اكتب سؤالك.",
      noMic: "لم يتم العثور على ميكروفون. يرجى كتابة سؤالك.",
      unavailable: "الصوت لا يعمل الآن. يرجى كتابة سؤالك.",
    },
    booking: {
      title: "حجز مقعد",
      day: (n: number) => `اليوم ${n}`,
      room: "القاعة",
      time: "الوقت",
      seatsLeft: (left: number, total: number) => `المقاعد المتبقية: ${left} من ${total}`,
      expiresIn: "ينتهي العرض خلال",
      notYet: "لن يتم الحجز إلا بعد التأكيد.",
      sayYesNo: "قل «نعم» لحجز المقعد، أو «لا» للإلغاء. يمكنك أيضًا الضغط على الأزرار.",
      sayYesNoHint: "قل «نعم» أو اضغط «تأكيد الحجز» للحجز.",
      spokenBooked: (code: string) => `تم الحجز. رمز الحجز هو ${code}.`,
      spokenCancelled: "تم الإلغاء. لم يتم أي حجز.",
      confirm: "تأكيد الحجز",
      cancel: "إلغاء",
      confirming: "جارٍ حجز مقعدك…",
      cancelled: "تم الإلغاء. لم يُحجز أي مقعد.",
      bookedTitle: "تم الحجز",
      codeLabel: "رمز الحجز",
      codeHint: (room: string) => `أظهر هذا الرمز أو رمز QR عند باب ${room}.`,
      qrAlt: (code: string) => `رمز QR للحجز ${code}`,
      unavailableTitle: "لا توجد بطاقة حجز",
      unavailable: {
        full: "اكتملت المقاعد في هذه الجلسة، لذا لا يمكن حجزها الآن.",
        not_needed: "هذه الجلسة لا تحتاج إلى حجز، فلا يوجد مقعد لحجزه.",
      } satisfies Record<UnavailableReason, string>,
      errors: {
        invalid: "عرض الحجز هذا لم يعد صالحًا. اطلب الحجز مرة أخرى من فضلك.",
        not_found: "عرض الحجز هذا لم يعد صالحًا. اطلب الحجز مرة أخرى من فضلك.",
        expired: "انتهت مهلة عرض الحجز بعد دقيقتين، ولم يُحجز أي مقعد. اطلب الحجز مرة أخرى من فضلك.",
        already_confirmed: "هذا الحجز مؤكد بالفعل، ولا حاجة لتأكيده مرة أخرى.",
        full: "عذرًا، اكتملت المقاعد في هذه الجلسة ولم يتم الحجز. يمكن لمكتب المساعدة في ردهة المدخل 1 مساعدتك.",
        not_needed: "هذه الجلسة لا تحتاج إلى حجز، فلا يوجد مقعد لحجزه.",
        rate_limited: "محاولات كثيرة. يرجى الانتظار لحظة ثم الضغط على «تأكيد الحجز» مرة أخرى.",
        failed: "تعذر حفظ الحجز. يرجى المحاولة مرة أخرى أو السؤال في مكتب المساعدة في ردهة المدخل 1.",
      } satisfies Record<ConfirmErrorCode, string>,
    },
  },
} satisfies Record<Lang, unknown>;

export type UiText = (typeof UI_TEXT)["en"];

/**
 * Six suggested questions per language. Each one is answerable from data/
 * (the expected answer is noted), and between them they cover the agenda,
 * exhibitors, FAQs and venue guide. The Arabic set includes a time range and
 * a booth code, for the right-to-left check in PLAN.md M6.
 */
export const SUGGESTED_QUESTIONS: Record<Lang, readonly string[]> = {
  en: [
    "Where is lunch on day 1?", // Food Court, Hall B, 12:30-13:30 (D1-07)
    "When does the opening keynote start?", // 09:00, Main Stage (D1-01)
    "How much is parking?", // P1, AED 30 a day, free for VIP (FAQ)
    "Which booth is Tessera Robotics at?", // Hall A, A04 (E04)
    "How do I join a workshop?", // Standard or VIP, register in the app (FAQ)
    "Where are the prayer rooms?", // Hall B ground floor, near Entrance 2 (FAQ)
  ],
  ar: [
    "متى وأين الغداء في اليوم الأول؟", // 12:30-13:30, Food Court (D1-07)
    "أين جناح Lumen Displays؟", // Hall B, B04 (E14)
    "أين غرفة الصلاة؟", // Hall B ground floor, near Entrance 2 (FAQ)
    "أين يمكنني ركن سيارتي؟", // P1, AED 30 a day (FAQ)
    "متى تفتح الأبواب يوم 17 مارس؟", // 08:00-19:00 (FAQ)
    "كم سعر التذكرة العادية وماذا تشمل؟", // AED 750 (FAQ)
  ],
};

/** The language toggle's labels, each in its own language. */
export const LANGUAGE_NAMES: Record<Lang, string> = { en: "EN", ar: "عربي" };

/** Friendly names for the data files, shown on source chips and cards. */
export const SOURCE_FILE_NAMES: Record<string, Record<Lang, string>> = {
  "agenda.csv": { en: "Agenda", ar: "جدول الفعالية" },
  "speakers.md": { en: "Speakers", ar: "المتحدثون" },
  "exhibitors.csv": { en: "Exhibitors", ar: "العارضون" },
  "faqs.md": { en: "FAQ", ar: "الأسئلة الشائعة" },
  "venue-guide.pdf": { en: "Venue guide", ar: "دليل المكان" },
};
