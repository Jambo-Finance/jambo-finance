/** Explicit product topics, never inferred from a subject or message. A topic
 * labels a general ticket; it confers no Account, Case or recovery authority. */
export const generalSupportCategories = [
  'lostAuthenticator', 'lostEmail', 'forgotPassword', 'missingCode',
  'passkeyTrouble', 'otherAccount', 'generalQuestion',
] as const;

export type GeneralSupportCategory = typeof generalSupportCategories[number];

export function isGeneralSupportCategory(value: unknown): value is GeneralSupportCategory {
  return typeof value === 'string' && generalSupportCategories.some(category => category === value);
}

/** Unspecified and broad topics need the customer's actual question. Concrete
 * sign-in topics already state a reviewable problem without private details. */
export function supportCategoryRequiresDetails(category: GeneralSupportCategory | null) {
  return category === null || category === 'generalQuestion' || category === 'otherAccount';
}
