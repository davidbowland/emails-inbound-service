import { defaultAccountId } from '../config'
import { Account, ParsedMail, SESReceipt } from '../types'
import { copyAttachmentsToAccount, uploadAttachments } from '../utils/attachments'
import { shouldBounceSender } from '../utils/bounce'
import { forwardEmail } from '../utils/forwarding'
import { log, logError, logWarn } from '../utils/logging'
import { convertParsedContentsToEmail, getParsedMail } from '../utils/parser'
import { classifyEmail, DEFAULT_SPAM_FILTER, getSpamResult, SpamClassification } from '../utils/spam-score'
import {
  bounceReceivedEmail,
  extractAccountFromAddress,
  getAccount,
  notifyReceivedEmail,
  registerReceivedEmail,
} from './emails'
import { copyS3Object, deleteS3Object } from './s3'

interface RecipientProcessingResult {
  bouncedRecipients: Set<string>
  classifiedRecipients: Set<string>
  forwardTargets: Set<string>
  // Account ids, not addresses. Two addresses routinely resolve to one account -- two domains, two letter cases,
  // or an unresolvable address falling back to the default -- and a set of addresses dedupes none of those.
  notifyAccounts: Set<string>
  // Members of validRecipients whose copy is filed to the Spam folder
  spamRecipients: Set<string>
  validRecipients: Set<string>
}

interface RecipientTarget {
  account: Account
  accountId: string
  // The value added to validRecipients: the address itself, or the default account id for the fallback
  storedAs: string
}

// SES spam or virus FAIL is a hard verdict (D-8): never forwarded, never bounced, always filed to Spam (D-4)
const isSesFail = (receipt: SESReceipt): boolean =>
  receipt.spamVerdict?.status === 'FAIL' || receipt.virusVerdict?.status === 'FAIL'

const getRecipientDomains = (recipients: string[]): string[] => [
  ...new Set(
    recipients
      .filter((recipient) => recipient.includes('@'))
      .map((recipient) => recipient.replace(/^.*@/, '').toLowerCase()),
  ),
]

// An unknown address falls back to the default account
const getAccountOrUndefined = async (accountId: string): Promise<Account | undefined> => {
  try {
    return await getAccount(accountId)
  } catch {
    return undefined
  }
}

// A classifier failure must not lose mail: the copy is filed to Spam, which also withholds the forward and the
// notification. Only the error name is logged -- the message could echo message content.
const classifyOrSpam = (
  messageId: string,
  accountId: string,
  ...args: Parameters<typeof classifyEmail>
): SpamClassification => {
  try {
    return classifyEmail(...args)
  } catch (error: any) {
    logWarn('Spam classification failed', { accountId, error: error?.name, messageId })
    return { isSpam: true, ruleIds: ['classifier-error'], score: 0 }
  }
}

// Recording the result must never affect filing, so on a failure the mail is registered without one. The value is the
// optional last argument of registerReceivedEmail: empty when there is no result.
const getSpamResultArgs = (
  messageId: string,
  parsedMail: ParsedMail,
  receipt: SESReceipt,
  envelopeSender: string,
): [ReturnType<typeof getSpamResult>?] => {
  try {
    const spamResult = getSpamResult(parsedMail, receipt, envelopeSender, getRecipientDomains(receipt.recipients))
    return spamResult ? [spamResult] : []
  } catch (error: any) {
    logWarn('Unable to compute spam result', { error: error?.name, messageId })
    return []
  }
}

