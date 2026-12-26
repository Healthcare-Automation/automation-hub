import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatChannelPlan } from '../lib/outreachFormatting'

test('formats the email_only sequence value without treating it as JSON', () => {
  assert.equal(formatChannelPlan('email_only'), 'Email only')
})

test('preserves the existing formatting for JSON channel-plan arrays', () => {
  assert.equal(formatChannelPlan('["email","linkedin"]'), 'email → linkedin')
})

test('keeps unknown plain channel-plan values renderable', () => {
  assert.equal(formatChannelPlan('future_channel'), 'future_channel')
})
