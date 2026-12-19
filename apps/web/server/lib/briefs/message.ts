/**
 * The notification for a finished brief: the news and what to decide. The
 * page holds the rest. Model and source text is untrusted:
 * every piece goes through escapeHtml, and links through safeHref.
 */
import type { BriefContent, BriefSource } from '../../../types/briefs'
import { absolute, clip, emailShell, escapeHtml, type NotificationMessage } from '../notifications-messages'
import { isWeekendBrief } from './calendar'
import {
  ACTION_LABELS, agentsLine, briefTitle, callGroups, callNotes, countOf, describeTrigger, EVIDENCE_LABELS, figureItems, firstSentence,
  formatLocalDate, GENERAL_NOTE, ideasNote, isDataOnly, publisherOf, readGaps, safeHref, storyGroups,
} from './present'
import type { ClaimedBrief } from './store'

export type BriefToSend = Pick<ClaimedBrief, 'id' | 'kind' | 'market' | 'localDate' | 'trigger'> & {
  content: BriefContent
  sources: BriefSource[]
}

const INK = '#0d0f12'
const BODY = '#2b2f36'
const MUTED = '#6b665c'
const RULE = '#e3dfd6'

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const p = (html: string, color = BODY) =>
  `<p style="margin:0 0 10px;font-size:15px;line-height:1.5;color:${color};overflow-wrap:anywhere">${html}</p>`
const h2 = (text: string) =>
  `<h2 style="margin:28px 0 12px;padding-top:20px;border-top:1px solid ${RULE};font-size:16px;line-height:1.3;color:${INK}">${escapeHtml(text)}</h2>`
const h3 = (text: string) =>
  `<h3 style="margin:18px 0 6px;font-size:15px;line-height:1.4;color:${INK};overflow-wrap:anywhere">${escapeHtml(text)}</h3>`
const labelled = (label: string, text: string) => p(`<strong>${escapeHtml(label)}</strong> ${escapeHtml(text)}`)
const link = (href: string, label: string) => `<a href="${escapeHtml(href)}" style="color:#7a5420">${escapeHtml(label)}</a>`

/** `timezone` is the owner's, for the day a debate finished. */
export function briefMessage(brief: BriefToSend, appUrl: string | null, timezone = 'UTC'): NotificationMessage {
  const { content } = brief
  const title = briefTitle(brief.kind, brief.market)
  const headline = oneLine(content.headline)
  const summary = oneLine(content.summary)
  const url = `/briefs/${brief.id}`
  const href = absolute(url, appUrl)
  const dataOnly = isDataOnly(content)
  const { decisions, ideas } = callGroups(content.calls, content.ideas)
  const sources = new Map(brief.sources.map(s => [s.id, s]))
  const reason = describeTrigger(brief.trigger)

  const gaps = readGaps(content)
  // The push shows only the first paragraph, so what is missing goes ahead of the summary and the rest after it.
  const lead = firstSentence(summary)
  const text: string[] = [`${dataOnly ? 'Data only. ' : gaps.length ? 'Some data was missing. ' : ''}${lead}`]
  if (lead !== summary) text.push(summary.slice(lead.length).trim())
  const html: string[] = [
    p(escapeHtml(`${title} · ${formatLocalDate(brief.localDate)}`), MUTED),
    `<h1 style="margin:0 0 14px;font-size:21px;line-height:1.3;color:${INK};overflow-wrap:anywhere">${escapeHtml(headline)}</h1>`,
    p(escapeHtml(summary)),
  ]
  if (reason) {
    text.push(`Why now: ${reason}`)
    html.push(labelled('Why now:', reason))
  }

  const weekend = isWeekendBrief(brief)
  const items = figureItems(content.figures)
  if (items.length) {
    const figures = [...(weekend ? ['Last session'] : []), ...items.map(f => `${f.label} ${f.value}`)].join(' · ')
    text.push(figures)
    html.push(p(escapeHtml(figures), INK))
  }

  for (const group of storyGroups(content.developments, weekend)) {
    text.push(group.title.toUpperCase())
    html.push(h2(group.title))
    for (const d of group.stories) {
      const status = [d.evidence === 'confirmed' ? '' : EVIDENCE_LABELS[d.evidence], d.isNew ? '' : 'already reported'].filter(Boolean)
      const [cited] = d.sourceIds.flatMap((id) => {
        const source = sources.get(id)
        const at = source && safeHref(source.url)
        return source && at ? [{ at, title: source.title, publisher: publisherOf(source) }] : []
      })
      text.push([
        d.title, d.meaning, ...(status.length ? [status.join(' · ')] : []), ...(cited ? [`${cited.title} · ${cited.publisher}: ${cited.at}`] : []),
      ].join('\n'))
      html.push(h3(d.title), p(escapeHtml(d.meaning)))
      const foot = [...status.map(escapeHtml), ...(cited ? [link(cited.at, cited.title), escapeHtml(cited.publisher)] : [])]
      if (foot.length) html.push(p(foot.join(' · '), MUTED))
    }
  }

  const addQuiet = (line: string) => {
    text.push(line)
    html.push(p(line, MUTED))
  }
  const addCalls = (title: string, calls: BriefContent['calls']) => {
    if (!calls.length) return
    text.push(title.toUpperCase())
    html.push(h2(title))
    for (const call of calls) {
      const heading = `${ACTION_LABELS[call.action]} ${call.symbol}`
      const notes = callNotes(call, content.figures, content.ideas).join(' · ')
      const agents = agentsLine(call.symbol, content.research, timezone)
      const run = agents && absolute(agents.path, appUrl)
      text.push([heading, ...(notes ? [notes] : []), call.reason, ...(agents ? [run ? `${agents.text}: ${run}` : agents.text] : [])].join('\n'))
      html.push(h3(heading), ...(notes ? [p(escapeHtml(notes), MUTED)] : []), p(escapeHtml(call.reason)))
      if (agents) html.push(p(run ? link(run, agents.text) : escapeHtml(agents.text), MUTED))
    }
  }
  addCalls('To decide', decisions)
  if (content.general) {
    const { text: step, sourceIds } = content.general
    text.push('GENERAL VIEW', step)
    html.push(h2('General view'), p(escapeHtml(step)))
    addQuiet(GENERAL_NOTE)
    const cited = sourceIds.flatMap(id => sources.get(id) ?? [])
    if (cited.length) {
      html.push('<details><summary>Sources</summary>')
      for (const source of cited) {
        const at = safeHref(source.url)
        text.push(at ? `${source.title}: ${at}` : source.title)
        html.push(p(at ? link(at, source.title) : escapeHtml(source.title), MUTED))
      }
      html.push('</details>')
    }
  }
  else if (!decisions.length && !ideas.length && !dataOnly) addQuiet('No call needs a decision.')
  addCalls('New idea', ideas)
  const noIdea = ideasNote(brief.kind, content)
  if (noIdea) addQuiet(noIdea)

  if (gaps.length) {
    const line = `${countOf(gaps.length, 'thing', 'things')} not to rely on`
    text.push(line)
    html.push(p(href ? link(href, line) : line, MUTED))
  }

  if (href) {
    text.push(`Read the full brief: ${href}`)
    html.push(`<p style="margin:28px 0 0"><a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 18px;background:${INK};color:#d4a96a;text-decoration:none;font-size:15px">Read the full brief</a></p>`)
  }

  return {
    kind: 'brief',
    dedupeKey: `brief:${brief.id}`,
    subject: clip(`${title}: ${headline}`, 180),
    bodyText: text.join('\n\n'),
    bodyHtml: emailShell(html.join('')),
    url,
  }
}
