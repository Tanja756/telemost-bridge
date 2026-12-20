import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  guestSessionId,
  ownerGuidFromWhoami,
  participantOf,
  safeSessionPart,
  withSpeaker,
} from '../lib/participants.js'

const OWNER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

test('the owner is recognised by guid', () => {
  const participant = participantOf({ author_guid: OWNER, author: 'Иван' }, OWNER)
  assert.equal(participant.isOwner, true)
  assert.equal(participant.key, 'owner')
})

test('every author is signed with their name, the owner included', () => {
  const owner = participantOf({ author_guid: OWNER, author: 'Иван Петров' }, OWNER)
  assert.equal(withSpeaker(owner, 'привет'), 'Иван Петров: привет')
})

test('an owner without a display name keeps the bare text', () => {
  const participant = participantOf({ author_guid: OWNER }, OWNER)
  assert.equal(withSpeaker(participant, 'привет'), 'привет')
})

test('an unknown owner guid treats every author as the owner', () => {
  const participant = participantOf({ author_guid: 'someone', author: 'Иван' }, null)
  assert.equal(participant.isOwner, true)
  assert.equal(participant.key, 'owner')
})

test('a missing author guid is treated as the owner', () => {
  assert.equal(participantOf({ author: 'Иван' }, OWNER).isOwner, true)
})

test('another author becomes a labelled guest', () => {
  const participant = participantOf({ author_guid: 'guid-1', author: 'Иван Петров' }, OWNER)
  assert.equal(participant.isOwner, false)
  assert.equal(participant.key, 'guid-1')
  assert.equal(participant.name, 'Иван Петров')
  assert.equal(withSpeaker(participant, 'привет'), 'Иван Петров: привет')
})

test('a nameless guest gets a generic label', () => {
  const participant = participantOf({ author_guid: 'g' }, OWNER)
  assert.equal(withSpeaker(participant, 'текст'), 'участник группы: текст')
})

test('a guest session id is stable and id-safe', () => {
  const id = guestSessionId('session-telemost-guest', 'guid-1/../weird *chars*')
  assert.ok(id.startsWith('session-telemost-guest-'))
  assert.match(id, /^[A-Za-z0-9._-]+$/)
  assert.equal(id, guestSessionId('session-telemost-guest', 'guid-1/../weird *chars*'))
})

test('a guest session id is a compact, readable form of the guid', () => {
  assert.equal(
    guestSessionId('session-telemost-guest', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
    'session-telemost-guest-aaaaaaaabbbb',
  )
})

test('an empty guest guid keeps the bare prefix', () => {
  assert.equal(guestSessionId('session-telemost-guest', ''), 'session-telemost-guest')
  assert.equal(guestSessionId('', ''), 'session-telemost-guest')
})

test('session parts drop unsafe characters and are bounded', () => {
  assert.equal(safeSessionPart('a b/c*d'), 'abcd')
  assert.equal(safeSessionPart('x'.repeat(100), 10), 'x'.repeat(10))
})

test('a whoami payload yields the owner guid', () => {
  assert.equal(ownerGuidFromWhoami({ guid: ' abc ' }), 'abc')
  assert.equal(ownerGuidFromWhoami({}), null)
  assert.equal(ownerGuidFromWhoami(null), null)
})
