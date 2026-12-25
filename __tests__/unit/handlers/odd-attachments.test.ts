import { inspect } from 'util'

import eventJson from '@events/receive-email.json'
import { handleIncomingEmail } from '@handlers/incoming-email'
import { SESEvent } from '@types'
import * as logging from '@utils/logging'

// Runs a raw message through the real code, mailparser included. Only the network clients are replaced.
const mockGet = jest.fn()
const mockPost = jest.fn()
const mockPut = jest.fn()
const mockSend = jest.fn()
jest.mock('@aws-sdk/client-s3', () => ({
  CopyObjectCommand: jest.fn().mockImplementation((x) => ({ ...x, operation: 'copy' })),
  DeleteObjectCommand: jest.fn().mockImplementation((x) => ({ ...x, operation: 'delete' })),
  GetObjectCommand: jest.fn().mockImplementation((x) => ({ ...x, operation: 'get' })),
  PutObjectCommand: jest.fn().mockImplementation((x) => ({ ...x, operation: 'put' })),
  S3Client: jest.fn(() => ({ send: (...args: any[]) => mockSend(...args) })),
}))
jest.mock('axios', () => ({
  create: jest.fn(() => ({
    get: (...args: any[]) => mockGet(...args),
    interceptors: { request: { use: jest.fn() } },
    post: (...args: any[]) => mockPost(...args),
    put: (...args: any[]) => mockPut(...args),
  })),
}))
jest.mock('axios-retry')
jest.mock('@utils/logging', () => ({
  log: jest.fn(),
  logError: jest.fn(),
  logWarn: jest.fn(),
  xrayCapture: jest.fn().mockImplementation((x) => x),
  xrayCaptureHttps: jest.fn(),
}))

const event = eventJson as unknown as SESEvent
const messageId = event.Records[0].ses.mail.messageId

const slashCid = 'images/logo@example.com'
const slashCidDigest = '7ee8919ef96b96265ab78da95431e160645406a981b51c37681f7cb3b06ac607'
const slashAttachment = [
  'Content-Type: image/png',
  'Content-Disposition: attachment; filename="logo.png"',
  `Content-ID: <${slashCid}>`,
  'Content-Transfer-Encoding: base64',
  '',
  'aGVsbG8=',
]

const createMessage = (...attachments: string[][]): string =>
  [
    'From: Jane Doe <janedoe@example.com>',
    'To: johndoe@example.com',
    'Subject: Files',
    'Date: Wed, 7 Oct 2015 12:34:56 -0700',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="part"',
    '',
    '--part',
    'Content-Type: text/plain',
    '',
    'See attached.',
    ...attachments.flatMap((attachment) => ['--part', ...attachment]),
    '--part--',
    '',
  ].join('\r\n')

type S3Responses = Record<string, (command: { Key: string }) => Promise<unknown>>

const receiveMessage = async (message: string, s3Failures: S3Responses = {}): Promise<void> => {
  const succeed = async () => ({ Body: message })
  const responses: S3Responses = { copy: succeed, delete: succeed, get: succeed, put: succeed, ...s3Failures }
  mockSend.mockImplementation((command: { Key: string; operation: string }) => responses[command.operation](command))
  await handleIncomingEmail(event)
}

// Like S3's own errors, the message names the key
const rejectWithKey = async ({ Key }: { Key: string }): Promise<never> => {
  throw Object.assign(new Error(`Access denied to ${Key}`), { name: 'AccessDenied' })
}

const s3Keys = (operation: string, prefix: string): string[] =>
  mockSend.mock.calls
    .map(([command]) => command)
    .filter((command) => command.operation === operation && command.Key.startsWith(prefix))
    .map((command) => command.Key)

