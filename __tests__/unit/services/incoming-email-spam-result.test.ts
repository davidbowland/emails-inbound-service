import { messageId, receipt } from '../__mocks__'
import * as emails from '@services/emails'
import { processReceivedEmail } from '@services/incoming-email'
import * as s3 from '@services/s3'
import { SESReceipt, SpamFilter } from '@types'
import * as attachments from '@utils/attachments'
import * as logging from '@utils/logging'

// Unlike incoming-email.test.ts, the parser, the bounce rules and the spam filter are real here: a raw message goes in
// and the registered folder and result come out. Only the calls that leave the service are mocked.
jest.mock('@services/emails')
jest.mock('@services/s3')
jest.mock('@utils/attachments')
jest.mock('@utils/forwarding')
jest.mock('@utils/logging')

const envelopeSender = 'bounces@mailer.example.com'
const recipient = 'user@example.net'
const suspiciousReceipt: SESReceipt = {
  ...receipt,
  dmarcVerdict: { status: 'FAIL' },
  recipients: [recipient],
}
const suspiciousResult = {
  ruleIds: ['display-name-mismatch', 'dmarc-fail'],
  score: 4,
  verifiedSenders: [envelopeSender],
}

const headers = [
  'From: Pat Sender <sender@example.org>',
  'Reply-To: mike.ops@campaign.example',
  `To: ${recipient}`,
  'Subject: Garden tools',
  'MIME-Version: 1.0',
]
const plainMessage = [...headers, '', 'The purple wheelbarrow is ready.'].join('\r\n')

// The plain part lacks the words after the image, so only the HTML part can reveal them
const messageWithImage = (imageBytes: number): string =>
  [
    ...headers,
    'Content-Type: multipart/related; boundary="related"',
    '',
    '--related',
    'Content-Type: multipart/alternative; boundary="alternative"',
    '',
    '--alternative',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See the picture.',
    '--alternative',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>See the picture.</p><img alt="tools" src="cid:picture"><p>The purple wheelbarrow is ready.</p>',
    '--alternative--',
    '--related',
    'Content-Type: image/png',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <picture>',
    'Content-Disposition: inline; filename="picture.png"',
    '',
    ...(Buffer.alloc(imageBytes, 'image bytes')
      .toString('base64')
      .match(/.{1,76}/g) ?? []),
    '--related--',
    '',
  ].join('\r\n')

const setup = (raw: string, spamFilter: Partial<SpamFilter> = {}, bounceSenders: string[] = []): void => {
  jest.mocked(s3).getS3Object.mockResolvedValueOnce(raw)
  jest.mocked(emails).getAccount.mockResolvedValue({
    bounceSenders,
    spamFilter: { blockPhrases: [], sensitivity: 'medium', trustedSenders: [], ...spamFilter },
  })
}

const registered = () =>
  jest
    .mocked(emails)
    .registerReceivedEmail.mock.calls.map(([address, , , folder, spamResult]) => ({ address, folder, spamResult }))

describe('incoming-email service with the real spam filter', () => {
  beforeAll(() => {
    jest.mocked(attachments).uploadAttachments.mockResolvedValue([])
    jest.mocked(emails).extractAccountFromAddress.mockImplementation((email) => email.split('@')[0].toLowerCase())
  })

  it('should register mail below the threshold in the inbox with its result', async () => {
    setup(plainMessage)

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(registered()).toEqual([{ address: recipient, folder: 'inbox', spamResult: suspiciousResult }])
  })

  it('should register the same result for every recipient', async () => {
    setup(plainMessage)

    await processReceivedEmail(
      messageId,
      { ...suspiciousReceipt, recipients: [recipient, 'other@example.net'] },
      envelopeSender,
    )

    expect(registered()).toEqual([
      { address: recipient, folder: 'inbox', spamResult: suspiciousResult },
      { address: 'other@example.net', folder: 'inbox', spamResult: suspiciousResult },
    ])
  })

  it('should still record the signals of mail from a trusted sender', async () => {
    setup(plainMessage, { blockSuspiciousSenders: true, trustedSenders: ['@mailer.example.com'] })

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(registered()).toEqual([{ address: recipient, folder: 'inbox', spamResult: suspiciousResult }])
  })

  it('should file mail caught by the suspicious-sender rule as spam without naming the rule in the result', async () => {
    setup(plainMessage, { blockSuspiciousSenders: true })

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(registered()).toEqual([{ address: recipient, folder: 'spam', spamResult: suspiciousResult }])
    expect(logging.log).toHaveBeenCalledWith(
      'Classified email',
      expect.objectContaining({ isSpam: true, ruleIds: [...suspiciousResult.ruleIds, 'suspicious-sender'] }),
    )
  })

  it('should record no result for bounced mail, which the filter never judged', async () => {
    setup(plainMessage, {}, ['@mailer.example.com'])

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(emails.bounceReceivedEmail).toHaveBeenCalledWith(recipient, messageId)
    expect(registered().map(({ spamResult }) => spamResult)).toEqual([undefined, undefined])
  })

  it.each([
    ['larger than 64 KB', 100 * 1024],
    ['of several megabytes', 6 * 1024 * 1024],
  ])('should match a block phrase after an inline image %s', async (_, imageBytes) => {
    setup(messageWithImage(imageBytes), { blockPhrases: ['purple wheelbarrow'] })

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(registered()).toEqual([{ address: recipient, folder: 'spam', spamResult: suspiciousResult }])
    expect(logging.log).toHaveBeenCalledWith('Classified email', expect.objectContaining({ ruleIds: ['phrase'] }))
    expect(logging.logWarn).not.toHaveBeenCalled()
  })

  it('should keep a message with a large inline image in the inbox when no phrase matches', async () => {
    setup(messageWithImage(6 * 1024 * 1024), { blockPhrases: ['green wheelbarrow'] })

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    expect(registered()).toEqual([{ address: recipient, folder: 'inbox', spamResult: suspiciousResult }])
  })

  it('should never log an address or message text', async () => {
    setup(plainMessage, { blockPhrases: ['purple wheelbarrow'], blockSuspiciousSenders: true })

    await processReceivedEmail(messageId, suspiciousReceipt, envelopeSender)

    const logged = JSON.stringify([
      ...jest.mocked(logging.log).mock.calls,
      ...jest.mocked(logging.logError).mock.calls,
      ...jest.mocked(logging.logWarn).mock.calls,
    ]).toLowerCase()
    expect(logged).toContain('classified email')
    expect(logged).not.toContain('@')
    expect(logged).not.toContain('example')
    expect(logged).not.toContain('garden')
    expect(logged).not.toContain('wheelbarrow')
  })
})
