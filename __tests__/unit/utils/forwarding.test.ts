import * as uuidV1 from 'uuid'

import { email, messageId, uploadedAttachment, uuid } from '../__mocks__'
import * as queue from '@services/queue'
import * as s3 from '@services/s3'
import * as utilsAttachments from '@utils/attachments'
import { forwardEmail } from '@utils/forwarding'
import * as logging from '@utils/logging'

jest.mock('@services/s3')
jest.mock('@services/queue')
jest.mock('@utils/attachments')
jest.mock('@utils/logging')
jest.mock('uuid')

describe('forwarding', () => {
  describe('forwardEmail', () => {
    const transformedAttachment = {
      ...uploadedAttachment,
      content: 'queue/uuuuu-uuuuu-iiiii-ddddd-22222/ytghji87ytgbhj',
    }

    beforeAll(() => {
      jest.mocked(s3).copyS3Object.mockResolvedValue(undefined)
      jest.mocked(queue).sendEmail.mockResolvedValue(undefined)
      jest.mocked(utilsAttachments).getAttachmentId.mockReturnValue(uploadedAttachment.cid)
      jest.mocked(uuidV1).v1.mockReturnValue(uuid)
    })

    it('should call sendEmail for each recipient', async () => {
      const recipient1 = 'one@email.address'
      const recipient2 = 'two@email.address'
      await forwardEmail([recipient1, recipient2], messageId, email, [uploadedAttachment])

      expect(queue.sendEmail).toHaveBeenCalledWith(recipient1, email, [transformedAttachment])
      expect(queue.sendEmail).toHaveBeenCalledWith(recipient2, email, [transformedAttachment])
    })

    it('should call copyS3Object for attachments', async () => {
      const recipient1 = 'one@email.address'
      await forwardEmail([recipient1], messageId, email, [uploadedAttachment])

      expect(s3.copyS3Object).toHaveBeenCalledWith(uploadedAttachment.content, transformedAttachment.content)
    })

    it('should leave an attachment out for only the target whose copy fails', async () => {
      const recipient1 = 'one@email.address'
      const recipient2 = 'two@email.address'
      // Like S3's SignatureDoesNotMatch, the message echoes the request
      const s3Error = Object.assign(new Error('PUT big.file'), { name: 'SignatureDoesNotMatch' })
      const other = { ...uploadedAttachment, content: 'inbound/id/other', size: 12 }
      jest.mocked(s3).copyS3Object.mockRejectedValueOnce(s3Error)

      await forwardEmail([recipient1, recipient2], messageId, email, [other, uploadedAttachment])

      expect(jest.mocked(queue.sendEmail).mock.calls).toEqual([
        [recipient1, email, [transformedAttachment]],
        [recipient2, email, [{ ...transformedAttachment, size: 12 }, transformedAttachment]],
      ])
      expect(jest.mocked(logging.logError).mock.calls).toEqual([
        ['Unable to copy attachment for forwarding', { error: 'SignatureDoesNotMatch', messageId, size: 12 }],
      ])
    })
  })
})
