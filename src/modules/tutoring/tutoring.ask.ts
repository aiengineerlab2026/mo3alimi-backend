/**
 * Extra questions a learner types to the tutor. Does not count CHECK replies
 * ("Is that clear?") or answers on a scored part.
 */
export function countsAsAsk(
  action: string,
  text: string | undefined,
  part: { question: string | null; options: { text: string }[] | null } | null | undefined,
): boolean {
  if (action !== 'message' || !text?.trim()) return false;
  if (part?.question) return false;
  if (part?.options?.some((o, j) => text === `${String.fromCharCode(65 + j)}) ${o.text}`)) return false;
  return true;
}

export const ASK_CAP = {
  ar: 'وصلت إلى حد الأسئلة المسموح بها في هذا القسم. استخدم «فهمت» أو «اشرح مرة أخرى» أو «تخطَّ» للمتابعة.',
  en: "You've asked all the questions allowed for this section. Use I understand, Explain again, or Skip to continue.",
} as const;
