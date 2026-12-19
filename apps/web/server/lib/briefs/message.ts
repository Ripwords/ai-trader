/**
 * The notification for a finished brief. Model and source text is untrusted:
 * every piece goes through escapeHtml, and links through safeHref.
 */
import type { BriefContent, BriefSource } from '../../../types/briefs'
import { absolute, clip, emailShell, escapeHtml, type NotificationMessage } from '../notifications-messages'
import {
  ACTION_LABELS, briefTitle, callGroups, describeTrigger, EVIDENCE_LABELS, formatLocalDate, isDataOnly, publisherOf, readGaps, safeHref,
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

export function briefMessage(brief: BriefToSend, appUrl: string | null): NotificationMessage {
  const { content } = brief
  const title = briefTitle(brief.kind, brief.market)
  const headline = oneLine(content.headline)
  const summary = oneLine(content.summary)
  const url = `/briefs/${brief.id}`
  const href = absolute(url, appUrl)
  const dataOnly = isDataOnly(content)
  const { decisions } = callGroups(content.calls)
  const sources = new Map(brief.sources.map(s => [s.id, s]))
  const reason = describeTrigger(brief.trigger)

  const gaps = readGaps(content)
  // The push shows only the first paragraph, so what is missing goes ahead of the summary.
  const text: string[] = [`${dataOnly ? 'Data only. ' : gaps.length ? 'Some data was missing. ' : ''}${summary}`]
  const html: string[] = [
    p(escapeHtml(`${title} · ${formatLocalDate(brief.localDate)}`), MUTED),
    `<h1 style="margin:0 0 14px;font-size:21px;line-height:1.3;color:${INK};overflow-wrap:anywhere">${escapeHtml(headline)}</h1>`,
    p(escapeHtml(summary)),
  ]
  if (reason) {
    text.push(`Why now: ${reason}`)
    html.push(labelled('Why now:', reason))
  }

  if (decisions.length) {
    text.push('CALLS FOR YOU TO DECIDE')
    html.push(h2('Calls for you to decide'))
    for (const call of decisions) {
      const heading = `${ACTION_LABELS[call.action]} ${call.symbol}, confidence ${call.confidence}%`
      text.push(`${heading}\n${call.reason}\nWrong if: ${call.invalidation}`)
      html.push(h3(heading), p(escapeHtml(call.reason)), labelled('Wrong if:', call.invalidation))
    }
  }
  else if (!dataOnly) {
    text.push('No call needs a decision.')
    html.push(p('No call needs a decision.'))
  }

  if (content.developments.length) {
    text.push('WHAT HAPPENED AND WHAT IT MEANS')
    html.push(h2('What happened and what it means'))
    for (const d of content.developments) {
      const status = `${EVIDENCE_LABELS[d.evidence]} · ${d.isNew ? 'new' : 'already reported'}${d.symbols.length ? ` · ${d.symbols.join(', ')}` : ''}`
      const cited = d.sourceIds.flatMap((id) => {
        const source = sources.get(id)
        const at = source && safeHref(source.url)
        return source && at ? [{ at, title: source.title, publisher: publisherOf(source) }] : []
      })
      text.push([d.title, status, d.meaning, `On the other hand: ${d.counterpoint}`, ...cited.map(c => `${c.title} · ${c.publisher}: ${c.at}`)].join('\n'))
      html.push(h3(d.title), p(escapeHtml(status), MUTED), p(escapeHtml(d.meaning)), labelled('On the other hand:', d.counterpoint))
      for (const c of cited) html.push(p(`${link(c.at, c.title)} · ${escapeHtml(c.publisher)}`, MUTED))
    }
  }

  if (gaps.length) {
    text.push(['WHAT NOT TO RELY ON', ...gaps.map(g => `- ${g}`)].join('\n'))
    html.push(h2('What not to rely on'), ...gaps.map(g => p(escapeHtml(g))))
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
