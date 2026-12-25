import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'

import { attachment, messageId, uploadedAttachment } from '../__mocks__'
import vectors from '../attachment-id-vectors.json'
import * as s3 from '@services/s3'
import { ParsedAttachment, StringObject } from '@types'
import { copyAttachmentsToAccount, getAttachmentId, uploadAttachments } from '@utils/attachments'
import * as logging from '@utils/logging'

jest.mock('@services/s3')
jest.mock('@utils/logging')

interface AttachmentIdVector {
  checksum: string
  cid?: string
  id: string
  name: string
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/

// Like S3's SignatureDoesNotMatch, the message echoes the request
const s3Error = Object.assign(new Error('PUT private-cid private-name.pdf'), { name: 'SignatureDoesNotMatch' })

const uploadedMetadata = async (overrides: Partial<ParsedAttachment>): Promise<StringObject> => {
  await uploadAttachments(messageId, [{ ...attachment, ...overrides }])
  return jest.mocked(s3.putS3Object).mock.calls[0][2] as StringObject
}

describe('attachments', () => {
  describe('getAttachmentId', () => {
    it('should return cid when present', () => {
      const result = getAttachmentId(attachment)

      expect(result).toEqual('ytghji87ytgbhj')
    })

    it('should return checksum when present', () => {
      const result = getAttachmentId({ ...attachment, cid: undefined })

      expect(result).toEqual('jytgbni87ytgbnjkuy')
    })

    // emails-email-api keeps an identical copy of this file and pins the same hash, so the two copies of the rule are
    // tested against the same cases. Change both copies together and update both hashes.
    it('should match the hash pinned in both repos', () => {
      const file = readFileSync(join(__dirname, '../attachment-id-vectors.json'))

      expect(createHash('sha256').update(file).digest('hex')).toEqual(
        'f14db5e955fb48bb4d8baf98f3a162378e1c72dc5bc319a9be3a08285e9c62e5',
      )
    })

    it.each(vectors as AttachmentIdVector[])('vector: $name', ({ checksum, cid, id }) => {
      expect(getAttachmentId({ ...attachment, checksum, cid })).toEqual(id)
    })
  })

  describe('copyAttachmentsToAccount', () => {
    const accountId = 'account-id'

    it('should call copyS3Object with attachment', async () => {
      await copyAttachmentsToAccount(accountId, messageId, [uploadedAttachment])

      expect(s3.copyS3Object).toHaveBeenCalledWith(
        'inbound/aaaaa-uuuuu-uuuuu-iiiii-ddddd/ytghji87ytgbhj',
        'received/account-id/aaaaa-uuuuu-uuuuu-iiiii-ddddd/ytghji87ytgbhj',
      )
    })

    it('should copy the remaining attachments and log when one copy fails', async () => {
      const failing = { ...uploadedAttachment, cid: 'private-cid', content: 'inbound/id/private-cid', size: 12 }
      jest.mocked(s3).copyS3Object.mockRejectedValueOnce(s3Error)

      await expect(
        copyAttachmentsToAccount(accountId, messageId, [failing, uploadedAttachment]),
      ).resolves.toBeUndefined()

      expect(s3.copyS3Object).toHaveBeenCalledWith(
        uploadedAttachment.content,
        'received/account-id/aaaaa-uuuuu-uuuuu-iiiii-ddddd/ytghji87ytgbhj',
      )
      expect(jest.mocked(logging.logError).mock.calls).toEqual([
        ['Unable to copy attachment to account', { accountId, error: 'SignatureDoesNotMatch', messageId, size: 12 }],
      ])
    })
  })

  describe('uploadAttachments', () => {
    beforeAll(() => {
      jest.mocked(s3).putS3Object.mockResolvedValue({})
    })

    it('should call putS3Object with attachment', async () => {
      await uploadAttachments(messageId, [attachment])

      expect(s3.putS3Object).toHaveBeenCalledWith(
        'inbound/aaaaa-uuuuu-uuuuu-iiiii-ddddd/ytghji87ytgbhj',
        'A big file',
        {
          checksum: 'jytgbni87ytgbnjkuy',
          contentDisposition: 'attachment',
          contentType: 'text%2Fplain',
          encoding: 'uri',
          filename: 'big.file',
          headers: encodeURIComponent(JSON.stringify({ author: 'Shakespeare' })),
          related: 'false',
          size: '32000',
        },
      )
    })

    it('should default contentDisposition to application/octet-stream', async () => {
      await uploadAttachments(messageId, [{ ...attachment, contentDisposition: undefined }])

      expect(s3.putS3Object).toHaveBeenCalledWith(
        'inbound/aaaaa-uuuuu-uuuuu-iiiii-ddddd/ytghji87ytgbhj',
        'A big file',
        expect.objectContaining({ contentDisposition: 'application%2Foctet-stream' }),
      )
    })

    it('should call putS3Object with checksum when cid not available', async () => {
      await uploadAttachments(messageId, [{ ...attachment, cid: undefined, filename: undefined }])

      expect(s3.putS3Object).toHaveBeenCalledWith(
        'inbound/aaaaa-uuuuu-uuuuu-iiiii-ddddd/jytgbni87ytgbnjkuy',
        'A big file',
        {
          checksum: 'jytgbni87ytgbnjkuy',
          contentDisposition: 'attachment',
          contentType: 'text%2Fplain',
          encoding: 'uri',
          filename: 'unnamed',
          headers: encodeURIComponent(JSON.stringify({ author: 'Shakespeare' })),
          related: 'false',
          size: '32000',
        },
      )
    })

    it('should return the other attachments in order and log when one upload fails', async () => {
      const first = { ...attachment, cid: 'first' }
      const failing = { ...attachment, cid: 'private-cid', filename: 'private-name.pdf', size: 12 }
      const last = { ...attachment, cid: 'last' }
      jest.mocked(s3).putS3Object.mockResolvedValueOnce({}).mockRejectedValueOnce(s3Error)

      const result = await uploadAttachments(messageId, [first, failing, last])

      expect(result).toEqual([
        { ...first, content: `inbound/${messageId}/first` },
        { ...last, content: `inbound/${messageId}/last` },
      ])
      expect(jest.mocked(logging.logError).mock.calls).toEqual([
        ['Unable to upload attachment', { error: 'SignatureDoesNotMatch', messageId, size: 12 }],
      ])
    })

    it.each([
      ['accents', 'Détails du problème.pdf', 'Détails du problème.pdf'],
      ['emoji', '🎉 party 👩‍💻.png', '🎉 party 👩‍💻.png'],
      ['CJK', '請求書.pdf', '請求書.pdf'],
      ['control characters', 'line\r\nbreak\u0000\u007f.txt', 'line\r\nbreak\u0000\u007f.txt'],
      ['a literal percent', '100%25 done%.txt', '100%25 done%.txt'],
      ['an unpaired surrogate', 'broken\ud83c.txt', 'broken\ufffd.txt'],
    ])('should store a filename with %s as printable ASCII that decodes', async (_, filename, decoded) => {
      const metadata = await uploadedMetadata({ filename })

      expect(Object.values(metadata).filter((value) => !PRINTABLE_ASCII.test(value))).toEqual([])
      expect(decodeURIComponent(metadata.filename)).toEqual(decoded)
    })

    it('should keep a filename that encodes to exactly 1024 bytes', async () => {
      const filename = `${'é'.repeat(170)}name`

      const metadata = await uploadedMetadata({ filename })

      expect(decodeURIComponent(metadata.filename)).toEqual(filename)
    })

    it.each([
      ['two-byte', 'é', 170],
      ['three-byte', '請', 113],
      ['four-byte', '🎉', 85],
    ])('should cut a long filename after a whole %s character', async (_, character, kept) => {
      const metadata = await uploadedMetadata({ filename: character.repeat(1000) })

      expect(decodeURIComponent(metadata.filename)).toEqual(character.repeat(kept))
    })

    it('should encode non-ASCII contentType and contentDisposition', async () => {
      const metadata = await uploadedMetadata({ contentDisposition: 'pièce jointe', contentType: 'texte/été' })

      expect(metadata).toEqual(
        expect.objectContaining({ contentDisposition: 'pi%C3%A8ce%20jointe', contentType: 'texte%2F%C3%A9t%C3%A9' }),
      )
    })

    it('should store an attachment whose Content-Type header is empty', async () => {
      // mailparser parses an empty Content-Type to false, although its type says string
      const untyped = { ...attachment, contentType: false } as unknown as ParsedAttachment

      const result = await uploadAttachments(messageId, [untyped])

      expect(result).toEqual([{ ...untyped, content: uploadedAttachment.content }])
      expect(s3.putS3Object).toHaveBeenCalledWith(
        uploadedAttachment.content,
        'A big file',
        expect.objectContaining({ contentType: 'application%2Foctet-stream' }),
      )
    })

    it('should stay within the S3 metadata limit when every text field is long', async () => {
      const long = '🎉'.repeat(2000)

      const metadata = await uploadedMetadata({
        checksum: 'd41d8cd98f00b204e9800998ecf8427e',
        contentDisposition: long,
        contentType: long,
        filename: long,
        headers: { long } as unknown as ParsedAttachment['headers'],
        size: 40_000_000,
      })

      expect(Buffer.byteLength(Object.entries(metadata).flat().join(''))).toBeLessThanOrEqual(2048)
      expect(decodeURIComponent(metadata.contentDisposition)).toMatch(/^(🎉)+$/u)
      expect(decodeURIComponent(metadata.contentType)).toMatch(/^(🎉)+$/u)
      expect(decodeURIComponent(metadata.filename)).toMatch(/^(🎉)+$/u)
      expect(decodeURIComponent(metadata.headers)).toMatch(/^\{"long":"(🎉)+$/u)
    })
  })
})
