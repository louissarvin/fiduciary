import type { Books } from '@/lib/api/schemas'

/** Label and value for each live counter, straight from /books network figures. */
export const counterValues = (
  n: Books['network'],
): Array<[string, number | null | undefined]> => [
  ['Audits published', n.auditsPublished],
  ['Cases on the docket', n.cases],
  ['Accounts touched', n.accountsTouched],
  ['HCS messages', n.hcsMessagesPublished],
]
