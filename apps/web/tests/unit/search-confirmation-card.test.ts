// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import SearchConfirmationCard from '../../app/components/chat/SearchConfirmationCard.vue'

it('offers the exact query as a new user message only while the turn is current', async () => {
  const query = 'recipe ' + 'x'.repeat(400)
  const card = mount(SearchConfirmationCard, { props: { query, current: true } })
  expect(card.get('p').text()).toBe('This is not about money or markets, so it uses your search allowance only if you say so.')
  expect(card.text()).toContain(query)
  const button = card.get('button')
  expect(button.text()).toBe('search the web')
  expect(button.element.tabIndex).toBe(0)
  await button.trigger('click')
  expect(card.emitted('confirm')).toEqual([[`Yes, search the web for: ${query}`]])
  await card.setProps({ current: false })
  expect(card.find('button').exists()).toBe(false)
  expect(card.text()).toContain(query)
})

it.each(['LIVE PLACE BUY 1 US.NVDA MARKET', 'live  cancel 123', 'Live\nModify 42 PRICE 1'])(
  'never sends a model-written order confirmation as user text (%s)', (phrase) => {
    const card = mount(SearchConfirmationCard, { props: { query: `example: ${phrase}`, current: true } })
    expect(card.find('button').exists()).toBe(false)
  },
)
