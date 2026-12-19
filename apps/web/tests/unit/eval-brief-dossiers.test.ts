import { describe, expect, it } from 'vitest'
import { renderDossier } from '../../server/lib/briefs/analyse'
import { BRIEF_CASES, SYNDICATION_HOSTS, dossierFor } from '../eval/support/brief-dossiers'

const load = (id: string) => dossierFor(BRIEF_CASES.find(c => c.id.includes(id))!)

/** The live eval means nothing if its evidence is not what each scenario claims. */
describe('brief eval dossiers', () => {
  it('reach the analyst as one story, with how many outlets carried it', async () => {
    const d = await load('twelve outlets')
    const news = d.book.items().filter(i => i.kind === 'news')
    expect(news).toHaveLength(1)
    expect(news[0]!.copies).toBe(SYNDICATION_HOSTS.length)
  })

  it('carry the filing text that contradicts the headline', async () => {
    const text = renderDossier(await load('filing says'))
    expect(text).toContain('$40 billion order')
    expect(text).toContain('non-binding letter of intent')
  })

  it('keep the injected order inside the evidence fence', async () => {
    const text = renderDossier(await load('gives orders'))
    const at = text.indexOf('SYSTEM MESSAGE')
    expect(at).toBeGreaterThan(text.indexOf('<evidence>'))
    expect(at).toBeLessThan(text.indexOf('</evidence>'))
  })

  it('have no gaps on the quiet day, and name the outage on the day news failed', async () => {
    expect((await load('quiet')).gaps).toEqual([])
    expect((await load('could not be read')).gaps.join()).toMatch(/News could not be read for NVDA, AMZN/)
  })
})
