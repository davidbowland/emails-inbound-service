import { createHash } from 'crypto'

import { copyS3Object, putS3Object } from '../services/s3'
import { ParsedAttachment, StringObject, UploadedAttachment } from '../types'
import { log, logError } from './logging'

/* Parsing */

// S3 allows 2 KB of user metadata over all keys and values. These caps keep the longest possible metadata under it.
const MAX_ENCODED_FILENAME_BYTES = 1024
const MAX_ENCODED_TEXT_BYTES = 256

// Raw non-ASCII text in a header breaks the request signature or is refused by Node. A long value is cut between code
// points, so what remains always decodes.
const encodeMetadataText = (text: string, maxEncodedBytes: number): string => {
  // encodeURIComponent throws on an unpaired surrogate; the round trip through UTF-8 replaces it with U+FFFD
  const wellFormedText = Buffer.from(text).toString()
  let encoded = ''
  for (const character of wellFormedText) {
    const next = encoded + encodeURIComponent(character)
    if (next.length > maxEncodedBytes) {
      return encoded
    }
    encoded = next
  }
  return encoded
}

// To read this metadata, use decodeURIComponent on the text fields only when `encoding` is `uri`. Older objects have no
// `encoding` and hold raw values, where a `%` is literal.
const getAttachmentMetadata = (attachment: ParsedAttachment): StringObject => ({
  checksum: attachment.checksum,
  contentDisposition: encodeMetadataText(
    attachment.contentDisposition ?? 'application/octet-stream',
    MAX_ENCODED_TEXT_BYTES,
  ),
  // mailparser gives false, not a string, for an empty Content-Type header
  contentType: encodeMetadataText(attachment.contentType || 'application/octet-stream', MAX_ENCODED_TEXT_BYTES),
  encoding: 'uri',
  filename: encodeMetadataText(attachment.filename ?? 'unnamed', MAX_ENCODED_FILENAME_BYTES),
  related: `${attachment.related}`,
  size: `${attachment.size}`,
})

// S3 keys are limited to 1024 bytes
const MAX_ID_BYTES = 255

// The id is one segment of an S3 key and of a download URL, but the sender chooses the cid. A cid that would break
// either is replaced by its digest. emails-email-api keeps a copy of this rule in src/utils/attachments.ts; change both
// together, with attachment-id-vectors.json.
export const getAttachmentId = ({ checksum, cid }: ParsedAttachment | UploadedAttachment): string => {
  if (!cid?.trim()) {
    return checksum
  }
  const isUnsafe = /[/%]|^\.\.?$/.test(cid) || Buffer.byteLength(cid) > MAX_ID_BYTES
  return isUnsafe ? createHash('sha256').update(cid).digest('hex') : cid
}

/* S3 */

export const copyAttachmentsToAccount = async (
  accountId: string,
  messageId: string,
  attachments: UploadedAttachment[],
): Promise<void> => {
  for (const attachment of attachments) {
    try {
      await copyS3Object(attachment.content, `received/${accountId}/${messageId}/${getAttachmentId(attachment)}`)
    } catch (error: any) {
      // Deliberately catches everything: losing one attachment is cheaper than losing the email. Only the error name is logged -- S3 error messages can echo the request, filename included.
      logError('Unable to copy attachment to account', {
        accountId,
        error: error?.name,
        messageId,
        size: attachment.size,
      })
    }
  }
}

// Resolves with only the attachments that were uploaded, in their original order
export const uploadAttachments = async (
  messageId: string,
  attachments: ParsedAttachment[],
): Promise<UploadedAttachment[]> => {
  const uploads = attachments.map(async (attachment): Promise<UploadedAttachment[]> => {
    const s3Key = `inbound/${messageId}/${getAttachmentId(attachment)}`
    log('Uploading attachment', { contentType: attachment.contentType, messageId, size: attachment.size })
    try {
      await putS3Object(s3Key, attachment.content, getAttachmentMetadata(attachment))
      return [{ ...attachment, content: s3Key }]
    } catch (error: any) {
      // Deliberately catches everything and logs only the error name, as in copyAttachmentsToAccount
      logError('Unable to upload attachment', { error: error?.name, messageId, size: attachment.size })
      return []
    }
  })
  return (await Promise.all(uploads)).flat()
}
