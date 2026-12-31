import {
  attachment,
  email,
  messageId,
  parsedContents,
  receipt,
  spamVerdictReceipt,
  uploadedAttachment,
  virusVerdictReceipt,
} from '../__mocks__'
import * as emails from '@services/emails'
import { processReceivedEmail } from '@services/incoming-email'
import * as s3 from '@services/s3'
import { SESReceipt } from '@types'
import * as attachments from '@utils/attachments'
import * as bounce from '@utils/bounce'
import * as forwarding from '@utils/forwarding'
import * as logging from '@utils/logging'
import * as parser from '@utils/parser'
import * as spamScore from '@utils/spam-score'

jest.mock('@services/emails')
jest.mock('@services/s3')
jest.mock('@utils/attachments')
jest.mock('@utils/bounce')
jest.mock('@utils/forwarding')
jest.mock('@utils/logging')
jest.mock('@utils/parser')
jest.mock('@utils/spam-score')

const notSpam = { isSpam: false, ruleIds: [], score: 1 }
const spam = { isSpam: true, ruleIds: ['phrase'], score: 0 }

const receiptFor = (recipients: string[], base: SESReceipt = receipt): SESReceipt => ({ ...base, recipients })

describe('incoming-email service', () => {
  describe('processReceivedEmail', () => {
    const recipients = ['e@mail.address', 'f@mail.address']
    const senderEmail = 'sender@example.com'

    beforeAll(() => {
      jest.mocked(attachments).uploadAttachments.mockResolvedValue([uploadedAttachment])
      jest.mocked(bounce).shouldBounceSender.mockReturnValue(false)
      // Mirrors the real implementation, which lowercases (src/services/emails.ts)
      jest.mocked(emails).extractAccountFromAddress.mockImplementation((email) => email.split('@')[0].toLowerCase())
      jest.mocked(parser).convertParsedContentsToEmail.mockReturnValue(email)
      jest.mocked(parser).getParsedMail.mockResolvedValue(parsedContents)
      jest.mocked(spamScore).classifyEmail.mockReturnValue(notSpam)
    })

    it('should register received email for valid recipients', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
        recipients[0],
        messageId,
        parsedContents,
        'inbox',
        undefined,
      )
      expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
        recipients[1],
        messageId,
        parsedContents,
        'inbox',
        undefined,
      )
    })

    it('should copy S3 objects for valid recipients', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/e/${messageId}`)
      expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/f/${messageId}`)
    })

    it('should copy attachments to account folders', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(attachments.copyAttachmentsToAccount).toHaveBeenCalledWith('e', messageId, [uploadedAttachment])
      expect(attachments.copyAttachmentsToAccount).toHaveBeenCalledWith('f', messageId, [uploadedAttachment])
    })

    it('should use admin account when recipient account does not exist', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['admin@example.com'] }) // admin account for processRecipients
        .mockRejectedValueOnce(new Error('Account not found')) // first recipient in processRecipients
        .mockRejectedValueOnce(new Error('Account not found')) // second recipient in processRecipients

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/admin/${messageId}`)
      expect(emails.registerReceivedEmail).toHaveBeenCalledWith('admin', messageId, parsedContents, 'inbox', undefined)
      expect(attachments.copyAttachmentsToAccount).toHaveBeenCalledWith('admin', messageId, [uploadedAttachment])
    })

    it('should delete inbound S3 objects after processing', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(s3.deleteS3Object).toHaveBeenCalledWith(`inbound/${messageId}`)
      expect(s3.deleteS3Object).toHaveBeenCalledWith(uploadedAttachment.content)
    })

    it('should process the email without an attachment that was not uploaded', async () => {
      const mailWithLostAttachment = {
        ...parsedContents,
        attachments: [{ ...attachment, cid: 'lost' }, attachment],
      }
      jest.mocked(parser).getParsedMail.mockResolvedValueOnce(mailWithLostAttachment)
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [], forwardTargets: ['forward@example.com'] })

      await processReceivedEmail(messageId, receiptFor(['e@mail.address']), senderEmail)

      expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
        'e@mail.address',
        messageId,
        mailWithLostAttachment,
        'inbox',
        undefined,
      )
      expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/e/${messageId}`)
      expect(attachments.copyAttachmentsToAccount).toHaveBeenCalledWith('e', messageId, [uploadedAttachment])
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('e', messageId)
      expect(forwarding.forwardEmail).toHaveBeenCalledWith(['forward@example.com'], messageId, email, [
        uploadedAttachment,
      ])
      expect(jest.mocked(s3.deleteS3Object).mock.calls).toEqual([
        [`inbound/${messageId}`],
        [uploadedAttachment.content],
      ])
    })

    it('should delete the remaining objects and log when deletes fail', async () => {
      const failing = { ...uploadedAttachment, content: `inbound/${messageId}/private-cid`, size: 12 }
      const s3Error = Object.assign(new Error('Access denied to private-cid'), { name: 'AccessDenied' })
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })
      jest.mocked(attachments).uploadAttachments.mockResolvedValueOnce([failing, uploadedAttachment])
      // The first delete is of the raw message
      jest.mocked(s3).deleteS3Object.mockRejectedValueOnce(s3Error).mockRejectedValueOnce(s3Error)

      await expect(processReceivedEmail(messageId, receiptFor(recipients), senderEmail)).resolves.toBeUndefined()

      expect(s3.deleteS3Object).toHaveBeenCalledWith(uploadedAttachment.content)
      expect(jest.mocked(logging.logError).mock.calls).toEqual([
        ['Unable to delete inbound object', { error: 'AccessDenied', messageId }],
        ['Unable to delete inbound object', { error: 'AccessDenied', messageId, size: 12 }],
      ])
    })

    it('should upload attachments', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(attachments.uploadAttachments).toHaveBeenCalledWith(messageId, [attachment])
    })

    it('should pass parsed mail contents to convertParsedContentsToEmail when forwarding', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward@example.com'] }) // first recipient
        .mockResolvedValueOnce({ bounceSenders: [] }) // second recipient

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(parser.convertParsedContentsToEmail).toHaveBeenCalledWith(messageId, parsedContents, recipients)
    })

    it('should forward email when forward targets exist', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward@example.com'] }) // first recipient
        .mockResolvedValueOnce({ bounceSenders: [] }) // second recipient

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(forwarding.forwardEmail).toHaveBeenCalledWith(['forward@example.com'], messageId, email, [
        uploadedAttachment,
      ])
    })

    it('should not forward email when no forward targets exist', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(forwarding.forwardEmail).not.toHaveBeenCalled()
    })

    it('should bounce only specific recipients when some should be bounced', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockResolvedValueOnce({ bounceSenders: ['sender@example.com'] }) // first recipient
        .mockResolvedValueOnce({ bounceSenders: [] }) // second recipient
      jest
        .mocked(bounce)
        .shouldBounceSender.mockReturnValueOnce(true) // first recipient should bounce
        .mockReturnValueOnce(false) // second recipient should not bounce

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(emails.bounceReceivedEmail).toHaveBeenCalledWith('e@mail.address', messageId)
      expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
        'f@mail.address',
        messageId,
        parsedContents,
        'inbox',
        undefined,
      )
      expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/f/${messageId}`)
    })

    it('should not forward emails for bounced recipients', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account for processRecipients
        .mockResolvedValueOnce({ bounceSenders: ['sender@example.com'], forwardTargets: ['forward@example.com'] }) // first recipient
        .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward2@example.com'] }) // second recipient
      jest
        .mocked(bounce)
        .shouldBounceSender.mockReturnValueOnce(true) // first recipient should bounce
        .mockReturnValueOnce(false) // second recipient should not bounce

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(forwarding.forwardEmail).toHaveBeenCalledWith(['forward2@example.com'], messageId, expect.any(Object), [
        uploadedAttachment,
      ])
      expect(parser.convertParsedContentsToEmail).toHaveBeenCalledWith(messageId, parsedContents, [
        'e@mail.address',
        'f@mail.address',
      ])
    })

    it('should notify every valid recipient account', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('e', messageId)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
    })

    it('should not notify bounced recipients', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockResolvedValueOnce({ bounceSenders: ['sender@example.com'] }) // first recipient
        .mockResolvedValueOnce({ bounceSenders: [] }) // second recipient
      jest
        .mocked(bounce)
        .shouldBounceSender.mockReturnValueOnce(true) // first recipient should bounce
        .mockReturnValueOnce(false) // second recipient should not bounce

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
    })

    it('should notify the default account when the recipient account does not exist', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockRejectedValueOnce(new Error('Account not found')) // first recipient
        .mockRejectedValueOnce(new Error('Account not found')) // second recipient

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('admin', messageId)
    })

    it('should notify once when a resolvable recipient and an unresolvable one both land on the default account', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin account
        .mockResolvedValueOnce({ bounceSenders: [] }) // admin@dbowland.com resolves
        .mockRejectedValueOnce(new Error('Account not found')) // ghost@dbowland.com falls back to admin

      await processReceivedEmail(messageId, receiptFor(['admin@dbowland.com', 'ghost@dbowland.com']), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('admin', messageId)
    })

    it('should notify once when the default account id is an address', async () => {
      // config reads DEFAULT_ACCOUNT_ID once at import time, so changing it means reloading the module graph.
      // The restore sits in a finally because a failed expectation would otherwise leave the wrong value behind.
      try {
        process.env.DEFAULT_ACCOUNT_ID = 'admin@dbowland.com'

        await jest.isolateModulesAsync(async () => {
          const isolatedAttachments = await import('@utils/attachments')
          const isolatedBounce = await import('@utils/bounce')
          const isolatedEmails = await import('@services/emails')
          const isolatedParser = await import('@utils/parser')
          const isolatedSpamScore = await import('@utils/spam-score')
          const { processReceivedEmail: isolatedProcess } = await import('@services/incoming-email')
          jest.mocked(isolatedAttachments).uploadAttachments.mockResolvedValue([uploadedAttachment])
          jest.mocked(isolatedBounce).shouldBounceSender.mockReturnValue(false)
          jest
            .mocked(isolatedEmails)
            .extractAccountFromAddress.mockImplementation((email) => email.split('@')[0].toLowerCase())
          jest
            .mocked(isolatedEmails)
            .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // default account
            .mockResolvedValueOnce({ bounceSenders: [] }) // admin@dbowland.com resolves
            .mockRejectedValueOnce(new Error('Account not found')) // ghost@dbowland.com falls back to the default
          jest.mocked(isolatedParser).getParsedMail.mockResolvedValue(parsedContents)
          jest.mocked(isolatedSpamScore).classifyEmail.mockReturnValue(notSpam)

          await isolatedProcess(messageId, receiptFor(['admin@dbowland.com', 'ghost@dbowland.com']), senderEmail)

          expect(isolatedEmails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
          expect(isolatedEmails.notifyReceivedEmail).toHaveBeenCalledWith('admin', messageId)
        })
      } finally {
        process.env.DEFAULT_ACCOUNT_ID = 'admin'
      }
    })

    it('should notify once when the same account is addressed on two domains', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(['e@dbowland.com', 'e@bowland.link']), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('e', messageId)
    })

    it('should notify once when the same account is addressed in two letter cases', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(['E@dbowland.com', 'e@dbowland.com']), senderEmail)

      expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('e', messageId)
    })

    it('should notify only after every valid recipient has been registered and copied', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      const lastRegister = Math.max(...jest.mocked(emails.registerReceivedEmail).mock.invocationCallOrder)
      const lastCopy = Math.max(...jest.mocked(s3.copyS3Object).mock.invocationCallOrder)
      const firstNotify = Math.min(...jest.mocked(emails.notifyReceivedEmail).mock.invocationCallOrder)
      expect(firstNotify).toBeGreaterThan(lastRegister)
      expect(firstNotify).toBeGreaterThan(lastCopy)
    })

    it('should bounce rather than notify when an unresolvable recipient is from a bounced sender', async () => {
      jest
        .mocked(emails)
        .getAccount.mockResolvedValueOnce({ bounceSenders: ['sender@example.com'] }) // admin account
        .mockRejectedValueOnce(new Error('Account not found')) // recipient falls back to admin
      jest.mocked(bounce).shouldBounceSender.mockReturnValueOnce(true)

      await processReceivedEmail(messageId, receiptFor(['ghost@mail.address']), senderEmail)

      expect(emails.notifyReceivedEmail).not.toHaveBeenCalled()
      expect(emails.bounceReceivedEmail).toHaveBeenCalledWith('ghost@mail.address', messageId)
    })

    it('should log a warning and continue when notification fails', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })
      jest.mocked(emails).notifyReceivedEmail.mockRejectedValueOnce(new Error('Internal server error'))

      await expect(processReceivedEmail(messageId, receiptFor(recipients), senderEmail)).resolves.toBeUndefined()

      expect(logging.logWarn).toHaveBeenCalledWith('Unable to notify account of received email', {
        accountId: 'e',
        messageId,
      })
      expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
      expect(s3.deleteS3Object).toHaveBeenCalledWith(`inbound/${messageId}`)
    })

    it('should log the response status when the notify endpoint rejects', async () => {
      jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })
      jest.mocked(emails).notifyReceivedEmail.mockRejectedValueOnce({
        isAxiosError: true,
        message: 'Request failed with status code 403',
        response: { status: 403 },
      })

      await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

      expect(logging.logWarn).toHaveBeenCalledWith('Unable to notify account of received email', {
        accountId: 'e',
        messageId,
        status: 403,
      })
    })
    describe('spam filtering', () => {
      it.each([
        ['spam', spamVerdictReceipt],
        ['virus', virusVerdictReceipt],
      ])(
        'should file an SES %s verdict FAIL to spam and never forward, notify or bounce it',
        async (_, failReceipt) => {
          jest.mocked(emails).getAccount.mockResolvedValue({
            bounceSenders: ['sender@example.com'],
            forwardTargets: ['forward@example.com'],
          })
          // Even a classifier that disagrees cannot let SES-failed mail through
          jest.mocked(spamScore).classifyEmail.mockReturnValue(notSpam)

          await processReceivedEmail(messageId, receiptFor(recipients, failReceipt), senderEmail)

          expect(forwarding.forwardEmail).not.toHaveBeenCalled()
          expect(emails.notifyReceivedEmail).not.toHaveBeenCalled()
          expect(emails.bounceReceivedEmail).not.toHaveBeenCalled()
          expect(bounce.shouldBounceSender).not.toHaveBeenCalled()
          expect(emails.registerReceivedEmail).toHaveBeenCalledTimes(2)
          expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
            recipients[0],
            messageId,
            parsedContents,
            'spam',
            undefined,
          )
          expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
            recipients[1],
            messageId,
            parsedContents,
            'spam',
            undefined,
          )
        },
      )

      it('should file an SES verdict FAIL for an unresolvable recipient to the default account spam folder', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: ['*'], forwardTargets: ['admin@example.com'] }) // admin
          .mockRejectedValueOnce(new Error('Account not found')) // recipient falls back to admin
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce({ isSpam: true, ruleIds: ['ses-fail'], score: 0 })

        await processReceivedEmail(messageId, receiptFor(['ghost@mail.address'], spamVerdictReceipt), senderEmail)

        expect(forwarding.forwardEmail).not.toHaveBeenCalled()
        expect(emails.notifyReceivedEmail).not.toHaveBeenCalled()
        expect(emails.bounceReceivedEmail).not.toHaveBeenCalled()
        expect(emails.registerReceivedEmail).toHaveBeenCalledTimes(1)
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith('admin', messageId, parsedContents, 'spam', undefined)
        expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/admin/${messageId}`)
      })

      it('should still bounce a matching sender when the SES verdicts pass', async () => {
        jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: ['sender@example.com'] })
        jest.mocked(bounce).shouldBounceSender.mockReturnValueOnce(true)

        await processReceivedEmail(messageId, receiptFor(['e@mail.address']), senderEmail)

        expect(emails.bounceReceivedEmail).toHaveBeenCalledWith('e@mail.address', messageId)
        expect(emails.registerReceivedEmail).toHaveBeenLastCalledWith(
          'e@mail.address',
          messageId,
          parsedContents,
          'inbox',
        )
        expect(spamScore.classifyEmail).not.toHaveBeenCalled()
      })

      it('should classify each resolved account with its own spam filter', async () => {
        const filterE = { blockPhrases: ['act now'], sensitivity: 'high' as const, trustedSenders: [] }
        const filterF = { blockPhrases: [], sensitivity: 'low' as const, trustedSenders: ['@example.com'] }
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], spamFilter: filterE })
          .mockResolvedValueOnce({ bounceSenders: [], spamFilter: filterF })
        const recipientReceipt = receiptFor(['e@Mail.Address', 'f@mail.address'])

        await processReceivedEmail(messageId, recipientReceipt, senderEmail)

        expect(spamScore.classifyEmail).toHaveBeenCalledWith(
          parsedContents,
          recipientReceipt,
          senderEmail,
          ['mail.address'],
          filterE,
        )
        expect(spamScore.classifyEmail).toHaveBeenCalledWith(
          parsedContents,
          recipientReceipt,
          senderEmail,
          ['mail.address'],
          filterF,
        )
      })

      it('should classify an unresolvable recipient with the default account spam filter', async () => {
        const adminFilter = { blockPhrases: ['casino'], sensitivity: 'medium' as const, trustedSenders: [] }
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({
            bounceSenders: [],
            forwardTargets: ['admin@example.com'],
            spamFilter: adminFilter,
          })
          .mockRejectedValueOnce(new Error('Account not found'))
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce(spam)

        await processReceivedEmail(messageId, receiptFor(['ghost@mail.address']), senderEmail)

        expect(spamScore.classifyEmail).toHaveBeenCalledWith(
          parsedContents,
          expect.anything(),
          senderEmail,
          ['mail.address'],
          adminFilter,
        )
        expect(forwarding.forwardEmail).not.toHaveBeenCalled()
        expect(emails.notifyReceivedEmail).not.toHaveBeenCalled()
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith('admin', messageId, parsedContents, 'spam', undefined)
      })

      it('should classify a legacy account without a spam filter using the default filter', async () => {
        jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })

        await processReceivedEmail(messageId, receiptFor(['e@mail.address']), senderEmail)

        expect(spamScore.classifyEmail).toHaveBeenCalledWith(
          parsedContents,
          expect.anything(),
          senderEmail,
          ['mail.address'],
          spamScore.DEFAULT_SPAM_FILTER,
        )
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
          'e@mail.address',
          messageId,
          parsedContents,
          'inbox',
          undefined,
        )
      })

      it('should withhold only the spam account from forwarding and notification when recipients are mixed', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-e@example.com'] })
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-f@example.com'] })
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce(spam).mockReturnValueOnce(notSpam)

        await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

        expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
          recipients[0],
          messageId,
          parsedContents,
          'spam',
          undefined,
        )
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
          recipients[1],
          messageId,
          parsedContents,
          'inbox',
          undefined,
        )
        expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
        expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
        expect(forwarding.forwardEmail).toHaveBeenCalledTimes(1)
        expect(forwarding.forwardEmail).toHaveBeenCalledWith(['forward-f@example.com'], messageId, email, [
          uploadedAttachment,
        ])
      })

      it('should never forward to a target a spam account lists, even when a non-spam account also lists it', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['shared@example.com'] }) // e: spam
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['shared@example.com', 'only-f@example.com'] }) // f
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce(spam).mockReturnValueOnce(notSpam)

        await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

        expect(forwarding.forwardEmail).toHaveBeenCalledTimes(1)
        expect(forwarding.forwardEmail).toHaveBeenCalledWith(['only-f@example.com'], messageId, email, [
          uploadedAttachment,
        ])
      })

      it('should withhold a shared target regardless of whether the spam account is processed first or last', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['shared@example.com', 'only-e@example.com'] }) // e
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['shared@example.com'] }) // f: spam
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce(notSpam).mockReturnValueOnce(spam)

        await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

        expect(forwarding.forwardEmail).toHaveBeenCalledWith(['only-e@example.com'], messageId, email, [
          uploadedAttachment,
        ])
      })

      it('should not forward at all when every target belongs to a spam account', async () => {
        jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [], forwardTargets: ['shared@example.com'] })
        jest.mocked(spamScore).classifyEmail.mockReturnValueOnce(spam).mockReturnValueOnce(notSpam)

        await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

        expect(forwarding.forwardEmail).not.toHaveBeenCalled()
        expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
      })

      it('should file a resolved account to spam and keep processing others when classification throws', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-e@example.com'] })
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-f@example.com'] })
        jest.mocked(spamScore).classifyEmail.mockImplementationOnce(() => {
          throw new TypeError('classification failed')
        })

        await expect(processReceivedEmail(messageId, receiptFor(recipients), senderEmail)).resolves.toBeUndefined()

        expect(logging.logWarn).toHaveBeenCalledWith('Spam classification failed', {
          accountId: 'e',
          error: 'TypeError',
          messageId,
        })
        expect(logging.log).toHaveBeenCalledWith('Classified email', {
          accountId: 'e',
          isSpam: true,
          messageId,
          ruleIds: ['classifier-error'],
          score: 0,
        })
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
          recipients[0],
          messageId,
          parsedContents,
          'spam',
          undefined,
        )
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith(
          recipients[1],
          messageId,
          parsedContents,
          'inbox',
          undefined,
        )
        expect(emails.notifyReceivedEmail).toHaveBeenCalledTimes(1)
        expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('f', messageId)
        expect(forwarding.forwardEmail).toHaveBeenCalledWith(['forward-f@example.com'], messageId, email, [
          uploadedAttachment,
        ])
        expect(s3.deleteS3Object).toHaveBeenCalledWith(`inbound/${messageId}`)
      })

      it('should file an unresolvable recipient to the default account spam folder when classification throws', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['admin@example.com'] }) // admin
          .mockRejectedValueOnce(new Error('Account not found'))
        jest.mocked(spamScore).classifyEmail.mockImplementationOnce(() => {
          throw new Error('classification failed')
        })

        await expect(
          processReceivedEmail(messageId, receiptFor(['ghost@mail.address']), senderEmail),
        ).resolves.toBeUndefined()

        expect(logging.logWarn).toHaveBeenCalledWith('Spam classification failed', {
          accountId: 'admin',
          error: 'Error',
          messageId,
        })
        expect(emails.registerReceivedEmail).toHaveBeenCalledTimes(1)
        expect(emails.registerReceivedEmail).toHaveBeenCalledWith('admin', messageId, parsedContents, 'spam', undefined)
        expect(s3.copyS3Object).toHaveBeenCalledWith(`inbound/${messageId}`, `received/admin/${messageId}`)
        expect(forwarding.forwardEmail).not.toHaveBeenCalled()
        expect(emails.notifyReceivedEmail).not.toHaveBeenCalled()
      })

      it('should log only the error name when classification throws', async () => {
        jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })
        jest.mocked(spamScore).classifyEmail.mockImplementationOnce(() => {
          throw new Error(`classification failed on ${parsedContents.subject} from sender@example.com`)
        })

        await processReceivedEmail(messageId, receiptFor(['e@mail.address']), senderEmail)

        const logged = JSON.stringify(jest.mocked(logging.logWarn).mock.calls)
        expect(logged).not.toContain('@')
        expect(logged).not.toContain(parsedContents.subject as string)
      })

      it('should log only the message id, account id, score, rule ids and verdict', async () => {
        jest
          .mocked(emails)
          .getAccount.mockResolvedValueOnce({ bounceSenders: [] }) // admin
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-e@example.com'] })
          .mockResolvedValueOnce({ bounceSenders: [], forwardTargets: ['forward-f@example.com'] })
        jest
          .mocked(spamScore)
          .classifyEmail.mockReturnValueOnce({ isSpam: true, ruleIds: ['dmarc-fail', 'urgency'], score: 6 })
          .mockReturnValueOnce(notSpam)

        await processReceivedEmail(messageId, receiptFor(recipients), senderEmail)

        expect(logging.log).toHaveBeenCalledWith('Classified email', {
          accountId: 'e',
          isSpam: true,
          messageId,
          ruleIds: ['dmarc-fail', 'urgency'],
          score: 6,
        })
        expect(logging.log).toHaveBeenCalledWith('Classified email', {
          accountId: 'f',
          isSpam: false,
          messageId,
          ruleIds: [],
          score: 1,
        })
        const logged = JSON.stringify([
          ...jest.mocked(logging.log).mock.calls,
          ...jest.mocked(logging.logWarn).mock.calls,
        ])
        expect(logged).not.toContain('@')
        expect(logged).not.toContain(parsedContents.subject as string)
      })

      it('should register the email without a result, logging only the error name, when computing it throws', async () => {
        jest.mocked(emails).getAccount.mockResolvedValue({ bounceSenders: [] })
        jest.mocked(spamScore).getSpamResult.mockImplementationOnce(() => {
          throw new TypeError(`cannot score ${parsedContents.subject} from sender@example.com`)
        })

        await processReceivedEmail(messageId, receiptFor(['e@mail.address']), senderEmail)

        expect(jest.mocked(logging.logWarn).mock.calls).toEqual([
          ['Unable to compute spam result', { error: 'TypeError', messageId }],
        ])
        expect(jest.mocked(emails.registerReceivedEmail).mock.calls).toEqual([
          ['e@mail.address', messageId, parsedContents, 'inbox'],
        ])
        expect(emails.notifyReceivedEmail).toHaveBeenCalledWith('e', messageId)
      })
    })
  })
})
