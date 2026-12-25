import { copyS3Object, putS3Object } from '../services/s3'
import { ParsedAttachment, StringObject, UploadedAttachment } from '../types'
import { log } from './logging'

/* Parsing */

// S3 allows 2 KB of user metadata over all keys and values. These caps keep the longest possible metadata under it.
const MAX_FILENAME_LENGTH = 1024
const MAX_TEXT_LENGTH = 256

// Raw non-ASCII text in a header breaks the request signature or is refused by Node. A long value is cut between code
// points, so what remains always decodes.
const encodeMetadataText = (text: string, maxLength: number): string => {
  // encodeURIComponent throws on an unpaired surrogate; the round trip through UTF-8 replaces it with U+FFFD
  const wellFormedText = Buffer.from(text).toString()
  let encoded = ''
  for (const character of wellFormedText) {
    const next = encoded + encodeURIComponent(character)
    if (next.length > maxLength) {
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
  contentDisposition: encodeMetadataText(attachment.contentDisposition ?? 'application/octet-stream', MAX_TEXT_LENGTH),
  contentType: encodeMetadataText(attachment.contentType, MAX_TEXT_LENGTH),
  encoding: 'uri',
  filename: encodeMetadataText(attachment.filename ?? 'unnamed', MAX_FILENAME_LENGTH),
  headers: encodeMetadataText(JSON.stringify(attachment.headers), MAX_TEXT_LENGTH),
  related: `${attachment.related}`,
  size: `${attachment.size}`,
})

export const getAttachmentId = (attachment: ParsedAttachment | UploadedAttachment): string =>
  attachment.cid ?? attachment.checksum

/* S3 */

export const copyAttachmentsToAccount = async (
  accountId: string,
  messageId: string,
  emailAttachments: ParsedAttachment[],
): Promise<void> => {
  for (const attachment of emailAttachments) {
    await copyS3Object(
      `inbound/${messageId}/${getAttachmentId(attachment)}`,
      `received/${accountId}/${messageId}/${getAttachmentId(attachment)}`,
    )
  }
}

export const uploadAttachments = async (
  messageId: string,
  emailAttachments: ParsedAttachment[],
): Promise<UploadedAttachment[]> => {
  const uploadedAttachments = emailAttachments.map(async (attachment) => {
    const s3Key = `inbound/${messageId}/${getAttachmentId(attachment)}`
    log('Uploading attachment', { contentType: attachment.contentType, size: attachment.size })
    await putS3Object(s3Key, attachment.content, getAttachmentMetadata(attachment))
    return {
      ...attachment,
      content: s3Key,
    }
  })
  return Promise.all(uploadedAttachments)
}
