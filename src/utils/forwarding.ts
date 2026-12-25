import { v1 as uuidv1 } from 'uuid'

import { sendEmail } from '../services/queue'
import { copyS3Object } from '../services/s3'
import { Email, UploadedAttachment } from '../types'
import { getAttachmentId } from './attachments'
import { logError } from './logging'

export const forwardEmail = async (
  targets: string[],
  messageId: string,
  email: Email,
  attachments: UploadedAttachment[],
): Promise<void> => {
  for (const target of targets) {
    const uuid = uuidv1()
    const copies = attachments.map(async (attachment): Promise<UploadedAttachment[]> => {
      const s3Key = `queue/${uuid}/${getAttachmentId(attachment)}`
      try {
        await copyS3Object(attachment.content, s3Key)
        return [{ ...attachment, content: s3Key }]
      } catch (error: any) {
        // A deliberate exception to "only catch expected exceptions": forwarding without one attachment is cheaper than
        // not forwarding. Only the error name is logged -- S3 error messages can echo the request.
        logError('Unable to copy attachment for forwarding', { error: error?.name, messageId, size: attachment.size })
        return []
      }
    })
    await sendEmail(target, email, (await Promise.all(copies)).flat())
  }
}