describe('odd attachments', () => {
  beforeAll(() => {
    mockGet.mockResolvedValue({ data: { bounceSenders: [], forwardTargets: ['forward@example.com'] } })
    mockPost.mockResolvedValue({ status: 204 })
    mockPut.mockResolvedValue({ status: 204 })
  })

  it.each([
    [
      'no bytes',
      [
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="empty.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        '',
      ],
      { filename: 'empty.txt', id: 'd41d8cd98f00b204e9800998ecf8427e', size: 0, type: 'text/plain' },
    ],
    [
      'a blank Content-ID',
      [
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="blank-id.txt"',
        'Content-ID: <>',
        'Content-Transfer-Encoding: base64',
        '',
        'aGVsbG8=',
      ],
      { filename: 'blank-id.txt', id: '5d41402abc4b2a76b9719d911017c592', size: 5, type: 'text/plain' },
    ],
    [
      'an empty Content-Type',
      [
        'Content-Type:',
        'Content-Disposition: attachment; filename="untyped.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        'aGVsbG8=',
      ],
      {
        filename: 'untyped.txt',
        id: '5d41402abc4b2a76b9719d911017c592',
        size: 5,
        type: 'application/octet-stream',
      },
    ],
  ])('should register an attachment with %s', async (_, attachment, registered) => {
    await receiveMessage(createMessage(attachment))

    expect(mockPut).toHaveBeenCalledWith(
      `/accounts/johndoe/emails/received/${messageId}`,
      expect.objectContaining({ attachments: [registered] }),
    )
  })

  it('should forward an attachment whose cid contains a slash under a key with three segments', async () => {
    await receiveMessage(createMessage(slashAttachment))

    const [key] = s3Keys('copy', 'queue/')
    expect(key).toMatch(new RegExp(`^queue/[^/]+/${slashCidDigest}$`))
    expect(mockPost).toHaveBeenCalledWith(
      '/emails',
      expect.objectContaining({ attachments: [expect.objectContaining({ cid: slashCid, content: key })] }),
      {},
    )
  })

  it('should register the id that names the stored attachment', async () => {
    await receiveMessage(createMessage(slashAttachment))

    const [, { attachments }] = mockPut.mock.calls[0]
    expect(s3Keys('copy', `received/johndoe/${messageId}/`)).toEqual([
      `received/johndoe/${messageId}/${attachments[0].id}`,
    ])
    expect(attachments[0].id).toEqual(slashCidDigest)
  })

  describe('logging', () => {
    const plainAttachment = [
      'Content-Type: text/plain',
      'Content-Disposition: attachment; filename="plain.txt"',
      'Content-ID: <private-plain>',
      '',
      'hello',
    ]
    const namelessAttachment = [
      'Content-Type: text/plain',
      'Content-Disposition: attachment',
      'Content-ID: <private-nameless>',
      'Content-Transfer-Encoding: base64',
      '',
      'aGVsbG8=',
    ]
    const message = createMessage(slashAttachment, plainAttachment, namelessAttachment)

    // The first copy and the first delete are of the raw message, whose key holds no attachment id
    it.each([
      ['nothing fails', {}, []],
      ['uploads fail', { put: rejectWithKey }, ['Unable to upload attachment']],
      [
        'copies fail',
        { copy: jest.fn(rejectWithKey).mockResolvedValueOnce({} as never) },
        ['Unable to copy attachment to account', 'Unable to copy attachment for forwarding'],
      ],
      [
        'deletes fail',
        { delete: jest.fn(rejectWithKey).mockResolvedValueOnce({} as never) },
        ['Unable to delete attachment'],
      ],
    ])('should log no attachment id when %s', async (_, s3Failures, expectedErrors) => {
      await receiveMessage(message, s3Failures)

      const { log, logError, logWarn } = jest.mocked(logging)
      const logged = inspect([log.mock.calls, logError.mock.calls, logWarn.mock.calls], { depth: null })
      expect(logged).not.toContain(slashCid)
      expect(logged).not.toContain(slashCidDigest)
      expect(logged).not.toContain('private-')
      expect([...new Set(logError.mock.calls.map(([message]) => message))]).toEqual(expectedErrors)
    })

    it('should identify the email and size when uploading and when leaving out an attachment with no filename', async () => {
      await receiveMessage(createMessage(namelessAttachment))

      expect(logging.log).toHaveBeenCalledWith('Uploading attachment', {
        contentType: 'text/plain',
        messageId,
        size: 5,
      })
      expect(logging.logWarn).toHaveBeenCalledWith('Attachment filtered out due to missing or empty filename', {
        messageId,
        size: 5,
        type: 'text/plain',
      })
    })
  })
})