const processRecipients = async (
  messageId: string,
  receipt: SESReceipt,
  envelopeSender: string,
  parsedMail: ParsedMail,
  sesFail: boolean,
): Promise<RecipientProcessingResult> => {
  const forwardTargets = new Set<string>()
  const bouncedRecipients = new Set<string>()
  const classifiedRecipients = new Set<string>()
  const notifyAccounts = new Set<string>()
  // Targets of every account that classified this message as spam. They are withheld even when a non-spam account
  // also lists them (AC-002): relaying spam to an address its owner filtered it for costs SES reputation (P-3).
  const spamForwardTargets = new Set<string>()
  const spamRecipients = new Set<string>()
  const validRecipients = new Set<string>()

  const adminAccount = await getAccount(defaultAccountId)
  const recipientDomains = getRecipientDomains(receipt.recipients)

  for (const recipient of receipt.recipients) {
    const accountId = extractAccountFromAddress(recipient)
    const account = await getAccountOrUndefined(accountId)
    // The same normalization the resolvable path and the storage path use: the default account id is
    // configuration, so it may be an address, and an account id and an address must never both be added.
    const target: RecipientTarget =
      account === undefined
        ? { account: adminAccount, accountId: extractAccountFromAddress(defaultAccountId), storedAs: defaultAccountId }
        : { account, accountId, storedAs: recipient }

    validRecipients.add(target.storedAs)
    // Bouncing SES-failed mail would be backscatter to a forged sender (AC-042)
    if (!sesFail && shouldBounceSender(envelopeSender, target.account.bounceSenders)) {
      bouncedRecipients.add(recipient)
    } else {
      classifiedRecipients.add(target.storedAs)
      const { isSpam, ruleIds, score } = classifyOrSpam(
        messageId,
        target.accountId,
        parsedMail,
        receipt,
        envelopeSender,
        recipientDomains,
        target.account.spamFilter ?? DEFAULT_SPAM_FILTER,
      )
      const filedAsSpam = sesFail || isSpam
      log('Classified email', { accountId: target.accountId, isSpam: filedAsSpam, messageId, ruleIds, score })
      if (filedAsSpam) {
        spamRecipients.add(target.storedAs)
        target.account.forwardTargets?.forEach((forwardTarget) => spamForwardTargets.add(forwardTarget))
      } else {
        notifyAccounts.add(target.accountId)
        target.account.forwardTargets?.forEach((forwardTarget) => forwardTargets.add(forwardTarget))
      }
    }
  }

  return {
    bouncedRecipients,
    classifiedRecipients,
    forwardTargets: new Set([...forwardTargets].filter((forwardTarget) => !spamForwardTargets.has(forwardTarget))),
    notifyAccounts,
    spamRecipients,
    validRecipients,
  }
}

const deleteInboundObject = async (key: string, context: { messageId: string; size?: number }): Promise<void> => {
  try {
    await deleteS3Object(key)
  } catch (error: any) {
    // A deliberate exception to "only catch expected exceptions": the email is already processed, and one failed delete
    // must not stop the others. Only the error name is logged -- S3 error messages can contain the key.
    logError('Unable to delete inbound object', { error: error?.name, ...context })
  }
}

export const processReceivedEmail = async (
  messageId: string,
  receipt: SESReceipt,
  envelopeSender: string,
): Promise<void> => {
  const sesFail = isSesFail(receipt)
  const parsedMail = await getParsedMail(messageId)
  const { forwardTargets, bouncedRecipients, classifiedRecipients, notifyAccounts, spamRecipients, validRecipients } =
    await processRecipients(messageId, receipt, envelopeSender, parsedMail, sesFail)

  // Once per message: the result does not depend on the account. Bounced mail is registered without it, since the filter
  // never judged that mail and the result would explain it wrongly.
  const spamResultArgs = getSpamResultArgs(messageId, parsedMail, receipt, envelopeSender)

  const attachments = await uploadAttachments(messageId, parsedMail.attachments)

  for (const recipient of validRecipients) {
    const accountId = extractAccountFromAddress(recipient)
    const folder = spamRecipients.has(recipient) ? 'spam' : 'inbox'
    const resultArgs = classifiedRecipients.has(recipient) ? spamResultArgs : []
    await registerReceivedEmail(recipient, messageId, parsedMail, folder, ...resultArgs)
    await copyS3Object(`inbound/${messageId}`, `received/${accountId}/${messageId}`)
    await copyAttachmentsToAccount(accountId, messageId, attachments)
  }

  for (const accountId of notifyAccounts) {
    try {
      await notifyReceivedEmail(accountId, messageId)
    } catch (error: any) {
      // A deliberate exception to "only catch expected exceptions": the email is already stored and copied to
      // S3, so letting this bubble up would re-run the whole inbound flow -- re-registering the email and
      // re-sending any forward. A missed notification is strictly cheaper than a duplicated email.
      // The status separates the three failures this endpoint actually produces -- 403 for a bad key, 404 for a
      // route that is not deployed, undefined for a network timeout -- without logging the error itself, which
      // would carry the x-api-key.
      logWarn('Unable to notify account of received email', { accountId, messageId, status: error?.response?.status })
    }
  }

  // Defense in depth for D-4: a spam recipient adds no forward targets, but SES-failed mail must never leave even if
  // that ever changes
  if (forwardTargets.size > 0 && !sesFail) {
    const targetArray = [...forwardTargets]
    log('Forwarding email', { forwardTargets: targetArray.length, messageId })
    await forwardEmail(
      targetArray,
      messageId,
      convertParsedContentsToEmail(messageId, parsedMail, [...validRecipients]),
      attachments,
    )
  }

  for (const address of bouncedRecipients) {
    const accountId = extractAccountFromAddress(address)
    log('Bouncing email', { accountId, messageId })
    await registerReceivedEmail(address, messageId, parsedMail, 'inbox')
    await bounceReceivedEmail(address, messageId)
  }

  await deleteInboundObject(`inbound/${messageId}`, { messageId })
  for (const attachment of attachments) {
    await deleteInboundObject(attachment.content, { messageId, size: attachment.size })
  }
}
