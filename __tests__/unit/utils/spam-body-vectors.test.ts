import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { simpleParser } from 'mailparser'
import { join } from 'path'

import { receipt } from '../__mocks__'
import vectors from '../spam-body-vectors.json'
import { ParsedMail } from '@types'
import { matchesSenderRule } from '@utils/bounce'
import { classifyEmail, getBodyParts } from '@utils/spam-score'

interface RepeatedText {
  repeatChar: string
  repeatCount: number
}

// A vector string is either literal or a repeated character, which keeps the 64 KB cases out of the file
const resolveText = (value: string | RepeatedText | undefined): string | undefined =>
  typeof value === 'object' ? value.repeatChar.repeat(value.repeatCount) : value

const part = (type: string, content: string): string =>
  `--b\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${content}\r\n`

const rawMessage = (subject: string, text?: string, html?: string): Buffer =>
  Buffer.from(
    [
      'From: Pat Sender <sender@example.org>',
      'To: user@example.net',
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="b"',
      '',
      text === undefined ? '' : part('text/plain', text),
      html === undefined ? '' : part('text/html', html),
      '--b--',
      '',
    ].join('\r\n'),
    'utf-8',
  )

describe('spam-body-vectors', () => {
  // Sibling repos keep identical copies of this file and pin the same hash, so every implementation is tested
  // against the same cases. Change all copies together and update every hash.
  it('should match the vector hash pinned in both repos', () => {
    const file = readFileSync(join(__dirname, '../spam-body-vectors.json'))

    expect(createHash('sha256').update(file).digest('hex')).toEqual(
      '5ea7abbe933903fd26c6ff5dbd5052b6810fff7fc56920810f7a9ed83627b179',
    )
  })

  describe('getBodyParts', () => {
    it.each(vectors.bodyParts)('vector: $note', ({ expected, html, text }) => {
      const parsed = { html: resolveText(html), text: resolveText(text) } as unknown as ParsedMail

      expect(getBodyParts(parsed)).toEqual(expected.map(resolveText))
    })
  })

  describe('matchesSenderRule', () => {
    it.each(vectors.senderRules)('vector: $note', ({ address, expected, rule }) => {
      expect(matchesSenderRule(address, rule)).toEqual(expected)
    })
  })

  describe('classifyEmail', () => {
    it.each(vectors.wholeEmail)('vector: $note', async ({ expected, html, phrase, subject, text }) => {
      const parsed = await simpleParser(rawMessage(subject, text, html))

      const result = classifyEmail(parsed, receipt, 'sender@example.org', [], {
        blockPhrases: [phrase],
        sensitivity: 'low',
        trustedSenders: [],
      })

      expect(result.ruleIds.includes('phrase')).toEqual(expected)
    })
  })
})
