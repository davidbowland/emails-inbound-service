import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { simpleParser } from 'mailparser'
import { join } from 'path'

import { receipt } from '../__mocks__'
import vectors from '../spam-body-vectors.json'
import { ParsedMail, SpamFilter } from '@types'
import { matchesSenderRule } from '@utils/bounce'
import { classifyEmail, getBodyParts, isCaughtBySettings } from '@utils/spam-score'

interface RepeatedText {
  repeatChar: string
  repeatCount: number
}

type VectorText = string | RepeatedText | (string | RepeatedText)[]

// A vector string is literal, repeated text, or a list of both to join, which keeps the 64 KB cases out of the file
const resolveText = (value: VectorText | undefined): string | undefined =>
  Array.isArray(value)
    ? value.map(resolveText).join('')
    : typeof value === 'object'
      ? value.repeatChar.repeat(value.repeatCount)
      : value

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
      '3c0d1bbcf0f7411489349ff90ee329ae9732ec314b73d4ed471cee28a2538ea7',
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

  describe('isCaughtBySettings', () => {
    it.each(vectors.settingsDecisions)('vector: $note', ({ expected, ruleIds, score, spamFilter }) => {
      expect(isCaughtBySettings({ ruleIds, score }, spamFilter as unknown as SpamFilter)).toEqual(expected)
    })
  })

  describe('classifyEmail', () => {
    it.each(vectors.wholeEmail)('vector: $note', async ({ expected, html, phrase, subject, text }) => {
      const parsed = await simpleParser(rawMessage(subject, text, resolveText(html)))

      const result = classifyEmail(parsed, receipt, 'sender@example.org', [], {
        blockPhrases: [phrase],
        sensitivity: 'low',
        trustedSenders: [],
      })

      expect(result.ruleIds.includes('phrase')).toEqual(expected)
    })
  })
})
